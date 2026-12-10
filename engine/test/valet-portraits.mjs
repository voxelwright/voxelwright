// A mesh car's Valet portrait shows its lamps and glass where the podium frame has them (#938). The portraits were once
// drawn from the car's 10 cm cells, which have no lamps and, on some cars, no side glass. Each car's role frame of the
// same podium view (test/fixtures/valet-roles/<id>.png, written by sf/valet-podium.mjs beside the portraits) says
// which pixels are paint, glass and lamp; this reads every portrait (page/valet/<id>-<Colour>.webp) against it:
//   - the car is where the frame has it: its paint pixels are painted (the colour's hue, or a neutral white or silver);
//   - its glass is not paint: in a coloured car, at most a quarter of the glass is the paint's hue, and in a white or
//     silver one the glass is darker than the paint;
//   - its lamps are not paint: in a coloured car, at most a quarter of the lamp pixels are the paint's hue. A white or
//     silver car's lamps are not judged: lit strips and dark housings against white paint read like the old drawings'
//     highlights and shadows, and no luma measure told the two sets apart.
// `--dir <folder>` reads the portraits in another folder (an old set, to see this fail on it). Requires ImageMagick.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng } from '../sf/detail.mjs'
import { carColors } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'

const [W, H] = [600, 273]
const at = process.argv.indexOf('--dir')
const dir = at >= 0 ? process.argv[at + 1] : fileURLToPath(new URL('../page/valet/', import.meta.url))
const rolesDir = fileURLToPath(new URL('./fixtures/valet-roles/', import.meta.url))

/** The role a role-frame pixel is drawn in (sf/valet-podium.mjs), by its flat colour; null for the podium or a tyre. */
export function roleOf(r, g, b) {
  if (Math.max(r, g, b) - Math.min(r, g, b) <= 60) return null
  if (r < 120 && g > 140 && b > 140) return 'glass'
  if (r > 170 && g > 130 && b < 120) return 'lamp'
  if (r > 170 && g < 140 && b < 150) return 'paint'
  return 'trim'
}

/** Each role's pixel indices, inside the role (a pixel whose four neighbours are of it too): a portrait's edges blend. */
export function roleMasks(img) {
  const role = new Array(img.width * img.height)
  for (let i = 0; i < role.length; i++) role[i] = roleOf(img.data[i * 4], img.data[i * 4 + 1], img.data[i * 4 + 2])
  const masks = { paint: [], glass: [], lamp: [] }
  for (let y = 1; y < img.height - 1; y++) for (let x = 1; x < img.width - 1; x++) {
    const i = y * img.width + x, r = role[i]
    if (!masks[r] || role[i - 1] !== r || role[i + 1] !== r || role[i - img.width] !== r || role[i + img.width] !== r) continue
    masks[r].push(i)
  }
  return masks
}

function decode(path) {
  // The page shows it at this size: a portrait of another size is a fault, not something to scale.
  const size = execFileSync('magick', ['identify', '-format', '%w %h', path], { encoding: 'utf8' }).trim()
  assert.equal(size, `${W} ${H}`, `${path} is ${size}, not ${W} x ${H}`)
  return { width: W, height: H, rgb: execFileSync('magick', [path, '-depth', '8', 'rgb:-'], { maxBuffer: 1 << 24 }) }
}
const HUE = { Red: 0, Green: 1, Blue: 2 }
const luma = (p, i) => 0.2126 * p[i * 3] + 0.7152 * p[i * 3 + 1] + 0.0722 * p[i * 3 + 2]
const median = (v) => v.sort((a, b) => a - b)[v.length >> 1]

/**
 * What is wrong with portrait `img` of a car in `colour` against its role masks (`faults`, empty when none), and the
 * shares and lumas it was judged by (`measured`).
 */
export function portraitFaults(img, colour, masks) {
  const p = img.rgb, faults = [], measured = {}
  const share = (list, test) => list.filter(test).length / list.length
  const pct = (v) => `${Math.round(v * 100)}%`
  if (colour in HUE) {
    const c = HUE[colour]
    // The paint's channel well over the others, and for red well over green: an amber indicator is no red paint.
    const hued = (i) => {
      const own = p[i * 3 + c], other = Math.max(...[0, 1, 2].filter((k) => k !== c).map((k) => p[i * 3 + k]))
      return own - other > 40 && (c !== 0 || p[i * 3 + 1] < 0.45 * own)
    }
    const paint = share(masks.paint, hued), glass = share(masks.glass, hued), lamp = share(masks.lamp, hued)
    Object.assign(measured, { paint, glass, lamp })
    if (paint < 0.6) faults.push(`car not where the podium frame has it: ${pct(paint)} of its paint pixels are ${colour}`)
    if (glass > 0.25) faults.push(`glass painted: ${pct(glass)} of its glass pixels are ${colour}`)
    if (lamp > 0.25) faults.push(`lamps painted: ${pct(lamp)} of its lamp pixels are ${colour}`)
  } else {
    const neutral = (i) => Math.max(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) - Math.min(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) < 30
    const paint = share(masks.paint, neutral)
    measured.paint = paint
    if (paint < 0.6) faults.push(`car not where the podium frame has it: ${pct(paint)} of its paint pixels are ${colour}`)
    const paintLuma = median(masks.paint.map((i) => luma(p, i))), glassLuma = median(masks.glass.map((i) => luma(p, i)))
    Object.assign(measured, { paintLuma, glassLuma })
    if (glassLuma > paintLuma - 20) faults.push(`glass as light as the paint: luma ${Math.round(glassLuma)} against ${Math.round(paintLuma)}`)
  }
  return { faults, measured }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const failed = []
  for (const id of meshFleet) {
    const role = readPng(readFileSync(join(rolesDir, `${id}.png`)))
    assert.deepEqual([role.width, role.height], [W, H], `${id}: role frame is ${role.width} x ${role.height}`)
    const masks = roleMasks(role)
    // A frame with no lamps or glass would pass every portrait: the podium shows both on every car of the fleet.
    assert.ok(masks.paint.length > 5000 && masks.glass.length > 300 && masks.lamp.length > 40,
      `${id}: role frame has ${masks.paint.length} paint, ${masks.glass.length} glass, ${masks.lamp.length} lamp pixels`)
    const seen = []
    for (const colour of Object.keys(carColors)) {
      const file = `${id}-${colour}.webp`
      const { faults, measured } = portraitFaults(decode(join(dir, file)), colour, masks)
      if (faults.length) failed.push(`${file}: ${faults.join('; ')}`)
      seen.push(`${colour} ${Object.entries(measured).map(([k, v]) => `${k} ${v < 1 ? v.toFixed(2) : Math.round(v)}`).join(' ')}`)
    }
    console.log(`${id}: ${seen.join(' | ')}`)
  }
  if (failed.length) {
    console.error(failed.join('\n'))
    throw new Error(`${failed.length} of ${meshFleet.length * Object.keys(carColors).length} mesh-car portraits do not show their lamps and glass`)
  }
  console.log(`valet portraits: ${meshFleet.length} mesh cars x ${Object.keys(carColors).length} colours show their lamps and glass where the podium frame has them`)
}
