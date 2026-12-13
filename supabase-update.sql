-- Run once in Supabase SQL Editor (only needed when you turn sync on).
-- Safe to run on top of the first supabase.sql.

alter table cards add column if not exists "imgQ" text;
alter table cards add column if not exists "imgA" text;
alter table cards add column if not exists state text default 'new';
alter table cards add column if not exists step int default 0;
alter table cards add column if not exists ease real default 2.5;
alter table cards add column if not exists reps int default 0;
alter table cards add column if not exists lapses int default 0;
alter table cards add column if not exists created bigint;

create table if not exists reviews (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  card uuid, t bigint, g int, s text, ivl int, deck text,
  synced_at timestamptz default clock_timestamp()
);
create index if not exists reviews_sync on reviews (user_id, synced_at);
alter table reviews enable row level security;
drop policy if exists "own reviews" on reviews;
create policy "own reviews" on reviews for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);
