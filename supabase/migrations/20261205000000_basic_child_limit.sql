-- Basic plan includes one child profile. Existing extra profiles are kept;
-- this only stops a Basic account from ADDING another one.
create or replace function public.enforce_basic_child_limit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_plan text;
begin
  -- Lock the profile row so two inserts at once cannot both slip through.
  select plan into v_plan from public.profiles where id = new.parent_id for update;
  if v_plan = 'basic' and exists (select 1 from public.children where parent_id = new.parent_id) then
    raise exception 'Basic includes one child profile. Upgrade to Standard to add more.';
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_basic_child_limit() from public, anon, authenticated;

drop trigger if exists children_basic_limit on public.children;
create trigger children_basic_limit
  before insert on public.children
  for each row execute function public.enforce_basic_child_limit();
