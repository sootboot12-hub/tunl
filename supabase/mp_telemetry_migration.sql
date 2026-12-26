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

-- 5. Single-roundtrip atomic connect RPC (replaces 4 sequential HTTP queries)
create or replace function tunl.mp_connect(
  p_game_id text,
  p_room_code text,
  p_player_id text,
  p_engine text default 'web',
  p_origin text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = tunl
as $$
declare
  v_max_ccu integer := 20;
  v_plan text := 'free';
  v_other_ccu integer := 0;
begin
  select g.max_ccu, g.plan
    into v_max_ccu, v_plan
  from tunl.mp_games g
  where g.game_id = p_game_id;

  if not found then
    v_max_ccu := 20;
    v_plan := 'free';
  end if;

  select count(*)::integer
    into v_other_ccu
  from tunl.mp_sessions s
  where s.game_id = p_game_id
    and s.player_id <> p_player_id
    and s.last_seen >= now() - interval '90 seconds';

  if v_other_ccu >= v_max_ccu then
    return jsonb_build_object(
      'allowed', false,
      'game_id', p_game_id,
      'active_ccu', v_other_ccu,
      'max_ccu', v_max_ccu,
      'plan', v_plan,
      'error', format('Game ''%s'' reached the %s limit (%s concurrent players). Upgrade plan at tunl.ac.', p_game_id, v_plan, v_max_ccu)
    );
  end if;

  insert into tunl.mp_games (game_id, origin, engine, plan, max_ccu, total_joins, last_seen)
  values (p_game_id, coalesce(p_origin, ''), coalesce(p_engine, 'web'), 'free', 20, 1, now())
  on conflict (game_id) do update
  set origin = case when excluded.origin <> '' then excluded.origin else tunl.mp_games.origin end,
      engine = excluded.engine,
      total_joins = tunl.mp_games.total_joins + 1,
      last_seen = now()
  returning max_ccu, plan into v_max_ccu, v_plan;

  insert into tunl.mp_sessions (game_id, room_code, player_id, engine, last_seen)
  values (p_game_id, p_room_code, p_player_id, coalesce(p_engine, 'web'), now())
  on conflict (game_id, room_code, player_id) do update
  set engine = excluded.engine,
      last_seen = now();

  if random() < 0.05 then
    delete from tunl.mp_sessions where last_seen < now() - interval '5 minutes';
  end if;

  return jsonb_build_object(
    'allowed', true,
    'game_id', p_game_id,
    'room_code', p_room_code,
    'active_ccu', v_other_ccu + 1,
    'max_ccu', v_max_ccu,
    'plan', v_plan
  );
end;
$$;

-- 6. Single-roundtrip heartbeat RPC
create or replace function tunl.mp_heartbeat(
  p_game_id text,
  p_room_code text,
  p_player_id text,
  p_engine text default 'web'
)
returns boolean
language plpgsql
security definer
set search_path = tunl
as $$
begin
  insert into tunl.mp_games (game_id, engine, last_seen)
  values (p_game_id, coalesce(p_engine, 'web'), now())
  on conflict (game_id) do update
  set last_seen = now();

  insert into tunl.mp_sessions (game_id, room_code, player_id, engine, last_seen)
  values (p_game_id, p_room_code, p_player_id, coalesce(p_engine, 'web'), now())
  on conflict (game_id, room_code, player_id) do update
  set engine = excluded.engine,
      last_seen = now();

  return true;
end;
$$;

grant execute on function tunl.cleanup_stale_mp_sessions() to service_role;
grant execute on function tunl.mp_connect(text, text, text, text, text) to service_role;
grant execute on function tunl.mp_heartbeat(text, text, text, text) to service_role;
