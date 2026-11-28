const assert = require('node:assert/strict');
const fake = require('./fake-supabase');
const supabasePath = require.resolve('../supabase');
require.cache[supabasePath] = { id:supabasePath, filename:supabasePath, loaded:true, exports:fake };
delete require.cache[require.resolve('../auth-store')];
delete require.cache[require.resolve('../scrapbook-store')];
const store = require('../scrapbook-store');

function user(id, name) {
  return { id, name, email:`${id}@example.test`, avatar:'🦊', color:'#54a0ff', party_name:`Party ${name}`,
    party_avatar:'🐼', party_color:'#abcdef', provider:'email' };
}
function relation(id, a, b, created, active=true) {
  return { id, user1_id:a, user2_id:b, created_at:created, accepted_at:active?created:null,
    archived_at:null, ended_at:active?null:created+1 };
}
function invite(id, from, to, created) {
  return { id, from_user_id:from, to_user_id:to, status:'pending', created_at:created, responded_at:null };
}

(async()=>{
  fake.reset();
  const t=Date.now();
  fake.tables.users.push(user('user_a','A'),user('user_b','B'),user('user_c','C'),user('user_d','D'));
  fake.tables.relations.push(
    relation('rel_ab','user_a','user_b',t,true),
    relation('rel_ac','user_a','user_c',t-100,false),
    relation('rel_bd','user_b','user_d',t-200,true)
  );
  fake.tables.invites.push(
    invite('inv_ca','user_c','user_a',t-20),
    invite('inv_ad','user_a','user_d',t-10),
    invite('inv_bc','user_b','user_c',t-5)
  );

  // Build the exact legacy response from the prior helper composition, then
  // compare it with the optimized snapshot byte-for-byte at the JSON level.
  const legacyRelation=await store.getRelation('user_a','user_b');
  const legacyActive=await store.getActiveRelationRow('user_a');
  const legacyInvites=await store.listInvites('user_a');
  const legacyExpected={
    relation:await store.relationView(legacyRelation),
    activeRelation:await store.relationView(legacyActive),
    partnerActiveRelation:await store.relationView(await store.getActiveRelationRow('user_b')),
    relations:await store.listUserRelations('user_a'),
    ...legacyInvites
  };
  fake.queryLog.length=0;
  const result=await store.relationshipSnapshot('user_a','user_b');
  assert.deepEqual(result,legacyExpected,'optimized response is identical to the previous relationship endpoint response');
  assert.equal(result.relation.id,'rel_ab','exact pair relationship is returned');
  assert.equal(result.activeRelation.id,'rel_ab','own active relation remains the active story');
  assert.equal(result.partnerActiveRelation.id,'rel_ab','the partner active story is the same shared relation');
  assert.deepEqual(result.relations.map(r=>r.id),['rel_ab','rel_ac'],'all of the caller’s own relationships remain in descending order');
  assert.equal(result.pendingIncoming.length,1,'incoming pending invite is preserved');
  assert.equal(result.pendingIncoming[0].fromUser.id,'user_c','incoming inviter profile is attached');
  assert.equal(result.pendingOutgoing.length,1,'outgoing pending invite is preserved');
  assert.equal(result.pendingOutgoing[0].toUser.id,'user_d','outgoing invitee profile is attached');
  assert.equal(result.relations[0].users[1].partyName,'Party B','party identity projection is preserved');

  const counts=Object.fromEntries(['relations','invites','users'].map(table=>[table,fake.queryLog.filter(x=>x.table===table).length]));
  assert.deepEqual(counts,{relations:1,invites:1,users:1},'relationship snapshot uses exactly three DB reads, regardless of relation/invite row count');
  assert.equal(fake.queryLog.length,3,'no hidden per-row profile or duplicate relation lookups remain');

  fake.queryLog.length=0;
  const noPartner=await store.relationshipSnapshot('user_a',null);
  assert.equal(noPartner.activeRelation.id,'rel_ab','no-partner view still returns own active story');
  assert.equal(noPartner.partnerActiveRelation,null,'no partner active story is returned without partnerId');
  assert.equal(noPartner.pendingIncoming.length,1,'pending invitations remain visible outside rooms');
  assert.equal(fake.queryLog.length,3,'no-partner snapshot also uses only three reads');

  // If the pair's own relationship is ended but the requested partner has
  // an active Story with somebody else, it must still be reported as busy.
  fake.tables.relations.find(row=>row.id==='rel_ab').ended_at=t+5;
  const partnerBusy=await store.relationshipSnapshot('user_a','user_b');
  assert.equal(partnerBusy.relation.id,'rel_ab','ended pair relationship remains visible as history');
  assert.equal(partnerBusy.activeRelation,null,'ended caller relationship is not considered active');
  assert.equal(partnerBusy.partnerActiveRelation.id,'rel_bd','partner’s separate active Story is preserved');

  const empty=await store.relationshipSnapshot('user_z','');
  assert.ok(Array.isArray(empty.relations),'empty/no-story accounts receive a stable response shape');
  assert.equal(empty.activeRelation,null);
  console.log('relationship-snapshot tests: PASS (stable API shape, memberships, invite profiles, three queries per snapshot)');
})().catch(error=>{console.error(error);process.exitCode=1;});
