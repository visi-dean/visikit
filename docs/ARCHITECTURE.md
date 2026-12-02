# Visibuild Collateral Studio — Stage 1: Feasibility and Architecture

Status: **Stage 1 complete, waiting on your decisions** (see §10). Date: 2 December 2026.

## 1. Verdict

The installable Claude Artifact **can** be the whole user-facing application: the editor, both workspaces, AI and the desktop app. It **cannot** be the whole system. Two hard limits in the Artifact runtime rule out building on Claude alone:

1. **An Artifact page has no general network access.** It cannot call Supabase, a REST API or any other URL directly. Its only routes out are the runtime's own capabilities. The most important of these is `mcp`, which calls the viewer's connected **connectors** using the viewer's own credentials.
2. **The built-in Artifact database cannot enforce per-document sharing.** Its access rules depend only on the viewer's share level on the *whole artifact* (view, contributor, editor, owner) and on private per-user folders. There is no rule of the form "Bob may read document X because Alice shared it". Any shared area is readable by every employee. "Private unless shared, admin sees everything" cannot be enforced there.

**Recommended architecture:** the Artifact is the front end. A small **custom MCP connector** of our own, deployed once for the whole organisation, is the only way in to a **Postgres database** that enforces every permission server-side. Identity comes from OAuth sign-in on the connector (Google Workspace / SSO), not from anything the page reports.

I built and tested the core of this. 40 automated tests run against a real Postgres 16 and pass, covering the permission model and the connector's token handling. See §9.

## 2. What I checked, and what it means

All runtime facts come from the platform's own type definitions for Artifact runtime contract 0.2.100 (the authoritative API reference served to Claude). They are not assumptions.

| Question in the brief | Finding | Consequence |
|---|---|---|
| Can the page call our own backend? | No. "The page cannot fetch images from URLs (its network is blocked)." Scripts may load only from approved CDNs. | All backend traffic goes through an **MCP connector** (`mcp` capability). |
| Does the Artifact expose a trustworthy user identity? | Yes, to the page: the `user` capability gives an organisation-scoped opaque id, plus name and email if requested. But it is a value *inside the page*, and our server cannot verify it. | Used for display and presence only. **Authorisation uses the connector's OAuth token**, which the server verifies cryptographically. |
| Can Claude's org-level access identify the user to a backend? | Indirectly. Connector calls carry the viewer's own credentials, and the page never sees the token. | Employees sign in to the connector once with company SSO. Enterprise "managed authorisation" (beta) may remove even that step. |
| Built-in `db` for documents? | Real-time and persistent, but rules depend only on the artifact share level and `{self}` paths. No per-document ACL. Writing into another user's area is rejected, so there is no "inbox" pattern either. | **Not used** for documents, sharing or comments. |
| Built-in `comments`? | Comments apply to the whole artifact and are rendered by the shell. | Would leak between documents. Comments live in our database. |
| Real-time collaboration? | `room` gives live presence and broadcast between people with the page open, but room names are not secret and messages are not stored. | Room carries **signals only** ("revision 42 is available", who is on which element), keyed by an unguessable per-document token. Content always comes from the server through access-checked calls. |
| AI access? | `sample` calls Claude **as the viewer, on their own plan**. No API key, no separate bill. Supports page-defined tools, images and structured JSON. Limits: 256 KiB prompt, "a handful" of tool rounds, consent prompt on first use. | Native Claude for all AI. **No API keys anywhere.** |
| Notion? | Through `mcp`, using **the viewer's own** Notion connection. | The administrator's connection is not available to employees. Knowledge is **curated by the admin into approved snapshots** stored centrally (§6). |
| File uploads? | `mcp` file arguments carry up to 16 MiB per call (other inputs are capped at 1 MiB). The Artifact `assets` store serves files to every member and is meant for shared files. | Private uploads go to **private object storage via the connector**. Approved brand assets go in the Artifact `assets` store (fast, admin-managed). |
| Install as desktop app? | `desktop` capability: "Install as app" from the Claude desktop app, with its own window and icon. Republishing updates everyone, with no reinstall. | Supported. Your org must allow desktop apps. |
| Export? | `downloads` capability saves generated files (viewer confirms). PDF/PPTX libraries load from approved CDNs. | Client-side export from the same scene graph the editor renders (§7). |

