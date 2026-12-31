// The Valet's portraits of its mesh and sculpted cars (#938, #1260, #2161), photographed on the workbench podium: the
// three-quarter shot, once per Valet colour in the tint the car spawns with (hero-vehicle.ts `heroPaintFinish`: a Valet
// car's paint is a plain palette colour, carColors in summon.ts), cropped and written where the Valet page loads them
// (page/valet/<id>-<Colour>.webp, 600 x 273). Beside them, the same view's role frame (lamps, glass, paint) goes to
// test/fixtures/valet-roles/<id>.png, which test/valet-portraits.mjs reads the portraits against. Photographs 5-tier
// sculpted VLOD1 packages (`<id>_base.vlod` + `<id>_hi.glb` or release `sculpted` records), the only car meshes since the
// HSK1 packs were retired (#2239). Cars with no mesh keep their cell drawing (`sf/valet-portraits.ts`).
//
//   node engine/sf/valet-podium.ts [--assets <dir>] [--sculpted-dir <dir>] [--sculpted <dir|base.vlod>] [--missing] [--check] [id ...]
//
// Auto-starts a workbench daemon (and stops it when done) if none is running (`--no-auto-serve` disables). Requires
// ImageMagick (`magick`) or `ffmpeg` (the check does not).
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng } from './detail.ts'
import { lookAtCamera } from '../page/workbench-camera.ts'
import { palette } from '../page/palette.ts'
import { carColors } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'
import { resolveSculptedPackage, sculptedAssets } from './factory-car.ts'
import type { ShippedRecord } from './factory-car.ts'
import type { Vec3 } from './shapes.ts'

export interface MissingPortraitsOptions {
  models: readonly string[]
  /** Those of `models` that need a role fixture too. */
  mesh?: readonly string[]
  colors?: readonly string[]
  outDir?: string
  rolesOutDir?: string
}
export interface PortraitTargetOptions { assets?: string; sculptedDirs?: string[]; explicitSculpted?: string | null; explicitCore?: string | null }
/** The files of the car to photograph. */
export interface PortraitTarget { kind: 'sculpted'; basePath: string; hiPath: string; understructurePath?: string; corePath: string | null }
interface PhotographOptions { target: PortraitTarget; outDir: string; rolesOutDir: string; tmp: string; encoder: string }

export const DEFAULT_ASSETS_DIR = join(tmpdir(), 'vw-workbench')
export const PORTRAIT = Object.freeze([600, 273])
const here = fileURLToPath(new URL('.', import.meta.url))
const workbench = join(here, 'workbench.ts')
const valetDir = fileURLToPath(new URL('../page/valet/', import.meta.url))
const rolesDir = fileURLToPath(new URL('../test/fixtures/valet-roles/', import.meta.url))
const podiumView = ['--env', 'podium', '--scenario', 'pristine', '--preset', 'three-quarter']

/** The linear tint a Valet car in `colour` (a carColors name) spawns with: the palette's colour of its paint. */
export function valetTint(colour: string) {
  const rgb = palette(), i = carColors[colour as keyof typeof carColors]
  return [rgb[i * 4], rgb[i * 4 + 1], rgb[i * 4 + 2]]
}

/** Whether a role-frame pixel is drawn in a role's flat colour (paint, trim, glass, lamp), not the grey podium or a tyre. */
const roleColoured = (r: number, g: number, b: number) => Math.max(r, g, b) - Math.min(r, g, b) > 60

/**
 * The crop of a `width` x `height` frame the portrait is cut from: the car's box in the role frame, with room around
 * it, at the portrait's shape, inside the frame.
 */
