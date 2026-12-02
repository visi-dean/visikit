// Access-boundary tests for the Collateral Studio permission model, run
// against a real Postgres with the production migrations. Each test maps to
// an acceptance scenario in the brief (section 23) or a stated rule.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDatabase, sampleTemplateContent, expectPgError, json } from './harness.js';

let db, admin, alice, bob, carol, template;

before(async () => {
  db = await createTestDatabase();
  admin = await db.signUp('design.manager@visibuild.com', 'Design Manager');
  alice = await db.signUp('alice@visibuild.com', 'Alice');
  bob = await db.signUp('bob@visibuild.com', 'Bob');
  carol = await db.signUp('carol@visibuild.com', 'Carol');

  await db.call(admin, 'publish_brand_version', {
    colors: [{ id: 'navy', value: '#0B1F3A' }, { id: 'teal', value: '#16A3A3' }],
    fonts: [{ id: 'sans', family: 'Inter', weights: [400, 600, 700] }],
  }, 'Initial brand');
  template = await db.call(admin, 'create_resource', 'template', 'Sales Pitch Deck', ['pitch_deck']);
  await db.call(admin, 'publish_resource_version', template, sampleTemplateContent('v1'), 'First version');
});

after(async () => db && db.close());

describe('identity', () => {
  test('only company email domains can sign in', async () => {
    await expectPgError(db.signUp('someone@gmail.com'), /email_domain_not_allowed/);
  });

  test('bootstrap admin is an administrator; others are not', async () => {
    assert.equal((await db.call(admin, 'whoami')).is_admin, true);
    assert.equal((await db.call(alice, 'whoami')).is_admin, false);
  });

  test('anonymous callers cannot execute any function', async () => {
    await expectPgError(db.call(null, 'list_documents', 'mine', {}), /permission denied/);
    await expectPgError(db.call(null, 'whoami'), /permission denied/);
  });

  test('a member cannot grant themselves admin', async () => {
    await expectPgError(db.call(alice, 'grant_admin', alice.id), /admin_only/);
    await expectPgError(db.as(alice, (c) => c.query('insert into public.app_admins (user_id) values ($1)', [alice.id])),
      /permission denied/);
  });

  test('admins can add another admin, and the last admin cannot be removed', async () => {
    await db.call(admin, 'grant_admin', carol.id);
    assert.equal((await db.call(carol, 'whoami')).is_admin, true);
    await db.call(admin, 'revoke_admin', carol.id);
    assert.equal((await db.call(carol, 'whoami')).is_admin, false);
    await expectPgError(db.call(admin, 'revoke_admin', admin.id), /cannot_remove_last_admin/);
  });
});

describe('Scenario 1: template-led creation', () => {
  test('placeholders are filled from the information step', async () => {
    const id = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Acme pitch',
      { 'Client Name': 'Acme Construction' }, null, null, 'Harbour Tower');
    const doc = await db.call(alice, 'get_document', id);
    const texts = doc.pages.flatMap((p) => p.elements).map((e) => e.props.text).filter(Boolean);
    assert.ok(texts.includes('Visibuild for Acme Construction'));
    assert.ok(texts.includes('Harbour Tower — v1'));
    assert.ok(texts.includes('[Insert Relevant Results]'), 'unfilled placeholders stay editable');
    assert.equal(doc.client_name, 'Acme Construction');
    assert.equal(doc.page_width, 1920);
    assert.equal(doc.status, 'in_progress');
  });

  test('skipping the information step leaves placeholders in place', async () => {
    const id = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Untitled deck', {});
    const doc = await db.call(alice, 'get_document', id);
    assert.ok(doc.pages[0].elements.some((e) => e.props.text === 'Visibuild for [Client Name]'));
  });
});

