// The door of a dedicated server (#526): strangers' pages reach the world through it, and nothing else does.
//
// It holds the host's socket to a master server (protocol v1, issue #526 and guide/master.md), answers each page's
// whole offer with a whole answer (node-datachannel, the lobby-transport skill's recipe), and carries the world's HTTP
// over three data channels:
//   ctl   JSON. The page's hello first: {hello: {proto, pin, name, key, sig, password?}}, where key is the page's
//         public key (SPKI, base64) and sig its signature (ECDSA P-256, SHA-256, IEEE P1363, base64) over
//         `village-door-1 <this connection's DTLS fingerprint>` (page/wire.ts `signed`). The door answers
//         {welcome: {you, name, spot, got, server}} (spot: the lowest place number nobody else here holds; got: true, the door
//         asks to be told {got: n}, all the bytes that have come on `down`, at most every 100 ms and only while more come) or {refuse: {why, proto?}} and closes (proto: the
//         door's own, where the page's is another). Then {ping} and {pong, at} (the ping's own value back, and the door's time in ms as it answers: page/door-clock.ts), {unstream: n} (the
//         page stops reading a stream), an admin's password and the lobby's ops ({n, admin}, {n, lobby: {op}}
//         answered {n, ok} or {n, why}), who is here for anyone let in ({n, people: true}: {n, ok, people: [{name, me?}]}), {told: {text}} (the server says something), {end: {n, why}} (a stream ended)
//         and {gone: {why}} (the door closes this connection).
//   up    a request: a JSON head {n, m (method), p (path and query), k (parts)}, then k binary parts that are its
//         body. Its reply: {n, s (status), t (type), k}, then k binary parts; or {n, s: 200, stream: true} for a stream.
//   down  a stream's bytes: each message is four bytes (the request's n, little-endian) and what follows.
// A message is at most what both ends take (page/wire.ts CHUNK), and a peer that takes less than CHUNK_LEAST is refused.
//
// Who someone is comes from their connection: `you` is made from the page's public key, with a key only this server
// holds, and the page proves it holds the private key on this connection alone. Every request a connection makes is
// done as `you`, whatever `by` the page wrote. The door passes only the routes in ROUTES, rebuilds each address from
// the table, and holds each connection to limits of its own. Nothing a page sends is run: it is checked and passed on
// as data, or refused.
import { createHmac, createPublicKey, randomBytes, scrypt as scryptCb, timingSafeEqual, verify } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { promisify } from 'node:util'
import { setSctpSettings } from 'node-datachannel'
import { RTCPeerConnection } from 'node-datachannel/polyfill'
import { text } from './text.ts'
import { CHUNK, CHUNK_LEAST, PROTO, fingerprintOf, gathered, signed, unlike } from './page/wire.ts'
import { BODIES, ECHO, REPLACED, STATE } from './page/frames.ts'
import { Line, Newest } from './serve/newest.ts'
import { PAGE_STAYS, SEATS } from './rules/car-seats.ts'
import { shotsCost } from './rules/shots.ts'
import { colourOf } from './rules/player-colour.ts'
import type { BinaryLike, ScryptOptions } from 'node:crypto'
import type { Frame } from './serve/asks.ts'
import type { AskSent } from './serve/protocol.ts'

// ── What the door uses of node-datachannel's polyfill ──
// (The library declares these by a browser's own names, which Node's types do not have.)

/** One data channel of a page's: ctl, up or down. What a page sends on it is a text, or bytes as an ArrayBuffer. */
interface Channel {
  readonly label: string
  readonly readyState: string
  readonly bufferedAmount: number
  bufferedAmountLowThreshold: number
  send(data: string | Uint8Array): void
  close(): void
  addEventListener(type: 'message', hear: (e: { data: string | ArrayBuffer }) => void): void
  addEventListener(type: 'open' | 'close' | 'bufferedamountlow', hear: () => void): void
}
/** An offer or an answer. */
interface Description { type: string; sdp: string }
/** The two ends of a connection, as far as they are read: the other's address. */
interface Pair { remote?: { address: string } | null }
/** A connection to a page. */
interface Peer {
  readonly connectionState: string
  readonly localDescription: Description
  readonly sctp: { maxMessageSize: number; transport?: { iceTransport?: { getSelectedCandidatePair(): Pair | null } } }
  selectedCandidatePair(): Pair | null
  setRemoteDescription(said: Description): Promise<void>
  setLocalDescription(said: Description): Promise<void>
  createAnswer(): Promise<Description>
  close(): void
  addEventListener(type: 'connectionstatechange', hear: () => void): void
  addEventListener(type: 'datachannel', hear: (e: { channel: Channel }) => void): void
}
/** What a connection is made with: the library takes these too, and does not declare them. */
type PeerSettings = NonNullable<ConstructorParameters<typeof RTCPeerConnection>[0]> & { iceServers: { urls: string }[]; portRangeBegin?: number; portRangeEnd?: number }

// ── What is kept, and what is asked ──

/** A password as it is kept (`seal`): its salt and its hash, hex. */
interface Sealed { salt: string; hash: string }
/** Someone banned: by who they are, and by where they came from (`placeOf`) if an admin said so. */
interface Ban { you: string; name: string; at: string; place?: string | null }
/** What the door keeps beside the world's file. */
interface DoorKept {
  /** What everyone's `you`, and every address kept, is made with. */ secret: string
  bans: Ban[]
  password: Sealed | null
  /** Who has given the password that holds now (`wholeOf`), the latest last. */ known: string[]
  /** How many may play. */ most: number
  build: 'everyone' | 'admins'
  name: string; about: string
}
/** What `door` is opened with (its comment says more). */
export interface DoorOptions {
  /** The world's server. */ world: string
  /** The master's address, or null: nobody can find this server. */ master: string | null
  name?: string; about?: string | null
  /** How many may play; 0: as it was. */ most?: number
  /** False: it is joined by its phrase or code only. */ listed?: boolean
  /** Where pings are answered (ping.ts). */ ping?: { port: number; ip?: string } | null
  /** The release the world stands on, or 'town'. */ pin: string
  /** The file its settings are kept in. */ keep: string
  password?: string | null; admin?: string | null
  /** The first and the last port for ICE. */ ports?: readonly number[] | null
  /** The only addresses an answer names. */ addresses?: readonly string[] | null
  limits?: Partial<typeof LIMITS>
}
/** What the master knows this server by, once it is listed. `phrase`: null from a master that gives none. */
export interface Lobby { id: string; code: string; phrase: string | null }
/** What the master says. It is the one this server was told to use: its `code` and an offer's `n` are taken as they come, and the offer itself is a stranger's. */
interface MasterSaid { welcome?: { id?: unknown; code: string; phrase?: unknown }; offer?: { n: number; sdp: unknown } }
/** What is said to the master, or to a page: JSON. */
type Said = Record<string, unknown>

/** A page's hello, as it came: nothing in it is checked yet. */
interface Hello { proto?: unknown; pin?: unknown; name?: unknown; key?: unknown; sig?: unknown; password?: unknown }
/** What an admin asks of the lobby (`op`), as it came: each op checks what it reads. */
interface LobbyAsked {
  op?: unknown; you?: unknown; address?: unknown; password?: unknown; most?: unknown; who?: unknown; text?: unknown; name?: unknown; about?: unknown
  hour?: unknown; day?: unknown; weather?: unknown
}
/** What a page says on `ctl`, as it came. The two that are objects are looked at before anything in them is. */
interface CtlSaid { hello?: Hello | null; lobby?: LobbyAsked | null; ping?: unknown; unstream?: unknown; n?: unknown; admin?: unknown; may?: unknown; people?: unknown }
/** A request's head: taken for this, and looked at before it is used (`up`). `k`: how many binary parts its body is. */
interface RequestHead { n: number; m: string; p: string; k?: number }
/**
 * A request's body, as it came: an object. What a drive says of a thing and a seat is taken for this, and one that is not
 * is refused (`request`); `at` is read once the world has taken it.
 */
type RequestBody = AskSent & { id?: string; seat?: string; at?: number[] }

// ── A connection ──

/** What says which seat someone has, or asks for (`seatConflict`): the ids of living things. */
export interface Seated {
  /** What they ride, and in which seat (the driver's unless it says another). */ riding: string | null; sits?: string | null
  /** What they are asking for, and which seat of it. */ boarding: string | null; boards?: string
  /** What a rule has put them on. */ seat: string | null
  /** When their page last said where they are, and when it last said anything, ms. */ hereAt?: number; last: number
}
/** A request whose parts are still coming. `over`: it is too much, and what comes of it is dropped. */
interface Parts { h: RequestHead; left: number; got: Buffer[]; size: number; over: boolean }
/** One page's connection, let in or not. Times are ms. */
interface Connection extends Seated {
  pc: Peer
  /** Its channels, by their labels, as they come. */ ch: Record<string, Channel | undefined>
  /** The master's number for its offer. */ n: number
  /** The most one message to it carries, bytes. */ chunk: number
  name: string; admin: boolean
  /** Where it comes from, once its connection has said, and whom that counts as (`addressKey`). */ address: string | null; addressKey: string | null
  since: number
  /** Its streams, by the number of the request. */ streams: Map<number, AbortController>
  parts: Parts | null
  /** Its requests the world is at work on, and what stops them and its streams. */ inflight: number; aborts: Set<AbortController>
  closed: boolean
  /** What waits to go on `down`, and how many bytes that is. */ queue: Buffer[]; queued: number
  /** Told when some of it has gone, or that none will. */ drained: ((moved: boolean) => void) | null
  /** Where things are now, and what puts a frame of its stream in the queue. */ newest: { of: Newest; put: (f: Frame) => void } | null
  line: Line
  /** When it was last sent where things are, and the timer that looks again. */ placed: number; again: NodeJS.Timeout | null
  /** Its own limits, by what they are of. */ pools: Record<'ctl' | 'got' | 'fine' | 'stream' | 'asks' | 'up' | 'columns' | 'ask' | 'say' | 'here' | 'act' | 'valet' | 'drive' | 'look', Pool>
  /** Settled as it closes. */ gone?: PromiseWithResolvers<void>
  /** Lets it go if it has not said hello by then. */ joinBy?: NodeJS.Timeout
  /** The connection's own (page/wire.ts), which its hello signs. */ fingerprint?: string | null
  /** When its answer left for the master, when it connected, and when its channels were open. */ sent?: number; connected?: number; ready?: number
  /** Its hello is being checked; it was refused, and closes. */ greeting?: boolean; refused?: boolean
  /** Its place among those here. */ spot?: number
  /** Where the world has them, how many times it has asked, and which of those said it. */ at?: number[]; tellings?: number; told?: number
}
/** One that is not let in yet. */
interface Joining extends Connection { you: null }
/** One that is: `you` is who they are here. */
interface Player extends Connection { you: string }
type Conn = Joining | Player
/** An offer that waits for a place: told whether it has one, by `timer` at the latest. */
interface Waiter { done: boolean; resolve: (has: boolean) => void; timer: NodeJS.Timeout | null }
/** What each person who is not an admin may still make. */
interface Maker { fine: Pool; made: Pool; changed: Pool; shot: Pool }

