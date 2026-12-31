// PNG comparisons are entirely offline. Only capture loads the SF server and browser kit.
import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { sfPageParts } from '../sf/page-html.ts'

interface Shot {
  name: string
  route: string
  at: [number, number | null, number]
  look: [number, number]
  hour: number
  weather: 'clear' | 'rain'
  headlights: boolean
  size: string
  threshold: { maxDeltaEP95: number; minSsim: number }
}

const defaults = { maxDeltaEP95: 2.3, minSsim: 0.99 }
function clay(name: string, hour: number, weather: Shot['weather'] = 'clear', headlights = false): Shot {
  return { name, route: 'clay', at: [51992.5, null, 66891], look: [80.6, -3], hour, weather, headlights,
    size: '1920x1080', threshold: { ...defaults } }
}

export const LOOK_DEV_SHOTS: readonly Shot[] = [
  clay('clay-noon', 12), clay('clay-golden', 18), clay('clay-night', 23),
  clay('clay-rain', 13, 'rain'), clay('clay-headlights', 23, 'clear', true),
  { ...clay('bay-underwater', 12), route: 'bay', at: [53017.06, -1.01, 69453.84], look: [170, 0] },
  { ...clay('tower-rubble', 15.6), route: 'tower', at: [53046, null, 67395], look: [43, 6] },
]

function pixels(width: number, height: number) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || width * height > 64 * 1024 * 1024) {
    throw Error('Invalid image size (limit 64 megapixels)')
  }
  return width * height
}

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
function chunk(type: string, data: Buffer) {
  const buf = Buffer.alloc(data.length + 12)
  buf.writeUInt32BE(data.length)
  buf.write(type, 4)
  data.copy(buf, 8)
  buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4)
  return buf
}

export function encodePng(rgba: Uint8Array, width: number, height: number) {
  if (rgba.length !== 4 * pixels(width, height)) throw Error('Wrong RGBA length')
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = width * 4
  const rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c
  const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c)
  return da <= db && da <= dc ? a : db <= dc ? b : c
}

export function decodePng(buf: Buffer) {
  if (!buf.subarray(0, 8).equals(signature)) throw Error('Invalid PNG signature')
  let width = 0, height = 0, channels = 0, ended = false
  const parts: Buffer[] = []
  for (let pos = 8; pos + 12 <= buf.length;) {
    const length = buf.readUInt32BE(pos), end = pos + 8 + length
    const type = buf.toString('latin1', pos + 4, pos + 8)
    if (end + 4 > buf.length || crc32(buf.subarray(pos + 4, end)) !== buf.readUInt32BE(end)) throw Error('Damaged PNG ' + type)
    const data = buf.subarray(pos + 8, end)
    if (type === 'IHDR') {
      if (pos !== 8 || length !== 13 || data[8] !== 8 || ![2, 6].includes(data[9]) || data[10] || data[11] || data[12]) {
        throw Error('Expected an 8-bit RGB or RGBA non-interlaced PNG')
      }
      width = data.readUInt32BE()
      height = data.readUInt32BE(4)
      pixels(width, height)
      channels = data[9] === 2 ? 3 : 4
    } else if (type === 'IDAT') parts.push(data)
    else if (type === 'IEND') { ended = length === 0; break }
    else if (/^[A-Z]/.test(type) && type !== 'PLTE') throw Error('Unsupported PNG chunk ' + type)
    pos = end + 4
  }
  if (!channels || !parts.length || !ended) throw Error('Incomplete PNG')
  const stride = width * channels + 1, size = height * stride
  const bytes = inflateSync(Buffer.concat(parts), { maxOutputLength: size })
  if (bytes.length !== size) throw Error('Invalid PNG scanline length')
  const rgba = Buffer.alloc(width * height * 4, 255)
  let dest = 0
  for (let y = 0; y < height; y++) {
    const filter = bytes[y * stride]
    if (filter > 4) throw Error('Unknown PNG filter')
    for (let x = 0; x < stride - 1; x++) {
      const i = y * stride + x + 1
      const a = x >= channels ? bytes[i - channels] : 0
      const b = y ? bytes[i - stride] : 0
      const c = y && x >= channels ? bytes[i - stride - channels] : 0
      const prediction = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c)
      bytes[i] += prediction
      rgba[dest++] = bytes[i]
      if (channels === 3 && dest % 4 === 3) dest++
    }
  }
  return { rgba, width, height }
}

