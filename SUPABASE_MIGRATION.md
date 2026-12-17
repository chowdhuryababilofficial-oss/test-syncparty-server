# Supabase migration for an existing SyncParty deployment

You do **not** need a new Supabase project for Scrapbook 2.1.

Keep the existing Supabase project, existing users, sessions, relations, invitations, and Scrapbook rows.

## One-time database step

In the **existing** Supabase project, run only the Scrapbook migration section in `supabase-schema.sql` (the `ALTER TABLE public.scrapbook_entries ...` statements near the end of the file).

That migration:

- allows `anime` as a Scrapbook type
- adds `content_type`
- adds `canonical_title`
- adds `artwork`
- backfills the new fields from the existing records
- does not recreate or delete the database

Do **not** rerun the whole schema against an existing production database.

## Render

After the one-time SQL migration, deploy/replace the server files on Render.

Keep the existing environment variables, including:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- existing Google OAuth variables

No new Supabase project or separate database is required.

The server continues using the existing `/api/auth/*` and `/api/scrapbook/*` endpoints.


### Shared Highlight management (base migration already applied)

The base migration `scripts/scrapbook-highlights-shared-management-migration.sql`
was recorded in the production migration history as
`syncparty_highlights_shared_management_release_a` on 11 December 2026. It
created the per-member hide and removal-request tables. Do not reapply that
base migration to production.

The separate Phase 2 migration
`scripts/scrapbook-highlights-logical-operations-migration.sql` adds/replaces
the logical-group edit, removal-request and approval RPCs, plus two indexes.
This follow-up migration is not yet applied to production. Keep all tables
service-role-only with RLS enabled; do not grant direct client table access.

## Episode identity and media-position columns (Phase 2; migration prepared)

The relay expects six optional fields on `public.scrapbook_entries`:

- `episode_metadata_provider` (`text NOT NULL DEFAULT ''`)
- `episode_metadata_id` (`text NOT NULL DEFAULT ''`)
- `episode_numbering_system` (`text NOT NULL DEFAULT ''`)
- `absolute_episode_number` (`integer NULL`)
- `media_position_sec` (`bigint NULL`)
- `media_duration_sec` (`bigint NULL`)

The migration in `scripts/scrapbook-episode-identity-progress-migration.sql`
adds these fields only. It does not backfill or rewrite historical rows. The
relay already has a narrow compatibility fallback that strips only these six
fields when a specific missing-column error is returned.

Production inspection on **17 December 2026** confirmed all six columns are
absent and the corresponding migration is not recorded in migration history.
The current database is Supabase PostgreSQL 17.6.1 on the **Free** plan. Supabase
documentation states that automated daily backups are for Pro, Team and
Enterprise projects; Free projects should maintain manual off-site exports.
Therefore **do not apply this migration until a restorable manual backup has
been created and verified**.

Recommended Windows backup (run locally; do not send or paste the database
password/connection string into chat):

```powershell
# Set this in the local PowerShell session from Supabase Dashboard > Connect.
# Use a session-pooler connection string and keep the password private.
$env:SUPABASE_DB_URL = "<your private connection string>"

supabase db dump --db-url "$env:SUPABASE_DB_URL" -f roles.sql --role-only
supabase db dump --db-url "$env:SUPABASE_DB_URL" -f schema.sql
supabase db dump --db-url "$env:SUPABASE_DB_URL" -f data.sql --use-copy --data-only -x "storage.buckets_vectors" -x "storage.vector_indexes"

Get-FileHash roles.sql, schema.sql, data.sql -Algorithm SHA256
```

The Supabase CLI dump runs `pg_dump` in a Docker container and excludes
Supabase-managed schemas. Keep all three files in durable storage outside the
repository. The SQL dump does not include Storage objects; export any Storage
objects separately if the project uses them. After the files exist, verify that
they are non-empty and retain their SHA-256 hashes. A test restore to an
isolated database is the strongest verification before production DDL.

After backup verification:

1. Confirm project `WatchDuet` (`lgphstzbfhtsukharfdy`) is the intended target.
2. Re-check that the base Highlight tables exist and the three logical RPCs are
   still absent. Apply `scripts/scrapbook-highlights-logical-operations-migration.sql`
   first so the current relay's logical Highlight operations are available.
3. Run `scripts/scrapbook-highlights-logical-operations-validate.sql`; confirm
   all three functions are `SECURITY INVOKER`, executable by `service_role`, and
   not executable by `anon` or `authenticated`.
4. Re-check that all six episode columns remain absent. Apply
   `scripts/scrapbook-episode-identity-progress-migration.sql` separately.
5. Run `scripts/scrapbook-episode-identity-progress-validate.sql`; it verifies
   all six column names, types and nullability.
6. Only then deploy a relay build that uses the new schema/RPCs. Deployment
   requires a separate authorization and post-deploy health verification.

Do not run `scrapbook-episode-identity-progress-rollback.sql` as part of a
normal deployment. It drops the six columns and would discard newly captured
episode metadata after the new relay begins writing it.

## Legacy shared Highlight logical operations (Phase 2; migration prepared)

Production inspection on **17 December 2026** confirmed:

- `scrapbook_highlights`, `scrapbook_highlight_hidden`, and
  `scrapbook_highlight_removal_requests` already exist with RLS enabled.
- The base shared-management migration is recorded as
  `syncparty_highlights_shared_management_release_a`.
- There are three active legacy logical Highlight groups with two physical
  member rows each. No rows were changed during this inspection.
- Only the legacy `sp_approve_shared_highlight_removal(text,text)` function is
  present. It soft-deletes only the selected physical row.
- The relay source expects three logical-group RPCs; the edit and request RPCs
  are not present in production.

`scripts/scrapbook-highlights-logical-operations-migration.sql` adds/replaces
three `SECURITY INVOKER` functions, restricted to `service_role`, and two small
indexes: one for active logical-group lookup `(relation_id, request_id)` and
one for requester inbox/FK lookups `(requester_id, updated_at)`. Approval locks
all Highlight mirrors first in deterministic ID order and then request rows in
the same order, before changing statuses and soft-deleting every active mirror
in one transaction. The migration does not rewrite, merge, physically delete,
or backfill existing Highlight rows.

Apply this migration only after the manual backup above is verified and after
confirming the two required tables still exist. Run
`scripts/scrapbook-highlights-logical-operations-validate.sql` immediately
afterwards. The validator checks all three function signatures, invoker
security, and grants: no `anon`/`authenticated` execute; `service_role` can
execute. No direct client table grants are added.

## Render deployment boundary

The relay source patch also corrects `/` and `/health` to report the package
version dynamically instead of hardcoding `0.7.1`. This source change is not
deployed by the migration. Render deployment requires its own explicit
approval after workspace confirmation and after the database migrations have
been verified.

