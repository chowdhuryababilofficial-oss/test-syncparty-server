'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
const client=fs.readFileSync(path.join(__dirname,'../../ext/content-scripts/highlights/highlights.js'),'utf8');
const slash=fs.readFileSync(path.join(__dirname,'../../ext/content-scripts/ui/slash-commands.js'),'utf8');
const network=fs.readFileSync(path.join(__dirname,'../../ext/content-scripts/network/room-network.js'),'utf8');

const participantBlock=source.match(/getParticipants\(room\)\s*\{([\s\S]*?)\n  \},\n  broadcast\(/)?.[1]||'';
assert.match(participantBlock,/rememberedStartConsent:s\.highlightStartConsent\s*===\s*true/,
  'relay pre-approval is derived only from remembered room-start permission');
assert.doesNotMatch(participantBlock,/highlightConsent\s*===\s*true\s*&&/,
  'message-inclusion permission is not required to remember room-start approval');

const messagePrefBlock=source.match(/if \(kind === "highlight-consent"\) \{([\s\S]*?)\n      \}/)?.[1]||'';
assert.match(messagePrefBlock,/s\.highlightConsent\s*=\s*p\.enabled\s*===\s*true/);
assert.doesNotMatch(messagePrefBlock,/highlightStartConsent\s*=/,
  'changing message inclusion cannot mutate remembered room-start permission');
assert.doesNotMatch(messagePrefBlock,/highlightStartCoordinator\.updateConsent/,
  'changing message inclusion cannot cancel or approve a pending room-start request');

const roomPrefBlock=source.match(/if \(kind === "highlight-room-consent"\) \{([\s\S]*?)\n      \}/)?.[1]||'';
assert.match(roomPrefBlock,/s\.highlightStartConsentVersion\s*<\s*2\) return/,
  'legacy room-start preference updates are ignored');
assert.match(roomPrefBlock,/s\.highlightStartConsent\s*=\s*p\.enabled\s*===\s*true/);
assert.match(roomPrefBlock,/updateConsent\([^;]*s\.highlightStartConsent\s*===\s*true/,
  'only the room-start preference updates the room-start coordinator');

const approvalBlock=source.match(/onApproved\(room, participantIds, details = \{\}\) \{([\s\S]*?)\n\}\);/)?.[1]||'';
assert.match(approvalBlock,/rememberedParticipantIds/);
assert.match(approvalBlock,/if \(remembered\.has\(String\(id\)\)\) state\.highlightStartConsent = true/);
assert.doesNotMatch(approvalBlock,/state\.highlightConsent\s*=/,
  'unanimous room approval never enables message inclusion');
assert.ok(source.includes('p.accepted === true && Number(p.consentProtocolVersion) >= 2 && p.remember === true)'),
  'the relay persists remember only from a versioned explicit choice');
assert.ok(source.includes('s.highlightStartConsentVersion = Number(m.highlightStartConsentVersion) || 0'),
  'join records the client consent protocol version');
assert.ok(source.includes('s.highlightStartConsent = s.highlightStartConsentVersion >= 2 && m.highlightStartConsent === true'),
  'legacy auto-saved preferences are not restored');
assert.ok(source.includes('p.accepted === true && (s.highlightStartConsentVersion < 2 || Number(p.consentProtocolVersion) < 2)'),
  'unversioned positive votes from old clients cannot silently approve a capture');
assert.match(client,/syncpartyHighlightStartConsentV2:/,
  'new clients use a separate versioned room-start preference key');
assert.match(client,/consentProtocolVersion:ROOM_START_CONSENT_VERSION/,
  'new explicit votes advertise the versioned consent flow');
assert.match(network,/syncpartyHighlightStartConsentV2:/,
  'room joins load only the versioned remembered preference');
assert.match(network,/highlightStartConsentVersion:2/,
  'room joins identify the versioned consent client to the relay');


const persistBlock=client.match(/async function persistRoomConsent\([\s\S]*?\n  \}/)?.[0]||'';
assert.match(persistBlock,/roomStartConsentStorageKey/);
assert.doesNotMatch(persistBlock,/consentStorageKey\(/,
  'remembering a room-start vote never writes the message-inclusion preference');
assert.match(client,/rememberForFuture\s*=\s*remember\.checked\s*===\s*true/);
assert.match(client,/remember:\s*rememberForFuture/);
assert.match(client,/rememberedRoomStartRequestId\s*===\s*requestId/,
  'the local remembered choice is committed only when the room-wide approval arrives');
assert.doesNotMatch(client,/approvedSelf\.remembered/,
  "other room members do not receive the participant's remember preference");
assert.match(slash,/name:\s*"highlight-starts"/,
  'users have a separate command to revoke or enable remembered room-start permission');

console.log('Highlight preference contract tests: PASS (separate message inclusion, per-request approval, optional remembered room-start permission, relay persistence isolation)');
