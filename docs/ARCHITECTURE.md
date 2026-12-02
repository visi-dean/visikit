# Visibuild Collateral Studio — Architecture (v2: Claude sign-in only)

Status: **Stage 1 complete.** A working access preview is published and ready to test with a colleague (§8). Updated 2 December 2026.

> **What changed from v1.** v1 put a separate Visibuild database (Supabase) behind a custom connector, which meant employees signing in a second time. You decided the Claude account is the only sign-in. v2 meets that: no other login, no external services, nothing extra to pay for. The v1 design is kept in the appendix as the fallback if the limits in §6 ever bite.

## 1. Summary

Everything runs inside Claude:

| Need | How it is met |
|---|---|
| Who is using the app | Their **Claude account**. The platform tells the page who is viewing; the database identifies every reader and writer by that account. Shown in the top-right profile chip. |
| Where data lives | The app's **built-in Claude database** (persistent, shared, real-time). |
| Private workspaces and sharing | The database rules stop anyone writing into another person's area. **Encryption** keeps each document readable only by its owner, the people it is shared with, and administrators (§3). |
| Administrators | People who can **edit the app** on Claude (you as owner, plus anyone you add as Editor). |
| AI | Claude itself, on each employee's own plan. No API keys. |
| Desktop app | "Install as app" from the Claude desktop app. Republishing updates everyone automatically. |

## 2. Why encryption is needed

The built-in database can enforce two things: "only person X can write in X's area" and "only administrators can read this area". It cannot enforce "Bob may read Alice's document because she shared it". Its rules know a person's role on the app, not per-document lists. The ordinary way to share would leave every shared document readable by every employee.

So each document is encrypted with its own key before it is saved. That key is handed only to the right people:
- **The owner** reads it from a key store that only they and administrators can read.
- **Each person it is shared with** receives a copy of the key locked to their personal key. Only their own Claude account can unlock it.
- **Administrators** can read every document key, so they can open any document without it being shared.
- **Anyone else** who looked at the raw data would see only scrambled text (§8 shows this in the app).

## 3. How each rule is enforced

| Rule from the brief | Enforcement |
|---|---|
| Private workspace | Document content is encrypted. Only the owner and administrators hold the key. |
| Can view / comment / edit | The key is shared only with people granted access. Edits are kept separately per person, and the app only reads edits from people with "Can edit". |
| Nobody can tamper with someone else's work | Platform rule: each person can write only in their own area. Verified on the live platform. |
| Admin sees everything without sharing | Administrators can read every document key (platform rule, verified live). |
| Remove access | The document is re-locked with a new key, which is given to everyone except the removed person. |
| Delete → 7-day archive → restore → permanent removal | Owner or admin marks it deleted. Restore is available for 7 days, then it is removed. |
| Can't guess a URL | There is nothing to guess. Without the key, data reads as scrambled text. |
| Templates and brand system admin-only | Platform rule: only administrators can write shared library data. |

Platform rules were checked on the published app: a team member could not read another person's keys or write into their documents, and an administrator could read the keys.

## 4. Real-time collaboration and saving

The built-in database pushes changes to everyone with the document open, typically within a second. Each collaborator saves to their own area, and the app merges what it shows. In the full editor (Stage 4) that merge works per element, so two people editing different elements never collide. If two people edit the *same* element, the app says who saved last and offers their version instead of silently overwriting. "Alice is editing" markers will help avoid that collision.

## 5. Other subsystems (unchanged in intent from v1)

- **AI:** Claude through the app, returning structured edits in the same format as human edits, so brand locks and access apply to AI too. A recoverable version is saved before larger AI changes. AI never invents quotes, statistics or claims: it uses approved knowledge with sources, or says nothing was found.
- **Company knowledge / Notion:** you curate approved Notion pages through your own Notion connection in Admin Studio. Snapshots go into a library area everyone can read and only admins can change. Employees never need Notion access.
- **Templates and brand:** published versions never change. Documents copy what they use, so updating or retiring a template never alters existing documents.
- **Export:** one renderer draws pages for both the editor and the PDF/PPTX export, so exports match the editor. Files are saved through Claude's download prompt.

