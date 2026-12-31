-- ============================================================
--  SAVED MESSAGE SCRIPTS — Standard (10) and Premium (unlimited)
-- ============================================================
-- NOT auto-applied. Run it by hand in Supabase → SQL Editor on the SOURCE
-- project. Safe to re-run. It is all-or-nothing: if any step fails, nothing
-- is changed.
--
-- Needs public.effective_plan(uuid) from 20261211000000_custom_characters.sql.
--
-- What this does:
--   1. New table saved_scripts. Nothing existing is changed.
--   2. People can only see, add, edit and delete their own scripts.
--   3. A trigger checks the plan when a script is ADDED:
--        free / basic      refused
--        standard / trial  up to 10
--        premium           no limit
--      Editing and deleting are always allowed, so someone who moves down a
--      plan can still tidy up. Nothing is ever deleted automatically.

begin;

-- ── 1. The table ──
create table if not exists public.saved_scripts (
  id           uuid primary key default gen_random_uuid(),
  parent_id    uuid not null references auth.users (id) on delete cascade,
  title        text not null check (btrim(title) <> '' and char_length(title) <= 40),
  body         text not null check (btrim(body) <> '' and char_length(body) <= 320),
  character_id uuid references public.characters (id) on delete set null, -- usually sent by
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists saved_scripts_parent_idx
  on public.saved_scripts (parent_id, created_at);

-- ── 2. Who can do what ──
alter table public.saved_scripts enable row level security;

drop policy if exists "Read own scripts" on public.saved_scripts;
create policy "Read own scripts"
  on public.saved_scripts for select to authenticated
  using (parent_id = auth.uid());

drop policy if exists "Add own scripts" on public.saved_scripts;
create policy "Add own scripts"
  on public.saved_scripts for insert to authenticated
  with check (parent_id = auth.uid());

drop policy if exists "Edit own scripts" on public.saved_scripts;
create policy "Edit own scripts"
  on public.saved_scripts for update to authenticated
  using      (parent_id = auth.uid())
  with check (parent_id = auth.uid());

drop policy if exists "Delete own scripts" on public.saved_scripts;
create policy "Delete own scripts"
  on public.saved_scripts for delete to authenticated
  using (parent_id = auth.uid());

-- Logged-in users only, and only the columns the app fills in.
revoke all on public.saved_scripts from anon, authenticated;
grant select, delete on public.saved_scripts to authenticated;
grant insert (parent_id, title, body, character_id) on public.saved_scripts to authenticated;
grant update (title, body, character_id) on public.saved_scripts to authenticated;

-- ── 3. The plan limit (only when adding) ──
create or replace function public.enforce_saved_script_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan text;
begin
  -- Lock the profile row so two inserts at once cannot both slip through.
  perform 1 from public.profiles where id = new.parent_id for update;
  v_plan := public.effective_plan(new.parent_id);

  if v_plan = 'premium' then
    return new;
  end if;

  if v_plan not in ('standard', 'trial') then
    raise exception 'Saved scripts come with Standard.';
  end if;

  if (select count(*) from public.saved_scripts where parent_id = new.parent_id) >= 10 then
    raise exception 'Standard holds 10 saved scripts. Upgrade to Premium for unlimited.';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_saved_script_limit() from public, anon, authenticated;

drop trigger if exists saved_scripts_limit on public.saved_scripts;
create trigger saved_scripts_limit
  before insert on public.saved_scripts
  for each row execute function public.enforce_saved_script_limit();

-- ── 4. Keep "last edited" up to date ──
create or replace function public.touch_saved_script()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

revoke all on function public.touch_saved_script() from public, anon, authenticated;

drop trigger if exists saved_scripts_touch on public.saved_scripts;
create trigger saved_scripts_touch
  before update on public.saved_scripts
  for each row execute function public.touch_saved_script();

commit;

-- ── Check: this should list exactly four rules ──
--   DELETE  Delete own scripts
--   INSERT  Add own scripts
--   SELECT  Read own scripts
--   UPDATE  Edit own scripts
select cmd, policyname, roles
from pg_policies
where schemaname = 'public' and tablename = 'saved_scripts'
order by cmd;
