'use strict';
const assert = require('node:assert/strict');
process.env.HIGHLIGHT_SIGNING_SECRET = 'test-only-highlight-secret';
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store']) delete require.cache[require.resolve(name)];
const store = require('../scrapbook-store');

(async () => {
  fake.reset();
  fake.tables.relations.push({ id:'rel-a-b', user1_id:'user-a', user2_id:'user-b', accepted_at:1, archived_at:null, ended_at:null });
  const base = {
    scope:'shared', relation_id:'rel-a-b', request_id:'legacy-logical-highlight',
    data:{ title:'Original', note:'Original note', captureMode:'historical', messages:[] },
    created_at:50, updated_at:100, deleted_at:null
  };
  fake.tables.scrapbook_highlights.push(
    { ...base, id:'mirror-a', user_id:'user-a' },
    { ...base, id:'mirror-b', user_id:'user-b' },
    { ...base, id:'unrelated-mirror', user_id:'user-a', request_id:'different-logical-highlight' }
  );

  const edited = await store.editHighlight('user-a','mirror-a',{ title:'Edited title', note:'Edited note', expectedUpdatedAt:100 });
  assert.equal(edited.highlight.data.title,'Edited title');
  const pair = fake.tables.scrapbook_highlights.filter(row => row.request_id === 'legacy-logical-highlight');
  assert.equal(pair.length,2);
  assert(pair.every(row => row.data.title === 'Edited title' && row.data.note === 'Edited note'), 'edit updates every legacy mirror with the same content');
  assert(pair.every(row => row.updated_at === pair[0].updated_at), 'edit advances all mirrors to one version timestamp');
  const stale = await store.editHighlight('user-b','mirror-b',{ title:'Stale overwrite', expectedUpdatedAt:100 });
  assert.equal(stale.status,409, 'stale edits cannot overwrite the logical group');
  assert(pair.every(row => row.data.title === 'Edited title'), 'stale edit leaves both rows unchanged');

  await store.hideSharedHighlight('user-a','mirror-a');
  assert.equal(fake.tables.scrapbook_highlight_hidden.length,2,'hide creates one per-member marker for every physical mirror');
  const hiddenView = await store.listHighlights('user-a','shared',{includeHidden:true});
  assert(hiddenView.filter(row => row.requestId === 'legacy-logical-highlight').every(row => row.hiddenForUser === true));
  await store.unhideSharedHighlight('user-a','mirror-a');
  assert.equal(fake.tables.scrapbook_highlight_hidden.length,0,'unhide clears all logical-group markers');

  await store.requestSharedHighlightRemoval('user-a','mirror-a');
  let requests = fake.tables.scrapbook_highlight_removal_requests.filter(row => ['mirror-a','mirror-b'].includes(row.highlight_id));
  assert.equal(requests.length,2,'removal request is represented on both legacy mirrors');
  assert(requests.every(row => row.status === 'pending' && row.requester_id === 'user-a' && row.recipient_id === 'user-b'));
  await store.respondSharedHighlightRemoval('user-b','mirror-b','decline');
  assert(requests.every(row => row.status === 'declined'),'decline resolves every mirror request');

  await store.requestSharedHighlightRemoval('user-a','mirror-a');
  await store.cancelSharedHighlightRemoval('user-a','mirror-b');
  assert(requests.every(row => row.status === 'cancelled'),'cancellation resolves every mirror request');

  await store.requestSharedHighlightRemoval('user-a','mirror-a');
  const approved = await store.respondSharedHighlightRemoval('user-b','mirror-b','approve');
  assert.equal(approved.removed,true);
  assert(pair.every(row => row.deleted_at != null),'approval soft-deletes every physical mirror in the logical group');
  assert(requests.every(row => row.status === 'approved'),'approval finalizes every mirrored request atomically');
  const unrelated = fake.tables.scrapbook_highlights.find(row => row.id === 'unrelated-mirror');
  assert.equal(unrelated.deleted_at,null,'unrelated Highlight group is preserved');
  assert.equal(unrelated.data.title,'Original','unrelated data is not rewritten');

  // Historical Share must be grounded in the original captured room, not a
  // relationship created later. Signed playback activity counts even when a
  // partner was quiet and did not author a chat message.
  fake.reset();
  fake.tables.relations.push({ id:'rel-a-b', user1_id:'user-a', user2_id:'user-b', accepted_at:1, archived_at:null, ended_at:null });
  fake.tables.scrapbook_highlights.push({
    id:'historical-absent-partner', user_id:'user-a', scope:'personal', relation_id:null,
    request_id:'historical-absent-partner', data:{ captureMode:'historical', messages:[{authorAccountId:'user-a'}],
      playbackEvents:[{actorAccountId:'user-a'}], interactionEvents:[] },
    created_at:10, updated_at:20, deleted_at:null
  });
  const blocked = await store.shareHighlight('user-a','historical-absent-partner',{confirmed:true});
  assert.equal(blocked.status,403,'a partner absent from the original capture cannot be added retroactively');
  assert.equal(fake.tables.scrapbook_highlights[0].scope,'personal');
  fake.tables.scrapbook_highlights.push({
    id:'historical-unverified-actor', user_id:'user-a', scope:'personal', relation_id:null,
    request_id:'historical-unverified-actor', data:{ captureMode:'historical', messages:[{authorAccountId:'user-a'}],
      playbackEvents:[{actorAccountId:'user-b'}], interactionEvents:[] },
    created_at:10, updated_at:20, deleted_at:null
  });
  const spoofed = await store.shareHighlight('user-a','historical-unverified-actor',{confirmed:true});
  assert.equal(spoofed.status,403,'an unverified playback actor ID cannot prove original participation');
  assert.equal(fake.tables.scrapbook_highlights.find(row=>row.id==='historical-unverified-actor').scope,'personal');
  fake.tables.scrapbook_highlights.push({
    id:'historical-quiet-partner', user_id:'user-a', scope:'personal', relation_id:null,
    request_id:'historical-quiet-partner', data:{ captureMode:'historical', messages:[{authorAccountId:'user-a'}],
      playbackEvents:[{actorAccountId:'user-a'},{actorAccountId:'user-b',participantVerified:true}], interactionEvents:[] },
    created_at:11, updated_at:21, deleted_at:null
  });
  const quietPartner = await store.shareHighlight('user-a','historical-quiet-partner',{confirmed:true});
  assert.equal(quietPartner.ok,true,'a quiet partner with original signed playback participation is not falsely rejected');
  assert.equal(quietPartner.highlight.scope,'shared');

  console.log('Highlights logical management tests: PASS (historical context, mirror edits, hide/unhide, request/decline/cancel/approve, stale CAS, unrelated-row preservation)');
})().catch(error => { console.error(error); process.exitCode = 1; });
