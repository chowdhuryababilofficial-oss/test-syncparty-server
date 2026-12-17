'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const migration=fs.readFileSync(path.join(root,'scripts/scrapbook-highlights-logical-operations-migration.sql'),'utf8');
const schema=fs.readFileSync(path.join(root,'supabase-schema.sql'),'utf8');
const validator=fs.readFileSync(path.join(root,'scripts/scrapbook-highlights-logical-operations-validate.sql'),'utf8');
for(const sql of [migration,schema]){
  assert.match(sql,/create or replace function public\.sp_edit_shared_highlight_logical/i,'logical edit RPC is defined');
  assert.match(sql,/create or replace function public\.sp_request_shared_highlight_removal_logical/i,'logical removal request RPC is defined');
  assert.match(sql,/create or replace function public\.sp_approve_shared_highlight_removal/i,'logical approval RPC is defined');
  assert.match(sql,/request_id\s*=\s*v_request_id/i,'RPCs identify the logical request group');
  assert.match(sql,/relation_id\s*=\s*v_relation_id/i,'RPCs isolate a relationship');
  assert.match(sql,/security invoker/i,'RPCs execute with caller privileges');
  assert.match(sql,/revoke all on function public\.sp_edit_shared_highlight_logical/i,'edit RPC is not publicly executable');
  assert.match(sql,/grant execute on function public\.sp_edit_shared_highlight_logical\([^)]+\) to service_role/i,'only relay service role receives execute');
  assert.match(sql,/revoke all on function public\.sp_request_shared_highlight_removal_logical/i,'request RPC is not publicly executable');
  assert.match(sql,/grant execute on function public\.sp_request_shared_highlight_removal_logical\(text,text,bigint\) to service_role/i,'only relay service role receives request execute');
  assert.match(sql,/revoke all on function public\.sp_approve_shared_highlight_removal/i,'approval RPC is not publicly executable');
  assert.match(sql,/grant execute on function public\.sp_approve_shared_highlight_removal\(text,text\) to service_role/i,'only relay service role receives approval execute');
}
assert.match(migration,/updated_at is distinct from p_expected_updated_at/i,'CAS prevents stale or divergent mirrors from being overwritten');
assert.match(migration,/for update/i,'the logical group is locked in the database transaction');
assert.match(migration,/deleted_at = v_now, updated_at = v_now/i,'approval soft-deletes the entire group');
assert.match(migration,/order by h\.id\s+for update/i,'all logical Highlight rows are locked in deterministic ID order');
assert.match(migration,/order by rr\.highlight_id\s+for update of rr/i,'removal requests are locked after Highlight rows in deterministic order');
assert.match(migration,/scrapbook_highlights_shared_logical_idx/i,'logical-group lookup index is installed');
assert.match(migration,/scrapbook_highlight_removal_requester_idx/i,'requester inbox/FK index is installed');
assert.doesNotMatch(migration,/\bdelete\s+from\s+public\.scrapbook_highlights/i,'legacy rows are not physically deleted');
for (const fn of ['sp_edit_shared_highlight_logical','sp_request_shared_highlight_removal_logical','sp_approve_shared_highlight_removal']) {
  assert.match(validator,new RegExp(fn),`${fn} is checked by the post-migration validator`);
}
assert.match(validator,/NOT p\.prosecdef/i,'validator confirms SECURITY INVOKER functions');
assert.match(validator,/has_function_privilege\('anon'/i,'validator confirms anon cannot execute');
assert.match(validator,/has_function_privilege\('authenticated'/i,'validator confirms authenticated cannot execute');
assert.match(validator,/has_function_privilege\('service_role'/i,'validator confirms service_role can execute');
console.log('Highlights logical migration contract tests: PASS');
