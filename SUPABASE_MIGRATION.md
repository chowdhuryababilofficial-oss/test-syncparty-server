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


### Shared Highlight management (new additive migration)

For the shared Our Story Highlight ownership workflow, apply
`scripts/scrapbook-highlights-shared-management-migration.sql` after the existing
Highlights table migration. It adds per-member hide state, partner removal
requests, and an atomic approval function. It does not rewrite existing
Highlight rows or captured message/playback data. Keep the tables service-role
only with RLS enabled; do not grant direct client access. The migration has not
been applied to production by this source change.

## Episode identity and media-position columns (additive; NOT applied)

The relay source now writes six optional episode/progress fields when the
schema supports them. Until this migration is applied, the relay detects the
specific missing-column error and retries the legacy write without those six
fields. Existing source keys and older Scrapbook columns remain the fallback;
this compatibility path was retained intentionally.

Production was checked read-only on 16 December 2026: all six columns were
absent from `public.scrapbook_entries`, and no corresponding migration appears
in the project's migration history. **No production migration or data change
was performed, and no backup was created by this work.**

Before applying `scripts/scrapbook-episode-identity-progress-migration.sql`:

1. Take and verify a current Supabase backup/snapshot using the project's
   supported backup process. Do not proceed without a restorable backup.
2. Confirm the target project and that the six columns are still absent.
3. Review the SQL; it adds only six columns using `ADD COLUMN IF NOT EXISTS`.
   It does not backfill, rewrite, delete, or drop historical rows/columns.
4. Apply the SQL once in the intended database maintenance window.
5. Run `scripts/scrapbook-episode-identity-progress-validate.sql` and confirm
   all six columns exist with their expected types/defaults.
6. Only after validation, deploy the relay build that writes these fields.
   The relay remains backward-compatible during the rollout, so deploying it
   before the migration is also safe, but the added metadata will not persist
   until the columns exist.

The migration has **not** been applied by this patch. Its companion
`scripts/scrapbook-episode-identity-progress-rollback.sql` drops columns and is
therefore destructive; do not run it as part of normal rollout or as a test.

## Legacy shared Highlight logical operations (additive; NOT applied)

Production currently contains legacy shared Highlights represented by two
physical member rows with the same `request_id` and `relation_id`. The relay
patch treats those rows as one logical Highlight for edits, hide/unhide, and
mutual removal. Apply `scripts/scrapbook-highlights-logical-operations-migration.sql`
only after taking a backup and reviewing the production migration state. It
adds/replaces three service-role-only, `SECURITY INVOKER` RPCs (logical edit,
removal-request creation, and approval); it does not merge, delete, or rewrite any
existing Highlight row. All three RPCs validate relationship
membership and operate transactionally across the full logical group.

This logical-operations migration has **not** been applied to production.
