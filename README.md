# Visibuild Collateral Studio

An internal, AI-powered workspace for creating Visibuild pitch decks, proposals and one-pagers. It is delivered as an installable Claude Artifact, backed by a Visibuild-owned database that enforces every permission.

- **Architecture and Stage 1 findings:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Progress, decisions and limitations:** [docs/STATUS.md](docs/STATUS.md)

## Repository layout

```
backend/
  supabase/migrations/   Postgres schema and all permission rules
  src/                   MCP connector (token verification, tools, HTTP handler)
  test/                  Access-boundary and end-to-end tests (real Postgres)
docs/                    Architecture and development record
```

## Running the tests

Requires Node 20+ and a local PostgreSQL 16 install (`/usr/lib/postgresql/16/bin`). Alternatively, set `VCS_TEST_DATABASE_URL` to a server URL whose user can create databases.

```bash
cd backend
npm install
npm test
```
