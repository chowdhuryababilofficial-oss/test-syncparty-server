'use strict';
const assert=require('node:assert/strict');
process.env.HIGHLIGHT_SIGNING_SECRET='test-only-highlight-secret';
const fake=require('./fake-supabase');
const supabasePath=require.resolve('../supabase');
require.cache[supabasePath]={id:supabasePath,filename:supabasePath,loaded:true,exports:fake};
for(const name of ['../auth-store','../scrapbook-store'])delete require.cache[require.resolve(name)];
const {signHighlightMessage,signHighlightInteraction}=require('../highlight-proof');
const store=require('../scrapbook-store');

const at=Date.now();
const mediaSnapshot={mediaId:'got-s2e4',sourceKey:'got-s2e4',title:'Game of Thrones',platform:'netflix',season:2,episode:4,
  positionSeconds:852.3,durationSeconds:3600,paused:false,artwork:null,sourceUrl:'https://www.netflix.com/title/123'};
const message={messageId:'legacy-range-message',authorId:'member-a',authorAccountId:'user-a',name:'Alex',avatar:'🙂',color:'#8877aa',
  authorName:'Alex',authorAvatar:'🙂',authorColor:'#8877aa',sentAt:at,text:'That was unexpected.',replyTo:null,mediaSnapshot,
  highlightRoom:'ROOM01',highlightConsent:true,positionSeconds:852.3,mediaId:'got-s2e4',reactions:{}};
message.highlightProof=signHighlightMessage(message);
const seekProofInput={kind:'highlight-seek',eventId:'legacy-seek-event',highlightRoom:'ROOM01',id:'member-b',actorAccountId:'user-b',
  name:'Maya',avatar:'🐼',sentAt:at+2000,highlightConsent:true,fromSeconds:1180,toSeconds:1100};
const seek={eventId:seekProofInput.eventId,type:'seek',actorId:seekProofInput.id,actorAccountId:seekProofInput.actorAccountId,
  actorName:seekProofInput.name,actorAvatar:seekProofInput.avatar,sentAt:seekProofInput.sentAt,positionSeconds:1100,
  segmentIndex:0,highlightConsent:true,highlightRoom:'ROOM01',fromSeconds:1180,toSeconds:1100,
  highlightInteractionProof:signHighlightInteraction(seekProofInput)};
const input={requestId:'hl_legacy_range_relay_12345678',title:'',note:'',createdBy:'member-a',createdByName:'Alex',
  captureMode:'ongoing',createdAt:at,media:{mediaId:'got-s2e4',title:'Game of Thrones',platform:'netflix',season:2,episode:4,
    sourceUrl:'https://www.netflix.com/title/123',durationSeconds:3600},
  segments:[{mediaId:'got-s2e4',startSeconds:851.298,endSeconds:893.629,startedAt:at,endedAt:at+30000}],
  messages:[message],playbackEvents:[{type:'pause',eventId:'pause-event-1',actorId:'member-a',actorAccountId:'user-a',actorName:'Alex',
    actorAvatar:'🙂',segmentIndex:0,positionSeconds:1100,sentAt:at+1000}],interactionEvents:[seek]};

const shortRange=store.normalizeHighlightRecord(input);
assert.equal(shortRange.messages.length,1,'the valid message survives a legacy short segment');
assert.equal(shortRange.playbackEvents.length,0,'the out-of-range optional playback event is dropped, not stored');
assert.equal(shortRange.interactionEvents.length,0,'the out-of-range optional seek event is dropped, not stored');
const corrected={...input,segments:input.segments.map(segment=>({...segment,endSeconds:1180}))};
const normalized=store.normalizeHighlightRecord(corrected);
assert.equal(normalized.segments[0].endSeconds,1180,'corrected segment includes the remote seek origin');
assert.equal(normalized.messages[0].positionSeconds,852.3,'signed message timestamp is preserved');
assert.equal(normalized.playbackEvents.length,1,'playback event is retained after validation');
assert.equal(normalized.playbackEvents[0].positionSeconds,1100,'playback event timestamp is not rewritten');
assert.equal(normalized.interactionEvents.length,1,'signed seek event remains in the saved Highlight');
assert.equal(normalized.interactionEvents[0].fromSeconds,1180,'signed seek origin is preserved');
assert.equal(normalized.interactionEvents[0].toSeconds,1100,'signed seek target is preserved');
assert.equal(normalized.interactionEvents[0].highlightInteractionProof,seek.highlightInteractionProof,'relay-issued proof is byte-for-byte unchanged');
console.log('Relay legacy range regression: PASS (original short range keeps messages and drops only the out-of-range events; repaired payload accepted with original signed message, playback event, and seek proof intact)');
