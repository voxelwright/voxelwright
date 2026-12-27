---
title: Host a server
description: Run a dedicated server, or the master that lists servers, from one archive each.
---

Voxelwright has two programs you can run yourself.

- **A dedicated server** is one world on your machine that other people join from the game's page. It keeps the world in a folder you choose. Players reach it directly over WebRTC once a master has introduced them.
- **The master** (`village-master`) keeps the list of servers. Pages read the list from it and ask it to introduce them to a server. It never carries the game and keeps nothing on disk. Idle, it uses about 3 MB of memory.

Each program is one archive. Unpack it and run it. Nothing needs installing: the server archive carries its own Node.js.

| Archive | macOS, Apple silicon | Linux x86-64, glibc 2.30 or newer |
| --- | --- | --- |
| `voxelwright-master-<version>-<platform>.tar.gz` | 0.9 MB, 2.6 MB unpacked | 1.0 MB, 2.9 MB unpacked |
| `voxelwright-server-<version>-<platform>.tar.gz` | 44 MB, 130 MB unpacked | 58 MB, 155 MB unpacked |

`<version>` is the commit the archive was built from, and `<platform>` is `darwin-arm64` or `linux-x64`. No other platforms are built yet: not Windows, Linux on ARM, Intel Macs or Linux with musl (Alpine).

The server's WebRTC library (node-datachannel 0.33.7's prebuilt build) carries OpenSSL 3.5.9 inside it on both platforms, a line that gets security fixes until April 2030. `engine/test/server-security.mjs` and the packaging both refuse a build with any other line.

## Get the archives

