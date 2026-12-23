---
title: Playing together
description: How strangers share one world. A dedicated server holds it, a master introduces pages to it, and WebRTC data channels carry the game.
---

The public game finds servers through one master, which its deploy names ([deploy README](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/README.md)); with none named it is single-player. A page of the development build may join through any master its address names, which is what this guide shows. The project's own password-protected server is [the shared server](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/play-server/README.md).

A world that several people share lives on one machine, in a **dedicated server** that someone runs ([engine/server.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/server.mjs)). Other people's pages find it through a **master server** and then talk to it directly over WebRTC data channels. The site itself runs no game servers, and the master never carries the game.

## The pieces

```mermaid
flowchart LR
  P["A visitor's page"]
  M["Master<br/>village-master"]
  subgraph H["The host's machine: one process"]
    D["The door<br/>door.mjs"]
    S["The world server<br/>serve.mjs on 127.0.0.1"]
    W["The world<br/>world.mjs"]
  end
  P -- "HTTPS: the list, one offer, one answer" --> M
  D -- "WebSocket: hello, offers, answers" --> M
  P <-. "WebRTC data channels: ctl, up, down" .-> D
  D -- "HTTP, rebuilt route by route" --> S
  S --- W
```

| Piece | What it does |
| --- | --- |
| [engine/server.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/server.mjs) | Starts the world server and the door in one process. Stop it and both stop. |
| [engine/door.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/door.mjs) | Answers each page's offer, checks who it is, and passes a fixed list of requests to the world. Nothing else from outside reaches the world. |
| [engine/ping.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/ping.mjs) | With `--ping-port`, answers STUN Binding requests on a UDP port of its own, so a page can time a round trip before it joins. |
| [engine/serve.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/serve.mjs) with `--world` | Keeps the world in a file and streams what happens in it. It listens on `127.0.0.1` only. |
| [engine/world.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/world.mjs) | The one copy of the core that decides what happens. Pages apply only what it says, in its order. |
| [master/](https://github.com/voxelwright/voxelwright/tree/main/services/master) | Lists lobbies and passes one whole offer and one whole answer for each join. See [the master](/master). |
| [engine/page/door.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/door.ts) | The page's end: joins a lobby and gives the rest of the page a `fetch` that goes through the door. |
| [engine/page/lobbies.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/lobbies.ts) | The **Servers** screens: the list, the card a friend's link opens, the invite, and coming back after a dropped line. An admin's controls are in `lobbies-admin.ts`. |
| [engine/page/latency.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/latency.ts) | Times a server from the page, with no join. |
| [engine/page/join-link.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/join-link.ts) | Reads a phrase, a link or a code, and keeps what a join needs over a page load. |
| [engine/page/wire.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/wire.ts) | What both ends share: the protocol number, message sizes, the signed words and the gathering deadline. |
| [engine/page/door-clock.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/door-clock.ts) | Keeps the server's time on the page, from the answers to its pings. |
| [engine/page/world-sky.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/world-sky.ts), [engine/serve/sky.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/serve/sky.mjs) | The one sky of a server: what the hour and the weather are at a time, and the record the server keeps. `shared-sky.ts` puts it on a page. |
| [engine/page/person-track.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/person-track.ts) | Draws everyone else a little in the past, between the places the server told. |
| [engine/page/body-track.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/body-track.ts) | Draws cars and other loose bodies between the places the server told, and the car you drive on from its last. |
| [engine/page/lateness.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/lateness.ts) | How late the line is, for both. |

A page can't host a world. The **Host a server** view in the Servers panel shows the command that starts a dedicated server. The game offers it only where the master takes servers from players. [Host a server](/hosting) covers running one from an archive.

There is a second, trusted way to share: `serve.mjs --world <file>` alone keeps one shared world that any page it serves joins with `?shared=1`. Those pages come from the same machine (or the owner's tailnet) and talk to the world server directly, with no door. Everything below is about strangers.

## A join

```mermaid
sequenceDiagram
  participant P as Page
  participant M as Master
  participant D as Door
  participant S as World server
  D->>M: GET /host (WebSocket), hello {proto, name, pin, most, ...}
  M-->>D: welcome {id, code}
  P->>M: GET /lobbies/<id or code>
  M-->>P: the lobby's record, with its pin
  Note over P: refuses here if the pin is not this page's release
  P->>M: GET /ice
  M-->>P: {iceServers}
  Note over P: makes ctl, down, up channels, an offer, gathers candidates
  P->>M: POST /lobbies/<id>/join {sdp}
  M->>D: offer {n, sdp}
  Note over D: checks the offer, takes a place, answers
  D->>M: answer {n, sdp} or refuse {n, why}
  M-->>P: {sdp}, or 409 {why}
  P-->>D: ICE and DTLS, then the three channels open
  P->>D: ctl: hello {proto, pin, name, key, sig, password?}
  Note over D: checks proto, pin, signature, bans, room, password
  D-->>P: ctl: welcome {you, name, spot, got, server}
  P->>D: up: GET /world/stream
  D->>S: GET /world/stream
  S-->>D: frames
  D-->>P: down: frames
```

Signalling is whole-offer: each side gathers its candidates before it sends anything, so a join is one request to the master. Gathering stops at `complete`, or once a server-reflexive candidate has come and 300 ms pass with no new one, or at 3 s. With no STUN server it stops 600 ms after the last candidate (`gathered` in `wire.ts`). Why WebRTC and not WebTransport is in [the lobby-transport skill](https://github.com/voxelwright/voxelwright/blob/main/.agents/skills/lobby-transport/SKILL.md).

A page in a lobby draws its own release's tiles and asks the server only for the world: what is kept, what happens, and what people do.

## Who someone is

A page keeps one **ECDSA P-256** key pair in IndexedDB (database `village-door`), made non-extractable, so its private half can't be read out. Where nothing can be kept (some private windows), it makes a new pair each time.

The hello carries the public key (SPKI, base64) and a signature (SHA-256, IEEE P1363, base64) over these words:

```text
village-door-1 <the DTLS fingerprint of this connection, upper case>
```

The fingerprint is the server's own, from its answer. A signature is good on that one connection only, so no server can replay it to another.

The door answers with `you`: `v` and 9 hex characters of an HMAC-SHA256 of the key under a secret only this server holds. The same browser is the same `you` every time it comes back to this server, and different on every other server. From then on, the door writes `by` (and, for `here`, the name) into every request the connection makes, so a page can't act as someone else. The same key from a second page closes the first.

A name is text someone typed. The door removes invisible and direction-changing characters and `/`, keeps 24 characters, and tells two look-alike names apart as `Ada (2)`.

## The door

The door decides everything a stranger's page can do. It is [engine/door.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/door.mjs), and its header describes the wire.

### Before the hello

| Check | What happens |
| --- | --- |
| The offer is a data-channel offer: `v=0`, an `m=application` line, a SHA-256 fingerprint, an ICE ufrag and password, at most 16,384 bytes | Otherwise refused at once: "that is not an offer". |
| An address in the offer's candidates is banned by address | Refused: "you are banned from this server". |
| A place is free: fewer than 8 joins waiting, and a UDP port free when `--ice-ports` is set | If not, it lets go of a waiting join that has had its chance. With none to let go, it waits up to 3 s in arrival order, then refuses: "the server is busy". |
| The join says hello within 8 s of being placed | Otherwise it is closed. |
| One address has at most `--waiting-per-address` (2) joins waiting | Past that, the join from that address that has been silent longest is let go. |

A waiting join is let go in this order: one already refused, then one not connected 3 s after its answer left, then one from the address with the most joins waiting, then the one silent the longest. A join is never let go before it could have said hello (its channels open for 500 ms, or 2 s after its answer left). Joins that say nothing can't keep a door shut.

The door groups addresses for saved bans and limits: IPv4 as it is, IPv4-mapped IPv6 as its IPv4, and any other IPv6 address by its /56 (`addressKey`). For the per-address limits and the hello's ban check, the address comes from the connection's selected candidate pair, never from what the offer says. A hello or admin login waits for a fresh join attempt if the selected address is unavailable. The lobby shares a budget of 24 password checks per minute across addresses, with successful checks refunded. Only the early ban refusal above reads the offer's candidates, because nothing else is known yet.

### The hello

In order: the protocol is the server's own (`PROTO` in `wire.ts`); the pin is this server's release (or `town`); the signature verifies; neither `you` nor the address is banned; there is room (`--most`, unless this person is already here); the password matches, if the server has one and this person has not given it before. Bans and room are checked again just before admission, so two hellos at once can't both take the last place.

Each try at a password (the server's or the admin's) is counted before it is checked, for that connection and that address. The next try waits 2 s, doubling to 30 s, and tries from one address are checked one after another, so friends who join together from one home are not taken for guesses. A wrong admin password is answered a second late. Passwords are kept as scrypt hashes, compared in constant time, never logged and never sent to the master.

Who has given the password is kept by a hash of their key (the last 500 people), so a friend who comes back from the same browser is not asked again. Their page proves its key on every join. A changed password forgets everyone, and a kick or a ban forgets that person.

### What passes

Only the routes in `ROUTES` pass. The door matches the path whole, rebuilds the address from the table, and keeps only the query names the route takes. Any other path is a 404.

| Who | What |
| --- | --- |
| Everyone let in | Read the stream (`GET /world/stream`, rules without their sources). Say where they are (believed [as far as anybody can go](#how-far-a-place-is-believed)), which body they wear and which emote they are doing (`here`, each telling numbered by the page's clock so that an overtaken or runaway one is not heard; the world takes only the names the emote wheel offers, `engine/page/emotes.ts`), talk (`say`), play what a rule offers (`act`, `pick`), drive only what they ride, from the driver's seat (`drive`), have a car of their own brought or mended (`valet`), and go passive or leave it (`passive`). Ask about the world: `at`, `look`, `tops`, `things`, `realm`, `ground`, `rules` without sources, and a living thing's fine look. |
| Builders (everyone, or admins only, as an admin sets) | Change the world by hand: `POST /world/ask` (blasts, fire, balls, bricks, made things, holding and throwing) and `POST /world/fine`. |
| Admins only | Rules put in, changed or taken out, and the realm's record (`POST /world/ask` with `rule`, `unrule` or `realm`). Rules' sources, gaps, realms made and taken out, plugins and the core read again. |
| Nobody | Voicing the world's people (`/world/minds`, `/world/mind`), which would spend the host's model on a stranger's behalf. Seats for agents (`join`, `walk` and the rest), tiles (`/release/`, `/bay/`), pages and plugins' page sides, `/report`, [anchor zones](/engine#anchor-zones) (`/world/anchors`), [mending](#the-city-mends-itself) (`/world/mends`), and other realms. |

### Limits

Each connection has its own pools, under the ones the world server keeps for everyone. The first four are flags of `server.mjs`.

| Limit | Default |
| --- | --- |
| Requests a second (`--asks`) | 30 |
| Bytes sent a minute (`--up-mb`) | 24 MB |
| Columns of `/world/tops` a second (`--columns`) | 65,536 |
| Replies asked for and not read (`--backlog-mb`) | 32 MB, then the connection is closed |
| A second, by route | 15 asks, 15 `here`, 10 `act` and `pick`, 3 `say`, 12 `drive`, 20 questions, 3 `valet`, 20 `ctl` messages (`{got}` apart: 200 in 10 seconds) |
| Streams | 1 at a time, 2 opens in 10 s |
| Fine looks sent | 4 a minute, 16 MB each |
| Request bodies | 8 MB |
| Requests in flight | 8 |

A page keeps itself under the `drive` limit. While a stick or trigger is moving, it sends the newest position about nine times a second and never queues the ones between. Letting go, or a jump of half an axis or more, goes out in the same frame. If the server refuses a release or doesn't answer, the page sends it again until it is taken or the driver wants something else. A roll or a jump the door refuses as too fast is asked for again; one that gets no answer is not, since it may have happened. Leaving the car drops whatever was waiting. The timing is in `kits/vehicles/living/drive-pace.ts`, and `node kits/test/drive-pace.mjs` checks it against the door's own numbers. A car in a world of the page's own is still told on every frame.

**A page on a poor line is sent the newest places, and everything else.** Where bodies and people are is not queued with the rest. The newest place of each waits outside the queue while the line is behind, and takes the place of the one that waited. What is said once is always sent, in order: what was built and broken, chat, blows, and the strikes that ride in the same frame as places. A body that comes to rest is told of once, so its last place is kept until it is sent, and one that is taken out leaves none behind. The code is `engine/serve/newest.mjs`, used by the door and by the world's own stream, and `node engine/test/all.mjs --only newest-pose` checks it.

A page gets places about 30 times a second through the door (`PLACES_EVERY`). The door knows how far behind its line is because the page says so: at most every 100 ms, and only while more comes, it sends how many bytes of the stream have come (`{got}` on `ctl`). The door keeps when each stretch of bytes went. Places wait while the oldest byte the page has not got is 150 ms older than the quickest that any was confirmed (`Line` in `newest.mjs`). No speed is worked out, and once the page has caught up nothing of it is remembered. A page from before this, which says nothing, gets places when the transport says nothing waits. That comes late, because the transport hides the first 256 KB (`UNSEEN`).

Each frame of places carries the time of the world's step it is of: the second word of its head is the server's clock in ms, its low 32 bits, and never 0. What was held and is sent together carries the time of the newest in it. The solver goes in whole steps of 1/120 s, so the time is that of its last whole step (`leftOver` in `engine/rules/sampled.mjs`). [Cars](#where-cars-are-drawn) are drawn by it.

The door closes a page that takes nothing for 15 s, and one that sends nothing for 15 s (`SILENT` in `engine/door.mjs`). The world's server lets go of a reader once 64 MB have gathered for it beyond what it was sent on joining (one ask may be 8 MB, and is told twice at once), and the door then tells that page it fell too far behind. Pages ping every 2 s (`engine/page/door.ts`).

### How far a place is believed

What may be built or boarded goes by how near someone is, and their own page says where they are. So the world holds a stranger's word to how fast anybody can really go here ([engine/rules/honest-place.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/honest-place.mjs), which lists each speed and where it is set). Each person has a bucket for each way they move. It fills with time, and a telling further off than what is in it is not taken.

| | Fills at | Holds |
| --- | --- | --- |
| Along the ground | 90 m/s (a jetpack's boost is 78, the fastest car's 84) | 190 m |
| Up | 95 m/s | 220 m |
| Down | 160 m/s (a fall from 1,200 m ends at 153) | 370 m |

What it holds is for a line that stood still: the tellings of 2.3 s may come all at once.

- **Going far at once is said.** Each telling carries `travel`, a number the page changes when its person is set down elsewhere: by the map, by the hospital or the police, by loading the page again. The page finds this out from its own last two tellings, so nothing that moves a player has to say it. The world grants it once in 10 s. What it knows the reason of is not counted: the arrival, the first place after it (within 30 s), and the hospital after a fall that the world saw. So a player who is taken to the hospital and goes straight back to their car by the map can get in.
- **Held.** A place that is not taken leaves the person where they were for everyone. The answer to `here` says where that is (`{at, held: true}`), and the door measures `--reach` from there. The player is not moved. Their page says `travel` next, so someone whose line stood still for longer is back in step at the next telling. If they had travelled in the last 10 s, it is when those are over at the latest. Until then a seat is refused, and the page says that the city is still catching up with where they are. `engine.refused` on a page counts these.
- **Nearness.** For 3 s after an arrival or a travel, and while someone is held, `places.honest(by, now)` in `engine/world.mjs` is false. Whatever grants something for being near should ask it. A hit on another player does.
- **Not judged:** admins, pages of a world with no door, and whoever the world moves itself. A rider is where the world has their car.
- A page from before this says no `travel`: a far jump of its is taken for one. While the eye comes down from the map, a page says its person is where they last stood.
- **Not a bound on a throw.** Somebody thrown at 184 m/s was believed for 529 m: the bucket holds the first two seconds of it, and the `travel` that follows a held place grants the rest. It is against somebody who says they are far away, with room for a poor line. What may throw a person is bounded where it is given, below.

### What a blow gives a person

Someone's own page moves their body, so the world only tells it how fast a blow sends them off (`blow.push`). It finds that with a ghost of them in its core, which stands still until the page's next word. A car driven into it is therefore still driving into it at the next step, 120 times a second, and the core says a speed each time. All of that is one blow: [engine/rules/shoves.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/shoves.mjs) tells the page the hardest step of it once, and what touches them within 400 ms of that adds only what they do not have yet. Told one by one, a car at 18 m/s gave eleven times its own speed.

The page has a bound of its own as well. However it is told, all the pushes of one second send its person along the ground no faster than 84 m/s, which is the fastest car. Falls, the jetpack and their own legs are not counted. `node engine/test/shoves.mjs` drives a car into somebody in the world's core and measures how far they fly.

### Making, and whose things are whose

For anyone who is not an admin, the door puts `as` on each ask, and the world server (`stranger` in `serve.mjs`) holds the ask to it. Another person's thing is not theirs to take out, change, remake, bring to life or pick up. The door counts by `you`, so joining again starts nothing afresh.

| What one person may make | Default |
| --- | --- |
| Things made a minute (`--things-minute`) | 6 |
| Changes to things a minute (`--changes-minute`) | 30 |
| Shots a second (`--shots`): blasts, fires and balls | 4, and ten seconds' worth at once |
| Things standing (`--things`) | 40 |
| Cells standing, all told (`--cells`) | 4,000,000 |
| How far from where the world has them (`--reach`) | 1,200 cells (120 m) |
| One thing's side | 256 cells, 96 for a living thing |
| One thing's record | 40,960 UTF-8 bytes of JSON (controls up to 32,768 UTF-8 bytes, including validated same-origin HMS1/HSK1 descriptors) |

Before a page asks its model for anything, it asks the door whether it may make (`{n, may: 'make'}`). Strangers place cells as recorded things. Picking up, putting down and throwing a thing count as changes, because the world keeps each for good.

A blast, a fire or a ball counts as a shot, and a big blast as more than one: up to 12 cells in radius it is one, 24 is four, and 40, the most there is, is twelve (`shotCost` in `door.mjs`). They must start within reach.

**Cars stop no blast.** Whatever lives, whoever's it is and wherever it stands, is a body in the street: a blast throws it and hurts it. **What someone else has built is not yours to break.** A blast is refused (403) where it would reach their recorded cells, and so are a fire and a ball. The reach has a margin: sparks and fires are taken to run on 30 cells (3 m) from where they are lit, and a ball is followed along its whole way through the air (`engine/serve/blast-reach.mjs`, checked by `node engine/test/all.mjs --only blast-reach`). The margin is a rule of thumb, not a wall: a fire that finds its way along wood or leaves, or a building brought down beside someone's thing, can still reach it.

**Weapons.** What a person's guns, laser and blade do goes to the world as `{"by", "shots": [...]}` (`engine/rules/shots.mjs` has every kind and its bounds, `engine/page/fired.ts` sends them). The first shot goes at once and the rest are folded: about four asks a second however fast the gun, two of them unanswered at most, and no trigger waits for an answer. Eight rounds count as one shot against `--shots`. The world's process does them with the calls a page alone makes (`engine/rules/shooting.mjs`), so one hole opens for everyone, and it writes dents, shot windows and flat tyres into the car's record, whoever's car it is. Each page draws the rest itself: the shooter sees flash, streak and sparks at once, and everyone else has the flash, the streak and the bang from the person who fires (`friends-fire.ts`, below) and is sent the shots (frame `SHOTS`, never kept) for where they land and for the laser (`combat-shared.ts`). Each effect belongs to one of the two, so nothing is seen or heard twice; `weapon-shots` counts them. A rocket's fireball shows to whoever fired it at once, and its crater comes with the world's answer.

A shot leaves from within 30 m of where its page says it is, and a rocket's crater may be four times `--reach` away. A wave, a fire or a blade that would reach what someone else built is left out. For a round or a laser whose line meets it, the world looks whether something else stands in the way first. (A beam thrown back by a mirror is not followed.) `node engine/test/all.mjs --only weapon-shots` checks all of this against a real server, and `together-blasts` with two players in the city. Not yet together: ropes, the Cleave and winding time back.

**Hurting each other.** Players can hurt each other everywhere, unless one of them is passive. The page of whoever fires sees the hit, and shows its mark and its burst at once. It says whom it hit in the same ask, `"hits": [...]`, or in one of its own for a blade (`engine/rules/shots.mjs` has the shape, and the one table of what a hit costs by weapon and part of the body). The world decides (`engine/rules/hits.mjs`), and nothing else hurts anybody. Whoever hosts from their own machine is held to the same rule as everyone.

Pages draw each other 150 to 300 ms in the past, so a hit carries when it was fired and as of when its page was drawing them. The second is right even where the page's clock is half a second out, because figures are drawn by the times the world told; only then is it held to the world's own clock. The world keeps where each person was for the last second and a half. It looks for them where they were then, 50 ms either way, and takes nothing seen over 600 ms ago (except of somebody in a car that stands, of which nothing new is told). The line must pass within 90 cm of the middle of their body, so 1.5 m beside somebody never hits. It must start in the hand of whoever fired, with no wall between, and no cell of the world may stand in its way up to the body itself, for a round, the laser and the blade alike. The page asks the same of a blade before it says that it hit. Cars in the way are the page's word: the world does not look for them. Riders with no roof over them are met as people on foot are, the others by their car: a line through it hits whoever it passes within half a metre of, from their seat up to their head. The gun is beside the eye, so what the sight is on in a car is the driver seen in it, and not the side it meets first (`sightWithin`, `engine/page/combat-api.ts`). A passenger has their seat before they are at its door. Until they are in, they are hit where they are seen to walk: their page goes on saying where that is, and the world takes it within 13 m of the seat (`hits.walks`). No gun lands more than it fires, and one hand no more than fifteen hits a second, whoever it hits and with whatever. Both must be where the world has them (`places.honest`), and neither passive. The way through the world's cells is looked along last, so a page that sends hits as fast as it may costs the world under a millisecond of each second. Hits count towards what a visitor may fire in a second, as rounds do. An ask with somebody hit goes after 80 ms rather than 250, and after 160 for the laser. `player-hits` plays a rifle at a runner who turns and stops, over lines of up to 300 ms there and back with up to 60 ms more each way, and by clocks up to two seconds out: at least 95 shots in 100 must land. On a line of 600 ms there and back none does. `driver-hits` does the same to a driver at 5, 15 and 30 m/s, across, towards and away, on a slope and in a turn, by the car as it is drawn.

Whoever is hit is told as of any blow (`BLOW`, with what it costs and where it came from), their figure flinches on every page, and their own page takes it off their health, as in a world of one's own. A page changed by its player can therefore shrug off a hit. It cannot hurt anyone unfairly.

**Knocked out.** With nothing left, a player lies where they fell for 45 s and can look about. The jump key gives up at once. Then comes the hospital, as alone (`knocked-out.ts` in San Francisco). The jetpack does not light meanwhile, and whoever was flying falls. If the line to the world drops, nothing of this goes on: the page says that the world is gone. A car they drove rolls on without them, and they are set down beside it. Their page says so in `act` (the flag 512, with 16 for lying down, which an older page draws), and everyone sees them lie there. That holds in a doorway too: whoever is shot on the way into a car or out of it stops climbing on every page and lies where they were seen. Nobody who is down can be hurt, nor hurt anyone by what they fire after. What they fired before still counts, so two people can down each other. Back from the hospital they are safe from the moment the world hears that they are up, and for 5 s more once the picture has faded in and they can walk. Whoever a player knocked out is safe each time, however soon it happens again. The way to the hospital is not the far trip that the world grants a page once in 10 s (`harm.woke`). Nobody's kills are counted or shown. `knocked-out` checks the page's side of it on a real body, and `together-hurt` plays all of it with two players in the city.

### Helping somebody up

Whoever lies knocked out can be helped up by any other player on foot: a friend, a stranger, a passive player, or the one who knocked them out. Within arm's reach of them (1.4 m from any part of the body) the page offers it: **Hold F to help Bram up**. It is the key that gets into a car, Triangle (Y) on a pad and **Help** by touch. A car has the key only where it is the nearer of the two. Hold it for 3 s. Your character steps up beside them and bends down, and both pages say who helps whom, with the same bar for how far it is. Then they get up where they lie, with 30 of 100 health, and nobody can hurt them for 3 s, unless they hurt someone first. There is no trip to the hospital, and no far trip is used up.

It stops when the helper lets go of the key, walks off, is hurt, or is knocked out, and begins from nothing the next time. One person helps at a time. The seconds to the hospital stand still while somebody helps, and the jump key still gives up.

The world decides (`engine/rules/help.mjs`). The helper's page says whom it helps with every telling of where it is (`h` in `act`), so a telling lost on the way costs nothing. The world counts the 3 s by its own clock, and begins them only once it has the helper on their feet, out of any car, where their page honestly says they are, and near enough with no wall between. If one of these stops being so, or nothing is heard of the helper for a second, the count is gone. A page that says that it has helped for 3 s without having been there helps nobody. Everyone is told of whoever lies there who helps them and since when (`help`), and the one who is done is told so by a blow that carries `up`, again every half second for up to 5 s until their page is up. A page from before this can't help or be helped, and a server from before it offers nothing. `help-up` checks the rule, both pages, slow lines and a real server. `node engine/test/together-hurt.mjs --help` plays it with two players in the city, and with `--phone` on two phones.

### Who can hurt whom

In a shared city players can hurt each other always and everywhere, unless one of them is passive. The world is the only judge ([rules/passive.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/passive.mjs)):

- A passive player neither hurts other players nor is hurt by them. They can still hurt themselves, and the police may still come for their own stars.
- Passive mode can't be turned on within 30 s of hurting another player or being hurt by one. A shot at a car somebody drives counts when it does damage, and a miss does not: a round, a blast's wave and a fire count when they cut the car, which is a little after they were fired. Leaving the server and coming back does not shorten the 30 s.
- Turned off, it lasts 10 s longer, both ways. So it does for someone who leaves the server or whose page falls silent.
- Everyone is safe for 5 s after arriving, and after coming back from the hospital from a fall that the server saw: once in 20 s, or every time if a player knocked them out. Helped up by another player, they are safe for 3 s. That ends at once if they hurt someone.
- A car is covered while a passive player drives it: it takes no dents, shots or blasts from others, and it hurts and shoves nobody. It passes through the other cars, and still meets the ground and walls. A passive passenger is safe themselves; the car is not.
- A passive driver who jumps out leaves the car covered while it rolls on, until it stops, or somebody else or a rule drives it, and for 15 s at the most.
- When cover ends, the car can be damaged at once. It still passes through a car it is standing in, and meets every other.
- Someone who has left the server hurts nobody.
- Nobody's kills are counted.

A page asks with `POST /world/passive` `{"on": true}` or `{"on": false}` (`{"back": true}` when its person leaves the hospital, taken once for each fall). The door writes in whose ask it is, so nobody sets it for another. The answer is `{"passive", "ends", "wait"}`: how they stand, the seconds until it is over, and the seconds until it may be turned on. The state goes to everyone in the person's place as `passive`: 1 is on, 2 is about to end, and none is off. The page follows it: where the switch has said another thing for a second, it asks again. An ask that nobody answered is asked again after 5 s, or by the same click. A page or a server from before this leaves it out, and then there is no passive mode and no row for it.

[rules/harm.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/harm.mjs) knows whose doing a blow is: who fired, who drove the car, who last shoved the one that coasts, who broke the wall that comes down. Every blow in the world asks it before it lands. For bodies the core is told whom to let through (`living_spare`), so a car does not even touch someone it may not hurt. What nobody can be named for harms no passive player. A push goes the way of the blow behind it, so a ball that may not hurt someone does not shove them either. One exception is left on purpose: a ball that rolls into somebody slower than 8 cells a second is no blow, and nudges them whoever kicked it, passive or not. Whoever changes seats changes what the core lets through in that moment. What a passive player brought down leaves no dent in a car another drives.

`engine/page/passive.ts` is the page's switch, a row in the quick menu and one in **Settings → Comfort**. The choice is kept in the browser for the next visit. A passive player is drawn as a ghost on every page (`engine/page/ghost-look.ts`), with what they hold and the car they drive: the middle of them thins out more than the rim, over two seconds. They are blended over the city, after all that is solid and the farthest first: a depth-only draw, then their nearest surface once, by pipelines made when the first ghost is near. Until those are ready a fine pattern of dots stands in. Far away a ghost is thicker, so that it can still be found. A car is thinner still. A ghost throws no sun shadow, only a thin one on the ground they stand on; their car keeps its own. Their mark on both maps is half see-through as well; `everyone()` of `presence.ts` says it (`passive`, `ends`, `ghost`). What a page may shoot at goes by the server's word, never by how see-through a car looks.

`node engine/test/all.mjs --only passive,passive-mode` checks the rules, the page's switch, a real server and what the city's page makes of it, and `together-passive` shows it with two players in the city: by day, with `--night`, and with `--cost`, which times seven people of whom none, one and all are ghosts.

Not covered yet: debris that a passive player threw up can still push a car somebody sits in, a visitor who comes back as someone else (another browser) has no fight behind them, and cars made of cells, figures made of cells and an open parachute are drawn whole.

### The city mends itself

A hole, a crater or a cut closes 12 minutes after it was made, once nobody has been within 200 m of it for a minute. What people built stays, and so does what they dug or carved by hand: only damage closes, from blasts, fire, crashes, shots and what falls. Nobody sees it happen, and nobody ends up inside a wall because of it. Every shared world does this without being asked. A world played alone doesn't.

`--mends 15` (on `server.mjs` or `serve.mjs`) makes it 15 minutes, and `--mends 0` turns it off, for a test server that needs its damage to stay.

Holes less than 1.6 m apart are one place, up to 250 m wide, and what falls belongs to the place it fell from. So a building that came down stands again whole, and what lies on the ground around it goes. Street lamps and the like stand again with their foot. A place is left, and tried again after a minute, then two, then four, up to an hour, while:

- someone is within 200 m, or their page was lost there in the last while and may come back;
- a person, in passive mode or not, is in it;
- anything burns within 1.6 m of it, for what is put back would burn as well.

Other things keep only the 6.4 m cubes broken that they are in, and the rest of the place is mended round them (`engine/spared.mjs`). Those cubes are tried again in the same way:

- a car is in the damage there or within 1 m of it, or a body or loose piece still moving is;
- the damage there reaches what someone built or dug, or goes into it;
- what would be put back there would shut a car in: it can get 24 m away now, through gaps as wide and as high as it is, and could not after. A car under a tree or a bridge is not shut in;
- what would be put back there would stand on nothing but what is left: the crown of a tree isn't put back over a foot that is left.

All of that is asked again before every step. So whoever comes, builds or shoots there half way stops it, and the rest is mended later. What someone built is known by its shape, so a crater between four pillars closes. A thing whose record is taken out without its cells stays as well, and a rule's building counts until the rule takes it down.

Nothing is remembered of what a cell was. The server keeps one box for each 6.4 m cube of the world where something was changed (`engine/mends.mjs`, at most 50,000 of them), which says when and where. To mend, it makes the ground there again from the released city, or the town's rules, and puts back what differs (`engine/put-back.mjs`, `engine/core/src/bodies/mend.rs`). There is one call between the two, `putBack`, so something else can decide when and where later. Pages are told of it as of any other change, but slowly: 150 KB a second for the whole world, so that a slow line still carries where everyone is. A step takes about 5 ms by the clock. Tiles of the city that nobody is near are loaded one a second, each at least 100 ms away from other mending.

Once a place is mended, the world's file no longer carries the hole or its mending (`engine/serve/mended.mjs`). It is written again beside the old one, in slices, at most once a minute, and takes its place when all of it is on the disk. A long file is folded in between, however many places are being mended: the fold takes out what was mended before it began, and a place mended while it is under way goes out after it. After a restart, what the file still holds counts as made when the file was last written.

`GET /world/mends`, answered only on the server's own machine, says how many places wait and, for the first 20, where, for how long and why one was left. `POST /world/mends` with `{"ahead": 780000}` moves the clock of mending, and no other, on by so many milliseconds, for a check that can't wait. `node engine/test/all.mjs --only server-mends,fold-mends` checks all of it against a real server, the second with a fold and a mending at once, and `together-mends` with two players in the city.

A driver can claim one live vehicle at a time.

Fine uploads share the identity's byte allowance across reconnects. Unplaced parts occupy up to 64 MiB or 256 parts across the server. Once a world records controls referencing a part it is kept with the world. Other staged parts expire after ten minutes and are cleared on restart. The world's file stops at 256 MB: past that, the world takes no more asks.

**A world much was done to stays quick to join.** Whoever joins is told all that was done to the city, and a fire says it one burnt cell at a time: an evening's grass fire was 122 MB, and nobody could join after it. So the server folds its file as it grows (`engine/serve/fold.mjs`, by the core's `fold.rs`, on a thread of its own): of each cell only the last word is kept, and neighbours that are alike are one row. A blast or a thing someone made keeps its place, and before it what was done to the cells it may reach. Pieces that fell and are no more, and dust, are left out. The cells come out the same; that fire is 19 MB in the file. A page that says it can (`stream?packed=1`) is sent those rows deflated, as `PACKED` frames: 4 MB for the same fire. `node engine/test/all.mjs --only world-fold` holds it to that.

**The file is never written over.** A server that starts, folds or mends writes the new file beside the old one, sees it onto the disk and only then gives it the name (`engine/serve/world-file.mjs`). Killed at any moment, or out of disk, it leaves the old file or the new one, whole; the next start clears away what was half written. If the end of a file can't be read, the world starts with all that is before it, and the rest is put beside it as `<file>.bad-<time>`. If something in the middle can't be read, only that is passed over, and the file as it was is kept as `<file>.was-<time>`. The server says so in one line of its log. `node engine/test/all.mjs --only world-file` kills and spoils to check it.

### Cars by valet

In a shared city G, the phone's Valet and the touch button bring your car as they do alone, in its paint and on its wheels. The page finds up to twelve clear places on the street near the player, nearest first, and sends them with the car to `POST /world/valet` ([serve/valet.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/serve/valet.mjs) checks every field). The world picks the first place that is free there and then: within 75 m of the player, with a street under the whole car, clear of walls, people and other cars. So two who ask for the same place both get a car. On a hill the world measures the road's slope there itself and sets the car down along it (`roadUnder` in [living/parked.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/living/parked.ts), the same sum a page uses alone).

[rules/valet.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/valet.mjs) keeps the cars:

- Each player has one car out. The next one takes its place, unless somebody sits in the first. That one becomes a street car, and goes 2 minutes after it is left.
- A car goes 2 minutes after its player has left the server, and 15 minutes after anyone last touched it if nobody is within 100 m. The server's `--valet-left` and `--valet-idle` change these.
- A player may have 6 brought in a minute (`--valet-minute`). Past that, the answer is a sentence for their screen, as every refusal is.
- Anyone may drive any car, and a blast may destroy any car.

A valet car is a body from the start. Its cells are never edits of the world, so a car that goes leaves the street as it was. Its record carries `valet: true` and `by`, whose it is, and its id starts with `valet-`, which nothing else may use. A minute after it goes, what the world's file holds of it is dropped, and a world started again has none of them. The record tells a mesh car's id, paint and rims by name; each page wears its own copy of the mesh, and draws a car it has no mesh of by the body's cells.

Whoever drives a car can have it mended whole (`{by, mend: id}`) and put back on its wheels (`{by, right: id}`).

On the page, `engine.myCar()` answers `{id, at}` for the car this player last had brought or drove, or null: `id` is its record's in a shared world, `at` the middle of it in cells.

## The wire

Three reliable data channels, opened by the page:

| Channel | Carries |
| --- | --- |
| `ctl` | JSON. The hello first, answered `{welcome}` or `{refuse: {why, proto?}}`. Then `{ping}` and `{pong, at}` (`at` is the server's time in ms), `{got: n}` (how many bytes have come on `down`, where the welcome asked with `got: true`), `{unstream: n}`, admin requests `{n, admin}` and `{n, lobby: {op}}` answered `{n, ok}` or `{n, why}`, `{n, may: 'make'}`, `{n, people: true}`, and from the door `{told: {text}}`, `{end: {n, why}}` and `{gone: {why}}`. At most 4 KB a message. |
| `up` | Requests and their replies. A request is a JSON head `{n, m, p, k}` (number, method, path and query, parts) followed by `k` binary parts. A reply is `{n, s, t, k}` (status, type, parts) and its parts, or `{n, s: 200, stream: true}` for a stream. |
| `down` | A stream's bytes. Each message is the request's `n` (4 bytes, little-endian) and a piece of the stream. |

Each channel keeps its own order, and nothing orders one against another: a stream's first bytes may arrive before the reply that says it is open, and so may its `{end}`. The page keeps them, up to 64 MB for a request, and reads them in order once the reply comes. Past that the request fails and says why. A refusal, a timeout or giving up lets go of them, and bytes for a request nobody made, or one that is over, are dropped.

A message is at most 64 KiB (`CHUNK`). A peer whose largest message is under 16 KiB (`CHUNK_LEAST`) is refused. The door sends `down` in pieces and waits when more than 1 MiB is buffered.

The stream is the world's own: frames of a 12-byte header (kind, number, length, each a little-endian uint32) and a body. The kinds are listed in [engine/page/frames.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/frames.ts) and described in the header of [engine/serve.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/serve.mjs). The door reads two of them: `bodies`, to learn what this person rides, and `echo`, to strip a rule's source before it goes to the page.

A page joins a whole world or none. It checks the frames' own numbers, from a door or from its own server: `ground` first, then everything kept, counted from 0 with none missing, then one `now` with the count. If something is missing, or nothing comes for 30 s before `now`, the stream ends with the reason, and through a door the door closes and the page says it. A slow line that keeps bringing some of a long history is waited for, however long it takes.

The page treats everything from the host as data. A reply's type is read as JSON, bytes or plain text, never markup. A reply or a frame over 64 MB closes the door. A page in a lobby takes no plugins' page sides and no new core while it runs ([engine/page/link.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/link.ts)).

### The clock

Everyone in a world goes by the server's clock: when a move began, where the trams and the lights are. The page pings as it is let in and every 2 s after. Each `{pong, at}` says the server's time as it answered, which the page takes for the middle of the round trip. It keeps the last 15 answers and goes by the quickest, because an answer that waited behind the world's history can be wrong by half the wait. Each ping has a number, and the page keeps when it sent it, so only an answer to a ping that is out counts, and once. A time over ten years from the machine's own is not heard. The page counts on `performance.now()`, so setting the machine's own clock moves nothing.

A correction is brought in at 100 ms a second. It is set at once when it is the first or over a second, and then the clock can step back. If two answers differ by more than their round trips allow, one of the clocks was set or the machine slept, and the page starts again from the newer. A server from before `at` leaves the page with the stamp on the stream's `now` frame, which is as late as the history took to arrive. So does a world with no door.

### Where people are drawn

A page says where its person is ten times a second, and the line brings that unevenly. So the server gives each place a time on its own clock (`t`, ms) and a number that only goes up (`n`), [engine/rules/sampled.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/sampled.mjs). The time is when the page's telling was heard, less how much later it came than the quickest of the last few seconds. How far apart two tellings were made comes from the page's numbering. The page can move the time by at most half a second, never past the moment it was heard. It goes back only if the server's own clock was set back, and then how late the tellings come is found out anew. Someone in a car or on a board has the time of the world's step and the thing's id (`riding`). A telling of something else about them, such as a blow or an emote, repeats the last place under its old number.

The other pages keep the last 16 places of each person and draw them in the past, between two places, by the server's clock:

| | |
| --- | --- |
| How far in the past | One gap (100 ms) and a frame more than seven in eight of the last 40 hold-ups or places were late, from 150 to 300 ms. One lost packet now and then is not waited for. A line slower than that one way (184 ms) is followed further. It changes by 2 to 10% of the time that passes, so it is not seen as a change of pace. |
| Past the newest place | On foot, on by at most about 15 cm in 150 ms, then standing: they may have stopped. A faster person who is not carried goes on by at most a metre. Nobody goes on up or down unless carried, or they would fall through floors. |
| Somewhere else | A new seat, leaving one, or more than 3 m in a gap from standing (or three times as far as they were going) puts them there in one frame. |
| Carried by something | Drawn on their seat: where they were told to be in the thing and which way they faced there, put on the thing where it is drawn. If the thing has no times, on from their last place for at most 150 ms. The server tells one more place when it stops. |
| The walk | Its speed is the speed between the places. The feet step over the ground they are drawn over. |

A server from before `t` and `n` is still understood: each place then counts from when it was heard, and whoever sits as in a car is taken for carried. Name tags, voices, who may be spoken to, the ground others stand on when a page arrives, and the residents who step round people all go by where a person is drawn. Whether a shot hits is decided by the server, from its own newest place of them (`engine/rules/blows.mjs`), so someone who runs is hit ahead of where they are seen: by 0.7 to 0.95 m at 4.5 m/s. The check holds that to at most 10 cm more than easing to each place as it came would cost. A world with nobody else in it has none of this.

`engine/test/timed-people.mjs` plays a walk, a run, a stop and a corner over seeded lines with delay, jitter and loss, beside the old rule, and holds the pace, the delay and the aim.

### The body someone wears

Everyone is seen in the body they chose ([player-look.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/player-look.ts)). A page says it in `here` as `skin`, the name of the body's file, when it changes and once a second. The server takes only a short lower-case name ([rules/figure.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/figure.mjs)), keeps it, and tells everyone the same way: a telling without `skin` is no word of it, and whoever joins later hears it within a second.

A page draws only a body it has in its own list (`isSkin`), and loads nothing by a name it does not know. Until the body's file has come, and where a page or server from before this says none, the person is in the default body. Bodies are the ones the city's people wear, so each is loaded once however many wear it. On a phone, which keeps eight, the bodies of players near by are kept, and the people of the street go in those already loaded.

### What someone is doing

A page tells what its player's figure does in the same `here`, ten times a second, as `act`. Standing or walking with empty hands is no `act` at all, and a weapon carried and not yet fired is only its name (about 20 bytes more). In a fight a telling grows by up to about 65 bytes. The server checks each part ([rules/figure.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/figure.mjs)), leaves out what is not in order and passes the rest on. It judges nothing by it. Each page makes the same check of what it is told ([act.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/act.ts)).

| Part | What it is |
| --- | --- |
| `w` | The weapon in the hand, by its name in `weapon-mesh.ts`. A page draws none it does not know. |
| `a` | While it is raised: how far up it points, and which way round from north, in radians, from the chest to what is aimed at. |
| `n` | Shots, swings and reloads so far. They only go up, so a lost telling loses none, and one heard twice plays none twice. Left out while all are 0. |
| `c` | While they are on their way through a car’s door: the car, the seat (0 driver, 1 front, 2 rear left, 3 rear right), the side (0 left, 1 right), 0 for in or 1 for out, and tenths of a second since it began. |
| `f` | Flags added together: 1 crouched, 2 in the air, 4 falling, 8 under a canopy, 16 lying down, 32 getting up, 64 vaulting, 128 looking at the phone, 256 the blade is lit. |

`f` bit 16 is what the player's own page says. `down` beside it is the world's own word. A figure lies down for either.

[figure-told.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/figure-told.ts) writes `act` and plays it back. The figure is drawn 150 to 300 ms in the past, and what it does is played at that same moment. Shots between two tellings are spread over the time between them, so a rifle at ten a second looks and sounds like ten a second. The aim goes from one telling to the next as the feet do. The clips are the ones the player's own figure plays. The first counts heard of someone are only where counting starts, so nobody who joins hears old shots.

`presence.ts` calls `ondeed` for each shot, swing and reload as it is drawn. In San Francisco `friends-fire.ts` turns a shot into a flash at the barrel, a round along the aim and the sound of the gun; where the round lands (sparks, dust, mark and sound) comes with `SHOTS`, from `combat-shared.ts`. It breaks nothing and hurts nobody. `engine.folkHere()` lists what is drawn of each person: what they hold, whether it is raised, its pitch, what has been played and the state of the body. `node engine/test/figure.mjs` runs bursts of 10 and 15 shots a second over even and uneven lines, and `node engine/test/together-figures.mjs` does it with two pages.

Not told yet: the laser's beam and the glow of a lit blade.

### Getting in and out of a car

Another person’s way through a car door is one small part of what is told of them, `act.c` in the table above, and only while it lasts: which car, seat and side, in or out, and when it began. Nothing else goes over the line. Each page works the rest out against the car as it stands there: the walk to the door, the door itself, the hand on it and the climb over to the wheel. `enterCar` and `leaveCar` in [engine/page/car-seat-actor.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/car-seat-actor.ts) do that, and [car-told.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/car-told.ts) runs them for everyone else in the city. A page told late starts part of the way through. They only draw: who may sit where is the server’s to say.

The world gives a passenger the seat when they reach for the door and frees it as they begin to get out. So when someone’s seat changes, a page keeps them where they were for up to 0.35 s, until their own page has said how they go. A page from before this says nothing, and its player is drawn in the seat after that moment. An older page leaves `c` out of what it is told and draws people in the seat at once, as before. A door they let go of shuts on every page, also when they turn to another car or leave the city. Nobody is drawn getting out of a car unless the world had them in that car within the last 2 s and they are beside it.

Someone who gets out has a body in the world’s physics from the first moment, so a shot or another car can hit them. It passes through the car they got out of and nothing else, for two seconds and then until the two no longer overlap (`living_through` in the core, asked by [rules/blows.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/blows.mjs)). Without that, it pushed a parked car 40 cm aside. The two seconds are for a car left at speed: the world has it behind the place its driver stepped out to, still coming.

A passenger opens the door of the seat they take: the front one on the right, or either rear one. A car without rear doors has only the front seat to ride in. `node engine/test/together-doors.mjs` has two players get in and out by four doors, each on the other’s page.

### Where cars are drawn

Cars and every other loose body come about 30 times a second, all in the same frames, so how late the line is, is found once for all of them.

| | |
| --- | --- |
| What you do not drive | In the past, between two places, by as long as the next one nearly always takes to come: about 45 ms more than the line itself on a clean one, 55 ms with ±15 ms, and never over 300 ms unless the line alone is slower. |
| The car you drive | As if every place had come as quickly as the quickest, on from its last two for at most 80 ms. One that brakes is taken to go on braking. It stops at a wall in front of it, and one that comes down lands on the ground. Another car is not looked for, so a head-on hit at 30 m/s shows it 0.6 to 1 m too far for a moment, at worst 1.7 m. |
| Getting in or out | Its time runs up to half as fast again, or half as slow, until it is where it should be. It stays on its path. |
| At rest | It is told of once. A newer frame without it says it is still there. |
| Put somewhere else | There in one frame. |
| A clock was set | Told by a frame 100 ms sooner than the quickest, or by every frame for half a second being over 400 ms later. The places kept are dropped and the delays found anew at once. One packet held up says nothing of a clock. |

A server that sends no time is drawn as it comes, and so is everything with `?ahead=0`. A world of the page's own has none of this. Sounds and sparks of a hit are not held back, so they come a little before another's car is seen to hit. `engine/test/timed-cars.mjs` drives a straight, a hard turn, a wall and a stop over seeded lines, beside the old rule.

### One sky for everyone

Everyone in a server's city has the same hour, sun, moon, clouds, fog and rain at the same moment. Nothing of it is streamed. The server keeps one small record, `look.sky` of the realm, and says it to whoever joins and again when it changes. Each page, and the world's own process for grip and residents, works the sky out from that record and the server's clock (`skyAt` in [engine/page/world-sky.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/world-sky.ts)). A page that joins late, drops out or was in a background tab is right on its next frame.

| | |
| --- | --- |
| The day | 48 minutes, of which the night is a third. A new world starts at 8 in the morning. |
| The weather | Six minutes of one kind after another, picked by a seed: clear about two times in three, else overcast, fog or rain, and never rain twice in a row. Each comes over 100 s. |
| A change by the server's keeper or an admin | The sky comes round to it in 10 s, from what was showing. |
| A restart | The day goes on from the hour it had. `<world>.sky.json` is written every 15 s with the record and the time, and the time away does not count. |
| Clouds, rain, fog, wind and water | Drawn at the server's time, so they are in the same place for everyone. |

A visitor's own time and weather (Settings, the quick menu, `?hour=`, a race's look) do nothing there, and the controls say that the server decides. Their choice is kept for when they play alone, where nothing has changed. What a server says is checked by `readSky`. A record out of bounds is no sky, and neither is one from an older server: the page then keeps its own.

The sun moves all the time, so its shadows can't be drawn anew at each step: that takes seconds, with none meanwhile. `SunMaps.follow` ([engine/page/sun.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/sun.ts)) draws a second set for where the sun is now, a few tiles a frame, and changes them over once it is whole, about every 13 s.

`engine/test/world-sky.mjs` holds the numbers, a restart and records from a hostile server. `engine/test/together-sky.mjs` holds three real players to one sky and takes the pictures. With `--cost` it measures what the moving sun costs a frame.

### Riding together

Anyone may sit in the passenger seat of a car that someone else drives (#2447). The seats have four names: `driver`, `front` (beside the driver), `rearLeft` and `rearRight`. `engine/rules/car-seats.mjs` says which of them a car has and where, from the seats in its own record or, without any, from its size. A sports car has two. A saloon has four when its model has rear doors.

| Key | What it does |
| --- | --- |
| Enter (`F`), at a car with a driver | Takes the free seat of the nearest door. The prompt says whose car it is: "Get in beside Ada". |
| Enter, at an empty car | A tap takes the wheel. Held for 0.3 s, it takes the seat of the nearest door. |
| Enter, in a passenger seat | Gets out on that side. Above 3 m/s it asks once more first. |
| Action (`R`), in a passenger seat | Takes the wheel, if it is free. Pressed while the driver is still climbing out, it takes it as soon as it is (within three seconds). |
| Camera and look | As for the driver, for this player alone |

A page asks for one seat at a time. Until the world has answered, or for 4 s, no other way into a car begins. If the player is busy with something else when the answer comes, or it comes too late, the page gives the seat back.

The world decides, not the page. `POST /world/drive` with `{id, on: true, seat}` asks for a seat, and its answer names the seat (`{"seat": "front"}`). A server from before this answers without it, and the page gets off again. The rules are in `engine/rules/things.mjs` (`rides`):

- A seat is one person's: the first to ask. Without a `seat` it is the driver's, under the rules it always had.
- Any seat is taken from within 4.5 m of the car's body, and a passenger seat only while the car goes slower than 3 m/s.
- Someone already in the car may move to another free seat at any speed, so a passenger can take the wheel when the driver is gone.
- What a passenger's page says the car should do is not heard. The door asks this too (`seatConflict` in `engine/door.mjs`).
- Getting out, leaving the server, and the end of the car each free the seat. If a page falls silent for five seconds, the world frees its seat and tells the other pages. A passenger can then press R to drive. A page that falls silent and is back gets its seat again, unless someone else has sat in it meanwhile: then the returning player stands beside it, though the seat be free again. If they were still on their way through the door, they stop there. A page whose line is cut (after fifteen seconds of silence, or a reload) has left its seat for good.

Where someone is (`here`) carries `sits`, the name of the seat, for a passenger. It is absent for a driver. On a page, `engine.alive.seat` is the player's own seat, `alive.driving` whether they have the wheel, `alive.seats(thing)` the seats a car has, `alive.company(thing)` who else is in it, and `alive.board(thing, seat)` asks for one.

Everyone in the car hears one radio (`engine/page/sound/car-radio.ts`). While someone rides along, the driver's page tells the station, the track and when that track began on the server's clock, each time one of them changes. Passengers' pages play it from there, and go back to their own choice outside the car. A streaming account that someone linked is not shared.

`node engine/test/car-seats.mjs` checks the rules, `node kits/test/car-boarding.mjs` what a page does with the answer, and `node engine/test/together-seats.mjs` a ride of two (`--three` adds one who looks on).

`node engine/test/together-evening.mjs` tries changing the radio station, meeting a late passenger and calling another car while that passenger stays in the first. Run one outing at a time, or combine `--map --bail --crash --roll --close` in that order. `--hill` calls a car in the middle of a steep block. Pass `--out <directory>` for the pictures from all pages and `--built` to reuse the same game build.

| Flag | What to look for |
| --- | --- |
| `--doors`, `--close` | Tap and hold at each door, or close the driver's page and take over. |
| `--drive`, `--solo` | Compare seat positions and frame intervals on the same hill with and without a passenger. The pair also tries leaving a moving car. Use `--bail` for the moving exit alone. |
| `--crash`, `--roll` | Drive at a wall or a ramp under one side of the car. Check the speed and orientation before judging the result. |
| `--phone`, `--map` | Call, enter and exit by touch, then try the maps and tree deliveries. Use `--map` for Go to them alone. |
| `--trees` | Call twelve cars near trees and compare the street and fire counts. |
| `--three` | A third friend tries each rear seat, gets out and fires at the car. |

### Pages and servers of different builds

A deploy leaves open pages behind, and a server follows it later, so pages and servers of different commits meet every day. Most can read each other, and nobody is refused for a commit. `PROTO` is raised only when a page and a server on either side of a change would misread each other. The door then refuses the hello with what to do, and its own number (`proto`) beside it: an older page is told to reload, and a newer one that the server is about to update.

`node engine/test/wire-compat.mjs` asks the question. It holds a hash of each part of what crosses, in `engine/test/wire-compat.json`: how the page reads each solver record, how it reads a frame's head and a stream's number, the frame kinds, what the page asks, what the door says and the JSON in frames. When one changes the check fails and names it. Decide whether to raise `PROTO`, then run it with `--stamp`. Comments and code that reads the same don't count. What the check can't see, such as a value whose meaning changes and not its shape, is listed at the top of the file. The master's protocol has a number of its own (`MASTER_PROTO` in `door.mjs`), so raising `PROTO` leaves the list alone.

## Lobbies

A lobby is one dedicated server as the master lists it. The master gives each one three keys:

| Key | Length | Finds |
| --- | --- | --- |
| `id` | 12 characters, public | A listed lobby only |
| `phrase` | Three words, to share | Its own lobby, listed or not. The same after a restart ([the master](/master)). |
| `code` | 20 characters, private | Its own lobby, listed or not |

The id and the code are Crockford base32 from the operating system's randomness, read case-insensitively, and new each time a server says hello. `--private` keeps a server off the list, so it is joined by its phrase or its code alone. The server prints both when the master welcomes it.

A visitor finds servers in the realm's settings under **Servers…** (in **Audio & Sys**), where the realm's rule allows lobbies and once **Experimental settings** is on (Settings → **Controls** → **Experimental**; off by default, #2436). A friend's link and, on a server, **Invite friends…** work without it. `lobbies` in a realm's rules ([engine/page/local.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/local.ts)) is off, `"preview"` (only with `?lobbies=1&master=<address>`), or `{master}` (that master and no other). San Francisco's is `"preview"` ([engine/sf/realm.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/realm.json)). The public site writes its own over it as it is assembled: `{master}` with the address in `WORLD_MASTER` ([services/deploy/public-routes.mjs](https://github.com/voxelwright/voxelwright/blob/main/services/deploy/public-routes.mjs)), or no servers while that is null. Nothing in a link can name another master there.

A server's phrase is also a link: `https://voxels.world/foggy-pelican-trolley` is the game itself at that address, and the page reads the three words from it (`JOIN` in `local.ts`). A page served somewhere else takes them as `?join=<phrase>`. Opening one joins at once. A card asks for a name the first time, and for the password if the server has one. The built page loads the card before the game ([join.ts](https://github.com/voxelwright/voxelwright/blob/main/games/voxels-world/places/sf/join.ts)), so it is up while the city still loads. A server that is full, updating or not found is tried again every few seconds for a few minutes.

Beside the name the card has the player's character: a portrait and two keys that step through the 16 bodies of the game, the one last worn already picked. The arrows step it too once the portrait has the focus. The same chooser is in **Settings → Comfort**, alone or in a shared city, and a change there is on at once, with no reload ([face-chooser.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/face-chooser.ts)). Somebody whose name is known goes straight into a server with no password, and changes it in Settings. There is one answer in the browser (`player-look.ts`: `mySkin()`, `setSkin()`, `onSkin()`): the last body picked, whether on the card, in Settings or by printing an ID at Mack's. The portraits are pictures of the game's own characters: `node kits/characters/face-portraits.mjs` draws them on a GPU into `engine/page/faces`, and `node engine/test/face-chooser.mjs` fails while a body has none.

The list shows every server the master lists, with its password, how many are in it and its round trip. Those one can join come first, then the fullest, then the nearest. A server on another release says `Updating` and can't be picked. The list is refreshed by hand and every 30 s while it is open. **Enter a phrase or link** takes a phrase, a link to this site, or a private server's code.

The round trip is a STUN request the browser sends to the address in the lobby's `ping`, four servers at a time, and it gives up after 2 s. One that answers is asked twice more and the shortest counts, since a page loading a city hears answers late ([latency.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/latency.ts)). It joins nothing. The server sees the visitor's address, as it would in a join.

A join from the list reloads the page. The chosen server waits in a session-storage ticket for at most a minute, never in the address. The name is kept in this browser. The password is never kept: the server remembers whom it let in, so it is asked for once.

In a server, the tag in the corner or **F7** opens its console: the phrase, **Copy link** (on a phone **Share link** first), who is here, and **Leave server**. Leaving goes to `/`, so the next load doesn't join again.

When the line drops or the server restarts, the page says `Reconnecting…` and goes back in by itself once the server is there. It stops after about four minutes, or on the fourth drop in three minutes, and then offers **Reconnect** and **Leave server**. Escape doesn't close that panel, because there is no game behind it to go back to. Someone kicked, banned, or replaced by another tab of theirs is told so and is not taken back in.

Where the master is the realm's own, nothing asks first. Where a link names the master (a preview), the browser still asks the visitor before anything is sent to it.

Where a visitor stands on arrival is dealt by `spot`, the lowest number nobody here holds ([engine/page/arrival.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/arrival.ts)).

## Admins

`--admin-password-file` gives a server admins. A connection that gives that password (**Admin** in the server's console, or `engine.lobby.admin('…')` in the console) is an admin until it closes. The panel's controls and `engine.lobby` are the same operations:

| `op` | Does |
| --- | --- |
| `who` | Lists who is here: `you`, name, admin, since, whether the address is known |
| `kick` | Closes someone's connection |
| `ban` | Bans an id, and with `address: true` the address they came from too |
| `unban`, `bans` | Lifts a ban, lists bans |
| `password` | Sets the server's password, or clears it with `null` |
| `most` | Sets the most players, 1 to 64 |
| `build` | Sets who may build: `everyone` or `admins` |
| `say` | Sends text to everyone, as the server |
| `rename` | Sets the name and about |
| `sky` | Sets the hour (`hour`, 0 to 24), the minutes a day takes (`day`, 0 to stand still, else 5 or more) and the weather (`weather`: `auto`, `clear`, `overcast`, `fog`, `rain`) for everyone, any of them. Answers with the sky as it is. |

Anyone let in may ask who is here (`{n, people: true}`): names and colours only, no ids. What an admin changes is kept in `<world>.door.json` (mode 600) with the bans and the HMAC secret. A flag given at start wins over what is kept. A file that is there but can't be read stops the server, so its bans are never written over.

Bans are easy to get around. A new key (cleared storage, a private window) is someone new. Another network gets around an address ban, and an address ban also shuts out everyone behind that address. Banned addresses are kept as HMACs under the secret in the same file, which keeps them from being read at a glance, not from being found.

<Warning>
These hold for every change to the door, the page's door or the master:

- Nothing from the host runs on the page. Replies and frames are data, bounded in size. No code, markup, styles or plugins' page sides come through a door.
- Who someone is comes from their connection: `you` is derived on the server, and the door overwrites `by` on every request.
- The door passes only `ROUTES`, rebuilds each upstream address from the table, and never forwards a path or query as it came.
- Passwords live in files and in the hello, nowhere else: not on the command line, in an address, in storage or in a log, and never at the master.
- A page joins only through the realm's own master, by the visitor's choice: from the list, or by opening a friend's link. A master that a link named is asked about first.
- A page never asks a model for the host, and the host can't spend a visitor's model.
</Warning>

## Checks

Run every check of playing in someone else's server from `engine/`:

```sh
cd engine && npm run lobby
```

It builds the realm once into `dist-sf-lobby`, then runs `test/arrival.mjs`, `test/stream-opening.mjs`, `test/door-silent.mjs`, `test/phrase.mjs`, `test/server-screens.mjs`, `test/door.mjs`, `test/door-make.mjs` and `test/sf-lobbies.mjs` (on a desktop's page and a phone's). It uses `--ports 6500` and the 71 after it, and `--only door,door-make` runs some of them. Run it before a change to the door, the list or a join lands. [engine/test/door-join.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/door-join.mjs) measures what a join sends. The master's own checks are in [master/README.md](https://github.com/voxelwright/voxelwright/blob/main/services/master/README.md).

### Friends on the map

In a shared city the minimap marks every other player with an arrow in their own colour, turned the way they face, or a car while they are in one. Someone further off than the map shows sits on its rim as a drop that points the way to them. The full map names them, in the city and in a row above the categories, with your own car in the row too.

Choosing someone, by mouse, touch, keys or a controller, offers two things:

- **Route to them** draws the GPS line to where they are. It is worked out again when they have moved more than 25 m, at most every 2 seconds, and ends within 8 m of them.
- **Go to them** sets you down on your feet 2.5 to 12 m from them, on pavement where there is some, with the arrival's own swoop. The button says why when it can't: you are in a car, falling, knocked down, chased by the police, or with them already.

Fast Travel in a shared city works the same way and lands you on your feet.

A player's colour is one of eight, none of them close to the orange-red of your own arrow, worked out from the id the server gives them ([player-colour.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/rules/player-colour.mjs)). It is the same on the maps, in the name over their head and in the list of who is here, so two players can share one. Names are cut to length and drawn as text. Alone, no list is read and only your own car is marked.

`node games/voxels-world/test/map-people.mjs` checks the sums without a browser: where a mark goes on the rim, which way it turns, how names are kept apart, and where someone may be set down. `node engine/test/together-map.mjs` plays it with two players, one of them on a phone's page (`--hour 22` for night).

### Several players on one machine

[engine/test/lib/together.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/test/lib/together.mjs) is for work on what people see of each other. It builds the game (30 seconds), starts the real master and a dedicated server on a scratch world, and opens a page for each player you name. Each is driven by keys, and `shots` puts what they see beside each other in one picture:

```js
const t = await together(['Ada', 'Bram'], { wears: { Ada: 'resident-03-marina-runner' } })
await t.ada.hold('KeyW', 800)
await t.shots('walk')
t.check(await t.bram.sees('Ada'), 'Bram sees Ada')
await t.done()
```

The rig's sky stands still and clear at two in the afternoon, so pictures can be compared. `query: '&hour=21'` or `'&rain=1'` sets it, and any of `--hour`, `--day-minutes` and `--weather` in `server` gives the sky back to the server.

`cd engine && node test/together-valet.mjs` has two players summon, drive and swap cars. `cd engine && node test/valet-hill.mjs` brings a car to the middle of blocks of 18 to 40%, alone and by a real server, and fails if it comes over 15 m away, moves half a metre in ten seconds or is damaged (no page, 20 seconds). `cd engine && node test/together-passive.mjs` has one of them go passive under the other's rocket. `cd engine && node test/together.mjs` is the smallest check on it (20 seconds after the build). Pass `--built` when only the server or the rules changed. `presence.ts` `everyone()`, on the page as `engine.folkHere()`, lists everyone else as they are shown: name, feet, facing, what they ride, whether they are a player, the body they chose and the one drawn (`skin`, `wears`), and their own colour. The map, the minimap and checks read that list. `engine.fleetCar(id)` gives the record of a car of the fleet, for `engine.alive.spawn({...record, low})`. The body a player wears is `player-look.ts`: `mySkin()`, `setSkin()`, `onSkin()`. `cd engine && node test/together-chooser.mjs` changes a player's body in Settings and checks the one drawn. `cd engine && node test/together-unlocks.mjs` has a player come in with the golden RPG earned (`unlocks.ts`) beside one who has not.
