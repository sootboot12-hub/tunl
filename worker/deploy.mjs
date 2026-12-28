// Zero-dependency Cloudflare Workers REST API deployer (works on Termux ARM64 without wrangler)
// Usage (Cloudflare Free proxy mode):
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs
// Usage (Cloudflare Paid Durable Objects native relay mode):
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --do
// Usage (Point at your $5/mo standalone Rust VPS relay at ws.tunl.ac):
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --vps
// Optional custom VPS host:
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... VPS_HOST=ws.tunl.ac node deploy.mjs --vps

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENABLE_DO = process.argv.includes('--do') || process.env.RELAY_MODE === 'durable-object';
const ENABLE_VPS = process.argv.includes('--vps');
const VPS_HOST = (process.env.VPS_HOST || 'ws.tunl.ac').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');

const API_BASE = 'https://api.cloudflare.com/client/v4';
const TOKEN = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
const ACCOUNT_ID = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
const ZONE_NAME = (process.env.CLOUDFLARE_ZONE_NAME || 'tunl.ac').trim();
const SCRIPT_NAME = (process.env.WORKER_NAME || 'tunl-relay-proxy').trim();
const SUPABASE_HOST = (process.env.SUPABASE_HOST || 'pqrrgnvjocofeazswerw.supabase.co').trim();
const SUPABASE_ANON_KEY = (
  process.env.SUPABASE_ANON_KEY || 'sb_publishable_tOu0bXrFAercs9IBDlPWuQ_xqGnFw8i'
).trim();
const TUNL_MP_WS_URL = (process.env.TUNL_MP_WS_URL || (ENABLE_VPS ? `wss://${VPS_HOST}/ws` : '')).trim();
const UPSTREAM_WS_URL = (process.env.UPSTREAM_WS_URL || (ENABLE_VPS ? `https://${VPS_HOST}/ws` : '')).trim();
const UPSTREAM_GATE_URL = (process.env.UPSTREAM_GATE_URL || (ENABLE_VPS ? `https://${VPS_HOST}/mp` : '')).trim();
const UPSTREAM_COORD_URL = (process.env.UPSTREAM_COORD_URL || (ENABLE_VPS ? `https://${VPS_HOST}` : '')).trim();
const TUNL_DO_MAX_ROOM_CCU = (process.env.TUNL_DO_MAX_ROOM_CCU || '20').trim();

const ROUTE_PATTERNS = [`${ZONE_NAME}/ws*`, `${ZONE_NAME}/mp/*`, `${ZONE_NAME}/a2a/*`];

if (!TOKEN || !ACCOUNT_ID) {
  console.error('Missing CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID');
  process.exit(1);
}

async function cfFetch(endpoint, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${TOKEN}`);
  const res = await fetch(`${API_BASE}${endpoint}`, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(`Cloudflare API ${endpoint} failed (${res.status}): ${JSON.stringify(data.errors || data)}`);
  }
  return data.result;
}

async function uploadWorker() {
  const indexSource = fs.readFileSync(path.join(__dirname, 'src', 'index.js'), 'utf8');
  const roomDoSource = fs.readFileSync(path.join(__dirname, 'src', 'room-do.js'), 'utf8');

  const bindings = [
    { type: 'plain_text', name: 'RELAY_MODE', text: ENABLE_DO ? 'durable-object' : 'proxy' },
    { type: 'plain_text', name: 'SUPABASE_HOST', text: SUPABASE_HOST },
    { type: 'plain_text', name: 'SUPABASE_ANON_KEY', text: SUPABASE_ANON_KEY },
  ];

  if (TUNL_MP_WS_URL) bindings.push({ type: 'plain_text', name: 'TUNL_MP_WS_URL', text: TUNL_MP_WS_URL });
  if (UPSTREAM_WS_URL) bindings.push({ type: 'plain_text', name: 'UPSTREAM_WS_URL', text: UPSTREAM_WS_URL });
  if (UPSTREAM_GATE_URL) bindings.push({ type: 'plain_text', name: 'UPSTREAM_GATE_URL', text: UPSTREAM_GATE_URL });
  if (UPSTREAM_COORD_URL) bindings.push({ type: 'plain_text', name: 'UPSTREAM_COORD_URL', text: UPSTREAM_COORD_URL });

  const metadata = {
    main_module: 'index.js',
    compatibility_date: '2025-01-01',
    bindings,
  };

  if (ENABLE_DO) {
    bindings.push({ type: 'plain_text', name: 'TUNL_DO_MAX_ROOM_CCU', text: TUNL_DO_MAX_ROOM_CCU });
    bindings.push({
      type: 'durable_object_namespace',
      name: 'TUNL_ROOM',
      class_name: 'TunlRoom',
    });
    metadata.migrations = {
      new_tag: 'v1',
      new_sqlite_classes: ['TunlRoom'],
    };
  }

  const form = new FormData();
  form.append(
    'metadata',
    new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
  );
  form.append(
    'index.js',
    new Blob([indexSource], { type: 'application/javascript+module' }),
    'index.js',
  );
  form.append(
    'room-do.js',
    new Blob([roomDoSource], { type: 'application/javascript+module' }),
    'room-do.js',
  );

  const result = await cfFetch(`/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}`, {
    method: 'PUT',
    body: form,
  });
  const modeLabel = ENABLE_DO ? 'durable-object' : (ENABLE_VPS || UPSTREAM_WS_URL || UPSTREAM_COORD_URL ? `vps (${VPS_HOST})` : 'proxy');
  console.log(
    `Uploaded Worker "${SCRIPT_NAME}" (mode=${modeLabel}, etag=${result?.etag || 'ok'})`,
  );
}

async function resolveZoneId() {
  const fromEnv = (process.env.CLOUDFLARE_ZONE_ID || '').trim();
  if (fromEnv) return fromEnv;
  const zones = await cfFetch(`/zones?name=${encodeURIComponent(ZONE_NAME)}`);
  if (!Array.isArray(zones) || zones.length === 0) {
    throw new Error(`Could not find zone "${ZONE_NAME}" via API. Pass CLOUDFLARE_ZONE_ID explicitly.`);
  }
  return zones[0].id;
}

async function ensureRoutes(zoneId) {
  const existing = await cfFetch(`/zones/${zoneId}/workers/routes`);
  const byPattern = new Map((existing || []).map((r) => [r.pattern, r]));

  for (const pattern of ROUTE_PATTERNS) {
    const found = byPattern.get(pattern);
    if (found) {
      if (found.script === SCRIPT_NAME) {
        console.log(`Route already bound: ${pattern} -> ${SCRIPT_NAME}`);
      } else {
        await cfFetch(`/zones/${zoneId}/workers/routes/${found.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pattern, script: SCRIPT_NAME }),
        });
        console.log(`Updated route: ${pattern} -> ${SCRIPT_NAME}`);
      }
    } else {
      await cfFetch(`/zones/${zoneId}/workers/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pattern, script: SCRIPT_NAME }),
      });
      console.log(`Created route: ${pattern} -> ${SCRIPT_NAME}`);
    }
  }
}

async function main() {
  await uploadWorker();
  const zoneId = await resolveZoneId();
  console.log(`Using zone ${ZONE_NAME} (${zoneId})`);
  await ensureRoutes(zoneId);
  console.log('Cloudflare Worker deployment complete!');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
