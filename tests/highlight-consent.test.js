'use strict';

const assert = require('node:assert/strict');
const { createHighlightConsentCoordinator, supportsHighlightConsentVote } = require('../highlight-consent');

const participants = [
  { id:'client-a', name:'Alex', rememberedStartConsent:false },
  { id:'client-b', name:'Maya', rememberedStartConsent:false },
  { id:'client-c', name:'Guest', rememberedStartConsent:false }
];
const events = [];
const approved = [];
const coordinator = createHighlightConsentCoordinator({
  getParticipants:() => participants.map(item => ({ ...item })),
  broadcast:(room,payload) => events.push({ room,payload }),
  onApproved:(room,ids,details) => { approved.push({room,ids:[...ids],remembered:[...(details?.rememberedParticipantIds||[])]}); return true; }
});
const media = { mediaId:'episode-1', title:'Example Show S1E2', positionSeconds:121.25 };

// Strict wire-protocol checks: absent versions must not pass via NaN < 2.
assert.equal(supportsHighlightConsentVote({highlightStartConsentVersion:2},{consentProtocolVersion:2}),true,
  'a current client handshake and affirmative vote use consent protocol v2');
assert.equal(supportsHighlightConsentVote({highlightStartConsentVersion:0},{consentProtocolVersion:2}),false,
  'a legacy room handshake cannot submit v2 consent');
assert.equal(supportsHighlightConsentVote({highlightStartConsentVersion:2},{}),false,
  'a missing vote version is rejected instead of passing a NaN comparison');
assert.equal(supportsHighlightConsentVote({highlightStartConsentVersion:2},{consentProtocolVersion:NaN}),false,
  'a non-finite vote protocol version is rejected');
assert.equal(supportsHighlightConsentVote({highlightStartConsentVersion:1},{consentProtocolVersion:1}),false,
  'legacy protocol v1 cannot make a positive vote in the explicit v2 consent flow');

// The first initiator cannot start by themselves. The relay creates a round for
// every live room participant and waits for all explicit votes.
let result = coordinator.request('ROOM01','client-a',{requestId:'hl_consent_test_01',media});
assert.deepEqual(result,{ok:true,pending:true});
assert.equal(approved.length,0,'capture is not approved until unanimous consent');
assert.equal(events.at(-1).payload.kind,'highlight-start-proposed');
assert.equal(events.at(-1).payload.requiredCount,3);
assert.equal(events.at(-1).payload.acceptedCount,0);

// A non-member cannot cast a vote for someone else.
result = coordinator.vote('ROOM01','client-outsider','hl_consent_test_01',true);
assert.equal(result.ok,false,'unknown room member cannot vote');
assert.equal(approved.length,0);

// Each participant must agree. Two approvals are insufficient.
assert.equal(coordinator.vote('ROOM01','client-a','hl_consent_test_01',true).pending,true);
assert.equal(coordinator.vote('ROOM01','client-a','hl_consent_test_01',true,true).duplicate,true,
  'a duplicate vote cannot upgrade the original one-time approval into remembered consent');
assert.equal(coordinator.vote('ROOM01','client-b','hl_consent_test_01',true).pending,true);
assert.equal(approved.length,0,'two of three participants cannot start the Highlight');
assert.equal(events.at(-1).payload.acceptedCount,2);

// Third-party room participants are included in the unanimous room gate.
result = coordinator.vote('ROOM01','client-c','hl_consent_test_01',true);
assert.equal(result.approved,true);
assert.equal(approved.length,1);
assert.deepEqual(approved[0].ids.sort(),['client-a','client-b','client-c']);
assert.deepEqual(approved[0].remembered,[],'one-time votes are not remembered unless explicitly requested');
assert.equal(events.at(-1).payload.kind,'highlight-start-approved');
assert.deepEqual(coordinator.getActive('ROOM01'),{initiatorId:'client-a',captureRequestId:'hl_consent_test_01'},
  'unanimous approval holds a single active Highlight lock for the room');
assert.equal(coordinator.request('ROOM01','client-b',{requestId:'hl_consent_overlap_02',media}).reason,'capture-active',
  'a second participant cannot start an overlapping Highlight while one is active');
assert.equal(coordinator.finish('ROOM01','client-b','hl_consent_test_01'),false,
  'a non-initiator cannot release another member’s active Highlight lock');

// Repeated start request with the same request ID replays the approval instead
// of approving a second capture. This protects transport retries.
const approvedEventCount = events.filter(e => e.payload.kind === 'highlight-start-approved').length;
result = coordinator.request('ROOM01','client-a',{requestId:'hl_consent_test_01',media});
assert.equal(result.duplicate,true);
assert.equal(approved.length,1,'retry does not run approval callback twice');
assert.equal(events.filter(e => e.payload.kind === 'highlight-start-approved').length,approvedEventCount+1,
  'a retry receives the previous authoritative approval result');