const linear = Float64Array.from({ length: 256 }, (_, i) => {
  const s = i / 255
  return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4
})
function labCurve(t: number) {
  return t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116
}

// D65 reference white. Subtract the transformed XYZ components before
// applying the linear part of Lab, avoiding allocations in the pixel loop.
function deltaE(a: Uint8Array, b: Uint8Array, i: number) {
  const r = linear[a[i]], g = linear[a[i + 1]], blue = linear[a[i + 2]]
  const u = linear[b[i]], v = linear[b[i + 1]], w = linear[b[i + 2]]
  const x = (r: number, g: number, b: number) => labCurve((.4124564 * r + .3575761 * g + .1804375 * b) / .95047)
  const y = (r: number, g: number, b: number) => labCurve(.2126729 * r + .7151522 * g + .072175 * b)
  const z = (r: number, g: number, b: number) => labCurve((.0193339 * r + .119192 * g + .9503041 * b) / 1.08883)
  const dx = x(r, g, blue) - x(u, v, w), dy = y(r, g, blue) - y(u, v, w), dz = z(r, g, blue) - z(u, v, w)
  return Math.hypot(116 * dy, 500 * (dx - dy), 200 * (dy - dz))
}

function luma(rgba: Uint8Array, i: number) {
  return .2126 * rgba[i] + .7152 * rgba[i + 1] + .0722 * rgba[i + 2]
}

export function compareRgbaImages(base: Uint8Array, cand: Uint8Array, width: number, height: number, { threshold = defaults.maxDeltaEP95 } = {}) {
  const totalPixels = pixels(width, height)
  if (base.length !== 4 * totalPixels || cand.length !== base.length) throw Error('Wrong RGBA length')
  if (!Number.isFinite(threshold) || threshold < 0) throw Error('Expected a nonnegative threshold')
  const errMap = new Float32Array(totalPixels)
  let differingPixels = 0, maxAbsChannel = 0, absolute = 0, squared = 0
  let above = 0, sum = 0, maxPerceptualErr = 0, minBlockSsim = 1, weighted = 0
  const c1 = (.01 * 255) ** 2, c2 = (.03 * 255) ** 2
  for (let by = 0; by < height; by += 8) for (let bx = 0; bx < width; bx += 8) {
    let a = 0, b = 0, aa = 0, bb = 0, ab = 0, n = 0
    for (let y = by; y < Math.min(height, by + 8); y++) for (let x = bx; x < Math.min(width, bx + 8); x++) {
      const p = y * width + x, i = 4 * p
      const l = luma(base, i), r = luma(cand, i)
      a += l; b += r; aa += l * l; bb += r * r; ab += l * r; n++
      // RGBA equality includes alpha. Colour metrics use the screenshot RGB samples.
      let peak = Math.abs(base[i + 3] - cand[i + 3])
      for (let k = i; k < i + 3; k++) {
        const d = Math.abs(base[k] - cand[k])
        absolute += d
        squared += d * d
        peak = Math.max(peak, d)
      }
      if (!peak) continue
      differingPixels++
      maxAbsChannel = Math.max(maxAbsChannel, peak)
      const err = deltaE(base, cand, i)
      errMap[p] = err
      if (err > threshold) above++
      sum += err
      maxPerceptualErr = Math.max(maxPerceptualErr, err)
    }
    a /= n; b /= n
    const similarity = (2 * a * b + c1) * (2 * (ab / n - a * b) + c2)
      / ((a * a + b * b + c1) * ((aa / n - a * a) + (bb / n - b * b) + c2))
    const score = Math.max(0, Math.min(1, similarity))
    minBlockSsim = Math.min(minBlockSsim, score)
    weighted += score * n
  }
  const p95PerceptualErr = differingPixels <= Math.floor(totalPixels * .05) ? 0 : errMap.slice().sort()[Math.ceil(totalPixels * .95) - 1]
  return { ssim: weighted / totalPixels, minBlockSsim, meanPerceptualErr: sum / totalPixels, p95PerceptualErr,
    maxPerceptualErr, pctAboveThreshold: 100 * above / totalPixels, differingPixels, totalPixels, maxAbsChannel,
    maeRgb: absolute / (3 * totalPixels), psnrDb: squared ? 10 * Math.log10(255 ** 2 * 3 * totalPixels / squared) : Infinity, errMap }
}

