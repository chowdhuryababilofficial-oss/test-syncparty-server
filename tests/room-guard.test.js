'use strict';

const assert = require('node:assert/strict');
const { createRoomGuard, getClientIp, isValidRoomCode, roomAdmission } = require('../room-guard');

// Room admission: a typo or expired link cannot silently create a new room.
assert.equal(isValidRoomCode('ABCD23'), true);
assert.equal(isValidRoomCode('IIIIII'), false);
assert.equal(isValidRoomCode('OOOOOO'), false);
assert.equal(isValidRoomCode('ABC123'), false, 'ambiguous/unsupported room-code symbols are rejected');
assert.deepEqual(roomAdmission({ exists:false, createRequested:false, knownMember:false }),
  { allowed:false, reason:'not-found' });
assert.deepEqual(roomAdmission({ exists:false, createRequested:true, knownMember:false }),
  { allowed:true, create:true });
assert.deepEqual(roomAdmission({ exists:true, createRequested:false, knownMember:false }),
  { allowed:true, create:false });
assert.deepEqual(roomAdmission({ exists:true, createRequested:true, knownMember:false }),
  { allowed:false, reason:'already-exists' });
assert.deepEqual(roomAdmission({ exists:true, createRequested:true, knownMember:true }),
  { allowed:true, create:false }, 'creator reconnect does not collide with its own room');

// Render client IP extraction uses the Cloudflare-provided header, not a
// caller-controlled X-Forwarded-For value.
assert.equal(getClientIp({ 'cf-connecting-ip':'203.0.113.9', 'x-forwarded-for':'198.51.100.77' }, '10.0.0.1'), '203.0.113.9');
assert.equal(getClientIp({ 'x-forwarded-for':'198.51.100.77' }, '10.0.0.1'), '10.0.0.1');
assert.equal(getClientIp({ 'cf-connecting-ip':'not-an-ip' }, '::ffff:192.0.2.4'), '192.0.2.4');

let now = 1_000_000;
const guard = createRoomGuard({ maxBuckets:128 });
const ipA = '203.0.113.1';

// Connection protection is burst-tolerant and not an aggressive concurrent-IP cap.
for (let i=0;i<120;i++) assert.equal(guard.checkConnection(ipA, now).allowed, true);
assert.equal(guard.checkConnection(ipA, now).allowed, false);
assert.equal(guard.checkConnection('203.0.113.2', now).allowed, true, 'a different address gets an independent bucket');

// A single browser session cannot create rooms indefinitely.
for (let i=0;i<5;i++) assert.equal(guard.checkRoomAttempt({ip:ipA,clientId:'tab-a',creating:true,now}).allowed,true);
assert.equal(guard.checkRoomAttempt({ip:ipA,clientId:'tab-a',creating:true,now}).allowed,false);
const sharedIpCreate = '203.0.113.44';
for (let i=0;i<12;i++) assert.equal(guard.checkRoomAttempt({ip:sharedIpCreate,clientId:`shared-tab-${i}`,creating:true,now}).allowed,true);
assert.equal(guard.checkRoomAttempt({ip:sharedIpCreate,clientId:'shared-tab-over',creating:true,now}).allowed,false,
  'the per-IP creation backstop caps anonymous rotating-ID bursts while allowing a shared-network burst');
assert.equal(guard.checkRoomAttempt({ip:ipA,clientId:'tab-b',creating:true,now}).allowed,true,
  'another genuine browser session on the same shared IP is not treated as the same account');

// Account creation cap applies across tabs/devices after the relay verifies the account.
for (let i=0;i<5;i++) assert.equal(guard.checkAccountRoomAttempt('acct-a',true,now).allowed,true);
assert.equal(guard.checkAccountRoomAttempt('acct-a',true,now).allowed,false);
assert.equal(guard.checkAccountRoomAttempt('acct-b',true,now).allowed,true);
assert.equal(guard.checkAccountRoomAttempt('acct-a',true,now+120_000).allowed,true,
  'one token refills after the configured two-minute interval');
for (let i=0;i<20;i++) assert.equal(guard.checkAccountRoomAttempt('acct-join',false,now).allowed,true);
assert.equal(guard.checkAccountRoomAttempt('acct-join',false,now).allowed,false,
  'verified accounts share a join-attempt bucket across their tabs/devices');

// Joining an active/recent room member is exempt from ordinary join-attempt buckets.
for (let i=0;i<15;i++) assert.equal(guard.checkRoomAttempt({ip:ipA,clientId:'tab-c',creating:false,knownMember:true,now}).allowed,true);

// New joins have separate IP and per-tab buckets.
for (let i=0;i<10;i++) assert.equal(guard.checkRoomAttempt({ip:'203.0.113.30',clientId:'tab-join',now}).allowed,true);
assert.equal(guard.checkRoomAttempt({ip:'203.0.113.30',clientId:'tab-join',now}).allowed,false);
assert.equal(guard.checkRoomAttempt({ip:'203.0.113.30',clientId:'tab-other',now}).allowed,true);

// Malformed frames get a small per-socket tolerance, then are blocked.
for (let i=0;i<8;i++) assert.equal(guard.checkMalformed('socket-bad',now).allowed,true);
assert.equal(guard.checkMalformed('socket-bad',now).allowed,false);
assert.equal(guard.checkMalformed('socket-good',now).allowed,true);

// Legacy raw-playback fallback is generous but still bounded if an old
// client connects before an authoritative playback timeline is initialized.
for (let i=0;i<30;i++) assert.equal(guard.checkLegacyPlayback('legacy-player',now).allowed,true);
assert.equal(guard.checkLegacyPlayback('legacy-player',now).allowed,false);

// Chat/quick reactions/typing are bounded, while timing-critical playback and
// readiness messages are never throttled by the generic message limiter.
for (let i=0;i<6;i++) assert.equal(guard.checkMessage('acct-chat','chat',now).allowed,true);
assert.equal(guard.checkMessage('acct-chat','chat',now).allowed,false);
for (let i=0;i<5;i++) assert.equal(guard.checkMessage('acct-system','system',now).allowed,true);
assert.equal(guard.checkMessage('acct-system','system',now).allowed,false, 'client-authored system messages have their own low-volume limit');
for (let i=0;i<12;i++) assert.equal(guard.checkMessage('acct-playback','sync',now).allowed,true);
for (let i=0;i<12;i++) assert.equal(guard.checkMessage('acct-playback','buffering',now).allowed,true);
for (let i=0;i<12;i++) assert.equal(guard.checkMessage('acct-playback','seek-ready',now).allowed,true);
for (let i=0;i<12;i++) assert.equal(guard.checkMessage('acct-playback','transition-ready',now).allowed,true);

// A known member reconnect bypasses user/IP join-attempt limits, but connection
// establishment still has its independent IP backstop.
const reconnect = guard.checkRoomAttempt({ip:ipA,clientId:'tab-a',creating:false,knownMember:true,now});
assert.equal(reconnect.allowed,true);

// Bucket storage is bounded; cleanup is deterministic under synthetic time.
const bounded = createRoomGuard({maxBuckets:8,bucketTtlMs:100});
for (let i=0;i<20;i++) bounded.checkMessage(`client-${i}`,'chat',now+i);
assert.ok(bounded.bucketCount <= 8, 'bucket map never exceeds its configured bound');
bounded.sweep(now+1000);
assert.equal(bounded.bucketCount,0);

console.log('room-guard.test.js: all assertions passed');
