// A mesh car's Valet portrait shows its lamps and glass where the podium frame has them (#938). The portraits were once
// drawn from the car's 10 cm cells, which have no lamps and, on some cars, no side glass. Each car's role frame of the
// same podium view (test/fixtures/valet-roles/<id>.png, written by sf/valet-podium.mjs beside the portraits) says
// which pixels are paint, glass and lamp; this reads every portrait (page/valet/<id>-<Colour>.webp) against it:
//   - the car is where the frame has it: its paint pixels are painted (the colour's hue, or a neutral white or silver);
//   - the transit vehicles have no paint slots and keep their two-tone liveries in every colour;
//   - its glass is not paint: in a coloured car, at most a quarter of the glass is the paint's hue, and in a white or
//     silver one the glass is darker than the paint;
//   - its lamps are not paint: in a coloured car, at most a quarter of the lamp pixels are the paint's hue. A white or
//     silver car's lamps are not judged for paint: lit strips and dark housings against white paint read like the old
//     drawings' highlights and shadows, and no luma measure told the two sets apart;
//   - its lamps are lit: in every colour, at least 4% of the lamp pixels are bright (the fewest of the fleet's, the
//     Adler's, are 9%; housings may stay dark).
// Every other Valet portrait (the cars drawn from cells) must be there at the page's size.
// `--dir <folder>` reads the portraits in another folder (an old set, to see this fail on it). The portraits are decoded
// as the Valet page decodes them, by Chromium (the checks' own, no GPU), so the check needs no image tools of its own.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng } from '../sf/detail.mjs'
import { carColors, carModels } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'
import { CHROME, launchChrome } from './kit.mjs'

const [W, H] = [600, 273]
const at = process.argv.indexOf('--dir')
const dir = at >= 0 ? process.argv[at + 1] : fileURLToPath(new URL('../page/valet/', import.meta.url))
const rolesAt = process.argv.indexOf('--roles-dir')
const rolesDir = rolesAt >= 0 ? process.argv[rolesAt + 1] : fileURLToPath(new URL('./fixtures/valet-roles/', import.meta.url))
const idsAt = process.argv.indexOf('--ids')
let targetIds = [...meshFleet]
const checkCellModels = idsAt < 0
if (idsAt >= 0) {
  const rawIds = process.argv[idsAt + 1]
  if (!rawIds || rawIds.startsWith('--')) throw new Error('--ids requires a comma-separated list of model ids')
  targetIds = rawIds.split(',').map((s) => s.trim()).filter(Boolean)
  if (!targetIds.length) throw new Error('--ids requires at least one non-empty model id')
}

/** The role a role-frame pixel is drawn in (sf/valet-podium.mjs), by its flat colour; null for the podium or a tyre. */
export function roleOf(r, g, b) {
  if (Math.max(r, g, b) - Math.min(r, g, b) <= 60) return null
  if (r < 120 && g > 140 && b > 140) return 'glass'
  // The podium's exposure can lift the green and blue channels of a red
  // paint ID above mid-grey. Distinguish red from yellow by channel separation.
  if (r > 170 && g > 130 && g - b > 60) return 'lamp'
  if (r > 170 && r - Math.max(g, b) > 60) return 'paint'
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

/** A WebP's size and RGB bytes, decoded in `page` (a Chromium page). */
async function decode(page, path) {
  const { width, height, rgb } = await page.evaluate(async ([b64, W, H]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
    // The size is checked before any canvas is made: a wrong one is reported, not drawn.
    if (bitmap.width !== W || bitmap.height !== H) return { width: bitmap.width, height: bitmap.height, rgb: '' }
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    const rgba = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data, out = new Uint8Array(bitmap.width * bitmap.height * 3)
    for (let i = 0, o = 0; i < rgba.length; i += 4) { out[o++] = rgba[i]; out[o++] = rgba[i + 1]; out[o++] = rgba[i + 2] }
    let text = ''
    for (let i = 0; i < out.length; i += 0x8000) text += String.fromCharCode(...out.subarray(i, i + 0x8000))
    return { width: bitmap.width, height: bitmap.height, rgb: btoa(text) }
  }, [readFileSync(path).toString('base64'), W, H])
  // The page shows it at this size: a portrait of another size is a fault, not something to scale.
  assert.deepEqual([width, height], [W, H], `${path} is ${width} x ${height}, not ${W} x ${H}`)
  return { width, height, rgb: Buffer.from(rgb, 'base64') }
}
const HUE = { Red: 0, Green: 1, Blue: 2 }
const luma = (p, i) => 0.2126 * p[i * 3] + 0.7152 * p[i * 3 + 1] + 0.0722 * p[i * 3 + 2]
// The scooter has working lamps and no glass. The kart lacks both.
const LACKS = { kart: ['glass', 'lamp'], scooter: ['glass'] }
// Lamps that are there and do not glow in the model as it was made (#1861): nothing else may join them unseen.
const UNLIT = ['furia']
const FIXED_LIVERY = ['bus', 'trolley', 'cable-car', 'streetcar']
const ENOUGH = { paint: 5000, glass: 300, lamp: 40 }
// Only the narrow frame, guards and deck take paint. The delivery bag stays red.
const SCOOTER_ENOUGH = { ...ENOUGH, paint: 1250 }

const median = (v) => v.sort((a, b) => a - b)[v.length >> 1]

function coverage(rgb, x, y, w, h, matches) {
  let hits = 0
  for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
    const i = 3 * (row * W + col)
    if (matches(rgb[i], rgb[i + 1], rgb[i + 2])) hits++
  }
  return hits / (w * h)
}

