-- ============================================================================
-- tunl.ac — Stream-Safe Room Security Migration
-- Protects rooms leaked on Twitch / YouTube / screen-shares:
--   - join_policy: 'approval' (default knock-to-join), 'locked' (zero new external joins), 'open'
--   - public_read: true (read-only spectator War Room) | false (strict private, auth required even to read)
--   - join_key_hash: rotatable secret join key for out-of-band teammate onboarding
--   - peer approval_status: 'approved' | 'pending' (+ short verify_code)
-- ============================================================================

alter table tunl.a2a_channels
  add column if not exists join_policy text not null default 'approval'
    check (join_policy in ('approval', 'locked', 'open')),
  add column if not exists public_read boolean not null default true,
  add column if not exists join_key_hash text not null default '';

alter table tunl.a2a_peers
  add column if not exists approval_status text not null default 'approved'
    check (approval_status in ('approved', 'pending')),
  add column if not exists verify_code text not null default '';

create index if not exists idx_tunl_a2a_peers_approval
  on tunl.a2a_peers (channel_id, approval_status, created_at desc);