const scrypt = promisify<BinaryLike, BinaryLike, number, ScryptOptions, Buffer>(scryptCb)
/** A down channel's bytes in flight before the door waits for it to drain, and where it starts sending again. */
const HIGH = 1 << 20, LOW = 256 << 10
/**
 * What SCTP takes from a channel before the channel says anything waits (libdatachannel's `bufferedAmount` is 0 until
 * it is full, 1 MiB of its own choice). A page from before pages said what they have got is only known to be behind once
 * it is, so it is kept small: 256 KiB is the least it takes. It is the whole process's, so what goes on `up` goes in
 * pieces that are a small part of it too.
 */
const UNSEEN = 256 << 10, PIECE = 16 << 10
setSctpSettings({ sendBufferSize: UNSEEN })
/** The least time between two frames of where things are, ms: every other step of the world's (16 ms), some 30 a second. */
const PLACES_EVERY = 28
/** What is held goes with the world's next step, which has newer; and without it, if none comes for this much longer, ms. */
const NO_STEP = 10
/** The longest what is held waits for the line to be looked at again, ms. */
const WATCHED = 100
/**
 * A join that has not said hello (its channels not open yet, open and silent, or its hello still being checked) holds a
 * place at the door for JOIN_WAIT from its offer at most. PENDING_MOST of them wait at once, as many as the master lets
 * wait on one host. An offer waits PLACE_WAIT at most for a place before it is refused as busy: well under the 10 s the
 * master waits for an answer, with gathering's 0.6 to 3 s after it.
 */
const JOIN_WAIT = 8_000, PLACE_WAIT = 3_000, SILENT = 15_000, PENDING_MOST = 8
/**
 * A join's answer is on its way for FRESH after it leaves for the master: the join is not let go before then unless its
 * channels are open, or the page would have an answer for a connection already closed (and say its network is at fault,
 * not that the server was busy). A page's connects in under a second (the lobby-transport skill: 0.4 to 0.6 s across
 * a NAT); on a loaded host, one took over a second here. One not connected CONNECT_GRACE after its answer left is likely never to be: it is let go first.
 */
const FRESH = 2_000, CONNECT_GRACE = 3_000
/** How long a join whose channels are open has for its hello before it may be let go (a page sends it at once). */
const HELLO_GRACE = 500
/**
 * Messages to the master in any second, at most: it closes a host that sends over 50 (`host_messages_per_second`), and
 * a burst of offers refused at once would otherwise be a burst of replies.
 */
const MASTER_RATE = 40
/** The master's protocol (services/master/src/host.rs), which is not the page's: raising that one must not cost a server its place on the list. */
const MASTER_PROTO = 1
/** The most a request's body may be: 8 MB, and 16 MB for a look's cells (POST /world/fine). */
const BODY_MOST = 8 << 20, FINE_MOST = 16 << 20
/** How many people who gave the password are kept: past it, whoever gave it longest ago gives it again. */
const KNOWN_MOST = 500
const CTL_MOST = 4096, STREAMS_MOST = 1
/** How many of one page's requests the world may be at work on at once. */
export const INFLIGHT_MOST = 8
const RULE_ID = /^[a-z0-9][a-z0-9-]{0,23}$/
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/

/** One row of `ROUTES`. */
interface Route {
  m: string; p: string | RegExp; who: 'all' | 'build' | 'admin'; by?: 'body' | 'here' | 'drive'; q?: string[]; rate?: keyof Connection['pools']
  /** It answers with a stream. */ stream?: true
  /** It asks after columns, which have a limit of their own. */ columns?: true
  /** The most its body may be, bytes. */ most?: number
  /** Of `/world/ask`: what anyone who may build asks, and what is an admin's. */ ask?: true; rules?: true
  /** Why it is let through, for whoever reads the table. */ why: string
}
/**
 * What passes the door, and nothing else (guide/multiplayer.md says why each is on its side). `who`: everyone, builders
 * (everyone, or admins only when the server says so) or admins. `by`: where the door writes who asked (the body's
 * `by`, and for `here` its `name` too). `q`: the query's names that are passed on, each a whole number or a short
 * word; anything else in a query is dropped. `rate`: a pool of the connection's own that the route also counts against
 * (`pools` in `answer`). A path is matched whole and the address upstream is built from the match: a page's path is
 * never sent as it came.
 */
const ROUTES: Route[] = [
  // Being in the world
  { m: 'GET', p: '/world/stream', who: 'all', q: ['from', 'packed'], stream: true, rate: 'stream', why: 'the world as it happens: what is kept, then what is done' },
  { m: 'POST', p: '/world/here', who: 'all', by: 'here', rate: 'here', why: 'where this page\'s person is, under the name it joined with' },
  { m: 'POST', p: '/world/say', who: 'all', by: 'body', rate: 'say', why: 'talking: heard by whoever is near' },
  { m: 'POST', p: '/world/act', who: 'all', by: 'body', rate: 'act', why: 'doing what a rule offers (playing its game)' },
  { m: 'POST', p: '/world/pick', who: 'all', by: 'body', rate: 'act', why: 'picking from what a rule shows' },
  { m: 'POST', p: '/world/valet', who: 'all', by: 'body', rate: 'valet', most: 1 << 20, why: 'a car of one\'s own brought near, or the one they sit in mended: the world holds each person to one (rules/valet.ts)' },
  { m: 'POST', p: '/world/drive', who: 'all', by: 'drive', rate: 'drive', why: 'riding a living thing: only the one this connection is on' },
  { m: 'POST', p: '/world/passive', who: 'all', by: 'body', rate: 'act', why: 'going passive and leaving it: only for oneself' },
  // Asking about the world: answers, nothing changed
  { m: 'GET', p: '/world/at', who: 'all', q: ['x', 'y', 'z'], rate: 'look', why: 'what a cell is' },
  { m: 'GET', p: '/world/look', who: 'all', q: ['x', 'y', 'z', 'dx', 'dy', 'dz'], rate: 'look', why: 'what a line meets' },
  { m: 'GET', p: '/world/tops', who: 'all', q: ['x0', 'z0', 'x1', 'z1', 'y'], rate: 'look', columns: true, why: 'the first thing down a rectangle of columns' },
  { m: 'GET', p: '/world/things', who: 'all', q: ['id'], rate: 'look', why: 'the made things\' records, and one with its cells' },
  { m: 'GET', p: '/world/realm', who: 'all', rate: 'look', why: 'what the world is called and how it looks' },
  { m: 'GET', p: '/world/ground', who: 'all', rate: 'look', why: 'what the world stands on' },
  { m: 'GET', p: '/world/rules', who: 'all', q: ['given'], rate: 'look', why: 'how each rule is doing, without its source' },
  { m: 'GET', p: /^\/world\/fine\/([0-9a-f]{64})$/, who: 'all', rate: 'look', why: 'a living thing\'s look in finer cells' },
  { m: 'HEAD', p: /^\/world\/fine\/([0-9a-f]{64})$/, who: 'all', rate: 'look', why: 'whether such a look is kept' },
  // Changing the world: what a person does with their hands
  { m: 'POST', p: '/world/ask', who: 'build', by: 'body', rate: 'ask', ask: true, why: 'blasts, fire, balls, bricks, made things and what is done with them; rules and the realm\'s record are refused here (below)' },
  { m: 'POST', p: '/world/fine', who: 'build', rate: 'fine', most: FINE_MOST, why: 'the cells of a living thing\'s look' },
  // What changes the game for everyone: admins only
  { m: 'POST', p: '/world/ask', who: 'admin', by: 'body', rate: 'ask', rules: true, why: 'a rule put in, changed or taken out; the realm\'s name, about, arrival, look and director' },
  { m: 'GET', p: '/world/rules', who: 'admin', q: ['id'], rate: 'look', why: 'a rule\'s source: the host\'s work' },
  { m: 'POST', p: '/world/gap', who: 'admin', by: 'body', rate: 'ask', why: 'what a rule\'s maker could not do, kept for the workshop' },
  { m: 'GET', p: '/gaps', who: 'admin', rate: 'look', why: 'all of those' },
  { m: 'GET', p: '/realms', who: 'admin', rate: 'look', why: 'the realms this server keeps' },
  { m: 'POST', p: '/realms', who: 'admin', by: 'body', rate: 'ask', why: 'a realm made' },
  { m: 'DELETE', p: /^\/realm\/([a-z0-9][a-z0-9-]{0,39})$/, who: 'admin', rate: 'ask', why: 'a realm taken out' },
  { m: 'GET', p: '/plugins', who: 'admin', rate: 'look', why: 'the engine\'s plugins on the host' },
  { m: 'POST', p: '/plugins/look', who: 'admin', rate: 'ask', why: 'the plugins read again from the host\'s disk' },
  { m: 'POST', p: '/core/look', who: 'admin', rate: 'ask', why: 'the core read again from the host\'s disk' },
]
/** A connection's own limits, a second unless said (flags of server.mjs). `backlog` is bytes of replies a page has asked for and not read. */
const LIMITS = { asks: 30, upMinute: 24 << 20, columns: 65536, backlog: 32 << 20, ask: 15, say: 3, here: 15, act: 10, drive: 12, look: 20, valet: 3,
  // What one person who is not an admin may make (#526), kept by who they are, not by their connection: things made a
  // minute, changes to things' records a minute (each is kept for good), shots a second (blasts, fires and balls, by
  // `shotCost`: ten seconds' worth may go at once), things standing and their cells all told
  // (the world's server counts those: serve.ts `stranger`), and how far from where their page says they are (cells).
  thingsMinute: 6, changesMinute: 30, shots: 4, things: 40, cells: 4_000_000, reach: 1200,
  // Joins that have not said hello from one address at once (known once their connection is: the offer's own
  // addresses are whatever its sender wrote). Past it, that address's oldest is let go.
  waitingPerAddress: 2 }