describe('Scenario 2: blank creation', () => {
  test('blank document has a starting page and accepts library pages', async () => {
    const page = await db.call(admin, 'create_resource', 'page', 'Our Results (deck)', ['pitch_deck'], '', 'our-results');
    await db.call(admin, 'publish_resource_version', page, { pages: [{ props: { name: 'Our Results' }, elements: [
      { type: 'text', z: 1, props: { text: 'Results', x: 0, y: 0, w: 100, h: 50 } }] }] });
    const id = await db.call(alice, 'create_document', 'pitch_deck', 'Scratch deck');
    let doc = await db.call(alice, 'get_document', id);
    assert.equal(doc.pages.length, 1);
    const r = await db.call(alice, 'apply_document_ops', id, doc.revision, [{ op: 'insert_library_page', resource_id: page }]);
    assert.equal(r.applied, 1);
    doc = await db.call(alice, 'get_document', id);
    assert.equal(doc.pages.length, 2);
    assert.equal(doc.pages[1].props.name, 'Our Results');
    assert.ok(doc.pages[1].source_resource_version_id, 'records which library version was used');
  });

  test('a library page designed for decks cannot be inserted into a proposal', async () => {
    const page = (await db.sys(`select id from resources where name = 'Our Results (deck)'`))[0].id;
    const id = await db.call(alice, 'create_document', 'proposal', 'Proposal');
    const r = await db.call(alice, 'apply_document_ops', id, 0, [{ op: 'insert_library_page', resource_id: page }]);
    assert.equal(r.rejected[0].reason, 'resource_not_available');
  });

  test('one-pagers are limited to one page', async () => {
    const id = await db.call(alice, 'create_document', 'one_pager', 'Product one-pager');
    await expectPgError(db.call(alice, 'apply_document_ops', id, 0, [{ op: 'insert_page', page: { props: {} } }]),
      /page_limit_exceeded/);
  });
});

describe('Scenario 5: private workspaces and sharing', () => {
  let docId;
  before(async () => {
    docId = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Alice private deck', {});
  });

  test('another employee cannot see, open, edit or probe the document', async () => {
    assert.deepEqual(await db.call(bob, 'list_documents', 'mine', {}), []);
    assert.deepEqual(await db.call(bob, 'list_documents', 'shared', {}), []);
    // Same error as an id that does not exist — ids cannot be probed.
    const e1 = await expectPgError(db.call(bob, 'get_document', docId), /document_not_found/);
    const e2 = await expectPgError(db.call(bob, 'get_document', '00000000-0000-0000-0000-000000000000'), /document_not_found/);
    assert.equal(e1.code, e2.code);
    await expectPgError(db.call(bob, 'apply_document_ops', docId, 0, json([])), /document_not_found/);
    await expectPgError(db.call(bob, 'duplicate_document', docId, null), /document_not_found/);
    await expectPgError(db.call(bob, 'archive_document', docId), /document_not_found/);
    // Direct table access returns nothing either.
    const rows = await db.as(bob, async (c) => (await c.query('select id from documents where id = $1', [docId])).rows);
    assert.equal(rows.length, 0);
    const pages = await db.as(bob, async (c) => (await c.query('select id from document_pages where document_id = $1', [docId])).rows);
    assert.equal(pages.length, 0);
    const upd = await db.as(bob, (c) => c.query(`update documents set title = 'hacked' where id = $1`, [docId]));
    assert.equal(upd.rowCount, 0);
  });

  test('"can view" allows reading only', async () => {
    await db.call(alice, 'share_document', docId, bob.id, 'view');
    const shared = await db.call(bob, 'list_documents', 'shared', {});
    assert.equal(shared.length, 1);
    assert.equal(shared[0].permission, 'view');
    assert.equal(shared[0].owner_id, alice.id);
    const doc = await db.call(bob, 'get_document', docId);
    assert.equal(doc.access, 'view');
    await expectPgError(db.call(bob, 'apply_document_ops', docId, doc.revision, json([])), /forbidden: requires edit/);
    await expectPgError(db.call(bob, 'add_comment', docId, 'Looks good'), /forbidden: requires comment/);
    await expectPgError(db.call(bob, 'duplicate_document', docId, null), /forbidden: requires edit/);
  });

  test('"can comment" allows comments but not edits', async () => {
    await db.call(alice, 'share_document', docId, bob.id, 'comment');
    const commentId = await db.call(bob, 'add_comment', docId, 'Can we add the safety stats?');
    assert.ok(commentId);
    await expectPgError(db.call(bob, 'apply_document_ops', docId, 0, json([])), /forbidden: requires edit/);
    await expectPgError(db.call(bob, 'duplicate_document', docId, null), /forbidden: requires edit/);
  });

  test('"can edit" allows edits and duplicating, but not sharing, deleting or moving', async () => {
    await db.call(alice, 'share_document', docId, bob.id, 'edit');
    const doc = await db.call(bob, 'get_document', docId);
    const heading = doc.pages[0].elements.find((e) => e.type === 'text');
    const r = await db.call(bob, 'apply_document_ops', docId, doc.revision,
      [{ op: 'update_element', id: heading.id, set: { text: 'Visibuild for Bob’s client' } }]);
    assert.equal(r.applied, 1);
    await expectPgError(db.call(bob, 'share_document', docId, carol.id, 'view'), /only the owner can manage sharing/);
    await expectPgError(db.call(bob, 'archive_document', docId), /only the owner can delete/);
    const copyId = await db.call(bob, 'duplicate_document', docId, 'Bob copy');
    const copy = await db.call(bob, 'get_document', copyId);
    assert.equal(copy.owner_id, bob.id, 'the copy belongs to the person who duplicated it');
    assert.equal(copy.access, 'owner');
    assert.equal(copy.folder_id, null, 'never placed in the original owner\'s folders');
    await expectPgError(db.call(alice, 'get_document', copyId), /document_not_found/);
    assert.equal((await db.call(alice, 'get_document', docId)).title, 'Alice private deck', 'original untouched');
    await expectPgError(db.call(bob, 'move_document', docId, null), /only the owner can move/);
  });

  test('removing access takes effect immediately', async () => {
    await db.call(alice, 'unshare_document', docId, bob.id);
    await expectPgError(db.call(bob, 'get_document', docId), /document_not_found/);
  });

  test('sharing notifies the recipient once per change', async () => {
    await db.call(alice, 'share_document', docId, carol.id, 'view');
    await db.call(alice, 'share_document', docId, carol.id, 'view');
    const n = await db.as(carol, async (c) => (await c.query(`select kind from notifications where document_id = $1`, [docId])).rows);
    assert.deepEqual(n.map((r) => r.kind), ['shared']);
  });
});