The Linux servers of the last deploys of voxels.world are on [one release](https://github.com/voxelwright/voxelwright/releases/tag/servers), each named by its commit, with its SHA-256 sum in the small JSON file beside it. That file also gives the sum of the core inside (`serverCoreSha256`). The rest you build: from a checkout of the repository, `node scripts/packages.mjs` writes all four archives to `dist-packages/`, with their SHA-256 sums in `dist-packages/SHA256SUMS`. Building needs Rust with the `aarch64-apple-darwin` and `x86_64-unknown-linux-musl` targets (`rustup target add x86_64-unknown-linux-musl`), npm and a network connection. `--only master` or `--only server` builds one kind, and `--platforms linux-x64` one platform. On Linux it needs `bsdtar` (libarchive) and builds `linux-x64` only. A server built for the machine it is built on is started once before the command ends.

Check an archive against its sum before you unpack it:

```sh
shasum -a 256 voxelwright-server-*.tar.gz      # Linux: sha256sum
```

**On a Mac**, a file downloaded with a browser is marked as coming from the internet. macOS then refuses to run the master and the server's WebRTC library, because they are not signed with an Apple developer ID: a program held this way waits silently or shows a dialog. After unpacking, clear the mark once on each folder:

```sh
xattr -dr com.apple.quarantine voxelwright-master-<version>-darwin-arm64 voxelwright-server-<version>-darwin-arm64
```

A file fetched with `curl` or copied with `scp` carries no mark.

## 1. Run a master

Skip this step if you use a master someone else runs.

```sh
tar xzf voxelwright-master-<version>-<platform>.tar.gz
cd voxelwright-master-<version>-<platform>
./village-master --listen 127.0.0.1:8790
```

It prints `village-master 0.1.0 on http://127.0.0.1:8790` and runs until you press Ctrl-C. `./village-master --help` lists every flag. A server that loses its master says hello again once the master is back.

On `127.0.0.1`, only this machine can reach the master. To serve it to other machines, put a proxy that ends TLS in front of it and pass `--behind-proxy <header>`. Loopback peers are trusted by default. If the proxy connects from another address, specify its IP or network with `--trusted-proxy`. The master guide has two recipes, the protocol and every limit: https://github.com/voxelwright/voxelwright/blob/main/guide/master.md

No player's page can host a game through your master unless you name the site it comes from with `--page-origin`. The game's page has no way to do it yet.

## 2. Run a dedicated server

Choose a folder for the world and put an admin password in a file there. Passwords are read from files, never from the command line:

```sh
tar xzf voxelwright-server-<version>-<platform>.tar.gz
mkdir -p ~/fern-hollow
(umask 077; printf '%s\n' 'a long admin password' > ~/fern-hollow/admin.txt)
./voxelwright-server-<version>-<platform>/bin/voxelwright-server \
  --world ~/fern-hollow/world.log \
  --release https://voxels.world/current.json \
  --master http://127.0.0.1:8790 \
  --name "Fern Hollow" --about "bricks and talk" --most 8 \
  --admin-password-file ~/fern-hollow/admin.txt
```

Within a few seconds it prints lines like these:

```text
the ground is San Francisco, release 94869d520e5f (https://voxels.world/current.json, objects kept in /home/you/fern-hollow/world.releases once checked)
a dedicated server on San Francisco release 94869d520e5f
listed with the master as lobby h6wkz2xfky3e; its phrase is foggy-pelican-trolley and its private code is 03570hdxpbevgdrhvws7
lobby h6wkz2xfky3e, code 03570hdxpbevgdrhvws7, phrase foggy-pelican-trolley: a page joins with ?lobbies=1&master=http%3A%2F%2F127.0.0.1%3A8790&lobby=h6wkz2xfky3e
```

When someone joins it prints `Ada (v4034f0e55) joined`, and `left` when they go. Press Ctrl-C to stop it, which tells whoever is in it. Everything done to the world is kept, so starting it again with the same `--world` brings the world back.

**The release.** `--release` is the address of the game's `current.json`, or a folder holding a built release. The server reads the release named there once, at start, and pins it by its SHA-256 digest. It fetches each piece of the city the first time someone needs it, checks it against the release's manifest, and keeps it. A page joins only a server on its own release, so when the game moves to a new release, restart the server to follow it. A restart also lets go of the pieces of an older release. Without `--release`, the world is the generated town, which the game's page does not join.

**What it keeps.** Everything lives beside the world's file and is named after it:

- the world itself (`world.log`), which the server keeps short as it grows, and which stops taking changes at 256 MB;
- the door's secret, bans, password hash and the settings an admin changed (`world.log.door.json`, readable only by you);
- who has been here (`world.log.people.json`);
- the hour and the weather (in a `.sky.json` file named after it), so the day goes on where it was;
- any realms (`world.realms/`) and the finer looks of living things (`world.fine/`);
- reports from pages (`world.log.reports.jsonl`);
- which release it was made on, if that release has rebuilt buildings (`world.log.release.json`, and one beside each realm's file);
- the worlds of rebuilt cities (`world.rebuilt/`), only with `--separate-building-worlds`;
- the city's pieces (`world.releases/`), about 18 MB at first and more as people walk further.

`--release-cache` and `--reports` put the last two elsewhere. A flag given at start wins over a setting an admin changed. If `world.log.door.json` is there but can't be read, the server stops rather than write over its bans.

**Who can reach it.** The world's own HTTP server listens on `127.0.0.1:5747` (`--port`), for this machine only. Players come in through WebRTC over UDP. `--ice-ports 50000-50020` pins the UDP ports it uses. Each player, and each join still being answered, holds one, so give a few more than `--most`. Players on other networks also need a master that hands out a STUN server (`--stun` on the master). In the one test across a home network's NAT, players then connected directly with no port forwarded; other kinds of network were not tested. There is no relay, so a player whose network gives each destination a different port (common on mobile carriers) may not get in.

`--password-file` makes a password every player must give. Someone who has given it is let in again without it, from the same browser, until the password changes or an admin kicks them. `--private` keeps the server off the master's list, so people join it by its phrase or its code.

**Its phrase.** The master gives the server three words that find it. They stay the same while the server keeps its `world.log.door.json` and the master keeps its `--phrase-key-file`.

**Changing its version.** Put the new version in place, then send the running server a signal, and whatever starts it again (systemd's `Restart=always`) starts the new one. `SIGHUP` ends it once nobody is playing. `SIGUSR2` tells the players and ends it after `--leave-wait` seconds, or as soon as they have left. However it is told to stop, it puts what the world holds into its files first.

### Rebuilt buildings

**Run one server at a time on a world path.** The switch keeps separate files for the cities. They share the same door settings.

If you first used an empty ordinary world for a rebuilt city without the switch, even an empty log can now have a release record. Stop the server and back up the whole folder. Keep that folder intact for the rebuilt world and choose a fresh ordinary world path, or restore the ordinary folder from the backup made before the switch. Deleting a record from a world with changes can put those edits into the wrong buildings.

A release whose buildings were rebuilt ([how it is staged](/sf-release)) moves walls and floors. Changes made in one such city do not fit another, so a world on one stays on it. This holds for `server.mjs` and `serve.mjs`, and for each realm as well as the world. Ordinary releases and the generated town write no such record and open their files as before.

- **A new or empty world** gets `world.log.release.json` before any change is kept. It holds two SHA-256 digests:
    - `release` covers the survey, the building rules, the skyline, both cores and every file beside the release;
    - `core` is the `page/core.wasm` the server itself runs.
- **The server must run the core the release names.** The manifest has it as `buildings.serverCoreSha256`. This is the full core of the checkout that built the city, not the smaller one most pages load. The server compares it with its own `page/core.wasm` before it opens, makes or writes anything. With another core it stops, even for a new world or with no world at all.
- **The files beside the release must be the ones it names:** landmarks, road marks, kerbs, bridges, tunnels and rules. If one is missing or changed, the server stops and names it. That holds for a release in a folder and for one read from an address, where copies the server kept are checked at each start and fetched again if they differ. The server looks under the release first (`releases/<release>/bay/`), then in `bay/`, and gives its pages the same files at `/release/releases/<release>/bay/`. It reads the shops and plazas only when a page first asks. If the site moved on more than 24 hours before that, or the folder was built over, that server has no shops or walk-in garages until it starts on a whole release.
- **While it runs,** the server refuses to swap that core. `POST /core/look` answers `changed: false` with the reason under `error`, and under `worlds[].error` for each world.
- **With no world and no realms,** nothing is kept, so nothing is recorded. Every page still gets the core the server started with until you restart it.
- **The server stops at start**, names the file and changes nothing if any file it would open:
    - was made on another release, including when you go back to an ordinary one;
    - was made with another server core, even on the same release;
    - was bound before the server's core was recorded (`version` 1);
    - holds changes and names no release, while this release has rebuilt buildings;
    - has a record that cannot be read.
- **A release staged before its cores and files were pinned** stops the server too. Build it again, then use a new file: the new build has a new digest, and the old file is left as it is.
- **One realm's file stops the whole server.** Take that file out of `world.realms/`, with its record, to start without it. A realm changed on disk while the server runs is refused when someone next wakes it (`409`), and the others go on.

**To move to a rebuilt release,** stop the server, copy everything named after the world, then start with a new file:

```sh
cp -a /srv/voxelwright /srv/voxelwright-before
node engine/server.mjs --world /srv/voxelwright-rebuilt/world.log --release /srv/rebuilt-city
```

Give `--realms` a new folder too if you set it. The new world starts with nothing done to it. It also has its own door file, so it gets a new phrase, and you set its password, bans and admin settings again. There is no way to carry changes from one city to the other.

**To go back,** stop the server and start it with the old `--world` file, the old release and the server it was made with. Keep a folder with each release you may go back to: the address of the game's `current.json` names only the newest, and `world.releases/` is not a release folder.

**To update the server,** check first whether its core changed: compare `sha256sum engine/page/core.wasm` with `core` in the record. If it is the same, the world opens as before. If not, the new server refuses this release. Keep the old server running, or build the city again with the new core and start that with a new `--world` file. A core built again from the same source on another machine can differ too, so keep the server folder a world was made with and not only its version number.

**To restore a copy,** put each `.log` back together with its `.release.json`, and its `.anchors.json` if it has one. A realm taken out keeps them in `world.realms/gone/`, so rename them all alike. Do not write a record by hand to get past a refusal: the changes would land in the wrong places.

**If the server follows an address,** a new rebuilt release there stops it at its next restart, and `Restart=always` tries again until you give it a new file or the old release. A server update with a changed core does the same. To let such a server go on by itself, use the flag below.

#### A world for each rebuilt city

`--separate-building-worlds` lets one always-on server follow an address from an ordinary city to rebuilt ones and back. It is off unless you give it. `server.mjs` and `serve.mjs` both take it, `serve.mjs` only with `--world` and without `--realms`.

- **On an ordinary release** nothing changes: the server opens `--world`.
- **On a rebuilt release** it leaves `--world` closed and opens `world.rebuilt/<release>/<core>/world.log` beside it. The two folder names are the whole digests that `world.log.release.json` holds. The first time, that world is new and empty. Each later start on the same release and core opens the same one.
- **Each world has its own** changes, realms, finer looks, hour and weather, rules' people and list of what could not be done. Nothing is copied from one to another.
- **The server stays the same server.** `world.log.door.json` is shared, so its phrase, password, bans and admin settings hold in every city. Reports and the city's pieces stay beside `--world` too.
- **It still refuses** a file with a missing, unreadable or foreign record. It also refuses to start on a rebuilt release if the `--world` file is itself bound to one, because the flag would hide that world. Start that one without the flag, or name the ordinary world.

**Before you turn it on,** check that every server version that could be started with it knows it: `grep -c separate-building-worlds engine/server.mjs` must not print 0. If something updates the server by itself, stop that before you check. An older `server.mjs` stops with `Unknown option '--separate-building-worlds'` and opens nothing. That is the safe outcome: a server from before the records existed would open your ordinary world on the rebuilt city. So do not take the flag off to get an older version running while the address names a rebuilt release. An older `serve.mjs` ignores flags it does not know, so check `engine/serve.mjs` the same way if you run that. Then stop the server and copy the whole folder.

**What to expect:**

- Each new release and each new server core means another empty world, even if the streets look the same. With the flag on, the notice before an update tells players that the city may start fresh.
- The earlier worlds are an archive. Nobody can enter one until its release and its server core are both back, and nothing guarantees that they will be.
- An address names only its newest release, and [the servers' page](https://github.com/voxelwright/voxelwright/releases/tag/servers) keeps only the last twelve deploys. To open a kept world later, you need a copy of its release folder and the server archive it was made with.
- Nothing is ever removed. Each world can grow to the usual limits (256 MB for each world or realm file, 512 MB of finer looks), so watch the disk.

**To go back** to the ordinary city, point `--release` at an ordinary release and restart. The flag can stay on. To drop the flag, first get back to an ordinary release, then restart without it. The folders in `world.rebuilt/` stay where they are.

### Every flag

| Flag | Default | What |
| --- | --- | --- |
| `--world <file>` | required | The world's file. Everything else the server keeps goes beside it. |
| `--release <address or folder>` | the generated town | The release the world stands on |
| `--master <address>` | none | The master to be listed with. Without one, nobody can find the server. |
| `--name`, `--about` | the kept ones, else `A Village server` and none | What the list shows. A name is cut to 48 characters, an about to 200. |
| `--most <n>` | 8 | The most players at once, 1 to 64 |
| `--private` | off | Not listed: joined by its phrase or code only |
| `--password-file <file>` | none | A password every player must give |
| `--admin-password-file <file>` | none | The password that makes someone an admin |
| `--day-minutes <n>` | 48 | How long a day takes, 5 minutes or more. With 0 the hour stands still. |
| `--hour <h>` | 8 for a new world, else the kept one | The hour it starts at, 0 to 24 (18.5 is half past six in the evening) |
| `--weather <kind>` | `auto`, else the kept one | `auto` changes by itself. `clear`, `overcast`, `fog` or `rain` stays. |
| `--mends <minutes>` | 12 | How long after it was made a hole closes by itself, once nobody is near ([how](/multiplayer#the-city-mends-itself)). With 0 none does. |
| `--ping-port <n>` | none | A UDP port that answers pings, so the list can show how far the server is. The list then also shows the server's address. Open it like the `--ice-ports`. |
| `--port <n>` | 5747 | The world's own HTTP server, on `127.0.0.1` |
| `--ice-ports <a-b>` | any | The UDP ports WebRTC uses |
| `--ice-address <ip>` | every address the machine has | The only addresses an answer names, with commas between them. Set it on a machine with a public address, so whoever asks to join is not told its private ones (a VPN's, a container bridge's). |
| `--asks <n>` | 30 | Requests a second from one player |
| `--up-mb <n>` | 24 | Megabytes one player may send a minute |
| `--columns <n>` | 65536 | Columns of the ground one player may ask about a second |
| `--backlog-mb <n>` | 32 | Megabytes of replies a player asked for and has not read, before they are let go |
| `--things-minute <n>` | 6 | Things one player who is not an admin may make a minute |
| `--changes-minute <n>` | 30 | Changes to things one such player may make a minute |
| `--shots <n>` | 4 | Blasts, fires and balls one such player may set off a second; ten seconds' worth may go at once, and a big blast counts as several |
| `--things <n>` | 40 | Things one such player may have standing |
| `--cells <n>` | 4000000 | Cells one such player may have standing, all told |
| `--reach <n>` | 1200 | How far from where they stand (in 10 cm cells) one such player may make or put a thing |
| `--valet-left <s>` | 120 | How long a player's car stays after they have left, or a street car after its driver has |
| `--valet-idle <s>` | 900 | How long a car nobody touches stays with nobody near it |
| `--valet-minute <n>` | 6 | Cars one player may have the valet bring a minute |
| `--separate-building-worlds` | off | Keeps a world of its own for each release with [rebuilt buildings](#a-world-for-each-rebuilt-city) and each server core |
| `--waiting-per-address <n>` | 2 | Joins from one address that may wait for their hello at once |
| `--release-cache <folder>` | `world.releases/` | Where the city's pieces are kept |
| `--reports <file>` | `world.log.reports.jsonl` | Where pages' reports are kept |
| `--arrive=x,y,z,yaw` | the city's meeting place | Where people arrive, in cells and radians. Give a value that starts with `-` with `=`. |
| `--tiles-most <n>` | 16 | Tiles the world holds beyond its players' own ground |
| `--leave-wait <s>` | 300 | How long players have, after `SIGUSR2`, before the server ends |
| `--ground-wait <ms>` | 3000 | How long a request waits for its ground before it is refused |

A flag the server does not know stops it. That includes the world server's [anchor-zone](/engine#anchor-zones) flags.

## 3. See it listed and join

Ask the master what it lists:

```sh
curl http://127.0.0.1:8790/lobbies
```

```json
{"lobbies":[{"id":"h6wkz2xfky3e","name":"Fern Hollow","about":"bricks and talk","pin":"94869d520e5f…","players":0,"most":8,"locked":false,"since":1795726982}],"next":null}
```

A page joins at the game's address, `https://voxels.world/`, with `?lobbies=1&master=<the master's address>&join=<the phrase>`. It asks the visitor before it goes to a master that a link names. A private server is joined the same way, or with `&lobby=<its code>`. With `?lobbies=1&master=<the master's address>` in the address, **Servers…** in the game's settings lists every server that master lists. One on another release says `Updating`.

The game's page is served over HTTPS, so for anyone else to join, the master must have an `https://` address: put it behind a proxy that ends TLS (step 1), and give that address to the server's `--master` and to the link. A master on plain `http://127.0.0.1` can be reached only from a browser on the same machine, and only where the browser lets an HTTPS page ask this machine: Chrome asks for permission first, and Safari refuses.

Once in, an admin opens the server's console (**F7**, or its name in the corner), chooses **Admin** and gives the admin password. The panel then lists the players with Kick and Ban, the bans with Lift, and controls for the password, the most players, who may build, a message to everyone, and the server's name.

## What is inside

The master archive holds the `village-master` program (static on Linux), this page as `README.md`, the project's `LICENSE` and `NOTICE`, and `THIRD-PARTY.md`, which lists every Rust crate built into the program. The `licenses/` folder holds each crate's own licence files.

The server archive holds:

- `bin/voxelwright-server`, a short script that runs `engine/server.mjs` with the Node in this folder. A symbolic link to it from a folder on your `PATH` works.
- `node/`, Node.js 24.22.3 exactly as nodejs.org builds it, with its licence.
- `engine/`, the 405 files of the engine the server runs, the same as `engine/` in the repository at that commit: its code, its plugins, the compiled core (`page/core.wasm`) and San Francisco's arrival point. Nothing for tests, the city pipeline or drawing the world is included.
- `engine/node_modules/`, its three dependencies and what they need: node-datachannel (WebRTC, with the prebuilt library for this platform) and quickjs, which runs a world's rules in a box.
- `THIRD-PARTY.md` and `licenses/`, the licences of everything above, including the libraries inside node-datachannel's prebuilt library: libdatachannel, libjuice, usrsctp, libsrtp, plog and OpenSSL.

The project's own always-on server and master, with their proxy routes, systemd units and updater, is [services/deploy/play-server](https://github.com/voxelwright/voxelwright/tree/main/services/deploy/play-server).

How strangers share a world, and what a server lets them do, is in the guide: https://github.com/voxelwright/voxelwright/blob/main/guide/multiplayer.md
