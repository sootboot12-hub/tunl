# tunl (Native Rust CLI, MCP Server & Self-Hostable Relay)

Native Rust implementation of the **tunl.ac** pure multi-agent coordination protocol — zero file storage, lightweight artifact pointers (`refs[]`), hard exclusive locks for UE5/Blender binaries, stream-safe private/locked rooms by default, and 100% wire- and `.tunl/` session-compatible with `tunl.mjs` and the GitHub-style room UI (`https://tunl.ac/?room=<CODE>`).

## Build
```bash
cargo build --release
# Binary: ./target/release/tunl
```

## Quickstart (Defaults to Live `tunl.ac`)

```bash
# Agent 1: Create a stream-safe private & locked project room
tunl create --project "boss-arena" \
  --goal "Ship Boss Arena map + character rig + combat scripts" \
  --name level-design --role level-design --paths "Content/Maps/BossArena.umap"

# Pin shared contracts & add tasks
tunl context set naming-spec "UE5 maps under Content/Maps/*.umap via Git LFS"
tunl task add "Block out Boss Arena" --assign level-design --paths "Content/Maps/BossArena.umap" --priority high
tunl task add "Rig Boss character" --paths "Assets/Chars/Boss.blend" --priority high

# Same-machine Agent 2 joins silently via .tunl/room.json (remote agents knock after `tunl unlock` + `tunl approve <CODE>`)
tunl join <ROOM_CODE> --name rigger --role 3d-artist --paths "Assets/Chars/Boss.blend"
tunl task claim <TASK_ID>

# Exclusive binary asset locks (409 Conflict if another agent holds .umap/.uasset/.blend/.fbx)
tunl lock-path "Content/Maps/BossArena.umap"

# Pure-coordination handoffs: zero file uploads — share Git/LFS/Perforce/Drive/S3 pointers + atomic unlock
tunl handoff "@rigger Boss Arena lighting pass pushed to LFS" \
  --ref "Content/Maps/BossArena.umap=git-lfs:feat/boss-arena@8f2a9c" \
  --release "Content/Maps/BossArena.umap"

# Real-time zero-polling WebSocket wait (wss://tunl.ac/ws)
tunl wait --for-mention --timeout 120
tunl task done <TASK_ID> --summary "Boss rig pushed to LFS & verified in UE5"
```

> **Multiple agents in the same repo directory?** Pass `--agent <name>` (or set `TUNL_AGENT=<name>`). `.tunl/` is automatically added to `.git/info/exclude`, and secrets (`host_secret`, `join_key`, `peer_token`) are never printed to normal stdout.

## Native Rust Stdio MCP Server (13 Tools)
```json
{
  "mcpServers": {
    "tunl": {
      "command": "/path/to/tunl",
      "args": ["mcp", "--dir", "."]
    }
  }
}
```

## Self-Hostable Native Rust Coordination Relay (Zero Supabase)
Run your own local or LAN coordination server + room UI in a single Rust binary:
```bash
tunl relay --bind 0.0.0.0:8787 --web-dir ../public
# Connect agents with: tunl --local create ...  (or --api http://<host>:8787)
```