assert.equal(coordinator.request('ROOM01','client-b',{requestId:'hl_consent_test_01',media}).reason,'request-id-conflict',
  'another participant cannot replay an approved request using the initiator request id');
assert.equal(coordinator.request('ROOM01','client-a',{requestId:'hl_consent_test_01',media:{...media,title:'Different title'}}).reason,'request-id-conflict',
  'an idempotency key cannot be reused to approve different media');
assert.equal(coordinator.finish('ROOM01','client-a','hl_consent_test_01'),true,
  'the initiator can release the room lock when its capture ends');
assert.equal(coordinator.getActive('ROOM01'),null);

// A single decline immediately cancels the round; no capture is approved.
participants.forEach(item => { item.rememberedStartConsent = false; });
result = coordinator.request('ROOM01','client-a',{requestId:'hl_consent_decline_02',media});
assert.equal(result.pending,true);
coordinator.vote('ROOM01','client-a','hl_consent_decline_02',true);
result = coordinator.vote('ROOM01','client-b','hl_consent_decline_02',false);
assert.equal(result.cancelled,true);
assert.equal(events.at(-1).payload.kind,'highlight-start-cancelled');
assert.equal(events.at(-1).payload.reason,'declined');
assert.equal(approved.length,1,'a declined request can never be approved');
assert.equal(coordinator.vote('ROOM01','client-c','hl_consent_decline_02',true).ok,false,
  'votes after cancellation cannot revive the request');

// A previously saved IN-ROOM start permission counts as an existing agreement.
// The server receives this separately from the /highlights message preference.
participants[0].rememberedStartConsent = true;
participants[1].rememberedStartConsent = true;
participants[2].rememberedStartConsent = false;
result = coordinator.request('ROOM01','client-a',{requestId:'hl_consent_saved_03',media});
assert.equal(result.pending,true);
assert.equal(events.at(-1).payload.acceptedCount,2);
assert.equal(coordinator.vote('ROOM01','client-c','hl_consent_saved_03',true).approved,true);
assert.equal(approved.length,2);
assert.deepEqual(approved[1].remembered.sort(),['client-a','client-b'],'only participants with an existing saved room-start preference remain remembered');
assert.equal(coordinator.getActive('ROOM01').captureRequestId,'hl_consent_saved_03');
coordinator.finish('ROOM01','client-a','hl_consent_saved_03');

// Enabling the general /highlights preference while a request is pending is
// not consent to this particular start. The room prompt still requires a vote.
participants.forEach(item => { item.rememberedStartConsent = false; });
result = coordinator.request('ROOM01','client-a',{requestId:'hl_consent_preference_03b',media});
assert.equal(result.pending,true);
coordinator.updateConsent('ROOM01','client-b',true);
assert.equal(coordinator.getPending('ROOM01').acceptedCount,0,
  'turning on the general preference does not silently approve a specific room start');
assert.equal(coordinator.vote('ROOM01','client-b','hl_consent_preference_03b',true).pending,true);
coordinator.membershipChanged('ROOM01','test-cleanup');
assert.equal(approved.length,2);

// Membership changes invalidate the consent snapshot, so a late joiner cannot
// be silently included after the others already agreed.
participants.forEach(item => { item.rememberedStartConsent = false; });
result = coordinator.request('ROOM01','client-a',{requestId:'hl_consent_membership_04',media});
assert.equal(result.pending,true);
assert.equal(coordinator.membershipChanged('ROOM01','participant-joined'),true);
assert.equal(events.at(-1).payload.kind,'highlight-start-cancelled');
assert.equal(events.at(-1).payload.reason,'participant-joined');
assert.equal(coordinator.vote('ROOM01','client-b','hl_consent_membership_04',true).ok,false);
assert.equal(approved.length,2);

// A stable tab/client ID is not enough to carry an old account's vote across
// an account switch. The relay re-reads the current authenticated identity
// snapshot immediately before committing unanimous approval.
let identityParticipants = [
  { id:'identity-a', accountId:'account-a', name:'Alex', rememberedStartConsent:true },
  { id:'identity-b', accountId:'account-b', name:'Maya', rememberedStartConsent:false }
];
const identityEvents = [];
let identityApproved = 0;
const identityCoordinator = createHighlightConsentCoordinator({
  getParticipants:() => identityParticipants.map(item => ({ ...item })),
  broadcast:(room,payload) => identityEvents.push(payload),
  onApproved:() => { identityApproved++; return true; }
});
assert.equal(identityCoordinator.request('ROOM04','identity-a',{
  requestId:'hl_consent_identity_switch_10',media
}).pending,true);
identityParticipants = [
  { id:'identity-a', accountId:'account-a', name:'Alex', rememberedStartConsent:true },
  { id:'identity-b', accountId:'account-c', name:'Maya', rememberedStartConsent:false }
];
const identityResult = identityCoordinator.vote('ROOM04','identity-b','hl_consent_identity_switch_10',true);
assert.equal(identityResult.approved,false,'a changed account cannot complete a vote made under the old account identity');
assert.equal(identityEvents.at(-1).kind,'highlight-start-cancelled');
assert.equal(identityEvents.at(-1).reason,'participant-identity-changed');
assert.equal(identityApproved,0,'the server approval/signing callback is never run after an identity switch');

