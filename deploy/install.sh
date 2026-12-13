#!/usr/bin/env bash
# Installs or updates the Homebase service on this machine. Safe to run again.
#   sudo /opt/homebase/deploy/install.sh
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "Run with sudo"; exit 1; }
HTTPS_PORT=${HOMEBASE_HTTPS_PORT:-8443}

id homebase >/dev/null 2>&1 || useradd --system --home-dir /var/lib/homebase --shell /usr/sbin/nologin homebase
getent group video >/dev/null && usermod -aG video homebase

if [[ ! -f /etc/homebase.env ]]; then
  NAME=$(tailscale status --self --json 2>/dev/null | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' || true)
  NAME=${NAME:-$(hostname).local}
  OWNER=$(getent passwd 1000 | cut -d: -f1 || true)
  {
    echo "# Homebase settings for this machine (not part of the git repository)"
    echo "HOMEBASE_ORIGINS=https://$NAME:$HTTPS_PORT"
    echo "HOMEBASE_LINK_HOST=$NAME"
    echo "HOMEBASE_LINK_USER=${OWNER:-pi}"
  } > /etc/homebase.env
  chmod 644 /etc/homebase.env
fi

install -m 644 /opt/homebase/deploy/homebase.service /etc/systemd/system/homebase.service
install -m 755 /opt/homebase/deploy/homebase /usr/local/bin/homebase
systemctl daemon-reload
systemctl enable homebase >/dev/null 2>&1
systemctl restart homebase

# HTTPS on the tailnet only (never the public internet)
tailscale serve --bg --https="$HTTPS_PORT" http://127.0.0.1:8787 >/dev/null
sleep 2
systemctl is-active homebase
grep HOMEBASE_ORIGINS /etc/homebase.env | cut -d= -f2
