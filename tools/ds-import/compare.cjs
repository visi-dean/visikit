// Renders converted pages with the app's own renderer and places them beside the originals.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const OUT = path.join(__dirname, 'out'), CMP = path.join(__dirname, 'compare');
fs.mkdirSync(CMP, { recursive: true });
const studio = fs.readFileSync('/home/user/visikit/app/studio.html', 'utf8');
const js = studio.split('<script>')[1].split('</script>')[0];
const model = js.slice(js.indexOf('// ======================= DOCUMENT MODEL'), js.indexOf('// ======================= EDITOR'));
const css = studio.split('<style>')[1].split('</style>')[0];
const blobmap = JSON.parse(fs.readFileSync(path.join(__dirname, 'blobmap.json'), 'utf8'));
const rev = Object.fromEntries(Object.entries(blobmap).map(([a, b]) => [b, a]));
const FONTS = path.join(__dirname, '..', 'dsfonts', 'project', 'fonts');
const keys = process.argv.slice(2);

(async () => {
  const b = await chromium.launch();
  const page = await b.newPage({ viewport: { width: 2000, height: 1200 } });
  page.on('pageerror', (e) => console.log('ERR', e.message));
  await page.route('https://cmp.test/**', (r) => {
    const u = new URL(r.request().url()).pathname;
    if (u === '/') return r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body style="margin:0;padding:0;background:#fff"><svg id="mark"></svg><div id="out"></div>
      <script>const $=(id)=>document.getElementById(id);function h(tag,attrs={},...kids){const el=document.createElement(tag);for(const[k,v]of Object.entries(attrs)){if(v==null||v===false)continue;if(k.startsWith('on'))el.addEventListener(k.slice(2),v);else if(k==='text')el.textContent=v;else el.setAttribute(k,v===true?'':v);}for(const k of kids.flat())if(k!=null&&k!==false)el.append(k instanceof Node?k:document.createTextNode(String(k)));return el;}let me={id:'x'};${model};window.render=(pg,type)=>{const n=pageNode(pg,type);document.getElementById('out').replaceChildren(n);};</script></body></html>` });
    if (u.startsWith('/_blob/')) { const id = rev[u.slice(7)]; const f = id && fs.readdirSync(path.join(__dirname, 'assets')).find((n) => n.startsWith(id)); return f ? r.fulfill({ path: path.join(__dirname, 'assets', f) }) : r.fulfill({ status: 404 }); }
    if (u.startsWith('/decor/')) return r.fulfill({ path: path.join(OUT, path.basename(u)) });
    if (u.startsWith('/fonts/')) return r.fulfill({ path: path.join(FONTS, path.basename(u)) });
    return r.fulfill({ status: 404 });
  });
  await page.goto('https://cmp.test/');
  for (const f of fs.readdirSync(OUT).filter((n) => n.endsWith('.json'))) {
    const d = JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));
    if (keys.length && !keys.includes(d.key)) continue;
    const els = d.els.map((e, i) => ({ ...e, id: 'e' + i }));
    if (d.decorFile) els.unshift({ id: 'decor', type: 'image', x: 0, y: 0, w: d.type === 'pitch_deck' ? 1920 : 794, h: d.type === 'pitch_deck' ? 1080 : 1123, z: -1, props: { src: null, fit: 'fill' }, _decor: `/decor/${d.decorFile}` });
    await page.evaluate(({ els, bg, type }) => { render({ bg, els }, type); }, { els, bg: d.bg, type: d.type });
    if (d.decorFile) await page.evaluate((src) => { const n = document.querySelector('[data-id="decor"]'); n.style.background = 'none'; const i = document.createElement('img'); i.src = src; i.style.cssText = 'width:100%;height:100%;display:block'; n.append(i); }, `/decor/${d.decorFile}`);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.all([...document.images].map((i) => i.complete ? 0 : new Promise((r) => { i.onload = i.onerror = r; }))));
    await page.waitForTimeout(150);
    const [W, H] = d.type === 'pitch_deck' ? [1920, 1080] : [794, 1123];
    const ours = await page.screenshot({ clip: { x: 0, y: 0, width: W, height: H } });
    fs.writeFileSync(path.join(CMP, `${d.key}.ours.png`), ours);
    const ref = fs.readFileSync(path.join(OUT, `${d.key}.ref.png`));
    const p2 = await b.newPage({ viewport: { width: 1400, height: 600 } });
    await p2.setContent(`<body style="margin:0;display:flex;gap:8px;background:#888;padding:8px"><img style="width:688px" src="data:image/png;base64,${ref.toString('base64')}"><img style="width:688px" src="data:image/png;base64,${ours.toString('base64')}"></body>`);
    await p2.waitForTimeout(100);
    await p2.screenshot({ path: path.join(CMP, `${d.key}.png`), fullPage: true }); await p2.close();
  }
  await b.close();
  console.log('done');
})();
