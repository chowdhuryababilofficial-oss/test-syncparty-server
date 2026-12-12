# SyncParty relay

The relay carries room membership, synchronized playback events, chat, typing, reactions, navigation, and the canonical room destination URL. The WebSocket implementation remains unchanged by the persistent Scrapbook migration.

## Persistent account + Scrapbook storage

Version 0.7.1 stores SyncParty accounts, password metadata, session tokens, Google identity mappings, Shared Scrapbook relationships, invitations, and Scrapbook entries in Supabase Postgres instead of the previous local JSON stores. The extension API paths and JSON responses remain unchanged.

### Setup

1. Create a Supabase project.
2. Run `supabase-schema.sql` once in the Supabase SQL Editor.
3. Add the environment variables below to Render.
4. Deploy this server.

### Render environment variables

Required:

- `SUPABASE_URL` — your Supabase project URL.
- `SUPABASE_SERVICE_ROLE_KEY` — your server-only Supabase service-role/secret key.

Required for existing Google Sign-In:

- `GOOGLE_CLIENT_ID`
- `GOOGLE_CLIENT_SECRET`

The Supabase service-role/secret key must never be placed in the Chrome extension or any other browser client.

### Local development

Set the same Supabase environment variables locally, then run `npm install` and `npm start`.

The previous file-backed store is no longer used. This package does not automatically import an old JSON database; migrate legacy data separately before deleting the old file if you still have it.

### Scrapbook metadata intelligence

The Scrapbook uses a conservative local classifier first, then optionally asks the SyncParty server to resolve plausible movie/series/anime identities through TMDB. Store the TMDB API v4 bearer token only on Render as `TMDB_API_TOKEN`; never put it in the extension. The resolver is cached in server memory and falls back safely if TMDB is unavailable.

The TMDB developer API is free for non-commercial use with required attribution; commercial use requires contacting TMDB for licensing. The application attribution is shown in the Scrapbook Account/Credits area.


### Highlights consent and shared management

Message inclusion and remembered room-start approval are independent relay
preferences. A room-wide unanimous vote approves only that capture; the relay
persists a future room-start preference only for participants who already had it
or explicitly checked the optional remember choice. The room-start consent protocol
is versioned: clients from older extension builds cannot positively approve a new
room-start round, so all room members must update SyncParty before starting a live
Highlight together. This prevents legacy auto-saved preferences from being treated
as explicit long-term opt-ins. Shared Highlight metadata
may be edited by either member of its relationship. Per-member hiding and mutual
removal requests use the additive shared-management migration described below.

### Legacy Highlight retry recovery

The extension repairs old queued capture ranges locally before retrying their
existing idempotent save request. The relay keeps the same strict proof/range
validation. For a previously-attempted retry only, if the original request row
is absent or soft-deleted, the relay performs one indexed lookup for the old
`hl_share_*` twin and returns it when it belongs to the same owner and active
relationship. This path is read-only and avoids duplicate shared rows; fresh
Highlight saves do not perform this additional lookup. No schema migration is
required for this recovery.

### Shared Highlights ownership

Shared Highlight records retain their original creator for provenance, but shared
metadata edits are authorized for either member of the recorded relationship.
Each member may hide a shared card from their own Story. Removing the shared record
requires a request from one member and approval by the other; approval and soft
delete are committed atomically by `sp_approve_shared_highlight_removal`. Personal
Highlight deletion remains owner-only. Apply
`scripts/scrapbook-highlights-shared-management-migration.sql` before enabling these
server routes in a deployment.
