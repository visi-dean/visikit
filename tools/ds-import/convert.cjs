// Converts each Branded Asset Creator component into Collateral Studio page data:
// editable text, shapes and images, plus one locked "decor" image for the purely
// decorative backdrop (gradients, glows, stepped bands) that has no editable equivalent.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { setup, pages } = require('./probe.cjs');
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });
const blobmap = JSON.parse(fs.readFileSync(path.join(__dirname, 'blobmap.json'), 'utf8'));
const DIM = { pitch_deck: [1920, 1080], proposal: [794, 1123], one_pager: [794, 1123] };
const only = process.argv[2];

function extract({ W, H }) {
  const root = [...document.querySelectorAll('#root *')].find((n) => { const r = n.getBoundingClientRect(); return Math.abs(r.width - W) < 2 && Math.abs(r.height - H) < 2; });
  if (!root) return { error: 'no slide root' };
  for (const n of document.querySelectorAll('.vb-ph,.vb-pph')) { n.style.setProperty('color', 'inherit', 'important'); n.style.setProperty('background', 'transparent', 'important'); n.style.setProperty('padding', '0', 'important'); }
  const R = root.getBoundingClientRect(), k = R.width / W;
  const box = (r) => ({ x: (r.left - R.left) / k, y: (r.top - R.top) / k, w: r.width / k, h: r.height / k });
  const hex = (c) => { const m = c && c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(',').map((s) => parseFloat(s)); if (p.length > 3 && p[3] === 0) return null; return '#' + p.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase() + (p.length > 3 && p[3] < 1 ? Math.round(p[3] * 255).toString(16).padStart(2, '0').toUpperCase() : ''); };
  const visible = (n, cs) => cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.01;
  const inside = (b) => b.w > 0.5 && b.h > 0.5 && b.x < W && b.y < H && b.x + b.w > 0 && b.y + b.h > 0;
  const els = [], hide = [], strip = [];
  let z = 0;
  const blobOf = (u) => { const m = (u || '').match(/_blob\/([0-9a-f]{32})/); return m ? m[1] : null; };
  const isInline = (n) => { const d = getComputedStyle(n).display; return d === 'inline' || n.tagName === 'BR'; };
  function textEl(n, rangeNode, cs) {
    const r = document.createRange(); r.selectNodeContents(rangeNode);
    const rb = box(r.getBoundingClientRect()); if (!inside(rb)) return;
    const text = (rangeNode.nodeType === 3 ? rangeNode.textContent : n.innerText).replace(/ /g, ' ').replace(/[ \t]+\n/g, '\n').trim();
    if (!text) return;
    const cb = box(n.getBoundingClientRect()), pl = parseFloat(cs.paddingLeft) / 1, pr = parseFloat(cs.paddingRight);
    const align = cs.textAlign === 'center' ? 'center' : (cs.textAlign === 'right' || cs.textAlign === 'end') ? 'right' : 'left';
    const need = rb.w * 1.03 + 8;
    let x = rb.x, w = need;
    if (align !== 'left') { const cw = cb.w - pl - pr; w = Math.max(cw, need); x = align === 'center' ? rb.x + rb.w / 2 - w / 2 : rb.x + rb.w - w; }
    const fs = parseFloat(cs.fontSize), lhpx = cs.lineHeight === 'normal' ? fs * 1.2 : parseFloat(cs.lineHeight);
    els.push({ type: 'text', x, y: rb.y, w: Math.max(w, 4), h: rb.h + 2, z: z++, props: {
      text, font: /Karelia/i.test(cs.fontFamily) ? 'display' : 'sans', weight: Number(cs.fontWeight) >= 500 ? 500 : 400, size: Math.round(fs * 100) / 100,
      lh: Math.round((lhpx / fs) * 1000) / 1000, ls: cs.letterSpacing === 'normal' ? 0 : Math.round((parseFloat(cs.letterSpacing) / fs) * 1000) / 1000,
      color: hex(cs.color) || '#1F2933', align, upper: cs.textTransform === 'uppercase', italic: cs.fontStyle === 'italic' } });
    hide.push(n);
  }
  function walk(n) {
    const cs = getComputedStyle(n);
    if (!visible(n, cs)) return;
    const b = box(n.getBoundingClientRect());
    const tag = n.tagName.toLowerCase();
    if (tag === 'img') {
      if (!inside(b)) return;
      let clip = { ...b }, op = 1;
      for (let a = n; a && a !== root.parentElement; a = a.parentElement) {
        const acs = getComputedStyle(a); op *= parseFloat(acs.opacity);
        if (a !== n && (acs.overflow !== 'visible' || acs.overflowX !== 'visible' || acs.overflowY !== 'visible')) {
          const ab = box(a.getBoundingClientRect()); const x1 = Math.max(clip.x, ab.x), y1 = Math.max(clip.y, ab.y), x2 = Math.min(clip.x + clip.w, ab.x + ab.w), y2 = Math.min(clip.y + clip.h, ab.y + ab.h);
          clip = { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
        }
      }
      clip = { x: Math.max(0, clip.x), y: Math.max(0, clip.y), w: Math.min(W, clip.x + clip.w) - Math.max(0, clip.x), h: Math.min(H, clip.y + clip.h) - Math.max(0, clip.y) };
      const cropped = Math.abs(clip.w - b.w) > 1 || Math.abs(clip.h - b.h) > 1;
      const filt = cs.filter !== 'none' && /^((grayscale|opacity|brightness|contrast|saturate)\([0-9.]+%?\)\s*)+$/.test(cs.filter) ? cs.filter : null;
      els.push({ type: 'image', ...clip, z: z++, props: { src: blobOf(n.currentSrc || n.src), fit: cs.objectFit === 'contain' ? 'contain' : cs.objectFit === 'cover' ? 'cover' : 'fill', radius: parseFloat(cs.borderTopLeftRadius) || 0, alt: n.alt || '',
        ...(cropped ? { inner: { x: b.x - clip.x, y: b.y - clip.y, w: b.w, h: b.h } } : {}), ...(filt ? { filter: filt } : {}), ...(op < 0.99 ? { opacity: Math.round(op * 100) / 100 } : {}) } });
      hide.push(n); return;
    }
    if (tag === 'svg') {
      if (!inside(b)) return;
      if (b.w * b.h > W * H * 0.25) return;            // big decorative svg: stays in the decor layer
      const clone = n.cloneNode(true), src = [n, ...n.querySelectorAll('*')], dst = [clone, ...clone.querySelectorAll('*')];
      src.forEach((s, i) => { const c = getComputedStyle(s); for (const p of ['fill', 'stroke']) { const v = c[p]; if (v && v !== 'none') dst[i].setAttribute(p, v); } if (c.strokeWidth) dst[i].setAttribute('stroke-width', c.strokeWidth); });
      clone.setAttribute('width', b.w); clone.setAttribute('height', b.h); clone.removeAttribute('class'); clone.removeAttribute('style');
      const xml = new XMLSerializer().serializeToString(clone);
      els.push({ type: 'image', ...b, z: z++, props: { src: 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(xml))), fit: 'fill', radius: 0 } }); hide.push(n); return;
    }
    const gradient = /^(linear|radial)-gradient\(/.test(cs.backgroundImage) && !/url\(/.test(cs.backgroundImage) && !/\),\s*(linear|radial)/.test(cs.backgroundImage) ? cs.backgroundImage : null;
    const decorBg = cs.backgroundImage !== 'none' && !/url\(/.test(cs.backgroundImage) && !gradient;
    const complex = cs.clipPath !== 'none' || (cs.maskImage && cs.maskImage !== 'none') || decorBg;
    if (n !== root && complex && inside(b) && b.w * b.h < W * H * 0.15) {
      els.push({ type: 'image', ...b, z: z++, props: { src: '__shot__', fit: 'fill', radius: 0 }, _shot: { ...b } }); hide.push(n); return;
    }
    const bg = hex(cs.backgroundColor);
    const sides = ['Top', 'Right', 'Bottom', 'Left'].map((sd) => ({ sd, w: parseFloat(cs[`border${sd}Width`]) || 0, st: cs[`border${sd}Style`], c: hex(cs[`border${sd}Color`]) })).map((x) => ({ ...x, on: x.w > 0 && x.st !== 'none' && !!x.c }));
    const allSame = sides.every((x) => x.on) && sides.every((x) => x.w === sides[0].w && x.c === sides[0].c && x.st === sides[0].st);
    let used = false;
    if (n !== root && !complex && inside(b) && (bg || allSame || gradient)) {
      els.push({ type: 'shape', ...b, z: z++, props: { shape: parseFloat(cs.borderTopLeftRadius) >= Math.min(b.w, b.h) / 2 - 0.5 ? 'ellipse' : 'rect', fill: bg || 'none', radius: parseFloat(cs.borderTopLeftRadius) || 0, opacity: parseFloat(cs.opacity) < 0.99 ? parseFloat(cs.opacity) : 1, ...(gradient ? { gradient } : {}),
        ...(allSame ? { stroke: sides[0].c, strokeWidth: sides[0].w, dashed: sides[0].st === 'dashed' } : {}) } });
      used = true;
    }
    if (n !== root && !complex && inside(b) && !allSame) for (const x of sides) if (x.on) {
      const t = x.w / k, line = x.sd === 'Top' ? { x: b.x, y: b.y, w: b.w, h: t } : x.sd === 'Bottom' ? { x: b.x, y: b.y + b.h - t, w: b.w, h: t } : x.sd === 'Left' ? { x: b.x, y: b.y, w: t, h: b.h } : { x: b.x + b.w - t, y: b.y, w: t, h: b.h };
      els.push({ type: 'shape', ...line, z: z++, props: { shape: 'rect', fill: x.c, radius: 0, opacity: 1 } }); used = true;
    }
    if (used) strip.push(n);
    const bgUrl = blobOf(cs.backgroundImage);
    if (bgUrl && inside(b)) { els.push({ type: 'image', ...b, z: z++, props: { src: bgUrl, fit: cs.backgroundSize === 'contain' ? 'contain' : 'cover', radius: parseFloat(cs.borderTopLeftRadius) || 0 } }); strip.push(n); }
    // Absolutely positioned ::before/::after layers (photo overlays, tints) become shapes in place.
    const pseudoLayer = (pseudo) => { {
      const ps = getComputedStyle(n, pseudo);
      if (!ps || ps.content === 'none' || ps.position !== 'absolute' || ps.display === 'none') return;
      const pg = /^(linear|radial)-gradient\(/.test(ps.backgroundImage) && !/url\(/.test(ps.backgroundImage) && !/\),\s*(linear|radial)/.test(ps.backgroundImage) ? ps.backgroundImage : null;
      const pbg = hex(ps.backgroundColor);
      if (!pg && !pbg) return;
      const px = (v) => (v === 'auto' ? null : parseFloat(v) / k * k);
      const l = px(ps.left), t = px(ps.top), r = px(ps.right), bt = px(ps.bottom);
      const pw = ps.width !== 'auto' ? parseFloat(ps.width) : (l != null && r != null ? b.w * k - l - r : null);
      const ph = ps.height !== 'auto' ? parseFloat(ps.height) : (t != null && bt != null ? b.h * k - t - bt : null);
      if (pw == null || ph == null) return;
      const x = b.x + (l != null ? l : b.w * k - (r || 0) - pw) / k, y = b.y + (t != null ? t : b.h * k - (bt || 0) - ph) / k;
      const pb = { x, y, w: pw / k, h: ph / k };
      if (!inside(pb)) return;
      els.push({ type: 'shape', ...pb, z: z++, props: { shape: 'rect', fill: pbg || 'none', radius: parseFloat(ps.borderTopLeftRadius) || 0, opacity: parseFloat(ps.opacity) < 0.99 ? parseFloat(ps.opacity) : 1, ...(pg ? { gradient: pg } : {}) } });
      n.classList.add(pseudo === '::before' ? '__nobefore' : '__noafter');
    } };
    pseudoLayer('::before');
    const kids = [...n.childNodes];
    const hasText = kids.some((c) => c.nodeType === 3 && c.textContent.trim());
    const elKids = kids.filter((c) => c.nodeType === 1);
    if ((hasText || elKids.length) && n.innerText && n.innerText.trim() && elKids.every(isInline) && cs.display !== 'inline') { textEl(n, n, cs); pseudoLayer('::after'); return; }
    const raised = (c) => c.nodeType === 1 && (parseInt(getComputedStyle(c).zIndex) || 0) > 0;
    for (const c of kids) {
      if (raised(c)) continue;
      if (c.nodeType === 3 && c.textContent.trim()) textEl(n, c, cs);
      else if (c.nodeType === 1) walk(c);
    }
    pseudoLayer('::after');
    for (const c of kids.filter(raised).sort((a, b) => (parseInt(getComputedStyle(a).zIndex) || 0) - (parseInt(getComputedStyle(b).zIndex) || 0))) walk(c);
  }
  walk(root);
  const rcs = getComputedStyle(root);
  const bgHex = hex(rcs.backgroundColor) || '#FFFFFF';
  window.__hide = () => {
    // Hide everything extracted so a screenshot shows only the decorative remainder.
    for (const n of hide) n.style.setProperty('visibility', 'hidden', 'important');
    for (const n of document.querySelectorAll('.__nobefore,.__noafter')) n.classList.add('__hidepseudo');
    for (const n of strip) { n.style.setProperty('background-color', 'transparent', 'important'); n.style.setProperty('background-image', 'none', 'important'); n.style.setProperty('border-color', 'transparent', 'important'); }
  };
  return { els, bg: bgHex, rect: { x: R.left, y: R.top, w: R.width, h: R.height } };
}

async function decorFraction(page, buf, bg) {
  return page.evaluate(async ({ b64, bg }) => {
    const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const x = c.getContext('2d'); x.drawImage(img, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data, br = parseInt(bg.slice(1, 3), 16), bgc = parseInt(bg.slice(3, 5), 16), bb = parseInt(bg.slice(5, 7), 16);
    let diff = 0; for (let i = 0; i < d.length; i += 16) if (Math.abs(d[i] - br) + Math.abs(d[i + 1] - bgc) + Math.abs(d[i + 2] - bb) > 18) diff++;
    return diff / (d.length / 16);
  }, { b64: buf.toString('base64'), bg });
}

(async () => {
  const b = await chromium.launch();
  const page = await b.newPage({ viewport: { width: 2000, height: 1300 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.log('ERR', e.message));
  await setup(page, new Set());
  await page.addStyleTag({ content: '.vb-pph{color:inherit!important;background:none!important;padding:0!important}' });
  await page.addStyleTag({ content: '.__nobefore.__hidepseudo::before,.__noafter.__hidepseudo::after{visibility:hidden!important}' });
  const report = [];
  for (const p of pages) {
    if (only && p.key !== only) continue;
    const [W, H] = DIM[p.type];
    await page.evaluate(({ comp, props, number, W, H }) => {
      const h = React.createElement, V = window.Visibuild;
      const el = number ? h(V.DeckSlide, { number }, h(V[comp], props)) : h(V[comp], props);
      const r = document.getElementById('root'); r.style.width = W + 'px'; r.style.height = H + 'px';
      window.__root?.unmount(); window.__root = ReactDOM.createRoot(r); window.__root.render(el);
    }, { ...p, W, H });
    await page.waitForTimeout(500);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => Promise.all([...document.images].map((i) => i.complete ? 0 : new Promise((r) => { i.onload = i.onerror = r; }))));
    const full = await page.screenshot({ clip: { x: 0, y: 0, width: W, height: H } });
    fs.writeFileSync(path.join(OUT, `${p.key}.ref.png`), full);
    const res = await page.evaluate(extract, { W, H });
    if (res.error) { report.push([p.key, res.error]); continue; }
    for (const e of res.els) if (e._shot) {
      const c = e._shot, buf = await page.screenshot({ clip: { x: res.rect.x + c.x * (res.rect.w / W), y: res.rect.y + c.y * (res.rect.w / W), width: Math.max(1, c.w * (res.rect.w / W)), height: Math.max(1, c.h * (res.rect.w / W)) }, omitBackground: false });
      e.props.src = 'data:image/png;base64,' + buf.toString('base64'); delete e._shot;
    }
    await page.evaluate(() => window.__hide());
    await page.waitForTimeout(50);
    const decor = await page.screenshot({ clip: { x: res.rect.x, y: res.rect.y, width: res.rect.w, height: res.rect.h } });
    const frac = await decorFraction(page, decor, res.bg.slice(0, 7));
    let decorFile = null;
    if (frac > 0.002) { decorFile = `${p.key}.decor.png`; fs.writeFileSync(path.join(OUT, decorFile), decor); }
    const unmapped = new Set();
    for (const e of res.els) if (e.type === 'image' && e.props.src && !e.props.src.startsWith('data:')) { const m = blobmap[e.props.src]; if (!m) unmapped.add(e.props.src); e.props.src = m ? `/_blob/${m}` : null; }
    const els = res.els.filter((e) => !(e.type === 'image' && !e.props.src)).map((e) => ({ ...e, x: Math.round(e.x * 10) / 10, y: Math.round(e.y * 10) / 10, w: Math.round(e.w * 10) / 10, h: Math.round(e.h * 10) / 10 }));
    fs.writeFileSync(path.join(OUT, `${p.key}.json`), JSON.stringify({ ...p, bg: res.bg, decorFile, els }));
    report.push([p.key, `${els.length} els`, `text ${els.filter((e) => e.type === 'text').length}`, `img ${els.filter((e) => e.type === 'image').length}`, `decor ${decorFile ? Math.round(frac * 100) + '%' : 'none'}`, unmapped.size ? `UNMAPPED ${[...unmapped]}` : '']);
  }
  console.log(report.map((r) => r.join(' | ')).join('\n'));
  await b.close();
})();