export function portraitCrop(role: { width: number; height: number; data: Uint8Array }) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1
  for (let y = 0; y < role.height; y++) for (let x = 0; x < role.width; x++) {
    const i = (y * role.width + x) * 4
    if (!roleColoured(role.data[i], role.data[i + 1], role.data[i + 2])) continue
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
  }
  if (x1 < 0) throw new Error('no car in the role frame')
  const aspect = PORTRAIT[0] / PORTRAIT[1]
  let w = (x1 - x0 + 1) * 1.14, h = (y1 - y0 + 1) * 1.22
  if (w / h < aspect) w = h * aspect; else h = w / aspect
  w = Math.min(w, role.width); h = Math.min(h, role.height, w / aspect); w = h * aspect
  // A little more floor under the car than sky over it.
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2 + h * 0.03
  const x = Math.round(Math.max(0, Math.min(role.width - w, cx - w / 2)))
  const y = Math.round(Math.max(0, Math.min(role.height - h, cy - h / 2)))
  return { x, y, w: Math.round(w), h: Math.round(h) }
}

const hasCmd = (cmd: string, args: string[]) => {
  try { execFileSync(cmd, args, { stdio: 'ignore' }); return true } catch { return false }
}

const wb = (...args: string[]) => execFileSync(process.execPath, [workbench, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })

function encoderKind() {
  if (hasCmd('magick', ['-version'])) return 'magick'
  if (hasCmd('ffmpeg', ['-version'])) return 'ffmpeg'
  throw new Error('valet-podium.ts requires ImageMagick (`magick`) or `ffmpeg`')
}

function cut(encoder: string, png: string, crop: { x: number; y: number; w: number; h: number }, out: string, { nearest = false, quality = 84 }: { nearest?: boolean; quality?: number } = {}) {
  if (encoder === 'magick') {
    const extra = nearest ? ['-filter', 'point'] : out.endsWith('.webp') ? ['-quality', String(quality)] : []
    execFileSync('magick', [png, '-crop', `${crop.w}x${crop.h}+${crop.x}+${crop.y}`, '+repage', ...extra, '-resize', `${PORTRAIT[0]}x${PORTRAIT[1]}!`, out])
    return
  }
  const flags = nearest ? 'neighbor' : 'lanczos'
  const qArgs = out.endsWith('.webp') ? ['-quality', String(quality)] : []
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', png, '-vf', `crop=${crop.w}:${crop.h}:${crop.x}:${crop.y},scale=${PORTRAIT[0]}:${PORTRAIT[1]}:flags=${flags}`, ...qArgs, out])
}

/** Missing Valet portraits and role fixtures across `models` (and `mesh` models requiring role fixtures). */
export function findMissingValetPortraits({
  models,
  mesh = [],
  colors = Object.keys(carColors),
  outDir = valetDir,
  rolesOutDir = rolesDir,
}: MissingPortraitsOptions) {
  const meshSet = new Set(mesh)
  const missingMeshIds = new Set<string>()
  const missingCellIds = new Set<string>()
  const missingFiles: string[] = []
  for (const id of models) {
    let missingAny = false
    for (const colour of colors) {
      const p = join(outDir, `${id}-${colour}.webp`)
      if (!existsSync(p)) { missingAny = true; missingFiles.push(p) }
    }
    if (meshSet.has(id)) {
      const role = join(rolesOutDir, `${id}.png`)
      if (!existsSync(role)) { missingAny = true; missingFiles.push(role) }
    }
    if (missingAny) {
      if (meshSet.has(id)) missingMeshIds.add(id)
      else missingCellIds.add(id)
    }
  }
  return { missingMeshIds: [...missingMeshIds], missingCellIds: [...missingCellIds], missingFiles }
}

function findSideCore(packPath: string, id: string) {
  const dir = dirname(packPath)
  for (const cand of [join(dir, `${id}.json`), join(dir, 'car-core.json')]) {
    if (!existsSync(cand)) continue
    try {
      const parsed: { size?: unknown; motor?: unknown } | null = JSON.parse(readFileSync(cand, 'utf8'))
      if (Array.isArray(parsed?.size) && parsed?.motor) return cand
    } catch { /* ignore non-core json */ }
  }
  return null
}

