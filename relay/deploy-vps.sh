#!/usr/bin/env bash
# 1-command Ubuntu/Debian VPS installer for tunl-relay (Hetzner / AWS Lightsail Mumbai / DigitalOcean)
# Run on a fresh VPS where DNS A record (grey cloud / DNS-only) for DOMAIN points to this server:
#   DOMAIN=ws.tunl.ac REGION=mumbai bash deploy-vps.sh

set -euo pipefail

DOMAIN="${DOMAIN:-ws.tunl.ac}"
REGION="${REGION:-vps}"
MAX_CCU="${TUNL_DEFAULT_MAX_CCU:-20}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Installing Rust + Caddy prerequisites..."
sudo apt-get update -y
sudo apt-get install -y curl build-essential debian-keyring debian-archive-keyring apt-transport-https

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

echo "==> Building tunl-relay (release)..."
cd "$SCRIPT_DIR"
cargo build --release
sudo install -m 0755 target/release/tunl-relay /usr/local/bin/tunl-relay

echo "==> Installing systemd service (tunl-relay)..."
sudo tee /etc/systemd/system/tunl-relay.service >/dev/null <<EOF
[Unit]
Description=tunlMP Standalone Rust WebSocket Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/tunl-relay
Restart=always
RestartSec=2
LimitNOFILE=65536
Environment=HOST=127.0.0.1
Environment=PORT=8080
Environment=TUNL_REGION=${REGION}
Environment=TUNL_DEFAULT_MAX_CCU=${MAX_CCU}
Environment=TUNL_PUBLIC_WS_URL=wss://${DOMAIN}/ws

[Install]
WantedBy=multi-user.target
EOF

echo "==> Configuring Caddy auto-TLS for ${DOMAIN}..."
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
${DOMAIN} {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now tunl-relay
sudo systemctl reload caddy || sudo systemctl restart caddy

echo ""
echo "tunl-relay is live!"
echo "  Health:  https://${DOMAIN}/health"
echo "  Stats:   https://${DOMAIN}/mp/v1/stats"
echo "  WS:      wss://${DOMAIN}/ws"
echo ""
echo "To cut over ALL shipped games with zero client changes:"
echo "  Set TUNL_MP_WS_URL=wss://${DOMAIN}/ws on your Cloudflare Worker or mp-gate!"
