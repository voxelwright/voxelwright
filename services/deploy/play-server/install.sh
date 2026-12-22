#!/usr/bin/env bash
# Installs or updates the play server on the VPS from the bundle this file is in (bundle.mjs). Run as root:
#
#   ./install.sh --host play.example.org --address 203.0.113.9 [--name "..."] [--about "..."] [--most 8] [--ports 50000-50031] \
#     [--front /etc/caddy/Caddyfile] [--front-service caddy]
#
# The first run needs --host and --address (the machine's own public IPv4); later runs keep what is there. --front is the
# Caddyfile of the Caddy that holds the public ports, and --front-service its unit: one import line goes in, once. The
# passwords are never arguments: put them in /etc/voxelwright-play/password and admin-password (root, 0600) first. The
# world in /var/lib/voxelwright-play is never touched. If that Caddy refuses the new address, its files are put back.
set -euo pipefail
[[ $EUID == 0 ]] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
etc=/etc/voxelwright-play opt=/opt/voxelwright-play
version=$(<"$here/VERSION")

PLAY_HOST='' PLAY_ADDRESS='' PLAY_NAME='Voxelwright' PLAY_ABOUT='San Francisco, together' PLAY_MOST=8 PLAY_PORTS=50000-50031
PLAY_FRONT=/etc/caddy/Caddyfile PLAY_FRONT_SERVICE=caddy
install -d -m 0755 "$etc"
# shellcheck source=/dev/null
[[ -f $etc/env ]] && source "$etc/env"
while (($#)); do
  [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 2; }
  case $1 in
    --host) PLAY_HOST=$2 ;; --address) PLAY_ADDRESS=$2 ;; --name) PLAY_NAME=$2 ;; --about) PLAY_ABOUT=$2 ;;
    --most) PLAY_MOST=$2 ;; --ports) PLAY_PORTS=$2 ;;
    --front) PLAY_FRONT=$2 ;; --front-service) PLAY_FRONT_SERVICE=$2 ;; *) echo "no such option: $1" >&2; exit 2 ;;
  esac
  shift 2
done
[[ $PLAY_HOST =~ ^[a-z0-9.-]+$ ]] || { echo "--host is the server's name, as in play.example.org" >&2; exit 2; }
[[ $PLAY_ADDRESS =~ ^[0-9.]+$ ]] || { echo "--address is this machine's public IPv4" >&2; exit 2; }
[[ $PLAY_MOST =~ ^[0-9]+$ && $PLAY_PORTS =~ ^[0-9]+-[0-9]+$ ]] || { echo "--most is a number and --ports a range" >&2; exit 2; }
for v in "$PLAY_NAME" "$PLAY_ABOUT"; do [[ $v != *[\"\\\$\`]* && $v != *$'\n'* ]] || { echo 'a name or about holds no quotes, $, ` or \' >&2; exit 2; }; done
ip -o -4 addr show | grep -qF " $PLAY_ADDRESS/" || { echo "$PLAY_ADDRESS is not on this machine" >&2; exit 2; }
[[ -x /usr/bin/caddy ]] || { echo "install Caddy first" >&2; exit 2; }
[[ -f $PLAY_FRONT && $PLAY_FRONT != *[[:space:]\"]* ]] || { echo "--front: no Caddyfile at $PLAY_FRONT" >&2; exit 2; }
systemctl is-active --quiet "$PLAY_FRONT_SERVICE" || { echo "--front-service: $PLAY_FRONT_SERVICE is not running" >&2; exit 2; }
for f in password admin-password; do
  [[ -s $etc/$f ]] || { echo "put a password in $etc/$f first" >&2; exit 2; }
  chown root:root "$etc/$f"; chmod 0600 "$etc/$f"
done

id vwplay &>/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin vwplay
printf 'PLAY_HOST="%s"\nPLAY_ADDRESS="%s"\nPLAY_NAME="%s"\nPLAY_ABOUT="%s"\nPLAY_MOST="%s"\nPLAY_PORTS="%s"\nPLAY_FRONT="%s"\nPLAY_FRONT_SERVICE="%s"\n' \
  "$PLAY_HOST" "$PLAY_ADDRESS" "$PLAY_NAME" "$PLAY_ABOUT" "$PLAY_MOST" "$PLAY_PORTS" "$PLAY_FRONT" "$PLAY_FRONT_SERVICE" > "$etc/env"

# The bundle, beside the one running, then switched to in one step.
install -d -m 0755 "$opt/bundles"
rm -rf "$opt/bundles/$version.new"
cp -r "$here" "$opt/bundles/$version.new"
chown -R root:root "$opt/bundles/$version.new"; chmod -R u=rwX,go=rX "$opt/bundles/$version.new"
was=$(readlink "$opt/current" || true)
if [[ -e $opt/bundles/$version ]]; then rm -rf "$opt/bundles/$version.old"; mv "$opt/bundles/$version" "$opt/bundles/$version.old"; fi
mv "$opt/bundles/$version.new" "$opt/bundles/$version"
rm -rf "$opt/bundles/$version.old"
ln -sfn "bundles/$version" "$opt/current.new" && mv -T "$opt/current.new" "$opt/current"

# Players' WebRTC arrives on these UDP ports. Only where ufw is what guards the machine: nothing is turned on here.
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then ufw allow proto udp to "$PLAY_ADDRESS" port "${PLAY_PORTS/-/:}" comment 'voxelwright play' >/dev/null; fi

install -m 0644 "$here"/units/*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet voxelwright-master voxelwright-web voxelwright-play
systemctl restart voxelwright-master voxelwright-web voxelwright-play

up=''
for _ in $(seq 90); do
  if curl -fsS -m 5 http://127.0.0.1:8791/lobbies 2>/dev/null | grep -q '"locked":true'; then up=1; break; fi
  sleep 1
done
if [[ -z $up ]]; then
  journalctl -u voxelwright-play -n 30 --no-pager >&2
  echo "the server was not listed, with its password, in 90 s" >&2; exit 1
fi

# The public address, last: only a server that is up and locked is shown. That Caddy may serve other things, so it is
# touched only when the address changed, checked first, and put back as it was if it will not run.
front=$etc/front.caddy backup=$(mktemp -d)
sed "s/__HOST__/$PLAY_HOST/g; s/__ADDRESS__/$PLAY_ADDRESS/g" "$here/front.caddy" > "$backup/new"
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

# The bundle before this one is kept to go back to; older ones go.
for old in "$opt"/bundles/*; do n=${old##*/}; [[ $n == "$version" || "bundles/$n" == "$was" ]] || rm -rf "$old"; done
echo "up: https://$PLAY_HOST ($version)"
