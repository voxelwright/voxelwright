// A page's way into a world it was not served by (#526): a dedicated server on someone's own machine, found through a
// master server (`?master=<address>&lobby=<id or code>`) and reached straight over WebRTC data channels. The door on
// the other end (engine/door.mjs, which says what goes over each channel) carries the world's HTTP over them; here it
// is a `fetch` that link.ts uses in place of the browser's.
//
// The host is a stranger. What comes through this door is data: replies and the world's stream, bounded in size,
// never code, markup or styles, never an address to send anything to. link.ts takes no plugin's page side through a
// door, and this page draws its own release's tiles (bay.ts), never a host's. Who this page is to a server is a key
// it keeps and never sends: it signs the one connection it is on, so no host can be it anywhere else.
import { where } from './bay.ts'
import { FRAME_MOST } from './link.ts'
import { isPhrase } from './join-link.ts'
import { doorClock, sane } from './door-clock.ts'
import type { SkyAsk } from './world-sky.ts'
import { COLOURS } from '../rules/player-colour.mjs'
import { CHUNK, CHUNK_LEAST, PROTO, fingerprintOf, gathered, plain, signed, unlike } from './wire.ts'

export interface Door {
  /** Who this page is in that world (its `by`), as the server says: made there from this page's key. */
  readonly you: string
  /** The name others see over this page's person (the server makes two that look alike differ). */
  readonly name: string
  /** The release this page draws (the world must stand on it), or null for the generated town. */
  readonly pin: string | null
  /** Its place among those here, as the door numbers them (door.mjs `spot`): where it stands is dealt by it (arrival.ts). 0 where the server said none. */
  readonly spot: number
  /** What the server said of itself as it let this page in. Text someone typed: to be shown as text. */
  readonly server: { name: string; about: string; most: number; build: string; admins: boolean; /** Its phrase (guide/multiplayer.md), where it has one. */ phrase: string | null }
  /** A request to the world, as `fetch` makes one, through the door. A stream is a Response whose body comes as the world says it. */
  fetch(path: string, init?: RequestInit): Promise<Response>
  /** Whether this page may make a thing now, as the server says (only admins build there, or too many made this minute): why not, or null. Asked before any model is. */
  may(): Promise<string | null>
  /** Who is here now, as the server names them (the lobby's panel, lobbies.ts): `me` marks this page. Empty when the server did not answer. */
  people(): Promise<{ name: string; me: boolean; /** Theirs on the map (rules/player-colour.mjs); a server that says none, or no such colour, gives none. */ colour?: string }[]>
  /** The server's time now, ms (door-clock.ts), or null while it has not said: a server of an older build never does. */
  time(): number | null
  /** The stream to the world broke and will not mend: the door is closed, and `ongone` told why. */
  lost(why: string): void
  /** The lobby from the console (`engine.lobby`): an admin's password, then what an admin may do. */
  readonly lobby: Lobby
  /** Told once when the door closes for good: the server is gone, or sent this page away. `back`: whether going in again is any use (its line dropped or it stopped; not someone kicked, banned, or here in another tab). */
  ongone: ((why: string, back: boolean) => void) | null
  /** Told when the server says something to everyone. */
  ontold: ((text: string) => void) | null
}
export interface Lobby {
  readonly you: string
  readonly name: string
  readonly server: Door['server']
  /** Becomes an admin until this page leaves. */
  admin(password: string): Promise<Answer>
  who(): Promise<Answer>
  kick(you: string): Promise<Answer>
  /** By someone's id; with `address`, by the address they came from too. */
  ban(you: string, o?: { address?: boolean }): Promise<Answer>
  unban(you: string): Promise<Answer>
  bans(): Promise<Answer>
  /** Sets the server's password, or none with null. */
  lock(password: string | null): Promise<Answer>
  most(n: number): Promise<Answer>
  /** Who may build: everyone, or admins only (walking and talking stay everyone's). */
  build(who: 'everyone' | 'admins'): Promise<Answer>
  /** The sky everyone there is under (world-sky.ts), as it is now, once what is asked of it is done: `{ok, sky: {hour, rain, cloud, fog, day, plan}}`. */
  sky(ask?: SkyAsk): Promise<Answer>
  say(text: string): Promise<Answer>
  rename(name: string, about?: string): Promise<Answer>
  /** A request through the door, for the console and the checks: the same the page's own modules make. */
  fetch(path: string, init?: RequestInit): Promise<Response>
}
type Answer = { ok?: true; why?: string; [k: string]: unknown }

