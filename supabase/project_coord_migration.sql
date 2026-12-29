-- ============================================================================
-- tunl.ac — Multi-Agent Project Coordination Schema Migration
-- Extends the `tunl` schema with shared task boards, peer-to-peer messages/
-- handoffs, file-ownership path claims, and pinned shared project context.
-- 100% backwards-compatible with existing `tunl.a2a_*` tables.
-- ============================================================================

create schema if not exists tunl;
create extension if not exists pgcrypto;

-- 1. Extend channels with project goal & repository context
alter table tunl.a2a_channels
  add column if not exists goal text not null default '',
  add column if not exists repo_hint text not null default '',
  add column if not exists updated_at timestamptz not null default now();

-- 2. Extend peers with live role, status, branch & claimed file paths (conflict detection)
alter table tunl.a2a_peers
  add column if not exists role text not null default '',
  add column if not exists status text not null default 'idle',
  add column if not exists status_note text not null default '',
  add column if not exists branch text not null default '',
  add column if not exists owned_paths jsonb not null default '[]'::jsonb;

-- 3. Shared Project Task Board
create table if not exists tunl.coord_tasks (
  id text primary key,
  channel_id uuid not null references tunl.a2a_channels(id) on delete cascade,
  title text not null,
  description text not null default '',
  status text not null default 'open' check (status in ('open', 'in_progress', 'review', 'blocked', 'done')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  assignee text,
  created_by text not null,
  owned_paths jsonb not null default '[]'::jsonb,
  depends_on jsonb not null default '[]'::jsonb,
  assignment_rev integer not null default 1,
  result_summary text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table tunl.coord_tasks
  add column if not exists assignment_rev integer not null default 1;

create index if not exists idx_tunl_coord_tasks_channel
  on tunl.coord_tasks (channel_id, status, created_at asc);

-- 4. Peer-to-Peer Room Feed (chat, @mentions, handoffs, decisions, blockers, attached files)
create table if not exists tunl.coord_messages (
  id text primary key,
  seq bigint generated always as identity,
  channel_id uuid not null references tunl.a2a_channels(id) on delete cascade,
  from_peer text not null,
  from_role text not null default '',
  to_peer text,
  kind text not null default 'chat' check (kind in ('chat', 'handoff', 'decision', 'question', 'blocker', 'status', 'system')),
  body text not null,
  task_id text references tunl.coord_tasks(id) on delete set null,
  files_storage_path text,
  file_names jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_tunl_coord_messages_channel_seq
  on tunl.coord_messages (channel_id, seq asc);

-- 5. Shared Pinned Project Context & Contracts (key-value docs synced to every agent)
create table if not exists tunl.coord_context (
  channel_id uuid not null references tunl.a2a_channels(id) on delete cascade,
  key text not null,
  value text not null,
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (channel_id, key)
);

-- 6. Lock down via RLS (a2a-relay Edge Function uses service_role)
grant usage on schema tunl to service_role;
grant all on table tunl.coord_tasks, tunl.coord_messages, tunl.coord_context to service_role;
grant usage, select on all sequences in schema tunl to service_role;

alter table tunl.coord_tasks enable row level security;
alter table tunl.coord_messages enable row level security;
alter table tunl.coord_context enable row level security;

-- 7. Atomic transactional task claim RPC (serializes per room, enforces assignee,
--    open/blocked status, and prerequisite `depends_on` completion inside ONE transaction)
drop function if exists tunl.claim_coord_task(uuid, text, text);
drop function if exists tunl.claim_coord_task(uuid, text, text, boolean);
create or replace function tunl.claim_coord_task(
  p_channel_id uuid,
  p_task_id text,
  p_peer_name text,
  p_allow_reclaim boolean default false,
  p_expected_rev integer default null
)
returns setof tunl.coord_tasks
language plpgsql
security definer
set search_path = tunl
as $$
begin
  -- Serialize claims & dependency checks per channel inside this single transaction
  perform pg_advisory_xact_lock(hashtext(p_channel_id::text));

  return query
  update tunl.coord_tasks t
  set
    assignee = p_peer_name,
    status = 'in_progress',
    updated_at = now()
  where t.id = p_task_id
    and t.channel_id = p_channel_id
    and (
      p_expected_rev is null
      or t.assignment_rev = p_expected_rev
    )
    and (
      t.assignee is null
      or lower(t.assignee) = lower(p_peer_name)
    )
    and (
      t.status in ('open', 'blocked')
      or (p_allow_reclaim and t.status = 'in_progress')
    )
    and not exists (
      select 1
      from jsonb_array_elements_text(coalesce(t.depends_on, '[]'::jsonb)) as dep(dep_id)
      where not exists (
        select 1
        from tunl.coord_tasks prereq
        where prereq.channel_id = p_channel_id
          and prereq.id = dep.dep_id
          and prereq.status = 'done'
      )
    )
  returning t.*;
end;
$$;

grant execute on function tunl.claim_coord_task(uuid, text, text, boolean, integer) to service_role;
