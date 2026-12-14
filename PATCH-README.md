# SyncParty — Highlights Consent Relay Patch

Based on the uploaded Node relay source (version 0.7.3).

## Merge

Extract this ZIP into the root of the existing relay project, preserving the project-relative paths. This is a merge-only patch, not a complete server replacement. Do not copy `PATCH-README.md` into the relay; it is explanatory.

## Fixes

- The relay strictly validates both the room-join consent protocol version and the version on an affirmative vote. Missing, non-finite, or old versions fail closed; absent values cannot slip through a `NaN < 2` comparison.
- The room coordinator records a participant's `remember` choice only on their first affirmative vote. Replaying a duplicate yes packet cannot upgrade a one-time approval into a remembered approval.
- Existing unanimous approval, membership snapshot, signed proof, idempotency, timeout, active-capture lock and initiator-only finish rules remain in place.

The extension patch must be applied with this patch: it supplies the V2 join and vote fields and uses the V2 remembered-preference key.

## Relay tests passed

- `tests/highlight-consent.test.js`
- `tests/highlight-preferences-contract.test.js` (run with `SYNCPARTY_EXTENSION_DIR=/path/to/your/extension`)
- `tests/room-guard.test.js`
- `tests/highlights-shared-fallback.test.js`
- `tests/highlight-playback-range.test.js`
- `tests/highlights-legacy-range.test.js`
- `tests/highlights-legacy-share-idempotency.test.js`
- `tests/relationship-snapshot.test.js`

`tests/highlights-store.test.js` fails against the untouched uploaded baseline with the same existing missing-proof rejection assertion; it is unrelated to the consent patch.

## Deployment

No package version bump is included. No Render deployment, Supabase schema change, database query or migration is part of this patch. Do not deploy without separate explicit authorization.
