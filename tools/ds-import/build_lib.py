import json, glob, os
D = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(D, 'lib'); os.makedirs(OUT, exist_ok=True)
DECOR = {'pitch-cover': '/_blob/1cf208b30d64080d6b9ea2995fb33900', 'pitch-demo': '/_blob/f667a7ce1931b4c02f446b1c6550bb3a', 'pitch-stories': '/_blob/f680116ed54b4890325fa3197fb227f5'}
bm = json.load(open(os.path.join(D, 'blobmap.json')))
LOGOS = {'/_blob/' + bm[s] for s in ['e6eccaa7ba85615396615f3a94629340', 'bab503b0d01dbd75cbb33b222f2357a1', '2d03401ef61646caf5f57a1363c884f4', 'f701487dc9473eeabc023b1da0dbfff3']}
SW = {'#1F2933': 'charcoal', '#353E47': 'c90', '#4B545C': 'c80', '#D2D4D6': 'c20', '#E9EAEB': 'c10', '#FFFFFF': 'white', '#29FF7A': 'green', '#006E57': 'midgreen', '#4272FF': 'blue', '#FF7A00': 'orange', '#BF70FF': 'purple'}
DIM = {'pitch_deck': (1920, 1080), 'proposal': (794, 1123), 'one_pager': (794, 1123)}
NOW = '2026-12-02T05:00:00Z'
records = {}
for f in sorted(glob.glob(os.path.join(D, 'out', '*.json'))):
    p = json.load(open(f))
    W, H = DIM[p['type']]
    els = []
    if p['key'] in DECOR:
        els.append({'id': f"{p['key']}-decor", 'type': 'image', 'x': 0, 'y': 0, 'w': W, 'h': H, 'z': -1, 'locked': True, 'props': {'src': DECOR[p['key']], 'fit': 'fill', 'radius': 0, 'alt': ''}})
    for i, e in enumerate(p['els']):
        pr = e['props']
        for k in ('color', 'fill', 'stroke'):
            if isinstance(pr.get(k), str) and pr[k].upper() in SW: pr[k] = SW[pr[k].upper()]
        el = {'id': f"{p['key']}-{i}", 'type': e['type'], 'x': e['x'], 'y': e['y'], 'w': e['w'], 'h': e['h'], 'z': e['z'], 'props': pr}
        if e['type'] == 'image' and pr.get('src') in LOGOS: el['locked'] = True
        if p['key'] == 'pitch-team': el['locked'] = True          # founders' bios are never edited
        els.append(el)
    rec = {'kind': 'page', 'key': p['key'], 'name': p['name'], 'type': p['type'], 'category': p['category'], 'source': 'Branded Asset Creator', 'version': 1, 'status': 'published', 'publishedAt': NOW,
           'page': {'bg': SW.get(p['bg'].upper()[:7], p['bg'][:7]), 'els': els}}
    records[p['key']] = rec
deck = ['pitch-cover', 'pitch-agenda', 'pitch-team', 'pitch-support', 'pitch-stats', 'pitch-why', 'pitch-issues', 'pitch-findings', 'pitch-review', 'pitch-demo', 'pitch-onboarding', 'pitch-nextsteps', 'PRICING', 'pitch-customers', 'pitch-close']
templates = {
    'tpl-pitch-gc': ('Sales pitch deck: general contractor', 'pitch_deck', 'The standard 15-slide Visibuild deck with general contractor pricing.', [k if k != 'PRICING' else 'pitch-pricing' for k in deck]),
    'tpl-pitch-partner': ('Sales pitch deck: trade partner', 'pitch_deck', 'The standard deck with trade partner pricing, for subcontractors, suppliers and consultants.', [k if k != 'PRICING' else 'pitch-partner-pricing' for k in deck]),
    'tpl-proposal': ('Client proposal', 'proposal', 'Cover, introduction, challenges, one module page, implementation, onboarding, support, commercials, security and back cover.', ['prop-cover', 'prop-intro', 'prop-challenges', 'prop-problem', 'prop-module', 'prop-implementation', 'prop-onboarding', 'prop-success', 'prop-numbers', 'prop-differentiators', 'prop-framework', 'prop-position', 'prop-security', 'prop-back']),
}
for k in ['op-why', 'op-vertical', 'op-module', 'op-tickets', 'op-techstack', 'op-onboarding', 'op-pricing']:
    templates['tpl-' + k] = (f"One-pager: {records[k]['name']}", 'one_pager', 'A ready-made Visibuild one-pager.', [k])
for tid, (name, typ, desc, keys) in templates.items():
    missing = [k for k in keys if k not in records]
    assert not missing, missing
    records[tid] = {'kind': 'template', 'key': tid, 'name': name, 'type': typ, 'description': desc, 'pages': keys, 'source': 'Branded Asset Creator', 'version': 1, 'status': 'published', 'publishedAt': NOW}
writes = []
for k, r in records.items():
    fp = os.path.join(OUT, f'{k}.json'); json.dump(r, open(fp, 'w'))
    writes.append({'op': 'set', 'collection': 'library', 'doc_id': k, 'file_path': fp})
json.dump(writes, open(os.path.join(D, 'writes.json'), 'w'))
print(len(writes), 'records;', sum(os.path.getsize(w['file_path']) for w in writes), 'bytes')
