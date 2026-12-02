# Collateral Studio — Development Record

**Current stage:** Stage 4/5 overlap. Editor live; company library seeded with the Branded Asset Creator's pages and templates. Next: image replacement and client logo uploads, then Admin Studio (publish, version, retire library items).

## Completed and verified

| Item | Evidence |
|---|---|
| Artifact runtime capability assessment | ARCHITECTURE.md §1–2 |
| Claude-sign-in-only access design: encrypted documents, per-person keys, admin key store, platform write rules | ARCHITECTURE.md §2–3, §7 |
| Access foundation (profile chip, private documents, view/comment/edit sharing, live edits, admin company view, archive/restore/purge, install as app) | now part of `app/studio.html` |
| Stage 2 shell: opening canvas with four cards, auto-hiding dock (AI prompt, Home, My collateral, Create, Shared, Library, Account), pop-outs for each item, document view with sharing | `app/studio.html`, published at the same link (version 2) |
| AI create (Option C): describes a need, AI picks one collateral type, title and client, never invents facts; prompts logged for admins | `app/studio.html`, `ailog` rule verified live |
| 27 browser checks with three simulated people under the same rules, including dock auto-hide, pop-outs, AI create and phone/side-panel widths | `node app/test/studio.e2e.cjs` |
| Live platform rule check: team members can't read others' keys or write their documents; admins can read keys | ArtifactData checks after publishing, 2 Dec 2026 |
| Reference permission model in Postgres (v1 fallback), 40 tests | `backend/` |

| Page editor: pages panel (add, duplicate, delete, reorder by drag or arrows), canvas at fixed collateral dimensions with zoom, select/move/resize with snapping guides, inline text editing, toolbar (text, heading, rectangle, circle, Visibuild logo), properties panel (brand type styles, Karelia/Funnel Sans, approved weights, size, line height, spacing, alignment, capitals, brand colour swatches, fill, corner radius, opacity, position/size, layer order, duplicate, delete), admin element locking, undo/redo, preview, autosave | `app/studio.html`; 44 browser checks |
| Element-level merge: collaborators' copies merge per element (newest wins), so simultaneous edits to different elements are both kept | browser check "two people editing different elements at once" |
| Branded starter pages for each type (deck cover + content page, proposal cover, one-pager layout) built from the design system's type scale and colours | `starterPages()` |
| Brand fonts Karelia and Funnel Sans copied from the Branded Asset Creator design system into the app | published files `fonts/*` |

| Company library: 39 pages and 10 templates converted from the Branded Asset Creator (18 pitch deck slides, 14 proposal pages, 7 one-pagers), compared side by side with the originals; 61 images copied into the app's asset store; brand elements (logos, decorative backdrops, founders' slide) locked | `library` collection; `tools/ds-import/` |
| Library page (templates and pages by type and category, with previews); Create from template with a details step that fills [Client name] / [Project] placeholders; editor Library tab to insert pages (click or drag) | 52 browser checks |
| Renderer: images (crop, fit, filters, opacity), outlined/dashed shapes, gradients, italic text, exact design-system colours | `elNode()` |
| Home: AI prompt under the cards at full width (replaces Continue); removed from the bottom menu. Editor runs edge to edge | product owner comments |

## Not yet done

- Two-real-account test (needs org sharing at Contributor).
- Stage 2 remainder: Admin Studio shell, Library browsing layout, editor layout (left pages panel, canvas, right properties panel), notifications.
- Brand: Visibuild logo, colours and fonts are placeholders until you provide them.
- Stage 4 remainder: replace images and upload client logos (depends on checking non-editor uploads), multi-select, collaborator presence markers, automatic page numbers (library footers carry the sequence number as text).
- Stages 5–9: templates and brand admin (seed from Branded Asset Creator components), AI editing, Notion curation, comments and notifications, PDF/PPTX export, reporting, changelog.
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
| D15 (rev.) | Navigation is a product-style frame: a light grey top bar (logo, search/ask AI, + New, dark mode, profile) and left sidebar (Home, My collateral, Shared, Library, collateral types, recent documents, admin section) around a white panel. The sidebar hides in the editor and becomes a drawer on phones. Replaces the floating bottom menu | Product owner reference (Visibuild product UI) |
| D16 (rev.) | Dock items open full pages (My collateral, Shared, Library, Create; Account and the admin company view from the profile chip), with thumbnail/list views, search and type tabs; only Ask/search and Share stay as pop-outs. Account is not in the dock. | Product owner direction: easier to browse everything |
| D19 | One renderer (`pageNode`) draws the editor canvas, page thumbnails, document cards and preview; export will use it too | Editor and output can't drift |
| D20 | Type styles follow the design system scale (slides at 1920 wide, A4 at 794); Karelia only in Regular; Funnel Sans Regular/Medium only | Brand protection |
| D21 | Library pages are converted from the design system's own rendered components, not redrawn; anything with no editable equivalent becomes a locked background image | Fidelity to approved designs |
| D22 | Documents copy library pages (new ids, placeholders filled) and record the source key and version | Library updates never change existing documents |
| D23 | Dark mode toggle in the top bar; choice remembered per browser, defaults to the system setting | Product owner request |
| D18 | Logo: supplied Electric Green icon, 36px, on the white canvas with no tile | Product owner request (brand guide prefers Blue Charcoal on light grounds) |
| D17 | The four opening cards are Pitch deck, Proposal, One-pager (each opens Create with that type) and My collateral | The brief's creation-first home, kept minimal |