/**
 * Why a join did not happen, as a word a panel can say a line for (lobbies.ts), beside the words this file has always
 * said (`message`, which the checks read). `wait`: seconds before trying again is any use, where it is known.
 *   master    the master did not answer (or said something this page does not read)
 *   slow      the master asks this page to wait (429), or refuses its address for now (403)
 *   gone      no server of that lobby is listed (404)
 *   pin       the server holds another release
 *   older     this page speaks an older protocol than the server: `message` says to load it again
 *   newer     this page speaks a newer one, as a server does not yet: `message` says to wait
 *   busy      the server has joins waiting (the master's 503, or the door's own)
 *   silent    the host did not answer: the master's 504, or no answer to the hello
 *   network   no channel opened: the host is behind a network that lets nobody in, or this one lets nothing out
 *   full      the server is full
 *   banned    banned from this server
 *   password  asks for a password, and none was given
 *   wrong     a wrong password
 *   tries     too many wrong passwords: `wait`
 *   other     anything else the server said
 */
export type Why = 'master' | 'slow' | 'gone' | 'pin' | 'older' | 'newer' | 'busy' | 'silent' | 'network' | 'full' | 'banned' | 'password' | 'wrong' | 'tries' | 'other'
export class Refused extends Error {
  readonly why: Why
  readonly wait: number
  constructor(message: string, why: Why, wait = 0) { super(message); this.why = why; this.wait = wait }
}
/** The word for what a server's door said (door.mjs `greet`, `answer`): its own words, read by what they begin with. */
const doorWhy = (said: string): { why: Why; wait: number } => {
  const wait = Number(/wait (\d+) s/.exec(said)?.[1] ?? 0)
  if (said === 'the server is full') return { why: 'full', wait }
  if (said === 'this server asks for a password') return { why: 'password', wait }
  if (said === 'wrong password') return { why: 'wrong', wait }
  if (said.startsWith('too many wrong passwords')) return { why: 'tries', wait }
  if (said === 'you are banned from this server') return { why: 'banned', wait }
  if (said.startsWith('the server is busy')) return { why: 'busy', wait }
  if (/ release |another world/.test(said)) return { why: 'pin', wait }
  return { why: 'other', wait }
}
/** The protocol a door that refused this page speaks: the number beside its words, or in them where it is of a build that sent only words. */
const protoOf = (refuse: { why?: unknown; proto?: unknown } | undefined): number | undefined => {
  const n = typeof refuse?.proto === 'number' ? refuse.proto : Number(/^this server speaks protocol (\d+)/.exec(String(refuse?.why))?.[1])
  return Number.isInteger(n) && n >= 1 ? n : undefined
}
/** What a page is doing as it joins (for a panel to say): finding the lobby, calling the host through the master, opening the line, saying hello. */
export type Stage = 'finding' | 'calling' | 'opening' | 'hello'

/** How long the page waits on the host: a channel to open, a hello's answer, a reply; and silence before the door is taken for gone. */
const OPEN_WAIT = 20_000, HELLO_WAIT = 10_000, REPLY_WAIT = 30_000, SILENT = 8_000
/** Pings whose answers are waited for: older ones are given up on. */
const PINGS_OUT = 8
/** The least time between two words of how much of the world's stream has come, ms. */
const GOT_EVERY = 100

/** Whether what the door said (door.mjs, server.mjs) as it let go of this page is something to come back from: it is stopping or starting again, or the line was too slow or silent. */
export const comesBack = (said: string): boolean => /^(the server is stopping|it is starting again|nothing heard from this page|this page fell too far behind|this page does not read what it asked for)/.test(said)

