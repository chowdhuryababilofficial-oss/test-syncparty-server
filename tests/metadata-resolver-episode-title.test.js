'use strict';
// Episode-title pages resolve to the series only with independent proof; otherwise they stay unresolved.
const assert = require('node:assert/strict');
process.env.TMDB_API_TOKEN = 'test-token';
const calls = [];
const SHOWS = {
  1399: { id:1399, name:'Game of Thrones', first_air_date:'2011-04-17', number_of_seasons:2, seasons:[{season_number:1,episode_count:10},{season_number:2,episode_count:10}], poster_path:'/got.jpg', backdrop_path:'/gotb.jpg' },
  2001: { id:2001, name:'The Wire', first_air_date:'2002-06-02', number_of_seasons:2, seasons:[{season_number:1,episode_count:13},{season_number:2,episode_count:12}], poster_path:'/wire.jpg', backdrop_path:'/wireb.jpg' },
  3001: { id:3001, name:'Twin Show', first_air_date:'2001-01-01', number_of_seasons:1, seasons:[{season_number:1,episode_count:10}] },
  3002: { id:3002, name:'Twin Show', first_air_date:'2015-01-01', number_of_seasons:1, seasons:[{season_number:1,episode_count:10}] }
};
const EPISODES = { '1399:2:10':{id:63075,name:'Valar Morghulis',runtime:64}, '2001:2:10':{id:99010,name:'Port in a Storm',runtime:58},
  '3001:1:3':{id:7001,name:'Shared Name'}, '3002:1:3':{id:7002,name:'Shared Name'} };
global.fetch = async url => {
  const u = new URL(url); const path = u.pathname.replace(/^\/3/, ''); calls.push(path + (u.search.includes('query=') ? '?q=' + u.searchParams.get('query') : ''));
  const ok = body => ({ ok:true, status:200, json:async () => body });
  if (path === '/search/movie') return ok({ results:[] });
  if (path === '/search/tv') {
    const q = u.searchParams.get('query').toLowerCase();
    return ok({ results:Object.values(SHOWS).filter(s => s.name.toLowerCase() === q).map(s => ({ id:s.id, name:s.name, original_name:s.name, first_air_date:s.first_air_date })) });
  }
  let m = path.match(/^\/tv\/(\d+)$/); if (m) return SHOWS[m[1]] ? ok(SHOWS[m[1]]) : { ok:false, status:404, json:async () => ({}) };
  m = path.match(/^\/tv\/(\d+)\/season\/(\d+)\/episode\/(\d+)$/); if (m) { const ep = EPISODES[`${m[1]}:${m[2]}:${m[3]}`]; return ep ? ok(ep) : { ok:false, status:404, json:async () => ({}) }; }
  m = path.match(/^\/tv\/(\d+)\/season\/(\d+)$/); if (m) return ok({ episodes:[] });
  return { ok:false, status:404, json:async () => ({}) };
};
const resolver = require('../metadata-resolver');
const pageInput = (title, pathname, season, episode, extra = {}) => ({
  meta:{ title, pathname, season, episode, typeHints:[], ...(extra.meta || {}) },
  provisional:{ title, canonicalTitle:title, contentType:'series', season, episode, ...(extra.provisional || {}) }
});
(async () => {
  // 1) The real Dec 19 shape: page title is only the episode name, slug names the show, TMDB confirms S2E10 = that name.
  const ok = await resolver.resolve(pageInput('Valar Morghulis', '/series/game-of-thrones/season-2/episode-10', 2, 10));
  assert.ok(ok, 'resolved');
  assert.equal(ok.metadataId, '1399'); assert.equal(ok.canonicalTitle, 'Game of Thrones'); assert.equal(ok.metadataIdentityVerified, true);
  assert.equal(ok.episodeTitle, 'Valar Morghulis'); assert.equal(ok.episodeMetadataId, '63075');
  assert.equal(ok.season, 2); assert.equal(ok.episode, 10); assert.match(ok.artwork, /image\.tmdb\.org/);

  // 2) Same slug show, but its S/E episode has a DIFFERENT name: coordinates alone never match a series.
  const wrongEpisode = await resolver.resolve(pageInput('Some Other Episode Name', '/series/the-wire/season-2/episode-10', 2, 10));
  assert.equal(wrongEpisode, null, 'matching season/episode numbers without a matching episode name is not an identity');

  // 3) An episode name that happens to equal a real episode, but the slug names a different show whose episode differs.
  const wrongShow = await resolver.resolve(pageInput('Valar Morghulis', '/series/the-wire/season-2/episode-10', 2, 10));
  assert.equal(wrongShow, null, 'an episode name alone, with a slug that names another show, is not an identity');

  // 4) No slug/candidate names any show: stays unresolved.
  assert.equal(await resolver.resolve(pageInput('Valar Morghulis', '/watch/12345', 2, 10)), null, 'no show evidence -> unresolved');

  // 5) Ambiguous show name (two TMDB shows) is never guessed.
  const ambiguous = await resolver.resolve(pageInput('Shared Name', '/series/twin-show/season-1/episode-3', 1, 3));
  assert.equal(ambiguous, null, 'two shows with the exact same name are not disambiguated by guessing');

  // 6) Without season+episode there is no fallback at all.
  assert.equal(await resolver.resolve(pageInput('Valar Morghulis', '/series/game-of-thrones', null, null)), null, 'no coordinates -> no episode-title lookup');

  // 7) Unresolved is negatively cached briefly: a retrying client does not repeat TMDB calls.
  calls.length = 0;
  const miss = pageInput('Valar Morghulis', '/series/the-wire/season-2/episode-10', 2, 10);
  await resolver.resolve(miss);
  assert.equal(calls.length, 0, 'repeat of the same miss is served from the short negative cache');

  // 8) The normal path (page title = show) is unchanged and makes no extra fallback calls.
  calls.length = 0;
  const normal = await resolver.resolve(pageInput('Game of Thrones', '/series/game-of-thrones/season-2/episode-10', 2, 10));
  assert.equal(normal.metadataId, '1399');
  assert.ok(!calls.some(c => c.startsWith('/search/tv?q=game of thrones') && calls.filter(x => x === c).length > 1), 'no duplicate searches');
  console.log('Episode-title resolution: PASS (verified show+season+episode+episode-name; mismatches, ambiguity, missing evidence and numbers-only stay unresolved; negative cache)');
})().catch(e => { console.error(e); process.exit(1); });
