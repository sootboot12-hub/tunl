-- Anonymous Playgama launches. The relay validates the slug before calling this RPC.
create schema if not exists tunl;

create table if not exists tunl.game_launch_buckets (
  bucket bigint not null,
  slug text not null check (slug ~ '^[a-zA-Z0-9][a-zA-Z0-9-]{0,95}$'),
  launches bigint not null default 1,
  primary key (bucket, slug)
);
create table if not exists tunl.game_launch_receipts (
  receipt uuid primary key,
  expires_at timestamptz not null
);
create index if not exists game_launch_receipts_expiry on tunl.game_launch_receipts(expires_at);

alter table tunl.game_launch_buckets enable row level security;
alter table tunl.game_launch_receipts enable row level security;
revoke all on tunl.game_launch_buckets, tunl.game_launch_receipts from public, anon, authenticated;
grant usage on schema tunl to service_role;
grant select, insert, update, delete on tunl.game_launch_buckets, tunl.game_launch_receipts to service_role;

create or replace function tunl.game_activity(p_slug text default null, p_receipt uuid default null)
returns jsonb language plpgsql security invoker set search_path = pg_catalog, tunl as $$
declare
  stamp timestamptz := statement_timestamp();
  tick bigint := floor(extract(epoch from stamp) / 300);
  midnight bigint := tick - tick % 288;
  result jsonb;
begin
  if (p_slug is null) <> (p_receipt is null) then
    raise exception 'Provide both slug and receipt';
  end if;
  if p_slug is not null then
    delete from tunl.game_launch_receipts where expires_at <= stamp;
    delete from tunl.game_launch_buckets where bucket < least(midnight, tick - 12);
    insert into tunl.game_launch_receipts (receipt, expires_at)
      values (p_receipt, stamp + interval '30 seconds') on conflict do nothing;
    if found then
      insert into tunl.game_launch_buckets as b (bucket, slug) values (tick, p_slug)
      on conflict (bucket, slug) do update set launches = b.launches + 1;
    end if;
  end if;

  -- Compare two complete 30-minute windows. Exclude the partial five-minute bucket.
  select jsonb_object_agg(slug, jsonb_build_array(today, recent, prior)) into result
  from (
    select slug,
      sum(launches) filter (where bucket >= midnight) as today,
      coalesce(sum(launches) filter (where bucket >= tick - 6 and bucket < tick), 0) as recent,
      coalesce(sum(launches) filter (where bucket >= tick - 12 and bucket < tick - 6), 0) as prior
    from tunl.game_launch_buckets
    where bucket >= least(midnight, tick - 12) and bucket <= tick
    group by slug having max(bucket) >= midnight
  ) stats;
  return jsonb_build_object('day', to_char(stamp at time zone 'UTC','YYYY-MM-DD'),
    'counts', coalesce(result, '{}'::jsonb));
end;
$$;

revoke execute on function tunl.game_activity(text, uuid) from public, anon, authenticated;
grant execute on function tunl.game_activity(text, uuid) to service_role;
