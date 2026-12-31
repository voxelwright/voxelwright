# The shared server

One San Francisco that the owner and friends share, always on, behind a password (#2353, #2386), and the [master](../../../guide/master.md) that voxels.world finds servers through. Both run on the owner's VPS. The game is voxels.world's own page: friends open `https://voxels.world/<three words>`, or pick the server from the list in the game.

| Piece | What it does |
| --- | --- |
| `voxelwright-play.service`, `run.ts` | The [dedicated server](../../../guide/hosting.md). Stands on the city release voxels.world has now, and keeps its world in `/var/lib/voxelwright-play`. `run.ts` starts the version in place, passes on what the updater asks of it, and ends one that stops answering. |
| `voxelwright-master.service` | The master. Pages reach it on `127.0.0.1:8790` through Caddy. Servers say hello on `127.0.0.1:8791`, which only this machine reaches. |
| `front.caddy` | The master's public address and its certificate. The Caddy that already holds the VPS's ports 80 and 443 imports it. |
| `voxelwright-update.timer`, `update.ts` | Keeps the game server on the version voxels.world is on. |
| `voxelwright-walls.service`, `walls.nft` | Which programs of the VPS may talk to which: an nftables table of its own. |
| `bundle.ts`, `install.sh` | Put it on the VPS the first time, and after a change to the master or this folder. |

## Who can reach what

- **The list is public.** The server's name, player count, phrase and ping address are shown to anyone who asks the master. The world is not: it needs the password.
- **The password** goes from the game's page to the server over the encrypted WebRTC connection, never through the master or Caddy. The server keeps only a scrypt hash. Wrong tries are slowed and limited.
- **Nobody else can list a server.** `GET /host`, where a server registers, answers only on the private port. A stranger's server beside this one could take its name and be handed the password by whoever mistook it. To let others list theirs is a decision to make, not a flag to flip.
- **Players' own games are shut out.** The master can let a page of the game [host a game itself](../../../guide/master.md#a-page-that-hosts), found by its words alone. That is ready here and closed: Caddy answers 404 at `/host/page`, and the master is given no origin. The owner opens it (below).
- **Caddy passes on** the list, one server's record, `/ice` and a join. Everything else is a 404, and the caller's address is written by Caddy, so the master's limits can't be dodged.
- **The answer to a join** names the VPS's public address only (`--ice-address`), not its private ones. Players connect to it directly over UDP, without STUN or a relay. A network that blocks UDP altogether can't join.
- **What a flood can take** is set in the units: half a core and 128 MB for the master, two cores and 3 GB for the world.
- **The game server reaches the internet and the master, and nothing else.** Strangers' packets reach it and the VPS does other things, so the walls keep it from every other program there and from the private networks the VPS is on. They also keep every program but Caddy from naming callers to the master, and every program but the game server from registering with it.
- **Nothing that is downloaded runs as root.** The game server and the updater each have a user of their own. The updater's may write `/opt/voxelwright-play/servers` and nothing else, and can start or stop nothing: it leaves a note there, and `run.ts` reads it. `run.ts`, `update.ts` and the Node they run on change only with `install.sh`.

## How it stays on voxels.world's version

A page joins only a server on its own city release that speaks its protocol. Production deploys several times a day, so the server follows it, and nobody needs a key to the VPS for that:

1. A production deploy (`.github/workflows/deploy.yml`) packs the server of its commit and adds it to the GitHub Release tagged `servers`, with a small file that gives its SHA-256 and that of the core in it. The last twelve stay there, so the site can go back to an earlier build and the server goes back with it.
2. Every minute the VPS reads `https://voxels.world/build.json`. When the commit there is new, it downloads that server, checks it, and puts it beside the running one.
3. If pages of the live site can no longer join the running server, it tells its players and starts again within five minutes, or at once when it is empty. Otherwise it waits until nobody is playing.
4. A version has six looks, about six minutes, to show three in a row at which it answers and the master lists it. If it does not, the last good one is put back, and the failed one is tried again an hour later, then two, then four. Just after an install, the version in place has that time before the next one may follow. While the site or the master does not answer, nothing is counted, and nobody is sent out: a server needs both to come up.

If a deploy puts no server out within 20 minutes, the old version starts again on the new city.

**A city with [rebuilt buildings](../../../guide/hosting.md#rebuilt-buildings) names the one server core that may stand on it.** The updater reads that name (`buildings.serverCoreSha256`) from the city's manifest, once it has checked the manifest against the release's digest. Then:

- It puts no server with another core in place, not even the last good one after a failed start. Where a version's deploy didn't name its core, the updater reads it from that version's files. If there is none to read, it counts as another.
- It does nothing at all for such a city unless the unit's last start had `--separate-building-worlds`: no server is put in place and none is told to end, so players get no notice. `run.ts` writes that down at each start from the arguments it passes on. Ordinary cities don't need the flag.
- Until the right server is there, the running one stays up on its old city, for as long as that takes. Pages of the new city can't join it. If it ends in that time, nothing can start until the right server comes or the site goes back.
- If the right server fails its six looks and the last good one has another core, the failed one stays in place. The next deploy, another archive of the same build, or the site going back then takes its place.
- If the site's `current.json` or that manifest is missing or wrong, it changes nothing and counts nothing against any version.

On ordinary cities, what people built is there again after all of this. On rebuilt ones it is [only kept on the disk](#before-the-site-moves-to-rebuilt-buildings). Someone who gave the password is let back in without it.

## Put it on the VPS

From a clean commit of main:

```sh
node scripts/packages.ts --platforms linux-x64
node services/deploy/play-server/bundle.ts
rsync -a --delete dist-play/ <user>@<vps>:voxelwright-play/
ssh <user>@<vps> "cd voxelwright-play && sudo ./install.sh --master-host <master's name> --address <public IPv4>"
```

First put two passwords in `/etc/voxelwright-play/password` and `/etc/voxelwright-play/admin-password` (root, mode 0600), and point the master's DNS name at the VPS, unproxied. Later runs keep the settings. If the public Caddy is not the stock one, name its file and unit with `--front` and `--front-service`: the installer adds one `import` line to that Caddyfile, checks it, and restarts its service, which interrupts the other sites there for a moment. Later runs leave it alone unless an address changed. `--host` names an address the server had before: it then redirects to the server's link.

It is all or nothing. If the new server does not come up, if the master can't be reached at its public name or shows a stranger more than the list, or if a site that Caddy already had stops answering as it did, the installer puts everything back as it was and says why. With ufw on, it opens the players' UDP ports, and it stops before changing anything if a rule there is against them.

The site knows the master by `WORLD_MASTER` in [`public-routes.ts`](../public-routes.ts).

`smoke.ts` has two browsers join, from the link to seeing each other: on this machine before anything ships, or against the live one. With `--ride` they also have a car brought, drive a street in it together and hand over the wheel. Its first lines say how to run it.

## Before the site moves to rebuilt buildings

Use **one running play server**. The updater checks that the master lists just that server. Two servers on one world path can overwrite each other's door settings, even if their city releases differ. A second live city needs a different master, world path and ports.

Keep the same release and server core for the duration of a trial if players need their edits on every visit. Keep a restorable copy of both alongside the backup. Rolling the site forward to a different city starts a fresh world.

A city release with [rebuilt buildings](../../../guide/hosting.md#rebuilt-buildings) does not open a world made in another city. The unit names one world file, so without a change the server would stop at its next start there. The server's `--separate-building-worlds` flag gives it [a world for each such city](../../../guide/hosting.md#a-world-for-each-rebuilt-city) and leaves the ordinary one closed. The unit does not have the flag, and no deploy or install adds it. Do all of this **before** `https://voxels.world/current.json` names a rebuilt release:

1. **Install a bundle with the updater that reads cores and checks the flag.** No deploy changes `update.ts` or `run.ts`, only `install.sh` does. `grep -c APART /opt/voxelwright-play/ops/{update,run}.ts` must not print 0 for either. An install from before these were TypeScript has `update.mjs` and `run.mjs` instead: grep those there. An older updater would start whatever server it has on the rebuilt city.
2. **Stop the updater, then check the versions.** Stop its timer and its service: a look that has begun can still change what is in place.

   ```sh
   sudo systemctl stop voxelwright-update.timer voxelwright-update.service
   ```

   Look at `inPlace` and `lastGood` in `--status` (below). Both must be set, and this must not print 0 for either:

   ```sh
   grep -c separate-building-worlds /opt/voxelwright-play/servers/<commit>/engine/server.ts
   ```

   A version from before the server was TypeScript has only `engine/server.mjs`: grep that there. Where both are present, `server.mjs` just starts `server.ts` and prints 0.

   If one is not set or prints 0, start the timer again, wait for a newer version to become the last good one, and repeat this step.
3. **Copy the world**, with the updater still stopped:

   ```sh
   sudo systemctl stop voxelwright-play
   sudo cp -a /var/lib/voxelwright-play /var/lib/voxelwright-play-before
   ```

4. **Add the flag in a drop-in.** Run `sudo systemctl edit voxelwright-play` and write `[Service]`, an empty `ExecStart=`, then the unit's whole `ExecStart=` command with `--separate-building-worlds` at the end. `install.sh` leaves a drop-in alone, but the drop-in also hides any later change to that command, so compare the two after each install. A drop-in from before `run.ts` names `ops/run.mjs`. It goes on working, because `install.sh` keeps the old `run.mjs` and `update.mjs` while a unit starts either, and says so. Change it to `ops/run.ts`, restart the server, and run `install.sh` again to remove them.
5. **Start it on the ordinary city.** Run `sudo systemctl start voxelwright-play voxelwright-update.timer`. The journal must name `/var/lib/voxelwright-play/world.log` as the shared world, and what people built must be there.
6. **Check that the updater sees the flag.** `--status` must print `"separateWorlds": true`. `false` means the last start did not have it, so go back to step 4. `null` means nothing has started since the service was last stopped.

`separateWorlds` is about the last start, not the unit file. After any change to the drop-in, restart the server and look again.

Only then may the site change its release. The journal then says `rebuilt buildings: their world is kept apart`, and names the file under `world.rebuilt/`.

**What is kept.** The ordinary world, its realms and everything named after them are not opened or written while the site is on a rebuilt city. The phrase, password, bans and admin settings hold in every city, so friends' links keep working.

**What friends will notice.** A rebuilt city starts with nothing built. So does each later rebuilt release, and a changed server core always makes a new one, even if the streets look the same. With the flag on, the server tells players so before it starts again.

**The earlier worlds are an archive, not a promise.** They stay on the disk, but nobody can enter one until its release and its server core are both live again. The servers' page keeps only the last twelve deploys, and the VPS only the versions it uses, so that build may be gone. To be able to open a world later, save its server's archive and a copy of its city release before they go. Nothing removes the worlds themselves: check `sudo du -sh /var/lib/voxelwright-play/world.rebuilt` now and then.

**To get back:**

- **To the ordinary city:** put the site back on a build with an ordinary release. The updater follows, and the ordinary world opens as it was. Leave the flag on.
- **To an earlier rebuilt city:** put the site back on that build. Its world opens again if that build's server is still published, or still on the VPS.
- **To a build from before the flag:** its server stops with `Unknown option '--separate-building-worlds'` and opens nothing. After about six looks the updater puts the last good version back, and it tries the older one again an hour later, then two, then four. Once the good one is back, hold the version to avoid those gaps.
- **To run without the flag:** only once the site is on an ordinary release. Stop the timer, `voxelwright-update.service` and the server, take the flag out with `sudo systemctl edit voxelwright-play`, and start the server and the timer. Never remove the flag to get an older server up on a rebuilt release: one from before the records existed opens the ordinary world there and puts its holes and walls in the wrong places.
- **If the ordinary world is ever in doubt:** stop all three, move `/var/lib/voxelwright-play` aside, and copy `/var/lib/voxelwright-play-before` back with `cp -a`.

## Look after it

```sh
sudo journalctl -u voxelwright-play -f              # who joins and leaves
sudo journalctl -u voxelwright-update               # what it did about each deploy
sudo -u vwupdate /opt/voxelwright-play/ops/node /opt/voxelwright-play/ops/update.ts --status
```

- **Change the password**: write the new one to `/etc/voxelwright-play/password` and run `sudo systemctl restart voxelwright-play`. The file wins over one set in the game.
- **Hold a version**: `sudo systemctl stop voxelwright-update.timer voxelwright-update.service`. Pages can join until the site moves to another city release.
- **Keep `/etc/voxelwright-play/phrase-key`**: the links friends have are made from it and from the server's own file.
- **Kick, ban, or stop others building**: join, open the server's panel, choose **Admin**, and give the admin password.
- **Let players host from their own page**, the owner's decision: `sudo ./install.sh --page-origins "https://voxels.world"` in the bundle's folder. It opens Caddy's route and the master's switch together, and later runs keep it. `--page-origins ""` closes both. Either way the route changes, so a public Caddy whose unit has no reload is restarted once, which interrupts the other sites there for a moment. At most 200 such games, 2 from one address, of 8 players each, and none takes the server's place. Two homes find each other through the game server's ping port, which answers STUN (20 a second for one address, 200 in all): the installer names it to the master for these games alone (`--page-ice`).
- **Limits**: the world's file takes changes up to 256 MB.
