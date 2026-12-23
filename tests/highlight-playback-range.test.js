'use strict';
const assert = require('node:assert/strict');
process.env.HIGHLIGHT_SIGNING_SECRET = 'test-only-highlight-secret';
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store']) delete require.cache[require.resolve(name)];
const { signHighlightMessage, signHighlightInteraction } = require('../highlight-proof');
const store = require('../scrapbook-store');

const sentAt = Date.now();
const mediaSnapshot = {
  mediaId:'got-s3e9', sourceKey:'got-s3e9', title:'Game of Thrones', platform:'netflix',
  season:3, episode:9, positionSeconds:2536, durationSeconds:3500, paused:false,
  artwork:null, sourceUrl:'https://www.netflix.com/title/123'
};
const message = {
  messageId:'message-remote-range', authorId:'member-a', authorAccountId:'user-a',
  name:'Alex', avatar:'🙂', color:'#8877aa', authorName:'Alex', authorAvatar:'🙂',
  authorColor:'#8877aa', sentAt, text:'The scene is moving!', replyTo:null, mediaSnapshot,
  highlightRoom:'ROOM01', highlightConsent:true, positionSeconds:2536, mediaId:'got-s3e9',
  segmentIndex:0, reactions:{}
};
message.highlightProof = signHighlightMessage(message);
const playbackProofInput = {
  kind:'playback-state', eventId:'playback_remote_pause123', highlightRoom:'ROOM01',
  id:'member-b', actorAccountId:'user-b', name:'Maya', avatar:'🐼',
  highlightConsent:true, sentAt:sentAt+1000
};
const playbackEvent = {
  type:'pause', eventId:playbackProofInput.eventId, actorId:playbackProofInput.id,
  actorAccountId:playbackProofInput.actorAccountId, actorName:playbackProofInput.name,
  actorAvatar:playbackProofInput.avatar, highlightConsent:true, highlightRoom:'ROOM01',
  sentAt:playbackProofInput.sentAt, positionSeconds:2680, segmentIndex:0,
  highlightInteractionProof:signHighlightInteraction(playbackProofInput)
};
const seekProofInput = {
  kind:'highlight-seek', eventId:'event-remote-seek', highlightRoom:'ROOM01',
  id:'member-b', actorAccountId:'user-b', name:'Maya', avatar:'🐼',
  sentAt:sentAt+2000, highlightConsent:true, fromSeconds:2680, toSeconds:2710
};
const interactionEvent = {
  eventId:seekProofInput.eventId, type:'seek', actorId:seekProofInput.id,
  actorAccountId:seekProofInput.actorAccountId, actorName:seekProofInput.name,
  actorAvatar:seekProofInput.avatar, sentAt:seekProofInput.sentAt,
  positionSeconds:2710, segmentIndex:0, highlightConsent:true, highlightRoom:'ROOM01',
  fromSeconds:2680, toSeconds:2710,
  highlightInteractionProof:signHighlightInteraction(seekProofInput)
};
const base = {
  requestId:'hl_remote_range_integration_123', title:'', note:'', createdBy:'member-a',
  createdByName:'Alex', captureMode:'ongoing', createdAt:sentAt,
  media:{mediaId:'got-s3e9',title:'Game of Thrones',platform:'netflix',season:3,episode:9},
  segments:[{mediaId:'got-s3e9',startSeconds:2536,endSeconds:2560,startedAt:sentAt,endedAt:sentAt+3000}],
  messages:[message], playbackEvents:[playbackEvent], interactionEvents:[interactionEvent]
};

const uncorrected = store.normalizeHighlightRecord(structuredClone(base));
assert.equal(uncorrected.messages.length,1,'the valid message is kept when optional remote events fall outside the saved segment');
assert.equal(uncorrected.playbackEvents.length,0,'an out-of-range remote pause is dropped, not stored');
assert.equal(uncorrected.interactionEvents.length,0,'an out-of-range remote seek is dropped, not stored');
const corrected = structuredClone(base);
corrected.segments[0].endSeconds = 2710;
const normalized = store.normalizeHighlightRecord(corrected);
assert.equal(normalized.segments[0].endSeconds,2710,'one continuous range covers the latest remote seek position');
assert.equal(normalized.playbackEvents[0].positionSeconds,2680,'signed remote pause is preserved');
assert.equal(normalized.interactionEvents[0].positionSeconds,2710,'signed remote seek destination is preserved');
assert.equal(normalized.messages[0].segmentIndex,0,'message segment assignment remains unchanged');
assert.equal(normalized.playbackEvents[0].segmentIndex,0,'playback event segment assignment remains unchanged');
assert.equal(normalized.interactionEvents[0].segmentIndex,0,'interaction event segment assignment remains unchanged');
console.log('Highlight playback range integration: PASS (out-of-range optional events dropped without losing messages, corrected continuous range accepted, relay-signed remote playback and seek evidence preserved)');
