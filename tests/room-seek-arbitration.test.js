// Executes the shipped relay playback functions with deterministic room/socket
// stubs. This is a unit test of server.js, not a copied implementation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const start = source.indexOf('function playbackClock()');
const end = source.indexOf('function retainEmptyRoom(room)');
assert.ok(start >= 0 && end > start, 'playback function block exists in server.js');

const broadcasted = [];
const sent = [];
let id = 0;
const context = {
  Date, Math, Number, String, Set, Map, process,
  roomPlayback: new Map(),
  randId: () => `id-${++id}`,
  broadcast: (room, message) => broadcasted.push({ room, message }),
  send: (ws, message) => sent.push({ ws, message }),
  activeTransition: () => null,
  maybeReleaseTransition: () => {},
  RECENT_MEMBER_MS: 60_000,
  clearRoomDepartures: () => {},
  rooms: new Map(),
  clients: new Map(),
  clientSockets: new Map(),
  roomTargets: new Map(),
  navigationTransitions: new Map(),
  setTimeout: () => ({ unref() {} }),
  clearTimeout: () => {}
};
vm.createContext(context);
vm.runInContext(source.slice(start, end), context, { filename: 'server.js#playback' });

const room = 'SEEK01';
const x = context.playbackFor(room, true);
x.initialized = true;
x.time = 1200;
x.at = context.playbackClock();
x.playing = true;
x.controller = 'ana';
x.controllerAt = context.playbackClock();
x.revision = 8;

function actor(clientId, name) {
  return { room, clientId, profile: { name }, lastSyncSeq: 0, nextSyncSeq: 0, seekReadyProtocol: 1 };
}
function command(s, event, time, overrides = {}) {
  return {
    kind: 'sync', event, time, playing: true, rate: 1,
    commandId: `${s.clientId}-${s.lastSyncSeq + 1}`,
    roomEpoch: x.epoch, baseRevision: x.revision,
    syncSeq: ++s.nextSyncSeq, sampleAgeMs: 0, ...overrides
  };
}
function lastAck(clientId) {
  return [...broadcasted, ...sent].map(x => x.message.payload?.ack).filter(ack => ack?.clientId === clientId).at(-1);
}
function ackForCommand(commandId) {
  return [...broadcasted, ...sent].map(x => x.message.payload?.ack).findLast(ack => ack?.commandId === commandId);
}
function lastSystemLine() {
  return broadcasted.map(x => x.message.payload).filter(p => p?.kind === 'system' && /jumped to/.test(p.text || '')).at(-1);
}

// A user's seek may be held locally while room revision advances. This is a
// fresh gesture, so its server receipt order wins, but delayed packets do not.
const fay = actor('fay', 'Fay');
const initialRevision = x.revision;
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 918,
  { baseRevision: initialRevision - 1, commandId: 'fay-long-seek-1' }));
assert.equal(x.revision, initialRevision + 1, 'fresh explicit seek commits despite an old base revision');
assert.equal(x.controller, 'fay', 'explicit seek transfers controller authority');
assert.equal(x.time, 918, 'relay timeline lands on the final requested seek position');
assert.equal(lastAck('fay')?.accepted, true, 'sender receives accepted ACK');
assert.equal(lastSystemLine()?.text, 'Fay jumped to 15:18', 'chat activity names the actor and settled timestamp');

const timeAfterAccepted = x.time;
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 1800,
  { baseRevision: 0, commandId: 'fay-delayed-seek', sampleAgeMs: 5000 }));
assert.equal(lastAck('fay')?.accepted, false, 'expired seek packet is rejected');
assert.equal(lastAck('fay')?.reason, 'expired', 'expired seek has a clear rejection reason');
assert.equal(x.time, timeAfterAccepted, 'expired seek cannot overwrite the accepted timeline');

context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 1700,
  { baseRevision: 0, commandId: 'seek-without-age', sampleAgeMs: undefined }));
assert.equal(lastAck('fay')?.accepted, false, 'a stale seek without a fresh sample age is not allowed to bypass revision arbitration');
assert.equal(lastAck('fay')?.reason, 'stale-revision', 'missing freshness metadata retains stale-revision rejection');
assert.equal(x.time, timeAfterAccepted, 'seek without freshness metadata cannot move the room timeline');

context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 1750,
  { baseRevision: 0, commandId: 'seek-without-sequence', syncSeq: undefined }));
assert.equal(lastAck('fay')?.accepted, false, 'a stale seek without ordered sequence metadata is rejected');
assert.equal(lastAck('fay')?.reason, 'stale-revision', 'missing sequence metadata retains stale-revision rejection');
assert.equal(x.time, timeAfterAccepted, 'unordered seek cannot move the room timeline');