/** Resolves the 5-tier sculpted VLOD1 package to photograph for `id`. */
export function resolvePortraitTarget(
  id: string,
  { assets = DEFAULT_ASSETS_DIR, sculptedDirs = [], explicitSculpted = null, explicitCore = null }: PortraitTargetOptions = {},
): PortraitTarget {
  if (explicitSculpted) {
    const abs = resolve(explicitSculpted)
    if (!existsSync(abs)) throw new Error(`no sculpted package at ${abs}`)
    if (statSync(abs).isDirectory()) {
      const pkg = resolveSculptedPackage(abs, id)
      if (!pkg) throw new Error(`no sculpted package (${id}_base.vlod + ${id}_hi.glb) in ${abs}`)
      return {
        kind: 'sculpted',
        basePath: pkg.basePath,
        hiPath: pkg.hiPath,
        ...(pkg.understructurePath ? { understructurePath: pkg.understructurePath } : {}),
        corePath: explicitCore ? resolve(explicitCore) : pkg.corePath,
      }
    }
    const dir = dirname(abs)
    const hiPath = [`${id}_hi.glb`, 'hi.glb'].map((f) => join(dir, f)).find((p) => existsSync(p))
    if (!hiPath) throw new Error(`missing ${id}_hi.glb beside ${abs}`)
    const understructurePath = [`${id}_understructure.glb`, 'understructure.glb'].map((f) => join(dir, f)).find((p) => existsSync(p))
    return {
      kind: 'sculpted',
      basePath: abs,
      hiPath,
      ...(understructurePath ? { understructurePath } : {}),
      corePath: explicitCore ? resolve(explicitCore) : findSideCore(abs, id),
    }
  }
  for (const dir of sculptedDirs) {
    const pkg = resolveSculptedPackage(dir, id)
    if (pkg) {
      return {
        kind: 'sculpted',
        basePath: pkg.basePath,
        hiPath: pkg.hiPath,
        ...(pkg.understructurePath ? { understructurePath: pkg.understructurePath } : {}),
        corePath: explicitCore ? resolve(explicitCore) : pkg.corePath,
      }
    }
  }
  const releaseRecord = join(resolve(assets), `${id}.json`)
  if (existsSync(releaseRecord)) {
    const parsed: ShippedRecord | null = JSON.parse(readFileSync(releaseRecord, 'utf8'))
    if (parsed?.sculpted) {
      // Null only for a record without `sculpted`.
      const sc = sculptedAssets(resolve(assets), id, parsed)!
      if (!existsSync(sc.base.file)) throw new Error(`Missing release sculpted base pack for ${id}: ${sc.base.url}`)
      if (!existsSync(sc.hi.file)) throw new Error(`Missing release sculpted hi GLB for ${id}: ${sc.hi.url}`)
      if (sc.understructure && !existsSync(sc.understructure.file)) {
        throw new Error(`Missing release sculpted understructure GLB for ${id}: ${sc.understructure.url}`)
      }
      return {
        kind: 'sculpted',
        basePath: sc.base.file,
        hiPath: sc.hi.file,
        ...(sc.understructure ? { understructurePath: sc.understructure.file } : {}),
        corePath: explicitCore ? resolve(explicitCore) : releaseRecord,
      }
    }
  }
  const looseSculpted = resolveSculptedPackage(resolve(assets), id)
  if (looseSculpted) {
    return {
      kind: 'sculpted',
      basePath: looseSculpted.basePath,
      hiPath: looseSculpted.hiPath,
      ...(looseSculpted.understructurePath ? { understructurePath: looseSculpted.understructurePath } : {}),
      corePath: explicitCore ? resolve(explicitCore) : looseSculpted.corePath,
    }
  }
  if (existsSync(releaseRecord)) throw new Error(`${releaseRecord} has no sculpted package (its HMS1/HSK1 meshes were retired, #2239)`)
  throw new Error(`no sculpted package for ${id} in ${assets}: pass --sculpted / --sculpted-dir`)
}