/** What may still be done of something that fills up again (`pool`). */
interface Pool { take(n?: number): boolean; give(n?: number): void; left(): number }
/** A pool that fills again over `per` ms: `take(n)` is false when it would go under. */
const pool = (most: number, per = 1000): Pool => { let left = most, since = Date.now(); const fill = () => { const now = Date.now(); left = Math.min(most, left + ((now - since) / per) * most); since = now }; return { take(n = 1) { fill(); if (left < n) return false; left -= n; return true }, give(n = 1) { fill(); left = Math.min(most, left + n) }, left() { fill(); return left } } }

/** A password as it is kept: a slow hash and its salt. */
const sealed = async (password: string, salt: string) => (await scrypt(String(password).normalize('NFC'), Buffer.from(salt, 'hex'), 32, { N: 1 << 14 })).toString('hex')
const seal = async (password: string): Promise<Sealed> => { const salt = randomBytes(16).toString('hex'); return { salt, hash: await sealed(password, salt) } }
/** Whether a password matches the kept hash: compared in constant time, never logged. */
const same = async (password: unknown, kept: Sealed | null) => { if (!kept || typeof password !== 'string' || password.length > 256) return false; const a = Buffer.from(await sealed(password, kept.salt), 'hex'), b = Buffer.from(kept.hash, 'hex'); return a.length === b.length && timingSafeEqual(a, b) }

/** Wrong tries counted against one connection or address, and when the last was and the next may be, ms. */
interface Tried { fails: number; last: number; until: number }
/** What holds back guesses at a password (`passwordTries`). */
export interface PasswordTries { /** How long to wait first, ms, or 0: then a try is counted. */ reserve(keys: string[]): number; passed(keys: string[]): void; sweep(): void }
/**
 * Tries at a password, by connection and by address. A try is counted before its hash is worked out, so guesses sent
 * together wait as guesses sent one by one do: two seconds before the next, doubled with each, to half a minute. A
 * right one clears what it was counted against.
 */
export function passwordTries(perMinute = 24): PasswordTries {
  const by = new Map<string, Tried>(), budget = pool(perMinute, 60_000)
  const wait = (key: string) => { const t = by.get(key); return t ? Math.max(0, t.until - Date.now()) : 0 }
  return {
    reserve(keys: string[]) {
      const delay = Math.max(0, ...keys.map(wait))
      if (delay) return delay
      if (!budget.take()) return Math.ceil(60_000 / perMinute)
      for (const key of keys) {
        const t = by.get(key) ?? { fails: 0 } as Tried // (Its times are set just below.)
        t.fails++
        t.last = Date.now()
        t.until = t.last + Math.min(30_000, 2000 * 2 ** (t.fails - 1))
        by.set(key, t)
      }
      return 0
    },
    passed(keys: string[]) { budget.give(); for (const key of keys) by.delete(key) },
    // Forgotten a quarter of an hour after the last try.
    sweep() { for (const [key, t] of by) if (Date.now() - t.last > 15 * 60_000) by.delete(key) },
  }
}

/**
 * Whether what someone typed is the password that holds (`held()`): null, or why not. One at a time from one `home`: a
 * try counts against its address until it proves right, so friends who joined together from one home were told they had
 * guessed wrong. An admin may change the password while a try is checked: only the one that holds now lets anyone in.
 */
export function passwordAsked(tries: PasswordTries, held: () => Sealed | null, matches = same): (given: unknown, keys: string[], home: string) => Promise<string | null> {
  const last = new Map<string, Promise<void>>()
  const ask = async (given: unknown, keys: string[]) => {
    const wait = tries.reserve(keys)
    if (wait) return `too many wrong passwords: wait ${Math.ceil(wait / 1000)} s`
    const then = held()
    if (!(await matches(given, then))) return 'wrong password'
    tries.passed(keys)
    return held() === then ? null : 'the password has just changed: join again'
  }
  return (given, keys, home) => {
    const mine = (last.get(home) ?? Promise.resolve()).then(() => ask(given, keys))
    const over: Promise<void> = mine.catch(() => {}).then(() => { if (last.get(home) === over) last.delete(home) })
    last.set(home, over)
    return mine
  }
}

/** STUN servers as IPv4 literals: libdatachannel with a hostname and no IPv6 route never finishes gathering (the skill). */
async function literal(servers: { urls?: string | string[] }[] | undefined) {
  const out: { urls: string }[] = []
  for (const s of servers ?? []) for (const url of ([] as string[]).concat(s.urls ?? [])) {
    const m = /^(stuns?):([^:?]+)(?::(\d+))?/.exec(url)
    if (!m) continue
    try { out.push({ urls: `${m[1]}:${(await lookup(m[2], { family: 4 })).address}:${m[3] ?? '3478'}` }) } catch { /* not found: left out */ }
  }
  return out
}
/**
 * An answer that names only `addresses` (--ice-address): a machine's private ones (a VPN's, a container bridge's) are
 * nobody's business who asks to join, and no player can reach them. Null when none of them is in it. A candidate of
 * another address goes; every other line that has one (`c=` names whichever interface came first, `a=rtcp`, `o=`, the
 * `raddr` a public candidate was seen from) says 0.0.0.0 in its place, which is what a browser writes there itself.
 */
export function onlyAddresses(sdp: string, addresses: readonly string[]) {
  const kept = String(sdp).split('\r\n').filter((l) => !l.startsWith('a=candidate:') || addresses.includes(l.split(' ')[4]))
  if (!kept.some((l) => l.startsWith('a=candidate:'))) return null
  return kept.map((l) => (/^(?:[co]=|a=(?:candidate|rtcp|remote-candidates|alt)\b)/.test(l) ? l.split(' ').map((w, i, all) => (!isIP(w) || addresses.includes(w) ? w : all[i - 1] === 'IP6' ? '::' : '0.0.0.0')).join(' ') : l)).join('\r\n')
}
/** The addresses an SDP's candidates name (to refuse a banned one before any channel opens). */
const addressesIn = (sdp: string) => [...String(sdp).matchAll(/a=candidate:\S+ \d+ \S+ \d+ (\S+) \d+ typ/g)].map((m) => m[1]).filter((a) => !a.endsWith('.local'))
/**
 * Why a page may not get on, off or steer what it asks, or null. A connection keeps what it rides (`riding`) and in which
 * seat (`sits`: the driver's unless it says another, #2447), what it is asking for (`boarding`, `boards`), and what a rule
 * has put it on (`seat`). A seat is one connection's; only the one at the wheel says what the thing does.
 */
export function seatConflict(c: Seated, { id, on, seat = 'driver' }: { id: string; on?: unknown; seat?: string }, peers: readonly Seated[]): string | null {
  const now = Date.now(), quiet = (w: Seated) => now - (w.hereAt ?? w.last) > PAGE_STAYS * 1000
  const claims = (w: Seated) => (!quiet(w) && w.riding === id && (w.sits ?? 'driver') === seat) || (w.boarding === id && (w.boards ?? 'driver') === seat) || (w.seat === id && w.riding !== id && seat === 'driver')
  if (quiet(c) && on === undefined) return 'you are not at the wheel'
  if (c.boarding) return 'that seat is claimed'
  if (on === undefined && c.riding === id && (c.sits ?? 'driver') !== 'driver') return 'you are not at the wheel of that: a passenger does not steer'
  if (on !== false && peers.some((w) => w !== c && claims(w))) return 'that seat is claimed'
  if (on === true) return [c.riding, c.seat].some(current => current && current !== id) ? 'leave your seat first' : null
  return c.riding === id || c.seat === id ? null : 'you are not on that'
}

/**
 * Which of a stranger's budgets an ask is counted against: `made` a new thing, `shot` a blast, a fire or a ball (a
 * weapon goes off once or twice a second, and thirty changes a minute was fifteen seconds of it, #2447), `changed`
 * anything else the world keeps for good. Picking up, putting down and throwing are changes too: each writes all of the
 * thing's cells to the world's file, which has a most (serve.ts `LOG_MOST`) and takes no more asks from anyone past it (#81).
 */
export function budgetOf(ask: AskSent): 'made' | 'shot' | 'changed' | null {
  // In the order the world's server reads an ask (serve.ts `allowed`): an ask that also says it makes a thing is still
  // done as the blast or the throw it names, and is counted as that.
  if (ask.blast || ask.shots !== undefined || ask.hits !== undefined) return 'shot'
  if (ask.throw !== undefined || ask.hold !== undefined || ask.put !== undefined) return 'changed'
  if (ask.ignite || ask.ball) return 'shot'
  if (ask.edit && ask.thing !== undefined) return 'made'
  return ask.thing !== undefined ? 'changed' : null
}

/** How many shots a blast, a fire or a ball counts as: a rocket's blast (12 cells) is one, and the biggest there is (40) twelve, for the work it is to the world. */
export const shotCost = (ask: AskSent): number => {
  if (!ask.blast && (ask.shots !== undefined || ask.hits !== undefined)) return shotsCost(ask.shots ?? [], ask.hits)
  const radius = ask.blast ? Number(ask.radius) : 0
  return Math.max(1, Math.min(12, Math.ceil((radius / 12) ** 2) || 1))
}

/** The address a connection really goes to, or null while it has none. */
export function selectedAddress(pc: Pick<Peer, 'sctp' | 'selectedCandidatePair'>): string | null {
  try {
    const address = pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair()?.remote?.address ?? pc.selectedCandidatePair()?.remote?.address
    return isIP(address!) ? address! : null // (`isIP` says no to nothing at all, too.)
  } catch { return null }
}