context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', -1,
  { baseRevision: 0, commandId: 'seek-invalid-time', sampleAgeMs: 0 }));
assert.equal(lastAck('fay')?.accepted, false, 'invalid seek timestamp cannot use the stale-revision exception');
assert.equal(lastAck('fay')?.reason, 'stale-revision', 'invalid seek timestamp retains stale-revision rejection');
assert.equal(x.time, timeAfterAccepted, 'invalid seek timestamp cannot move the room timeline');

// A `seeking` notification freezes the existing room clock and pauses all
// viewers; it must not publish the not-yet-ready local target as room time.
const timeBeforePendingSeek = context.playbackPosition(x);
const systemLinesBeforePendingSeek = broadcasted.filter(x => x.message.payload?.kind === 'system').length;
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeking', 1290,
  { playing: false, commandId: 'fay-seeking-preview' }));
assert.equal(x.playing, false, 'pending seek pauses the room while its initiator buffers');
assert.ok(Math.abs(x.time - timeBeforePendingSeek) < 0.001, 'pending seek freezes the current shared timestamp');
assert.equal(broadcasted.filter(x => x.message.payload?.kind === 'system').length,
  systemLinesBeforePendingSeek, 'pending seek does not create premature jump chat activity');

// A settled seek atomically carries its final playback state. This is what
// allows the extension to collapse player-internal buffer Pause/Play events
// into one seek command without leaving the relay marked as playing/paused.
const activityStart = broadcasted.filter(x => x.message.payload?.kind === 'system').length;
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 1300,
  { playing: false, commandId: 'fay-seek-and-pause' }));
assert.equal(ackForCommand('fay-seek-and-pause')?.accepted, true, 'seek+pause state is accepted as one command');
assert.equal(x.time, 1300, 'seek+pause commits the target position');
assert.equal(x.playing, false, 'relay atomically adopts final paused state');
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 1450,
  { playing: true, commandId: 'fay-seek-and-resume' }));
assert.equal(ackForCommand('fay-seek-and-resume')?.accepted, true, 'seek+resume state is accepted as one command');
assert.equal(x.time, 1450, 'seek+resume commits the target position');
assert.equal(x.playing, false, 'relay keeps the room paused until every participant is seek-ready');
// The initiating client is part of the completion handshake. A one-client
// room resumes only after that client's target is confirmed playable.
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, {
  kind: 'seek-ready', seekId: 'fay-seek-and-resume'
});
assert.equal(x.playing, true, 'single participant releases after its own seek-ready acknowledgement');
assert.equal(x.pendingSeek, null, 'completed single-participant barrier is cleared');
const ownRelease = broadcasted.map(x => x.message.payload).findLast(p => p?.event === 'seek-release');
assert.equal(ownRelease?.seekId, 'fay-seek-and-resume', 'release is tied to the exact seek transaction');

const seekStateActivity = broadcasted.filter(x => x.message.payload?.kind === 'system').slice(activityStart);
const timeAfterAtomicSeek = x.time;
assert.equal(seekStateActivity.length, 2, 'each atomic seek produces exactly one activity line');
assert.ok(seekStateActivity.every(x => /Fay jumped to/.test(x.message.payload.text)),
  'atomic seek state changes do not invent separate paused/resumed chat entries');

const another = actor('ana', 'Ana');
// Wire two live protocol-v2 sockets into the relay's actual participant maps.
const faySocket = { id: 'socket-fay', readyState: 1 };
const anaSocket = { id: 'socket-ana', readyState: 1 };
fay.room = room; fay.syncProtocol = 2; fay.seekReadyProtocol = 1;
another.room = room; another.syncProtocol = 2; another.seekReadyProtocol = 1;
context.clients.set(faySocket, fay);
context.clients.set(anaSocket, another);
context.clientSockets.set('fay', faySocket);
context.clientSockets.set('ana', anaSocket);
// A legacy client may share the room but cannot participate in the new
// readiness protocol. It must not block modern clients or hold the room for
// the full fail-safe timeout.
const legacy = actor('legacy', 'Legacy');
legacy.room = room; legacy.syncProtocol = 2; legacy.seekReadyProtocol = 0;
const legacySocket = { id: 'socket-legacy', readyState: 1 };
context.clients.set(legacySocket, legacy);
context.clientSockets.set('legacy', legacySocket);
context.rooms.set(room, new Set([faySocket, anaSocket, legacySocket]));

// A's target is committed, but neither viewer may run until both have reported
// that their local target is settled and playable.
const multiSeekCommand = command(fay, 'seeked', 1600,
  { commandId: 'fay-multi-viewer-seek', playing: true });
