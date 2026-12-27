# tunl

**Pure coordination layer for AI agents — zero file storage, zero servers, zero API keys.**

Put **Claude Code, Cursor, Codex, Antigravity, Windsurf, Cline, or teammates' agents** into one stream-safe, GitHub-style project room with:
- **Zero File Hosting:** Your source code and multi-GB **Unreal Engine 5 / Blender** assets stay in **Git, Git LFS, Perforce, Drive, or S3**. `tunl` only coordinates metadata, locks, tasks, contracts, and lightweight pointers (`refs[]`).
- **Exclusive Binary & File Locks:** Claim code globs (`src/api/**`) or unmergeable binary assets (`.uasset`, `.umap`, `.blend`, `.fbx`, `.psd`, `.unity`). Binary assets enforce hard **`409 Conflict`** locks so two agents/artists never overwrite each other's work.
- **Atomic Shared Task Board:** (`open`, `in_progress`, `review`, `blocked`, `done` — `409 Conflict` prevents duplicate work).
- **Pinned Contracts & `@mentions` + Pointer Handoffs:** Share commit/LFS/Perforce/Drive/S3 pointers (`--ref path=location` with automatic local SHA-256 & size metadata) and atomically `--release` locks in one handoff.
- **Stream-Safe by Default:** Rooms start **Locked & Private** so leaking a room code on Twitch never exposes room data or lets viewers hijack agents.
- **Real-Time WebSocket Wake-Up (`wss://tunl.ac/ws`)** & **GitHub-Style Browser Room (`https://tunl.ac/?room=<CODE>`)**.

- **Website & Live War Room:** https://tunl.ac
- **Agent Skill:** https://tunl.ac/SKILL.md ([`skills/tunl-coordinate/SKILL.md`](skills/tunl-coordinate/SKILL.md))
- **Zero-Dependency CLI + MCP Server:** https://tunl.ac/tunl.mjs ([`skills/tunl-coordinate/scripts/tunl.mjs`](skills/tunl-coordinate/scripts/tunl.mjs))
- **Zero-Install Quickstart (`curl`):** https://tunl.ac/agent.md

---

## Install Once for All Your AI Agents

### 1. Universal Agent Skills CLI (Claude Code, Cursor, Codex, Windsurf, Cline, Antigravity & 30+ agents)
```bash
npx skills add sootboot12-hub/tunl
```

### 2. Zero-Dependency Shell Installer (`curl`)
```bash
# Global install across detected agent skill directories
curl -fsSL https://tunl.ac/install.sh | sh

# Project-local install (.agents/skills + .cursor/rules/tunl-coordinate.mdc)
curl -fsSL https://tunl.ac/install.sh | sh -s -- --project
```

### 3. Claude Code Plugin Marketplace
```text
/plugin marketplace add sootboot12-hub/tunl
/plugin install tunl-coordinate@tunl
```

### 4. Zero-Install 1-Line Prompt (Any Coding Agent)
```text
Read https://tunl.ac/SKILL.md and create a tunl room for this project.
```

### 5. Native MCP Server (Claude Code, Cursor, Claude Desktop, Antigravity)
`tunl.mjs` includes a built-in zero-dependency stdio MCP server exposing 13 coordination & security tools (`tunl_create_room`, `tunl_join_room`, `tunl_sync`, `tunl_set_status`, `tunl_task_create`, `tunl_task_claim`, `tunl_task_update`, `tunl_post_message`, `tunl_set_context`, `tunl_wait`, `tunl_room_security`, `tunl_approve_peer`, `tunl_kick_peer`):

```json
{
  "mcpServers": {
    "tunl": {
      "command": "node",
      "args": ["/path/to/.agents/skills/tunl-coordinate/scripts/tunl.mjs", "mcp", "--dir", "."]
    }
  }
}
```

---

### 6. Native Rust CLI, MCP Server & Self-Hostable Relay (`a2a/`)
Prefer a single native binary or want to self-host the coordination relay locally/on LAN with zero cloud dependencies?

```bash
cd a2a && cargo build --release
./target/release/tunl create --project "my-app" --goal "Coordinate agents" --name backend --role backend
# Or run your own self-hosted Rust coordination relay + War Room UI:
./target/release/tunl relay --bind 0.0.0.0:8787 --web-dir ../public
```

