const assert = require('assert');
process.env.HIGHLIGHT_SIGNING_SECRET = 'test-only-highlight-secret';
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store']) delete require.cache[require.resolve(name)];
const { signHighlightMessage } = require('../highlight-proof');
const store = require('../scrapbook-store');
function makeInput(requestId, extra = {}) {
  const sentAt = Date.now();
  const message = {
    messageId:'message-'+requestId, authorId:'member-a', authorAccountId:'user-a',
    name:'Alex', avatar:'🙂', color:'#8877aa', authorName:'Alex', authorAvatar:'🙂',
    authorColor:'#8877aa', sentAt, text:'This is getting interesting!', replyTo:null,
    mediaSnapshot:{mediaId:'got-s3e9',sourceKey:'got-s3e9',title:'Game of Thrones',platform:'netflix',season:3,episode:9,
      positionSeconds:2536,durationSeconds:3500,paused:false,artwork:null,sourceUrl:'https://www.netflix.com/title/123'},
    highlightRoom:'ROOM01',highlightConsent:true,positionSeconds:2536,mediaId:'got-s3e9',reactions:{'😂':1}
  };
  message.highlightProof = signHighlightMessage(message);
  return {
    requestId,title:'The Red Wedding',note:'',createdBy:'member-a',createdByName:'Alex',captureMode:'historical',createdAt:sentAt,
    media:{mediaId:'got-s3e9',title:'Game of Thrones',platform:'netflix',season:3,episode:9,sourceUrl:'https://www.netflix.com/title/123'},
    segments:[{mediaId:'got-s3e9',startSeconds:2536,endSeconds:2560,startedAt:sentAt,endedAt:sentAt+24000}],
    playbackEvents:[],interactionEvents:[],messages:[message],...extra
  };
}
(async()=>{
  fake.reset();
  fake.tables.relations.push({id:'rel-a-b',user1_id:'user-a',user2_id:'user-b',created_at:Date.now(),accepted_at:Date.now(),archived_at:null,ended_at:null});

  // Client relationship lookup timed out, but the authenticated server can
  // still resolve the one active relationship. The stored row must reference
  // that relationship, not merely carry scope='shared' with a NULL relation.
  const input = makeInput('hl_missing_relation_hint_123',{storyLookupStatus:'unavailable'});
  const saved = await store.createHighlight('user-a',input);
  assert.strictEqual(saved.shared,true);
  assert.strictEqual(saved.highlight.scope,'shared');
  assert.strictEqual(saved.highlight.relationId,'rel-a-b');
  assert.strictEqual((await store.listHighlights('user-a','personal')).some(x=>x.requestId===input.requestId),false);
  const partnerRows = await store.listHighlights('user-b','shared');
  assert.strictEqual(partnerRows.filter(x=>x.requestId===input.requestId).length,1,
    'partner reads exactly the same single shared Highlight after refresh');
  assert.strictEqual((await store.createHighlight('user-a',input)).duplicate,true,'retry remains idempotent');

  // A first attempt from an older/uncertain client may already have landed in
  // personal scope. A later retry with an uncertain lookup must promote that
  // same row to the active relationship, not write a NULL relation_id.
  const retryable = makeInput('hl_personal_then_shared_retry_123');
  const firstPersonal = await store.createHighlight('user-a',retryable);
  assert.strictEqual(firstPersonal.highlight.scope,'personal');
  const promoted = await store.createHighlight('user-a',{...retryable,storyLookupStatus:'unavailable'});
  assert.strictEqual(promoted.highlight.scope,'shared');
  assert.strictEqual(promoted.highlight.relationId,'rel-a-b');
  assert.strictEqual((await store.listHighlights('user-b','shared')).filter(x=>x.requestId===retryable.requestId).length,1);

  // A stale non-empty relationship ID must NOT be silently redirected to the
  // current relationship; it remains private rather than leaking into a new Story.
  const stale = makeInput('hl_stale_relation_hint_123',{relationId:'rel-old-story',storyLookupStatus:'unavailable'});
  const staleSaved = await store.createHighlight('user-a',stale);
  assert.strictEqual(staleSaved.highlight.scope,'personal');
  assert.strictEqual(staleSaved.highlight.relationId,null);
  assert.strictEqual((await store.listHighlights('user-b','shared')).some(x=>x.requestId===stale.requestId),false);
  console.log('Our Story shared-highlight fallback tests: PASS (server-side active relation resolution, partner visibility, single canonical row, retry idempotency, stale-relation privacy)');
})().catch(error=>{console.error(error);process.exitCode=1;});
