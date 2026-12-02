# Collateral Studio — Development Record

**Current stage:** Stage 1 complete. The access preview is published and waits on a test with two real accounts ([ARCHITECTURE.md §9](ARCHITECTURE.md#9-what-you-need-to-do)). Stage 2 needs the Claude Design references.

## Completed and verified

| Item | Evidence |
|---|---|
| Artifact runtime capability assessment | ARCHITECTURE.md §1–2 |
| Claude-sign-in-only access design: encrypted documents, per-person keys, admin key store, platform write rules | ARCHITECTURE.md §2–3, §7 |
| Access preview app (profile chip, my collateral, shared with me, share view/comment/edit, live edits, admin company view, archive/restore/purge, install as app) | `app/access-preview.html`, published at https://claude.ai/artifact/G1BdC8f6XxZ3Y1N5NAdYBc |
| 22 browser checks with three simulated people under the same rules | `node app/test/preview.e2e.cjs` |
| Live platform rule check: team members can't read others' keys or write their documents; admins can read keys | ArtifactData checks after publishing, 2 Dec 2026 |
| Reference permission model in Postgres (v1 fallback), 40 tests | `backend/` |

## Not yet done

- Two-real-account test of the preview (needs org sharing at Contributor).
- Stage 2 visual foundation (needs Claude Design references).
- Stages 4–9: page editor with per-element merge, compact storage format, templates and brand admin, AI, Notion curation, comments and notifications, export, reporting, changelog.
- Check whether non-editor uploads (`assets` upload for Contributors) are enabled for Visibuild.
- Storage-usage meter and early warning for admins.

## Known limitations

See ARCHITECTURE.md §6: 25,000-record cap (about 5,000–6,000 documents); upload feature availability; visible metadata (existence, dates, who shares with whom); removal can't undo what was already viewed; admins are app Editors; AI uses each employee's own Claude usage.

## Technical decisions

| # | Decision | Why |
|---|---|---|
| D1 (rev. 2 Dec) | Everything in Claude: Artifact + built-in database. No external backend. | Product owner: the Claude account must be the only sign-in |
| D2 | Identity = Claude account via the `user` capability; the platform enforces per-person write areas | Verified by the platform, needs no other login |
| D3 | Per-document AES-256 keys; RSA-OAEP key per person; admin-readable key store | The built-in rules can't express per-document sharing |
| D4 | Collaborators save into their own area; the app reads only copies from people with "Can edit" | The platform guarantees who wrote each copy |
| D5 | Removing access re-keys the document | The removed person's old key opens nothing new |
| D6 | Admin = app Editor/owner | Matches the platform's own role model; supports several admins |
| D7 | Copy-on-use from immutable library versions | Template changes never alter existing documents |
| D8 | AI through `sample`, returning the same edit format as people | No API keys; same access and lock checks |
| D9 | Knowledge = admin-approved Notion snapshots with sources | Notion connections are personal |
| D10 | One renderer for editor, PDF and PPTX | Export matches the editor |
| D11 | Page sizes: decks 1920×1080, proposals and one-pagers A4, one-pager max 1 page | Admin-editable later |
| D12 | Owners, admins and "Can edit" sharees can duplicate; the copy is theirs | Product owner decision, 2 Dec 2026 |
| D13 | Uploads private to the uploader and admins; client logos stay with their document | Brief §7, §13 |
| D14 | v1 Supabase design kept as fallback | Migration path if storage limits bite |
