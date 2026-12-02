// End-to-end: an MCP client calls the connector over Streamable HTTP with a
// signed access token; the server verifies it and the database enforces
// access as that user. This is the path every Artifact tool call takes.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createTestDatabase, sampleTemplateContent } from './harness.js';
import { createHandler } from '../src/server.js';
import { createVerifier } from '../src/auth.js';
import { createPgRpc } from '../src/rpc.js';

const SECRET = 'test-secret-at-least-32-characters-long!!';
const ISSUER = 'https://example.supabase.co/auth/v1';
const PUBLIC_URL = 'https://collateral-mcp.example.com';

let db, handle, alice, bob, admin, template;

async function tokenFor(user, { secret = SECRET, expiresIn = '1h', role = 'authenticated' } = {}) {
  return new SignJWT({ email: user.email, role, client_id: 'claude' })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(user.id).setIssuer(ISSUER).setAudience('authenticated')
    .setIssuedAt().setExpirationTime(expiresIn).sign(new TextEncoder().encode(secret));
}

async function connect(token) {
  const client = new Client({ name: 'test-artifact', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${PUBLIC_URL}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: (url, init) => handle(new Request(url, init)),
  });
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { ok: !r.isError, data: r.structuredContent };
}

before(async () => {
  db = await createTestDatabase();
  admin = await db.signUp('design.manager@visibuild.com');
  alice = await db.signUp('alice@visibuild.com');
  bob = await db.signUp('bob@visibuild.com');
  await db.call(admin, 'publish_brand_version', { colors: [{ id: 'navy', value: '#0B1F3A' }], fonts: [{ id: 'sans', family: 'Inter' }] }, null);
  template = await db.call(admin, 'create_resource', 'template', 'Sales Pitch Deck', ['pitch_deck']);
  await db.call(admin, 'publish_resource_version', template, sampleTemplateContent('v1'), null);
  handle = createHandler({
    verify: createVerifier({ secret: SECRET, issuer: ISSUER }),
    rpc: createPgRpc(db.pool),
    publicUrl: PUBLIC_URL,
    authorizationServers: [ISSUER],
  });
});

after(async () => db && db.close());

describe('connector authentication', () => {
  test('publishes OAuth protected-resource metadata for discovery', async () => {
    const res = await handle(new Request(`${PUBLIC_URL}/.well-known/oauth-protected-resource`));
    const body = await res.json();
    assert.equal(body.resource, `${PUBLIC_URL}/mcp`);
    assert.deepEqual(body.authorization_servers, [ISSUER]);
  });

  test('requests without a valid token get 401 with a discovery pointer', async () => {
    const init = { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                   body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) };
    const none = await handle(new Request(`${PUBLIC_URL}/mcp`, init));
    assert.equal(none.status, 401);
    assert.match(none.headers.get('www-authenticate'), /resource_metadata=".*oauth-protected-resource"/);

    const forged = await tokenFor(alice, { secret: 'a-different-secret-that-is-also-long-enough' });
    const bad = await handle(new Request(`${PUBLIC_URL}/mcp`, { ...init, headers: { ...init.headers, authorization: `Bearer ${forged}` } }));
    assert.equal(bad.status, 401);

    const expired = await tokenFor(alice, { expiresIn: '-1m' });
    const old = await handle(new Request(`${PUBLIC_URL}/mcp`, { ...init, headers: { ...init.headers, authorization: `Bearer ${expired}` } }));
    assert.equal(old.status, 401);

    const anonRole = await tokenFor(alice, { role: 'anon' });
    const anon = await handle(new Request(`${PUBLIC_URL}/mcp`, { ...init, headers: { ...init.headers, authorization: `Bearer ${anonRole}` } }));
    assert.equal(anon.status, 401);
  });

  test('the verified token decides who the caller is', async () => {
    const a = await connect(await tokenFor(alice));
    const me = await call(a, 'whoami');
    assert.equal(me.data.email, 'alice@visibuild.com');
    assert.equal(me.data.is_admin, false);
    await a.close();
  });
});

describe('tools enforce access end to end', () => {
  test('private by default, shareable, admin sees all, admin tools refused for members', async () => {
    const a = await connect(await tokenFor(alice));
    const b = await connect(await tokenFor(bob));
    const ad = await connect(await tokenFor(admin));

    const tools = (await a.listTools()).tools.map((t) => t.name);
    assert.ok(tools.includes('apply_document_ops') && tools.includes('search_knowledge'));

    const created = await call(a, 'create_document_from_template', {
      template_id: template, collateral_type: 'pitch_deck', title: 'Acme pitch', fields: { 'Client Name': 'Acme' } });
    assert.ok(created.ok);
    const docId = created.data.result;

    const denied = await call(b, 'get_document', { document_id: docId });
    assert.equal(denied.ok, false);
    assert.equal(denied.data.code, 'not_found');

    assert.ok((await call(a, 'share_document', { document_id: docId, user_id: bob.id, permission: 'edit' })).ok);
    const doc = (await call(b, 'get_document', { document_id: docId })).data;
    assert.equal(doc.access, 'edit');
    assert.ok(doc.room_token.length >= 32);

    const heading = doc.pages[0].elements.find((e) => e.type === 'text');
    const edit = await call(b, 'apply_document_ops', { document_id: docId, base_revision: doc.revision,
      ops: [{ op: 'update_element', id: heading.id, set: { text: 'Visibuild for Acme Pty Ltd' } }] });
    assert.equal(edit.data.applied, 1);

    const adminView = await call(ad, 'list_documents', { scope: 'company', filters: { owner_id: alice.id } });
    assert.ok(adminView.data.result.some((d) => d.id === docId));
    const memberReport = await call(a, 'admin_usage_report', {});
    assert.equal(memberReport.ok, false);
    assert.equal(memberReport.data.code, 'forbidden');

    const input = await call(a, 'get_document', { document_id: 'not-a-uuid' });
    assert.equal(input.ok, false, 'malformed input is rejected before reaching the database');

    await Promise.all([a.close(), b.close(), ad.close()]);
  });
});
