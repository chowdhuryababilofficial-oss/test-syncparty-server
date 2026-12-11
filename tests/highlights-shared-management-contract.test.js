'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const root=path.join(__dirname,'..');
const server=fs.readFileSync(path.join(root,'server.js'),'utf8');
const store=fs.readFileSync(path.join(root,'scrapbook-store.js'),'utf8');
const migration=fs.readFileSync(path.join(root,'scripts/scrapbook-highlights-shared-management-migration.sql'),'utf8');
for(const route of [
  '/api/scrapbook/highlights/edit','/api/scrapbook/highlights/hide','/api/scrapbook/highlights/unhide',
  '/api/scrapbook/highlights/removal-requests','/api/scrapbook/highlights/removal-request',
  '/api/scrapbook/highlights/removal-request/respond','/api/scrapbook/highlights/removal-request/cancel'
]) assert(server.includes(route),`relay exposes ${route}`);
for(const fn of ['editHighlight','hideSharedHighlight','unhideSharedHighlight','listSharedHighlightRemovalRequests',
  'requestSharedHighlightRemoval','respondSharedHighlightRemoval','cancelSharedHighlightRemoval'])
  assert(new RegExp(`async function ${fn}\\(`).test(store),`store implements ${fn}`);
assert.match(store,/highlightForMember[\s\S]*?getRelationById/,'shared access resolves the stored relationship and verifies membership');
assert.match(store,/eq\("updated_at",Number\(row\.updated_at\)\)/,'shared metadata edits use optimistic concurrency');
assert.match(store,/sp_approve_shared_highlight_removal/,'shared removal approval uses an atomic database operation');
assert.match(migration,/alter table public\.scrapbook_highlight_hidden enable row level security/i);
assert.match(migration,/alter table public\.scrapbook_highlight_removal_requests enable row level security/i);
assert.match(migration,/revoke all on table public\.scrapbook_highlight_hidden from public, anon, authenticated/i);
assert.match(migration,/grant all on table public\.scrapbook_highlight_hidden to service_role/i);
assert.match(migration,/create or replace function public\.sp_approve_shared_highlight_removal/i);
assert.match(migration,/if not found then\s+raise exception/i,'atomic approval rolls back if the shared Highlight is no longer present');
assert.match(migration,/join public\.relations r on r\.id = h\.relation_id/i,'database approval independently revalidates both relationship members');
console.log('Shared Highlight management contract tests: PASS (API routes, relationship membership, CAS editing, per-user hide, mutual removal, RLS and atomic approval migration)');
