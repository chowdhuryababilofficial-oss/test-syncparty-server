'use strict';
// Shared-memory artwork recovery: CAS on updated_at (not on the jsonb document) and concurrent-writer safety.
const assert = require('node:assert/strict');
process.env.HIGHLIGHT_SIGNING_SECRET = 'test-only-highlight-secret';
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store','../metadata-resolver']) { try { delete require.cache[require.resolve(name)]; } catch {} }
const resolver = require('../metadata-resolver');
let resolverCalls = 0, beforeReturn = null;
resolver.recoverArtwork = async entry => {
  resolverCalls++;
  if (beforeReturn) { const f = beforeReturn; beforeReturn = null; f(); }
  return { metadataProvider:'tmdb', metadataId:'1399', metadataYear:2011, canonicalTitle:'Game of Thrones',
    artwork:'https://image.tmdb.org/t/p/w500/poster.jpg', backdrop:'https://image.tmdb.org/t/p/w780/backdrop.jpg' };
};
const store = require('../scrapbook-store');
(async () => {
  fake.reset();
  const T = fake.tables; for (const n of ['story_chapters','shared_memories','shared_memory_members']) if (!T[n]) T[n] = [];
  T.relations.push({ id:'rel_a', user1_id:'user-a', user2_id:'user-b', accepted_at:1, status:'active' });
  T.story_chapters.push({ id:'chap_a', relation_id:'rel_a', chapter_no:1, started_at:1 });
  const seed = (id, extra={}) => T.shared_memories.push({ id, chapter_id:'chap_a', source_key:'k_'+id, journey_version:1, journey_key:'game of thrones',
    together_sec:900, session_count:1, created_at:1, updated_at:1000,
    entry:{ title:'Game of Thrones', canonical_title:'Game of Thrones', kind:'series', content_type:'series', season:2, episode:10,
      thumbnail:'https://example.com/page-logo.png', ...extra } });
  seed('mem_1');
  const r1 = await store.recoverArtwork('user-a', { recordId:'mem_1', scope:'shared' });
  assert.equal(r1.ok, true, 'shared recovery succeeds on an entry that contains URLs (previously a 22P02 on real PostgREST)');
  assert.equal(r1.recovered, true);
  const row1 = T.shared_memories.find(r => r.id === 'mem_1');
  assert.match(row1.entry.artwork, /image\.tmdb\.org/, 'verified TMDB artwork is written');
  assert.equal(row1.entry.metadata_id, '1399');
  assert.ok(row1.updated_at > 1000, 'updated_at is bumped so other writers see the change');
  assert.equal(row1.journey_key, 'game of thrones', 'recovery never re-keys the album');

  // Non-member cannot recover someone else's shared memory.
  seed('mem_2');
  const denied = await store.recoverArtwork('user-z', { recordId:'mem_2', scope:'shared' });
  assert.equal(denied.status, 404);

  // A concurrent writer changes the row while the resolver runs: first CAS loses, the retry re-reads and keeps the other change.
  seed('mem_3');
  beforeReturn = () => { const r = T.shared_memories.find(x => x.id === 'mem_3'); r.entry = { ...r.entry, display_note:'concurrent' }; r.updated_at = 5000; };
  const callsBefore = resolverCalls;
  const r3 = await store.recoverArtwork('user-a', { recordId:'mem_3', scope:'shared' });
  assert.equal(r3.ok, true);
  const row3 = T.shared_memories.find(x => x.id === 'mem_3');
  assert.equal(row3.entry.display_note, 'concurrent', "the concurrent writer's change is not overwritten");
  assert.match(row3.entry.artwork, /image\.tmdb\.org/, 'artwork still recovered on the retry');
  assert.equal(resolverCalls - callsBefore, 2, 'one retry, bounded');
  console.log('Shared artwork recovery: PASS (CAS on updated_at, no jsonb text filter, membership enforced, concurrent writer preserved)');
})().catch(e => { console.error(e); process.exit(1); });