describe('Scenario 6: administrator access', () => {
  let docId;
  before(async () => {
    docId = await db.call(alice, 'create_document', 'proposal', 'Alice confidential proposal');
  });

  test('admin opens, edits, comments on and duplicates an unshared document', async () => {
    const doc = await db.call(admin, 'get_document', docId);
    assert.equal(doc.access, 'admin');
    const r = await db.call(admin, 'apply_document_ops', docId, doc.revision,
      [{ op: 'update_page', id: doc.pages[0].id, set: { name: 'Cover (admin edit)' } }]);
    assert.equal(r.applied, 1);
    assert.ok(await db.call(admin, 'add_comment', docId, 'Please use the new cover'));
    const copy = await db.call(admin, 'duplicate_document', docId, 'Admin copy');
    assert.equal((await db.call(admin, 'get_document', copy)).owner_id, admin.id);
    // The original is unchanged by the duplication.
    assert.equal((await db.call(alice, 'get_document', docId)).title, 'Alice confidential proposal');
  });

  test('admin sees all company collateral; members cannot', async () => {
    const all = await db.call(admin, 'list_documents', 'company', { owner_id: alice.id });
    assert.ok(all.some((d) => d.id === docId));
    await expectPgError(db.call(alice, 'list_documents', 'company', {}), /admin_only/);
  });
});

describe('Scenario 4: document reuse', () => {
  test('duplicating leaves the original untouched', async () => {
    const original = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Acme deck',
      { 'Client Name': 'Acme' });
    const copy = await db.call(alice, 'duplicate_document', original, 'Beta deck');
    const c = await db.call(alice, 'get_document', copy);
    const el = c.pages[0].elements.find((e) => e.props.text === 'Visibuild for Acme');
    await db.call(alice, 'apply_document_ops', copy, c.revision,
      [{ op: 'update_element', id: el.id, set: { text: 'Visibuild for Beta' } }]);
    const o = await db.call(alice, 'get_document', original);
    assert.ok(o.pages[0].elements.some((e) => e.props.text === 'Visibuild for Acme'));
    assert.ok(!o.pages[0].elements.some((e) => e.props.text === 'Visibuild for Beta'));
    assert.equal(c.pages.length, o.pages.length);
  });
});

