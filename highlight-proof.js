const crypto = require("crypto");

// The relay is the authority for the complete ordered approval history. A
// client-supplied array of individually valid proofs is not sufficient: a
// modified client could otherwise omit an earlier start/resume round. Keep
// compact proof hashes in bounded process memory for the lifetime of retries.
const ROOM_APPROVAL_HISTORY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ROOM_APPROVAL_HISTORIES = 4096;
const roomApprovalHistories = new Map();
function roomApprovalHistoryKey(fields) {
  return JSON.stringify([String(fields.room || ""), String(fields.captureRequestId || ""), String(fields.initiatorAccountId || "")]);
}
function pruneRoomApprovalHistories(now = Date.now()) {
  for (const [key, entry] of roomApprovalHistories) {
    if (entry.expiresAt <= now) roomApprovalHistories.delete(key);
  }
  while (roomApprovalHistories.size > MAX_ROOM_APPROVAL_HISTORIES) {
    const oldest = roomApprovalHistories.keys().next().value;
    if (oldest == null) break;
    roomApprovalHistories.delete(oldest);
  }
}
function rememberRoomApprovalProof(fields, token) {
  const now = Date.now();
  pruneRoomApprovalHistories(now);
  const key = roomApprovalHistoryKey(fields);
  let entry = roomApprovalHistories.get(key);
  if (!entry) {
    entry = { proofHashes:[], expiresAt:now + ROOM_APPROVAL_HISTORY_TTL_MS };
    roomApprovalHistories.set(key, entry);
  }
  const digest = crypto.createHash("sha256").update(token).digest("hex");
  if (!entry.proofHashes.includes(digest)) {
    if (entry.proofHashes.length >= 32) return false;
    entry.proofHashes.push(digest);
  }
  entry.expiresAt = now + ROOM_APPROVAL_HISTORY_TTL_MS;
  // Refresh insertion order so a frequently resumed capture is not evicted
  // ahead of older, inactive histories when the bounded map reaches capacity.
  roomApprovalHistories.delete(key);
  roomApprovalHistories.set(key, entry);
  return true;
}
function getRoomApprovalProofHistory(room, captureRequestId, initiatorAccountId) {
  pruneRoomApprovalHistories();
  const key = JSON.stringify([String(room || ""), String(captureRequestId || ""), String(initiatorAccountId || "")]);
  const entry = roomApprovalHistories.get(key);
  return entry ? entry.proofHashes.slice() : null;
}

function lastRegisteredApprovalDigest(fields) {
  pruneRoomApprovalHistories();
  const entry = roomApprovalHistories.get(roomApprovalHistoryKey(fields));
  return entry && entry.proofHashes.length ? entry.proofHashes[entry.proofHashes.length - 1] : "";
}
const sha256Hex = token => crypto.createHash("sha256").update(token).digest("hex");

