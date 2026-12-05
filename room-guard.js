'use strict';

const crypto = require('node:crypto');
const net = require('node:net');

const IP_HASH_SALT = crypto.randomBytes(32);
const PLAYBACK_KINDS = new Set(['sync', 'buffering', 'seek-ready', 'transition-ready']);
const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{6}$/;

function normalizeIp(value) {
  let ip = String(value || '').trim();
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  if (ip.toLowerCase().startsWith('::ffff:')) ip = ip.slice(7);
  return net.isIP(ip) ? ip : null;
}

// Render fronts web services with Cloudflare. CF-Connecting-IP is the
// platform-provided client address; do not trust caller-controlled
// X-Forwarded-For values for security limits.
function getClientIp(headers = {}, remoteAddress = '') {
  const cloudflareIp = normalizeIp(headers['cf-connecting-ip']);
  if (cloudflareIp) return cloudflareIp;
  return normalizeIp(remoteAddress) || 'unknown';
}

function isValidRoomCode(room) {
  return ROOM_CODE_PATTERN.test(String(room || ''));
}

function roomAdmission({ exists, createRequested, knownMember }) {
  if (createRequested) {
    if (exists && !knownMember) return { allowed: false, reason: 'already-exists' };
    return { allowed: true, create: !exists };
  }
  if (!exists) return { allowed: false, reason: 'not-found' };
  return { allowed: true, create: false };
}

function createRoomGuard({ maxBuckets = 20000, bucketTtlMs = 2 * 60 * 60 * 1000 } = {}) {
  const buckets = new Map();

  function consume(key, capacity, refillMs, now = Date.now()) {
    if (!key) return { allowed: true, retryAfterMs: 0 };
    let bucket = buckets.get(key);
    if (!bucket) {
      // Map insertion order is our LRU queue. Evict one oldest bucket in O(1)
      // when full; do not scan the whole map on every attacker-controlled key.
      if (buckets.size >= maxBuckets) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      bucket = { tokens: capacity, updatedAt: now, lastSeenAt: now };
    } else {
      // Refresh recency for this bucket so eviction favours inactive identities.
      buckets.delete(key);
    }
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(capacity, bucket.tokens + elapsed / refillMs);
    bucket.updatedAt = now;
    bucket.lastSeenAt = now;
    buckets.set(key, bucket);
    if (bucket.tokens < 1) {
      return { allowed: false, retryAfterMs: Math.max(250, Math.ceil((1 - bucket.tokens) * refillMs)) };
    }
    bucket.tokens -= 1;
    return { allowed: true, retryAfterMs: 0 };
  }

  function sweep(now = Date.now(), targetDeletes = Infinity) {
    let removed = 0;
    for (const [key, bucket] of buckets) {
      if (now - bucket.lastSeenAt <= bucketTtlMs) continue;
      buckets.delete(key);
      removed++;
      if (removed >= targetDeletes) return removed;
    }
    return removed;
  }

  function ipKey(ip) {
    const source = String(ip || 'unknown');
    return crypto.createHmac('sha256', IP_HASH_SALT).update(source).digest('hex').slice(0, 24);
  }

  function checkConnection(ip, now) {
    // A generous IP backstop protects the handshake without imposing a low
    // per-household/per-campus concurrency cap.
    return consume(`connection:${ipKey(ip)}`, 120, 1000, now);
  }

  function checkRoomAttempt({ ip, clientId, creating = false, knownMember = false, now } = {}) {
    if (knownMember) return { allowed: true, retryAfterMs: 0 };
    const address = ipKey(ip);
    const client = String(clientId || '').slice(0, 128);
    const checks = creating
      ? [
          consume(`create:ip:${address}`, 12, 240000, now),
          consume(`create:client:short:${client}`, 5, 120000, now),
          consume(`create:client:hour:${client}`, 15, 240000, now)
        ]
      : [
          consume(`join:ip:${address}`, 60, 1000, now),
          consume(`join:client:${client}`, 10, 6000, now)
        ];
    return checks.find(result => !result.allowed) || { allowed: true, retryAfterMs: 0 };
  }

  function checkAccountRoomAttempt(accountId, creating = false, now) {
    if (!accountId) return { allowed: true, retryAfterMs: 0 };
    const id = String(accountId).slice(0, 128);
    const checks = creating
      ? [
          consume(`create:account:short:${id}`, 5, 120000, now),
          consume(`create:account:hour:${id}`, 15, 240000, now)
        ]
      : [consume(`join:account:${id}`, 20, 3000, now)];
    return checks.find(result => !result.allowed) || { allowed: true, retryAfterMs: 0 };
  }

  function checkMalformed(actorId, now) {
    const actor = String(actorId || 'unknown').slice(0, 128);
    // A small tolerance handles an isolated bad frame; repeated malformed
    // packets close the socket instead of spending CPU on endless JSON work.
    return consume(`malformed:${actor}`, 8, 10000, now);
  }

  function checkLegacyPlayback(actorId, now) {
    const actor = String(actorId || 'unknown').slice(0, 128);
    // Modern protocol playback is handled by the authoritative timeline and
    // returns before this guard. This generous fallback only bounds legacy
    // raw playback broadcasts when no authoritative timeline exists yet.
    return consume(`legacy-playback:${actor}`, 30, 100, now);
  }

  function checkMessage(actorId, kind, now) {
    const actor = String(actorId || 'unknown').slice(0, 128);
    if (PLAYBACK_KINDS.has(kind)) return { allowed: true, retryAfterMs: 0 };
    let limit;
    if (kind === 'chat' || kind === 'sticker') limit = [6, 1200];
    else if (kind === 'reaction' || kind === 'messageReaction') limit = [8, 625];
    else if (kind === 'typing') limit = [3, 1200];
    else if (kind === 'highlight-seek') limit = [4, 1250];
    else if (kind === 'highlight-start-request' || kind === 'highlight-start-vote' || kind === 'highlight-start-finish') limit = [5, 2000];
    else if (kind === 'system') limit = [5, 2000];
    else limit = [60, 250];
    return consume(`message:${kind}:${actor}`, limit[0], limit[1], now);
  }

  return {
    checkConnection,
    checkRoomAttempt,
    checkAccountRoomAttempt,
    checkMalformed,
    checkLegacyPlayback,
    checkMessage,
    sweep,
    get bucketCount() { return buckets.size; }
  };
}

module.exports = { createRoomGuard, getClientIp, isValidRoomCode, roomAdmission };
