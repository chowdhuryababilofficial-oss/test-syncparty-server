const assert = require('assert');
const nodeCrypto = require('crypto');
process.env.HIGHLIGHT_SIGNING_SECRET = 'test-only-highlight-secret';
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store']) delete require.cache[require.resolve(name)];
const { signHighlightMessage, verifyHighlightMessage, signHighlightInteraction, verifyHighlightInteraction,
  signHighlightRoomStartProof, verifyHighlightRoomStartProof } = require('../highlight-proof');
const store = require('../scrapbook-store');
function makeMessage(messageId='message-1', authorId='member-a') {
  const mediaSnapshot = { mediaId:'got-s3e9', sourceKey:'got-s3e9', title:'Game of Thrones', platform:'netflix', season:3, episode:9, positionSeconds:2536, durationSeconds:3500, paused:false, artwork:null, sourceUrl:'https://www.netflix.com/title/123' };
  const m = { messageId, authorId, authorAccountId:authorId==='member-a'?'user-a':'user-b', name:authorId==='member-a'?'Alex':'Maya', avatar:'🙂', color:'#8877aa', authorName:authorId==='member-a'?'Alex':'Maya', authorAvatar:'🙂', authorColor:'#8877aa', sentAt:Date.now(), text:'This is getting interesting!', replyTo:null, mediaSnapshot, highlightRoom:'ROOM01', highlightConsent:true, positionSeconds:2536, mediaId:'got-s3e9', reactions:{'😂':1} };
  m.highlightProof=signHighlightMessage(m); return m;
}
function makeInteraction(type='quick-reaction', fields={}) {
  const kind = type === 'quick-reaction' ? 'reaction' : type === 'message-reaction' ? 'messageReaction' :
    type === 'typing-start' || type === 'typing-stop' ? 'typing' : 'highlight-seek';
  const signed = {
    kind, eventId:fields.eventId || `event-${type}-${Math.random().toString(36).slice(2,8)}`,
    highlightRoom:'ROOM01', id:'member-b', actorAccountId:'user-b', name:'Maya', avatar:'🐼',
    sentAt:fields.sentAt || Date.now(), highlightConsent:true,
    emoji:fields.emoji || (type.includes('reaction') ? '😂' : undefined),
    messageId:fields.messageId || (type === 'message-reaction' ? 'message-1' : undefined),
    action:fields.action || (type === 'message-reaction' ? 'add' : undefined),
    typing:type === 'typing-start' ? true : type === 'typing-stop' ? false : undefined,
    fromSeconds:fields.fromSeconds, toSeconds:fields.toSeconds
  };
  return {
    eventId:signed.eventId, type, actorId:signed.id, actorAccountId:signed.actorAccountId,
    actorName:signed.name, actorAvatar:signed.avatar, sentAt:signed.sentAt, positionSeconds:fields.positionSeconds ?? signed.toSeconds ?? 2538,
    segmentIndex:0, highlightConsent:true, highlightRoom:signed.highlightRoom,
    emoji:signed.emoji || null, messageId:signed.messageId || null, action:signed.action || null,
    fromSeconds:signed.fromSeconds ?? null, toSeconds:signed.toSeconds ?? null,
    highlightInteractionProof:signHighlightInteraction(signed)
  };
}

function makeApprovedLiveHighlight(requestId='hl_live_approved_123', options={}) {
  const input = makeHighlight(requestId);
  const consentRequestId = options.consentRequestId || 'hl_room_consent_approved_123';
  Object.assign(input, {
    captureMode:'ongoing', relationId:'rel-a-b', createdByAccountId:'user-a',
    highlightRoom:'ROOM01', roomConsentVersion:1, roomConsentRequestId:consentRequestId
  });
  input.roomConsentProof = signHighlightRoomStartProof({
    room:'ROOM01', consentRequestId, captureRequestId:requestId,
    initiatorClientId:'member-a', initiatorAccountId:'user-a', mediaId:'got-s3e9',
    approvedAt:Date.now(),
    participantSnapshot:(options.participantClientIds || ['member-a','member-b','member-c']).map((clientId,index) => ({
      clientId,
      accountId:(options.participantAccountIds || ['user-a','user-b','user-c'])[index] || null
    }))
  });
  return input;
}

