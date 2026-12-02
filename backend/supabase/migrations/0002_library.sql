-- =====================================================================
-- Visibuild Collateral Studio — 0002 Company library
-- Collateral types, brand system versions, templates/pages/sections/
-- components with immutable published versions, brand assets.
--
-- Versioning rule: a published resource version is immutable. Documents
-- COPY content out of a version when it is used and record the version id,
-- so publishing a new version or retiring a resource can never change an
-- existing document.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Collateral types (extensible: new types are rows, not code)
-- ---------------------------------------------------------------------
create table public.collateral_types (
  key             text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
  name            text not null,
  -- Page size in CSS px at 96 dpi. Copied onto each document at creation,
  -- so changing it later never resizes existing documents.
  page_width      integer not null check (page_width between 100 and 10000),
  page_height     integer not null check (page_height between 100 and 10000),
  max_pages       integer check (max_pages is null or max_pages > 0),
  export_formats  text[] not null default array['pdf'],
  sort_order      integer not null default 0,
  active          boolean not null default true,
  created_at      timestamptz not null default now()
);

insert into public.collateral_types (key, name, page_width, page_height, max_pages, export_formats, sort_order) values
  ('pitch_deck', 'Pitch deck', 1920, 1080, null, array['pdf','pptx'], 1),
  ('proposal',   'Proposal',    794, 1123, null, array['pdf'],        2),
  ('one_pager',  'One-pager',   794, 1123, 1,    array['pdf'],        3);

-- ---------------------------------------------------------------------
-- Brand system: versioned design tokens (colours, typography, weights,
-- spacing, layout rules). Documents pin the version they were created with.
-- ---------------------------------------------------------------------
create table public.brand_versions (
  id            uuid primary key default gen_random_uuid(),
  version       integer not null unique,
  tokens        jsonb not null,
  notes         text,
  published_at  timestamptz not null default now(),
  published_by  uuid references public.profiles (id)
);

create or replace function app.current_brand_version() returns uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select id from public.brand_versions order by version desc limit 1
$$;

