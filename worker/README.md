# tunl Relay Edge Router & Durable Objects (Cloudflare Worker)

Masks and routes `wss://tunl.ac/ws` and `https://tunl.ac/mp/*` behind **`tunl.ac`** while keeping the static site on GitHub Pages.

Supports **3 relay backends** with zero client rebuilds:

| Mode | Cost | Backend | Best For |
|---|---:|---|---|
| **1. `proxy` (default)** | **$0/mo** | Proxies to Supabase Free (or `UPSTREAM_WS_URL` VPS) | Early launch / testing |
| **2. `durable-object`** | **$5/mo** (CF Paid) | Native [`TunlRoom`](src/room-do.js) Durable Object (WebSocket Hibernation API, 20:1 WS ratio, $0 outbound) | Launch → ~150 CCU, zero servers |
| **3. VPS Direct Cutover** | **$5–$10/mo** VPS | Points `TUNL_MP_WS_URL=wss://ws.tunl.ac/ws` at [`relay/`](../relay/README.md) (Rust binary on Lightsail Mumbai / Hetzner / Fly.io) | 150 → 10,000+ CCU & ~35 ms local Mumbai ping |

## Deploy

### Mode 1 — Cloudflare Free Proxy (default)
```bash
# Works on Termux ARM64 without wrangler:
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs

# Or via Wrangler CLI:
npx wrangler deploy
```

### Mode 2 — Cloudflare Durable Objects Native Relay ($5/mo CF Workers Paid)
Eliminates Supabase Realtime completely using per-room sharded Durable Objects (`?room=mp:<game>:<room>`) with WebSocket Hibernation:
```bash
# Via Termux/Node (no wrangler required):
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --do

# Or via Wrangler CLI:
npx wrangler deploy --config wrangler.do.toml
```

### Mode 3 — Cut Over All Shipped Games, Live 3D Rooms & AI Swarms to Standalone Rust VPS Relay (`ws.tunl.ac`)
After deploying [`relay/`](../relay/README.md) on a ~$5/mo VPS (Hetzner / AWS Lightsail Mumbai / DigitalOcean Bangalore / Vultr Mumbai / Oracle Free ARM):
```bash
# Via Termux/Node (no wrangler required):
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --vps

# Or via Wrangler CLI:
npx wrangler deploy --config wrangler.vps.toml
```
This configures `ws_url`, `coord_url`, and `snapshot_url` on `/mp/health` so all browsers, `/rooms/`, and `agent.mjs` clients automatically switch directly to `ws.tunl.ac` with zero GitHub Pages rebuilds.

## Test

```bash
node test.mjs
LIVE_TEST=1 node test.mjs
```