function makeHighlight(requestId='hl_123456789abc') {
  const message=makeMessage(); message.segmentIndex=0;
  const interactionEvents = [
    makeInteraction('quick-reaction',{eventId:'ev-quick',emoji:'🔥',positionSeconds:2537}),
    makeInteraction('message-reaction',{eventId:'ev-message-reaction',messageId:'message-1',emoji:'❤️',positionSeconds:2538}),
    makeInteraction('typing-start',{eventId:'ev-typing-start',positionSeconds:2539}),
    makeInteraction('typing-stop',{eventId:'ev-typing-stop',positionSeconds:2540}),
    makeInteraction('seek',{eventId:'ev-seek',fromSeconds:2539,toSeconds:2546,positionSeconds:2546})
  ];
  return { requestId, title:'The Red Wedding', note:'', createdBy:'member-a', createdByName:'Alex', captureMode:'historical', createdAt:Date.now(), media:{mediaId:'got-s3e9',title:'Game of Thrones',platform:'netflix',season:3,episode:9,sourceUrl:'https://www.netflix.com/title/123'}, segments:[{mediaId:'got-s3e9',startSeconds:2536,endSeconds:2560,startedAt:message.sentAt,endedAt:message.sentAt+24000}], playbackEvents:[{type:'pause',actorId:'member-a',actorAccountId:'user-a',actorName:'Alex',actorAvatar:'🦊',segmentIndex:0,positionSeconds:2540,sentAt:message.sentAt+1000},{type:'resume',actorId:'member-b',actorAccountId:'user-b',actorName:'Maya',actorAvatar:'🐼',segmentIndex:0,positionSeconds:2540,sentAt:message.sentAt+5000}], interactionEvents, messages:[message] };
}
(async()=>{
  fake.reset();
  const signed=makeMessage();
  assert.strictEqual(verifyHighlightMessage(signed),true,'relay signature verifies for the original payload');
  assert.strictEqual(verifyHighlightMessage({...signed,text:'tampered message'}),false,'relay signature rejects tampered message text');
  assert.strictEqual(verifyHighlightMessage({...signed,mediaSnapshot:{...signed.mediaSnapshot,positionSeconds:999}}),false,'relay signature rejects tampered playback position');
  const verifiedInteraction = makeInteraction('quick-reaction',{eventId:'verify-interaction',emoji:'🎉',positionSeconds:2537});
  const interactionProofInput = {kind:'reaction',eventId:verifiedInteraction.eventId,highlightRoom:'ROOM01',id:verifiedInteraction.actorId,actorAccountId:verifiedInteraction.actorAccountId,name:verifiedInteraction.actorName,avatar:verifiedInteraction.actorAvatar,sentAt:verifiedInteraction.sentAt,highlightConsent:true,emoji:verifiedInteraction.emoji};
  assert.strictEqual(verifyHighlightInteraction(interactionProofInput,verifiedInteraction.highlightInteractionProof),true,'relay signature verifies for a consented reaction event');
  assert.strictEqual(verifyHighlightInteraction({...interactionProofInput,emoji:'💀'},verifiedInteraction.highlightInteractionProof),false,'relay signature rejects a tampered reaction event');
  const roomProof = signHighlightRoomStartProof({ room:'ROOM01', consentRequestId:'hl_room_consent_proof_123',
    captureRequestId:'hl_capture_proof_123', initiatorClientId:'client-a', initiatorAccountId:'user-a',
    mediaId:'got-s3e9', approvedAt:Date.now(), participantSnapshot:[
      {clientId:'client-a',accountId:'user-a'},{clientId:'client-b',accountId:'user-b'}
    ] });
  assert(verifyHighlightRoomStartProof(roomProof)?.participantAccountIds.includes('user-b'),
    'relay approval proof cryptographically records the unanimous pair membership');
  assert.deepStrictEqual(verifyHighlightRoomStartProof(roomProof)?.participantSnapshot, [
    {clientId:'client-a',accountId:'user-a'},{clientId:'client-b',accountId:'user-b'}
  ], 'the signed approval preserves exact client-to-account identity pairs');
  assert.strictEqual(verifyHighlightRoomStartProof(roomProof + 'x'),null,
    'tampering with the room approval proof is rejected');
  const forged=makeHighlight('hl_forged12345'); forged.messages[0].highlightProof='v1.forged';
  assert.throws(()=>store.normalizeHighlightRecord(forged),/valid relay-issued/,'forged opt-in is rejected');
  const mixedMedia=makeHighlight('hl_mixedmedia123');
  const otherMediaMessage=makeMessage('message-2');
  otherMediaMessage.mediaSnapshot={...otherMediaMessage.mediaSnapshot,mediaId:'different-episode',sourceKey:'different-episode'};
  otherMediaMessage.highlightProof=signHighlightMessage(otherMediaMessage);
  mixedMedia.messages.push(otherMediaMessage);
  assert.throws(()=>store.normalizeHighlightRecord(mixedMedia),/different media identity/,'server rejects signed messages from another title');
  const mixedRoom=makeHighlight('hl_mixedroom123');
  const otherRoomMessage=makeMessage('message-3'); otherRoomMessage.highlightRoom='ROOM02'; otherRoomMessage.highlightProof=signHighlightMessage(otherRoomMessage);
  mixedRoom.messages.push(otherRoomMessage);
  assert.throws(()=>store.normalizeHighlightRecord(mixedRoom),/different rooms/,'server rejects messages from another room');
  const mismatchedPosition=makeHighlight('hl_badposition123'); mismatchedPosition.messages[0].positionSeconds=2600;
  assert.throws(()=>store.normalizeHighlightRecord(mismatchedPosition),/inconsistent playback timestamp/,'server rejects a modified playback timestamp');
  const missingPosition=makeHighlight('hl_missingtime123');
  missingPosition.messages[0].positionSeconds=null;
  missingPosition.messages[0].mediaSnapshot={...missingPosition.messages[0].mediaSnapshot,positionSeconds:null};
  missingPosition.messages[0].highlightProof=signHighlightMessage(missingPosition.messages[0]);
  assert.throws(()=>store.normalizeHighlightRecord(missingPosition),/inconsistent playback timestamp/,'server does not reinterpret missing timestamps as zero');
  const unknownSeason=makeHighlight('hl_unknownseason123'); unknownSeason.media.season=null;
  assert.strictEqual(store.normalizeHighlightRecord(unknownSeason).media.season,null,'unknown season stays unknown');
  const specialSeason=makeHighlight('hl_specialseason123'); specialSeason.media.season=0;
  assert.strictEqual(store.normalizeHighlightRecord(specialSeason).media.season,0,'season zero remains a valid Specials season');
  const input=makeHighlight();
  const first=await store.createHighlight('user-a',input);
  assert.strictEqual(first.duplicate,false);
  assert.strictEqual(first.highlight.data.playbackEvents.length,2,'pause/resume events survive server normalization and persistence');
  assert.strictEqual(first.highlight.data.playbackEvents[0].actorName, 'Alex', 'playback system actor survives server normalization');
  assert.strictEqual(first.highlight.data.playbackEvents[0].actorAccountId, 'user-a', 'playback actor account identity survives normalization');
  assert.strictEqual(first.highlight.data.playbackEvents[0].actorAvatar, '🦊', 'point-in-time playback actor avatar survives normalization');
  const signedPlayback = makeHighlight('hl_signed_playback_123');
  const playbackAt = Date.now() + 10000;
  const playbackActor = {kind:'playback-state',eventId:'playback_command_test123',highlightRoom:'ROOM01',
    id:'member-a',actorAccountId:'user-a',name:'Alex',avatar:'🦊',highlightConsent:true,sentAt:playbackAt};
  signedPlayback.playbackEvents.push({type:'pause',eventId:playbackActor.eventId,actorId:playbackActor.id,
    actorAccountId:playbackActor.actorAccountId,actorName:playbackActor.name,actorAvatar:playbackActor.avatar,
    highlightConsent:true,highlightRoom:playbackActor.highlightRoom,sentAt:playbackAt,positionSeconds:2541,
    segmentIndex:0,highlightInteractionProof:signHighlightInteraction(playbackActor)});
  assert(store.normalizeHighlightRecord(signedPlayback).playbackEvents.some(event=>event.actorAccountId==='user-a'&&event.actorAvatar==='🦊'),
    'relay-signed pause/resume actor identity is accepted and retained');
  const forgedPlayback = {...signedPlayback,playbackEvents:signedPlayback.playbackEvents.map(event=>
    event.eventId===playbackActor.eventId ? {...event,actorName:'Impostor'} : event)};
  const forgedNormalized=store.normalizeHighlightRecord(forgedPlayback);
  assert(!forgedNormalized.playbackEvents.some(event=>event.actorName==='Impostor'||event.participantVerified===true),
    'tampering with relay-signed playback actor identity: the forged event is dropped and never stored');
  assert.strictEqual(forgedNormalized.messages.length,signedPlayback.messages.length,
    'a forged optional playback event never invalidates the otherwise valid messages');
  // The client does not send a consent flag; relay validity comes only from the HMAC (which covers highlightConsent:true).
  const clientShaped=makeHighlight('hl_client_shaped_playback_1');
  const csAt=Date.now()+12000;
  const csActor={...playbackActor,eventId:'playback_command_client1',sentAt:csAt};
  clientShaped.playbackEvents.push({type:'pause',eventId:csActor.eventId,actorId:csActor.id,actorAccountId:csActor.actorAccountId,
    actorName:csActor.name,actorAvatar:csActor.avatar,sentAt:csAt,positionSeconds:2541,segmentIndex:0,
    highlightInteractionProof:signHighlightInteraction(csActor)});
  assert(store.normalizeHighlightRecord(clientShaped).playbackEvents.some(event=>event.positionSeconds===2541&&event.participantVerified===true),
    'real client-shaped relay-signed playback event (no consent flag, no room) verifies from the signature alone');
  const unsignedPlayback={...clientShaped,playbackEvents:clientShaped.playbackEvents.map(event=>
    event.eventId===csActor.eventId ? {...event,highlightInteractionProof:null,highlightConsent:true} : event)};
  assert(!store.normalizeHighlightRecord(unsignedPlayback).playbackEvents.some(event=>event.positionSeconds===2541),
    'a client-asserted highlightConsent:true without a relay signature is not accepted');
  assert.strictEqual(first.highlight.data.createdBy, 'member-a', 'highlight creator identity survives server normalization');
  assert.strictEqual(first.highlight.data.createdByName, 'Alex', 'highlight creator display name survives server normalization');
  assert.strictEqual(first.highlight.data.messages[0].playbackPaused,false,'message pause state is derived from signed media snapshot');
  assert.strictEqual(first.highlight.data.interactionEvents.length,5,'quick reactions, message reactions, typing, and seek events are persisted');
  assert.strictEqual(first.highlight.data.interactionEvents[0].actorAvatar,'🐼','relay-signed actor avatars survive server normalization');
  const badInteraction=makeHighlight('hl_forged_interaction_123');
  badInteraction.interactionEvents[0].emoji='💀';
  const badInteractionNormalized=store.normalizeHighlightRecord(badInteraction);
  assert.strictEqual(badInteractionNormalized.interactionEvents.length,makeHighlight('hl_ref_interaction_1234').interactionEvents.length-1,
    'a tampered interaction event is dropped and never stored');
  assert(!badInteractionNormalized.interactionEvents.some(event=>event.emoji==='💀'),'tampered interaction content is not retained');
  assert.strictEqual(badInteractionNormalized.messages.length,badInteraction.messages.length,'tampered optional interaction never invalidates valid messages');
  const retry=await store.createHighlight('user-a',input);
  assert.strictEqual(retry.duplicate,true,'idempotent request returns original record');
  assert.strictEqual((await store.listHighlights('user-a','personal')).length,1);
  assert.strictEqual((await store.listHighlights('user-b','personal')).length,0,'private record is not visible to another account');
  fake.tables.relations.push({id:'rel-a-b',user1_id:'user-a',user2_id:'user-b',created_at:Date.now(),accepted_at:Date.now(),archived_at:null,ended_at:null});

  const missingShareConfirmation=await store.shareHighlight('user-a',first.highlight.id);
  assert.strictEqual(missingShareConfirmation.status,428,'manual sharing requires an explicit confirmation signal');
  const shared=await store.shareHighlight('user-a',first.highlight.id,{confirmed:true});
  assert.strictEqual(shared.ok,true);
  assert.strictEqual(shared.highlight.scope,'shared');
  assert.strictEqual((await store.listHighlights('user-a','personal')).length,0,'sharing moves the Highlight out of My Scrapbook instead of leaving a duplicate');
  assert.strictEqual((await store.listHighlights('user-b','shared')).length,1,'active relationship partner can read explicitly shared Highlight');
  const sharedRetry=await store.shareHighlight('user-a',first.highlight.id,{confirmed:true});
  assert.strictEqual(sharedRetry.duplicate,true,'repeated share does not create a second shared record');

  // Reconcile the exact dual-row pattern created by older releases: when a
  // personal row and its deterministic legacy shared copy both exist, retry
  // keeps the shared row and soft-deletes the personal duplicate.
  const legacyInput = makeHighlight('hl_legacy_pair_123456');
  const legacyPersonal = await store.createHighlight('user-a', legacyInput);
  const legacySharedRequestId = "hl_share_" + nodeCrypto.createHash("sha256")
    .update(`user-a|${legacyInput.requestId}|rel-a-b`).digest("hex").slice(0,48);
  fake.tables.scrapbook_highlights.push({
    id:'hl_legacy_shared_row',user_id:'user-a',scope:'shared',relation_id:'rel-a-b',
    request_id:legacySharedRequestId,data:{...legacyPersonal.highlight.data,sharedFromRequestId:legacyInput.requestId},
    created_at:Date.now(),updated_at:Date.now(),deleted_at:null
  });
  const reconciledLegacy = await store.createHighlight('user-a',{...legacyInput,relationId:'rel-a-b',legacyShareRecovery:true});
  assert.strictEqual(reconciledLegacy.highlight.id,'hl_legacy_shared_row','legacy shared row is retained as the canonical copy');
  assert.strictEqual((await store.listHighlights('user-a','personal')).some(row=>row.id===legacyPersonal.highlight.id),false,
    'legacy personal duplicate is removed from My Scrapbook');
  assert.strictEqual((await store.listHighlights('user-a','shared')).filter(row=>row.id==='hl_legacy_shared_row').length,1,
    'legacy Our Story copy remains visible exactly once');

  // Automatic Our Story persistence writes one shared row directly and
  // remains idempotent across retries.
  const automaticInput = makeApprovedLiveHighlight('hl_auto_story_123456');
  const personalFirst = await store.createHighlight('user-a', { ...automaticInput, relationId:'rel-a-b' });
  assert.strictEqual(personalFirst.shared, true, 'capture with an active relation is stored directly in Our Story');
  assert.strictEqual(personalFirst.highlight.scope, 'shared', 'the saved record itself has shared scope');
  assert.strictEqual((await store.listHighlights('user-a','personal')).length, 0, 'shared capture does not create a personal Scrapbook copy');
  const automaticRetry = await store.createHighlight('user-a', { ...automaticInput, relationId:'rel-a-b' });
  assert.strictEqual(automaticRetry.duplicate, true, 'retry reuses the exact same shared Highlight');
  assert.strictEqual(automaticRetry.sharedHighlight.relationId, 'rel-a-b', 'shared copy belongs to the exact captured relation');
  assert.strictEqual(automaticRetry.sharedReason, null, 'successful shared persistence has no failure reason');
  assert.strictEqual((await store.listHighlights('user-b','shared')).length, 3, 'partner sees each distinct shared memory once, including the reconciled legacy row');

  // Three people may watch in one room, but Our Story remains the A+B pair.
  // A third guest's opted-in messages and actions must not leak into that pair's memory.
  const threePersonInput = makeHighlight('hl_three_person_story_123');
  const partnerMessage = makeMessage('message-partner','member-b');
  const guestMessage = makeMessage('message-guest','member-c');
  guestMessage.authorAccountId = 'user-c';
  guestMessage.highlightProof = signHighlightMessage(guestMessage);
  threePersonInput.messages.push(partnerMessage, guestMessage);
  threePersonInput.playbackEvents.push({type:'pause',actorId:'member-c',actorAccountId:'user-c',actorName:'Casey',actorAvatar:'🐱',segmentIndex:0,positionSeconds:2541,sentAt:Date.now()+6000});
  const pairPrivate = await store.createHighlight('user-a', { ...threePersonInput, relationId:'rel-a-b' });
  assert.equal(pairPrivate.highlight.scope,'personal','historical captures never infer a shared destination from the current relationship');
  const pairOnly = await store.shareHighlight('user-a',pairPrivate.highlight.id,{confirmed:true});
  assert.deepStrictEqual(pairOnly.highlight.data.messages.map(message=>message.authorAccountId).sort(), ['user-a','user-b'],
    'an explicitly shared historical Highlight contains only messages from its two relationship members');

  // Shared management uses an explicitly confirmed historical Highlight move.
  const explicitSharedInput = makeHighlight('hl_shared_management_123');
  const explicitPersonal = await store.createHighlight('user-a',{...explicitSharedInput,relationId:'rel-a-b'});
  const explicitShared = await store.shareHighlight('user-a',explicitPersonal.highlight.id,{confirmed:true});
  assert.equal(explicitShared.highlight.scope,'shared','explicit confirmed share moves the Highlight into Our Story');

  // Both relationship members may edit shared presentation metadata, but the
  // captured messages, authorship and timestamps remain immutable.
  const originalMessages = JSON.stringify(explicitShared.highlight.data.messages);
  const editedByPartner = await store.editHighlight('user-b',explicitShared.highlight.id,{
    title:'The moment we laughed',note:'Still makes us laugh.',expectedUpdatedAt:explicitShared.highlight.updatedAt
  });
  assert.equal(editedByPartner.highlight.data.title,'The moment we laughed','partner can edit shared title');
  assert.equal(editedByPartner.highlight.data.note,'Still makes us laugh.','partner can edit shared note');
  assert.equal(JSON.stringify(editedByPartner.highlight.data.messages),originalMessages,'editing presentation never rewrites captured chat');
  const outsiderEdit = await store.editHighlight('user-c',explicitShared.highlight.id,{title:'Intrusion'});
  assert.equal(outsiderEdit.status,404,'non-member cannot edit shared Highlight');
  const outsiderHide = await store.hideSharedHighlight('user-c',explicitShared.highlight.id);
  assert.equal(outsiderHide.status,404,'non-member cannot hide shared Highlight');
  const outsiderRemoval = await store.requestSharedHighlightRemoval('user-c',explicitShared.highlight.id);
  assert.equal(outsiderRemoval.status,404,'non-member cannot request shared Highlight removal');
  const outsiderDirectDelete = await store.removeHighlight('user-c',explicitShared.highlight.id);
  assert.equal(outsiderDirectDelete.removed,false,'legacy direct-delete endpoint does not disclose a shared record to non-members');
  const staleEdit = await store.editHighlight('user-a',explicitShared.highlight.id,{title:'Stale edit',expectedUpdatedAt:explicitShared.highlight.updatedAt});
  assert.equal(staleEdit.status,409,'stale edit is rejected by optimistic concurrency');

  // Hiding is per-member and reversible; it does not remove the shared row.
  await store.hideSharedHighlight('user-a',explicitShared.highlight.id);
  assert.equal((await store.listHighlights('user-a','shared')).some(row=>row.id===explicitShared.highlight.id),false,'hiding removes only this member shared card');
  assert.equal((await store.listHighlights('user-a','shared',{includeHidden:true})).some(row=>row.id===explicitShared.highlight.id&&row.hiddenForUser===true),true,'hidden list mode exposes only the current member hidden marker for restoration');
  assert.equal((await store.listHighlights('user-b','shared')).some(row=>row.id===explicitShared.highlight.id),true,'partner still sees the shared memory');
  await store.unhideSharedHighlight('user-a',explicitShared.highlight.id);
  assert.equal((await store.listHighlights('user-a','shared')).some(row=>row.id===explicitShared.highlight.id),true,'member can restore a hidden memory');

  // Shared deletion requires the other member's explicit approval.
  await assert.rejects(() => store.removeHighlight('user-a',explicitShared.highlight.id), error => error.status === 409,
    'creator cannot bypass mutual approval with the legacy direct-delete endpoint');
  const removalRequest = await store.requestSharedHighlightRemoval('user-a',explicitShared.highlight.id);
  assert.equal(removalRequest.request.status,'pending','requester creates a pending removal request');
  const duplicateRemoval = await store.requestSharedHighlightRemoval('user-a',explicitShared.highlight.id);
  assert.equal(duplicateRemoval.status,409,'a second pending removal request cannot overwrite the first');
  const requesterCancel = await store.cancelSharedHighlightRemoval('user-a',explicitShared.highlight.id);
  assert.equal(requesterCancel.cancelled,true,'requester can cancel their own pending removal request');
  const partnerCancel = await store.cancelSharedHighlightRemoval('user-b',explicitShared.highlight.id);
  assert.equal(partnerCancel.status,404,'the recipient cannot cancel the request on behalf of its requester');
  const cancelledRetry = await store.requestSharedHighlightRemoval('user-a',explicitShared.highlight.id);
  assert.equal(cancelledRetry.request.status,'pending','a cancelled request can be submitted again');
  assert.equal((await store.listSharedHighlightRemovalRequests('user-b')).length,1,'partner can retrieve pending request');
  const unauthorizedDecision = await store.respondSharedHighlightRemoval('user-a',explicitShared.highlight.id,'approve');
  assert.equal(unauthorizedDecision.status,404,'requester cannot approve their own removal request');
  const declined = await store.respondSharedHighlightRemoval('user-b',explicitShared.highlight.id,'decline');
  assert.equal(declined.request.status,'declined','partner may decline shared removal');
  assert.equal((await store.listHighlights('user-a','shared')).some(row=>row.id===explicitShared.highlight.id),true,'decline keeps shared memory visible');
  await store.requestSharedHighlightRemoval('user-a',explicitShared.highlight.id);
  const approved = await store.respondSharedHighlightRemoval('user-b',explicitShared.highlight.id,'approve');
  assert.equal(approved.removed,true,'partner approval removes the shared memory');
  assert.equal((await store.listHighlights('user-a','shared')).some(row=>row.id===explicitShared.highlight.id),false,'approved removal hides shared record from requester');
  assert.equal((await store.listHighlights('user-b','shared')).some(row=>row.id===explicitShared.highlight.id),false,'approved removal hides shared record from partner');
  assert(!pairOnly.highlight.data.playbackEvents.some(event=>event.actorAccountId==='user-c'),
    'third-party playback actions are excluded from the pairwise Our Story');
  const automaticAgain = await store.createHighlight('user-a', { ...automaticInput, relationId:'rel-a-b' });
  assert.strictEqual(automaticAgain.shared, true, 'repeat save confirms the same shared copy');
  assert.strictEqual((await store.listHighlights('user-b','shared')).length, 4, 'automatic sharing is idempotent');
  const wrongRelation = await store.createHighlight('user-a', { ...makeHighlight('hl_wrong_relation_123'), relationId:'rel-not-owned' });
  assert.strictEqual(wrongRelation.shared, false, 'unowned or inactive relation ID cannot create a shared copy');
  assert.strictEqual(wrongRelation.sharedReason, 'historical-capture-requires-explicit-share', 'historical capture remains personal regardless of a client-supplied current relation');
  const firstRemoval=await store.requestSharedHighlightRemoval('user-a',shared.highlight.id);
  assert.strictEqual(firstRemoval.request.status,'pending','shared deletion begins as a partner approval request');
  const deleted=await store.respondSharedHighlightRemoval('user-b',shared.highlight.id,'approve');
  assert.strictEqual(deleted.removed,true,'partner approval soft-deletes the shared Highlight');
  assert.strictEqual((await store.listHighlights('user-b','shared')).length,3,'deleting the first shared Highlight leaves the other pairwise Story Highlights intact');
  const automaticSharedRow = (await store.listHighlights('user-a','shared')).find(row => row.requestId === automaticInput.requestId);
  assert(automaticSharedRow, 'automatic Our Story Highlight remains independently addressable');
  await store.requestSharedHighlightRemoval('user-a',automaticSharedRow.id);
  await store.respondSharedHighlightRemoval('user-b',automaticSharedRow.id,'approve');
  assert.strictEqual((await store.listHighlights('user-b','shared')).length,2,'deleting the first two shared Highlights leaves the legacy and three-person Story Highlights');
  const afterDeleteRetry = await store.createHighlight('user-a', { ...automaticInput, relationId:'rel-a-b' });
  assert.strictEqual(afterDeleteRetry.shared, false, 'a deleted shared copy is not silently resurrected by a duplicate capture retry');
  assert.strictEqual(afterDeleteRetry.sharedReason, 'shared-copy-deleted', 'a deliberately deleted shared copy is reported as terminal and is not retried forever');
  assert.strictEqual((await store.listHighlights('user-b','shared')).length,2, 'deleted Our Story highlight remains deleted after retry');
  assert.strictEqual((await store.listHighlights('user-a','personal')).length,1,'only the unrelated private Highlight remains in My Scrapbook');

  // A user may manually move a private Highlight into Our Story. A later retry
  // must reuse that same row rather than create a second memory.
  const convergeInput = makeHighlight('hl_manual_auto_converge_123');
  const convergePersonal = await store.createHighlight('user-a', convergeInput);
  const manualCopy = await store.shareHighlight('user-a', convergePersonal.highlight.id,{confirmed:true});
  assert.strictEqual(manualCopy.highlight.id, convergePersonal.highlight.id, 'manual sharing moves the original row instead of creating a second copy');
  assert.strictEqual((await store.listHighlights('user-a','personal')).length, 1, 'moved shared memory no longer appears in personal list');
  const autoRetryAfterManual = await store.createHighlight('user-a', { ...convergeInput, relationId:'rel-a-b' });
  assert.strictEqual(autoRetryAfterManual.shared, true, 'automatic retry recognizes the already shared record');
  assert.strictEqual(autoRetryAfterManual.sharedHighlight.id, manualCopy.highlight.id, 'manual and automatic sharing converge on the same row');

  // Older records may contain a streaming-site logo or no usable artwork.
  // Verify that a later list request repairs the existing JSON record through
  // the server's real TMDB metadata resolver, without changing ownership.
  const previousToken = process.env.TMDB_API_TOKEN;
  const previousFetch = global.fetch;
  try {
    delete process.env.TMDB_API_TOKEN;
    const legacyArtwork = makeHighlight('hl_artwork_recovery_123');
    legacyArtwork.media.artwork = 'https://reanime.cz/assets/provider-logo.png';
    legacyArtwork.media.backdrop = 'https://7movies.ac/images/site-logo.png';
    const legacySaved = await store.createHighlight('user-a', legacyArtwork);
    assert.strictEqual(legacySaved.highlight.data.media.artwork, null, 'streaming-site logos are not saved as movie artwork');
    assert.strictEqual(legacySaved.highlight.data.media.backdrop, null, 'streaming-site logos are not saved as backdrops');

    process.env.TMDB_API_TOKEN = 'test-tmdb-token';
    global.fetch = async url => {
      const parsed = new URL(String(url));
      let payload = {};
      if (parsed.pathname === '/3/search/tv') {
        payload = { results:[{ id:1399, name:'Game of Thrones', original_name:'Game of Thrones', first_air_date:'2011-04-17', poster_path:'/got-poster.jpg', backdrop_path:'/got-backdrop.jpg' }] };
      } else if (parsed.pathname === '/3/search/movie') {
        payload = { results:[] };
      } else if (parsed.pathname === '/3/tv/1399') {
        payload = { id:1399, name:'Game of Thrones', first_air_date:'2011-04-17', number_of_seasons:3,
          poster_path:'/got-poster.jpg', backdrop_path:'/got-backdrop.jpg',
          seasons:[{season_number:1,episode_count:10},{season_number:2,episode_count:10},{season_number:3,episode_count:10}] };
      } else if (parsed.pathname === '/3/tv/1399/season/3/episode/9') {
        payload = { id:887, name:'The Rains of Castamere', runtime:55 };
      }
      return { ok:true, status:200, json:async()=>payload };
    };
    const refreshed = await store.listHighlights('user-a','personal');
    const repaired = refreshed.find(row => row.requestId === legacyArtwork.requestId);
    assert(repaired, 'legacy Highlight remains visible after artwork repair');
    assert.strictEqual(repaired.data.media.metadataProvider, 'tmdb');
    assert.strictEqual(repaired.data.media.metadataId, '1399');
    assert.strictEqual(repaired.data.media.artwork, 'https://image.tmdb.org/t/p/w780/got-poster.jpg', 'legacy Highlight receives the canonical TMDB poster');
    assert.strictEqual(repaired.data.media.backdrop, 'https://image.tmdb.org/t/p/w1280/got-backdrop.jpg', 'legacy Highlight receives the canonical TMDB backdrop');
    const persistedArtwork = fake.tables.scrapbook_highlights.find(row => row.request_id === legacyArtwork.requestId);
    assert.strictEqual(persistedArtwork.data.media.artwork, repaired.data.media.artwork, 'resolved artwork is persisted to the existing Highlight row');
  } finally {
    global.fetch = previousFetch;
    if (previousToken == null) delete process.env.TMDB_API_TOKEN;
    else process.env.TMDB_API_TOKEN = previousToken;
  }
  // An ongoing capture without the relay's unanimous room-start proof is
  // rejected at the persistence boundary, even when it requests personal scope.
  const liveWithoutApproval = {
    ...makeHighlight('hl_live_without_approval_123'), captureMode:'ongoing', relationId:null,
    createdByAccountId:'user-a', highlightRoom:'ROOM01', roomConsentVersion:1,
    roomConsentRequestId:'hl_room_consent_without_approval_123'
  };
  await assert.rejects(() => store.createHighlight('user-a', liveWithoutApproval), error => error.status === 403,
    'the API refuses to persist a live Highlight without unanimous in-room proof');
  assert.strictEqual((await store.listHighlights('user-a','personal')).some(row=>row.requestId===liveWithoutApproval.requestId), false,
    'a missing approval cannot leave a cloud personal or shared record');

  // Even a legacy personal live row cannot be moved into Our Story through
  // the manual Share endpoint if it has no unanimous room proof.
  fake.tables.scrapbook_highlights.push({
    id:'legacy-live-no-proof',user_id:'user-a',scope:'personal',relation_id:null,
    request_id:'hl_legacy_live_no_proof_123',data:{...liveWithoutApproval,requestId:'hl_legacy_live_no_proof_123'},
    created_at:Date.now(),updated_at:Date.now(),deleted_at:null
  });
  const blockedShare = await store.shareHighlight('user-a','legacy-live-no-proof',{confirmed:true});
  assert.strictEqual(blockedShare.ok, false, 'manual Share cannot bypass the room approval requirement');
  assert.strictEqual(blockedShare.status, 403);

  const liveApprovalMissingPartner = makeApprovedLiveHighlight('hl_live_missing_partner_123', {
    participantClientIds:['member-a','member-c'], participantAccountIds:['user-a','user-c']
  });
  const blockedPair = await store.createHighlight('user-a', liveApprovalMissingPartner);
  assert.strictEqual(blockedPair.shared, false, 'a signed room approval without the Our Story partner is not enough');
  assert.strictEqual(blockedPair.sharedReason, 'room-consent-required');
  const blockedPairShare = await store.shareHighlight('user-a',blockedPair.highlight.id,{confirmed:true});
  assert.strictEqual(blockedPairShare.status,403,
    'a live capture whose signed snapshots omitted the Our Story partner cannot be manually moved into that relationship');

  const missingConsentRequest = makeApprovedLiveHighlight('hl_live_missing_request_id_123');
  missingConsentRequest.roomConsentRequestId = null;
  await assert.rejects(() => store.createHighlight('user-a', missingConsentRequest), error => error.status === 403,
    'a valid proof without the current consent request ID is rejected');
  const mismatchedConsentRequest = makeApprovedLiveHighlight('hl_live_mismatched_request_id_123');
  mismatchedConsentRequest.roomConsentRequestId = 'hl_room_unrelated_request_123';
  await assert.rejects(() => store.createHighlight('user-a', mismatchedConsentRequest), error => error.status === 403,
    'the current consent request ID must match the signed latest proof');
  const staleTopLevelProof = makeApprovedLiveHighlight('hl_live_stale_latest_proof_123');
  const staleProof = staleTopLevelProof.roomConsentProof;
  const laterProof = signHighlightRoomStartProof({ room:'ROOM01', consentRequestId:'hl_room_later_approval_123',
    captureRequestId:staleTopLevelProof.requestId, initiatorClientId:'member-a', initiatorAccountId:'user-a',
    mediaId:'got-s3e9', approvedAt:Date.now()+1, participantSnapshot:[
      {clientId:'member-a',accountId:'user-a'},{clientId:'member-b',accountId:'user-b'}
    ] });
  staleTopLevelProof.roomConsentApprovals = [staleProof, laterProof];
  await assert.rejects(() => store.createHighlight('user-a', staleTopLevelProof), error => error.status === 403,
    'an older top-level proof cannot be replayed when a newer approval is in the capture history');

  // If the room was approved but the captured chat contains only a guest's
  // eligible message, retain the creator's private capture instead of rejecting
  // the entire cloud save or placing guest content in Our Story.
  const guestOnlyLive = makeApprovedLiveHighlight('hl_live_guest_only_123');
  guestOnlyLive.messages[0].authorId = 'member-c';
  guestOnlyLive.messages[0].authorAccountId = 'user-c';
  guestOnlyLive.messages[0].authorName = guestOnlyLive.messages[0].name = 'Guest';
  guestOnlyLive.messages[0].highlightProof = signHighlightMessage(guestOnlyLive.messages[0]);
  const guestOnlyResult = await store.createHighlight('user-a', guestOnlyLive);
  assert.strictEqual(guestOnlyResult.shared, false, 'guest-only chat is never placed in a pair relationship Highlight');
  assert.strictEqual(guestOnlyResult.highlight.scope, 'personal');
  assert.strictEqual(guestOnlyResult.sharedReason, 'no-relationship-messages');
  assert.strictEqual(guestOnlyResult.highlight.data.messages[0].authorAccountId, 'user-c',
    'the valid personal capture retains its approved guest message');

  // A partner present only in a later resume approval cannot retroactively
  // authorize earlier capture segments that began without that partner.
  const partnerJoinedLate = makeApprovedLiveHighlight('hl_live_partner_joined_late_123', {
    participantClientIds:['member-a','member-c'], participantAccountIds:['user-a','user-c']
  });
  const firstRoundProof = partnerJoinedLate.roomConsentProof;
  const resumedConsentRequestId = 'hl_room_partner_joined_late_resume_123';
  const resumedPartnerProof = signHighlightRoomStartProof({ room:'ROOM01', consentRequestId:resumedConsentRequestId,
    captureRequestId:partnerJoinedLate.requestId, initiatorClientId:'member-a', initiatorAccountId:'user-a',
    mediaId:'got-s3e9', approvedAt:Date.now()+1, participantSnapshot:[
      {clientId:'member-a',accountId:'user-a'},{clientId:'member-b',accountId:'user-b'},{clientId:'member-c',accountId:'user-c'}
    ] });
  partnerJoinedLate.roomConsentRequestId = resumedConsentRequestId;
  partnerJoinedLate.roomConsentProof = resumedPartnerProof;
  partnerJoinedLate.roomConsentApprovals = [firstRoundProof,resumedPartnerProof];
  const partnerJoinedLateResult = await store.createHighlight('user-a',partnerJoinedLate);
  assert.strictEqual(partnerJoinedLateResult.shared,false,
    'a partner who joins only during a later resume cannot authorize the earlier segment for Our Story');
  assert.strictEqual(partnerJoinedLateResult.sharedReason,'room-consent-required');

  // A modified client cannot omit an earlier approval round and submit only a
  // later valid proof: the exact ordered history must match relay memory.
  const truncatedHistory = makeApprovedLiveHighlight('hl_live_truncated_history_123');
  const truncatedFirstProof = truncatedHistory.roomConsentProof;
  const truncatedResumeId = 'hl_room_truncated_resume_123';
  const truncatedLatestProof = signHighlightRoomStartProof({ room:'ROOM01', consentRequestId:truncatedResumeId,
    captureRequestId:truncatedHistory.requestId, initiatorClientId:'member-a', initiatorAccountId:'user-a',
    mediaId:'got-s3e9', approvedAt:Date.now()+1, participantSnapshot:[
      {clientId:'member-a',accountId:'user-a'},{clientId:'member-b',accountId:'user-b'}
    ] });
  truncatedHistory.roomConsentRequestId = truncatedResumeId;
  truncatedHistory.roomConsentProof = truncatedLatestProof;
  truncatedHistory.roomConsentApprovals = [truncatedLatestProof];
  assert.notStrictEqual(truncatedFirstProof,truncatedLatestProof);
  await assert.rejects(() => store.createHighlight('user-a',truncatedHistory), error => error.status === 403,
    'a valid latest proof cannot replace the complete relay-registered approval history');

  // ---- Approval history across relay restarts / other instances (stateless chain) ----
  {
    const proofMod = require('../highlight-proof');
    const crypto = require('crypto');
    const restart = () => proofMod.__testOnly.clearRoomApprovalHistories();
    const snapshotAB = [{clientId:'member-a',accountId:'user-a'},{clientId:'member-b',accountId:'user-b'}];
    const round = (requestId, consentId, at) => signHighlightRoomStartProof({ room:'ROOM01', consentRequestId:consentId,
      captureRequestId:requestId, initiatorClientId:'member-a', initiatorAccountId:'user-a', mediaId:'got-s3e9',
      approvedAt:at, participantSnapshot:snapshotAB });
    const live = (requestId, approvals) => {
      // Build the record directly: makeApprovedLiveHighlight would sign (and register) an extra round.
      const input = makeHighlight(requestId);
      Object.assign(input, { captureMode:'ongoing', relationId:'rel-a-b', createdByAccountId:'user-a', highlightRoom:'ROOM01', roomConsentVersion:1 });
      input.roomConsentApprovals = approvals; input.roomConsentProof = approvals[approvals.length-1];
      input.roomConsentRequestId = verifyHighlightRoomStartProof(input.roomConsentProof).consentRequestId;
      return input;
    };
    const parse = token => verifyHighlightRoomStartProof(token);
    const digestOf = token => crypto.createHash('sha256').update(token).digest('hex');

    // R1: approval, then the relay restarts BEFORE the capture is saved (the previous code failed closed here).
    restart();
    const r1Id = 'hl_chain_restart_after_123';
    const r1p1 = round(r1Id,'hl_room_chain_r1p1_123',Date.now());
    restart();
    const r1 = live(r1Id,[r1p1]);
    const r1Result = await store.createHighlight('user-a', r1);
    assert.strictEqual(r1Result.shared, true, 'a valid single-round approval still saves to Our Story after a relay restart');

    // R2: restart BETWEEN two rounds; the resume round is an anchor and the genuine 2-round chain still verifies.
    restart();
    const r2Id = 'hl_chain_restart_between_123';
    const r2p1 = round(r2Id,'hl_room_chain_r2p1_123',Date.now());
    restart();
    const r2p2 = round(r2Id,'hl_room_chain_r2p2_123',Date.now()+1);
    assert.strictEqual(parse(r2p2).previousDigest,'','after a restart the resume round is an anchor (relay has no memory of round one)');
    const r2Result = await store.createHighlight('user-a', live(r2Id,[r2p1,r2p2]));
    assert.strictEqual(r2Result.shared, true, 'a restart between approval rounds does not lose the capture');

    // R3: same instance, two rounds: round two is cryptographically chained to round one.
    restart();
    const r3Id = 'hl_chain_same_instance_123';
    const r3p1 = round(r3Id,'hl_room_chain_r3p1_123',Date.now());
    const r3p2 = round(r3Id,'hl_room_chain_r3p2_123',Date.now()+1);
    assert.strictEqual(parse(r3p2).previousDigest, digestOf(r3p1), 'round two signs the digest of round one');
    const r3Result = await store.createHighlight('user-a', live(r3Id,[r3p1,r3p2]));
    assert.strictEqual(r3Result.shared, true, 'a complete chained history verifies');

    // R4: omitting the first round fails even when relay memory is empty (restart) - the chain itself proves the gap.
    restart();
    const r4Id = 'hl_chain_truncated_stateless_123';
    const r4p1 = round(r4Id,'hl_room_chain_r4p1_123',Date.now());
    const r4p2 = round(r4Id,'hl_room_chain_r4p2_123',Date.now()+1);
    restart();
    await assert.rejects(() => store.createHighlight('user-a', live(r4Id,[r4p2])), e => e.status === 403,
      'a truncated history is rejected statelessly (round two is signed as following round one)');

    // R5: reordered / duplicated / spliced histories are rejected.
    restart();
    const r5Id = 'hl_chain_reordered_123';
    const r5p1 = round(r5Id,'hl_room_chain_r5p1_123',Date.now());
    const r5p2 = round(r5Id,'hl_room_chain_r5p2_123',Date.now()+1);
    const r5p3 = round(r5Id,'hl_room_chain_r5p3_123',Date.now()+2);
    restart();
    await assert.rejects(() => store.createHighlight('user-a', live(r5Id,[r5p1,r5p3])), e => e.status === 403, 'a missing middle round is rejected');
    await assert.rejects(() => store.createHighlight('user-a', live(r5Id,[r5p2,r5p1,r5p3])), e => e.status === 403, 'a reordered history is rejected');
    await assert.rejects(() => store.createHighlight('user-a', live(r5Id,[r5p1,r5p2,r5p2,r5p3])), e => e.status === 403, 'a duplicated round is rejected');
    const otherCapture = round('hl_chain_other_capture_123','hl_room_chain_other_123',Date.now());
    await assert.rejects(() => store.createHighlight('user-a', live(r5Id,[r5p1,otherCapture,r5p3])), e => e.status === 403, 'a round from another capture cannot be spliced in');
    const tampered = r5p1.split('.'); tampered[2] = tampered[2].slice(0,-2) + (tampered[2].endsWith('AA') ? 'BB' : 'AA');
    await assert.rejects(() => store.createHighlight('user-a', live(r5Id,[tampered.join('.'),r5p2,r5p3])), e => e.status === 403, 'a tampered signature is rejected');
    assert.strictEqual((await store.createHighlight('user-a', live(r5Id,[r5p1,r5p2,r5p3]))).shared, true, 'the untouched three-round chain verifies');

    // R6: relay memory present but a different instance signed an extra round: memory must be one contiguous run.
    restart();
    const r6Id = 'hl_chain_instance_hop_123';
    const r6p1 = round(r6Id,'hl_room_chain_r6p1_123',Date.now());
    restart();                                   // "instance B" signs round two without knowing round one
    const r6p2 = round(r6Id,'hl_room_chain_r6p2_123',Date.now()+1);
    const r6Result = await store.createHighlight('user-a', live(r6Id,[r6p1,r6p2]));
    assert.strictEqual(r6Result.shared, true, 'rounds signed by different relay instances verify as one capture');

    // R7: legacy tokens (issued before chaining existed) stay valid as one round, and never as an unprovable multi-round history.
    const legacyToken = token => {
      const key = crypto.createHmac('sha256', process.env.HIGHLIGHT_SIGNING_SECRET || '').update('syncparty:highlight-room-start-proof:v1').digest();
      const fields = JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8')); delete fields.previousDigest;
      const stable = v => Array.isArray(v) ? v.map(stable) : (v && typeof v === 'object') ? Object.keys(v).sort().reduce((o,k)=>(o[k]=stable(v[k]),o),{}) : v;
      const body = Buffer.from(JSON.stringify(stable(fields))).toString('base64url');
      return `v1.${body}.${crypto.createHmac('sha256',key).update(body).digest('base64url')}`;
    };
    restart();
    const r7Id = 'hl_chain_legacy_single_123';
    const r7Legacy = legacyToken(round(r7Id,'hl_room_chain_r7p1_123',Date.now()));
    assert.strictEqual(Object.prototype.hasOwnProperty.call(parse(r7Legacy),'previousDigest'), false, 'legacy fixture has no chain link');
    restart();
    assert.strictEqual((await store.createHighlight('user-a', live(r7Id,[r7Legacy]))).shared, true, 'an in-flight legacy single-round capture still saves after a deploy');
    restart();
    const r8Id = 'hl_chain_legacy_multi_123';
    const r8a = legacyToken(round(r8Id,'hl_room_chain_r8a_123',Date.now())), r8b = legacyToken(round(r8Id,'hl_room_chain_r8b_123',Date.now()+1));
    restart();
    await assert.rejects(() => store.createHighlight('user-a', live(r8Id,[r8a,r8b])), e => e.status === 403, 'a multi-round legacy history cannot be proven complete after a restart');
  }

  // ---- Two real accounts end to end: initiator + partner, client-shaped capture, relay restart before save ----
  {
    const proofMod = require('../highlight-proof');
    const room = 'ROOM01', reqId = 'hl_two_account_scenario_123', t0 = Date.now();
    proofMod.__testOnly.clearRoomApprovalHistories();
    const snapshot = [{clientId:'member-a',accountId:'user-a'},{clientId:'member-b',accountId:'user-b'}];
    // Both participants approved -> relay signs the unanimous room-start proof.
    const proof = signHighlightRoomStartProof({ room, consentRequestId:'hl_room_two_acct_123', captureRequestId:reqId,
      initiatorClientId:'member-a', initiatorAccountId:'user-a', mediaId:'got-s3e9', approvedAt:t0, participantSnapshot:snapshot });
    // Messages from BOTH accounts, each relay-signed because each opted into message inclusion.
    const mA = makeMessage('two-a','member-a'); mA.segmentIndex = 0;
    const mB = makeMessage('two-b','member-b'); mB.segmentIndex = 0;
    // Relay-signed pause/resume from BOTH accounts, exactly as the real client builds them (no consent flag, no room).
    const pb = (actorId, accountId, name, avatar, eventId, type, at) => {
      const actor = { kind:'playback-state', eventId, highlightRoom:room, id:actorId, actorAccountId:accountId, name, avatar, highlightConsent:true, sentAt:at };
      return { type, segmentIndex:0, positionSeconds:2537, sentAt:at, eventId, actorId, actorAccountId:accountId, actorName:name, actorAvatar:avatar, highlightInteractionProof:signHighlightInteraction(actor) };
    };
    const rec = makeHighlight(reqId);
    Object.assign(rec, { captureMode:'ongoing', relationId:'rel-a-b', createdByAccountId:'user-a', highlightRoom:room, roomConsentVersion:1,
      roomConsentRequestId:'hl_room_two_acct_123', roomConsentProof:proof, roomConsentApprovals:[proof] });
    rec.messages = [mA, mB];
    rec.interactionEvents = [];
    rec.playbackEvents = [pb('member-a','user-a','Alex','🦊','playback_cmd_two_a','pause',Date.now()+9000), pb('member-b','user-b','Maya','🐼','playback_cmd_two_b','resume',Date.now()+10000)];
    proofMod.__testOnly.clearRoomApprovalHistories();   // relay restarted / another instance handles the save
    const saved = await store.createHighlight('user-a', rec);
    assert.strictEqual(saved.shared, true, 'a unanimously approved two-account live capture is saved to Our Story even after a relay restart');
    const authors = new Set(saved.highlight.data.messages.map(m => m.authorAccountId));
    assert(authors.has('user-a') && authors.has('user-b'), 'messages from BOTH accounts are in the saved Highlight');
    assert.strictEqual(saved.highlight.data.playbackEvents.filter(e => e.participantVerified === true).length, 2, 'pause/resume from both accounts are stored and verified');
    assert.strictEqual(saved.highlight.data.roomConsentProof, undefined, 'the relay approval token is not exposed to viewers');
    assert(saved.highlight.data.roomConsentVerified === true || saved.highlight.roomConsentVerified === true || saved.highlight.data.roomConsentVersion === 1, 'approval evidence is persisted');
    assert((await store.listHighlights('user-b','shared')).some(h => h.id === saved.highlight.id), "the partner sees it in Our Story Highlights");
    assert((await store.listHighlights('user-a','shared')).some(h => h.id === saved.highlight.id), 'the initiator sees it in Our Story Highlights too');
    assert(!(await store.listHighlights('user-a','personal')).some(h => h.id === saved.highlight.id), 'it is not also (or only) a Personal Highlight');

    // Partner did NOT opt into message inclusion: the client never captures their message, so only the initiator's is saved
    // - but the capture is still shared and the partner's approval snapshot is honored.
    proofMod.__testOnly.clearRoomApprovalHistories();
    const reqId2 = 'hl_two_account_nooptin_123';
    const proof2 = signHighlightRoomStartProof({ room, consentRequestId:'hl_room_two_acct_456', captureRequestId:reqId2,
      initiatorClientId:'member-a', initiatorAccountId:'user-a', mediaId:'got-s3e9', approvedAt:t0, participantSnapshot:snapshot });
    const rec2 = makeHighlight(reqId2);
    Object.assign(rec2, { captureMode:'ongoing', relationId:'rel-a-b', createdByAccountId:'user-a', highlightRoom:room, roomConsentVersion:1,
      roomConsentRequestId:'hl_room_two_acct_456', roomConsentProof:proof2, roomConsentApprovals:[proof2] });
    const only = makeMessage('solo-a','member-a'); only.segmentIndex = 0; rec2.messages = [only]; rec2.interactionEvents = []; rec2.playbackEvents = [];
    const saved2 = await store.createHighlight('user-a', rec2);
    assert.strictEqual(saved2.shared, true);
    assert.deepStrictEqual([...new Set(saved2.highlight.data.messages.map(m => m.authorAccountId))], ['user-a'],
      "a participant's messages are recorded only when that participant separately opted into message inclusion");
    // A forged copy of the partner's message (no valid relay proof) is rejected outright, never recorded.
    const forgedB = makeMessage('forged-b','member-b'); forgedB.segmentIndex = 0; forgedB.highlightProof = 'v1.forged.forged';
    const rec3 = structuredClone(rec2); rec3.requestId = 'hl_two_account_forged_123'; rec3.messages = [only, forgedB];
    await assert.rejects(() => store.createHighlight('user-a', rec3), e => e.status === 403, "an unsigned/forged partner message is rejected, not silently recorded");
  }

  const approvedLive = makeApprovedLiveHighlight('hl_live_approved_pair_123');
  const lateGuestMessage = makeMessage('message-late-guest','member-d');
  lateGuestMessage.authorAccountId = 'user-d';
  lateGuestMessage.name = lateGuestMessage.authorName = 'Late guest';
  lateGuestMessage.highlightProof = signHighlightMessage(lateGuestMessage);
  approvedLive.messages.push(lateGuestMessage);
  const lateGuestSentAt = Date.now();
  const lateGuestInteraction = {
    eventId:'event-late-guest', type:'quick-reaction', actorId:'member-d', actorAccountId:'user-d',
    actorName:'Late guest', actorAvatar:'🐱', sentAt:lateGuestSentAt, positionSeconds:2538,
    segmentIndex:0, highlightConsent:true, highlightRoom:'ROOM01', emoji:'🔥',
    highlightInteractionProof:signHighlightInteraction({kind:'reaction',eventId:'event-late-guest',highlightRoom:'ROOM01',
      id:'member-d',actorAccountId:'user-d',name:'Late guest',avatar:'🐱',sentAt:lateGuestSentAt,highlightConsent:true,emoji:'🔥'})
  };
  approvedLive.interactionEvents.push(lateGuestInteraction);
  const approvedShared = await store.createHighlight('user-a', approvedLive);
  assert.strictEqual(approvedShared.shared, true, 'a valid relay-signed unanimous approval permits one shared live record');
  assert.strictEqual(approvedShared.highlight.data.roomConsentVersion, 1, 'approval evidence is persisted with the Highlight');
  assert.strictEqual(approvedShared.highlight.data.roomConsentProof, undefined,
    'the private relay approval token and its full participant snapshot are not exposed to scrapbook viewers');
  assert(!approvedShared.highlight.data.messages.some(message=>message.authorId==='member-d'),
    'server persistence excludes signed messages from a connection outside the approved participant snapshot');
  assert(!approvedShared.highlight.data.interactionEvents.some(event=>event.actorId==='member-d'),
    'server persistence excludes signed interaction events from a connection outside the approved participant snapshot');
  const approvedRetry = await store.createHighlight('user-a', approvedLive);
  assert.strictEqual(approvedRetry.duplicate, true, 'retry reuses the same approved shared Highlight');
  const lateRetryWithoutLocalProofCache = {...approvedLive};
  delete lateRetryWithoutLocalProofCache.roomConsentProof;
  delete lateRetryWithoutLocalProofCache.roomConsentApprovals;
  const lateApprovedRetry = await store.createHighlight('user-a',lateRetryWithoutLocalProofCache);
  assert.strictEqual(lateApprovedRetry.duplicate,true,
    'a previously committed server-verified capture remains idempotent after client proof cache loss or relay restart');
  assert.strictEqual(lateApprovedRetry.highlight.scope,'shared',
    'the late idempotency retry cannot change the already committed destination');

  const resumedLive = makeApprovedLiveHighlight('hl_live_resumed_identity_123');
  const originalResumeProof = resumedLive.roomConsentProof;
  resumedLive.roomConsentRequestId = 'hl_room_resume_round_123';
  const resumedProof = signHighlightRoomStartProof({ room:'ROOM01', consentRequestId:'hl_room_resume_round_123',
    captureRequestId:resumedLive.requestId, initiatorClientId:'member-a', initiatorAccountId:'user-a',
    mediaId:'got-s3e9', approvedAt:Date.now(), participantSnapshot:[
      {clientId:'member-a',accountId:'user-a'},{clientId:'member-b',accountId:'user-b'}
    ] });
  resumedLive.roomConsentProof = resumedProof;
  resumedLive.roomConsentApprovals = [originalResumeProof, resumedProof];
  const switchedAccountMessage = makeMessage('message-switched-account','member-b');
  switchedAccountMessage.authorAccountId = 'user-c';
  switchedAccountMessage.highlightProof = signHighlightMessage(switchedAccountMessage);
  resumedLive.messages.push(switchedAccountMessage);
  const resumedResult = await store.createHighlight('user-a', resumedLive);
  assert(!resumedResult.highlight.data.messages.some(message => message.messageId === 'message-switched-account'),
    'a stable client ID cannot switch accounts and inject messages into an earlier approved capture');
  assert.strictEqual((await store.listHighlights('user-b','shared')).filter(row=>row.requestId==='hl_live_approved_pair_123').length,1,
    'the partner sees exactly one record after an approved capture and retry');


  console.log('Highlights store tests: PASS (forged message/event consent, interaction signatures, quick/message reactions, typing, seek history, idempotency, private ownership, explicit and automatic Our Story sharing, retry repair, deletion, TMDB artwork recovery)');
})().catch(error=>{console.error(error);process.exitCode=1;});
