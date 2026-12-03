# Visibuild Collateral Studio

An internal, AI-powered workspace for creating Visibuild pitch decks, proposals and one-pagers. It runs entirely inside Claude as an installable Artifact, and employees sign in with their Claude account only.

- **Architecture:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Progress, decisions and limitations:** [docs/STATUS.md](docs/STATUS.md)
- **App (published):** https://claude.ai/artifact/G1BdC8f6XxZ3Y1N5NAdYBc

## Layout

```
app/
  studio.html             The published app: opening canvas, auto-hiding dock, pop-outs, documents, sharing, AI create
  test/studio.e2e.cjs     Browser checks with three simulated people under the same access rules
backend/                  v1 fallback design: Postgres permission model + MCP connector (not in use)
docs/                     Architecture and development record
```

## Checks

```bash
node app/test/studio.e2e.cjs         # needs Playwright + Chromium
cd backend && npm install && npm test  # v1 reference model; needs PostgreSQL 16
```

Published database rules for the app (declared at publish):

```
(root)              read view   write admin
data/users/{self}               write interact
pub                 read view   write admin   | pub/{self}     write interact
docs                read view   write admin   | docs/{self}    write interact
shares              read view   write admin   | shares/{self}  write interact
escrow              read admin  write admin   | escrow/{self}  read interact, write interact
ailog               read admin  write admin   | ailog/{self}   read interact, write interact
clientup            read view   write admin   | clientup/{self} write interact
```

Client assets: `clientlib/{key}` holds the shared client logos (administrators only, under the root rule; seeded from the
design system's Marketing - Client Logos), and `clientup/{uid}` holds the logos, images and files each person adds.
