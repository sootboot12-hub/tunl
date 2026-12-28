# tunl-relay — Standalone Rust WebSocket, Swarm & Live Cache Relay

Drop-in wire-compatible replacement for **Supabase Realtime + `a2a-relay` + `mp-gate`**, backed by **SQLite WAL** per-room persistence and an in-memory **P-256 verified live 3D snapshot cache**.

### Realistic Capacity on a Single 2 vCPU / 4 GB VPS (e.g. Hetzner CX23 ~€5.49/mo)
- **Live 3D viewers / chat / AI swarms:** ~15,000+ concurrent connections
- **1v1 / 2-player 20 Hz multiplayer:** ~3,000–5,000 concurrent players
- **4-player 20 Hz multiplayer:** ~1,200–2,000 concurrent players
- **10-player 20 Hz multiplayer:** ~450–700 concurrent players *(broadcast fan-out scales as $N(N-1)\times\text{Hz}$)*
- **20-player 20 Hz multiplayer:** ~200–350 concurrent players

## Features
- **100% `tunlMP` protocol compatible** (`phx_join`, `phx_leave`, `presence` track + `presence_state` + `presence_diff`, `broadcast` with `self: false|true`, `phoenix` `heartbeat`).
- **SQLite WAL per-room persistence** (`TUNL_COORD_STORE_PATH=/var/lib/tunl-relay/coord.db`) — atomic single-row room updates instead of whole-file JSON rewrites.
- **Zero-copy fan-out** (`Utf8Bytes` refcount clone per recipient) + bounded per-socket queues (`try_send`, so one stalled mobile player never blocks a room).
- **Built-in control plane & live snapshot cache**: `/health`, `/mp/v1/*`, `/v1/rooms/*`, `/v1/live/{room}/snapshot`.
- **Built-in protection**: per-socket token-bucket rate limiter, 64 KB max frame size, 75s dead-socket idle reaper.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `8080` | Bind port |
| `TUNL_REGION` | `local` (or `FLY_REGION`) | Region label reported in `/health` |
| `TUNL_PUBLIC_WS_URL` | Auto from `Host` header | Public `wss://...` URL returned by `/mp/v1/connect` |
| `TUNL_DEFAULT_MAX_CCU` | `20` | Default per-game concurrent cap (`0` = unlimited) |
| `TUNL_GAME_LIMITS` | `{}` | Optional JSON map of per-game caps, e.g. `{"my-pro-game":500}` |
| `TUNL_MAX_MSG_BYTES` | `65536` | Max WebSocket frame size (bytes) |
| `TUNL_RATE_PER_SEC` | `60` | Sustained incoming messages/sec per socket |
| `TUNL_RATE_BURST` | `120` | Burst allowance per socket |
| `TUNL_COORD_STORE_PATH` | Unset (in-memory); VPS script sets `/var/lib/tunl-relay/coord.db` | SQLite WAL database path for per-room swarm coordination persistence |
| `TUNL_IDLE_TIMEOUT_SECS` | `75` | Disconnect idle sockets after N seconds without frames |

## Deploy Option A — $5/mo VPS (Hetzner / AWS Lightsail Mumbai / DigitalOcean)

1. Create a **$5/mo Ubuntu VPS** (e.g. Hetzner Cloud CX23 with 20 TB bundled bandwidth, or AWS Lightsail Mumbai `ap-south-1` with 2 TB bundled bandwidth for ~35 ms India ping).
2. In Cloudflare DNS for `tunl.ac`, add an `A` record: `ws.tunl.ac` → `<VPS_IP>` with **Proxy status: DNS only (grey cloud)** so regional players connect straight to your VPS without Cloudflare Free POP detours.
3. On the VPS:
   ```bash
   git clone https://github.com/sootboot12-hub/tunl.git
   cd tunl/relay
   DOMAIN=ws.tunl.ac REGION=eu bash deploy-vps.sh
   ```
4. Cut over ALL shipped games, live 3D rooms & AI agents with **zero client rebuilds**:
   ```bash
   cd ../worker
   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --vps
   # Or via Wrangler: npx wrangler deploy --config wrangler.vps.toml
   ```

## Deploy Option B — Docker (Render Free / Any Container Host)

Connect this repo as a Docker Web Service with Root Directory `relay` (uses [`Dockerfile`](Dockerfile), health check `/health`). After deploy, your relay is live at `wss://<your-service>/ws` and `https://<your-service>/mp/v1/stats`.

## Local Run & Test

```bash
cd relay
cargo build --release
./target/release/tunl-relay
# In another shell:
node test.mjs
```