describe('Scenarios 7 & 8: template versions and retirement', () => {
  test('new documents use the new version; existing documents keep theirs', async () => {
    const before = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Before update', {});
    await db.call(admin, 'publish_resource_version', template, sampleTemplateContent('v2'), 'Refreshed');
    const after = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'After update', {});
    const textsOf = async (id) => (await db.call(alice, 'get_document', id)).pages.flatMap((p) => p.elements).map((e) => e.props.text);
    assert.ok((await textsOf(before)).includes('[Project Name] — v1'));
    assert.ok((await textsOf(after)).includes('[Project Name] — v2'));
  });

  test('published versions are immutable, even for the admin', async () => {
    await expectPgError(db.as(admin, (c) => c.query(`update resource_versions set content = '{}'`)), /permission denied|immutable/);
    await expectPgError(db.sys(`update resource_versions set content = '{}'`), /resource_versions_are_immutable/);
  });

  test('members cannot publish or retire library resources', async () => {
    await expectPgError(db.call(alice, 'publish_resource_version', template, {}, null), /admin_only/);
    await expectPgError(db.call(alice, 'retire_resource', template), /admin_only/);
    await expectPgError(db.call(alice, 'create_resource', 'page', 'Rogue page', ['pitch_deck']), /admin_only/);
  });

  test('retiring hides a template from new documents without touching existing ones', async () => {
    const existing = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Uses template', {});
    const snapshot = JSON.stringify((await db.call(alice, 'get_document', existing)).pages);
    await db.call(admin, 'retire_resource', template);
    await expectPgError(db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Too late', {}),
      /template_not_available/);
    const visible = await db.as(alice, async (c) => (await c.query('select id from resources where id = $1', [template])).rows);
    assert.equal(visible.length, 0, 'retired template no longer appears in the library');
    assert.equal(JSON.stringify((await db.call(alice, 'get_document', existing)).pages), snapshot);
    // Bring it back for other tests.
    await db.call(admin, 'publish_resource_version', template, sampleTemplateContent('v3'));
  });
});

describe('Brand protection: locked elements', () => {
  test('members cannot change locked elements; restricted elements allow only listed props', async () => {
    const id = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Lock test', {});
    const doc = await db.call(alice, 'get_document', id);
    const logo = doc.pages[0].elements.find((e) => e.type === 'image');
    const slot = doc.pages[0].elements.find((e) => e.type === 'logo_slot');
    const r = await db.call(alice, 'apply_document_ops', id, doc.revision, [
      { op: 'update_element', id: logo.id, set: { x: 0 } },
      { op: 'delete_element', id: logo.id },
      { op: 'update_element', id: slot.id, set: { asset: 'client-logo-upload' } },
      { op: 'update_element', id: slot.id, set: { w: 999 } },
      { op: 'insert_element', page_id: doc.pages[0].id, element: { type: 'text', locked: true, props: { text: 'mine' } } },
    ]);
    assert.deepEqual(r.rejected.map((x) => [x.index, x.reason]), [[0, 'locked'], [1, 'locked'], [3, 'locked']]);
    const after = await db.call(alice, 'get_document', id);
    const inserted = after.pages[0].elements.find((e) => e.props.text === 'mine');
    assert.equal(inserted.locked, false, 'members cannot create locked elements');
    assert.equal(after.pages[0].elements.find((e) => e.id === slot.id).props.asset, 'client-logo-upload');
    // Admin can adjust locked brand elements.
    const ra = await db.call(admin, 'apply_document_ops', id, after.revision, [{ op: 'update_element', id: logo.id, set: { x: 10 } }]);
    assert.equal(ra.applied, 1);
  });

  test('members cannot change the brand system', async () => {
    await expectPgError(db.call(alice, 'publish_brand_version', { colors: [], fonts: [] }, null), /admin_only/);
  });
});