interface Crop { x: number; y: number; w: number; h: number }
interface CropOptions { cropSize?: number; maxCrops?: number }

// Summed-area table gives the exact score for every possible crop origin in constant time.
export function findWorstDiffRegions(errMap: ArrayLike<number>, width: number, height: number, { cropSize = 256, maxCrops = 3 }: CropOptions = {}) {
  if (errMap.length !== pixels(width, height) || ![cropSize, maxCrops].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid crop parameters')
  const w = Math.min(width, cropSize), h = Math.min(height, cropSize)
  const stride = width + 1, area = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y++) {
    let row = 0
    for (let x = 0; x < width; x++) {
      row += errMap[y * width + x]
      const i = y * stride + x + 1
      area[i + stride] = area[i] + row
    }
  }
  const crops: Crop[] = []
  while (crops.length < maxCrops) {
    let best = 0, next: Crop | undefined
    for (let y = 0; y <= height - h; y++) for (let x = 0; x <= width - w; x++) {
      const i = y * stride + x, j = i + h * stride
      const score = area[j + w] - area[j] - (area[i + w] - area[i])
      if (score <= best || crops.some(c => Math.abs(c.x - x) < w && Math.abs(c.y - y) < h)) continue
      best = score
      next = { x, y, w, h }
    }
    if (!next) break
    crops.push(next)
  }
  return crops
}

interface Pair {
  base: Uint8Array
  cand: Uint8Array
  width: number
  height: number
  errMap?: Float32Array
  crops?: Crop[]
}

export function buildContactSheet(pairs: Pair[], opts: CropOptions = {}) {
  const rows = pairs.flatMap(pair => {
    const { base, cand, width, height } = pair
    const errMap = pair.errMap ?? compareRgbaImages(base, cand, width, height).errMap
    const crops = pair.crops ?? findWorstDiffRegions(errMap, width, height, opts)
    return crops.map(crop => ({ ...pair, crop, errMap }))
  })
  if (!rows.length) throw Error('No crops for contact sheet')
  const column = Math.max(...rows.map(row => row.crop.w))
  const height = rows.reduce((n, row) => n + row.crop.h, 0)
  const sheet = Buffer.alloc(4 * pixels(3 * column, height))
  let top = 0
  for (const { base, cand, width, crop, errMap } of rows) {
    for (let y = 0; y < crop.h; y++) {
      const start = (crop.y + y) * width + crop.x
      const dest = (top + y) * column * 12
      sheet.set(base.subarray(start * 4, (start + crop.w) * 4), dest)
      sheet.set(cand.subarray(start * 4, (start + crop.w) * 4), dest + 4 * column)
      for (let x = 0; x < crop.w; x++) {
        const i = dest + 8 * column + x * 4
        const gain = Math.round(32 * errMap[start + x])
        sheet[i] = Math.min(255, gain)
        sheet[i + 1] = Math.min(255, Math.max(0, gain - 255))
        sheet[i + 3] = 255
      }
    }
    top += crop.h
  }
  return encodePng(sheet, 3 * column, height)
}

declare global {
  var pinLookDevClock: (minute: number) => void
}

// Like the postcard rig, use real time for loading, then a fixed step per
// presented frame. All callbacks for the same animation frame see one time.
function installClock() {
  const now = performance.now.bind(performance)
  const request = requestAnimationFrame.bind(globalThis)
  const frame = 1000 / 60
  let base = 0, last = -1, began = 0, seed = 2883
  performance.now = () => base ? base + Math.min(now() - began, frame * .98) : now()
  globalThis.requestAnimationFrame = callback => request(timestamp => {
    if (base && last !== timestamp) {
      last = timestamp
      began = now()
      base += frame
    }
    callback(base || timestamp)
  })
  Math.random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  globalThis.pinLookDevClock = minute => {
    const { clock, services } = globalThis.engine.runtime
    const target = services.env.started + minute * 60000
    if (target < performance.now()) throw Error('Shot exceeded its clock budget')
    base = target
    began = now()
    seed = 2883
    clock.setEpoch(1800000000 + minute * 60 - clock.worldCursor)
  }
}

