// Two or more players in one shared San Francisco, each in a browser context of their own, for whoever works on what
// people see of each other (#2447). It is the game people play: the built realm from a plain host of files, the real
// master, a dedicated server with a world of its own in a scratch file, and each player joining by its code. They stand
// near each other on their feet and are driven by the keys a person presses. (The join card is sf-lobbies.mjs's.)
//
//   import { together } from './lib/together.ts'
//   const t = await together(['Ada', 'Bram'])        // both on foot, side by side
//   await t.ada.hold('KeyW', 800)
//   await t.shots('walk')                            // what each of them sees, beside each other, in one picture
//   t.check(await t.bram.sees('Ada'), 'Bram sees Ada')
//   await t.done()
//
// The realm is built first (`sf/build.mjs --fast`, 30 s) into ~/.cache/vw-together/<this worktree>, unless `--built`
// says the last one is still right (nothing in engine/page, games or kits changed: a change to the server or the
// rules alone needs no build). Remove that folder when the work is done: `node test/lib/together.ts --clean`.
//
// `--world FILE` starts from a copy of a world much was done to (a server's `world.log`): how a page joins that one is
// not how it joins an empty one.
//
// Pages take a GPU turn (kit.mjs): run it through `node heavy.mjs submit gpu --label … -- node test/….mjs`.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { arg, chrome, has, here, shotBuffer, still } from '../kit.mjs'
import { plain } from '../../player/serve.mjs'
import { mirrorPage } from './mirror.mjs'
import type { ChildProcessByStdio, SpawnOptions } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import type { Readable } from 'node:stream'
import type { Browser, Page } from 'playwright'
import type { Door } from '../../page/door.ts'
import type { Here } from '../../page/presence.ts'
import type { Me } from '../../page/person.ts'
import type { PageEngine } from '../../../scripts/typescript/page-globals.ts'

type Started = RegExpExecArray & { pid: number | undefined }
type TogetherEngine = PageEngine & {
  arrival: { state: string }
  me: Me
  lobby: Door['lobby']
  folkHere(): readonly Here[]
  ground(x: number, z: number): number
}

interface TogetherPlayer {
  name: string
  page: Page
  errors: string[]
  by: string
  eval<Args extends unknown[], Result>(f: (engine: TogetherEngine, ...args: Args) => Result, ...args: Args): Promise<Result>
  hold(key: string, ms: number): Promise<void>
  press(key: string): Promise<void>
  feet(): Promise<{ at: number[]; yaw: number; speed: number } | null>
  look(yaw: number, pitch?: number): Promise<void>
  lookAt(who: string, pitch?: number): Promise<boolean>
  put(x: number, z: number, yaw?: number, limit?: number): Promise<void>
  sees(who: string): Promise<boolean>
  shot(path?: string): Promise<Buffer>
  picture(path?: string): Promise<Buffer>
}

interface TogetherOptions {
  spot?: readonly number[] | null
  apart?: number
  query?: string
  size?: readonly [number, number]
  phone?: readonly string[]
  wears?: Record<string, string>
  server?: readonly string[]
  out?: string
}


const CACHE = join(homedir(), '.cache', 'vw-together')
const BUILD = join(CACHE, createHash('sha256').update(resolve(here)).digest('hex').slice(0, 12))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (what, args, options) => { const r = spawnSync(what, args, { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20, ...options }); if (r.status !== 0) throw new Error(`${what} ${args.join(' ')} failed: ${String(r.stdout).slice(-600)}`) }

/** The game as it is in this worktree: the folder a plain host serves it from. */
export function builtGame() {
  if (!has('built') || !existsSync(join(BUILD, 'sf', 'index.html'))) {
    const from = Date.now()
    run('node', ['sf/build.mjs', '--fast', '--out', BUILD], { cwd: here })
    console.log(`  the game is built (${Math.round((Date.now() - from) / 1000)} s)`)
  }
  return BUILD
}
/** The game, and the master: where each is. */
function built() {
  builtGame()
  const target = join(CACHE, 'master')
  run('cargo', ['build', '--release', '--quiet'], { cwd: resolve(here, '..', 'services', 'master'), env: { ...process.env, CARGO_TARGET_DIR: target } })
  return { folder: BUILD, master: join(target, 'release', 'village-master') }
}

