# Collateral Studio — Development Record

**Current stage:** Stage 1 (feasibility and architecture) complete. Milestone 1 is blocked on decisions 1–3 in [ARCHITECTURE.md §10](ARCHITECTURE.md#10-decisions-i-need-from-you).

## Completed and verified

| Item | Evidence |
|---|---|
| Artifact runtime capability assessment (network, identity, db, room, sample, mcp, assets, desktop, downloads, comments) | ARCHITECTURE.md §2, from runtime contract 0.2.100 type definitions |
| Postgres schema: identity, roles, library, versions, documents, pages, elements, sharing, folders, archive, versions, comments, notifications, uploads, AI activity, knowledge, changelog, exports, reporting | `backend/supabase/migrations/0001–0004` |
| Server-side permission model with row-level security as a second layer | 36 tests in `backend/test/permissions.test.js` |
| Concurrent-edit conflict detection (property level, no silent overwrite) | Scenario 9 tests |
| MCP connector skeleton: token verification, OAuth discovery metadata, 23 tools, calls the database as the verified user | 4 end-to-end tests in `backend/test/mcp.test.js` |

Run them: `cd backend && npm install && npm test` (starts a local Postgres 16).

## Not yet done (by stage)

- **Milestone 1:** deploy to Supabase (Edge Function adapter for the connector, Google sign-in, OAuth 2.1 server), add the connector to the Claude organisation, minimal artifact shell, and latency measurements. *Not started: needs the decisions in ARCHITECTURE.md §10.*
- **Stage 2:** visual foundation. Needs the Claude Design references.
- **Stages 4–9:** editor, design system admin, AI, Notion curation UI, live collaboration UI, export engine, reporting UI, changelog UI.
- Database pieces still to add: changelog publish function, private storage bucket policies, pg_cron schedule for the archive purge, retention for `document_changes`, notification read API, folder/document search beyond title/client.

## Known limitations

See ARCHITECTURE.md §4. In short: every backend call is a connector round trip (latency to be measured); each employee connects once unless managed auth is available; co-editing is object-level, not character-level; AI uses each employee's own Claude usage; AI logging is reported by the app.

## Technical decisions

| # | Decision | Why |
|---|---|---|
| D1 | Artifact front end + custom MCP connector + Supabase Postgres | The page has no network; the built-in db cannot enforce per-document sharing |
| D2 | Authorisation from the connector OAuth token, never from page-reported identity | Only the token can be verified server-side |
| D3 | All rules live in Postgres functions, with RLS as a second layer; the connector forwards the user's token and holds no DB password | A bug in the page or connector cannot widen access |
| D4 | Unauthorised and non-existent documents return the same error | Ids cannot be probed |
| D5 | Copy-on-use from immutable resource versions | Template updates and retirement can never change existing documents |
| D6 | Pinned brand version and page size per document | Admin changes don't reflow existing documents |
| D7 | Property-level optimistic concurrency + room signals + change feed | No silent overwrites; the room never carries content |
| D8 | AI through `sample`, returning the same op format as human edits | No API keys; AI edits get the same lock and conflict checks |
| D9 | Knowledge = admin-approved Notion snapshots with source links | Notion connections are personal; the AI must cite approved sources only |
| D10 | One SVG scene-graph renderer for editor, PDF and PPTX | Export matches the editor |
| D11 | Page sizes in CSS px at 96 dpi: decks 1920×1080, proposals and one-pagers A4 (794×1123), one-pager max 1 page | Admin-editable rows in `collateral_types` |
| D12 | Owners, admins and "Can edit" sharees can duplicate; the copy belongs to whoever duplicated it, unshared and outside the original owner's folders | Product owner decision, 2 Dec 2026 |
| D13 | Uploads are private to the uploader and admins; client logos stay with their document | Brief §7 and §13 |
