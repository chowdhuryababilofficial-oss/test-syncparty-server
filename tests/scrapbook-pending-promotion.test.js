const assert = require('assert');
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
for (const name of ['../auth-store','../scrapbook-store']) delete require.cache[require.resolve(name)];
const auth = require('../auth-store');
const store = require('../scrapbook-store');

(async()=>{
  fake.reset();
  const originalNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    const created = await auth.createEmailUser({email:'pending-test@example.test',password:'password123',name:'Pending Tester'});
    const userId = (created.user || created).id;
    const sourceKey='series:tmdb:1399:s1e2';
    const entry={sourceKey,title:'Game of Thrones',canonicalTitle:'Game of Thrones',contentType:'series',kind:'series',metadataProvider:'tmdb',metadataId:'1399',season:1,episode:2,mediaDurationSec:2700,progress:.2,status:'watching'};

    const first='sit_pending_day_one_01';
    await store.recordIntent(userId,{sittingId:first,sourceKey,roomId:null,playing:true});
    clock += 100_000;
    let r=await store.recordSittingEvidence(userId,{sittingId:first,seq:1,entry,watchSecCum:100,togetherSecCum:0});
    assert.strictEqual(r.pending,true,'first-day evidence remains invisible below threshold');
    assert.strictEqual(fake.tables.scrapbook_entries.length,0,'pending evidence does not create a visible personal memory');

    const second='sit_pending_day_two_02';
    clock += 24*60*60*1000;
    await store.recordIntent(userId,{sittingId:second,sourceKey,roomId:null,playing:true});
    clock += 170_000;
    r=await store.recordSittingEvidence(userId,{sittingId:second,seq:1,entry,watchSecCum:170,togetherSecCum:0});
    assert.strictEqual(r.promoted,true,'100 + 170 seconds across days promotes the memory at the 270-second threshold');
    assert.strictEqual(fake.tables.scrapbook_entries.length,1,'two pending sittings promote into one episode memory');
    assert.strictEqual(Number(fake.tables.scrapbook_entries[0].watch_duration_sec),270,'promoted memory receives both days of qualified watch time');
    assert.strictEqual(fake.tables.sitting_ledger.length,2,'each sitting is replayed idempotently into the existing V2 ledger');

    // A verified, already-qualified series parent makes a different episode
    // eligible at exactly 20 engaged seconds, not the standard 4.5-minute rule.
    fake.tables.scrapbook_entries.push({id:'existing-parent',user_id:userId,scope:'personal',source_key:'series:tmdb:1399:s1e1',title:'Game of Thrones',canonical_title:'Game of Thrones',content_type:'series',metadata_provider:'tmdb',metadata_id:'1399',season:1,episode:1,episode_metadata_provider:'tmdb',episode_metadata_id:'1001',watch_duration_sec:600,together_duration_sec:0,session_count:1});
    const nextSource='series:tmdb:1399:s1e3';
    const nextEntry={...entry,sourceKey:nextSource,episode:3,episodeMetadataProvider:'tmdb',episodeMetadataId:'1003',mediaDurationSec:2700};
    const fast='sit_known_series_03';
    await store.recordIntent(userId,{sittingId:fast,sourceKey:nextSource,roomId:null,playing:true});
    clock += 20_000;
    r=await store.recordSittingEvidence(userId,{sittingId:fast,seq:1,entry:nextEntry,watchSecCum:20,togetherSecCum:0});
    assert.strictEqual(r.fastPath,true,'a different episode under the verified qualified parent takes the 20-second fast path');
    assert.ok(fake.tables.scrapbook_entries.some(x=>x.source_key===nextSource),'known-series episode is promoted after 20 engaged seconds');

    // Same episode / unverified parent must not inherit the fast path.
    const noFast='sit_unknown_parent_04';
    const unknownEntry={...nextEntry,sourceKey:'series:tmdb:9999:s1e4',metadataId:'9999',episode:4,episodeMetadataId:'1004'};
    await store.recordIntent(userId,{sittingId:noFast,sourceKey:unknownEntry.sourceKey,roomId:null,playing:true});
    clock += 20_000;
    r=await store.recordSittingEvidence(userId,{sittingId:noFast,seq:1,entry:unknownEntry,watchSecCum:20,togetherSecCum:0});
    assert.strictEqual(r.fastPath,undefined,'a different/unqualified series does not inherit the shortcut');
    assert.strictEqual(r.pending,true,'unknown parent remains pending below its normal threshold');

    // Legacy /save clients cannot bypass the server gate with a claimed watch
    // total; the explicitly invoked /keep path retains its manual override.
    const bypassEntry={sourceKey:'movie:unqualified-direct',title:'Unqualified Test Movie',canonicalTitle:'Unqualified Test Movie',contentType:'movie',metadataProvider:'tmdb',metadataId:'77123',mediaDurationSec:7200};
    const bypassSitting='sit_legacy_auto_bypass';
    await store.recordIntent(userId,{sittingId:bypassSitting,sourceKey:bypassEntry.sourceKey,roomId:null,playing:true});
    r=await store.saveSitting(userId,{sittingId:bypassSitting,seq:1,entry:bypassEntry,watchSecCum:900,togetherSecCum:0});
    assert.strictEqual(r.status,403,'automatic /save without promoted evidence is rejected by the server');
    assert.strictEqual(fake.tables.scrapbook_entries.some(x=>x.source_key===bypassEntry.sourceKey),false,'rejected legacy saves do not create visible memories');
    clock += 600_000;
    r=await store.saveSitting(userId,{sittingId:bypassSitting,seq:1,entry:bypassEntry,watchSecCum:600,togetherSecCum:0});
    assert.ok(r.target?.id,'legacy extension is accepted only after both the 10-minute movie threshold and server-observed elapsed time are reached');
    const manualEntry={...bypassEntry,sourceKey:'movie:manual-keep-override'};
    const manualSitting='sit_manual_keep_override';
    await store.recordIntent(userId,{sittingId:manualSitting,sourceKey:manualEntry.sourceKey,roomId:null,playing:true});
    r=await store.saveSitting(userId,{sittingId:manualSitting,seq:1,entry:manualEntry,watchSecCum:0,togetherSecCum:0,manualKeep:true});
    assert.ok(r.target?.id,'explicit /keep manual override remains immediately saveable');

    // Story fast path is scoped to an already-qualified parent in this exact
    // chapter and credits only overlapping Together Time, never both users'
    // individual watch counters added together.
    const partnerCreated = await auth.createEmailUser({email:'pending-partner@example.test',password:'password123',name:'Pending Partner'});
    const partnerId = (partnerCreated.user || partnerCreated).id;
    const inviteResult = await store.createInvite(userId,partnerId);
    const inviteId = inviteResult.invite.id;
    await store.respondInvite(inviteId,partnerId,true);
    const chapterCtx = await store.activeChapterForUser(userId);
    const sharedParent={sourceKey:'series:tmdb:1399:s1e1',title:'Game of Thrones',canonicalTitle:'Game of Thrones',contentType:'series',kind:'series',metadataProvider:'tmdb',metadataId:'1399',season:1,episode:1,episodeMetadataProvider:'tmdb',episodeMetadataId:'1001'};
    fake.tables.shared_memories ||= [];
    fake.tables.shared_memories.push({id:'shared-qualified-parent',chapter_id:chapterCtx.chapter.id,source_key:sharedParent.sourceKey,journey_key:'game of thrones',journey_version:1,entry:sharedParent,together_sec:120,session_count:1,created_at:clock,updated_at:clock});
    const sharedSource='series:tmdb:1399:s1e5';
    const sharedEntry={...sharedParent,sourceKey:sharedSource,season:1,episode:5,episodeMetadataId:'1005',mediaDurationSec:2700};
    const aSitting='sit_shared_partner_a';
    const bSitting='sit_shared_partner_b';
    await store.recordIntent(userId,{sittingId:aSitting,sourceKey:sharedSource,roomId:'same-room',playing:true});
    await store.recordIntent(partnerId,{sittingId:bSitting,sourceKey:sharedSource,roomId:'same-room',playing:true});
    clock += 20_000;
    r=await store.recordSittingEvidence(userId,{sittingId:aSitting,seq:1,entry:sharedEntry,watchSecCum:20,togetherSecCum:20,roomId:'same-room'});
    assert.strictEqual(r.fastPath,true,'qualified parent plus a verified same-room Story co-watch qualifies at 20 seconds');
    assert.strictEqual(fake.tables.sitting_decisions.find(x=>x.sitting_id===aSitting).destination,'SHARED','known-series co-watch remains a shared decision');
    fake.tables.scrapbook_pending_watch ||= [];
    assert.strictEqual(fake.tables.scrapbook_pending_watch.find(x=>x.sitting_id===bSitting),undefined,'unreported partner evidence is not fabricated');
    r=await store.recordSittingEvidence(partnerId,{sittingId:bSitting,seq:1,entry:sharedEntry,watchSecCum:20,togetherSecCum:20,roomId:'same-room'});
    assert.strictEqual(r.promoted,true,'partner checkpoint promotes its own member ledger without creating a second memory');
    const sharedMemory=fake.tables.shared_memories.find(x=>x.source_key===sharedSource&&x.chapter_id===chapterCtx.chapter.id);
    assert.ok(sharedMemory,'both partners land in one shared episode memory');
    assert.strictEqual(Number(sharedMemory.together_sec),20,'Story Together Time is overlap, not 20 seconds plus 20 seconds');
    fake.tables.shared_memory_members ||= [];
    assert.strictEqual(fake.tables.shared_memory_members.filter(x=>x.memory_id===sharedMemory.id).length,2,'both partners retain their individual member records');

    console.log('scrapbook-pending-promotion tests: PASS');
  } finally {
    Date.now = originalNow;
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
