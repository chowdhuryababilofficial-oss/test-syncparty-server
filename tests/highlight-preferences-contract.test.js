'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8');
const consentCoordinator=fs.readFileSync(path.join(__dirname,'../highlight-consent.js'),'utf8');
const extensionRoot=process.env.SYNCPARTY_EXTENSION_DIR || path.resolve(__dirname,'../../ext');
const client=fs.readFileSync(path.join(extensionRoot,'content-scripts/highlights/highlights.js'),'utf8');
const slash=fs.readFileSync(path.join(extensionRoot,'content-scripts/ui/slash-commands.js'),'utf8');
const network=fs.readFileSync(path.join(extensionRoot,'content-scripts/network/room-network.js'),'utf8');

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
assert.ok(source.includes('supportsHighlightConsentVote(s,p)'),
  'the relay requires the join handshake and vote packet to both advertise a valid V2 protocol');
assert.ok(source.includes('const roomConsentVersion = Number(m.highlightStartConsentVersion)') && source.includes('Number.isFinite(roomConsentVersion) ? roomConsentVersion : 0'),
  'join records only a finite client consent protocol version');
assert.ok(source.includes('s.highlightStartConsent = s.highlightStartConsentVersion >= 2 && m.highlightStartConsent === true'),
  'legacy auto-saved preferences are not restored');
assert.ok(consentCoordinator.includes('function supportsHighlightConsentVote(session, payload)') && consentCoordinator.includes('Number.isFinite(packetVersion) && packetVersion >= 2'),
  'a missing or non-finite positive vote version cannot slip through a NaN comparison');
assert.match(client,/syncpartyHighlightStartConsentV2:/,
  'new clients use a separate versioned room-start preference key');
assert.match(client,/consentProtocolVersion:\s*2/,
  'new explicit votes advertise the versioned consent flow');
assert.match(network,/syncpartyHighlightStartConsentV2:/,
  'room joins load only the versioned remembered preference');
assert.match(network,/highlightStartConsentVersion:2/,
  'room joins identify the versioned consent client to the relay');


const persistBlock=client.match(/async function persistRoomConsent\([\s\S]*?\n  \}/)?.[0]||'';
assert.match(persistBlock,/roomStartConsentStorageKey/);
assert.doesNotMatch(persistBlock,/consentStorageKey\(/,
  'remembering a room-start vote never writes the message-inclusion preference');
const promptBlock=client.match(/function showRoomConsentPrompt\(event\) \{([\s\S]*?)\n  \}/)?.[1]||'';
assert.match(promptBlock,/rememberInput\.checked\s*===\s*true/);
assert.match(promptBlock,/consentProtocolVersion:\s*2/);
assert.match(promptBlock,/remember:rememberInput\.checked\s*===\s*true/,
  'the prompt sends the explicit remember checkbox together with the current protocol version');
const approvedEventBlock=client.match(/if \(kind === "highlight-start-approved"\) \{([\s\S]*?)\n    \}/)?.[1]||'';
assert.match(approvedEventBlock,/roomConsentPrompt\?\.requestId\s*===\s*requestId\s*&&\s*roomConsentPrompt\.remember\?\.checked\s*===\s*true/);
assert.match(approvedEventBlock,/persistRoomConsent\(approvedSelf\.accountId, rememberApproval\)/,
  'the local remembered choice is committed only after relay-wide approval');
assert.doesNotMatch(client,/approvedSelf\.remembered/,
  "other room members do not receive the participant's remember preference");
const commandBlock=slash.match(/const COMMANDS = \[(.*?)\n  \];/s)?.[1]||'';
assert.match(commandBlock,/name:\s*"highlights"/,'the single visible Highlights command opens consolidated preferences');
assert.doesNotMatch(commandBlock,/name:\s*"highlight-starts"/,'the redundant room-start command is not listed separately');
assert.match(slash,/LEGACY_COMMAND_ALIASES\s*=\s*\{[^}]*highlight-starts[^}]*highlights/,'the former command remains a hidden compatibility alias');

console.log('Highlight preference contract tests: PASS (separate message inclusion, per-request approval, optional remembered room-start permission, relay persistence isolation)');