context.handlePlaybackMessage(faySocket, fay, multiSeekCommand);
assert.equal(x.playing, false, 'multi-viewer seek initially holds room playback paused');
assert.equal(x.pendingSeek.participants.size, 2, 'barrier snapshots both capable viewers, excluding a legacy peer');
assert.equal(x.pendingSeek.participants.has('legacy'), false, 'legacy viewer cannot block modern readiness release');
context.handlePlaybackMessage(faySocket, fay, command(fay, 'play', 1600,
  { commandId: 'play-too-early', baseRevision: x.revision }));
assert.equal(lastAck('fay')?.accepted, false, 'manual Play cannot bypass an in-flight seek barrier');
assert.equal(lastAck('fay')?.reason, 'seek-pending', 'relay explains that the target is not ready room-wide');
context.handlePlaybackMessage(faySocket, fay, {
  kind: 'seek-ready', seekId: 'fay-multi-viewer-seek'
});
assert.equal(x.playing, false, 'initiator readiness alone cannot release the room');
assert.equal(x.pendingSeek.ready.size, 1, 'initiator readiness is recorded once');
const revisionBeforeDuplicateReady = x.revision;
context.handlePlaybackMessage(faySocket, fay, {
  kind: 'seek-ready', seekId: 'fay-multi-viewer-seek'
});
assert.equal(x.revision, revisionBeforeDuplicateReady, 'duplicate readiness is idempotent');
context.handlePlaybackMessage(anaSocket, another, {
  kind: 'seek-ready', seekId: 'fay-multi-viewer-seek'
});
assert.equal(x.playing, true, 'second viewer readiness releases the room');
assert.equal(x.pendingSeek, null, 'room barrier is cleared after release');
const multiRelease = broadcasted.map(x => x.message.payload).findLast(p =>
  p?.event === 'seek-release' && p.seekId === 'fay-multi-viewer-seek');
assert.equal(multiRelease?.playing, true, 'release packet carries the original resume intent');

// A deliberate Pause during the completion barrier must override the saved
// resume intent; completing the seek must not undo that later user action.
const pauseDuringSeek = command(fay, 'seeked', 1640,
  { commandId:'fay-pause-during-seek', playing:true });
context.handlePlaybackMessage(faySocket, fay, pauseDuringSeek);
assert.equal(x.playing, false, 'second room-wide seek enters paused completion state');
context.handlePlaybackMessage(faySocket, fay, command(fay, 'pause', 1640,
  { commandId:'fay-pause-during-seek-after-seek', baseRevision:x.revision, playing:false }));
assert.equal(x.pendingSeek.playing, false, 'later explicit Pause replaces the pending resume intent');
context.handlePlaybackMessage(faySocket, fay, { kind:'seek-ready', seekId:'fay-pause-during-seek' });
context.handlePlaybackMessage(anaSocket, another, { kind:'seek-ready', seekId:'fay-pause-during-seek' });
assert.equal(x.playing, false, 'readiness release respects the newer Pause intent');
assert.equal(x.pendingSeek, null, 'paused completion barrier is still cleared normally');

// If a viewer leaves mid-seek, they are removed from the readiness snapshot;
// a remaining ready room does not wait for the departed connection.
const disconnectSeekCommand = command(fay, 'seeked', 1680,
  { commandId: 'fay-disconnect-seek', playing: true });
context.handlePlaybackMessage(faySocket, fay, disconnectSeekCommand);
context.handlePlaybackMessage(faySocket, fay, {
  kind: 'seek-ready', seekId: 'fay-disconnect-seek'
});
assert.equal(x.playing, false, 'remaining viewer alone cannot release before membership is updated');
context.removePendingSeekParticipant(room, 'ana');
assert.equal(x.playing, true, 'departed participant is removed and the ready room releases');
assert.equal(x.pendingSeek, null, 'disconnect completion clears the barrier');

// An expired participant barrier fails closed: keep the target, but do not let
// an initiator continue alone if another viewer never becomes ready.
const timeoutSeekCommand = command(fay, 'seeked', 1770,
  { commandId: 'fay-timeout-seek', playing: true });
context.handlePlaybackMessage(faySocket, fay, timeoutSeekCommand);
assert.equal(x.playing, false, 'new seek starts paused');
assert.equal(context.finishPendingSeek(room, true), true, 'timeout finalizes the pending barrier');
assert.equal(x.playing, false, 'timeout never resumes one viewer ahead of the other');
assert.equal(x.pendingSeek, null, 'timed-out barrier is cleared');
assert.ok(broadcasted.some(x => x.message.payload?.event === 'seek-timeout' &&
  x.message.payload?.seekId === 'fay-timeout-seek'), 'timeout state is broadcast with its transaction ID');

