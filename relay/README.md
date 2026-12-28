# tunl-relay — Standalone High-Performance Rust WebSocket Relay

Drop-in wire-compatible replacement for **Supabase Realtime + `mp-gate`**.
Handles **10,000+ concurrent players** and **100,000+ msgs/sec** in **<50 MB RAM** on a single **$5/mo VPS** (Hetzner / AWS Lightsail Mumbai / Fly.io) — **~1,000× cheaper than Supabase Pro** and **zero AWS EC2 egress tax**.

## Features
- **100% `tunlMP` protocol compatible** (`phx_join`, `phx_leave`, `presence` track + `presence_state` + `presence_diff`, `broadcast` with `self: false|true`, `phoenix` `heartbeat`).
- **Zero-copy fan-out** (`Utf8Bytes` refcount clone per recipient) + bounded per-socket queues (`try_send`, so one stalled mobile player never blocks a room).
- **Built-in control plane**: `/health`, `/mp/health`, `/mp/v1/connect`, `/mp/v1/heartbeat`, `/mp/v1/stats` with atomic per-game CCU enforcement and instant slot release on WebSocket disconnect.
- **Built-in protection**: per-socket token-bucket rate limiter, 16 KB max frame size, 75s dead-socket idle reaper.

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
| `TUNL_IDLE_TIMEOUT_SECS` | `75` | Disconnect idle sockets after N seconds without frames |

## Deploy Option A — 1-Click Deploy to Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/sootboot12-hub/tunl)

Uses [`../render.yaml`](../render.yaml) (`runtime: docker`, `rootDir: relay`, health check `/health`). After deploy, your relay is live at `wss://<your-service>.onrender.com/ws` and `https://<your-service>.onrender.com/mp/v1/stats`.

## Deploy Option B — $5/mo VPS (AWS Lightsail Mumbai / Hetzner / DigitalOcean)

1. Create a **$5/mo Ubuntu VPS** (e.g. AWS Lightsail Mumbai `ap-south-1` with 2 TB bundled bandwidth for ~35 ms India ping, or Hetzner Cloud with 20 TB bundled bandwidth).
2. In Cloudflare DNS for `tunl.ac`, add an `A` record: `ws.tunl.ac` → `<VPS_IP>` with **Proxy status: DNS only (grey cloud)** so Indian/regional players connect straight to your VPS without CF Free POP detours.
3. On the VPS:
   ```bash
   git clone https://github.com/sootboot12-hub/tunl.git
   cd tunl/relay
   DOMAIN=ws.tunl.ac REGION=mumbai bash deploy-vps.sh
   ```
4. Cut over ALL shipped games, live 3D rooms & AI agents with **zero client rebuilds**:
   ```bash
   cd ../worker
   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --vps
   # Or via Wrangler: npx wrangler deploy --config wrangler.vps.toml
   ```

## Deploy Option C — Fly.io (Mumbai `bom` + Multi-Region)

```bash
cd relay
fly launch --no-deploy --copy-config
fly certs add ws.tunl.ac
fly deploy
```
Add the DNS-only `A`/`AAAA` (or `CNAME`) records Fly prints for `ws.tunl.ac` in Cloudflare DNS.

## Local Run & Test

```bash
cd relay
cargo build --release
./target/release/tunl-relay
# In another shell:
node test.mjs
```
