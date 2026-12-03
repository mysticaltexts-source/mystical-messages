-- ============================================================
--  SINGLE MESSAGE CREDITS — the $0.99 one-time message
-- ============================================================
-- ALREADY APPLIED to the live project (oedkofmpwmlpscsowqdo) on 2026-12-02
-- via the Supabase connector. This file keeps the repo in step with the
-- database. Safe to re-run.
--
-- Why: paying $0.99 used to set the account's plan to "trial", which ranks
-- below Basic, so every character stayed locked. A one-time payment is now a
-- message credit instead: the plan is left alone, the credit is used on the
-- next send (Santa, Tooth Fairy or Easter Bunny), and it is given back if the
-- text fails to send.
--
-- The three functions can only be called by the Edge Functions (service role),
-- never from the browser. The new column is also not editable from the browser.
--
-- Undo: drop the three functions, the single_message_purchases table and the
-- profiles.single_message_credits column.

alter table public.profiles
  add column if not exists single_message_credits integer not null default 0
  check (single_message_credits >= 0);

create table if not exists public.single_message_purchases (
  stripe_session_id text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.single_message_purchases enable row level security;
revoke all on public.single_message_purchases from anon, authenticated;

create or replace function public.add_single_message_credit(p_user uuid, p_session text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  insert into public.single_message_purchases (stripe_session_id, user_id)
  values (p_session, p_user) on conflict do nothing;
  if not found then return false; end if;
  update public.profiles set single_message_credits = single_message_credits + 1 where id = p_user;
  return true;
end $$;

create or replace function public.use_single_message_credit(p_user uuid)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update public.profiles set single_message_credits = single_message_credits - 1
  where id = p_user and single_message_credits > 0;
  return found;
end $$;

create or replace function public.refund_single_message_credit(p_user uuid)
returns void language sql security definer set search_path = public as $$
  update public.profiles set single_message_credits = single_message_credits + 1 where id = p_user;
$$;

revoke all on function public.add_single_message_credit(uuid, text) from public, anon, authenticated;
revoke all on function public.use_single_message_credit(uuid) from public, anon, authenticated;
revoke all on function public.refund_single_message_credit(uuid) from public, anon, authenticated;
grant execute on function public.add_single_message_credit(uuid, text) to service_role;
grant execute on function public.use_single_message_credit(uuid) to service_role;
grant execute on function public.refund_single_message_credit(uuid) to service_role;
