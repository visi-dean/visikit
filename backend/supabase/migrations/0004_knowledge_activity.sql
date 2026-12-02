-- =====================================================================
-- Visibuild Collateral Studio — 0004 Company knowledge, uploads, AI
-- activity, changelog, reporting, and final grants.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Company knowledge (approved snapshots of Notion pages and other sources)
-- The AI retrieves ONLY from here (plus what the user supplies), so every
-- quote, statistic and claim it inserts can carry a source reference.
-- ---------------------------------------------------------------------
create table public.knowledge_sources (
  id              uuid primary key default gen_random_uuid(),
  category        text not null,   -- tone_of_voice, messaging, brand_guidelines, company, product,
                                   -- case_study, testimonial, quote, statistic, sales_messaging,
                                   -- capability, evidence
  title           text not null,
  source_kind     text not null default 'notion' check (source_kind in ('notion', 'manual', 'upload')),
  notion_page_id  text,
  source_url      text,
  content         text not null,
  content_hash    text not null,
  status          text not null default 'active' check (status in ('active', 'retired')),
  fetched_at      timestamptz not null default now(),
  fetched_by      uuid references public.profiles (id),
  created_at      timestamptz not null default now(),
  unique (notion_page_id)
);

create table public.knowledge_chunks (
  id         uuid primary key default gen_random_uuid(),
  source_id  uuid not null references public.knowledge_sources (id) on delete cascade,
  ordinal    integer not null,
  heading    text,
  body       text not null,
  tsv        tsvector generated always as (to_tsvector('english', coalesce(heading, '') || ' ' || body)) stored
);
create index knowledge_chunks_tsv_idx on public.knowledge_chunks using gin (tsv);

-- p_chunks: [{"heading": "...", "body": "..."}], produced by the MCP server.
create or replace function public.upsert_knowledge_source(
  p_category text, p_title text, p_content text, p_chunks jsonb,
  p_notion_page_id text default null, p_source_url text default null, p_kind text default 'notion')
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_admin(); v_id uuid;
begin
  insert into public.knowledge_sources (category, title, source_kind, notion_page_id, source_url, content, content_hash, fetched_by)
  values (p_category, p_title, p_kind, p_notion_page_id, p_source_url, p_content, md5(p_content), v_actor)
  on conflict (notion_page_id) do update
     set category = excluded.category, title = excluded.title, source_url = excluded.source_url,
         content = excluded.content, content_hash = excluded.content_hash,
         status = 'active', fetched_at = now(), fetched_by = v_actor
  returning id into v_id;
  delete from public.knowledge_chunks where source_id = v_id;
  insert into public.knowledge_chunks (source_id, ordinal, heading, body)
  select v_id, ord::int - 1, c ->> 'heading', c ->> 'body'
    from jsonb_array_elements(p_chunks) with ordinality as t(c, ord)
   where coalesce(c ->> 'body', '') <> '';
  return v_id;
end $$;

create or replace function public.retire_knowledge_source(p_source uuid) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.knowledge_sources set status = 'retired'
   where id = p_source and app.require_admin() is not null
$$;

