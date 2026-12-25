---
name: lobby-transport
description: "Player-hosted multiplayer from HTTPS: WebRTC data channels, master signaling (services/master/), node-datachannel, and NAT traversal."
---

# Lobby transport

Transport architecture for internet multiplayer: master signaling (`services/master/`), Node host peer (`engine/door.mjs` using `node-datachannel/polyfill`), and browser client (`engine/page/wire.ts`).

## Architecture & decision

- **WebRTC data channels signalled by the master** (not raw WebTransport, which requires reachable host UDP ports and cannot NAT hole-punch from browsers).
- **Master (`services/master/`):** Holds one WebSocket (`GET /host`) per host. Accepts a client's complete SDP offer, forwards it to the host, and returns the host's complete SDP answer (whole-offer signaling, no trickle). Never relays game traffic.
- **Host (`engine/door.mjs`):** Answers offers via `node-datachannel` (`node-datachannel/polyfill` exposes the W3C API in Node, sharing logic with `engine/page/wire.ts`) over three reliable data channels: `ctl`, `down` (world stream), and `up` (player requests). Any other channel is closed immediately.

## Verified WebRTC, ICE, and SCTP rules

- **Whole-offer signaling requires a gathering deadline.** Browsers and `libdatachannel` frequently stall before reaching `iceGatheringState === 'complete'`. Stop gathering on `complete`, or `300 ms` after the last candidate once a `srflx` candidate arrives, or at a `3 s` hard cap (typical gather: `0.35–0.42 s` in browsers, `10–60 ms` in Node).
- **Resolve STUN hostnames to IPv4 literals for `libdatachannel`.** Passing a STUN hostname on a host without IPv6 leaves `libjuice` waiting on a pending AAAA lookup forever, preventing gathering completion. Use `portRangeBegin`/`portRangeEnd` in the polyfill config to pin host ICE ports.
- **Do not read RTT from `node-datachannel/polyfill` `getStats()`.** Its RTT unit differs from browser WebRTC; read candidate types (`srflx`, `host`, `relay`) rather than RTT from polyfill stats.
- **Never pace throughput from `bufferedAmount` alone.** `libdatachannel`'s `bufferedAmount` counts only bytes not yet handed to `usrsctp` (which buffers `1 MiB` internally by default), so `bufferedAmount` can read `0` with `930 KB` still unread over a lossy link, and estimating link speed from it stalls healthy connections. Pace `down` with explicit receiver acknowledgments (`{ got }` on `ctl` every `100 ms`) and track the age of the oldest unacknowledged bytes.
- **`setSctpSettings({ sendBufferSize })`** applies process-wide at connection creation and cannot be set below `maxMessageSize` (`256 KiB` default). Keep join payloads small — browser data-channel throughput sits around `6–15 Mbps` across WAN links regardless of host SCTP buffer tuning, and data channels provide no receive-side backpressure against slow readers.
- **Direct NAT traversal vs TURN relay:** Endpoint-independent NATs punch directly via `srflx-srflx` pairs (~0.4–0.6 s after answer). Symmetric (endpoint-dependent) NATs paired with address/port filtering (common on cellular CGNAT and corporate firewalls) require a TURN relay with short-lived master-issued credentials (not yet deployed; owner decision).

## Reaching a local helper from an HTTPS page

- **Chromium Local Network Access (LNA):** Public-origin pages cannot `fetch` `127.0.0.1`/`localhost`/`[::1]` or open WebTransport to LAN/loopback without user permission (`ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`; headless denies immediately). Once `local-network-access` is granted, standard CORS headers suffice (no `Access-Control-Request-Private-Network` preflight needed). WebRTC to LAN hosts is not gated by LNA.
- **Safari / WebKit:** Blocks HTTPS-to-`http://127.0.0.1` `fetch`. Use **WebTransport with an ECDSA P-256 certificate hash (`<= 14` days)** to `https://127.0.0.1:<port>`, passing the hash in the URL fragment (`https://voxels.world/#helperwt=<hex>`, never sent to servers). A page served directly from `http://127.0.0.1` is a secure context in Safari and can use plain `fetch`. With `@fails-components/webtransport` Node clients, pass `requireUnreliable: true` so a failed QUIC handshake does not fall back to HTTP/2 and reject unhandled.

## Host packaging & unverified edges

- `node-datachannel` ships prebuilt N-API 8 optional packages across Linux (`x64`/`arm64` gnu/musl), macOS, Windows, and Android.
- **Not yet verified:** iPhone Safari over cellular/CGNAT, symmetric-NAT TURN fallback, Firefox, and single-file host binary packaging. Refresh when `node-datachannel` upgrades or browser LNA/WebTransport rules change.