// Use the showroom path and the same persistent lamp state as the postcard rig.
// The view is in metres and degrees, the car API in cells and radians.
async function stageHeadlights() {
  const e = globalThis.engine, { x, z, yaw } = e.pose
  const cx = Math.round(x * 10 + 100 * Math.sin(yaw)), cz = Math.round(z * 10 - 100 * Math.cos(yaw))
  const car = await e.carSummon.remake({ model: 'valor_duelist', color: 'Red' },
    { x: cx, y: e.feet(cx, cz), z: cz, yaw: yaw + Math.PI }, null, undefined, true)
  if (!car || !e.march?.localLights) throw Error('Could not stage the headlight car')
  e.march.localLights.recordVehicleEmitters = true
  return { id: car.id, cx, cz }
}

// The fine skin can replace the initial pieces while it loads.
function lightCar(id: number) {
  const e = globalThis.engine, car = e.alive.things.find(c => c.id === id)
  if (!car) throw Error('Headlight car disappeared')
  car.parked = false
  const { body, worn } = e.alive.pieces(car)
  const lamps = [0, 0, 1, car.motor.front + 1]
  for (const piece of [body, ...worn]) if (piece) {
    Object.defineProperty(piece, 'lamps', { configurable: true, get: () => lamps, set() {} })
  }
}

function captureCommit(dist: string, overlay: boolean) {
  if (overlay) {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' })
    return result.status === 0 ? result.stdout.trim() : null
  }
  const { realmJson } = sfPageParts(readFileSync(join(dist, 'sf/index.html'), 'utf8'))
  const realm: unknown = realmJson && JSON.parse(realmJson)
  return realm && typeof realm === 'object' && 'commit' in realm && typeof realm.commit === 'string' ? realm.commit : null
}

