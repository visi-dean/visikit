-- =====================================================================
-- Visibuild Collateral Studio — 0003 Documents, permissions, sharing,
-- folders, archive, versions and concurrent editing.
--
-- Access levels, lowest to highest:  view < comment < edit < admin < owner
--   owner  — created the document (manages sharing, deletes, restores)
--   admin  — any application administrator, on every document, always
--   edit / comment / view — granted per document by the owner (or admin)
--
-- A document the caller cannot see behaves exactly like one that does not
-- exist: same empty result, same error code. Guessing ids reveals nothing.
--
-- All page/element writes go through ONE function, apply_document_ops,
-- which checks access, brand locks and concurrent-edit conflicts in a
-- single transaction.
-- =====================================================================

create type public.share_permission as enum ('view', 'comment', 'edit');

-- ---------------------------------------------------------------------
-- Folders (private to their owner; admins can see them)
-- ---------------------------------------------------------------------
create table public.folders (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid() references public.profiles (id) on delete cascade,
  parent_id   uuid references public.folders (id) on delete cascade,
  name        text not null check (length(btrim(name)) between 1 and 200),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index folders_owner_idx on public.folders (owner_id, parent_id);

create or replace function app.folder_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_cursor uuid; v_depth int := 0;
begin
  if new.parent_id is not null then
    if not exists (select 1 from public.folders f where f.id = new.parent_id and f.owner_id = new.owner_id) then
      raise exception 'parent_folder_not_found' using errcode = 'P0002';
    end if;
    v_cursor := new.parent_id;
    while v_cursor is not null loop
      if v_cursor = new.id then
        raise exception 'folder_cycle' using errcode = '22023';
      end if;
      v_depth := v_depth + 1;
      if v_depth > 32 then raise exception 'folder_too_deep' using errcode = '22023'; end if;
      select parent_id into v_cursor from public.folders where id = v_cursor;
    end loop;
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger folders_guard before insert or update on public.folders
  for each row execute function app.folder_guard();

-- ---------------------------------------------------------------------
-- Documents
-- ---------------------------------------------------------------------
alter table public.collateral_types
  add column starter_resource_id uuid references public.resources (id);

create table public.documents (
  id                          uuid primary key default gen_random_uuid(),
  owner_id                    uuid not null references public.profiles (id),
  folder_id                   uuid references public.folders (id) on delete set null,
  collateral_type             text not null references public.collateral_types (key),
  title                       text not null check (length(btrim(title)) between 1 and 300),
  client_name                 text,
  project_name                text,
  page_width                  integer not null,
  page_height                 integer not null,
  brand_version_id            uuid references public.brand_versions (id),
  source_template_version_id  uuid references public.resource_versions (id),
  duplicated_from             uuid references public.documents (id) on delete set null,
  revision                    bigint not null default 0,
  last_exported_at            timestamptz,
  last_exported_revision      bigint,
  -- Unguessable token for the real-time signalling room. Only readable by
  -- people with access; the room carries change signals, never content.
  room_token                  text not null default encode(gen_random_bytes(16), 'hex'),
  created_by                  uuid not null references public.profiles (id),
  created_at                  timestamptz not null default now(),
  updated_by                  uuid references public.profiles (id),
  updated_at                  timestamptz not null default now(),
  deleted_at                  timestamptz,
  deleted_by                  uuid references public.profiles (id),
  purge_after                 timestamptz
);
create index documents_owner_idx on public.documents (owner_id, deleted_at, updated_at desc);
create index documents_type_idx  on public.documents (collateral_type, created_at desc);

create table public.document_shares (
  document_id  uuid not null references public.documents (id) on delete cascade,
  user_id      uuid not null references public.profiles (id) on delete cascade,
  permission   public.share_permission not null,
  granted_by   uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  primary key (document_id, user_id)
);
create index document_shares_user_idx on public.document_shares (user_id);

-- ---------------------------------------------------------------------
-- Access functions — the single source of truth for document access
-- ---------------------------------------------------------------------
create or replace function app.access_rank(p_level text) returns integer
language sql immutable as $$
  select case p_level when 'view' then 1 when 'comment' then 2 when 'edit' then 3
                      when 'admin' then 4 when 'owner' then 5 else 0 end
$$;

-- Internal: access level of ANY user. Not executable by clients.
create or replace function app.document_access_for(p_doc uuid, p_user uuid)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select case
           when p_user is null then null
           when d.owner_id = p_user then 'owner'
           when app.is_admin(p_user) then 'admin'
           when d.deleted_at is not null then null      -- archived: owner + admins only
           else (select s.permission::text from public.document_shares s
                  where s.document_id = d.id and s.user_id = p_user)
         end
    from public.documents d
   where d.id = p_doc
$$;

-- The caller's own access level (used by RLS policies).
create or replace function app.document_access(p_doc uuid)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select app.document_access_for(p_doc, auth.uid())
$$;

create or replace function app.can(p_doc uuid, p_min text) returns boolean
language sql stable as $$
  select app.access_rank(app.document_access(p_doc)) >= app.access_rank(p_min)
$$;

-- Raises the SAME error for "does not exist" and "exists but you have no
-- access", so ids cannot be probed.
create or replace function app.require_access(p_doc uuid, p_min text, p_allow_archived boolean default false)
returns text
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_level text := app.document_access(p_doc); v_deleted timestamptz;
begin
  if v_level is null then
    raise exception 'document_not_found' using errcode = 'P0002';
  end if;
  if app.access_rank(v_level) < app.access_rank(p_min) then
    raise exception 'forbidden: requires % access', p_min using errcode = '42501';
  end if;
  select deleted_at into v_deleted from public.documents where id = p_doc;
  if v_deleted is not null and not p_allow_archived then
    raise exception 'document_archived' using errcode = '42501';
  end if;
  return v_level;
end $$;

-- ---------------------------------------------------------------------
-- Pages and elements (structured, individually editable)
-- ---------------------------------------------------------------------
create table public.document_pages (
  id                          uuid primary key default gen_random_uuid(),
  document_id                 uuid not null references public.documents (id) on delete cascade,
  position                    double precision not null,
  props                       jsonb not null default '{}'::jsonb,   -- name, background, layout, settings
  prop_versions               jsonb not null default '{}'::jsonb,   -- prop -> document revision last changed
  source_resource_version_id  uuid references public.resource_versions (id),
  locked                      boolean not null default false,
  version                     bigint not null default 0,
  created_at                  timestamptz not null default now(),
  updated_at                  timestamptz not null default now(),
  updated_by                  uuid references public.profiles (id)
);
create index document_pages_doc_idx on public.document_pages (document_id, position);

create table public.page_elements (
  id              uuid primary key default gen_random_uuid(),
  document_id     uuid not null references public.documents (id) on delete cascade,
  page_id         uuid not null references public.document_pages (id) on delete cascade,
  type            text not null check (type ~ '^[a-z][a-z0-9_]{1,40}$'),  -- text, image, shape, logo_slot, ...
  z               integer not null default 0,
  props           jsonb not null default '{}'::jsonb,  -- geometry + type-specific properties
  prop_versions   jsonb not null default '{}'::jsonb,
  -- Brand protection, set by templates/admins only:
  locked          boolean not null default false,      -- nothing editable
  editable_props  text[],                              -- null = all props; else only these
  version         bigint not null default 0,
  updated_at      timestamptz not null default now(),
  updated_by      uuid references public.profiles (id)
);
create index page_elements_page_idx on public.page_elements (page_id, z);
create index page_elements_doc_idx  on public.page_elements (document_id);

-- Change feed: collaborators fetch what changed since the revision they hold.
create table public.document_changes (
  id           bigserial primary key,
  document_id  uuid not null references public.documents (id) on delete cascade,
  revision     bigint not null,
  actor_id     uuid references public.profiles (id),
  ops          jsonb not null,
  created_at   timestamptz not null default now()
);
create index document_changes_doc_idx on public.document_changes (document_id, revision);

-- Recoverable versions (before AI changes, before restores, on request).
create table public.document_versions (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references public.documents (id) on delete cascade,
  revision     bigint not null,
  label        text not null,
  snapshot     jsonb not null,
  created_by   uuid references public.profiles (id),
  created_at   timestamptz not null default now()
);
create index document_versions_doc_idx on public.document_versions (document_id, created_at desc);

-- ---------------------------------------------------------------------
-- Comments and notifications
-- ---------------------------------------------------------------------
create table public.comments (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references public.documents (id) on delete cascade,
  page_id      uuid references public.document_pages (id) on delete set null,
  element_id   uuid references public.page_elements (id) on delete set null,
  parent_id    uuid references public.comments (id) on delete cascade,
  author_id    uuid not null references public.profiles (id),
  body         text not null check (length(btrim(body)) between 1 and 10000),
  mentions     uuid[] not null default '{}',
  resolved_at  timestamptz,
  resolved_by  uuid references public.profiles (id),
  created_at   timestamptz not null default now(),
  edited_at    timestamptz,
  deleted_at   timestamptz
);
create index comments_doc_idx on public.comments (document_id, created_at);

create table public.notifications (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references public.profiles (id) on delete cascade,
  kind         text not null,   -- shared, mention, reply, comment, access_removed
  document_id  uuid references public.documents (id) on delete cascade,
  comment_id   uuid references public.comments (id) on delete cascade,
  actor_id     uuid references public.profiles (id),
  data         jsonb not null default '{}'::jsonb,
  read_at      timestamptz,
  created_at   timestamptz not null default now()
);
create index notifications_user_idx on public.notifications (user_id, read_at, created_at desc);

create or replace function app.notify(p_user uuid, p_kind text, p_doc uuid, p_comment uuid, p_data jsonb default '{}')
returns void
language sql security definer set search_path = public, pg_temp as $$
  insert into public.notifications (user_id, kind, document_id, comment_id, actor_id, data)
  select p_user, p_kind, p_doc, p_comment, auth.uid(), coalesce(p_data, '{}'::jsonb)
   where p_user is not null and p_user is distinct from auth.uid()
$$;

-- ---------------------------------------------------------------------
-- Export records
-- ---------------------------------------------------------------------
create table public.export_records (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid references public.documents (id) on delete set null,
  user_id      uuid not null references public.profiles (id),
  format       text not null,
  revision     bigint not null,
  page_count   integer,
  created_at   timestamptz not null default now()
);

-- =====================================================================
-- Document lifecycle functions
-- =====================================================================

-- Copy pages out of a library version into a document (copy-on-use).
create or replace function app.copy_pages(
  p_doc uuid, p_pages jsonb, p_version uuid, p_after double precision, p_fields jsonb, p_actor uuid, p_revision bigint)
returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_page jsonb; v_el jsonb; v_page_id uuid; v_props jsonb; v_text text; v_key text;
  v_pos double precision := coalesce(p_after, 0); v_count integer := 0;
begin
  for v_page in select * from jsonb_array_elements(coalesce(p_pages, '[]'::jsonb)) loop
    v_pos := v_pos + 1;
    insert into public.document_pages (document_id, position, props, source_resource_version_id, locked, version, updated_by)
    values (p_doc, v_pos, coalesce(v_page -> 'props', '{}'::jsonb) - 'elements', p_version,
            coalesce((v_page ->> 'locked')::boolean, false), p_revision, p_actor)
    returning id into v_page_id;
    v_count := v_count + 1;

    for v_el in select * from jsonb_array_elements(coalesce(v_page -> 'elements', '[]'::jsonb)) loop
      v_props := coalesce(v_el -> 'props', '{}'::jsonb);
      -- Fill placeholders such as [Client Name] in text content.
      if p_fields is not null and v_props ? 'text' and jsonb_typeof(v_props -> 'text') = 'string' then
        v_text := v_props ->> 'text';
        for v_key in select jsonb_object_keys(p_fields) loop
          if coalesce(p_fields ->> v_key, '') <> '' then
            v_text := replace(v_text, '[' || v_key || ']', p_fields ->> v_key);
          end if;
        end loop;
        v_props := jsonb_set(v_props, '{text}', to_jsonb(v_text));
      end if;
      insert into public.page_elements (document_id, page_id, type, z, props, locked, editable_props, version, updated_by)
      values (p_doc, v_page_id, v_el ->> 'type', coalesce((v_el ->> 'z')::int, 0), v_props,
              coalesce((v_el ->> 'locked')::boolean, false),
              case when v_el ? 'editable_props' and jsonb_typeof(v_el -> 'editable_props') = 'array'
                   then array(select jsonb_array_elements_text(v_el -> 'editable_props')) end,
              p_revision, p_actor);
    end loop;
  end loop;
  return v_count;
end $$;

create or replace function app.check_page_limit(p_doc uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_max integer; v_count integer;
begin
  select ct.max_pages into v_max from public.documents d join public.collateral_types ct on ct.key = d.collateral_type where d.id = p_doc;
  if v_max is not null then
    select count(*) into v_count from public.document_pages where document_id = p_doc;
    if v_count > v_max then
      raise exception 'page_limit_exceeded: this collateral type allows % page(s)', v_max using errcode = '22023';
    end if;
  end if;
end $$;

create or replace function app.new_document(
  p_type text, p_title text, p_folder uuid, p_client text, p_project text, p_template_version uuid)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_user(); v_ct public.collateral_types; v_id uuid;
begin
  select * into v_ct from public.collateral_types where key = p_type and active;
  if not found then raise exception 'unknown_collateral_type' using errcode = '22023'; end if;
  if p_folder is not null and not exists (select 1 from public.folders where id = p_folder and owner_id = v_actor) then
    raise exception 'folder_not_found' using errcode = 'P0002';
  end if;
  insert into public.documents (owner_id, folder_id, collateral_type, title, client_name, project_name,
                                page_width, page_height, brand_version_id, source_template_version_id,
                                created_by, updated_by)
  values (v_actor, p_folder, p_type, p_title, nullif(btrim(p_client), ''), nullif(btrim(p_project), ''),
          v_ct.page_width, v_ct.page_height, app.current_brand_version(), p_template_version, v_actor, v_actor)
  returning id into v_id;
  return v_id;
end $$;

-- Option B: start from scratch (with the type's starter page if one is set).
create or replace function public.create_document(
  p_type text, p_title text, p_folder uuid default null, p_client text default null, p_project text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid; v_starter uuid; v_version uuid; v_content jsonb;
begin
  v_id := app.new_document(p_type, p_title, p_folder, p_client, p_project, null);
  select r.id, r.current_version_id, rv.content into v_starter, v_version, v_content
    from public.collateral_types ct
    join public.resources r on r.id = ct.starter_resource_id and r.status = 'published'
    join public.resource_versions rv on rv.id = r.current_version_id
   where ct.key = p_type;
  if v_version is not null then
    perform app.copy_pages(v_id, v_content -> 'pages', v_version, 0,
      jsonb_build_object('Client Name', p_client, 'Project Name', p_project), auth.uid(), 0);
  else
    insert into public.document_pages (document_id, position, props, updated_by)
    values (v_id, 1, '{"name":"Page 1"}', auth.uid());
  end if;
  return v_id;
end $$;

-- Option A: start from a template. Copies the CURRENT published version.
create or replace function public.create_document_from_template(
  p_template uuid, p_type text, p_title text, p_fields jsonb default '{}'::jsonb,
  p_folder uuid default null, p_client text default null, p_project text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid; v_version uuid; v_content jsonb; v_fields jsonb;
begin
  perform app.require_user();
  select r.current_version_id, rv.content into v_version, v_content
    from public.resources r
    join public.resource_versions rv on rv.id = r.current_version_id
    join public.resource_collateral_types rct on rct.resource_id = r.id and rct.collateral_type = p_type
   where r.id = p_template and r.kind = 'template' and r.status = 'published';
  if v_version is null then
    raise exception 'template_not_available' using errcode = 'P0002';
  end if;
  v_fields := coalesce(p_fields, '{}'::jsonb)
           || jsonb_strip_nulls(jsonb_build_object('Client Name', p_client, 'Project Name', p_project));
  v_id := app.new_document(p_type, p_title, p_folder,
                           coalesce(p_client, v_fields ->> 'Client Name'),
                           coalesce(p_project, v_fields ->> 'Project Name'), v_version);
  perform app.copy_pages(v_id, v_content -> 'pages', v_version, 0, v_fields, auth.uid(), 0);
  perform app.check_page_limit(v_id);
  return v_id;
end $$;

-- Reuse: duplicate a document into the caller's own workspace. Allowed for
-- the owner, administrators and anyone shared with "Can edit". The copy is
-- owned by the caller, is not shared with anyone, and the original is never
-- touched.
create or replace function public.duplicate_document(p_doc uuid, p_title text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.require_user(); v_level text; v_src public.documents; v_id uuid;
  v_page record; v_new_page uuid;
begin
  v_level := app.require_access(p_doc, 'edit');
  select * into v_src from public.documents where id = p_doc;
  insert into public.documents (owner_id, folder_id, collateral_type, title, client_name, project_name,
                                page_width, page_height, brand_version_id, source_template_version_id,
                                duplicated_from, created_by, updated_by)
  values (v_actor, case when v_src.owner_id = v_actor then v_src.folder_id end, v_src.collateral_type,
          coalesce(nullif(btrim(p_title), ''), v_src.title || ' (copy)'), v_src.client_name, v_src.project_name,
          v_src.page_width, v_src.page_height, v_src.brand_version_id, v_src.source_template_version_id,
          v_src.id, v_actor, v_actor)
  returning id into v_id;

  for v_page in select * from public.document_pages where document_id = p_doc order by position loop
    insert into public.document_pages (document_id, position, props, source_resource_version_id, locked, updated_by)
    values (v_id, v_page.position, v_page.props, v_page.source_resource_version_id, v_page.locked, v_actor)
    returning id into v_new_page;
    insert into public.page_elements (document_id, page_id, type, z, props, locked, editable_props, updated_by)
    select v_id, v_new_page, e.type, e.z, e.props, e.locked, e.editable_props, v_actor
      from public.page_elements e where e.page_id = v_page.id;
  end loop;
  return v_id;
end $$;

create or replace function public.move_document(p_doc uuid, p_folder uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view'); v_owner uuid;
begin
  if v_level not in ('owner', 'admin') then
    raise exception 'forbidden: only the owner can move a document' using errcode = '42501';
  end if;
  select owner_id into v_owner from public.documents where id = p_doc;
  if p_folder is not null and not exists (select 1 from public.folders where id = p_folder and owner_id = v_owner) then
    raise exception 'folder_not_found' using errcode = 'P0002';
  end if;
  update public.documents set folder_id = p_folder where id = p_doc;
end $$;

-- Delete = move to the archive for N days (default 7). Owner or admin only.
create or replace function public.archive_document(p_doc uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view');
begin
  if v_level not in ('owner', 'admin') then
    raise exception 'forbidden: only the owner can delete this document' using errcode = '42501';
  end if;
  update public.documents
     set deleted_at = now(), deleted_by = auth.uid(),
         purge_after = now() + make_interval(days => coalesce((app.setting('archive_retention_days'))::int, 7))
   where id = p_doc;
end $$;

create or replace function public.restore_document(p_doc uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view', true);
begin
  if v_level not in ('owner', 'admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update public.documents set deleted_at = null, deleted_by = null, purge_after = null where id = p_doc;
end $$;

-- Scheduled (pg_cron, as service_role) or run by an admin.
create or replace function public.purge_expired_documents() returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_count integer;
begin
  -- Execute is granted to authenticated + service_role only (see 0004).
  -- A signed-in caller must be an admin; the scheduler runs with no user.
  if auth.uid() is not null then
    perform app.require_admin();
  end if;
  delete from public.documents where deleted_at is not null and purge_after <= now();
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- ---------------------------------------------------------------------
-- Sharing (owner or admin manages; grants notify the recipient)
-- ---------------------------------------------------------------------
create or replace function public.share_document(p_doc uuid, p_user uuid, p_permission public.share_permission)
returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view'); v_owner uuid; v_existing public.share_permission;
begin
  if v_level not in ('owner', 'admin') then
    raise exception 'forbidden: only the owner can manage sharing' using errcode = '42501';
  end if;
  select owner_id into v_owner from public.documents where id = p_doc;
  if p_user = v_owner then raise exception 'cannot_share_with_owner' using errcode = '22023'; end if;
  if not exists (select 1 from public.profiles where id = p_user) then
    raise exception 'user_not_found' using errcode = 'P0002';
  end if;
  select permission into v_existing from public.document_shares where document_id = p_doc and user_id = p_user;
  insert into public.document_shares (document_id, user_id, permission, granted_by)
  values (p_doc, p_user, p_permission, auth.uid())
  on conflict (document_id, user_id) do update set permission = excluded.permission, updated_at = now();
  if v_existing is distinct from p_permission then
    perform app.notify(p_user, 'shared', p_doc, null, jsonb_build_object('permission', p_permission));
  end if;
end $$;

create or replace function public.unshare_document(p_doc uuid, p_user uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view');
begin
  if v_level not in ('owner', 'admin') and p_user is distinct from auth.uid() then
    raise exception 'forbidden: only the owner can manage sharing' using errcode = '42501';
  end if;
  delete from public.document_shares where document_id = p_doc and user_id = p_user;
end $$;

-- ---------------------------------------------------------------------
-- Reading
-- ---------------------------------------------------------------------
create or replace function app.document_json(p_doc uuid) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', d.id, 'title', d.title, 'collateral_type', d.collateral_type,
    'client_name', d.client_name, 'project_name', d.project_name,
    'owner_id', d.owner_id, 'folder_id', d.folder_id,
    'page_width', d.page_width, 'page_height', d.page_height,
    'brand_version_id', d.brand_version_id, 'source_template_version_id', d.source_template_version_id,
    'revision', d.revision,
    'status', case when d.last_exported_revision is null then 'in_progress' else 'exported' end,
    'has_unexported_changes', coalesce(d.revision > d.last_exported_revision, false),
    'created_by', d.created_by, 'created_at', d.created_at,
    'updated_by', d.updated_by, 'updated_at', d.updated_at,
    'deleted_at', d.deleted_at, 'purge_after', d.purge_after,
    'pages', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'position', p.position, 'props', p.props, 'locked', p.locked, 'version', p.version,
        'source_resource_version_id', p.source_resource_version_id,
        'elements', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', e.id, 'type', e.type, 'z', e.z, 'props', e.props, 'locked', e.locked,
            'editable_props', e.editable_props, 'version', e.version) order by e.z, e.id)
            from public.page_elements e where e.page_id = p.id), '[]'::jsonb))
        order by p.position)
        from public.document_pages p where p.document_id = d.id), '[]'::jsonb))
  from public.documents d where d.id = p_doc
$$;

create or replace function public.get_document(p_doc uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view', true);
begin
  return app.document_json(p_doc) || jsonb_build_object(
    'access', v_level,
    'room_token', (select room_token from public.documents where id = p_doc));
end $$;

create or replace function public.get_document_changes(p_doc uuid, p_since bigint) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_level text := app.require_access(p_doc, 'view', true);
begin
  return jsonb_build_object(
    'revision', (select revision from public.documents where id = p_doc),
    'access', v_level,
    'changes', coalesce((select jsonb_agg(jsonb_build_object('revision', c.revision, 'actor_id', c.actor_id, 'ops', c.ops) order by c.revision)
                           from public.document_changes c where c.document_id = p_doc and c.revision > p_since), '[]'::jsonb));
end $$;

-- scope: mine | shared | archived | company (admin only)
create or replace function public.list_documents(p_scope text default 'mine', p_filters jsonb default '{}'::jsonb)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_user(); v_admin boolean := app.is_admin(v_actor);
begin
  if p_scope = 'company' and not v_admin then
    raise exception 'admin_only' using errcode = '42501';
  end if;
  if p_scope not in ('mine', 'shared', 'archived', 'company') then
    raise exception 'invalid_scope' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_agg(row_to_json(x)::jsonb order by x.updated_at desc)
    from (
      select d.id, d.title, d.collateral_type, d.client_name, d.project_name, d.folder_id,
             d.owner_id, d.created_by, d.created_at, d.updated_by, d.updated_at, d.revision,
             case when d.last_exported_revision is null then 'in_progress' else 'exported' end as status,
             coalesce(d.revision > d.last_exported_revision, false) as has_unexported_changes,
             d.deleted_at, d.purge_after,
             case when p_scope = 'shared' then s.permission::text end as permission
        from public.documents d
        left join public.document_shares s on s.document_id = d.id and s.user_id = v_actor
       where case p_scope
               when 'mine'     then d.owner_id = v_actor and d.deleted_at is null
               when 'shared'   then s.user_id is not null and d.deleted_at is null
               when 'archived' then d.deleted_at is not null and (d.owner_id = v_actor or v_admin)
               when 'company'  then d.deleted_at is null
             end
         and (p_filters ->> 'collateral_type' is null or d.collateral_type = p_filters ->> 'collateral_type')
         and (p_filters ->> 'folder_id' is null or d.folder_id = (p_filters ->> 'folder_id')::uuid)
         and (p_filters ->> 'owner_id' is null or d.owner_id = (p_filters ->> 'owner_id')::uuid)
         and (p_filters ->> 'client' is null or d.client_name ilike '%' || (p_filters ->> 'client') || '%')
         and (p_filters ->> 'search' is null or d.title ilike '%' || (p_filters ->> 'search') || '%'
              or d.client_name ilike '%' || (p_filters ->> 'search') || '%')
         and (p_filters ->> 'created_from' is null or d.created_at >= (p_filters ->> 'created_from')::timestamptz)
         and (p_filters ->> 'created_to' is null or d.created_at < (p_filters ->> 'created_to')::timestamptz)
       limit least(coalesce((p_filters ->> 'limit')::int, 200), 500)
    ) x), '[]'::jsonb);
end $$;

-- =====================================================================
-- Editing: apply a batch of operations atomically.
--
-- Concurrency model (no silent overwrites):
--   * Every changed prop records the document revision that changed it.
--   * The client sends base_revision = the document revision it has seen.
--   * An update to prop P is REJECTED as a conflict if someone else changed
--     P after base_revision. Edits to different props, elements or pages
--     merge cleanly.
--   * Rejected ops come back with the current server state so the client
--     can show what happened; nothing is discarded silently.
-- =====================================================================
create or replace function public.apply_document_ops(
  p_doc uuid, p_base_revision bigint, p_ops jsonb, p_version_label text default null)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_actor uuid := app.require_user();
  v_level text;
  v_admin boolean;
  v_rev bigint;
  v_op jsonb; v_idx integer := -1;
  v_kind text;
  v_set jsonb; v_key text; v_conflicts text[];
  v_el public.page_elements; v_page public.document_pages;
  v_applied jsonb := '[]'::jsonb; v_rejected jsonb := '[]'::jsonb;
  v_new_id uuid; v_page_id uuid;
  v_res_version uuid; v_res_content jsonb; v_pos double precision;
  v_page_count_changed boolean := false;
begin
  v_level := app.require_access(p_doc, 'edit');
  v_admin := v_level in ('admin') or app.is_admin(v_actor);

  -- Serialise writers per document; revision is allocated under the lock.
  select revision + 1 into v_rev from public.documents where id = p_doc for update;

  if p_version_label is not null then
    insert into public.document_versions (document_id, revision, label, snapshot, created_by)
    values (p_doc, v_rev - 1, p_version_label, app.document_json(p_doc), v_actor);
  end if;

  for v_op in select * from jsonb_array_elements(coalesce(p_ops, '[]'::jsonb)) loop
    v_idx := v_idx + 1;
    v_kind := v_op ->> 'op';

    if v_kind = 'update_element' then
      select * into v_el from public.page_elements where id = (v_op ->> 'id')::uuid and document_id = p_doc for update;
      if not found then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'not_found'); continue;
      end if;
      v_set := coalesce(v_op -> 'set', '{}'::jsonb);
      if not v_admin and (v_el.locked or (v_el.editable_props is not null and exists (
            select 1 from jsonb_object_keys(v_set) k where k <> all (v_el.editable_props)))) then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'locked', 'id', v_el.id); continue;
      end if;
      select array_agg(k) into v_conflicts from jsonb_object_keys(v_set) k
       where coalesce((v_el.prop_versions ->> k)::bigint, 0) > p_base_revision;
      if v_conflicts is not null then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'conflict', 'id', v_el.id,
                        'props', to_jsonb(v_conflicts), 'current', v_el.props); continue;
      end if;
      update public.page_elements
         set props = props || v_set,
             prop_versions = prop_versions || (select coalesce(jsonb_object_agg(k, v_rev), '{}'::jsonb) from jsonb_object_keys(v_set) k),
             z = coalesce((v_op ->> 'z')::int, z),
             version = v_rev, updated_at = now(), updated_by = v_actor
       where id = v_el.id;
      v_applied := v_applied || v_op;

    elsif v_kind = 'insert_element' then
      v_page_id := (v_op ->> 'page_id')::uuid;
      if not exists (select 1 from public.document_pages where id = v_page_id and document_id = p_doc) then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'page_not_found'); continue;
      end if;
      v_new_id := coalesce((v_op -> 'element' ->> 'id')::uuid, gen_random_uuid());
      insert into public.page_elements (id, document_id, page_id, type, z, props, prop_versions, locked, editable_props, version, updated_by)
      values (v_new_id, p_doc, v_page_id, v_op -> 'element' ->> 'type', coalesce((v_op -> 'element' ->> 'z')::int, 0),
              coalesce(v_op -> 'element' -> 'props', '{}'::jsonb), '{}'::jsonb,
              case when v_admin then coalesce((v_op -> 'element' ->> 'locked')::boolean, false) else false end,
              case when v_admin and jsonb_typeof(v_op -> 'element' -> 'editable_props') = 'array'
                   then array(select jsonb_array_elements_text(v_op -> 'element' -> 'editable_props')) end,
              v_rev, v_actor);
      v_applied := v_applied || jsonb_set(v_op, '{element,id}', to_jsonb(v_new_id));

    elsif v_kind = 'delete_element' then
      select * into v_el from public.page_elements where id = (v_op ->> 'id')::uuid and document_id = p_doc for update;
      if not found then
        v_applied := v_applied || v_op; continue;   -- already gone: idempotent
      end if;
      if v_el.locked and not v_admin then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'locked', 'id', v_el.id); continue;
      end if;
      if v_el.version > p_base_revision then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'conflict', 'id', v_el.id, 'current', v_el.props); continue;
      end if;
      delete from public.page_elements where id = v_el.id;
      v_applied := v_applied || v_op;

    elsif v_kind = 'insert_page' then
      v_new_id := coalesce((v_op -> 'page' ->> 'id')::uuid, gen_random_uuid());
      insert into public.document_pages (id, document_id, position, props, version, updated_by)
      values (v_new_id, p_doc, coalesce((v_op -> 'page' ->> 'position')::double precision,
                                        (select coalesce(max(position), 0) + 1 from public.document_pages where document_id = p_doc)),
              coalesce(v_op -> 'page' -> 'props', '{}'::jsonb), v_rev, v_actor);
      v_page_count_changed := true;
      v_applied := v_applied || jsonb_set(v_op, '{page,id}', to_jsonb(v_new_id));

    elsif v_kind = 'insert_library_page' then
      -- Copy the CURRENT published version of a library page/template.
      select r.current_version_id, rv.content into v_res_version, v_res_content
        from public.resources r
        join public.resource_versions rv on rv.id = r.current_version_id
        join public.resource_collateral_types rct on rct.resource_id = r.id
        join public.documents d on d.id = p_doc and d.collateral_type = rct.collateral_type
       where r.id = (v_op ->> 'resource_id')::uuid and r.status = 'published' and r.kind in ('page', 'template');
      if v_res_version is null then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'resource_not_available'); continue;
      end if;
      v_pos := coalesce((v_op ->> 'after_position')::double precision,
                        (select coalesce(max(position), 0) from public.document_pages where document_id = p_doc));
      -- Make room after v_pos.
      update public.document_pages set position = position + jsonb_array_length(v_res_content -> 'pages')
       where document_id = p_doc and position > v_pos;
      perform app.copy_pages(p_doc, v_res_content -> 'pages', v_res_version, v_pos, v_op -> 'fields', v_actor, v_rev);
      v_page_count_changed := true;
      v_applied := v_applied || (v_op || jsonb_build_object('resource_version_id', v_res_version));

    elsif v_kind = 'update_page' then
      select * into v_page from public.document_pages where id = (v_op ->> 'id')::uuid and document_id = p_doc for update;
      if not found then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'not_found'); continue;
      end if;
      v_set := coalesce(v_op -> 'set', '{}'::jsonb);
      if v_page.locked and not v_admin and v_set <> '{}'::jsonb then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'locked', 'id', v_page.id); continue;
      end if;
      select array_agg(k) into v_conflicts from jsonb_object_keys(v_set) k
       where coalesce((v_page.prop_versions ->> k)::bigint, 0) > p_base_revision;
      if v_conflicts is not null then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'conflict', 'id', v_page.id,
                        'props', to_jsonb(v_conflicts), 'current', v_page.props); continue;
      end if;
      update public.document_pages
         set props = props || v_set,
             prop_versions = prop_versions || (select coalesce(jsonb_object_agg(k, v_rev), '{}'::jsonb) from jsonb_object_keys(v_set) k),
             position = coalesce((v_op ->> 'position')::double precision, position),  -- reorder: last writer wins
             version = v_rev, updated_at = now(), updated_by = v_actor
       where id = v_page.id;
      v_applied := v_applied || v_op;

    elsif v_kind = 'delete_page' then
      select * into v_page from public.document_pages where id = (v_op ->> 'id')::uuid and document_id = p_doc for update;
      if not found then v_applied := v_applied || v_op; continue; end if;
      if (v_page.locked or exists (select 1 from public.page_elements where page_id = v_page.id and locked)) and not v_admin then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'locked', 'id', v_page.id); continue;
      end if;
      if exists (select 1 from public.page_elements where page_id = v_page.id and version > p_base_revision)
         or v_page.version > p_base_revision then
        v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'conflict', 'id', v_page.id); continue;
      end if;
      delete from public.document_pages where id = v_page.id;
      v_page_count_changed := true;
      v_applied := v_applied || v_op;

    else
      v_rejected := v_rejected || jsonb_build_object('index', v_idx, 'reason', 'unknown_op');
    end if;
  end loop;

  if v_page_count_changed then
    perform app.check_page_limit(p_doc);   -- raises -> whole batch rolls back
  end if;

  if jsonb_array_length(v_applied) > 0 then
    update public.documents set revision = v_rev, updated_at = now(), updated_by = v_actor where id = p_doc;
    insert into public.document_changes (document_id, revision, actor_id, ops) values (p_doc, v_rev, v_actor, v_applied);
  else
    v_rev := v_rev - 1;
  end if;

  return jsonb_build_object('revision', v_rev, 'applied', jsonb_array_length(v_applied), 'rejected', v_rejected);
