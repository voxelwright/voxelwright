// The recognition panel and the pilot's hills and crossings, all on the
// built city under test. The old per-group paint builds predated the
// shipped curb survey and could give the same panel two different streets.
//
// node engine/sf/street-shots.ts --out /tmp/streets [--dist dist-sf] [--no-build]
//   [--only city|realm] [--places "Castro,Powell"] [--query "&shadows=0"]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { arg, has, here, launchChrome, shotBuffer, turn } from '../test/kit.mjs'
import { mirrorPage } from '../test/lib/mirror.ts'
import { plain } from '../player/serve.ts'
import type { TurnOptions, Vec3 } from './shapes.ts'
import { streetCore, type StreetGraph } from './street-core.ts'
import { settleStreet, streetFrame, streetShotUrl, verifyStreetCamera, watchStreetFrame } from './street-frame.ts'
import type { Browser } from 'playwright'

/** A street of the recognition panel (bay/neighbourhoods.json): the photograph it is compared with, and which way that looks, in degrees. */
interface PanelRow { place: string; street: string; square: string; image: string; yaw: number }
/** A camera in metres and radians, with how steep its street is where that was measured. */
interface ShotCamera { name: string; x: number; y: number; z: number; yaw: number; pitch: number; fov: number; grade?: number }

const out = arg('out', join(homedir(), '.village', 'engine', 'sf', 'street', 'new'))
const dist = resolve(here, arg('dist', 'dist-sf')), only = arg('only', '')
const places = arg('places', '').split(',').filter(Boolean)
const requested = (name: string) => !places.length || places.includes(name)
const W = 960, H = 540
mkdirSync(out, { recursive: true })
if (!has('no-build')) execFileSync(process.execPath, ['sf/build.ts', '--out', dist], { cwd: here, stdio: 'inherit' })
const { api, area, identity } = streetCore(dist)
const read = (file: string) => JSON.parse(readFileSync(file) as Buffer & string)
const panel: PanelRow[] = read(join(here, 'bay/neighbourhoods.json'))
/** Where each photograph was taken from. */
const eyes: Record<string, Vec3> = read(join(here, 'bay/panel-eyes.json'))
const manifest = join(dist, 'sf', read(join(dist, 'sf/current.json')).manifest)
const pilot = readdirSync(join(here, 'sf/pilot-graph')).filter(f => f.endsWith('.json'))
const graphs: StreetGraph[] = pilot.map(file => read(join(dirname(manifest), 'graph', file)))
const cameras: ShotCamera[] = []
const addPanel = (row: PanelRow, prefix: string) => {
  const name = prefix + row.place
  if (!requested(name)) return
  const [x, y, z] = eyes[row.image]
  cameras.push({ name, x, y, z, yaw: row.yaw * Math.PI / 180, pitch: 0, fov: 70 })
}
if (only !== 'realm') for (const row of panel) addPanel(row, '')

