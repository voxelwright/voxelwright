// The Valet's portraits of its mesh cars (#938), photographed on the workbench podium: the three-quarter shot, once
// per Valet colour in the tint the car spawns with (hero-vehicle.ts `heroPaintFinish`: a Valet car's paint is a plain
// palette colour, carColors in summon.ts), cropped and written where the Valet page loads them
// (page/valet/<id>-<Colour>.webp, 600 x 273). Beside them, the same view's role frame (lamps, glass, paint) goes to
// test/fixtures/valet-roles/<id>.png, which test/valet-portraits.mjs reads the portraits against. Cars with no mesh
// keep their drawing from the cells (sf/valet-portraits.mjs).
//
//   node engine/sf/workbench.mjs serve --detached        # a podium (a GPU turn)
//   node engine/sf/valet-podium.mjs [--assets <dir>] [patrol suv ...]
//
// `--assets` is where the baked cars are (<id>.json and its sidecars; `workbench.mjs bake <glb> --id <id> --offline
// --out-dir <dir>` makes one from HERO_VEHICLES[id].glb). Requires ImageMagick (the check does not).
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng } from './detail.mjs'
import { DEFAULT_ASSETS_DIR } from './workbench.mjs'
import { palette } from '../page/palette.ts'
import { carColors } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'

export const PORTRAIT = Object.freeze([600, 273])
const here = fileURLToPath(new URL('.', import.meta.url))
const workbench = join(here, 'workbench.mjs')
const valetDir = fileURLToPath(new URL('../page/valet/', import.meta.url))
const rolesDir = fileURLToPath(new URL('../test/fixtures/valet-roles/', import.meta.url))
const view = ['--env', 'podium', '--scenario', 'pristine', '--preset', 'three-quarter', '--variant', 'white']

/** The linear tint a Valet car in `colour` (a carColors name) spawns with: the palette's colour of its paint. */
export function valetTint(colour) {
  const rgb = palette(), i = carColors[colour]
  return [rgb[i * 4], rgb[i * 4 + 1], rgb[i * 4 + 2]]
}

/** Whether a role-frame pixel is drawn in a role's flat colour (paint, trim, glass, lamp), not the grey podium or a tyre. */
const roleColoured = (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b) > 60

/**
 * The crop of a `width` x `height` frame the portrait is cut from: the car's box in the role frame, with room around
 * it, at the portrait's shape, inside the frame.
 */
export function portraitCrop(role) {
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

const wb = (...args) => execFileSync(process.execPath, [workbench, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
const cut = (png, crop, out, extra) => execFileSync('magick', [png, '-crop', `${crop.w}x${crop.h}+${crop.x}+${crop.y}`, '+repage', ...extra, '-resize', `${PORTRAIT[0]}x${PORTRAIT[1]}!`, out])

function photograph(id, assets, tmp) {
  const asset = join(assets, `${id}.json`)
  if (!existsSync(asset)) throw new Error(`no baked ${id} at ${asset}: bake it (workbench.mjs bake <glb> --id ${id} --offline --out-dir ${assets})`)
  if (!JSON.parse(readFileSync(asset, 'utf8')).heroMesh) throw new Error(`${asset} has no mesh`)
  wb('load', asset, '--id', id, '--variant', 'white')
  // The shader's knobs as they ship, whatever a tuning session left on this daemon.
  wb('knobs', '--reset')
  // The role frame with the floor's reflection off, so only the car is drawn in role colours.
  wb('light', 'nfs-white', '--gloss', '0')
  const rolePng = join(tmp, `${id}-role.png`)
  wb('shot', rolePng, ...view, '--debug', 'role')
  const crop = portraitCrop(readPng(readFileSync(rolePng)))
  // A car's fixture and its portraits are written together, once every shot is taken: a failed shot leaves the old set.
  const done = [[join(tmp, `${id}.png`), join(rolesDir, `${id}.png`)]]
  cut(rolePng, crop, done[0][0], ['-filter', 'point'])
  for (const colour of Object.keys(carColors)) {
    const png = join(tmp, `${id}-${colour}.png`), webp = join(tmp, `${id}-${colour}.webp`)
    wb('shot', png, ...view, '--light', 'nfs-white', '--paint', valetTint(colour).map((v) => v.toFixed(5)).join(','))
    cut(png, crop, webp, ['-quality', '84'])
    done.push([webp, join(valetDir, `${id}-${colour}.webp`)])
  }
  wb('shot', join(tmp, 'reset.png'), ...view, '--light', 'nfs-white')
  mkdirSync(rolesDir, { recursive: true })
  for (const [from, to] of done) copyFileSync(from, to)
  console.log(`${id}: ${Object.keys(carColors).length} portraits from crop ${JSON.stringify(crop)}`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--assets')
  const assets = at >= 0 ? args.splice(at, 2)[1] : DEFAULT_ASSETS_DIR
  const ids = args.length ? args : [...meshFleet]
  for (const id of ids) if (!meshFleet.includes(id)) throw new Error(`${id} is no mesh car of the Valet (valet-models.ts meshFleet); sf/valet-portraits.mjs draws it`)
  // A folder of this run's own: two runs at once never remove each other's frames.
  const scratch = fileURLToPath(new URL('../../.voxelwright/', import.meta.url))
  mkdirSync(scratch, { recursive: true })
  const tmp = mkdtempSync(join(scratch, 'valet-podium-'))
  try { for (const id of ids) photograph(id, assets, tmp) } finally { rmSync(tmp, { recursive: true, force: true }) }
}
