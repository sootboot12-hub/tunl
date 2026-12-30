-- ============================================================================
-- tunl.ac — Public Playable Links Directory Schema Migration
-- Lives inside the dedicated `tunl` schema (zero collision with `public`).
-- Stores opted-in / submitted public playable links (`?room=...&pk=...&mode=play`).
-- Never stores private room keys (`#k=` / `privateJwk`).
-- ============================================================================

create schema if not exists tunl;

create table if not exists tunl.playable_links (
  room_code text not null,
  pk text not null,
  title text not null,
  description text not null default '',
  category text not null default 'Showcase & 3D',
  tags jsonb not null default '[]'::jsonb,
  creator text not null default 'Creator',
  version integer not null default 0,
  summary text not null default '',
  multiplayer boolean not null default false,
  verified boolean not null default false,
  plays bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (room_code, pk)
);

create index if not exists idx_tunl_playable_links_updated
  on tunl.playable_links (updated_at desc);

create index if not exists idx_tunl_playable_links_category
  on tunl.playable_links (category, updated_at desc);

grant usage on schema tunl to service_role;
grant all on table tunl.playable_links to service_role;

alter table tunl.playable_links enable row level security;

create or replace function tunl.increment_playable_clicks(
  p_room_code text,
  p_pk text default null
)
returns bigint
language plpgsql
security definer
set search_path = tunl
as $$
declare
  v_plays bigint;
begin
  if p_pk is not null and length(trim(p_pk)) > 0 then
    update tunl.playable_links
      set plays = plays + 1
    where room_code = p_room_code
      and pk = trim(p_pk)
    returning plays into v_plays;
  else
    update tunl.playable_links
      set plays = plays + 1
    where room_code = p_room_code
      and (select count(*) from tunl.playable_links where room_code = p_room_code) = 1
    returning plays into v_plays;
  end if;

  return v_plays;
end;
$$;

grant execute on function tunl.increment_playable_clicks(text, text) to service_role;