## 6. Limits of this design (to know about now)

1. **Storage cap:** the built-in database holds **25,000 records** per app, each up to 256 KB. Stage 4 stores each document compactly (about 3–4 records per document, plus one per extra editor), which is room for roughly **5,000–6,000 documents**. Images are stored separately (point 2). The app will show usage to admins and warn early. If Visibuild outgrows this, the appendix design takes over without changing the user experience, apart from a one-time connect step.
2. **Uploaded images and files:** storing employee uploads uses a platform feature (non-editor uploads) that Anthropic says "is not switched on everywhere yet". I'll check it is on for Visibuild in Stage 4. If not, uploads are split across database records, which uses more of the cap.
3. **What a technical colleague could still see:** that documents exist, when they were edited, and which colleagues have shared with whom (as account ids). Never titles, clients or content. This can be tightened later if it matters.
4. **Removing access** stops someone seeing anything new. It cannot take back what they already viewed or downloaded while they had access. That is true of any system.
5. **Administrators are app Editors.** Editors can also republish the app, so only make real administrators Editors.
6. **AI uses each employee's own Claude usage,** with a one-time "allow" prompt the first time they use it.

## 7. Data layout in the built-in database

| Area | Who can read | Who can write | Holds |
|---|---|---|---|
| `data/users/<me>` | that person only | that person | their personal key pair |
| `pub/<person>` | everyone | that person | their public key, used to share with them |
| `docs/<owner>/d/<doc>` | everyone (encrypted) | owner, admins | the document (encrypted) and its dates and archive state |
| `docs/<editor>/e/<owner>~<doc>` | everyone (encrypted) | that editor | a collaborator's latest edits |
| `shares/<owner>/g/<doc>` | everyone | owner, admins | who has which access, with keys locked per recipient |
| `escrow/<owner>/k/<doc>` | owner, admins | owner, admins | the document key |
| `ailog/<person>/e/<entry>` | that person, admins | that person | AI prompts and outcomes, for admin visibility |
| everything else (library, brand, knowledge, changelog) | everyone | admins | company resources |

## 8. Proof of concept: what to test

Published app: https://claude.ai/artifact/G1BdC8f6XxZ3Y1N5NAdYBc. Source: `app/studio.html` (the access preview has been replaced by the Stage 2 app shell at the same link).

Already verified:
- 27 checks in real browsers, with three simulated people at once, run under the same access rules (`node app/test/studio.e2e.cjs`): sign-in display, encryption at rest, private by default, view vs edit, live edits, admin access, access removal, tamper attempts refused, archive, restore and purge.
- The platform's own rule checks on the published app (§3).

Not yet verified: two **real** Visibuild accounts on the published app. You need to share the app with the company first (§9).

## 9. What you need to do

1. Open the app link above. You are its owner, so you are the administrator.
2. **Share → share with your organisation at "Contributor" level.** Team members need Contributor (not Viewer) to create documents.
3. Ask one colleague to open it, then follow the "Access checks" page in the app: create, share, edit live, remove access, admin view.
4. Optional: try "Install as app" in the Claude desktop app.

## 10. Next milestone

When the preview passes with real accounts: **Stage 2, visual foundation.** I need your Claude Design references to build the app shell, navigation, dashboard, workspaces, Admin Studio and the basic editor layout. Then Stage 4 (editor) replaces this preview's simple text form with the real page editor, on the same access foundation.

---

## Appendix: v1 design (fallback, not in use)

A Visibuild-owned Postgres database (Supabase) behind a custom connector, with all rules enforced in SQL. It has no storage cap and keeps metadata fully private, but needs a second sign-in for the connector and a monthly hosting fee. Its schema and 40 passing tests are kept in `backend/` as a reference for the permission model and as the migration path if §6.1 ever becomes a constraint.
