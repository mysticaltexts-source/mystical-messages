-- ALREADY APPLIED to the live project on 2026-12-07.
create table if not exists public.invite_redemptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  code text not null,
  redeemed_at timestamptz not null default now()
);
alter table public.invite_redemptions enable row level security;
revoke all on public.invite_redemptions from anon, authenticated;

create or replace function public.redeem_invite_code(p_code text, p_user_id uuid)
 returns text
 language plpgsql
 security definer
 set search_path = public
as $function$
declare
  v_invite invite_codes%rowtype;
begin
  if auth.uid() is distinct from p_user_id then return 'invalid'; end if;

  select * into v_invite from invite_codes where code = p_code for update;
  if not found then return 'invalid'; end if;
  if v_invite.expires_at is not null and v_invite.expires_at < now() then return 'expired'; end if;
  if v_invite.max_uses is not null and v_invite.uses >= v_invite.max_uses then return 'exhausted'; end if;

  insert into invite_redemptions (user_id, code) values (p_user_id, v_invite.code)
    on conflict (user_id) do nothing;
  if not found then return 'exhausted'; end if;

  update invite_codes set uses = uses + 1 where code = v_invite.code;
  update profiles
    set trial_plan = v_invite.plan,
        trial_ends_at = now() + make_interval(days => coalesce(v_invite.trial_days, 60))
    where id = p_user_id;
  return v_invite.plan;
end;
$function$;
