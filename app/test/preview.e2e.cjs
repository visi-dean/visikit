// End-to-end check of the access preview in real browsers, three people at
// once (Alice and Bob are team members, Dean is the administrator), against
// an in-memory stand-in for the Claude Artifact database that enforces the
// same access rules the published artifact declares. It cannot prove the
// platform's behaviour; it proves the page's logic under those rules.
//
// Run: node app/test/preview.e2e.cjs
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'access-preview.html'), 'utf8');
const PEOPLE = {
  u_alice: { name: 'Alice Ng', level: 'interact' },
  u_bob: { name: 'Bob Reyes', level: 'interact' },
  u_dean: { name: 'Dean (Admin)', level: 'admin' },
};
const store = new Map();   // path -> object
const violations = [];

// Mirrors the rules declared at publish (see app/README.md).
function canRead(p, uid) {
  const s = p.split('/'), admin = PEOPLE[uid].level === 'admin';
  if (s[0] === 'data' && s[1] === 'users') return s[2] === uid;
  if (s[0] === 'escrow') return s[1] === uid || admin;
  return true;
}
function canWrite(p, uid) {
  const s = p.split('/'), admin = PEOPLE[uid].level === 'admin';
  if (s[0] === 'data' && s[1] === 'users') return s[2] === uid;
  if (['pub', 'docs', 'shares', 'escrow'].includes(s[0])) return s[1] === uid || admin;
  return admin;
}
function op(uid, kind, p, data, filters) {
  if (kind === 'get') return canRead(p, uid) && store.has(p) ? { exists: true, data: store.get(p) } : { exists: false };
  if (kind === 'list') {
    const n = p.split('/').length + 1;
    let docs = [...store.entries()].filter(([k]) => k.startsWith(p + '/') && k.split('/').length === n && canRead(k, uid));
    for (const [f, o, v] of filters || []) docs = docs.filter(([, d]) =>
      o === 'array-contains' ? Array.isArray(d[f]) && d[f].includes(v) : o === '<' ? d[f] != null && d[f] < v : o === '==' ? d[f] === v : true);
    return docs.map(([k, d]) => ({ id: k.split('/').pop(), data: d }));
  }
  if (!canWrite(p, uid)) { violations.push(`${uid} ${kind} ${p}`); throw new Error('invalid_argument'); }
  if (kind === 'set') store.set(p, JSON.parse(JSON.stringify(data)));
  if (kind === 'update') { if (!store.has(p)) throw new Error('invalid_argument'); store.set(p, { ...store.get(p), ...JSON.parse(JSON.stringify(data)) }); }
  if (kind === 'delete') store.delete(p);
  return null;
}

