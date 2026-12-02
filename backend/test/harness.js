// Test harness: a fresh database per test file with the Supabase shim and
// every migration applied, plus helpers to act AS a given signed-in user
// exactly the way PostgREST / the MCP server does (role `authenticated`
// with the verified JWT claims set for the transaction).
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function serverUrl() {
  if (process.env.VCS_TEST_DATABASE_URL) return process.env.VCS_TEST_DATABASE_URL;
  return execFileSync(path.join(here, 'local-pg.sh'), ['start'], { encoding: 'utf8' }).trim();
}

export function migrationSql() {
  const dir = path.join(root, 'supabase', 'migrations');
  return readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => readFileSync(path.join(dir, f), 'utf8')).join('\n');
}

export async function createTestDatabase({ bootstrapAdmins = ['design.manager@visibuild.com'] } = {}) {
  const base = serverUrl();
  const name = `vcs_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();

  const url = base.replace(/\/[^/]*$/, `/${name}`);
  const pool = new pg.Pool({ connectionString: url, max: 6 });
  const setup = await pool.connect();
  try {
    await setup.query(readFileSync(path.join(here, 'supabase-shim.sql'), 'utf8'));
    await setup.query(migrationSql());
    await setup.query(`update public.app_settings set value = $1 where key = 'bootstrap_admin_emails'`,
      [JSON.stringify(bootstrapAdmins)]);
  } finally {
    setup.release();
  }

  const db = {
    url,
    pool,
    /** Run SQL as the database owner (setup only — bypasses all rules). */
    async sys(sql, params) {
      return (await pool.query(sql, params)).rows;
    },
    /** Create a user as if they signed in through the identity provider. */
    async signUp(email, name = email.split('@')[0]) {
      const id = randomUUID();
      await pool.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)`,
        [id, email, { full_name: name }]);
      return { id, email, name };
    },
    /** Run `fn(client)` inside a transaction as the given user (or anon). */
    async as(user, fn) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        if (user) {
          await client.query(`select set_config('role', 'authenticated', true),
                                     set_config('request.jwt.claims', $1, true)`,
            [JSON.stringify({ sub: user.id, email: user.email, role: 'authenticated' })]);
        } else {
          await client.query(`select set_config('role', 'anon', true)`);
        }
        const result = await fn(client);
        await client.query('commit');
        return result;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    /** Call a public SQL function as a user and return its single value. */
    async call(user, fn, ...args) {
      args = args.map(toParam);
      const placeholders = args.map((_, i) => `$${i + 1}`).join(', ');
      return db.as(user, async (c) => {
        const { rows } = await c.query(`select public.${fn}(${placeholders}) as v`, args);
        return rows[0].v;
      });
    },
    async close() {
      await pool.end();
      const a = new pg.Client({ connectionString: base });
      await a.connect();
      await a.query(`drop database if exists ${name} with (force)`);
      await a.end();
    },
  };
  return db;
}

/**
 * node-postgres sends JS arrays as Postgres arrays. Arrays of objects are
 * meant as jsonb, so serialise those; wrap an EMPTY jsonb array in json().
 */
export const json = (v) => ({ toPostgres: () => JSON.stringify(v) });
function toParam(v) {
  if (Array.isArray(v) && v.length > 0 && v.every((x) => x !== null && typeof x === 'object')) return JSON.stringify(v);
  return v;
}

/** A small template with placeholders and one locked brand element. */
export function sampleTemplateContent(label = 'v1') {
  return {
    pages: [
      {
        props: { name: 'Cover', background: { token: 'navy' } },
        elements: [
          { type: 'text', z: 1, props: { x: 120, y: 400, w: 1200, h: 160, text: 'Visibuild for [Client Name]', style: 'display' } },
          { type: 'text', z: 2, props: { x: 120, y: 600, w: 1200, h: 80, text: `[Project Name] — ${label}`, style: 'subtitle' } },
          { type: 'image', z: 3, locked: true, props: { x: 1600, y: 60, w: 220, h: 60, asset: 'visibuild-logo' } },
          { type: 'logo_slot', z: 4, editable_props: ['asset'], props: { x: 1600, y: 960, w: 220, h: 60, asset: null } },
        ],
      },
      {
        props: { name: 'Results' },
        elements: [
          { type: 'text', z: 1, props: { x: 120, y: 120, w: 1600, h: 120, text: '[Insert Relevant Results]' } },
        ],
      },
    ],
  };
}

export async function expectPgError(promise, pattern) {
  try {
    await promise;
  } catch (e) {
    if (pattern && !pattern.test(e.message)) {
      throw new Error(`Expected error matching ${pattern}, got: ${e.message}`);
    }
    return e;
  }
  throw new Error(`Expected an error matching ${pattern}, but the call succeeded`);
}
