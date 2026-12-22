# The play server

One San Francisco that the owner and friends share, always on, behind a password (#2353). It runs on the owner's VPS and is joined at one link that never changes: `https://<host>/`. The public game at voxels.world stays single-player.

| Piece | What it does |
| --- | --- |
| `voxelwright-play.service` | The [dedicated server](../../../guide/hosting.md). Keeps the world in `/var/lib/voxelwright-play`. |
| `voxelwright-master.service` | The [master](../../../guide/master.md), on `127.0.0.1:8790`. |
| `play.caddy` | TLS, the game's page, the join page, and the master's routes a player's page needs. |
| `play.html`, `play.js` | The join page. It finds the running server, asks for a name and opens the game. The game asks for the password. |
| `bundle.mjs` | Puts everything one commit needs into `dist-play/`. |
| `install.sh` | Installs or updates it on the VPS. |

## Who can reach what

- Players need the password. It goes from the game's page to the server over the encrypted WebRTC connection, never through the master or Caddy, and the server keeps only a scrypt hash. Wrong tries are slowed and limited.
- The page and the server's name and player count are public to anyone who has the address. The world is not.
- `GET /host`, where a server registers with the master, is closed from outside. A stranger's server listed beside this one would be handed the password by whoever took it for this one. The game server registers through Caddy's listener on `127.0.0.1:8791`.
- The answer to a join names the VPS's public address only (`--ice-address`), not its Tailscale one.
- The VPS has a public address, so players connect to it directly from home networks, mobile carriers and other countries without STUN or a relay. A network that blocks UDP altogether cannot join.

## Ship a version

The page and the world must stand on the same city release, so they always ship together. From a clean commit, on a machine with the city's data:

```sh
node engine/sf/build.mjs --out dist-sf-play
node scripts/packages.mjs --platforms linux-x64
npm --prefix services/site run build
node services/deploy/assemble.mjs --dev --world-only --realm engine/dist-sf-play
node services/deploy/play-server/bundle.mjs
rsync -a --delete dist-play/ <user>@<vps>:voxelwright-play/
ssh <user>@<vps> sudo voxelwright-play/install.sh
```

The first time, put the two passwords in `/etc/voxelwright-play/password` and `/etc/voxelwright-play/admin-password` (root, mode 0600) and give `install.sh` `--host` and `--address`. Later runs keep those settings.

An update restarts the server: players are dropped and open the link again. What they built is kept. When the city's release has moved, open pages must be loaded again too.

## Look after it

```sh
sudo journalctl -u voxelwright-play -f              # who joins and leaves
sudo systemctl restart voxelwright-play             # after changing /etc/voxelwright-play/password
```

- **Change the password**: write the new one to `/etc/voxelwright-play/password` and restart. The file wins over one set in the game.
- **Go back**: the bundle before this one stays in `/opt/voxelwright-play/bundles`. Run its `install.sh`.
- **Kick, ban, or stop others building**: join, open the server's panel, choose **I am an admin…**, and give the admin password.
- **Limits**: the world's file takes changes up to 256 MB. Feedback sent from the game's page has nowhere to go here: use voxels.world for that.