describe('Scenario 9: concurrent edits never silently overwrite', () => {
  test('edits to different props merge; the same prop conflicts and reports the current value', async () => {
    const id = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Collab deck', {});
    await db.call(alice, 'share_document', id, bob.id, 'edit');
    const doc = await db.call(alice, 'get_document', id);
    const el = doc.pages[0].elements.find((e) => e.type === 'text');
    const base = doc.revision;

    const a = await db.call(alice, 'apply_document_ops', id, base, [{ op: 'update_element', id: el.id, set: { text: 'Alice headline' } }]);
    const b = await db.call(bob, 'apply_document_ops', id, base, [{ op: 'update_element', id: el.id, set: { x: 200 } }]);
    assert.equal(a.applied, 1);
    assert.equal(b.applied, 1, 'different props of the same element merge');

    const c = await db.call(bob, 'apply_document_ops', id, base, [{ op: 'update_element', id: el.id, set: { text: 'Bob headline' } }]);
    assert.equal(c.applied, 0);
    assert.equal(c.rejected[0].reason, 'conflict');
    assert.equal(c.rejected[0].current.text, 'Alice headline');

    const final = await db.call(alice, 'get_document', id);
    const fe = final.pages[0].elements.find((e) => e.id === el.id);
    assert.equal(fe.props.text, 'Alice headline');
    assert.equal(fe.props.x, 200);

    // Collaborators catch up from the change feed.
    const feed = await db.call(bob, 'get_document_changes', id, base);
    assert.equal(feed.changes.length, 2);
  });

  test('deleting an element someone else just changed is a conflict', async () => {
    const id = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'Delete race', {});
    await db.call(alice, 'share_document', id, bob.id, 'edit');
    const doc = await db.call(alice, 'get_document', id);
    const el = doc.pages[1].elements[0];
    await db.call(alice, 'apply_document_ops', id, doc.revision, [{ op: 'update_element', id: el.id, set: { text: 'Updated results' } }]);
    const r = await db.call(bob, 'apply_document_ops', id, doc.revision, [{ op: 'delete_element', id: el.id }]);
    assert.equal(r.rejected[0].reason, 'conflict');
  });
});

describe('Versions and undo of AI changes', () => {
  test('a labelled change snapshots first, and restoring is itself recoverable', async () => {
    const id = await db.call(alice, 'create_document_from_template', template, 'pitch_deck', 'AI target', {});
    const doc = await db.call(alice, 'get_document', id);
    const el = doc.pages[0].elements.find((e) => e.type === 'text');
    await db.call(alice, 'apply_document_ops', id, doc.revision,
      [{ op: 'update_element', id: el.id, set: { text: 'AI rewrite' } }], 'Before AI: rewrite heading');
    const versions = await db.call(alice, 'list_document_versions', id);
    assert.equal(versions[0].label, 'Before AI: rewrite heading');
    await db.call(alice, 'restore_document_version', versions[0].id);
    const restored = await db.call(alice, 'get_document', id);
    assert.equal(restored.pages[0].elements.find((e) => e.id === el.id).props.text, el.props.text);
    const after = await db.call(alice, 'list_document_versions', id);
    assert.match(after[0].label, /^Before restoring/);
  });
});

describe('Scenario 10: deletion and the seven-day archive', () => {
  test('owner deletes, sharees lose access, owner restores, expiry purges', async () => {
    const id = await db.call(alice, 'create_document', 'pitch_deck', 'To be deleted');
    await db.call(alice, 'share_document', id, bob.id, 'edit');
    await db.call(alice, 'archive_document', id);

    assert.ok(!(await db.call(alice, 'list_documents', 'mine', {})).some((d) => d.id === id));
    const archived = await db.call(alice, 'list_documents', 'archived', {});
    const entry = archived.find((d) => d.id === id);
    assert.ok(entry);
    const days = (new Date(entry.purge_after) - new Date(entry.deleted_at)) / 86400000;
    assert.ok(Math.abs(days - 7) < 0.01);

    await expectPgError(db.call(bob, 'get_document', id), /document_not_found/);
    await expectPgError(db.call(alice, 'apply_document_ops', id, 0, json([])), /document_archived/);
    assert.ok((await db.call(admin, 'list_documents', 'archived', {})).some((d) => d.id === id), 'admin sees the archive');

    await db.call(alice, 'restore_document', id);
    assert.equal((await db.call(bob, 'get_document', id)).access, 'edit');

    await db.call(alice, 'archive_document', id);
    await db.sys(`update documents set purge_after = now() - interval '1 minute' where id = $1`, [id]);
    await expectPgError(db.call(alice, 'purge_expired_documents'), /admin_only/);
    assert.equal(await db.call(admin, 'purge_expired_documents'), 1);
    await expectPgError(db.call(alice, 'get_document', id), /document_not_found/);
  });
});

