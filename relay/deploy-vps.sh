#!/usr/bin/env bash
# 1-command Ubuntu/Debian VPS installer & updater for tunl-relay
# (Hetzner Cloud / AWS Lightsail Mumbai / DigitalOcean Bangalore / Vultr Mumbai / Oracle Free ARM)
#
# Prerequisites:
#   In Cloudflare DNS for tunl.ac, add a DNS-only (grey cloud) A (and optional AAAA) record:
#     ws.tunl.ac  ->  <YOUR_VPS_IP>
#
# Run on the VPS:
#   DOMAIN=ws.tunl.ac REGION=mumbai bash deploy-vps.sh
# Optional overrides:
#   TUNL_DEFAULT_MAX_CCU=20 TUNL_LIVE_CACHE_MAX_ROOMS=500 TUNL_LIVE_CACHE_TTL_SECS=86400

set -euo pipefail

DOMAIN="${DOMAIN:-ws.tunl.ac}"
REGION="${REGION:-vps}"
MAX_CCU="${TUNL_DEFAULT_MAX_CCU:-20}"
MAX_MSG_BYTES="${TUNL_MAX_MSG_BYTES:-65536}"
RATE_PER_SEC="${TUNL_RATE_PER_SEC:-60}"
RATE_BURST="${TUNL_RATE_BURST:-120}"
IDLE_TIMEOUT="${TUNL_IDLE_TIMEOUT_SECS:-75}"
LIVE_CACHE_MAX_ROOMS="${TUNL_LIVE_CACHE_MAX_ROOMS:-500}"
LIVE_CACHE_TTL_SECS="${TUNL_LIVE_CACHE_TTL_SECS:-86400}"
PUBLIC_WEB_URL="${TUNL_PUBLIC_WEB_URL:-https://tunl.ac}"
DATA_DIR="/var/lib/tunl-relay"
SERVICE_USER="tunl-relay"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> [1/6] Installing Rust + Caddy prerequisites..."
sudo apt-get update -y
sudo apt-get install -y curl build-essential pkg-config debian-keyring debian-archive-keyring apt-transport-https

if ! command -v cargo >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
  # shellcheck disable=SC1091
  source "$HOME/.cargo/env"
fi

if ! command -v caddy >/dev/null 2>&1; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y caddy
fi

echo "==> [2/6] Building tunl-relay (release)..."
cd "$SCRIPT_DIR"
cargo build --release
sudo install -m 0755 target/release/tunl-relay /usr/local/bin/tunl-relay

echo "==> [3/6] Creating dedicated unprivileged user & persistent data dir..."
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
sudo mkdir -p "${DATA_DIR}"
sudo chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
sudo chmod 0750 "${DATA_DIR}"

echo "==> [4/6] Tuning kernel socket backlog & file descriptor limits..."
sudo tee /etc/sysctl.d/99-tunl-relay.conf >/dev/null <<EOF
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 16384
fs.file-max = 2097152
EOF
sudo sysctl --system >/dev/null 2>&1 || true

echo "==> [5/6] Installing hardened systemd service (tunl-relay)..."
sudo tee /etc/systemd/system/tunl-relay.service >/dev/null <<EOF
[Unit]
Description=tunl.ac Standalone Rust WebSocket + Swarm Coordination + Live Cache Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=/usr/local/bin/tunl-relay
Restart=always
RestartSec=2
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=${DATA_DIR}
Environment=HOST=127.0.0.1
Environment=PORT=8080
Environment=TUNL_REGION=${REGION}
Environment=TUNL_PUBLIC_WEB_URL=${PUBLIC_WEB_URL}
Environment=TUNL_PUBLIC_WS_URL=wss://${DOMAIN}/ws
Environment=TUNL_COORD_STORE_PATH=${DATA_DIR}/coord-state.json
Environment=TUNL_DEFAULT_MAX_CCU=${MAX_CCU}
Environment=TUNL_MAX_MSG_BYTES=${MAX_MSG_BYTES}
Environment=TUNL_RATE_PER_SEC=${RATE_PER_SEC}
Environment=TUNL_RATE_BURST=${RATE_BURST}
Environment=TUNL_IDLE_TIMEOUT_SECS=${IDLE_TIMEOUT}
Environment=TUNL_LIVE_CACHE_MAX_ROOMS=${LIVE_CACHE_MAX_ROOMS}
Environment=TUNL_LIVE_CACHE_TTL_SECS=${LIVE_CACHE_TTL_SECS}

[Install]
WantedBy=multi-user.target
EOF

echo "==> [6/6] Configuring Caddy auto-TLS for ${DOMAIN}..."
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
${DOMAIN} {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
EOF

sudo systemctl daemon-reload
sudo systemctl enable tunl-relay
sudo systemctl restart tunl-relay
sudo systemctl reload caddy || sudo systemctl restart caddy

sleep 1
echo ""
echo "==> Local health check:"
curl -fsS http://127.0.0.1:8080/health || true
echo ""
echo ""
echo "tunl-relay is live!"
echo "  Health:    https://${DOMAIN}/health"
echo "  Stats:     https://${DOMAIN}/mp/v1/stats"
echo "  WS:        wss://${DOMAIN}/ws"
echo "  Swarm API: https://${DOMAIN}/v1/health"
echo "  State:     ${DATA_DIR}/coord-state.json"
echo ""
echo "Final step — cut over ALL tunl.ac browsers, games & AI agents (zero Pages rebuild!):"
echo "  cd ~/tunl/worker && CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node deploy.mjs --vps"