// Read the fine ground at both ends before choosing the steepest segment.
// A distant camera can be outside the page's currently resident tiles.
function ground(x: number, z: number) {
  area(x, z, 0)
  return api.ground_at(Math.round(x), Math.round(z))
}
function onRoad(name: string, x: number, z: number, u: number, v: number, back: number, pitch: number, grade: number) {
  x -= back * u
  z -= back * v
  cameras.push({ name, x: x / 10, y: ground(x, z) / 10 + 1.7, z: z / 10, yaw: Math.atan2(u, -v), pitch, fov: 70, grade })
}
if (only !== 'city') {
  // Powell at Washington, California by Powell and Filbert at its steepest.
  for (const [name, near] of [['Powell', [519580, 668046]], ['California', [519200, 668950]], ['Filbert', null]] as [name: string, near: [x: number, z: number] | null][]) {
    if (!requested(name)) continue
    const candidates: { x: number; z: number; u: number; v: number; rank: number; grade: number }[] = []
    for (const graph of graphs) for (const road of graph.roads) if (road.name === name + ' Street') {
      for (let i = 1; i < road.line.length; i++) {
        let [x, z] = road.line[i - 1], [a, b] = road.line[i]
        const length = Math.hypot(a - x, b - z)
        if (!length) continue
        const rise = length < 40 ? 0 : (ground(a, b) - ground(x, z)) / length
        if (rise < 0) [x, z, a, b] = [a, b, x, z]
        const rank = near ? Math.hypot((x + a) / 2 - near[0], (z + b) / 2 - near[1]) : -Math.abs(rise)
        candidates.push({ x, z, u: (a - x) / length, v: (b - z) / length, rank, grade: Math.abs(rise) })
      }
    }
    const s = candidates.sort((a, b) => a.rank - b.rank)[0]
    if (!s || (!near && s.grade < 0.2)) throw Error('Missing hill ' + name)
    onRoad(name, s.x, s.z, s.u, s.v, 120, -0.08, s.grade)
  }
  const covered = new Set(graphs.map(g => g.square))
  if (requested('School crossing')) {
    const w = new Int32Array(Uint8Array.from(readFileSync(arg('marks', join(dist, 'bay/marks.bin')))).buffer)
    const yellow: { x: number; z: number; a: number; b: number; len: number }[] = []
    for (let k = 3 + 4 * w[1]; k < w.length; k += 5) {
      const [x, z, a, b, style] = w.subarray(k, k + 5)
      if ((style & 63) !== 20) continue
      const square = (Math.floor(500 + x / 10000 - 0.7) + 0.7).toFixed(1) + '_' + (Math.floor(4250 - z / 10000 - 0.5) + 0.5).toFixed(1)
      if (covered.has(square)) yellow.push({ x, z, a, b, len: Math.hypot(a - x, b - z) })
    }
    if (!yellow.length) throw Error('No yellow crossing in the pilot')
    const { x, z, a, b, len } = yellow.sort((a, b) => b.len - a.len)[0]
    onRoad('School crossing', (x + a) / 2, (z + b) / 2, (z - b) / len, (a - x) / len, 100, -0.15, 0)
  }
  for (const row of panel) if (covered.has(row.square)) addPanel(row, 'realm-')
}
if (!cameras.length || (!only && places.some((name: string) => !cameras.some(c => c.name === name)))) throw Error('Missing street cameras')
const back = await turn({ maxMs: 4500_000 } as TurnOptions)
let browser: Browser | undefined, site: Awaited<ReturnType<typeof plain>> | undefined
try {
  site = await plain(dist, '127.0.0.1', 0, {})
  browser = await launchChrome() as Browser
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 })
  await mirrorPage(context)
  await watchStreetFrame(context)
  const page = await context.newPage(), errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const start = cameras[0]
  await page.goto(streetShotUrl(site.url, start, arg('query', '')))
  // The first picture can come before the controls do in a build older than #3024, where a write to them is lost.
  // `hasStreetCameraControls` (street-frame.ts) again, inline: this function runs in the page.
  await page.waitForFunction(() => {
    const e = globalThis.engine
    return e?.seen?.first && ['fov', 'hour', 'flags'].every((key) => {
      for (let o: object | null = e; o; o = Object.getPrototypeOf(o)) {
        const own = Object.getOwnPropertyDescriptor(o, key)
        if (own) return typeof own.set === 'function'
      }
      return false
    })
  }, null, { timeout: 180_000 })
  await page.addStyleTag({ content: 'body > :not(canvas) {visibility:hidden!important}' })
  for (const { name, grade, ...camera } of cameras) {
    await page.evaluate(({ fov, ...pose }) => {
      const e = globalThis.engine
      e.fov = fov
      e.hour = 12.5
      Object.assign(e.pose, pose)
      e.world!.noteTeleport()
    }, camera)
    for (const size of [1, 2]) {
      await page.setViewportSize({ width: W * size, height: H * size })
      const info = await settleStreet(page)
      verifyStreetCamera(camera, info, `${name} (${size}x)`, (W * size) / (H * size))
      if (info.release !== identity.release || info.width !== W * size || info.height !== H * size || errors.length) {
        throw Error('Incomplete ' + name + ' ' + JSON.stringify({ info, errors }))
      }
      const png = await shotBuffer(page, { requireCanvas: true })
      writeFileSync(join(out, name + (size === 2 ? '@2x' : '') + '.png'), png)
      if (size === 1) {
        const { grid, ...view } = await streetFrame(page, W, H, { first: Math.round(H * 0.45), dx: 12, dy: 9 })
        verifyStreetCamera(camera, view, `${name} (frame)`, W / H)
        // An entire sidewalk can be in a building's shadow opposite a sunlit
        // carriageway. Give the contrast check an equally lit pair at these
        // same pixels. Keep both normal frames for every other measurement.
        const flags = await page.evaluate(() => globalThis.engine.flags)
        if (typeof flags !== 'number') throw Error('Missing lighting flags at ' + name)
        let control = png
        if (flags & 1) {
          try {
            await page.evaluate(() => { globalThis.engine.flags &= ~1 })
            const sun = await settleStreet(page)
            verifyStreetCamera(camera, sun, `${name} (@sun)`, W / H)
            if (sun.width !== W || sun.height !== H || sun.hour !== info.hour ||
                JSON.stringify([sun.eye, sun.forward, sun.tanHalf]) !== JSON.stringify([info.eye, info.forward, info.tanHalf]) ||
                await page.evaluate(() => globalThis.engine.flags & 1)) throw Error('Moved street lighting control at ' + name)
            control = await shotBuffer(page, { requireCanvas: true })
          } finally {
            await page.evaluate((f) => { globalThis.engine.flags = f }, flags)
          }
        }
        writeFileSync(join(out, name + '@sun.png'), control)
        const shot = { camera: { ...camera, grade, hour: 12.5, view }, grid, identity, sunControl: true }
        writeFileSync(join(out, name + '.json'), JSON.stringify(shot))
        console.log('  ' + name + ' ' + grid.length + ' labelled pixels')
      }
    }
  }
} finally {
  await browser?.close()
  site?.stop()
  back()
}
