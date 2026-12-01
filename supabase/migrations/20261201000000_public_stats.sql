-- ============================================================
--  PUBLIC STATS — two numbers for the landing page
-- ============================================================
-- NOT YET APPLIED. Run by hand in Supabase -> SQL Editor on the live
-- project (oedkofmpwmlpscsowqdo) once you've decided what should count
-- (see the note on test accounts below).
--
-- What it does: lets the public landing page (public/landing.html) ask for
-- two totals — registered parents and sent messages — without opening up
-- the profiles or messages tables. It returns only these two numbers.
--
-- NOTE: this counts EVERY profile and every message with status 'sent',
-- including your own and test accounts. If you want to leave some out,
-- add a filter to the two selects below.
--
-- Undo: drop function public.get_public_stats();

create or replace function public.get_public_stats()
returns json
language sql
security definer
stable
set search_path = public
as $$
  select json_build_object(
    'parents',       (select count(*) from public.profiles),
    'messages_sent', (select count(*) from public.messages where status = 'sent')
  );
$$;

revoke all on function public.get_public_stats() from public;
grant execute on function public.get_public_stats() to anon, authenticated;
