'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
process.env.HIGHLIGHT_SIGNING_SECRET='test-only-highlight-secret';
const fake=require('./fake-supabase');
const supabasePath=require.resolve('../supabase');
require.cache[supabasePath]={id:supabasePath,filename:supabasePath,loaded:true,exports:fake};
for(const name of ['../auth-store','../scrapbook-store'])delete require.cache[require.resolve(name)];
const {signHighlightMessage}=require('../highlight-proof');
const store=require('../scrapbook-store');

(async()=>{
  fake.reset();
  const sentAt=Date.now();
  const mediaSnapshot={mediaId:'got-s2e4',sourceKey:'got-s2e4',title:'Game of Thrones',platform:'netflix',season:2,episode:4,
    positionSeconds:852,durationSeconds:3600,paused:false,artwork:null,sourceUrl:'https://www.netflix.com/title/123'};
  const message={messageId:'legacy-share-message',authorId:'member-a',authorAccountId:'user-a',name:'Alex',avatar:'🙂',color:'#8877aa',
    authorName:'Alex',authorAvatar:'🙂',authorColor:'#8877aa',sentAt,text:'Keep this scene.',replyTo:null,mediaSnapshot,
    highlightRoom:'ROOM01',highlightConsent:true,positionSeconds:852,mediaId:'got-s2e4',reactions:{}};
  message.highlightProof=signHighlightMessage(message);
  const capture={requestId:'hl_legacy_softdelete_retry_12345678',title:'',note:'',createdBy:'member-a',createdByName:'Alex',
    captureMode:'historical',createdAt:sentAt,media:{mediaId:'got-s2e4',title:'Game of Thrones',platform:'netflix',season:2,episode:4,
      sourceUrl:'https://www.netflix.com/title/123'},
    segments:[{mediaId:'got-s2e4',startSeconds:851,endSeconds:860,startedAt:sentAt,endedAt:sentAt+9000}],
    messages:[message],playbackEvents:[],interactionEvents:[]};
  const personal=await store.createHighlight('user-a',capture);
  assert.equal(personal.highlight.scope,'personal');
  fake.tables.relations.push({id:'rel-a-b',user1_id:'user-a',user2_id:'user-b',created_at:sentAt,accepted_at:sentAt,archived_at:null,ended_at:null});
  const legacyRequestId='hl_share_'+crypto.createHash('sha256').update(`user-a|${capture.requestId}|rel-a-b`).digest('hex').slice(0,48);
  fake.tables.scrapbook_highlights.push({id:'hl_existing_shared_twin',user_id:'user-a',scope:'shared',relation_id:'rel-a-b',
    request_id:legacyRequestId,data:{...personal.highlight.data,sharedFromRequestId:capture.requestId},
    created_at:sentAt,updated_at:sentAt,deleted_at:null});
  const firstRetry=await store.createHighlight('user-a',{...capture,relationId:'rel-a-b',legacyShareRecovery:true});
  assert.equal(firstRetry.shared,true,'first retry discovers and retains the legacy shared twin');
  assert.equal(firstRetry.highlight.id,'hl_existing_shared_twin');
  const personalRow=fake.tables.scrapbook_highlights.find(row=>row.request_id===capture.requestId);
  assert(personalRow.deleted_at,'legacy personal row is soft-deleted after promotion is reconciled');
  const beforeCount=fake.tables.scrapbook_highlights.length;
  const beforeUpdatedAt=fake.tables.scrapbook_highlights.find(row=>row.id==='hl_existing_shared_twin').updated_at;

  const repeatedRetry=await store.createHighlight('user-a',{...capture,relationId:'rel-a-b',legacyShareRecovery:true});
  assert.equal(repeatedRetry.duplicate,true);
  assert.equal(repeatedRetry.shared,true,'retry after personal soft-delete is resolved to the existing Our Story copy');
  assert.equal(repeatedRetry.highlight.id,'hl_existing_shared_twin','the tombstoned personal row is not returned');
  assert.equal(fake.tables.scrapbook_highlights.length,beforeCount,'repeat retry does not insert another Highlight');
  assert.equal(fake.tables.scrapbook_highlights.find(row=>row.id==='hl_existing_shared_twin').updated_at,beforeUpdatedAt,
    'legacy recovery performs no repeat update/write');

  // Some legacy shared copies (notably the other partner's counterpart) have
  // no personal row under the original request ID. A prior-attempt retry must
  // also find that synthetic shared twin rather than inserting a duplicate.
  const partnerOnlyCapture={...capture,requestId:'hl_legacy_partner_copy_12345678'};
  const partnerOnlySynthetic='hl_share_'+crypto.createHash('sha256')
    .update(`user-a|${partnerOnlyCapture.requestId}|rel-a-b`).digest('hex').slice(0,48);
  fake.tables.scrapbook_highlights.push({id:'hl_partner_only_shared_twin',user_id:'user-a',scope:'shared',relation_id:'rel-a-b',
    request_id:partnerOnlySynthetic,data:{...personal.highlight.data,requestId:partnerOnlyCapture.requestId},
    created_at:sentAt,updated_at:sentAt,deleted_at:null});
  const beforePartnerCount=fake.tables.scrapbook_highlights.length;
  const partnerOnlyRetry=await store.createHighlight('user-a',{...partnerOnlyCapture,relationId:'rel-a-b',legacyShareRecovery:true});
  assert.equal(partnerOnlyRetry.shared,true,'missing personal row is reconciled to the existing legacy shared twin');
  assert.equal(partnerOnlyRetry.highlight.id,'hl_partner_only_shared_twin');
  assert.equal(fake.tables.scrapbook_highlights.length,beforePartnerCount,'no duplicate row is inserted for the partner-only legacy copy');

  // Fresh captures must not pay for the legacy recovery lookup.
  fake.queryLog.length=0;
  const freshCapture={...capture,requestId:'hl_fresh_shared_save_12345678',relationId:'rel-a-b'};
  const freshSave=await store.createHighlight('user-a',freshCapture);
  assert.equal(freshSave.shared,false,'a fresh historical capture remains personal until its owner explicitly shares it');
  assert.equal(freshSave.highlight.scope,'personal');
  const highlightSelects=fake.queryLog.filter(item=>item.table==='scrapbook_highlights'&&item.op==='select').length;
  assert.equal(highlightSelects,1,'fresh saves perform only the existing request-id lookup, not the legacy synthetic-key lookup');

  console.log('Legacy shared retry idempotency: PASS (explicit legacy-share retries resolve existing twins; soft-deleted/no-row recovery is idempotent; fresh historical captures remain private)');
})().catch(error=>{console.error(error);process.exitCode=1;});