async function capture(dist: string, shots: readonly Shot[], out: string, overlay: boolean, json: boolean) {
  const paths: string[] = []
  const current: unknown = JSON.parse(readFileSync(join(dist, 'sf/current.json'), 'utf8'))
  const release = current && typeof current === 'object' && 'release' in current && typeof current.release === 'string' ? current.release : null
  const manifest = { dist, overlay, commit: captureCommit(dist, overlay), release, paths }
  const [{ here, launchChrome, turn, shotBuffer }, { mirrorPage }, { settleStreet }] = await Promise.all([
    import('../test/kit.mjs'), import('../test/lib/mirror.ts'), import('../sf/street-frame.ts'),
  ])
  async function takeShot(browser: import('playwright').Browser, url: string, shot: Shot) {
    const [width, height] = shot.size.split('x').map(Number)
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 })
    try {
      await mirrorPage(context)
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      const [x, y, z] = shot.at
      // The underwater pipeline bypasses the normal shade-selection readiness
      // flags. Settle above water first, then wait for a real submerged draw.
      const startY = shot.route === 'bay' ? 5 : y ?? 120
      const query = new URLSearchParams({ at: [x, startY, z].join(','), look: shot.look.join(','), walk: '0',
        first: '0', arrival: '0', intro: '0', street: '0', boards: '0', people: '0', rest: '0',
        hour: String(shot.hour), rain: shot.weather === 'rain' ? '1' : '0', scale: '1', sound: '0' })
      await page.addInitScript(installClock)
      await page.addInitScript(() => localStorage.setItem('village.resolution', JSON.stringify({ v: 4, setup: 'ultra', autoDetect: false })))
      await page.goto(url + '/sf/index.html?' + query, { waitUntil: 'domcontentloaded', timeout: 120000 })
      await page.waitForFunction(headlights => {
        const e = globalThis.engine
        return document.documentElement.dataset.failed === '1' || (e?.seen?.whole > 0 && (!headlights || Boolean(e.carSummon)))
      }, shot.headlights, { timeout: 120000 })
      await page.evaluate((s: Shot) => {
        if (document.documentElement.dataset.failed === '1') throw Error('SF failed to start')
        const e = globalThis.engine, [x, y, z] = s.at
        e.realmControls?.fold(true)
        e.me.walk(false)
        Object.assign(e.pose, { x, y: s.route === 'bay' ? 5 : y ?? e.ground(x, z) + 3, z, yaw: s.look[0] * Math.PI / 180, pitch: s.look[1] * Math.PI / 180 })
        e.world?.noteTeleport()
        e.hour = s.hour
        e.rain = s.weather === 'rain' ? 1 : 0
        e.scale = 1
        e.fog = 0
      }, shot)
      await page.addStyleTag({ content: 'body > :not(canvas) { visibility: hidden !important }' })
      await settleStreet(page)
      await page.evaluate(() => globalThis.pinLookDevClock(10))
      if (shot.route === 'tower') {
        if (!await page.evaluate(async () => Boolean(await globalThis.engine.blast(32)))) throw Error('Tower blast missed')
        await page.waitForFunction(() => !globalThis.engine.settling && globalThis.engine.dropping === 0 && globalThis.engine.bodies === 0, null, { timeout: 90000 })
        await settleStreet(page)
      }
      if (shot.headlights) {
        const mark = await page.evaluate(stageHeadlights)
        await page.waitForFunction(id => {
          const { alive } = globalThis.engine, car = alive.things.find(c => c.id === id)
          if (!car) throw Error('Headlight car disappeared')
          const skin = alive.heroStatus(car)
          if (skin.status === 'failed') throw Error(skin.error ?? 'Headlight car mesh failed')
          return skin.status === 'ready'
        }, mark.id, { timeout: 60000 })
        await page.evaluate(lightCar, mark.id)
        await page.waitForFunction(({ cx, cz }) => globalThis.engine.march?.localLights?.vehicleEmitters()
          .some(lamp => lamp.role === 'head' && Math.hypot(lamp.base[0] - cx, lamp.base[2] - cz) < 15),
        mark, { timeout: 30000 })
      }
      if (shot.route === 'bay' && y !== null) {
        const before = await page.evaluate(depth => {
          globalThis.engine.pose.y = depth
          return globalThis.engine.drawnFrames()
        }, y)
        await page.waitForFunction(frame => globalThis.engine.march?.under && globalThis.engine.drawnFrames() >= frame + 8, before)
      }
      await page.evaluate(async () => {
        const e = globalThis.engine
        e.tempo.rate = 0
        globalThis.pinLookDevClock(20)
        e.taa?.reset()
        e.gi?.reset()
        e.restir?.reset()
        for (let i = 0; i < 60; i++) await new Promise(resolve => requestAnimationFrame(resolve))
      })
      const png = await shotBuffer(page, { requireCanvas: true })
      if (errors.length) throw Error(shot.name + ': ' + errors.join(', '))
      return png
    } finally { await context.close() }
  }

  const unlock = await turn()
  try {
    const site = overlay
      ? await import('../test/sf-overlay.mjs').then(server => server.overlay(dist, here))
      : await import('../player/serve.ts').then(server => server.plain(dist))
    try {
      const browser: import('playwright').Browser = await launchChrome()
      try {
        for (const shot of shots) {
          const png = await takeShot(browser, site.url, shot)
          const path = join(out, shot.name + '.png')
          writeFileSync(path, png)
          paths.push(path)
          writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
          if (!json) process.stdout.write(path + '\n')
        }
      } finally { await browser.close() }
    } finally { site.stop() }
  } finally { unlock() }
  if (json) process.stdout.write(JSON.stringify(manifest, null, 2) + '\n')
}

function matches(base: string, cand: string, selected?: readonly Shot[]) {
  const directory = statSync(base).isDirectory()
  if (directory !== statSync(cand).isDirectory()) throw Error('Supply either two PNGs or two directories')
  if (!directory) {
    if (selected && selected.length !== 1) throw Error('Choose one shot for a PNG pair')
    return [{ base, cand, name: selected?.[0].name ?? basename(base, '.png') }]
  }
  const names = selected?.map(s => s.name) ?? [...new Set([...readdirSync(base), ...readdirSync(cand)]
    .filter(file => file.endsWith('.png')).map(file => basename(file, '.png')))].sort()
  if (!names.length) throw Error('No PNG pairs found')
  return names.map(name => ({ name, base: join(base, name + '.png'), cand: join(cand, name + '.png') }))
}

