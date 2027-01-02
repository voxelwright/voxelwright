#!/bin/bash
# Machine hygiene for a development host (#465): removes finished git worktrees
# and raises a disk alarm. --install runs it hourly by launchd, on macOS only.
#
#   scripts/hygiene.sh            remove finished worktrees, prune, check disk
#   scripts/hygiene.sh --dry-run  print what would be removed, change nothing
#   scripts/hygiene.sh --install  copy this script to ~/.village/bin and load
#                                 the hourly launchd agent
#
# A worktree under $WORKTREES is removed only when all of these hold (a file time
# that cannot be checked counts as a recent change):
#   - no modified files, and no untracked files apart from node_modules, dist,
#     target, .venv and __pycache__;
#   - its HEAD is merged into origin/main, or its branch is gone on the remote,
#     or nothing in it changed for 3 days and its HEAD is on a pushed branch;
#   - nothing in it changed in the last 2 hours (a fresh worktree from main
#     counts as merged before its agent starts). A change to its own HEAD, index
#     or logs/HEAD in git counts too, so a recent checkout or reset keeps it;
#   - it is not under feature-450-*, not locked, and no running process has a
#     file or working directory inside it (/proc on Linux, lsof on macOS).
# A HEAD that no branch contains gets refs/backup/wt-<name> first.
#
# For the first 2 hours after a boot no worktree is removed, because files aged
# while the machine was off and agents have not reopened theirs yet. The disk is
# still checked. VILLAGE_BOOT_GRACE_S sets that time in seconds; 0 turns it off.
#
# To keep a worktree for good: git worktree lock --reason "..." <path>
# (git worktree unlock <path> releases it).
set -uo pipefail

REPO="${VILLAGE_REPO:-$HOME/Developer/voxelwright}"
WORKTREES="${VILLAGE_WORKTREES:-$HOME/.t3/worktrees/voxelwright}"
LOG="$HOME/.village/hygiene.log"
LABEL="village.hygiene"
STALE_DAYS=3
GRACE_S=7200
BOOT_GRACE_S="${VILLAGE_BOOT_GRACE_S:-$GRACE_S}"
MIN_FREE_GIB=60
JUNK='(^|/)(node_modules|dist|target|\.venv|__pycache__)(/|$)'

mkdir -p "$(dirname "$LOG")"
log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG"; }

install_agent() {
  local bin="$HOME/.village/bin/hygiene.sh"
  local plist="$HOME/Library/LaunchAgents/$LABEL.plist"
  mkdir -p "$(dirname "$bin")"
  cp "$0" "$bin" && chmod 755 "$bin"
  cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$bin</string></array>
  <key>StartInterval</key><integer>3600</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>StandardOutPath</key><string>$HOME/.village/hygiene.out</string>
  <key>StandardErrorPath</key><string>$HOME/.village/hygiene.out</string>
</dict>
</plist>
EOF
  plutil -lint "$plist" >/dev/null || exit 1
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
  launchctl bootstrap "gui/$(id -u)" "$plist" && echo "installed $plist -> $bin"
}

DRY=0
case "${1:-}" in
  --dry-run) DRY=1 ;;
  --install) install_agent; exit ;;
  "") ;;
  *) echo "usage: $0 [--dry-run|--install]" >&2; exit 2 ;;
esac

