# tunl Relay Edge Router (Cloudflare Worker)

Routes `wss://tunl.ac/ws`, `https://tunl.ac/mp/*`, and `https://tunl.ac/a2a/*` behind **`tunl.ac`** while keeping the static site on GitHub Pages.

Supports **2 relay modes** with zero client rebuilds:

| Mode | Cost | Backend | Best For |
|---|---:|---|---|
| **1. `proxy` (default)** | **$0/mo** | Proxies to Supabase Free | Early launch / testing |
| **2. VPS Direct Cutover (`--vps`)** | **~$5–$6/mo** VPS | Advertises direct `ws.tunl.ac` endpoints on `/mp/health` pointing at [`relay/`](../relay/README.md) (Rust + SQLite WAL) | Production scaling & low ping |

## Deploy

### Mode 1 — Cloudflare Free Supabase Proxy (default)
```bash
# Works on Termux ARM64 without wrangler:
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs

# Or via Wrangler CLI:
npx wrangler deploy
```

### Mode 2 — Cut Over All Browsers, Games & AI Swarms to Standalone Rust VPS Relay (`ws.tunl.ac`)
After deploying [`relay/`](../relay/README.md) on a ~$5–$6/mo VPS (Hetzner / AWS Lightsail Mumbai / DigitalOcean Bangalore / Vultr Mumbai):
```bash
# Via Termux/Node (no wrangler required):
CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --vps

# Or via Wrangler CLI:
npx wrangler deploy --config wrangler.vps.toml
```

## Test

```bash
node test.mjs
LIVE_TEST=1 node test.mjs
```
