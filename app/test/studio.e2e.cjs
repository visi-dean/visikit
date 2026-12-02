// End-to-end check of the access preview in real browsers, three people at
// once (Alice and Bob are team members, Dean is the administrator), against
// an in-memory stand-in for the Claude Artifact database that enforces the
// same access rules the published artifact declares. It cannot prove the
// platform's behaviour; it proves the page's logic under those rules.
//
// Run: node app/test/studio.e2e.cjs
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'studio.html'), 'utf8');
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
  if (s[0] === 'escrow' || s[0] === 'ailog') return s[1] === uid || admin;
  return true;
}
function canWrite(p, uid) {
  const s = p.split('/'), admin = PEOPLE[uid].level === 'admin';
  if (s[0] === 'data' && s[1] === 'users') return s[2] === uid;
  if (['pub', 'docs', 'shares', 'escrow', 'ailog'].includes(s[0])) return s[1] === uid || admin;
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
      add: async (d) => { const r = doc(`${p}/${Math.random().toString(36).slice(2)}`); await r.set(d); return r; },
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
  const sample = { json: async (prompt) => ({ intent: 'create', collateral_type: /proposal/i.test(prompt.split('Request:')[1]) ? 'proposal' : 'pitch_deck', title: 'Tier 1 builder introduction', client: prompt.includes('Lendlease') ? 'Lendlease' : '', project: '', reason: 'a presentation suits a first meeting', questions: [] }) };
  window.claude = { use: async (n) => ({ user, db, desktop: null, sample }[n] ?? null) };
}

