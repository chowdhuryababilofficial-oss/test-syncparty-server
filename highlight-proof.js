const crypto = require("crypto");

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
  return fields;
}
function signHighlightRoomStartProof(input) {
  const key = signingKey("room-start");
  if (!key) return null;
  const fields = roomStartFields(input);
  if (!fields.room || !fields.consentRequestId || !/^hl_[A-Za-z0-9_-]{8,96}$/.test(fields.captureRequestId) ||
      !fields.initiatorClientId || !fields.mediaId || !fields.approvedAt ||
      !fields.participantClientIds.includes(fields.initiatorClientId) ||
      !fields.participantSnapshot.length || fields.participantSnapshot.length !== fields.participantClientIds.length) return null;
  const body = Buffer.from(JSON.stringify(stable(fields))).toString("base64url");
  const signature = crypto.createHmac("sha256", key).update(body).digest("base64url");
  return `v1.${body}.${signature}`;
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

module.exports = { signHighlightMessage, verifyHighlightMessage, signHighlightInteraction, verifyHighlightInteraction,
  signHighlightRoomStartProof, verifyHighlightRoomStartProof };
