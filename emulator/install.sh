#!/usr/bin/env bash
# Runs the TV emulator as a service on this computer, so it is always there at
# http://<this computer's address>:8091 for any browser on the home network.
# Run it from this folder as your normal user: ./install.sh  (it asks for your password once).
# It uses your provider login from ~/.config/nova/provider.json if that file exists.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node || true)"
[ -n "$NODE" ] || { echo "Node.js is not installed. Run: sudo apt install -y nodejs"; exit 1; }
MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$MAJOR" -ge 18 ] || { echo "Node.js 18 or newer is needed (this is $("$NODE" -v))."; exit 1; }
command -v git > /dev/null || { echo "git is not installed. Run: sudo apt install -y git"; exit 1; }
PORT="${PORT:-8091}"

sudo tee /etc/systemd/system/nova-emulator.service > /dev/null <<UNIT
[Unit]
Description=Nova Player TV emulator
After=network-online.target
Wants=network-online.target

[Service]
User=$USER
ExecStart=$NODE $DIR/server.js
Environment=PORT=$PORT
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable --now nova-emulator
sudo systemctl restart nova-emulator
if command -v ufw > /dev/null && sudo ufw status | grep -q "Status: active"; then sudo ufw allow from 192.168.0.0/16 to any port "$PORT" proto tcp; fi

IP="$(hostname -I | awk '{print $1}')"
for i in 1 2 3 4 5 6 7 8 9 10; do
  if curl -s --max-time 2 "http://localhost:$PORT/" | grep -q novaServer; then
    echo "The emulator is running. Open http://$IP:$PORT in a browser on your home network."
    exit 0
  fi
  sleep 2
done
echo "The emulator didn't answer. See what went wrong with: journalctl -u nova-emulator -n 30"
exit 1