/** The key this browser keeps for servers (IndexedDB; its private half cannot be read out): who it is to them, across reloads and tabs. Where nothing can be kept, a new one each time. */
export async function keyPair(): Promise<CryptoKeyPair> {
  const make = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  try {
    const db = await new Promise<IDBDatabase>((ok, no) => { const r = indexedDB.open('village-door', 1); r.onupgradeneeded = () => r.result.createObjectStore('keys'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
    const had = await new Promise<CryptoKeyPair | undefined>((ok, no) => { const r = db.transaction('keys').objectStore('keys').get('me'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error) })
    if (had?.privateKey && had.publicKey) return had
    const pair = await make()
    await new Promise<void>((ok, no) => { const t = db.transaction('keys', 'readwrite'); t.objectStore('keys').put(pair, 'me'); t.oncomplete = () => ok(); t.onerror = () => no(t.error) })
    return pair
  } catch { return make() }
}
export const base64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)))

/** Reads a small JSON answer of the master, at most a megabyte of it, or says why not in plain words. */
export async function asked(r: Response): Promise<Record<string, unknown>> {
  const reader = r.body?.getReader(), parts: Uint8Array[] = []
  let size = 0
  for (;;) { const got = await reader?.read(); if (!got || got.done) break; size += got.value.length; if (size > 1 << 20) { void reader!.cancel(); throw new Error('the master said too much') } parts.push(got.value) }
  let v: unknown = null
  try { v = JSON.parse(await new Blob(parts as BlobPart[]).text()) } catch { /* said below */ }
  if (!v || typeof v !== 'object') throw new Error(`the master did not answer (${r.status})`)
  return v as Record<string, unknown>
}
const why = (v: Record<string, unknown>, fallback: string) => (typeof v.why === 'string' ? plain(v.why, 200) : fallback)

/** A plain notice of what the door did (a join that failed, a server gone), as text; null takes it away. */
export function notice(words: string | null): void {
  const say = document.getElementById('door-notice') ?? document.body.appendChild(Object.assign(document.createElement('div'), { id: 'door-notice' }))
  say.style.cssText = 'position:fixed;left:50%;top:max(16px,env(safe-area-inset-top));transform:translateX(-50%);max-width:min(560px,calc(100vw - 32px));padding:12px;font:500 18px/1.4 system-ui,sans-serif;color:#e8ecf1;background:#10141acc;border-radius:8px;z-index:99;text-align:center;pointer-events:none'
  say.textContent = words ?? ''
  say.hidden = !words
}

/**
 * Joins the lobby: asks the master for it and for the ICE servers, sends this page's whole offer, opens the channels
 * and says hello. Resolves with the door once the server has let this page in; rejects with why it did not, in plain
 * words. A server that asks for a password asks for it in the browser's own prompt: it is never put in an address.
 * Given up (`signal`), it rejects at once with the signal's reason: what it was asking is hung up on, and its
 * connection closed.
 */