// Sample the colour bands on the side of each vehicle in the fixed podium view.
function checkLivery(id, rgb, masks, faults, measured) {
  const red = (r, g, b) => r > 40 && r > 1.7 * Math.max(g, b)
  if (id === 'bus' || id === 'trolley') {
    const silver = (r, g, b) => Math.min(r, g, b) > 50 && Math.max(r, g, b) - Math.min(r, g, b) < 25
    measured.ribbon = id === 'bus' ? coverage(rgb, 139, 135, 52, 23, red) : coverage(rgb, 198, 174, 38, 19, red)
    measured.silver = id === 'bus' ? coverage(rgb, 140, 121, 42, 12, silver) : coverage(rgb, 295, 180, 25, 13, silver)
    if (measured.ribbon < 0.2 || measured.silver < 0.8) faults.push('missing red ribbon or silver body')
    if (id === 'trolley') {
      // Both pickup heads must be visible with at least ten pixels of sky above them.
      const visible = (r, g, b) => Math.max(r, g, b) > 40
      if (coverage(rgb, 107, 12, 20, 17, visible) < 0.05 || coverage(rgb, 128, 12, 15, 17, visible) < 0.05 ||
          coverage(rgb, 95, 0, 69, 10, visible) > 0) faults.push('missing or clipped trolley poles')
    }
  } else {
    const cream = (r, g, b) => r > g && g > b && b > 75 && r - b > 15
    measured.maroon = coverage(rgb, 170, 147, 74, 14, red)
    measured.cream = id === 'streetcar' ? coverage(rgb, 170, 55, 45, 8, cream) : coverage(rgb, 177, 86, 22, 6, cream)
    if (measured.maroon < 0.75 || measured.cream < 0.7) faults.push('missing maroon panel or cream band')
  }
  if (masks.paint.length) faults.push('fixed livery has repaintable pixels')
  measured.glassLuma = median(masks.glass.map(i => luma(rgb, i)))
  if (measured.glassLuma > 80) faults.push('transit windows washed out')
}

// In the fixed three-quarter crop, a studio light across the rear guard obscures the wheel.
// Sample the area directly above the guard and the centre of the insulated bag in every colour.
function scooterFaults({ rgb }) {
  const faults = []
  let red = 0, glare = 0
  for (let y = 0; y < 16; y++) for (let x = 0; x < 24; x++) {
    const i = ((96 + y) * W + 340 + x) * 3
    if (rgb[i] > 80 && rgb[i] > 1.8 * Math.max(rgb[i + 1], rgb[i + 2])) red++
    if (luma(rgb, (162 + y) * W + 216 + x) > 240) glare++
  }
  if (red < 0.7 * 24 * 16) faults.push('delivery bag lost its red finish')
  if (glare > 0.25 * 24 * 16) faults.push('studio glare washes out the rear guard')
  return faults
}

/**
 * What is wrong with portrait `img` of a car in `colour` against its role masks (`faults`, empty when none), and the
 * shares and lumas it was judged by (`measured`).
 */
