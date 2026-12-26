-- ============================================================================
-- tunl.ac — Pure Agent-to-Agent (A2A) Comms Schema Migration
-- Lives inside the dedicated `tunl` schema (zero collision with `public`).
-- Domain-agnostic transport: channels, paired peers, and push/reply envelopes.
-- ============================================================================

create schema if not exists tunl;
create extension if not exists pgcrypto;

-- 1. A2A Channels (QR / short-code pairing endpoints)
create table if not exists tunl.a2a_channels (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null,
  mode text not null default 'direct' check (mode in ('direct', 'broadcast')),
  owner_user_id uuid references auth.users(id) on delete set null,
  host_secret_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '7 days')
);

create index if not exists idx_tunl_a2a_channels_code on tunl.a2a_channels (code);
create index if not exists idx_tunl_a2a_channels_owner on tunl.a2a_channels (owner_user_id);

-- 2. Paired Peer Agents connected to a Channel
create table if not exists tunl.a2a_peers (
  id text primary key,
  channel_id uuid not null references tunl.a2a_channels(id) on delete cascade,
  name text not null,
  agent_kind text not null default 'cli-agent',
  peer_token_hash text not null unique,
  last_seen timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists idx_tunl_a2a_peers_channel on tunl.a2a_peers (channel_id, last_seen desc);

-- 3. Bidirectional Prompt + File Envelopes (`push` from remote -> peer, `reply` from peer -> remote)
create table if not exists tunl.a2a_envelopes (
  id text primary key,
  channel_id uuid not null references tunl.a2a_channels(id) on delete cascade,
  direction text not null check (direction in ('push', 'reply')),
  parent_id text references tunl.a2a_envelopes(id) on delete set null,
  from_name text not null,
  to_peer text,
  prompt text not null,
  constraints jsonb not null default '{}'::jsonb,
  files_storage_path text,
  status text not null default 'queued' check (status in ('queued', 'delivered', 'replied', 'acked', 'rejected')),
  ack_note text,
  content_sha256 text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_tunl_a2a_envelopes_channel
  on tunl.a2a_envelopes (channel_id, direction, created_at desc);
create index if not exists idx_tunl_a2a_envelopes_parent
  on tunl.a2a_envelopes (parent_id);

-- 3b. Per-peer delivery ledger (enables 1-to-many broadcast fan-out on 1 QR code)
create table if not exists tunl.a2a_deliveries (
  envelope_id text not null references tunl.a2a_envelopes(id) on delete cascade,
  peer_id text not null references tunl.a2a_peers(id) on delete cascade,
  delivered_at timestamptz not null default now(),
  primary key (envelope_id, peer_id)
);

create index if not exists idx_tunl_a2a_deliveries_peer
  on tunl.a2a_deliveries (peer_id, delivered_at desc);

-- 4. Lock down tables via RLS (a2a-relay & postpay-push-job Edge Functions use service_role)
grant usage on schema tunl to service_role;
grant all on table tunl.a2a_channels, tunl.a2a_peers, tunl.a2a_envelopes, tunl.a2a_deliveries to service_role;
grant select on table tunl.a2a_channels to authenticated;

alter table tunl.a2a_channels enable row level security;
alter table tunl.a2a_peers enable row level security;
alter table tunl.a2a_envelopes enable row level security;
alter table tunl.a2a_deliveries enable row level security;

-- Authenticated tunl.ac users can list their own channels' non-secret metadata
drop policy if exists "tunl_a2a_channels_owner_select" on tunl.a2a_channels;
create policy "tunl_a2a_channels_owner_select"
  on tunl.a2a_channels for select to authenticated
  using (owner_user_id = auth.uid());

-- 5. Private Storage bucket for attached envelope files
insert into storage.buckets (id, name, public, file_size_limit)
values ('a2a-blobs', 'a2a-blobs', false, 10485760)
on conflict (id) do nothing;

-- 6. Enable Realtime on a2a_envelopes & a2a_peers for live wake-up
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'tunl' and tablename = 'a2a_envelopes'
    ) then
      alter publication supabase_realtime add table tunl.a2a_envelopes;
    end if;
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'tunl' and tablename = 'a2a_peers'
    ) then
      alter publication supabase_realtime add table tunl.a2a_peers;
    end if;
  end if;
end $$;

-- 7. Expiry cleanup helper
create or replace function tunl.cleanup_expired_a2a_channels()
returns integer
language plpgsql
security definer
set search_path = tunl
as $$
declare
  removed integer;
begin
  delete from tunl.a2a_channels where expires_at < now();
  get diagnostics removed = row_count;
  return removed;
end;
$$;