export async function enter(o: {
  master: string; lobby: string; name: string | null
  /** Asks for the server's password where it asks one (a panel's field, lobbies.ts): null gives up. Without it, the browser's own prompt. Never kept: it goes in the hello and nowhere else. */
  password?: (asks: { why: 'password' | 'wrong' | 'tries'; wait: number }) => Promise<string | null>
  /** Told what the join is doing now. */
  stage?: (now: Stage) => void
  /** Gives the join up. */
  signal?: AbortSignal
}): Promise<Door> {
  const { signal } = o, on = unless(signal)
  const master = URL.parse(o.master)
  if (!master || !['http:', 'https:'].includes(master.protocol) || master.username || master.password) throw new Refused('Could not join: ?master= is the address of a master server', 'master')
  const base = master.href.replace(/\/$/, '')
  const id = encodeURIComponent(o.lobby)
  const pin = (await on(where())).release
  o.stage?.('finding')
  let looked: Response | null = null
  const record = await on(fetch(`${base}/lobbies/${id}`, { credentials: 'omit', signal }).then((r) => { looked = r; return asked(r) }).catch((e: Error) => { throw new Refused(e instanceof TypeError ? 'Could not join: the master did not answer' : `Could not join: ${e.message}`, 'master') }))
  if (typeof record.pin !== 'string') { const r = looked as Response | null; throw new Refused(`Could not join: ${why(record, 'no server of that lobby is listed')}`, r?.status === 429 || r?.status === 403 ? 'slow' : r?.status === 404 ? 'gone' : 'master', Number(r?.headers.get('Retry-After')) || 0) }
  if (record.pin !== (pin ?? 'town')) throw new Refused(`That server holds ${record.pin === 'town' ? 'the generated town' : `San Francisco release ${record.pin.slice(0, 12)}`}, and this page draws ${pin ? `release ${pin.slice(0, 12)}` : 'the town'}: it has not joined.`, 'pin')
  const ice = await on(fetch(`${base}/ice`, { credentials: 'omit', signal }).then(asked).catch(() => ({ iceServers: [] })))
  const iceServers = Array.isArray(ice.iceServers) ? (ice.iceServers as RTCIceServer[]).filter((s) => [].concat(s.urls as never).every((u: string) => typeof u === 'string' && /^(stun|stuns|turn|turns):/.test(u))) : []
  const keys = await on(keyPair())
  let password: string | undefined
  // A locked server is asked again with a password once one is given.
  for (;;) {
    const tried = await knock({ base, id, iceServers, pin, name: o.name, keys, password, stage: o.stage, signal })
    password = undefined
    if ('door' in tried) return tried.door
    if (!tried.refused) throw new Refused(`Could not join: ${tried.why}`, tried.code ?? 'other', tried.wait)
    const apart = unlike(PROTO, tried.proto)
    if (apart) throw new Refused(`The server did not let this page in: ${apart.words}`, apart.why)
    const said = doorWhy(tried.why)
    if (said.why !== 'password' && said.why !== 'wrong' && !(said.why === 'tries' && o.password)) throw new Refused(`The server did not let this page in: ${tried.why}`, said.why, said.wait)
    const given = o.password ? await on(o.password({ why: said.why, wait: said.wait })) : prompt(said.why === 'wrong' ? 'That password was wrong. The server’s password:' : 'This server asks for a password:')
    if (!given) throw new Refused('This server asks for a password, and none was given.', 'password')
    password = given
  }
}

/** What a promise comes to, unless `signal` gives up first: then the wait for it is over, with the signal's reason. */
export function unless(signal?: AbortSignal): <T>(p: Promise<T>) => Promise<T> {
  if (!signal) return (p) => p
  const left = new Promise<never>((_, no) => { if (signal.aborted) no(signal.reason); else signal.addEventListener('abort', () => no(signal.reason), { once: true }) })
  left.catch(() => { /* said by whoever waits */ })
  return (p) => Promise.race([left, p])
}