/**
 * `names`: who plays (each becomes a property in lower case). `spot`: where the first stands (the world's finest cells),
 * else where the game sets each of them down. `apart`: metres between one and the next, along x, from `spot`. `query`:
 * more of the address (`&hour=21`). `size`: of a page. `phone`: names whose page is a phone's.
 * `wears`: the body someone chose before they came, by name (`{ Ada: 'resident-03-marina-runner' }`, player-look.ts). `out`: where pictures go.
 * `server`: more flags of server.mjs. The city's sky stands still for these pictures, clear, at `&hour=` of `query` (14 with
 * none; `&rain=1` rains): `--hour`, `--day-minutes` or `--weather` among the flags are the server's own again (together-sky.mjs).
 */
export async function together(names = ['Ada', 'Bram'], { spot = arg('spot', null)?.split(',').map(Number) ?? null, apart = 3, query = '', size = [960, 540], phone = [], wears = {}, server: flags = [], out = resolve(arg('out', join(homedir(), '.village', 'engine', 'together'))) }: TogetherOptions = {}) {
  mkdirSync(out, { recursive: true })
  const failures: string[] = [], check = (ok: unknown, what: string) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return !!ok }
  const { folder, master: binary } = built()
  const scratch = mkdtempSync(join(tmpdir(), 'engine-together-')), stops = [() => rmSync(scratch, { recursive: true, force: true })]
  if (arg('world', null)) copyFileSync(resolve(arg('world', null)), join(scratch, 'world.log'))
  const done = (code = failures.length ? 1 : 0) => {
    for (const s of stops.reverse()) { try { s() } catch { /* gone */ } }
    console.log(failures.length ? `\ntogether: ${failures.length} failed` : '\ntogether: ok')
    process.exit(code)
  }
  for (const ev of ['unhandledRejection', 'uncaughtException']) process.on(ev, (e) => { check(false, String(e?.stack ?? e).slice(0, 800)); done(1) })
  process.on('SIGINT', () => done(1))
  setTimeout(() => { check(false, 'the run took over 8 minutes'); done(1) }, 8 * 60_000).unref()

  /** Starts a program and answers what `m` finds in what it says. */
  const started = (what: string, args: string[], m: RegExp, options: SpawnOptions = {}) => new Promise<Started>((ok, no) => {
    const p = spawn(what, args, { cwd: here, stdio: ['ignore', 'pipe', 'pipe'], ...options }) as ChildProcessByStdio<null, Readable, Readable>
    let said = ''
    const read = (d) => { said += d; const f = m.exec(said); if (f) ok(Object.assign(f, { pid: p.pid })) }
    p.stdout.on('data', read)
    p.stderr.on('data', (d) => { read(d); if (!/ExperimentalWarning|trace-warnings/.test(String(d))) process.stderr.write(`    ${args[0]}: ${d}`) })
    p.on('exit', (code) => no(new Error(`${what} ${args[0]} ended (${code}): ${said.slice(-400)}`)))
    stops.push(() => p.kill('SIGKILL'))
  })
  const free = () => new Promise<number>((ok) => import('node:net').then(({ createServer }) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => ok(port)) }) }))
  const [masterPort, worldPort] = [await free(), await free()], MASTER = `http://127.0.0.1:${masterPort}`, WORLD = `http://127.0.0.1:${worldPort}`
  const m = spawn(binary, ['--listen', `127.0.0.1:${masterPort}`, '--registrations-per-minute', '100', '--joins-per-minute', '1000', '--lookups-per-minute', '5000', '--max-connections-per-addr', '64'], { stdio: 'ignore' })
  stops.push(() => m.kill('SIGKILL'))
  for (let i = 0; ; i++) { try { await fetch(MASTER); break } catch { if (i > 100) throw new Error('the master did not start'); await wait(100) } }
  // (A shared city has its server's hour and weather, not the address's.)
  const asked = new URLSearchParams(query), steady = ['--hour', '--day-minutes', '--weather'].some((f) => flags.includes(f)) ? [] : ['--hour', asked.get('hour') ?? '14', '--day-minutes', '0', '--weather', Number(asked.get('rain')) > 0 ? 'rain' : 'clear']
  const ice = 20_000 + Math.floor(Math.random() * 1500) * 20
  const ran = await started('node', ['server.mjs', '--world', join(scratch, 'world.log'), '--release', folder, '--port', String(worldPort), '--master', MASTER, '--name', 'Together', '--ice-ports', `${ice}-${ice + 19}`, ...steady, ...flags], /lobby ([0-9a-z]{12}), code ([0-9a-z]{20})/), code = ran[2]
  const site = await plain(folder, '127.0.0.1', 0)
  stops.push(() => site.stop())
  const browser: Browser = await chrome()
  stops.push(() => browser.close())

  const players: TogetherPlayer[] = []
  /** Someone comes in by the link: their page, its keys, and what it knows. */
  const comes = async (name: string, i: number = players.length): Promise<TogetherPlayer> => {
    const isPhone = phone.includes(name), from = Date.now()
    const context = await browser.newContext({ viewport: isPhone ? { width: 390, height: 844 } : { width: size[0], height: size[1] }, deviceScaleFactor: 1, ...(isPhone ? { hasTouch: true, isMobile: true } : {}) })
    if (wears[name]) await context.addInitScript((slug) => { try { localStorage.setItem('village.skin', slug) } catch { /* a page with no storage of its own */ } }, wears[name])
    const page = await context.newPage(), errors: string[] = []
    page.setDefaultTimeout(60_000)
    await mirrorPage(page)
    page.on('pageerror', (e) => { errors.push(e.message); check(false, `${name}'s page: ${e.message.slice(0, 300)}`) })
    page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) console.log(`    ${name}: ${m.text().slice(0, 300)}`) })
    // (The browser's own question before a server list the address names is asked for: this visitor says yes.)
    page.on('dialog', (d) => void d.accept())
    const options = new URLSearchParams(asked)
    for (const key of ['sound', 'fire']) if (!options.has(key)) options.set(key, '0')
    await page.goto(`${site.url}/sf/index.html?lobbies=1&master=${encodeURIComponent(MASTER)}&lobby=${code}&name=${encodeURIComponent(name)}&first=0&${options}`)
    await page.waitForFunction(() => (globalThis.engine as TogetherEngine)?.lobby?.you, null, { timeout: 120_000, polling: 250 }).catch(async (e) => { await page.screenshot({ path: join(out, `${name}-not-in.png`) }).catch(() => {}); throw e })
    await page.waitForFunction(() => (globalThis.engine as TogetherEngine).arrival?.state && (globalThis.engine as TogetherEngine).arrival.state !== 'waiting' && globalThis.engine.seen?.near > 0 && !document.querySelector('#loading')?.checkVisibility(), null, { timeout: 180_000, polling: 250 })
    const p = {
      name, page, errors, by: await page.evaluate(() => (globalThis.engine as TogetherEngine).lobby.you),
      /** Runs in the page with `engine` as its first argument: `p.eval((e, x) => e.pose.x + x, 2)`. */
      eval: <Args extends unknown[], Result>(f: (engine: TogetherEngine, ...args: Args) => Result, ...args: Args) => page.evaluate<Result>(`(${f})(globalThis.engine, ...${JSON.stringify(args)})`),
      /** Holds a key for `ms`. */
      hold: async (key, ms) => { await page.keyboard.down(key); await page.waitForTimeout(ms); await page.keyboard.up(key) },
      press: (key) => page.keyboard.press(key),
      /** Where this player's feet are (cells), or null while flying or driving. */
      feet: () => page.evaluate(() => { const f = (globalThis.engine as TogetherEngine).me.feet; return f && { at: [...f.at], yaw: f.yaw, speed: f.speed } }),
      /** Which way they look, radians: 0 is north (-z), a quarter turn right is east. */
      look: (yaw: number, pitch = -0.1) => page.evaluate(([y, q]) => { Object.assign(globalThis.engine.pose, { yaw: y, pitch: q }) }, [yaw, pitch]),
      /** Looks at someone, by where this page shows them. */
      lookAt: (who: string, pitch = -0.1) => page.evaluate(([who, pitch]) => { const e = globalThis.engine as TogetherEngine, o = e.folkHere().find((f) => f.name === who); if (!o) return false; Object.assign(e.pose, { yaw: Math.atan2(o.at[0] - e.pose.x * 10, -(o.at[2] - e.pose.z * 10)), pitch }); return true }, [who, pitch] as const),
      /** Set down on their feet at a place (cells). */
      put: async (x: number, z: number, yaw = 0, limit = 120_000) => {
        await page.evaluate(([x, z, yaw]) => { const e = globalThis.engine as TogetherEngine; e.me.walk(false); Object.assign(e.pose, { x: x / 10, y: e.ground(x / 10, z / 10) + 3, z: z / 10, yaw, pitch: -0.15 }) }, [x, z, yaw])
        await page.waitForTimeout(1200)
        await still(page, { limit }).catch(() => console.log(`    ${name}: the ground was still coming after ${limit / 1000} s`))
        await page.evaluate(() => (globalThis.engine as TogetherEngine).me.walk(true))
        await page.waitForFunction(() => (globalThis.engine as TogetherEngine).me.feet, null, { timeout: 15_000 })
      },
      /** Whether this page has someone of that name in its world. */
      sees: (who: string) => page.waitForFunction((who) => (globalThis.engine as TogetherEngine).folkHere().some((o) => o.name === who), who, { timeout: 20_000, polling: 200 }).then(() => true, () => false),
      /** What is on their screen, the game's own controls with it. */
      shot: async (path?: string) => { const b = await page.screenshot(); if (path) writeFileSync(path, b); return b },
      /** The drawn city alone, off the GPU. */
      picture: async (path?: string) => { const b = await shotBuffer(page, { requireCanvas: true }); if (path) writeFileSync(path, b); return b },
    }
    players.push(p)
    if (spot) await p.put(spot[0] + i * apart * 10, spot[1], i === 0 ? Math.PI / 2 : -Math.PI / 2)
    console.log(`  ${name} is in the city (${Math.round((Date.now() - from) / 1000)} s)`)
    return p
  }
  for (const [i, n] of names.entries()) await comes(n, i)

  /** What everyone sees now, side by side in one picture, by name: their screens, or with `how` 'picture' the drawn city alone, which is never an old frame. */
  const shots = async (what: string, who = players, how: 'shot' | 'picture' = 'shot') => {
    // (All at once: what they see is to be of the same moment.)
    const taken = await Promise.all(who.map(async (p) => ({ name: p.name, png: (await p[how]()).toString('base64'), size: p.page.viewportSize() as NonNullable<ReturnType<Page['viewportSize']>> })))
    const context = await browser.newContext({ deviceScaleFactor: 1, viewport: { width: taken.reduce((w, t) => w + t.size.width + 8, 0), height: Math.max(...taken.map((t) => t.size.height)) + 26 } }), sheet = await context.newPage()
    await sheet.setContent(`<body style="margin:0;background:#111;color:#eee;font:16px sans-serif;display:flex;gap:8px">${taken.map((t) => `<div><div style="height:26px;padding-left:6px">${t.name} sees</div><img src="data:image/png;base64,${t.png}"></div>`).join('')}</body>`)
    const path = join(out, `${what}.png`)
    writeFileSync(path, await sheet.screenshot())
    await context.close()
    console.log(`  picture ${path}`)
    return path
  }
  /** Asks the world itself, past the door, as whoever keeps the server may. */
  const world = async (path, body) => { const r = await fetch(`${WORLD}/world/${path}`, body ? { method: 'POST', body: JSON.stringify(body) } : {}); return { status: r.status, text: await r.text() } }
  /** The server's process, and how big its world's file is now, bytes. */
  const server = { pid: ran.pid, size: () => statSync(join(scratch, 'world.log'), { throwIfNoEntry: false })?.size ?? 0 }
  return { ...Object.fromEntries(players.map((p) => [p.name.toLowerCase(), p])), players, comes, shots, check, world, server, browser, failures, done, wait }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href && has('clean')) rmSync(BUILD, { recursive: true, force: true })