(async () => {
  const browser = await chromium.launch();
  const pages = {};
  for (const uid of Object.keys(PEOPLE)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => { console.error(uid, e.stack); process.exit(1); });
    await page.exposeFunction('__store', (u, k, p, d, f) => op(u, k, p, d, f));
    await page.addInitScript(mockRuntime, { uid, people: PEOPLE });
    await page.route('https://studio.test/', (r) => r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"></head><body>${html}</body></html>` }));
    await page.goto('https://studio.test/');
    pages[uid] = page;
  }
  const { u_alice: alice, u_bob: bob, u_dean: dean } = pages;
  const ok = (cond, msg) => { if (!cond) throw new Error('FAILED: ' + msg); console.log('  ok -', msg); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const menu = async (p, label) => { await p.mouse.move(640, 840); await p.click(`#dock [data-pop="${label}"]`); };
  const pageItems = (p) => p.$$eval('#pg-body .dcard .t', (els) => els.map((e) => e.textContent));

  await alice.waitForSelector('.card[data-type="pitch_deck"]');
  ok((await alice.textContent('#chip-name')) === 'Alice Ng', 'profile chip shows the Claude account');
  ok((await alice.textContent('h1')).startsWith('Create Visibuild collateral'), 'opening page shows the headline');
  ok((await alice.$$('.card')).length === 4, 'four cards on the opening page');

  // Dock hides itself, comes back near the bottom edge.
  await alice.mouse.move(640, 300);
  await alice.waitForSelector('#dock.away', { timeout: 8000 });
  ok(await alice.isVisible('#hint'), 'menu disappears when idle, leaving a small handle');
  await alice.mouse.move(640, 840);
  await alice.waitForSelector('#dock:not(.away)');
  ok(true, 'menu reappears when the pointer nears the bottom');

  // Create from a card.
  await alice.click('.card[data-type="proposal"]');
  await alice.waitForSelector('#pagev:not([hidden]) #c-title');
  ok((await alice.textContent('.type[aria-pressed="true"]')).includes('Proposal'), 'card opens the Create page with its type chosen');
  ok((await alice.$$('#dock [data-pop]')).length === 5 && !(await alice.$('#dock [data-pop="account"]')), 'bottom menu has no Account item');
  await alice.fill('#c-title', 'Harbour Tower proposal'); await alice.fill('#c-client', 'Acme Build');
  await alice.click('#c-go');
  await alice.waitForSelector('#f-body');
  ok((await alice.inputValue('#f-title')) === 'Harbour Tower proposal' && (await alice.inputValue('#f-type')) === 'proposal', 'document opens with title and type');
  await alice.fill('#f-body', 'Confidential pricing: $1.2m');
  await alice.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  const raw = JSON.stringify([...store.entries()].filter(([k]) => k.startsWith('docs/')));
  ok(!raw.includes('Harbour Tower') && !raw.includes('1.2m'), 'stored data is encrypted');

  await alice.click('#back');
  await alice.waitForSelector('#pagev h1:has-text("My collateral")');
  await alice.waitForSelector('#pg-body .dcard');
  ok((await alice.$$('#pg-body .dcard')).length === 1, 'back from a new document lands on the My collateral page');
  await menu(alice, 'home');
  await alice.waitForSelector('.continue:has-text("Harbour Tower proposal")');
  ok((await alice.textContent('#mine-count')) === '1', 'home shows a continue button and the document count');

  // Bob sees nothing.
  await bob.waitForSelector('.card');
  await menu(bob, 'shared'); await bob.waitForSelector('#pagev:not([hidden]) h1:has-text("Shared with you")'); await wait(400);
  ok((await pageItems(bob)).length === 0, 'colleague sees nothing before sharing (Shared is a full page)');

  // Share as viewer via the share pop-out.
  await alice.click('.continue'); await alice.waitForSelector('#share-btn');
  await alice.click('#share-btn'); await alice.waitForSelector('#share-q');
  await alice.selectOption('#share-perm', 'view');
  await alice.fill('#share-q', 'Bob'); await alice.click('#hits .row:has-text("Bob Reyes")');
  await alice.waitForSelector('#share-msg:has-text("Shared with Bob Reyes")');
  await menu(bob, 'shared');
  await bob.waitForSelector('#pg-body .dcard:has-text("Harbour Tower proposal")', { timeout: 5000 });
  ok((await bob.textContent('#pg-body .dcard')).includes('Can view') && (await bob.textContent('#pg-body .dcard')).includes('Alice Ng'), 'shared page shows a thumbnail card with owner and permission');
  await bob.click('#pg-body .dcard'); await bob.waitForSelector('#f-body');
  ok((await bob.textContent('#back')).includes('Shared with you'), 'back button returns to the page you came from');
  ok(await bob.isDisabled('#f-body') && (await bob.inputValue('#f-body')).includes('1.2m'), 'viewer reads but cannot edit');

  // Upgrade to edit; live edits.
  await alice.selectOption('#pop-body .person select', 'edit');
  await alice.waitForSelector('#share-msg:has-text("Can edit")');
  await bob.click('#back');
  await bob.waitForSelector('#pg-body .dcard:has-text("Can edit")', { timeout: 5000 });
  await bob.click('#pg-body .dcard'); await bob.waitForSelector('#f-body:not([disabled])');
  await bob.fill('#f-body', 'Confidential pricing: $1.1m (Bob revised)');
  await bob.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  await alice.waitForFunction(() => document.querySelector('#f-body')?.value.includes('Bob revised'), null, { timeout: 5000 });
  ok(true, 'editor’s change appears live for the owner');
  ok(!(await bob.$('#del')), 'editors have no delete button');
  await bob.click('#share-btn'); await bob.waitForSelector('#pop-body .person');
  ok(!(await bob.$('#share-q')), 'editors cannot add people');

  // Admin: all company collateral from the account pop-out.
  await dean.waitForSelector('.card');
  ok((await dean.textContent('#chip-name')) === 'Dean (Admin)', 'admin signed in');
  await dean.click('#chip'); await dean.waitForSelector('#pagev h1:has-text("Account")');
  await dean.click('.way:has-text("All company collateral")');
  await dean.waitForSelector('#pg-body .dcard:has-text("Harbour Tower proposal")', { timeout: 5000 });
  ok(true, 'admin reaches All company collateral from the profile chip and sees the document unshared');
  await dean.click('.seg button:has-text("List")'); await dean.waitForSelector('#pg-body .listv .row:has-text("Harbour Tower proposal")');
  ok(true, 'list view toggle works');
  await alice.click('#chip'); await alice.waitForSelector('#pagev h1:has-text("Account")');
  ok(!(await alice.$('.way:has-text("All company collateral")')), 'team members have no company view');
  await menu(alice, 'home'); await alice.click('.continue'); await alice.waitForSelector('#share-btn');

  // Remove Bob.
  await alice.click('#share-btn'); await alice.waitForSelector('#pop-body .person button');
  await alice.click('#pop-body .person button:has-text("Remove")');
  await alice.waitForSelector('#share-msg:has-text("Access removed")');
  await bob.waitForSelector('#home:not([hidden])', { timeout: 5000 });
  ok((await bob.textContent('#resume')).includes('removed'), 'colleague is taken home with a notice when access is removed');

  // AI create.
  await alice.keyboard.press('Escape'); await alice.click('#back');
  await alice.waitForSelector('#home:not([hidden])'); await alice.mouse.move(640, 840);
  await alice.fill('#prompt', 'Intro presentation for Lendlease, a Tier 1 builder');
  await alice.waitForSelector('#pop-body .row:has-text("Ask AI")');
  await alice.press('#prompt', 'Enter');
  await alice.waitForSelector('#ai-create');
  ok((await alice.textContent('#pop-body .ai')).includes('pitch deck'), 'AI picks the collateral type');
  await alice.click('#ai-create'); await alice.waitForSelector('#f-body');
  ok((await alice.inputValue('#f-client')) === 'Lendlease' && (await alice.inputValue('#f-body')).includes('Brief:'), 'AI creates one document with the brief');
  ok([...store.keys()].some((k) => k.startsWith('ailog/u_alice/e/')), 'AI request logged for administrators');

  // Search finds documents and actions.
  await alice.click('#back'); await alice.mouse.move(640, 840);
  await alice.fill('#prompt', 'harbour');
  await alice.waitForSelector('#pop-body .row:has-text("Harbour Tower proposal")');
  ok(true, 'prompt searches collateral');
  await alice.fill('#prompt', ''); await alice.keyboard.press('Escape');

  // Delete → archive → restore.
  await alice.click('.continue'); await alice.waitForSelector('#del');
  const title = await alice.inputValue('#f-title');
  await alice.click('#del'); await alice.waitForSelector('#home:not([hidden])');
  await menu(alice, 'mine'); await alice.click('.tab:has-text("Archive")');
  await alice.waitForSelector(`#pg-body .dcard:has-text("${title}")`);
  await alice.click('#pg-body .dcard .pill:has-text("Restore")');
  await alice.click('.tab:has-text("All")');
  await alice.waitForSelector(`#pg-body .dcard:has-text("${title}")`, { timeout: 5000 });
  ok(true, 'delete moves to the archive and restore brings it back');

  ok(violations.length === 0, 'no refused writes during normal use');
  for (const [n, w, hgt] of [['phone', 390, 800], ['side panel', 720, 900]]) {
    await alice.keyboard.press('Escape'); await alice.setViewportSize({ width: w, height: hgt }); await wait(200);
    ok((await alice.evaluate(() => document.documentElement.scrollWidth)) <= w, `no sideways scroll at ${n} width`);
  }
  if (process.env.SHOTS) {
    await alice.setViewportSize({ width: 1280, height: 860 }); await alice.click('#mark'); await alice.mouse.move(640, 840); await wait(400);
    await alice.screenshot({ path: `${process.env.SHOTS}/home.png` });
    await menu(alice, 'mine'); await wait(400); await alice.screenshot({ path: `${process.env.SHOTS}/mine.png` });
    await alice.keyboard.press('Escape'); await alice.setViewportSize({ width: 390, height: 820 }); await wait(300); await alice.mouse.move(200, 800); await wait(300);
    await alice.screenshot({ path: `${process.env.SHOTS}/phone.png` });
  }
  await browser.close();
  console.log('all checks passed');
})().catch((e) => { console.error(e.message); process.exit(1); });
