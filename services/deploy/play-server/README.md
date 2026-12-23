# The shared server

One San Francisco that the owner and friends share, always on, behind a password (#2353, #2386), and the [master](../../../guide/master.md) that voxels.world finds servers through. Both run on the owner's VPS. The game is voxels.world's own page: friends open `https://voxels.world/<three words>`, or pick the server from the list in the game.

| Piece | What it does |
| --- | --- |
| `voxelwright-play.service`, `run.mjs` | The [dedicated server](../../../guide/hosting.md). Stands on the city release voxels.world has now, and keeps its world in `/var/lib/voxelwright-play`. `run.mjs` starts the version in place, passes on what the updater asks of it, and ends one that stops answering. |
| `voxelwright-master.service` | The master. Pages reach it on `127.0.0.1:8790` through Caddy. Servers say hello on `127.0.0.1:8791`, which only this machine reaches. |
| `front.caddy` | The master's public address and its certificate. The Caddy that already holds the VPS's ports 80 and 443 imports it. |
| `voxelwright-update.timer`, `update.mjs` | Keeps the game server on the version voxels.world is on. |
| `voxelwright-walls.service`, `walls.nft` | Which programs of the VPS may talk to which: an nftables table of its own. |
| `bundle.mjs`, `install.sh` | Put it on the VPS the first time, and after a change to the master or this folder. |

## Who can reach what

- **The list is public.** The server's name, player count, phrase and ping address are shown to anyone who asks the master. The world is not: it needs the password.
- **The password** goes from the game's page to the server over the encrypted WebRTC connection, never through the master or Caddy. The server keeps only a scrypt hash. Wrong tries are slowed and limited.
- **Nobody else can list a server.** `GET /host`, where a server registers, answers only on the private port. A stranger's server beside this one could take its name and be handed the password by whoever mistook it. To let others list theirs is a decision to make, not a flag to flip.
- **Players' own games are shut out.** The master can let a page of the game [host a game itself](../../../guide/master.md#a-page-that-hosts), found by its words alone. That is ready here and closed: Caddy answers 404 at `/host/page`, and the master is given no origin. The owner opens it (below).
- **Caddy passes on** the list, one server's record, `/ice` and a join. Everything else is a 404, and the caller's address is written by Caddy, so the master's limits can't be dodged.
- **The answer to a join** names the VPS's public address only (`--ice-address`), not its private ones. Players connect to it directly over UDP, without STUN or a relay. A network that blocks UDP altogether can't join.
- **What a flood can take** is set in the units: half a core and 128 MB for the master, two cores and 3 GB for the world.
- **The game server reaches the internet and the master, and nothing else.** Strangers' packets reach it and the VPS does other things, so the walls keep it from every other program there and from the private networks the VPS is on. They also keep every program but Caddy from naming callers to the master, and every program but the game server from registering with it.
- **Nothing that is downloaded runs as root.** The game server and the updater each have a user of their own. The updater's may write `/opt/voxelwright-play/servers` and nothing else, and can start or stop nothing: it leaves a note there, and `run.mjs` reads it. `run.mjs`, `update.mjs` and the Node they run on change only with `install.sh`.

## How it stays on voxels.world's version

A page joins only a server on its own city release that speaks its protocol. Production deploys several times a day, so the server follows it, and nobody needs a key to the VPS for that:

1. A production deploy (`.github/workflows/deploy.yml`) packs the server of its commit and adds it to the GitHub Release tagged `servers`, with a small file that gives its SHA-256. The last twelve stay there, so the site can go back to an earlier build and the server goes back with it.
2. Every minute the VPS reads `https://voxels.world/build.json`. When the commit there is new, it downloads that server, checks it, and puts it beside the running one.
3. If pages of the live site can no longer join the running server, it tells its players and starts again within five minutes, or at once when it is empty. Otherwise it waits until nobody is playing.
4. A version has six looks, about six minutes, to show three in a row at which it answers and the master lists it. If it does not, the last good one is put back, and the failed one is tried again an hour later, then two, then four. Just after an install, the version in place has that time before the next one may follow. While the site or the master does not answer, nothing is counted, and nobody is sent out: a server needs both to come up.

If a deploy puts no server out within 20 minutes, the old version starts again on the new city.

What people built is kept across all of this. Someone who gave the password is let back in without it.

## Put it on the VPS

From a clean commit of main:

```sh
node scripts/packages.mjs --platforms linux-x64
node services/deploy/play-server/bundle.mjs
rsync -a --delete dist-play/ <user>@<vps>:voxelwright-play/
ssh <user>@<vps> "cd voxelwright-play && sudo ./install.sh --master-host <master's name> --address <public IPv4>"
```

First put two passwords in `/etc/voxelwright-play/password` and `/etc/voxelwright-play/admin-password` (root, mode 0600), and point the master's DNS name at the VPS, unproxied. Later runs keep the settings. If the public Caddy is not the stock one, name its file and unit with `--front` and `--front-service`: the installer adds one `import` line to that Caddyfile, checks it, and restarts its service, which interrupts the other sites there for a moment. Later runs leave it alone unless an address changed. `--host` names an address the server had before: it then redirects to the server's link.

It is all or nothing. If the new server does not come up, if the master can't be reached at its public name or shows a stranger more than the list, or if a site that Caddy already had stops answering as it did, the installer puts everything back as it was and says why. With ufw on, it opens the players' UDP ports, and it stops before changing anything if a rule there is against them.

The site knows the master by `WORLD_MASTER` in [`public-routes.mjs`](../public-routes.mjs).

`smoke.mjs` has two browsers join, from the link to seeing each other: on this machine before anything ships, or against the live one. With `--ride` they also have a car brought, drive a street in it together and hand over the wheel. Its first lines say how to run it.

## Look after it

```sh
sudo journalctl -u voxelwright-play -f              # who joins and leaves
sudo journalctl -u voxelwright-update               # what it did about each deploy
sudo -u vwupdate /opt/voxelwright-play/ops/node /opt/voxelwright-play/ops/update.mjs --status
```

- **Change the password**: write the new one to `/etc/voxelwright-play/password` and run `sudo systemctl restart voxelwright-play`. The file wins over one set in the game.
- **Hold a version**: `sudo systemctl stop voxelwright-update.timer`. Pages can join until the site moves to another city release.
- **Keep `/etc/voxelwright-play/phrase-key`**: the links friends have are made from it and from the server's own file.
- **Kick, ban, or stop others building**: join, open the server's panel, choose **Admin**, and give the admin password.
- **Let players host from their own page**, the owner's decision: `sudo ./install.sh --page-origins "https://voxels.world"` in the bundle's folder. It opens Caddy's route and the master's switch together, and later runs keep it. `--page-origins ""` closes both. Either way the route changes, so a public Caddy whose unit has no reload is restarted once, which interrupts the other sites there for a moment. At most 200 such games, 2 from one address, of 8 players each, and none takes the server's place. Two homes find each other through the game server's ping port, which answers STUN (20 a second for one address, 200 in all): the installer names it to the master for these games alone (`--page-ice`).
- **Limits**: the world's file takes changes up to 256 MB.
