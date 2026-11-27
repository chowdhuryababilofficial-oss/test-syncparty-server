'use strict';

const assert = require('node:assert/strict');
const { resolveRoomAccount } = require('../room-auth');

(async () => {
  let seenBearer = null;
  const resolveSession = async bearer => { seenBearer = bearer; return { id:'account-a' }; };

  assert.deepEqual(await resolveRoomAccount({accountId:'account-a'},'session-token',resolveSession),
    {accountId:'account-a',verified:true,reason:null});
  assert.equal(seenBearer,'Bearer session-token','the relay validates the actual session token');

  assert.deepEqual(await resolveRoomAccount({accountId:'spoofed-account'},'session-token',resolveSession),
    {accountId:null,verified:false,reason:'account-mismatch'},
    'a claimed profile identity cannot override the authenticated session');

  assert.deepEqual(await resolveRoomAccount({accountId:'claimed-account'},null,resolveSession),
    {accountId:null,verified:false,reason:'missing-session'},
    'an account ID without a session is treated as an unverified guest');

  assert.deepEqual(await resolveRoomAccount({},null,resolveSession),
    {accountId:null,verified:false,reason:'guest'},
    'anonymous room guests remain supported');

  assert.deepEqual(await resolveRoomAccount({},'expired-token',async () => null),
    {accountId:null,verified:false,reason:'invalid-session'});

  assert.deepEqual(await resolveRoomAccount({accountId:'account-a'},'token',async () => { throw new Error('db unavailable'); }),
    {accountId:null,verified:false,reason:'verification-unavailable'},
    'session backend errors fail closed for account identity without trusting the client');

  console.log('Relay room identity tests: PASS (session-bound account identity, spoofed-ID rejection, guest compatibility, invalid/expired session, verification failure)');
})().catch(error => { console.error(error); process.exitCode = 1; });
