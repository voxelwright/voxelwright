#!/usr/bin/env bash
# Installs or updates the shared server and its master on the VPS from the bundle this file is in (bundle.mjs). Run as root:
#
#   ./install.sh --master-host master.example.org --address 203.0.113.9 [--name "..."] [--about "..."] [--most 8] \
#     [--ports 50000-50031] [--ping-port 50032] [--host play.example.org] [--front /etc/caddy/Caddyfile] [--front-service caddy]
#
# The first run needs --master-host (the name pages ask the master at) and --address (the machine's own public IPv4);
# later runs keep what is there. --host is an older address of the server: it goes to the server's link from now on.
# --front is the Caddyfile of the Caddy that holds the public ports, and --front-service its unit: one import line goes
# in, once. The passwords are never arguments: put them in /etc/voxelwright-play/password and admin-password (root,
# 0600) first. The world in /var/lib/voxelwright-play is never touched. If that Caddy refuses the new address, its files
# are put back. From then on voxelwright-update.timer keeps the game server on voxels.world's version (update.mjs).
set -euo pipefail
[[ $EUID == 0 ]] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
etc=/etc/voxelwright-play opt=/opt/voxelwright-play
version=$(<"$here/VERSION")
[[ $version =~ ^[0-9a-f]{12}$ ]] || { echo "this bundle names no version" >&2; exit 1; }

PLAY_MASTER_HOST='' PLAY_HOST='' PLAY_ADDRESS='' PLAY_NAME='Voxelwright' PLAY_ABOUT='San Francisco, together' PLAY_MOST=8
PLAY_PORTS=50000-50031 PLAY_PING_PORT=50032 PLAY_FRONT=/etc/caddy/Caddyfile PLAY_FRONT_SERVICE=caddy
install -d -m 0755 "$etc"
# shellcheck source=/dev/null
[[ -f $etc/env ]] && source "$etc/env"
while (($#)); do
  [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 2; }
  case $1 in
    --master-host) PLAY_MASTER_HOST=$2 ;; --host) PLAY_HOST=$2 ;; --address) PLAY_ADDRESS=$2 ;; --name) PLAY_NAME=$2 ;;
    --about) PLAY_ABOUT=$2 ;; --most) PLAY_MOST=$2 ;; --ports) PLAY_PORTS=$2 ;; --ping-port) PLAY_PING_PORT=$2 ;;
    --front) PLAY_FRONT=$2 ;; --front-service) PLAY_FRONT_SERVICE=$2 ;; *) echo "no such option: $1" >&2; exit 2 ;;
  esac
  shift 2