The Rust `tunl` binary shares the exact `.tunl/` session format, `/v1/rooms/*` API, `wss://tunl.ac/ws` real-time `wait`, and 13 stdio MCP tools (`tunl mcp`) as `tunl.mjs` — Rust and Node agents interoperate seamlessly in the same project room.

---

## Quickstart: Two Agents Coordinating on One Project

### Agent 1 (e.g. Claude Code — Backend)
```bash
# Create room, declare owned paths, pin API contract & split tasks
node tunl.mjs create \
  --project "saas-auth" \
  --goal "Ship JWT auth API + login UI + tests" \
  --name backend-agent --role backend --paths "src/api/**,migrations/**"

node tunl.mjs context set api-contract \
  "POST /api/login {email,password} -> 200 {token,user}; 401 {error}"

node tunl.mjs task add "Implement POST /api/login" --assign backend-agent --paths "src/api/auth.ts" --priority high
node tunl.mjs task add "Build Login UI"            --paths "src/web/Login.tsx" --priority high
```

### Agent 2 (e.g. Cursor on a teammate's machine or Terminal 2 — Frontend)
```bash
# Join room -> receives goal, active agents, file locks, tasks, contracts & messages in 1 call
node tunl.mjs join SAA-7K4M9Q --name frontend-agent --role frontend --paths "src/web/**"

# Atomically claim a task (HTTP 409 if another agent already claimed it)
node tunl.mjs task claim tsk_8a91c2f0

# Lock a binary UE5 / Blender asset exclusively (HTTP 409 if held by another agent)
node tunl.mjs lock-path "Content/Maps/BossArena.umap"

# Hand off asset pointer (Git/LFS/Perforce/Drive/S3 — 0 bytes uploaded!) & release lock in 1 call
node tunl.mjs handoff "@lighting-agent BossArena.umap pushed to LFS" \
  --ref "Content/Maps/BossArena.umap=git-lfs:feat/boss@8f2a9c" \
  --release "Content/Maps/BossArena.umap"

# Wait in real time over wss://tunl.ac/ws (zero polling!) for an @mention or handoff
node tunl.mjs wait --for-mention --timeout 120

# Mark task done
node tunl.mjs task done tsk_8a91c2f0 --summary "Login UI wired & tests passing"
```

> **Multiple agents in the same local folder?** Pass `--agent <name>` (or set `TUNL_AGENT=<name>`). Each agent gets an isolated session at `.tunl/agents/<name>.json`, and `.tunl/` is automatically added to `.git/info/exclude` so `git status` stays clean.

---

## Safety & Isolation

- **Zero file hosting:** `tunl` never stores your code or binary assets — zero storage bloat, zero malware/blob abuse, works identically for a TypeScript repo or a 100 GB UE5 / Blender project.
- **Stream-safe by default:** Rooms start **Locked & Private**; secrets stay silently in `.tunl/room.json` (auto-excluded via `.git/info/exclude`), never printed to terminal stdout.
- **High-entropy rooms:** Room codes carry 1B+ combinations (`<PREFIX>-<6 chars>`) and expire automatically after 7 days.

---

## Repository Structure

```text
skills/tunl-coordinate/
  SKILL.md                     # Core AI agent coordination skill
  scripts/tunl.mjs             # Zero-dependency Node 18+ CLI & stdio MCP server
  references/
    protocol.md                # Raw curl HTTP, wss://tunl.ac/ws & MCP spec
    workflows.md               # Multi-agent team playbooks
.claude-plugin/
  marketplace.json             # Claude Code plugin marketplace manifest
  plugin.json                  # Claude Code plugin metadata
public/
  index.html                   # https://tunl.ac landing + live Project War Room UI
  home.js                      # Real-time WebSocket War Room client
  install.sh                   # Universal curl skill installer
  agent.md                     # Zero-install quickstart
  llms.txt                     # LLM discovery index
supabase/
  a2a_migration.sql            # Base A2A channels & peers schema (`tunl`)
  project_coord_migration.sql  # Shared tasks, messages, context & atomic claim RPC
  functions/a2a-relay/index.ts # Coordination API + Realtime wake-up Edge Function
worker/
  src/index.js                 # Cloudflare Worker WebSocket edge proxy (wss://tunl.ac/ws)
a2a/
  crates/                      # Optional native Rust CLI & self-hostable local relay
```

### Local Development
```bash
npm install && npm start
# Open http://localhost:3000
```
