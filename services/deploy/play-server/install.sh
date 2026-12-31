#!/usr/bin/env bash
# Installs or updates the shared server and its master on the VPS from the bundle this file is in (bundle.ts). Run as root:
#
#   ./install.sh --master-host master.example.org --address 203.0.113.9 [--name "..."] [--about "..."] [--most 8] \
#     [--ports 50000-50031] [--ping-port 50032] [--host play.example.org] [--front /etc/caddy/Caddyfile] [--front-service caddy] \
#     [--page-origins "https://game.example"]
#
# The first run needs --master-host (the name pages ask the master at) and --address (the machine's own public IPv4);
# later runs keep what is there. --host is an older address of the server: it goes to the server's link from now on.
# --front is the Caddyfile of the Caddy that holds the public ports, and --front-service its unit: one import line goes
# in, once. The passwords are never arguments: put them in /etc/voxelwright-play/password and admin-password (root,
# 0600) first, and point the master's name here. The world in /var/lib/voxelwright-play is never touched. It is all or
# nothing: if the server does not come up, the master is not to be had at its public address, or a site that Caddy
# already had does not answer as it did, everything is put back and started as it was.
# --page-origins opens the master to the pages of those sites, with spaces between them, to host games of their own; ''
# closes it again, and it is closed until somebody opens it.
# From then on voxelwright-update.timer keeps the game server on voxels.world's version (update.ts).
set -euo pipefail
[[ $EUID == 0 ]] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
etc=/etc/voxelwright-play opt=/opt/voxelwright-play servers=/opt/voxelwright-play/servers
units=/etc/systemd/system ours=(voxelwright-{walls,master,play,update,web}.service voxelwright-update.timer)
version=$(<"$here/VERSION")
[[ $version =~ ^[0-9a-f]{12}$ ]] || { echo "this bundle names no version" >&2; exit 1; }

PLAY_MASTER_HOST='' PLAY_HOST='' PLAY_ADDRESS='' PLAY_NAME='Voxelwright' PLAY_ABOUT='San Francisco, together' PLAY_MOST=8
PLAY_PORTS=50000-50031 PLAY_PING_PORT=50032 PLAY_FRONT=/etc/caddy/Caddyfile PLAY_FRONT_SERVICE=caddy
PLAY_PAGE_ORIGINS=''
install -d -m 0755 "$etc"
# shellcheck source=/dev/null
[[ -f $etc/env ]] && source "$etc/env"
while (($#)); do
  [[ $# -ge 2 ]] || { echo "$1 needs a value" >&2; exit 2; }
  case $1 in
    --master-host) PLAY_MASTER_HOST=$2 ;; --host) PLAY_HOST=$2 ;; --address) PLAY_ADDRESS=$2 ;; --name) PLAY_NAME=$2 ;;
    --about) PLAY_ABOUT=$2 ;; --most) PLAY_MOST=$2 ;; --ports) PLAY_PORTS=$2 ;; --ping-port) PLAY_PING_PORT=$2 ;;
    --front) PLAY_FRONT=$2 ;; --front-service) PLAY_FRONT_SERVICE=$2 ;;
    --page-origins) PLAY_PAGE_ORIGINS=$2 ;; *) echo "no such option: $1" >&2; exit 2 ;;
  esac
  shift 2
