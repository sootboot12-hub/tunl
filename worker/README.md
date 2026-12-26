# tunl Relay Proxy (Cloudflare Worker)

Masks Supabase Realtime WebSockets and the `mp-gate` control plane behind **`tunl.ac`** while keeping the static site on GitHub Pages.

## Endpoints

| Public URL | Upstream Target |
|---|---|
| `wss://tunl.ac/ws` | `wss://<SUPABASE_HOST>/realtime/v1/websocket?apikey=...&vsn=1.0.0` |
| `https://tunl.ac/mp/v1/connect` | `https://<SUPABASE_HOST>/functions/v1/mp-gate/v1/connect` (rewrites `ws_url` → `wss://tunl.ac/ws`) |
| `https://tunl.ac/mp/v1/heartbeat` | `https://<SUPABASE_HOST>/functions/v1/mp-gate/v1/heartbeat` |
| `https://tunl.ac/mp/v1/stats` | `https://<SUPABASE_HOST>/functions/v1/mp-gate/v1/stats` |
| `https://tunl.ac/mp/health` | Edge health check (`200 OK`) |

The Worker injects the Supabase publishable `apikey` server-side and strips `sb-*` / `set-cookie` upstream headers so neither `*.supabase.co` nor the API key is exposed to browsers or game clients.

## Deploy (Option A — Wrangler CLI)

```bash
cd worker
npx wrangler login
npx wrangler deploy
```

## Deploy (Option B — Cloudflare Dashboard, zero CLI)

1. Open **Cloudflare Dashboard → Workers & Pages → Create Worker** (`tunl-relay-proxy`).
2. Paste `worker/src/index.js` directly (zero npm dependencies) and click **Deploy**.
3. Open your `tunl.ac` zone → **Workers Routes → Add route**, and bind both routes to `tunl-relay-proxy`:
   - `tunl.ac/ws*`
   - `tunl.ac/mp/*`

## Verify Live Before Pushing Client Changes

```bash
curl -sS https://tunl.ac/mp/health
curl -sS https://tunl.ac/mp/v1/stats
curl -sS -X POST https://tunl.ac/mp/v1/connect \
  -H "Content-Type: application/json" \
  -d '{"game_id":"smoke-test","room_code":"TEST","player_id":"p_1","engine":"web"}'
```

Verify that `/mp/v1/connect` returns `"ws_url":"wss://tunl.ac/ws"`, then push `main` to publish the updated `mp.js` on GitHub Pages with zero downtime.