// Derive a feature-specific signing key from the server-only Supabase secret.
// An explicit dedicated key can override it without exposing any secret to clients.
function signingKey(purpose = "message") {
  const source = String(process.env.HIGHLIGHT_SIGNING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || "");
  if (!source) return null;
  return crypto.createHmac("sha256", source).update(`syncparty:highlight-${purpose}-proof:v1`).digest();
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== "object") return value;
  return Object.keys(value).sort().reduce((out, key) => { out[key] = stable(value[key]); return out; }, {});
}
function signedFields(message) {
  return {
    version: 1,
    room: String(message.highlightRoom || ""),
    messageId: String(message.messageId || ""),
    authorId: String(message.authorId || ""),
    authorAccountId: message.authorAccountId == null ? null : String(message.authorAccountId),
    name: String(message.name || message.authorName || "Guest"),
    avatar: String(message.avatar || message.authorAvatar || "🙂"),
    color: String(message.color || message.authorColor || "#54a0ff"),
    sentAt: Number(message.sentAt) || 0,
    text: String(message.text || ""),
    replyTo: message.replyTo || null,
    mediaSnapshot: message.mediaSnapshot || null
  };
}
function signHighlightMessage(message) {
  const key = signingKey("message");
  if (!key) return null;
  const bytes = Buffer.from(JSON.stringify(stable(signedFields(message))));
  return "v1." + crypto.createHmac("sha256", key).update(bytes).digest("base64url");
}
function verifyHighlightMessage(message) {
  const key = signingKey("message");
  if (!key || typeof message?.highlightProof !== "string" || !message.highlightProof.startsWith("v1.")) return false;
  const expected = signHighlightMessage(message);
  if (!expected) return false;
  const a = Buffer.from(expected), b = Buffer.from(message.highlightProof);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function interactionFields(event) {
  return {
    version: 1,
    kind: String(event.kind || ""),
    eventId: String(event.eventId || ""),
    room: String(event.highlightRoom || ""),
    actorId: String(event.id || event.actorId || ""),
    actorAccountId: event.actorAccountId == null ? null : String(event.actorAccountId),
    name: String(event.name || event.actorName || "Guest"),
    avatar: event.avatar == null || String(event.avatar) === "" ? null : String(event.avatar).slice(0, 8),
    highlightConsent: event.highlightConsent === true,
    sentAt: Number(event.sentAt) || 0,
    emoji: event.emoji == null ? null : String(event.emoji),
    messageId: event.messageId == null ? null : String(event.messageId),
    action: event.action == null ? null : String(event.action),
    typing: typeof event.typing === "boolean" ? event.typing : null,
    fromSeconds: event.fromSeconds == null ? null : Number(event.fromSeconds),
    toSeconds: event.toSeconds == null ? null : Number(event.toSeconds)
  };
}
function signHighlightInteraction(event) {
  const key = signingKey("interaction");
  if (!key) return null;
  const bytes = Buffer.from(JSON.stringify(stable(interactionFields(event))));
  return "v1." + crypto.createHmac("sha256", key).update(bytes).digest("base64url");
}
function verifyHighlightInteraction(event, proof = event?.highlightInteractionProof) {
  const key = signingKey("interaction");
  if (!key || typeof proof !== "string" || !proof.startsWith("v1.")) return false;
  const bytes = Buffer.from(JSON.stringify(stable(interactionFields(event))));
  const expected = "v1." + crypto.createHmac("sha256", key).update(bytes).digest("base64url");
  const a = Buffer.from(expected), b = Buffer.from(proof);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function roomStartFields(input) {
  const participantMap = new Map();
  for (const value of Array.isArray(input?.participantSnapshot) ? input.participantSnapshot : []) {
    const clientId = String(value?.clientId || value?.id || "").trim().slice(0,128);
    if (!clientId || participantMap.has(clientId)) continue;
    const accountId = value?.accountId == null || value.accountId === ""
      ? null : String(value.accountId).trim().slice(0,128) || null;
    participantMap.set(clientId, { clientId, accountId });
  }
  const participantSnapshot = [...participantMap.values()].sort((a,b) => a.clientId.localeCompare(b.clientId));
  const unique = values => [...new Set((Array.isArray(values) ? values : [])
    .map(value => String(value == null ? "" : value).trim().slice(0, 128)).filter(Boolean))].sort();
  const fields = {
    version: 1,
    room: String(input?.room || "").slice(0, 80),
    consentRequestId: String(input?.consentRequestId || "").slice(0, 100),
    captureRequestId: String(input?.captureRequestId || "").slice(0, 100),
    initiatorClientId: String(input?.initiatorClientId || "").slice(0, 128),
    initiatorAccountId: input?.initiatorAccountId == null ? null : String(input.initiatorAccountId).slice(0, 128),
    mediaId: String(input?.mediaId || "").slice(0, 240),
    approvedAt: Number(input?.approvedAt) || 0,
    participantSnapshot,
    participantClientIds: participantSnapshot.map(item => item.clientId),
    participantAccountIds: unique(participantSnapshot.map(item => item.accountId))
  };
  // Optional, signed link to the previous approval round of the same capture
  // ("" = first round, or the relay had no memory of earlier rounds, e.g.
  // after a restart). Absent on tokens issued before this field existed, so
  // their canonical body (and signature) is unchanged.
  if (typeof input?.previousDigest === "string" && /^([0-9a-f]{64})?$/.test(input.previousDigest)) {
    fields.previousDigest = input.previousDigest;
  }
  return fields;
}
function signHighlightRoomStartProof(input) {
  const key = signingKey("room-start");
  if (!key) return null;
  const base = roomStartFields({ ...input, previousDigest: undefined });
  const fields = roomStartFields({ ...input, previousDigest: lastRegisteredApprovalDigest(base) });
  if (!fields.room || !fields.consentRequestId || !/^hl_[A-Za-z0-9_-]{8,96}$/.test(fields.captureRequestId) ||
      !fields.initiatorClientId || !fields.mediaId || !fields.approvedAt ||
      !fields.participantClientIds.includes(fields.initiatorClientId) ||
      !fields.participantSnapshot.length || fields.participantSnapshot.length !== fields.participantClientIds.length) return null;
  const body = Buffer.from(JSON.stringify(stable(fields))).toString("base64url");
  const signature = crypto.createHmac("sha256", key).update(body).digest("base64url");
  const token = `v1.${body}.${signature}`;
  if (!rememberRoomApprovalProof(fields, token)) return null;
  return token;
}
function verifyHighlightRoomStartProof(proof) {
  const key = signingKey("room-start");
  if (!key || typeof proof !== "string" || proof.length > 24000) return null;
  const parts = proof.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")); }
  catch { return null; }
  const fields = roomStartFields(parsed);
  const canonicalBody = Buffer.from(JSON.stringify(stable(fields))).toString("base64url");
  if (canonicalBody !== parts[1] || !fields.room || !fields.consentRequestId ||
      !/^hl_[A-Za-z0-9_-]{8,96}$/.test(fields.captureRequestId) || !fields.initiatorClientId ||
      !fields.mediaId || !fields.approvedAt || !fields.participantClientIds.includes(fields.initiatorClientId) ||
      !fields.participantSnapshot.length || fields.participantSnapshot.length !== fields.participantClientIds.length) return null;
  const expected = crypto.createHmac("sha256", key).update(parts[1]).digest("base64url");
  const a = Buffer.from(expected), b = Buffer.from(parts[2]);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? fields : null;
}

// Stateless proof that a submitted approval history is the unbroken ordered
// chain of relay-signed rounds. Every token must verify; each token's signed
// previousDigest must equal the digest of the token before it; the first round
// must start the chain. Relay memory is an additional check when it has
// data: whatever it registered must appear in the submitted chain as one
// contiguous run (so a restart or another instance that only saw some rounds
// never fails a genuine capture, while truncating a registered history does).
// Tokens issued before chaining existed (no previousDigest) are only accepted
// as a single round, or when relay memory matches the submitted history exactly.
function verifyRoomApprovalChain(tokens, registered = null) {
  const fail = reason => ({ ok:false, reason });
  if (!Array.isArray(tokens) || !tokens.length || tokens.length > 32) return fail("The live Highlight has invalid room approval history.");
  const digests = tokens.map(sha256Hex);
  let legacy = 0;
  for (let i = 0; i < tokens.length; i++) {
    const fields = verifyHighlightRoomStartProof(tokens[i]);
    if (!fields) return fail("A live Highlight contains an invalid or mismatched unanimous room approval.");
    const linked = Object.prototype.hasOwnProperty.call(fields, "previousDigest");
    if (!linked) { legacy++; continue; }
    if (i === 0 && fields.previousDigest !== "") return fail("The live Highlight approval history does not start at its first approval.");
    if (i > 0 && fields.previousDigest !== "" && fields.previousDigest !== digests[i - 1]) {
      return fail("The live Highlight approval history is out of order or has a missing round.");
    }
  }
  if (Array.isArray(registered)) {
    const n = registered.length;
    let contained = false;
    for (let start = 0; !contained && start + n <= digests.length; start++) {
      contained = registered.every((digest, offset) => digests[start + offset] === digest);
    }
    if (!contained) return fail("The live Highlight approval history is incomplete or does not match the relay's record.");
    if (legacy && n !== digests.length) return fail("The live Highlight approval history is incomplete or does not match the relay's record.");
  } else if (legacy && tokens.length > 1) {
    return fail("The live Highlight approval history cannot be verified after a relay restart.");
  }
  return { ok:true };
}

// Test-only: simulates a relay restart / a different instance (empty memory).
const __testOnly = { clearRoomApprovalHistories: () => roomApprovalHistories.clear() };

module.exports = { __testOnly, verifyRoomApprovalChain, signHighlightMessage, verifyHighlightMessage, signHighlightInteraction, verifyHighlightInteraction,
  signHighlightRoomStartProof, verifyHighlightRoomStartProof, getRoomApprovalProofHistory };