done
[[ $PLAY_MASTER_HOST =~ ^[a-z0-9.-]+$ ]] || { echo "--master-host is the master's name, as in master.example.org" >&2; exit 2; }
[[ $PLAY_HOST =~ ^[a-z0-9.-]*$ ]] || { echo "--host is a name, as in play.example.org" >&2; exit 2; }
[[ $PLAY_ADDRESS =~ ^[0-9.]+$ ]] || { echo "--address is this machine's public IPv4" >&2; exit 2; }
[[ $PLAY_PAGE_ORIGINS =~ ^(https://[a-z0-9.-]+( https://[a-z0-9.-]+)*)?$ ]] || { echo "--page-origins are sites as a browser names them, as in https://game.example" >&2; exit 2; }
[[ $PLAY_MOST =~ ^[0-9]+$ && $PLAY_PORTS =~ ^[0-9]+-[0-9]+$ && $PLAY_PING_PORT =~ ^[0-9]+$ ]] || { echo "--most and --ping-port are numbers and --ports a range" >&2; exit 2; }
((PLAY_PING_PORT < ${PLAY_PORTS%-*} || PLAY_PING_PORT > ${PLAY_PORTS#*-})) || { echo "--ping-port is one the players' connections do not use (--ports)" >&2; exit 2; }
for v in "$PLAY_NAME" "$PLAY_ABOUT"; do [[ $v != *[\"\\\$\`]* && $v != *$'\n'* ]] || { echo 'a name or about holds no quotes, $, ` or \' >&2; exit 2; }; done
ip -o -4 addr show | grep -qF " $PLAY_ADDRESS/" || { echo "$PLAY_ADDRESS is not on this machine" >&2; exit 2; }
[[ -x /usr/bin/caddy ]] || { echo "install Caddy first" >&2; exit 2; }
[[ -x /usr/sbin/nft ]] || { echo "install nftables first" >&2; exit 2; }
[[ -f $PLAY_FRONT && $PLAY_FRONT != *[[:space:]\"]* ]] || { echo "--front: no Caddyfile at $PLAY_FRONT" >&2; exit 2; }
systemctl is-active --quiet "$PLAY_FRONT_SERVICE" || { echo "--front-service: $PLAY_FRONT_SERVICE is not running" >&2; exit 2; }
front_user=$(systemctl show -p User --value "$PLAY_FRONT_SERVICE")
id "${front_user:=root}" &>/dev/null || { echo "--front-service: $PLAY_FRONT_SERVICE runs as $front_user, which is no user of this machine" >&2; exit 2; }
# Only where ufw is what guards the machine. A rule somebody made against these ports is theirs to change.
guarded=''
if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
  guarded=1
  against=$(ufw show added | grep -E "^ufw (deny|reject|limit)( .*)?[^0-9](${PLAY_PORTS/-/:}|$PLAY_PING_PORT)([^0-9]|$)" || true)
  [[ -z $against ]] || { echo "ufw has a rule against the players' ports: $against" >&2; exit 2; }
fi
for f in password admin-password; do [[ -s $etc/$f ]] || { echo "put a password in $etc/$f first" >&2; exit 2; }; done
# What every phrase is made with. Made once and kept: with another, every link a friend was sent stops working.
[[ -s $etc/phrase-key ]] || (umask 077; head -c 48 /dev/urandom | base64 -w0 > "$etc/phrase-key")
for f in password admin-password phrase-key; do chown root:root "$etc/$f"; chmod 0600 "$etc/$f"; done
# The game server's user, and the updater's, who owns the folder of versions and nothing else.
for u in vwplay vwupdate; do id "$u" &>/dev/null || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$u"; done

# ── From here on something changes: what there is now is kept, and put back unless this ends well ──
kept=$(mktemp -d); mkdir "$kept/units" "$kept/etc"
up=() on=()
for u in "${ours[@]}"; do
  if [[ -f $units/$u ]]; then cp -p "$units/$u" "$kept/units/"; fi
  if systemctl is-active --quiet "$u"; then up+=("$u"); fi
  if systemctl is-enabled --quiet "$u" 2>/dev/null; then on+=("$u"); fi
done
for f in env front.caddy walls.nft; do if [[ -f $etc/$f ]]; then cp -p "$etc/$f" "$kept/etc/"; fi; done
for d in ops master; do if [[ -d $opt/$d ]]; then cp -a "$opt/$d" "$kept/$d"; fi; done
live=$(readlink "$servers/live" 2>/dev/null || true)
cp -p "$PLAY_FRONT" "$kept/Caddyfile"
front_changed='' finished='' opened=() state='' looked=/var/lib/voxelwright-update/state.json
alone=$(dirname "$PLAY_FRONT")/.voxelwright-$$
# (The folder of versions is the updater's: root writes nothing there itself, where a name could be a link elsewhere.)
as() { runuser -u vwupdate -- "$@"; }
undo() {
  local code=$?
  trap - EXIT
  rm -f "${alone:?}"
  if [[ $code != 0 && -z $finished ]]; then
    set +e
    echo "not installed: putting back what was here" >&2
    systemctl stop "${ours[@]}" 2>/dev/null
    systemctl disable --quiet "${ours[@]}" 2>/dev/null
    for u in "${ours[@]}"; do rm -f "${units:?}/${u:?}"; done
    cp -p "$kept"/units/* "$units/" 2>/dev/null
    for f in env front.caddy walls.nft; do rm -f "${etc:?}/${f:?}"; done
    cp -p "$kept"/etc/* "$etc/" 2>/dev/null
    for d in ops master; do rm -rf "${opt:?}/${d:?}"; if [[ -d $kept/$d ]]; then cp -a "$kept/$d" "$opt/$d"; fi; done
    if [[ -d $servers/$version.old ]]; then as rm -rf "${servers:?}/${version:?}"; as mv "$servers/$version.old" "$servers/$version"; fi
    if [[ -n $state ]]; then as mv "$looked.old" "$looked"; fi
    if [[ -n $live ]]; then as ln -sfn "$live" "$servers/live"; else rm -f "${servers:?}/live"; fi
    for p in "${opened[@]}"; do ufw delete allow proto udp to "$PLAY_ADDRESS" port "$p" >/dev/null; done
    systemctl daemon-reload
    if ((${#on[@]})); then systemctl enable --quiet "${on[@]}"; fi
    if ((${#up[@]})); then systemctl start "${up[@]}"; fi
    if [[ -n $front_changed ]]; then cp -p "$kept/Caddyfile" "$PLAY_FRONT"; systemctl reload-or-restart "$PLAY_FRONT_SERVICE"; fi
  fi
  rm -rf "${kept:?}"
  exit "$code"
}
trap undo EXIT
# The updater rests while this works on the same folders. (What it put in place until now is what there is to go back to.)
systemctl stop voxelwright-update.timer voxelwright-update.service 2>/dev/null || true
live=$(readlink "$servers/live" 2>/dev/null || true)

for v in PLAY_MASTER_HOST PLAY_HOST PLAY_ADDRESS PLAY_NAME PLAY_ABOUT PLAY_MOST PLAY_PORTS PLAY_PING_PORT PLAY_FRONT PLAY_FRONT_SERVICE PLAY_PAGE_ORIGINS; do printf '%s="%s"\n' "$v" "${!v}"; done > "$etc/env"
# (The master's own flags for them: none, and no page can host. Two homes find each other by asking a STUN server, and
# the game server's ping port is one.)
printf 'PLAY_PAGES="%s"\n' "${PLAY_PAGE_ORIGINS:+--page-origin ${PLAY_PAGE_ORIGINS// / --page-origin } --page-ice stun:$PLAY_ADDRESS:$PLAY_PING_PORT}" >> "$etc/env"
install -d -m 0755 "$opt" "$opt/master" "$opt/ops"
install -d -m 0755 -o vwupdate -g vwupdate "$servers"
# The game server's folder beside those already there, then the link to it in one step.
as rm -rf "${servers:?}/${version:?}.new" "${servers:?}/${version:?}.old"
as mkdir "$servers/$version.new"
tar -C "$here/server" -cf - . | as tar -C "$servers/$version.new" -xf - --no-same-owner --no-same-permissions
if [[ -e $servers/$version ]]; then as mv "$servers/$version" "$servers/$version.old"; fi
as mv "$servers/$version.new" "$servers/$version"
as ln -sfn "$version" "$servers/live.new"
as mv -T "$servers/live.new" "$servers/live"
# The master, and what looks after the server, with a Node of its own.
install -m 0755 "$here/master/village-master" "$opt/master/village-master.new"
mv "$opt/master/village-master.new" "$opt/master/village-master"
install -m 0755 "$here/server/node/bin/node" "$opt/ops/node.new"
mv "$opt/ops/node.new" "$opt/ops/node"
install -m 0644 "$here"/ops/* "$opt/ops/"
sed "s/__FRONT_USER__/$front_user/g" "$here/walls.nft" > "$etc/walls.nft"

# (The page this machine served before voxels.world could join a server.)
if [[ -f $units/voxelwright-web.service ]]; then systemctl disable --now --quiet voxelwright-web; rm -f "${units:?}/voxelwright-web.service"; fi
install -m 0644 "$here"/units/* "$units/"
systemctl daemon-reload
systemctl enable --quiet voxelwright-walls voxelwright-master voxelwright-play voxelwright-update.timer
systemctl restart voxelwright-walls
systemctl restart voxelwright-master voxelwright-play

# (Asked as the updater: what it reads is the server's and the updater's to write.)
phrase=''
for _ in $(seq 120); do
  if phrase=$(as "$opt/ops/node" "$opt/ops/update.ts" --phrase 2> "$kept/said"); then break; fi
  phrase=''; sleep 1
done
[[ $(readlink "$servers/live") == "$version" ]] || { echo "$servers/live is not $version" >&2; exit 1; }
if [[ -z $phrase ]]; then
  journalctl -u voxelwright-play -n 30 --no-pager >&2; cat "$kept/said" >&2
  echo "the server was not listed, with its password and a phrase, in 120 s" >&2; exit 1
fi

# ── The public address, last: only a server that is up and locked is shown ──
# That Caddy may serve other things, so it is touched only when the address changed, and checked first.
adapted() { XDG_DATA_HOME=$kept XDG_CONFIG_HOME=$kept caddy adapt --config "$1" --adapter caddyfile 2>> "$kept/caddy.said"; }
front() { "$opt/ops/node" "$here/front.ts" "$1"; }
# What each of these addresses answers, <http or https> <host> <port> a line, with its status code; those that work alone.
answering() { local scheme host port code; while read -r scheme host port _; do code=$(curl -sk -m 10 -o /dev/null -w '%{http_code}' --resolve "$host:$port:$PLAY_ADDRESS" "$scheme://$host:$port/" < /dev/null || true); if [[ $code != 000 && $code != 5* ]]; then echo "$scheme $host $port $code"; fi; done; }
route=$etc/front.caddy
sed "s/__MASTER_HOST__/$PLAY_MASTER_HOST/g; s/__OLD_HOST__/$PLAY_HOST/g; s/__ADDRESS__/$PLAY_ADDRESS/g; s/__PHRASE__/$phrase/g" "$here/front.caddy" > "$kept/route"
if [[ -z $PLAY_HOST ]]; then sed -i '/^#__OLD_HOST_BEGIN__/,/^#__OLD_HOST_END__/d' "$kept/route"; else sed -i '/^#__OLD_HOST_/d' "$kept/route"; fi
if [[ -z $PLAY_PAGE_ORIGINS ]]; then sed -i '/^#__PAGES_BEGIN__/,/^#__PAGES_END__/d' "$kept/route"; else sed -i '/^#__PAGES_/d' "$kept/route"; fi
grep -vxF "import $route" "$PLAY_FRONT" > "$alone" || true
adapted "$alone" > "$kept/others" || { tail -n 20 "$kept/caddy.said" >&2; echo "$PLAY_FRONT is not a Caddyfile that Caddy reads" >&2; exit 1; }
rm -f "${alone:?}"
# Beside a site that listens on every address, one bound to a single address does not open: then ours listens as it does.
listens=$(front wild < "$kept/others")
if [[ $listens == wild ]]; then sed -i '/^\tbind /d' "$kept/route"; fi
if ! cmp -s "$kept/route" "$route" || ! grep -qxF "import $route" "$PLAY_FRONT"; then
  front sites < "$kept/others" | answering > "$kept/before"
  front_changed=1
  install -m 0644 "$kept/route" "$route"
  grep -qxF "import $route" "$PLAY_FRONT" || printf '\nimport %s\n' "$route" >> "$PLAY_FRONT"
  if ! XDG_DATA_HOME=$kept XDG_CONFIG_HOME=$kept caddy validate --config "$PLAY_FRONT" --adapter caddyfile &> "$kept/caddy.said" || ! systemctl reload-or-restart "$PLAY_FRONT_SERVICE"; then
    tail -n 20 "$kept/caddy.said" >&2; echo "$PLAY_FRONT_SERVICE refused the new address" >&2; exit 1
  fi
  for i in $(seq 10); do
    sleep 2
    answering < "$kept/before" > "$kept/after"
    if cmp -s "$kept/before" "$kept/after" && systemctl is-active --quiet "$PLAY_FRONT_SERVICE"; then break; fi
    if ((i == 10)); then echo "with the new address, $PLAY_FRONT_SERVICE no longer answers as it did for: $(comm -23 "$kept/before" "$kept/after" | cut -d' ' -f2 | tr '\n' ' ')" >&2; exit 1; fi
  done
fi
# What a stranger gets there: the list, and nothing of the rest. (The certificate is asked for now, the first time, and
# needs the name to lead here. Until it comes there is no answer at all, 000.)
asked() { curl -sk -m 10 -o /dev/null -w '%{http_code}' --resolve "$PLAY_MASTER_HOST:443:$PLAY_ADDRESS" "https://$PLAY_MASTER_HOST$1" || true; }
for _ in $(seq 90); do list=$(asked /lobbies); if [[ $list == 200 ]]; then break; fi; sleep 2; done
if [[ $list == 000 ]]; then echo "https://$PLAY_MASTER_HOST does not answer: does the name lead to $PLAY_ADDRESS, for $PLAY_FRONT_SERVICE to get its certificate?" >&2; exit 1; fi
# (A page's line, where it is open, is refused to whoever is no page of those sites.)
if [[ -z $PLAY_PAGE_ORIGINS ]]; then page=404; else page=403; fi
for want in "/lobbies 200" "/host 404" "/host/page $page" "/bans 404" "/ 404"; do
  code=$(asked "${want% *}")
  if [[ $code != "${want#* }" ]]; then echo "https://$PLAY_MASTER_HOST${want% *} answers a stranger $code, not ${want#* }" >&2; exit 1; fi
done

# Players' WebRTC and pings arrive on these UDP ports.
open_udp() {
  ufw allow proto udp to "$PLAY_ADDRESS" port "$1" comment "$2" > "$kept/ufw"
  if grep -q '^Rule added' "$kept/ufw"; then opened+=("$1"); fi
}
if [[ -n $guarded ]]; then
  open_udp "${PLAY_PORTS/-/:}" 'voxelwright play'
  open_udp "$PLAY_PING_PORT" 'voxelwright ping'
fi
# (What the updater held against or for earlier versions: this one is where it starts from.)
if [[ -f $looked ]]; then as mv "$looked" "$looked.old"; state=1; fi
systemctl start voxelwright-update.timer
finished=1
as rm -rf "${servers:?}/${version:?}.old" "${looked:?}.old"
# (Until #2877 these two were .mjs. They go once no unit starts either: a drop-in of the operator's still may, and the old
# run.mjs needs the old update.mjs beside it.)
starts=$(systemctl show -p ExecStart --value voxelwright-play.service voxelwright-update.service)
if [[ $starts != *"$opt/ops/run.mjs"* && $starts != *"$opt/ops/update.mjs"* ]]; then
  rm -f "${opt:?}/ops/run.mjs" "${opt:?}/ops/update.mjs"
else
  echo "a drop-in still starts $opt/ops/run.mjs or update.mjs, so both are kept: name the .ts there (systemctl edit), restart that unit, and run this again" >&2
fi
echo "up: https://voxels.world/$phrase, found through https://$PLAY_MASTER_HOST ($version)"