describe('Scenario 11: company knowledge', () => {
  test('retrieval returns approved, sourced content; nothing found returns nothing', async () => {
    await db.call(admin, 'upsert_knowledge_source', 'quote', 'Customer quotes — Tier 1 builders',
      'Full page', [{ heading: 'Harbour Builders', body: 'Visibuild cut our defect close-out time on site.' }],
      'notion-page-123', 'https://www.notion.so/notion-page-123');
    const hits = await db.call(bob, 'search_knowledge', 'defect close-out', ['quote'], 5);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].source_title, 'Customer quotes — Tier 1 builders');
    assert.equal(hits[0].source_url, 'https://www.notion.so/notion-page-123');
    assert.deepEqual(await db.call(bob, 'search_knowledge', 'rocket propulsion', null, 5), []);
    await expectPgError(db.call(bob, 'upsert_knowledge_source', 'quote', 't', 'c', json([]), null, null, 'manual'), /admin_only/);
  });
});

describe('Scenario 12 & 13: exports, activity and admin visibility', () => {
  test('export status, and newer unexported changes are flagged', async () => {
    const id = await db.call(alice, 'create_document', 'pitch_deck', 'Export me');
    await expectPgError(db.call(alice, 'record_export', id, 'docx', 1), /export_format_not_supported/);
    await db.call(alice, 'record_export', id, 'pdf', 1);
    let doc = await db.call(alice, 'get_document', id);
    assert.equal(doc.status, 'exported');
    assert.equal(doc.has_unexported_changes, false);
    await db.call(alice, 'apply_document_ops', id, doc.revision, [{ op: 'update_page', id: doc.pages[0].id, set: { name: 'Edited' } }]);
    doc = await db.call(alice, 'get_document', id);
    assert.equal(doc.status, 'exported');
    assert.equal(doc.has_unexported_changes, true);
    const proposal = await db.call(alice, 'create_document', 'proposal', 'No pptx');
    await expectPgError(db.call(alice, 'record_export', proposal, 'pptx', 1), /export_format_not_supported/);
  });

  test('uploads and AI prompts are visible to the uploader and admins only', async () => {
    const id = await db.call(alice, 'create_document', 'proposal', 'Upload target');
    const up = await db.call(alice, 'register_upload', 'source_material', 'brief.pdf', 'application/pdf', 1024,
      'uploads/alice/brief.pdf', id, 'Use this brief', 'extract scope');
    await db.call(alice, 'log_ai_activity', 'chat', 'Summarise the brief into an executive summary', 'applied', id,
      'rewrite', 4, json([]), [up]);
    const asBob = await db.as(bob, async (c) => (await c.query('select id from uploads')).rows);
    assert.equal(asBob.length, 0);
    const bobAi = await db.as(bob, async (c) => (await c.query('select id from ai_activity')).rows);
    assert.equal(bobAi.length, 0);
    const adminUploads = await db.as(admin, async (c) => (await c.query('select file_name, prompt from uploads')).rows);
    assert.deepEqual(adminUploads, [{ file_name: 'brief.pdf', prompt: 'Use this brief' }]);
    await expectPgError(db.call(bob, 'register_upload', 'source_material', 'x.pdf', 'application/pdf', 1, 'k', id, null, null),
      /document_not_found/);
    await expectPgError(db.call(alice, 'log_ai_activity', 'admin_authoring', 'make a page', 'applied', null, null, 0, json([]), []),
      /admin_only/);
  });

  test('usage reporting is admin-only', async () => {
    const report = await db.call(admin, 'usage_report', new Date(Date.now() - 86400000), new Date(Date.now() + 60000), null, null);
    assert.ok(report.documents_created > 0);
    assert.ok(report.top_templates.length >= 1);
    assert.ok(report.duplications >= 1);
    assert.equal(report.exports.pdf, 1);
    await expectPgError(db.call(alice, 'usage_report', new Date(0), new Date(), null, null), /admin_only/);
  });
});

