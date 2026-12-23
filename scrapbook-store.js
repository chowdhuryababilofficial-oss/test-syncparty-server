const crypto = require("crypto");
const { AsyncLocalStorage } = require("async_hooks");
const { getSupabaseAdmin } = require("./supabase");
const { publicUser } = require("./auth-store");
const { verifyHighlightMessage, verifyHighlightInteraction, verifyHighlightRoomStartProof, getRoomApprovalProofHistory, verifyRoomApprovalChain } = require("./highlight-proof");

function id(prefix = "id") {
  return `${prefix}_${crypto.randomBytes(9).toString("hex")}`;
}

function now() { return Date.now(); }

const TMDB_IMG_RE = /image[.]tmdb[.]org[/]t[/]p[/]/;
const TMDB_BACKDROP_RE = /image[.]tmdb[.]org[/]t[/]p[/]w1280[/]/;
function tmdbBackdropFrom(list) {
  return Array.isArray(list) ? (list.find(u => typeof u === "string" && TMDB_BACKDROP_RE.test(u)) || null) : null;
}
function artworkTitleKey(value) {
  return String(value || "")
    .replace(/\s*[|•]\s*(?:s(?:eason)?\s*\d{1,2}\s*[:x.-]?\s*e(?:p(?:isode)?)?\s*\d{1,3}|episode\s*\d{1,3}|ep\.?\s*\d{1,3}).*$/i, " ")
    .replace(/\b(?:s(?:eason)?\s*\d{1,2}\s*[:x.-]?\s*e(?:p(?:isode)?)?\s*\d{1,3}|season\s*\d{1,2}\s*episode\s*\d{1,3}|episode\s*\d{1,3}|ep\.?\s*\d{1,3})\b.*$/i, " ")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function hasVerifiedTmdbIdentity(entry = {}) {
  if (String(entry.metadataProvider || entry.metadata_provider || "").toLowerCase() !== "tmdb") return false;
  const id = String(entry.metadataId || entry.metadata_id || "");
  if (!/^[1-9]\d*$/.test(id)) return false;
  // Both names must be present and agree. A valid-looking image.tmdb.org URL
  // or numeric ID is not proof that the asset belongs to the watched title.
  const title = artworkTitleKey(entry.title);
  const canonical = artworkTitleKey(entry.canonicalTitle || entry.canonical_title);
  return !!title && !!canonical && title === canonical;
}
function safeArtworkUrl(value, identity) {
  const url = safeImageUrl(value);
  if (!url) return null;
  return isTmdbUrl(url) && !hasVerifiedTmdbIdentity(identity) ? null : url;
}

function rowToEntry(row) {
  if (!row) return null;
  const identity = {
    title: row.title || "",
    canonicalTitle: row.canonical_title || "",
    metadataProvider: row.metadata_provider || "",
    metadataId: row.metadata_id || ""
  };
  const candidates = (Array.isArray(row.artwork_candidates) ? row.artwork_candidates : [])
    .map(url => safeArtworkUrl(url, identity)).filter(Boolean);
  const artwork = safeArtworkUrl(row.artwork, identity) || safeArtworkUrl(row.thumbnail, identity);
  const thumbnail = safeArtworkUrl(row.thumbnail, identity) || artwork;
  const backdrop = safeArtworkUrl(row.backdrop, identity) || safeArtworkUrl(tmdbBackdropFrom(candidates), identity);
  const verifiedTmdb = hasVerifiedTmdbIdentity(identity);
  return {
    id: row.id,
    userId: row.user_id,
    scope: row.scope,
    relationId: row.relation_id,
    sourceKey: row.source_key,
    title: row.title,
    kind: row.kind,
    contentType: row.content_type || row.kind,
    thumbnail,
    artwork,
    // Legacy rows may carry a TMDB backdrop in artwork_candidates. It is only
    // exposed when the row's provider ID and title identity are consistent.
    backdrop,
    artworkCandidates: candidates,
    canonicalTitle: row.canonical_title || row.title,
    platform: row.platform,
    season: seasonIntOrNull(row.season),
    episode: positiveIntOrNull(row.episode),
    episodeTitle: row.episode_title || null,
    episodeMetadataProvider: row.episode_metadata_provider || "",
    episodeMetadataId: row.episode_metadata_id || "",
    episodeNumberingSystem: row.episode_numbering_system || "",
    absoluteEpisodeNumber: positiveIntOrNull(row.absolute_episode_number),
    mediaPositionSec: nonNegativeIntOrNull(row.media_position_sec),
    mediaDurationSec: nonNegativeIntOrNull(row.media_duration_sec),
    progress: Number(row.progress || 0),
    status: row.status,
    watchDurationSec: Number(row.watch_duration_sec || 0),
    togetherDurationSec: Number(row.together_duration_sec || 0),
    sessionCount: Number(row.session_count || 0),
    completedAt: row.completed_at == null ? null : Number(row.completed_at),
    metadataProvider: String(row.metadata_provider || "").toLowerCase() === "tmdb" && !verifiedTmdb ? "" : (row.metadata_provider || ""),
    metadataId: String(row.metadata_provider || "").toLowerCase() === "tmdb" && !verifiedTmdb ? "" : (row.metadata_id || ""),
    metadataIdentityVerified: verifiedTmdb,
    metadataYear: String(row.metadata_provider || "").toLowerCase() === "tmdb" && !verifiedTmdb ? null : (row.metadata_year == null ? null : Number(row.metadata_year)),
    storyTotalEpisodes: Number(row.story_total_episodes || 0),
    storyEpisodesCompleted: Number(row.story_episodes_completed || 0),
    storyProgress: row.story_progress == null ? null : Number(row.story_progress),
    storyProgressConfidence: row.story_progress_confidence == null ? null : Number(row.story_progress_confidence),
    seriesEpisodeCounts: row.series_episode_counts && typeof row.series_episode_counts === "object" ? row.series_episode_counts : null,
    firstWatchedAt: Number(row.first_watched_at || 0),
    lastWatchedAt: Number(row.last_watched_at || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
    archivedAt: row.archived_at == null ? null : Number(row.archived_at)
  };
}

const CONTENT_TYPES = ["movie","series","anime","manual"];

// The episode identity extension columns are additive and may not exist yet
// on a previously deployed Supabase project. Saving a personal memory must
// remain available during that rollout: retain the canonical source key and
// the original metadata columns, while omitting only the six optional fields
// until the migration has been applied.
const OPTIONAL_EPISODE_COLUMNS = Object.freeze([
  "episode_metadata_provider", "episode_metadata_id", "episode_numbering_system",
  "absolute_episode_number", "media_position_sec", "media_duration_sec"
]);
function missingOptionalEpisodeColumn(error) {
  const code = String(error?.code || "");
  if (!(["PGRST204", "42703"].includes(code))) return null;
  const message = String(error?.message || error?.details || "");
  return OPTIONAL_EPISODE_COLUMNS.find(column => new RegExp(`\\b${column}\\b`, "i").test(message)) || null;
}
function withoutOptionalEpisodeColumns(value) {
  const out = { ...(value || {}) };
  for (const column of OPTIONAL_EPISODE_COLUMNS) delete out[column];
  return out;
}
async function writePersonalRow(queryForValues, values) {
  let result = await queryForValues(values);
  const absent = missingOptionalEpisodeColumn(result?.error);
  if (absent) {
    result = await queryForValues(withoutOptionalEpisodeColumns(values));
    if (!result?.error) {
      console.warn("[SyncParty Scrapbook] saved personal memory using legacy schema; optional episode column unavailable", { column: absent });
    }
  }
  if (result?.error) throw result.error;
  return result?.data ?? null;
}
function suppressDuplicateEntryDeltas(entry, existing) {
  // Direct /entries saves lack the V2 (sittingId, seq) ledger. A replay of
  // the same or an older client event (e.g. response lost after commit) must
  // not add its watch/session deltas again. A later event still accumulates.
  const incomingAt = Number(entry?.lastWatchedAt) || 0;
  const savedAt = Number(existing?.last_watched_at) || 0;
  if (!incomingAt || incomingAt > savedAt) return entry;
  return { ...entry, watchDurationDeltaSec: 0, togetherDurationDeltaSec: 0, sessionCountDelta: 0 };
}

// --- artwork provenance -----------------------------------------------------
// TMDB artwork is canonical. Page-derived images (og:image, site art) may only
// fill an EMPTY slot or replace other non-TMDB art; they can never override
// TMDB artwork, and TMDB art always heals a previously stored page image.
function isTmdbUrl(u) { return TMDB_IMG_RE.test(String(u || "")); }
function safeImageUrl(u) {
  const v = String(u == null ? "" : u).trim();
  return /^https?:[/][/]/i.test(v) && v.length <= 2000 ? v : null;
}
function pickArt(incoming, existing, identity) {
  const next = safeArtworkUrl(incoming, identity);
  const old = safeArtworkUrl(existing, identity);
  if (!next) return old;
  if (!old) return next;
  // Verified provider art remains preferred over a page-level fallback.
  if (isTmdbUrl(old) && hasVerifiedTmdbIdentity(identity) && !isTmdbUrl(next)) return old;
  return next;
}
function pickCandidates(incoming, existing, identity) {
  const next = (Array.isArray(incoming) ? incoming : []).map(url => safeArtworkUrl(url, identity)).filter(Boolean).slice(0, 8);
  const old = (Array.isArray(existing) ? existing : []).map(url => safeArtworkUrl(url, identity)).filter(Boolean);
  if (!next.length) return old;
  if (old.some(isTmdbUrl) && hasVerifiedTmdbIdentity(identity) && !next.some(isTmdbUrl)) return old;
  return next;
}
// Integer columns (bigint/integer) reject fractional values outright.
function toInt(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : 0; }

function normalizeEntry(entry, existing = null) {
  const t = now();
  const existingProvider = String(existing?.metadata_provider || "").toLowerCase();
  const existingIdentity = {
    title: existing?.title,
    canonicalTitle: existing?.canonical_title,
    metadataProvider: existing?.metadata_provider,
    metadataId: existing?.metadata_id
  };
  // An old mismatched TMDB identity must not be "sticky" merely because the
  // same row is being updated. Otherwise a corrupt ID/title pair could survive
  // every later heartbeat and keep poisoning artwork selection.
  const existingTmdbIdentityInvalid = existingProvider === "tmdb" && !hasVerifiedTmdbIdentity(existingIdentity);
  const existingHasTrustedIdentity = !!(existing?.metadata_provider && existing?.metadata_id) &&
    !existingTmdbIdentityInvalid;
  const providerMatchesExisting = !existingHasTrustedIdentity ||
    (String(entry.metadataProvider || "").toLowerCase() === existingProvider && String(entry.metadataId || "") === String(existing.metadata_id || ""));
  const incomingSeason = seasonIntOrNull(entry.season), incomingEpisode = positiveIntOrNull(entry.episode);
  const episodeCoordinatesConflict = (seasonIntOrNull(existing?.season) != null && incomingSeason != null && seasonIntOrNull(existing.season) !== incomingSeason) ||
    (positiveIntOrNull(existing?.episode) && incomingEpisode && positiveIntOrNull(existing.episode) !== incomingEpisode);
  const incomingMatchesExisting = providerMatchesExisting && !episodeCoordinatesConflict;
  const preserveVerifiedMetadata = existingHasTrustedIdentity && !incomingMatchesExisting;
  const oldTitle = existingTmdbIdentityInvalid ? "" : (existing?.title || "");
  const oldCanonical = existingTmdbIdentityInvalid ? "" : (existing?.canonical_title || "");
  const nextTitle = String((preserveVerifiedMetadata ? oldTitle : entry.title) || oldTitle || entry.title || "Untitled").slice(0,240);
  const nextCanonicalTitle = String((preserveVerifiedMetadata ? oldCanonical : entry.canonicalTitle) || oldCanonical || entry.canonicalTitle || entry.title || oldTitle || "Untitled").slice(0,240);
  let nextMetadataProvider = String((existingTmdbIdentityInvalid ? "" : existing?.metadata_provider) || entry.metadataProvider || "").slice(0,40);
  let nextMetadataId = String((existingTmdbIdentityInvalid ? "" : existing?.metadata_id) || entry.metadataId || "").slice(0,80);
  let nextMetadataYear = Number(!existingTmdbIdentityInvalid ? existing?.metadata_year : 0) > 0 ? Math.round(Number(existing.metadata_year)) : (Number(entry.metadataYear) > 0 ? Math.round(Number(entry.metadataYear)) : null);
  const artworkIdentity = { title: nextTitle, canonicalTitle: String(entry.canonicalTitle || existing?.canonical_title || ""), metadataProvider: nextMetadataProvider, metadataId: nextMetadataId };
  // A TMDB ID whose canonical title conflicts with the page title is a corrupt
  // identity. Drop that ID and its artwork together; never treat the CDN host
  // as proof that a poster belongs to this memory.
  if (nextMetadataProvider.toLowerCase() === "tmdb" && !hasVerifiedTmdbIdentity(artworkIdentity)) {
    nextMetadataProvider = ""; nextMetadataId = ""; nextMetadataYear = null;
    artworkIdentity.metadataProvider = ""; artworkIdentity.metadataId = "";
  }
  const art = pickArt(entry.artwork || entry.thumbnail, existing?.artwork || existing?.thumbnail, artworkIdentity);
  return {
    source_key: String(entry.sourceKey || existing?.source_key || "").slice(0, 180),
    title: nextTitle,
    // "manual" is a Manual Memory kept with /keep. It is a first-class type
    // so manually kept content is never mislabelled as movie/series/anime.
    kind: preserveVerifiedMetadata ? (existing?.kind || "movie") : (CONTENT_TYPES.includes(entry.contentType || entry.kind) ? (entry.contentType || entry.kind) : (existing?.kind || "movie")),
    content_type: preserveVerifiedMetadata ? (existing?.content_type || existing?.kind || "movie") : (CONTENT_TYPES.includes(entry.contentType || entry.kind) ? (entry.contentType || entry.kind) : (existing?.content_type || existing?.kind || "movie")),
    canonical_title: nextCanonicalTitle,
    artwork: art,
    backdrop: pickArt(entry.backdrop, existing?.backdrop, artworkIdentity),
    artwork_candidates: pickCandidates(entry.artworkCandidates, existing?.artwork_candidates, artworkIdentity),
    thumbnail: art,
    platform: String(entry.platform || existing?.platform || "").slice(0, 80),
    // Season zero is a valid Specials season; null is unknown.
    season: (preserveVerifiedMetadata ? seasonIntOrNull(existing?.season) : seasonIntOrNull(entry.season)) ?? seasonIntOrNull(existing?.season),
    episode: (preserveVerifiedMetadata ? positiveIntOrNull(existing?.episode) : positiveIntOrNull(entry.episode)) ?? positiveIntOrNull(existing?.episode),
    episode_title: (preserveVerifiedMetadata ? existing?.episode_title : (entry.episodeTitle || existing?.episode_title)) ? String(preserveVerifiedMetadata ? existing.episode_title : (entry.episodeTitle || existing.episode_title)).slice(0,240) : null,
    episode_metadata_provider: String(existing?.episode_metadata_provider || entry.episodeMetadataProvider || "").slice(0,40),
    episode_metadata_id: String(existing?.episode_metadata_id || entry.episodeMetadataId || "").slice(0,80),
    episode_numbering_system: String(existing?.episode_numbering_system || entry.episodeNumberingSystem || "").slice(0,40),
    absolute_episode_number: positiveIntOrNull(existing?.absolute_episode_number ?? entry.absoluteEpisodeNumber),
    progress: Math.max(fractionOrZero(entry.progress), fractionOrZero(existing?.progress)),
    media_position_sec: (() => {
      const incomingAt=Number(entry.lastWatchedAt)||t, existingAt=Number(existing?.last_watched_at)||0;
      const raw=nonNegativeIntOrNull(entry.mediaPositionSec ?? entry.currentTime);
      const duration=nonNegativeIntOrNull(entry.mediaDurationSec ?? entry.duration) ?? nonNegativeIntOrNull(existing?.media_duration_sec);
      if (existing && incomingAt < existingAt) return nonNegativeIntOrNull(existing.media_position_sec);
      if (raw == null) return nonNegativeIntOrNull(existing?.media_position_sec);
      return duration == null ? raw : Math.min(raw,duration);
    })(),
    media_duration_sec: (() => {
      const incomingAt=Number(entry.lastWatchedAt)||t, existingAt=Number(existing?.last_watched_at)||0;
      const raw=nonNegativeIntOrNull(entry.mediaDurationSec ?? entry.duration);
      if (existing && incomingAt < existingAt) return nonNegativeIntOrNull(existing.media_duration_sec);
      return raw ?? nonNegativeIntOrNull(existing?.media_duration_sec);
    })(),
    status: existing?.status === "completed" || entry.status === "completed" ? "completed" : (["completed", "watching", "paused"].includes(entry.status) ? entry.status : (existing?.status || "watching")),
    watch_duration_sec: toInt(existing
      ? Number(existing.watch_duration_sec || 0) + (Number(entry.watchDurationDeltaSec) || 0)
      : (Number(entry.watchDurationDeltaSec) || Number(entry.watchDurationSec) || 0)),
    together_duration_sec: toInt(existing
      ? Number(existing.together_duration_sec || 0) + (Number(entry.togetherDurationDeltaSec) || 0)
      : (Number(entry.togetherDurationDeltaSec) || Number(entry.togetherDurationSec) || 0)),
    session_count: toInt(Number(existing?.session_count || 0) + (Number(entry.sessionCountDelta) || 0)) || 1,
    completed_at: existing?.completed_at != null ? existing.completed_at : (Number(entry.completedAt) > 0 ? Math.round(Number(entry.completedAt)) : null),
    metadata_provider: nextMetadataProvider,
    metadata_id: nextMetadataId,
    metadata_year: nextMetadataYear,
    story_total_episodes: preserveVerifiedMetadata ? toInt(Number(existing?.story_total_episodes || 0)) : toInt(Number(entry.storyTotalEpisodes) || Number(existing?.story_total_episodes || 0)),
    story_episodes_completed: preserveVerifiedMetadata ? toInt(Number(existing?.story_episodes_completed || 0)) : toInt(Number(entry.storyEpisodesCompleted) || Number(existing?.story_episodes_completed || 0)),
    story_progress: preserveVerifiedMetadata || entry.storyProgress == null ? (existing?.story_progress ?? null) : fractionOrZero(entry.storyProgress),
    story_progress_confidence: preserveVerifiedMetadata || entry.storyProgressConfidence == null ? (existing?.story_progress_confidence ?? null) : fractionOrZero(entry.storyProgressConfidence),
    series_episode_counts: !preserveVerifiedMetadata && entry.seriesEpisodeCounts && typeof entry.seriesEpisodeCounts === "object" ? entry.seriesEpisodeCounts : (existing?.series_episode_counts || null),
    first_watched_at: Math.round(Math.min(Number(existing?.first_watched_at || 0) || Number(entry.firstWatchedAt) || t, Number(entry.firstWatchedAt) || t)),
    last_watched_at: Math.round(Math.max(Number(existing?.last_watched_at || 0), Number(entry.lastWatchedAt) || t)),
    updated_at: t
  };
}

async function getUser(userId) {
  const sb = getSupabaseAdmin();
  // party_name/party_avatar/party_color must be selected here too, otherwise
  // publicUser() below would fall back to the Google name on every
  // party-facing surface (Our Story, invitations, relationship UI).
  const { data, error } = await sb.from("users").select("id,name,email,avatar,color,party_name,party_avatar,party_color,provider").eq("id", userId).maybeSingle();
  if (error) throw error;
  return data ? {
    id: data.id, name: data.name, email: data.email, avatar: data.avatar, color: data.color,
    partyName: data.party_name || null, partyAvatar: data.party_avatar || null, partyColor: data.party_color || null,
    provider: data.provider
  } : null;
}

// archived_at / ended_at are additive columns. Ending or archiving an Our
// Story never deletes the relation or any shared memory — it only stamps the
// relation so it stops being the ONE active story and becomes read-only.
// Episode numbers must be positive; season zero is reserved for Specials.
// Null/empty/NaN/negative coordinates remain unknown and must stay NULL.
function positiveIntOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}
function seasonIntOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}
function nonNegativeIntOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}
function fractionOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

const RELATION_COLUMNS = "id,user1_id,user2_id,created_at,accepted_at,archived_at,ended_at";

// The single source of truth for "is this story the ONE active story?".
// Active === accepted AND not archived AND not ended. Everything else is
// history: still readable, never blocking a new story.
function isActiveRelationRow(row) {
  return !!(row && row.accepted_at && row.archived_at == null && row.ended_at == null);
}

async function getRelation(a, b) {
  const ids = [String(a), String(b)].sort();
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("relations")
    .select(RELATION_COLUMNS)
    .eq("user1_id", ids[0]).eq("user2_id", ids[1]).maybeSingle();
  if (error) throw error;
  return data || null;
}

// Looks a story up by its OWN id. getRelation(a, b) takes two USER ids and
// sorts them into the user1_id/user2_id pair, so passing a relation id there
// never matches anything.
async function getRelationById(relationId) {
  const value = String(relationId || "");
  if (!value) return null;
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("relations")
    .select(RELATION_COLUMNS)
    .eq("id", value).maybeSingle();
  if (error) throw error;
  return data || null;
}

async function relationView(r) {
  if (!r) return null;
  const [a, b] = await Promise.all([getUser(r.user1_id), getUser(r.user2_id)]);
  return {
    id: r.id,
    users: [publicUser(a), publicUser(b)],
    createdAt: Number(r.created_at || 0),
    acceptedAt: r.accepted_at == null ? null : Number(r.accepted_at),
    archivedAt: r.archived_at == null ? null : Number(r.archived_at),
    endedAt: r.ended_at == null ? null : Number(r.ended_at)
  };
}

async function listUserRelations(userId) {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("relations")
    .select(RELATION_COLUMNS)
    .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return Promise.all((data || []).map(relationView));
}

async function upsertEntry(userId, entry, sharedRelationId = null) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const sourceKey = String(entry.sourceKey || "").slice(0, 180);
  if (!sourceKey) return null;
  // Our Story: a direct shared save (manual /keep, older clients) is folded
  // into the chapter's ONE shared memory - never a v1 'shared:' copy.
  if (sharedRelationId) return directSharedSave(userId, sharedRelationId, { ...entry, sourceKey });
  // My Scrapbook: a direct personal save follows the journey generation
  // rules. A removed / purged (tombstoned) generation is never written again
  // - the save lands in a fresh generation instead of resurrecting what the
  // person deleted.
  const scope = personalScope(await currentGeneration(personalSpace(userId), journeyKeyOf({ ...entry, sourceKey })));
  const sb = getSupabaseAdmin();
  const { data: existing, error: findError } = await sb.from("scrapbook_entries")
    .select("*")
    .eq("user_id", userId)
    .eq("scope", scope)
    .eq("source_key", sourceKey)
    .maybeSingle();
  if (findError) throw findError;

  if (existing) {
    const event = suppressDuplicateEntryDeltas({ ...entry, sourceKey }, existing);
    const patch = normalizeEntry(event, existing);
    const data = await writePersonalRow(values => sb.from("scrapbook_entries")
      .update(values)
      .eq("id", existing.id)
      .select("*")
      .maybeSingle(), patch);
    return rowToEntry(data);
  }

  // Re-key one unambiguous legacy platform-scoped episode row when stronger
  // cross-platform identity arrives. This is an in-place identity correction:
  // no history row is deleted and normalizeEntry retains accumulated watch,
  // together, session and first/last-watched totals. If multiple candidates
  // exist, leave them untouched rather than risk merging remakes/duplicates.
  const season = seasonIntOrNull(entry.season);
  const episode = positiveIntOrNull(entry.episode);
  if (season != null && episode != null && (entry.metadataProvider && entry.metadataId || entry.metadataYear || entry.episodeMetadataId)) {
    let legacyQuery = sb.from("scrapbook_entries").select("*").eq("user_id", userId).eq("scope", scope)
      .eq("season", season).eq("episode", episode);
    if (entry.metadataProvider && entry.metadataId) {
      legacyQuery = legacyQuery.eq("metadata_provider", String(entry.metadataProvider)).eq("metadata_id", String(entry.metadataId));
    } else {
      const canonical = String(entry.canonicalTitle || entry.title || "").trim();
      if (canonical.length < 3 || !(Number(entry.metadataYear) > 0)) legacyQuery = null;
      else legacyQuery = legacyQuery.eq("metadata_year", Math.round(Number(entry.metadataYear)));
    }
    if (legacyQuery) {
      const { data: candidates, error: legacyFindError } = await legacyQuery.limit(3);
      if (legacyFindError) throw legacyFindError;
      const matches = (candidates || []).filter(r => r.source_key !== sourceKey && sameEpisodeIdentity(entry, {
        metadataProvider:r.metadata_provider, metadataId:r.metadata_id, metadataYear:r.metadata_year,
        canonicalTitle:r.canonical_title || r.title, title:r.title, season:r.season, episode:r.episode
      }));
      if (matches.length === 1) {
        const legacy = matches[0];
        const event = suppressDuplicateEntryDeltas({ ...entry, sourceKey }, legacy);
        const patch = normalizeEntry(event, legacy);
        const rekeyed = await writePersonalRow(values => sb.from("scrapbook_entries")
          .update(values).eq("id", legacy.id).select("*").maybeSingle(), patch);
        if (rekeyed) return rowToEntry(rekeyed);
      }
    }
  }

  const t = now();
  const values = normalizeEntry({ ...entry, sourceKey });
  const row = {
    id: id("entry"),
    user_id: userId,
    scope,
    relation_id: sharedRelationId,
    ...values,
    created_at: t
  };
  let { data, error } = await sb.from("scrapbook_entries").insert(row).select("*").maybeSingle();
  if (error) {
    if (error.code === "23505") return upsertEntry(userId, entry, sharedRelationId);
    // An existing deployment may not yet have the optional artwork/title columns.
    // Retry only the legacy-compatible fields; anime still correctly requires the
    // existing kind/content_type constraint to permit it.
    const absentEpisodeColumn = missingOptionalEpisodeColumn(error);
    if (absentEpisodeColumn) {
      // Preserve the existing series provider metadata and canonical source
      // key; only the six additive columns are omitted before the migration.
      const compatible = await sb.from("scrapbook_entries").insert(withoutOptionalEpisodeColumns(row)).select("*").maybeSingle();
      if (!compatible.error) return rowToEntry(compatible.data);
      error = compatible.error;
    }
    const modernSchemaError = !absentEpisodeColumn && /column .*?(content_type|canonical_title|artwork|artwork_candidates|backdrop|metadata_provider|metadata_id|metadata_year|episode_title|story_total_episodes|story_episodes_completed|story_progress|story_progress_confidence|series_episode_counts|together_duration_sec|session_count|completed_at).*?(does not exist|unknown)/i.test(String(error.message || ""));
    if (modernSchemaError) {
      // Every column named in the regex above must be stripped here too —
      // this list previously only dropped the original three (content_type/
      // canonical_title/artwork) even after the regex was widened to cover
      // all the newer optional columns added since. On any deployment still
      // missing one of those newer columns, the retry below re-inserted the
      // very same offending column and failed with the identical error,
      // which is why brand-new rows (e.g. every entry in a guest → account
      // history migration, which is all first-time inserts) surfaced as a
      // generic "SyncParty server error." Existing rows were unaffected
      // since they go through the UPDATE branch above, not this one.
      const legacyRow = { ...row };
      delete legacyRow.content_type;
      delete legacyRow.canonical_title;
      delete legacyRow.artwork;
      delete legacyRow.artwork_candidates;
      delete legacyRow.backdrop;
      delete legacyRow.metadata_provider;
      delete legacyRow.metadata_id;
      delete legacyRow.metadata_year;
      delete legacyRow.episode_title;
      delete legacyRow.episode_metadata_provider;
      delete legacyRow.episode_metadata_id;
      delete legacyRow.episode_numbering_system;
      delete legacyRow.absolute_episode_number;
      delete legacyRow.media_position_sec;
      delete legacyRow.media_duration_sec;
      delete legacyRow.story_total_episodes;
      delete legacyRow.story_episodes_completed;
      delete legacyRow.story_progress;
      delete legacyRow.story_progress_confidence;
      delete legacyRow.series_episode_counts;
      delete legacyRow.together_duration_sec;
      delete legacyRow.session_count;
      delete legacyRow.completed_at;
      const legacy = await sb.from("scrapbook_entries").insert(legacyRow).select("*").maybeSingle();
      if (!legacy.error) return rowToEntry(legacy.data);
      error = legacy.error;
    }
    throw error;
  }
  return rowToEntry(data);
}