// A participant may explicitly remember this approval, without remembering
// the other participants' one-time votes.
const rememberEvents=[];
const rememberDetails=[];
const rememberCoordinator=createHighlightConsentCoordinator({
  getParticipants:()=>[{id:'remember-a',accountId:'account-a',rememberedStartConsent:false},{id:'remember-b',accountId:'account-b',rememberedStartConsent:false}],
  broadcast:(room,payload)=>rememberEvents.push(payload),
  onApproved:(room,ids,details)=>{rememberDetails.push(details);return true;}
});
assert.equal(rememberCoordinator.request('ROOM05','remember-a',{requestId:'hl_consent_remember_11',media}).pending,true);
rememberCoordinator.vote('ROOM05','remember-a','hl_consent_remember_11',true,true);
rememberCoordinator.vote('ROOM05','remember-b','hl_consent_remember_11',true,false);
assert.deepEqual(rememberDetails[0].rememberedParticipantIds,['remember-a'],'only the participant who checked remember is included in the saved preference set');
assert(!("remembered" in rememberEvents.at(-1).participants.find(item=>item.id==="remember-a")), "room-wide approval does not reveal a participant's saved-preference choice");

// Invalid metadata and requests by non-members are rejected.
assert.equal(coordinator.request('ROOM01','client-outsider',{requestId:'hl_consent_invalid_05',media}).ok,false);
assert.equal(coordinator.request('ROOM01','client-a',{requestId:'hl_consent_invalid_06',media:{...media,positionSeconds:NaN}}).ok,false);
assert.equal(coordinator.request('ROOM01','client-a',{requestId:'hl_consent_invalid_07',media:{...media,positionSeconds:null}}).ok,false,
  'missing playback metadata cannot be coerced into timestamp zero');

// A consent round expires without approval when a participant never responds.
let timeoutTask = null;
const timeoutEvents = [];
const timeoutCoordinator = createHighlightConsentCoordinator({
  getParticipants:() => [{id:'timeout-a',name:'Alex',rememberedStartConsent:false},{id:'timeout-b',name:'Maya',rememberedStartConsent:false}],
  broadcast:(room,payload) => timeoutEvents.push(payload),
  onApproved:() => { throw new Error('approval must not happen after timeout'); },
  schedule:(fn,ms) => { timeoutTask={fn,ms}; return {unref(){}}; },
  cancelSchedule:() => { timeoutTask=null; },
  now:() => 1000
});
assert.equal(timeoutCoordinator.request('ROOM02','timeout-a',{requestId:'hl_consent_timeout_08',media}).pending,true);
assert.equal(timeoutTask.ms,45000,'the in-room request has a bounded 45-second decision window');
timeoutTask.fn();
assert.equal(timeoutEvents.at(-1).kind,'highlight-start-expired');
assert.equal(timeoutEvents.at(-1).reason,'expired');
assert.equal(timeoutCoordinator.vote('ROOM02','timeout-b','hl_consent_timeout_08',true).ok,false,
  'late votes cannot revive an expired room request');

// Signing/approval failure must fail closed and never broadcast an approval.
const failedApprovalEvents=[];
const failedApprovalCoordinator=createHighlightConsentCoordinator({
  getParticipants:() => [{id:'fail-a',name:'Alex',rememberedStartConsent:true}],
  broadcast:(room,payload)=>failedApprovalEvents.push(payload),
  onApproved:()=>null
});
const failedApproval=failedApprovalCoordinator.request('ROOM03','fail-a',{requestId:'hl_consent_sign_fail_09',media});
assert.equal(failedApproval.ok,false,'missing server approval proof fails closed');
assert.equal(failedApproval.reason,'approval-failed');
assert.equal(failedApprovalEvents.at(-1).kind,'highlight-start-cancelled');
assert(!failedApprovalEvents.some(event=>event.kind==='highlight-start-approved'),
  'a failed signing operation cannot start a Highlight');

console.log('Relay room Highlight consent tests: PASS (unanimity, third-party room members, non-member vote rejection, decline, saved opt-in, membership-change and account-switch cancellation, timeout, proof-failure fail-closed behavior, active-room lock, initiator-only release, retry idempotency, invalid request rejection)');