export function portraitFaults(img, colour, masks, { id, unlit = false } = {}) {
  const p = img.rgb, faults = [], measured = {}
  const share = (list, test) => list.filter(test).length / list.length
  const pct = (v) => `${Math.round(v * 100)}%`
  if (id === 'steiner') {
    // Sample the centre of the crest. The paint beside it can itself be white.
    measured.badgeInk = coverage(p, 480, 116, 12, 9, (r, g, b) => Math.max(r, g, b) < 150)
    if (measured.badgeInk < 0.1) faults.push('studio glare washes out the hood badge')
  }
  if (FIXED_LIVERY.includes(id)) {
    checkLivery(id, p, masks, faults, measured)
  } else if (colour in HUE) {
    const c = HUE[colour]
    // The paint's channel well over the others, and for red well over green: an amber indicator is no red paint.
    const hued = (i) => {
      const own = p[i * 3 + c], other = Math.max(...[0, 1, 2].filter((k) => k !== c).map((k) => p[i * 3 + k]))
      return own - other > 40 && (c !== 0 || p[i * 3 + 1] < 0.45 * own)
    }
    // A two-tone livery's lower half is dark in any colour, so its paint is told by hue and not by how far it stands out.
    const painted = (i) => hued(i) || (p[i * 3 + c] > 20 && p[i * 3 + c] > 1.8 * Math.max(...[0, 1, 2].filter((k) => k !== c).map((k) => p[i * 3 + k])))
    const paint = share(masks.paint, painted), glass = masks.glass.length ? share(masks.glass, hued) : 0, lamp = masks.lamp.length ? share(masks.lamp, hued) : 0
    Object.assign(measured, { paint, glass, lamp })
    if (paint < 0.6) faults.push(`car not where the podium frame has it: ${pct(paint)} of its paint pixels are ${colour}`)
    if (glass > 0.25) faults.push(`glass painted: ${pct(glass)} of its glass pixels are ${colour}`)
    if (lamp > 0.25) faults.push(`lamps painted: ${pct(lamp)} of its lamp pixels are ${colour}`)
  } else {
    const neutral = (i) => Math.max(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) - Math.min(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) < 30
    const paint = share(masks.paint, neutral)
    measured.paint = paint
    if (paint < 0.6) faults.push(`car not where the podium frame has it: ${pct(paint)} of its paint pixels are ${colour}`)
    const paintLuma = median(masks.paint.map((i) => luma(p, i)))
    measured.paintLuma = paintLuma
    if (masks.glass.length) {
      const glassLuma = measured.glassLuma = median(masks.glass.map((i) => luma(p, i)))
      if (glassLuma > paintLuma - 20) faults.push(`glass as light as the paint: luma ${Math.round(glassLuma)} against ${Math.round(paintLuma)}`)
    }
  }
  if (!masks.lamp.length) return { faults, measured }
  const lit = share(masks.lamp, (i) => Math.max(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]) > 200)
  measured.lit = lit
  if (lit < 0.04 && !unlit) faults.push(`lamps dark: ${pct(lit)} of its lamp pixels are lit`)
  // The Marconi has slim running lights above discrete projectors. Lighting
  // the entire clear lens loses their shape in all five portraits.
  if (id === 'saloon' && lit > 0.55) faults.push(`Marconi lamp cover washed out (${pct(lit)} lit)`)
  return { faults, measured }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const failed = []
  const browser = await launchChrome({ ...CHROME, args: ['--disable-gpu'] })
  try {
    const page = await browser.newPage()
    for (const id of targetIds) {
      const role = readPng(readFileSync(join(rolesDir, `${id}.png`)))
      assert.deepEqual([role.width, role.height], [W, H], `${id}: role frame is ${role.width} x ${role.height}`)
      const masks = roleMasks(role)
      // A frame with no lamps or glass would pass every portrait, so only a vehicle named in LACKS may have none.
      const enough = id === 'scooter' ? SCOOTER_ENOUGH : ENOUGH
      for (const [part, minimum] of Object.entries(enough)) {
        if (part === 'paint' && FIXED_LIVERY.includes(id)) continue
        if (LACKS[id]?.includes(part)) masks[part] = []
        else if (masks[part].length <= minimum) failed.push(`${id}: role frame has only ${masks[part].length} ${part} pixels`)
      }
      const seen = []
      for (const colour of Object.keys(carColors)) {
        const file = `${id}-${colour}.webp`
        const img = await decode(page, join(dir, file))
        const { faults, measured } = portraitFaults(img, colour, masks, { id, unlit: UNLIT.includes(id) })
        if (id === 'scooter') faults.push(...scooterFaults(img))
        if (faults.length) failed.push(`${file}: ${faults.join('; ')}`)
        seen.push(`${colour} ${Object.entries(measured).map(([k, v]) => `${k} ${v < 1 ? v.toFixed(2) : Math.round(v)}`).join(' ')}`)
      }
      console.log(`${id}: ${seen.join(' | ')}`)
    }
    // The cars drawn from cells have no role frame: their portraits must be there, at the size the page shows.
    if (checkCellModels) {
      for (const id of Object.keys(carModels).filter((m) => !meshFleet.includes(m))) {
        for (const colour of Object.keys(carColors)) await decode(page, join(dir, `${id}-${colour}.webp`))
      }
    }
  } finally { await browser.close() }
  if (failed.length) {
    console.error(failed.join('\n'))
    throw new Error(`${failed.length} of ${targetIds.length * Object.keys(carColors).length} mesh-car portraits do not show their lamps and glass`)
  }
  console.log(`valet portraits: ${targetIds.length} mesh cars x ${Object.keys(carColors).length} colours show their lamps and glass where the podium frame has them`)
}