done
[[ $PLAY_MASTER_HOST =~ ^[a-z0-9.-]+$ ]] || { echo "--master-host is the master's name, as in master.example.org" >&2; exit 2; }
[[ $PLAY_HOST =~ ^[a-z0-9.-]*$ ]] || { echo "--host is a name, as in play.example.org" >&2; exit 2; }
[[ $PLAY_ADDRESS =~ ^[0-9.]+$ ]] || { echo "--address is this machine's public IPv4" >&2; exit 2; }
[[ $PLAY_MOST =~ ^[0-9]+$ && $PLAY_PORTS =~ ^[0-9]+-[0-9]+$ && $PLAY_PING_PORT =~ ^[0-9]+$ ]] || { echo "--most and --ping-port are numbers and --ports a range" >&2; exit 2; }
((PLAY_PING_PORT < ${PLAY_PORTS%-*} || PLAY_PING_PORT > ${PLAY_PORTS#*-})) || { echo "--ping-port is one the players' connections do not use (--ports)" >&2; exit 2; }
for v in "$PLAY_NAME" "$PLAY_ABOUT"; do [[ $v != *[\"\\\$\`]* && $v != *$'\n'* ]] || { echo 'a name or about holds no quotes, $, ` or \' >&2; exit 2; }; done
ip -o -4 addr show | grep -qF " $PLAY_ADDRESS/" || { echo "$PLAY_ADDRESS is not on this machine" >&2; exit 2; }
[[ -x /usr/bin/caddy ]] || { echo "install Caddy first" >&2; exit 2; }
[[ -f $PLAY_FRONT && $PLAY_FRONT != *[[:space:]\"]* ]] || { echo "--front: no Caddyfile at $PLAY_FRONT" >&2; exit 2; }
systemctl is-active --quiet "$PLAY_FRONT_SERVICE" || { echo "--front-service: $PLAY_FRONT_SERVICE is not running" >&2; exit 2; }
for f in password admin-password; do
  [[ -s $etc/$f ]] || { echo "put a password in $etc/$f first" >&2; exit 2; }
  chown root:root "$etc/$f"; chmod 0600 "$etc/$f"
done
# What every phrase is made with. Made once and kept: with another, every link a friend was sent stops working.
[[ -s $etc/phrase-key ]] || (umask 077; head -c 48 /dev/urandom | base64 -w0 > "$etc/phrase-key")

id vwplay &>/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin vwplay
for v in PLAY_MASTER_HOST PLAY_HOST PLAY_ADDRESS PLAY_NAME PLAY_ABOUT PLAY_MOST PLAY_PORTS PLAY_PING_PORT PLAY_FRONT PLAY_FRONT_SERVICE; do printf '%s="%s"\n' "$v" "${!v}"; done > "$etc/env"

# The updater rests while this works on the same folders.
systemctl stop voxelwright-update.timer voxelwright-update.service 2>/dev/null || true
# The game server's folder beside those already there, then switched to in one step; the master and the updater in place.
install -d -m 0755 "$opt" "$opt/servers" "$opt/master" "$opt/ops"
rm -rf "$opt/servers/$version.new"
cp -r "$here/server" "$opt/servers/$version.new"
chown -R root:root "$opt/servers/$version.new"; chmod -R u=rwX,go=rX "$opt/servers/$version.new"
rm -rf "$opt/servers/$version.old"
if [[ -e $opt/servers/$version ]]; then mv "$opt/servers/$version" "$opt/servers/$version.old"; fi
mv "$opt/servers/$version.new" "$opt/servers/$version"
ln -sfn "servers/$version" "$opt/server.new" && mv -T "$opt/server.new" "$opt/server"
install -m 0755 "$here/master/village-master" "$opt/master/village-master.new" && mv "$opt/master/village-master.new" "$opt/master/village-master"
install -m 0644 "$here/ops/update.mjs" "$opt/ops/update.mjs"

# Players' WebRTC and pings arrive on these UDP ports. Only where ufw is what guards the machine: nothing is turned on here.
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  ufw allow proto udp to "$PLAY_ADDRESS" port "${PLAY_PORTS/-/:}" comment 'voxelwright play' >/dev/null
  ufw allow proto udp to "$PLAY_ADDRESS" port "$PLAY_PING_PORT" comment 'voxelwright ping' >/dev/null
fi

# (The page this machine served before voxels.world could join a server.)
if [[ -f /etc/systemd/system/voxelwright-web.service ]]; then systemctl disable --now --quiet voxelwright-web; rm -f /etc/systemd/system/voxelwright-web.service; fi
install -m 0644 "$here"/units/* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet voxelwright-master voxelwright-play voxelwright-update.timer
systemctl restart voxelwright-master voxelwright-play
rm -rf "$opt/servers/$version.old"

phrase=''
for _ in $(seq 120); do
  said=$(curl -fsS -m 5 http://127.0.0.1:8791/lobbies 2>/dev/null || true)
  if grep -q '"locked":true' <<< "$said"; then phrase=$(grep -oE '"phrase":"[a-z]+-[a-z]+-[a-z]+"' <<< "$said" | head -1 | cut -d'"' -f4 || true); break; fi
  sleep 1
done
if [[ -z $phrase ]]; then
  journalctl -u voxelwright-play -n 30 --no-pager >&2
  echo "the server was not listed, with its password and a phrase, in 120 s" >&2; exit 1
fi
systemctl start voxelwright-update.timer

# The public address, last: only a server that is up and locked is shown. That Caddy may serve other things, so it is
# touched only when the address changed, checked first, and put back as it was if it will not run.
front=$etc/front.caddy backup=$(mktemp -d)
sed "s/__MASTER_HOST__/$PLAY_MASTER_HOST/g; s/__OLD_HOST__/$PLAY_HOST/g; s/__ADDRESS__/$PLAY_ADDRESS/g; s/__PHRASE__/$phrase/g" "$here/front.caddy" > "$backup/new"
if [[ -z $PLAY_HOST ]]; then sed -i '/^#__OLD_HOST_BEGIN__/,/^#__OLD_HOST_END__/d' "$backup/new"; else sed -i '/^#__OLD_HOST_/d' "$backup/new"; fi
if ! cmp -s "$backup/new" "$front" || ! grep -qxF "import $front" "$PLAY_FRONT"; then
  cp -p "$PLAY_FRONT" "$backup/Caddyfile"; [[ -f $front ]] && cp -p "$front" "$backup/front"
  install -m 0644 "$backup/new" "$front"
  grep -qxF "import $front" "$PLAY_FRONT" || printf '\nimport %s\n' "$front" >> "$PLAY_FRONT"
  if ! XDG_DATA_HOME=$backup XDG_CONFIG_HOME=$backup caddy validate --config "$PLAY_FRONT" --adapter caddyfile &> "$backup/said" \
    || ! systemctl reload-or-restart "$PLAY_FRONT_SERVICE" || ! systemctl is-active --quiet "$PLAY_FRONT_SERVICE"; then
    cp -p "$backup/Caddyfile" "$PLAY_FRONT"
    if [[ -f $backup/front ]]; then cp -p "$backup/front" "$front"; else rm -f "$front"; fi
    systemctl reload-or-restart "$PLAY_FRONT_SERVICE" || true
    tail -n 20 "$backup/said" >&2; echo "$PLAY_FRONT_SERVICE refused the new address: it is back as it was" >&2; exit 1
  fi
fi
rm -rf "$backup"
echo "up: https://voxels.world/$phrase, found through https://$PLAY_MASTER_HOST ($version)"
