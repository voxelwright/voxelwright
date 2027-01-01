// One local SF attempt. The player sees just the pictures and the protocol in first-play.md.
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import type { Browser, Page } from 'playwright'
import { plain } from '../engine/player/serve.ts'
import { assertTurn, CHROME, launchChrome, shotBuffer, turn } from '../engine/test/kit.mjs'
import { mirrorPage } from '../engine/test/lib/mirror.ts'

const viewport = { width: 1280, height: 720 }
const key = /^(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Shift(Left|Right)|Space|Tab|Enter|Escape|Backspace|Backquote|Slash)$/
const integer = (n: unknown, min: number, max: number) => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max
const duration = (n: unknown) => integer(n, 1, 3000)

type Action =
  | { type: 'move', x: number, y: number }
  | { type: 'click', x?: number, y?: number, button?: 'left' | 'right', ms?: number }
  | { type: 'hold', keys: string[], ms: number }
  | { type: 'turn', dx: number, dy: number }
  | { type: 'wait', ms: number }
  | { type: 'quit' }

export function parseAction(line: string): Action | null {
  let a
  try { a = JSON.parse(line) } catch { return null }
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null
  const only = (...fields: string[]) => Object.keys(a).every(k => k === 'type' || fields.includes(k))
  const point = () => integer(a.x, 0, viewport.width - 1) && integer(a.y, 0, viewport.height - 1)
  switch (a.type) {
    case 'move': return only('x', 'y') && point() ? a : null
    case 'click': return only('x', 'y', 'button', 'ms') && (point() || (a.x === undefined && a.y === undefined))
      && (a.button === undefined || a.button === 'left' || a.button === 'right')
      && (a.ms === undefined || duration(a.ms)) ? a : null
    case 'hold': return only('keys', 'ms') && duration(a.ms) && Array.isArray(a.keys)
      && integer(a.keys.length, 1, 4) && new Set(a.keys).size === a.keys.length
      && a.keys.every((k: unknown) => typeof k === 'string' && key.test(k)) ? a : null
    case 'turn': return only('dx', 'dy') && integer(a.dx, -600, 600) && integer(a.dy, -340, 340) ? a : null
    case 'wait': return only('ms') && duration(a.ms) ? a : null
    case 'quit': return only() ? a : null
    default: return null
  }
}

interface Controls {
  keyboard: Pick<Page['keyboard'], 'down' | 'up'>
  mouse: Pick<Page['mouse'], 'move' | 'down' | 'up'>
}

export function controls({ keyboard, mouse }: Controls, signal: AbortSignal) {
  // Track the last browser input, never a world position or camera angle.
  let x = 0, y = 0
  const move = async (toX: number, toY: number) => {
    await mouse.move(toX, toY)
    x = toX
    y = toY
  }
  // A real cursor stops at the edge of the screen. Locked, it has no place and may turn on without end.
  // Without this a long turn left it outside, and the next click without a place never reached the page.
  const inside = (toX: number, toY: number) =>
    [Math.min(viewport.width - 1, Math.max(0, toX)), Math.min(viewport.height - 1, Math.max(0, toY))] as const
  const wait = (ms: number) => sleep(ms, undefined, { signal })
  return async (a: Exclude<Action, { type: 'quit' }>, locked = false) => {
    switch (a.type) {
      case 'wait': return wait(a.ms)
      case 'turn': {
        if (locked) return move(x + a.dx, y + a.dy)
        // Left outside by turns made while locked, it starts from the edge.
        const [fromX, fromY] = inside(x, y)
        return move(...inside(fromX + a.dx, fromY + a.dy))
      }
      case 'move': return move(a.x, a.y)
      case 'click': {
        if (a.x !== undefined && a.y !== undefined) await move(a.x, a.y)
        else if (!locked) {
          const [toX, toY] = inside(x, y)
          if (toX !== x || toY !== y) await move(toX, toY)
        }
        const button = a.button ?? 'left'
        await mouse.down({ button })
        try { await wait(a.ms ?? 80) } finally { await mouse.up({ button }) }
        return
      }
      case 'hold': {
        const held = new AsyncDisposableStack()
        try {
          for (const code of a.keys) {
            await keyboard.down(code)
            held.defer(() => keyboard.up(code))
          }
          await wait(a.ms)
        } finally { await held.disposeAsync() }
      }
    }
  }
}

