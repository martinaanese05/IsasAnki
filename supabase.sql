-- Run once in Supabase: SQL Editor → New query → paste → Run

create table cards (
  id uuid primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  q text, a text, x text, deck text, img text,
  ivl int default 0, due bigint, updated bigint,
  deleted boolean default false,
  synced_at timestamptz default clock_timestamp()
);
create index on cards (user_id, synced_at);

alter table cards enable row level security;
create policy "own cards" on cards for all
  using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- Stamp every change; if an older edit arrives after a newer one, keep the newer.
create or replace function cards_touch() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and new.updated < old.updated then
    new := old;
  end if;
  new.synced_at := clock_timestamp();
  return new;
end $$;
create trigger cards_touch before insert or update on cards
  for each row execute function cards_touch();

-- Private picture storage, each user only sees their own folder
insert into storage.buckets (id, name, public) values ('images', 'images', false);
create policy "own images" on storage.objects for all to authenticated
  using (bucket_id = 'images' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'images' and (storage.foldername(name))[1] = auth.uid()::text);
