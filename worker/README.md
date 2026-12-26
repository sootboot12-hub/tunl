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

### Mode 3 — Cut Over All Shipped Games to Standalone Rust VPS Relay (`ws.tunl.ac`)
After deploying [`relay/`](../relay/README.md) on a $5/mo Lightsail Mumbai / Hetzner / Fly.io instance:
```bash
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
TUNL_MP_WS_URL=wss://ws.tunl.ac/ws \
UPSTREAM_WS_URL=https://ws.tunl.ac/ws \
UPSTREAM_GATE_URL=https://ws.tunl.ac/mp \
node deploy.mjs
```

## Test

```bash
node test.mjs
LIVE_TEST=1 node test.mjs
```
