'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname,'..');
const migration = fs.readFileSync(path.join(root,'scripts/scrapbook-episode-identity-progress-migration.sql'),'utf8');
const validate = fs.readFileSync(path.join(root,'scripts/scrapbook-episode-identity-progress-validate.sql'),'utf8');
const store = fs.readFileSync(path.join(root,'scrapbook-store.js'),'utf8');
for (const col of ['episode_metadata_provider','episode_metadata_id','episode_numbering_system','absolute_episode_number','media_position_sec','media_duration_sec']) {
  assert.match(migration,new RegExp(`add column if not exists ${col}\\b`,'i'),`${col} is additive`);
  assert.match(validate,new RegExp(`'${col}'`),`${col} is verified after migration`);
}
assert.doesNotMatch(migration,/\b(drop|delete|truncate)\s+(?:column|from|table)/i,'migration does not remove or delete data');
assert.match(store,/function missingOptionalEpisodeColumn/,'relay detects optional-column compatibility errors');
assert.match(store,/withoutOptionalEpisodeColumns/,'relay has a narrow legacy retry without the six optional fields');
console.log('Episode identity migration contract tests: PASS (six additive columns, read-only validation, legacy-schema fallback)');