## 3. How it works

```mermaid
flowchart LR
  subgraph Claude["Claude Enterprise (desktop app or claude.ai)"]
    A["Collateral Studio Artifact<br/>(installed as desktop app)<br/>Editor · Workspace · Admin Studio"]
    S["sample → Claude<br/>(employee's own plan)"]
    R["room → live presence<br/>and change signals"]
    AS["assets → approved brand<br/>images and fonts"]
    N["Notion connector<br/>(admin's own login)"]
  end
  subgraph Ours["Visibuild-owned backend (Supabase, Sydney)"]
    M["Collateral MCP connector<br/>(Edge Function)"]
    AU["Supabase Auth<br/>OAuth 2.1 server<br/>Google Workspace SSO"]
    DB[("Postgres<br/>all permission rules")]
    ST[("Private storage<br/>uploads, source files")]
  end
  A -- "mcp: tool calls with<br/>employee's OAuth token" --> M
  M -- "verify token" --> AU
  M -- "call as that user" --> DB
  M --> ST
  A --> S
  A --> R
  A --> AS
  A -- "admin curation only" --> N
```

### A typical edit, end to end
1. Alice opens a document. The page calls `get_document` through the connector. Claude attaches Alice's OAuth token, the connector verifies it, and Postgres checks that Alice may view the document. Content is returned.
2. Alice types. The page updates instantly (local-first) and, after a short pause, sends a batch `apply_document_ops` with the revision it last saw.
3. Postgres applies the batch atomically. It rejects anything locked by the brand system or changed by someone else since Alice's revision, and returns those rejections. Nothing is overwritten silently.
4. The page emits "revision N" in the document's room. Bob's page fetches `get_document_changes` (access-checked again) and applies them. Expected delay is about 1–2 s, to be measured in Milestone 1.

### Why the database, not the server code, holds the rules
Every read and write is a Postgres function that checks access first. Row-level security sits behind them as a second layer. In production the connector forwards the employee's own token, so it holds **no database password at all**. A bug in the connector or the page cannot widen anyone's access.

## 4. Limitations of the Artifact deployment model

These cannot be avoided. Each has a mitigation.

1. **Every backend call goes through a connector round trip.** Latency is probably a few hundred ms to over 1 s per call, and requests are capped at 1 MiB (16 MiB for files). *Mitigation:* a local-first editor with batched autosave, a cached document state, and images shrunk before upload. **This is the main risk to measure in Milestone 1.**
2. **One-time "Connect" per employee.** Each person signs in to the connector once with company SSO, unless Enterprise managed authorisation (beta) is enabled. *Mitigation:* the app detects the missing connection and shows a one-click connect screen.
3. **Real-time editing works at the object level, not the character level.** Two people can edit different elements, or different properties of the same element, at the same time. If both type in *the same text box*, the second save is rejected with a visible conflict, never lost. Presence marks a text box as "Alice is editing" to prevent that collision. This is how Google Slides and Canva behave. True character-level merging (Google Docs style) would need a CRDT layer and can be added later if needed.
4. **AI runs on each employee's own Claude usage.** The first AI action in the app asks the employee to allow it. Multi-step AI tasks take roughly 30–90 s, and quick edits 1–3 s. No API cost to Visibuild, but heavy users can hit their own usage limits.
5. **AI activity logging is reported by the app.** The page records prompts and outcomes. An employee who calls the connector directly from an ordinary Claude chat would bypass that log, but never the permissions.
6. **Notion connections are personal.** Employees never query Notion directly. The admin curates approved snapshots (§6).
7. **Backend images can't be linked by URL** (no network). Private images are fetched through the connector and cached in the page. Brand assets in the Artifact asset store load directly.
8. **Artifact roles and app roles are separate.** The app's administrators are stored in Postgres. Uploading brand assets to the Artifact store also needs the **Editor** role on the artifact, and Editors can republish the app's code. Only real administrators should be Editors.
9. **The Artifact has a single owning account** (yours, as administrator). Plan a transfer if that account ever changes.

