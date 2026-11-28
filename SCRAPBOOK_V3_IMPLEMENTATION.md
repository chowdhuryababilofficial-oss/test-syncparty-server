# SyncParty Scrapbook V3 — Implementation Notes

## What changed

This release adds durable, server-controlled qualification before automatic viewing history becomes visible.

- A new `scrapbook_pending_watch` table stores invisible per-sitting checkpoints. It is not returned by Scrapbook list APIs and is restricted to the relay's `service_role` access.
- The extension sends monotonic cumulative evidence to `POST /api/scrapbook/sittings/pending` through a separate, account-scoped retry queue. Pending evidence cannot be confused with the existing visible-save queue.
- The relay aggregates evidence across separate sittings for up to 30 days, deduplicates overlapping tabs, validates the sitting's owner and source key, decides PERSONAL vs SHARED using the existing V2 decision logic, and promotes qualifying evidence into the existing V2 memory/ledger.
- The existing `sitting_ledger` structure and its target requirement are preserved. The migration only adds the pending table and extends the existing ledger RPC to accept optional original interval boundaries during promotion.
- `/keep` remains an immediate manual save. Highlight capture and its room-consent flow are not changed by the automatic watch-time thresholds.

## Automatic qualification policy

| Case | Required engaged playback |
|---|---:|
| Movie with verified runtime | 10% of runtime, clamped to 6–10 minutes |
| Movie with unknown runtime | 8 minutes |
| New series/anime episode with verified runtime | 10% of runtime, clamped to 3–6 minutes |
| New series/anime episode with unknown runtime | 4 minutes |
| Any media shorter than 5 minutes | 60% of runtime, minimum 45 seconds |
| New episode of an already-qualified series | **20 seconds** |

The 20-second exception is only available when:

1. The series parent has a verified TMDB identity.
2. The episode has a stable episode ID or reliable season/episode or absolute-episode coordinates.
3. A different episode of that same parent is already present in the user's current personal Scrapbook generation, or in the current Story chapter for a shared save.
4. The new episode itself accumulates 20 seconds of engaged playback. For SHARED, these must be overlapping Together Time seconds, not the sum of both users' solo watch time.

The exception is not triggered by an unverified title match, a different series, or the same episode again.

## Time accounting

- Count real wall-clock seconds while the video is genuinely playing.
- Pauses, buffering, seeking, and seek jumps add no time.
- Normal 2x playback counts one engaged second per real second; it is not multiplied by playback rate.
- Playback above 2x is not credited. A current-time continuity check is used to catch silent jumps.
- Completion status requires a real `ended` event; seeking to 90% is not itself completion.

## Personal vs Our Story

V2's immutable one-destination-per-sitting model is retained.

- PERSONAL qualification aggregates the user's own active playback.
- SHARED qualification uses only overlapping Together Time in the same co-sitting and Story chapter. It never adds two partners' individual watch time together.
- Existing server-side multi-tab clustering and duplicate-session protection remain in use.
- A pending sitting that was personal is not silently re-paired with a different partner days later.

## Expiry and removal

Unpromoted evidence expires after 30 days without a newer checkpoint. Removing a journey prevents its pending evidence from recreating it. Promoted rows are retained as idempotency/audit records; a future retention cleanup can compact those rows once a safe retry-retention period is selected.

## Compatibility

Older extension builds do not send pending evidence. The relay has a compatibility gate for those clients: a direct automatic save must report the relevant cumulative seconds and the relay must have observed the sitting for the policy threshold. The server-side fallback understands the same verified-series rule, but older extension builds will still wait for their own older client-side trigger before making that request. A direct save is rejected while an unpromoted pending row exists. Explicit `/keep` remains the manual override.

## Deployment order

1. Back up the Supabase database.
2. Apply `scripts/scrapbook-pending-watch-migration.sql` to the target Supabase project. Do not deploy the new relay before the migration exists.
3. Deploy relay version `0.7.2`.
4. Publish extension version `0.9.22`.
5. Test using two separate accounts in the same active Story chapter before relying on it in production.

The migration is additive and uses `IF NOT EXISTS` for the new table/indexes. It replaces `sp_scrapbook_save_ledger` with the same signature and adds optional interval replay behavior. It has **not** been applied to any live database by this work.

## Verification performed

Passed:

- `relay/tests/scrapbook-pending-watch.test.js`
- `relay/tests/scrapbook-pending-promotion.test.js`
- `extension/tests/scrapbook-watch-time.test.js`
- `extension/tests/scrapbook-background.test.js` (30 passed, 0 failed)
- `relay/tests/highlight-consent.test.js`
- `relay/tests/room-auth.test.js`
- `node --check` on all changed JavaScript files
- JSON parsing of extension manifest and relay package metadata
- Confirmed the `sp_scrapbook_save_ledger` function body in the schema and standalone migration are identical

Not verified here:

- No live Supabase migration or query was run.
- No relay deployment was performed.
- No real Chrome/streaming-site two-account browser session was run.
- The existing HTTP-level V2 test requires the relay's `ws` dependency; dependencies were not installed in this environment, so this integration layer remains unverified.

## Scope limitation

The durable 30-day pending ledger and 20-second qualified-series path apply to signed-in V2 users, where the relay can enforce identity, deduplication, and Story pairing. Signed-out/device-only mode still uses its existing local threshold path; it does not yet have the same cross-day pending evidence store or 20-second known-series exception.
