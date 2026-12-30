// node engine/sf/sidewalk-views.ts --dist engine/dist-sf --out /tmp/walk [--only REGEXP] [--measure] [--resume]
// Capture and timing are separate runs. A mirror introduces a readback on
// every frame and sharing the GPU hides the cost of a more expensive shade.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { plain } from '../player/serve.mjs'
import { launchChrome, quiet, shotBuffer, turn } from '../test/kit.mjs'
import { mirrorPage } from '../test/lib/mirror.ts'
import { bundleDigest, cameras, digest, streetCore, type StreetCamera, type StreetIdentity } from './street-core.ts'
import { settleStreet, streetFrame, watchStreetFrame, type FrameHit, type FrameInfo } from './street-frame.ts'
import type { TurnOptions } from './shapes.ts'
import type { Browser, Page } from 'playwright'

/** One drawn point of a walk beside the height a shoe finds there (`contact`, in cells), and how far apart they are. */
interface ContactSample { mm: number; i: number; j: number; x: number; y: number; z: number; contact: number; t: number; meta: number }
/** What this writes beside each picture, and sidewalk-contact.ts reads. */
export interface StreetFrameRecord {
  identity: StreetIdentity
  shot: StreetCamera
  quality: string
  info: FrameInfo
  jitter: [x: number, y: number]
  settled: boolean
  contact: ReturnType<typeof distances>
  /** With --measure only, and then there is no picture. */
  performance?: Awaited<ReturnType<typeof measure>>
  /** The picture's digest. */
  png?: string
}

const { values } = parseArgs({ options: {
  dist: { type: 'string' }, out: { type: 'string' }, only: { type: 'string', default: '.' },
  additional: { type: 'boolean' }, dividers: { type: 'boolean' }, resume: { type: 'boolean' }, measure: { type: 'boolean' }, quality: { type: 'string', default: 'high' },
} })
if (!values.dist || !values.out) throw Error('Supply --dist and --out')
const dist = resolve(values.dist), out = resolve(values.out)
const width = 1920, height = 1080
const core = streetCore(dist)
const { identity } = core
identity.bundle = bundleDigest(dist)
mkdirSync(out, { recursive: true })
const selected = new RegExp(values.only)
const files = (name: string) => [join(out, name + '.json'), join(out, name + '.png')]
const shots: StreetCamera[] = values.dividers ? JSON.parse(readFileSync(new URL('./sidewalk-dividers.json', import.meta.url)) as Buffer & string)
  : values.additional ? JSON.parse(readFileSync(new URL('./sidewalk-extra.json', import.meta.url)) as Buffer & string) : cameras
const list = shots.filter((shot) => {
  const { name } = shot
  if (!selected.test(name)) return false
  const [json, png] = files(name)
  if (!values.resume || !existsSync(json)) return true
  const old: StreetFrameRecord = JSON.parse(readFileSync(json) as Buffer & string)
  return !old.settled || old.quality !== values.quality || JSON.stringify(old.identity) !== JSON.stringify(identity) ||
    JSON.stringify(old.shot) !== JSON.stringify(shot) || old.info.width !== width || old.info.height !== height ||
    Boolean(old.performance) !== Boolean(values.measure) || (!values.measure && (!existsSync(png) || digest(readFileSync(png)) !== old.png))
})
if (!list.length) {
  if (!shots.some((c) => selected.test(c.name))) throw Error('No matching street cameras')
  console.log('All selected views already captured')
  process.exit(0)
}

async function measure(page: Page) {
  return page.evaluate(async () => {
    /** Milliseconds of a frame: all of the GPU's, its visibility and shading passes, and the CPU's. */
    const e = globalThis.engine, samples: [gpu: number, vis: number | null, shade: number | null, cpu: number][] = []
    await globalThis.streetDevice!.queue.onSubmittedWorkDone()
    for (let i = 0; i < 120; i++) {
      await new Promise(r => requestAnimationFrame(r))
      const m = e.gpuPassMs
      if (e.scale !== 1 || !m?.supported || !m.totalGpuMs) throw Error('Missing full-frame GPU timestamps')
      samples.push([m.totalGpuMs, m.marchVis, m.marchShade, e.cpuMs])
    }
    const memory = await e.tiles.memory()
    return {
      samples, gpu: e.gpuLedger(), page: memory.page, workers: memory.workers, pool: e.world!.stats.poolUsed * 4,
    }
  })
}

// Compare drawn top surfaces against the unmodified live hit solver. Keep
// unrefined tops in the population. Report reveals, walls and mixed pixels
// separately since a shoe cannot stand on the vertical part of a kerb.
function distances(grid: readonly FrameHit[]) {
  const a = core.api, errors: number[] = [], freeErrors: number[] = [], counts = { sides: 0, mixed: 0, coarse: 0, refined: 0, blocked: 0 }
  let worst: ContactSample | null = null, freeWorst: ContactSample | null = null
  for (const [i, j, , , t, x, z, y, tag, meta] of grid) {
    if ((tag & 0xfff1f) !== 0x607 || (tag & 0x1000000) || t >= 360) continue
    if (meta <= -5 || (meta <= 0 && ((tag >> 20) & 7) !== 3)) { counts.sides++; continue }
    const ix = Math.floor(x), iz = Math.floor(z), foot = a.feet_at(ix, iz)
    if ((a.top_at(ix, iz) & 0xff1f) !== 0x607 || foot - a.ground_at(ix, iz) > 2 || Math.abs(foot - y) > 2) {
      counts.mixed++
      continue
    }
    if (meta > 0) counts.refined++
    else counts.coarse++
    const contact = a.world_road_top(x, z, foot), mm = Math.abs(y - contact) * 100
    const sample = { mm, i, j, x, y, z, contact, t, meta }
    if (!worst || mm > worst.mm) worst = sample
    const value = Math.round(mm * 1000) / 1000
    errors.push(value)
    if ((a.world_kind(ix, foot - 1, iz) & 0xff1f) !== 0x607 || [0, 5, 10, 16].some(d => a.world_kind(ix, foot + d, iz))) {
      counts.blocked++
      continue
    }
    if (!freeWorst || mm > freeWorst.mm) freeWorst = sample
    freeErrors.push(value)
  }
  return { counts, worst, errors, freeWorst, freeErrors }
}

