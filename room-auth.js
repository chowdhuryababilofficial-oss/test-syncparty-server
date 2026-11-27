'use strict';

const MAX_SESSION_TOKEN_LENGTH = 512;
const MAX_ACCOUNT_ID_LENGTH = 128;

/**
 * Resolve the account bound to a room socket. Browser-supplied profile IDs are
 * display hints only; the account identity used for Our Story and Highlight
 * approval must come from an existing SyncParty session.
 *
 * Guest sockets remain valid room members, but they have no account identity
 * and therefore cannot satisfy an Our Story pair-membership check.
 */
async function resolveRoomAccount(profile, sessionToken, resolveSession) {
  const claimedAccountId = String(profile?.accountId || '').trim().slice(0, MAX_ACCOUNT_ID_LENGTH);
  const token = String(sessionToken || '').trim().slice(0, MAX_SESSION_TOKEN_LENGTH);

  if (!token) {
    return { accountId:null, verified:false, reason:claimedAccountId ? 'missing-session' : 'guest' };
  }
  if (typeof resolveSession !== 'function') {
    return { accountId:null, verified:false, reason:'verification-unavailable' };
  }

  try {
    const user = await resolveSession(`Bearer ${token}`);
    const verifiedId = String(user?.id || '').trim().slice(0, MAX_ACCOUNT_ID_LENGTH);
    if (!verifiedId) return { accountId:null, verified:false, reason:'invalid-session' };
    if (claimedAccountId && claimedAccountId !== verifiedId) {
      return { accountId:null, verified:false, reason:'account-mismatch' };
    }
    return { accountId:verifiedId, verified:true, reason:null };
  } catch {
    // Fail closed for account identity while retaining guest room access.
    return { accountId:null, verified:false, reason:'verification-unavailable' };
  }
}

module.exports = { resolveRoomAccount, MAX_SESSION_TOKEN_LENGTH };
