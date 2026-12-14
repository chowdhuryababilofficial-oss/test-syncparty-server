'use strict';

const DEFAULT_TTL_MS = 45000;
const MAX_PARTICIPANTS = 64;
const IDEMPOTENCY_TTL_MS = 120000;
const ACTIVE_CAPTURE_TTL_MS = 6 * 60 * 1000;


function supportsHighlightConsentVote(session, payload) {
  const sessionVersion = Number(session?.highlightStartConsentVersion);
  const packetVersion = Number(payload?.consentProtocolVersion);
  return Number.isFinite(sessionVersion) && sessionVersion >= 2 &&
    Number.isFinite(packetVersion) && packetVersion >= 2;
}

function cleanText(value, max = 120) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max);
}

function createHighlightConsentCoordinator({
  getParticipants,
  broadcast,
  onApproved,
  now = Date.now,
  ttlMs = DEFAULT_TTL_MS,
  schedule = setTimeout,
  cancelSchedule = clearTimeout
}) {
  if (typeof getParticipants !== 'function' || typeof broadcast !== 'function' || typeof onApproved !== 'function') {
    throw new TypeError('Highlight consent coordinator requires participant, broadcast and approval handlers.');
  }

  const pending = new Map();
  const completed = new Map();
  const active = new Map();

  function fingerprint(initiatorId, media, resumeExisting, captureRequestId) {
    return JSON.stringify([initiatorId, media.mediaId, media.title, media.positionSeconds,
      resumeExisting === true, captureRequestId]);
  }

  function rememberCompleted(room, requestId, payload, initiatorId, requestFingerprint) {
    const key = `${room}|${requestId}`;
    completed.set(key, {
      payload: { ...payload },
      initiatorId,
      fingerprint: requestFingerprint,
      expiresAt: now() + IDEMPOTENCY_TTL_MS
    });
    if (completed.size > 512) {
      for (const [entryKey, entry] of completed) {
        if (entry.expiresAt <= now() || completed.size > 512) completed.delete(entryKey);
        if (completed.size <= 384) break;
      }
    }
  }

  function readCompleted(room, requestId) {
    const key = `${room}|${requestId}`;
    const entry = completed.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      completed.delete(key);
      return null;
    }
    return entry;
  }

  function snapshot(round, kind = 'highlight-start-proposed') {
    return {
      kind,
      requestId: round.requestId,
      ...(kind === 'highlight-start-approved' ? { captureRequestId:round.captureRequestId } : {}),
      initiatorId: round.initiatorId,
      initiatorName: round.initiatorName,
      media: { ...round.media },
      resumeExisting: round.resumeExisting === true,
      requiredCount: round.participants.size,
      acceptedCount: [...round.votes.values()].filter(Boolean).length,
      participants: [...round.participants].map(([id, participant]) => ({
        id,
        accountId: participant?.accountId == null ? null : String(participant.accountId),
        name: participant.name,
        agreed: round.votes.get(id) === true
      })),
      expiresAt: round.expiresAt
    };
  }

  function clearTimer(round) {
    if (round?.timer) cancelSchedule(round.timer);
    if (round) round.timer = null;
  }

  function finish(room, initiatorId, captureRequestId) {
    const key = String(room || '');
    const current = active.get(key);
    if (!current || current.initiatorId !== cleanText(initiatorId, 128) ||
        current.captureRequestId !== cleanText(captureRequestId, 100)) return false;
    active.delete(key);
    if (current.timer) cancelSchedule(current.timer);
    return true;
  }

  function cancel(room, reason = 'cancelled', requestId = null) {
    const key = String(room || '');
    const round = pending.get(key);
    if (!round || (requestId && String(requestId) !== round.requestId)) return false;
    pending.delete(key);
    clearTimer(round);
    const payload = {
      kind: reason === 'expired' ? 'highlight-start-expired' : 'highlight-start-cancelled',
      requestId: round.requestId,
      initiatorId: round.initiatorId,
      reason: cleanText(reason, 48)
    };
    rememberCompleted(key, round.requestId, payload, round.initiatorId, round.fingerprint);
    broadcast(key, payload);
    return true;
  }

  function approve(room, round) {
    if (pending.get(room) !== round) return false;
    // Re-read the live room immediately before committing unanimous consent.
    // Membership or authenticated-account changes invalidate the original
    // approval snapshot, even if a browser tab reuses the same client ID.
    let liveSnapshot = [];
    try { liveSnapshot = getParticipants(room); } catch {}
    const liveById = new Map();
    for (const item of Array.isArray(liveSnapshot) ? liveSnapshot : []) {
      const id = cleanText(item?.id, 128);
      if (id && !liveById.has(id)) liveById.set(id, item);
    }
    if (liveById.size !== round.participants.size) {
      cancel(room, 'membership-changed', round.requestId);
      return false;
    }
    for (const [id, original] of round.participants) {
      const current = liveById.get(id);
      if (!current) {
        cancel(room, 'membership-changed', round.requestId);
        return false;
      }
      const originalAccount = original?.accountId == null ? '' : String(original.accountId);
      const currentAccount = current?.accountId == null ? '' : String(current.accountId);
      if (originalAccount !== currentAccount) {
        cancel(room, 'participant-identity-changed', round.requestId);
        return false;
      }
    }
    pending.delete(room);
    clearTimer(round);
    const participantIds = [...round.participants.keys()];
    let approvalResult = false;
    try {
      approvalResult = onApproved(room, participantIds, {
        requestId:round.requestId,
        captureRequestId:round.captureRequestId,
        initiatorId:round.initiatorId,
        media:{ ...round.media },
        participants:[...round.participants].map(([id, participant]) => ({
          clientId:id, accountId:participant?.accountId == null ? null : String(participant.accountId)
        })),
        rememberedParticipantIds:[...(round.remembered || new Set())]
      });
    } catch { approvalResult = false; }
    if (approvalResult === false || approvalResult == null) {
      const payload = {
        kind: 'highlight-start-cancelled', requestId: round.requestId,
        initiatorId: round.initiatorId, reason: 'approval-failed'
      };
      rememberCompleted(room, round.requestId, payload, round.initiatorId, round.fingerprint);
      broadcast(room, payload);
      return false;
    }
    const payload = snapshot(round, 'highlight-start-approved');
    if (approvalResult && typeof approvalResult === 'object' && typeof approvalResult.roomConsentProof === 'string') {
      payload.roomConsentProof = approvalResult.roomConsentProof;
    }
    rememberCompleted(room, round.requestId, payload, round.initiatorId, round.fingerprint);
    const activeCapture = {
      initiatorId:round.initiatorId,
      captureRequestId:round.captureRequestId,
      timer:null
    };
    active.set(room, activeCapture);
    activeCapture.timer = schedule(() => finish(room, round.initiatorId, round.captureRequestId), ACTIVE_CAPTURE_TTL_MS);
    activeCapture.timer?.unref?.();
    broadcast(room, payload);
    return true;
  }

  function normalizeMedia(input) {
    const mediaId = cleanText(input?.media?.mediaId, 240);
    const title = cleanText(input?.media?.title, 240);
    if (input?.media?.positionSeconds == null || input.media.positionSeconds === '') return null;
    const positionSeconds = Number(input.media.positionSeconds);
    if (!mediaId || !title || !Number.isFinite(positionSeconds) || positionSeconds < 0) return null;
    return { mediaId, title, positionSeconds: Math.round(positionSeconds * 1000) / 1000 };
  }

  function request(room, initiatorId, input = {}) {
    const key = String(room || '');
    const initiator = cleanText(initiatorId, 128);
    const requestId = cleanText(input.requestId, 100);
    const media = normalizeMedia(input);
    if (!key || !initiator || requestId.length < 8 || !media) return { ok: false, reason: 'invalid-request' };

    const resumeExisting = input.resumeExisting === true;
    const captureRequestId = cleanText(input.captureRequestId || requestId, 100);
    if (!/^hl_[A-Za-z0-9_-]{8,96}$/.test(captureRequestId)) return { ok:false, reason:'invalid-request' };
    const requestFingerprint = fingerprint(initiator, media, resumeExisting, captureRequestId);
    const completedRequest = readCompleted(key, requestId);
    if (completedRequest) {
      if (completedRequest.initiatorId !== initiator || completedRequest.fingerprint !== requestFingerprint) {
        return { ok: false, reason: 'request-id-conflict' };
      }
      broadcast(key, completedRequest.payload);
      return {
        ok: true,
        duplicate: true,
        approved: completedRequest.payload.kind === 'highlight-start-approved'
      };
    }

    const activeCapture = active.get(key);
    if (activeCapture) return { ok:false, reason:'capture-active', captureRequestId:activeCapture.captureRequestId };

    const current = pending.get(key);
    if (current) {
      if (current.requestId === requestId && current.initiatorId === initiator && current.fingerprint === requestFingerprint) {
        broadcast(key, snapshot(current));
        return { ok: true, duplicate: true, pending: true };
      }
      if (current.requestId === requestId) return { ok: false, reason: 'request-id-conflict' };
      return { ok: false, reason: 'busy', requestId: current.requestId };
    }

    const source = getParticipants(key);
    const participants = new Map();
    for (const item of Array.isArray(source) ? source : []) {
      const id = cleanText(item?.id, 128);
      if (!id || participants.has(id)) continue;
      // Keep an immutable round snapshot. Do not retain mutable references to
      // socket/profile objects; a same-tab account switch must invalidate the
      // vote rather than rewriting the identity that originally agreed.
      participants.set(id, { ...item, id });
    }
    if (!participants.has(initiator) || participants.size === 0 || participants.size > MAX_PARTICIPANTS) {
      return { ok: false, reason: 'membership-invalid' };
    }

    const createdAt = now();
    const round = {
      requestId,
      captureRequestId,
      fingerprint: requestFingerprint,
      initiatorId: initiator,
      initiatorName: cleanText(participants.get(initiator)?.name || 'A participant', 24),
      media,
      resumeExisting,
      participants,
      votes: new Map([...participants].map(([id, item]) => [id, item?.rememberedStartConsent === true])),
      remembered: new Set([...participants].filter(([, item]) => item?.rememberedStartConsent === true).map(([id]) => id)),
      createdAt,
      expiresAt: createdAt + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS),
      timer: null
    };
    pending.set(key, round);

    if ([...round.votes.values()].every(Boolean)) {
      const approved = approve(key, round);
      return { ok: approved, pending: false, approved, reason: approved ? null : 'approval-failed' };
    }

    round.timer = schedule(() => cancel(key, 'expired', requestId), Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS));
    round.timer?.unref?.();
    broadcast(key, snapshot(round));
    return { ok: true, pending: true };
  }

  function vote(room, participantId, requestId, accepted, remember = false) {
    const key = String(room || '');
    const round = pending.get(key);
    const id = cleanText(participantId, 128);
    if (!round || String(requestId || '') !== round.requestId || !round.participants.has(id)) {
      return { ok: false, reason: 'request-not-active' };
    }
    if (accepted !== true) {
      cancel(key, 'declined', round.requestId);
      return { ok: true, cancelled: true };
    }
    // An affirmative vote is immutable for this request. A duplicate/replayed
    // packet cannot silently upgrade a one-time vote into remembered consent.
    if (round.votes.get(id) === true) return { ok: true, duplicate: true, pending: true };
    if (remember === true) round.remembered.add(id);
    round.votes.set(id, true);
    if ([...round.votes.values()].every(Boolean)) {
      const approved = approve(key, round);
      return { ok: approved, approved, reason: approved ? null : 'approval-failed' };
    }
    broadcast(key, snapshot(round));
    return { ok: true, pending: true };
  }

  function updateConsent(room, participantId, enabled) {
    const key = String(room || '');
    const round = pending.get(key);
    if (!round) return false;
    const id = cleanText(participantId, 128);
    if (!round.participants.has(id)) return false;
    // Enabling the long-term preference is not a substitute for accepting this
    // specific room request. Only the explicit vote may approve this round.
    if (enabled !== true) {
      cancel(key, 'consent-revoked', round.requestId);
      return true;
    }
    broadcast(key, snapshot(round));
    return true;
  }

  function membershipChanged(room, reason = 'membership-changed', participantId = null) {
    const cancelled = cancel(room, reason);
    const id = cleanText(participantId, 128);
    const current = active.get(String(room || ''));
    const released = !!(id && current && current.initiatorId === id &&
      (reason === 'participant-left' || reason === 'participant-disconnected') &&
      finish(room, id, current.captureRequestId));
    return cancelled || released;
  }

  function getPending(room) {
    const round = pending.get(String(room || ''));
    return round ? snapshot(round) : null;
  }

  function getActive(room) {
    const current = active.get(String(room || ''));
    return current ? { initiatorId:current.initiatorId, captureRequestId:current.captureRequestId } : null;
  }

  return { request, vote, updateConsent, membershipChanged, finish, getPending, getActive };
}

module.exports = { createHighlightConsentCoordinator, supportsHighlightConsentVote, DEFAULT_TTL_MS, ACTIVE_CAPTURE_TTL_MS };
