// A dedicated server (#526): one world, kept in a file, that strangers' pages join through a door (door.ts) found
// through a master server. The world's own server (serve.ts) runs in this same process, bound to this machine only;
// nothing reaches it from outside but what the door passes.
//
//   node server.ts --world file --release <folder or address> --master <address> --name "..." --about "..."
//                   --most 8 [--private] [--password-file f] [--admin-password-file f] [--port 5747] [--ice-ports a-b]
//                   [--ice-address <ip>[,<ip>]] [--ping-port <n>]
//                   [--asks 30] [--up-mb 24] [--columns 65536] [--backlog-mb 32]
//                   [--things-minute 6] [--changes-minute 30] [--shots 4] [--things 40] [--cells 4000000] [--reach 1200]
//                   [--waiting-per-address 2] [--leave-wait 300]
//                   [--day-minutes 48] [--hour 8] [--weather auto] [--mends 12]
//                   [--release-cache dir] [--arrive=x,y,z,yaw] [--reports file] [--tiles-most 16] [--ground-wait 3000]
//                   [--valet-left 120] [--valet-idle 900] [--valet-minute 6] [--separate-building-worlds]
//
// --release is a built static realm (node sf/build.ts) or the address of its current.json: pages join only a
// world on their own release. Without it the world is the generated town (pin "town"). --private keeps the lobby off
// the master's list: it is joined by its phrase or its code. --ping-port answers pings there (ping.ts), and the list then
// shows how far the server is; it also shows the server's address. What one person who is not an admin may make: things a minute, changes
// to things a minute, things standing and their cells all told, and how far from where their page says they are (cells
// of 10 cm); admins are held to none of it. Passwords are read from their files, never from the command line.
// Everyone here is under one sky (serve/sky.ts): a day of --day-minutes (0: the hour stands still) from --hour, and a
// --weather of its own (auto), or one that stays: clear, overcast, fog, rain. What is not given is as it was last, and
// an admin may change it from the game.
// A hole closes --mends minutes after it was made, once nobody is near (0: never; mends.ts).
// SIGHUP ends the server once nobody plays, and SIGUSR2 after --leave-wait seconds at most: a newer one is in its place.
// --most, --mends and the last eight go to serve.ts as they are (a value that starts with "-" is given with "=").
// What the server keeps lies beside the world's file unless a flag says otherwise (the release's objects in
// <world>.releases/, named as serve.ts names <world>.realms/, and reports in <world>.log.reports.jsonl), so a host
// names one folder and nothing is written outside it (#526: the package a host runs).
// --separate-building-worlds is for a server that follows an address: on a release with rebuilt buildings it has a world
// of its own for that release and this server's core, in <world>.rebuilt/, and --world is left alone until an ordinary
// release is back (#2580). The door's file, reports and the release's objects stay beside --world: it is one server, with
// one phrase, whichever world it has. Without the flag such a release refuses a world made on another, as serve.ts says.
import { existsSync, readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { parseArgs } from 'node:util'
import { door } from './door.ts'
import { onlyRelease } from './ground.ts'
import { answerPings } from './ping.ts'
import { readSkyAsk } from './page/world-sky.ts'
import { partingWords } from './serve/world-file.ts'
import type { GroundWord } from './serve/world-host.ts'

const string = { type: 'string' } as const
const { values: a } = parseArgs({ options: {
  world: string, port: { type: 'string', default: '5747' }, release: string, 'release-cache': string, arrive: string, reports: string,
  master: string, name: string, about: string, most: string, private: { type: 'boolean' }, 'password-file': string, 'admin-password-file': string,
  'ice-ports': string, 'ice-address': string, 'ping-port': string, asks: string, 'up-mb': string, columns: string, 'backlog-mb': string, 'tiles-most': string, 'ground-wait': string,
  'leave-wait': string, 'things-minute': string, 'changes-minute': string, shots: string, things: string, cells: string, reach: string, 'waiting-per-address': string,
  'day-minutes': string, hour: string, weather: string, mends: string,
  'valet-left': string, 'valet-idle': string, 'valet-minute': string,
  'separate-building-worlds': { type: 'boolean' },
} })
if (!a.world) { console.error('a server keeps a world: --world <file>'); process.exit(1) }
const ownCache = a['release-cache'] === undefined
a['release-cache'] ??= `${a.world.replace(/\.log$/, '')}.releases`
a.reports ??= `${a.world}.reports.jsonl`
const secret = (name: 'password-file' | 'admin-password-file') => { const f = a[name]; if (!f) return null; const v = readFileSync(f, 'utf8').replace(/\r?\n$/, ''); if (!v) { console.error(`--${name} names an empty file`); process.exit(1) } return v }
const password = secret('password-file'), admin = secret('admin-password-file')
const ports = a['ice-ports']?.split('-').map(Number)
const addresses = a['ice-address']?.split(',').map((v) => v.trim()) ?? null
if (addresses && !addresses.every((v) => isIP(v))) { console.error('--ice-address is an IP address of this machine, or several with commas between them'); process.exit(1) }
if (a['waiting-per-address'] !== undefined && !(Number.isInteger(Number(a['waiting-per-address'])) && Number(a['waiting-per-address']) >= 1)) { console.error('--waiting-per-address is a whole number, 1 or more'); process.exit(1) }

const skyFlags = { ...(a['day-minutes'] !== undefined ? { day: a['day-minutes'].trim() ? Number(a['day-minutes']) : NaN } : {}), ...(a.hour !== undefined ? { hour: a.hour.trim() ? Number(a.hour) : NaN } : {}), ...(a.weather !== undefined ? { weather: a.weather } : {}) }
const sky = Object.keys(skyFlags).length ? readSkyAsk(skyFlags) : true
if (typeof sky === 'string') { console.error(`--day-minutes, --hour or --weather: ${sky}`); process.exit(1) }

const pingPort = a['ping-port'] === undefined ? null : Number(a['ping-port'])
if (pingPort !== null && !(Number.isInteger(pingPort) && pingPort >= 1024 && pingPort <= 65535)) { console.error('--ping-port is a UDP port, 1024 to 65535'); process.exit(1) }
if (a['leave-wait'] !== undefined && !(Number(a['leave-wait']) >= 0)) { console.error('--leave-wait is a number of seconds'); process.exit(1) }
if (pingPort !== null) try { await answerPings(pingPort, addresses?.[0]) } catch (e) { console.error(`cannot answer pings on UDP port ${pingPort}: ${(e as Error).message}`); process.exit(1) }

// The world's server, in this process: what it reads from the command line is set here, so one process is all
// there is to stop.
process.argv = [process.argv[0], new URL('./serve.ts', import.meta.url).pathname, '--world', a.world, '--port', a.port, '--sky', JSON.stringify(sky),
  ...(a['separate-building-worlds'] ? ['--separate-building-worlds'] : []),
  // The most players is the door's and the world's alike: the world holds the ground of that many (world.ts `owners`).
  ...(['release', 'release-cache', 'arrive', 'reports', 'most', 'tiles-most', 'ground-wait', 'mends', 'valet-left', 'valet-idle', 'valet-minute'] as const).flatMap((name) => (a[name] ? [`--${name}`, a[name]] : []))]
const { endings, shutdown } = await import('./serve.ts')
const at = `http://127.0.0.1:${a.port}`
let ground: GroundWord | null = null
for (let i = 0; !ground; i++) {
  try { const r = await fetch(`${at}/world/ground`); if (r.ok) ground = await r.json() as GroundWord } catch { /* not listening yet */ }
  if (!ground) { if (i > 600) { console.error('the world did not start'); process.exit(1) } await new Promise((r) => setTimeout(r, 100)) }
}
const pin = ground.release ?? 'town'
if (ownCache && ground.release && existsSync(a['release-cache'])) { const gone = onlyRelease(a['release-cache'], ground.release); if (gone) console.log(`${gone} older ${gone === 1 ? 'release' : 'releases'} let go from ${a['release-cache']}`) }
const master = a.master?.replace(/\/$/, '') || null
let opened: ReturnType<typeof door>
try {
  opened = door({
  world: at, master, pin, keep: `${a.world}.door.json`, password, admin,
  name: a.name, about: a.about, most: Number(a.most) || 0, listed: !a.private,
  ports: ports?.length === 2 && ports.every(Number.isInteger) ? ports : null,
  addresses,
  ping: pingPort === null ? null : { port: pingPort, ...(addresses ? { ip: addresses[0] } : {}) },
  limits: {
    ...(a.asks ? { asks: Number(a.asks) } : {}),
    ...(a['up-mb'] ? { upMinute: Number(a['up-mb']) << 20 } : {}),
    ...(a.columns ? { columns: Number(a.columns) } : {}),
    ...(a['backlog-mb'] ? { backlog: Number(a['backlog-mb']) << 20 } : {}),
    ...Object.fromEntries(([['things-minute', 'thingsMinute'], ['changes-minute', 'changesMinute'], ['shots', 'shots'], ['things', 'things'], ['cells', 'cells'], ['reach', 'reach'], ['waiting-per-address', 'waitingPerAddress']] as const).filter(([flag]) => a[flag] !== undefined).map(([flag, key]) => [key, Number(a[flag])])),
  },
  })
} catch (e) { console.error((e as Error).message); process.exit(1) }
console.log(`a dedicated server on ${pin === 'town' ? 'the generated town' : `San Francisco release ${pin.slice(0, 12)}`}`)
if (!master) console.log('no --master: nobody can find this server. A page joins a lobby the master lists; give the address of one (node server.ts ... --master https://<a master>).')
else void opened.lobby.then(({ id, code, phrase }) => console.log(`lobby ${id}, code ${code}${phrase ? `, phrase ${phrase}` : ''}: a page joins with ?lobbies=1&master=${encodeURIComponent(master)}&lobby=${a.private ? code : id}`))
// However it is told to stop (serve.ts answers SIGINT and SIGTERM), those here hear why, with half a second for it to
// reach them, while the worlds put what they hold into their files.
let ending: string | undefined
endings.push(() => { opened.close(ending); return new Promise((r) => setTimeout(r, 500)) })
const stop = (why: string) => { ending = why; shutdown() }

// ── A newer version waits (#2386) ──
// Whoever keeps this server up to date puts the new one in place and says so; this one ends by itself and whatever runs
// it starts it again. SIGHUP: once nobody is playing. SIGUSR2: then too, and after LEAVE seconds at most, for a version
// that pages of today can no longer join; those here are told, and what they built is in the world's file.
const LEAVE = Number(a['leave-wait'] ?? 300), parting = partingWords(a['separate-building-worlds'])
let leaving = 0
const leave = () => {
  const left = leaving - Date.now()
  if (opened.people() && left > 0) return
  clearInterval(watch!) // (only its own timer calls this)
  stop(parting.end)
}
const inAWhile = (s: number) => (s >= 90 ? `${Math.round(s / 60)} minutes` : `${s} seconds`)
const lastCall = (s: number) => { if (opened.people()) opened.say(`A new version of the game is out. This server starts again in ${inAWhile(s)}. ${parting.soon}`) }
let watch: NodeJS.Timeout | null = null
const newer = (most: number) => {
  watch ??= setInterval(leave, 1000)
  // Said again, the time already given holds.
  if (most === Infinity) leaving ||= Infinity
  else if (!leaving || leaving === Infinity) { leaving = Date.now() + most * 1000; lastCall(most); if (most > 90) setTimeout(() => lastCall(60), (most - 60) * 1000) }
}
process.on('SIGHUP', () => newer(Infinity))
process.on('SIGUSR2', () => newer(LEAVE))
