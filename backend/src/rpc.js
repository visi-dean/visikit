// Calls a database function AS the verified user. Two interchangeable
// implementations:
//
//  * PostgREST (production on Supabase): forwards the user's own access
//    token. The MCP server holds no database credentials at all; Postgres
//    sees the user's JWT and applies every rule itself.
//  * Direct pg (tests, self-hosting): opens a transaction as role
//    `authenticated` with the verified claims, which is exactly what
//    PostgREST does internally.
//
// Either way the server never decides access; the database does.
import pg from 'pg';

export class RpcError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;          // not_found | forbidden | invalid | unauthenticated | unavailable
    this.details = details;
  }
}

// Map Postgres SQLSTATE codes raised by the migrations to stable codes.
export function classifyPgError(sqlstate, message = '') {
  switch (sqlstate) {
    case 'P0002': return 'not_found';
    case '42501': return 'forbidden';
    case '28000': return 'unauthenticated';
    case '22023': case '22P02': case '23502': case '23503': case '23514': return 'invalid';
    default:
      if (/permission denied/i.test(message)) return 'forbidden';
      return 'unavailable';
  }
}

/**
 * @param {{ argTypes: Record<string,string> }} spec  Postgres type of each named argument
 */
function encodeArgs(args, spec) {
  const names = Object.keys(args).filter((k) => args[k] !== undefined);
  const params = [];
  const parts = names.map((name, i) => {
    const type = spec.argTypes[name];
    if (!type) throw new RpcError('invalid', `unknown argument ${name}`);
    const v = args[name];
    params.push(type === 'jsonb' ? (v === null ? null : JSON.stringify(v)) : v);
    return `${name} => $${i + 1}::${type}`;
  });
  return { sql: parts.join(', '), params };
}

export function createPgRpc(pool) {
  return async function rpc(auth, fn, args, spec) {
    if (!/^[a-z_]+$/.test(fn)) throw new RpcError('invalid', 'bad function name');
    const { sql, params } = encodeArgs(args, spec);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(`select set_config('role', 'authenticated', true), set_config('request.jwt.claims', $1, true)`,
        [JSON.stringify(auth.claims)]);
      const { rows } = await client.query(`select public.${fn}(${sql}) as v`, params);
      await client.query('commit');
      return rows[0].v;
    } catch (e) {
      await client.query('rollback').catch(() => {});
      if (e instanceof RpcError) throw e;
      throw new RpcError(classifyPgError(e.code, e.message), e.message);
    } finally {
      client.release();
    }
  };
}

export function createPostgrestRpc({ supabaseUrl, anonKey, fetchImpl = fetch }) {
  return async function rpc(auth, fn, args) {
    const res = await fetchImpl(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        authorization: `Bearer ${auth.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined))),
    });
    const text = await res.text();
    const body = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const message = body?.message || `HTTP ${res.status}`;
      throw new RpcError(res.status === 401 ? 'unauthenticated' : classifyPgError(body?.code, message), message);
    }
    return body;
  };
}

export { pg };