export async function screenFrame(page: Page, capture = shotBuffer): Promise<Buffer> {
  // These two overlays stop the world renderer. Chrome still composites the UI and
  // the mirror underneath. Never accept an old frame for an unexplained stall.
  const covered = () => page.evaluate(() => {
    const { engine } = globalThis as typeof globalThis & {
      engine?: { map?: { opaque: boolean }, feedback?: { isOpen: boolean, isCapturing: boolean } }
    }
    const feedback = engine?.feedback
    return Boolean(engine?.map?.opaque || (feedback?.isOpen && !feedback.isCapturing))
  })
  if (await covered()) return page.screenshot()
  try {
    return await capture(page, { requireCanvas: true, within: 15_000 })
  } catch (error) {
    // A map can finish opening while the mirror is waiting for the next submit.
    if (error instanceof Error && error.message.includes('shotBuffer: the page drew no new frame') && await covered()) {
      return page.screenshot()
    }
    throw error
  }
}

interface Screen {
  act: ReturnType<typeof controls>
  frame: () => Promise<Buffer>
  locked: () => Promise<boolean>
}
type Open = (dist: string, resources: AsyncDisposableStack, stop: AbortController) => Promise<Screen>

const openScreen: Open = async (dist, resources, stop) => {
  const { signal } = stop
  // A heavy job lends its turn. Direct invocations take a short, cancellable turn.
  const lease = { mine: true, signal, waitMs: 15_000 }
  resources.defer(await turn(lease))
  const site = await plain(dist, '127.0.0.1', 0)
  resources.defer(site.stop)
  signal.throwIfAborted()
  const options = { ...CHROME, headless: true, timeout: 20_000,
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }
  const browser: Browser = await launchChrome(options)
  let closing: Promise<void> | undefined
  const close = () => closing ??= browser.close()
  resources.defer(close)
  signal.throwIfAborted()
  signal.addEventListener('abort', () => { void close().catch(() => {}) }, { once: true })
  browser.once('disconnected', () => { if (!closing) stop.abort('disconnect') })
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false })
  const start = site.url + '/sf/index.html'
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url())
    return url.origin === site.url && request.method() === 'GET' && (!request.isNavigationRequest() || url.href === start)
      ? route.continue() : route.abort()
  })
  await context.routeWebSocket('**/*', socket => socket.close())
  await mirrorPage(context)
  const page = await context.newPage()
  context.on('page', popup => { void popup.close().catch(() => {}) })
  page.once('crash', () => stop.abort('crash'))
  page.once('close', () => { if (!closing) stop.abort('disconnect') })
  await page.goto(start, { waitUntil: 'domcontentloaded' })
  await page.locator('#loading').waitFor({ state: 'hidden', timeout: 120_000 })
  await page.locator('body > canvas[data-hw-overlay="mirror"]').first().waitFor({ timeout: 20_000 })
  return {
    act: controls(page, signal),
    frame: () => screenFrame(page),
    locked: () => page.evaluate<boolean>('Boolean(document.pointerLockElement)'),
  }
}

function buildStamp(dist: string) {
  const html = readFileSync(join(dist, 'sf/index.html'), 'utf8')
  const pointer = readFileSync(join(dist, 'sf/current.json'))
  const { release, manifest } = JSON.parse(pointer.toString())
  const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
  if (typeof release !== 'string' || !/^[a-f0-9]{64}$/.test(release) || manifest !== `releases/${release}/manifest.json`
    || hash(readFileSync(join(dist, 'sf', manifest))) !== release || !html.includes(release)) throw Error('Inconsistent SF release')
  return { release, commit: /"commit":"([0-9a-f]{7,40})"/.exec(html)?.[1] ?? null,
    indexSha256: hash(html), pointerSha256: hash(pointer) }
}

// Bound memory even if a writer never sends a newline. Keep partial reads across chunks.
async function* commands(input: Readable) {
  let line = ''
  for await (const chunk of input.setEncoding('utf8')) {
    const parts = chunk.split('\n')
    for (let i = 0; i < parts.length; i++) {
      line += parts[i]
      if (Buffer.byteLength(line) > 512) throw Error('Input too long')
      if (i < parts.length - 1) {
        yield parseAction(line)
        line = ''
      }
    }
  }
  if (line) yield parseAction(line)
}

