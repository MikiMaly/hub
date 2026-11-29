#!/bin/bash
# Instalace (i aktualizace) hub-agenta pro modul Servery na mmaly.cz.
#
#   sudo bash install.sh <id-stroje>
#
# Token stroje se zadá interaktivně (nebo v proměnné HUB_TOKEN). Existující config
# /etc/hub-agent/config.json se při opakované instalaci nemění, přepíše se jen agent
# a systemd jednotky. Agent jen čte; nic nerestartuje a Docker nechá na pokoji.
set -euo pipefail

ID="${1:-}"
if [ -z "$ID" ]; then echo "Použití: sudo bash install.sh <id-stroje>"; exit 1; fi
if [ "$(id -u)" -ne 0 ]; then echo "Spusť přes sudo."; exit 1; fi
command -v python3 >/dev/null || { echo "Chybí python3."; exit 1; }

SRC="${HUB_AGENT_SRC:-https://raw.githubusercontent.com/MikiMaly/hub/main/agent}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

install -d -m 755 /opt/hub-agent
if [ -f "$HERE/hub-agent.py" ]; then
  install -m 755 "$HERE/hub-agent.py" /opt/hub-agent/hub-agent.py
else
  curl -fsSL "$SRC/hub-agent.py" -o /opt/hub-agent/hub-agent.py.new
  python3 -m py_compile /opt/hub-agent/hub-agent.py.new
  install -m 755 /opt/hub-agent/hub-agent.py.new /opt/hub-agent/hub-agent.py
  rm -f /opt/hub-agent/hub-agent.py.new
fi
install -d -m 700 /etc/hub-agent /var/lib/hub-agent

CFG=/etc/hub-agent/config.json
if [ ! -f "$CFG" ]; then
  if [ -z "${HUB_TOKEN:-}" ]; then
    read -rsp "Token stroje $ID (z hubu, Přidat stroj): " HUB_TOKEN </dev/tty
    echo
  fi
  if [ -z "${HUB_TOKEN:-}" ]; then echo "Bez tokenu to nepůjde."; exit 1; fi
  umask 077
  HUB_ID="$ID" HUB_TOKEN="$HUB_TOKEN" python3 - "$CFG" <<'PY'
import json, os, sys
cfg = {
    "host": os.environ["HUB_ID"],
    "url": "https://mmaly.cz/api/servery/report",
    "token": os.environ["HUB_TOKEN"],
    "systemd": [],
    "docker": "all",
    "http": [],
    "dns": [],
    "mounts": [],
    "freshness": [],
}
with open(sys.argv[1], "w") as f:
    json.dump(cfg, f, indent=2)
PY
  chmod 600 "$CFG"
  echo "Založen $CFG. Doplň do něj služby ke kontrole (vzor: config.example.json v repu)."
else
  echo "$CFG už existuje, nechávám ho."
fi

cat > /etc/systemd/system/hub-agent.service <<'EOF'
[Unit]
Description=hub-agent: stav serveru do hubu (mmaly.cz/private/servery)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/hub-agent/hub-agent.py
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=240
# Agent jen čte. Root potřebuje kvůli smartctl, zpool, pvesh a Docker socketu.
# ProtectSystem=full (ne strict): occ Nextcloudu a pvesh potřebují zapisovat do /var.
ProtectSystem=full
ProtectHome=read-only
PrivateTmp=yes
NoNewPrivileges=yes
ReadWritePaths=/var/lib/hub-agent
EOF

cat > /etc/systemd/system/hub-agent.timer <<'EOF'
[Unit]
Description=hub-agent každých 5 minut

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
RandomizedDelaySec=20
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now hub-agent.timer >/dev/null
if systemctl start hub-agent.service; then
  echo "Hotovo: agent poslal první report."
else
  echo "Agent selhal, detail: journalctl -u hub-agent.service -n 30"
fi
journalctl -u hub-agent.service -n 3 --no-pager -o cat || true