create or replace function public.publish_brand_version(p_tokens jsonb, p_notes text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_admin(); v_id uuid;
begin
  if jsonb_typeof(p_tokens -> 'colors') <> 'array' or jsonb_typeof(p_tokens -> 'fonts') <> 'array' then
    raise exception 'brand_tokens_require_colors_and_fonts' using errcode = '22023';
  end if;
  insert into public.brand_versions (version, tokens, notes, published_by)
  values (coalesce((select max(version) from public.brand_versions), 0) + 1, p_tokens, p_notes, v_actor)
  returning id into v_id;
  return v_id;
end $$;

-- ---------------------------------------------------------------------
-- Library resources
-- ---------------------------------------------------------------------
create type public.resource_kind as enum ('template', 'page', 'section', 'component', 'content_block');
create type public.resource_status as enum ('draft', 'published', 'retired');

create table public.resource_categories (
  id               uuid primary key default gen_random_uuid(),
  name             text not null,
  kind             public.resource_kind not null,
  collateral_type  text references public.collateral_types (key),
  parent_id        uuid references public.resource_categories (id) on delete cascade,
  sort_order       integer not null default 0,
  created_at       timestamptz not null default now()
);

create table public.resources (
  id                  uuid primary key default gen_random_uuid(),
  kind                public.resource_kind not null,
  name                text not null,
  description         text not null default '',
  -- Links collateral-specific variants of one content concept, e.g. the
  -- "our-results" page designed separately for decks, proposals, one-pagers.
  concept_key         text,
  category_id         uuid references public.resource_categories (id) on delete set null,
  status              public.resource_status not null default 'draft',
  current_version_id  uuid,
  created_by          uuid references public.profiles (id),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  retired_at          timestamptz
);

create table public.resource_collateral_types (
  resource_id      uuid references public.resources (id) on delete cascade,
  collateral_type  text references public.collateral_types (key),
  primary key (resource_id, collateral_type)
);

create table public.resource_versions (
  id            uuid primary key default gen_random_uuid(),
  resource_id   uuid not null references public.resources (id) on delete restrict,
  version       integer not null,
  -- templates/pages: {"pages":[{name, background, elements:[...]}]}
  -- sections/components: {"elements":[...]}
  content       jsonb not null,
  thumbnail_asset_id text,
  notes         text,
  published_at  timestamptz not null default now(),
  published_by  uuid references public.profiles (id),
  unique (resource_id, version)
);

alter table public.resources
  add constraint resources_current_version_fk
  foreign key (current_version_id) references public.resource_versions (id);

-- Published versions are immutable: no UPDATE, no DELETE, for anyone.
create or replace function app.block_version_mutation() returns trigger
language plpgsql as $$
begin
  raise exception 'resource_versions_are_immutable' using errcode = '42501';
end $$;

create trigger resource_versions_immutable
  before update or delete on public.resource_versions
  for each row execute function app.block_version_mutation();

create or replace function public.create_resource(
  p_kind public.resource_kind, p_name text, p_collateral_types text[],
  p_description text default '', p_concept_key text default null, p_category uuid default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_admin(); v_id uuid;
begin
  insert into public.resources (kind, name, description, concept_key, category_id, created_by)
  values (p_kind, p_name, coalesce(p_description, ''), p_concept_key, p_category, v_actor)
  returning id into v_id;
  insert into public.resource_collateral_types (resource_id, collateral_type)
  select v_id, unnest(p_collateral_types);
  return v_id;
end $$;

create or replace function public.publish_resource_version(p_resource uuid, p_content jsonb, p_notes text default null)
returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_admin(); v_id uuid; v_next integer;
begin
  select coalesce(max(version), 0) + 1 into v_next from public.resource_versions where resource_id = p_resource;
  insert into public.resource_versions (resource_id, version, content, notes, published_by)
  values (p_resource, v_next, p_content, p_notes, v_actor)
  returning id into v_id;
  update public.resources
     set current_version_id = v_id, status = 'published', retired_at = null, updated_at = now()
   where id = p_resource;
  if not found then raise exception 'resource_not_found' using errcode = 'P0002'; end if;
  return v_id;
end $$;

create or replace function public.retire_resource(p_resource uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.require_admin();
  update public.resources set status = 'retired', retired_at = now(), updated_at = now()
   where id = p_resource;
  if not found then raise exception 'resource_not_found' using errcode = 'P0002'; end if;
end $$;

-- ---------------------------------------------------------------------
-- Brand / visual assets. Binary content lives in the Artifact's asset
-- store (admin-uploaded, served to all members) or in object storage;
-- this table is the index and the approval record.
-- ---------------------------------------------------------------------
create type public.asset_kind as enum
  ('photo','logo','icon','illustration','background','graphic','product','font','other');

create table public.brand_assets (
  id                 uuid primary key default gen_random_uuid(),
  kind               public.asset_kind not null,
  name               text not null,
  tags               text[] not null default '{}',
  artifact_asset_id  text,           -- id in the Artifact `assets` store
  storage_path       text,           -- original in object storage, if kept
  mime_type          text,
  width              integer,
  height             integer,
  status             text not null default 'active' check (status in ('active','retired')),
  created_by         uuid references public.profiles (id),
  created_at         timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- RLS: everyone reads published/approved library content; only admins
-- write. Drafts are invisible to members.
-- ---------------------------------------------------------------------
alter table public.collateral_types          enable row level security;
alter table public.brand_versions            enable row level security;
alter table public.resource_categories       enable row level security;
alter table public.resources                 enable row level security;
alter table public.resource_collateral_types enable row level security;
alter table public.resource_versions         enable row level security;
alter table public.brand_assets              enable row level security;

create policy ct_read  on public.collateral_types for select to authenticated using (active or app.is_admin());
create policy ct_write on public.collateral_types for all to authenticated using (app.is_admin()) with check (app.is_admin());

create policy bv_read on public.brand_versions for select to authenticated using (true);

create policy cat_read  on public.resource_categories for select to authenticated using (true);
create policy cat_write on public.resource_categories for all to authenticated using (app.is_admin()) with check (app.is_admin());

create policy res_read on public.resources for select to authenticated
  using (status = 'published' or app.is_admin());
create policy res_write on public.resources for update to authenticated
  using (app.is_admin()) with check (app.is_admin());

create policy rct_read on public.resource_collateral_types for select to authenticated
  using (app.is_admin() or exists (select 1 from public.resources r where r.id = resource_id and r.status = 'published'));
create policy rct_write on public.resource_collateral_types for all to authenticated
  using (app.is_admin()) with check (app.is_admin());

-- Members read versions of published resources (to preview/insert).
-- Documents never need to read a version again after copying from it.
create policy rv_read on public.resource_versions for select to authenticated
  using (app.is_admin() or exists (select 1 from public.resources r where r.id = resource_id and r.status = 'published'));

create policy ba_read  on public.brand_assets for select to authenticated using (status = 'active' or app.is_admin());
create policy ba_write on public.brand_assets for all to authenticated using (app.is_admin()) with check (app.is_admin());

grant select, insert, update, delete on public.collateral_types, public.resource_categories,
  public.resource_collateral_types, public.brand_assets to authenticated;
grant select, update on public.resources to authenticated;
grant select on public.brand_versions, public.resource_versions to authenticated;