/** One try at the server's door: a peer connection through the master, then hello. `refused` when the server itself said no. Its connection is closed however it ends, but with a door. */
async function knock(o: { base: string; id: string; iceServers: RTCIceServer[]; pin: string | null; name: string | null; keys: CryptoKeyPair; password?: string; stage?: (now: Stage) => void; signal?: AbortSignal }): Promise<{ door: Door } | { why: string; refused: boolean; code?: Why; wait?: number; proto?: number }> {
  const pc = new RTCPeerConnection({ iceServers: o.iceServers })
  let door: Door | null = null
  try {
    const tried = await hello(pc, o)
    if ('door' in tried) door = tried.door
    return tried
  } finally { if (!door) pc.close() }
}
async function hello(pc: RTCPeerConnection, o: Parameters<typeof knock>[0]): ReturnType<typeof knock> {
  const on = unless(o.signal)
  const ch = { ctl: pc.createDataChannel('ctl'), down: pc.createDataChannel('down'), up: pc.createDataChannel('up') }
  for (const c of Object.values(ch)) c.binaryType = 'arraybuffer'
  const fail = (why: string, refused = false, code?: Why, wait = 0) => ({ why, refused, code, wait })
  await on(pc.createOffer().then((offer) => pc.setLocalDescription(offer)))
  await on(gathered(pc, o.iceServers.length > 0))
  o.stage?.('calling')
  // No preflight: the master reads the body as JSON whatever its type.
  const r = await on(fetch(`${o.base}/lobbies/${o.id}/join`, { method: 'POST', signal: o.signal, credentials: 'omit', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ sdp: pc.localDescription!.sdp }) }).catch(() => null))
  if (!r) return fail('the master did not answer', false, 'master')
  const v: Record<string, unknown> = await on(asked(r).catch((e: Error) => ({ why: e.message })))
  if (r.status === 404) return fail('that server is gone', false, 'gone')
  if (r.status === 409) return fail(why(v, 'the server refused'), true)
  // The master's own refusals (guide/master.md): each its own word.
  const master: Record<number, Why> = { 429: 'slow', 403: 'slow', 503: 'busy', 504: 'silent' }
  if (!r.ok || typeof v.sdp !== 'string') return fail(why(v, `the master said ${r.status}`), false, master[r.status] ?? 'master', Number(r.headers.get('Retry-After')) || 0)
  const fingerprint = fingerprintOf(v.sdp)
  if (!fingerprint) return fail('the server\'s answer has no fingerprint')
  o.stage?.('opening')
  await on(pc.setRemoteDescription({ type: 'answer', sdp: v.sdp }))
  const open = (c: RTCDataChannel) => new Promise<void>((done, no) => { if (c.readyState === 'open') done(); c.addEventListener('open', () => done(), { once: true }); c.addEventListener('close', () => no(new Error('closed')), { once: true }) })
  const opened = await on(Promise.race([Promise.all(Object.values(ch).map(open)).then(() => true, () => false), new Promise<boolean>((done) => setTimeout(() => done(false), OPEN_WAIT))]))
  if (!opened) return fail('no line to the server opened: it may be behind a network that lets nobody in', false, 'network')
  o.stage?.('hello')
  if (!((pc.sctp?.maxMessageSize ?? 0) >= CHUNK_LEAST)) return fail('the server\'s channels take messages too small for this page')
  // Who this page is: its key, and its signature over this connection's fingerprint alone.
  const key = base64(await on(crypto.subtle.exportKey('spki', o.keys.publicKey)))
  const sig = base64(await on(crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, o.keys.privateKey, new TextEncoder().encode(signed(fingerprint)))))
  const said = await on(new Promise<Record<string, unknown> | null>((done) => {
    const t = setTimeout(() => done(null), HELLO_WAIT)
    ch.ctl.addEventListener('message', (e) => { clearTimeout(t); try { done(JSON.parse(String(e.data).slice(0, 4096))) } catch { done(null) } }, { once: true })
    ch.ctl.send(JSON.stringify({ hello: { proto: PROTO, pin: o.pin ?? 'town', name: o.name, key, sig, ...(o.password ? { password: o.password } : {}) } }))
  }))
  const w = said?.welcome as Record<string, unknown> | undefined
  const refuse = said?.refuse as { why?: unknown; proto?: unknown } | undefined, refusal = refuse?.why
  if (!w || typeof w.you !== 'string' || !/^[a-z0-9]{1,24}$/.test(w.you)) return typeof refusal === 'string' ? { ...fail(plain(refusal, 200), true), proto: protoOf(refuse) } : fail('the server did not answer the hello', false, 'silent')
  return { door: admitted(pc, ch, w, o.pin) }
}

