---
title: The master server
description: village-master lists lobbies and passes one WebRTC offer and one answer for each join. Its protocol, limits, flags and how to run it behind TLS.
---

The master server ([master/](https://github.com/voxelwright/voxelwright/tree/main/services/master), binary `village-master`) is a small Rust server that introduces pages to dedicated servers. A server holds a WebSocket to it and is listed as a lobby. A page reads the list and sends one offer to join; the master passes it to the server and brings back the server's answer. After that the page and the server talk directly ([Playing together](/multiplayer)). The master carries no game traffic, sees no password or key, and keeps nothing on disk. When it stops, every lobby is gone, and servers say hello again when it is back.

| It holds | For |
| --- | --- |
| Each lobby's record, id, private code, key and the address that opened it | The list, joins, phrases and bans |
| Joins waiting for an answer | At most 10 s each |
| Counts by address, per minute | Rate limits |
| Bans | Until they run out |

## The protocol

Protocol version 1. Everything is JSON. Names, abouts and refusals are text someone typed: the master removes control characters and bidirectional overrides, trims the rest, counts characters, and passes it on as text.

### A server's socket

A dedicated server opens a WebSocket at `GET /host` ([master/src/host.rs](https://github.com/voxelwright/voxelwright/blob/main/services/master/src/host.rs)).

| Direction | Message | Rules |
| --- | --- | --- |
| server to master | `{"hello": {"proto": 1, "name", "about"?, "pin", "most", "locked"?, "listed"?, "key"?, "ping"?}}` | First, within 10 s. `about` defaults to `""`, `locked` to false, `listed` to true. `pin` is the world's release digest or `town`: letters, digits and `. _ : -`, at most 128. `name` 1 to 48 characters, `about` at most 200, `most` 1 to 1000. `key` and `ping` are below. |
| master to server | `{"welcome": {"id", "code", "phrase"?}}` | `id` is 12 characters and public. `code` is 20 characters and private. `phrase` is there when the hello had a `key`. |
| server to master | `{"now": {"players"?, ...any hello field but key and ping}}` | Updates the record. Every field is checked before any is changed. |
| master to server | `{"offer": {"n", "sdp"}}` | `n` counts this lobby's joins, from 1. |
| server to master | `{"answer": {"n", "sdp"}}` or `{"refuse": {"n", "why"}}` | Within 10 s. An `n` with no join waiting is ignored. An answer that is not an SDP reaches the page as a refusal. |

Any message keeps a lobby alive. One silent for 60 s is gone. The engine's door sends `now` every 15 s. A server may send at most 50 messages a second.

The master closes a server's socket with a code and a short reason:

| Code | Why |
| --- | --- |
| 4400 | A message it can't take: not JSON text, not protocol 1, a field out of bounds, anything before the hello, a second hello, or too many messages |
| 4403 | Taken off by the operator, or the address is banned |
| 4408 | No hello in time, or silent too long |
| 4409 | Another socket said hello with the same `key`, and has the lobby's place now |
| 4429 | To a page only: its address hosts as many games as it may |
| 4503 | To a page only: the master holds as many pages' games as it may |

**Phrases.** A server may send a `key` of its own: 64 hex characters it keeps secret and always sends to this master. The master answers with a phrase of three words, such as `foggy-pelican-trolley`, that finds the lobby like a code does, listed or not. The same key has the same phrase every time, so a link with a phrase in it stays good through restarts of either end. The phrase is an HMAC-SHA-256 of the key under the secret in `--phrase-key-file` ([master/src/phrase.rs](https://github.com/voxelwright/voxelwright/blob/main/services/master/src/phrase.rs)). The master therefore stores no names, and nobody can work out at home which key would give them someone else's phrase. Without the flag the secret is made at start, and phrases change when the master restarts. When a server says hello again before its old socket is found dead, the new socket takes the lobby's place.

**Pings.** `ping` is `{"port", "ip"?}`: a UDP port, 1024 or over, where the server answers STUN Binding requests. It is in the lobby's record as `"ping": "<ip>:<port>"`, so a page can time a round trip and show how far the server is. Pages send datagrams there, so it has to be the server's own address: `ip` must be the address the server calls from, which is also what is used without it. Only a server on the master's own machine (its caller address is loopback) may name another, and only a public one. The record then shows the server's address to anyone who reads the list, so sending `ping` is the host's choice.

The hello must arrive within the first 16 messages, including Ping and Pong. Ordinary HTTP responses close the connection. Before the upgrade, `GET /host` can answer **429** (over the sockets opened a minute, or the lobbies an address or IPv6 /48 may hold), **403** (the address is banned), **503** (the master is full) or **400** (behind a proxy, no caller address).

### A page that hosts

A player's page can host a game of its own, where the master's operator lets it. That is off by default: `GET /host/page` is then a 404 like any address that is not there. `--page-origin https://game.example` (repeatable) opens it to pages of that origin. No page of the game uses it yet.

A page opens its WebSocket at `GET /host/page` on `--listen` and speaks as a server does above, with these differences:

| Rule | How |
| --- | --- |
| Only the pages the operator names | One `Origin` header, exactly one of the `--page-origin` values. Anything else is **403** before the upgrade, and costs that visitor nothing. |
| Never listed | `listed` is ignored, in the hello and later. No list and no count shows the game. |
| Found by its words alone | The welcome is `{"id", "phrase"}`: five words such as `foggy-pelican-trolley-brisk-otter`, and no code. The id finds nothing. |
| A key | The hello must have a `key`. The same key has the same words again, also after a break. A page makes a random one for each game and keeps it to itself. |
| At most 8 players | A `most` or `players` over `--page-most` closes the socket with 4400. The master holds the page to what it says; it cannot count who plays. |
| No `ping` | A page cannot answer one. |
| A few games | 2 from one address, 8 from one IPv6 /48, 200 in all, counted apart from servers, so pages never take a server's place. |

The game is gone when a server's would be: at once when its socket closes, or after 60 s of silence. A host whose line died without closing may come back while the master still holds the old one. It takes its own place, also when that is the last one: a page may have twice as many sockets as games for this.

An origin proves nothing about a program, which can send any. It keeps other sites' pages from using their visitors to host. The limits are what holds against everyone else.

Two homes find each other by asking a STUN server. The page that hosts and a friend who comes in by five words both ask `GET /ice?host=page`, which hands out the `--page-ice` servers. They are kept apart from `--stun` because servers ask plain `GET /ice`, and a server whose own ping port were named there would be asking itself.

Of a page's game the master logs nothing, and nothing is left when it closes. An address is held in memory while it has something open and for its limits, at most a minute and a half after its last request.

### A page's requests

[master/src/api.rs](https://github.com/voxelwright/voxelwright/blob/main/services/master/src/api.rs):

| Request | Answer |
| --- | --- |
| `GET /` | `{"name": "village-master", "version", "proto": 1, "about", "lobbies"}`, where `lobbies` counts the listed ones |
| `GET /lobbies` | `{"lobbies": [{"id", "name", "about", "pin", "players", "most", "locked", "since", "phrase"?, "ping"?}], "next", "hosting"}`: one page of listed lobbies in id order. `since` is Unix seconds. `next` is null on the last page, otherwise pass it as `?after=`. `?limit=` asks for 1 to 200 rows, `?pin=` only one release's lobbies. `hosting` is false on a master with `--hosts-listen`, and the game then offers no way to host. |
| `GET /lobbies/<id, code or phrase>` | That lobby's record, or 404 (or 429 after too many [wrong words](#limits)). An id finds a listed lobby only. A code or a phrase finds its own lobby, listed or not. All are read case-insensitively. |
| `POST /lobbies/<id, code or phrase>/join` with `{"sdp"}` | `{"sdp"}`, the server's whole answer. **404** no such lobby. **409** `{"why"}` the server refused. **504** no answer in 10 s. **503** 8 joins already waiting on that server, or it has been passed 4 a second. **413** an SDP over 16,384 bytes. **400** not that JSON, or not an SDP. |
| `GET /ice` | `{"iceServers": [{"urls": [...]}]}` for `RTCPeerConnection` on both ends, or an empty list when no `--stun` was given. `GET /ice?host=page` is for a game that [a page hosts](#a-page-that-hosts), at both ends: the `--page-ice` servers, or the same as without it when there are none. |

An unlisted lobby's id answers exactly as an id nobody holds, on every route a page can call. The master reads a join's body as JSON whatever its `Content-Type`, so a page can send `text/plain` and skip the CORS preflight. CORS is open to any origin, without credentials, and exposes `Retry-After`.

Every refusal is `{"why": "..."}`, including the framework's own (405, a failed upgrade). **429** comes with `Retry-After: 60` and means over a per-address limit. **403** means the address is banned for now. **408** means the request took over 15 s. **400** also covers a body that broke off.

### The operator

With `--admin-token-file` (a file holding a token of at least 16 characters), a request with `Authorization: Bearer <token>` may:

| Request | Does |
| --- | --- |
| `DELETE /lobbies/<id, code or phrase>` | Takes the lobby off: 204, and its server's socket closes with 4403 |
| `POST /bans` with `{"lobby": "<id or code>", "minutes": 60}` | Bans the address behind that lobby without showing it, and takes off its lobbies. Answers `{"until", "lobbies_taken_off"}`. |
| `POST /bans` with `{"addr": "<ip>", "minutes": 60}` | Bans an address. `"minutes": 0` lifts the ban and answers `{"until": null}`. A ban lasts at most a year. |

Without the flag, these routes answer 404. A wrong token answers 401. Five failed attempts in a minute ban that address for one minute. During that minute, operator requests from the same address are refused before token verification. A valid token otherwise bypasses lookup limits and operator-issued bans. There are no accounts.

## Limits

Each limit has a flag (below). These are the defaults.

| Per address | Limit |
| --- | --- |
| Server sockets opened | 10 a minute |
| Joins | 30 a minute |
| Lookups (`GET /lobbies`, `GET /lobbies/<x>`, a wrong operator token) | 120 a minute |
| Lobbies at once | 4 |
| TCP connections at once | 8 |
| Games hosted by pages at once (with `--page-origin`) | 2 |
| Phrases asked for that nobody has (with `--page-origin`) | 10 a minute |

| In all | Limit |
| --- | --- |
| Lobbies | 2,000 |
| Games hosted by pages | 200 |
| Joins waiting on one server | 8 |
| TCP connections | 4,096 |
| Addresses tracked for limits | 100,000 |
| Bans | 10,000 |

Minutes are fixed windows. A client has 10 s to send a request's headers, a request has 15 s in all, and a connection whose writes make no progress for 10 s (a client that stopped reading) is dropped. A connection over a connection limit is closed at once.

**How addresses are counted** ([master/src/text.rs](https://github.com/voxelwright/voxelwright/blob/main/services/master/src/text.rs) `addr_key`): an IPv4 address is itself, an IPv4-mapped IPv6 address is its IPv4, and any other IPv6 address is its **/64**. A whole **/48** may also hold at most 16 lobbies and 64 connections at once. The dedicated server's door retains its /56 buckets for saved bans.

**Guessing a code.** A code is 20 characters of a 32-letter alphabet (100 bits) from the operating system's randomness. One address gets at most 150 guesses a minute (lookups and joins together). With 5,000 lobbies live, one guess hits with odds of 5,000 in 2^100, about 3.9 × 10^-27. Ids (60 bits) find only listed lobbies, so guessing them gains nothing.

A phrase is short because people say it aloud: 24 bits, one of 16.7 million. At 120 lookups a minute, one address needs 97 days to try them all. What a guess finds is a server's name and its password prompt, so a private server that must stay unknown to a patient stranger wants a password too. Two servers whose words come out the same (with 1,000 up, about one chance in 34) are told apart by order: the second one up gets its next three words, and its own back when it says hello while the other is away.

**Guessing a page's words.** A page's game has no password and is open to whoever has its words, who then also learns the host's address. So it has five of them, 40 bits, and with `--page-origin` wrong ones have a budget of their own beside the lookups: 10 a minute for one address, whether it looks up or joins, of three words or of five. With those gone, every phrase that address asks for answers 429 until its minute is over, right or wrong, since any other answer would tell. Everyone else, and that address's other requests, go on as before. People behind one IPv4 address share its budget. An IPv6 /48 has 64 addresses' worth, so that a rented one is not 65,536 guessers and one guesser on a phone network does not stop the rest.

No count is let go before its minute is over, since that would hand a guesser a new budget. There is room for `--max-tracked-addrs` of them. Filling it takes that many wrong words in one minute from as many addresses, and an IPv6 /48 has 640 of them. With 10,000 (the play server's setting) that is 10,000 IPv4 addresses or 16 whole /48s, and again every minute. While it is full, an address that has no count yet gets **503** for any five words, right or wrong, since it could not be counted. So friends of a page's game may have to wait until the flood ends, a minute at most after it. A server's three words, the list and ids go on for everyone, uncounted, as on a master where no page hosts. Whoever is out of guesses stays out.

With 1,000 games open, finding any one of them takes about 1.1 billion guesses: 209 years from one address, 3 years from a whole /48, 76 days from 1,000 addresses at once. (Three words at 120 a minute would take over two hours.)

**Memory.** An idle game that a page hosts takes about 12 KB in the master, measured with 1,000 of them on Linux, and no thread or timer of its own beyond its socket's. Twice 200 sockets are under 5 MB.

Forwarded addresses are accepted only from a trusted TCP peer. With `--behind-proxy`, the default trusted networks are `127.0.0.0/8` and `::1/128`. Repeat `--trusted-proxy IP-OR-CIDR` to replace those defaults. Other peers use their socket address and the normal connection limits. A trusted peer must supply the configured header or the request gets 400.

Use `cf-connecting-ip` with a trusted Cloudflare Tunnel connector that supplies Cloudflare's client address. For `x-forwarded-for`, the master reads the rightmost value of the last header. In a multi-hop chain that value can identify another proxy. Configure the final trusted proxy to verify its upstream and rewrite the header with the client address.

## STUN

`GET /ice` hands out the URLs given with `--stun stun:host:port` (repeatable). There is no default. With none, the list is empty, the master says so at start, and players reach each other only on one network. `--page-ice` is the same for games that pages host, and only `GET /ice?host=page` shows it.

`--stun-port 3478` makes the master answer STUN Binding requests itself ([master/src/stun.rs](https://github.com/voxelwright/voxelwright/blob/main/services/master/src/stun.rs), RFC 8489), so no third party sees a player's address. It answers Binding requests only, with 32 bytes (IPv4) or 44 (IPv6), at most 300 a minute for an address. It drops everything else and doesn't answer banned addresses. STUN is UDP and doesn't pass through an HTTP proxy: bind it with `--stun-ip` on an address players can reach, and list its public name with `--stun`. When full, it tries to reclaim expired entries at most once a second. It counts addresses in a table of its own, so a flood of forged UDP sources can stop STUN answering new addresses for a minute but never touches HTTP.

There is no TURN relay. A player whose network maps each destination to a new port (common on mobile carriers) may not reach a server at all.

## Configuration

Every flag, from [master/src/config.rs](https://github.com/voxelwright/voxelwright/blob/main/services/master/src/config.rs). `village-master --help` prints the same list. Times are seconds, from 0 to a year, and may be fractions.

| Flag | Default | What |
| --- | --- | --- |
| `--listen` | `127.0.0.1:8790` | Address and port for plain HTTP |
| `--hosts-listen` | none | A second address and port. With it, `GET /host` answers there and nowhere else, so who can reach that address decides who may list a server. A forwarding header is not read there: the caller is the socket's. |
| `--trusted-proxy` | loopback | TCP peer IP or CIDR trusted to supply the configured forwarding header (repeatable) |
| `--behind-proxy` | none | Header that names the caller, such as `x-forwarded-for` or `cf-connecting-ip` |
| `--stun` | none | A STUN URL for `GET /ice`. Repeatable. |
| `--stun-port` | none | Answer STUN Binding requests on this UDP port |
| `--stun-ip` | `--listen`'s address | Address the STUN port is bound on |
| `--stun-per-minute` | 300 | STUN requests answered a minute for one address |
| `--phrase-key-file` | none | A secret of 32 bytes or more that phrases are made with. Keep it: with another one, every server has another phrase. |
| `--page-origin` | none | An origin whose pages may [host a game](#a-page-that-hosts), as a browser sends it. Repeatable. Without it none may. |
| `--page-ice` | none | A STUN URL for `GET /ice?host=page`, in place of the `--stun` ones. Repeatable. Needs `--page-origin`. |
| `--max-page-games` | 200 | Games hosted by pages at once, in all |
| `--max-page-games-per-addr` | 2 | Games hosted by pages at once from one address (four times as many from one IPv6 /48) |
| `--page-most` | 8 | Most players a game hosted by a page may say it takes |
| `--wrong-words-per-minute` | 10 | Phrases nobody has that one address may ask for a minute (64 times as many from one IPv6 /48). Counted only with `--page-origin`, and for `--max-tracked-addrs` at once. |
| `--admin-token-file` | none | The operator's token. Turns on `DELETE /lobbies/<x>` and `POST /bans`. |
| `--max-lobbies` | 2000 | Lobbies at once, in all (sockets waiting for their hello count) |
| `--max-lobbies-per-addr` | 4 | Lobbies at once from one address |
| `--max-lobbies-per-48` | 16 | Lobbies at once from one IPv6 /48 |
| `--registrations-per-minute` | 10 | Server sockets opened a minute by one address |
| `--joins-per-minute` | 30 | Joins a minute by one address |
| `--lookups-per-minute` | 120 | Public reads a minute by one address, including status and ICE |
| `--host-messages-per-second` | 50 | Messages a second a server may send before its socket is closed |
| `--max-pending-joins` | 8 | Joins waiting on one server at once |
| `--offers-per-second` | 4 | Offers one server is passed a second, from everyone together (as many as `--max-pending-joins` at once after a quiet spell) |
| `--max-connections` | 4096 | Open TCP connections in all |
| `--max-connections-per-addr` | 8 | Open TCP connections from one address (trusted proxies exempt) |
| `--max-connections-per-48` | 64 | Open TCP connections from one IPv6 /48 (trusted proxies exempt) |
| `--max-tracked-addrs` | 100000 | Addresses tracked at once. At capacity, a sweep may reclaim idle entries or the oldest closed entry once per second. |
| `--max-bans` | 10000 | Bans held at once |
| `--page-size` | 200 | Lobbies in one page of `GET /lobbies`, and the most `?limit=` may ask |
| `--max-sdp` | 16384 | Bytes in one SDP |
| `--max-name` | 48 | Characters in a lobby's name, after cleaning |
| `--max-about` | 200 | Characters in a lobby's about, after cleaning |
| `--max-most` | 1000 | Most players a lobby may say it takes |
| `--join-wait` | 10 | Seconds a join waits for the server's answer |
| `--silence` | 60 | Seconds a lobby may stay silent |
| `--hello-wait` | 10 | Seconds a new server socket has to say hello |
| `--host-write` | 5 | Seconds a write to a server may take before its socket is dropped |
| `--header-read` | 10 | Seconds a client has to send a request's headers |
| `--write-stall` | 10 | Seconds a write to any client may make no progress |
| `--request` | 15 | Seconds a request may take in all, a join's wait included |

Each server socket holds a file descriptor apart from the TCP connection count, so the open-file limit (`ulimit -n`) must be above `--max-lobbies` plus `--max-connections`: 6,096 with the defaults, and twice `--max-page-games` more with `--page-origin`.

## Running it

```sh
cd services/master
cargo build --release
./target/release/village-master --listen 127.0.0.1:8790
```

It prints `village-master 0.1.0 on http://127.0.0.1:8790`, then a line for each server that comes and goes. Its logs never name an address. `docker build -t village-master master` makes an image holding only the static binary, which listens on `0.0.0.0:8790`; pass more flags after the image name. [Host a server](/hosting) covers the prebuilt archive.

The master speaks plain HTTP. Pages are served over HTTPS, so for anyone on another machine to use it, it needs an `https://` address from a proxy that ends TLS. Whether a master is reachable from the internet is its operator's decision, and so is who may list a server on it: with `--hosts-listen` on a private address, only the operator's own. `--page-origin` is a third decision, apart from both: it lets players' pages host, and lists nothing.

Neither recipe below has been set up or run. Both come from the master's README and match what the code expects of a proxy.

**Caddy** gets and renews a certificate itself and proxies WebSockets as they are:

```text
master.example.org {
	reverse_proxy 127.0.0.1:8790
}
```

Run the master with `--behind-proxy x-forwarded-for`. Caddy writes the client's address as the rightmost `X-Forwarded-For` value.

**Cloudflare Tunnel** needs no inbound port, since `cloudflared` dials out:

```yaml
# ~/.cloudflared/config.yml, after `cloudflared tunnel create village-master`
# and `cloudflared tunnel route dns village-master master.example.org`
tunnel: village-master
credentials-file: /path/to/<tunnel-id>.json
ingress:
  - hostname: master.example.org
    service: http://127.0.0.1:8790
  - service: http_status:404
```

Run `cloudflared tunnel run village-master` and the master with `--behind-proxy cf-connecting-ip`. A tunnel carries HTTP and WebSockets only, so `--stun-port` needs its own reachable UDP port.

The master's tests and end-to-end checks are in [master/README.md](https://github.com/voxelwright/voxelwright/blob/main/services/master/README.md). Signaling protocol details live in [lobby-transport](https://github.com/voxelwright/voxelwright/blob/main/.agents/skills/lobby-transport/SKILL.md).