# At most 15 digits, so that the number cannot overflow.
[[ $BOOT_GRACE_S =~ ^[0-9]{1,15}$ ]] || { echo "VILLAGE_BOOT_GRACE_S must be a whole number of seconds, 0 or more, in at most 15 digits; got '$BOOT_GRACE_S'" >&2; exit 2; }
BOOT_GRACE_S=$((10#$BOOT_GRACE_S)) # a leading zero is not octal

DARWIN=0
[[ $(uname -s) == Darwin ]] && DARWIN=1

check_disk() {
  local target="/System/Volumes/Data"
  if [[ ! -d $target ]]; then
    target="$WORKTREES"
    [[ -d $target ]] || target="$HOME"
  fi
  # df -Pk: POSIX 1024-byte blocks (single line per mount on macOS and Linux); columns 2 size, 4 available.
  local size="" avail=""
  read -r size avail < <(df -Pk "$target" | awk 'NR==2 {print $2, $4}')
  if [[ -z $size || -z $avail || $size -le 0 ]]; then
    log "disk check failed for $target"
    return 1
  fi
  local pct=$((avail * 100 / size)) gib=$((avail / 1024 / 1024))
  if ((gib < MIN_FREE_GIB)); then
    log "disk alarm: ${gib} GiB free (${pct}%) on $target"
    ((DRY)) || (( ! DARWIN )) || osascript -e "display notification \"${gib} GiB free (${pct}%)\" with title \"Village: disk low\"" 2>/dev/null
  else
    echo "disk ok: ${gib} GiB free (${pct}%) on $target"
  fi
}

host_uptime_s() { # seconds since boot; fails and prints nothing if that cannot be read
  local up="" file=/proc/uptime
  if [[ -z ${VILLAGE_UPTIME_FILE+set} ]] && ((DARWIN)); then
    up=$(sysctl -n kern.boottime 2>/dev/null | sed -n 's/.*[{ ]sec = \([0-9][0-9]*\).*/\1/p')
    [[ -n $up ]] || return 1
    up=$(($(date +%s) - 10#$up))
  else
    file="${VILLAGE_UPTIME_FILE-$file}" # tests set this; then nothing else is read
    [[ -f $file && -r $file ]] || return 1
    read -r up _ <"$file" || [[ -n $up ]] || return 1
    [[ $up =~ ^[0-9]+(\.[0-9]+)?$ ]] || return 1
    up="${up%%.*}"
  fi
  [[ $up =~ ^[0-9]+$ ]] || return 1
  echo $((10#$up))
}

# After an outage every file looks old and no agent has its worktree open yet.
if ((BOOT_GRACE_S > 0)) && up=$(host_uptime_s) && ((up < BOOT_GRACE_S)); then
  if ((DRY)); then
    echo "dry run: skipped worktree cleanup (host booted ${up}s ago, grace ${BOOT_GRACE_S}s)"
  else
    log "skipped worktree cleanup: host booted ${up}s ago (grace ${BOOT_GRACE_S}s)"
  fi
  check_disk
  exit
fi

git -C "$REPO" fetch --quiet --prune origin || log "fetch failed; using last known remote refs"
git -C "$REPO" rev-parse --verify --quiet origin/main >/dev/null || { log "no origin/main in $REPO"; exit 1; }

# git, /proc and lsof report physical paths, so resolve any symlink in the root.
if [[ -d $WORKTREES ]]; then WORKTREES=$(cd "$WORKTREES" && pwd -P) || exit 1; fi
# macOS filesystems ignore case by default, and git keeps a worktree path as it was
# typed while lsof reports the name on disk, so paths are compared in lower case there.
fold_case() { if ((DARWIN)); then LC_ALL=C tr '[:upper:]' '[:lower:]'; else cat; fi; }
ROOT=$(fold_case <<<"$WORKTREES")

OPEN="" REF=""
trap 'rm -f "$OPEN" "$REF"' EXIT
OPEN=$(mktemp) && REF=$(mktemp) || { log "cannot create temporary files"; exit 1; }
# Every path any running process has open, runs from or uses as its working directory.
# On Linux /proc takes a fraction of a second, where lsof can take many.
# Processes end during the scan, and both find and lsof then exit non-zero after
# printing the rest, so only their own exit status is ignored. GNU find prints the link
# targets itself: not every readlink goes on after one it may not read (Ubuntu 26.04).
open_paths() {
  if (( ! DARWIN )) && [[ -d /proc ]] && find /proc -maxdepth 0 -printf '' 2>/dev/null; then
    find /proc -maxdepth 3 \( -path '/proc/[0-9]*/task' -o -path '/proc/[0-9]*/ns' \) -prune -o \
      \( -path '/proc/[0-9]*/cwd' -o -path '/proc/[0-9]*/exe' -o -path '/proc/[0-9]*/fd/*' \) \
      -printf '%l\n' 2>/dev/null || true
  elif command -v lsof >/dev/null 2>&1; then
    { lsof -n -P -w -Fn 2>/dev/null || true; } | LC_ALL=C sed -n 's/^n//p'
  else
    return 1
  fi
}
# The root is compared as plain text, since a path may hold [ or |.
open_paths | fold_case | ROOT="$ROOT/" LC_ALL=C awk '
  index($0, ENVIRON["ROOT"]) == 1 {
    name = substr($0, length(ENVIRON["ROOT"]) + 1)
    sub("/.*", "", name)
    print ENVIRON["ROOT"] name
  }' | sort -u >"$OPEN" ||
  { log "cannot list open files from /proc or lsof; refusing to remove worktrees"; exit 1; }

git_state_newer() { # $1 worktree; prints one of its own git files that is newer than $REF.
  # Only these three: the rest of the git directory is shared by every worktree.
  local dir file files=()
  dir=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) || return 1
  for file in HEAD index logs/HEAD; do [[ -e $dir/$file ]] && files+=("$dir/$file"); done
  ((${#files[@]})) && find "${files[@]}" -newer "$REF" -print
}

touched_since() { # $1 worktree, $2 seconds; true if a file outside the junk dirs or the
  # worktree's own git state changed that recently, and also if that cannot be checked,
  # so that the worktree is kept.
  local at=$(($(date +%s) - $2)) found
  # GNU touch reads @epoch. BSD touch needs a calendar stamp, here in UTC on both sides.
  { touch -d "@$at" "$REF" 2>/dev/null || TZ=UTC0 touch -t "$(TZ=UTC0 date -r "$at" +%Y%m%d%H%M.%S)" "$REF"; } &&
    found=$(find "$1" \( -name node_modules -o -name dist -o -name target -o -name .venv -o -name __pycache__ -o -name .git \) -prune \
      -o -newer "$REF" -print -quit) &&
    { [[ -n $found ]] || found=$(git_state_newer "$1"); } ||
    { log "cannot check file times in $1; treating it as changed"; return 0; }
  [[ -n $found ]]
}

removed=0 kept=0
while IFS=$'\x1f' read -r wt branch locked; do
  [[ -n $wt ]] || continue
  name=$(basename "$wt")
  [[ $name == feature-450-* ]] && { kept=$((kept + 1)); continue; }
  [[ $locked == locked ]] && { echo "keep $name: locked"; kept=$((kept + 1)); continue; }
  grep -qxF -- "$(fold_case <<<"$wt")" "$OPEN" && { echo "keep $name: open in a running process"; kept=$((kept + 1)); continue; }
  [[ -d $wt ]] || continue # missing dirs are handled by prune

  # Without optional locks, or status rewrites the index and makes it look just changed.
  status=$(git --no-optional-locks -C "$wt" status --porcelain 2>&1) || { echo "keep $name: git status failed"; kept=$((kept + 1)); continue; }
  dirty=$(grep -v '^?? ' <<<"$status"; sed -n 's/^?? //p' <<<"$status" | grep -vE "$JUNK")
  [[ -n $dirty ]] && { echo "keep $name: uncommitted or untracked files"; kept=$((kept + 1)); continue; }

  head=$(git -C "$wt" rev-parse HEAD)
  reason=""
  if git -C "$REPO" merge-base --is-ancestor "$head" origin/main; then
    reason="merged into origin/main"
  elif [[ -n $branch && $(git -C "$REPO" for-each-ref --format='%(upstream:track)' "refs/heads/$branch") == "[gone]" ]]; then
    reason="branch $branch deleted on the remote"
  elif [[ -n $branch ]] && git -C "$REPO" rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null \
       && git -C "$REPO" merge-base --is-ancestor "$head" "refs/remotes/origin/$branch" && ! touched_since "$wt" $((STALE_DAYS * 86400)); then
    reason="untouched ${STALE_DAYS}d, pushed as origin/$branch"
  fi
  [[ -z $reason ]] && { echo "keep $name: ${branch:-detached} not finished"; kept=$((kept + 1)); continue; }
  # A worktree just made from main counts as merged; give its agent time to start.
  touched_since "$wt" $GRACE_S && { echo "keep $name: changed in the last $((GRACE_S / 3600))h"; kept=$((kept + 1)); continue; }

  backup=""
  if [[ -z $(git -C "$REPO" for-each-ref --contains "$head" --count=1 refs/heads refs/remotes) ]]; then
    backup=" backup refs/backup/wt-$name"
  fi
  if ((DRY)); then
    echo "would remove $name ($reason)$backup"
  else
    [[ -n $backup ]] && git -C "$REPO" update-ref "refs/backup/wt-$name" "$head"
    if git -C "$REPO" worktree remove --force "$wt"; then
      log "removed $wt ($reason, ${head:0:10})$backup"
    else
      log "failed to remove $wt"
    fi
  fi
  removed=$((removed + 1))
done < <(git -C "$REPO" worktree list --porcelain | ROOT="$ROOT/" LC_ALL=C awk -v darwin="$DARWIN" '
  function under_root() { return index(darwin ? tolower(wt) : wt, ENVIRON["ROOT"]) == 1 }
  /^worktree / { wt = substr($0, 10); br = ""; lk = "" }
  /^branch /   { br = substr($0, 8); sub("^refs/heads/", "", br) }
  /^locked/    { lk = "locked" }
  /^$/         { if (under_root()) print wt "\x1f" br "\x1f" lk }
  END          { if (under_root()) print wt "\x1f" br "\x1f" lk }' | sort -u)

if ((DRY)); then
  echo "dry run: would remove $removed, keep $kept"
  git -C "$REPO" worktree prune --dry-run --verbose
else
  git -C "$REPO" worktree prune
  log "removed $removed worktrees, kept $kept"
fi
check_disk