end $$;

-- ---------------------------------------------------------------------
-- Versions
-- ---------------------------------------------------------------------
create or replace function public.create_document_version(p_doc uuid, p_label text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  perform app.require_access(p_doc, 'edit');
  insert into public.document_versions (document_id, revision, label, snapshot, created_by)
  select p_doc, d.revision, p_label, app.document_json(p_doc), auth.uid() from public.documents d where d.id = p_doc
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.list_document_versions(p_doc uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.require_access(p_doc, 'view', true);
  return coalesce((select jsonb_agg(jsonb_build_object('id', v.id, 'label', v.label, 'revision', v.revision,
                                                        'created_by', v.created_by, 'created_at', v.created_at)
                                     order by v.created_at desc)
                     from public.document_versions v where v.document_id = p_doc), '[]'::jsonb);
end $$;

-- Restoring first snapshots the current state, so a restore is undoable too.
create or replace function public.restore_document_version(p_version uuid) returns bigint
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_ver public.document_versions; v_rev bigint; v_actor uuid := app.require_user();
begin
  select * into v_ver from public.document_versions where id = p_version;
  if not found then raise exception 'document_not_found' using errcode = 'P0002'; end if;
  perform app.require_access(v_ver.document_id, 'edit');

  select revision + 1 into v_rev from public.documents where id = v_ver.document_id for update;
  insert into public.document_versions (document_id, revision, label, snapshot, created_by)
  values (v_ver.document_id, v_rev - 1, 'Before restoring "' || v_ver.label || '"', app.document_json(v_ver.document_id), v_actor);

  delete from public.document_pages where document_id = v_ver.document_id;
  -- Every restored prop counts as changed now, so collaborators holding an
  -- older revision get a conflict instead of silently overwriting it.
  insert into public.document_pages (id, document_id, position, props, prop_versions, source_resource_version_id, locked, version, updated_by)
  select (p ->> 'id')::uuid, v_ver.document_id, (p ->> 'position')::double precision, p -> 'props',
         (select coalesce(jsonb_object_agg(k, v_rev), '{}'::jsonb) from jsonb_object_keys(p -> 'props') k),
         (p ->> 'source_resource_version_id')::uuid, (p ->> 'locked')::boolean, v_rev, v_actor
    from jsonb_array_elements(v_ver.snapshot -> 'pages') p;
  insert into public.page_elements (id, document_id, page_id, type, z, props, prop_versions, locked, editable_props, version, updated_by)
  select (e ->> 'id')::uuid, v_ver.document_id, (p ->> 'id')::uuid, e ->> 'type', (e ->> 'z')::int, e -> 'props',
         (select coalesce(jsonb_object_agg(k, v_rev), '{}'::jsonb) from jsonb_object_keys(e -> 'props') k),
         (e ->> 'locked')::boolean,
         case when jsonb_typeof(e -> 'editable_props') = 'array' then array(select jsonb_array_elements_text(e -> 'editable_props')) end,
         v_rev, v_actor
    from jsonb_array_elements(v_ver.snapshot -> 'pages') p, jsonb_array_elements(p -> 'elements') e;

  update public.documents set revision = v_rev, updated_at = now(), updated_by = v_actor where id = v_ver.document_id;
  insert into public.document_changes (document_id, revision, actor_id, ops)
  values (v_ver.document_id, v_rev, v_actor, jsonb_build_array(jsonb_build_object('op', 'restore_version', 'version_id', p_version)));
  return v_rev;
end $$;

-- ---------------------------------------------------------------------
-- Comments
-- ---------------------------------------------------------------------
create or replace function public.add_comment(
  p_doc uuid, p_body text, p_page uuid default null, p_element uuid default null,
  p_parent uuid default null, p_mentions uuid[] default '{}')
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid; v_owner uuid; v_parent_author uuid; v_user uuid;
begin
  perform app.require_access(p_doc, 'comment');
  if p_parent is not null then
    select author_id into v_parent_author from public.comments where id = p_parent and document_id = p_doc;
    if not found then raise exception 'comment_not_found' using errcode = 'P0002'; end if;
  end if;
  insert into public.comments (document_id, page_id, element_id, parent_id, author_id, body, mentions)
  values (p_doc, p_page, p_element, p_parent, auth.uid(), p_body, coalesce(p_mentions, '{}'))
  returning id into v_id;

  -- Mentions notify only people who can open the document.
  foreach v_user in array coalesce(p_mentions, '{}') loop
    if app.document_access_for(p_doc, v_user) is not null then
      perform app.notify(v_user, 'mention', p_doc, v_id);
    end if;
  end loop;
  if v_parent_author is not null and not (v_parent_author = any (coalesce(p_mentions, '{}'))) then
    perform app.notify(v_parent_author, 'reply', p_doc, v_id);
  elsif p_parent is null then
    select owner_id into v_owner from public.documents where id = p_doc;
    if not (v_owner = any (coalesce(p_mentions, '{}'))) then
      perform app.notify(v_owner, 'comment', p_doc, v_id);
    end if;
  end if;
  return v_id;
end $$;

create or replace function public.resolve_comment(p_comment uuid, p_resolved boolean default true) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_doc uuid;
begin
  select document_id into v_doc from public.comments where id = p_comment;
  if v_doc is null then raise exception 'comment_not_found' using errcode = 'P0002'; end if;
  perform app.require_access(v_doc, 'comment');
  update public.comments
     set resolved_at = case when p_resolved then now() end,
         resolved_by = case when p_resolved then auth.uid() end
   where id = p_comment;
end $$;

create or replace function public.delete_comment(p_comment uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_c public.comments;
begin
  select * into v_c from public.comments where id = p_comment;
  if not found or app.document_access(v_c.document_id) is null then
    raise exception 'comment_not_found' using errcode = 'P0002';
  end if;
  if v_c.author_id <> auth.uid() and not app.is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  update public.comments set deleted_at = now() where id = p_comment;
end $$;

-- ---------------------------------------------------------------------
-- Export
-- ---------------------------------------------------------------------
create or replace function public.record_export(p_doc uuid, p_format text, p_page_count integer)
returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_rev bigint; v_formats text[];
begin
  perform app.require_access(p_doc, 'edit');
  select d.revision, ct.export_formats into v_rev, v_formats
    from public.documents d join public.collateral_types ct on ct.key = d.collateral_type where d.id = p_doc;
  if not (p_format = any (v_formats)) then
    raise exception 'export_format_not_supported' using errcode = '22023';
  end if;
  insert into public.export_records (document_id, user_id, format, revision, page_count)
  values (p_doc, auth.uid(), p_format, v_rev, p_page_count);
  update public.documents set last_exported_at = now(), last_exported_revision = v_rev where id = p_doc;
  return jsonb_build_object('status', 'exported', 'revision', v_rev);
end $$;

-- =====================================================================
-- RLS — defence in depth. Normal access goes through the functions above;
-- these policies guarantee that a direct table query (e.g. via PostgREST)
-- can never see more than the functions would return.
-- =====================================================================
alter table public.folders           enable row level security;
alter table public.documents         enable row level security;
alter table public.document_shares   enable row level security;
alter table public.document_pages    enable row level security;
alter table public.page_elements     enable row level security;
alter table public.document_changes  enable row level security;
alter table public.document_versions enable row level security;
alter table public.comments          enable row level security;
alter table public.notifications     enable row level security;
alter table public.export_records    enable row level security;

create policy folders_owner on public.folders for all to authenticated
  using (owner_id = auth.uid() or app.is_admin()) with check (owner_id = auth.uid());

create policy documents_read on public.documents for select to authenticated
  using (app.document_access(id) is not null);
create policy documents_rename on public.documents for update to authenticated
  using (app.can(id, 'edit') and deleted_at is null) with check (app.can(id, 'edit'));

create policy shares_read on public.document_shares for select to authenticated
  using (user_id = auth.uid() or app.can(document_id, 'view'));

create policy pages_read    on public.document_pages    for select to authenticated using (app.can(document_id, 'view'));
create policy elements_read on public.page_elements     for select to authenticated using (app.can(document_id, 'view'));
create policy changes_read  on public.document_changes  for select to authenticated using (app.can(document_id, 'view'));
create policy versions_read on public.document_versions for select to authenticated using (app.can(document_id, 'view'));
create policy comments_read on public.comments          for select to authenticated using (app.can(document_id, 'view'));

create policy notifications_own on public.notifications for select to authenticated using (user_id = auth.uid());
create policy notifications_mark_read on public.notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

create policy exports_read on public.export_records for select to authenticated
  using (user_id = auth.uid() or app.is_admin());

grant select, insert, update, delete on public.folders to authenticated;
grant select on public.documents, public.document_shares, public.document_pages, public.page_elements,
  public.document_changes, public.document_versions, public.comments, public.notifications,
  public.export_records to authenticated;
grant update (title, client_name, project_name) on public.documents to authenticated;
grant update (read_at) on public.notifications to authenticated;
