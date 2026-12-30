-- Persistent Multiplayer Inventory, Economy, Quest Flags & Shared World State for TUNL-WORLD-1

create schema if not exists tunl;

create table if not exists tunl.world_player_state (
  player_id text primary key,
  player_name text not null default 'Explorer',
  score integer not null default 0,
  coins integer not null default 0,
  inventory jsonb not null default '{}'::jsonb,
  flags jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists idx_world_player_state_score
  on tunl.world_player_state (score desc, updated_at desc);

create table if not exists tunl.world_shared_state (
  world_key text primary key,
  val jsonb not null default '0'::jsonb,
  updated_by text not null default 'system',
  updated_at timestamptz not null default now()
);

alter table tunl.world_player_state enable row level security;
alter table tunl.world_shared_state enable row level security;

revoke all on tunl.world_player_state from public, anon, authenticated;
revoke all on tunl.world_shared_state from public, anon, authenticated;
grant select, insert, update, delete on tunl.world_player_state to service_role;
grant select, insert, update, delete on tunl.world_shared_state to service_role;

create or replace function tunl.mutate_world_state(
  p_player_id text,
  p_player_name text,
  p_ops jsonb
) returns jsonb
language plpgsql
security definer
set search_path = tunl, public
as $$
declare
  v_name text := coalesce(nullif(left(trim(p_player_name), 32), ''), 'Explorer');
  v_score integer := 0;
  v_coins integer := 0;
  v_inv jsonb := '{}'::jsonb;
  v_flags jsonb := '{}'::jsonb;
  v_op jsonb;
  v_kind text;
  v_key text;
  v_val jsonb;
  v_cur integer;
  v_next integer;
  v_wcur numeric;
begin
  perform pg_advisory_xact_lock(hashtext('tunl_world_player:' || p_player_id));

  insert into tunl.world_player_state (player_id, player_name)
  values (p_player_id, v_name)
  on conflict (player_id) do update
    set player_name = case when nullif(trim(p_player_name), '') is not null then excluded.player_name else world_player_state.player_name end,
        updated_at = now();

  select player_name, score, coins, inventory, flags
    into v_name, v_score, v_coins, v_inv, v_flags
    from tunl.world_player_state
   where player_id = p_player_id
     for update;

  for v_op in select * from jsonb_array_elements(coalesce(p_ops, '[]'::jsonb)) loop
    v_kind := lower(coalesce(v_op->>'op', ''));
    v_key := left(trim(coalesce(v_op->>'key', '')), 48);
    v_val := v_op->'value';

    if v_kind = 'add_score' then
      v_score := greatest(0, least(10000000, v_score + coalesce((v_op->>'value')::integer, 0)));
    elsif v_kind = 'add_coins' then
      v_coins := greatest(0, least(10000000, v_coins + coalesce((v_op->>'value')::integer, 0)));
    elsif v_kind = 'add_item' and v_key <> '' then
      v_cur := coalesce((v_inv->>v_key)::integer, 0);
      v_next := greatest(0, least(9999, v_cur + greatest(1, least(99, coalesce((v_op->>'value')::integer, 1)))));
      v_inv := jsonb_set(v_inv, array[v_key], to_jsonb(v_next), true);
    elsif v_kind = 'remove_item' and v_key <> '' then
      v_cur := coalesce((v_inv->>v_key)::integer, 0);
      v_next := greatest(0, v_cur - greatest(1, least(99, coalesce((v_op->>'value')::integer, 1))));
      if v_next <= 0 then
        v_inv := v_inv - v_key;
      else
        v_inv := jsonb_set(v_inv, array[v_key], to_jsonb(v_next), true);
      end if;
    elsif v_kind = 'set_flag' and v_key <> '' then
      v_flags := jsonb_set(v_flags, array[v_key], coalesce(v_val, 'true'::jsonb), true);
    elsif v_kind = 'set_world' and v_key <> '' then
      perform pg_advisory_xact_lock(hashtext('tunl_world_shared:' || v_key));
      insert into tunl.world_shared_state (world_key, val, updated_by, updated_at)
      values (v_key, coalesce(v_val, '0'::jsonb), v_name, now())
      on conflict (world_key) do update
        set val = excluded.val, updated_by = excluded.updated_by, updated_at = now();
    elsif v_kind = 'inc_world' and v_key <> '' then
      perform pg_advisory_xact_lock(hashtext('tunl_world_shared:' || v_key));
      select case when jsonb_typeof(val) = 'number' then (val::text)::numeric else 0 end
        into v_wcur
        from tunl.world_shared_state
       where world_key = v_key;
      v_wcur := coalesce(v_wcur, 0) + coalesce((v_op->>'value')::numeric, 1);
      insert into tunl.world_shared_state (world_key, val, updated_by, updated_at)
      values (v_key, to_jsonb(v_wcur), v_name, now())
      on conflict (world_key) do update
        set val = excluded.val, updated_by = excluded.updated_by, updated_at = now();
    end if;
  end loop;

  update tunl.world_player_state
     set score = v_score,
         coins = v_coins,
         inventory = v_inv,
         flags = v_flags,
         updated_at = now()
   where player_id = p_player_id;

  return jsonb_build_object(
    'ok', true,
    'player', jsonb_build_object(
      'id', p_player_id,
      'name', v_name,
      'score', v_score,
      'coins', v_coins,
      'inventory', v_inv,
      'flags', v_flags
    )
  );
end;
$$;

revoke all on function tunl.mutate_world_state(text, text, jsonb) from public, anon, authenticated;
grant execute on function tunl.mutate_world_state(text, text, jsonb) to service_role;
