-- SB Stock Count: run in Supabase → SQL Editor → New query → Run.
-- Safe to run again (e.g. after an app update that needs new tables): nothing is deleted.

create table if not exists counts (
  id text primary key,            -- count name, e.g. "2026-12 Repair room"
  title text, file text,
  items jsonb,                    -- item list from the NetSuite worksheet
  updated_at timestamptz not null default now()
);
alter table counts add column if not exists closed_at timestamptz;  -- set when the count is ended
alter table counts add column if not exists closed_by text;

create table if not exists scans (
  id text primary key,            -- device id + sequence: makes retries idempotent
  count_id text not null,
  code text, sku text, q numeric not null,
  who text, zone text, t bigint,
  adj boolean default false, manual boolean default false,
  del boolean default false,      -- undo = soft delete, so it syncs
  dev text,
  updated_at timestamptz not null default now()
);
create index if not exists scans_count_updated on scans (count_id, updated_at);
alter table scans add column if not exists x jsonb;  -- how it was counted: {m: loose|carton|weight, n, per, g, ug, tare}

create table if not exists aliases (
  count_id text not null, code text not null, sku text not null,
  updated_at timestamptz not null default now(),
  primary key (count_id, code)
);

-- remembered per SKU, shared by all counts: pieces per master carton, grams per piece, bag/box grams
create table if not exists item_info (
  sku text primary key,
  per numeric, ug numeric, tare numeric,
  m text,                         -- last counting method used
  who text,
  updated_at timestamptz not null default now()
);

-- racks of a count: who has it and how far they are
create table if not exists racks (
  count_id text not null, rack text not null,
  who text, status text,          -- status: '' | counting | done
  updated_at timestamptz not null default now(),
  primary key (count_id, rack)
);

-- keep updated_at fresh on every change (used for incremental pulls)
create or replace function touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at := clock_timestamp(); return new; end $$;
drop trigger if exists t_counts on counts;   create trigger t_counts  before insert or update on counts  for each row execute function touch_updated_at();
drop trigger if exists t_scans on scans;     create trigger t_scans   before insert or update on scans   for each row execute function touch_updated_at();
drop trigger if exists t_aliases on aliases; create trigger t_aliases before insert or update on aliases for each row execute function touch_updated_at();
drop trigger if exists t_item_info on item_info; create trigger t_item_info before insert or update on item_info for each row execute function touch_updated_at();
drop trigger if exists t_racks on racks;     create trigger t_racks   before insert or update on racks   for each row execute function touch_updated_at();
create index if not exists item_info_updated on item_info (updated_at);

-- anyone with the app's key may read/write counts (no deletes)
alter table counts enable row level security;
alter table scans enable row level security;
alter table aliases enable row level security;
alter table item_info enable row level security;
alter table racks enable row level security;
do $$ declare t text; begin
  foreach t in array array['counts','scans','aliases','item_info','racks'] loop
    execute format('drop policy if exists team_read on %I', t);
    execute format('drop policy if exists team_insert on %I', t);
    execute format('drop policy if exists team_update on %I', t);
    execute format('create policy team_read on %I for select to anon using (true)', t);
    execute format('create policy team_insert on %I for insert to anon with check (true)', t);
    execute format('create policy team_update on %I for update to anon using (true) with check (true)', t);
  end loop;
end $$;

-- newer Supabase projects don't grant table access to the API roles automatically
grant usage on schema public to anon;
grant select, insert, update on public.counts, public.scans, public.aliases, public.item_info, public.racks to anon;