async function createInvite(fromUserId, toUserId) {
  const sb = getSupabaseAdmin();
  const relation = await getRelation(fromUserId, toUserId);
  // Only an ACTIVE story short-circuits the invitation. Previously any
  // accepted row did, including one that had already been ended/archived:
  // "Start Our Story" then returned the dead relation as if it were live, so
  // the pair could never start a new story with each other and the UI kept
  // showing the old story as active. An ended story must be re-invited like
  // any other, and accepting revives it as a new chapter (see respondInvite).
  if (isActiveRelationRow(relation)) return { relation: await relationView(relation) };
  const { data: existing, error: findError } = await sb.from("invites")
    .select("*").eq("from_user_id", fromUserId).eq("to_user_id", toUserId).eq("status", "pending").maybeSingle();
  if (findError) throw findError;
  if (existing) return { invite: rowToInvite(existing) };
  const invite = { id: id("invite"), from_user_id: fromUserId, to_user_id: toUserId, status: "pending", created_at: now(), responded_at: null };
  const { data, error } = await sb.from("invites").insert(invite).select("*").maybeSingle();
  if (error) throw error;
  return { invite: rowToInvite(data) };
}

function rowToInvite(row) {
  if (!row) return null;
  return {
    id: row.id,
    fromUserId: row.from_user_id,
    toUserId: row.to_user_id,
    status: row.status,
    createdAt: Number(row.created_at || 0),
    respondedAt: row.responded_at == null ? null : Number(row.responded_at)
  };
}

async function listInvites(userId) {
  const sb = getSupabaseAdmin();
  const [incoming, outgoing] = await Promise.all([
    sb.from("invites").select("*").eq("to_user_id", userId).eq("status", "pending").order("created_at", { ascending: false }),
    sb.from("invites").select("*").eq("from_user_id", userId).eq("status", "pending").order("created_at", { ascending: false })
  ]);
  if (incoming.error) throw incoming.error;
  if (outgoing.error) throw outgoing.error;
  const incomingRows = await Promise.all((incoming.data || []).map(async r => ({ ...rowToInvite(r), fromUser: publicUser(await getUser(r.from_user_id)) })));
  const outgoingRows = await Promise.all((outgoing.data || []).map(async r => ({ ...rowToInvite(r), toUser: publicUser(await getUser(r.to_user_id)) })));
  return { pendingIncoming: incomingRows, pendingOutgoing: outgoingRows };
}

// Relationship page snapshot: one relation query, one pending-invite query,
// and one bulk profile query. This replaces the former N+1 pattern where the
// route queried the same relation sets multiple times and relationView/listInvites
// re-read the same users once per row.
async function relationshipSnapshot(userId, partnerId = null) {
  const uid = String(userId || "");
  const pid = String(partnerId || "");
  const validFilterId = value => /^[A-Za-z0-9_-]{1,128}$/.test(String(value || ""));
  if (!validFilterId(uid)) throw new Error("Invalid authenticated user id.");
  const partner = pid && pid !== uid && validFilterId(pid) ? pid : null;
  const sb = getSupabaseAdmin();
  const relationFilter = partner
    ? `user1_id.eq.${uid},user2_id.eq.${uid},user1_id.eq.${partner},user2_id.eq.${partner}`
    : `user1_id.eq.${uid},user2_id.eq.${uid}`;
  const [relationResult, inviteResult] = await Promise.all([
    sb.from("relations").select(RELATION_COLUMNS).or(relationFilter).order("created_at", { ascending: false }),
    sb.from("invites").select("*").or(`from_user_id.eq.${uid},to_user_id.eq.${uid}`).eq("status", "pending").order("created_at", { ascending: false })
  ]);
  if (relationResult.error) throw relationResult.error;
  if (inviteResult.error) throw inviteResult.error;

  const relationRows = relationResult.data || [];
  const inviteRows = inviteResult.data || [];
  const includes = (row, id) => !!id && (String(row.user1_id) === id || String(row.user2_id) === id);
  const myRows = relationRows.filter(row => includes(row, uid));
  const partnerRows = partner ? relationRows.filter(row => includes(row, partner)) : [];
  const pair = partner ? relationRows.find(row => includes(row, uid) && includes(row, partner)) || null : null;

  const profileIds = new Set([uid]);
  if (partner) profileIds.add(partner);
  for (const row of relationRows) { profileIds.add(String(row.user1_id)); profileIds.add(String(row.user2_id)); }
  for (const row of inviteRows) {
    if (String(row.to_user_id) === uid) profileIds.add(String(row.from_user_id));
    if (String(row.from_user_id) === uid) profileIds.add(String(row.to_user_id));
  }
  const profileResult = await sb.from("users")
    .select("id,name,email,avatar,color,party_name,party_avatar,party_color,provider")
    .in("id", [...profileIds]);
  if (profileResult.error) throw profileResult.error;
  const profileById = new Map((profileResult.data || []).map(row => [String(row.id), {
    id:row.id, name:row.name, email:row.email, avatar:row.avatar, color:row.color,
    partyName:row.party_name || null, partyAvatar:row.party_avatar || null,
    partyColor:row.party_color || null, provider:row.provider
  }]));

  const view = row => row ? ({
    id:row.id,
    users:[publicUser(profileById.get(String(row.user1_id))), publicUser(profileById.get(String(row.user2_id)))],
    createdAt:Number(row.created_at || 0),
    acceptedAt:row.accepted_at == null ? null : Number(row.accepted_at),
    archivedAt:row.archived_at == null ? null : Number(row.archived_at),
    endedAt:row.ended_at == null ? null : Number(row.ended_at)
  }) : null;
  const pendingIncoming = inviteRows.filter(row => String(row.to_user_id) === uid).map(row => ({
    ...rowToInvite(row), fromUser:publicUser(profileById.get(String(row.from_user_id)))
  }));
  const pendingOutgoing = inviteRows.filter(row => String(row.from_user_id) === uid).map(row => ({
    ...rowToInvite(row), toUser:publicUser(profileById.get(String(row.to_user_id)))
  }));
  const activeMine = myRows.find(isActiveRelationRow) || null;
  const activePartner = partnerRows.find(isActiveRelationRow) || null;
  return {
    relation:view(pair),
    activeRelation:view(activeMine),
    partnerActiveRelation:view(activePartner),
    relations:myRows.map(view),
    pendingIncoming,
    pendingOutgoing
  };
}

async function respondInvite(inviteId, userId, accept) {
  const sb = getSupabaseAdmin();
  const { data: inv, error: findError } = await sb.from("invites")
    .select("*").eq("id", inviteId).eq("to_user_id", userId).eq("status", "pending").maybeSingle();
  if (findError) throw findError;
  if (!inv) return { error: "Invitation no longer exists." };
  const respondedAt = now();
  const { error: updateError } = await sb.from("invites").update({ status: accept ? "accepted" : "declined", responded_at: respondedAt }).eq("id", inviteId);
  if (updateError) throw updateError;
  if (!accept) return { relation: null };
  const ids = [inv.from_user_id, inv.to_user_id].sort();
  const existing = await getRelation(inv.from_user_id, inv.to_user_id);
  let relation = existing;
  if (!relation) {
    const row = { id: id("rel"), user1_id: ids[0], user2_id: ids[1], created_at: respondedAt, accepted_at: respondedAt };
    const { data, error } = await sb.from("relations").insert(row).select("*").maybeSingle();
    if (error) {
      if (error.code === "23505") relation = await getRelation(inv.from_user_id, inv.to_user_id);
      else throw error;
    } else relation = data;
    if (relation) await startChapter(null, relation);
  } else if (!isActiveRelationRow(relation)) {
    const before = relation;
    // Re-accepting after an end/archive starts a NEW chapter on the same
    // relation row: archived_at/ended_at are cleared so the story is active
    // again, while every shared memory already attached to it is preserved.
    const { data, error } = await sb.from("relations")
      .update({ accepted_at: relation.accepted_at || respondedAt, archived_at: null, ended_at: null })
      .eq("id", relation.id).select("*").maybeSingle();
    if (error) throw error;
    relation = data;
    // A restart is a NEW Story Chapter; the closed one is never reopened.
    await startChapter(before, relation);
  } else {
    await ensureChapters(relation);
  }
  return { relation: await relationView(relation) };
}

// Returns the single active Our Story for a user, if any. "Active" means
// accepted and neither archived nor ended, which is what enforces the
// one-active-story-at-a-time rule and blocks third-party invitations.
async function getActiveRelationRow(userId) {
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("relations")
    .select(RELATION_COLUMNS)
    .or(`user1_id.eq.${userId},user2_id.eq.${userId}`)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data || []).find(isActiveRelationRow) || null;
}

// Ends or archives an Our Story. Both are non-destructive: the relation row
// and every shared scrapbook_entries row stay exactly as they are, so the
// story remains viewable read-only and personal memories are untouched. After
// this the user is free to start a new Our Story with someone else.
async function closeRelation(relationId, userId, mode = "end") {
  const sb = getSupabaseAdmin();
  const { data: row, error: findError } = await sb.from("relations")
    .select(RELATION_COLUMNS).eq("id", String(relationId)).maybeSingle();
  if (findError) throw findError;
  if (!row) return { error: "That story no longer exists." };
  if (![row.user1_id, row.user2_id].includes(String(userId))) return { error: "You are not part of this story." };
  if (row.archived_at != null || row.ended_at != null) return { relation: await relationView(row) };

  const t = now();
  // Ending also archives, so an ended story still shows up in the archived
  // list as read-only rather than disappearing.
  const patch = mode === "archive" ? { archived_at: t } : { archived_at: t, ended_at: t };
  const { data, error } = await sb.from("relations").update(patch).eq("id", row.id).select(RELATION_COLUMNS).maybeSingle();
  if (error) throw error;
  await closeOpenChapter(row, userId, mode, t);

  // Any still-pending invitation tied to this pair is stale once the story is
  // closed; leaving it pending would block a fresh Our Story later.
  const { error: inviteError } = await sb.from("invites")
    .update({ status: "declined", responded_at: t })
    .eq("status", "pending")
    .or(`and(from_user_id.eq.${row.user1_id},to_user_id.eq.${row.user2_id}),and(from_user_id.eq.${row.user2_id},to_user_id.eq.${row.user1_id})`);
  if (inviteError) throw inviteError;

  return { relation: await relationView(data || { ...row, ...patch }) };
}

// Unarchive ( = reopen ) a story the user archived or ended. Non-destructive
// and symmetric with closeRelation(): it clears the archive/end stamps so the
// story becomes the active one again. Refused when either side already has a
// DIFFERENT active story, which keeps the "one active Our Story" rule true.
async function reopenRelation(relationId, userId) {
  const sb = getSupabaseAdmin();
  const { data: row, error: findError } = await sb.from("relations")
    .select(RELATION_COLUMNS).eq("id", String(relationId)).maybeSingle();
  if (findError) throw findError;
  if (!row) return { error: "That story no longer exists." };
  if (![row.user1_id, row.user2_id].includes(String(userId))) return { error: "You are not part of this story." };
  if (isActiveRelationRow(row)) return { relation: await relationView(row) };
  if (!row.accepted_at) return { error: "That story was never accepted." };

  const [mine, theirs] = await Promise.all([
    getActiveRelationRow(row.user1_id),
    getActiveRelationRow(row.user2_id)
  ]);
  const blocking = [mine, theirs].find(r => r && String(r.id) !== String(row.id));
  if (blocking) return { error: "One of you already has an active Our Story. End it first." };

  const { data, error } = await sb.from("relations")
    .update({ archived_at: null, ended_at: null })
    .eq("id", row.id).select(RELATION_COLUMNS).maybeSingle();
  if (error) throw error;
  await startChapter(row, data || { ...row, archived_at: null, ended_at: null });
  return { relation: await relationView(data || { ...row, archived_at: null, ended_at: null }) };
}

// Compares what the client believes it has against what is actually stored,
// so the Sync & Backup panel can show real confirmed/pending/failed state
// instead of guessing. Read-only: it never writes entries.
async function reconcileEntries(userId, entries = []) {
  const stored = await listPersonalV2(userId, { includeArchived: true, includeTwins: true });
  const byKey = new Map();
  // Personal wins on a tie; Our Story chapter memories fill in watches that
  // only live in a shared memory, which otherwise read back as "pending".
  let sharedCount = 0;
  const chapters = await chaptersForUser(userId);
  for (const c of chapters) for (const e of (await listSharedV2(userId, { chapterId: c.id, includeHidden: true })).entries) { sharedCount++; if (!byKey.has(e.sourceKey)) byKey.set(e.sourceKey, e); }
  for (const e of stored) byKey.set(e.sourceKey, e);
  const out = [];
  for (const candidate of (Array.isArray(entries) ? entries.slice(0, 500) : [])) {
    const sourceKey = String(candidate?.sourceKey || "");
    if (!sourceKey) continue;
    const match = byKey.get(sourceKey);
    if (!match) {
      out.push({ sourceKey, state: "pending" });
      continue;
    }
    // Confirmed means the server has at least as much watch time as the
    // client does; otherwise the client still holds unsent progress.
    const clientSec = Math.max(0, Number(candidate.watchDurationSec) || 0);
    const behind = clientSec > (Number(match.watchDurationSec) || 0) + 1;
    out.push({ sourceKey, state: behind ? "pending" : "synced", id: match.id });
  }
  return { entries: out, reconciledAt: now(), storedCount: stored.length, sharedCount };
}

// Archive/restore or remove specific entries the user owns. Archiving keeps
// the memory and only hides it from the default timeline.
async function setEntriesArchived(userId, entryIds, archived) {
  const ids = (Array.isArray(entryIds) ? entryIds : []).map(String).filter(Boolean).slice(0, 500);
  if (!ids.length) return { entries: [] };
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("scrapbook_entries")
    .update({ archived_at: archived ? now() : null, updated_at: now() })
    .eq("user_id", userId)
    .in("id", ids)
    .select("*");
  if (error) throw error;
  return { entries: (data || []).map(rowToEntry) };
}

async function removeEntries(userId, entryIds) {
  const ids = (Array.isArray(entryIds) ? entryIds : []).map(String).filter(Boolean).slice(0, 500);
  if (!ids.length) return { removed: 0 };
  const sb = getSupabaseAdmin();
  const { data, error } = await sb.from("scrapbook_entries").select("*").eq("user_id", userId).in("id", ids);
  if (error) throw error;
  // Always the V2 journey removal: soft remove (restorable for 30 days,
  // purged by maintenance afterwards), tombstoned so no later save of the
  // same journey can resurrect it.
  const keys = [...new Set((data || []).filter(r => scopeGeneration(r.scope) != null).map(r => journeyKeyOf(rowToEntry(r))))];
  for (const journeyKey of keys) await journeyAction(userId, { space: "personal", journeyKey, action: "remove" });
  return { removed: (data || []).length, soft: true };
}