/** The door of a connection the server has let in. (Out of this file for its check, test/stream-opening.mjs.) */
export function admitted(pc: RTCPeerConnection, ch: { ctl: RTCDataChannel; down: RTCDataChannel; up: RTCDataChannel }, w: Record<string, unknown>, pin: string | null): Door {
  const s = (w.server ?? {}) as Record<string, unknown>
  const server = { name: plain(s.name, 48), about: plain(s.about, 200), most: Number(s.most) || 0, build: s.build === 'admins' ? 'admins' : 'everyone', admins: s.admins === true, phrase: isPhrase(s.phrase) ? s.phrase : null }
  const you = w.you as string, name = plain(w.name, 30), spot = Number.isInteger(w.spot) && (w.spot as number) >= 0 && (w.spot as number) < 4096 ? w.spot as number : 0
  const chunk = Math.min(CHUNK, pc.sctp?.maxMessageSize ?? CHUNK)
  // (Silence is counted by the monotonic clock: setting the machine's own is not eight seconds of it.)
  let n = 0, gone = false, heard = performance.now()
  const clock = doorClock()
  /**
   * Replies awaited, by request: their head once it comes and the parts so far. A stream's head comes on `up`, its
   * bytes on `down` and its end on `ctl`, and nothing orders one channel against another (#2387): `early` and
   * `ended` are what came of it before its head, kept until the head says what they are.
   */
  const waiting = new Map<number, { done(r: Response): void; no(e: Error): void; head?: { s: number; t: string; k: number }; parts: ArrayBuffer[]; early: Uint8Array<ArrayBuffer>[]; ended?: string; size: number; timer: ReturnType<typeof setTimeout> }>()
  /** Gives up on a reply, and lets go of all that came of it. */
  const drop = (k: number, e: Error) => { const w = waiting.get(k); if (w) { waiting.delete(k); clearTimeout(w.timer); w.no(e) } }
  /** Streams open, by request: where their bytes go. */
  const streams = new Map<number, ReadableStreamDefaultController<Uint8Array>>()
  const asking = new Map<number, (v: Answer) => void>()
  let current: number | null = null
  const send = (c: RTCDataChannel, m: unknown) => { try { c.send(JSON.stringify(m)) } catch { /* closing */ } }
  const fetch = async (path: string, init?: RequestInit): Promise<Response> => {
    if (gone) throw new TypeError('the server is gone')
    const body = new Uint8Array(await new Response(init?.body).arrayBuffer())
    const m = (init?.method ?? 'GET').toUpperCase(), k = n++
    return new Promise<Response>((done, no) => {
      const timer = setTimeout(() => drop(k, new TypeError('the server did not answer')), REPLY_WAIT)
      waiting.set(k, { done, no, parts: [], early: [], size: 0, timer })
      init?.signal?.addEventListener('abort', () => { drop(k, new DOMException('aborted', 'AbortError')); const c = streams.get(k); if (c) { streams.delete(k); send(ch.ctl, { unstream: k }); try { c.error(new DOMException('aborted', 'AbortError')) } catch { /* closed */ } } })
      const parts = Math.ceil(body.length / chunk)
      try {
        // The head and every part in one go: the door takes a request's parts as the messages that follow its head.
        ch.up.send(JSON.stringify({ n: k, m, p: path, k: parts }))
        for (let i = 0; i < parts; i++) ch.up.send(body.subarray(i * chunk, (i + 1) * chunk))
      } catch { drop(k, new TypeError('the server is gone')) }
    })
  }
  const ask = (m: Record<string, unknown>) => new Promise<Answer>((done) => { const k = n++; asking.set(k, done); send(ch.ctl, { n: k, ...m }); setTimeout(() => { if (asking.delete(k)) done({ why: 'the server did not answer' }) }, REPLY_WAIT) })
  const op = (lobby: Record<string, unknown>) => ask({ lobby })
  const lobby: Lobby = {
    you, name, server,
    admin: (password) => ask({ admin: password }),
    who: () => op({ op: 'who' }), kick: (you) => op({ op: 'kick', you }), ban: (you, b) => op({ op: 'ban', you, address: !!b?.address }), unban: (you) => op({ op: 'unban', you }), bans: () => op({ op: 'bans' }),
    lock: (password) => op({ op: 'password', password }), most: (most) => op({ op: 'most', most }), build: (who) => op({ op: 'build', who }), say: (text) => op({ op: 'say', text }), rename: (name, about) => op({ op: 'rename', name, about }), sky: (ask) => op({ op: 'sky', ...ask }),
    fetch,
  }
  const end = (why: string, back = false) => {
    if (gone) return
    gone = true
    clearInterval(beat); clearTimeout(later)
    for (const [, w] of waiting) { clearTimeout(w.timer); w.no(new TypeError(why)) }
    waiting.clear()
    for (const [, c] of streams) { try { c.error(new TypeError(why)) } catch { /* closed */ } }
    streams.clear()
    for (const [, a] of asking) a({ why })
    asking.clear()
    try { pc.close() } catch { /* already */ }
    self.ongone?.(why, back)
  }
  // Not known is not allowed: a page that cannot ask makes nothing.
  const may = async () => { const a = await ask({ may: 'make' }); return a.ok === true ? null : plain(a.why ?? 'the server did not say', 200) }
  const people = async () => { const a = await ask({ people: true }); return Array.isArray(a.people) ? (a.people as unknown[]).slice(0, 256).map((p) => ({ name: plain((p as { name?: unknown })?.name, 30), me: (p as { me?: unknown })?.me === true, colour: COLOURS.find((c) => c === (p as { colour?: unknown })?.colour) })) : [] }
  const self: Door = { you, name, pin, spot, server, fetch, may, people, lobby, time: clock.now, ongone: null, ontold: null, lost: (why) => end(`The world's stream broke: ${why}`, true) }
  // A ping every two seconds; nothing back for eight and the server is taken for gone (a killed host says nothing).
  // Each has a number, and when it went is kept here: a host says which it answers, never when it was asked.
  const out = new Map<number, number>()
  let pings = 0
  const ping = () => {
    out.set(++pings, performance.now())
    if (out.size > PINGS_OUT) out.delete(pings - PINGS_OUT)
    send(ch.ctl, { ping: pings })
  }
  const beat = setInterval(() => { if (performance.now() - heard > SILENT) return end('The server is gone: nothing has been heard from it for a while.', true); ping() }, 2000)
  ch.ctl.addEventListener('message', (e) => {
    heard = performance.now()
    if (typeof e.data !== 'string' || e.data.length > 1 << 20) return
    let m: Record<string, unknown>
    try { m = JSON.parse(e.data) } catch { return }
    if (!m || typeof m !== 'object') return
    if (typeof m.pong === 'number') {
      const sent = out.get(m.pong)
      out.delete(m.pong)
      if (sent !== undefined && sane(m.at)) clock.heard(sent, m.at, heard)
      return
    }
    if (m.gone) { const said = plain((m.gone as { why?: unknown }).why, 200); return end(`The server sent this page away: ${said}`, comesBack(said)) }
    if (m.told) return self.ontold?.(plain((m.told as { text?: unknown }).text, 200))
    if (m.end) {
      const k = Number((m.end as { n?: unknown }).n), c = streams.get(k), w = waiting.get(k), why = String((m.end as { why?: unknown }).why ?? 'the world hung up').slice(0, 200)
      if (c) { streams.delete(k); try { c.error(new TypeError(why)) } catch { /* closed */ } }
      else if (w && !w.head) w.ended ??= why
      return
    }
    if (Number.isInteger(m.n) && asking.has(m.n as number)) { const a = asking.get(m.n as number)!; asking.delete(m.n as number); a(m as Answer) }
  })
  ch.up.addEventListener('message', (e) => {
    heard = performance.now()
    if (typeof e.data === 'string') {
      let h: { n?: unknown; s?: unknown; t?: unknown; k?: unknown; stream?: unknown }
      try { h = JSON.parse(e.data.slice(0, 4096)) } catch { return end('The server said something this page does not read.') }
      const k = Number(h.n), w = waiting.get(k)
      // (A stream that opens for a request given up on is hung up on: a page may have one at a time.)
      if (!w) { current = null; if (h.stream === true && !streams.has(k)) send(ch.ctl, { unstream: k }); return }
      const status = Number(h.s)
      if (!(status >= 200 && status <= 599)) return drop(k, new TypeError('the server said something this page does not read'))
      if (h.stream === true && status === 200) {
        waiting.delete(k); clearTimeout(w.timer)
        const { early, ended } = w
        return w.done(new Response(new ReadableStream<Uint8Array>({
          start: (c) => { for (const b of early) c.enqueue(b); if (ended === undefined) streams.set(k, c) },
          // Asked for more once what came early has been read: one that had ended by then ends here.
          pull: (c) => { if (ended !== undefined) c.error(new TypeError(ended)) },
          cancel: () => { streams.delete(k); send(ch.ctl, { unstream: k }) },
        }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } }))
      }
      const parts = Number(h.k)
      if (!(Number.isInteger(parts) && parts >= 0 && parts <= FRAME_MOST / 1024)) return end('The server sent a reply too big for this page.')
      // Only a type of data: whatever the host says, a reply is never markup to this page.
      w.head = { s: status, t: /^application\/(json|octet-stream)\b/.test(String(h.t)) ? String(h.t).split(';')[0] : 'text/plain', k: parts }
      // Not a stream: what came as one is nothing.
      w.early = []; w.size = 0
      current = k
      if (!parts) finish(k)
      return
    }
    // A part of the reply under way.
    const w = current === null ? null : waiting.get(current)
    if (!w?.head) return
    const part = e.data as ArrayBuffer
    w.size += part.byteLength
    if (w.size > FRAME_MOST) return end('The server sent a reply too big for this page.')
    w.parts.push(part)
    if (w.parts.length === w.head.k) finish(current!)
  })
  const finish = (k: number) => {
    const w = waiting.get(k)!
    waiting.delete(k); clearTimeout(w.timer); current = null
    w.done(new Response(w.head!.s === 204 || w.head!.s === 304 ? null : new Blob(w.parts), { status: w.head!.s, headers: { 'Content-Type': w.head!.t } }))
  }
  // How much of the world's stream has come, said to a door that asks (`got` in its welcome): by that it knows how far
  // behind this page's line is. Said as something comes, so that a page in the background, whose timers are slow, says it too.
  const asks = w.got === true
  let bytes = 0, told = 0, later: ReturnType<typeof setTimeout> | undefined
  const got = () => { clearTimeout(later); later = undefined; if (gone) return; told = performance.now(); send(ch.ctl, { got: bytes }) }
  ch.down.addEventListener('message', (e) => {
    heard = performance.now()
    const b = e.data as ArrayBuffer
    if (asks) {
      bytes += b.byteLength
      if (heard - told >= GOT_EVERY) got()
      else later ??= setTimeout(got, GOT_EVERY - (heard - told))
    }
    if (!(b instanceof ArrayBuffer) || b.byteLength < 4) return
    const k = new DataView(b).getUint32(0, true), c = streams.get(k)
    if (c) { try { c.enqueue(new Uint8Array(b, 4)) } catch { /* closed */ } return }
    // Before its head: kept, as much as a reply may be (a piece costs more than its bytes, so that many small ones are
    // held to it too). For a request nobody made, or one that is over, it is nothing.
    const w = waiting.get(k)
    if (!w || w.head || b.byteLength === 4) return
    w.size += b.byteLength + 128
    if (w.size > FRAME_MOST) return drop(k, new TypeError('too much of the world came before the server said it was open'))
    w.early.push(new Uint8Array(b, 4))
  })
  // The first at once, before the world's history fills the line: nothing measures its clock better.
  ping()
  for (const c of Object.values(ch)) c.addEventListener('close', () => end('The server is gone: the line to it closed.', true))
  pc.addEventListener('connectionstatechange', () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') end('The server is gone: the line to it broke.', true) })
  return self
}
