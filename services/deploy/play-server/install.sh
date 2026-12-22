#!/usr/bin/env bash
# Installs or updates the play server on the VPS from the bundle this file is in (bundle.mjs). Run as root:
#
#   ./install.sh --host play.example.org --address 203.0.113.9 [--name "..."] [--about "..."] [--most 8] [--ports 50000-50031]
#
# The first run needs --host and --address (the machine's own public IPv4); later runs keep what is there. The passwords
# are never arguments: put them in /etc/voxelwright-play/password and admin-password (root, 0600) first. The world in
# /var/lib/voxelwright-play is never touched. If Caddy refuses the new routes, the old ones are put back.
set -euo pipefail
[[ $EUID == 0 ]] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
etc=/etc/voxelwright-play opt=/opt/voxelwright-play
version=$(<"$here/VERSION")

PLAY_HOST='' PLAY_ADDRESS='' PLAY_NAME='Voxelwright' PLAY_ABOUT='San Francisco, together' PLAY_MOST=8 PLAY_PORTS=50000-50031
install -d -m 0755 "$etc"
# shellcheck source=/dev/null
[[ -f $etc/env ]] && source "$etc/env"
while (($#)); do
  [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 2; }
  case $1 in
    --host) PLAY_HOST=$2 ;; --address) PLAY_ADDRESS=$2 ;; --name) PLAY_NAME=$2 ;; --about) PLAY_ABOUT=$2 ;;
    --most) PLAY_MOST=$2 ;; --ports) PLAY_PORTS=$2 ;; *) echo "no such option: $1" >&2; exit 2 ;;
  esac
  shift 2
done
[[ $PLAY_HOST =~ ^[a-z0-9.-]+$ ]] || { echo "--host is the server's name, as in play.example.org" >&2; exit 2; }
[[ $PLAY_ADDRESS =~ ^[0-9.]+$ ]] || { echo "--address is this machine's public IPv4" >&2; exit 2; }
[[ $PLAY_MOST =~ ^[0-9]+$ && $PLAY_PORTS =~ ^[0-9]+-[0-9]+$ ]] || { echo "--most is a number and --ports a range" >&2; exit 2; }
for v in "$PLAY_NAME" "$PLAY_ABOUT"; do [[ $v != *[\"\\\$\`]* && $v != *$'\n'* ]] || { echo 'a name or about holds no quotes, $, ` or \' >&2; exit 2; }; done
ip -o -4 addr show | grep -qF " $PLAY_ADDRESS/" || { echo "$PLAY_ADDRESS is not on this machine" >&2; exit 2; }
for f in password admin-password; do
  [[ -s $etc/$f ]] || { echo "put a password in $etc/$f first" >&2; exit 2; }
  chown root:root "$etc/$f"; chmod 0600 "$etc/$f"
done

id vwplay &>/dev/null || useradd --system --no-create-home --shell /usr/sbin/nologin vwplay
printf 'PLAY_HOST="%s"\nPLAY_ADDRESS="%s"\nPLAY_NAME="%s"\nPLAY_ABOUT="%s"\nPLAY_MOST="%s"\nPLAY_PORTS="%s"\n' \
  "$PLAY_HOST" "$PLAY_ADDRESS" "$PLAY_NAME" "$PLAY_ABOUT" "$PLAY_MOST" "$PLAY_PORTS" > "$etc/env"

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

# Caddy: our own file, imported by the Caddyfile. Checked before it is loaded.
routes=/etc/caddy/voxelwright-play.caddy main=/etc/caddy/Caddyfile
backup=$(mktemp -d)
cp -p "$main" "$backup/Caddyfile"; [[ -f $routes ]] && cp -p "$routes" "$backup/routes"
sed "s/__HOST__/$PLAY_HOST/" "$here/play.caddy" > "$routes"; chmod 0644 "$routes"
grep -qxF "import $routes" "$main" || printf '\nimport %s\n' "$routes" >> "$main"
if ! caddy validate --config "$main" --adapter caddyfile &> "$backup/said" || ! systemctl reload caddy; then
  cp -p "$backup/Caddyfile" "$main"
  if [[ -f $backup/routes ]]; then cp -p "$backup/routes" "$routes"; else rm -f "$routes"; fi
  systemctl reload caddy || true
  tail -n 20 "$backup/said" >&2; echo "Caddy refused the routes: the old ones are back" >&2; exit 1
fi
rm -rf "$backup"

# Players' WebRTC arrives on these UDP ports. Only where ufw is what guards the machine: nothing is turned on here.
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then ufw allow "${PLAY_PORTS/-/:}/udp" comment 'voxelwright play' >/dev/null; fi

install -m 0644 "$here"/units/*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet voxelwright-master voxelwright-play
systemctl restart voxelwright-master voxelwright-play

for _ in $(seq 90); do
  if curl -fsS -m 5 http://127.0.0.1:8791/lobbies 2>/dev/null | grep -q '"locked":true'; then
    # The bundle before this one is kept to go back to; older ones go.
    for old in "$opt"/bundles/*; do n=${old##*/}; [[ $n == "$version" || "bundles/$n" == "$was" ]] || rm -rf "$old"; done
    echo "up: https://$PLAY_HOST ($version)"; exit 0
  fi
  sleep 1
done
journalctl -u voxelwright-play -n 30 --no-pager >&2
echo "the server was not listed, with its password, in 90 s" >&2; exit 1