interface Limits { maxDeltaEP95?: number; minSsim?: number; maxDeltaE?: number }

function compare(files: ReturnType<typeof matches>, { maxDeltaEP95, minSsim, maxDeltaE }: Limits, sheet?: string) {
  const pairs: Pair[] = []
  const shots = files.map(({ base, cand, name }, index) => {
    const { width, height, rgba } = decodePng(readFileSync(base))
    const candidate = decodePng(readFileSync(cand))
    if (width !== candidate.width || height !== candidate.height) throw Error('Image sizes differ for ' + name)
    const preset = LOOK_DEV_SHOTS.find(s => s.name === name)?.threshold ?? defaults
    const threshold = { maxDeltaEP95: maxDeltaEP95 ?? preset.maxDeltaEP95, minSsim: minSsim ?? preset.minSsim, maxDeltaE }
    const { errMap, ...stats } = compareRgbaImages(rgba, candidate.rgba, width, height, { threshold: threshold.maxDeltaEP95 })
    const pass = stats.p95PerceptualErr <= threshold.maxDeltaEP95 && stats.ssim >= threshold.minSsim
      && (maxDeltaE === undefined || stats.maxPerceptualErr <= maxDeltaE)
    const crops = stats.maxPerceptualErr ? findWorstDiffRegions(errMap, width, height) : []
    if (stats.differingPixels && !crops.length) {
      // Alpha-only changes have zero Lab error. Locate them with the alpha difference.
      for (let i = 0; i < errMap.length; i++) errMap[i] = Math.abs(rgba[4 * i + 3] - candidate.rgba[4 * i + 3])
      crops.push(...findWorstDiffRegions(errMap, width, height))
    }
    if (sheet && (crops.length || (index === files.length - 1 && !pairs.length))) {
      // A completely identical comparison still produces one reference triptych.
      if (!crops.length) crops.push({ x: 0, y: 0, w: Math.min(256, width), h: Math.min(256, height) })
      pairs.push({ base: rgba, cand: candidate.rgba, width, height, crops, errMap })
    }
    return { name, width, height, pass, threshold, ...stats, maxDeltaE: stats.maxPerceptualErr, pctOverThreshold: stats.pctAboveThreshold, crops }
  })
  return { report: { pass: shots.every(s => s.pass), shots }, png: sheet ? buildContactSheet(pairs) : undefined }
}

const usage = `node engine/perf/look-dev.ts list [--shots <csv>] [--json]
  compare --base <dir-or-png> --cand <dir-or-png> [--shots <csv>] [--contact-sheet <out.png>]
          [--max-err N] [--max-delta-e N] [--min-ssim N] [--json] [--out <report.json>]
  capture --dist <dir> --out <shots-dir> [--overlay] [--shots <csv>] [--json]
Compare gates p95 Lab ΔE76 (--max-err, default 2.3) and mean 8x8 SSIM (default 0.99).
--max-delta-e also caps the worst pixel. PSNR is null in JSON for exact RGB.
Capture serves the built files. --overlay uses checkout code and Wasm over the built assets.
Exit 0 pass, 1 regression, 2 argument or I/O error.`

function prepare(path: string, directory = false) {
  if (existsSync(path) && !(directory ? statSync(path).isDirectory() : statSync(path).isFile())) {
    throw Error('Expected output ' + (directory ? 'directory' : 'file') + ': ' + path)
  }
  mkdirSync(directory ? path : dirname(path), { recursive: true })
  accessSync(existsSync(path) ? path : dirname(path), constants.W_OK)
}