type Reply = { status: 'ok', frame: string } | { status: 'invalid' | 'closed' | 'error' }
interface Session {
  dist: string, out: string, input: Readable, emit: (reply: Reply) => void
  open?: Open, stop?: AbortController, idleMs?: number, totalMs?: number
}

export async function play({ dist, out, input, emit, open = openScreen, stop = new AbortController(),
  idleMs = 90_000, totalMs = 600_000 }: Session) {
  dist = realpathSync(dist)
  out = resolve(out)
  if ((realpathSync(dirname(out)) + sep).startsWith(dist + sep)) throw Error('Keep captures outside the served build')
  mkdirSync(out, { mode: 0o700 })
  const file = join(out, 'inputs.jsonl'), started = performance.now()
  const record = (event: object) => appendFileSync(file, JSON.stringify({ ms: Math.round(performance.now() - started), ...event }) + '\n', { mode: 0o600 })
  const resources = new AsyncDisposableStack(), { signal } = stop
  const deadline = setTimeout(() => stop.abort('deadline'), totalMs)
  let idle: NodeJS.Timeout | undefined
  const done = () => input.destroy()
  signal.addEventListener('abort', done, { once: true })
  let reason = 'limit', phase = 'build', number = 0
  try {
    record({ start: new Date().toISOString(), build: buildStamp(dist), viewport })
    phase = 'open'
    const screen = await open(dist, resources, stop)
    const capture = async () => {
      phase = 'capture'
      const name = String(number++).padStart(4, '0') + '.png', frame = join(out, name)
      const png = await screen.frame()
      signal.throwIfAborted()
      writeFileSync(frame, png, { flag: 'wx', mode: 0o600 })
      record({ frame: name })
      emit({ status: 'ok', frame })
    }
    await capture()
    const lines = commands(input)
    for (let n = 0; n < 120; n++) {
      phase = 'input'
      idle = setTimeout(() => stop.abort('idle'), idleMs)
      const result = await lines.next()
      clearTimeout(idle)
      signal.throwIfAborted()
      if (result.done) { reason = 'eof'; break }
      let action = result.value
      // An absolute move under pointer lock becomes a potentially enormous look delta.
      // Click at the current aim and record the actual input, including after unlock.
      const mouse = action?.type === 'move' || action?.type === 'click' || action?.type === 'turn'
      const locked = mouse && await screen.locked()
      if (locked && (action?.type === 'move' || (action?.type === 'click' && action.x !== undefined))) {
        action = action.type === 'move' ? null : { type: 'click', button: action.button, ms: action.ms }
      }
      if (!action) { record({ invalid: true }); emit({ status: 'invalid' }); continue }
      assertTurn()
      record({ action })
      if (action.type === 'quit') { reason = 'quit'; break }
      phase = 'action'
      await screen.act(action, locked)
      await capture()
    }
  } catch (error) {
    reason = signal.aborted ? signal.reason : 'error'
    if (reason !== 'idle' && reason !== 'deadline') throw error
  } finally {
    clearTimeout(idle)
    clearTimeout(deadline)
    signal.removeEventListener('abort', done)
    input.destroy()
    try { await resources.disposeAsync() }
    catch (error) { reason = 'cleanup'; throw error }
    finally { record({ end: reason, phase }) }
  }
}

if (import.meta.main) {
  const stop = new AbortController()
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => stop.abort(sig))
  process.stdout.on('error', () => stop.abort('output'))
  const emit = (reply: Reply) => { process.stdout.write(JSON.stringify(reply) + '\n') }
  // The GPU turn helper may print queue diagnostics. Reserve stdout for the protocol.
  console.log = () => {}
  try {
    const { values: { dist, out } } = parseArgs({ options: { dist: { type: 'string' }, out: { type: 'string' } } })
    if (!dist || !out) throw Error('Expected --dist DIR --out DIR')
    await play({ dist, out, input: process.stdin, emit, stop })
    emit({ status: 'closed' })
  } catch {
    process.exitCode = 1
    emit({ status: 'error' })
  }
}
