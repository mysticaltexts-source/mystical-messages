-- ============================================================
--  CUSTOM CHARACTERS — Premium accounts can build their own
-- ============================================================
-- NOT auto-applied. Run it by hand in Supabase → SQL Editor on the SOURCE
-- project. Safe to re-run. It is all-or-nothing: if any step fails, nothing
-- is changed.
--
-- Why: the old INSERT policy only checked "auth.uid() = parent_id", and
-- logged-in users could write every column. So any account could add a
-- character with any sender number and any plan level.
--
-- What this does:
--   1. effective_plan(): the same answer as getEffectivePlan in src/App.jsx.
--   2. Only Premium accounts can add or edit characters, and only their own.
--   3. The browser can only write a few columns, and can never delete.
--   4. A trigger fills in the protected columns and allows 5 active
--      characters per account.
--
-- Santa, Tooth Fairy, Easter Bunny and the Network row (parent_id is null)
-- are not changed.

begin;

-- ── 1. The plan an account really has right now ──
-- A paid plan wins, else an active trial's level, else free. A logged-in user
-- asking about someone else's id always gets 'free', so it reveals nothing.
create or replace function public.effective_plan(p_user uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select case
      when coalesce(nullif(plan::text, ''), 'free') <> 'free' then plan::text
      when trial_ends_at > now() then coalesce(nullif(trial_plan::text, ''), 'standard')
      else 'free'
    end
    from public.profiles
    where id = p_user and (auth.uid() is null or auth.uid() = p_user)
  ), 'free');
$$;

revoke all on function public.effective_plan(uuid) from public, anon, authenticated;
-- The policies below run as the logged-in user, so that role must be able to call it.
grant execute on function public.effective_plan(uuid) to authenticated, service_role;

-- ── 2. Make room for custom rows ──
-- Custom rows have no sender number of their own (the send functions use the
-- Network number), and they all share the slug 'custom'.
alter table public.characters alter column twilio_number drop not null;

-- If slug was unique across the whole table, a second custom character would be
-- refused. Keep slugs unique for the built-in characters only.
do $$
declare
  r record;
begin
  for r in
    select i.indexrelid::regclass as index_name, c.conname
    from pg_index i
    left join pg_constraint c on c.conindid = i.indexrelid and c.contype = 'u'
    where i.indrelid = 'public.characters'::regclass
      and i.indisunique and not i.indisprimary and i.indpred is null
      and (select array_agg(a.attname::text order by a.attname) from pg_attribute a
           where a.attrelid = i.indrelid and a.attnum = any (i.indkey::int2[]))
          in (array['slug'], array['parent_id', 'slug'])
  loop
    if r.conname is not null then
      execute format('alter table public.characters drop constraint %I', r.conname);
    else
      execute format('drop index %s', r.index_name);
    end if;
  end loop;
end $$;

create unique index if not exists characters_global_slug_key
  on public.characters (slug) where parent_id is null;

create index if not exists characters_parent_idx
  on public.characters (parent_id) where parent_id is not null;

-- ── 3. Who can do what ──
alter table public.characters enable row level security;

-- Remove every existing write policy, whatever it is called. (Two policies are
-- combined with OR, so one forgotten old policy would undo the new rule.)
do $$
declare
  r record;
begin
  for r in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'characters'
      and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL')
  loop
    execute format('drop policy %I on public.characters', r.policyname);
  end loop;
end $$;

create policy "Premium can create own characters"
  on public.characters for insert to authenticated
  with check (parent_id = auth.uid() and public.effective_plan(auth.uid()) = 'premium');

create policy "Premium can update own characters"
  on public.characters for update to authenticated
  using      (parent_id = auth.uid() and public.effective_plan(auth.uid()) = 'premium')
  with check (parent_id = auth.uid() and public.effective_plan(auth.uid()) = 'premium');

-- Reading: the built-in characters plus your own, archived ones included (so
-- past messages keep their name, and archiving is allowed to save).
drop policy if exists "Read built-in and own characters" on public.characters;
create policy "Read built-in and own characters"
  on public.characters for select to authenticated
  using (parent_id is null or parent_id = auth.uid());

-- "Restrictive" = must ALSO pass, on top of any other read policy. Guarantees
-- nobody can read another family's characters.
drop policy if exists "Never read other accounts characters" on public.characters;
create policy "Never read other accounts characters"
  on public.characters as restrictive for select to anon, authenticated
  using (parent_id is null or parent_id = auth.uid());

-- Column limits, like the profiles lock. No delete: people archive instead.
revoke insert, update, delete on public.characters from anon, authenticated;
grant insert (parent_id, name, emoji) on public.characters to authenticated;
grant update (name, emoji, is_active) on public.characters to authenticated;

-- ── 4. Protected columns + the limit of 5 ──
create or replace function public.enforce_custom_character()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  -- One picture character, plus an optional style or skin-tone mark.
  c_pic constant text := '[\u00A9\u00AE\u203C\u2049\u2122\u2139\u2190-\u2BFF\u3030\u303D\u3297\u3299\U0001F000-\U0001FAFF][\uFE0F\U0001F3FB-\U0001F3FF]?';
begin
  if tg_op = 'UPDATE' and new.parent_id is distinct from old.parent_id then
    raise exception 'A character cannot be moved to another account.';
  end if;

  -- Built-in characters are left alone.
  if new.parent_id is null then
    return new;
  end if;

  new.required_plan := 'premium';
  new.twilio_number := null;      -- the send functions use the Network number
  new.slug          := 'custom';  -- never santa, tooth_fairy or easter_bunny

  new.name := rtrim(left(btrim(regexp_replace(coalesce(new.name, ''), '\s+', ' ', 'g')), 30));
  if new.name = '' then
    raise exception 'Please give your character a name.';
  end if;

  -- Keep the first emoji only: a flag pair, or a picture with any joined
  -- pictures. Anything else becomes the default.
  new.emoji := coalesce(
    substring(btrim(new.emoji) from
      '^([\U0001F1E6-\U0001F1FF]{2}|' || c_pic || '(?:\u200D' || c_pic || ')*)'),
    '✨');

  if tg_op = 'INSERT' then
    new.is_active := true;
  end if;

  if new.is_active and (tg_op = 'INSERT' or old.is_active is not true) then
    -- Lock the profile row so two inserts at once cannot both slip through.
    perform 1 from public.profiles where id = new.parent_id for update;
    if (select count(*) from public.characters
        where parent_id = new.parent_id and is_active and id <> new.id) >= 5 then
      raise exception 'You can have up to 5 characters. Archive one to make room for another.';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_custom_character() from public, anon, authenticated;

drop trigger if exists characters_custom_rules on public.characters;
create trigger characters_custom_rules
  before insert or update on public.characters
  for each row execute function public.enforce_custom_character();

commit;

-- ── Check: this should list exactly these write rules, both for Premium ──
--   INSERT  Premium can create own characters
--   UPDATE  Premium can update own characters
-- plus the read (SELECT) rules.
select cmd, policyname, permissive, roles
from pg_policies
where schemaname = 'public' and tablename = 'characters'
order by cmd, policyname;
