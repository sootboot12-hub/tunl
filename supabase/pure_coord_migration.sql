-- ============================================================================
-- tunl.ac — Pure Coordination Layer Migration (Zero File Storage)
-- Replaces server-hosted file uploads with lightweight artifact pointers
-- (`refs[]`: path, location/URL/git-lfs ref, optional sha256 & size_bytes).
-- ============================================================================

alter table tunl.coord_messages
  add column if not exists refs jsonb not null default '[]'::jsonb;