create or replace function public.search_knowledge(p_query text, p_categories text[] default null, p_limit integer default 8)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_q tsquery;
begin
  perform app.require_user();
  v_q := websearch_to_tsquery('english', coalesce(p_query, ''));
  return coalesce((
    select jsonb_agg(ranked.x order by ranked.rank desc) from (
      select jsonb_build_object(
               'chunk_id', c.id, 'source_id', s.id, 'source_title', s.title, 'category', s.category,
               'source_url', s.source_url, 'fetched_at', s.fetched_at,
               'heading', c.heading, 'text', c.body) as x,
             ts_rank(c.tsv, v_q) as rank
        from public.knowledge_chunks c
        join public.knowledge_sources s on s.id = c.source_id and s.status = 'active'
       where c.tsv @@ v_q
         and (p_categories is null or s.category = any (p_categories))
       order by rank desc
       limit least(greatest(coalesce(p_limit, 8), 1), 25)
    ) ranked), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------
-- Uploaded source material (private to the uploader; admins can inspect)
-- ---------------------------------------------------------------------
create table public.uploads (
  id                  uuid primary key default gen_random_uuid(),
  uploader_id         uuid not null references public.profiles (id),
  document_id         uuid references public.documents (id) on delete set null,
  purpose             text not null check (purpose in ('source_material', 'document_image', 'external_logo')),
  file_name           text not null,
  mime_type           text not null,
  size_bytes          bigint not null,
  storage_path        text not null,          -- private bucket object key
  prompt              text,                    -- instruction given with the upload
  ai_task             text,                    -- what the AI was asked to do
  result_document_id  uuid references public.documents (id) on delete set null,
  created_at          timestamptz not null default now()
);
create index uploads_created_idx on public.uploads (created_at desc);

create or replace function public.register_upload(
  p_purpose text, p_file_name text, p_mime text, p_size bigint, p_storage_path text,
  p_document uuid default null, p_prompt text default null, p_ai_task text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  perform app.require_user();
  if p_document is not null then perform app.require_access(p_document, 'edit'); end if;
  insert into public.uploads (uploader_id, document_id, purpose, file_name, mime_type, size_bytes, storage_path, prompt, ai_task)
  values (auth.uid(), p_document, p_purpose, p_file_name, p_mime, p_size, p_storage_path, p_prompt, p_ai_task)
  returning id into v_id;
  return v_id;
end $$;

create or replace function public.set_upload_result(p_upload uuid, p_document uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.require_access(p_document, 'edit');
  update public.uploads set result_document_id = p_document where id = p_upload and uploader_id = auth.uid();
  if not found then raise exception 'upload_not_found' using errcode = 'P0002'; end if;
end $$;

-- ---------------------------------------------------------------------
-- AI activity log
-- ---------------------------------------------------------------------
create table public.ai_activity (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.profiles (id),
  document_id    uuid references public.documents (id) on delete set null,
  surface        text not null check (surface in ('create', 'chat', 'magic_wand', 'admin_authoring')),
  task_category  text,      -- rewrite, layout, shorten, retrieve_quote, create_page, ...
  prompt         text not null,
  outcome        text not null check (outcome in ('applied', 'previewed', 'discarded', 'answered', 'failed')),
  ops_count      integer not null default 0,
  sources        jsonb not null default '[]'::jsonb,
  upload_ids     uuid[] not null default '{}',
  created_at     timestamptz not null default now()
);
create index ai_activity_created_idx on public.ai_activity (created_at desc);

create or replace function public.log_ai_activity(
  p_surface text, p_prompt text, p_outcome text, p_document uuid default null,
  p_task_category text default null, p_ops_count integer default 0,
  p_sources jsonb default '[]'::jsonb, p_upload_ids uuid[] default '{}')
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  perform app.require_user();
  if p_document is not null then perform app.require_access(p_document, 'view', true); end if;
  if p_surface = 'admin_authoring' then perform app.require_admin(); end if;
  insert into public.ai_activity (user_id, document_id, surface, task_category, prompt, outcome, ops_count, sources, upload_ids)
  values (auth.uid(), p_document, p_surface, p_task_category, p_prompt, p_outcome, coalesce(p_ops_count, 0),
          coalesce(p_sources, '[]'::jsonb), coalesce(p_upload_ids, '{}'))
  returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------
-- Changelog
-- ---------------------------------------------------------------------
create table public.changelog_entries (
  id            uuid primary key default gen_random_uuid(),
  title         text not null,
  description   text not null default '',
  -- {"new_templates":[resource ids], "new_pages":[], "new_components":[],
  --  "updated_resources":[], "retired_resources":[], "other":["..."]}
  items         jsonb not null default '{}'::jsonb,
  published_at  timestamptz,
  published_by  uuid references public.profiles (id),
  created_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Housekeeping: renames update modification metadata
-- ---------------------------------------------------------------------
create or replace function app.touch_document() returns trigger
language plpgsql as $$
begin
  if new.title is distinct from old.title or new.client_name is distinct from old.client_name
     or new.project_name is distinct from old.project_name then
    new.updated_at := now();
    new.updated_by := coalesce(auth.uid(), new.updated_by);
  end if;
  return new;
end $$;

create trigger documents_touch before update on public.documents
  for each row execute function app.touch_document();

-- ---------------------------------------------------------------------
-- Reporting (admin only). Derived from the records the product already
-- keeps: no per-element behavioural tracking.
-- ---------------------------------------------------------------------
create or replace function public.usage_report(
  p_from timestamptz default now() - interval '90 days', p_to timestamptz default now(),
  p_user uuid default null, p_type text default null)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform app.require_admin();
  return jsonb_build_object(
    'documents_created', (select count(*) from documents d where d.created_at between p_from and p_to
        and (p_user is null or d.owner_id = p_user) and (p_type is null or d.collateral_type = p_type)),
    'by_type', (select coalesce(jsonb_object_agg(t, n), '{}') from (
        select d.collateral_type t, count(*) n from documents d where d.created_at between p_from and p_to
           and (p_user is null or d.owner_id = p_user) and (p_type is null or d.collateral_type = p_type)
         group by 1) s),
    'by_user', (select coalesce(jsonb_agg(jsonb_build_object('user_id', u, 'documents', n) order by n desc), '[]') from (
        select d.owner_id u, count(*) n from documents d where d.created_at between p_from and p_to
           and (p_type is null or d.collateral_type = p_type) and (p_user is null or d.owner_id = p_user)
         group by 1) s),
    'top_templates', (select coalesce(jsonb_agg(jsonb_build_object('resource_id', r.id, 'name', r.name, 'uses', n) order by n desc), '[]') from (
        select rv.resource_id rid, count(*) n from documents d join resource_versions rv on rv.id = d.source_template_version_id
         where d.created_at between p_from and p_to and (p_user is null or d.owner_id = p_user)
           and (p_type is null or d.collateral_type = p_type)
         group by 1 order by 2 desc limit 10) s join resources r on r.id = s.rid),
    'top_pages', (select coalesce(jsonb_agg(jsonb_build_object('resource_id', r.id, 'name', r.name, 'uses', n) order by n desc), '[]') from (
        select rv.resource_id rid, count(*) n from document_pages p join documents d on d.id = p.document_id
          join resource_versions rv on rv.id = p.source_resource_version_id
         where p.created_at between p_from and p_to and (p_user is null or d.owner_id = p_user)
           and (p_type is null or d.collateral_type = p_type)
         group by 1 order by 2 desc limit 10) s join resources r on r.id = s.rid),
    'duplications', (select count(*) from documents d where d.duplicated_from is not null and d.created_at between p_from and p_to
        and (p_user is null or d.owner_id = p_user) and (p_type is null or d.collateral_type = p_type)),
    'exports', (select coalesce(jsonb_object_agg(f, n), '{}') from (
        select e.format f, count(*) n from export_records e left join documents d on d.id = e.document_id
         where e.created_at between p_from and p_to and (p_user is null or e.user_id = p_user)
           and (p_type is null or d.collateral_type = p_type)
         group by 1) s),
    'uploads', (select count(*) from uploads u where u.created_at between p_from and p_to and (p_user is null or u.uploader_id = p_user)),
    'ai_by_surface', (select coalesce(jsonb_object_agg(s, n), '{}') from (
        select a.surface s, count(*) n from ai_activity a where a.created_at between p_from and p_to
           and (p_user is null or a.user_id = p_user) group by 1) x),
    'ai_by_category', (select coalesce(jsonb_object_agg(coalesce(c, 'other'), n), '{}') from (
        select a.task_category c, count(*) n from ai_activity a where a.created_at between p_from and p_to
           and (p_user is null or a.user_id = p_user) group by 1) x),
    'weekly_created', (select coalesce(jsonb_agg(jsonb_build_object('week', w, 'documents', n) order by w), '[]') from (
        select date_trunc('week', d.created_at)::date w, count(*) n from documents d
         where d.created_at between p_from and p_to and (p_user is null or d.owner_id = p_user)
           and (p_type is null or d.collateral_type = p_type) group by 1) s));
end $$;

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
alter table public.knowledge_sources enable row level security;
alter table public.knowledge_chunks  enable row level security;
alter table public.uploads           enable row level security;
alter table public.ai_activity       enable row level security;
alter table public.changelog_entries enable row level security;

create policy ks_read on public.knowledge_sources for select to authenticated using (status = 'active' or app.is_admin());
create policy kc_read on public.knowledge_chunks for select to authenticated
  using (exists (select 1 from public.knowledge_sources s where s.id = source_id and (s.status = 'active' or app.is_admin())));

create policy uploads_read on public.uploads for select to authenticated using (uploader_id = auth.uid() or app.is_admin());
create policy ai_read on public.ai_activity for select to authenticated using (user_id = auth.uid() or app.is_admin());

create policy cl_read  on public.changelog_entries for select to authenticated using (published_at is not null or app.is_admin());
create policy cl_write on public.changelog_entries for all to authenticated using (app.is_admin()) with check (app.is_admin());

grant select on public.knowledge_sources, public.knowledge_chunks, public.uploads, public.ai_activity to authenticated;
grant select, insert, update, delete on public.changelog_entries to authenticated;

-- ---------------------------------------------------------------------
-- Function privileges: nothing is callable without a signed-in user
-- (Supabase grants EXECUTE to anon by default; take it back).
-- ---------------------------------------------------------------------
revoke execute on all functions in schema public from public, anon;
revoke execute on all functions in schema app from public, anon;
grant execute on all functions in schema public to authenticated, service_role;
grant execute on all functions in schema app to service_role;
-- Clients may execute only the helpers that RLS policies evaluate as the
-- caller. Every other app.* helper runs inside SECURITY DEFINER functions
-- that have already checked access, and must not be callable directly.
grant execute on function app.uid(), app.is_admin(uuid), app.access_rank(text),
  app.document_access(uuid), app.can(uuid, text) to authenticated;
