-- =====================================================================
-- Visibuild Collateral Studio — 0001 Identity, roles and settings
--
-- Target: Supabase Postgres (auth.users, auth.uid(), roles `authenticated`,
-- `anon`, `service_role`). The local test harness provides a shim with the
-- same names (backend/test/supabase-shim.sql).
--
-- Principle: every access decision is made here, in the database, from the
-- verified identity in the request JWT. The MCP server and the UI never
-- decide who can see what; they only ask.
-- =====================================================================

create extension if not exists pgcrypto;
create extension if not exists citext;

create schema if not exists app;
grant usage on schema app to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Application settings (admin-managed key/value)
-- ---------------------------------------------------------------------
create table public.app_settings (
  key         text primary key,
  value       jsonb not null,
  updated_at  timestamptz not null default now(),
  updated_by  uuid
);

insert into public.app_settings (key, value) values
  ('allowed_email_domains', '["visibuild.com"]'::jsonb),
  ('bootstrap_admin_emails', '[]'::jsonb),
  ('archive_retention_days', '7'::jsonb);

-- ---------------------------------------------------------------------
-- Profiles: one row per authenticated Visibuild employee.
-- Created automatically when a user first signs in (auth.users insert).
-- ---------------------------------------------------------------------
create table public.profiles (
  id              uuid primary key references auth.users (id) on delete cascade,
  email           citext not null unique,
  display_name    text not null default '',
  avatar_url      text,
  -- Opaque Claude artifact user id (from the `user` capability). Display /
  -- presence mapping only. NEVER used for authorisation: it is reported by
  -- the client and cannot be verified server-side.
  claude_user_id  text,
  created_at      timestamptz not null default now(),
  last_seen_at    timestamptz
);

create table public.app_admins (
  user_id     uuid primary key references public.profiles (id) on delete cascade,
  granted_by  uuid references public.profiles (id),
  granted_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Identity helpers
-- ---------------------------------------------------------------------
create or replace function app.uid() returns uuid
language sql stable as $$ select auth.uid() $$;

create or replace function app.is_admin(p_user uuid default auth.uid())
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select p_user is not null
     and exists (select 1 from public.app_admins a where a.user_id = p_user)
$$;

create or replace function app.require_user() returns uuid
language plpgsql stable as $$
declare v uuid := auth.uid();
begin
  if v is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  return v;
end $$;

create or replace function app.require_admin() returns uuid
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v uuid := app.require_user();
begin
  if not app.is_admin(v) then
    raise exception 'admin_only' using errcode = '42501';
  end if;
  return v;
end $$;

create or replace function app.setting(p_key text) returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select value from public.app_settings where key = p_key
$$;

-- ---------------------------------------------------------------------
-- Sign-up gate: only allowed company domains get a profile. A sign-in from
-- any other domain is rejected at the database, regardless of how the
-- identity provider is configured.
-- ---------------------------------------------------------------------
create or replace function app.handle_new_auth_user() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_domain  text := lower(split_part(new.email, '@', 2));
  v_allowed jsonb := coalesce(app.setting('allowed_email_domains'), '[]'::jsonb);
begin
  if new.email is null or not (v_allowed ? v_domain) then
    raise exception 'email_domain_not_allowed: %', v_domain using errcode = '42501';
  end if;

  insert into public.profiles (id, email, display_name, avatar_url)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', split_part(new.email, '@', 1)),
    new.raw_user_meta_data ->> 'avatar_url'
  );

  if coalesce(app.setting('bootstrap_admin_emails'), '[]'::jsonb) ? lower(new.email) then
    insert into public.app_admins (user_id) values (new.id) on conflict do nothing;
  end if;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function app.handle_new_auth_user();

-- ---------------------------------------------------------------------
-- Admin management (supports more than one administrator)
-- ---------------------------------------------------------------------
create or replace function public.grant_admin(p_user uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_actor uuid := app.require_admin();
begin
  insert into public.app_admins (user_id, granted_by) values (p_user, v_actor)
  on conflict do nothing;
end $$;

create or replace function public.revoke_admin(p_user uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform app.require_admin();
  if (select count(*) from public.app_admins) <= 1 then
    raise exception 'cannot_remove_last_admin' using errcode = '42501';
  end if;
  delete from public.app_admins where user_id = p_user;
end $$;

create or replace function public.whoami() returns jsonb
language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', p.id, 'email', p.email, 'display_name', p.display_name,
    'is_admin', app.is_admin(p.id))
  from public.profiles p where p.id = auth.uid()
$$;

create or replace function public.link_claude_identity(p_claude_user_id text) returns void
language sql security definer set search_path = public, pg_temp as $$
  update public.profiles
     set claude_user_id = p_claude_user_id, last_seen_at = now()
   where id = app.require_user()
$$;

-- ---------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------
alter table public.profiles     enable row level security;
alter table public.app_admins   enable row level security;
alter table public.app_settings enable row level security;

-- Colleagues are visible to each other (needed to share and @mention).
create policy profiles_read on public.profiles for select to authenticated using (true);
create policy profiles_update_self on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

create policy admins_read on public.app_admins for select to authenticated using (true);

create policy settings_read on public.app_settings for select to authenticated using (true);
create policy settings_admin_write on public.app_settings for all to authenticated
  using (app.is_admin()) with check (app.is_admin());

grant select, update (display_name, avatar_url) on public.profiles to authenticated;
grant select on public.app_admins to authenticated;
grant select, insert, update, delete on public.app_settings to authenticated;
