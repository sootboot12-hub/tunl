-- ============================================================================
-- tunl.ac — Shared Infinite 3D Cube Map (`tunl.world_plots`) Migration
-- Lives inside the dedicated `tunl` schema (zero collision with `public`).
-- Each `(gx, gz)` cube plot (32x32x32m) is cryptographically owned by `pk`.
-- ============================================================================

create schema if not exists tunl;

create table if not exists tunl.world_plots (
  gx integer not null,
  gz integer not null,
  pk text not null,
  title text not null default '',
  description text not null default '',
  creator text not null default 'Builder',
  accent_color text not null default '#38bdf8',
  approx_height double precision not null default 3.0,
  portal_url text not null default '',
  version integer not null default 0,
  scene jsonb not null default '{"groundColor":"#11131b","accentColor":"#38bdf8","objects":[]}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (gx, gz)
);

create index if not exists idx_tunl_world_plots_pk on tunl.world_plots (pk);
create index if not exists idx_tunl_world_plots_updated on tunl.world_plots (updated_at desc);

grant usage on schema tunl to service_role;
grant all on table tunl.world_plots to service_role;

alter table tunl.world_plots enable row level security;
