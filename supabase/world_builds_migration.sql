-- Independent contributions to one shared coordinate system. Only the relay writes.
-- Idempotent for both fresh installs and upgrades from the initial world_builds schema.
create schema if not exists tunl;

create sequence if not exists tunl.world_builds_change_seq;

create table if not exists tunl.world_builds (
  seq bigint not null default nextval('tunl.world_builds_change_seq'),
  pk text not null,
  builder text not null,
  build_id text not null,
  revision bigint not null check (revision > 0),
  op text collate "C" not null,
  content_hash text not null default '',
  at_x double precision not null default 0,
  at_z double precision not null default 0,
  prev_at_x double precision not null default 0,
  prev_at_z double precision not null default 0,
  removed boolean not null default false,
  title text not null default '',
  signed jsonb not null,
  unique (pk, builder, build_id)
);

-- Upgrade existing installations cleanly (convert generated-always seq to mutable change cursor + add columns).
do $$
declare
  seq_identity text;
  max_existing bigint;
begin
  select is_identity into seq_identity
  from information_schema.columns
  where table_schema = 'tunl'
    and table_name = 'world_builds'
    and column_name = 'seq';

  if seq_identity = 'YES' then
    execute 'alter table tunl.world_builds alter column seq drop identity if exists';
  end if;

  execute 'alter table tunl.world_builds alter column seq set default nextval(''tunl.world_builds_change_seq'')';
  execute 'alter table tunl.world_builds add column if not exists content_hash text not null default ''''';
  execute 'alter table tunl.world_builds add column if not exists at_x double precision not null default 0';
  execute 'alter table tunl.world_builds add column if not exists at_z double precision not null default 0';
  execute 'alter table tunl.world_builds add column if not exists prev_at_x double precision not null default 0';
  execute 'alter table tunl.world_builds add column if not exists prev_at_z double precision not null default 0';
  execute 'alter table tunl.world_builds add column if not exists removed boolean not null default false';
  execute 'alter table tunl.world_builds add column if not exists title text not null default ''''';

  select coalesce(max(seq), 0) into max_existing from tunl.world_builds;
  if max_existing > 0 then
    perform setval('tunl.world_builds_change_seq', max_existing, true);
  end if;
end $$;

create unique index if not exists idx_world_builds_seq on tunl.world_builds (seq);
create index if not exists idx_world_builds_at on tunl.world_builds (at_x, at_z);
create index if not exists idx_world_builds_prev_at on tunl.world_builds (prev_at_x, prev_at_z);

alter table tunl.world_builds enable row level security;
grant usage on schema tunl to service_role;
grant select, insert, update on tunl.world_builds to service_role;
grant usage, select on sequence tunl.world_builds_change_seq to service_role;

-- Drop old 6-argument boolean signature if upgrading.
drop function if exists tunl.save_world_build(text, text, text, bigint, text, jsonb);

create or replace function tunl.save_world_build(
  owner_pk text,
  author_name text,
  object_id text,
  rev bigint,
  operation_id text,
  payload_hash text,
  pos_x double precision,
  pos_z double precision,
  is_removed boolean,
  build_title text,
  packet jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  cur record;
  next_seq bigint;
begin
  -- Serialize world_builds writes so change_seq commits strictly in order
  -- and competing revisions on the same build never race.
  perform pg_advisory_xact_lock(hashtext('tunl.world_builds:write'));

  select seq, revision, op, content_hash, at_x, at_z, signed
    into cur
  from tunl.world_builds
  where pk = owner_pk and builder = author_name and build_id = object_id
  for update;

  if not found then
    if rev <> 1 then
      return jsonb_build_object(
        'ok', false,
        'code', 'initial_revision_required',
        'revision', 0,
        'error', 'Initial build must start at revision 1'
      );
    end if;
    if is_removed then
      return jsonb_build_object(
        'ok', false,
        'code', 'unknown_build',
        'revision', 0,
        'error', 'Unknown build'
      );
    end if;

    next_seq := nextval('tunl.world_builds_change_seq');
    insert into tunl.world_builds
      (seq, pk, builder, build_id, revision, op, content_hash, at_x, at_z, prev_at_x, prev_at_z, removed, title, signed)
    values
      (next_seq, owner_pk, author_name, object_id, rev, operation_id, payload_hash, pos_x, pos_z, pos_x, pos_z, is_removed, build_title, packet);

    return jsonb_build_object(
      'ok', true,
      'duplicate', false,
      'revision', rev,
      'seq', next_seq
    );
  end if;

  if rev = cur.revision and operation_id = cur.op then
    if (cur.content_hash <> '' and cur.content_hash = payload_hash)
       or (cur.content_hash = '' and cur.signed->>'body' = packet->>'body') then
      return jsonb_build_object(
        'ok', true,
        'duplicate', true,
        'revision', cur.revision,
        'seq', cur.seq
      );
    else
      return jsonb_build_object(
        'ok', false,
        'code', 'op_reuse_conflict',
        'revision', cur.revision,
        'error', 'Operation id reused with different content'
      );
    end if;
  end if;

  if rev = cur.revision + 1 then
    if operation_id = cur.op then
      return jsonb_build_object(
        'ok', false,
        'code', 'op_reuse_conflict',
        'revision', cur.revision,
        'error', 'Operation id already used'
      );
    end if;

    next_seq := nextval('tunl.world_builds_change_seq');
    update tunl.world_builds
       set seq = next_seq,
           revision = rev,
           op = operation_id,
           content_hash = payload_hash,
           prev_at_x = cur.at_x,
           prev_at_z = cur.at_z,
           at_x = pos_x,
           at_z = pos_z,
           removed = is_removed,
           title = build_title,
           signed = packet
     where pk = owner_pk and builder = author_name and build_id = object_id;

    return jsonb_build_object(
      'ok', true,
      'duplicate', false,
      'revision', rev,
      'seq', next_seq
    );
  end if;

  return jsonb_build_object(
    'ok', false,
    'code', 'revision_conflict',
    'revision', cur.revision,
    'error', 'Competing or stale revision'
  );
end;
$$;

revoke all on function tunl.save_world_build(text, text, text, bigint, text, text, double precision, double precision, boolean, text, jsonb) from public;
grant execute on function tunl.save_world_build(text, text, text, bigint, text, text, double precision, double precision, boolean, text, jsonb) to service_role;
