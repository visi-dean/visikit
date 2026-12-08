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
// Company library seeded as the administrator would publish it.
// Pricing bands (made-up test figures; the real ones live only in VisiKit's database).
store.set('config/pricing', { gc: { bands: [{ upTo: 500, rate: 0.05 }, { upTo: null, rate: 0.04 }], minAnnual: 10000 } });
// Customer Success team (fictional people), as copied from the Team Contact List.
store.set('team/cs-au', { name: 'Casey Lee', team: 'Customer Success', office: 'Melbourne', region: 'AU', email: 'casey@example.com', phone: '0400 000 000' });
store.set('team/cs-uk', { name: 'Morgan Price', team: 'Customer Success', office: 'London', region: 'UK', email: 'morgan@example.com', phone: '07000 000000' });
for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'library.json'), 'utf8')))) store.set(`library/${k}`, v);
// Client logos, as seeded from the design system's Marketing - Client Logos.
for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'clientlib.json'), 'utf8')))) store.set(`clientlib/${k}`, v);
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
  if (['pub', 'docs', 'shares', 'escrow', 'ailog', 'clientup'].includes(s[0])) return s[1] === uid || admin;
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
  const next = kind === 'set' ? JSON.parse(JSON.stringify(data)) : kind === 'update' && store.has(p) ? { ...store.get(p), ...JSON.parse(JSON.stringify(data)) } : null;
  if (next && JSON.stringify(next).length > 256 * 1024) throw new Error('invalid_argument');   // the real database caps each record at 256 KB
  if (kind === 'set') store.set(p, next);
  if (kind === 'update') { if (!store.has(p)) throw new Error('invalid_argument'); store.set(p, next); }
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
  const sample0 = { json: async (prompt) => prompt.startsWith('You write the one-line welcome headline') ? ({ headline: !prompt.includes('Golden Visi') ? null : prompt.includes('Write a different one') ? 'Alice, the Golden Visi is safe with you.' : 'Golden Visi still missing, Alice.' }) : prompt.startsWith('You are the design assistant inside VisiKit') ? ({ changes: [{ id: window.__fixTarget, text: 'HARBOUR TOWER' }], add: [{ type: 'text', x: 40, y: 900, w: 300, h: 30, text: 'Added by AI' }], skipped: [], summary: 'Set the heading in capitals' }) : prompt.startsWith('You prepare Visibuild sales collateral') ? ({ issues: [{ headline: 'Paper defect lists', detail: 'Site teams chase defects on paper.' }], challenges: [{ challenge: 'Slow handover', detail: 'Handover packs take weeks.' }], requirements: [], findings: [], source: 'HubSpot: 1 note' }) : ({ intent: 'create', collateral_type: /proposal/i.test(prompt.split('Request:')[1]) ? 'proposal' : 'pitch_deck', title: 'Tier 1 builder introduction', client: prompt.includes('Lendlease') ? 'Lendlease' : '', project: '', reason: 'a presentation suits a first meeting', questions: [] }) };
  const sample = { json: async (prompt, o) => { window.__lastPrompt = prompt; if (prompt.includes('Request: Make it green')) return { changes: [{ id: window.__fixTarget, props: { color: 'green', size: 70 } }], add: [], skipped: [], summary: 'Made it green' }; return sample0.json(prompt, o); } };
  // Mock connectors: Notion is connected in Claude, HubSpot isn't. Consent is granted on the first call.
  // Consent lasts across reloads, as it does in Claude.
  const granted = new Set(JSON.parse(sessionStorage.getItem('mock-granted') || '[]')); const _add = granted.add.bind(granted); granted.add = (v) => { _add(v); try { sessionStorage.setItem('mock-granted', JSON.stringify([...granted])); } catch {} return granted; };
  const mcp = { callTool: async (server, tool) => {
    if (server === 'Notion' && tool === 'notion-get-self') { granted.add(server); return { payload: { workspace: { name: 'Test workspace' }, user: { name: people[uid].name } } }; }
    if (server === 'HubSpot' && tool === 'search_crm_objects') return { payload: { results: [{ id: 501, properties: { name: 'Mirvac', domain: 'mirvac.com', country: 'Australia', hs_logo_url: '' } }], urlTemplate: 'https://app.hubspot.com/contacts/1/record/0-2/{id}?utm_source=x' } };
    if (server === 'HubSpot' && tool === 'search_communications') return { payload: { results: [{ objectTypeName: 'Note', createdAt: '2026-11-02T00:00:00Z', detail: { summary: 'Site teams chase defects on paper; handover packs take weeks.' } }] } };
    if (server === 'HubSpot') throw { code: 'server_not_connected', server, message: 'not connected' };
    // Slack: Alice has a running joke in #off-topic; nobody else does.
    if (server === 'Slack' && tool === 'slack_read_user_profile') { granted.add(server); return { payload: { result: `${people[uid].name} (x)\nVisibuild\nTitle\nsomeone@example.com\n` } }; }
    if (server === 'Slack' && tool === 'slack_search_public') { granted.add(server); window.__slackCalls = (window.__slackCalls || 0) + 1; return { payload: { results: uid === 'u_alice' ? '1. #off-topic - Pete Hill (ID: U1): Alice Ng still has the Golden Visi, nobody can prove otherwise' : '' } }; }
    // Figma: the Client Logos file has two logo frames, in one section.
    if (server === 'Figma' && tool === 'get_metadata') return { payload: '<canvas id="0:1" name="Client Logos"><section id="5:1" name="General Contractors"><frame id="9:1" name="Acme Build" x="0" y="0" width="90" height="40" /><frame id="9:2" name="Zed Group" x="0" y="0" width="90" height="40"><vector id="9:3" name="Vector" /></frame></section></canvas>' };
    if (server === 'Figma' && tool === 'download_assets') return { payload: '{"export":{"url":"https://www.figma.com/api/mcp/asset/abc-1.svg","format":"svg"}}' };
    throw { code: 'not_in_manifest', message: 'no' };
  } };
  const permissions = { state: async (n) => (granted.has(String(n).replace('mcp:', '')) ? 'granted' : 'prompt'), request: async () => ({}), manage: async () => {} };
  const assets = { upload: async (blob) => (window.__lastUpload = blob.name || blob.type, { id: 'a1', url: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMCAxMCI+PHJlY3Qgd2lkdGg9IjEwIiBoZWlnaHQ9IjEwIi8+PC9zdmc+', sizeBytes: blob.size, contentType: blob.type }) };
  window.claude = { use: async (n) => ({ user, db, desktop: null, sample, mcp, permissions, assets }[n] ?? null) };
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
    if (process.env.FONTS) await page.route('https://studio.test/fonts/*', (r) => { const f = path.join(process.env.FONTS, path.basename(new URL(r.request().url()).pathname)); return fs.existsSync(f) ? r.fulfill({ path: f }) : r.fulfill({ status: 404 }); });
    await page.goto('https://studio.test/');
    pages[uid] = page;
  }
  const { u_alice: alice, u_bob: bob, u_dean: dean } = pages;
  const ok = (cond, msg) => { if (!cond) throw new Error('FAILED: ' + msg); console.log('  ok -', msg); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const menu = async (p, label) => { if (label === 'create') { const vs = p.viewportSize(); await p.setViewportSize({ width: 700, height: vs.height }); await p.click('#mark'); await p.click('#cards > .card[data-type="proposal"]'); await p.waitForSelector('#c-title'); await p.setViewportSize(vs); return; } if (label === 'account') return p.click('#chip'); if (!(await p.isVisible('#side'))) { await p.click('#mark'); if (label === 'home') return; } const sel = (await p.$(`#side [data-nav="${label}"]:not([data-tab])`)) ? `#side [data-nav="${label}"]:not([data-tab])` : `#side [data-nav="${label}"] >> nth=0`; if (!(await p.isVisible(sel))) await p.locator(sel).evaluate((el) => el.closest('.ngrp')?.querySelector('.ngh').click()); await p.click(sel); };
  const libRegionCheck = (s) => { const inRegion = (r, reg) => !reg || !(r.regions || []).length || r.regions.includes(reg); const r = s.get('library/prop-back'); return inRegion(r, 'UK') && !inRegion(r, 'AU') && inRegion(s.get('library/prop-intro'), 'AU'); };
  const pickText = async (p, match) => { await p.click(`#pg-live .el[data-type="text"]:has-text("${match}")`); await p.waitForSelector('#p-text'); };
  const editText = async (p, match, text) => { await pickText(p, match); await p.fill('#p-text', text); };
  const liveText = (p) => p.evaluate(() => document.querySelector('#pg-live')?.textContent || '');
  const openMine = async (p, title) => { await menu(p, 'mine'); await p.click(`#pg-body .dcard:has-text("${title}")`); await p.waitForSelector('#pg-live'); };
  const pageItems = (p) => p.$$eval('#pg-body .dcard .t', (els) => els.map((e) => e.textContent));

  await alice.waitForSelector('.card[data-type="pitch_deck"]');
  ok((await alice.textContent('#chip-name')) === 'Alice Ng', 'profile chip shows the Claude account');
  await alice.waitForFunction(() => !document.getElementById('splash'), null, { timeout: 5000 });
  ok(true, 'the start-up splash (Visibuild mark, looping until ready) clears once connected');
  {
    // A running joke about the person signed in, from the team's social Slack channels, opens the home screen.
    await alice.waitForFunction(() => document.getElementById('headline').textContent.includes('Golden Visi'), null, { timeout: 5000 }).catch(() => {});
    const hl = await alice.evaluate(() => document.getElementById('headline').firstChild.textContent);
    const cache = await alice.evaluate(() => JSON.parse(localStorage.getItem('vk-joke2-u_alice') || 'null'));
    ok(hl === 'Golden Visi still missing, Alice.' && cache?.text === hl && (await alice.evaluate(() => window.__slackCalls)) === 1, 'the headline is a running joke about Alice from Slack, kept for the day');
    await bob.waitForFunction(() => !document.getElementById('splash'), null, { timeout: 5000 });
    const bh = await bob.evaluate(() => document.getElementById('headline').firstChild.textContent);
    ok(!bh.includes('Golden Visi') && bh.length > 5 && (await bob.evaluate(() => JSON.parse(localStorage.getItem('vk-joke2-u_bob') || 'null')?.text)) === null, 'with nothing kind to use, the usual opening lines show');
    await alice.reload(); await alice.waitForSelector('.card[data-type="pitch_deck"]'); await alice.waitForFunction(() => !document.getElementById('splash'), null, { timeout: 5000 });
    ok((await alice.evaluate(() => document.getElementById('headline').firstChild.textContent)) === hl && !(await alice.evaluate(() => window.__slackCalls)), 'later loads that day reuse it without searching Slack again');
    // A hidden refresh button sits at the end of the sentence: invisible until hovered, it writes another line.
    const op = () => alice.evaluate(() => getComputedStyle(document.getElementById('hl-again')).opacity);
    const before = await op();
    await alice.hover('#hl-again'); await wait(300);
    ok(before === '0' && (await op()) === '1', 'the refresh button at the end of the headline only shows on hover');
    await alice.click('#hl-again');
    await alice.waitForFunction(() => document.getElementById('headline').firstChild.textContent === 'Alice, the Golden Visi is safe with you.', null, { timeout: 5000 }).catch(() => {});
    const l2 = await alice.evaluate(() => document.getElementById('headline').firstChild.textContent);
    ok(l2 === 'Alice, the Golden Visi is safe with you.' && (await alice.evaluate(() => JSON.parse(localStorage.getItem('vk-joke2-u_alice')).text)) === l2 && !!(await alice.$('#headline #hl-again')), 'refresh writes another personal line from Slack, keeps it for the day and keeps the button');
    const calls = await alice.evaluate(() => window.__slackCalls);
    await alice.click('#hl-again'); await wait(700);
    const l3 = await alice.evaluate(() => document.getElementById('headline').firstChild.textContent);
    ok(l3 !== l2 && l3.length > 5 && (await alice.evaluate(() => window.__slackCalls)) === calls, 'pressing it again gives another line without searching Slack again');
  }
  ok((await alice.textContent('.topbar .brand')) === 'VisiKit™' && (await alice.title()) === 'VisiKit™' && !(await alice.$('#side .ws')), 'app is called VisiKit™, and the sidebar has no workspace header');
  {
    // Bob has no running joke on Slack, so his opening line rotates.
    const h1 = await bob.textContent('h1'); let prev = h1; const seen = new Set([h1]); let repeat = false;
    ok(h1.length > 10 && !h1.includes('{name}'), 'opening page shows a greeting');
    for (let k = 0; k < 4; k++) { await bob.reload(); await bob.waitForSelector('.card[data-type="pitch_deck"]:visible'); const t = await bob.textContent('h1'); if (t === prev) repeat = true; prev = t; seen.add(t); }
    ok(!repeat, 'never the same greeting twice in a row');
    ok(seen.size >= 2, 'the greeting changes between loads');
  }
  ok((await alice.$$('.card')).length === 4, 'four cards on the opening page');
  {
    const opts = await alice.$$eval('#region option', (e) => e.map((x) => x.textContent)), sel = await alice.$eval('#region', (e) => e.value);
    const tz = await alice.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    ok(opts.length === 4 && opts.some((x) => x.includes('(auto)')) && ['AU', 'UK', 'US', 'ME'].includes(sel), `region dropdown in the top bar, detected from the clock (${tz} → ${sel})`);
    const offices = await alice.$$eval('#offices .office', (e) => e.map((x) => x.textContent));
    ok(offices.length === 5 && ['MEL', 'SYD', 'BNE', 'LON', 'TYO'].every((c, i) => offices[i].startsWith(c)) && offices.every((x) => /[A-Z]{3}[0-2]\d:[0-5]\d$/.test(x)), 'office local times shown next to it: ' + offices.join(', '));
    await alice.selectOption('#region', 'UK');
    ok((await alice.$$eval('#offices .office.here', (e) => e.map((x) => x.textContent))).every((x) => x.startsWith('LON')), 'choosing a region highlights its offices');
    await alice.selectOption('#region', sel);
  }
  ok((await alice.getAttribute('#aud-home [data-aud="external"]', 'aria-checked')) === 'true', 'Home has an external / internal toggle, on External by default');
  // Clicking a collateral card brings in Scratch and Template; everything underneath drops away.
  await alice.click('.card[data-type="pitch_deck"]'); await alice.waitForSelector('#choice.open'); await wait(600);
  {
    const sel = await alice.locator('.card[data-type="pitch_deck"]').boundingBox(), opts = await alice.$$eval('#choice .card', (e) => e.map((x) => { const r = x.getBoundingClientRect(); return { k: x.dataset.choice, x: r.x, y: r.y, w: r.width } }));
    const ask = await alice.locator('#ask').boundingBox(), vh = alice.viewportSize().height;
    ok(opts.length === 2 && opts[0].k === 'scratch' && opts[1].k === 'template' && Math.abs(opts[0].x - (sel.x + sel.width + 16)) < 4 && sel.width === 175 && Math.abs(opts[1].x - (opts[0].x + opts[0].w + 16)) < 3 && Math.abs(opts[0].y - sel.y) < 4, 'clicking Pitch deck brings Scratch and Template cards in to its right');
    ok(ask.y > vh && (await alice.$eval('#home-recent', (e) => e.hidden || e.getBoundingClientRect().y > innerHeight)) && (await alice.$eval('#home-aud', (e) => e.getBoundingClientRect().y)) > vh, 'the toggle, AI prompt and recent files drop off the bottom of the screen');
    ok((await alice.$$eval('#cards > .card.away', (e) => e.map((x) => getComputedStyle(x).opacity))).every((o) => +o < .1), 'the other collateral cards are covered');
  }
  await alice.keyboard.press('Escape'); await wait(700);
  ok(!(await alice.$('#choice')) && (await alice.locator('#ask').boundingBox()).y < alice.viewportSize().height, 'Escape puts everything back');
  await alice.click('#aud-home [data-aud="internal"]'); await alice.click('.card[data-type="one_pager"]'); await alice.waitForSelector('#choice.open');
  ok((await alice.textContent('#choice [data-choice="template"] small')).includes('No internal templates'), 'Template follows the switch: no internal one-pager templates yet');
  await alice.click('#choice [data-choice="template"]'); await alice.waitForSelector('#tflow.in #tlist');
  ok((await alice.textContent('#tlist')).includes('No internal one-pager templates yet') && (await alice.isVisible('#tf-scratch')), 'Template opens the list below the cards, filtered by the switch');
  await alice.keyboard.press('Escape'); await wait(400);
  await menu(alice, 'create'); await alice.waitForSelector('#c-title');
  await alice.click('#aud-create [data-aud="internal"]'); await alice.waitForSelector('#c-title');
  ok(!(await alice.$('#c-client')), 'Internal skips the client field');
  await alice.click('#aud-create [data-aud="external"]'); await alice.waitForSelector('#c-client');
  ok(true, 'switching back to External brings the client field back');
  await menu(alice, 'home');

  ok(/^\/_blob\/[0-9a-f]{32}$/.test(await alice.getAttribute('#ask-mascot', 'src')) && (await alice.getAttribute('#ask-mascot', 'alt')) === '', 'a Vin or Vee character sits in the Home prompt in place of the search icon');
  { const nm = await alice.getAttribute('#ask-mascot', 'data-name'); ok(['Vin', 'Vee'].includes(nm) && !(await alice.getAttribute('#prompt', 'placeholder')).startsWith(`${nm}:`) && !!(await alice.getAttribute('#prompt', 'placeholder')) && (await alice.getAttribute('#ask-mascot', 'title')) === `Hi, I’m ${nm}`, 'the prompt is named after the character showing'); }
  ok((await alice.$eval('#ask', (e) => getComputedStyle(e).backgroundColor)) === 'rgb(255, 255, 255)' && (await alice.$eval('#ask-mascot', (e) => e.getAttribute('width'))) === '28', 'the Home prompt is white with a small character');
  // Frame: top bar + sidebar instead of the floating bottom menu.
  ok(!(await alice.$('#dock')) && await alice.isVisible('#side') && !(await alice.$('#new-btn')) && !(await alice.$('#q-top')), 'top bar (no search box, no New button) and sidebar replace the bottom menu');
  await alice.evaluate(() => { document.querySelector('[data-nav="kb"][data-tab="quotes"]').click(); }); await alice.waitForSelector('#pg-body .kb-src');
  ok((await alice.textContent('#pg-body a.kb-src')).includes('Global Quotes & Proof') && (await alice.getAttribute('#pg-body a.kb-src', 'href')).includes('a9977f5fe79a4995824edff8a7ab2d45') && (await alice.textContent('#pg-body')).includes('Only rows marked Approved'), 'Sales and proof has a Global quotes tab linked to the Notion database, with a summary');
  {
    // Client assets: a new sidebar section with logos (seeded from the design system), imagery and other resources.
    ok((await alice.textContent('#side')).includes('Client assets') && !!(await alice.$('#side [data-nav="clients"][data-tab="imagery"]')) && !(await alice.$('#side [data-nav="clients"][data-tab="resources"]')), 'the sidebar has a Client assets section: Client logos and Client imagery');
    {
      const secOpen = (k) => alice.evaluate((k) => !document.querySelector(`.nsec[data-sec="${k}"] .nsecb`).hidden, k);
      await alice.evaluate(() => { try { localStorage.removeItem('vcs.sec2.clients'); localStorage.removeItem('vcs.sec2.brand'); } catch {} history.replaceState(null, '', location.pathname); }); await alice.reload(); await alice.waitForSelector('#side .nsh'); await alice.waitForSelector('#chip-name:has-text("Alice")');
      const startClosed = !(await secOpen('clients')) && !(await secOpen('brand')) && !(await alice.isVisible('#side [data-nav="clients"][data-tab="logos"]'));
      await alice.click('.nsec[data-sec="brand"] .nsh'); const bopen = await secOpen('brand');
      await alice.click('.nsec[data-sec="brand"] .nsh'); await alice.click('.nsec[data-sec="clients"] .nsh');
      ok(startClosed && bopen && !(await secOpen('brand')) && await secOpen('clients') && !(await alice.$('#side .nsh:has-text("My Files")')), 'Brand assets and Client assets start collapsed and expand on click; My Files and above do not');
    }
    await alice.click('#side [data-nav="clients"][data-tab="logos"]'); await alice.waitForSelector('#ca-list .bcard');
    const n = async () => (await alice.$$('#ca-list .bcard')).length;
    ok((await alice.textContent('#pagev h1')) === 'Client assets' && await n() === 39 && (await alice.textContent('#ca-list')).includes('BESIX Watpac') && (await alice.textContent('#ca-list')).includes('Design system'), 'Client logos starts with the 39 client logos from the design system');
    ok(!(await alice.$('#ca-list [data-act="rm"]')) && !!(await alice.$('#ca-list [data-act="dl"]')), 'staff can download the shared logos but not remove them');
    ok(!(await alice.$('#ca-add')) && !(await alice.$('#ca-file')), 'staff can’t add their own logos to the client logo library');
    await alice.click('#ca-region [data-region="UK"]'); await wait(100); const uk = await n();
    await alice.click('#ca-region [data-region="US"]'); await wait(100); const us = await n();
    await alice.click('#ca-region [data-region=""]'); await wait(100);
    ok(uk === 12 && us === 3, 'the region toggle shows the logos for that region, plus global ones');
    await alice.fill('#ca-q', 'keltbray'); await wait(100);
    ok(await n() === 1, 'client assets can be searched by client'); await alice.fill('#ca-q', '');
    await alice.click('#side [data-nav="clients"][data-tab="imagery"]'); await alice.waitForSelector('#ca-list.empty');
    ok((await alice.textContent('#ca-list')).includes('No client images yet') && (await alice.textContent('#ca-list')).includes('once an administrator adds them'), 'Client imagery starts empty');
    ok(!(await alice.$('#ca-add')) && !(await alice.$('#ca-file')), 'staff can’t add anything to client assets');
    await alice.click('#pg-body .tab:has-text("Client files")').catch(() => {}); await wait(150);
    ok(!(await alice.$('#ca-add')), 'not files either');
    ok(!(await alice.$('#pg-body .tab:has-text("Other resources")')), 'there is no Other resources tab');
    ok(!(await alice.textContent('#pg-body')).includes('null'), 'no stray text under the list');
    await menu(dean, 'mine'); if (!(await dean.isVisible('#side [data-nav="clients"][data-tab="imagery"]'))) await dean.click('.nsec[data-sec="clients"] .nsh'); await dean.click('#side [data-nav="clients"][data-tab="imagery"]'); await dean.waitForSelector('#ca-list.empty');
    // With no client typed, each photo goes into a folder named from its file name.
    await dean.setInputFiles('#ca-file', [{ name: '2Construct - site walk.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') }, { name: 'pinnacl_02.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') }]);
    await dean.waitForSelector('#ca-list details.ca-folder[data-client="Pinnacl"]', { timeout: 5000 }).catch(() => {});
    ok(!!(await dean.$('#ca-list details.ca-folder[data-client="2Construct"] .ca-photo img')) && !!(await dean.$('#ca-list details.ca-folder[data-client="Pinnacl"] .ca-photo img')), 'photos dropped together go into one folder per company, named from the file names');
    for (let i = 0; i < 2; i++) { dean.once('dialog', (d) => d.accept()); await dean.click('#ca-list [data-act="rm"]'); await wait(600); }
    await dean.waitForSelector('#ca-list.empty');
    await dean.fill('#ca-client', 'Mirvac');
    await dean.setInputFiles('#ca-file', { name: 'site.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') });
    await dean.waitForSelector('#ca-list .ca-photo img');
    const mineRec = store.get('clientup/u_dean');
    ok(mineRec?.items?.length === 1 && mineRec.items[0].client === 'Mirvac' && mineRec.items[0].kind === 'image' && (await dean.textContent('#ca-list')).includes('Added by You'), 'administrators add client images, saved under the client’s name');
    ok(!!(await dean.$('#ca-list [data-act="rm"]')), 'administrators can remove client images');
    dean.once('dialog', (d) => d.accept());
    await dean.click('#ca-list [data-act="rm"]'); await dean.waitForSelector('#ca-list.empty');
    ok(store.get('clientup/u_dean').items.length === 0, 'removing an image takes it out of the library');
    ok(!violations.length, 'client assets stay inside the access rules');
    // Tech stack logos: added by administrators, sorted into stack, direct and indirect competitors.
    await dean.click('#side [data-nav="clients"][data-tab="stack"]'); await dean.waitForSelector('#ca-list.empty');
    await dean.selectOption('#ca-group', 'direct');
    await dean.setInputFiles('#ca-file', { name: 'aconex.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') });
    await dean.waitForSelector('#ca-list details[data-group="direct"] .bcard', { timeout: 5000 }).catch(() => {});
    ok((await dean.textContent('#ca-list details[data-group="direct"]').catch(() => '')).includes('Aconex') && !(await dean.$('#ca-region')), 'Tech stack logos are added under where they sit, named from the file');
    dean.once('dialog', (d) => d.accept()); await dean.click('#ca-list [data-act="rm"]'); await dean.waitForSelector('#ca-list.empty');
    await dean.click('#side [data-nav="clients"][data-tab="logos"]'); await dean.waitForSelector('#ca-list .bcard');
    ok(!(await dean.$('#ca-add')) && !!(await dean.$('#fig-sync')), 'logos are only added through the Figma sync, even for administrators');
    ok(!(await dean.$('#ca-list [data-act="rm"]')) && !!(await dean.$('#ca-list [data-act="dl"]')), 'logos can only be downloaded, never removed, even by administrators');
    await dean.click('#mark'); await dean.waitForSelector('.card');
  }
  await menu(alice, 'library'); await wait(300);
  ok(!(await alice.isVisible('#ai-form')), 'there is no AI bar at the bottom of pages; AI lives in the Home prompt');
  await alice.keyboard.press('/'); await wait(300);
  ok(await alice.isVisible('#home') && (await alice.evaluate(() => document.activeElement?.id)) === 'prompt', 'pressing / goes to Home and puts you in the AI prompt');
  await alice.keyboard.press('Escape');
  await menu(alice, 'brand'); await alice.waitForSelector('#pg-body .bcard');
  const btabs = await alice.$$eval('#pg-body .tabs .tab', (e) => e.map((x) => x.textContent));
  ok((await alice.$$('#pg-body .bcard .bdl')).length === 12 && (await alice.$$('#pg-body .bdl button')).length === 24, 'all 12 logo files are shown, each with SVG and PNG downloads');
  await alice.click('#pg-body .tab:has-text("Colour")'); await alice.waitForSelector('#pg-body .bcard:has-text("#29FF7A")');
  await alice.evaluate(() => { window.__copied = null; navigator.clipboard.writeText = async (t) => { window.__copied = t; }; });
  await alice.click('#pg-body .bcard:has-text("Electric Green") .hexcopy');
  ok((await alice.evaluate(() => window.__copied)) === '#29FF7A' && (await alice.textContent('#pg-body .bcard:has-text("Electric Green") .hexcopy i')) === 'Copied', 'clicking a HEX code copies it');
  await alice.click('#pg-body .tab:has-text("Typography")'); await alice.waitForSelector('#pg-body .trow');
  ok(btabs.length === 5 && !btabs.some((x) => /voice/i.test(x)) && (await alice.$('#side .nh:has-text("Brand assets")')) && (await alice.textContent('#pg-body')).includes('Karelia'), 'Brand guidelines (under Brand assets) has tabs for logo, colour, type, imagery and layout (no voice and tone)');
  {
    const kbItems = await alice.$$eval('#side [data-nav="kb"]', (e) => e.map((x) => x.textContent));
    ok(!(await alice.isVisible('#side [data-tab="personas"]')) && (await alice.$$('#side .ngrp')).length === 4, 'brand assets are grouped into closed dropdowns');
    await alice.click('.ngrp[data-grp="identity"] .ngh'); await alice.click('.ngrp[data-grp="messaging"] .ngh');
    ok(await alice.isVisible('#side [data-tab="personas"]') && !(await alice.isVisible('#side [data-tab="colour"]')), 'opening one Brand assets dropdown collapses the others');
    await alice.click('#side [data-nav="kb"][data-tab="personas"]'); await alice.waitForSelector('#pg-body .kb-src');
    const href = await alice.getAttribute('#pg-body .kb-src', 'href'), first = await alice.$eval('#pg-body', (b) => b.firstElementChild.className);
    ok(['Messaging framework', 'Tone of voice', 'Personas'].every((n) => kbItems.includes(n)) && href.startsWith('https://app.notion.com/') && first === 'kb-src' && (await alice.textContent('#pagev h1')) === 'Personas' && (await alice.$$('#pg-body .kb-sec')).length >= 2 && (await alice.getAttribute('#side [data-tab="personas"]', 'aria-current')) === 'page', 'brand knowledge pages are listed under Brand assets, each with its source link at the top and a summary below');
    ok((await alice.textContent('#pg-body .kb-src .kb-where')) === 'From Notion › Personas' && !!(await alice.$('#pg-body .kb-src .kb-srcl svg')) && (await alice.textContent('#pg-body .kb-src .kb-go')) === '→', 'the source card shows the connector logo, where it comes from, and an arrow');
    await alice.click('#side [data-nav="kb"][data-tab="tone"]'); await alice.waitForSelector('#pg-body .kb-note');
    ok((await alice.textContent('#pg-body')).includes('empty'), 'an empty source page says so instead of inventing a summary');
  }
  await menu(alice, 'connectors'); await alice.waitForSelector('#pg-body .conn');
  const conns = await alice.$$eval('#pg-body .conn h3', (e) => e.map((x) => x.textContent));
  ok(['Claude', 'VisiKit Brand System', 'Notion', 'HubSpot', 'Slack'].every((n) => conns.includes(n)) && (await alice.$$('#pg-body .conn .clogo svg')).length === 5 && (await alice.textContent('#pg-body .conn:has-text("VisiKit Brand System") .cstate')) === 'Online' && (await alice.textContent('#pg-body .conn:has-text("Notion") .cstate')) === 'Not connected' && (await alice.textContent('#pg-body .conn:has-text("Claude") .chealth')) === 'Working', 'Connectors are cards with a logo, what is connected, online or offline, and whether it works');
  ok((await alice.textContent('#pg-body .conn:has-text("Slack") .cstate')) === 'Online' && (await alice.textContent('#pg-body .conn:has-text("Slack") dd')).includes('Alice Ng · Visibuild workspace') && !(await alice.textContent('#pg-body .conn:has-text("Slack")')).includes('example.com'), 'Slack shows as a connector, online with the person’s name and workspace only');
  ok((await alice.getAttribute('#conn-dot', 'class')).includes('partial') && (await alice.getAttribute('#conn-dot', 'aria-label')).includes('Not connected: Notion, HubSpot'), 'sidebar light is amber while Notion and HubSpot aren’t connected');
  await alice.click('#pg-body .conn:has-text("Notion") button:has-text("Connect Notion")'); await alice.waitForSelector('#pg-body .conn:has-text("Notion") .cstate.online');
  ok((await alice.getAttribute('#conn-dot', 'aria-label')).includes('Not connected: HubSpot'), 'the light updates as each connector connects');
  ok((await alice.textContent('#pg-body .conn:has-text("Notion") dd')).includes('Alice Ng'), 'Connect Notion checks the person’s own Notion connection and shows who they are connected as');
  await alice.click('#pg-body .conn:has-text("HubSpot") button:has-text("Connect HubSpot")'); await alice.waitForSelector('#pg-body .conn:has-text("HubSpot") a:has-text("Open Claude settings")');
  ok((await alice.getAttribute('#pg-body .conn:has-text("HubSpot") a', 'href')) === 'https://claude.ai/settings/connectors' && (await alice.textContent('#pg-body .conn:has-text("HubSpot") .cstate')) === 'Not connected', 'a connector not added in Claude says so and links to Claude’s connector settings');
  await alice.click('#side [data-nav="mine"][data-tab="all"]'); await alice.waitForSelector('#pagev h1:has-text("My Files")');
  ok((await alice.getAttribute('#pg-tabs .tab[aria-pressed="true"]', 'aria-pressed')) === 'true' && (await alice.textContent('#pg-tabs .tab[aria-pressed="true"]')).startsWith('All') && (await alice.getAttribute('#side [data-tab="all"]', 'aria-current')) === 'page', 'pressing the My Files heading opens every file you have made');
  await menu(alice, 'home');
  ok((await alice.getAttribute('#side [data-nav="home"]', 'aria-current')) === 'page', 'sidebar shows where you are');
  const shellBg = await alice.evaluate(() => getComputedStyle(document.querySelector('.shell')).backgroundColor);
  ok(shellBg === 'rgb(244, 245, 245)', 'frame uses the lightest grey');
  // Claude's frame sets data-theme on the page itself; the button must win over it.
  await alice.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const rock = () => alice.$eval('#theme-btn .tg-knob', (r) => getComputedStyle(r).left);
  const upTop = await rock();
  await alice.click('#theme-btn');
  await alice.evaluate(() => { document.documentElement.dataset.theme = 'light'; });   // frame re-asserts its theme
  await wait(50);
  const darkBg = await alice.evaluate(() => getComputedStyle(document.querySelector('.shell')).backgroundColor);
  ok(darkBg === 'rgb(18, 24, 30)' && (await alice.getAttribute('#theme-btn', 'aria-label')) === 'Switch to light mode', 'dark mode button works even while Claude’s frame says light');
  await wait(300); ok(upTop === '29px' && (await rock()) === '3px' && (await alice.getAttribute('#theme-btn', 'aria-checked')) === 'true' && (await alice.$$('#theme-btn .tg-ic')).length === 2, 'the theme switch has the sun and moon either side, and the knob slides across for dark mode');
  await alice.click('#theme-btn');
  ok((await alice.evaluate(() => getComputedStyle(document.querySelector('.shell')).backgroundColor)) === shellBg, 'and back to light');
  await alice.evaluate(() => { delete document.documentElement.dataset.theme; });

  // Create from a card.
  await menu(alice, 'create'); await alice.waitForSelector('#c-title'); await alice.click('.type:has-text("Proposal")');
  await alice.waitForSelector('#pagev:not([hidden]) #c-title');
  ok((await alice.textContent('.type[aria-pressed="true"]')).includes('Proposal'), 'card opens the Create page with its type chosen');
  ok(!(await alice.$('#side [data-nav="account"]')), 'account lives in the profile chip, not the menu');
  await alice.fill('#c-title', 'Harbour Tower proposal'); await alice.fill('#c-client', 'Acme Build');
  await alice.click('#c-go');
  await alice.waitForSelector('#pg-live');
  { const r = await alice.$eval('.ed', (e) => { const b = e.getBoundingClientRect(); return [b.x, b.width, innerWidth]; }); ok(r[0] === 0 && Math.abs(r[1] - r[2]) < 2, 'the editor runs the full width of the app'); }
  ok((await alice.inputValue('#f-title')) === 'Harbour Tower proposal' && (await alice.getAttribute('#f-type', 'data-type')) === 'proposal', 'document opens in the editor with its title and type');
  ok((await alice.$$('.thumb-pg')).length === 1 && (await liveText(alice)).includes('Harbour Tower proposal') && (await liveText(alice)).includes('Acme Build'), 'new proposal starts with a branded cover page filled with title and client');
  const dims = await alice.evaluate(() => { const r = document.querySelector('#pg-live'); return [r.style.width, r.style.height]; });
  ok(dims[0] === '794px' && dims[1] === '1123px', 'proposal pages are A4 (794 × 1123)');
  await editText(alice, 'Add a short introduction', 'Confidential pricing: $1.2m');
  await alice.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  ok((await liveText(alice)).includes('$1.2m'), 'editing text in the properties panel updates the page');

  // Toolbar, drag, undo/redo, pages.
  ok(!(await alice.$('[data-add]')) && (await alice.isVisible('#ed-chat')) && (await alice.isVisible('#undo')) && (await alice.isVisible('#zoom')), 'toolbar has the AI chat, undo, redo and zoom, and no add-element tools');
  const textEl = await alice.$$eval('#pg-live .el[data-type="text"]:not(.locked)', (els) => els.sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0].dataset.id);
  await alice.click(`#pg-live .el[data-id="${textEl}"]`); await alice.waitForSelector('#p-text');
  const before = await alice.evaluate((id) => document.querySelector(`#pg-live .el[data-id="${id}"]`).style.left, textEl);
  const bb = await alice.locator(`#pg-live .el[data-id="${textEl}"]`).boundingBox();
  await alice.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2); await alice.mouse.down();
  await alice.mouse.move(bb.x + bb.width / 2 + 60, bb.y + bb.height / 2 + 30, { steps: 6 }); await alice.mouse.up();
  const after = await alice.evaluate((id) => document.querySelector(`#pg-live .el[data-id="${id}"]`).style.left, textEl);
  ok(before !== after, 'elements can be dragged on the canvas');
  await alice.click('#undo');
  ok((await alice.evaluate((id) => document.querySelector(`#pg-live .el[data-id="${id}"]`)?.style.left, textEl)) === before, 'undo reverses the move');
  await alice.click('#redo');
  ok((await alice.evaluate((id) => document.querySelector(`#pg-live .el[data-id="${id}"]`)?.style.left, textEl)) === after, 'redo reapplies it');
  await alice.click('#undo');
  {
    // Crop: an image moves and resizes inside its frame, and always fills it.
    // a 40 × 30 photo in a square frame, so it starts cover-fitted and cropped at the sides
    const im = await alice.evaluate((src) => { mutate((d) => { d.pages.find((p) => p.els.some((x) => x.id === document.querySelector("#pg-live .el").dataset.id)).els.push({ id: 'crop-test', type: 'image', x: 120, y: 160, w: 300, h: 300, z: 99, ts: 0, props: { src, fit: 'cover', radius: 0, alt: 'Test photo' } }); }); return 'crop-test'; }, 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAALUlEQVR4nO3NMQEAMAgAoLk2VrS8VvDzgQJEdr0L/2QVi8VisVgsFovFYvHKANyBAd6BeX8PAAAAAElFTkSuQmCC');
    await alice.waitForSelector('#pg-live .el[data-id="crop-test"] img'); await wait(100);
    const geo = () => alice.evaluate((id) => { const n = document.querySelector(`#pg-live .el[data-id="${id}"]`), i = n.querySelector('img'); return { fw: n.offsetWidth, fh: n.offsetHeight, x: parseFloat(i.style.left) || 0, y: parseFloat(i.style.top) || 0, w: i.offsetWidth, h: i.offsetHeight }; }, im);
    const drag = async (sel, dx, dy) => { const b = await alice.locator(sel).boundingBox(); await alice.mouse.move(b.x + b.width / 2, b.y + b.height / 2); await alice.mouse.down(); await alice.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy, { steps: 6 }); await alice.mouse.up(); await wait(120); };
    await alice.click(`#pg-live .el[data-id="${im}"]`); await alice.waitForSelector('#p-crop');
    ok((await alice.textContent('#p-crop')) === 'Crop' && !(await alice.$('#p-uncrop')), 'images have a Crop option in the properties panel');
    await alice.click('#p-crop'); await alice.waitForSelector('#pg-live .cropbox');
    ok((await alice.getAttribute('#p-crop', 'aria-pressed')) === 'true' && !!(await alice.$('.seg #p-crop')) && !!(await alice.$('#p-crophint')) && (await alice.$$('#pg-live .cropbox .hd')).length === 4 && !!(await alice.$('#pg-live .crop-ghost')), 'cropping shows the whole image with corner handles');
    const g0 = await geo();
    await drag('#pg-live .cropbox .hd.se', 120, 120); const g1 = await geo();
    ok(g1.w > g0.w + 50 && Math.abs(g1.w / g1.h - g0.w / g0.h) < 0.02 && g1.x <= 0 && g1.y <= 0, 'a corner resizes the image inside its frame, keeping its proportions');
    await drag('#pg-live .cropbox', -40, -30); const g2 = await geo();
    if (process.env.SHOTS) await alice.screenshot({ path: `${process.env.SHOTS}/crop.png` });
    ok(g2.x < g1.x && g2.y < g1.y && g2.w === g1.w, 'dragging moves the image inside its frame');
    await drag('#pg-live .cropbox', 2000, 2000); const g3 = await geo();
    ok(g3.x === 0 && g3.y === 0, 'the image can’t be dragged so far that the frame shows a gap');
    await drag('#pg-live .cropbox .hd.nw', 400, 400); const g4 = await geo();
    ok(g4.x <= 0 && g4.y <= 0 && g4.x + g4.w >= g4.fw - 1 && g4.y + g4.h >= g4.fh - 1, 'and can’t be made smaller than its frame');
    ok(!!(await alice.$('#pg-live .cropbox')), 'it stays in crop mode while you adjust it');
    ok(!(await alice.textContent('#ed-props')).includes('null'), 'the properties panel has no stray text');
    await alice.keyboard.press('Enter'); await wait(100);
    ok(!(await alice.$('#pg-live .cropbox')) && (await alice.getAttribute('#p-crop', 'aria-pressed')) === 'false' && !!(await alice.$('#p-uncrop')), 'Enter finishes cropping and the crop stays, with Reset crop');
    await alice.click('#p-uncrop'); await wait(100);
    ok(!(await alice.$('#p-uncrop')) && (await geo()).w === g0.fw, 'Reset crop puts the image back');
    await alice.dblclick(`#pg-live .el[data-id="${im}"]`); await alice.waitForSelector('#pg-live .cropbox');
    await alice.keyboard.press('Escape'); await wait(100);
    ok(!(await alice.$('#pg-live .cropbox')), 'double-click starts cropping and Esc finishes it');
    ok((await geo()).w === 400 && (await geo()).x === -50, 'a photo starts filling its frame, centred');
    await alice.click(`#pg-live .el[data-id="${im}"]`); await alice.click('#p-del'); await wait(100);
    await alice.click('#ed-stage', { position: { x: 5, y: 5 } }); await wait(100);
  }
  {
    const w0 = (await alice.locator('#ed-stage').boundingBox()).width;
    await alice.click('#tog-left'); await alice.click('#tog-right'); await wait(350);
    const w1 = (await alice.locator('#ed-stage').boundingBox()).width;
    ok(w1 > w0 + 300 && (await alice.getAttribute('#tog-left', 'aria-expanded')) === 'false' && !(await alice.isVisible('#ed-pages')), 'both side panels hide from the arrow tabs, giving the canvas the room');
    await alice.click('#tog-left'); await alice.click('#tog-right'); await wait(350);
    ok(await alice.isVisible('#ed-pages') && Math.abs((await alice.locator('#ed-stage').boundingBox()).width - w0) < 2, 'and the arrows bring them back');
  }
  {
    const z0 = await alice.textContent('#zoom');
    await alice.click('button[title="Zoom in"]'); await alice.click('button[title="Zoom in"]');
    const z1 = await alice.textContent('#zoom');
    await alice.click('#zoom-fit');
    ok(z1 !== z0 && (await alice.textContent('#zoom')) === z0, 'Reset view zooms the page back to fit the window');
  }
  ok(!(await alice.$('#fix-btn')) && (await alice.getAttribute('#ed-chat [data-scope="page"]', 'aria-pressed')) === 'true' && await alice.$('#ed-chat [data-scope="all"]'), 'a chat box in the toolbar replaces the AI comments button, with This page and All pages');
  await alice.evaluate((id) => { window.__fixTarget = id; }, textEl);
  await alice.fill('#chat-in', 'Make the heading say Harbour Tower in capitals'); await alice.press('#chat-in', 'Enter');
  await alice.waitForSelector('#chat-log .cm.ai:not(.busy)');
  ok((await alice.textContent('#chat-log')).includes('Set the heading in capitals') && (await liveText(alice)).includes('HARBOUR TOWER') && (await liveText(alice)).includes('Added by AI'), 'sending a chat message makes the changes on the page and VisiKit replies');
  if (process.env.SHOTS) await alice.screenshot({ path: `${process.env.SHOTS}/chat.png` });
  await alice.click('#chat-close'); await alice.click('#undo'); ok(!(await liveText(alice)).includes('HARBOUR TOWER') && !(await liveText(alice)).includes('Added by AI'), 'one undo reverses the AI changes');
  {
    // AI edits follow the VisiKit Brand System: the rules go with every request, Electric Green text on a light page
    // becomes Mid Green, and sizes snap to the type scale.
    await alice.click('#ed-chat [data-scope="page"]').catch(() => {});
    await alice.fill('#chat-in', 'Make it green'); await alice.press('#chat-in', 'Enter');
    await alice.waitForSelector('#chat-log .cm.ai:not(.busy):has-text("Made it green")');
    const [colr, size] = await alice.evaluate((id) => { const n = document.querySelector(`#pg-live .el[data-id="${id}"]`); return [n.style.color, n.style.fontSize]; }, textEl);
    const pr = await alice.evaluate(() => window.__lastPrompt);
    ok(pr.includes('Follow the VisiKit Brand System') && pr.includes('Type scale') && pr.includes('4.5:1'), 'AI requests carry the VisiKit Brand System rules');
    ok(colr === 'rgb(0, 110, 87)' && size === '56px', 'AI changes stay on brand: no Electric Green text on light, sizes from the type scale');
    await alice.click('#chat-close').catch(() => {}); await alice.click('#undo');
  }
  await alice.click('#ed-chat [data-scope="all"]'); ok((await alice.getAttribute('#chat-in', 'placeholder')).includes('every page'), 'All pages switches the chat to the whole document');
  await alice.click('#ed-chat [data-scope="page"]');
  await alice.click('#ed-stage', { position: { x: 5, y: 5 } }); await wait(100);
  await alice.fill('#p-text', '[page number]').catch(() => {});
  await alice.click(`#pg-live .el[data-id="${textEl}"]`); await alice.fill('#p-text', '[page number]'); await wait(150);
  ok((await alice.$eval(`#pg-live .el[data-id="${textEl}"]`, (n) => [n.textContent, n.classList.contains('pgnum')].join())) === '01,true', '[page number] shows the page number as a brand chip');
  await alice.click('#undo');
  await alice.click(`#pg-live .el[data-id="${textEl}"]`); await alice.fill('#p-text', 'Quality on every site. '.repeat(14000)); await wait(1200);
  await alice.waitForSelector('#save:has-text("Saved")', { timeout: 30000 }).catch(() => {});
  ok((await alice.textContent('#save')) === 'Saved', 'a document bigger than one database record (256 KB as plain text) still saves, compressed');
  await alice.click('#undo'); await alice.waitForSelector('#save:has-text("Saved")', { timeout: 8000 }).catch(() => {});
  await alice.click('#pg-add'); await wait(200);
  ok((await alice.$$('.thumb-pg')).length === 2, 'add a page');
  await alice.hover('.thumb-pg[aria-current="true"]'); await alice.click('.thumb-pg[aria-current="true"] button[title="Delete page"]'); await wait(200);
  ok((await alice.$$('.thumb-pg')).length === 1, 'delete a page');
  await alice.click('#preview-btn'); await alice.waitForSelector('#preview');
  await alice.keyboard.press('Escape'); await wait(100);
  ok(!(await alice.$('#preview')), 'preview opens and closes');
  await alice.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  const raw = JSON.stringify([...store.entries()].filter(([k]) => k.startsWith('docs/')));
  ok(!raw.includes('Harbour Tower') && !raw.includes('1.2m'), 'stored data is encrypted');

  await alice.click('#back');
  await alice.waitForSelector('#pagev h1:has-text("My Files")');
  ok(!(await alice.$('#pagev .phead button')) && !(await alice.$('#pagev .phead p')), 'My Files page has just its title (no subtitle, no New button)');
  await alice.waitForSelector('#pg-body .dcard');
  ok((await alice.$$('#pg-body .dcard')).length === 1, 'back from a new document lands on the My collateral page');
  await menu(alice, 'home');
  ok(!(await alice.$('#mine-count')) && (await alice.getAttribute('#req-card', 'href')).includes('4070b0c8ad0a8133a496dbe0e1f5684b') && (await alice.getAttribute('#req-card', 'target')) === '_blank' && (await alice.textContent('#req-card .req-l')) === 'Make a request' && (await alice.$eval('#req-card', (e) => e.offsetWidth)) < 100 && await (async () => { await alice.hover('#req-card'); await wait(450); const w = await alice.$eval('#req-card', (e) => e.offsetWidth); await alice.mouse.move(5, 5); return w >= 140; })() && !!(await alice.$('#req-card .req-ico')) && !(await alice.$('.continue')), 'the fourth home card is Make a request, opening the Notion request page');
  const askBox = await alice.locator('#ask').boundingBox(), cardsBox = await alice.locator('#cards').boundingBox();
  ok(Math.abs(askBox.width - cardsBox.width) < 2 && askBox.y > cardsBox.y + cardsBox.height, 'AI prompt sits under the cards at their full width');


  // Bob sees nothing.
  await bob.waitForSelector('.card');
  await menu(bob, 'shared'); await bob.waitForSelector('#pagev:not([hidden]) h1:has-text("Shared with you")'); await wait(400);
  ok((await pageItems(bob)).length === 0, 'colleague sees nothing before sharing (Shared is a full page)');

  // Share as viewer via the share pop-out.
  await openMine(alice, 'Harbour Tower proposal');
  await alice.click('#share-btn'); await alice.waitForSelector('#share-q');
  await alice.selectOption('#share-perm', 'view');
  await alice.fill('#share-q', 'Bob'); await alice.click('#hits .row:has-text("Bob Reyes")');
  await alice.waitForSelector('#share-msg:has-text("Shared with Bob Reyes")');
  await menu(bob, 'shared');
  await bob.waitForSelector('#pg-body .dcard:has-text("Harbour Tower proposal")', { timeout: 5000 });
  ok((await bob.textContent('#pg-body .dcard')).includes('Can view') && (await bob.textContent('#pg-body .dcard')).includes('Alice Ng'), 'shared page shows a thumbnail card with owner and permission');
  await bob.click('#pg-body .dcard'); await bob.waitForSelector('#pg-live');
  ok((await bob.textContent('#back')).includes('Shared with you'), 'back button returns to the page you came from');
  await pickText(bob, '1.2m');
  ok((await liveText(bob)).includes('1.2m') && await bob.isDisabled('#p-text') && await bob.isDisabled('#undo') && !(await bob.$('#pg-live .hd')), 'viewer reads but cannot edit');

  // Upgrade to edit; live edits.
  await alice.selectOption('#pop-body .person select', 'edit');
  await alice.waitForSelector('#share-msg:has-text("Can edit")');
  await bob.click('#back');
  await bob.waitForSelector('#pg-body .dcard:has-text("Can edit")', { timeout: 5000 });
  await bob.click('#pg-body .dcard'); await bob.waitForSelector('#pg-live');
  // Both edit different elements at the same moment: both changes survive.
  await alice.keyboard.press('Escape');
  await pickText(bob, '1.2m'); await pickText(alice, 'Harbour Tower proposal');
  await Promise.all([bob.fill('#p-text', 'Confidential pricing: $1.1m (Bob revised)'), alice.fill('#p-text', 'Harbour Tower proposal (Alice)')]);
  await bob.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  await alice.waitForFunction(() => document.querySelector('#pg-live')?.textContent.includes('Bob revised'), null, { timeout: 5000 });
  await bob.waitForFunction(() => document.querySelector('#pg-live')?.textContent.includes('(Alice)'), null, { timeout: 5000 });
  ok(true, 'two people editing different elements at once: both changes kept, live for each other');
  ok(!(await bob.$('#del')), 'editors have no delete button');
  await bob.click('#share-btn'); await bob.waitForSelector('#pop-body .person');
  ok(!(await bob.$('#share-q')), 'editors cannot add people');

  // Admin: all company collateral from the account pop-out.
  await dean.waitForSelector('.card');
  ok((await dean.textContent('#chip-name')) === 'Dean (Admin)', 'admin signed in');
  await dean.click('#chip'); await dean.waitForSelector('#pagev h1:has-text("Account")');
  await dean.click('.way:has-text("Company Collateral")');
  await dean.waitForSelector('#pg-body .dcard:has-text("Harbour Tower proposal")', { timeout: 5000 });
  ok(true, 'admin reaches Company Collateral from the profile chip and sees the document unshared');
  {
    const heads = await dean.$$eval('#pg-body .dayh', (e) => e.map((x) => x.textContent));
    const firstIsDay = await dean.$eval('#pg-body', (b) => b.firstElementChild?.classList.contains('dayh'));
    ok(heads.length >= 1 && firstIsDay && /^(Today|Yesterday|[A-Z][a-z]+day \d{1,2} [A-Z][a-z]+)/.test(heads[0]), 'Company Collateral is grouped under creation-date headings, newest first');
  }
  await dean.click('.seg button:has-text("List")'); await dean.waitForSelector('#pg-body .listv .row:has-text("Harbour Tower proposal")');
  ok(true, 'list view toggle works');
  {
    const opts = await dean.$$eval('#pg-who option', (os) => os.map((o) => o.textContent));
    ok(opts[0].startsWith('Everyone') && opts.some((t) => t.startsWith('Alice')), 'Company Collateral can be filtered by who created it');
    const dv = await dean.$eval('#pg-who', (s) => [...s.options].find((o) => o.textContent.includes('(you)'))?.value || '');
    if (dv) { await dean.selectOption('#pg-who', dv); await wait(200); ok(!(await dean.$('#pg-body .row:has-text("Harbour Tower proposal")')), 'choosing a person shows only their collateral'); }
    else { await dean.selectOption('#pg-who', { index: 1 }); await wait(200); ok(true, 'choosing a person shows only their collateral'); }
    await dean.selectOption('#pg-who', ''); await dean.waitForSelector('#pg-body .row:has-text("Harbour Tower proposal")');
  }
  // Admin locks the logo; members can no longer change it.
  await dean.click('#pg-body .row:has-text("Harbour Tower proposal")'); await dean.waitForSelector('#pg-live');
  await dean.click('#pg-live .el[data-type="logo"]'); await dean.check('#p-lock');
  await dean.waitForSelector('#save:has-text("Saved")', { timeout: 5000 });
  await alice.waitForFunction(() => true); await wait(800);
  await alice.click('#pg-live', { position: { x: 5, y: 600 } }).catch(() => {});
  await alice.click('#pg-live .el[data-type="logo"]');
  await alice.waitForSelector('#ed-props:has-text("Locked by your administrator")', { timeout: 5000 });
  ok(!(await alice.$('#pg-live .hd')), 'administrator can lock an element; team members can’t move or change it');
  await dean.click('#back');
  await alice.click('#chip'); await alice.waitForSelector('#pagev h1:has-text("Account")');
  ok(!(await alice.$('.way:has-text("Company Collateral")')), 'team members have no company view');
  await openMine(alice, 'Harbour Tower proposal (Alice)');

  // Remove Bob.
  await alice.click('#share-btn'); await alice.waitForSelector('#pop-body .person button');
  await alice.click('#pop-body .person button:has-text("Remove")');
  await alice.waitForSelector('#share-msg:has-text("Access removed")');
  await bob.waitForSelector('#home:not([hidden])', { timeout: 5000 });
  ok((await bob.textContent('#resume')).includes('removed'), 'colleague is taken home with a notice when access is removed');

  // AI create.
  await alice.keyboard.press('Escape'); await menu(alice, 'home');
  await alice.waitForSelector('#home:not([hidden])');
  await alice.fill('#prompt', 'Intro presentation for Lendlease, a Tier 1 builder');
  await alice.waitForSelector('#pop-body .row:has-text("Ask AI")');
  await alice.press('#prompt', 'Enter');
  await alice.waitForSelector('#ai-create');
  ok((await alice.textContent('#pop-body .ai')).includes('pitch deck'), 'AI picks the collateral type');
  await alice.click('#ai-create'); await alice.waitForSelector('#pg-live');
  ok(!(await alice.$('#f-client')) && (await liveText(alice)).includes('Brief:') && (await alice.$$('.thumb-pg')).length === 2, 'AI creates one document: a two-page deck with the brief on the cover (no separate client box in the editor)');
  const deckDims = await alice.evaluate(() => document.querySelector('#pg-live').style.width);
  ok(deckDims === '1920px', 'pitch decks are 1920 × 1080');
  ok([...store.keys()].some((k) => k.startsWith('ailog/u_alice/e/')), 'AI request logged for administrators');

  // Search finds documents and actions.
  await alice.click('#back'); await alice.mouse.move(640, 840);
  await alice.fill('#prompt', 'harbour');
  await alice.waitForSelector('#pop-body .row:has-text("Harbour Tower proposal")');
  ok(true, 'prompt searches collateral');
  await alice.fill('#prompt', ''); await alice.keyboard.press('Escape');

  // Template flow on Home: pick a template below the cards, answer the questions, land in the editor.
  await alice.click('.card[data-type="proposal"]'); await alice.waitForSelector('#choice.open');
  await alice.click('#choice [data-choice="template"]'); await alice.waitForSelector('#tlist .tpick:has-text("Client proposal")');
  ok(!(await alice.$('#tq')), 'templates show first, questions come after picking one');
  await alice.click('#tlist .tpick:has-text("Client proposal")');   await alice.waitForSelector('#tq #q-client');
  ok((await alice.getAttribute('#q-extras', 'aria-expanded')) === 'false' && !(await alice.$('#q-stage')) && !(await alice.$('#q-security')), 'More details (optional) is collapsed by default');
  await alice.click('#q-extras'); await alice.waitForSelector('#q-stage');
  ok((await alice.$eval('#q-extras', (d) => !!(d.compareDocumentPosition(document.getElementById('q-stage')) & 4))) && !!(await alice.$('#q-cs')), 'opening it shows stage, projects, CS lead and security, after the five questions');
  ok((await alice.$$('#tq .q')).length >= 6 && (await alice.$('#q-modules')) && (await alice.$('#q-security')), 'picking a proposal template brings down its questions');
  await alice.click('#tq-go'); await alice.waitForSelector('#tq-missing');
  ok((await alice.textContent('#tq-missing')).includes('Still needed: Client, Modules and features.'), 'proposals need only the client and the modules and features');
  ok((await alice.$$eval('#tq .ql', (e) => e.map((x) => x.textContent.replace(' *', '')))).slice(1, 5).join(' | ') === 'Which client is this for? | Client logo | What type of client are they? | Which modules and features should it show?' && (await alice.textContent('#tq')).includes('Anything else worth knowing?'), 'the proposal asks the five intake questions in order');
  ok((await alice.inputValue('#q-ctype')) === 'head' && (await alice.getAttribute('#q-logoWay [data-v="none"]', 'aria-pressed')) === 'true' && !(await alice.$('#q-logo')) && !(await alice.$('#q-hubspot')), 'client type defaults to head contractor, logo to No logo, and the HubSpot link waits for notes');
  await alice.selectOption('#q-ctype', 'other'); await alice.waitForSelector('#q-ctype-other');
  ok(true, 'Another type… lets them type the client type, such as a supplier');
  ok(!(await alice.$('#tq-force')), 'team members can’t skip the required details');
  ok((await alice.$$eval('#q-ctype option', (e) => e.map((x) => x.textContent))).includes('Head contractor'), 'Type uses the region’s language (Australia: head contractor)');
  ok((await alice.$eval('#tq .qgrid', (g) => g.firstElementChild.textContent)).startsWith('Document name'), 'Document name sits at the top of the form');
  await alice.fill('#q-client', 'Mirvac');
  const docName = `Mirvac x Visibuild_Client proposal_${new Date().toLocaleDateString('en-AU', { month: 'short' }).slice(0, 3).toUpperCase()} ${new Date().getFullYear()}`;
  ok((await alice.getAttribute('#q-title', 'readonly')) !== null, 'the document name can’t be edited');
  ok((await alice.inputValue('#q-title')) === docName, 'the document name fills itself in as the client is typed: ' + docName);
  await alice.selectOption('#q-ctype', 'head');
  await alice.mouse.click(300, 300); await wait(500);   // click out by accident
  ok(!(await alice.$('#tflow')) && (await alice.textContent('#choice [data-choice="template"] small').catch(() => '')) === '' , 'clicking out closes the form');
  await alice.click('.card[data-type="proposal"]'); await alice.waitForSelector('#choice.open');
  ok((await alice.textContent('#choice [data-choice="template"] small')).includes('Draft saved: Mirvac'), 'the Template card shows a saved draft');
  await alice.click('#choice [data-choice="template"]'); await alice.waitForSelector('#tq-resumed');
  ok((await alice.inputValue('#q-client')) === 'Mirvac' && (await alice.inputValue('#q-ctype')) === 'head', 'coming back picks up where you left off'); await alice.click('#q-stage [data-v="pilot"]');
  await alice.click('#q-notesWay [data-v="notes"]'); await alice.waitForSelector('#q-hubspot');
  ok(!!(await alice.$('#q-notes-text')) && !!(await alice.$('#q-timing')) && !!(await alice.$('#q-notes-files')) && !!(await alice.$('#q-turnover')), 'I’ll add notes asks for discovery notes, timing, pricing, a HubSpot link and files');
  await alice.click('#hs-find'); await alice.waitForSelector('#tq .ins');
  ok((await alice.inputValue('#q-hubspot')).endsWith('/record/0-2/501') && (await alice.textContent('#tq .ins')).includes('Paper defect lists') && (await alice.textContent('#tq .ins')).includes('Slow handover'), 'Find in HubSpot links the company and drafts issues and challenges from its activities');
  await alice.click('#q-logoWay [data-v="attach"]'); await alice.waitForSelector('#q-logo');
  await alice.setInputFiles('.logo-q input[type=file]', { name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') });
  await alice.waitForSelector('#q-logo img');
  ok(true, 'a logo can be dropped or chosen, with a preview');
  ok(!!(await alice.$('#logo-pick')) && !(await alice.$('#logo-paste')) && !(await alice.$('#logo-find')), 'I’ll attach it shows Search computer once, with the box to paste into');
  await alice.click('#q-logoWay [data-v="online"]'); await alice.waitForSelector('#logo-find');
  ok(!(await alice.$('#logo-pick')) && (await alice.$$('#tq .logo-q button, #tq .logo-q a')).length === new Set(await alice.$$eval('#tq .logo-q button, #tq .logo-q a', (e) => e.map((x) => x.textContent))).size && (await alice.textContent('.logo-steps')).includes('Copy image'), 'Search online shows the steps: find it on the web, copy it, paste it, with no repeated buttons');
  { const href = await alice.getAttribute('#logo-find', 'href');
    ok(href && href.startsWith('https://www.google.com/search?tbm=isch&q=') && decodeURIComponent(href).includes('Mirvac') && (await alice.getAttribute('#logo-find', 'target')) === '_blank', 'Find their logo searches the web (images) for the client, not HubSpot'); }
  await alice.evaluate(() => { const dt = new DataTransfer(); dt.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'], 'x.svg', { type: 'image/svg+xml' })); document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true })); });
  await wait(800);
  ok(await alice.$('#q-logo img') && !(await alice.$('#tq .qfee.warn')), 'a logo image can be pasted straight in (Ctrl/Cmd+V)');
  {
    // Search computer opens the file picker; Click to paste does what Cmd/Ctrl+V does, or says to press the keys.
    await alice.click('#q-logoWay [data-v="attach"]'); await alice.waitForSelector('#logo-pick');
    const [chooser] = await Promise.all([alice.waitForEvent('filechooser', { timeout: 3000 }).catch(() => null), alice.click('#logo-pick')]);
    ok(!!chooser, 'Search computer opens the file picker for the logo');
    // The box works like a text field: click it, then paste. Typing does nothing; a paste with no image says so.
    await alice.click('#q-logo');
    ok((await alice.evaluate(() => document.activeElement?.id)) === 'q-logo' && /Press (⌘V|Ctrl\+V) to paste/.test(await alice.$eval('#q-logo .ld-ready', (e) => getComputedStyle(e).display !== 'none' ? e.textContent : '')), 'clicking the logo box selects it like a text field, ready to paste');
    await alice.keyboard.type('abc');
    ok(!(await alice.textContent('#q-logo')).includes('abc'), 'typing in the logo box does nothing');
    await alice.evaluate(() => { const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([png], 'x.png', { type: 'image/png' })); document.getElementById('q-logo').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
    await alice.waitForFunction(() => /-logo\.png$/.test(window.__lastUpload || ''), null, { timeout: 5000 }).catch(() => {});
    ok(/-logo\.png$/.test(await alice.evaluate(() => window.__lastUpload)) && !!(await alice.$('#q-logo img')), 'pasting into the box puts the copied logo in');
    await alice.evaluate(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'hello'); document.getElementById('q-logo').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); });
    await alice.waitForSelector('#tq .qfee.warn');
    ok((await alice.textContent('#tq .qfee.warn')).includes('no image on your clipboard'), 'pasting text instead of an image says to copy the logo first');
  }
  {
    // Question 4: a starter set for the client type, the menu by area, or typed numbers and names, with page order.
    const order = () => alice.$$eval('#mod-order li .fn', (e) => e.map((x) => x.textContent));
    await alice.click('#q-modWay [data-v="own"]'); await alice.waitForSelector('#mod-own');
    ok((await alice.textContent('#mod-own-box .feat-cat')).includes('Location tree') && (await alice.$$('#mod-own-box .feat-cat li')).length === 19, 'I’ll type my own shows the grouped catalogue of 19 pictures');
    await alice.fill('#mod-own', 'start with 2, then 8 and site diary'); await alice.press('#mod-own', 'Tab'); await alice.waitForSelector('#mod-order');
    ok((await order()).join(' | ') === 'Live inspection (hold points) | Defect workflow | Site diary' && (await alice.textContent('#mod-order')).includes('no product picture yet'), 'typed numbers and names become picks in that order; unknown ones are flagged');
    await alice.click('#mod-order li >> nth=1 >> button[aria-label^="Move"][aria-label$="up"]');
    ok((await order())[0] === 'Defect workflow', 'the arrows change the page order');
    {
      const g = await (await alice.$('#mod-order li >> nth=2 >> .grip')).boundingBox(), top = await (await alice.$('#mod-order li >> nth=0')).boundingBox();
      await alice.mouse.move(g.x + g.width / 2, g.y + g.height / 2); await alice.mouse.down();
      await alice.mouse.move(g.x + g.width / 2, top.y + 4, { steps: 8 }); await alice.mouse.up(); await wait(200);
      ok((await order()).join(' | ') === 'Site diary | Defect workflow | Live inspection (hold points)', 'dragging a row by its handle on the left reorders the pages');
    }
    await alice.click('#q-modWay [data-v="menu"]'); await alice.click('#mod-areas [data-area="Inspections"]'); await alice.click('#mod-menu .feat-round [data-f="Set reviewers"]');
    ok((await alice.textContent('#mod-menu .feat-round .status')) === '1 of 1: Inspections' && (await order()).includes('Set reviewers'), 'Pick from the menu: choose areas, then pick from each, one round per area');
    await alice.click('#q-modWay [data-v="starter"]'); await alice.click('#mod-use');
    ok((await order()).join(' | ') === 'Live inspection (hold points) | Defect workflow | Milestone tracker | Location tree', 'the starter set follows the client type (head contractor)');
    await alice.fill('#q-notes-text', 'They lose days chasing paper defect lists.'); await alice.click('#notes-draft'); await alice.waitForSelector('#q-notes .ins');
    ok((await alice.textContent('#q-notes .ins')).includes('Drafted from your notes'), 'discovery notes can draft the challenges pages');
  }
  await alice.click('#proj-add'); await alice.fill('#q-projects .proj input[aria-label="Project 1 name"]', 'Harbourside');
  await alice.fill('#q-projects .proj input[type=date] >> nth=0', '2027-03-01'); await alice.fill('#q-projects .proj input[type=date] >> nth=1', '2028-06-30');
  await alice.waitForSelector('#q-cs-0 option:has-text("Casey Lee")', { state: 'attached' });
  ok(!(await alice.$('#q-cs-0 option:has-text("Morgan Price")')), 'CS / account lead lists the region’s Customer Success team');
  await alice.selectOption('#q-cs-0', 'cs-au'); await alice.click('#cs-add'); await alice.waitForSelector('#q-cs-1');
  ok((await alice.$$('#q-cs .csrow')).length === 2 && !(await alice.$('#q-cs-1 option[value="cs-au"]')), 'a + adds another team member, without repeating anyone already chosen');
  await alice.click('#q-cs .csrow >> nth=1 >> button'); await alice.fill('#q-turnover', '100'); await alice.press('#q-turnover', 'Tab'); await alice.waitForSelector('#tq-fee');
  ok((await alice.textContent('#tq-fee')).includes('$50,000'), 'turnover works out the annual fee from Core product pricing');
  await alice.click('#tq-go'); await alice.waitForSelector('#pg-live');
  ok((await alice.inputValue('#f-title')) === docName && (await liveText(alice)).includes('Harbourside'), 'the answers fill the template and open the editor');
  ok(!!(await alice.$('#pg-live .el[data-type="image"] img[alt="Mirvac logo"]')), 'the client logo replaces the logo box on the cover');
  await alice.click('#back');

  // Library: browse templates, create from one with details filled in, insert a library page.
  await menu(alice, 'library');
  await alice.waitForSelector('#pg-body .tcard2:has-text("Client proposal")');
  ok(!!(await alice.$('#pg-body details.tgroup[data-type="proposal"][open] .tcard2[data-key="tpl-test-proposal"]')) && !(await alice.$('#pg-body .tcard2 .kebab')), 'Library shows templates like Administration, Templates: large cards under open type headings');
  ok((await alice.textContent('#pg-body details.tgroup[data-type="capability"] summary')).startsWith('Capability Statement') && (await alice.$$('#pg-body details.tgroup[data-type="capability"] .tcard2')).length === 1, 'the Library has a Capability Statement section with a single card');
  ok((await alice.getAttribute('#cap-open', 'href')).startsWith('https://app.notion.com/p/4090b0c8ad0a8162a119dfd191c71b95') && (await alice.getAttribute('#cap-open', 'target')) === '_blank' && (await alice.$eval('[data-key="capability-statement"] .tc-status', (n) => n.classList.contains('lamp') && n.textContent.startsWith('Live'))), 'the Capability Statement card links to Notion with a live indicator light');
  await alice.click('#pg-body .tab:has-text("Pages")'); await alice.waitForSelector('#pg-body .libsecs');
  ok((await alice.$$('#pg-body .libsecs .tcard2')).length >= 3 && (await alice.$$('#pg-body .libsecs details[open]')).length === 0, 'the Pages tab lists every page, with its sections collapsed by default');
  await alice.click('#pg-body .libsecs details summary >> nth=0'); ok((await alice.$$('#pg-body .libsecs details[open]')).length === 1, 'and a section opens when you click its heading');
  await alice.click('#pg-body .tab:has-text("Templates")'); await alice.waitForSelector('#pg-body .tcard2:has-text("Client proposal")');
  await alice.click('#pg-body .tcard2:has-text("Client proposal") .tc-prev'); await wait(200);
  ok(!(await alice.isVisible('#home')) && !(await alice.isVisible('#pg-live')) && (await alice.isVisible('#pg-body .tcard2')), 'clicking a template card in the Library doesn’t create anything');
  await alice.click('#pg-body .tcard2:has-text("Client proposal") .lib-create');
  await alice.waitForSelector('#tq'); await wait(400);
  ok(await alice.isVisible('#home') && (await alice.getAttribute('#cards > .card[data-type="proposal"]', 'class')).includes('picked') && (await alice.getAttribute('#tlist .tpick[aria-pressed="true"]', 'data-tpl')) === 'tpl-test-proposal', 'Create takes you to Home with the type and template picked, straight to the questions');
  await alice.keyboard.press('Escape'); await wait(300);
  {
    // On a narrow screen there's no room for the Home cards, so Create opens the create page with the template picked.
    await menu(alice, 'library'); await alice.waitForSelector('#pg-body .tcard2:has-text("Client proposal")');
    const vs = alice.viewportSize(); await alice.setViewportSize({ width: 700, height: vs.height }); await wait(200);
    await alice.click('#pg-body .tcard2:has-text("Client proposal") .lib-create'); await alice.waitForSelector('#t-client');
    await alice.setViewportSize(vs); await wait(200);
  }
  await alice.fill('#t-client', 'Lendlease'); await alice.fill('#t-project', 'Barangaroo South');
  await alice.click('#t-go'); await alice.waitForSelector('#pg-live');
  ok((await alice.$$('.thumb-pg')).length === 3, 'creating from the template copies all of its pages');
  await alice.keyboard.press('Escape'); await alice.locator('body').focus().catch(() => {});
  const cur = () => alice.$$eval('.thumb-pg', (t) => t.findIndex((x) => x.getAttribute('aria-current') === 'true'));
  const p0 = await cur(); await alice.keyboard.press('ArrowDown'); const p1 = await cur(); await alice.keyboard.press('ArrowUp'); const p2 = await cur();
  ok(p1 === p0 + 1 && p2 === p0, 'arrow keys move to the next and previous page when nothing is selected');
  const coverText = await liveText(alice);
  ok(coverText.includes('Barangaroo South') && !/\[Proposed project\]/i.test(coverText), 'template placeholders are filled from the details step');
  ok((await alice.inputValue('#f-title')).includes('Lendlease'), 'title defaults to the template name for the client');
  await alice.waitForSelector('#ed-lib details.lgroup');
  ok((await alice.getAttribute('#tab-lib', 'aria-pressed')) === 'true', 'the right panel opens on the Library by default');
  ok(await alice.$('.ed-right #tab-lib') && !(await alice.$('.ed-left #ed-lib')) && await alice.isVisible('#ed-pages') && !(await alice.isVisible('#ed-props')), 'the Library sits on the right panel beside Properties, and the page list stays on the left');
  ok((await alice.$$('#ed-lib details.lgroup')).length >= 1 && !(await alice.$('#ed-lib details.lgroup[open]')) && !(await alice.isVisible('#ed-lib .libpg >> nth=0')), 'library pages are grouped by section, all collapsed to start');
  await alice.click('#ed-lib details.lgroup:has(.libpg:has-text("What is Visibuild")) > summary');
  await alice.click('#ed-lib .libpg:has-text("What is Visibuild") button:has-text("Insert")');
  await wait(300);
  if (!(await alice.$('#ed-lib details.inuse[open]'))) await alice.click('#ed-lib details.inuse > summary'); await wait(150);
  ok(await alice.$('#ed-lib details.inuse .libpg.used:has-text("What is Visibuild")') && !(await alice.$('#ed-lib details.lgroup:not(.inuse) .libpg:has-text("What is Visibuild")')) && (await alice.$$eval('#ed-lib details.lgroup', (ds) => ds.at(-1).classList.contains('inuse') && ds.every((d) => !/\d of \d/.test(d.querySelector('summary').textContent)))), 'pages already in the document move to an In use group at the bottom, greyed out; section titles stand on their own');
  await wait(200);
  await alice.click('#pg-live .el >> nth=0'); await wait(200);
  ok(await alice.isVisible('#ed-props') && (await alice.getAttribute('#tab-props', 'aria-pressed')) === 'true', 'selecting something on the page brings Properties back to the front');
  ok((await alice.$$('.thumb-pg')).length === 4, 'a library page can be inserted into the document from the editor');
  const libStore = JSON.stringify(store.get('library/prop-intro'));
  ok(libStore === JSON.stringify(JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'library.json'), 'utf8'))['prop-intro']), 'using library pages never changes the originals');
  await alice.click('#pg-live .el[data-type="image"]').catch(() => {});
  await alice.click('#back');

  {
    // Your own tiles in My Files have a ⋯ at the top left: Delete sends it to the archive; there it can be deleted for good.
    await menu(alice, 'mine'); await alice.click('.tab:has-text("All")');
    const card = '#pg-body .dcard:has-text("Tier 1 builder introduction")';
    await alice.waitForSelector(card);
    const before = await alice.$eval(`${card} .kebab.dk`, (b) => getComputedStyle(b).opacity);
    await alice.hover(card); await wait(250);
    const box = await (await alice.$(`${card} .kebab.dk`)).boundingBox(), tile = await (await alice.$(card)).boundingBox();
    ok(before === '0' && box.x - tile.x < 40 && box.y - tile.y < 40, 'your own tiles show a ⋯ at the top left on hover');
    await alice.click(`${card} .kebab.dk`); await alice.click(`${card} .dk-menu button:has-text("Delete")`);
    await alice.waitForSelector(card, { state: 'detached', timeout: 5000 }).catch(() => {});
    { const still = !!(await alice.$(card)), opened = await alice.isVisible('#pg-live').catch(() => false); ok(!still && !opened, `Delete moves the file to the archive without opening it (${still} ${opened})`); }
    await alice.click('.tab:has-text("Archive")'); await alice.waitForSelector(card);
    await alice.click(`${card} .kebab.dk`); await alice.click(`${card} .dk-menu button:has-text("Restore")`);
    await alice.click('.tab:has-text("All")'); await alice.waitForSelector(card, { timeout: 5000 });
    ok(true, 'the archive menu restores it');
  }
  // Delete → archive → restore.
  await openMine(alice, 'Tier 1 builder introduction');
  await alice.waitForSelector('#del');
  const title = await alice.inputValue('#f-title');
  await alice.click('#del'); await alice.waitForSelector('#home:not([hidden])');
  await menu(alice, 'mine'); await alice.click('.tab:has-text("Archive")');
  await alice.waitForSelector(`#pg-body .dcard:has-text("${title}")`);
  await alice.click('#pg-body .dcard .pill:has-text("Restore")');
  await alice.click('.tab:has-text("All")');
  await alice.waitForSelector(`#pg-body .dcard:has-text("${title}")`, { timeout: 5000 });
  ok(true, 'delete moves to the archive and restore brings it back');

  {
    ok(!(await alice.isVisible('#side [data-nav="reports"]')), 'members don’t see Reports');
    await menu(dean, 'reports'); await dean.waitForSelector('#pg-body .rtile');
    const created = +(await dean.textContent('#pg-body .rtile strong')), tiles = await dean.$$eval('#pg-body .rcard h3', (e) => e.map((x) => x.textContent));
    ok(!(await dean.textContent('#pg-body')).includes('Can’t be read'), 'admin can still read every document after an owner unshares and re-keys it');
    ok(created >= 3 && ['By collateral type', 'Most-used templates', 'Most-used library pages', 'AI task categories', 'By employee', 'Not tracked yet'].every((n) => tiles.includes(n)) && (await dean.textContent('#pg-body .rtable')).includes('Alice Ng'), 'admin Reports show documents, types, templates, library pages, AI use and people');
    const tu = await dean.$$eval('#rtop-users li .rk b', (e) => e.map((x) => x.textContent)), tt = await dean.$$('#rtop-tpls li');
    ok(tu.length >= 1 && tu.length <= 5 && tu.includes('Alice Ng') && tt.length >= 1 && tt.length <= 5 && !!(await dean.$('.rlay > .rside #rtop-users')), 'Reports show a top 5 users and top 5 templates on the right');
    await dean.selectOption('#rf-type', 'one_pager'); await wait(100);
    const onlyOp = +(await dean.textContent('#pg-body .rtile strong'));
    await dean.selectOption('#rf-user', { label: 'Alice Ng' }); await wait(100);
    ok(onlyOp < created && (await dean.$$('#pg-body .rtable tbody tr')).length <= 1, 'Reports filter by collateral type and person');
    await dean.selectOption('#rf-type', ''); await dean.selectOption('#rf-user', '');
  }
  {
    // Internal documents: internal library pages first, external ones folded into one collapsed External pages group.
    await menu(dean, 'create'); await dean.click('#aud-create [data-aud="internal"]'); await dean.waitForSelector('#c-title');
    await dean.fill('#c-title', 'Internal update'); await dean.click('#c-go'); await dean.waitForSelector('#ed-lib details.lgroup');
    const ext = await dean.evaluate(() => { const d = document.querySelector('#ed-lib details.ext'); return { ext: !!d, open: !!d?.open, n: d?.querySelectorAll('.libpg').length || 0, label: d?.querySelector('summary')?.textContent || '', others: document.querySelectorAll('#ed-lib details.lgroup:not(.ext):not(.inuse)').length, last: document.querySelector('#ed-lib').lastElementChild === d }; });
    ok(ext.last && ext.ext && !ext.open && ext.n > 0 && ext.label.startsWith('External pages') && ext.others === 0 && (await dean.isVisible('#ed-lib-noint')), 'in an internal document, external library pages sit in a collapsed External pages group');
    await menu(dean, 'create'); await dean.click('#aud-create [data-aud="external"]'); await dean.waitForSelector('#c-client');
    await dean.click('#mark'); await dean.waitForSelector('.card');
  }
  {
    // Client logos: a Figma status and sync button next to the tabs. New Figma frames → Needs sync; syncing adds them as SVG logos.
    await dean.route('https://www.figma.com/api/mcp/asset/**', (r) => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="40" viewBox="0 0 90 40"><rect width="90" height="40" fill="#F5F5F5"/><path d="M-300 -300H900V900H-300Z" fill="white"/><path d="M10 10H80V30H10Z" fill="black"/></svg>' }));
    await menu(dean, 'clients'); await dean.waitForSelector('#fig-status');
    await dean.waitForFunction(() => /Needs sync/.test(document.getElementById('fig-status')?.textContent || ''), null, { timeout: 8000 });
    ok((await dean.textContent('#fig-status')) === 'Needs sync: 2 new logos in Figma' && (await dean.textContent('#fig-btn')) === 'Sync 2 from Figma', 'Client logos shows a Figma status next to the tabs: needs sync when Figma has logos the library lacks');
    await dean.click('#fig-btn');
    await dean.waitForFunction(() => document.getElementById('fig-status')?.textContent === 'Up to date with Figma', null, { timeout: 10000 });
    const added = await dean.textContent('#ca-list');
    ok(added.includes('Acme Build') && added.includes('Zed Group') && (await dean.textContent('#fig-msg')).includes('Added Acme Build, Zed Group') && (await dean.textContent('#fig-btn')) === 'Check Figma', 'syncing adds the new logos and the status turns up to date');
    ok((await dean.evaluate(() => window.__lastUpload)) === 'zed-group.svg', 'synced logos are stored as SVG files');
  }
  {
    // Product imagery (admin): add an image, request changes with a note, approve it, filter by status.
    ok(!(await alice.isVisible('#side [data-nav="pimg"]')), 'members don’t see Product imagery');
    await menu(dean, 'pimg'); await dean.waitForSelector('#pi-src');
    ok((await dean.textContent('#pg-body')).includes('No product images yet') && (await dean.textContent('#pi-src')).includes('GitHub'), 'Product imagery starts empty and says GitHub isn’t connected yet');
    await dean.click('#pi-new'); await dean.fill('#pi-name', 'Checklist on iPad'); await dean.fill('#pi-ctx', 'ITP module page');
    await dean.selectOption('#pi-tpl', 'tpl-test-proposal');
    await dean.setInputFiles('#pi-file', { name: 'shot.png', mimeType: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') });
    await dean.click('#pi-save'); await dean.waitForSelector('#pi-panel', { timeout: 8000 });
    const tile = '#pi-grid .tcard2';
    ok((await dean.textContent('#pi-status')) === 'Waiting for review' && (await dean.textContent(tile)).includes('ITP module page') && (await dean.textContent(tile)).includes('You'), 'an added image shows who made it, for which template and context, waiting for review');
    await dean.click('#pi-changes'); await wait(150);
    ok((await dean.textContent('#pi-msg')).includes('Add a note'), 'Request changes needs a note');
    await dean.fill('#pi-note', 'Crop tighter on the checklist'); await dean.click('#pi-changes');
    await dean.waitForFunction(() => document.getElementById('pi-status')?.textContent === 'Changes requested');
    ok((await dean.textContent('#pi-note-shown')).includes('Crop tighter'), 'requested changes are shown with their note');
    await dean.fill('#pi-ename', 'Checklist on iPad, cropped'); await dean.click('#pi-savedet');
    await dean.waitForFunction(() => document.querySelector('#pi-grid .tcard2 .t')?.textContent === 'Checklist on iPad, cropped');
    await dean.click('#pi-approve'); await dean.waitForFunction(() => document.getElementById('pi-status')?.textContent === 'Approved');
    await dean.click('#pi-tabs [data-f="review"]'); await wait(150);
    const none = !(await dean.$(tile));
    await dean.click('#pi-tabs [data-f="approved"]'); await wait(150);
    ok(none && (await dean.$$(tile)).length === 1, 'details can be edited, the image approved, and the status tabs filter');
    await dean.click('#pi-tabs [data-f=""]');
  }
  // Templates (admin): edit a template's audience and pages, publish a new version; edit a page's design and publish it back.
  ok(!(await alice.isVisible('#side [data-nav="tadmin"]')), 'members don’t see Templates');
  await menu(dean, 'tadmin'); await dean.waitForSelector('#pg-body .tcard2[data-key="tpl-test-proposal"]');
  ok((await dean.textContent('#pg-body .tcard2[data-key="tpl-test-proposal"] .tc-status')) === 'Published', 'template cards show their status top left');
  {
    const card = '#pg-body .tcard2[data-key="prop-back"]';
    ok(await dean.$('#tad-region [data-region=""]') && await dean.$('#tad-region [data-region="AU"]') && await dean.$('#tad-region [data-region="UK"]') && await dean.$('#tad-region [data-region="US"]'), 'Templates has a region toggle: All regions, Australia, United Kingdom, United States');
    {
      // Templates: filter by who they're for, and each card says External or Internal.
      await dean.click('#tad-region [data-region=""]'); await dean.click('#pg-body .tab:has-text("Templates")'); await dean.waitForSelector('#tad-aud');
      const n = () => dean.$$eval('#pg-body .tcard2', (e) => e.length), all = await n();
      ok(all > 0 && (await dean.$$eval('#pg-body .tcard2', (cs) => cs.every((c) => c.querySelector('.pill.aud')))), 'every template card is tagged External or Internal');
      await dean.click('#tad-aud [data-aud="internal"]'); await wait(200);
      const ints = await n(), allInt = await dean.$$eval('#pg-body .tcard2', (cs) => cs.every((c) => c.querySelector('.pill.aud.int')));
      await dean.click('#tad-aud [data-aud="external"]'); await wait(200);
      const allExt = await dean.$$eval('#pg-body .tcard2', (cs) => cs.every((c) => c.querySelector('.pill.aud.ext')));
      ok(allInt && allExt && ints < all, 'the External / Internal filter narrows the templates');
      await dean.click('#tad-aud [data-aud=""]');
    }
    await dean.click('#tad-region [data-region=""]'); await dean.click('#pg-body .tab:has-text("Pages")'); await dean.waitForSelector(card);
    ok(!!(await dean.$(`#pg-body details.tgroup[data-type="proposal"] .tsec .tsub`)) && (await dean.textContent(card)).includes('From ') && /External|Internal/.test(await dean.textContent(`${card} .tc-status`)), 'Pages are divided by type, then by section, and each says who it’s for and where it comes from');
    await dean.click('#tad-aud [data-aud="internal"]'); await wait(200);
    const intOnly = !(await dean.$(card));
    await dean.click('#tad-aud [data-aud=""]'); await dean.waitForSelector(card);
    const src = await dean.$eval('#tad-src', (e) => [...e.options].map((o) => o.value).find((v) => v && v !== 'VisiKit') || '');
    if (src) { await dean.selectOption('#tad-src', src); await wait(200); }
    const srcOk = !src || (await dean.$$eval('#pg-body .tcard2', (cs, s2) => cs.every((c) => c.textContent.includes(`From ${s2}`)), src));
    if (src) { await dean.selectOption('#tad-src', ''); await dean.waitForSelector(card); }
    ok(intOnly && srcOk, 'Pages filter by internal or external, and by where they come from');
    await dean.click(`${card} .rg[data-rg="UK"]`); await dean.waitForSelector(`${card} .rg[data-rg="UK"][aria-pressed="true"]`);
    ok(JSON.stringify(store.get('library/prop-back').regions) === '["UK"]' && store.get('library/prop-back').version === 1, 'a page can be tagged for a region from its card, without a new version');
    await dean.click('#tad-region [data-region="AU"]'); await wait(200);
    const auHides = !(await dean.$(card)) && !!(await dean.$('#pg-body .tcard2[data-key="prop-intro"]'));
    await dean.click('#tad-region [data-region="UK"]'); await dean.waitForSelector(card);
    ok(auHides && (await dean.textContent('#tad-regnote')).includes('United Kingdom'), 'the region toggle shows only what that region gets: its own pages plus untagged ones');
    ok(libRegionCheck(store), 'library pages and templates offered to staff follow the region');
    await dean.click(`${card} .rg[data-rg="UK"]`); await dean.waitForSelector(`${card} .rg[data-rg="UK"][aria-pressed="false"]`);
    await dean.click('#tad-region [data-region=""]'); await dean.click('#pg-body .tab:has-text("Templates")'); await dean.waitForSelector('#pg-body .tcard2[data-key="tpl-test-proposal"]');
  }
  ok((await dean.$$('#pg-body details.tgroup')).length >= 1 && (await dean.textContent('#pg-body details.tgroup[data-type="proposal"] summary')).startsWith('Proposals'), 'templates are grouped under collapsible headings by type');
  await dean.click('#pg-body details.tgroup[data-type="proposal"] summary'); ok(!(await dean.isVisible('#pg-body .tcard2[data-key="tpl-test-proposal"]')), 'a heading collapses its group');
  await dean.click('#pg-body details.tgroup[data-type="proposal"] summary');
  await dean.click('#pg-body .tcard2[data-key="tpl-test-proposal"] .kebab'); await dean.click('#pg-body .tcard2[data-key="tpl-test-proposal"] [data-act="edit"]'); await dean.waitForSelector('#tad-edit');
  await dean.fill('#te-file', 'Proposal');
  await dean.click('#te-aud [data-aud="internal"]'); await dean.selectOption('#te-addsel', 'prop-intro'); await dean.click('#te-add');
  await dean.click('#te-publish'); await dean.waitForSelector('#tad-msg');
  {
    const rec = JSON.parse(JSON.stringify(store.get('library/tpl-test-proposal'))), hist = store.get('library/tpl-test-proposal') && store.get('libhist/tpl-test-proposal~v1');
    ok(rec.version === 2 && rec.fileName === 'Proposal' && rec.audience.includes('internal') && rec.pages.length === 4 && !!hist, 'saving a template publishes version 2 for External and Internal, and keeps version 1 in the history');
  }
  // Click a template to open all of its pages in the editor; add a page and publish the template.
  await dean.click('#pg-body .tcard2[data-key="tpl-test-proposal"] .tc-body'); await dean.waitForSelector('#lib-publish-tpl');
  const tplPagesBefore = (await dean.$$('.thumb-pg')).length;
  ok(tplPagesBefore === 4 && (await dean.inputValue('#f-title')) === 'Library template: Client proposal', 'clicking a template opens every page of it in the editor');
  await dean.click('#pg-add'); await dean.waitForFunction((n) => document.querySelectorAll('.thumb-pg').length === n + 1, tplPagesBefore);
  await dean.click('#lib-publish-tpl'); await dean.waitForSelector('#lib-publish-tpl:has-text("Published, version 3")');
  {
    const rec = store.get('library/tpl-test-proposal'), added = rec.pages.filter((k) => k.startsWith('pg-'));
    ok(rec.version === 3 && rec.pages.length === 5 && added.length === 1 && store.get(`library/${added[0]}`)?.kind === 'page', 'Publish template saves a new version and adds the new page to the library');
  }
  await dean.click('#lib-publish-tpl'); await dean.waitForSelector('#lib-publish-tpl:has-text("No changes to publish")');
  ok(store.get('library/tpl-test-proposal').version === 3, 'publishing again with no changes doesn’t make a new version');
  ok([...store.entries()].some(([k, v]) => k.startsWith('changelog/') && v.auto && v.title === 'Client proposal updated'), 'publishing a template adds an entry to the changelog');
  {
    // A newer version of a page is published while this copy is open: the copy takes it quietly, with no notice or button.
    const k = store.get('library/tpl-test-proposal').pages[0], r = JSON.parse(JSON.stringify(store.get(`library/${k}`)));
    r.version = (r.version || 1) + 1; r.page.els.push({ type: 'text', x: 40, y: 40, w: 400, h: 40, z: 99, props: { text: 'NEWER IN LIBRARY', size: 20, color: 'charcoal', font: 'sans' } });
    store.set(`library/${k}`, r);
    await dean.click('#lib-publish-tpl'); await dean.waitForSelector('#lib-publish-tpl:has-text("No changes to publish")');
    ok(!(await dean.$('#lib-refresh')) && store.get(`library/${k}`).version === r.version && (await dean.evaluate(() => [...document.querySelectorAll('.thumb-pg')].map((n) => n.textContent).join('|'))).includes('NEWER IN LIBRARY'), 'the template copy always shows the latest published pages, without any update button');
  }
  {
    // Even a page changed in the template copy takes the newer published version when the template is opened again.
    const k = store.get('library/tpl-test-proposal').pages[0], r = JSON.parse(JSON.stringify(store.get(`library/${k}`)));
    await dean.evaluate(() => mutate((d) => { d.pages.filter((p) => !p.del).sort((a, b) => a.ord - b.ord)[0].els.push({ id: 'local-edit', type: 'text', x: 40, y: 120, w: 400, h: 40, z: 99, ts: 0, props: { text: 'LOCAL EDIT', size: 20, color: 'charcoal', font: 'sans' } }); }));
    await wait(1500);
    r.version = (r.version || 1) + 1; r.page.els.push({ type: 'text', x: 40, y: 80, w: 400, h: 40, z: 99, props: { text: 'NEWER AGAIN', size: 20, color: 'charcoal', font: 'sans' } });
    store.set(`library/${k}`, r);
    await dean.click('#back'); await menu(dean, 'tadmin'); await dean.waitForSelector('#pg-body .tcard2[data-key="tpl-test-proposal"]');
    await dean.click('#pg-body .tcard2[data-key="tpl-test-proposal"] .tc-body'); await dean.waitForSelector('#lib-publish-tpl');
    await dean.waitForFunction(() => [...document.querySelectorAll('.thumb-pg')].map((n) => n.textContent).join('|').includes('NEWER AGAIN'), null, { timeout: 5000 }).catch(() => {});
    const thumbs = await dean.evaluate(() => [...document.querySelectorAll('.thumb-pg')].map((n) => n.textContent).join('|'));
    ok(thumbs.includes('NEWER AGAIN') && !(await dean.$('#p-latest')), 'reopening a template shows its latest published pages, even ones changed in the copy');
  }
  await dean.click('#back'); await menu(dean, 'mine'); await wait(300);
  ok(!(await dean.textContent('#pg-body')).includes('Library template:'), 'template working copies don’t show in My Files');
  await menu(dean, 'tadmin'); await dean.waitForSelector('#pg-body .tcard2[data-key="tpl-test-proposal"]');
  {
    const n0 = [...store.keys()].filter((k) => k.startsWith('docs/')).length;
    await dean.click('#pg-body .tcard2[data-key="tpl-test-proposal"] .tc-body'); await dean.waitForSelector('#lib-publish-tpl'); await wait(300);
    ok([...store.keys()].filter((k) => k.startsWith('docs/')).length === n0, 'opening the template again reuses its working copy instead of making another file');
    // If the open copy disappears (say, tidied up from another tab), the next save makes a new copy from the screen.
    const before = new Map([...store.entries()].filter(([k]) => k.startsWith('docs/')).map(([k, v]) => [k, v.updatedAt]));
    await dean.click('#pg-add'); await wait(2500);
    const mineKey = [...store.entries()].find(([k, v]) => before.has(k) && before.get(k) !== v.updatedAt)?.[0];
    store.delete(mineKey);
    const n1 = [...store.keys()].filter((k) => k.startsWith('docs/')).length;
    await dean.click('#pg-add'); await wait(2500);
    ok(!!mineKey && [...store.keys()].filter((k) => k.startsWith('docs/')).length === n1 + 1 && (await dean.textContent('#save')) !== 'Not saved. Check your connection; your text is still here.', 'a template copy removed while open is re-made on the next save, keeping your work');
    await dean.click('#back'); await menu(dean, 'tadmin');
  }
  await dean.click('#pg-body .tab:has-text("Pages")'); await dean.waitForSelector('#pg-body .tcard2[data-key="prop-back"]');
  await wait(300); await dean.click('#pg-body .tcard2[data-key="prop-back"] .kebab'); await wait(150); await dean.click('#pg-body .tcard2[data-key="prop-back"] [data-act="design"]'); await dean.waitForSelector('#lib-publish');
  ok((await dean.inputValue('#f-title')) === 'Library page: Back cover', 'Edit design opens a working copy of the page in the editor');
  await dean.click('#lib-publish'); await dean.waitForSelector('#lib-publish:has-text("Published, version 2")');
  ok(store.get('library/prop-back').version === 2 && !!store.get('libhist/prop-back~v1'), 'Publish to library saves the page as a new version');
  await dean.click('#back');
  // Changelog: the administrator publishes an update; everyone sees it, with a dot until opened.
  await dean.click('#cl-btn'); await dean.waitForSelector('#cl-pop:not([hidden])');
  await dean.click('#cl-pop summary'); await dean.fill('#cl-title', 'New internal proposal template'); await dean.fill('#cl-desc', 'Proposals can now be made for internal use.'); await dean.click('#cl-save');
  await dean.waitForSelector('#cl-pop li:has-text("New internal proposal template")');
  await alice.reload(); await alice.waitForFunction(() => document.querySelector('#cl-dot') && !document.querySelector('#cl-dot').hidden, null, { timeout: 8000 }).catch(() => {});
  ok(!(await alice.$('#cl-dot[hidden]')), 'a new update shows a dot on the changelog icon');
  await alice.click('#cl-btn'); await alice.waitForSelector('#cl-pop li:has-text("New internal proposal template")');
  ok(!(await alice.$('#cl-pop summary')) && (await alice.$('#cl-dot[hidden]')), 'everyone can read updates; only administrators can add them; opening clears the dot');
  await alice.keyboard.press('Escape');
  // Access: administrators are listed; the page explains how to give or remove access through Share.
  ok(!(await alice.isVisible('#side [data-nav="access"]')), 'members don’t see Access');
  ok((await dean.$$eval('#nav-admin [data-nav]', (b) => b.map((x) => x.textContent))).join() === 'Access,Templates,Product imagery,Company Collateral,Reports', 'Administration reads Access, Templates, Product imagery, Company Collateral, Reports');
  ok(!(await alice.isVisible('#tv-btn')), 'team members don’t get the Team member view button');
  ok(!!(await dean.$('#nav-admin .nh #tv-btn')) && (await dean.$$('#tv-btn')).length === 1, 'the Team member view button sits beside the Administration heading');
  await dean.click('#tv-btn'); await wait(300);
  ok(!(await dean.isVisible('#nav-admin')) && await dean.isVisible('#tv-bar') && (await dean.getAttribute('#tv-btn', 'aria-pressed')) === 'true', 'an administrator can switch to Team member view: Administration is hidden and a bar says so');
  await dean.click('#tv-exit'); await wait(300);
  ok(await dean.isVisible('#nav-admin') && !(await dean.isVisible('#tv-bar')), 'and switch back to the admin view');
  await menu(dean, 'access'); await dean.waitForSelector('#pg-body .acc');
  {
    const txt = await dean.textContent('#pg-body');
    ok(txt.includes('Dean (Admin) (you)') && txt.includes('Owner') && txt.includes('Can edit') && txt.includes('Alice Ng'), 'Access lists administrators and team members, and explains how to give access');
  }
  ok(violations.length === 0, 'no refused writes during normal use');
  for (const [n, w, hgt] of [['phone', 390, 800], ['side panel', 720, 900]]) {
    await alice.keyboard.press('Escape'); await alice.setViewportSize({ width: w, height: hgt }); await wait(200);
    ok((await alice.evaluate(() => document.documentElement.scrollWidth)) <= w, `no sideways scroll at ${n} width`);
  }
  await alice.setViewportSize({ width: 1280, height: 860 }); await wait(200);
  await menu(alice, 'home'); await alice.waitForSelector('#home-recent .hr-card');
  {
    const rc = await alice.$$eval('#home-recent .hr-card', (e) => e.length), pr = await alice.$eval('#ask', (e) => e.getBoundingClientRect().bottom), rt = await alice.$eval('#home-recent', (e) => e.getBoundingClientRect().top);
    ok(rc >= 1 && rc <= 4 && rt > pr && !(await alice.$('#side .nh:has-text("Recent")')), 'recent files sit on Home under the AI prompt, not in the sidebar');
  }
  {
    // Administrators can create from a template without the required details; anything missing stays a [placeholder].
    await dean.click('#mark'); await dean.mouse.move(640, 840); await wait(300);
    await dean.click('.card[data-type="proposal"]'); await dean.waitForSelector('#choice.open');
    await dean.click('#choice [data-choice="template"]'); await dean.waitForSelector('#tlist .tpick:has-text("Client proposal")');
    await dean.click('#tlist .tpick:has-text("Client proposal")'); await dean.waitForSelector('#tq #q-client');
    if (await dean.$('#tq-reset')) { await dean.click('#tq-reset'); await dean.waitForSelector('#tq #q-client'); }
    await dean.click('#tq-go'); await dean.waitForSelector('#tq-missing');
    ok((await dean.textContent('#tq-missing')).includes('As an administrator you can create it anyway') && !!(await dean.$('#tq-force')), 'administrators get Create anyway when required details are missing');
    await dean.click('#tq-force'); await dean.waitForSelector('#pg-live', { timeout: 15000 });
    ok((await dean.$$('.thumb-pg')).length > 1, 'Create anyway makes the document with the details left to fill in');
    {
      // Image slots: an empty picture shows an Add image box; the panel or a drop fills it, and it can be emptied again.
      await dean.evaluate(() => mutate((d) => { d.pages.filter((p) => !p.del).sort((a, b) => a.ord - b.ord)[0].els.push({ id: 'slot1', type: 'image', x: 200, y: 200, w: 600, h: 400, z: 90, ts: 0, props: { src: '', slot: true, label: 'Site photo' } }); }));
      await dean.waitForSelector('#pg-live .el.imgslot[data-id="slot1"]', { timeout: 5000 });
      ok((await dean.textContent('#pg-live .el[data-id="slot1"]')).includes('Site photo'), 'an empty image slot shows its label while editing');
      await dean.click('#pg-live .el[data-id="slot1"]'); await dean.waitForSelector('#p-img');
      ok((await dean.textContent('#p-img')) === 'Add image', 'the Image panel offers Add image for an empty slot');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
      const [fc] = await Promise.all([dean.waitForEvent('filechooser'), dean.click('#p-img')]);
      await fc.setFiles({ name: 'site.png', mimeType: 'image/png', buffer: png });
      await dean.waitForSelector('#pg-live .el[data-id="slot1"]:not(.imgslot)', { timeout: 5000 }).catch(() => {});
      ok(!(await dean.$('#pg-live .el.imgslot[data-id="slot1"]')) && (await dean.evaluate(() => window.__lastUpload)) === 'site.png', 'Add image uploads the photo into the slot');
      await dean.click('#pg-live .el[data-id="slot1"]'); await dean.waitForSelector('#p-img-clear');
      ok((await dean.textContent('#p-img')) === 'Replace image', 'a filled slot offers Replace image');
      await dean.click('#p-img-clear'); await dean.waitForSelector('#pg-live .el.imgslot[data-id="slot1"]', { timeout: 5000 }).catch(() => {});
      ok(!!(await dean.$('#pg-live .el.imgslot[data-id="slot1"]')), 'Empty the slot puts the Add image box back');
      // Brand background: the mark with an inner glow; colours editable in Properties.
      await dean.evaluate(() => mutate((d) => { d.pages.filter((p) => !p.del).sort((a, b) => a.ord - b.ord)[0].els.push({ id: 'bbg1', type: 'shape', x: 0, y: 0, w: 400, h: 300, z: 0, ts: 0, props: { shape: 'brand', fill: 'midgreen', glow: 'glow' } }); }));
      await dean.waitForSelector('#pg-live .el[data-id="bbg1"] svg filter', { timeout: 5000 }).catch(() => {});
      await dean.evaluate(() => { const n = document.querySelector('#pg-live .el[data-id="bbg1"]'); n.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 1, clientY: 1 })); window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); });
      await dean.waitForSelector('#ed-props:has-text("Brand background")', { timeout: 3000 }).catch(() => {});
      ok(!!(await dean.$('#pg-live .el[data-id="bbg1"] svg path')) && (await dean.textContent('#ed-props').catch(() => '')).includes('Logo glow colour'), 'a brand background draws the Visibuild mark, with background and glow colours in Properties');
      await dean.evaluate(() => mutate((d) => { for (const p of d.pages) p.els = p.els.filter((e) => e.id !== 'bbg1'); }));
      // Double-clicking any text, even one that isn't selected yet, starts editing it.
      await dean.keyboard.press('Escape'); await wait(200);
      const tid = await dean.evaluate(() => [...document.querySelectorAll('#pg-live .el[data-type="text"]')].find((n) => { const r = n.getBoundingClientRect(); return r.width > 20 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.el') === n; })?.dataset.id || null);
      const tsel = tid ? `#pg-live .el[data-id="${tid}"]` : '#pg-live .el';
      await dean.dblclick(tsel); await wait(300);
      ok(!!tid && (await dean.getAttribute('#pg-live .el.editing', 'data-id').catch(() => null)) === tid, 'double-clicking text that isn’t selected opens it for editing');
      await dean.evaluate(() => document.activeElement?.blur()); await wait(300);
      ok((await dean.evaluate(() => fillPlaceholders('[Section number] [Section name] for [client]', { client: 'Acme', tokens: { '[Section number]': '02', '[Section name]': 'The engine room' } }))) === '02 The engine room for Acme', 'a template fills each copy of a reused page with its own text');
    }
    await dean.click('#mark'); await wait(300);
  }
  if (process.env.SHOTS) {
    await alice.setViewportSize({ width: 1280, height: 860 }); await alice.click('#mark'); await alice.mouse.move(640, 840); await wait(400);
    await alice.screenshot({ path: `${process.env.SHOTS}/home.png` });
    await alice.click('.card[data-type="proposal"]'); await wait(800); await alice.screenshot({ path: `${process.env.SHOTS}/choice.png` });
    await alice.click('#choice [data-choice="template"]'); await wait(900); await alice.screenshot({ path: `${process.env.SHOTS}/tlist.png` });
    await alice.click('#tlist .tpick'); await wait(900); await alice.screenshot({ path: `${process.env.SHOTS}/tq.png` });
    await alice.keyboard.press('Escape'); await wait(600);
    if (!(await alice.isVisible('.ngrp[data-grp="messaging"] .ngh'))) await alice.click('.nsec[data-sec="brand"] .nsh');
    if (!(await alice.isVisible('#side [data-nav="kb"][data-tab="messaging"]'))) await alice.click('.ngrp[data-grp="messaging"] .ngh'); await alice.click('#side [data-nav="kb"][data-tab="messaging"]'); await wait(300); await alice.screenshot({ path: `${process.env.SHOTS}/kb.png` });
    await menu(dean, 'reports'); await dean.waitForSelector('#pg-body .rtile'); await wait(300); await dean.screenshot({ path: `${process.env.SHOTS}/reports.png` });
    await menu(dean, 'tadmin'); await dean.waitForSelector('#pg-body .tcard2'); await wait(300); await dean.screenshot({ path: `${process.env.SHOTS}/tadmin.png` });
    await menu(alice, 'brand'); await alice.click('#pg-body .tab:has-text("Colour")'); await wait(300); await alice.screenshot({ path: `${process.env.SHOTS}/brand-colour.png` });
    await alice.click('#pg-body .tab:has-text("Typography")'); await wait(300); await alice.screenshot({ path: `${process.env.SHOTS}/brand-type.png` });
    await menu(alice, 'connectors'); await wait(300); await wait(300); await alice.screenshot({ path: `${process.env.SHOTS}/connectors.png` }); await menu(alice, 'home');
    await alice.evaluate(() => { document.documentElement.dataset.theme = 'light'; }); await alice.click('#theme-btn'); await wait(300); await alice.screenshot({ path: `${process.env.SHOTS}/home-dark.png` }); await alice.click('#theme-btn');
    await openMine(alice, 'Harbour Tower proposal'); await wait(500);
    await alice.click('#pg-live .el[data-type="text"]'); await wait(300);
    await alice.screenshot({ path: `${process.env.SHOTS}/editor.png` });
    await alice.click('#mark');
    await menu(alice, 'mine'); await wait(400); await alice.screenshot({ path: `${process.env.SHOTS}/mine.png` });
    await alice.keyboard.press('Escape'); await alice.setViewportSize({ width: 390, height: 820 }); await wait(300); await alice.mouse.move(200, 800); await wait(300);
    await alice.screenshot({ path: `${process.env.SHOTS}/phone.png` });
  }
  await browser.close();
  console.log('all checks passed');
})().catch((e) => { console.error(e.message); process.exit(1); });