const release = (await (values.measure ? quiet : turn)({ maxMs: 4500_000 } as TurnOptions))! // `quiet` gives up with null only when told how long to wait
let browser: Browser | undefined, site: Awaited<ReturnType<typeof plain>> | undefined
try {
  site = await plain(dist, '127.0.0.1', 0, {})
  browser = await launchChrome() as Browser
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
  if (!values.measure) await mirrorPage(context)
  await watchStreetFrame(context)
  await context.addInitScript((setup) => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup, autoDetect: false })), values.quality)
  const page = await context.newPage(), errors: string[] = []
  /** The digest of each file the page's cells are made of. A number where the body never came, which is in `errors` too. */
  const fetched = new Map<string, Promise<string | number>>()
  page.on('pageerror', (e) => { console.error(e.message); errors.push(e.message) })
  page.on('console', (m) => {
    if (m.text().startsWith('frame error:')) errors.push(m.text())
    if (/WGSL|validation error|shader module|compilation error/i.test(m.text())) console.error(m.text().slice(0, 1500))
  })
  page.on('response', (response) => {
    const file = new URL(response.url()).pathname.split('/').pop()!
    const key = /^core-[a-f0-9]+\.wasm$/.test(file) ? 'wasm'
      : /^rules(?:-[a-f0-9]{64})?\.bin$/.test(file) ? 'rules' : /^(kerbs|marks)\.bin$/.test(file) ? file.split('.')[0] : null
    if (key && response.ok() && !fetched.has(key)) fetched.set(key, response.body().then(digest, (err: Error) => errors.push(err.message)))
  })
  const first = list[0]
  const params = new URLSearchParams({
    first: 0, intro: 0, arrival: 0, boards: 0, people: 0, street: 0, fire: 0, sound: 0, music: 0, rest: 0, scale: 1,
    fly: 1, tier: 'desktop', quality: values.quality, hour: first.hour, at: first.at, look: first.lookDeg, fov: first.fov,
  } as unknown as Record<string, string>) // it writes a number as its digits and a list with commas, as the page reads them
  await page.goto(site.url + '/sf/index.html?' + params)
  await page.waitForFunction(() => globalThis.engine?.seen?.first, null, { timeout: 180_000 })
  await page.addStyleTag({ content: 'body > :not(canvas) {visibility:hidden!important}' })
  for (const shot of list) {
    await page.evaluate(({ at: [x, y, z], fov, lookDeg: [a, b], hour, rain }) => {
      const e = globalThis.engine
      if (e.me?.on) e.me.walk(false)
      if (e.street) e.street.enabled = false
      e.off?.add?.('people')
      if (!rain) e.realmControls?.sky?.set('clear')
      Object.assign(e, { hour, fog: 0, rain, fov, scale: 1 })
      Object.assign(e.pose, { x, y, z, yaw: a * Math.PI / 180, pitch: b * Math.PI / 180 })
      e.world!.noteTeleport()
      e.skyLut?.invalidate?.()
      e.envProbe?.invalidate?.()
    }, shot)
    const info = await settleStreet(page)
    if (info.release !== identity.release || info.width !== width || info.height !== height ||
        info.eye.some((v, i) => Math.abs(v - shot.at[i] * 10) > 0.01) || Math.abs(360 * Math.atan(info.tanHalf) / Math.PI - shot.fov) > 1e-4 ||
        info.hour !== shot.hour || info.rain !== shot.rain) throw Error('Camera mismatch ' + JSON.stringify({ shot, info }))
    for (const key of ['wasm', 'rules', 'kerbs', 'marks'] as const) {
      if (await fetched.get(key) !== identity[key]) throw Error('Unverified runtime asset ' + key)
    }
    const performance = values.measure ? await measure(page) : undefined
    const { grid, jitter } = await streetFrame(page, width, height)
    const [json, png] = files(shot.name)
    const bytes = values.measure ? null : await shotBuffer(page, { requireCanvas: true })
    if (bytes) {
      if (bytes.readUInt32BE(16) !== width || bytes.readUInt32BE(20) !== height) throw Error('Wrong capture dimensions')
      writeFileSync(png, bytes)
    }
    if (errors.length) throw Error(errors.join('\n'))
    core.area(info.eye[0], info.eye[2])
    const contact = distances(grid)
    const record: StreetFrameRecord = { identity, shot, quality: values.quality, info, jitter, settled: true, contact, performance, png: bytes ? digest(bytes) : undefined }
    writeFileSync(json, JSON.stringify(record) + '\n')
    console.log(shot.name, contact.errors.length, 'pavement hits, max', contact.worst?.mm.toFixed(2) ?? '–', 'mm')
  }
} finally {
  await browser?.close()
  site?.stop()
  release()
}
