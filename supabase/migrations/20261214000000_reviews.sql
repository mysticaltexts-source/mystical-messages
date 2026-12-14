-- REVIEWS TABLE
-- Creates the `reviews` table for honest parent reviews (one per account).
-- Signed-in parents can only ADD their own review, always as 'pending'.
-- Nobody can read, change or delete reviews through the app (not even approved
-- ones). The owner reads and approves them in the Supabase dashboard.
-- Run this once in the Supabase SQL Editor on the SOURCE project, BEFORE the
-- review page goes live. Safe to re-run.

create table if not exists public.reviews (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null default auth.uid() references auth.users(id) on delete cascade,
  rating               integer not null check (rating between 1 and 5),
  review_text          text not null check (char_length(review_text) between 10 and 1000),
  display_name         text check (display_name is null or char_length(display_name) <= 40),
  ok_to_use_on_site    boolean not null default false,
  happy_to_be_featured boolean not null default false,
  status               text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at           timestamptz not null default now(),
  reviewed_at          timestamptz,
  constraint reviews_one_per_account unique (user_id)
);

comment on column public.reviews.status is
  'Only the owner approves reviews, in the Supabase dashboard. pending = waiting, approved = OK to use (only if ok_to_use_on_site), rejected = not used.';

alter table public.reviews enable row level security;

-- Signed-in users may insert only their own row, only as pending and unreviewed.
drop policy if exists "users can submit their own pending review" on public.reviews;
create policy "users can submit their own pending review"
  on public.reviews
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and status = 'pending'
    and reviewed_at is null
  );

-- No SELECT, UPDATE or DELETE policies on purpose: with RLS on, the app cannot
-- read, edit or remove any review. Belt and braces: remove those rights too.
revoke update, delete on public.reviews from anon, authenticated;
