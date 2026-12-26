-- ============================================================================
-- tunl.ac — Multiplayer Per-Game Metering, Isolation & Dynamic Relay Gate
-- Lives cleanly inside the `tunl` schema (zero collision with `public`).
-- ============================================================================

create schema if not exists tunl;

-- 1. Registered / Auto-discovered Distributed Games
create table if not exists tunl.mp_games (
  game_id text primary key,
  origin text not null default '',
  engine text not null default 'web',
  plan text not null default 'free' check (plan in ('free', 'pro')),
  max_ccu integer not null default 20 check (max_ccu >= 1),
  total_joins bigint not null default 0,
  last_seen timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index if not exists idx_tunl_mp_games_last_seen
  on tunl.mp_games (last_seen desc);

-- 2. Active Player Sessions (ephemeral 90s heartbeat window for live CCU)
create table if not exists tunl.mp_sessions (
  game_id text not null references tunl.mp_games(game_id) on delete cascade,
  room_code text not null,
  player_id text not null,
  engine text not null default 'web',
  last_seen timestamptz not null default now(),
  primary key (game_id, room_code, player_id)
);

create index if not exists idx_tunl_mp_sessions_recent
  on tunl.mp_sessions (game_id, last_seen desc);
create index if not exists idx_tunl_mp_sessions_last_seen
  on tunl.mp_sessions (last_seen desc);

-- 3. Service-role grants & RLS
grant usage on schema tunl to service_role;
grant all on table tunl.mp_games, tunl.mp_sessions to service_role;

alter table tunl.mp_games enable row level security;
alter table tunl.mp_sessions enable row level security;

-- 4. Stale session cleanup helper
create or replace function tunl.cleanup_stale_mp_sessions()
returns integer
language plpgsql
security definer
set search_path = tunl
as $$
declare
  removed integer;
begin
  delete from tunl.mp_sessions where last_seen < now() - interval '5 minutes';
  get diagnostics removed = row_count;
  return removed;
end;
$$;
