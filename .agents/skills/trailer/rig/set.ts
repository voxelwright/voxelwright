// The film set: one page with the city loaded, kept open, that shoots takes on request. Started by `film.ts start`.
//   POST /run     the body runs as `async (d, e)` in the page: the director (director.ts, cast.ts) and `globalThis.engine`
//   POST /lib     loads the helpers again after an edit        POST /reopen  loads the page again
//   POST /still   a screenshot of the page to the path in the body              POST /quit
// `--code <checkout>`: the page runs that checkout's own modules, core and clips over the built city, so an edit is one /reopen away.
// It holds one of the machine's GPU turns, so it closes itself after `--idle` minutes with nothing to do.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { arg, launchChrome, turn } from '../../../../engine/test/kit.mjs'
import { plain } from '../../../../engine/player/serve.ts'
import { browserInit } from './clock.ts'
import type { Film, SetAnswer, SetState } from './film.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DIR = resolve(arg('dir')), DIST = resolve(arg('dist')), TAKES = join(DIR, 'takes')
const W = Number(arg('w', '1920')), H = Number(arg('h', '1080')), IDLE = Number(arg('idle', '20')) * 60_000
mkdirSync(TAKES, { recursive: true })

// ── takes: the page posts JPEG frames, ffmpeg writes them as BT.709 video, marked as such ──
const TO_709 = 'scale=in_color_matrix=bt601:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709'
/** A take being written: the ffmpeg its frames go to, and how many have come. */
interface Pipe { id: string; proc: ChildProcessByStdio<Writable, null, Readable>; closed: Promise<void>; frames: number; out: string }
let pipe: Pipe | null = null
const done: Pipe[] = []
const startPipe = (id: string) => {
  const out = join(TAKES, `${id}.mp4`)
  const proc = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'image2pipe', '-vcodec', 'mjpeg', '-r', '60', '-i', 'pipe:0', '-vf', TO_709, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-movflags', '+faststart', out], { stdio: ['pipe', 'ignore', 'pipe'] })
  let err = ''; proc.stderr.on('data', (d) => { err += d })
  const closed = new Promise<void>((ok, no) => { proc.on('close', (c) => (c ? no(new Error(`ffmpeg ${c}: ${err}`)) : ok())); proc.on('error', no) })
  closed.catch(() => {})
  return (pipe = { id, proc, closed, frames: 0, out })
}
const extra = (req: IncomingMessage, res: ServerResponse) => {
  if (req.method !== 'POST' || !req.url!.startsWith('/_jframe')) return false
  const id = new URL(req.url!, 'http://x').searchParams.get('id')
  if (!/^[\w-]+$/.test(id ?? '')) { res.writeHead(400); res.end('a take id is letters, digits and dashes'); return true }
  if (!pipe || pipe.id !== id) { if (pipe) { pipe.proc.stdin.end(); done.push(pipe) } startPipe(id!) }
  const p = pipe! // startPipe set it
  req.on('data', (c) => p.proc.stdin.write(c)); req.on('end', () => { p.frames++; res.writeHead(200); res.end('ok') })
  return true
}
const sheet = (mp4: string, n: number) => {
  const out = mp4.replace(/\.mp4$/, '.jpg'), k = 12
  const pick = [...new Set(Array.from({ length: k }, (_, i) => Math.min(n - 1, Math.round((i * (n - 1)) / (k - 1)))))].map((f) => `eq(n\\,${f})`).join('+')
  spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', mp4, '-vf', `select='${pick}',scale=640:-1,tile=4x3`, '-fps_mode', 'vfr', '-frames:v', '1', '-q:v', '2', out])
  return out
}
const finish = async () => {
  if (pipe) { pipe.proc.stdin.end(); done.push(pipe); pipe = null }
  const films: Film[] = []
  for (const p of done.splice(0)) {
    await p.closed
    if (p.frames > 1) { films.push({ take: p.out, frames: p.frames, mb: +(statSync(p.out).size / 1e6).toFixed(1), sheet: sheet(p.out, p.frames) }); continue }
    const png = p.out.replace(/\.mp4$/, '.png')
    spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', p.out, '-frames:v', '1', png]); rmSync(p.out, { force: true })
    films.push({ still: png })
  }
  return films
}