// ---------------------------------------------------------------------------
// Highlights: private scene/conversation records. Kept separate from
// scrapbook_entries (which represent watched titles) and from generated
// Memory Moments. All access is owner- or relationship-checked by this store.
// ---------------------------------------------------------------------------
const HIGHLIGHT_MAX_MESSAGES = 120;
const HIGHLIGHT_MAX_SEGMENTS = 24;
const HIGHLIGHT_MAX_PLAYBACK_EVENTS = 240;
const HIGHLIGHT_MAX_INTERACTION_EVENTS = 600;
function highlightText(value, max = 300) {
  return String(value == null ? "" : value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").slice(0, max);
}
function highlightNumber(value) {
  if (value == null || String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) / 1000 : null;
}
function normalizeHighlightRecord(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Object.assign(new Error("Invalid Highlight."), { status: 400 });
  const requestId = highlightText(input.requestId, 100);
  if (!/^hl_[A-Za-z0-9_-]{8,96}$/.test(requestId)) throw Object.assign(new Error("A valid Highlight request ID is required."), { status: 400 });
  const mediaIn = input.media && typeof input.media === "object" ? input.media : {};
  const mediaId = highlightText(mediaIn.mediaId || mediaIn.sourceKey, 240);
  const title = highlightText(mediaIn.title, 240).trim();
  if (!mediaId || !title) throw Object.assign(new Error("Highlight media identity is incomplete."), { status: 400 });
  let sourceUrl = null;
  try {
    const u = new URL(String(mediaIn.sourceUrl || ""));
    if (u.protocol === "https:" || u.protocol === "http:") {
      for (const key of [...u.searchParams.keys()]) if (/(token|auth|session|signature|sig|password|secret|key)/i.test(key)) u.searchParams.delete(key);
      sourceUrl = u.toString().slice(0, 2000);
    }
  } catch {}
  const segmentsInput = Array.isArray(input.segments) ? input.segments : [];
  if (segmentsInput.length > HIGHLIGHT_MAX_SEGMENTS) throw Object.assign(new Error(`A Highlight cannot contain more than ${HIGHLIGHT_MAX_SEGMENTS} playback segments.`), { status: 413 });
  const segmentsIn = segmentsInput;
  if (!segmentsIn.length) throw Object.assign(new Error("At least one playback segment is required."), { status: 400 });
  const segments = segmentsIn.map((seg, index) => {
    const startSeconds = highlightNumber(seg?.startSeconds);
    const endSeconds = highlightNumber(seg?.endSeconds);
    if (startSeconds == null || endSeconds == null || endSeconds < startSeconds) throw Object.assign(new Error(`Playback segment ${index + 1} has an invalid timestamp range.`), { status: 400 });
    const segmentMediaId = highlightText(seg?.mediaId || mediaId, 240);
    if (segmentMediaId !== mediaId) throw Object.assign(new Error("A Highlight cannot combine different media identities."), { status: 400 });
    return { mediaId, startSeconds, endSeconds, startedAt: Math.max(0, Number(seg.startedAt) || 0), endedAt: Math.max(0, Number(seg.endedAt) || 0) };
  });
  const messagesInput = Array.isArray(input.messages) ? input.messages : [];
  if (messagesInput.length > HIGHLIGHT_MAX_MESSAGES) throw Object.assign(new Error(`A Highlight cannot contain more than ${HIGHLIGHT_MAX_MESSAGES} messages.`), { status: 413 });
  const messagesIn = messagesInput;
  if (!messagesIn.length) throw Object.assign(new Error("A Highlight must contain at least one eligible chat message."), { status: 400 });
  let captureRoom = null;
  const messages = messagesIn.map((m, index) => {
    if (!m || typeof m !== "object" || m.highlightConsent !== true || !verifyHighlightMessage(m)) throw Object.assign(new Error(`Message ${index + 1} has no valid relay-issued Highlight consent proof.`), { status: 403 });
    const messageMediaId = highlightText(m.mediaSnapshot?.mediaId || m.mediaSnapshot?.sourceKey, 240);
    const messageRoom = highlightText(m.highlightRoom, 80);
    if (!messageMediaId || messageMediaId !== mediaId) throw Object.assign(new Error(`Message ${index + 1} belongs to a different media identity.`), { status: 400 });
    if (!messageRoom) throw Object.assign(new Error(`Message ${index + 1} has no room identity.`), { status: 400 });
    if (captureRoom == null) captureRoom = messageRoom;
    else if (captureRoom !== messageRoom) throw Object.assign(new Error("A Highlight cannot combine chat messages from different rooms."), { status: 400 });
    const messageId = highlightText(m.messageId, 128);
    const authorId = highlightText(m.authorId, 128);
    const text = highlightText(m.text, 300);
    if (!messageId || !authorId || !text) throw Object.assign(new Error(`Message ${index + 1} is incomplete.`), { status: 400 });
    const positionSeconds = highlightNumber(m.positionSeconds);
    const snapshotPosition = highlightNumber(m.mediaSnapshot?.positionSeconds);
    if (positionSeconds == null || snapshotPosition == null || Math.abs(positionSeconds - snapshotPosition) > 0.01) {
      throw Object.assign(new Error(`Message ${index + 1} has inconsistent playback timestamp metadata.`), { status: 400 });
    }
    const segmentIndex = Number.isInteger(m.segmentIndex) && m.segmentIndex >= 0 ? m.segmentIndex : (segments.length === 1 && m.segmentIndex == null ? 0 : null);
    if (segmentIndex == null) throw Object.assign(new Error(`Message ${index + 1} has no valid playback segment assignment.`), { status: 400 });
    const segment = segments[segmentIndex];
    if (!segment || positionSeconds < segment.startSeconds - 3 || positionSeconds > segment.endSeconds + 3) {
      throw Object.assign(new Error(`Message ${index + 1} falls outside its saved playback segment.`), { status: 400 });
    }
    const reply = m.replyTo && typeof m.replyTo === "object" ? {
      id: highlightText(m.replyTo.id, 128),
      name: highlightText(m.replyTo.name, 24),
      text: highlightText(m.replyTo.text, 300)
    } : null;
    const reactions = {};
    if (m.reactions && typeof m.reactions === "object" && !Array.isArray(m.reactions)) {
      for (const [key, value] of Object.entries(m.reactions).slice(0, 24)) {
        const count = Math.max(0, Math.min(999, Math.round(Number(value) || 0)));
        if (count) reactions[highlightText(key, 64)] = count;
      }
    }
    return {
      messageId, authorId,
      authorAccountId: highlightText(m.authorAccountId, 128) || null,
      authorName: highlightText(m.authorName, 24) || "Guest",
      authorAvatar: highlightText(m.authorAvatar, 8) || "🙂",
      authorColor: /^#[0-9a-f]{3,8}$/i.test(String(m.authorColor || "")) ? String(m.authorColor) : "#54a0ff",
      text, sentAt: Math.max(0, Number(m.sentAt) || 0),
      positionSeconds,
      playbackPaused: typeof m.mediaSnapshot?.paused === "boolean" ? m.mediaSnapshot.paused : null,
      segmentIndex,
      highlightConsent: true, replyTo: reply, reactions
    };
  });
  const eventsInput = Array.isArray(input.playbackEvents) ? input.playbackEvents : [];
  if (eventsInput.length > HIGHLIGHT_MAX_PLAYBACK_EVENTS) throw Object.assign(new Error(`A Highlight cannot contain more than ${HIGHLIGHT_MAX_PLAYBACK_EVENTS} playback state events.`), { status: 413 });
  // Playback/interaction events are optional replay decoration. An event that
  // fails verification is dropped on its own; it never invalidates the
  // otherwise valid messages (and is never stored, so proof checks are not
  // weakened). The count caps above still reject abusive payloads outright.
  let droppedPlaybackEvents = 0;
  const playbackEvents = eventsInput.flatMap((event, index) => {
    const type = event?.type === "pause" || event?.type === "resume" ? event.type : null;
    const segmentIndex = Number.isInteger(event?.segmentIndex) && event.segmentIndex >= 0 ? event.segmentIndex : null;
    const positionSeconds = highlightNumber(event?.positionSeconds);
    const sentAt = Math.max(0, Number(event?.sentAt) || 0);
    const actorId = highlightText(event?.actorId,128);
    const actorAccountId = highlightText(event?.actorAccountId,128) || null;
    const actorName = highlightText(event?.actorName,24) || null;
    const actorAvatar = highlightText(event?.actorAvatar,8) || null;
    const eventId = highlightText(event?.eventId,128);
    const segment = segmentIndex == null ? null : segments[segmentIndex];
    // The relay only issues this proof while the participant's own message
    // consent is on, and the HMAC covers highlightConsent:true. So a valid
    // proof IS the consent evidence; the client-supplied flag is never trusted
    // (and clients do not need to send it).
    const playbackProofInput = {
      kind:"playback-state",eventId,highlightRoom:captureRoom,id:actorId,
      actorAccountId,name:actorName || "A viewer",avatar:actorAvatar,
      highlightConsent:true,sentAt
    };
    const participantVerified = verifyHighlightInteraction(playbackProofInput,event?.highlightInteractionProof);
    const relayProofValid = !eventId.startsWith("playback_") || participantVerified;
    if (!type || !segment || positionSeconds == null || sentAt <= 0 || positionSeconds < segment.startSeconds - 3 || positionSeconds > segment.endSeconds + 3 || !relayProofValid) {
      droppedPlaybackEvents++;
      return [];
    }
    return [{
      type, segmentIndex, positionSeconds, sentAt,
      actorId:actorId || null,
      actorAccountId,
      actorName,
      actorAvatar,
      // A legacy/unprefixed event may still be rendered for compatibility,
      // but it is not participant evidence unless its relay signature verifies.
      participantVerified
    }];
  }).sort((a, b) => a.sentAt - b.sentAt);
  const interactionInput = Array.isArray(input.interactionEvents) ? input.interactionEvents : [];
  if (interactionInput.length > HIGHLIGHT_MAX_INTERACTION_EVENTS) throw Object.assign(new Error(`A Highlight cannot contain more than ${HIGHLIGHT_MAX_INTERACTION_EVENTS} interaction events.`), { status: 413 });
  const messageIds = new Set(messages.map(message => message.messageId));
  let droppedInteractionEvents = 0;
  const interactionEvents = interactionInput.flatMap((event, index) => {
    const type = ["quick-reaction", "message-reaction", "typing-start", "typing-stop", "seek"].includes(event?.type) ? event.type : null;
    const eventId = highlightText(event?.eventId, 128);
    const actorId = highlightText(event?.actorId, 128);
    const actorName = highlightText(event?.actorName, 24) || "Guest";
    const sentAt = Math.max(0, Number(event?.sentAt) || 0);
    const segmentIndex = Number.isInteger(event?.segmentIndex) && event.segmentIndex >= 0 ? event.segmentIndex : null;
    const positionSeconds = highlightNumber(event?.positionSeconds);
    const segment = segmentIndex == null ? null : segments[segmentIndex];
    const proofKind = type === "quick-reaction" ? "reaction" : type === "message-reaction" ? "messageReaction" :
      type === "typing-start" || type === "typing-stop" ? "typing" : type === "seek" ? "highlight-seek" : "";
    const proofInput = {
      kind: proofKind, eventId, highlightRoom: highlightText(event?.highlightRoom, 80),
      id: actorId, actorAccountId: highlightText(event?.actorAccountId, 128) || null,
      name: actorName, avatar: event?.actorAvatar == null || String(event.actorAvatar) === "" ? null : highlightText(event.actorAvatar, 8),
      sentAt, highlightConsent: event?.highlightConsent === true,
      emoji: event?.emoji == null ? undefined : highlightText(event.emoji, 32),
      messageId: event?.messageId == null ? undefined : highlightText(event.messageId, 128),
      action: event?.action == null ? undefined : (event.action === "remove" ? "remove" : "add"),
      typing: type === "typing-start" ? true : type === "typing-stop" ? false : undefined,
      fromSeconds: event?.fromSeconds == null ? undefined : highlightNumber(event.fromSeconds),
      toSeconds: event?.toSeconds == null ? undefined : highlightNumber(event.toSeconds)
    };
    if (!type || !eventId || !actorId || !sentAt || !segment || positionSeconds == null ||
        positionSeconds < segment.startSeconds - 3 || positionSeconds > segment.endSeconds + 3 ||
        proofInput.highlightRoom !== captureRoom || !proofInput.highlightConsent ||
        !verifyHighlightInteraction(proofInput, event?.highlightInteractionProof)) {
      droppedInteractionEvents++; return [];
    }
    if (type === "quick-reaction" && !proofInput.emoji) { droppedInteractionEvents++; return []; }
    if (type === "message-reaction" && (!proofInput.messageId || !messageIds.has(proofInput.messageId) || !["add", "remove"].includes(proofInput.action) || !proofInput.emoji)) {
      droppedInteractionEvents++; return [];
    }
    if (type === "seek" && (proofInput.fromSeconds == null || proofInput.toSeconds == null ||
        Math.abs(proofInput.toSeconds - proofInput.fromSeconds) < 0.25 || Math.abs(positionSeconds - proofInput.toSeconds) > 0.25)) {
      droppedInteractionEvents++; return [];
    }
    return [{
      eventId, type, actorId, actorAccountId:proofInput.actorAccountId, actorName,
      actorAvatar:proofInput.avatar || null,
      sentAt, positionSeconds, segmentIndex, highlightConsent:true,
      emoji:proofInput.emoji || null, messageId:proofInput.messageId || null, action:proofInput.action || null,
      fromSeconds:proofInput.fromSeconds ?? null, toSeconds:proofInput.toSeconds ?? null,
      highlightRoom:proofInput.highlightRoom,
      highlightInteractionProof:String(event.highlightInteractionProof)
    }];
  }).sort((a, b) => a.sentAt - b.sentAt);
  const createdAt = Math.max(0, Number(input.createdAt) || now());
  return {
    requestId,
    title: highlightText(input.title, 100).trim() || title,
    note: highlightText(input.note, 1000),
    media: {
      mediaId, sourceKey: mediaId, title,
      platform: highlightText(mediaIn.platform, 80),
      season: mediaIn.season != null && String(mediaIn.season).trim() !== "" && Number.isInteger(Number(mediaIn.season)) && Number(mediaIn.season) >= 0 ? Number(mediaIn.season) : null,
      episode: Number.isInteger(Number(mediaIn.episode)) && Number(mediaIn.episode) > 0 ? Number(mediaIn.episode) : null,
      canonicalTitle: highlightText(mediaIn.canonicalTitle || title, 240).trim() || title,
      contentType: ["movie", "series", "anime"].includes(String(mediaIn.contentType || "").toLowerCase()) ? String(mediaIn.contentType).toLowerCase() : null,
      metadataProvider: highlightText(mediaIn.metadataProvider, 40).toLowerCase() || null,
      metadataId: highlightText(mediaIn.metadataId, 80) || null,
      metadataYear: Number(mediaIn.metadataYear) > 0 ? Math.round(Number(mediaIn.metadataYear)) : null,
      metadataIdentityVerified: mediaIn.metadataIdentityVerified === true,
      episodeMetadataProvider: highlightText(mediaIn.episodeMetadataProvider,40).toLowerCase() || null,
      episodeMetadataId: highlightText(mediaIn.episodeMetadataId,80) || null,
      episodeNumberingSystem: highlightText(mediaIn.episodeNumberingSystem,40).toLowerCase() || null,
      absoluteEpisodeNumber: Number.isInteger(Number(mediaIn.absoluteEpisodeNumber)) && Number(mediaIn.absoluteEpisodeNumber)>0 ? Number(mediaIn.absoluteEpisodeNumber) : null,
      mediaPositionSec: Number.isFinite(Number(mediaIn.mediaPositionSec)) && Number(mediaIn.mediaPositionSec)>=0 ? Math.round(Number(mediaIn.mediaPositionSec)) : null,
      mediaDurationSec: Number.isFinite(Number(mediaIn.mediaDurationSec)) && Number(mediaIn.mediaDurationSec)>0 ? Math.round(Number(mediaIn.mediaDurationSec)) : null,
      seriesTitle: highlightText(mediaIn.seriesTitle, 240) || null,
      titleCandidates: (Array.isArray(mediaIn.titleCandidates) ? mediaIn.titleCandidates : []).map(v => highlightText(v, 240)).filter(Boolean).slice(0, 8),
      typeHints: (Array.isArray(mediaIn.typeHints) ? mediaIn.typeHints : []).map(v => highlightText(v, 40)).filter(Boolean).slice(0, 12),
      pathname: highlightText(mediaIn.pathname, 500) || null,
      artwork: isTmdbUrl(mediaIn.artwork) ? String(mediaIn.artwork).slice(0, 1000) : null,
      backdrop: isTmdbUrl(mediaIn.backdrop) ? String(mediaIn.backdrop).slice(0, 1000) : null,
      artworkCandidates: [...new Set((Array.isArray(mediaIn.artworkCandidates) ? mediaIn.artworkCandidates : []).filter(isTmdbUrl).map(v=>String(v).slice(0,1000)))].slice(0,10),
      sourceUrl
    },
    segments, messages, playbackEvents, interactionEvents, createdAt,
    createdBy: highlightText(input.createdBy, 128) || null,
    createdByName: highlightText(input.createdByName, 24) || null,
    highlightRoom: captureRoom,
    captureMode: input.captureMode === "ongoing" ? "ongoing" : "historical"
  };
}

// Live capture consent is a relay-issued attestation, not a client assertion.
// Every start/resume round must bind the same capture, media, room and owner.
// A changed account behind an existing client ID invalidates the capture.
function verifyLiveHighlightConsent(ownerId, input, record) {
  if (record.captureMode !== "ongoing") return null;
  const denied = message => { throw Object.assign(new Error(message), { status:403 }); };
  if (Number(input?.roomConsentVersion) !== 1 || typeof input?.roomConsentProof !== "string") {
    denied("A live Highlight requires unanimous relay-verified room approval.");
  }
  if (input?.createdByAccountId != null && String(input.createdByAccountId) !== String(ownerId)) {
    denied("The live Highlight creator does not match the authenticated account.");
  }
  const requestId = typeof input?.roomConsentRequestId === "string" ? input.roomConsentRequestId.trim() : "";
  if (!requestId || requestId.length > 100) {
    denied("The live Highlight is missing its current room-consent request ID.");
  }
  const approvals = Array.isArray(input.roomConsentApprovals) && input.roomConsentApprovals.length
    ? input.roomConsentApprovals : [input.roomConsentProof];
  if (approvals.length > 32 || approvals.some(value => typeof value !== "string" || !value.startsWith("v1."))) {
    denied("The live Highlight has invalid room approval history.");
  }
  // The top-level proof must be the newest resume/start approval, not merely
  // any older valid token retained in the history array.
  if (approvals[approvals.length - 1] !== input.roomConsentProof) {
    denied("The latest live Highlight approval is missing from its approval history.");
  }
  // Do not trust the client to tell us how many start/resume rounds occurred.
  // The submitted rounds must form the unbroken signed chain (verified
  // statelessly, so relay restarts and other instances are fine); relay
  // memory, when present, must match it. A truncated history fails closed.
  const chain = verifyRoomApprovalChain(approvals, getRoomApprovalProofHistory(record.highlightRoom, record.requestId, ownerId));
  if (!chain.ok) denied(chain.reason);
  const verified = [];
  const clientAccounts = new Map();
  for (const token of approvals) {
    const proof = verifyHighlightRoomStartProof(token);
    if (!proof || proof.captureRequestId !== record.requestId ||
        proof.room !== record.highlightRoom || proof.mediaId !== record.media.mediaId ||
        String(proof.initiatorAccountId || "") !== String(ownerId) ||
        !proof.initiatorClientId || !proof.participantSnapshot.some(item =>
          item.clientId === proof.initiatorClientId && String(item.accountId || "") === String(ownerId))) {
      denied("A live Highlight contains an invalid or mismatched unanimous room approval.");
    }
    if (token === input.roomConsentProof && requestId !== proof.consentRequestId) {
      denied("The latest live Highlight approval does not match its consent request.");
    }
    for (const participant of proof.participantSnapshot) {
      const account = participant.accountId == null ? null : String(participant.accountId);
      if (clientAccounts.has(participant.clientId) && clientAccounts.get(participant.clientId) !== account) {
        denied("A room participant changed accounts during the live Highlight.");
      }
      clientAccounts.set(participant.clientId, account);
    }
    verified.push(proof);
  }
  const latest = verifyHighlightRoomStartProof(input.roomConsentProof);
  return { proofs:verified, latest, clientAccounts };
}

function filterHighlightDataForApprovedParticipants(data, clientAccounts) {
  const allowed = (clientId, accountId) => {
    const id = String(clientId || "");
    if (!id || !clientAccounts.has(id)) return false;
    const approvedAccount = clientAccounts.get(id);
    return String(accountId || "") === String(approvedAccount || "");
  };
  const filtered = { ...(data || {}) };
  filtered.messages = (Array.isArray(filtered.messages) ? filtered.messages : [])
    .filter(message => allowed(message.authorId, message.authorAccountId));
  const messageIds = new Set(filtered.messages.map(message => String(message.messageId)));
  filtered.messages = filtered.messages.map(message => ({
    ...message,
    replyTo:message.replyTo?.id && messageIds.has(String(message.replyTo.id)) ? message.replyTo : null
  }));
  filtered.playbackEvents = (Array.isArray(filtered.playbackEvents) ? filtered.playbackEvents : [])
    .filter(event => allowed(event.actorId, event.actorAccountId));
  filtered.interactionEvents = (Array.isArray(filtered.interactionEvents) ? filtered.interactionEvents : [])
    .filter(event => allowed(event.actorId, event.actorAccountId));
  return filtered;
}
function highlightRowView(row) {
  return {
    id: row.id, ownerId: row.user_id, scope: row.scope, relationId: row.relation_id || null,
    requestId: row.request_id, data: row.data || {}, createdAt: Number(row.created_at || 0), updatedAt: Number(row.updated_at || 0),
    ...(typeof row.hiddenForUser === "boolean" ? { hiddenForUser:row.hiddenForUser } : {})
  };
}
async function resolveHighlightArtwork(record) {
  const media = record?.media;
  if (!media) return record;
  // Page-derived logos/avatars are never trusted as movie or series art.
  const previousArtwork = isTmdbUrl(media.artwork) ? media.artwork : null;
  const previousBackdrop = isTmdbUrl(media.backdrop) ? media.backdrop : null;
  media.artwork = previousArtwork;
  media.backdrop = previousBackdrop;
  if (!process.env.TMDB_API_TOKEN) return record;
  try {
    const sourcePath = (() => { try { return new URL(media.sourceUrl || "").pathname; } catch { return media.pathname || ""; } })();
    const meta = {
      title: media.title,
      seriesTitle: media.seriesTitle || media.canonicalTitle || media.title,
      titleCandidates: Array.isArray(media.titleCandidates) ? media.titleCandidates : [],
      pathname: media.pathname || sourcePath,
      platform: media.platform || "",
      season: media.season,
      episode: media.episode,
      seriesYear: media.metadataYear,
      typeHints: Array.isArray(media.typeHints) ? media.typeHints : [],
      metadataYear: media.metadataYear
    };
    const provisional = {
      contentType: media.contentType || (media.season != null && media.episode != null ? "series" : null),
      title: media.canonicalTitle || media.title,
      canonicalTitle: media.canonicalTitle || media.title,
      season: media.season,
      episode: media.episode,
      metadataYear: media.metadataYear,
      metadataProvider: media.metadataProvider || "",
      metadataId: media.metadataId || ""
    };
    const resolved = await require("./metadata-resolver").resolve({ meta, provisional });
    if (resolved?.eligible && resolved.metadataIdentityVerified === true &&
        String(resolved.metadataProvider || "").toLowerCase() === "tmdb" && /^[1-9]\d*$/.test(String(resolved.metadataId || ""))) {
      media.metadataProvider = "tmdb";
      media.metadataId = String(resolved.metadataId);
      media.metadataIdentityVerified = true;
      media.metadataYear = Number(resolved.metadataYear) > 0 ? Number(resolved.metadataYear) : media.metadataYear;
      media.contentType = ["movie", "series", "anime"].includes(resolved.contentType) ? resolved.contentType : media.contentType;
      media.title = highlightText(resolved.title || media.title, 240) || media.title;
      media.canonicalTitle = highlightText(resolved.canonicalTitle || resolved.title || media.canonicalTitle, 240) || media.title;
      const candidates = [...(Array.isArray(resolved.artworkCandidates) ? resolved.artworkCandidates : []),
        resolved.artwork, resolved.backdrop, previousArtwork, previousBackdrop]
        .filter(isTmdbUrl).map(value=>String(value).slice(0,1000));
      media.artworkCandidates = [...new Set(candidates)].slice(0,10);
      media.artwork = media.artworkCandidates.find(url=>/\/w(?:185|342|500|780)\//i.test(url)) || media.artworkCandidates[0] || null;
      media.backdrop = isTmdbUrl(resolved.backdrop) ? resolved.backdrop : (media.artworkCandidates.find(url=>/\/w1280\//i.test(url)) || previousBackdrop);
      if (resolved.episodeMetadataProvider) media.episodeMetadataProvider = String(resolved.episodeMetadataProvider).slice(0,40);
      if (resolved.episodeMetadataId) media.episodeMetadataId = String(resolved.episodeMetadataId).slice(0,80);
      if (resolved.episodeNumberingSystem) media.episodeNumberingSystem = String(resolved.episodeNumberingSystem).slice(0,40);
      if (resolved.absoluteEpisodeNumber) media.absoluteEpisodeNumber = Number(resolved.absoluteEpisodeNumber);
    }
  } catch (error) {
    // Artwork resolution is best-effort and must never prevent the Highlight
    // itself from being saved or alter message/playback integrity.
    console.warn("[SyncParty Highlights] artwork resolution unavailable:", error?.message || error);
  }
  return record;
}
function filterHighlightDataForRelation(data, relation) {
  const memberIds = new Set([relation?.user1_id, relation?.user2_id]
    .map(value => String(value || "")).filter(Boolean));
  const filtered = { ...(data || {}) };
  filtered.messages = (Array.isArray(filtered.messages) ? filtered.messages : [])
    .filter(message => message.authorAccountId && memberIds.has(String(message.authorAccountId)));
  const includedMessageIds = new Set(filtered.messages.map(message => String(message.messageId)));
  filtered.messages = filtered.messages.map(message => ({
    ...message,
    replyTo:message.replyTo?.id && includedMessageIds.has(String(message.replyTo.id)) ? message.replyTo : null
  }));
  filtered.playbackEvents = (Array.isArray(filtered.playbackEvents) ? filtered.playbackEvents : [])
    .filter(event => event.actorAccountId && memberIds.has(String(event.actorAccountId)));
  filtered.interactionEvents = (Array.isArray(filtered.interactionEvents) ? filtered.interactionEvents : [])
    .filter(event => event.actorAccountId && memberIds.has(String(event.actorAccountId)));
  return filtered;
}
async function createHighlight(userId, input) {
  const record = normalizeHighlightRecord(input);
  const ownerId = String(userId);
  const sb = getSupabaseAdmin();
  const existing = await q(sb.from("scrapbook_highlights").select("*").eq("user_id", ownerId).eq("request_id", record.requestId).maybeSingle());
  // A previously committed, server-verified row is already the authoritative
  // idempotency result. Return it unchanged on late retries (including after a
  // relay restart has aged out the in-memory proof registry); never re-route it.
  if (record.captureMode === "ongoing" && existing && !existing.deleted_at &&
      existing.data?.roomConsentVerified === true &&
      String(existing.data?.requestId || "") === record.requestId &&
      String(existing.data?.media?.mediaId || "") === record.media.mediaId) {
    const view = highlightRowView(existing);
    return { highlight:view, duplicate:true, shared:existing.scope === "shared",
      sharedHighlight:existing.scope === "shared" ? view : null, sharedReason:null };
  }
  // A live Highlight cannot be persisted at all without a valid relay-issued
  // unanimous start/resume proof. Historical chat selections remain personal
  // by default; relationship state alone is never evidence of co-presence.
  const consent = verifyLiveHighlightConsent(ownerId, input, record);
  if (consent) {
    Object.assign(record, {
      roomConsentVersion:1,
      roomConsentRequestId:consent.latest.consentRequestId,
      roomConsentVerified:true
    });
    // Only activity produced by clients included in a signed approval round
    // can be stored. This also blocks late joiners and account-switched IDs.
    Object.assign(record, filterHighlightDataForApprovedParticipants(record, consent.clientAccounts));
  }
  await resolveHighlightArtwork(record);
  const requestedRelationId = highlightText(input?.relationId, 128);
  let row = existing;
  let duplicate = !!existing;

  // Relationship context is considered only for an ongoing capture with a
  // valid relay proof. A historical selection has no signed room roster, so
  // it is private until its owner explicitly chooses Share to Our Story.
  const relationLookupWasUncertain = input?.storyLookupStatus === "unavailable" || input?.storyLookupStatus === "unknown";
  let activeRelation = null;
  const candidateRelation = record.captureMode === "ongoing" && (requestedRelationId || relationLookupWasUncertain)
    ? await getActiveRelationRow(ownerId) : null;
  if (candidateRelation && isActiveRelationRow(candidateRelation) &&
      (!requestedRelationId || String(candidateRelation.id) === requestedRelationId)) {
    activeRelation = candidateRelation;
  }
  const partnerId = activeRelation
    ? String(activeRelation.user1_id) === ownerId ? String(activeRelation.user2_id) : String(activeRelation.user1_id)
    : null;
  // The partner must be in every signed start/resume snapshot. Being in an
  // unrelated Our Story, or joining only after capture began, is insufficient.
  const partnerApprovedEveryRound = !!(consent && partnerId && consent.proofs.every(proof =>
    proof.participantAccountIds.includes(partnerId)));
  const canAutoShare = !!(record.captureMode === "ongoing" && activeRelation && partnerApprovedEveryRound);
  let targetScope = canAutoShare ? "shared" : "personal";
  let targetRelationId = canAutoShare ? String(activeRelation.id) : null;
  let sharingFallbackReason = null;

  if (consent) {
    if (targetScope === "shared") {
      const relationOnlyRecord = filterHighlightDataForRelation(record, activeRelation);
      if (!relationOnlyRecord.messages.length) {
        // Do not lose a valid, unanimously approved capture merely because
        // the only eligible chat came from a room guest. Keep that content in
        // the creator's Personal Highlights; it cannot become a shared copy.
        targetScope = "personal";
        targetRelationId = null;
        sharingFallbackReason = "no-relationship-messages";
      } else {
        Object.assign(record, relationOnlyRecord);
        // Internal server-derived marker used only to prevent a legacy/manual
        // API call from moving a personal live capture into a partner's Story.
        record.roomConsentEligibleRelationId = targetRelationId;
      }
    }
    // Never expose the HMAC proof or third-party participant roster in saved
    // Highlight payloads. Only the verified result is retained.
    delete record.roomConsentProof;
    delete record.roomConsentApprovals;
  }

  // Backward-compatible repair of a deterministic shared twin already made by
  // an older release after an explicit Share action. This path only discovers
  // and reuses an existing shared row; it never creates or infers a new share.
  // It must run before the tombstone return so a retry can resolve a personal
  // row that was already soft-deleted after its legacy shared twin was found.
  if (input?.legacyShareRecovery === true && requestedRelationId) {
    const legacyRelation = await getActiveRelationRow(ownerId);
    if (legacyRelation && isActiveRelationRow(legacyRelation) && String(legacyRelation.id) === requestedRelationId) {
      const legacyRequestId = "hl_share_" + crypto.createHash("sha256")
        .update(`${ownerId}|${record.requestId}|${requestedRelationId}`).digest("hex").slice(0, 48);
      const legacyRow = await q(sb.from("scrapbook_highlights").select("*")
        .eq("user_id", ownerId).eq("request_id", legacyRequestId).maybeSingle());
      if (legacyRow && !legacyRow.deleted_at && legacyRow.scope === "shared" && String(legacyRow.relation_id) === requestedRelationId) {
        const safeData = filterHighlightDataForRelation(legacyRow.data, legacyRelation);
        let safeRow = legacyRow;
        if (JSON.stringify(safeData) !== JSON.stringify(legacyRow.data || {})) {
          const { data:updatedSafeRow, error:safeError } = await sb.from("scrapbook_highlights").update({ data:safeData, updated_at:now() })
            .eq("id", String(legacyRow.id)).eq("user_id", ownerId).select("*").single();
          if (safeError) throw safeError;
          safeRow = updatedSafeRow;
        }
        if (row && !row.deleted_at && row.scope === "personal") {
          const { error:softDeleteError } = await sb.from("scrapbook_highlights").update({ deleted_at:now(), updated_at:now() })
            .eq("id", String(row.id)).eq("user_id", ownerId);
          if (softDeleteError) throw softDeleteError;
        }
        const view = highlightRowView(safeRow);
        return { highlight:view, duplicate:true, shared:true, sharedHighlight:view, sharedReason:null };
      }
    }
  }

  if (row?.deleted_at) {
    const deletedView = highlightRowView(row);
    return { highlight:deletedView, duplicate:true, shared:false,
      sharedHighlight:null,
      sharedReason:row.scope === "shared" ? "shared-copy-deleted" : "highlight-deleted" };
  }

  if (targetScope === "shared" && record.captureMode === "ongoing" && row?.scope === "personal") {
    // Reconcile only an already-created legacy manual-share twin. Do not
    // promote a personal record just because a relationship became active on
    // a later retry; the destination chosen for a request is immutable.
    if (input?.legacyShareRecovery === true) {
      const legacySharedRequestId = "hl_share_" + crypto.createHash("sha256")
        .update(`${ownerId}|${record.requestId}|${targetRelationId}`).digest("hex").slice(0, 48);
      const legacySharedRow = await q(sb.from("scrapbook_highlights").select("*")
        .eq("user_id", ownerId).eq("request_id", legacySharedRequestId).maybeSingle());
      if (legacySharedRow && !legacySharedRow.deleted_at && legacySharedRow.scope === "shared" &&
          String(legacySharedRow.relation_id) === targetRelationId) {
        const safeLegacyData = filterHighlightDataForRelation(legacySharedRow.data, activeRelation);
        const { data:safeLegacyRow, error:safeError } = await sb.from("scrapbook_highlights")
          .update({ data:safeLegacyData, updated_at:now() }).eq("id", String(legacySharedRow.id))
          .eq("user_id", ownerId).select("*").single();
        if (safeError) throw safeError;
        return { highlight:highlightRowView(safeLegacyRow), duplicate:true, shared:true,
          sharedHighlight:highlightRowView(safeLegacyRow), sharedReason:null };
      }
    }
    return { highlight:highlightRowView(row), duplicate:true, shared:false, sharedHighlight:null,
      sharedReason:"destination-immutable" };
  }

  if (row && targetScope === "personal" && row.scope === "shared") {
    // Never silently demote an existing shared memory because a retry happens
    // after relationship state changes.
    return { highlight:highlightRowView(row), duplicate:true, shared:true, sharedHighlight:highlightRowView(row) };
  }

  if (!row) {
    const t = now();
    const candidate = {
      id:id("hl"), user_id:ownerId, scope:targetScope, relation_id:targetRelationId,
      request_id:record.requestId, data:record, created_at:t, updated_at:t, deleted_at:null
    };
    const { data, error } = await sb.from("scrapbook_highlights").insert(candidate).select("*").single();
    if (error) {
      if (String(error.code) === "23505") {
        row = await q(sb.from("scrapbook_highlights").select("*").eq("user_id", ownerId).eq("request_id", record.requestId).maybeSingle());
        if (!row) throw error;
        duplicate = true;
      } else throw error;
    } else row = data;
  }
  const view = highlightRowView(row);
  let sharedReason = null;
  if (row.scope !== "shared") {
    if (record.captureMode === "historical" && requestedRelationId) sharedReason = "historical-capture-requires-explicit-share";
    else if (record.captureMode === "ongoing" && activeRelation && !partnerApprovedEveryRound) sharedReason = "room-consent-required";
    else if (record.captureMode === "ongoing" && sharingFallbackReason) sharedReason = sharingFallbackReason;
    else if (requestedRelationId && record.captureMode === "ongoing" && !activeRelation) sharedReason = "captured-relation-inactive";
  }
  return {
    highlight:view, duplicate, shared:row.scope === "shared",
    sharedHighlight:row.scope === "shared" ? view : null,
    sharedReason
  };
}
async function listHighlights(userId, scope = "personal", options = {}) {
  const sb = getSupabaseAdmin();
  let query = sb.from("scrapbook_highlights").select("*").eq("scope", scope).is("deleted_at", null);
  if (scope === "personal") query = query.eq("user_id", String(userId));
  else {
    const { data: relations, error: relationError } = await sb.from("relations").select("id").or(`user1_id.eq.${String(userId)},user2_id.eq.${String(userId)}`);
    if (relationError) throw relationError;
    const relationIds = (relations || []).map(r => String(r.id)).filter(Boolean);
    if (!relationIds.length) return [];
    query = query.in("relation_id", relationIds);
  }
  const { data, error } = await query.order("created_at", { ascending: false }).limit(200);
  if (error) throw error;
  let rows = data || [];
  if (scope === "shared" && rows.length) {
    const { data:hiddenRows, error:hiddenError } = await sb.from("scrapbook_highlight_hidden")
      .select("highlight_id").eq("user_id", String(userId));
    if (hiddenError) throw hiddenError;
    const hiddenIds = new Set((hiddenRows || []).map(item => String(item.highlight_id)));
    if (options.includeHidden === true) {
      rows = rows.map(row => ({ ...row, hiddenForUser:hiddenIds.has(String(row.id)) }));
    } else {
      rows = rows.filter(row => !hiddenIds.has(String(row.id)));
    }
  }
  // Lazily repair older Highlight cards that were saved before canonical
  // artwork resolution existed. Cap work per list request and update only the
  // existing JSON data; ownership, scope, timestamps and message history stay intact.
  let recoveryBudget = 4;
  return Promise.all(rows.map(async row => {
    const media = row?.data?.media;
    const verifiedArtwork = media?.metadataIdentityVerified === true &&
      String(media?.metadataProvider || "").toLowerCase() === "tmdb" && /^[1-9]\d*$/.test(String(media?.metadataId || ""));
    const hasCandidate = [media?.artwork,media?.backdrop,...(Array.isArray(media?.artworkCandidates)?media.artworkCandidates:[])].some(isTmdbUrl);
    if (!media || !process.env.TMDB_API_TOKEN ||
        (verifiedArtwork && hasCandidate && isTmdbUrl(media.artwork) && isTmdbUrl(media.backdrop)) || recoveryBudget <= 0) {
      return highlightRowView(row);
    }
    recoveryBudget--;
    try {
      const repaired = { ...(row.data || {}), media:{ ...media } };
      await resolveHighlightArtwork(repaired);
      if (!isTmdbUrl(repaired.media.artwork) && !isTmdbUrl(repaired.media.backdrop)) return highlightRowView(row);
      const updatedData = { ...(row.data || {}), media:repaired.media };
      const updatedRow = await q(sb.from("scrapbook_highlights").update({ data:updatedData, updated_at:now() })
        .eq("id", String(row.id)).eq("user_id", String(row.user_id)).maybeSingle());
      return highlightRowView(updatedRow || { ...row, data:updatedData });
    } catch (repairError) {
      console.warn("[SyncParty Highlights] artwork recovery skipped:", repairError?.message || repairError);
      return highlightRowView(row);
    }
  }));
}
function isVerifiedStoredInteractionParticipant(event, captureRoom) {
  const type = String(event?.type || "");
  const proofKind = type === "quick-reaction" ? "reaction" : type === "message-reaction" ? "messageReaction" :
    type === "typing-start" || type === "typing-stop" ? "typing" : type === "seek" ? "highlight-seek" : "";
  if (!proofKind || String(event?.highlightRoom || "") !== String(captureRoom || "") || event?.highlightConsent !== true) return false;
  const proofInput = {
    kind:proofKind,
    eventId:highlightText(event.eventId,128),
    highlightRoom:highlightText(event.highlightRoom,80),
    id:highlightText(event.actorId,128),
    actorAccountId:highlightText(event.actorAccountId,128) || null,
    name:highlightText(event.actorName,24) || "Guest",
    avatar:event.actorAvatar == null || String(event.actorAvatar) === "" ? null : highlightText(event.actorAvatar,8),
    sentAt:Math.max(0,Number(event.sentAt)||0),
    highlightConsent:true,
    emoji:event.emoji == null ? undefined : highlightText(event.emoji,32),
    messageId:event.messageId == null ? undefined : highlightText(event.messageId,128),
    action:event.action == null ? undefined : (event.action === "remove" ? "remove" : "add"),
    typing:type === "typing-start" ? true : type === "typing-stop" ? false : undefined,
    fromSeconds:event.fromSeconds == null ? undefined : highlightNumber(event.fromSeconds),
    toSeconds:event.toSeconds == null ? undefined : highlightNumber(event.toSeconds)
  };
  return !!(proofInput.actorAccountId && proofInput.id && proofInput.eventId && proofInput.sentAt &&
    verifyHighlightInteraction(proofInput,event.highlightInteractionProof));
}

async function shareHighlight(userId, highlightId, options = {}) {
  const sb = getSupabaseAdmin();
  const row = await q(sb.from("scrapbook_highlights").select("*").eq("id", String(highlightId)).eq("user_id", String(userId)).is("deleted_at", null).maybeSingle());
  if (!row) return { ok:false, status:404, error:"Highlight not found." };
  if (row.scope === "shared") return { ok:true, duplicate:true, highlight:highlightRowView(row) };
  if (options?.confirmed !== true) {
    return { ok:false, status:428, error:"Confirm that you want to share this personal Highlight with your Our Story partner." };
  }
  if (row.data?.captureMode === "ongoing" &&
      (row.data?.roomConsentVerified !== true || !row.data?.roomConsentEligibleRelationId)) {
    return { ok:false, status:403, error:"This live Highlight cannot be shared because your Our Story partner was not verified in every original room approval." };
  }
  const relation = await getActiveRelationRow(userId);
  if (!relation || !isActiveRelationRow(relation)) return { ok:false, status:409, error:"An active Our Story is required to share a Highlight." };
  if (row.data?.captureMode === "ongoing" && String(row.data?.roomConsentEligibleRelationId || "") !== String(relation.id)) {
    return { ok:false, status:403, error:"This live Highlight was not approved with your current Our Story partner in the original room." };
  }
  const legacySharedRequestId = "hl_share_" + crypto.createHash("sha256")
    .update(`${String(userId)}|${row.request_id}|${relation.id}`).digest("hex").slice(0, 48);
  const legacySharedRow = await q(sb.from("scrapbook_highlights").select("*")
    .eq("user_id", String(userId)).eq("request_id", legacySharedRequestId).maybeSingle());
  if (legacySharedRow && !legacySharedRow.deleted_at &&
      legacySharedRow.scope === "shared" && String(legacySharedRow.relation_id) === String(relation.id)) {
    const safeLegacyData = filterHighlightDataForRelation(legacySharedRow.data, relation);
    const { data:safeLegacyRow, error:safeError } = await sb.from("scrapbook_highlights")
      .update({ data:safeLegacyData, updated_at:now() })
      .eq("id", String(legacySharedRow.id)).eq("user_id", String(userId)).select("*").single();
    if (safeError) throw safeError;
    const { error } = await sb.from("scrapbook_highlights")
      .update({ deleted_at:now(), updated_at:now() })
      .eq("id", String(row.id)).eq("user_id", String(userId));
    if (error) throw error;
    return { ok:true, duplicate:true, highlight:highlightRowView(safeLegacyRow) };
  }
  // Historical captures do not have a unanimous live start-proof snapshot.
  // Verify the original context using relay-signed authors/actors captured in
  // this exact record (chat, playback and interaction events). A partner who
  // was absent from the original room must not become a participant merely
  // because the relationship exists now. Requiring a chat message specifically
  // would incorrectly reject a present but quiet partner who controlled playback.
  if (row.data?.captureMode !== "ongoing") {
    const originalParticipants = new Set([
      // Messages have already passed verifyHighlightMessage() before storage.
      ...(Array.isArray(row.data?.messages) ? row.data.messages.map(item => item?.authorAccountId) : []),
      // Playback actor IDs alone are client data. Count them only when the
      // original capture persisted the relay verification result.
      ...(Array.isArray(row.data?.playbackEvents) ? row.data.playbackEvents
        .filter(item => item?.participantVerified === true).map(item => item?.actorAccountId) : []),
      // Interaction events retain their proof; verify it again before treating
      // the account as an original participant.
      ...(Array.isArray(row.data?.interactionEvents) ? row.data.interactionEvents
        .filter(item => isVerifiedStoredInteractionParticipant(item,row.data?.highlightRoom))
        .map(item => item?.actorAccountId) : [])
    ].filter(Boolean).map(String));
    const memberIds = [String(relation.user1_id), String(relation.user2_id)];
    if (!memberIds.every(memberId => originalParticipants.has(memberId))) {
      return { ok:false, status:403, error:"This Highlight can only be shared when both Our Story members are verified in the original captured chat or playback activity. Keep it Personal otherwise." };
    }
  }
  // Sharing moves the same memory into Our Story; it does not leave a second
  // personal copy behind. Our Story is pairwise, so guest messages are removed.
  const dataRecord = filterHighlightDataForRelation(row.data || {}, relation);
  if (!dataRecord.messages.length) return { ok:false, status:403, error:"Our Story Highlights can only include messages from its two members who opted in." };
  const { data, error } = await sb.from("scrapbook_highlights")
    .update({ scope:"shared", relation_id:relation.id, data:dataRecord, updated_at:now() })
    .eq("id", String(row.id)).eq("user_id", String(userId)).eq("scope","personal").select("*").single();
  if (error) throw error;
  return { ok:true, duplicate:false, highlight:highlightRowView(data) };
}
async function removeHighlight(userId, highlightId) {
  const sb = getSupabaseAdmin();
  const t = now();
  const row = await q(sb.from("scrapbook_highlights").select("*").eq("id", String(highlightId)).is("deleted_at", null).maybeSingle());
  if (!row) return { removed:false };
  if (row.scope === "shared") {
    const access = await highlightForMember(userId, highlightId);
    if (access.error) return { removed:false };
    throw Object.assign(new Error("Shared Our Story Highlights must be removed by mutual approval. Use a removal request."), { status:409 });
  }
  if (String(row.user_id) !== String(userId)) return { removed:false };
  const { data, error } = await sb.from("scrapbook_highlights").update({ deleted_at:t, updated_at:t })
    .eq("id", String(highlightId)).eq("user_id", String(userId)).is("deleted_at", null).select("id");
  if (error) throw error;
  return { removed:(data || []).length > 0 };
}

async function highlightForMember(userId, highlightId) {
  const sb = getSupabaseAdmin();
  const row = await q(sb.from("scrapbook_highlights").select("*").eq("id", String(highlightId)).is("deleted_at", null).maybeSingle());
  if (!row) return { error:"Highlight not found.", status:404 };
  if (row.scope === "personal") return String(row.user_id) === String(userId) ? { row, relation:null } : { error:"Highlight not found.", status:404 };
  const relation = await getRelationById(row.relation_id);
  if (!relation || ![String(relation.user1_id),String(relation.user2_id)].includes(String(userId))) return { error:"Highlight not found.", status:404 };
  return { row, relation };
}

// Legacy versions wrote one physical shared row per relationship member.
// Treat rows with the same request_id + relation_id as one logical Highlight
// for every operation. New-format records normally return a one-row group.
async function logicalSharedHighlightRows(row) {
  if (!row || row.scope !== "shared" || !row.relation_id || !row.request_id) return row ? [row] : [];
  const rows = await q(getSupabaseAdmin().from("scrapbook_highlights").select("*")
    .eq("scope", "shared").eq("relation_id", String(row.relation_id))
    .eq("request_id", String(row.request_id)).is("deleted_at", null));
  return (rows || []).filter(item => item.scope === "shared" && String(item.relation_id) === String(row.relation_id));
}

async function editHighlight(userId, highlightId, patch = {}) {
  const access = await highlightForMember(userId, highlightId);
  if (access.error) return access;
  const { row, relation } = access;
  const title = Object.prototype.hasOwnProperty.call(patch,"title")
    ? highlightText(patch.title,100).trim() : highlightText(row.data?.title,100).trim();
  const note = Object.prototype.hasOwnProperty.call(patch,"note")
    ? highlightText(patch.note,1000).trim() : highlightText(row.data?.note,1000).trim();
  if (!title) return { error:"A Highlight title is required.", status:400 };
  if (patch.expectedUpdatedAt != null && Number(patch.expectedUpdatedAt) !== Number(row.updated_at)) {
    return { error:"This Highlight changed elsewhere. Refresh before editing again.", status:409 };
  }
  const editAt = Math.max(now(), Number(row.updated_at || 0) + 1);
  const data = { ...(row.data || {}), title, note, lastEditedBy:String(userId), lastEditedAt:editAt };
  if (row.scope === "shared") {
    // The database function locks and updates every physical mirror in one
    // transaction, while validating the relationship member and CAS version.
    const result = await getSupabaseAdmin().rpc("sp_edit_shared_highlight_logical", {
      p_highlight_id:String(highlightId), p_user_id:String(userId),
      p_expected_updated_at:Number(row.updated_at), p_data:data, p_updated_at:editAt
    });
    if (result.error) throw result.error;
    if (result.data !== true) return { error:"This Highlight changed elsewhere. Refresh before editing again.", status:409 };
    const rows = await logicalSharedHighlightRows(row);
    const updated = rows.find(item => String(item.id) === String(highlightId)) || { ...row, data, updated_at:editAt };
    return { highlight:highlightRowView({ ...updated, data, updated_at:editAt }) };
  }
  const update = await getSupabaseAdmin().from("scrapbook_highlights").update({ data, updated_at:editAt })
    .eq("id",String(highlightId)).eq("user_id",String(userId))
    .eq("updated_at",Number(row.updated_at)).is("deleted_at",null).select("*").maybeSingle();
  if (update.error) throw update.error;
  if (!update.data) return { error:"This Highlight changed elsewhere. Refresh before editing again.", status:409 };
  return { highlight:highlightRowView(update.data) };
}

async function hideSharedHighlight(userId, highlightId) {
  const access = await highlightForMember(userId, highlightId);
  if (access.error) return access;
  if (access.row.scope !== "shared") return { error:"Only shared Our Story Highlights can be hidden this way.", status:400 };
  const rows = await logicalSharedHighlightRows(access.row);
  const hiddenAt = now();
  const hiddenRows = rows.map(item => ({ highlight_id:String(item.id), user_id:String(userId), hidden_at:hiddenAt }));
  const { error } = await getSupabaseAdmin().from("scrapbook_highlight_hidden")
    .upsert(hiddenRows, { onConflict:"highlight_id,user_id" });
  if (error) throw error;
  return { hidden:true };
}

async function unhideSharedHighlight(userId, highlightId) {
  const access = await highlightForMember(userId, highlightId);
  if (access.error) return access;
  if (access.row.scope !== "shared") return { error:"Only shared Our Story Highlights can be restored here.", status:400 };
  const rows = await logicalSharedHighlightRows(access.row);
  const ids = rows.map(item => String(item.id));
  const { error } = await getSupabaseAdmin().from("scrapbook_highlight_hidden").delete()
    .in("highlight_id",ids).eq("user_id",String(userId));
  if (error) throw error;
  return { hidden:false };
}

async function listSharedHighlightRemovalRequests(userId) {
  const { data, error } = await getSupabaseAdmin().from("scrapbook_highlight_removal_requests").select("*")
    .or(`requester_id.eq.${String(userId)},recipient_id.eq.${String(userId)}`)
    .order("updated_at",{ascending:false}).limit(100);
  if (error) throw error;
  return data || [];
}

async function requestSharedHighlightRemoval(userId, highlightId) {
  const access = await highlightForMember(userId, highlightId);
  if (access.error) return access;
  const { row, relation } = access;
  if (row.scope !== "shared" || !relation) return { error:"This is not a shared Our Story Highlight.", status:400 };
  const sb = getSupabaseAdmin();
  const at = now();
  const result = await sb.rpc("sp_request_shared_highlight_removal_logical", {
    p_highlight_id:String(highlightId), p_user_id:String(userId), p_at:at
  });
  if (result.error) throw result.error;
  if (result.data !== true) {
    const rows = await logicalSharedHighlightRows(row);
    const ids = rows.map(item => String(item.id));
    const existing = await q(sb.from("scrapbook_highlight_removal_requests").select("*").in("highlight_id",ids));
    const pending = (existing || []).find(item => item.status === "pending");
    if (pending && String(pending.requester_id) === String(userId)) {
      return { error:"A removal request is already waiting for your partner.", status:409, request:pending };
    }
    if (pending) return { error:"Your partner has already requested removal of this Highlight.", status:409, request:pending };
    return { error:"This Highlight is no longer available for removal requests.", status:409 };
  }
  const rows = await logicalSharedHighlightRows(row);
  const ids = rows.map(item => String(item.id));
  const requests = await q(sb.from("scrapbook_highlight_removal_requests").select("*").in("highlight_id",ids));
  return { request:(requests || []).find(item => String(item.requester_id) === String(userId) && item.status === "pending") || (requests || [])[0] || null };
}

async function respondSharedHighlightRemoval(userId, highlightId, decision) {
  const sb = getSupabaseAdmin();
  const request = await q(sb.from("scrapbook_highlight_removal_requests").select("*")
    .eq("highlight_id",String(highlightId)).eq("recipient_id",String(userId)).eq("status","pending").maybeSingle());
  if (!request) return { error:"No pending removal request was found.", status:404 };
  const access = await highlightForMember(userId, highlightId);
  if (access.error || access.row.scope !== "shared") return { error:"Highlight not found.", status:404 };
  const rows = await logicalSharedHighlightRows(access.row);
  const ids = rows.map(item => String(item.id));
  if (decision === "approve") {
    // The relay RPC approves the request and soft-deletes every physical mirror
    // for this logical request_id + relationship in one database transaction.
    const { data, error } = await sb.rpc("sp_approve_shared_highlight_removal", {
      p_highlight_id:String(highlightId), p_user_id:String(userId)
    });
    if (error) throw error;
    if (data !== true) return { error:"This request was already handled or the Highlight is no longer available.", status:409 };
    const updated = await q(sb.from("scrapbook_highlight_removal_requests").select("*")
      .eq("highlight_id",String(highlightId)).maybeSingle());
    return { request:updated, removed:true };
  }
  if (decision !== "decline") return { error:"Choose approve or decline.", status:400 };
  const { data, error } = await sb.from("scrapbook_highlight_removal_requests")
    .update({ status:"declined", updated_at:now() })
    .in("highlight_id",ids).eq("recipient_id",String(userId)).eq("status","pending").select("*");
  if (error) throw error;
  if (!data?.length) return { error:"This request was already handled.", status:409 };
  return { request:data[0], removed:false };
}

async function cancelSharedHighlightRemoval(userId, highlightId) {
  const access = await highlightForMember(userId, highlightId);
  if (access.error || access.row.scope !== "shared") return { error:"Highlight not found.", status:404 };
  const rows = await logicalSharedHighlightRows(access.row);
  const ids = rows.map(item => String(item.id));
  const { data, error } = await getSupabaseAdmin().from("scrapbook_highlight_removal_requests")
    .update({ status:"cancelled", updated_at:now() })
    .in("highlight_id",ids).eq("requester_id",String(userId)).eq("status","pending").select("*");
  if (error) throw error;
  return data?.length ? { request:data[0], cancelled:true } : { error:"No pending request you can cancel was found.", status:404 };
}

async function getHighlights(userId) {
  const entries = await listPersonalV2(userId, { includeArchived: true });
  const totalSec = entries.reduce((n, e) => n + (e.watchDurationSec || 0), 0);
  return {
    totalEntries: entries.length,
    totalHours: Math.round(totalSec / 3600 * 10) / 10,
    completed: entries.filter(e => e.status === "completed").length,
    moments: await buildMoments(userId)
  };
}

// ===========================================================================
// Scrapbook v2: Story Chapters, server-decided sittings, idempotent ledger,
// journey state (display title / archive / remove), Moments, maintenance.
// ===========================================================================
// Identity rules (unchanged from v1): an episode is identified by its
// source_key exactly as the collector builds it; a journey is grouped by the
// SAME key the Scrapbook page uses (canonicalTitle || title, trimmed,
// lower-cased, whitespace collapsed). display_title is presentation only and
// is never read by any of the functions below that compute keys or ids.
const V2 = {
  SITTING_GAP_MS: 30 * 60 * 1000,
  INTENT_FRESH_MS: 20 * 1000,
  CLOSED_CHAPTER_GRACE_MS: 6 * 3600 * 1000,
  REMOVAL_REQUEST_TTL_MS: 14 * 86400000,
  REMOVAL_COOLDOWN_MS: 30 * 86400000,
  RESTORE_WINDOW_MS: 30 * 86400000,
  LEDGER_COMPACT_MS: 90 * 86400000,
  LEASE_MS: 10 * 60 * 1000
};
// Scrapbook V2 is the single Scrapbook architecture: there is no feature
// flag and no v1 storage path any more (SCRAPBOOK_SHARED_V2 is ignored).

const v2Locks = new Map();
// Cross-instance mutual exclusion WITH FENCING. The in-process queue orders
// work inside one Node process; the same key is ALSO held as a
// row in public.scrapbook_locks (sp_scrapbook_lock_acquire: insert, or take
// over an EXPIRED lease, in one statement) and every acquisition returns a
// strictly increasing fence number. The fences held by the current async
// call chain travel with every critical write (p_fences): the database
// rejects the write with SP_FENCED if the lease expired and moved to another
// worker meanwhile, so a paused/slow worker can never commit a stale
// decision, save, journey change or purge. The lease is renewed while the
// work runs and released by holder+fence. Correctness does not rest on the
// lease alone: every transition is an atomic, self-validating DB function
// (supabase-schema.sql 9.8).
const LOCK_TTL_MS = Math.max(50, Number(process.env.SCRAPBOOK_LOCK_TTL_MS) || 15000);
const LOCK_WAIT_MS = Math.max(50, Number(process.env.SCRAPBOOK_LOCK_WAIT_MS) || 10000);
// Test-only hooks (never set in production): beforeRpc(name, params) runs
// before each fenced write; renew=false stops lease renewal (simulates a
// stalled worker whose lease expires).
const testHooks = { beforeRpc: null, renew: true, hasVerifiedTmdbIdentity, artworkTitleKey, pickArt, pickCandidates };
const leaseCtx = new AsyncLocalStorage();
function heldFences() {
  const held = leaseCtx.getStore();
  return held && held.length ? held.map(l => ({ k: l.key, f: l.fence })) : null;
}
function dbLocksEnabled() { return String(process.env.SCRAPBOOK_DB_LOCKS ?? "1") !== "0"; }
const sleep = ms => new Promise(r => setTimeout(r, ms));
function rpcMissing(error) { return !!error && ["PGRST202", "42883", "PGRST204"].includes(String(error.code || "")); }
function schemaError(name) {
  const e = new Error(`Scrapbook v2 needs ${name}() - apply supabase-schema.sql sections 9.7-9.8.`);
  e.status = 503; e.code = "SP_SCHEMA_MISSING"; return e;
}
// Calls a 9.7/9.8 function. Scrapbook v2 fails CLOSED without them: there is
// no unguarded read-modify-write fallback any more.
async function rpcRequired(name, params) {
  const sb = sbx();
  if (typeof sb.rpc !== "function") throw schemaError(name);
  const { data, error } = await sb.rpc(name, params);
  if (!error) return data;
  if (rpcMissing(error)) { console.warn(`[SyncParty Scrapbook] ${name}() missing - apply supabase-schema.sql 9.7-9.8.`); throw schemaError(name); }
  const msg = String(error.message || "");
  if (error.code === "SPF01" || msg.includes("SP_FENCED")) {
    const e = new Error("Scrapbook lock moved to another server; try again."); e.status = 503; e.code = "SP_FENCED"; throw e;
  }
  const e = new Error(msg || "Scrapbook database error");
  e.code = error.code; e.dbError = error;
  if (["SPV01", "SPC01", "SPR01"].includes(String(error.code))) e.status = 409;
  throw e;
}
// A critical write: carries the fences of every lock this call chain holds.
async function fencedRpc(name, params) {
  if (testHooks.beforeRpc) await testHooks.beforeRpc(name, params);
  return rpcRequired(name, { ...params, p_fences: heldFences() });
}
async function acquireDbLock(key) {
  const holder = id("lk");
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fence = null;
  for (let attempt = 0; ; attempt++) {
    fence = await rpcRequired("sp_scrapbook_lock_acquire", { p_key: key, p_holder: holder, p_ttl_ms: LOCK_TTL_MS });
    if (fence != null) break;
    if (Date.now() > deadline) { const e = new Error("Scrapbook is busy, try again."); e.status = 503; e.code = "SP_LOCK_TIMEOUT"; throw e; }
    await sleep(Math.min(100, 4 + attempt * 6) + Math.floor(Math.random() * 8));
  }
  const lease = { key, holder, fence: Number(fence), timer: null, lost: false };
  lease.timer = setInterval(() => {
    if (!testHooks.renew) return;
    rpcRequired("sp_scrapbook_lock_renew", { p_key: key, p_holder: holder, p_fence: lease.fence, p_ttl_ms: LOCK_TTL_MS })
      .then(ok => { if (ok === false) lease.lost = true; }, () => {});
  }, Math.max(10, Math.floor(LOCK_TTL_MS / 3)));
  lease.timer.unref?.();
  return lease;
}
async function releaseDbLock(lease) {
  clearInterval(lease.timer);
  try { await rpcRequired("sp_scrapbook_lock_release", { p_key: lease.key, p_holder: lease.holder, p_fence: lease.fence }); } catch {}
}
async function withLock(key, fn) {
  const prev = v2Locks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(r => { release = r; });
  const tail = prev.then(() => gate);
  v2Locks.set(key, tail);
  await prev;
  let lease = null;
  try {
    if (dbLocksEnabled()) lease = await acquireDbLock(key);
    if (!lease) return await fn();
    return await leaseCtx.run([...(leaseCtx.getStore() || []), lease], fn);
  } finally {
    if (lease) await releaseDbLock(lease);
    release(); if (v2Locks.get(key) === tail) v2Locks.delete(key);
  }
}

// totals += deltas, clamped at zero, as ONE statement (9.7). Used only for
// the legacy (pre-v2 client) shared save and last-watched "touch" updates.
async function bumpTotals(table, rowId, d, t = now()) {
  const dw = Math.round(Number(d.watch) || 0), dt = Math.round(Number(d.together) || 0), ds = Math.round(Number(d.sessions) || 0);
  if (!dw && !dt && !ds && !d.touch) return;
  await rpcRequired("sp_scrapbook_bump_totals", { p_table: table, p_id: String(rowId), p_watch: dw, p_together: dt, p_sessions: ds, p_at: t });
}
// Both partners' decisions + their co-sitting in ONE transaction: both are
// written or neither is. The database verifies the two users ARE the
// chapter's Story partner pair, each sitting is that user's recorded intent
// and the chapter is still open. Returns true when this call wrote them.
async function writePairDecision(co, own, partner) {
  const t = now();
  const full = r => ({ decided_at: t, last_active_at: t, reason: "co_watch", ...r });
  try {
    const v = await fencedRpc("sp_scrapbook_decide_pair", { p_co: co, p_first: full(partner), p_second: full(own) });
    return v === true || !!(v && v.applied === true);
  } catch (e) {
    if (["SPV01", "SPC01"].includes(String(e.code))) return false;
    throw e;
  }
}
function coSittingId(chapterId, a, b) {
  return "cos_" + crypto.createHash("sha256").update(`${chapterId}|${[String(a), String(b)].sort().join("|")}`).digest("hex").slice(0, 32);
}

async function q(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}
function sbx() { return getSupabaseAdmin(); }

function journeyKeyOf(e) {
  return String((e && (e.canonicalTitle || e.canonical_title || e.title)) || "").trim().toLowerCase().replace(/\s+/g, " ");
}
function normJourneyKey(k) { return String(k || "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 240); }
function personalSpace(userId) { return `u:${userId}`; }
function chapterSpace(chapterId) { return `c:${chapterId}`; }
function personalScope(gen) { return Number(gen) > 1 ? `personal:v${Number(gen)}` : "personal"; }
function scopeGeneration(scope) {
  if (scope === "personal") return 1;
  const m = /^personal:v(\d+)$/.exec(String(scope || ""));
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------- chapters
function chapterView(c) {
  if (!c) return null;
  return {
    id: c.id,
    relationId: c.relation_id,
    chapterNo: Number(c.chapter_no),
    startedAt: Number(c.started_at),
    endedAt: c.ended_at == null ? null : Number(c.ended_at),
    endMode: c.end_mode || null,
    legacy: !!c.legacy,
    readOnly: c.ended_at != null
  };
}
async function listChapterRows(relationId) {
  const rows = await q(sbx().from("story_chapters").select("*").eq("relation_id", String(relationId)));
  return (rows || []).sort((a, b) => Number(a.chapter_no) - Number(b.chapter_no));
}
async function getChapterRow(chapterId) {
  return q(sbx().from("story_chapters").select("*").eq("id", String(chapterId)).maybeSingle());
}
async function insertChapter(relationId, { legacy = false, startedAt, endedAt = null, endMode = null, endedBy = null }) {
  const list = await listChapterRows(relationId);
  const no = list.reduce((m, c) => Math.max(m, Number(c.chapter_no)), 0) + 1;
  const row = {
    id: id("chap"), relation_id: String(relationId), chapter_no: no,
    started_at: Math.round(Number(startedAt) || now()), ended_at: endedAt == null ? null : Math.round(Number(endedAt)),
    end_mode: endMode, ended_by: endedBy, legacy: !!legacy, created_at: now()
  };
  const { data, error } = await sbx().from("story_chapters").insert(row).select("*").maybeSingle();
  if (error && error.code !== "23505") throw error;
  if (data) return data;
  // Lost an insert race (another instance): the chapter number or the one
  // open chapter already exists - return what is stored, never a guess.
  const after = await listChapterRows(relationId);
  return (endedAt == null ? after.find(c => c.ended_at == null) : null) || after.find(c => Number(c.chapter_no) === no) || null;
}
// Relations that predate chapters receive ONE legacy chapter covering their
// whole earlier history (it cannot be split retroactively).
async function ensureChaptersUnlocked(rel) {
  let list = await listChapterRows(rel.id);
  if (!list.length && rel.accepted_at) {
    const active = isActiveRelationRow(rel);
    await insertChapter(rel.id, {
      legacy: true,
      startedAt: Number(rel.accepted_at || rel.created_at || now()),
      endedAt: active ? null : Number(rel.ended_at || rel.archived_at || now()),
      endMode: active ? null : (rel.ended_at != null ? "end" : "archive")
    });
    list = await listChapterRows(rel.id);
  }
  return list;
}
async function ensureChapters(rel) {
  const existing=await listChapterRows(rel.id);
  // Reading an existing chapter never needs a write lease. Legacy creation
  // retains the same fenced lock and rechecks under that lock.
  return existing.length?existing:withLock(`rel:${rel.id}`,()=>ensureChaptersUnlocked(rel));
}

// Called when a Story starts or restarts. prevRow is the relation as it was
// BEFORE activation (null for a brand-new relation). Never touches a closed
// chapter: a restart always inserts a new chapter id.
async function startChapter(prevRow, activeRow) {
  return withLock(`rel:${activeRow.id}`, async () => {
    let list = prevRow ? await ensureChaptersUnlocked(prevRow) : await listChapterRows(activeRow.id);
    const open = list.find(c => c.ended_at == null);
    if (open) return open;
    return insertChapter(activeRow.id, { legacy: false, startedAt: now() });
  });
}

async function cancelPendingRequests(space, t) {
  const rows = await q(sbx().from("journey_state").select("*").eq("space", space).eq("removal_state", "requested"));
  for (const r of rows || []) {
    await q(sbx().from("journey_state").update({ removal_state: "none", removal_requested_by: null, removal_requested_at: null, updated_at: t }).eq("id", r.id));
  }
}

// Closes the open chapter of a relation that is being ended/archived. This is
// the ONLY update ever applied to a chapter row, and it only matches rows
// whose ended_at is still null.
async function closeOpenChapter(relBefore, userId, mode, t) {
  return withLock(`rel:${relBefore.id}`, async () => {
    const list = await ensureChaptersUnlocked({ ...relBefore, archived_at: null, ended_at: null });
    const open = list.find(c => c.ended_at == null);
    if (!open) return null;
    await cancelPendingRequests(chapterSpace(open.id), t);
    await q(sbx().from("story_chapters").update({ ended_at: t, end_mode: mode === "archive" ? "archive" : "end", ended_by: String(userId) })
      .eq("id", open.id).is("ended_at", null));
    return getChapterRow(open.id);
  });
}

async function rawUserRelations(userId) {
  return (await q(sbx().from("relations").select(RELATION_COLUMNS).or(`user1_id.eq.${userId},user2_id.eq.${userId}`))) || [];
}
function partnerOf(rel, userId) { return String(rel.user1_id) === String(userId) ? rel.user2_id : rel.user1_id; }

async function activeChapterForUser(userId) {
  const rel = await getActiveRelationRow(userId);
  if (!rel) return null;
  const list = await ensureChapters(rel);
  let chapter = list.find(c => c.ended_at == null);
  if (!chapter) chapter = await startChapter(null, rel);
  return { chapter, relation: rel, partnerId: partnerOf(rel, userId) };
}

async function chaptersForUser(userId) {
  const rels = (await rawUserRelations(userId)).filter(r => r.accepted_at);
  const out = [];
  for (const rel of rels) {
    const list = await ensureChapters(rel);
    const partner = await getUser(partnerOf(rel, userId)).catch(() => null);
    for (const c of list) out.push({ ...chapterView(c), partner: partner ? publicUser(partner) : null, relationActive: isActiveRelationRow(rel) });
  }
  return out.sort((a, b) => (b.endedAt == null) - (a.endedAt == null) || b.startedAt - a.startedAt);
}

async function userInChapter(userId, chapter) {
  if (!chapter) return false;
  const rel = await getRelationById(chapter.relation_id);
  return !!(rel && [rel.user1_id, rel.user2_id].map(String).includes(String(userId)));
}

// ----------------------------------------------------------- journey state
async function journeyStateRows(space, journeyKey = null) {
  let query = sbx().from("journey_state").select("*").eq("space", space);
  if (journeyKey != null) query = query.eq("journey_key", journeyKey);
  return (await q(query)) || [];
}
function latestState(rows, jk) {
  return rows.filter(r => r.journey_key === jk).sort((a, b) => Number(b.generation) - Number(a.generation))[0] || null;
}
async function getOrCreateState(space, jk, gen) {
  const found = (await journeyStateRows(space, jk)).find(r => Number(r.generation) === Number(gen));
  if (found) return found;
  const row = { id: id("jst"), space, journey_key: jk, generation: Number(gen), removal_state: "none", updated_at: now() };
  const { data, error } = await sbx().from("journey_state").insert(row).select("*").maybeSingle();
  if (error && error.code !== "23505") throw error;
  return data || (await journeyStateRows(space, jk)).find(r => Number(r.generation) === Number(gen));
}
// The generation new saves go to. A removed generation is never written to
// again: the next viewing starts generation + 1.
async function currentGeneration(space, jk) {
  const latest = latestState(await journeyStateRows(space, jk), jk);
  if (!latest) return 1;
  if (latest.removed_at == null) return Number(latest.generation);
  const next = Number(latest.generation) + 1;
  await getOrCreateState(space, jk, next);
  return next;
}
function effectiveRemoval(st, t = now()) {
  if (!st) return { state: "none" };
  if (st.removal_state === "requested") {
    const at = Number(st.removal_requested_at || 0);
    if (t - at > V2.REMOVAL_REQUEST_TTL_MS) return { state: "expired", blockedUntil: at + V2.REMOVAL_REQUEST_TTL_MS + V2.REMOVAL_COOLDOWN_MS };
    return { state: "requested", requestedBy: st.removal_requested_by, requestedAt: at, expiresAt: at + V2.REMOVAL_REQUEST_TTL_MS };
  }
  return { state: "none", blockedUntil: st.removal_blocked_until == null ? null : Number(st.removal_blocked_until) };
}
function stateView(st, t = now()) {
  if (!st) return null;
  const r = effectiveRemoval(st, t);
  return {
    journeyKey: st.journey_key, generation: Number(st.generation),
    displayTitle: st.display_title || null, titleEditedBy: st.title_edited_by || null,
    archivedAt: st.archived_at == null ? null : Number(st.archived_at),
    removedAt: st.removed_at == null ? null : Number(st.removed_at),
    removedBy: st.removed_by || null,
    purgeAfter: st.purge_after == null ? null : Number(st.purge_after),
    removal: r.state === "requested" ? r : { state: "none", blockedUntil: r.blockedUntil && r.blockedUntil > t ? r.blockedUntil : null }
  };
}
async function logEvent(space, jk, actorId, kind, payload = {}) {
  await q(sbx().from("memory_events").insert({ id: id("evt"), space, journey_key: jk, actor_id: actorId ? String(actorId) : null, kind, payload, at: now() }));
}

// ------------------------------------------------------------ targets
const TOTAL_COLS = ["watch_duration_sec", "together_duration_sec", "session_count"];
function identityPatch(entry, existing) {
  const p = normalizeEntry({ ...entry, watchDurationDeltaSec: 0, watchDurationSec: 0, togetherDurationDeltaSec: 0, togetherDurationSec: 0, sessionCountDelta: 0 }, existing);
  for (const c of TOTAL_COLS) delete p[c];
  return p;
}
function sameEpisodeIdentity(incoming, stored) {
  if (!incoming || !stored) return false;
  const iep = String(incoming.episodeMetadataProvider || "").toLowerCase();
  const iei = String(incoming.episodeMetadataId || "");
  const sep = String(stored.episodeMetadataProvider || "").toLowerCase();
  const sei = String(stored.episodeMetadataId || "");
  // Matching IDs from the same episode provider are decisive. Conflicting
  // IDs within that namespace must not be merged, but different episode-ID
  // providers can still describe the same episode; fall back to the shared
  // authoritative series identity and numbering below.
  if (iep && iei && sep && sei && iep === sep) return iei === sei;
  const season = seasonIntOrNull(incoming.season), episode = positiveIntOrNull(incoming.episode);
  const storedSeason=seasonIntOrNull(stored.season), storedEpisode=positiveIntOrNull(stored.episode);
  const ip = String(incoming.metadataProvider || "").toLowerCase(), ii = String(incoming.metadataId || "");
  const sp = String(stored.metadataProvider || "").toLowerCase(), si = String(stored.metadataId || "");
  if (ip && ii && sp && si && (ip !== sp || ii !== si)) return false;
  if (season != null && episode != null && storedSeason === season && storedEpisode === episode) {
    // Without the same authoritative series provider id, matching title/year
    // fields are not sufficient to reconcile records safely. Keep uncertain
    // records separate until better identity is available.
    if (ip && ii && sp && si) return ip === sp && ii === si;
    return false;
  }
  // Absolute numbering is usable only when explicitly declared on both sides
  // and tied to the same authoritative series identity.
  const ia=positiveIntOrNull(incoming.absoluteEpisodeNumber), sa=positiveIntOrNull(stored.absoluteEpisodeNumber);
  const inum=String(incoming.episodeNumberingSystem||"").toLowerCase(), snum=String(stored.episodeNumberingSystem||"").toLowerCase();
  return !!(inum === "absolute" && snum === "absolute" && ia && ia === sa
    && ip && ii && ip === sp && ii === si);
}

async function ensurePersonalRow(userId, entry, sourceKey) {
  const jk = journeyKeyOf(entry);
  const gen = await currentGeneration(personalSpace(userId), jk);
  const scope = personalScope(gen);
  const existing = await q(sbx().from("scrapbook_entries").select("*").eq("user_id", userId).eq("scope", scope).eq("source_key", sourceKey).maybeSingle());
  if (existing) {
    return writePersonalRow(values => sbx().from("scrapbook_entries").update(values).eq("id", existing.id).select("*").maybeSingle(),
      identityPatch({ ...entry, sourceKey }, existing));
  }
  const hasCoordinates=seasonIntOrNull(entry.season)!=null&&positiveIntOrNull(entry.episode)!=null;
  const hasEpisodeId=!!(entry.episodeMetadataProvider&&entry.episodeMetadataId);
  const hasAbsolute=String(entry.episodeNumberingSystem||"").toLowerCase()==="absolute"
    && positiveIntOrNull(entry.absoluteEpisodeNumber)!=null && entry.metadataProvider && entry.metadataId;
  if ((hasCoordinates && (entry.metadataId && entry.metadataProvider || Number(entry.metadataYear)>0 || hasEpisodeId))
      || (!hasCoordinates && hasEpisodeId) || hasAbsolute) {
    // Search each available authoritative handle. A row may have been saved
    // before coordinates were recovered, or before an episode-provider id was
    // available, so a single mutually-exclusive query would miss safe rekeys.
    const candidateQueries=[];
    const baseCandidateQuery=()=>sbx().from("scrapbook_entries").select("*").eq("user_id",userId).eq("scope",scope);
    if (hasEpisodeId) candidateQueries.push(baseCandidateQuery()
      .eq("episode_metadata_provider",String(entry.episodeMetadataProvider).toLowerCase())
      .eq("episode_metadata_id",String(entry.episodeMetadataId)).limit(500));
    if (hasCoordinates) candidateQueries.push(baseCandidateQuery()
      .eq("season",seasonIntOrNull(entry.season)).eq("episode",positiveIntOrNull(entry.episode)).limit(500));
    if (hasAbsolute) candidateQueries.push(baseCandidateQuery()
      .eq("episode_numbering_system","absolute").eq("absolute_episode_number",positiveIntOrNull(entry.absoluteEpisodeNumber))
      .eq("metadata_provider",entry.metadataProvider).eq("metadata_id",String(entry.metadataId)).limit(500));
    const candidateResults=await Promise.all(candidateQueries.map(async query=>{
      const result=await query;
      // A pre-migration database cannot filter by the new episode-only
      // columns. Skip that one reconciliation handle, but still run any
      // season/episode + existing series-provider query that is available.
      if (missingOptionalEpisodeColumn(result?.error)) return { data: [], error: null, optionalColumnUnavailable: true };
      return result;
    }));
    const candidateMap=new Map();
    for (const result of candidateResults) {
      if (result.error) throw result.error;
      for (const row of (result.data || [])) candidateMap.set(row.id,row);
    }
    const candidates=[...candidateMap.values()];
    const matches = candidates.filter(r => r.source_key !== sourceKey && sameEpisodeIdentity(entry, {
      metadataProvider:r.metadata_provider, metadataId:r.metadata_id, metadataYear:r.metadata_year,
      episodeMetadataProvider:r.episode_metadata_provider, episodeMetadataId:r.episode_metadata_id,
      episodeNumberingSystem:r.episode_numbering_system, absoluteEpisodeNumber:r.absolute_episode_number,
      canonicalTitle:r.canonical_title || r.title, title:r.title, season:r.season, episode:r.episode
    }));
    if (matches.length === 1) {
      try {
        return await writePersonalRow(values => sbx().from("scrapbook_entries").update(values).eq("id", matches[0].id).select("*").maybeSingle(),
          identityPatch({ ...entry, sourceKey }, matches[0]));
      } catch (updateError) {
        if (updateError.code !== "23505") throw updateError;
      }
    }
  }
  const row = { id: id("entry"), user_id: userId, scope, relation_id: null, ...identityPatch({ ...entry, sourceKey }, null), watch_duration_sec: 0, together_duration_sec: 0, session_count: 0, created_at: now() };
  try {
    return await writePersonalRow(values => sbx().from("scrapbook_entries").insert(values).select("*").maybeSingle(), row);
  } catch (error) {
    if (error.code === "23505") return q(sbx().from("scrapbook_entries").select("*").eq("user_id", userId).eq("scope", scope).eq("source_key", sourceKey).maybeSingle());
    throw error;
  }
}

async function getMemory(memoryId) { return q(sbx().from("shared_memories").select("*").eq("id", String(memoryId)).maybeSingle()); }
async function ensureSharedMemory(chapterId, entry, sourceKey) {
  const jk = journeyKeyOf(entry);
  const gen = await currentGeneration(chapterSpace(chapterId), jk);
  const find = () => q(sbx().from("shared_memories").select("*").eq("chapter_id", chapterId).eq("source_key", sourceKey).eq("journey_version", gen).maybeSingle());
  const t = now();
  let mem = await find();
  const hasSharedCoordinates=seasonIntOrNull(entry.season)!=null&&positiveIntOrNull(entry.episode)!=null;
  const hasSharedEpisodeId=!!(entry.episodeMetadataProvider&&entry.episodeMetadataId);
  const hasSharedAbsolute=String(entry.episodeNumberingSystem||"").toLowerCase()==="absolute"
    && positiveIntOrNull(entry.absoluteEpisodeNumber)!=null && entry.metadataProvider && entry.metadataId;
  if (!mem && ((hasSharedCoordinates&&(entry.metadataId&&entry.metadataProvider||Number(entry.metadataYear)>0||hasSharedEpisodeId)) || hasSharedEpisodeId || hasSharedAbsolute)) {
    const { data: candidates, error } = await sbx().from("shared_memories").select("*").eq("chapter_id", chapterId).eq("journey_version", gen).limit(500);
    if (error) throw error;
    const matches = (candidates || []).filter(r => r.source_key !== sourceKey && sameEpisodeIdentity(entry, r.entry || {}));
    if (matches.length === 1) {
      const legacy = matches[0];
      const patch = identityPatch({ ...entry, sourceKey }, legacy.entry || null);
      const { data, error: updateError } = await sbx().from("shared_memories").update({ source_key:sourceKey, entry:{ ...(legacy.entry || {}), ...patch }, completed_at:legacy.completed_at ?? patch.completed_at ?? null, last_watched_at:Math.max(Number(legacy.last_watched_at || 0), t), updated_at:t }).eq("id", legacy.id).select("*").maybeSingle();
      if (!updateError && data) mem = data;
      else if (updateError && updateError.code !== "23505") throw updateError;
    }
  }
  if (mem) {
    const patch = identityPatch({ ...entry, sourceKey }, mem.entry || null);
    if (entry.metadataId && entry.metadataProvider && mem.entry?.identity_unverified) patch.identity_unverified = false;
    return q(sbx().from("shared_memories").update({ entry: { ...(mem.entry || {}), ...patch }, completed_at: mem.completed_at ?? patch.completed_at ?? null, last_watched_at: Math.max(Number(mem.last_watched_at || 0), t), updated_at: t }).eq("id", mem.id).select("*").maybeSingle());
  }
  const patch = identityPatch({ ...entry, sourceKey }, null);
  // A series episode with coordinates but no provider identity was never
  // verified as that show (the title may only be the episode's name). It is
  // never merged by guessing (sameEpisodeIdentity requires a provider id);
  // it is labelled so reconciliation/repair can find it and re-key it safely
  // once an authoritative identity is available.
  if (hasSharedCoordinates && !(entry.metadataId && entry.metadataProvider) && ["series","anime"].includes(String(entry.contentType||entry.kind||"").toLowerCase())) patch.identity_unverified = true;
  const row = { id: id("mem"), chapter_id: chapterId, source_key: sourceKey, journey_key: jk, journey_version: gen, entry: patch, together_sec: 0, session_count: 0, first_watched_at: patch.first_watched_at || t, last_watched_at: t, completed_at: patch.completed_at ?? null, legacy: false, created_at: t, updated_at: t };
  const { data, error } = await sbx().from("shared_memories").insert(row).select("*").maybeSingle();
  if (error) { if (error.code === "23505") return find(); throw error; }
  return data;
}
async function ensureMember(memoryId, userId) {
  const find = () => q(sbx().from("shared_memory_members").select("*").eq("memory_id", memoryId).eq("user_id", userId).maybeSingle());
  const m = await find();
  if (m) return m;
  const t = now();
  const { data, error } = await sbx().from("shared_memory_members").insert({ id: id("mm"), memory_id: memoryId, user_id: userId, watch_sec: 0, together_sec: 0, session_count: 0, first_watched_at: t, last_watched_at: t, updated_at: t }).select("*").maybeSingle();
  if (error) { if (error.code === "23505") return find(); throw error; }
  return data;
}

// Is the generation a target belongs to removed?
async function targetRemoved(destination, target) {
  if (!target) return true;
  if (destination === "SHARED") {
    const st = (await journeyStateRows(chapterSpace(target.chapter_id), target.journey_key)).find(r => Number(r.generation) === Number(target.journey_version));
    return !!(st && st.removed_at != null);
  }
  const gen = scopeGeneration(target.scope) || 1;
  const st = (await journeyStateRows(personalSpace(target.user_id), journeyKeyOf(rowToEntry(target)))).find(r => Number(r.generation) === gen);
  return !!(st && st.removed_at != null);
}

// A sitting acknowledgement means an actual target write (or a confirmed
// replay of a ledger entry that was already written). Ignored/removed saves
// must never be surfaced to the extension as account-persisted.
function wasSittingSavePersisted(result) {
  return !!(result?.ok && !result.ignored && (result.target?.id || result.duplicate === true));
}

// ------------------------------------------------------------ sittings
function decisionView(d) {
  return d ? { sittingId: d.sitting_id, destination: d.destination, chapterId: d.chapter_id || null, coSittingId: d.co_sitting_id || null, reason: d.reason || null, decidedAt: Number(d.decided_at) } : null;
}
async function getDecision(sittingId) { return q(sbx().from("sitting_decisions").select("*").eq("sitting_id", String(sittingId)).maybeSingle()); }
// Write-once: the first decision stored for a sitting wins forever. The
// database validates a SHARED decision (Story member, open chapter, co-sitting
// of that chapter/episode) and refuses it for anyone else.
async function writeDecision(row) {
  const t = now();
  const full = { decided_at: t, last_active_at: t, chapter_id: null, co_sitting_id: null, ...row };
  await fencedRpc("sp_scrapbook_write_decision", { p_row: full });
  return getDecision(row.sitting_id);
}
function validSittingId(s) { return typeof s === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(s); }

async function recordIntent(userId, { sittingId, sourceKey, roomId = null, playing = false }) {
  if (!validSittingId(sittingId) || !sourceKey) return { status: 400, error: "Invalid sitting." };
  const t = now();
  const sb = sbx();
  const existing = await q(sb.from("sitting_intents").select("*").eq("sitting_id", sittingId).maybeSingle());
  if (existing && String(existing.user_id) !== String(userId)) return { status: 403, error: "Not your sitting." };
  const values = { user_id: String(userId), source_key: String(sourceKey).slice(0, 180), room_id: roomId ? String(roomId).slice(0, 80) : null, playing: !!playing, last_seen_at: t };
  if (existing) await q(sb.from("sitting_intents").update(values).eq("sitting_id", sittingId));
  else {
    const { error } = await sb.from("sitting_intents").insert({ sitting_id: sittingId, first_seen_at: t, ...values });
    if (error && error.code !== "23505") throw error;
  }
  const d = await getDecision(sittingId);
  if (d && String(d.user_id) === String(userId)) await q(sb.from("sitting_decisions").update({ last_active_at: t }).eq("sitting_id", sittingId));
  return { ok: true, decision: decisionView(d) };
}

// Server-authoritative UNDECIDED -> PERSONAL | SHARED, exactly once.
// Rules, in order: (1) an existing decision is returned unchanged; (2) no
// active Story -> PERSONAL; (2b) the same user's other live tab on the same
// episode -> same destination; (3) an open co-sitting the partner belongs to
// -> join it; (4) the partner is already in a PERSONAL sitting of this
// episode -> PERSONAL (late join never converts it); (5) the partner has a
// fresh, playing, undecided intent for the same episode in the same room ->
// both become SHARED in ONE new co-sitting; (6) otherwise PERSONAL.
async function decideSitting(userId, { sittingId, sourceKey, roomId = null }) {
  sourceKey = String(sourceKey || "").slice(0, 180);
  const intent = await recordIntent(userId, { sittingId, sourceKey, roomId, playing: true });
  if (intent.error) return intent;
  let d = await getDecision(sittingId);
  if (d) return String(d.user_id) === String(userId) ? { ok: true, decision: decisionView(d) } : { status: 403, error: "Not your sitting." };
  const ctx = await activeChapterForUser(userId);
  if (!ctx) {
    // Another live tab of the same user on the same episode -> same sitting group.
    const t0 = now();
    const other = ((await q(sbx().from("sitting_decisions").select("*").eq("user_id", String(userId)).eq("source_key", sourceKey))) || [])
      .some(r => r.sitting_id !== sittingId && t0 - Number(r.last_active_at || 0) < V2.SITTING_GAP_MS);
    return { ok: true, decision: decisionView(await writeDecision({ sitting_id: sittingId, user_id: String(userId), source_key: sourceKey, destination: "PERSONAL", reason: other ? "same_user_tab" : "no_story" })) };
  }
  return withLock(`chapter:${ctx.chapter.id}`, async () => {
    d = await getDecision(sittingId);
    if (d) return { ok: true, decision: decisionView(d) };
    const t = now();
    const chapterId = ctx.chapter.id;
    // The database has the final word on SHARED (open chapter, Story member,
    // matching co-sitting); if it refuses (e.g. the Story ended a moment ago)
    // the sitting is PERSONAL.
    const mk = async (destination, reason, coId = null) => {
      try {
        return await writeDecision({ sitting_id: sittingId, user_id: String(userId), source_key: sourceKey, destination, reason, chapter_id: destination === "SHARED" ? chapterId : null, co_sitting_id: coId });
      } catch (e) {
        if (destination !== "SHARED" || !["SPV01", "SPC01"].includes(String(e.code))) throw e;
        return writeDecision({ sitting_id: sittingId, user_id: String(userId), source_key: sourceKey, destination: "PERSONAL", reason: "shared_refused" });
      }
    };
    const recent = rows => (rows || []).filter(r => t - Number(r.last_active_at || 0) < V2.SITTING_GAP_MS).sort((a, b) => Number(b.last_active_at) - Number(a.last_active_at));
    // Only decisions made inside THIS chapter count: a sitting from before a
    // Story ended/restarted never steers a sitting of the new chapter.
    const inChapter = r => r.destination === "SHARED" ? r.chapter_id === chapterId : Number(r.decided_at || 0) >= Number(ctx.chapter.started_at || 0);
    const mine = recent(await q(sbx().from("sitting_decisions").select("*").eq("user_id", String(userId)).eq("source_key", sourceKey))).filter(r => r.sitting_id !== sittingId && inChapter(r));
    if (mine[0]) {
      const same = mine[0].destination === "SHARED" && mine[0].chapter_id === chapterId;
      const ownIntent=same?await q(sbx().from("sitting_intents").select("*").eq("sitting_id",mine[0].sitting_id).maybeSingle()):null;
      if(!same||roomId&&ownIntent?.room_id===String(roomId))
        return { ok: true, decision: decisionView(await mk(same ? "SHARED" : "PERSONAL", "same_user_tab", same ? mine[0].co_sitting_id : null)) };
    }
    const partnerDecs = recent(await q(sbx().from("sitting_decisions").select("*").eq("user_id", String(ctx.partnerId)).eq("source_key", sourceKey))).filter(inChapter);
    const sharedP = partnerDecs.find(r => r.destination === "SHARED" && r.chapter_id === chapterId && r.co_sitting_id);
    if (sharedP) {
      const co = await q(sbx().from("co_sittings").select("*").eq("id", sharedP.co_sitting_id).maybeSingle());
      const partnerIntent=roomId?await q(sbx().from("sitting_intents").select("*").eq("sitting_id",sharedP.sitting_id).maybeSingle()):null;
      if (co && t - Number(co.last_active_at || 0) < V2.SITTING_GAP_MS &&
          partnerIntent?.playing && partnerIntent.room_id===String(roomId) &&
          t-Number(partnerIntent.last_seen_at||0)<=V2.INTENT_FRESH_MS)
        return { ok: true, decision: decisionView(await mk("SHARED", "join_open_shared", co.id)) };
    }
    if (partnerDecs.some(r => r.destination === "PERSONAL")) return { ok: true, decision: decisionView(await mk("PERSONAL", "partner_personal")) };
    if (roomId) {
      const intents = ((await q(sbx().from("sitting_intents").select("*").eq("user_id", String(ctx.partnerId)).eq("source_key", sourceKey).eq("room_id", String(roomId)))) || [])
        .filter(i => i.playing && t - Number(i.last_seen_at || 0) <= V2.INTENT_FRESH_MS)
        .sort((a, b) => Number(b.last_seen_at) - Number(a.last_seen_at));
      for (const i of intents) {
        if (await getDecision(i.sitting_id)) continue;
        // Deterministic co-sitting id (chapter + both sitting ids): two
        // instances pairing the same two sittings always name the same
        // co-sitting, and the pair of decisions is written atomically.
        const co = { id: coSittingId(chapterId, sittingId, i.sitting_id), chapter_id: chapterId, source_key: sourceKey, opened_at: t, last_active_at: t, applied_together_sec: 0, memory_id: null };
        const base = { source_key: sourceKey, destination: "SHARED", reason: "co_watch", chapter_id: chapterId, co_sitting_id: co.id };
        await writePairDecision(co, { ...base, sitting_id: sittingId, user_id: String(userId) }, { ...base, sitting_id: i.sitting_id, user_id: String(ctx.partnerId) });
        const own = await getDecision(sittingId);
        if (own) return { ok: true, decision: decisionView(own) };
        // Lost the race for the partner's sitting: follow whatever it became.
        const pd = await getDecision(i.sitting_id);
        if (pd && pd.destination === "SHARED" && pd.chapter_id === chapterId && pd.co_sitting_id) return { ok: true, decision: decisionView(await mk("SHARED", "join_open_shared", pd.co_sitting_id)) };
        if (pd && pd.destination === "PERSONAL") return { ok: true, decision: decisionView(await mk("PERSONAL", "partner_personal")) };
        break;
      }
    }
    return { ok: true, decision: decisionView(await mk("PERSONAL", "alone")) };
  });
}

// Multi-tab rule. Each tab is its own sitting (own id, own ledger row). For
// one user on one target, sittings whose server-observed intervals overlap
// form a cluster; a cluster credits min(sum of reported watch, cluster wall
// length) watch time, min(sum together, credited watch) together time and
// exactly ONE session. Two tabs playing at once therefore never double-count
// time or sessions, while back-to-back sittings still add up normally.
function clustersOf(rows) {
  const sorted = [...rows].sort((a, b) => Number(a.interval_start) - Number(b.interval_start));
  const out = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && Number(r.interval_start) <= last.end) { last.rows.push(r); last.end = Math.max(last.end, Number(r.interval_end)); }
    else out.push({ start: Number(r.interval_start), end: Number(r.interval_end), rows: [r] });
  }
  return out;
}
function distribute(total, rows, key) {
  const sum = rows.reduce((n, r) => n + Number(r[key] || 0), 0);
  const out = new Map();
  let given = 0;
  rows.forEach((r, i) => {
    const v = i === rows.length - 1 ? total - given : (sum > 0 ? Math.floor(total * Number(r[key] || 0) / sum) : 0);
    out.set(r.sitting_id, Math.max(0, v)); given += Math.max(0, v);
  });
  return out;
}
function unionLengthSec(rows) {
  return clustersOf(rows).reduce((n, c) => n + (c.end - c.start) / 1000, 0);
}

// Each ledger row's credited amounts move by compare-and-set and the totals
// change by exactly that delta in the SAME transaction
// (sp_scrapbook_apply_ledger), so two instances recomputing the same row can
// never both add it and a crash can never leave a CAS without its delta. A
// lost CAS means another writer moved the row: re-read and recompute.
async function recomputeMember(destination, targetId, userId) {
  const t = now();
  const memberId = destination === "SHARED" ? (await ensureMember(targetId, String(userId))).id : null;
  let rows = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    rows = (await q(sbx().from("sitting_ledger").select("*").eq("target_id", targetId).eq("user_id", String(userId)))) || [];
    let lost = false;
    for (const c of clustersOf(rows)) {
      const len = (c.end - c.start) / 1000;
      const sumW = c.rows.reduce((n, r) => n + Number(r.watch_sec_cum || 0), 0);
      const credW = Math.floor(Math.min(sumW, len));
      const sumT = c.rows.reduce((n, r) => n + Number(r.together_sec_cum || 0), 0);
      const credT = Math.floor(Math.min(sumT, credW));
      const w = distribute(credW, c.rows, "watch_sec_cum");
      const tt = distribute(credT, c.rows, "together_sec_cum");
      for (let i = 0; i < c.rows.length; i++) {
        const r = c.rows[i];
        const nw = w.get(r.sitting_id), nt = tt.get(r.sitting_id), ns = i === 0 ? 1 : 0;
        const ow = Number(r.applied_watch_sec || 0), ot = Number(r.applied_together_sec || 0), os = Number(r.applied_sessions || 0);
        if (nw === ow && nt === ot && ns === os) continue;
        const applied = await fencedRpc("sp_scrapbook_apply_ledger", {
          p_sitting_id: r.sitting_id, p_old: { w: ow, t: ot, s: os }, p_new: { w: nw, t: nt, s: ns },
          p_table: destination === "SHARED" ? "shared_memory_members" : "scrapbook_entries", p_bump_id: destination === "SHARED" ? memberId : targetId, p_at: t
        });
        if (applied === true) { r.applied_watch_sec = nw; r.applied_together_sec = nt; r.applied_sessions = ns; }
        else lost = true;
      }
    }
    if (!lost) break;
  }
  if (destination === "SHARED") await bumpTotals("shared_memory_members", memberId, { touch: true }, t);
  return rows;
}

// together(co) = min(max over members of that member's credited together in
// the co-sitting, wall length of the co-sitting). It moves by compare-and-set
// on the co-sitting and the memory follows in the same transaction
// (sp_scrapbook_apply_co), recomputed from facts on every save.
async function recomputeCo(coId, memoryId) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const co = await q(sbx().from("co_sittings").select("*").eq("id", coId).maybeSingle());
    if (!co || co.memory_id !== memoryId) return;
    const rows = (await q(sbx().from("sitting_ledger").select("*").eq("co_sitting_id", coId))) || [];
    const byUser = new Map();
    for (const r of rows) byUser.set(r.user_id, (byUser.get(r.user_id) || 0) + Number(r.applied_together_sec || 0));
    const maxT = Math.max(0, ...byUser.values());
    const together = Math.floor(Math.min(maxT, unionLengthSec(rows)));
    const old = Number(co.applied_together_sec || 0);
    if (together === old) return;
    if (await fencedRpc("sp_scrapbook_apply_co", { p_co_id: coId, p_old: old, p_new: together, p_memory_id: memoryId, p_at: now() }) === true) return;
  }
}

// A sitting decided before its journey generation was removed can never
// write into that space again - not even after the purge deleted its ledger
// row (that is what the tombstone / journey_state row guards against).
async function removedSince(space, jk, decidedAt) {
  const rows = await journeyStateRows(space, jk);
  return rows.some(r => r.removed_at != null && Number(r.removed_at) >= Number(decidedAt || 0));
}


// ------------------------------------------------ pending qualification evidence
// Pending rows are deliberately separate from sitting_ledger: they have no
// target_id and are never returned by either Scrapbook listing endpoint.
const PENDING_WATCH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const KNOWN_SERIES_EPISODE_SEC = 20;
function pendingEpisodeHandle(entry = {}) {
  const epProvider = String(entry.episodeMetadataProvider || entry.episode_metadata_provider || '').toLowerCase();
  const epId = String(entry.episodeMetadataId || entry.episode_metadata_id || '');
  if (epProvider && /^[1-9]\d*$/.test(epId)) return 'epid:' + epProvider + ':' + epId;
  const season = positiveIntOrNull(entry.season);
  const episode = positiveIntOrNull(entry.episode);
  if (season != null && episode != null) return 's' + season + 'e' + episode;
  const absolute = positiveIntOrNull(entry.absoluteEpisodeNumber || entry.absolute_episode_number);
  if (absolute != null) return 'abs' + absolute;
  return null;
}
function pendingParentOf(entry = {}) {
  const type = String(entry.contentType || entry.content_type || entry.kind || '').toLowerCase();
  if (!['series','anime'].includes(type) || !hasVerifiedTmdbIdentity(entry)) return null;
  const handle = pendingEpisodeHandle(entry);
  if (!handle) return null;
  return {
    provider: 'tmdb', id: String(entry.metadataId || entry.metadata_id),
    title: artworkTitleKey(entry.canonicalTitle || entry.canonical_title || entry.title),
    handle,
    episodeMetadataProvider:String(entry.episodeMetadataProvider || entry.episode_metadata_provider || '').toLowerCase(),
    episodeMetadataId:String(entry.episodeMetadataId || entry.episode_metadata_id || ''),
    season:positiveIntOrNull(entry.season), episode:positiveIntOrNull(entry.episode),
    episodeNumberingSystem:String(entry.episodeNumberingSystem || entry.episode_numbering_system || '').toLowerCase(),
    absoluteEpisodeNumber:positiveIntOrNull(entry.absoluteEpisodeNumber || entry.absolute_episode_number)
  };
}
function pendingIdentityOf(entry = {}, sourceKey = '') {
  const type = String(entry.contentType || entry.content_type || entry.kind || '').toLowerCase();
  const parent = pendingParentOf(entry);
  if (parent) return 'series:tmdb:' + parent.id + ':' + parent.handle;
  const raw = String(sourceKey || entry.sourceKey || entry.source_key || '');
  return raw ? 'source:' + crypto.createHash('sha256').update(raw).digest('hex') : null;
}
function pendingThresholdSec(entry = {}) {
  const type = String(entry.contentType || entry.content_type || entry.kind || '').toLowerCase();
  const duration = Number(entry.mediaDurationSec || entry.media_duration_sec || entry.duration || 0);
  if (!(duration > 0)) return type === 'movie' ? 480 : 240;
  if (type === 'movie') return Math.round(Math.max(360, Math.min(600, duration * .10)));
  if (duration < 300) return Math.round(Math.max(45, duration * .60));
  return Math.round(Math.max(180, Math.min(360, duration * .10)));
}
function pendingPersonalSeconds(rows = []) {
  return Math.floor(clustersOf(rows).reduce((sum, cluster) => {
    const wall = Math.max(0, (cluster.end - cluster.start) / 1000);
    const watched = cluster.rows.reduce((n, r) => n + Number(r.watch_sec_cum || 0), 0);
    return sum + Math.min(wall, watched);
  }, 0));
}
function pendingSharedSeconds(rows = []) {
  return Math.floor(clustersOf(rows).reduce((sum, cluster) => {
    const wall = Math.max(0, (cluster.end - cluster.start) / 1000);
    const byUser = new Map();
    for (const r of cluster.rows) byUser.set(String(r.user_id), (byUser.get(String(r.user_id)) || 0) + Number(r.together_sec_cum || 0));
    return sum + Math.min(wall, Math.max(0, ...byUser.values()));
  }, 0));
}
function pendingSeriesIdentityOf(entry = {}) {
  const type = String(entry.contentType || entry.content_type || entry.kind || '').toLowerCase();
  if (!['series','anime'].includes(type) || !hasVerifiedTmdbIdentity(entry)) return null;
  return { provider:'tmdb', id:String(entry.metadataId || entry.metadata_id), title:artworkTitleKey(entry.canonicalTitle || entry.canonical_title || entry.title) };
}
function comparePendingEpisodeIdentity(a = {}, b = {}) {
  const aProvider=String(a.episodeMetadataProvider || a.episode_metadata_provider || '').toLowerCase();
  const bProvider=String(b.episodeMetadataProvider || b.episode_metadata_provider || '').toLowerCase();
  const aId=String(a.episodeMetadataId || a.episode_metadata_id || '');
  const bId=String(b.episodeMetadataId || b.episode_metadata_id || '');
  if(aProvider&&bProvider&&/^[1-9]\d*$/.test(aId)&&/^[1-9]\d*$/.test(bId))return aProvider===bProvider&&aId===bId?'same':'different';
  const as=positiveIntOrNull(a.season), ae=positiveIntOrNull(a.episode);
  const bs=positiveIntOrNull(b.season), be=positiveIntOrNull(b.episode);
  if(as!=null&&ae!=null&&bs!=null&&be!=null)return as===bs&&ae===be?'same':'different';
  const an=String(a.episodeNumberingSystem || a.episode_numbering_system || '').toLowerCase();
  const bn=String(b.episodeNumberingSystem || b.episode_numbering_system || '').toLowerCase();
  const aa=positiveIntOrNull(a.absoluteEpisodeNumber || a.absolute_episode_number);
  const ba=positiveIntOrNull(b.absoluteEpisodeNumber || b.absolute_episode_number);
  if(an==='absolute'&&bn==='absolute'&&aa!=null&&ba!=null)return aa===ba?'same':'different';
  return null;
}
function samePendingParentEpisode(a, parent) {
  const p = pendingSeriesIdentityOf(a);
  const priorHandle = pendingEpisodeHandle(a);
  // The provider ID is the canonical parent identity. Titles can vary by
  // localization or metadata refresh and must not defeat a verified match.
  if(!p||!parent||p.provider!==parent.provider||p.id!==parent.id)return false;
  if(!priorHandle)return true; // An explicitly stored series/parent-level row.
  return comparePendingEpisodeIdentity(a,parent)==='different';
}
async function qualificationGeneration(space, journeyKey) {
  // Read the current generation without creating a journey_state row merely
  // because a user watched an unqualified episode.
  const states = await journeyStateRows(space, journeyKey);
  const latest = latestState(states, journeyKey);
  if (!latest) return 1;
  return latest.removed_at == null ? Number(latest.generation) : Number(latest.generation) + 1;
}
async function hasQualifiedSeriesParent(destination, userId, chapterId, entry) {
  const parent = pendingParentOf(entry);
  if (!parent) return false;
  const journeyKey = journeyKeyOf(entry);
  if (destination === 'SHARED') {
    if (!chapterId) return false;
    const generation = await qualificationGeneration(chapterSpace(String(chapterId)), journeyKey);
    const rows = (await q(sbx().from('shared_memories').select('entry,journey_version')
      .eq('chapter_id', String(chapterId)).eq('journey_key', journeyKey).eq('journey_version', generation))) || [];
    return rows.some(r => samePendingParentEpisode(r.entry || {}, parent));
  }
  const generation = await qualificationGeneration(personalSpace(String(userId)), journeyKey);
  const rows = (await q(sbx().from('scrapbook_entries').select('*').eq('user_id', String(userId))
    .eq('scope', personalScope(generation)).in('content_type', ['series','anime'])
    .eq('metadata_provider','tmdb').eq('metadata_id', parent.id))) || [];
  return rows.some(r => samePendingParentEpisode(rowToEntry(r), parent));
}
async function syncPendingSittingDestination(decision, sittingId) {
  if (!decision) return;
  const patch = { destination:decision.destination, chapter_id:decision.chapter_id || null, co_sitting_id:decision.co_sitting_id || null };
  await q(sbx().from('scrapbook_pending_watch').update(patch).eq('sitting_id', sittingId));
  if (decision.destination === 'SHARED' && decision.co_sitting_id) {
    const paired = (await q(sbx().from('sitting_decisions').select('sitting_id').eq('co_sitting_id', decision.co_sitting_id).eq('destination','SHARED'))) || [];
    for (const p of paired) await q(sbx().from('scrapbook_pending_watch').update(patch).eq('sitting_id', p.sitting_id));
  }
}
async function promotePendingRows(rows, destination, chapterId) {
  let promoted = 0, lastTarget = null;
  for (const row of rows) {
    if (row.promoted_at || row.terminal_reason) continue;
    let decision = await getDecision(row.sitting_id);
    if (decision && (decision.destination !== destination || (destination === 'SHARED' && decision.chapter_id !== chapterId))) continue;
    if (!decision && destination === 'PERSONAL') {
      // An old pending sitting must not be paired with a fresh co-watcher
      // from today. Its original live co-watch would already have a SHARED
      // decision; otherwise preserve its own PERSONAL destination.
      try {
        decision = await writeDecision({ sitting_id:row.sitting_id, user_id:String(row.user_id), source_key:row.source_key, destination:'PERSONAL', reason:'pending_threshold_promotion' });
      } catch { decision = await getDecision(row.sitting_id); }
    }
    if (!decision || decision.destination !== destination || (destination === 'SHARED' && decision.chapter_id !== chapterId)) continue;
    const saved = await saveSitting(row.user_id, {
      sittingId: row.sitting_id, seq: Math.max(1, Number(row.seq) || 1), entry: row.entry,
      watchSecCum: Number(row.watch_sec_cum) || 0, togetherSecCum: Number(row.together_sec_cum) || 0,
      intervalStart: Number(row.interval_start) || null, intervalEnd: Number(row.interval_end) || null,
      roomId: row.room_id || null
    }, { qualifiedEvidence:true });
    if (wasSittingSavePersisted(saved)) {
      lastTarget = saved.target || lastTarget;
      await q(sbx().from('scrapbook_pending_watch').update({ promoted_target_id: saved.target?.id || null, promoted_destination: destination, promoted_at: now(), terminal_reason: null }).eq('sitting_id', row.sitting_id));
      promoted++;
    } else if (saved?.ignored === 'removed') {
      await q(sbx().from('scrapbook_pending_watch').update({ terminal_reason: 'removed' }).eq('sitting_id', row.sitting_id));
    }
  }
  return { promoted, target: lastTarget };
}
async function recordSittingEvidence(userId, body = {}) {
  const sittingId = String(body.sittingId || '');
  const seq = Math.floor(Number(body.seq));
  const entry = body.entry && typeof body.entry === 'object' && !Array.isArray(body.entry) ? body.entry : null;
  const sourceKey = String(entry?.sourceKey || '').slice(0,180);
  const watch = Math.floor(Number(body.watchSecCum) || 0);
  const together = Math.floor(Number(body.togetherSecCum) || 0);
  const type = String(entry?.contentType || entry?.kind || '').toLowerCase();
  if (!validSittingId(sittingId) || !(seq >= 1) || !entry || !sourceKey || !['movie','series','anime'].includes(type) || watch < 0 || together < 0 || together > watch) return { status:400, error:'Invalid pending playback evidence.' };
  const identityKey = pendingIdentityOf(entry, sourceKey);
  if (!identityKey) return { status:400, error:'Media identity is not available.' };
  let decision = await getDecision(sittingId);
  if (decision && String(decision.user_id) !== String(userId)) return { status:403, error:'Not your sitting.' };
  if (decision && decision.source_key !== sourceKey) return { status:409, error:'This sitting belongs to a different episode.' };
  const t = now(), sb = sbx();
  const intent = await q(sb.from('sitting_intents').select('*').eq('sitting_id', sittingId).maybeSingle());
  if (intent && String(intent.user_id) !== String(userId)) return { status:403, error:'Not your sitting.' };
  if (!intent || String(intent.source_key || '') !== sourceKey) return { status:409, error:'Playback intent has not been verified for this sitting.' };
  const start = Number(intent?.first_seen_at) || Math.max(0, t - watch * 1000);
  const incoming = {
    sitting_id:sittingId, user_id:String(userId), source_key:sourceKey, identity_key:identityKey,
    content_type:type, parent_provider:pendingParentOf(entry)?.provider || '',
    parent_id:pendingParentOf(entry)?.id || '', parent_title:pendingParentOf(entry)?.title || '',
    room_id:body.roomId ? String(body.roomId).slice(0,80) : intent?.room_id || null,
    chapter_id:decision?.chapter_id || null, destination:decision?.destination || null,
    co_sitting_id:decision?.co_sitting_id || null, seq, watch_sec_cum:watch, together_sec_cum:together,
    interval_start:start, interval_end:t, entry, last_seen_at:t
  };
  return withLock('pending:' + identityKey, async () => withLock('pending-sitting:' + sittingId, async () => {
    const previous = await q(sb.from('scrapbook_pending_watch').select('*').eq('sitting_id',sittingId).maybeSingle());
    if (previous && String(previous.user_id)!==String(userId)) return {status:403,error:'Not your pending sitting.'};
    if (previous && (previous.identity_key!==identityKey || previous.source_key!==sourceKey)) return {status:409,error:'Pending sitting identity changed.'};
    const alreadyPromoted = !!previous?.promoted_at;
    if (previous && seq <= Number(previous.seq||0)) return {ok:true,pending:!alreadyPromoted,promoted:alreadyPromoted,duplicate:true,targetId:previous.promoted_target_id};
    const row = {
      ...incoming,
      first_seen_at:Number(previous?.first_seen_at)||Number(intent?.first_seen_at)||start,
      interval_start:Math.min(Number(previous?.interval_start)||start,start),
      watch_sec_cum:Math.max(Number(previous?.watch_sec_cum)||0,watch),
      together_sec_cum:Math.max(Number(previous?.together_sec_cum)||0,together)
    };
    const { error:writeError } = previous
      ? await sb.from('scrapbook_pending_watch').update(row).eq('sitting_id',sittingId)
      : await sb.from('scrapbook_pending_watch').insert(row);
    if (writeError) throw writeError;
    if (alreadyPromoted) {
      const saved = await saveSitting(userId,{ sittingId, seq, entry, watchSecCum:row.watch_sec_cum, togetherSecCum:row.together_sec_cum, intervalStart:row.interval_start, intervalEnd:row.interval_end, roomId:row.room_id }, { qualifiedEvidence:true });
      return {ok:true,promoted:true,duplicate:false,target:saved.target||null,targetId:previous.promoted_target_id,decision:decisionView(await getDecision(sittingId))};
    }

    // Only the already-committed fast path may decide before the ordinary V2
    // together-time decision point. recordIntent is refreshed by v2CheckIn;
    // decideSitting still pairs only with a fresh, playing same-room intent.
    if (!decision && watch >= KNOWN_SERIES_EPISODE_SEC && pendingParentOf(entry)) {
      const candidateParent = await hasQualifiedSeriesParent('PERSONAL',userId,null,entry);
      const ctx = await activeChapterForUser(userId);
      const sharedParent = ctx ? await hasQualifiedSeriesParent('SHARED',userId,ctx.chapter.id,entry) : false;
      if (candidateParent || sharedParent) {
        const d = await decideSitting(userId,{sittingId,sourceKey,roomId:row.room_id||null});
        if (d.error) return d;
        decision = await getDecision(sittingId);
        await syncPendingSittingDestination(decision, sittingId);
      }
    }
    // The standard path also makes the immutable destination at its natural
    // threshold, after which evidence is promoted server-side.
    const pendingRows = (await q(sb.from('scrapbook_pending_watch').select('*').eq('identity_key',identityKey).gte('last_seen_at',t-PENDING_WATCH_TTL_MS))) || [];
    const ownRows = pendingRows.filter(r=>String(r.user_id)===String(userId)&&r.destination!=='SHARED');
    const ownSeconds = pendingPersonalSeconds(ownRows);
    const threshold = pendingThresholdSec(entry);
    if (!decision && ownSeconds >= threshold) {
      const d = await decideSitting(userId,{sittingId,sourceKey,roomId:row.room_id||null});
      if (d.error) return d;
      decision = await getDecision(sittingId);
      await syncPendingSittingDestination(decision, sittingId);
    }
    if (!decision) return {ok:true,pending:true,qualified:false,accumulatedSec:ownSeconds,thresholdSec:threshold};

    // Re-read after the immutable destination decision: a SHARED decision
    // may have paired the partner's earlier pending sitting in this chapter.
    const decidedRows = (await q(sb.from('scrapbook_pending_watch').select('*').eq('identity_key',identityKey).gte('last_seen_at',t-PENDING_WATCH_TTL_MS))) || [];
    const scopeRows = decidedRows.filter(r => !r.promoted_at && !r.terminal_reason &&
      (decision.destination==='PERSONAL'
        ? String(r.user_id)===String(userId) && r.destination!=='SHARED'
        : r.destination==='SHARED' && r.chapter_id===decision.chapter_id));
    const accumulated = decision.destination==='SHARED' ? pendingSharedSeconds(scopeRows) : pendingPersonalSeconds(scopeRows);
    const parentQualified = await hasQualifiedSeriesParent(decision.destination,userId,decision.chapter_id,entry);
    const fastQualified = !!parentQualified && (decision.destination==='SHARED' ? accumulated : ownSeconds) >= KNOWN_SERIES_EPISODE_SEC;
    const qualified = fastQualified || accumulated >= threshold;
    if (!qualified) return {ok:true,pending:true,qualified:false,decision:decisionView(decision),accumulatedSec:accumulated,thresholdSec:threshold,fastPathEligible:!!parentQualified};

    // Do not resurrect a journey after its removal/tombstone. Apply the same
    // guard to every accumulated sitting before replaying it into V2.
    const space = decision.destination==='SHARED' ? chapterSpace(decision.chapter_id) : personalSpace(String(userId));
    const safeRows=[];
    for (const r of scopeRows) {
      const jk=journeyKeyOf(r.entry||{});
      if (await removedSince(space,jk,Number(r.first_seen_at)||Number(r.last_seen_at)||t)) {
        await q(sb.from('scrapbook_pending_watch').update({terminal_reason:'removed'}).eq('sitting_id',r.sitting_id));
      } else safeRows.push(r);
    }
    const promoted = await promotePendingRows(safeRows,decision.destination,decision.chapter_id);
    const current = await q(sb.from('scrapbook_pending_watch').select('*').eq('sitting_id',sittingId).maybeSingle());
    return {ok:true,pending:!current?.promoted_at,promoted:promoted.promoted>0,target:promoted.target,decision:decisionView(decision),accumulatedSec:accumulated,thresholdSec:fastQualified?KNOWN_SERIES_EPISODE_SEC:threshold,fastPath:fastQualified};
  }));
}

// Idempotent save. (sittingId, seq) with running totals: a seq at or below
// the last applied one is a no-op, totals only ever move forward, and every
// stored figure is recomputed from the ledger. The destination is read from
// the stored decision - never from the request - so a retried shared save
// can only ever land in the shared memory. The seq moves by compare-and-set,
// so two instances receiving the same or reordered saves apply each once.
async function saveSitting(userId, body = {}, authority = {}) {
  const sittingId = String(body.sittingId || "");
  const seq = Math.floor(Number(body.seq));
  const entry = body.entry && typeof body.entry === "object" && !Array.isArray(body.entry) ? body.entry : null;
  const sourceKey = String(entry?.sourceKey || "").slice(0, 180);
  if (!validSittingId(sittingId) || !(seq >= 1) || !entry || !sourceKey) return { status: 400, error: "Invalid sitting save." };
  let d = await getDecision(sittingId);
  if (d && String(d.user_id) !== String(userId)) return { status: 403, error: "Not your sitting." };
  if (!d) {
    const r = await decideSitting(userId, { sittingId, sourceKey, roomId: body.roomId || null });
    if (r.error) return r;
    d = await getDecision(sittingId);
  }
  if (d.source_key !== sourceKey) return { status: 409, error: "This sitting belongs to a different episode." };
  const lockKey = d.destination === "SHARED" ? `chapter:${d.chapter_id}` : `user:${userId}`;
  return withLock(lockKey, async () => {
    const t = now();
    const view = decisionView(d);
    const ledger = await q(sbx().from("sitting_ledger").select("*").eq("sitting_id", sittingId).maybeSingle());
    if (ledger && seq <= Number(ledger.last_seq)) return { ok: true, duplicate: true, decision: view };
    if (!authority.qualifiedEvidence && body.manualKeep !== true && !ledger) {
      const evidence = await q(sbx().from('scrapbook_pending_watch').select('*').eq('sitting_id', sittingId).maybeSingle());
      if (!evidence?.promoted_at || !evidence?.promoted_target_id) {
        // Compatibility for older installed extensions: they have no pending
        // evidence endpoint, so accept only a complete threshold-qualified
        // first save after the server has observed at least that much elapsed
        // time. New clients with a pending row must use its promotion path.
        if (evidence) return { status:403, error:'UNQUALIFIED_SITTING: pending evidence has not reached its server threshold.' };
        const intent = await q(sbx().from('sitting_intents').select('*').eq('sitting_id', sittingId).maybeSingle());
        const elapsed = Math.max(0, (t - Number(intent?.first_seen_at || t)) / 1000);
        const measured = d.destination === 'SHARED' ? toInt(body.togetherSecCum) : toInt(body.watchSecCum);
        const threshold = pendingThresholdSec(entry);
        const parentQualified = await hasQualifiedSeriesParent(d.destination, String(userId), d.chapter_id, entry);
        const fastPath = parentQualified && measured >= KNOWN_SERIES_EPISODE_SEC && elapsed >= KNOWN_SERIES_EPISODE_SEC;
        if (!fastPath && (measured < threshold || elapsed + 3 < threshold)) {
          return { status:403, error:'UNQUALIFIED_SITTING: automatic saves must pass server-side playback qualification first.' };
        }
      }
    }
    if (d.destination === "SHARED") {
      const ch = await getChapterRow(d.chapter_id);
      if (!ch) return { ok: true, ignored: "chapter_missing", decision: view };
      if (ch.ended_at != null && (Number(d.decided_at) > Number(ch.ended_at) || t > Number(ch.ended_at) + V2.CLOSED_CHAPTER_GRACE_MS)) return { ok: true, ignored: "chapter_closed", decision: view };
    }
    let targetId, jk = journeyKeyOf(entry), gen = null;
    try {
      if (ledger) {
        targetId = ledger.target_id;
        const target = d.destination === "SHARED" ? await getMemory(targetId) : await q(sbx().from("scrapbook_entries").select("*").eq("id", targetId).maybeSingle());
        if (await targetRemoved(d.destination, target)) return { ok: true, ignored: "removed", decision: view };
        if (d.destination === "SHARED") await ensureSharedMemory(d.chapter_id, entry, sourceKey);
        else {
          await writePersonalRow(values => sbx().from("scrapbook_entries").update(values).eq("id", targetId),
            identityPatch({ ...entry, sourceKey }, target));
          jk = journeyKeyOf(rowToEntry(target)); gen = scopeGeneration(target.scope) || 1;
        }
      } else {
        const space = d.destination === "SHARED" ? chapterSpace(d.chapter_id) : personalSpace(String(userId));
        if (await removedSince(space, jk, d.decided_at)) return { ok: true, ignored: "removed", decision: view };
        if (d.destination === "SHARED") {
          const mem = await ensureSharedMemory(d.chapter_id, entry, sourceKey);
          targetId = mem.id;
          await ensureMember(mem.id, String(userId));
        } else {
          const row = await ensurePersonalRow(String(userId), entry, sourceKey);
          targetId = row.id; gen = scopeGeneration(row.scope) || 1;
        }
      }
    } catch (e) {
      // The database refused to (re)create content in a removed generation.
      if (String(e.code) === "SPR01") return { ok: true, ignored: "removed", decision: view };
      throw e;
    }
    // The ledger move itself is ONE database transaction that re-verifies the
    // decision, owner, target, closed-chapter grace window and removal, and
    // advances (seq, running totals) monotonically. A stale lock owner is
    // rejected (SP_FENCED) before anything is written.
    let res;
    try {
      res = await fencedRpc("sp_scrapbook_save_ledger", {
        p_row: { sitting_id: sittingId, user_id: String(userId), target_id: targetId, watch_cum: toInt(body.watchSecCum), together_cum: toInt(body.togetherSecCum), journey_key: jk, generation: gen, max_age_ms: V2.LEDGER_COMPACT_MS, ...(Number.isFinite(Number(body.intervalStart)) && Number(body.intervalStart) > 0 ? { interval_start: Math.floor(Number(body.intervalStart)) } : {}), ...(Number.isFinite(Number(body.intervalEnd)) && Number(body.intervalEnd) > 0 ? { interval_end: Math.floor(Number(body.intervalEnd)) } : {}) },
        p_seq: seq, p_now: t, p_grace_ms: V2.CLOSED_CHAPTER_GRACE_MS
      });
    } catch (e) {
      if (String(e.code) === "SPR01") return { ok: true, ignored: "removed", decision: view };
      throw e;
    }
    const status = res && res.status;
    if (status === "duplicate") return { ok: true, duplicate: true, decision: view };
    if (status !== "inserted" && status !== "advanced") return { ok: true, ignored: status || "rejected", decision: view };
    // Exactly one instance links the co-sitting and counts its ONE session
    // (idempotent: retried until some save of the co-sitting succeeds).
    if (d.destination === "SHARED" && d.co_sitting_id) await fencedRpc("sp_scrapbook_link_co", { p_co_id: d.co_sitting_id, p_memory_id: targetId, p_at: t });
    await recomputeMember(d.destination, targetId, userId);
    if (d.destination === "SHARED" && d.co_sitting_id) await recomputeCo(d.co_sitting_id, targetId);
    return { ok: true, decision: view, target: { destination: d.destination, id: targetId } };
  });
}

// Direct shared saves (POST /entries scope 'shared': manual /keep "Our Story",
// and delta saves from extensions installed before the sitting client) are
// folded into the chapter's ONE shared memory (member totals += deltas;
// memory together/sessions follow the max member). Never a per-partner copy.
async function directSharedSave(userId, relationId, entry) {
  const rel = await getRelationById(relationId);
  if (!rel || ![rel.user1_id, rel.user2_id].map(String).includes(String(userId)) || !isActiveRelationRow(rel)) return null;
  const sourceKey = String(entry.sourceKey || "").slice(0, 180);
  const list = await ensureChapters(rel);
  const chapter = list.find(c => c.ended_at == null) || await startChapter(null, rel);
  return withLock(`chapter:${chapter.id}`, async () => {
    const mem = await ensureSharedMemory(chapter.id, entry, sourceKey);
    const m0 = await ensureMember(mem.id, String(userId));
    const t = now();
    const incomingAt = Number(entry.lastWatchedAt) || t;
    const hasPriorEvent = Number(m0.watch_sec || 0) > 0 || Number(m0.together_sec || 0) > 0 || Number(m0.session_count || 0) > 0;
    const replay = hasPriorEvent && incomingAt <= Number(m0.last_watched_at || 0);
    await bumpTotals("shared_memory_members", m0.id, {
      watch: replay ? 0 : toInt(entry.watchDurationDeltaSec),
      together: replay ? 0 : toInt(entry.togetherDurationDeltaSec),
      sessions: replay ? 0 : toInt(entry.sessionCountDelta),
      touch: !replay
    }, incomingAt);
    const m = await q(sbx().from("shared_memory_members").select("*").eq("id", m0.id).maybeSingle());
    const tg = Number(m?.together_sec || 0), s = Number(m?.session_count || 0);
    const fresh = await getMemory(mem.id);
    await q(sbx().from("shared_memories").update({ together_sec: Math.max(Number(fresh.together_sec || 0), tg), session_count: Math.max(Number(fresh.session_count || 0), s), updated_at: t }).eq("id", mem.id));
    await flagTwinFor(String(userId), sourceKey, await getMemory(mem.id), chapter, true);
    return memoryToEntries([await getMemory(mem.id)], String(userId), chapter)[0];
  });
}

// ------------------------------------------------------ twins (6 conditions)
const TWIN_WINDOW_MS = 10 * 60 * 1000;
function isPureTwin(personal, shared, chapter) {
  const first = Number(personal.first_watched_at || 0), last = Number(personal.last_watched_at || 0);
  const covers = first >= Number(chapter.started_at || 0) && (chapter.ended_at == null || first <= Number(chapter.ended_at));
  const w1 = Number(personal.watch_duration_sec || 0), w2 = Number(shared.watchSec || 0);
  return covers &&
    Math.abs(first - Number(shared.firstWatchedAt || 0)) <= TWIN_WINDOW_MS &&
    Math.abs(last - Number(shared.lastWatchedAt || 0)) <= TWIN_WINDOW_MS &&
    Math.abs(w1 - w2) <= Math.max(120, 0.05 * Math.max(w1, w2)) &&
    Number(personal.session_count || 0) === Number(shared.sessions || 0);
}
async function flagTwinFor(userId, sourceKey, mem, chapter, write) {
  const p = await q(sbx().from("scrapbook_entries").select("*").eq("user_id", userId).eq("scope", "personal").eq("source_key", sourceKey).maybeSingle());
  if (!p || p.twin_class) return false;
  const m = await q(sbx().from("shared_memory_members").select("*").eq("memory_id", mem.id).eq("user_id", userId).maybeSingle());
  if (!m) return false;
  const ok = isPureTwin(p, { firstWatchedAt: m.first_watched_at, lastWatchedAt: m.last_watched_at, watchSec: m.watch_sec, sessions: m.session_count }, chapter);
  if (ok && write) await q(sbx().from("scrapbook_entries").update({ twin_class: "pure_twin", twin_of_shared_id: mem.id }).eq("id", p.id));
  return ok;
}

// ------------------------------------------------------------ reading
function memoryToEntries(mems, viewerId, chapter, members = null, states = [], prefs = [], t = now()) {
  return mems.map(mem => {
    const ms = (members || []).filter(m => m.memory_id === mem.id);
    const mine = ms.find(m => String(m.user_id) === String(viewerId));
    const e = rowToEntry({
      ...(mem.entry || {}), id: mem.id, user_id: viewerId, scope: `chapter:${mem.chapter_id}`, relation_id: chapter?.relation_id || null,
      source_key: mem.source_key, watch_duration_sec: mine ? mine.watch_sec : 0, together_duration_sec: mem.together_sec,
      session_count: mem.session_count, completed_at: mem.completed_at ?? (mem.entry || {}).completed_at ?? null,
      first_watched_at: mem.first_watched_at, last_watched_at: mem.last_watched_at, created_at: mem.created_at, updated_at: mem.updated_at, archived_at: null
    });
    const st = states.find(s => s.journey_key === mem.journey_key && Number(s.generation) === Number(mem.journey_version));
    const pref = prefs.find(p => p.journey_key === mem.journey_key);
    return {
      ...e, shared: true, chapterId: mem.chapter_id, journeyKey: mem.journey_key, journeyVersion: Number(mem.journey_version),
      members: ms.map(m => ({ userId: m.user_id, watchSec: Number(m.watch_sec || 0), togetherSec: Number(m.together_sec || 0), sessions: Number(m.session_count || 0) })),
      displayTitle: st?.display_title || null, journeyState: stateView(st, t), hidden: !!pref?.hidden_at,
      readOnly: chapter ? chapter.ended_at != null : false, legacy: !!mem.legacy
    };
  });
}

async function listPersonalV2(userId, { limit = 300, includeArchived = true, includeRemoved = false, includeTwins = false } = {}) {
  const sb = sbx();
  const [base0,later0,states]=await Promise.all([
    q(sb.from("scrapbook_entries").select("*").eq("user_id", userId).eq("scope", "personal")),
    q(sb.from("scrapbook_entries").select("*").eq("user_id", userId).like("scope", "personal:v%")),
    journeyStateRows(personalSpace(userId))]);
  const base=base0||[],later=later0||[];
  const stateMap=new Map(states.map(s=>[JSON.stringify([s.journey_key,Number(s.generation)]),s]));
  const t = now();
  const out = [];
  for (const row of [...base, ...later]) {
    const e = rowToEntry(row);
    const jk = journeyKeyOf(e);
    const gen = scopeGeneration(row.scope) || 1;
    const st = stateMap.get(JSON.stringify([jk,gen]));
    if (st && st.removed_at != null && (!includeRemoved || st.purged_at != null)) continue;
    if (row.twin_class === "pure_twin" && !includeTwins) continue;
    // Journey-scope archive wins; rows without journey state keep their
    // legacy row-level archived flag exactly as before.
    const archivedAt = st?.archived_at != null ? Number(st.archived_at) : e.archivedAt;
    if (!includeArchived && archivedAt != null) continue;
    out.push({ ...e, archivedAt, journeyKey: jk, journeyVersion: gen, displayTitle: st?.display_title || null, journeyState: stateView(st, t), twinOfShared: row.twin_of_shared_id || null, removedAt: st?.removed_at == null ? null : Number(st.removed_at) });
  }
  return out.sort((a, b) => b.lastWatchedAt - a.lastWatchedAt).slice(0, limit);
}

function pickChapter(chapters, { chapterId = null, relationId = null } = {}) {
  if (chapterId) return chapters.find(c => c.id === String(chapterId)) || null;
  const pool = relationId ? chapters.filter(c => c.relationId === String(relationId)) : chapters;
  return pool.find(c => c.endedAt == null) || [...pool].sort((a, b) => b.chapterNo - a.chapterNo || b.startedAt - a.startedAt)[0] || null;
}

async function listSharedV2(userId, { chapterId = null, relationId = null, includeHidden = false, includeRemoved = false } = {}, loadedChapters = null) {
  const chapters = loadedChapters || await chaptersForUser(userId);
  const picked = pickChapter(chapters, { chapterId, relationId });
  if (!picked) return { entries: [], chapter: null, chapters };
  // A pre-chapter (legacy) Story whose v1 shared copies were not backfilled
  // yet is migrated into V2 storage now, so Our Story is only ever read
  // from shared memories (never from v1 rows).
  if (picked.legacy) await migrateLegacyRelation(picked.relationId);
  const chapter = await getChapterRow(picked.id);
  const space = chapterSpace(chapter.id);
  const [memRows,states,prefRows]=await Promise.all([
    q(sbx().from("shared_memories").select("*").eq("chapter_id", chapter.id)),
    journeyStateRows(space),
    q(sbx().from("journey_member_prefs").select("*").eq("space", space).eq("user_id", String(userId)))]);
  const mems=memRows||[],prefs=prefRows||[];
  const members = mems.length ? ((await q(sbx().from("shared_memory_members").select("*").in("memory_id", mems.map(m => m.id)))) || []) : [];
  const t = now();
  let entries = memoryToEntries(mems, userId, chapter, members, states, prefs, t);
  entries = entries.filter(e => (includeHidden || !e.hidden) && (includeRemoved || !(e.journeyState && e.journeyState.removedAt != null)));
  return { entries: entries.sort((a, b) => b.lastWatchedAt - a.lastWatchedAt), chapter: { ...picked }, chapters };
}

// ------------------------------------------------------ journey actions
const PERSONAL_ACTIONS = ["rename", "reset-title", "archive", "unarchive", "remove", "restore"];
const SHARED_ACTIONS = ["rename", "reset-title", "hide", "unhide", "request-removal", "cancel-removal", "confirm-removal", "decline-removal", "restore"];
const CLOSED_ALLOWED = ["hide", "unhide", "restore"];

// Is there live (unremoved) content for generation `gen` of a journey? Only
// then may an action create that generation's state row: a decline / cancel
// / confirm (or any other action) on an already-removed journey never
// creates an empty next-generation row.
async function journeyHasContent(space, jk, gen, chapter = null) {
  if (space.startsWith("u:")) {
    const rows = (await q(sbx().from("scrapbook_entries").select("*").eq("user_id", space.slice(2)).eq("scope", personalScope(gen)))) || [];
    return rows.some(r => journeyKeyOf(rowToEntry(r)) === jk);
  }
  const mems = (await q(sbx().from("shared_memories").select("id").eq("chapter_id", space.slice(2)).eq("journey_key", jk).eq("journey_version", Number(gen)))) || [];
  return mems.length > 0;
}
// The state row an action applies to: the latest live generation, or - only
// for actions that need one and only when that generation has content - a
// newly created row. Returns null when there is nothing to act on.
const CREATES_STATE = ["rename", "reset-title", "archive", "unarchive", "remove", "request-removal"];
async function stateForAction(space, jk, action, chapter = null) {
  const latest = latestState(await journeyStateRows(space, jk), jk);
  if (action === "restore") return latest;
  if (latest && latest.removed_at == null) return latest;
  if (!CREATES_STATE.includes(action)) return null;
  const gen = latest ? Number(latest.generation) + 1 : 1;
  if (!(await journeyHasContent(space, jk, gen, chapter))) return null;
  return getOrCreateState(space, jk, gen);
}
// Every journey_state change is a compare-and-set on the row exactly as it
// was read (sp_scrapbook_journey_update, fenced): a concurrent change on
// another instance (confirm vs decline, purge vs restore, expiry vs confirm)
// makes this one fail with 409 instead of overwriting it.
const STATE_COLS = ["display_title", "title_edited_by", "title_edited_at", "archived_at", "removed_at", "removed_by", "purge_after", "purged_at", "removal_state", "removal_requested_by", "removal_requested_at", "removal_blocked_until", "updated_at"];
function expectOf(st) { const e = {}; for (const c of STATE_COLS) e[c] = st[c] === undefined ? null : st[c]; return e; }
async function casState(st, patch, requireOpen = false) {
  try {
    return await fencedRpc("sp_scrapbook_journey_update", { p_state_id: st.id, p_expect: expectOf(st), p_patch: patch, p_require_open: !!requireOpen });
  } catch (e) {
    if (String(e.code) === "SPC01") return { error: { status: 409, error: "This chapter has ended and is read-only.", readOnly: true } };
    if (String(e.code) === "SPR01") return { error: { status: 409, error: "The restore window has passed." } };
    throw e;
  }
}
const CONFLICT = { status: 409, error: "This memory was just changed; refresh and try again.", conflict: true };

async function journeyAction(userId, body = {}) {
  const action = String(body.action || "");
  const jk = normJourneyKey(body.journeyKey);
  if (!jk) return { status: 400, error: "Missing journey." };
  const t = now();
  if (body.space === "personal") {
    if (!PERSONAL_ACTIONS.includes(action)) return { status: 400, error: "Unknown action." };
    const space = personalSpace(userId);
    return withLock(`space:${space}`, async () => {
      const st = await stateForAction(space, jk, action);
      if (!st) return action === "restore" ? { status: 409, error: "Nothing to restore." } : { status: 404, error: "Nothing to change for this journey." };
      const patch = await applyCommon(st, action, userId, body, t);
      if (patch.error) return patch;
      if (action === "archive" || action === "unarchive") {
        patch.archived_at = action === "archive" ? t : null;
        if (action === "unarchive") {
          const scope = personalScope(st.generation);
          const legacyRows = ((await q(sbx().from("scrapbook_entries").select("*").eq("user_id", String(userId)).eq("scope", scope))) || []).filter(r => journeyKeyOf(rowToEntry(r)) === jk && r.archived_at != null);
          for (const r of legacyRows) await q(sbx().from("scrapbook_entries").update({ archived_at: null }).eq("id", r.id));
        }
      }
      if (action === "remove") Object.assign(patch, { removed_at: t, removed_by: String(userId), purge_after: t + V2.RESTORE_WINDOW_MS });
      const saved = await casState(st, { ...patch, updated_at: t });
      if (saved && saved.error) return saved.error;
      if (!saved) return CONFLICT;
      await logEvent(space, jk, userId, action, { generation: Number(st.generation) });
      return { ok: true, state: stateView(saved, t) };
    });
  }
  if (!SHARED_ACTIONS.includes(action)) return { status: 400, error: "Unknown action." };
  const chapter = await getChapterRow(body.chapterId);
  if (!chapter || !(await userInChapter(userId, chapter))) return { status: 403, error: "You are not part of this chapter." };
  const closed = chapter.ended_at != null;
  if (closed && !CLOSED_ALLOWED.includes(action)) return { status: 409, error: "This chapter has ended and is read-only.", readOnly: true };
  const space = chapterSpace(chapter.id);
  return withLock(`space:${space}`, async () => {
    if (action === "hide" || action === "unhide") {
      const existing = await q(sbx().from("journey_member_prefs").select("*").eq("space", space).eq("journey_key", jk).eq("user_id", String(userId)).maybeSingle());
      const values = { hidden_at: action === "hide" ? t : null, updated_at: t };
      if (existing) await q(sbx().from("journey_member_prefs").update(values).eq("id", existing.id));
      else await q(sbx().from("journey_member_prefs").insert({ id: id("jmp"), space, journey_key: jk, user_id: String(userId), ...values }));
      await logEvent(space, jk, userId, action);
      return { ok: true, hidden: action === "hide" };
    }
    const st = await stateForAction(space, jk, action, chapter);
    if (!st) {
      if (action === "restore") return { status: 409, error: "Nothing to restore." };
      if (["cancel-removal", "confirm-removal", "decline-removal"].includes(action)) return { status: 409, error: "There is no open removal request." };
      return { status: 404, error: "Nothing to change for this journey." };
    }
    const patch = await applyCommon(st, action, userId, body, t);
    if (patch.error) return patch;
    const removal = effectiveRemoval(st, t);
    const blockedUntil = removal.state === "expired" ? removal.blockedUntil : Number(st?.removal_blocked_until || 0);
    if (action === "request-removal") {
      if (removal.state === "requested") return { status: 409, error: "A removal request is already waiting." };
      if (blockedUntil > t) return { status: 409, error: "This memory was kept recently; you can ask again later.", blockedUntil };
      Object.assign(patch, { removal_state: "requested", removal_requested_by: String(userId), removal_requested_at: t });
    } else if (["cancel-removal", "confirm-removal", "decline-removal"].includes(action)) {
      if (removal.state !== "requested") return { status: 409, error: "There is no open removal request." };
      const mine = String(removal.requestedBy) === String(userId);
      if (action === "cancel-removal" && !mine) return { status: 403, error: "Only the person who asked can cancel." };
      if (action !== "cancel-removal" && mine) return { status: 403, error: "Your partner has to answer this request." };
      Object.assign(patch, { removal_state: "none", removal_requested_by: null, removal_requested_at: null });
      if (action === "confirm-removal") Object.assign(patch, { removed_at: t, removed_by: String(userId), purge_after: t + V2.RESTORE_WINDOW_MS });
      if (action === "decline-removal") patch.removal_blocked_until = t + V2.REMOVAL_COOLDOWN_MS;
    }
    const saved = await casState(st, { ...patch, updated_at: t }, !CLOSED_ALLOWED.includes(action));
    if (saved && saved.error) return saved.error;
    if (!saved) return CONFLICT;
    await logEvent(space, jk, userId, action, { generation: Number(st.generation) });
    return { ok: true, state: stateView(saved, t) };
  });
}

// Rename / reset / restore rules shared by both spaces.
async function applyCommon(st, action, userId, body, t) {
  if (action === "rename") {
    const title = String(body.displayTitle || "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!title) return { status: 400, error: "Enter a title." };
    return { display_title: title, title_edited_by: String(userId), title_edited_at: t };
  }
  if (action === "reset-title") return { display_title: null, title_edited_by: null, title_edited_at: null };
  if (action === "restore") {
    if (!st || st.removed_at == null) return { status: 409, error: "Nothing to restore." };
    if (st.purged_at != null || t > Number(st.purge_after || 0)) return { status: 409, error: "The restore window has passed." };
    const newer = (await journeyStateRows(st.space, st.journey_key)).some(r => Number(r.generation) > Number(st.generation));
    if (newer) return { status: 409, error: "A newer journey for this title already exists." };
    return { removed_at: null, removed_by: null, purge_after: null };
  }
  return {};
}

// ----------------------------------------------------------- maintenance
async function acquireLease(name, holder, t) {
  const sb = sbx();
  const row = await q(sb.from("maintenance_lease").select("*").eq("name", name).maybeSingle());
  if (!row) {
    const { error } = await sb.from("maintenance_lease").insert({ name, holder, until_at: t + V2.LEASE_MS });
    return !error;
  }
  if (Number(row.until_at) > t) return false;
  await q(sb.from("maintenance_lease").update({ holder, until_at: t + V2.LEASE_MS }).eq("name", name).eq("holder", row.holder));
  const after = await q(sb.from("maintenance_lease").select("*").eq("name", name).maybeSingle());
  return after && after.holder === holder;
}

// Purges removed generations past their restore window (tombstoned), expires
// stale removal requests and compacts ledger rows older than 90 days (their
// credited amounts already live in the totals). Legacy rows of a purged
// Story journey stay in place, hidden by the journey state.
async function runMaintenance(t = now()) {
  const holder = id("mnt");
  if (!(await acquireLease("scrapbook", holder, t))) return { skipped: true };
  const report = { expiredRequests: 0, purgedJourneys: 0, purgedRows: 0, compactedLedger: 0, expiredPendingWatch: 0 };
  const sb = sbx();
  const states = (await q(sb.from("journey_state").select("*"))) || [];
  for (const st of states) {
    const r = effectiveRemoval(st, t);
    if (r.state === "expired") {
      // Only the exact request that expired is cleared (compare-and-set on
      // the whole row), so a confirm / decline / newer request that another
      // instance wrote first is never wiped.
      const exp = await fencedRpc("sp_scrapbook_journey_update", { p_state_id: st.id, p_expect: expectOf(st), p_patch: { removal_state: "none", removal_requested_by: null, removal_requested_at: null, removal_blocked_until: r.blockedUntil, updated_at: t }, p_require_open: false });
      if (exp) { report.expiredRequests++; Object.assign(st, exp); }
    }
    if (st.removed_at != null && st.purged_at == null && Number(st.purge_after || 0) <= t) {
      // Same locks as restore (space) and saves (chapter / user); the purge
      // itself is ONE fenced transaction that re-checks the state row under
      // FOR UPDATE, deletes the generation's rows, marks it purged and writes
      // the tombstone - a restore on another instance either wins before it
      // or fails after it, never interleaves.
      const inner = st.space.startsWith("u:") ? `user:${st.space.slice(2)}` : `chapter:${st.space.slice(2)}`;
      const did = await withLock(`space:${st.space}`, () => withLock(inner, async () => {
        let entryIds = [];
        if (st.space.startsWith("u:")) {
          const rows = ((await q(sb.from("scrapbook_entries").select("*").eq("user_id", st.space.slice(2)).eq("scope", personalScope(st.generation)))) || []).filter(r => journeyKeyOf(rowToEntry(r)) === st.journey_key);
          entryIds = rows.map(r => r.id);
        }
        const res = await fencedRpc("sp_scrapbook_purge_journey", { p_state_id: st.id, p_now: t, p_entry_ids: entryIds });
        if (!(res && res.purged)) return false;
        report.purgedRows += Number(res.rows || 0);
        return true;
      }));
      if (did) report.purgedJourneys++;
    }
  }
  const pendingCutoff = t - PENDING_WATCH_TTL_MS;
  const expiredPending = (await q(sb.from('scrapbook_pending_watch').delete().lt('last_seen_at', pendingCutoff).is('promoted_at', null).select('sitting_id'))) || [];
  report.expiredPendingWatch = expiredPending.length;
  const old = ((await q(sb.from("sitting_ledger").select("*").lt("updated_at", t - V2.LEDGER_COMPACT_MS))) || []);
  // Conditional delete: a row that was written again meanwhile is kept.
  for (const r of old) { await q(sb.from("sitting_ledger").delete().eq("sitting_id", r.sitting_id).lt("updated_at", t - V2.LEDGER_COMPACT_MS)); report.compactedLedger++; }
  await q(sb.from("maintenance_runs").insert({ id: id("run"), kind: "scrapbook", started_at: t, finished_at: now(), report }));
  await q(sb.from("maintenance_lease").update({ until_at: 0 }).eq("name", "scrapbook").eq("holder", holder));
  return report;
}

// --------------------------------------------------------------- backfill
// Conservative, idempotent, dry-run first. Never deletes or rewrites a
// legacy row's content: legacy shared copies are only LINKED to the merged
// memory, personal twins only FLAGGED, archive flags only FOLDED into new
// journey state rows. A second run finds nothing left to do.
async function runBackfill({ apply = false, relationId = null } = {}) {
  const sb = sbx();
  const report = { mode: apply ? "apply" : "dry-run", relations: 0, legacyChaptersCreated: 0, legacySharedRows: 0, memoriesCreated: 0, memoriesMerged: 0, rowsLinked: 0, twinsFlagged: 0, archiveFolded: 0, partialArchiveJourneys: 0, skipped: [] };
  let relQuery = sb.from("relations").select(RELATION_COLUMNS);
  if (relationId) relQuery = relQuery.eq("id", String(relationId));
  const rels = ((await q(relQuery)) || []).filter(r => r.accepted_at);
  report.relations = rels.length;
  const chapterFor = new Map();
  for (const rel of rels) {
    const list = await listChapterRows(rel.id);
    if (!list.length) {
      report.legacyChaptersCreated++;
      if (apply) chapterFor.set(rel.id, (await ensureChapters(rel))[0]);
      else chapterFor.set(rel.id, { id: `(new legacy chapter for ${rel.id})`, started_at: Number(rel.accepted_at), ended_at: isActiveRelationRow(rel) ? null : Number(rel.ended_at || rel.archived_at || now()), dry: true });
    } else chapterFor.set(rel.id, list.find(c => c.legacy) || list[0]);
  }
  const legacy = ((await q(relationId ? sb.from("scrapbook_entries").select("*").eq("scope", `shared:${relationId}`) : sb.from("scrapbook_entries").select("*").like("scope", "shared:%"))) || []).filter(r => !r.migrated_to_shared_id);
  report.legacySharedRows = legacy.length;
  const groups = new Map();
  for (const r of legacy) {
    const relId = String(r.scope).slice(7);
    const k = `${relId}\u0000${r.source_key}`;
    if (!groups.has(k)) groups.set(k, { relId, sourceKey: r.source_key, rows: [] });
    groups.get(k).rows.push(r);
  }
  for (const g of groups.values()) {
    const chapter = chapterFor.get(g.relId);
    if (!chapter) { report.skipped.push({ relationId: g.relId, sourceKey: g.sourceKey, reason: "relation missing or never accepted" }); continue; }
    const byUser = new Map();
    for (const r of g.rows) byUser.set(String(r.user_id), r);
    const rows = [...byUser.values()];
    const primary = rows.slice().sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0))[0];
    const jk = journeyKeyOf(rowToEntry(primary));
    const maxTogether = Math.max(0, ...rows.map(r => Number(r.together_duration_sec || 0)));
    const maxSessions = Math.max(0, ...rows.map(r => Number(r.session_count || 0)));
    const existing = chapter.dry ? null : await q(sb.from("shared_memories").select("*").eq("chapter_id", chapter.id).eq("source_key", g.sourceKey).eq("journey_version", 1).maybeSingle());
    if (existing) report.memoriesMerged++; else report.memoriesCreated++;
    report.rowsLinked += g.rows.length;
    if (!apply) continue;
    const t = now();
    let mem = existing;
    const legacyEntry = { ...primary };
    for (const c of ["id", "user_id", "scope", "relation_id", "migrated_to_shared_id", "twin_of_shared_id", "twin_class", "archived_at", "created_at", ...TOTAL_COLS]) delete legacyEntry[c];
    const firsts = rows.map(r => Number(r.first_watched_at || 0)).filter(Boolean);
    const lasts = rows.map(r => Number(r.last_watched_at || 0));
    if (!mem) {
      mem = await q(sb.from("shared_memories").insert({ id: id("mem"), chapter_id: chapter.id, source_key: g.sourceKey, journey_key: jk, journey_version: 1, entry: legacyEntry, together_sec: maxTogether, session_count: maxSessions, first_watched_at: firsts.length ? Math.min(...firsts) : t, last_watched_at: Math.max(0, ...lasts), completed_at: rows.map(r => r.completed_at).filter(v => v != null).sort()[0] ?? null, legacy: true, created_at: t, updated_at: t }).select("*").maybeSingle());
    } else {
      mem = await q(sb.from("shared_memories").update({ entry: { ...legacyEntry, ...(existing.entry || {}) }, together_sec: Number(existing.together_sec || 0) + maxTogether, session_count: Number(existing.session_count || 0) + maxSessions, first_watched_at: Math.min(Number(existing.first_watched_at || t), ...(firsts.length ? firsts : [t])), legacy: true, updated_at: t }).eq("id", existing.id).select("*").maybeSingle());
    }
    for (const r of rows) {
      const m = await ensureMember(mem.id, String(r.user_id));
      await q(sb.from("shared_memory_members").update({ watch_sec: Number(m.watch_sec || 0) + Number(r.watch_duration_sec || 0), together_sec: Number(m.together_sec || 0) + Number(r.together_duration_sec || 0), session_count: Number(m.session_count || 0) + Number(r.session_count || 0), first_watched_at: Number(r.first_watched_at || m.first_watched_at), last_watched_at: (Number(m.watch_sec || 0) || Number(m.session_count || 0)) ? Math.max(Number(r.last_watched_at || 0), Number(m.last_watched_at || 0)) : Number(r.last_watched_at || m.last_watched_at), updated_at: t }).eq("id", m.id));
    }
    for (const r of g.rows) await q(sb.from("scrapbook_entries").update({ migrated_to_shared_id: mem.id }).eq("id", r.id));
    for (const r of rows) if (await flagTwinFor(String(r.user_id), g.sourceKey, mem, chapter, true)) report.twinsFlagged++;
  }
  if (!apply) {
    // Dry-run twin estimate against the legacy copies themselves.
    for (const g of groups.values()) {
      const chapter = chapterFor.get(g.relId);
      if (!chapter) continue;
      for (const r of g.rows) {
        const p = await q(sb.from("scrapbook_entries").select("*").eq("user_id", r.user_id).eq("scope", "personal").eq("source_key", g.sourceKey).maybeSingle());
        if (p && !p.twin_class && isPureTwin(p, { firstWatchedAt: r.first_watched_at, lastWatchedAt: r.last_watched_at, watchSec: r.watch_duration_sec, sessions: r.session_count }, chapter)) report.twinsFlagged++;
      }
    }
  }
  // The lazy per-relation migration (Our Story read) only links shared copies;
  // folding personal archive flags is part of the full backfill run.
  if (relationId) return report;
  const personal = (await q(sb.from("scrapbook_entries").select("*").eq("scope", "personal"))) || [];
  const journeys = new Map();
  for (const r of personal) {
    const k = `${r.user_id}\u0000${journeyKeyOf(rowToEntry(r))}`;
    if (!journeys.has(k)) journeys.set(k, { userId: String(r.user_id), jk: journeyKeyOf(rowToEntry(r)), rows: [] });
    journeys.get(k).rows.push(r);
  }
  for (const j of journeys.values()) {
    const archived = j.rows.filter(r => r.archived_at != null);
    if (!archived.length) continue;
    if (archived.length < j.rows.length) { report.partialArchiveJourneys++; continue; }
    const st = (await journeyStateRows(personalSpace(j.userId), j.jk)).find(s => Number(s.generation) === 1);
    if (st && st.archived_at != null) continue;
    report.archiveFolded++;
    if (apply) {
      const s = st || await getOrCreateState(personalSpace(j.userId), j.jk, 1);
      await q(sb.from("journey_state").update({ archived_at: Math.max(...archived.map(r => Number(r.archived_at))), updated_at: now() }).eq("id", s.id));
    }
  }
  return report;
}

// Lazy, per-relation form of the backfill: links any not-yet-migrated v1
// shared copies of one legacy Story into its chapter memories. Serialized on
// the relation so two partners opening Our Story at once migrate it once.
async function migrateLegacyRelation(relationId) {
  if (!relationId) return null;
  const pending = ((await q(sbx().from("scrapbook_entries").select("id,migrated_to_shared_id").eq("scope", `shared:${relationId}`))) || []).filter(r => !r.migrated_to_shared_id);
  if (!pending.length) return null;
  return withLock(`legacy-migrate:${relationId}`, () => runBackfill({ apply: true, relationId }));
}

// ---------------------------------------------------------------- Moments
// Stable ids: type | space | journey_key | period. They never contain a
// display title, so renaming a journey never resurfaces a seen Moment.
function ymd(ms) { return new Date(ms).toISOString().slice(0, 10); }
async function buildMoments(userId, t = now()) {
  const moments = [];
  const [personal,chapters] = await Promise.all([listPersonalV2(userId, { includeArchived: false }),chaptersForUser(userId)]);
  const spaces = [{ space: personalSpace(userId), label: "My Scrapbook", entries: personal }];
  for (const c of chapters) {
    const r = await listSharedV2(userId, { chapterId: c.id },chapters);
    spaces.push({ space: chapterSpace(c.id), label: "Our Story", chapter: c, entries: r.entries });
  }
  const DAY = 86400000;
  for (const s of spaces) {
    const journeys = new Map();
    for (const e of s.entries) {
      const k = e.journeyKey || journeyKeyOf(e);
      if (!journeys.has(k)) journeys.set(k, []);
      journeys.get(k).push(e);
    }
    for (const [jk, list] of journeys) {
      const title = list.find(e => e.displayTitle)?.displayTitle || list[0].canonicalTitle || list[0].title;
      const gen = list[0].journeyVersion || 1;
      const done = list.filter(e => e.completedAt).sort((a, b) => a.completedAt - b.completedAt);
      if (list[0].contentType === "movie" && done[0]) moments.push({ id: `finished|${s.space}|${jk}|g${gen}`, type: "finished", space: s.space, journeyKey: jk, title, at: done[0].completedAt });
      const byFirst = list.slice().sort((a, b) => a.firstWatchedAt - b.firstWatchedAt);
      for (let i = 1; i < byFirst.length; i++) {
        if (byFirst[i].firstWatchedAt - byFirst[i - 1].lastWatchedAt > 30 * DAY) moments.push({ id: `return|${s.space}|${jk}|${ymd(byFirst[i].firstWatchedAt)}`, type: "return", space: s.space, journeyKey: jk, title, at: byFirst[i].firstWatchedAt });
      }
      const first = byFirst[0]?.firstWatchedAt;
      if (first) {
        for (const years of [1, 2, 3, 4, 5]) {
          const anniv = new Date(first); anniv.setUTCFullYear(anniv.getUTCFullYear() + years);
          if (Math.abs(t - anniv.getTime()) <= 3 * DAY) moments.push({ id: `on-this-day|${s.space}|${jk}|${anniv.getUTCFullYear()}`, type: "on-this-day", space: s.space, journeyKey: jk, title, years, at: anniv.getTime() });
        }
      }
    }
    if (s.chapter) {
      const first = s.entries.slice().sort((a, b) => a.firstWatchedAt - b.firstWatchedAt)[0];
      if (first) moments.push({ id: `first-together|${s.space}|${first.journeyKey}|chapter`, type: "first-together", space: s.space, journeyKey: first.journeyKey, title: first.displayTitle || first.canonicalTitle || first.title, at: first.firstWatchedAt });
      const hours = s.entries.reduce((n, e) => n + (e.togetherDurationSec || 0), 0) / 3600;
      for (const h of [10, 25, 50, 100, 250, 500]) if (hours >= h) moments.push({ id: `together-hours|${s.space}|*|${h}`, type: "together-hours", space: s.space, journeyKey: null, hours: h, title: `${h} hours together`, at: s.entries[0]?.lastWatchedAt || t });
    }
  }
  const ledger = ((await q(sbx().from("sitting_ledger").select("*").eq("user_id", String(userId)))) || []).filter(r => Number(r.applied_watch_sec || 0) >= 7200);
  for (const r of ledger) {
    const space = r.destination === "SHARED" ? spaces.find(s => s.entries.some(e => e.id === r.target_id)) : spaces[0];
    const e = space?.entries.find(x => x.id === r.target_id);
    if (e) moments.push({ id: `marathon|${space.space}|${e.journeyKey}|${ymd(Number(r.interval_start))}`, type: "marathon", space: space.space, journeyKey: e.journeyKey, title: e.displayTitle || e.canonicalTitle || e.title, at: Number(r.interval_end) });
  }
  // Chapter + artwork context for the story viewer. Additive fields only;
  // ids, ordering and seen state are unchanged.
  for (const m of moments) {
    const s = spaces.find(x => x.space === m.space);
    const e = s && m.journeyKey ? s.entries.find(x => x.journeyKey === m.journeyKey) : s?.entries[0];
    m.scope = s?.chapter ? "shared" : "personal";
    m.chapterId = s?.chapter?.id || null;
    m.chapterNo = s?.chapter?.chapterNo ?? null;
    m.readOnly = !!s?.chapter?.readOnly;
    m.art = (e && (e.backdrop || e.artwork || e.thumbnail)) || null;
    m.contentType = e?.contentType || null;
  }
  const unique = [...new Map(moments.map(m => [m.id, m])).values()];
  const seen = new Set(((await q(sbx().from("moment_seen").select("*").eq("user_id", String(userId)))) || []).map(r => r.moment_id));
  return unique.map(m => ({ ...m, seen: seen.has(m.id) })).sort((a, b) => (a.seen - b.seen) || (b.at - a.at)).slice(0, 12);
}
async function markMomentsSeen(userId, ids) {
  const list = (Array.isArray(ids) ? ids : []).map(String).filter(Boolean).slice(0, 50);
  for (const mid of list) {
    const { error } = await sbx().from("moment_seen").insert({ id: id("seen"), user_id: String(userId), moment_id: mid.slice(0, 400), seen_at: now() });
    if (error && error.code !== "23505") throw error;
  }
  return { ok: true, seen: list.length };
}

// Keyset-paged, account-authorized backlog discovery. This is separate from
// initial page data so archived chapters and older-than-300 rows also heal.
async function incompleteArtwork(userId,{personalAfter='',sharedAfter=''}={}){
  const chapters=await chaptersForUser(userId);
  let personal=sbx().from('scrapbook_entries').select('*').eq('user_id',String(userId)).like('scope','personal%').order('id').limit(50);
  if(personalAfter)personal=personal.gt('id',String(personalAfter));
  let shared=chapters.length?sbx().from('shared_memories').select('*').in('chapter_id',chapters.map(c=>c.id)).order('id').limit(50):null;
  if(shared&&sharedAfter)shared=shared.gt('id',String(sharedAfter));
  const [pr0,sh0]=await Promise.all([q(personal),shared?q(shared):[]]),pr=pr0||[],sh=sh0||[];
  const rows=[...pr.map(rowToEntry),...sh.map(r=>rowToEntry({...r.entry,id:r.id,scope:'chapter:'+r.chapter_id}))];
  const valid=v=>/^https?:\/\/[^/\s]+\/\S+/i.test(String(v||''));
  const entries=rows.filter(e=>['movie','series','anime'].includes(e.contentType)&&(!valid(e.artwork)||!valid(e.backdrop)))
    .map(e=>({id:e.id,scope:e.scope,contentType:e.contentType,artwork:e.artwork,backdrop:e.backdrop}));
  const done=pr.length<50&&sh.length<50;
  return {ok:true,entries,done,cursor:done?{personalAfter:'',sharedAfter:''}:
    {personalAfter:pr.at(-1)?.id||personalAfter,sharedAfter:sh.at(-1)?.id||sharedAfter}};
}
// Conditional artwork-only patch: personal columns are CAS'd independently;
// a shared entry JSON is CAS'd as a whole and retried after concurrent saves.
// Never upsert a history record to repair artwork or overwrite watch totals.
async function recoverArtwork(userId, {recordId,scope}={}) {
  const shared=scope==='shared',table=shared?'shared_memories':'scrapbook_entries';
  const valid=v=>/^https?:\/\/[^/\s]+\/\S+/i.test(String(v||''));
  for(let attempt=0;attempt<3;attempt++){
    let query=sbx().from(table).select('*').eq('id',String(recordId||''));
    if(!shared)query=query.eq('user_id',String(userId));
    const row=await q(query.maybeSingle());
    if(!row)return {ok:false,status:404,error:'Memory not found.'};
    if(shared&&!await userInChapter(userId,await getChapterRow(row.chapter_id)))return {ok:false,status:404,error:'Memory not found.'};
    const entry=shared?rowToEntry({...row.entry,id:row.id,scope:'chapter:'+row.chapter_id}):rowToEntry(row);
    if(valid(entry.artwork)&&valid(entry.backdrop))return {ok:true,complete:true};
    const art=await require('./metadata-resolver').recoverArtwork(entry);
    if(art.transient)return {ok:false,status:503,error:'Artwork provider temporarily unavailable.'};
    const verifiedIdentity = String(art.metadataProvider || '').toLowerCase()==='tmdb'
      && /^[1-9]\d*$/.test(String(art.metadataId || ''))
      && artworkTitleKey(art.canonicalTitle)===artworkTitleKey(entry.title)
      && !!artworkTitleKey(entry.title);
    const patch={};
    if(verifiedIdentity){
      patch.metadata_provider='tmdb';
      patch.metadata_id=String(art.metadataId);
      patch.metadata_year=Number(art.metadataYear)>0?Math.round(Number(art.metadataYear)):null;
      patch.canonical_title=String(art.canonicalTitle).slice(0,240);
      // Once an exact TMDB detail response verifies this title, replace old
      // page/recommendation artwork with the provider's own poster/banner.
      if(valid(art.artwork)){
        patch.artwork=art.artwork;
        patch.thumbnail=art.artwork;
      }else if(!valid(entry.artwork)){
        patch.artwork=null; patch.thumbnail=null;
      }
      if(valid(art.backdrop))patch.backdrop=art.backdrop;
      else if(!valid(entry.backdrop))patch.backdrop=null;
      const rawCandidates=shared?(row.entry?.artwork_candidates||row.entry?.artworkCandidates):row.artwork_candidates;
      const safeFallbacks=(Array.isArray(rawCandidates)?rawCandidates:[])
        .filter(url=>safeImageUrl(url)&&!isTmdbUrl(url));
      patch.artwork_candidates=[art.artwork,art.backdrop,...safeFallbacks].filter((value,index,list)=>valid(value)&&list.indexOf(value)===index).slice(0,8);
    }else{
      for(const field of ['artwork','backdrop'])if(!valid(entry[field])&&valid(art[field]))patch[field]=art[field];
    }
    if(!Object.keys(patch).length)return {ok:true,complete:false};
    let updated;
    if(shared){
      // Compare-and-set on the row's own version (updated_at), never on the
      // jsonb document: filtering a jsonb column with JSON text breaks the
      // PostgREST query (Postgres 22P02) as soon as the entry contains a
      // URL, which every artwork-bearing memory does. Every other shared
      // writer bumps updated_at, so a concurrent change still loses the CAS
      // and the loop re-reads and retries.
      let cas=sbx().from(table).update({entry:{...row.entry,...patch},updated_at:Math.max(now(),Number(row.updated_at||0)+1)}).eq('id',row.id);
      cas=row.updated_at==null?cas.is('updated_at',null):cas.eq('updated_at',row.updated_at);
      updated=await q(cas.select('id'));
    }else{
      let change=sbx().from(table).update(patch).eq('id',row.id).eq('user_id',String(userId));
      for(const field of Object.keys(patch))change=row[field]==null?change.is(field,null):change.eq(field,row[field]);
      updated=await q(change.select('id'));
    }
    if(updated?.length){
      const finalArtwork=patch.artwork!==undefined?patch.artwork:entry.artwork;
      const finalBackdrop=patch.backdrop!==undefined?patch.backdrop:entry.backdrop;
      return {ok:true,complete:valid(finalArtwork)&&valid(finalBackdrop),recovered:true,identityVerified:verifiedIdentity};
    }
  }
  return {ok:false,status:409,error:'Memory changed; recovery will retry.'};
}
module.exports = {
  recoverArtwork,incompleteArtwork,
  V2, journeyKeyOf, chaptersForUser, activeChapterForUser, listPersonalV2, listSharedV2,
  recordIntent, decideSitting, recordSittingEvidence, saveSitting, wasSittingSavePersisted, journeyAction, runMaintenance, runBackfill, buildMoments, markMomentsSeen,
  __testHooks: { ...testHooks, pendingIdentityOf, pendingParentOf, pendingThresholdSec, pendingPersonalSeconds, pendingSharedSeconds, samePendingParentEpisode, comparePendingEpisodeIdentity, KNOWN_SERIES_EPISODE_SEC },
  id,
  now,
  getUser,
  relationshipSnapshot,
  getRelation,
  getRelationById,
  relationView,
  listUserRelations,
  getActiveRelationRow,
  closeRelation,
  reopenRelation,
  isActiveRelationRow,
  positiveIntOrNull,
  reconcileEntries,
  setEntriesArchived,
  removeEntries,
  upsertEntry,
  createInvite,
  listInvites,
  respondInvite,
  getHighlights,
  createHighlight, listHighlights, shareHighlight, removeHighlight, editHighlight,
  hideSharedHighlight, unhideSharedHighlight, listSharedHighlightRemovalRequests,
  requestSharedHighlightRemoval, respondSharedHighlightRemoval, cancelSharedHighlightRemoval,
  normalizeHighlightRecord,
  rowToInvite
};
