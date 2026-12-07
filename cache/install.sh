#!/usr/bin/env bash
# Installs the Nova home cache as a service that starts with the computer (Ubuntu or any Linux
# with systemd). Run it from this folder as your normal user: ./install.sh
# It asks for your password once, to register the service.
# Optional: CACHE_GB=150 ./install.sh to change how much disk it may use (default 100 GB).
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node.js is not installed. Run: sudo apt install -y nodejs"; exit 1; }
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 18 ] || { echo "Node.js 18 or newer is needed (this is $("$NODE" -v))."; exit 1; }

# ffprobe (part of ffmpeg) finds the exact spot in a movie before a far seek. Without it the cache
# estimates the spot, which is often off and makes far seeks slower.
if ! command -v ffprobe > /dev/null; then
  echo "Installing ffmpeg, which the cache uses to find the exact spot for far seeks…"
  sudo apt-get install -y ffmpeg > /dev/null || echo "Couldn't install ffmpeg. Far seeks will be slower until you run: sudo apt install -y ffmpeg"
fi

sudo tee /etc/systemd/system/nova-cache.service > /dev/null <<UNIT
[Unit]
Description=Nova Player home cache
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
ExecStart=$NODE $DIR/server.js
Environment=CACHE_GB=${CACHE_GB:-100}
Environment=CACHE_DIR=$HOME/nova-cache/data
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now nova-cache
sudo systemctl restart nova-cache
sleep 1
if command -v ufw > /dev/null && sudo ufw status | grep -q "Status: active"; then sudo ufw allow 8090/tcp; fi

IP="$(hostname -I | awk '{print $1}')"
if curl -s --max-time 3 http://localhost:8090/health | grep -q nova-cache; then
  echo "The Nova cache is running. On the TV, open Settings > Home cache and enter: $IP"
else
  echo "The service didn't answer. See what went wrong with: journalctl -u nova-cache -n 30"
  exit 1
fi
