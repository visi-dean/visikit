// The Collateral Studio connector's tools. Each tool is a thin, typed
// wrapper over one database function; the database enforces access.
// Admin-only tools are listed for everyone (MCP has no per-user tool
// lists here) and are refused by the database for non-admins.
import { z } from 'zod';
import { RpcError } from './rpc.js';

const uuid = z.string().uuid();
const json = z.any();
const collateralType = z.string().regex(/^[a-z][a-z0-9_]{1,40}$/);

/**
 * name, description, input (zod shape), fn (SQL function), map (input -> SQL
 * named args), argTypes (SQL types), readOnly.
 */
export const TOOLS = [
  {
    name: 'whoami',
    description: 'The signed-in Visibuild employee and whether they are an administrator.',
    input: {}, fn: 'whoami', map: () => ({}), argTypes: {}, readOnly: true,
  },
  {
    name: 'link_claude_identity',
    description: 'Record the opaque Claude artifact user id for presence display. Never used for access decisions.',
    input: { claude_user_id: z.string().max(200) }, fn: 'link_claude_identity',
    map: (a) => ({ p_claude_user_id: a.claude_user_id }), argTypes: { p_claude_user_id: 'text' },
  },
  {
    name: 'list_documents',
    description: 'List collateral. scope: mine | shared | archived | company (admin only). Filters: collateral_type, folder_id, owner_id, client, search, created_from, created_to, limit.',
    input: { scope: z.enum(['mine', 'shared', 'archived', 'company']).default('mine'), filters: z.record(z.any()).default({}) },
    fn: 'list_documents', map: (a) => ({ p_scope: a.scope, p_filters: a.filters }),
    argTypes: { p_scope: 'text', p_filters: 'jsonb' }, readOnly: true,
  },
  {
    name: 'get_document',
    description: 'Open a document: metadata, pages and elements, and the caller\'s access level.',
    input: { document_id: uuid }, fn: 'get_document', map: (a) => ({ p_doc: a.document_id }),
    argTypes: { p_doc: 'uuid' }, readOnly: true,
  },
  {
    name: 'get_document_changes',
    description: 'Changes made to a document after the given revision (for live collaboration).',
    input: { document_id: uuid, since_revision: z.number().int().min(0) }, fn: 'get_document_changes',
    map: (a) => ({ p_doc: a.document_id, p_since: a.since_revision }), argTypes: { p_doc: 'uuid', p_since: 'bigint' }, readOnly: true,
  },
  {
    name: 'create_document',
    description: 'Start a blank document of a collateral type (with its starter page).',
    input: { collateral_type: collateralType, title: z.string().min(1).max(300), folder_id: uuid.optional(),
             client_name: z.string().max(300).optional(), project_name: z.string().max(300).optional() },
    fn: 'create_document',
    map: (a) => ({ p_type: a.collateral_type, p_title: a.title, p_folder: a.folder_id, p_client: a.client_name, p_project: a.project_name }),
    argTypes: { p_type: 'text', p_title: 'text', p_folder: 'uuid', p_client: 'text', p_project: 'text' },
  },
  {
    name: 'create_document_from_template',
    description: 'Start a document from the current published version of a template. fields fills placeholders such as {"Client Name": "Acme"}.',
    input: { template_id: uuid, collateral_type: collateralType, title: z.string().min(1).max(300),
             fields: z.record(z.string()).default({}), folder_id: uuid.optional(),
             client_name: z.string().max(300).optional(), project_name: z.string().max(300).optional() },
    fn: 'create_document_from_template',
    map: (a) => ({ p_template: a.template_id, p_type: a.collateral_type, p_title: a.title, p_fields: a.fields,
                   p_folder: a.folder_id, p_client: a.client_name, p_project: a.project_name }),
    argTypes: { p_template: 'uuid', p_type: 'text', p_title: 'text', p_fields: 'jsonb', p_folder: 'uuid', p_client: 'text', p_project: 'text' },
  },
  {
    name: 'apply_document_ops',
    description: 'Apply edits atomically. ops: update_element {id,set}, insert_element {page_id,element}, delete_element {id}, insert_page {page}, insert_library_page {resource_id,after_position?}, update_page {id,set,position?}, delete_page {id}. Conflicting or locked edits come back in `rejected`; nothing is overwritten silently. version_label snapshots a recoverable version first.',
    input: { document_id: uuid, base_revision: z.number().int().min(0), ops: z.array(z.record(z.any())).max(500),
             version_label: z.string().max(200).optional() },
    fn: 'apply_document_ops',
    map: (a) => ({ p_doc: a.document_id, p_base_revision: a.base_revision, p_ops: a.ops, p_version_label: a.version_label }),
    argTypes: { p_doc: 'uuid', p_base_revision: 'bigint', p_ops: 'jsonb', p_version_label: 'text' },
  },
  {
    name: 'duplicate_document',
    description: 'Duplicate a document into your own workspace. Requires owner, admin or "Can edit" access. The copy is yours and unshared; the original is unchanged.',
    input: { document_id: uuid, title: z.string().max(300).optional() }, fn: 'duplicate_document',
    map: (a) => ({ p_doc: a.document_id, p_title: a.title }), argTypes: { p_doc: 'uuid', p_title: 'text' },
  },
  {
    name: 'move_document',
    description: 'Move a document you own into one of your folders (null = top level).',
    input: { document_id: uuid, folder_id: uuid.nullable() }, fn: 'move_document',
    map: (a) => ({ p_doc: a.document_id, p_folder: a.folder_id }), argTypes: { p_doc: 'uuid', p_folder: 'uuid' },
  },
  {
    name: 'archive_document',
    description: 'Delete a document you own: it moves to the archive and can be restored for 7 days.',
    input: { document_id: uuid }, fn: 'archive_document', map: (a) => ({ p_doc: a.document_id }), argTypes: { p_doc: 'uuid' },
  },
  {
    name: 'restore_document',
    description: 'Restore an archived document.',
    input: { document_id: uuid }, fn: 'restore_document', map: (a) => ({ p_doc: a.document_id }), argTypes: { p_doc: 'uuid' },
  },
  {
    name: 'share_document',
    description: 'Share a document you own with a colleague: view, comment or edit.',
    input: { document_id: uuid, user_id: uuid, permission: z.enum(['view', 'comment', 'edit']) }, fn: 'share_document',
    map: (a) => ({ p_doc: a.document_id, p_user: a.user_id, p_permission: a.permission }),
    argTypes: { p_doc: 'uuid', p_user: 'uuid', p_permission: 'share_permission' },
  },
  {
    name: 'unshare_document',
    description: 'Remove a colleague\'s access to a document you own (or remove yourself).',
    input: { document_id: uuid, user_id: uuid }, fn: 'unshare_document',
    map: (a) => ({ p_doc: a.document_id, p_user: a.user_id }), argTypes: { p_doc: 'uuid', p_user: 'uuid' },
  },
  {
    name: 'list_document_versions',
    description: 'Recoverable versions of a document.',
    input: { document_id: uuid }, fn: 'list_document_versions', map: (a) => ({ p_doc: a.document_id }), argTypes: { p_doc: 'uuid' }, readOnly: true,
  },
  {
    name: 'restore_document_version',
    description: 'Restore a saved version (the current state is saved first, so this is undoable).',
    input: { version_id: uuid }, fn: 'restore_document_version', map: (a) => ({ p_version: a.version_id }), argTypes: { p_version: 'uuid' },
  },
  {
    name: 'add_comment',
    description: 'Comment on a document, page or element; reply with parent_id; mention colleagues by user id.',
    input: { document_id: uuid, body: z.string().min(1).max(10000), page_id: uuid.optional(), element_id: uuid.optional(),
             parent_id: uuid.optional(), mentions: z.array(uuid).max(50).default([]) },
    fn: 'add_comment',
    map: (a) => ({ p_doc: a.document_id, p_body: a.body, p_page: a.page_id, p_element: a.element_id, p_parent: a.parent_id, p_mentions: a.mentions }),
    argTypes: { p_doc: 'uuid', p_body: 'text', p_page: 'uuid', p_element: 'uuid', p_parent: 'uuid', p_mentions: 'uuid[]' },
  },
  {
    name: 'search_knowledge',
    description: 'Search approved company knowledge (Notion snapshots). Every result carries its source. Returns [] when nothing approved matches — never invent a substitute.',
    input: { query: z.string().min(1).max(500), categories: z.array(z.string()).optional(), limit: z.number().int().min(1).max(25).default(8) },
    fn: 'search_knowledge', map: (a) => ({ p_query: a.query, p_categories: a.categories, p_limit: a.limit }),
    argTypes: { p_query: 'text', p_categories: 'text[]', p_limit: 'integer' }, readOnly: true,
  },
  {
    name: 'record_export',
    description: 'Record that the document was exported (sets status to Exported for this revision).',
    input: { document_id: uuid, format: z.enum(['pdf', 'pptx']), page_count: z.number().int().min(1) }, fn: 'record_export',
    map: (a) => ({ p_doc: a.document_id, p_format: a.format, p_page_count: a.page_count }),
    argTypes: { p_doc: 'uuid', p_format: 'text', p_page_count: 'integer' },
  },
  {
    name: 'log_ai_activity',
    description: 'Record an AI request and its outcome for administrator visibility.',
    input: { surface: z.enum(['create', 'chat', 'magic_wand', 'admin_authoring']), prompt: z.string().max(20000),
             outcome: z.enum(['applied', 'previewed', 'discarded', 'answered', 'failed']), document_id: uuid.optional(),
             task_category: z.string().max(80).optional(), ops_count: z.number().int().min(0).default(0),
             sources: z.array(z.record(z.any())).default([]), upload_ids: z.array(uuid).default([]) },
    fn: 'log_ai_activity',
    map: (a) => ({ p_surface: a.surface, p_prompt: a.prompt, p_outcome: a.outcome, p_document: a.document_id,
                   p_task_category: a.task_category, p_ops_count: a.ops_count, p_sources: a.sources, p_upload_ids: a.upload_ids }),
    argTypes: { p_surface: 'text', p_prompt: 'text', p_outcome: 'text', p_document: 'uuid', p_task_category: 'text',
                p_ops_count: 'integer', p_sources: 'jsonb', p_upload_ids: 'uuid[]' },
  },
  // ---- Administrator tools (refused by the database for everyone else) ----
  {
    name: 'admin_usage_report',
    description: 'Administrator: company-wide usage report.',
    input: { from: z.string().datetime().optional(), to: z.string().datetime().optional(), user_id: uuid.optional(), collateral_type: collateralType.optional() },
    fn: 'usage_report', map: (a) => ({ p_from: a.from, p_to: a.to, p_user: a.user_id, p_type: a.collateral_type }),
    argTypes: { p_from: 'timestamptz', p_to: 'timestamptz', p_user: 'uuid', p_type: 'text' }, readOnly: true,
  },
  {
    name: 'admin_publish_resource_version',
    description: 'Administrator: publish a new immutable version of a library resource. Existing documents are unaffected.',
    input: { resource_id: uuid, content: z.record(z.any()), notes: z.string().max(2000).optional() },
    fn: 'publish_resource_version', map: (a) => ({ p_resource: a.resource_id, p_content: a.content, p_notes: a.notes }),
    argTypes: { p_resource: 'uuid', p_content: 'jsonb', p_notes: 'text' },
  },
  {
    name: 'admin_retire_resource',
    description: 'Administrator: retire a library resource. It disappears for new documents; existing documents keep their copy.',
    input: { resource_id: uuid }, fn: 'retire_resource', map: (a) => ({ p_resource: a.resource_id }), argTypes: { p_resource: 'uuid' },
  },
];

function toResult(value) {
  const structured = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : { result: value };
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: structured };
}

function toError(e) {
  const code = e instanceof RpcError ? e.code : 'unavailable';
  // Never leak internals for unexpected failures.
  const message = e instanceof RpcError && code !== 'unavailable' ? e.message : 'The service could not complete this request.';
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }], structuredContent: { code, message } };
}

export function registerTools(server, { rpc, auth }) {
  for (const t of TOOLS) {
    server.registerTool(t.name, {
      description: t.description,
      inputSchema: t.input,
      annotations: { readOnlyHint: Boolean(t.readOnly), destructiveHint: t.name.includes('archive') || t.name.includes('retire') },
    }, async (args) => {
      try {
        return toResult(await rpc(auth, t.fn, t.map(args ?? {}), { argTypes: t.argTypes }));
      } catch (e) {
        return toError(e);
      }
    });
  }
}
