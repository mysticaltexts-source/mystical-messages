-- ============================================================
--  PUBLIC REVIEWS — approved reviews for the landing page
-- ============================================================
-- NOT YET APPLIED. Run this once in the Supabase SQL Editor on the SOURCE
-- project (oedkofmpwmlpscsowqdo) BEFORE the landing page change goes live.
-- Safe to re-run.
--
-- What it does: lets the public landing page (public/landing.html) ask for
-- the newest 3 reviews that you approved AND that the parent said could be
-- shared on the website. It returns only rating, review text and display
-- name. The reviews table itself stays closed: no email, no user id, no
-- "happy to be featured" flag, nothing else leaves the database.
--
-- Nothing shows until you change a review's status to 'approved' in the
-- Table Editor AND the parent ticked "share on the website".
--
-- Undo: drop function public.get_public_reviews();

create or replace function public.get_public_reviews()
returns json
language sql
security definer
stable
set search_path = public
as $$
  select coalesce(json_agg(r), '[]'::json)
  from (
    select rating,
           review_text,
           nullif(btrim(display_name), '') as display_name
    from public.reviews
    where status = 'approved'
      and ok_to_use_on_site = true
    order by reviewed_at desc nulls last, created_at desc
    limit 3
  ) r;
$$;

revoke all on function public.get_public_reviews() from public;
grant execute on function public.get_public_reviews() to anon, authenticated;