function mockRuntime({ uid, people }) {
  const call = (kind, p, data, filters) => window.__store(uid, kind, p, data ?? null, filters ?? null);
  const snapDoc = (id, r) => ({ id, exists: r.exists, data: () => r.data, metadata: { fromCache: false, hasPendingWrites: false } });
  function q(p, filters = []) {
    const get = async () => { const r = await call('list', p, null, filters); const docs = r.map((x) => snapDoc(x.id, { exists: true, data: x.data })); return { docs, size: docs.length, empty: !docs.length }; };
    return {
      where: (f, o, v) => q(p, [...filters, [f, o, v]]), get,
      doc: (id) => doc(`${p}/${id}`),
      onSnapshot(next) { let last = '', live = true; const tick = async () => { if (!live) return; const s = await get(); const j = JSON.stringify(s.docs.map((d) => [d.id, d.data()])); if (j !== last) { last = j; next(s); } setTimeout(tick, 150); }; tick(); return () => { live = false; }; },
    };
  }
  function doc(p) {
    const get = async () => snapDoc(p.split('/').pop(), await call('get', p));
    return {
      id: p.split('/').pop(), path: p, get,
      set: (d) => call('set', p, d), update: (d) => call('update', p, d), delete: () => call('delete', p),
      collection: (c) => q(`${p}/${c}`),
      onSnapshot(next) { let last = null, live = true; const tick = async () => { if (!live) return; const s = await get(); const j = JSON.stringify([s.exists, s.data()]); if (j !== last) { last = j; next(s); } setTimeout(tick, 150); }; tick(); return () => { live = false; }; },
    };
  }
  const prof = (id) => ({ id, name: people[id].name, avatarUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', color: '#888', email: null, isMe: id === uid, guest: false, roles: null });
  const user = {
    me: async () => ({ ...prof(uid), canEdit: people[uid].level === 'admin', isOwner: people[uid].level === 'admin' }),
    can: async () => true, profiles: async (ids) => Object.fromEntries([].concat(ids).map((i) => [i, prof(i)])),
    search: async (s) => Object.keys(people).filter((i) => people[i].name.toLowerCase().includes(s.toLowerCase())).map(prof),
  };
  const db = { doc, collection: (p) => q(p) };
  window.claude = { use: async (n) => ({ user, db, desktop: null }[n] ?? null) };
}

(async () => {
  const browser = await chromium.launch();
  const pages = {};
  for (const uid of Object.keys(PEOPLE)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('console', (m) => { if (m.type() === 'error') console.log(uid, 'console:', m.text()); }); page.on('pageerror', (e) => { console.error(uid, e.stack); process.exit(1); });
    await page.exposeFunction('__store', (u, k, p, d, f) => op(u, k, p, d, f));
    await page.addInitScript(mockRuntime, { uid, people: PEOPLE });
    await page.route('https://preview.test/', (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>` }));
    await page.goto('https://preview.test/');
    pages[uid] = page;
  }
  const { u_alice: alice, u_bob: bob, u_dean: dean } = pages;
  const ok = (cond, msg) => { if (!cond) throw new Error('FAILED: ' + msg); console.log('  ok -', msg); };
  const rows = (p) => p.$$eval('#rows .row .t', (els) => els.map((e) => e.textContent));
  const nav = (p, label) => p.click(`nav button:has-text("${label}")`);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await alice.waitForSelector('#main:not([hidden])');
  ok((await alice.textContent('#me-name')) === 'Alice Ng', 'profile shows the Claude account name');
  ok((await dean.textContent('#me-role')) === 'Administrator', 'artifact editor is shown as administrator');

  // Alice creates and writes a document.
  await alice.click('#new');
  await alice.waitForSelector('#f-title');
  await alice.fill('#f-title', 'Harbour Tower pitch');
  await alice.fill('#f-body', 'Confidential pricing: $1.2m');
  await alice.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  await alice.waitForSelector('#rows .row:has-text("Harbour Tower pitch")', { timeout: 5000 });
  ok(true, 'document saved and listed in My collateral');

  const raw = JSON.stringify([...store.entries()].filter(([k]) => k.startsWith('docs/')));
  ok(!raw.includes('Harbour Tower') && !raw.includes('1.2m'), 'stored document data is encrypted (no title or text in storage)');

  // Bob cannot see it.
  await bob.waitForSelector('#main:not([hidden])');
  await nav(bob, 'Shared with me'); await wait(500);
  ok((await rows(bob)).length === 0, 'colleague sees nothing before it is shared');

  // Share with Bob as viewer.
  await alice.focus('#share-q'); await alice.fill('#share-q', 'Bob');
  await alice.selectOption('#share-perm', 'view');
  await alice.click('#hits button:has-text("Bob Reyes")');
  await alice.waitForSelector('#share-msg:has-text("Shared with Bob Reyes")');
  await bob.waitForSelector('#rows .row:has-text("Harbour Tower pitch")', { timeout: 5000 });
  ok((await bob.textContent('#rows .row .m')).includes('Can view') && (await bob.textContent('#rows .row .m')).includes('Alice Ng'), 'shared list shows owner and permission');
  await bob.click('#rows .row'); await bob.waitForSelector('#f-body');
  ok(await bob.isDisabled('#f-body'), 'Can view is read only');
  ok((await bob.inputValue('#f-body')) === 'Confidential pricing: $1.2m', 'viewer can read the decrypted content');

  // Upgrade to edit; Bob edits; Alice sees it live.
  await alice.selectOption('.person select', 'edit');
  await bob.waitForFunction(() => document.querySelector('#rows .row .m')?.textContent.includes('Can edit'), null, { timeout: 5000 });
  await bob.click('#rows .row'); await bob.waitForSelector('#f-body:not([disabled])');
  await bob.fill('#f-body', 'Confidential pricing: $1.1m (Bob revised)');
  await bob.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  await alice.waitForFunction(() => document.querySelector('#f-body')?.value.includes('Bob revised'), null, { timeout: 5000 });
  ok(true, 'editor’s change appears live for the owner');
  ok(!(await bob.$('#share-q')), 'editors cannot manage sharing');
  ok(!(await bob.$('button:has-text("Delete")')), 'editors cannot delete');

  // Admin sees it without being shared, and can edit.
  await dean.waitForSelector('#main:not([hidden])');
  await nav(dean, 'All company collateral');
  await dean.waitForSelector('#rows .row:has-text("Harbour Tower pitch")', { timeout: 5000 });
  ok(true, 'administrator sees the document without it being shared');
  await dean.click('#rows .row:has-text("Harbour Tower pitch")'); await dean.waitForSelector('#f-body:not([disabled])');
  ok((await dean.inputValue('#f-body')).includes('Bob revised'), 'administrator reads the latest content');

  // Remove Bob: document disappears for him, and the key is rotated.
  await alice.click('.person button:has-text("Remove")');
  await alice.waitForSelector('#share-msg:has-text("Access removed")');
  await nav(bob, 'My collateral'); await nav(bob, 'Shared with me');
  const t0 = Date.now();
  await bob.waitForFunction(() => !document.querySelector('#rows .row'), null, { timeout: 15000 });
  ok(true, `removing access removes the document for the colleague (${Date.now() - t0} ms)`);
  ok(!JSON.stringify(store.get([...store.keys()].find((k) => k.startsWith('shares/u_alice/g/')))).includes('u_bob'), 'grant no longer includes the colleague');

  // Bob tries to tamper: write into Alice's area directly.
  const tamper = await bob.evaluate(async () => { const db = await claude.use('db'); try { await db.doc('docs/u_alice/d/x').set({ ct: 'x' }); return 'written'; } catch { return 'refused'; } });
  ok(tamper === 'refused', 'a colleague cannot write into another person’s documents');
  const peek = await bob.evaluate(async () => { const db = await claude.use('db'); return (await db.collection('escrow/u_alice/k').get()).size; });
  ok(peek === 0, 'a colleague cannot read anyone else’s document keys');

  // Delete -> archive -> restore.
  await nav(alice, 'My collateral'); await alice.click('#rows .row'); await alice.waitForSelector('button:has-text("Delete")');
  await alice.click('button:has-text("Delete")');
  await nav(alice, 'Archive'); await alice.waitForSelector('#rows .row:has-text("Harbour Tower pitch")');
  ok((await alice.textContent('#rows .row .m')).includes('Removed for good'), 'deleted document is in the archive with its removal date');
  await alice.click('#rows .row'); await alice.click('button:has-text("Restore")');
  await nav(alice, 'My collateral'); await alice.waitForSelector('#rows .row:has-text("Harbour Tower pitch")');
  ok(true, 'owner restores from the archive');

  // Expired archive entries are purged.
  const dkey = [...store.keys()].find((k) => k.startsWith('docs/u_alice/d/'));
  store.set(dkey, { ...store.get(dkey), deletedAt: Date.now() - 8 * 864e5, purgeAfter: Date.now() - 864e5 });
  await nav(dean, 'Archive'); await wait(1500);
  ok(!store.has(dkey), 'documents past seven days are removed permanently');

  ok(violations.filter((v) => !v.includes('docs/u_alice/d/x')).length === 0, `no refused writes during normal use (${violations.length - 1} unexpected)`);
  for (const [n, p] of Object.entries({ phone: [390, 800] })) { await alice.setViewportSize({ width: p[0], height: p[1] }); const w = await alice.evaluate(() => document.documentElement.scrollWidth); ok(w <= p[0], `no sideways scroll on ${n}`); }
  await browser.close();
  console.log('all checks passed');
})().catch((e) => { console.error(e.message); process.exit(1); });
