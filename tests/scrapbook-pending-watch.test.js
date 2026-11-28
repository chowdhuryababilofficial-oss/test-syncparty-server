const assert = require('assert');
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store']) delete require.cache[require.resolve(name)];
const { __testHooks:h } = require('../scrapbook-store');

const movie = duration => ({ contentType:'movie', metadataProvider:'tmdb', metadataId:'550', title:'Fight Club', canonicalTitle:'Fight Club', mediaDurationSec:duration });
const episode = (season, ep, extra={}) => ({ contentType:'series', metadataProvider:'tmdb', metadataId:'1399', title:'Game of Thrones', canonicalTitle:'Game of Thrones', season, episode:ep, mediaDurationSec:2700, ...extra });

assert.strictEqual(h.pendingThresholdSec(movie(7200)),600,'two-hour movie caps at ten minutes');
assert.strictEqual(h.pendingThresholdSec(movie(5400)),540,'90-minute movie uses ten percent');
assert.strictEqual(h.pendingThresholdSec(movie(3600)),360,'one-hour movie floors at six minutes');
assert.strictEqual(h.pendingThresholdSec({contentType:'movie'}),480,'movie without verified runtime uses eight-minute fallback');
assert.strictEqual(h.pendingThresholdSec(episode(1,1)),270,'45-minute new episode uses ten percent');
assert.strictEqual(h.pendingThresholdSec({contentType:'series'}),240,'episode without runtime uses four-minute fallback');
assert.strictEqual(h.pendingThresholdSec({contentType:'anime',mediaDurationSec:180}),108,'three-minute episode requires sixty percent');

const a=episode(1,1), b=episode(1,2), same=episode(1,1), otherParent={...episode(1,2),metadataId:'456'};
const parent=h.pendingParentOf(a);
assert.ok(parent,'verified TMDB series episode exposes parent identity');
assert.ok(h.samePendingParentEpisode(b,parent),'different episode under same verified series is a new episode');
assert.ok(!h.samePendingParentEpisode(same,parent),'the same episode does not trigger the known-series fast path');
assert.ok(!h.samePendingParentEpisode({...same,episodeMetadataProvider:'tmdb',episodeMetadataId:'1001'},parent),'matching coordinates and provider episode id still identify the same episode');
assert.ok(h.samePendingParentEpisode({...b,episodeMetadataProvider:'tmdb',episodeMetadataId:'1002'},parent),'different episode ids under the same verified series qualify as a new episode');
assert.ok(!h.samePendingParentEpisode({...a,season:null,episode:null,episodeMetadataProvider:'tmdb',episodeMetadataId:'1001'},parent),'same episode id is not mistaken for a different episode when coordinates are missing');
assert.ok(!h.samePendingParentEpisode(otherParent,parent),'different TMDB parent does not match');
assert.strictEqual(h.pendingParentOf({...a,metadataProvider:'',metadataId:''}),null,'unverified parent identity disables fast path');
assert.strictEqual(h.pendingParentOf({contentType:'series',metadataProvider:'tmdb',metadataId:'1399',title:'Game of Thrones',canonicalTitle:'Game of Thrones'}),null,'episode without a stable episode handle disables fast path');
assert.strictEqual(h.pendingIdentityOf(a,'site-a'),h.pendingIdentityOf(a,'site-b'),'verified episode identity is stable across streaming URLs');
assert.notStrictEqual(h.pendingIdentityOf(a,'site-a'),h.pendingIdentityOf(b,'site-a'),'different episodes have separate pending identities');
assert.strictEqual(h.KNOWN_SERIES_EPISODE_SEC,20,'known-series fast path is exactly 20 engaged seconds');

const pRows=[
  {sitting_id:'a',interval_start:0,interval_end:100000,watch_sec_cum:100},
  {sitting_id:'b',interval_start:0,interval_end:100000,watch_sec_cum:100},
  {sitting_id:'c',interval_start:100000,interval_end:200000,watch_sec_cum:100}
];
assert.strictEqual(h.pendingPersonalSeconds(pRows),200,'overlapping tabs are deduped but separate sessions add');
const sRows=[
  {sitting_id:'a',user_id:'u1',interval_start:0,interval_end:100000,together_sec_cum:100},
  {sitting_id:'b',user_id:'u2',interval_start:0,interval_end:100000,together_sec_cum:100},
  {sitting_id:'c',user_id:'u1',interval_start:100000,interval_end:200000,together_sec_cum:100},
  {sitting_id:'d',user_id:'u2',interval_start:100000,interval_end:200000,together_sec_cum:100}
];
assert.strictEqual(h.pendingSharedSeconds(sRows),200,'shared time counts one overlapping contribution, not both partners summed');
console.log('scrapbook-pending-watch tests: PASS');