## 5. External services and cost

| Service | Purpose | Cost (approx., to confirm) |
|---|---|---|
| **Supabase** (Pro plan, Sydney region) | Postgres, Auth (OAuth 2.1 server, Google sign-in), private storage, Edge Function hosting the connector, scheduled archive purge | ~US$25/month per project, plus usage. A small team stays near the base price. |
| Google Workspace (existing) | Employee sign-in for the connector | none |
| Claude Enterprise (existing) | Artifact hosting, desktop app, AI via `sample`, room, assets | none extra. AI uses each employee's existing plan. |
| Notion (existing) | Source of company knowledge, read by the admin | none |

No Anthropic API key, no Notion integration secret, and no credentials in client code. Supabase's OAuth 2.1 server for MCP is in **public beta** (free during beta). If that is a concern, Cloudflare Workers' OAuth provider in front of the same database is a drop-in alternative.

## 6. Key subsystem designs

**Company knowledge and Notion.** In Admin Studio, the admin searches and opens Notion pages through *their own* Notion connector, assigns a category (quotes, statistics, case studies, …) and approves them. The connector stores an approved snapshot, split into searchable passages. AI retrieval (`search_knowledge`) only ever returns approved passages, each with its Notion source link. "Refresh" re-fetches and replaces a snapshot. Optional later: a nightly server-side sync with a Notion integration token kept in the Supabase vault.

**AI.** The page builds context (the selected element or page, the brand tokens, retrieved knowledge with sources) and asks Claude through `sample` for a **structured list of edit operations**, using the same op format as the database. The same op format is used for human and AI edits, so AI changes pass the same brand-lock and conflict checks. Small text edits apply at once. Layout and multi-page changes show a preview first. Every AI change saves a labelled version first (tested) and can be undone. Source order: brand and approved knowledge, then the user's own input, then web research only on explicit request. The prompt contract requires "not found" rather than invented quotes or statistics, and inserted facts keep their source reference.

**Templates and versioning.** Published resource versions are immutable (enforced even against the admin, tested). Documents *copy* content out of a version and record its id. New documents get the latest version. Existing documents never change. Retired resources disappear from the library but remain intact inside documents (tested).

**Files.** Private source uploads (PDF, DOCX, PPTX, XLSX, images, text) go to private storage through the connector, with text extracted in the page for the AI. Each upload is logged with uploader, prompt and resulting document. Only the uploader and admins can read them (tested). Client and partner logos uploaded for a document stay attached to that document. They never enter the brand library.

## 7. Rendering and export: one scene graph

Pages are structured data: elements with geometry and properties, never images. A single renderer draws each page as SVG with our own text layout, measured with the brand fonts. The editor displays that SVG. PDF export converts the same SVG to vector PDF with embedded fonts (svg2pdf.js + jsPDF). PPTX export (decks only) maps the same elements to native, editable PowerPoint shapes and text (PptxGenJS). Editor and export share one layout engine, so they cannot drift apart. Export never touches the editable document. It only records the export and sets the status to *Exported*, flagged if the document changes again afterwards (tested).

## 8. Database structure

Defined in `backend/supabase/migrations/` (4 migrations, Postgres 16).