async function main(args: string[]) {
  const string = { type: 'string' } as const
  const { positionals, values: opts } = parseArgs({ args, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, shots: string, dist: string, out: string,
    base: string, cand: string, overlay: { type: 'boolean' }, 'contact-sheet': string, 'max-err': string, 'max-delta-e': string, 'min-ssim': string,
  } })
  if (opts.help) return console.log(usage)
  const [mode] = positionals
  if (positionals.length !== 1 || !['compare', 'list', 'capture'].includes(mode)) throw Error(usage)
  for (const [key, value] of Object.entries(opts)) {
    if (typeof value === 'string' && !value.trim()) throw Error('Empty --' + key)
    if (['shots', 'json'].includes(key)) continue
    if (mode === 'list' || (mode === 'compare' ? ['dist', 'overlay'].includes(key) : !['dist', 'out', 'overlay'].includes(key))) throw Error('Unexpected --' + key)
  }
  const selected = opts.shots?.split(',').map(name => {
    const shot = LOOK_DEV_SHOTS.find(s => s.name === name.trim())
    if (!shot) throw Error('Unknown shot ' + name)
    return shot
  })
  const shots = selected ?? LOOK_DEV_SHOTS
  if (new Set(shots).size !== shots.length) throw Error('Duplicate shots')
  function emit(report: object, summary: string) {
    const payload = JSON.stringify(report, null, 2) + '\n'
    process.stdout.write(opts.json ? payload : summary + '\n')
    return payload
  }
  if (mode === 'list') {
    emit(shots, shots.map(s => `${s.name} ${s.size} hour=${s.hour} ${s.weather} headlights=${s.headlights} maxDeltaEP95=${s.threshold.maxDeltaEP95} minSsim=${s.threshold.minSsim}`).join('\n'))
    return
  }
  if (mode === 'capture') {
    if (!opts.dist || !opts.out || !existsSync(join(opts.dist, 'sf/current.json'))) throw Error('capture requires --dist <built SF directory> and --out <shots directory>')
    prepare(opts.out, true)
    console.log = console.error
    return capture(resolve(opts.dist), shots, opts.out, Boolean(opts.overlay), Boolean(opts.json))
  }
  if (!opts.base || !opts.cand) throw Error('compare requires --base and --cand')
  const maxDeltaEP95 = opts['max-err'] === undefined ? undefined : Number(opts['max-err'])
  const maxDeltaE = opts['max-delta-e'] === undefined ? undefined : Number(opts['max-delta-e'])
  if (maxDeltaE !== undefined && (!Number.isFinite(maxDeltaE) || maxDeltaE < 0)) throw Error('Expected --max-delta-e >= 0')
  const minSsim = opts['min-ssim'] === undefined ? undefined : Number(opts['min-ssim'])
  if (maxDeltaEP95 !== undefined && (!Number.isFinite(maxDeltaEP95) || maxDeltaEP95 < 0)) throw Error('Expected --max-err >= 0')
  if (minSsim !== undefined && !(minSsim >= 0 && minSsim <= 1)) throw Error('Expected --min-ssim in [0,1]')
  const sheet = opts['contact-sheet']
  if (opts.out && sheet && resolve(opts.out) === resolve(sheet)) throw Error('Choose separate report and sheet paths')
  const files = matches(opts.base, opts.cand, selected)
  for (const path of [opts.out, sheet]) if (path) {
    if (files.some(f => resolve(f.base) === resolve(path) || resolve(f.cand) === resolve(path))) throw Error('Output would overwrite input ' + path)
    prepare(path)
  }
  const { report, png } = compare(files, { maxDeltaEP95, minSsim, maxDeltaE }, sheet)
  const json = emit(report, report.shots.map(s => [
    s.pass ? 'PASS' : 'FAIL', s.name, `SSIM=${s.ssim.toFixed(6)}`, `minBlock=${s.minBlockSsim.toFixed(6)}`,
    `ΔE mean/p95=${s.meanPerceptualErr.toFixed(3)}/${s.p95PerceptualErr.toFixed(3)}`,
    `maxDeltaE=${s.maxDeltaE.toFixed(3)}`, `pctOverThreshold=${s.pctOverThreshold.toFixed(4)}%`,
    `pixels=${s.differingPixels}/${s.totalPixels}`, `maxChannel=${s.maxAbsChannel}`,
    `MAE=${s.maeRgb.toFixed(3)}`, `PSNR=${s.psnrDb.toFixed(2)} dB`,
  ].join(' ')).join('\n'))
  if (opts.out) writeFileSync(opts.out, json)
  if (sheet && png) writeFileSync(sheet, png)
  if (!report.pass) process.exitCode = 1
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)) }
  catch (error) { console.error('look-dev:', error instanceof Error ? error.message : error); process.exitCode = 2 }
}