// ── the page ──
const CODE = arg('code')
const site = CODE ? await (await import('../../../../engine/test/sf-overlay.mjs')).overlay(DIST, join(resolve(CODE), 'engine'), { extraHandler: extra }) : await plain(DIST, '127.0.0.1', 0, { extra })
const back = await turn()
const browser = await launchChrome() as Browser
/** Null until the first `open`, which the server waits for. */
let page: Page | null = null
const own = join(DIR, 'lib')
/** A helper as the page takes it: one of the rig's own (`.ts`) without its types. */
const script = (file: string) => (file.endsWith('.ts') ? stripTypeScriptTypes(readFileSync(file, 'utf8')) : readFileSync(file, 'utf8'))
const helpers = () => [join(HERE, 'director.ts'), join(HERE, 'cast.ts'), ...(existsSync(own) ? readdirSync(own).filter((f) => f.endsWith('.js')).sort().map((f) => join(own, f)) : [])]
const lib = async () => { for (const f of helpers()) await page!.evaluate(`${script(f)}\n;0`) }
const open = async () => {
  if (page) await page.close()
  page = await browser.newPage({ viewport: { width: W, height: H } })
  await page.addInitScript(browserInit)
  page.on('pageerror', (e) => console.error(`pageerror: ${e.message}`))
  page.on('console', (m) => { if (m.type() === 'error' || m.text().startsWith('film')) console.log(`page: ${m.text().slice(0, 400)}`) })
  // A fast build has no record of the patrol car's own: it is the caliber_hawk's, under the patrol's name.
  await page.route('**/caliber_hawk_patrol.json', async (route) => {
    const own = await route.fetch(); if (own.ok()) return route.fulfill({ response: own })
    const plain = await route.fetch({ url: route.request().url().replace('_patrol', '') })
    await route.fulfill({ response: plain, body: (await plain.text()).replaceAll('caliber_hawk', 'caliber_hawk_patrol') })
  })
  await page.goto(`${site.url}/sf/index.html?${arg('query', 'scale=1&sound=0&first=0&boards=0&quality=ultra')}`)
  await page.waitForFunction(() => {
    const cover = document.querySelector('#loading.failed')
    if (cover) throw new Error(`the city did not load: ${cover.textContent.slice(0, 200)}`)
    return globalThis.engine?.seen?.whole > 0 && globalThis.engine.carSummon
  }, null, { timeout: 300_000 })
  if (!await page.evaluate(() => 'film' in globalThis.engine)) throw new Error('this build has no engine.film: build the city from a checkout that has it (#2365)')
  await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important; }' })
  await page.evaluate(() => { const e = globalThis.engine; e.graphics.preset = 'ultra'; for (const p of ['hwui', 'drivingOptics', 'mirage']) e.off.add(p) })
  await lib()
}

let server: Server | null = null, last: Promise<unknown> = Promise.resolve(), idle: NodeJS.Timeout | null = null
const STATE = join(DIR, '.set.json')
const quit = async (code = 0) => {
  rmSync(STATE, { force: true }); server?.close(); await browser.close().catch(() => {}); back(); site.stop(); process.exit(code)
}
const rest = () => { clearTimeout(idle!); /* null the first time, which clears nothing */ idle = setTimeout(() => { console.log(`film set: idle for ${IDLE / 60_000} min, closing`); void quit() }, IDLE) }
process.on('SIGTERM', () => quit()); process.on('SIGINT', () => quit())
try { await open() } catch (err) { console.error(`SET FAILED ${(err as Error).message}`); await quit(1) }

server = createServer(async (req, res) => {
  let text = ''; for await (const c of req) text += c
  clearTimeout(idle!)
  const t0 = Date.now()
  const job = last.then(async (): Promise<Omit<SetAnswer, 'seconds'>> => {
    if (req.url === '/quit') { setTimeout(quit, 50); return { ok: 'closing' } }
    if (req.url === '/reopen') { await open(); return { ok: 'loaded again' } }
    if (req.url === '/lib') { await lib(); return { ok: helpers().map((f) => f.split('/').at(-1)).join(' ') } }
    if (req.url === '/still') { await page!.screenshot({ path: text.trim() }); return { ok: text.trim() } }
    const value: unknown = await page!.evaluate(`(async (d, e) => {${text}\n})(globalThis.d, globalThis.engine)`)
    return { value, films: await finish() }
  })
  last = job.catch(() => {})
  try { const v = await job; res.end(JSON.stringify({ seconds: +((Date.now() - t0) / 1000).toFixed(1), ...v } satisfies SetAnswer)) }
  catch (err) { await finish().catch(() => {}); res.statusCode = 500; res.end(JSON.stringify({ error: (err as Error).message })) }
  finally { rest() }
}).listen(Number(arg('port', '0')), '127.0.0.1', () => {
  writeFileSync(STATE, JSON.stringify({ port: (server!.address() as AddressInfo).port, pid: process.pid, dist: DIST } satisfies SetState))
  console.log('SET READY'); rest()
})
