// How far a server is, in ms (#2386). A page can send no datagram of its own making, but it can ask any STUN server for
// its own address, and a dedicated server answers that on a port of its own (engine/ping.mjs): one round trip to the
// machine the game would run on, by the path it would use. No answer is null: the list shows a dash.
//
// Where to ask comes from the master, so it is read as an IP address and a port and nothing else: no name to look up,
// no other scheme, nothing after it.

/** How long one server is waited on, ms. */
export const LATENCY_MOST = 2000
/** How many are asked at once: a browser holds only so many connections, and a full uplink would time itself. */
const AT_ONCE = 4

/** `1.2.3.4:50000` or `[2001:db8::1]:50000` as a STUN address, or null. */
export function stunOf(ping: unknown): string | null {
  if (typeof ping !== 'string' || ping.length > 60) return null
  const m = /^(?:(\d{1,3}(?:\.\d{1,3}){3})|\[([0-9a-f:.]{2,45})\]):(\d{4,5})$/i.exec(ping)
  if (!m) return null
  const port = Number(m[3])
  if (port < 1024 || port > 65535) return null
  if (m[1]) return m[1].split('.').every((n) => Number(n) < 256) ? `stun:${m[1]}:${port}` : null
  // (The browser's own reading of an IPv6 address: it knows which strings are one.)
  return m[2].includes(':') && URL.canParse(`http://[${m[2]}]/`) ? `stun:[${m[2]}]:${port}` : null
}

let running = 0
const waiting: (() => void)[] = []

/** The round trip to `ping` (an address and a port, as the master lists it) in ms, or null where nothing answered. */
export async function latency(ping: unknown, signal?: AbortSignal): Promise<number | null> {
  const urls = stunOf(ping)
  if (!urls || typeof RTCPeerConnection !== 'function') return null
  while (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go))
  running++
  try { return signal?.aborted ? null : await asked(urls, signal) } finally { running--; waiting.shift()?.() }
}

/**
 * The same, told as it is learnt. A page that is busy (a city loading) hears an answer late and never early, so a
 * server that answers is asked twice more, and the shortest is how far it is.
 */
export async function nearest(ping: unknown, say: (ms: number | null) => void, signal?: AbortSignal): Promise<void> {
  let best = Infinity
  for (let i = 0; i < 3; i++) {
    const ms = await latency(ping, signal)
    if (signal?.aborted) return
    if (ms === null) { if (!i) say(null); return }
    if (ms < best) say(best = ms)
  }
}

async function asked(urls: string, signal?: AbortSignal): Promise<number | null> {
  let pc: RTCPeerConnection
  try { pc = new RTCPeerConnection({ iceServers: [{ urls }] }) } catch { return null }
  const stop = new AbortController()
  try {
    return await new Promise<number | null>((done) => {
      const nothing = () => done(null)
      const cap = setTimeout(nothing, LATENCY_MOST)
      stop.signal.addEventListener('abort', () => clearTimeout(cap))
      signal?.addEventListener('abort', nothing, { signal: stop.signal })
      let from = 0, host = false
      pc.addEventListener('icecandidate', (e) => {
        const now = performance.now(), kind = / typ (host|srflx)\b/.exec(e.candidate?.candidate ?? '')?.[1]
        // The question leaves as the first of this machine's own addresses is found: what comes before that is the
        // browser getting ready, not the way there.
        if (kind === 'host' && !host) { host = true; from = now }
        if (kind === 'srflx') done(Math.max(1, Math.round(now - from)))
      })
      pc.createDataChannel('ping')
      pc.createOffer().then((o) => { if (!host) from = performance.now(); return pc.setLocalDescription(o) }).catch(nothing)
    })
  } finally { stop.abort(); pc.close() }
}
