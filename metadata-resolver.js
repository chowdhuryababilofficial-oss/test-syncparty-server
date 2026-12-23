const TMDB_BASE = "https://api.themoviedb.org/3";
const IMAGE_BASE = "https://image.tmdb.org/t/p";
const cache = new Map();
const inflight = new Map();
const requestCache = new Map();
const requestInflight = new Map();
let activeRequests=0;
const requestWaiters=[];
const CACHE_MS = 12 * 60 * 60 * 1000;
const MAX_TITLE = 240;

function clean(v, max = MAX_TITLE) { return String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max); }
function image(path, size = "w780") { return /^\/[a-zA-Z0-9_.-]+\.(?:jpg|jpeg|png|webp)$/i.test(String(path||'')) ? `${IMAGE_BASE}/${size}${path}` : null; }
function normTitle(s) { return clean(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
function similarity(a, b) {
  const A = new Set(normTitle(a).split(" ").filter(Boolean));
  const B = new Set(normTitle(b).split(" ").filter(Boolean));
  if (!A.size || !B.size) return 0;
  let hit = 0; for (const x of A) if (B.has(x)) hit++;
  return hit / new Set([...A, ...B]).size;
}
function scoreFor(q, name, isSlug) {
  let s = similarity(q, name);
  if (isSlug) {
    const A = normTitle(q).split(" ").filter(Boolean);
    const B = new Set(normTitle(name).split(" ").filter(Boolean));
    if (A.length && A.join("").length >= 5 && A.every(t => B.has(t))) s = Math.max(s, 0.62);
  }
  return s;
}
function keyFor(q) { return JSON.stringify([q.title || q.canonicalTitle || "", q.type || "", q.year ?? null, q.season ?? null, q.episode ?? null, q.provider || "", q.providerId || "", q.episodeId || "", q.numberingSystem || "", q.absoluteEpisode ?? null, q.shows || ""]); }

async function tmdb(path) {
  const hit=requestCache.get(path);
  if(hit&&Date.now()<hit.until)return hit.value;
  if(requestInflight.has(path))return requestInflight.get(path);
  const work=limitedRequest(path).then(value=>{
    if(requestCache.size>=500)requestCache.delete(requestCache.keys().next().value);
    requestCache.set(path,{value,until:Date.now()+(value?CACHE_MS:60000)});return value;
  }).finally(()=>requestInflight.delete(path));
  requestInflight.set(path,work);return work;
}
async function limitedRequest(path){
  if(activeRequests>=4){
    if(requestWaiters.length>=100)return null;
    await new Promise(resolve=>requestWaiters.push(resolve));
  }else activeRequests++;
  try{return await tmdbRequest(path);}
  finally{if(requestWaiters.length)requestWaiters.shift()();else activeRequests--;}
}
async function tmdbRequest(path) {
  const token = process.env.TMDB_API_TOKEN || "";
  if (!token) return null;
  try {
    const r = await fetch(`${TMDB_BASE}${path}`, { signal:AbortSignal.timeout(5000),headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (!r.ok) { console.error("[SyncParty TMDB] request failed", r.status, String(path).split("?")[0]); return null; }
    return await r.json();
  } catch { return null; }
}

async function seasonCounts(id, numberOfSeasons, seasons) {
  const counts = {};
  // The TV details response normally already contains every season count.
  for(const s of Array.isArray(seasons)?seasons:[])
    if(Number(s.season_number)>0&&Number.isInteger(s.episode_count)&&s.episode_count>=0)counts[s.season_number]=s.episode_count;
  if(Object.keys(counts).length)return counts;
  const deadline=Date.now()+6000;
  for (let n = 1; n <= Math.min(Number(numberOfSeasons) || 0, 40)&&Date.now()<deadline; n+=3) {
    await Promise.all(Array.from({length:Math.min(3,Math.min(Number(numberOfSeasons)||0,40)-n+1)},async(_,i)=>{
      const data=await tmdb(`/tv/${id}/season/${n+i}`);
      if(data&&Array.isArray(data.episodes))counts[n+i]=data.episodes.filter(e=>Number(e?.episode_number)>0).length;
    }));
  }
  return counts;
}

// Turn any page-derived string into a searchable TITLE: drop season/episode
// wording, year, quality tags and brand-style suffixes so "Lanterns - Season 1
// Episode 1" queries TMDB as "Lanterns". Similarity scoring needs the bare
// title; the noisy form scored 0.25 against the correct show and was rejected.
function cleanQuery(v) {
  const source = clean(v, MAX_TITLE);
  const hadSeasonMarker = /\b(?:s\s*\d{1,2}|season\s*\d{1,2}|episode\s*\d{1,3}|ep\.?\s*\d{1,3})\b/i.test(source);
  const stripNoise = value => {
    let text = clean(value, MAX_TITLE)
      .replace(/\bS\s*\d{1,2}\s*[:x.\-]?\s*E\s*\d{1,3}\b/ig, " ")
      .replace(/\bS(?:eason)?\s*\d{1,2}\b/ig, " ")
      .replace(/\bseason\s*\d+\b/ig, " ").replace(/\bepisode\s*\d+\b/ig, " ").replace(/\bep\.?\s*\d+\b/ig, " ")
      .replace(/\s*[([{](?:19|20)\d{2}[)\]}]\s*/g, " ").replace(/\s+(?:19|20)\d{2}\s*$/, " ")
      .replace(/\b(?:download|watch\s+online|watch\s+free|stream\s+online|full\s+episode|full\s+movie|full\s+film|web[- ]?dl|web[- ]?rip|blu[- ]?ray|brrip|1080p|720p|480p|2160p|4k|hdrip)\b.*$/ig, " ")
      .replace(/\s*[-\u2013\u2014|•]+\s*$/g, " ");
    // Strip explicit audio-track suffixes without treating a plain language
    // word as noise: "Shrek the Halls Hindi ORG English" -> "Shrek the Halls".
    const language = "(?:english|hindi|bangla|bengali|urdu|tamil|telugu|malayalam|punjabi|japanese|korean|chinese|arabic|french|spanish|german|portuguese|russian|thai|indonesian|vietnamese)";
    text = text.replace(new RegExp("\\s+" + language + "\\s+org\\s+" + language + "\\s*$", "i"), " ");
    if (hadSeasonMarker) text = text.replace(/\s+(?:bangla|bengali|hindi|urdu|tamil|telugu|english|subbed|dubbed)\s*$/i, " ");
    return text.replace(/^[|\u2022\s\-\u2013\u2014:]+|[|\u2022\s\-\u2013\u2014:]+$/g, " ").replace(/\s+/g, " ").trim();
  };
  // Episode-first titles can contain the series name in a later pipe segment.
  const parts = source.split('|').map(stripNoise);
  const meaningful = parts.find(part => part.length >= 3
    && !/^(?:episode(?:\s*\d+)?|ep\.?\s*\d+|season\s*\d+|s\s*\d{1,2}|watch|video|player|stream|untitled)$/i.test(part));
  return clean(meaningful || stripNoise(source));
}

function slugQueries(pathname) {
  const out = [];
  try {
    for (const seg of String(pathname || "").split("/").filter(Boolean).reverse()) {
      const words = decodeURIComponent(seg).replace(/\.(?:html?|php|aspx?)$/i, "").replace(/[_+.-]+/g, " ");
      if (words.replace(/[^a-z]/gi, "").length < 3) continue;
      if (/^(?:watch|video|player|embed|stream|episode|ep|season|tv|movie|movies|series|anime|home|play|shows?|films?)$/i.test(words.trim())) continue;
      out.push(words);
    }
  } catch {}
  return out;
}
function queryCandidates(provisional, meta) {
  // Only the page's primary media identity is a search candidate. Do not walk
  // every JSON-LD/recommendation title: catalogue cards can carry valid TMDB
  // names and must never compete with the media currently being watched.
  const primary = meta.seriesTitle || provisional.canonicalTitle || provisional.title ||
    meta.title || (Array.isArray(meta.titleCandidates) ? meta.titleCandidates[0] : '') ||
    slugQueries(meta.pathname)[0] || '';
  const raw = [primary];
  const seen = new Set(); const out = []; const slugSet = new Set();
  const slugKeys = new Set(slugQueries(meta.pathname).map(x => normTitle(cleanQuery(x))));
  const expanded = [];
  for (const r of raw) {
    expanded.push(r);
    // A site suffix may follow the real title. Only the content-side segment
    // is retried, and it still must match the provider result exactly.
    const parts = String(r || '').split(/\s+[-\u2013\u2014|]\s+/);
    if (parts.length > 1) expanded.push(parts[0]);
  }
  for (const r of expanded) {
    const q = cleanQuery(r);
    const k = normTitle(q);
    if (!q || q.length < 3 || /^(?:episode(?:\s*\d+)?|watch|video|player|stream|untitled)$/i.test(q) || !k || seen.has(k)) continue;
    seen.add(k); out.push(q);
    if (slugKeys.has(k)) slugSet.add(q);
    if (out.length >= 2) break;
  }
  out.slug = slugSet;
  return out;
}
function exactNameMatch(row, q, fields) {
  return fields.some(field => row?.[field] && normTitle(row[field]) === normTitle(q));
}
function exactYearMatch(row, yearHint, dateFields) {
  if (!yearHint) return true;
  const year = dateFields.map(field => Number(String(row?.[field] || '').slice(0, 4))).find(n => n > 0) || null;
  return year === Number(yearHint);
}


// Episode-title pages: the page title is only the episode's name ("Valar
// Morghulis"), so a title search for a show finds nothing. The series may still
// be named by the URL slug or other page candidates, but a name alone is never
// proof. A show is accepted only when ALL hold: (1) exactly one TMDB show has
// that exact name (and year, when known); (2) that show has the page's
// season/episode; (3) TMDB's name for that episode equals the page's episode
// title. Season/episode numbers or an episode name on their own never match.
async function resolveShowFromEpisodeTitle({ episodeTitle, showCandidates, yearHint, season, episode }) {
  const episodeKey = normTitle(cleanQuery(episodeTitle));
  if (!episodeKey || episodeKey.length < 3) return null;
  for (const q of showCandidates) {
    if (!q || normTitle(q) === episodeKey) continue;
    const tvData = await tmdb(`/search/tv?query=${encodeURIComponent(q)}&include_adult=false&language=en-US&page=1`);
    const rows = (tvData?.results || []).filter(row =>
      exactNameMatch(row, q, ['name', 'original_name']) && exactYearMatch(row, yearHint, ['first_air_date']));
    if (rows.length !== 1) continue;
    const ep = await tmdb(`/tv/${rows[0].id}/season/${season}/episode/${episode}?language=en-US`);
    const name = clean(ep?.name || '');
    if (ep?.id != null && name && !/^episode(?:\s*\d+)?$/i.test(name) && normTitle(name) === episodeKey) {
      return { row: rows[0], showName: q, episode: ep };
    }
  }
  return null;
}
function episodeShowCandidates(meta, primaryKey) {
  const seen = new Set([primaryKey]); const out = [];
  const add = value => {
    const q = cleanQuery(value); const k = normTitle(q);
    if (!q || q.length < 3 || !k || seen.has(k) || /^(?:episode(?:\s*\d+)?|watch|video|player|stream|untitled)$/i.test(q)) return;
    seen.add(k); out.push(q);
  };
  slugQueries(meta.pathname).forEach(add);
  (Array.isArray(meta.titleCandidates) ? meta.titleCandidates : []).slice(0, 4).forEach(add);
  return out.slice(0, 3);
}

async function resolveUncached(input = {}) {
  const meta = input.meta || {};
  const provisional = input.provisional || {};
  const sHint = provisional.season ?? meta.season;
  const eHint = provisional.episode ?? meta.episode;
  const yearHint = Number(provisional.metadataYear ?? meta.metadataYear ?? meta.seriesYear) || null;
  const queries = queryCandidates(provisional, meta);
  const knownProvider=String(provisional.metadataProvider || meta.metadataProvider || "").toLowerCase();
  const knownProviderId=String(provisional.metadataId || meta.metadataId || "");
  // This resolver only speaks TMDB. Never overwrite another provider's
  // authoritative identifier with a title-only TMDB guess.
  if (knownProvider && knownProvider !== "tmdb") return null;
  if (!queries.length && !(knownProvider === "tmdb" && /^[1-9]\d*$/.test(knownProviderId))) return null;
  let rawTitle = queries[0] || "";
  const key = keyFor({ title: queries.join("|"), type: provisional.contentType || meta.contentType, year: yearHint, season: sHint, episode: eHint, provider:knownProvider, providerId:knownProviderId, episodeId:meta.episodeMetadataId || provisional.episodeMetadataId, numberingSystem:meta.episodeNumberingSystem || provisional.episodeNumberingSystem, absoluteEpisode:meta.absoluteEpisodeNumber || provisional.absoluteEpisodeNumber , shows: episodeShowCandidates(meta, normTitle(queries[0] || "")).join("|") });
  const hit = cache.get(key); if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  // When the classifier had no title to work with (identity only in slug /
  // candidates) it also has no content type; the page's own anime hints still
  // decide Series vs Anime.
  const animeHint = /\/anime(?:\/|$)/i.test(String(meta.pathname || "")) || (Array.isArray(meta.typeHints) ? meta.typeHints : []).some(h => /^anime$/i.test(String(h)));
  const wantsAnime = provisional.contentType === "anime" || (!provisional.contentType && animeHint);
  const preferred = wantsAnime ? "tv" : provisional.contentType;
  const seasonHintValid=sHint != null && sHint !== "" && Number.isInteger(Number(sHint)) && Number(sHint) >= 0;
  const episodeHintValid=eHint != null && eHint !== "" && Number.isInteger(Number(eHint)) && Number(eHint) > 0;
  const typeHints=Array.isArray(meta.typeHints)?meta.typeHints.map(x=>String(x).toLowerCase()):[];
  const seriesEvidence=!!String(meta.seriesTitle||"").trim() || seasonHintValid&&episodeHintValid || typeHints.some(x=>/tvseries|tvepisode|series/.test(x));
  const isEpisode = episodeHintValid || seasonHintValid;
  let selected = null;
  let contentType = null;
  let preloadedDetails = null;
  // A supplied provider ID is only a candidate until its TMDB detail title
  // matches the page's primary title. A stale/wrong ID must not lend its poster
  // to a different watch record.
  if (knownProvider === 'tmdb' && /^[1-9]\d*$/.test(knownProviderId)) {
    let knownType = provisional.contentType || meta.contentType;
    knownType = knownType === 'anime' ? 'series' : knownType;
    if (knownType === 'series') knownType = 'tv';
    if (knownType !== 'movie' && knownType !== 'tv') knownType = seriesEvidence ? 'tv' : null;
    if (knownType) {
      const candidateDetails = await tmdb(`/${knownType}/${knownProviderId}?language=en-US`);
      const expected = rawTitle || provisional.canonicalTitle || provisional.title || meta.title || '';
      const names = knownType === 'movie' ? ['title', 'original_title'] : ['name', 'original_name'];
      if (candidateDetails && String(candidateDetails.id) === knownProviderId && exactNameMatch(candidateDetails, expected, names)) {
        preloadedDetails = candidateDetails;
        selected = { id: knownProviderId };
        contentType = knownType === 'tv' ? (wantsAnime ? 'anime' : 'series') : 'movie';
      } else {
        // A stale provider ID must not poison the whole lookup. Fall through
        // to exact title+year search, which is independently identity-checked
        // again at the detail endpoint before any artwork is accepted.
        preloadedDetails = null;
        selected = null;
        contentType = null;
      }
    }
  }
  // Search results are accepted only for an exact primary-title/original-title
  // match and, when known, the same release/first-air year. Similarity scores
  // are not sufficient evidence to attach canonical artwork.
  for (const q of (selected ? [] : queries)) {
    const [movieData, tvData] = await Promise.all([
      preferred === 'tv' || preferred === 'series' || preferred === 'anime' ? null : tmdb(`/search/movie?query=${encodeURIComponent(q)}&include_adult=false&language=en-US&page=1`),
      preferred === 'movie' ? null : tmdb(`/search/tv?query=${encodeURIComponent(q)}&include_adult=false&language=en-US&page=1`)
    ]);
    const movieRows = (movieData?.results || []).filter(row =>
      exactNameMatch(row, q, ['title', 'original_title']) && exactYearMatch(row, yearHint, ['release_date']));
    const tvRows = (tvData?.results || []).filter(row =>
      exactNameMatch(row, q, ['name', 'original_name']) && exactYearMatch(row, yearHint, ['first_air_date']));
    const movie = movieRows.length === 1 ? movieRows[0] : null;
    const tv = tvRows.length === 1 ? tvRows[0] : null;

    if ((preferred === 'series' || preferred === 'anime' || isEpisode) && tv) {
      selected = tv; contentType = wantsAnime ? 'anime' : 'series';
    } else if (preferred === 'movie' && movie) {
      selected = movie; contentType = 'movie';
    } else if (!preferred && !isEpisode) {
      if (movie && !tv && movieRows.length === 1) { selected = movie; contentType = 'movie'; }
      else if (tv && !movie && tvRows.length === 1) { selected = tv; contentType = wantsAnime ? 'anime' : 'series'; }
    }
    if (selected && contentType) { rawTitle = q; break; }
  }
  let preloadedEpisode = null;
  if ((!selected || !contentType) && seasonHintValid && episodeHintValid && preferred !== 'movie') {
    const verified = await resolveShowFromEpisodeTitle({
      episodeTitle: provisional.episodeTitle || rawTitle, yearHint, season: Number(sHint), episode: Number(eHint),
      showCandidates: episodeShowCandidates(meta, normTitle(rawTitle))
    });
    if (verified) {
      selected = verified.row; contentType = wantsAnime ? 'anime' : 'series';
      rawTitle = verified.showName; preloadedEpisode = verified.episode;
    } else {
      // Unresolved stays unresolved (no guessed identity); remember the miss briefly so a
      // retrying client does not make the relay repeat up to ~7 TMDB calls every time.
      cache.set(key, { at: Date.now() - CACHE_MS + 5 * 60 * 1000, value: null });
    }
  }
  if (!selected || !contentType) return null;

  let details = preloadedDetails || null;
  let seriesEpisodeCounts = null;
  let storyTotalEpisodes = 0;
  let storyEpisodesCompleted = 0;
  let storyProgress = null;
  let storyProgressConfidence = null;
  if (contentType === "movie") {
    if (!details) details = await tmdb(`/movie/${selected.id}?language=en-US`);
  } else {
    if (!details) details = await tmdb(`/tv/${selected.id}?language=en-US`);
    if (details?.number_of_seasons) {
      seriesEpisodeCounts = await seasonCounts(selected.id, details.number_of_seasons,details.seasons);
      storyTotalEpisodes = Object.values(seriesEpisodeCounts).reduce((a,b)=>a+b,0);
      if (storyTotalEpisodes > 0) storyProgressConfidence = Object.keys(seriesEpisodeCounts).length >= Math.min(details.number_of_seasons, 3) ? 0.92 : 0.75;
      // Do not infer that earlier episodes were watched merely because the
      // current URL is S2E3. The page layer combines the user's actual saved
      // episode history with this reliable total to calculate story progress.
    }
  }

  // Confirm the detail endpoint itself agrees with the exact primary title.
  // Search/list endpoints are never enough to authorize stored artwork.
  if (!details) return null;
  const detailNames = contentType === 'movie' ? ['title', 'original_title'] : ['name', 'original_name'];
  if (!exactNameMatch(details, rawTitle, detailNames)) return null;
  const detailYear = Number(String(details.release_date || details.first_air_date || '').slice(0, 4)) || null;
  if (yearHint && detailYear && detailYear !== yearHint) return null;

  // Episode name, only when we have a confident series match AND a real
  // season+episode. TMDB is authoritative here, so this is the most reliable
  // episode-title source we have; a miss simply leaves it null and the UI
  // falls back to "Episode N" rather than guessing from the page title.
  let episodeTitle = null, episodeMetadataId = null, episodeRuntimeSec = null;
  if (contentType !== "movie") {
    const sNum = seasonHintValid ? Number(sHint) : null;
    const eNum = episodeHintValid ? Number(eHint) : null;
    if (sNum != null && eNum != null) {
      const ep = preloadedEpisode || await tmdb(`/tv/${selected.id}/season/${sNum}/episode/${eNum}?language=en-US`);
      const epName = clean(ep?.name || "");
      // A provider episode id is stronger than episode title + coordinates.
      if (ep?.id != null) episodeMetadataId=String(ep.id);
      if (ep?.runtime != null && Number(ep.runtime)>0) episodeRuntimeSec=Math.round(Number(ep.runtime)*60);
      // TMDB returns generic placeholders when it lacks a real episode title.
      if (epName && !/^episode(?:\s*\d+)?$/i.test(epName)) episodeTitle = epName;
    }
  }

  const artworkCandidates = [
    image(details?.poster_path || selected.poster_path, "w780"),
    image(details?.backdrop_path || selected.backdrop_path, "w1280"),
    ...((meta.imageCandidates || []).filter(Boolean).filter(url => !/^https:\/\/image\.tmdb\.org\/t\/p\//i.test(String(url))))
  ].filter(Boolean);
  const value = {
    eligible: true,
    metadataProvider: "tmdb",
    metadataId: String(selected.id),
    metadataIdentityVerified: true,
    metadataYear: Number(String(details?.release_date || details?.first_air_date || "").slice(0,4)) || null,
    title: contentType === "movie" ? clean(details?.title || selected.title || rawTitle) : clean(details?.name || selected.name || rawTitle),
    canonicalTitle: contentType === "movie" ? clean(details?.title || selected.title || rawTitle) : clean(details?.name || selected.name || rawTitle),
    contentType,
    season: seasonHintValid ? Number(sHint) : null,
    episode: episodeHintValid ? Number(eHint) : null,
    episodeTitle,
    episodeMetadataProvider: episodeMetadataId ? "tmdb" : (meta.episodeMetadataProvider || provisional.episodeMetadataProvider || ""),
    episodeMetadataId: episodeMetadataId || meta.episodeMetadataId || provisional.episodeMetadataId || "",
    episodeNumberingSystem: meta.episodeNumberingSystem || provisional.episodeNumberingSystem || "",
    absoluteEpisodeNumber: Number.isInteger(Number(meta.absoluteEpisodeNumber ?? provisional.absoluteEpisodeNumber)) && Number(meta.absoluteEpisodeNumber ?? provisional.absoluteEpisodeNumber)>0 ? Number(meta.absoluteEpisodeNumber ?? provisional.absoluteEpisodeNumber) : null,
    episodeRuntimeSec,
    artwork: artworkCandidates[0] || null,
    backdrop: image(details?.backdrop_path || selected.backdrop_path, "w1280"),
    artworkCandidates: artworkCandidates.slice(0, 10),
    storyTotalEpisodes,
    storyEpisodesCompleted,
    storyProgress,
    storyProgressConfidence,
    seriesEpisodeCounts,
    totalRuntimeSec: contentType === "movie" && details?.runtime ? Number(details.runtime) * 60 : 0,
    externalUrl: `https://www.themoviedb.org/${contentType === "movie" ? "movie" : "tv"}/${selected.id}`,
    providerAttribution: "tmdb"
  };
  cache.set(key, { at: Date.now(), value });
  if(cache.size>300)cache.delete(cache.keys().next().value);
  return value;
}
function resolve(input={}) {
  const key=JSON.stringify(input);
  if(inflight.has(key))return inflight.get(key);
  const p=resolveUncached(input).finally(()=>inflight.delete(key));
  inflight.set(key,p);return p;
}
// Artwork recovery uses the saved identity and NEVER changes its source key,
// title, season or episode. Without a provider ID, require an exact title,
// unique match and matching year/type, rather than fuzzy repair of an old row.
async function recoverArtwork(entry={}) {
  const type=entry.contentType==='movie'?'movie':['series','anime'].includes(entry.contentType)?'tv':null;
  if(!type)return {artwork:null,backdrop:null};
  const rawTitle=cleanQuery(entry.canonicalTitle||entry.title);
  const pageTitle=cleanQuery(entry.title||entry.canonicalTitle);
  if(!rawTitle||!pageTitle||normTitle(rawTitle)!==normTitle(pageTitle))return {artwork:null,backdrop:null};
  const year=Number(entry.metadataYear)||Number(rawTitle.match(/\b((?:19|20)\d{2})\b/)?.[1])||null;
  let id=entry.metadataProvider==='tmdb'&&/^[1-9]\d*$/.test(String(entry.metadataId||''))?String(entry.metadataId):null;
  let details=null;
  // Stored IDs are candidates, not proof. If the old ID is gone or names a
  // different title, recover by the exact normalized title and year instead
  // of permanently giving up on artwork.
  if(id){
    details=await tmdb(`/${type}/${id}?language=en-US`);
    const detailNames=type==='movie'?['title','original_title']:['name','original_name'];
    if(!details){ id=null; }
    else if(!exactNameMatch(details,rawTitle,detailNames)){ id=null; details=null; }
  }
  if(!id){
    if(!rawTitle||/^(?:untitled|video on|episode \d+)/i.test(rawTitle))return {artwork:null,backdrop:null};
    const data=await tmdb(`/search/${type}?query=${encodeURIComponent(rawTitle)}&include_adult=false&language=en-US&page=1`);
    if(!data)return {artwork:null,backdrop:null,transient:true};
    const hits=(data?.results||[]).filter(x=>
      [x.title,x.original_title,x.name,x.original_name].some(v=>v&&normTitle(v)===normTitle(rawTitle))&&
      (!year||Number(String(x.release_date||x.first_air_date||'').slice(0,4))===year));
    if(hits.length!==1)return {artwork:null,backdrop:null};
    id=String(hits[0].id);
    details=await tmdb(`/${type}/${id}?language=en-US`);
    if(!details)return {artwork:null,backdrop:null,transient:true};
  }
  const detailNames=type==='movie'?['title','original_title']:['name','original_name'];
  if(!exactNameMatch(details,rawTitle,detailNames))return {artwork:null,backdrop:null};
  if(type==='tv'&&entry.season!=null&&entry.episode!=null){
    if(!(Number.isInteger(Number(entry.season))&&Number(entry.season)>=0&&Number(entry.episode)>0))return {artwork:null,backdrop:null};
    const ep=await tmdb(`/tv/${id}/season/${Number(entry.season)}/episode/${Number(entry.episode)}?language=en-US`);
    if(!ep)return {artwork:null,backdrop:null,transient:true};
  }
  const detailTitle=clean(type==='movie'?(details.title||details.original_title):(details.name||details.original_name));
  const detailYear=Number(String(details.release_date||details.first_air_date||'').slice(0,4))||null;
  return {
    metadataProvider:'tmdb', metadataId:String(id), metadataYear:detailYear,
    metadataIdentityVerified:true, canonicalTitle:detailTitle,
    artwork:image(details.poster_path), backdrop:image(details.backdrop_path,'w1280'),
    artworkCandidates:[image(details.poster_path),image(details.backdrop_path,'w1280')].filter(Boolean)
  };
}

module.exports = { resolve, recoverArtwork, cleanQuery };