| Area | Tables |
|---|---|
| Identity and roles | `profiles` (auto-created on first sign-in; non-Visibuild domains rejected), `app_admins` (supports several admins), `app_settings` |
| Library | `collateral_types` (page size, page limit, export formats — new types are rows, not code), `brand_versions` (versioned tokens), `resource_categories`, `resources` (template/page/section/component/content block, `concept_key` links variants of one concept across collateral types), `resource_collateral_types`, `resource_versions` (immutable), `brand_assets` |
| Documents | `folders` (nested, private), `documents` (owner, type, pinned brand and template version, revision, export state, archive fields, room token), `document_pages`, `page_elements` (props, per-prop change revision, `locked`, `editable_props`), `document_shares`, `document_changes` (live change feed), `document_versions` (recoverable snapshots) |
| Collaboration | `comments` (document/page/element, threaded, mentions, resolve), `notifications` |
| Activity | `uploads`, `ai_activity`, `export_records`, `changelog_entries` |
| Knowledge | `knowledge_sources`, `knowledge_chunks` (full-text indexed) |

Reporting is computed from these records by the `usage_report` function. No per-element behaviour tracking.

## 9. How permissions are enforced, and what is proven

- **Identity:** OAuth token → verified signature, issuer, audience and expiry → database role `authenticated` with that user id. Forged, expired and anonymous tokens are rejected (tested).
- **One rule source:** `document_access(doc)` returns owner / admin / edit / comment / view / none. Every function calls it, and row-level security uses it too.
- **No probing:** a document you cannot access gives *exactly* the same error as one that does not exist (tested).
- **Admins:** access every document, the archive, uploads, AI activity and reporting, regardless of sharing (tested).
- **Brand locks:** enforced in the database. Members cannot edit or delete locked elements, cannot change props outside `editable_props`, and cannot create locked elements (tested).
- **Internal helpers** that skip checks cannot be called by clients (a hole found and closed during Stage 1, with a regression test).

Acceptance scenarios covered by the automated tests: **1, 2, 4, 5, 6, 7, 8, 9 (server side), 10, 11, 12 (status), 13**. Scenarios 3 (AI creation), 9 (live UI) and 12 (export fidelity) need the front end.

## 10. Decisions I need from you

1. **Identity provider.** Do Visibuild staff sign in to Claude with Google Workspace? I've assumed Google Workspace (restricted to `@visibuild.com`). If it is Okta, Microsoft Entra or similar, the design is the same with a different sign-in provider.
2. **Supabase account.** Please create (or approve) a Supabase organisation owned by Visibuild, on the Pro plan, region Sydney. I can't create accounts or enter billing details.
3. **Claude organisation settings.** A Claude org owner needs to (a) add the custom connector (a URL I'll provide), (b) confirm that custom connectors, desktop apps and org-wide artifact sharing are enabled, and (c) say whether "Enterprise managed authorisation" for connectors is available to Visibuild. If it is, employees won't need to click Connect.
4. **One product rule to confirm.** The brief lets employees duplicate *their own* documents. I've also blocked duplicating documents *shared with* them, which keeps ownership simple. Should someone with "Can edit" be able to duplicate a shared document into their own workspace?

## 11. First milestone: "walking skeleton on real infrastructure"

Goal: prove the full chain with real people before building the UI in earnest.

1. Provision Supabase, apply the migrations, enable Google sign-in (Visibuild domain only) and the OAuth 2.1 server, and deploy the connector as an Edge Function.
2. Add the connector to the Claude organisation.
3. Publish a minimal Collateral Studio artifact: a connect check, *whoami*, a list of my documents, create a blank document, a basic canvas with text editing and autosave, a share dialog, and live updates between two people.
4. **Measure:** connector round-trip latency (p50/p95), collaboration delay, desktop "Install as app", and AI consent and response time.
5. **Exit criteria:** scenarios 5, 6, 9 and 10 pass with two real employees and you, on the deployed system.

If latency is unacceptable at step 4, the fallback is a standard hosted web app (same database, same rules). It would need an Anthropic API key and its own AI cost, and would lose the Claude desktop install. I would only recommend it with measurements in hand.

After Milestone 1: Stage 2 (visual foundation), using your Claude Design references.
