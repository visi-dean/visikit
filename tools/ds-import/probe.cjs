// Renders each design-system component and records which /_blob/ assets it requests.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const DS = path.join(__dirname, '..', 'ds', 'project');
const FONTS = path.join(__dirname, '..', 'dsfonts', 'project', 'fonts');
const pages = JSON.parse(fs.readFileSync(path.join(__dirname, 'pages.json'), 'utf8'));
const ASSETS = path.join(__dirname, 'assets');

async function setup(page, requested) {
  await page.route('https://ds.test/**', (r) => {
    const u = new URL(r.request().url()).pathname;
    if (u === '/') return r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8">
      <link rel="stylesheet" href="/project/tokens.css"><link rel="stylesheet" href="/project/components/bundle.css">
      <style>html,body{margin:0;background:#fff}</style></head><body><div id="root" data-theme="light"></div>
      <script src="/react.js"></script><script src="/react-dom.js"></script><script src="/project/components/bundle.js"></script></body></html>` });
    if (u === '/react.js') return r.fulfill({ path: path.join(__dirname, 'node_modules/react/umd/react.production.min.js') });
    if (u === '/react-dom.js') return r.fulfill({ path: path.join(__dirname, 'node_modules/react-dom/umd/react-dom.production.min.js') });
    if (u.startsWith('/_blob/')) {
      const id = u.slice(7, 39); requested.add(id);
      const f = fs.existsSync(ASSETS) && fs.readdirSync(ASSETS).find((n) => n.startsWith(id));
      return f ? r.fulfill({ path: path.join(ASSETS, f) }) : r.fulfill({ status: 404 });
    }
    if (u.includes('/fonts/')) { const f = path.join(FONTS, path.basename(u)); return fs.existsSync(f) ? r.fulfill({ path: f }) : r.fulfill({ status: 404 }); }
    const f = path.join(DS, u.replace(/^\/project\//, ''));
    return fs.existsSync(f) ? r.fulfill({ path: f }) : r.fulfill({ status: 404 });
  });
  await page.goto('https://ds.test/');
}
module.exports = { setup, pages };

if (require.main === module) (async () => {
  const b = await chromium.launch();
  const page = await b.newPage({ viewport: { width: 2000, height: 1200 } });
  const all = new Set(), per = {};
  page.on('pageerror', (e) => console.log('ERR', e.message));
  const req = new Set();
  await setup(page, req);
  for (const p of pages) {
    req.clear();
    await page.evaluate(({ comp, props, number }) => {
      const h = React.createElement, V = window.Visibuild;
      const el = number ? h(V.DeckSlide, { number }, h(V[comp], props)) : h(V[comp], props);
      window.__root?.unmount(); window.__root = ReactDOM.createRoot(document.getElementById('root')); window.__root.render(el);
    }, p);
    await page.waitForTimeout(400);
    per[p.key] = [...req]; req.forEach((x) => all.add(x));
  }
  console.log(JSON.stringify({ total: all.size, per }, null, 0).slice(0, 3000));
  fs.writeFileSync(path.join(__dirname, 'needed.json'), JSON.stringify([...all]));
  await b.close();
})();