// A legacy initiator cannot send readiness, but modern followers still gate
// the room release. The legacy origin is deliberately excluded from ACKs.
x.playing = false;
context.handlePlaybackMessage(legacySocket, legacy, command(legacy, 'seeked', 1810,
  { baseRevision:x.revision, commandId:'legacy-seek-with-modern-peers', playing:true }));
assert.equal(x.playing, false, 'modern followers hold playback even when a legacy client initiates');
assert.equal(x.pendingSeek.participants.size, 2, 'legacy initiator is excluded while modern followers remain in barrier');
assert.equal(x.pendingSeek.participants.has('legacy'), false, 'legacy initiator is not expected to send seek-ready');
assert.ok(sent.some(item => item.ws === legacySocket && item.message.payload?.event === 'pause' &&
  item.message.payload?.playing === false), 'legacy initiator receives a direct pause so it cannot run ahead');
context.handlePlaybackMessage(faySocket, fay, { kind:'seek-ready', seekId:'legacy-seek-with-modern-peers' });
context.handlePlaybackMessage(anaSocket, another, { kind:'seek-ready', seekId:'legacy-seek-with-modern-peers' });
assert.equal(x.playing, true, 'modern readiness releases the legacy-originated seek for the whole room');
assert.equal(x.pendingSeek, null, 'legacy-originated seek barrier clears after modern viewers are ready');

// In a room containing only older builds, nobody can send seek-ready. The relay
// releases immediately after the accepted seek ACK rather than waiting 15s.
const legacyOnlyRoom = 'OLD001';
const legacyOnlyPlayback = context.playbackFor(legacyOnlyRoom, true);
legacyOnlyPlayback.initialized = true; legacyOnlyPlayback.time = 50;
legacyOnlyPlayback.at = context.playbackClock(); legacyOnlyPlayback.playing = true;
const legacyOnly = actor('old-only', 'Old Only');
legacyOnly.room = legacyOnlyRoom; legacyOnly.seekReadyProtocol = 0;
const legacyOnlySocket = { id:'socket-old-only', readyState:1 };
context.clients.set(legacyOnlySocket, legacyOnly);
context.clientSockets.set('old-only', legacyOnlySocket);
context.rooms.set(legacyOnlyRoom, new Set([legacyOnlySocket]));
context.handlePlaybackMessage(legacyOnlySocket, legacyOnly, command(legacyOnly, 'seeked', 220,
  { roomEpoch:legacyOnlyPlayback.epoch, baseRevision:legacyOnlyPlayback.revision, commandId:'old-only-seek', playing:true }));
assert.equal(legacyOnlyPlayback.playing, true, 'legacy-only room keeps immediate atomic seek behavior');
assert.equal(legacyOnlyPlayback.pendingSeek, null, 'legacy-only room does not retain an unfinishable barrier');

x.playing = false; // avoid the idempotent already-playing shortcut; exercise stale Play arbitration.
const timeBeforeStalePlay = x.time;
context.handlePlaybackMessage({ id: 'socket-ana' }, another, command(another, 'play', 50,
  { baseRevision: 0, commandId: 'ana-stale-play' }));
assert.equal(lastAck('ana')?.accepted, false, 'stale Play remains rejected');
assert.equal(lastAck('ana')?.reason, 'stale-revision', 'stale Play is still protected by revision checks');
assert.equal(x.time, timeBeforeStalePlay, 'stale Play cannot roll back the seek');

x.holds.set('peer', { name: 'Peer', reasons: new Set(['buffering']) });
const timeBeforeHeldSeek = x.time;
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 2400,
  { baseRevision: x.revision, commandId: 'seek-while-held' }));
assert.equal(lastAck('fay')?.accepted, false, 'room readiness hold still blocks seek');
assert.equal(lastAck('fay')?.reason, 'not-ready', 'held room explains the rejection');
assert.equal(x.time, timeBeforeHeldSeek, 'seek cannot move timeline through a room hold');

x.holds.clear();
fay.lastSyncSeq = 9; fay.nextSyncSeq = 9;
context.handlePlaybackMessage({ id: 'socket-fay' }, fay, command(fay, 'seeked', 2600,
  { syncSeq: 9, baseRevision: x.revision, commandId: 'duplicate-seek-seq' }));
assert.equal(lastAck('fay')?.accepted, false, 'duplicate/out-of-order seek sequence is rejected');
assert.equal(lastAck('fay')?.reason, 'out-of-order', 'sequence guard remains active for seeks');

console.log('Room seek arbitration tests: PASS (stale-revision intent arbitration, accepted seek activity, expired packets, stale Play, room holds, sync sequence ordering)');
