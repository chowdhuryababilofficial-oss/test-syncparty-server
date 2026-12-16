'use strict';
const assert = require('node:assert/strict');
const resolver = require('../metadata-resolver');
(async () => {
  assert.equal(resolver.cleanQuery('Bachelor Point (2026) S05 Bangla Download'),'Bachelor Point');
  assert.equal(resolver.cleanQuery('Bachelor Point (2026) S05 E113 Bangla Download'),'Bachelor Point');

  const oldFetch = global.fetch;
  const oldToken = process.env.TMDB_API_TOKEN;
  process.env.TMDB_API_TOKEN = 'test-tmdb-token';
  const calls = [];
  global.fetch = async url => {
    const parsed = new URL(String(url));
    calls.push(parsed.pathname + parsed.search);
    if (parsed.pathname === '/3/tv/999') return { ok:false, status:404, json:async()=>({}) };
    if (parsed.pathname === '/3/search/tv') return { ok:true, status:200, json:async()=>({results:[
      {id:1399,name:'Bachelor Point',original_name:'Bachelor Point',first_air_date:'2026-01-01'}
    ]}) };
    if (parsed.pathname === '/3/tv/1399') return { ok:true, status:200, json:async()=>({
      id:1399,name:'Bachelor Point',original_name:'Bachelor Point',first_air_date:'2026-01-01',
      poster_path:'/bachelor-poster.jpg',backdrop_path:'/bachelor-backdrop.jpg'
    }) };
    return { ok:true, status:200, json:async()=>({}) };
  };
  try {
    const recovered = await resolver.recoverArtwork({
      contentType:'series', title:'Bachelor Point (2026) S05 Bangla Download', canonicalTitle:'Bachelor Point',
      metadataProvider:'tmdb', metadataId:'999', metadataYear:2026, season:5, episode:null
    });
    assert.equal(recovered.metadataIdentityVerified,true,'the replacement identity is verified against the exact TMDB details title');
    assert.equal(recovered.metadataId,'1399','a stale stored provider ID falls back to exact title/year search');
    assert.equal(recovered.canonicalTitle,'Bachelor Point');
    assert.equal(recovered.artwork,'https://image.tmdb.org/t/p/w780/bachelor-poster.jpg');
    assert(calls.some(path=>path.startsWith('/3/search/tv?query=Bachelor%20Point')),'recovery searched using the clean title, not the polluted tab title');
  } finally {
    global.fetch = oldFetch;
    if (oldToken == null) delete process.env.TMDB_API_TOKEN; else process.env.TMDB_API_TOKEN = oldToken;
  }
  console.log('Metadata resolver normalization/recovery tests: PASS');
})().catch(error=>{console.error(error);process.exitCode=1;});