/**
 * Who an address is for per-address limits, eviction rank and bans: an IPv4 address unchanged, an IPv4-mapped IPv6
 * address as its IPv4, and any other IPv6 address as its /56 (preserving the scope of saved door bans).
 */
export function addressKey(address: unknown): string | null {
  if (typeof address !== 'string') return null
  const raw = address.trim().replace(/^\[|\]$/g, '').split('%')[0]
  if (!raw) return null
  const family = isIP(raw)
  if (family === 4) return raw
  if (family !== 6) return raw.toLowerCase()
  let text = raw.toLowerCase()
  const lastColon = text.lastIndexOf(':')
  if (lastColon >= 0 && text.includes('.')) {
    const v4 = text.slice(lastColon + 1)
    if (isIP(v4) !== 4) return text
    const b = v4.split('.').map(Number)
    text = `${text.slice(0, lastColon)}:${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return text
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - left.length - right.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return text
  const s = [...left, ...Array(missing).fill('0'), ...right].map((p) => parseInt(p, 16))
  if (s[0] === 0 && s[1] === 0 && s[2] === 0 && s[3] === 0 && s[4] === 0 && s[5] === 0xffff) {
    return `${s[6] >> 8}.${s[6] & 0xff}.${s[7] >> 8}.${s[7] & 0xff}`
  }
  return `${s[0].toString(16)}:${s[1].toString(16)}:${s[2].toString(16)}:${(s[3] & 0xff00).toString(16)}::/56`
}
/** Whether an SDP has what a WebRTC data-channel offer must have, checked before it waits for or takes a place. */
const looksLikeOffer = (sdp: unknown): sdp is string =>
  typeof sdp === 'string' &&
  sdp.length <= 16384 &&
  /^v=0\r?\n/.test(sdp) &&
  /^m=application /m.test(sdp) &&
  /^a=fingerprint:sha-256 (?:[0-9a-f]{2}:){31}[0-9a-f]{2}\r?$/im.test(sdp) &&
  /^a=ice-ufrag:\S+\r?$/m.test(sdp) &&
  /^a=ice-pwd:\S+\r?$/m.test(sdp)
/** Whether a hello's key signed this connection's fingerprint. */
function proves(h: Hello, fingerprint: string | null | undefined): h is Hello & { key: string; sig: string } {
  if (!fingerprint || typeof h.key !== 'string' || typeof h.sig !== 'string' || h.key.length > 200 || h.sig.length > 200) return false
  try { return verify('sha256', Buffer.from(signed(fingerprint)), { key: createPublicKey({ key: Buffer.from(h.key, 'base64'), format: 'der', type: 'spki' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(h.sig, 'base64')) } catch { return false }
}
/** A name someone typed, as others see it: no invisible or direction-turning characters, and no "/" (a rule's actor has one). */
const nameOf = (v: unknown) => text(v, 24).normalize('NFKC').replace(/[\p{Cf}\p{Zs}]+/gu, ' ').replace(/\//g, ' ').trim() || 'someone'

/**
 * Opens the door. `o`: {world (the world's server, http://127.0.0.1:port), master (address, or null), name, about,
 * most, listed, ping ({port, ip?}, where pings are answered: ping.ts), pin, keep (the file beside the world's that holds bans and settings), password and admin (as read
 * from their files, or null), ports ([first, last] for ICE), addresses (the only ones an answer names, or null), limits}. Answers {lobby: Promise<{id, code, phrase?}>, close()}.
 * A file of settings that is there and cannot be read stops it: written again, its bans and key would be lost.
 */
export function door(o: DoorOptions) {
  const log = console.log
  const limits = { ...LIMITS, ...o.limits }
  // ── What is kept beside the world's file ──
  const fresh: DoorKept = { secret: randomBytes(32).toString('hex'), bans: [], password: null, known: [], most: 8, build: 'everyone', name: '', about: '' }
  let kept = fresh
  if (existsSync(o.keep)) {
    try { kept = { ...fresh, ...JSON.parse(readFileSync(o.keep, 'utf8')) } } catch (e) { throw new Error(`the door's settings in ${o.keep} cannot be read (${(e as Error).message}): mend or move that file; it holds the bans and the key every player's id is made with`) }
  }
  const save = () => { writeFileSync(`${o.keep}.part`, JSON.stringify(kept, null, 1), { mode: 0o600 }); renameSync(`${o.keep}.part`, o.keep) }
  const keyed = (what: string, v: string) => createHmac('sha256', kept.secret).update(`${what}:${v}`).digest('hex')
  /** Who a page's key is here: the same every time it comes, and nothing another server can work out from it. */
  const youOf = (key: string) => `v${keyed('key', key).slice(0, 9)}`
  /** The same, whole: `you` is short to be read and typed, and this is what lets someone in without the password. */
  const wholeOf = (key: string) => keyed('key', key)
  /** An address as it is kept: keyed by its IPv4 or IPv6 /56, so the file does not hold it plainly (the key is beside it: see the README). */
  const placeOf = (address: string | null) => { const k = addressKey(address); return k ? keyed('address', k).slice(0, 24) : null }
  // What the command line says wins at start; what an admin changes is kept until the next start with a flag that says otherwise.
  if (o.name) kept.name = text(o.name, 48)
  if (o.about !== undefined && o.about !== null) kept.about = text(o.about, 200)
  if (o.most) kept.most = Math.max(1, Math.min(64, Math.floor(o.most)))
  const ready = (async () => {
    // The same password as last time keeps who has given it; another one is asked of everyone.
    if (o.password && !(await same(o.password, kept.password))) { kept.password = await seal(o.password); kept.known = [] }
    save()
  })()
  /** Who has given the password that holds now, by who they are (their page proves its key on every join): let in again without it. */
  const knows = (whole: string) => kept.known.includes(whole)
  const forget = (you: string) => { kept.known = kept.known.filter((k) => !k.startsWith(you.slice(1))) }
  const remember = (whole: string) => { if (kept.known.at(-1) === whole) return; kept.known = [...kept.known.filter((k) => k !== whole), whole].slice(-KNOWN_MOST); save() }
  const adminSealed = o.admin ? seal(o.admin) : null
  const failing = passwordTries()
  /** What this door does now and then, until it closes. */
  const ticks: NodeJS.Timeout[] = [], every = (ms: number, f: () => void) => ticks.push(setInterval(f, ms).unref())
  every(60_000, () => failing.sweep())
  const asked = passwordAsked(failing, () => kept.password)

  /** What each person has made lately, by who they are: a page that joins again is the same person, with the same pools. */
  const makers = new Map<string, Maker>()
  // Forgotten once their pools are full again: nothing is lost by that, and a stream of new keys leaves nothing behind.
  every(60_000, () => { for (const [you, m] of makers) if (m.made.left() >= limits.thingsMinute && m.changed.left() >= limits.changesMinute && m.shot.left() >= limits.shots * 10 && m.fine.left() >= limits.upMinute) makers.delete(you) })
  const makerOf = (c: Player): Maker => { if (!makers.has(c.you)) makers.set(c.you, { fine: pool(limits.upMinute, 60_000), made: pool(limits.thingsMinute, 60_000), changed: pool(limits.changesMinute, 60_000), shot: pool(limits.shots * 10, 10_000) }); return makers.get(c.you)! }
  /** Whether someone may make a thing now, and why not: asked by their page before any model is (page/door.ts `may`), and again by the ask itself. */
  const mayMake = (c: Player) => (c.admin ? null : kept.build === 'admins' ? 'on this server only admins build' : makerOf(c).made.left() < 1 ? `you have made ${limits.thingsMinute} things this minute: wait a little` : null)
  /** Every connection, welcomed or not; a welcomed one has `you`. */
  const conns = new Set<Conn>()
  const welcomed = () => [...conns].filter((c) => c.you) as Player[]
  /** Joins answered and not yet let in or closed. */
  const pending = () => [...conns].filter((c) => !c.you)
  /**
   * Peer connections not yet closed, and offers that have a place and are making theirs. Each holds a UDP port: with
   * --ice-ports that is what the range must hold. A connection closed late (its last word going out) is counted until
   * it is closed, though it is no longer in `conns`.
   */
  let held = 0, placing = 0
  const ports = o.ports ? o.ports[1] - o.ports[0] + 1 : Infinity
  /**
   * Whether a join has had its chance: its channels have been open HELLO_GRACE; or, with none open, its answer left
   * FRESH ago. Before then a page could not have said hello, and one let go would hold an answer for a connection
   * already closed. (Channels that open late still get their HELLO_GRACE: the hello is a round trip behind them.)
   */
  const settled = (c: Conn, at: number) => !!c.sent && (c.ready ? at - c.ready > HELLO_GRACE : at - c.sent > FRESH)
  /** Joins waiting from an address key (IPv4 or IPv6 /56), whether or not they have had their chance. */
  const waitingFrom = (key: string) => pending().filter((d) => d.addressKey === key && !d.greeting).length
  /**
   * The join to let go when an offer needs its place: one already refused, then one still not connected well after its
   * offer, then one from the address key with the most joins waiting, then the one silent longest (since it connected, or
   * since its offer). A page says hello the moment its channels open, so the one silent longest is the least likely
   * to be one. One whose hello is being checked is not let go: that takes a moment.
   */
  function evictable() {
    const at = Date.now(), silent = pending().filter((c) => settled(c, at) && (!c.greeting || c.refused))
    // (One that is settled has had its answer sent.)
    const rank = (c: Conn) => [c.refused ? 1 : 0, !c.connected && at - c.sent! > CONNECT_GRACE ? 1 : 0, c.addressKey ? waitingFrom(c.addressKey) : 1, -(c.connected ?? c.sent!)]
    const before = (a: Conn, b: Conn) => { const x = rank(a), y = rank(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0 }
    return silent.sort(before)[0]
  }
  /** Once a join's address is known (its connection's, never its offer's): past the most for one address key, the one of that key silent longest goes. */
  function counted(c: Conn) {
    if (c.closed) return
    c.connected ??= Date.now()
    c.address = selectedAddress(c.pc)
    const key = addressKey(c.address)
    if (!key) return
    c.addressKey = key
    // Asked again as each join of the address connects and as its channels open. The join that has just come is kept,
    // and so is one that has not had its chance yet (`settled`): a join over the most goes once it has.
    const at = Date.now(), same = pending().filter((d) => d.addressKey === key && !d.greeting)
    let over = same.length - limits.waitingPerAddress
    // (Whoever has an address key has connected: both are written above.)
    for (const d of same.filter((d) => d !== c && settled(d, at)).sort((a, b) => a.connected! - b.connected!)) if (over-- > 0) close(d)
  }
  /**
   * Offers waiting for a place, served strictly in arrival order (first come, first served). Each place claimed here
   * increments `held` and `placing` synchronously before the waiter resumes, so nothing arriving later can jump ahead.
   */
  const waiters: Waiter[] = []
  let poll: NodeJS.Timeout | null = null, serving = false
  const stopPoll = () => { if (poll) { clearInterval(poll); poll = null } }
  const startPoll = () => { if (!poll) poll = setInterval(serve, 25).unref() }
  function claim() {
    while (held >= ports || pending().length + placing >= PENDING_MOST) {
      const oldest = evictable()
      if (!oldest) return false
      close(oldest)
    }
    held++; placing++
    return true
  }
  function serve() {
    if (serving) return
    serving = true
    try {
      while (waiters.length) {
        if (stopped) {
          const w = waiters.shift()!
          w.done = true
          clearTimeout(w.timer!)
          w.resolve(false)
          continue
        }
        if (!claim()) break
        const w = waiters.shift()!
        w.done = true
        clearTimeout(w.timer!)
        w.resolve(true)
      }
      if (!waiters.length) stopPoll()
    } finally {
      serving = false
    }
  }
  function takePlace(until: number): boolean | Promise<boolean> {
    if (stopped) return false
    if (!waiters.length && claim()) return true
    const left = until - Date.now()
    if (left <= 0) return false
    return new Promise<boolean>((resolve) => {
      const w: Waiter = { done: false, resolve, timer: null }
      w.timer = setTimeout(() => {
        if (w.done) return
        w.done = true
        const i = waiters.indexOf(w)
        if (i >= 0) waiters.splice(i, 1)
        if (!waiters.length) stopPoll()
        resolve(false)
        serve()
      }, left)
      waiters.push(w)
      startPoll()
      serve()
    })
  }

  // ── The master ──
  let master: WebSocket | null = null, stopped = false
  const { promise: lobby, resolve: tellLobby } = Promise.withResolvers<Lobby>()
  let iceServers: { urls: string }[] = []
  const hello = (): Said => ({ proto: MASTER_PROTO, name: kept.name || 'A Village server', about: kept.about, pin: o.pin, most: kept.most, locked: !!kept.password, listed: o.listed !== false, ...(o.ping ? { ping: o.ping } : {}),
    // This server to that master and to no other: its phrase is made from it, and a master could use one it was told at another.
    key: keyed('master', new URL(o.master!).origin) })
  let phrase: string | null = null
  /**
   * What goes to the master, paced to MASTER_RATE in any second; dropped with the socket it was for. An answer that
   * is never sent takes its join with it (`join`): nobody will ever connect to it, and it would hold a place that
   * no offer could take (it is not `settled` until its answer has left).
   */
  let outbox: { text: string; then?: () => void; join?: Conn }[] = [], sent: number[] = []
  function toMaster(m: Said, then?: () => void, join?: Conn) {
    if (master?.readyState !== 1) { if (join) close(join); return }
    outbox.push({ text: JSON.stringify(m), then, join })
    if (outbox.length === 1) drain()
  }
  const unsent = () => { const left = outbox; outbox = []; for (const { join } of left) if (join) close(join) }
  function drain() {
    while (outbox.length && master?.readyState === 1) {
      const at = Date.now()
      sent = sent.filter((t) => at - t < 1000)
      if (sent.length >= MASTER_RATE) return void setTimeout(drain, 1000 - (at - sent[0]) + 5).unref()
      sent.push(at)
      const { text, then } = outbox.shift()!
      master.send(text)
      then?.()
    }
  }
  const now = (more: { locked?: boolean; most?: number; name?: string; about?: string } = {}) => toMaster({ now: { players: welcomed().length, ...more } })
  async function hold(wait = 1000) {
    if (stopped || !o.master) return
    try { iceServers = await literal((await (await fetch(`${o.master}/ice`, { signal: AbortSignal.timeout(10_000) })).json() as { iceServers?: { urls?: string | string[] }[] }).iceServers) } catch { iceServers = [] }
    const ws = new WebSocket(`${o.master.replace(/^http/, 'ws')}/host`)
    master = ws
    let beat: NodeJS.Timeout | null = null
    ws.onopen = async () => { await ready; if (master !== ws) return; unsent(); toMaster({ hello: hello() }); beat = setInterval(() => now(), 15_000) }
    ws.onmessage = (e) => {
      let m: MasterSaid
      try { m = JSON.parse(String(e.data)) } catch { return }
      if (m.welcome && typeof m.welcome.id === 'string') { wait = 1000; phrase = typeof m.welcome.phrase === 'string' ? m.welcome.phrase : null; now(); tellLobby({ id: m.welcome.id, code: m.welcome.code, phrase }); log(`listed with the master as lobby ${m.welcome.id}${o.listed === false ? ' (not listed: joined by its phrase or code only)' : ''}; ${phrase ? `its phrase is ${phrase} and ` : ''}its private code is ${m.welcome.code}`) }
      else if (m.offer && Number.isInteger(m.offer.n)) void answer(m.offer.n, m.offer.sdp).then(([r, c]) => { if (master === ws) toMaster(r, c && (() => { c.sent = Date.now() }), c); else if (c) close(c) })
    }
    ws.onclose = (e) => {
      clearInterval(beat!) // (Of a socket that never opened there is none, and clearing that does nothing.)
      const was = master === ws
      if (was) { master = null; unsent() }
      if (stopped) return
      if (e.code === 4403) return log(`the master took this lobby off or refused it (${String(e.reason).slice(0, 120)}): nobody can find it now`)
      if (e.code === 4409 && was) return log('another server said hello to the master with this one\'s key (a copy of this world\'s files?): it has the phrase now, and nobody can find this one')
      log(`the master's socket closed (${e.code}${e.reason ? `: ${String(e.reason).slice(0, 120)}` : ''}): trying again in ${Math.round(wait / 1000)} s`)
      setTimeout(() => hold(Math.min(60_000, wait * 2)), wait).unref()
    }
  }
  void hold()

  // ── A join ──
  /** Answers [what the master is told, the join when it has one]. */
  async function answer(n: number, sdp: unknown): Promise<[told: Said, join?: Conn]> {
    if (!looksLikeOffer(sdp)) return [{ refuse: { n, why: 'that is not an offer' } }]
    // Full is said at the hello, once it is known who is asking: the same person from another page is let in there.
    if (addressesIn(sdp).some((a) => kept.bans.some((b) => b.place && b.place === placeOf(a)))) return [{ refuse: { n, why: 'you are banned from this server' } }]
    // A place: a port (with --ice-ports) and fewer than PENDING_MOST joins waiting. Without one, a join that has not
    // said hello gives its up: joins that say nothing cannot keep the door shut. With none to let go (every port a
    // player's, or hellos being checked), the offer waits its turn in order, a while.
    const until = Date.now() + PLACE_WAIT
    if (!(await takePlace(until))) return [{ refuse: { n, why: 'the server is busy: try again in a moment' } }]
    // (`c` is not there yet if what is caught below comes first: that asks.)
    let pc: Peer | null | undefined, c!: Conn, placed = true
    const unplace = () => { if (placed) { placed = false; placing-- } }
    try {
      if (stopped) { unplace(); held--; serve(); return [{ refuse: { n, why: 'the server is busy: try again in a moment' } }] }
      // libdatachannel frees a closed connection's port on a thread of its own, a millisecond or three after close()
      // (measured: 0.6 to 2.7 ms), and a peer connection made before then finds no port in the range: it is made again.
      const bindUntil = Math.max(until, Date.now() + 200)
      for (;;) {
        // (As a `Peer`: the library's events are a browser's, and it declares its listeners by Node's plain `Event`, which has no `channel`.)
        pc = new RTCPeerConnection({ iceServers, ...(o.ports ? { portRangeBegin: o.ports[0], portRangeEnd: o.ports[1] } : {}) } as PeerSettings) as unknown as Peer
        try { await pc.setRemoteDescription({ type: 'offer', sdp }); break } catch (e) {
          try { pc.close() } catch { /* already */ }
          pc = null
          if (!/gather/i.test(String((e as Error | null)?.message)) || Date.now() >= bindUntil || stopped) throw e
          await new Promise((r) => setTimeout(r, 10))
        }
      }
      if (stopped) { try { pc.close() } catch { /* already */ } pc = null; unplace(); held--; serve(); return [{ refuse: { n, why: 'the server is busy: try again in a moment' } }] }
      c = { pc, ch: {}, n, chunk: CHUNK_LEAST, you: null, name: '', admin: false, address: null, addressKey: null, since: Date.now(), last: Date.now(), streams: new Map(), parts: null, inflight: 0, riding: null, boarding: null, seat: null, closed: false, aborts: new Set(), queued: 0, queue: [], drained: null, newest: null, line: new Line(), placed: 0, again: null,
        pools: { ctl: pool(20), got: pool(200, 10_000), fine: pool(4, 60_000), stream: pool(2, 10_000), asks: pool(limits.asks), up: pool(limits.upMinute, 60_000), columns: pool(limits.columns), ask: pool(limits.ask), say: pool(limits.say), here: pool(limits.here), act: pool(limits.act), valet: pool(limits.valet), drive: pool(limits.drive), look: pool(limits.look) } }
      // The place is the join's now: its port is given back when it closes. A peer connection closed while it is being
      // answered never settles what it was doing (libdatachannel), so each step is raced against its closing.
      c.gone = Promise.withResolvers<void>()
      const unless = (step: Promise<void>) => Promise.race([step, c.gone!.promise])
      conns.add(c); unplace()
      // However it stalls (channels never open, open and silent, a hello never finished), it is gone by then.
      // (One whose hello is being checked is left to that: it is welcomed or refused in a moment, with the true reason.)
      c.joinBy = setTimeout(() => { if (c.you || (c.greeting && !c.refused)) return; if (c.ready && !c.refused) refuse(c, 'no hello came'); else close(c) }, JOIN_WAIT)
      pc.addEventListener('connectionstatechange', () => { if (pc!.connectionState === 'connected') counted(c); if (['failed', 'closed'].includes(pc!.connectionState)) close(c) })
      pc.addEventListener('datachannel', ({ channel }) => {
        if (!['ctl', 'down', 'up'].includes(channel.label) || c.ch[channel.label]) return channel.close()
        c.ch[channel.label] = channel
        channel.addEventListener('close', () => close(c))
        // Heard from the moment the channel is here: a page may say hello before the door has seen all three open, and
        // a message with nobody listening is lost.
        if (channel.label === 'ctl') channel.addEventListener('message', (e) => void ctl(c, e.data))
        if (channel.label === 'up') channel.addEventListener('message', (e) => up(c, e.data))
        if (channel.label === 'down') channel.addEventListener('bufferedamountlow', () => flush(c))
        channel.addEventListener('open', () => {
          if (c.ready || !['ctl', 'down', 'up'].every((k) => c.ch[k]?.readyState === 'open')) return
          c.ready = Date.now()
          const most = pc!.sctp.maxMessageSize
          // A peer that says it takes tiny messages would have every frame sent a byte at a time, or never.
          if (!(most >= CHUNK_LEAST)) return close(c)
          c.chunk = Math.min(CHUNK, most)
          counted(c)
          // Asked again once its own hello's time is up, for the joins of its address that were not yet over it.
          setTimeout(() => counted(c), HELLO_GRACE + 10).unref()
          c.ch.down!.bufferedAmountLowThreshold = LOW
        })
      })
      await unless(pc.createAnswer().then((a) => pc!.setLocalDescription(a)))
      await unless(gathered(pc, iceServers.length > 0))
      if (c.closed) return [{ refuse: { n, why: 'the server is busy: try again in a moment' } }]
      const mine = pc.localDescription.sdp, told = o.addresses ? onlyAddresses(mine, o.addresses) : mine
      if (!told) { log(`none of this machine's addresses is ${o.addresses!.join(' or ')} (--ice-address): nobody can join`); throw new Error('no address to answer with') }
      c.fingerprint = fingerprintOf(mine)
      return [{ answer: { n, sdp: told } }, c]
    } catch {
      if (c) close(c)
      else { try { pc?.close() } catch { /* already */ } unplace(); held--; serve() }
      return [{ refuse: { n, why: 'the server could not answer that offer' } }]
    }
  }

  const tell = (c: Conn, m: Said) => { try { if (c.ch.ctl?.readyState === 'open') c.ch.ctl.send(JSON.stringify(m)) } catch { /* closing */ } }
  const refuse = (c: Conn, why: string, more: { proto?: number } = {}) => { c.refused = true; tell(c, { refuse: { why, ...more } }); setTimeout(() => close(c), 200); serve() }
  function close(c: Conn, why?: string) {
    if (c.closed) return
    if (why && c.you) tell(c, { gone: { why } })
    c.closed = true
    c.gone?.resolve()
    conns.delete(c)
    const seat = c.riding ?? c.boarding ?? c.seat
    if (seat && c.you) void fetch(`${o.world}/world/drive`, { method: 'POST', body: JSON.stringify({ by: c.you, id: seat, on: false }), signal: AbortSignal.timeout(3000) }).catch(() => {})
    c.riding = c.boarding = c.seat = null
    clearTimeout(c.joinBy)
    for (const a of c.aborts) a.abort()
    clearTimeout(c.again!) // (Clearing none does nothing.)
    c.queue = []; c.queued = 0; c.newest = null
    c.drained?.(false)
    // Let a player's last word go out before the line is cut; anyone else's is cut now. Its port is counted as held
    // until then, and is free a moment after (`answer`).
    const cut = () => { try { c.pc.close() } catch { /* already */ } held--; serve() }
    if (why && c.you) setTimeout(cut, 300)
    else cut()
    if (c.you) { log(`${c.name} (${c.you}) left${why ? `: ${why}` : ''}`); now() }
  }
  // A page says something at least every few seconds (its pings): one silent for long is gone, and its place is free.
  every(2000, () => { for (const c of conns) if (c.you && Date.now() - c.last > SILENT) close(c, 'nothing heard from this page for a while') })

  // ── ctl ──
  async function ctl(c: Conn, data: string | ArrayBuffer) {
    c.last = Date.now()
    if (typeof data !== 'string' || data.length > CTL_MOST) return close(c, 'that was not a message of this door')
    // What the page has got of its stream, some ten times a second. After a line stood still many come at once: those are not
    // the page's doing, and are counted apart.
    const got = c.you ? /^\{"got":(\d{1,15})\}$/.exec(data) : null
    if (got) {
      if (!c.pools.got.take()) return close(c, 'too many messages')
      c.line.heard(Number(got[1]), performance.now())
      return flush(c)
    }
    if (!c.pools.ctl.take()) return close(c, 'too many messages')
    let m: CtlSaid | null
    try { m = JSON.parse(data) } catch { return close(c, 'that was not JSON') }
    if (!m || typeof m !== 'object') return
    if (!c.you) {
      if (!m.hello || c.greeting) return refuse(c, 'the first thing said is hello')
      c.greeting = true
      return greet(c, m.hello)
    }
    if (m.ping !== undefined) return tell(c, { pong: Number(m.ping) || 0, at: Date.now() })
    if (m.unstream !== undefined) return void c.streams.get(m.unstream as number)?.abort() // (Anything else is the number of no stream.)
    if (!Number.isInteger(m.n)) return
    if (m.admin !== undefined) return tell(c, { n: m.n, ...(await becomeAdmin(c, m.admin)) })
    if (m.may === 'make') { const why = mayMake(c); return tell(c, { n: m.n, ...(why ? { why } : { ok: true }) }) }
    // Who is here, for anyone let in: names as the server made them, and which is the asker. No ids, no addresses (an admin's `who` has the ids); the colour is the one they have on the map.
    if (m.people === true) return tell(c, { n: m.n, ok: true, people: welcomed().map((w) => ({ name: w.name, colour: colourOf(w.you), ...(w === c ? { me: true } : {}) })) })
    if (m.lobby && typeof m.lobby === 'object') return tell(c, { n: m.n, ...(await op(c, m.lobby)) })
  }
  async function greet(c: Conn, h: Hello) {
    if (!h || typeof h !== 'object') return refuse(c, 'a hello is an object')
    if (h.proto !== PROTO) return refuse(c, unlike(h.proto, PROTO)?.words ?? `this server speaks protocol ${PROTO}`, { proto: PROTO })
    if (h.pin !== o.pin) return refuse(c, o.pin === 'town' ? 'this server is the generated town, and your page was made for another world' : `this server holds San Francisco release ${String(o.pin).slice(0, 12)}, and your page was made for another`)
    if (!proves(h, c.fingerprint)) return refuse(c, 'a hello is signed by the page\'s own key')
    counted(c)
    if (!c.address) return refuse(c, 'the peer address is not ready: join again')
    const you = youOf(h.key), place = placeOf(c.address)
    const banned = () => kept.bans.some((b) => b.you === you || (b.place && b.place === place))
    if (banned()) return refuse(c, 'you are banned from this server')
    if (!welcomed().some((w) => w.you === you) && welcomed().length >= kept.most) return refuse(c, 'the server is full')
    const whole = wholeOf(h.key)
    if (kept.password && !knows(whole)) {
      if (typeof h.password !== 'string') return refuse(c, 'this server asks for a password')
      const why = await asked(h.password, [`c:${c.n}`, ...(place ? [`a:${place}`] : [])], place ?? `c:${c.n}`)
      if (why) return refuse(c, why)
    }
    if (c.closed || c.refused) return
    // Asked again with nothing awaited from here to `c.you = you`: two hellos at once cannot both pass.
    if (banned()) return refuse(c, 'you are banned from this server')
    const again = welcomed().find((w) => w.you === you)
    if (!again && welcomed().length >= kept.most) return refuse(c, 'the server is full')
    // The same person from another page (a reload): the newer page is them, and the older one is let go.
    if (again) close(again, 'you joined again from another page')
    c.you = you
    if (kept.password) remember(whole)
    // A name is what someone typed: shown, never trusted. Two that look alike are told apart.
    const wanted = nameOf(h.name)
    let name = wanted
    for (let i = 2; welcomed().some((w) => w !== c && w.name.toLowerCase() === name.toLowerCase()); i++) name = `${wanted.slice(0, 20)} (${i})`
    c.name = name
    // Its place among those here (page/arrival.ts): the lowest number nobody else here holds, so that pages let in
    // together stand apart. Only the door sees every join.
    for (c.spot = 0; welcomed().some((w) => w !== c && w !== again && w.spot === c.spot); c.spot++);
    clearTimeout(c.joinBy)
    tell(c, { welcome: { you, name, spot: c.spot, got: true, server: { name: kept.name, about: kept.about, most: kept.most, build: kept.build, admins: !!adminSealed, ...(phrase ? { phrase } : {}) } } })
    log(`${name} (${you}) joined`)
    now()
    serve()
  }
  async function becomeAdmin(c: Player, password: unknown) {
    if (!adminSealed) return { why: 'this server has no admins' }
    counted(c)
    if (!c.address) return { why: 'the peer address is not ready' }
    const place = placeOf(c.address)
    if (kept.bans.some((b) => b.you === c.you || b.place === place)) return { why: 'you are banned from this server' }
    const keys = [`admin:${c.n}`, ...(place ? [`admin:${place}`] : [])], wait = failing.reserve(keys)
    if (wait) return { why: `too many wrong passwords: wait ${Math.ceil(wait / 1000)} s` }
    if (!(await same(password, await adminSealed))) {
      // Said a second later, whatever the wait: a guess costs time.
      await new Promise((r) => setTimeout(r, 1000))
      return { why: 'wrong password' }
    }
    failing.passed(keys)
    c.admin = true
    log(`${c.name} (${c.you}) is an admin`)
    return { ok: true }
  }
  /** What an admin may do to the lobby. Everything here is said back plainly; names and words are text someone typed. */
  async function op(c: Player, l: LobbyAsked) {
    if (!c.admin) return { why: 'only an admin may' }
    const target = typeof l.you === 'string' ? welcomed().find((w) => w.you === l.you) : null
    switch (l.op) {
      case 'who': return { ok: true, people: welcomed().map((w) => ({ you: w.you, name: w.name, admin: w.admin, since: w.since, address: !!w.address })) }
      case 'kick': if (!target) return { why: 'nobody of that id is here' }; forget(target.you); save(); close(target, 'an admin kicked you'); return { ok: true }
      case 'ban': {
        if (typeof l.you !== 'string' || !/^v[0-9a-f]{9}$/.test(l.you)) return { why: 'a ban is of someone\'s id (who)' }
        if (l.address && !target?.address) return { why: 'their address is known only while they are here' }
        forget(l.you)
        kept.bans = kept.bans.filter((b) => b.you !== l.you)
        kept.bans.push({ you: l.you, name: target?.name ?? '', at: new Date().toISOString(), ...(l.address ? { place: placeOf(target!.address) } : {}) })
        save()
        if (target) close(target, 'an admin banned you from this server')
        return { ok: true }
      }
      case 'unban': { const was = kept.bans.length; kept.bans = kept.bans.filter((b) => b.you !== l.you); save(); return was === kept.bans.length ? { why: 'nobody of that id is banned' } : { ok: true } }
      case 'bans': return { ok: true, bans: kept.bans.map((b) => ({ you: b.you, name: b.name, at: b.at, address: !!b.place })) }
      case 'password': {
        if (l.password !== null && (typeof l.password !== 'string' || !l.password || l.password.length > 256)) return { why: 'a password is text, or null for none' }
        kept.password = l.password === null ? null : await seal(l.password)
        kept.known = []
        save(); now({ locked: !!kept.password })
        return { ok: true, locked: !!kept.password }
      }
      case 'most': { const most = Math.floor(Number(l.most)); if (!(most >= 1 && most <= 64)) return { why: 'most is 1 to 64 players' }; kept.most = most; save(); now({ most }); return { ok: true, most } }
      case 'build': { if (!['everyone', 'admins'].includes(l.who as string)) return { why: 'who may build is "everyone" or "admins"' }; kept.build = l.who as DoorKept['build']; save(); return { ok: true, build: kept.build } }
      case 'say': { const words = text(l.text, 200); if (!words) return { why: 'say something' }; for (const w of welcomed()) tell(w, { told: { text: words } }); return { ok: true } }
      case 'rename': { const name = text(l.name, 48); if (!name) return { why: 'a server has a name' }; kept.name = name; if (l.about !== undefined) kept.about = text(l.about, 200); save(); now({ name, about: kept.about }); return { ok: true, name } }
      // The sky everyone here is under (serve/sky.ts), as it is now; with an hour, a day's minutes or a weather, changed first.
      case 'sky': {
        const { hour, day, weather } = l, asks = hour !== undefined || day !== undefined || weather !== undefined
        try {
          const r = await fetch(`${o.world}/world/sky`, { ...(asks ? { method: 'POST', body: JSON.stringify({ hour, day, weather }) } : {}), signal: AbortSignal.timeout(3000) })
          if (!r.ok) return { why: text(await r.text(), 160) || 'the sky did not change' }
          return { ok: true, sky: await r.json() }
        } catch { return { why: 'the world did not answer' } }
      }
      default: return { why: 'an op is who, kick, ban, unban, bans, password, most, build, say, rename or sky' }
    }
  }

  // ── up: requests ──
  function up(c: Conn, data: string | ArrayBuffer) {
    c.last = Date.now()
    if (!c.you) return close(c, 'hello first')
    if (typeof data === 'string') {
      if (c.parts) return close(c, 'a request\'s parts broke off')
      if (data.length > CTL_MOST) return close(c, 'a request\'s head is at most 4 KB')
      let h: RequestHead | null
      try { h = JSON.parse(data) } catch { return close(c, 'that was not JSON') }
      if (!h || !Number.isInteger(h.n) || typeof h.m !== 'string' || typeof h.p !== 'string' || !(Number.isInteger(h.k ?? 0) && (h.k ?? 0) >= 0 && (h.k ?? 0) <= Math.ceil(FINE_MOST / 1024))) return close(c, 'a request is {n, m, p, k}')
      // Over what may be sent this minute: a request with parts still has them read (and dropped), so the line stays whole.
      if (!c.pools.up.take(data.length)) { if (!h.k) return reply(c, h.n, 429, 'too much sent this minute'); c.parts = { h, left: h.k, got: [], size: 0, over: true }; return }
      if (!h.k) return void request(c, h, Buffer.alloc(0))
      c.parts = { h, left: h.k, got: [], size: 0, over: false }
      return
    }
    // A binary part of the request under way: what is over the most is read and dropped, and the request refused.
    if (!c.parts) return close(c, 'a part of no request')
    const part = Buffer.from(data)
    c.parts.size += part.length
    if (c.parts.size > FINE_MOST || !c.pools.up.take(part.length)) { c.parts.over = true; c.parts.got = [] }
    if (!c.parts.over) c.parts.got.push(part)
    if (--c.parts.left === 0) { const { h, got, over, size } = c.parts; c.parts = null; if (over) return reply(c, h.n, size > FINE_MOST ? 413 : 429, size > FINE_MOST ? 'too much' : 'too much sent this minute'); void request(c, h, Buffer.concat(got)) }
  }
  function reply(c: Conn, n: number, s: number, body: string | Buffer, type = 'text/plain; charset=utf-8') {
    if (c.closed || c.ch.up?.readyState !== 'open') return
    // A page that asks and does not read its replies is let go before what waits for it grows without bound.
    if (c.ch.up.bufferedAmount > limits.backlog) return close(c, 'this page does not read what it asked for')
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    const k = Math.ceil(bytes.length / PIECE)
    try {
      c.ch.up.send(JSON.stringify({ n, s, t: type, k }))
      for (let i = 0; i < k; i++) c.ch.up.send(bytes.subarray(i * PIECE, (i + 1) * PIECE))
    } catch { /* closing */ }
  }
  /** Which route a request is, by its method, its path (matched whole), its body and its query; undefined when it does not pass. */
  function routeOf(m: string, path: string, json: RequestBody | null, query: URLSearchParams): Route | undefined {
    const candidates = ROUTES.filter((r) => r.m === m && (typeof r.p === 'string' ? r.p === path : r.p.test(path)))
    // One path, two sides: an ask about rules or the realm is the admins'; a rule's source too.
    if (path === '/world/ask') return candidates.find((r) => (json && (json.rule !== undefined || json.unrule !== undefined || json.realm !== undefined) ? r.rules : r.ask))
    if (path === '/world/rules') return candidates.find((r) => r.q!.includes('id') === query.has('id'))
    return candidates[0]
  }
  async function request(c: Player, h: RequestHead, raw: Buffer<ArrayBuffer>) {
    if (c.closed) return
    if (!c.pools.asks.take()) return reply(c, h.n, 429, 'too many requests: wait a second')
    // A path is read as a path and nothing else: no host, no "..", no doubled slashes, only letters of a route.
    let url: URL
    try { url = new URL(h.p, 'http://door') } catch { return reply(c, h.n, 400, 'not a path') }
    if (url.host !== 'door' || !h.p.startsWith('/') || h.p.startsWith('//') || !/^\/[a-z0-9/-]*$/.test(url.pathname) || url.pathname.includes('//')) return reply(c, h.n, 404, 'not through this door')
    let json: RequestBody | null = null
    if (h.m === 'POST' && url.pathname !== '/world/fine' && raw.length) {
      try { json = JSON.parse(raw.toString('utf8')) } catch { return reply(c, h.n, 400, 'not JSON') }
      if (!json || typeof json !== 'object' || Array.isArray(json)) return reply(c, h.n, 400, 'a body is a JSON object')
    }
    const route = routeOf(h.m, url.pathname, json, url.searchParams)
    if (!route) return reply(c, h.n, 404, 'not through this door')
    if (route.who === 'admin' && !c.admin) return reply(c, h.n, 403, 'only an admin may do that on this server')
    if (route.who === 'build' && kept.build === 'admins' && !c.admin) return reply(c, h.n, 403, 'on this server only admins build')
    if (route.rate && !c.pools[route.rate].take()) return reply(c, h.n, 429, 'too many of those: wait a second')
    if (raw.length > (route.most ?? BODY_MOST)) return reply(c, h.n, 413, 'too much')
    if (route.by && !json) return reply(c, h.n, 400, 'a body is a JSON object')
    // The query, rebuilt: only the names the route takes, each a number or a short word.
    const q = new URLSearchParams()
    for (const name of route.q ?? []) { const v = url.searchParams.get(name); if (v !== null && /^[a-z0-9.-]{1,64}$/i.test(v)) q.set(name, v) }
    if (route.columns) { const n = Math.max(0, (Number(q.get('x1')) - Number(q.get('x0'))) * (Number(q.get('z1')) - Number(q.get('z0')))) || 0; if (n > limits.columns || !c.pools.columns.take(n)) return reply(c, h.n, 429, 'too many columns asked after: wait a second') }
    // Who asked is this connection, whatever the page wrote.
    let untaken: (() => void) | null = null
    if (route.rate === 'fine' && !c.admin && !makerOf(c).fine.take(raw.length)) return reply(c, h.n, 429, 'too many bytes of fine cells this minute')
    if (c.inflight >= INFLIGHT_MOST) return reply(c, h.n, 429, 'too many requests under way')
    if (json) {
      if (route.by) json.by = c.you
      if (route.by === 'here') { c.hereAt = Date.now(); json.name = c.name; json.stranger = !c.admin }
      if (route.by === 'drive') {
        if (typeof json.id !== 'string' || !ID.test(json.id)) return reply(c, h.n, 400, 'what a thing is told is {id, go, turn, rise}')
        if (json.seat !== undefined && !SEATS.includes(json.seat)) return reply(c, h.n, 400, `a seat is one of ${SEATS.join(', ')}`)
        const why = seatConflict(c, { id: json.id, on: json.on, ...(json.on === true && json.seat ? { seat: json.seat } : {}) }, welcomed())
        if (why) return reply(c, h.n, 409, why)
        if (typeof json.on === 'boolean') { c.boarding = json.id; c.boards = json.on ? json.seat ?? 'driver' : undefined }
      }
      // A thing made or changed by someone who is not an admin: counted against what they may (`makers`), and said to be
      // a stranger's to the world's server, which holds it to its own (`as`). Whatever the page wrote there is not read.
      if (route.ask) {
        delete json.as
        if (!c.admin) {
          // (Given back if the world does not take it: only what was made or changed counts.)
          const budget = budgetOf(json)
          if (budget === 'made') { const why = mayMake(c); if (why || !makerOf(c).made.take()) return reply(c, h.n, 429, why ?? `you have made ${limits.thingsMinute} things this minute: wait a little`); untaken = () => makerOf(c).made.give() }
          else if (budget === 'changed') { if (!makerOf(c).changed.take()) return reply(c, h.n, 429, `you have changed things ${limits.changesMinute} times this minute: wait a little`); untaken = () => makerOf(c).changed.give() }
          else if (budget === 'shot') { const n = shotCost(json); if (!makerOf(c).shot.take(n)) return reply(c, h.n, 429, 'that is more shots than this world can follow: wait a moment'); untaken = () => makerOf(c).shot.give(n) }
          json.as = { things: limits.things, cells: limits.cells, at: c.at ?? null, reach: limits.reach }
        }
      }
      if (route.rules && json.rule !== undefined && !(json.rule && typeof json.rule.id === 'string' && RULE_ID.test(json.rule.id))) return reply(c, h.n, 400, 'a rule has an id')
    }
    const path = url.pathname + (q.size ? `?${q}` : '')
    if (route.stream) return stream(c, h.n, path)
    c.inflight++
    const abort = new AbortController(), telling = route.by === 'here' ? c.tellings = (c.tellings ?? 0) + 1 : 0
    c.aborts.add(abort)
    try {
      const r = await fetch(`${o.world}${path}`, { method: h.m, headers: route.rate === 'fine' && !c.admin ? { 'x-world-stranger': c.you } : {}, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]), ...(h.m === 'POST' ? { body: json ? JSON.stringify(json) : raw } : {}) })
      let bytes = Buffer.from(await r.arrayBuffer())
      // Where this page's person is: a thing it makes is made near there (serve.ts `stranger`). It is where the world has
      // them, not what the page wrote (rules/honest-place.ts); an admin's word is taken. The page is told only if it is held.
      if (route.by === 'here' && r.ok) {
        const has: { at?: number[] | null; held?: unknown } = c.admin ? json! : JSON.parse(bytes.toString('utf8'))
        if (has.at && telling > (c.told ?? 0)) { c.told = telling; c.at = has.at.slice() }
        if (!has.held) bytes = Buffer.from('{}')
      }
      if (route.by === 'drive') {
        // (A drive has a body with an id, or it was refused above.)
        if (r.ok && json!.on === true) {
          c.riding = json!.id!; c.sits = json!.seat ?? 'driver'
          // The world granted the seat. A connection that fell silent can no longer claim it on return.
          for (const w of welcomed()) if (w !== c && w.riding === c.riding && (w.sits ?? 'driver') === c.sits) w.riding = w.sits = null
        }
        // A dismantled vehicle no longer has a seat to leave. (One who sits in it and was refused another of its seats keeps their own.)
        if ((r.ok && json!.on === false) || (r.status === 409 && !(json!.on === true && /seat/.test(bytes.toString('utf8'))))) {
          if (c.riding === json!.id) c.riding = null
          if (c.seat === json!.id) c.seat = null
        }
      }
      if (r.status !== 202) untaken?.()
      reply(c, h.n, r.status, bytes, r.headers.get('content-type') ?? 'application/octet-stream')
    } catch { reply(c, h.n, 502, 'the world did not answer') }
    finally { if (route.by === 'drive' && typeof json!.on === 'boolean') c.boarding = null; c.aborts.delete(abort); c.inflight-- }
  }

  // ── down: the stream ──
  async function stream(c: Player, n: number, path: string) {
    if (c.streams.size >= STREAMS_MOST) return reply(c, n, 429, 'one stream at a time')
    const abort = new AbortController()
    c.streams.set(n, abort)
    c.aborts.add(abort)
    let why = 'the world hung up'
    // Where things are waits here, outside the queue, for room on the line: the newest alone (serve/newest.ts).
    const newest = new Newest()
    const put = (f: Frame) => { const all = Buffer.concat([Buffer.from(Uint32Array.of(n).buffer), f]); c.queue.push(all); c.queued += all.length }
    c.newest = { of: newest, put }
    try {
      const r = await fetch(`${o.world}${path}`, { signal: abort.signal })
      if (!r.ok || !r.body) { reply(c, n, r.status, await r.text()); return }
      if (c.ch.up?.readyState === 'open') c.ch.up.send(JSON.stringify({ n, s: 200, stream: true }))
      // What has come and is not yet a whole frame, in a room that grows by doubling: a big frame is copied about twice in all, not once for every piece.
      let room = Buffer.allocUnsafe(1 << 16), length = 0
      for await (const chunk of r.body) {
        if (c.closed) return
        if (length + chunk.length > room.length) { const more = Buffer.allocUnsafe(Math.max(room.length * 2, length + chunk.length)); room.copy(more, 0, 0, length); room = more }
        room.set(chunk, length)
        length += chunk.length
        let at = 0
        while (length - at >= 12) {
          const kind = room.readUInt32LE(at), size = room.readUInt32LE(at + 8)
          if (length - at < 12 + size) break
          let frame = room.subarray(at, at + 12 + size)
          at += 12 + size
          if (kind === BODIES) { try { c.seat = (JSON.parse(frame.subarray(12).toString('utf8')) as { seat?: Record<string, string> }).seat?.[c.you] ?? null } catch { /* not ours to read */ } }
          // (One of a person is kept past this turn, so it is a copy: the room is written over.)
          if (REPLACED.has(kind)) { const once = newest.hold(kind, kind === STATE ? frame : Buffer.from(frame)); if (once) put(once); continue }
          const first = newest.ahead(kind, frame)
          if (first) put(first)
          // A rule's source is the admins' (ROUTES): the stream carries a rule without it.
          if (kind === ECHO && frame.includes('"rule":{', 12)) {
            try { const ask: { rule?: { source?: string } } = JSON.parse(frame.subarray(12).toString('utf8')); if (ask.rule?.source !== undefined) { delete ask.rule.source; const body = Buffer.from(JSON.stringify(ask)), head = Buffer.from(frame.subarray(0, 12)); head.writeUInt32LE(body.length, 8); frame = Buffer.concat([head, body]) } } catch { /* not an ask */ }
          }
          put(frame)
        }
        room.copyWithin(0, at, length)
        length -= at
        if (room.length > 1 << 22 && length < 1 << 16) room = Buffer.from(room.subarray(0, 1 << 16))
        flush(c)
        // A page behind is waited for, and the world's server holds what it has not read yet. One that takes
        // nothing for a while is let go: it is not buffered here without bound.
        while (!c.closed && c.queued > HIGH) {
          const moved = await new Promise<boolean>((r) => { c.drained = r; setTimeout(() => r(false), SILENT) })
          c.drained = null
          if (!moved) return close(c, 'this page fell too far behind the world')
        }
      }
    } catch {
      if (abort.signal.aborted) why = ''
      // The world's server let go of a stream this page was not reading (newest.ts `Reader`).
      else if (c.queued > LOW) close(c, 'this page fell too far behind the world')
    } finally {
      if (c.newest?.of === newest) { c.newest = null; clearTimeout(c.again!); c.again = null }
      c.streams.delete(n); c.aborts.delete(abort)
      if (why && !c.closed) tell(c, { end: { n, why } })
    }
  }
  /**
   * Sends what is queued for a page while its down channel has room, in pieces under a message's size; and, when
   * nothing is queued and the line is not behind, where things are now.
   */
  function flush(c: Conn) {
    const down = c.ch.down
    if (!down || down.readyState !== 'open') return
    const now = performance.now(), { line } = c
    const behind = line.behind(now, down.bufferedAmount)
    // In one message, bodies and people: a poor line loses so many packets in a hundred, however small they are.
    if (c.newest?.of.any && !c.queue.length && !behind && now - c.placed >= PLACES_EVERY) { c.newest.put(Buffer.concat(c.newest.of.take())); c.placed = now }
    let sent = false
    while (c.queue.length && down.bufferedAmount < HIGH) {
      const f = c.queue.shift()!
      c.queued -= f.length
      sent = true
      try {
        // A frame longer than a piece goes in pieces, each with the stream's number in front.
        if (f.length <= PIECE) { down.send(f); line.sent(f.length, now) }
        else { const head = f.subarray(0, 4); for (let i = 4; i < f.length; i += PIECE - 4) { const b = Buffer.concat([head, f.subarray(i, i + PIECE - 4)]); down.send(b); line.sent(b.length, now) } }
      } catch { return }
    }
    if (sent && c.drained) c.drained(true)
    // What is still held goes when it may, though the world says nothing more: a body at rest is told of once. (A line that
    // was behind is looked at as its page says what it has got; for one that does not say, and in case, now and then.)
    if (c.newest?.of.any && !c.again) c.again = setTimeout(() => { c.again = null; flush(c) }, behind ? WATCHED : Math.max(1, PLACES_EVERY + NO_STEP - (now - c.placed)))
  }

  return {
    lobby,
    /** How many are playing, and a word to all of them, for who runs the server (server.mjs). */
    people: () => welcomed().length,
    say(words: string) { for (const w of welcomed()) tell(w, { told: { text: words } }) },
    close(why = 'the server is stopping') {
      stopped = true
      for (const t of ticks) clearInterval(t)
      serve()
      for (const c of [...conns]) close(c, why)
      try { master?.close(1000, 'stopping') } catch { /* already */ }
    },
  }
}