describe('Folders', () => {
  test('folders are private, nestable, cycle-free; documents move without changing type', async () => {
    const parent = await db.as(alice, async (c) => (await c.query(`insert into folders (name) values ('Clients') returning id`)).rows[0].id);
    const child = await db.as(alice, async (c) => (await c.query(`insert into folders (name, parent_id) values ('Acme', $1) returning id`, [parent])).rows[0].id);
    await expectPgError(db.as(alice, (c) => c.query(`update folders set parent_id = $1 where id = $2`, [child, parent])), /folder_cycle/);
    await expectPgError(db.as(bob, (c) => c.query(`insert into folders (name, parent_id) values ('x', $1)`, [parent])), /parent_folder_not_found/);
    const bobSees = await db.as(bob, async (c) => (await c.query(`select id from folders`)).rows);
    assert.equal(bobSees.length, 0);
    const id = await db.call(alice, 'create_document', 'one_pager', 'Filed', child);
    await db.call(alice, 'move_document', id, parent);
    const doc = await db.call(alice, 'get_document', id);
    assert.equal(doc.folder_id, parent);
    assert.equal(doc.collateral_type, 'one_pager');
    await expectPgError(db.call(alice, 'create_document', 'one_pager', 'Bad folder', '00000000-0000-0000-0000-000000000000'), /folder_not_found/);
  });
});

describe('Comments and notifications', () => {
  test('mentions notify collaborators with access only; replies notify the parent author', async () => {
    const id = await db.call(alice, 'create_document', 'pitch_deck', 'Comment thread');
    await db.call(alice, 'share_document', id, bob.id, 'comment');
    const root = await db.call(bob, 'add_comment', id, 'Hey @Alice and @Carol', null, null, null, [alice.id, carol.id]);
    await db.call(alice, 'add_comment', id, 'Thanks', null, null, root, []);
    const forAlice = await db.as(alice, async (c) => (await c.query(`select kind from notifications where document_id = $1 order by created_at`, [id])).rows);
    const forBob = await db.as(bob, async (c) => (await c.query(`select kind from notifications where document_id = $1 and kind <> 'shared'`, [id])).rows);
    const forCarol = await db.as(carol, async (c) => (await c.query(`select kind from notifications where document_id = $1`, [id])).rows);
    assert.deepEqual(forAlice.map((r) => r.kind), ['mention']);
    assert.deepEqual(forBob.map((r) => r.kind), ['reply']);
    assert.deepEqual(forCarol, [], 'no notification about a document Carol cannot open');
    await db.call(bob, 'resolve_comment', root, true);
    await expectPgError(db.call(alice, 'delete_comment', root), /forbidden/);
  });
});

describe('Internal helpers are not callable by clients', () => {
  test('helpers that skip access checks are denied', async () => {
    const id = await db.call(alice, 'create_document', 'pitch_deck', 'Secret');
    const deny = (sql, params) => expectPgError(db.as(bob, (c) => c.query(sql, params)), /permission denied/);
    await deny('select app.document_json($1)', [id]);
    await deny('select app.document_access_for($1, $2)', [id, alice.id]);
    await deny(`select app.notify($1, 'shared', $2, null)`, [alice.id, id]);
    await deny(`select app.copy_pages($1, '[]'::jsonb, null, 0, null, $2, 0)`, [id, bob.id]);
    await deny(`select app.new_document('pitch_deck', 'x', null, null, null, null)`);
    // The RLS helpers remain usable and only report the caller's own access.
    const level = await db.as(bob, async (c) => (await c.query('select app.document_access($1) as l', [id])).rows[0].l);
    assert.equal(level, null);
  });
});