export function parseValetPodiumArgs(argv = process.argv.slice(2)) {
  const sculptedDirs: string[] = []
  let assets = DEFAULT_ASSETS_DIR, explicitSculpted: string | null = null, explicitCore: string | null = null
  let outDir = valetDir, rolesOutDir = rolesDir
  let missing = false, check = false, autoServe = true
  const ids: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--assets' && argv[i + 1]) assets = resolve(argv[++i])
    else if (a === '--sculpted-dir' && argv[i + 1]) sculptedDirs.push(resolve(argv[++i]))
    else if (a === '--sculpted' && argv[i + 1]) explicitSculpted = resolve(argv[++i])
    else if (a === '--core' && argv[i + 1]) explicitCore = resolve(argv[++i])
    else if (a === '--out' && argv[i + 1]) outDir = resolve(argv[++i])
    else if (a === '--roles-dir' && argv[i + 1]) rolesOutDir = resolve(argv[++i])
    else if (a === '--missing') missing = true
    else if (a === '--check') check = true
    else if (a === '--no-auto-serve') autoServe = false
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`)
    else ids.push(a)
  }
  return { assets, sculptedDirs, explicitSculpted, explicitCore, outDir, rolesOutDir, missing, check, autoServe, ids }
}

function daemonRunning() {
  try {
    execFileSync(process.execPath, [workbench, 'check', '--no-start'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function pidAlive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'EPERM' }
}

/** Serializes podium workbench captures across concurrent processes using atomic lock-dir + rename stale reclamation. */
async function withPodiumLock(scratch: string, fn: () => void, { timeoutMs = 180_000 } = {}) {
  mkdirSync(scratch, { recursive: true })
  const lockDir = join(scratch, 'valet-podium.lock.d')
  const ownerFile = join(lockDir, 'owner.pid')
  const deadline = Date.now() + timeoutMs
  let acquired = false
  while (!acquired) {
    try {
      mkdirSync(lockDir)
      try {
        writeFileSync(ownerFile, `${process.pid}\n`)
      } catch (e) {
        rmSync(lockDir, { recursive: true, force: true })
        throw e
      }
      acquired = true
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e
      const ownerRaw = (() => { try { return readFileSync(ownerFile, 'utf8').trim() } catch { return null } })()
      const ownerPid = ownerRaw ? Number(ownerRaw) : 0
      const lockAgeMs = (() => { try { return Date.now() - statSync(lockDir).mtimeMs } catch { return 0 } })()
      const deadOwner = ownerPid > 0 && !pidAlive(ownerPid)
      const emptyStale = (!ownerRaw || !Number.isInteger(ownerPid) || ownerPid <= 0) && lockAgeMs > 5_000
      if (deadOwner || emptyStale) {
        const reclaiming = join(scratch, `valet-podium.reclaim-${process.pid}-${Date.now()}`)
        try {
          renameSync(lockDir, reclaiming)
          rmSync(reclaiming, { recursive: true, force: true })
          continue
        } catch { /* another contender won reclamation or lock changed */ }
      }
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lockDir} (held by pid ${ownerPid || 'unknown'})`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  try {
    return await fn()
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

// A soft overhead key clears the scooter's rear wheel and lets the Marconi's
// headlamp and rolled arches read without a white light bar across them.
function lightStudio(id: string) {
  const light = (patch: Record<string, unknown>) => wb('light', JSON.stringify(patch))
  const saloon = id === 'saloon'
  light({ clearLights: true, floorGloss: 0, darkBackdrop: 1, envDim: saloon ? 0.55 : 0.9,
    sunElevationDeg: saloon ? -18 : -22, overcast: 0, fog: 0, rain: 0 })
  const tube = (id: string, a: number[], b: number[], intensity: number, radius = 0.53, color = [1, 1, 1]) => light({ addTube: {
    id, label: id, group: 'overhead', a, b, intensity, radius, enabled: true, color,
  } })
  const fill = (id: string, pos: number[], intensity: number) => light({ addPoint: {
    id, label: id, pos, intensity, range: saloon ? 75 : 45, enabled: true, color: [0.96, 0.98, 1],
  } })
  if (saloon) {
    tube('key', [-19, 31, 16], [24, 31, 16], 3.7, 1.3)
    tube('rim', [-24, 28, -12], [17, 28, -12], 3.1, 0.85, [0.8, 0.91, 1])
    tube('face', [28, 28, -12], [28, 28, 11], 2.7, 0.91, [1, 0.94, 0.90])
    fill('side', [0, 15, 42], 3.6)
    fill('high', [18, 26, -16], 3.8)
    fill('edge', [-31, 12, 16], 2.8)
    return
  }
  tube('key', [-12, 19, 14], [15, 19, 14], 3.5)
  tube('rim', [-10, 20, -16], [13, 20, -16], 3.8)
  tube('face', [15, 22, -8], [15, 22, 12], 4.2)
  fill('key-fill', [13, 12, 11], 1.9)
  fill('high-fill', [12, 16, -12], 2.1)
  fill('edge', [-11, 8, 10], 0.85)
}

// The standard light arches cross the overhead collectors. Light the poles
// from above, leaving a dark backdrop behind their tips.
function lightCollectors() {
  wb('light', JSON.stringify({ clearLights: true, darkBackdrop: 1, envDim: 0.6, floorGloss: 0 }))
  for (const [id, pos, intensity] of [
    ['front', [85, 32, 30], 3], ['side', [-10, 35, 55], 3], ['collector', [-62, 65, 12], 5],
  ]) wb('light', JSON.stringify({ addPoint: { id, pos, intensity, range: 100, color: [1, 1, 1] } }))
}

// Frame the full 6.30 m pole height, above the drivable body's centre.
function trolleyView([x, y, z]: Vec3) {
  const eye = lookAtCamera([x + 10, y + 5, z - 6], [110, 7, 117], 38)
  return ['--env', 'podium', '--scenario', 'pristine', '--at', [eye.x, eye.y, eye.z].join(','),
    '--look', [eye.yaw, eye.pitch].map(rad => rad * 180 / Math.PI).join(','), '--fov', String(eye.fov)]
}

function photograph(id: string, { target, outDir, rolesOutDir, tmp, encoder }: PhotographOptions) {
  const loaded = wb(
    'load',
    target.basePath,
    '--id',
    id,
    '--hi',
    target.hiPath,
    ...(target.understructurePath ? ['--understructure', target.understructurePath] : []),
    ...(target.corePath ? ['--core', target.corePath] : []),
  )
  // The shader's knobs as they ship, whatever a tuning session left on this daemon.
  wb('knobs', '--reset')
  // The role frame with the floor's reflection off, so only the car is drawn in role colours.
  wb('light', 'nfs-white', '--gloss', '0')
  const scooter = id === 'scooter'
  const saloon = id === 'saloon'
  if (scooter || saloon) lightStudio(id)
  const overhead = id === 'trolley' || id === 'streetcar'
  if (overhead) lightCollectors()
  // `load` prints what workbench.ts says of the car.
  const view = id === 'trolley' ? trolleyView((JSON.parse(loaded) as { asset: { origin: Vec3 } }).asset.origin) : podiumView
  const rolePng = join(tmp, `${id}-role.png`)
  wb('shot', rolePng, ...view, '--debug', 'role')
  const crop = portraitCrop(readPng(readFileSync(rolePng)))
  if (scooter) crop.y += Math.round(crop.h * 0.03)
  // A car's fixture and its portraits are written together, once every shot is taken: a failed shot leaves the old set.
  const done = [[join(tmp, `${id}.png`), join(rolesOutDir, `${id}.png`)]]
  cut(encoder, rolePng, crop, done[0][0], { nearest: true })
  // The night preset puts a white reflection over the Steiner's hood badge.
  // Keep the studio tubes in the pristine daytime shot and light the small projectors.
  const steiner = id === 'steiner'
  const lamps = steiner || overhead ? '2,0' : scooter ? '1.4,0' : saloon ? '0.5,0' : null
  const shotLighting = lamps ? ['--lamps', lamps] : ['--light', 'nfs-white', '--lamps', '1,0']
  try {
    if (saloon) wb('light', JSON.stringify({ floorGloss: 0.49 }))
    if (overhead) {
      wb('light', JSON.stringify({ floorGloss: 0.6 }))
      wb('knobs', JSON.stringify(id === 'trolley' ? { lampGlowGain: 3, exposure: 1.5, drlGain: 2 } : { exposure: 1.2 }))
    }
    if (steiner) {
      wb('knobs', JSON.stringify({ tubeIntensity: 1.25, lampGlowGain: 2 }))
      wb('light', JSON.stringify({ floorGloss: 0.6 }))
    }
    for (const colour of Object.keys(carColors)) {
      const png = join(tmp, `${id}-${colour}.png`), webp = join(tmp, `${id}-${colour}.webp`)
      wb('shot', png, ...view, ...shotLighting, '--paint', valetTint(colour).map((v) => v.toFixed(5)).join(','))
      cut(encoder, png, crop, webp, { quality: 84 })
      done.push([webp, join(outDir, `${id}-${colour}.webp`)])
    }
  } finally {
    if (steiner || overhead) wb('knobs', '--reset')
  }
  wb('shot', join(tmp, 'reset.png'), ...view, '--light', 'nfs-white', '--lamps', '0,0')
  mkdirSync(outDir, { recursive: true })
  mkdirSync(rolesOutDir, { recursive: true })
  for (const [from, to] of done) copyFileSync(from, to)
  console.log(`${id} (${target.kind}): ${Object.keys(carColors).length} portraits from crop ${JSON.stringify(crop)}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const opts = parseValetPodiumArgs(process.argv.slice(2))
  const requestedIds = opts.ids.length ? opts.ids : [...meshFleet]
  if (opts.explicitSculpted && requestedIds.length !== 1) {
    throw new Error('--sculpted applies to one vehicle id')
  }
  let ids = requestedIds
  if (opts.missing) {
    const missing = findMissingValetPortraits({ models: ids, mesh: ids, outDir: opts.outDir, rolesOutDir: opts.rolesOutDir })
    ids = missing.missingMeshIds
  }
  if (!ids.length) {
    console.log('valet-podium: all mesh car portraits and role fixtures are present')
  } else {
    const encoder = encoderKind()
    const targets = ids.map((id) => ({ id, target: resolvePortraitTarget(id, opts) }))
    const scratch = fileURLToPath(new URL('../../.voxelwright/', import.meta.url))
    await withPodiumLock(scratch, () => {
      const tmp = mkdtempSync(join(scratch, 'valet-podium-'))
      let startedDaemon = false
      try {
        if (!daemonRunning()) {
          if (!opts.autoServe) throw new Error('no running workbench daemon: run `node engine/sf/workbench.ts serve --detached` or drop --no-auto-serve')
          wb('serve', '--detached')
          startedDaemon = true
        }
        for (const { id, target } of targets) photograph(id, { target, outDir: opts.outDir, rolesOutDir: opts.rolesOutDir, tmp, encoder })
      } finally {
        if (startedDaemon) try { wb('stop') } catch { /* ignore stop errors */ }
        rmSync(tmp, { recursive: true, force: true })
      }
    })
  }
  if (opts.check) {
    const checkScript = fileURLToPath(new URL('../test/valet-portraits.mjs', import.meta.url))
    execFileSync(process.execPath, [checkScript, '--dir', opts.outDir, '--roles-dir', opts.rolesOutDir, '--ids', requestedIds.join(',')], { stdio: 'inherit' })
  }
}
