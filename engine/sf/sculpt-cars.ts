// A kept car's outside look, cleaned (#39): the bench's cars of 2.5 cm (the Marconi 3, the Richter K3, the blue saloon) came
// out with their thin roofs and pillars open to rays, cells floating loose beside them, and single cells standing proud
// of a hood or a roof like the nubs of a 3D print. `cleanShell` takes those off before sf/cars.ts makes the look
// coarser (page/voxel-shell.ts `coarser`, which keeps the shell) and packs it, in four passes over a copy:
//
//   specks   a cell touching nothing, or one other only at an edge or a corner, or a single other face to face and
//            nothing else round it (two in its 26); unless it is the tip of a stalk (an aerial, a mirror's arm, a
//            trolleybus's pole, which is a diagonal run of cells);
//   holes    a cell of outside air (a flood from the box's edge, by faces) between two opposite pairs of filled faces:
//            a hole in a sheet, filled with the kind most of those faces are (paint and glass before trim, a lamp only
//            among lamps); never in the three rows at the ground, where the tyres stand;
//   leaks    a cell of air shut inside (no flood by faces reaches it) that touches outside air across an edge or a
//            corner: a sloped sheet one cell thick whose steps meet only at their edges, which a ray passes between.
//            The saloon's roof and pillars had 281 of them and the SUV's 322. Filled from inside, so the outside
//            does not change, with the kind most of its filled faces are;
//   pimples  a cell of paint above the lowest quarter that touches a single other face to face and no more round it
//            than a flat panel gives (nine in its 26), unless the cell across the car's middle is filled too: a car's own details come in
//            pairs, a fault does not.
//
// Whole numbers and fixed orders throughout, so a look cleans the same on every machine. Kinds are laid
// `kinds[x + w * (z + d * y)]` (x along, z across, y up), as the looks are.

import { mostAround, outsideAir, sealLeaks } from '../page/voxel-shell.ts'
import type { LookPart } from '../make/alive.ts'
import type { Vec3 } from '../rules/records.ts'
import { standingOut } from './standing-out.ts'
export { standingOut }

const material = (k: number) => k & 15
const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]

/**
 * How dark a kind's colour is, as a step of grey (0 white to 14 black): a grey is its own step, and a tone of a hue
 * the grey it is as light as. What a repaint keeps (sf/cars.ts `repaint`) and what a speck is told apart by.
 */
export const lightOf = (k: number) => {
  const c = (k >> 8) & 255
  if (c >= 1 && c <= 15) return c - 1
  if (c < 16) return 7
  return [1, 3, 5, 7, 8, 10, 12, 4, 7, 10][(c - 16) % 10]
}

const STEEL = 12, PLASTER = 9, ROOFING_ = 14
const colourOf = (k: number) => (k >> 8) & 255
/** The hue of a colour of the palette (0 to 23 round the wheel), or -1 for a grey. */
const hueOf = (c: number) => (c >= 16 ? Math.floor((c - 16) / 10) : -1)
/** How far apart two hues are round the wheel of 24. */
export const hueApart = (a: number, b: number) => { const d = Math.abs(a - b) % 24; return Math.min(d, 24 - d) }
/**
 * Which kinds of a look are its paint: steel of the colour most of its steel is, a range of greys or one hue. A hue's
 * paint is that hue and the two beside it round the wheel, in steel, plaster or roofing: the kept saloon's red is hue 0
 * in its sun and hue 23 in its shade (steel 250 to 252), and its sills and bumpers are red plaster and roofing. Only
 * hue 0 in steel was repainted, so a silver or white saloon kept streaks of red (#450).
 */
export function paintOf(kinds: Uint16Array<ArrayBuffer>) {
  const n = new Map<number, number>()
  const hueCount = new Map<number, number>()
  let steelTotal = 0
  for (const k of kinds) {
    if (!k || material(k) !== STEEL) continue
    steelTotal++
    n.set(k, (n.get(k) ?? 0) + 1)
    const h = hueOf(colourOf(k))
    if (h >= 0) hueCount.set(h, (hueCount.get(h) ?? 0) + 1)
  }
  if (!steelTotal) return () => false
  // If a chromatic hue (plus its two neighbours) accounts for >= 10% of steel, treat it as the body's paint even when
  // dark-grey interior/underbody steel outnumbers the painted shell (e.g. the blue saloon `hatch`, 12.2% blue steel).
  let bestHue = -1, bestHueSum = 0
  for (const [h] of hueCount) {
    let sum = 0
    for (const [h2, cnt] of hueCount) if (hueApart(h2, h) <= 1) sum += cnt
    if (sum > bestHueSum) { bestHueSum = sum; bestHue = h }
  }
  if (bestHue >= 0 && bestHueSum >= steelTotal * 0.1) {
    const hue = bestHue
    return (k: number) => [STEEL, PLASTER, ROOFING_].includes(material(k)) && colourOf(k) >= 16 && hueApart(hueOf(colourOf(k)), hue) <= 1
  }
  const top = [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  if (top === undefined) return () => false
  const c = colourOf(top)
  // A grey-bodied vehicle (e.g. Richter K3) is grey body steel (col 1..14) and muted slate-grey sky-reflection steel
  // tones (tone 7..9, saturation <= 0.30); only black steel (col 15) is not its paint. The SUV's photographed dark grey
  // puts its shaded doors, fenders and bumpers at col 14, the same as its underbody: left out, they stayed black
  // blotches on a white SUV. Its black trim (grille slats, intakes, arch liners) is roofing and plaster.
  if (c >= 1 && c <= 15) return (k: number) => {
    if (material(k) !== STEEL) return false
    const col = colourOf(k)
    if (col >= 1 && col <= 14) return true
    return col >= 16 && (col - 16) % 10 >= 7
  }
  const hue = hueOf(c)
  return (k: number) => [STEEL, PLASTER, ROOFING_].includes(material(k)) && colourOf(k) >= 16 && hueApart(hueOf(colourOf(k)), hue) <= 1
}

/**
 * Cleans a look's kinds, in a copy: `{ kinds, specks, holes, leaks, pimples }`. `paint(k)` says which kinds are its
 * paint (sf/cars.ts `paintOf`); without it, steel is.
 */
export function cleanShell(kinds: Iterable<number>, size: Vec3, paint = (k: number) => material(k) === 12) {
  const [w, h, d] = size, out = Uint16Array.from(kinds)
  const at = (x: number, y: number, z: number) => (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d ? 0 : out[x + w * (z + d * y)])
  const faces = (x: number, y: number, z: number) => { let n = 0; for (const [a, b, c] of FACES) if (at(x + a, y + b, z + c)) n++; return n }
  const round = (x: number, y: number, z: number) => { let n = 0; for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) if ((a || b || c) && at(x + a, y + b, z + c)) n++; return n }
  const most = (x: number, y: number, z: number) => mostAround(out, size, x + w * (z + d * y), paint)

  // ── Specks ──
  const gone: number[] = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    if (!at(x, y, z)) continue
    const f = faces(x, y, z)
    const r = round(x, y, z)
    if (f === 0 && r <= 1) {
      // Touching one other at a corner: a speck, unless that one is itself the end of a thin run (a pole's tip).
      let a = 0, b = 0, c = 0
      if (r) for (let e = -1; e <= 1; e++) for (let g = -1; g <= 1; g++) for (let q = -1; q <= 1; q++) if ((q || e || g) && at(x + q, y + e, z + g)) { a = q; b = e; c = g }
      if (!r || round(x + a, y + b, z + c) > 2) gone.push(x + w * (z + d * y))
      continue
    }
    if (f !== 1 || r > 2) continue
    const [a, b, c] = FACES.find(([a, b, c]) => at(x + a, y + b, z + c))! // `faces` counted one
    if (at(x + 2 * a, y + 2 * b, z + 2 * c) && faces(x + a, y + b, z + c) <= 2) continue // the tip of a straight stalk
    gone.push(x + w * (z + d * y))
  }
  for (const i of gone) out[i] = 0
  const specks = gone.length

  // ── Holes ──
  const outside = outsideAir(out, size)
  const holes: number[][] = []
  for (let y = 3; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = x + w * (z + d * y)
    if (out[i] || !outside[i]) continue
    const pairs = (at(x - 1, y, z) && at(x + 1, y, z) ? 1 : 0) + (at(x, y - 1, z) && at(x, y + 1, z) ? 1 : 0) + (at(x, y, z - 1) && at(x, y, z + 1) ? 1 : 0)
    if (pairs >= 2) holes.push([i, most(x, y, z)])
  }
  for (const [i, k] of holes) out[i] = k

  // ── Leaks ──
  const leaks = sealLeaks(out, size, paint)

  // ── Pimples ──
  // The car's middle across, twice over: where its cells are on average (a part on one side moves it little), so a
  // cell's pair across it is at `across - z`, give or take one.
  let sum = 0, many = 0
  for (let i = 0; i < out.length; i++) if (out[i]) { sum += Math.floor(i / w) % d; many++ }
  const across = Math.round((2 * sum) / Math.max(1, many))
  const nubs: number[] = []
  for (let y = Math.floor(h * 0.25) + 1; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = at(x, y, z)
    if (!k || !paint(k) || faces(x, y, z) !== 1 || round(x, y, z) > 9) continue
    if (at(x, y, across - z) || at(x, y, across - z - 1) || at(x, y, across - z + 1)) continue // its pair across the middle: a part of the car
    nubs.push(x + w * (z + d * y))
  }
  for (const i of nubs) out[i] = 0
  return { kinds: out, specks, holes: holes.length, leaks, pimples: nubs.length }
}

/**
 * Cleans a kept car's interior look (`look[1..]`, #74): removes floating specks and single-voxel surface nubs,
 * neutralizes stray chromatic noise voxels on dark plaster interiors to matching charcoal grey, and applies two passes
 * of 3x3x3 grey-level median smoothing to eliminate salt-and-pepper white speckles on dark dashboards, pillars and
 * steering wheels while keeping large light regions (headliners, pillar trim) intact.
 */
export function cleanInterior(kinds: Uint16Array<ArrayBuffer>, size: Vec3) {
  const [w, h, d] = size, out = Uint16Array.from(kinds)
  const PLASTER = 9
  const colourOf = (k: number) => (k >> 8) & 255
  const at = (buf: Uint16Array<ArrayBuffer>, x: number, y: number, z: number) => (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d ? 0 : buf[x + w * (z + d * y)])
  const facesOf = (buf: Uint16Array<ArrayBuffer>, x: number, y: number, z: number) => { let n = 0; for (const [a, b, c] of FACES) if (at(buf, x + a, y + b, z + c)) n++; return n }
  const roundOf = (buf: Uint16Array<ArrayBuffer>, x: number, y: number, z: number) => { let n = 0; for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) if ((a || b || c) && at(buf, x + a, y + b, z + c)) n++; return n }

  // 1. Floating specks and jagged 1-voxel interior spikes.
  const gone: number[] = []
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    if (!at(out, x, y, z)) continue
    const f = facesOf(out, x, y, z), r = roundOf(out, x, y, z)
    if (f === 0 || (f === 1 && r <= 6)) gone.push(x + w * (z + d * y))
  }
  for (const i of gone) out[i] = 0

  // 2. Neutralize isolated chromatic plaster noise (green/pink/purple speckles in dark cabins) to local charcoal grey.
  let chromFixed = 0
  const greys = new Int32Array(27)
  const snap = Uint16Array.from(out)
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const idx = x + w * (z + d * y), k = snap[idx]
    if (!k || material(k) !== PLASTER || colourOf(k) < 16) continue
    let chromN = 0, gn = 0
    for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
      if (!a && !b && !c) continue
      const nk = at(snap, x + a, y + b, z + c)
      if (!nk || material(nk) !== PLASTER) continue
      const nc = colourOf(nk)
      if (nc >= 16) chromN++
      else if (nc >= 1 && nc <= 15) greys[gn++] = nc
    }
    if (chromN < 6) {
      let g = 13
      if (gn > 0) {
        const slice = greys.subarray(0, gn).sort()
        g = Math.max(10, Math.min(14, slice[gn >> 1]))
      }
      out[idx] = PLASTER | (g << 8)
      chromFixed++
    }
  }

  // 3. Tone down specular-white bench artifacts (c <= 6) in the lower cabin (dash/console/wheel/seats, below 68% height)
  // to shaded dark slate/charcoal so they don't flash bright white beneath the steering wheel, while keeping light headliners.
  const lowerCut = Math.floor(h * 0.68)
  let glared = 0
  for (let y = 0; y < lowerCut; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const idx = x + w * (z + d * y), k = out[idx]
    if (!k || material(k) !== PLASTER) continue
    const c0 = colourOf(k)
    if (c0 >= 1 && c0 <= 6) {
      out[idx] = PLASTER | ((11 + Math.min(2, (6 - c0) >> 1)) << 8)
      glared++
    }
  }

  // 4. Two passes of 3x3x3 grey-level median smoothing on plaster to remove salt-and-pepper speckles on dark cabins.
  let smoothed = 0
  for (let pass = 0; pass < 2; pass++) {
    const src = Uint16Array.from(out)
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const idx = x + w * (z + d * y), k = src[idx]
      if (!k || material(k) !== PLASTER) continue
      const c0 = colourOf(k)
      if (c0 < 1 || c0 > 15) continue
      let gn = 0
      for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
        const nk = at(src, x + a, y + b, z + c)
        if (!nk || material(nk) !== PLASTER) continue
        const nc = colourOf(nk)
        if (nc >= 1 && nc <= 15) greys[gn++] = nc
      }
      if (gn < 7) continue
      const slice = greys.subarray(0, gn).sort()
      const med = slice[gn >> 1]
      if ((c0 <= 6 && med >= 9) || Math.abs(c0 - med) >= 2) {
        out[idx] = PLASTER | (med << 8)
        smoothed++
      }
    }
  }
  return { kinds: out, specks: gone.length, chromFixed, smoothed: smoothed + glared }
}

/**
 * Polishes the blue saloon (`hatch`, 170x60x80 at per=4, front=-x) cabin interior (#74): clears the blocky flat-black
 * dash slab and stray center post, and sculpts a lower raked matte-charcoal dashboard, subtle brushed-slate trim strip,
 * recessed instrument binnacle with crisp dial markings, compact center console, and a 3-spoke steering wheel in front
 * of the driver seat so seat-view framing is clear and readable.
 */
export function polishHatch(kinds: Uint16Array<ArrayBuffer>, size: Vec3) {
  const [w, h, d] = size, out = Uint16Array.from(kinds)
  if (w < 168 || h < 56 || d < 76) return { kinds: out, changed: 0 }
  const PLASTER = 9, GLASS = 11, STEEL = 12
  const DASH = PLASTER | (13 << 8)
  const DARK = PLASTER | (14 << 8)
  const DEEP = PLASTER | (15 << 8)
  const TRIM = STEEL | (7 << 8)
  const KNOB = STEEL | (8 << 8)
  const DIAL = PLASTER | (169 << 8) // soft cool cyan-white gauge accent
  const WHEEL = PLASTER | (14 << 8)
  const WHEEL_TOP = PLASTER | (11 << 8)
  const idxOf = (x: number, y: number, z: number) => x + w * (z + d * y)
  const colourOf = (k: number) => (k >> 8) & 255
  let changed = 0
  const set = (x: number, y: number, z: number, k: number) => {
    if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return
    const i = idxOf(x, y, z), prev = out[i]
    // Never overwrite exterior glass or painted shell.
    if (prev && (material(prev) === GLASS || colourOf(prev) >= 16)) return
    if (prev !== k) { out[i] = k; changed++ }
  }

  // Compute lowest windshield glass height per (x, z) so sculpted cabin pieces stay cleanly beneath it.
  const glassLow = (x: number, z: number) => {
    for (let y = 26; y < h; y++) if (material(out[idxOf(x, y, z)]) === GLASS) return y
    return h
  }

  // 1. Clear the flat dark-steel dash slab (x=55..75) and stray center stick (x=72, z=40) inside the cabin walls.
  for (let z = 11; z <= 68; z++) {
    for (let x = 55; x <= 76; x++) {
      const top = Math.min(44, glassLow(x, z))
      for (let y = 23; y < top; y++) {
        const i = idxOf(x, y, z), k = out[i]
        if (!k) continue
        // Clear dark grey steel slabs/posts; keep seats (plaster) and exterior paint/glass untouched.
        if (material(k) === STEEL && colourOf(k) <= 15) { out[i] = 0; changed++ }
      }
    }
  }

  // 2. Sculpt raked charcoal dashboard (x=55..62, sloping smoothly down from y=33 at windshield base to y=29 at driver edge).
  for (let z = 11; z <= 68; z++) {
    for (let x = 55; x <= 62; x++) {
      const cap = Math.min(glassLow(x, z) - 1, Math.round(33 - (x - 55) * 0.55))
      for (let y = 21; y <= cap; y++) {
        const isTrim = x === 62 && y === 27 && z >= 13 && z <= 66
        set(x, y, z, isTrim ? TRIM : y >= cap - 1 ? DASH : DARK)
      }
    }
  }

  // 3. Driver instrument binnacle hood (z=47..62, x=59..64) + recessed gauge cluster with two crisp dials.
  for (let z = 47; z <= 62; z++) {
    const arch = Math.round(2 * (1 - ((z - 54.5) / 8.5) ** 2))
    for (let x = 59; x <= 64; x++) {
      const top = Math.min(glassLow(x, z) - 1, 29 + arch + (x <= 61 ? 1 : 0))
      for (let y = 27; y <= top; y++) {
        const recessed = x >= 63 && z >= 49 && z <= 60 && y >= 27 && y <= top - 1
        if (recessed) continue
        if (x === 62 && z >= 49 && z <= 60 && y >= 27 && y <= 30) {
          const d1 = Math.hypot(z - 52, y - 28.5), d2 = Math.hypot(z - 57.5, y - 28.5)
          const ring = (d1 >= 1.1 && d1 <= 2.1) || (d2 >= 1.1 && d2 <= 2.1)
          set(x, y, z, ring ? DIAL : DEEP)
        } else {
          set(x, y, z, y === top ? DASH : DARK)
        }
      }
    }
  }

  // 4. Compact center stack & infotainment screen (z=35..44, x=60..63) + low center tunnel & gear knob.
  for (let z = 35; z <= 44; z++) {
    for (let x = 60; x <= 63; x++) {
      for (let y = 21; y <= 31; y++) {
        if (x === 63 && z >= 36 && z <= 43 && y >= 27 && y <= 30) set(x, y, z, DEEP)
        else if (x === 63 && (z === 35 || z === 44) && y >= 27 && y <= 30) set(x, y, z, TRIM)
        else set(x, y, z, DARK)
      }
    }
  }
  for (let z = 36; z <= 43; z++) for (let x = 64; x <= 82; x++) for (let y = 20; y <= 23; y++) set(x, y, z, y === 23 ? DASH : DARK)
  for (let z = 39; z <= 40; z++) for (let x = 70; x <= 71; x++) for (let y = 24; y <= 26; y++) set(x, y, z, y === 26 ? KNOB : DARK)

  // 5. Sculpted 3-spoke steering wheel in front of driver (center z=55, y=29.5, x=70, tilted 20 deg toward driver).
  const cx = 70, cy = 29.5, cz = 55, R = 6.2
  // Steering column shaft from dash to wheel hub.
  for (let x = 63; x <= 69; x++) for (let y = 28; y <= 30; y++) for (let z = 54; z <= 56; z++) set(x, y, z, DARK)
  // Wheel rim & center hub.
  for (let y = Math.floor(cy - R - 1); y <= Math.ceil(cy + R + 1); y++) {
    for (let z = Math.floor(cz - R - 1); z <= Math.ceil(cz + R + 1); z++) {
      const dy = y - cy, dz = z - cz, r = Math.hypot(dy, dz)
      const wx = Math.round(cx - dy * 0.34)
      if (r <= 1.8) {
        set(wx, y, z, r <= 1.0 ? TRIM : WHEEL)
        set(wx - 1, y, z, DARK)
      } else if (r >= R - 1.15 && r <= R + 0.55) {
        const topMark = dy > R - 1.4 && Math.abs(dz) <= 1
        set(wx, y, z, topMark ? WHEEL_TOP : WHEEL)
        set(wx + 1, y, z, WHEEL)
      } else if (r < R - 0.8) {
        // 3 spokes: left, right (slightly angled down), and bottom vertical spoke.
        const sideSpoke = Math.abs(dy + 0.3) <= 0.7 && Math.abs(dz) >= 1.5
        const botSpoke = dy < -1.2 && Math.abs(dz) <= 0.75
        if (sideSpoke || botSpoke) set(wx, y, z, TRIM)
      }
    }
  }
  return { kinds: out, changed }
}

/**
 * Polishes a bench-imported shelf car's outside look (`saloon`, the Marconi 3; `suv`, the Richter K3) in place. Its seams, door
 * handles, lamps, badges, grilles, chrome strips and trim keep the colours its source photos gave them: they are what
 * make the car that car, and an earlier pass that recoloured them with the paint lost them all. Its paint is near one
 * tone, with the studio's light taken out of it. What changes:
 *   1. The vertical slab the bench extruded down both front doors under the wing mirrors is cut back to the door
 *      beside it (and the Richter K3's one-cell lump mid-door), keeping the mirrors.
 *   2. A paint cell that nothing round it on the skin resembles (no neighbour of its kind, nor of paint within one step
 *      of its light) is a speck of the scan, and takes the paint most of its neighbours are. Lines, however thin, have
 *      neighbours of their kind, so seams and creases stay.
 *   3. The studio light baked into the paint is evened out: its highlight bands, main tone and broad shade become one
 *      tone (a vivid red, a dark grey), thin shade (seams, shut lines) stays a step darker, chrome and trim as they were.
 *   4. Headlamp cells tinted by the body or the sky reflected in the photographed lens are drawn neutral at the same
 *      light, so a white or silver car's headlamps are not pink. Tail lamps keep their red.
 *   5. The skin is made the same on both sides (the left copied across the middle; the Richter K3's rear wiper is its own),
 *      single cells standing proud are taken off, one-cell dents filled, and edge leaks sealed.
 * `paint(k)` says which kinds are the body's paint (sf/cars.ts `paintOf`); without it, steel is.
 */
export function polishShelfCar(id: string, kinds: Uint16Array<ArrayBuffer>, size: Vec3, paint = (k: number) => material(k) === 12) {
  const [w, h, d] = size
  const out = Uint16Array.from(kinds)
  if ((id !== 'saloon' && id !== 'suv') || w < 140 || h < 50 || d < 70) {
    return { kinds: out, slabRemoved: 0, specks: 0, evened: 0, lampsNeutral: 0, panes: 0, chrome: 0, grille: 0, mirrors: 0, symmetrized: 0, leaks: 0 }
  }
  const LAMP = 15
  const colourOf = (k: number) => (k >> 8) & 255
  const idxOf = (x: number, y: number, z: number) => x + w * (z + d * y)
  const inBounds = (x: number, y: number, z: number) => x >= 0 && y >= 0 && z >= 0 && x < w && y < h && z < d
  const at = (buf: Uint16Array<ArrayBuffer>, x: number, y: number, z: number) => (inBounds(x, y, z) ? buf[idxOf(x, y, z)] : 0)

  // Measure true left/right door centerline across the middle cabin flank (so even/odd widths mirror with 0 shift).
  let sumMid = 0, midCount = 0
  for (let x = Math.floor(w * 0.32); x <= Math.floor(w * 0.58); x++) {
    for (let y = Math.floor(h * 0.25); y <= Math.floor(h * 0.50); y++) {
      let lz = d, rz = -1
      for (let z = 0; z < d; z++) if (out[idxOf(x, y, z)]) { if (z < lz) lz = z; if (z > rz) rz = z }
      if (rz > lz + d * 0.5) { sumMid += lz + rz; midCount++ }
    }
  }
  const mirrorSum = midCount > 0 ? Math.round(sumMid / midCount) : d - 1
  const zc = mirrorSum * 0.5
  const isSuvRearWiper = (x: number, y: number, z: number) => id === 'suv' && x <= 20 && y >= 50 && y <= 55 && z >= zc - 2 && z <= zc + 16

  // ── 1. Strip the vertical mirror-extrusion buttress slab on lower front doors (preserving real mirrors above) ──
  // Extends to include 1-cell shoulder steps (e.g. saloon x=125) and overwrites the outer 2 door skin cells from the door
  // beside the slab so no vertical seam remains.
  let slabRemoved = 0
  const yCheck = Math.floor(h * 0.34)
  const spanAt = (x: number, y: number) => {
    let lz = d, rz = -1
    for (let z = 0; z < d; z++) if (out[idxOf(x, y, z)]) { if (z < lz) lz = z; if (z > rz) rz = z }
    return [lz, rz]
  }
  const [baseL, baseR] = spanAt(Math.floor(w * 0.56), yCheck)
  let slabX0 = -1, slabX1 = -1
  for (let x = Math.floor(w * 0.58); x <= Math.floor(w * 0.72); x++) {
    const [lz, rz] = spanAt(x, yCheck)
    const proud = (lz <= baseL - 2) || (rz >= baseR + 2)
    if (proud) {
      if (slabX0 < 0) slabX0 = x
      slabX1 = x
    } else if (slabX0 >= 0 && x - slabX1 >= 2) break
  }
  // Extend slab bounds to catch any 1-cell tapered shoulder steps directly abutting the extruded slab.
  if (slabX0 >= 2 && slabX1 >= slabX0) {
    while (slabX0 > 2) {
      const [lz, rz] = spanAt(slabX0 - 1, yCheck)
      if ((lz <= baseL - 1) || (rz >= baseR + 1)) slabX0--
      else break
    }
    while (slabX1 + 2 < w) {
      const [lz, rz] = spanAt(slabX1 + 1, yCheck)
      if ((lz <= baseL - 1) || (rz >= baseR + 1)) slabX1++
      else break
    }
  }
  if (slabX0 >= 2 && slabX1 >= slabX0 && slabX1 - slabX0 <= 16 && slabX1 + 2 < w) {
    const xMid = Math.round((slabX0 + slabX1) * 0.5)
    let yNeck = -1
    for (let y = Math.floor(h * 0.50); y <= Math.floor(h * 0.72); y++) {
      const [ml, mr] = spanAt(xMid, y)
      const [rl, rr] = spanAt(slabX0 - 2, y)
      if (mr >= ml && rr >= rl && Math.abs(ml - rl) <= 1 && Math.abs(mr - rr) <= 1) { yNeck = y; break }
    }
    if (yNeck > 10) {
      const snap = Uint16Array.from(out)
      const ref0 = slabX0 - 1, ref1 = slabX1 + 1
      for (let y = 2; y < yNeck; y++) {
        const [l0, r0] = spanAt(ref0, y)
        const [l1, r1] = spanAt(ref1, y)
        if (r0 < l0 || r1 < l1) continue
        for (let x = slabX0; x <= slabX1; x++) {
          const t = (x - ref0) / (ref1 - ref0)
          const wantL = Math.round(l0 + (l1 - l0) * t)
          const wantR = Math.round(r0 + (r1 - r0) * t)
          const srcX = t < 0.5 ? ref0 : ref1
          const srcL = t < 0.5 ? l0 : l1
          const srcR = t < 0.5 ? r0 : r1
          const kindL = at(snap, srcX, y, srcL) || at(snap, srcX, y, srcL + 1)
          const kindR = at(snap, srcX, y, srcR) || at(snap, srcX, y, srcR - 1)
          for (let z = 0; z < wantL; z++) {
            const i = idxOf(x, y, z)
            if (out[i]) { out[i] = 0; slabRemoved++ }
          }
          for (let z = wantR + 1; z < d; z++) {
            const i = idxOf(x, y, z)
            if (out[i]) { out[i] = 0; slabRemoved++ }
          }
          // Overwrite outer 2-cell door skin along the cut plane so dark under-slab cells never bleed as a vertical seam.
          if (kindL) {
            out[idxOf(x, y, wantL)] = kindL
            if (wantL + 1 < d) out[idxOf(x, y, wantL + 1)] = kindL
          }
          if (kindR) {
            out[idxOf(x, y, wantR)] = kindR
            if (wantR - 1 >= 0) out[idxOf(x, y, wantR - 1)] = kindR
          }
        }
      }
    }
  }

  // On the Richter K3, smooth the small 1-cell mid-door vertical scan lump (x=88..94, y=12..34 where z=5 bulged proud of z=6).
  if (id === 'suv') {
    for (let y = 12; y <= 34; y++) {
      const [lA, rA] = spanAt(86, y)
      const [lB, rB] = spanAt(96, y)
      if (rA < lA || rB < lB) continue
      const wantL = Math.max(lA, lB), wantR = Math.min(rA, rB)
      for (let x = 87; x <= 95; x++) {
        for (let z = 0; z < wantL; z++) {
          const i = idxOf(x, y, z)
          if (out[i]) { out[i] = 0; slabRemoved++ }
        }
        for (let z = wantR + 1; z < d; z++) {
          const i = idxOf(x, y, z)
          if (out[i]) { out[i] = 0; slabRemoved++ }
        }
      }
    }
  }

  // ── 2. Specks of paint: a cell on the skin that no neighbour on the skin resembles ──
  let specks = 0
  {
    const air = outsideAir(out, size), skin = new Uint8Array(out.length)
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = idxOf(x, y, z)
      if (out[i] && FACES.some(([a, b, c]) => !inBounds(x + a, y + b, z + c) || air[idxOf(x + a, y + b, z + c)])) skin[i] = 1
    }
    const src = Uint16Array.from(out)
    for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < w - 1; x++) {
      const i = idxOf(x, y, z), k = src[i]
      // A dark cell of trim with nothing but paint round it on the skin is a speck too (black dirt on a white car).
      if (skin[i] && k && !paint(k) && material(k) !== LAMP && material(k) !== 11 && lightOf(k) >= 9) {
        const tally = new Map<number, number>()
        let alone = true
        for (let b = -1; b <= 1 && alone; b++) for (let c = -1; c <= 1 && alone; c++) for (let a = -1; a <= 1; a++) {
          if (!a && !b && !c) continue
          const j = idxOf(x + a, y + b, z + c), q = src[j]
          if (!skin[j] || !q) continue
          if (!paint(q)) { alone = false; break }
          tally.set(q, (tally.get(q) ?? 0) + 1)
        }
        const most = [...tally].sort((p, r) => r[1] - p[1] || p[0] - r[0])[0]
        if (alone && most && [...tally.values()].reduce((a, b) => a + b, 0) >= 6) { out[i] = most[0]; specks++ }
        continue
      }
      if (!skin[i] || !paint(k)) continue
      const tally = new Map<number, number>()
      let akin = false, painted = 0
      for (let b = -1; b <= 1 && !akin; b++) for (let c = -1; c <= 1 && !akin; c++) for (let a = -1; a <= 1; a++) {
        if (!a && !b && !c) continue
        const j = idxOf(x + a, y + b, z + c), q = src[j]
        if (!skin[j] || !q) continue
        if (q === k || (paint(q) && Math.abs(lightOf(q) - lightOf(k)) <= 1)) { akin = true; break }
        if (paint(q)) { painted++; tally.set(q, (tally.get(q) ?? 0) + 1) }
      }
      if (akin || painted < 4) continue
      let best = 0, most = 0
      for (const [q, n] of [...tally].sort((p, r) => p[0] - r[0])) if (n > most) { most = n; best = q }
      out[i] = best
      specks++
    }
  }

  // Small blots of dark trim on the panels (two or three black cells together on a door, which read as dirt on a
  // white car) take the paint round them; a door handle or a seam is longer than that.
  {
    const air = outsideAir(out, size)
    const skinAt = (x: number, y: number, z: number) => inBounds(x, y, z) && !!out[idxOf(x, y, z)] && FACES.some(([a, b, c]) => !inBounds(x + a, y + b, z + c) || air[idxOf(x + a, y + b, z + c)])
    const dark = (k: number) => !!k && !paint(k) && material(k) !== 15 && material(k) !== 11 && lightOf(k) >= 9
    const seen = new Uint8Array(out.length)
    for (let y = Math.floor(h * 0.15); y < Math.floor(h * 0.7); y++) for (let z = 1; z < d - 1; z++) for (let x = Math.floor(w * 0.1); x < Math.floor(w * 0.9); x++) {
      const i0 = idxOf(x, y, z)
      if (seen[i0] || !dark(out[i0]) || !skinAt(x, y, z)) continue
      const blot = [i0], round = new Map<number, number>()
      seen[i0] = 1
      let nearGlass = false
      for (let n = 0; n < blot.length && blot.length <= 4; n++) {
        const j = blot[n], X = j % w, Z = Math.floor(j / w) % d, Y = Math.floor(j / (w * d))
        for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
          if (!inBounds(X + a, Y + b, Z + c)) continue
          const q = idxOf(X + a, Y + b, Z + c), k = out[q]
          if (material(k) === 11) nearGlass = true
          if (dark(k) && skinAt(X + a, Y + b, Z + c)) { if (!seen[q]) { seen[q] = 1; blot.push(q) } }
          else if (k && paint(k)) round.set(k, (round.get(k) ?? 0) + 1)
        }
      }
      if (blot.length > 3 || nearGlass || !round.size) continue
      const most = [...round].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0]
      for (const j of blot) { out[j] = most; specks++ }
    }
  }
  // A bar of paint one cell high across a window (glass above it and below), which the scan drew through the Marconi 3's
  // side windows, is glass.
  for (let y = 1; y < h - 1; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = idxOf(x, y, z), k = out[i]
    if (!k || !paint(k)) continue
    const below = out[idxOf(x, y - 1, z)], above = out[idxOf(x, y + 1, z)]
    if (material(below) === 11 && material(above) === 11) { out[i] = above; specks++ }
  }

  // ── 3. The photo's light, evened out ──
  // The paint's main tone, the highlight bands a step or two lighter and the shade a step darker are the studio's light
  // baked into it, in bands across the boot, bonnet and doors: they become one tone, lighter than the main one (on the
  // Marconi 3 a step, the vivid red the reference photos show; on the Richter K3 three steps of grey, its photos' mid-dark grey,
  // where its main grey drew it as dark as a black car). The shade stays darker where it is thin (a seam, a shut line,
  // the line under the boot lip) and goes with the rest where it lies three cells deep or more every way along the skin
  // (the ground's reflection low on the doors). Paler and darker paint (chrome, a bright crease, black trim) keep theirs. The paint's colour two
  // hues off (the red seen rose in a headlamp's chrome) is the paint where it is dark, and neutral grey where it is
  // light (the boot's T badge, a glint), as chrome is; on the grey car, paint tinted a hue is the sky: drawn grey.
  let evened = 0
  {
    const n = new Map<number, number>()
    for (const k of out) if (k && paint(k)) n.set(k, (n.get(k) ?? 0) + 1)
    const own = [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0, oc = colourOf(own)
    const grey = oc >= 1 && oc <= 15, ownHue = oc >= 16 ? Math.floor((oc - 16) / 10) : -1, ownTone = oc >= 16 ? (oc - 16) % 10 : -1
    const ownStep = lightOf(own)
    const set = (i: number, k: number) => { if (out[i] !== k) { out[i] = k; evened++ } }
    if (grey || (ownTone >= 3 && ownTone <= 5)) {
      for (let i = 0; i < out.length; i++) {
        const k = out[i], c = colourOf(k)
        if (!k || c < 16 || ![9, 12, 14].includes(material(k))) continue
        const hue = Math.floor((c - 16) / 10)
        if (grey) { if (paint(k)) set(i, material(k) | ((1 + lightOf(k)) << 8)) }
        else if (hueApart(hue, ownHue) === 2) set(i, material(k) | ((lightOf(k) <= 7 ? 1 + lightOf(k) : 16 + ownHue * 10 + (c - 16) % 10) << 8))
      }
      // Shade: the hue's next tone darker, or the grey car's own grey (its darkest paint).
      const shade = (k: number) => !!k && paint(k) && (grey ? colourOf(k) === 1 + ownStep : colourOf(k) >= 16 && (colourOf(k) - 16) % 10 === ownTone + 1)
      const air = outsideAir(out, size)
      const skin = (x: number, y: number, z: number) => inBounds(x, y, z) && !!out[idxOf(x, y, z)] && FACES.some(([a, b, c]) => !inBounds(x + a, y + b, z + c) || air[idxOf(x + a, y + b, z + c)])
      const core = new Uint8Array(out.length), broad = new Uint8Array(out.length)
      for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < w - 1; x++) {
        const i = idxOf(x, y, z)
        if (!shade(out[i]) || !skin(x, y, z)) continue
        let deep = true
        for (let b = -1; b <= 1 && deep; b++) for (let c = -1; c <= 1 && deep; c++) for (let a = -1; a <= 1; a++) {
          const q = out[idxOf(x + a, y + b, z + c)]
          if (q && paint(q) && !shade(q) && skin(x + a, y + b, z + c)) { deep = false; break }
        }
        if (deep) core[i] = 1
      }
      for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < w - 1; x++) {
        const i = idxOf(x, y, z)
        if (!shade(out[i])) continue
        for (let b = -1; b <= 1 && !broad[i]; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) if (core[idxOf(x + a, y + b, z + c)]) broad[i] = 1
      }
      // On a grey car, a thin vertical shut line on the flank can lie inside a lighter studio-reflection band
      // (darker than the flank two cells fore and aft, yet lighter than `ownStep`); keep it as thin shade so
      // evening the reflection band does not erase the seam.
      const seam = grey ? new Uint8Array(out.length) : null
      if (seam) {
        const flank = (x: number, y: number) => { for (let z = 0; z < d / 2; z++) { const i = idxOf(x, y, z); if (out[i]) return [i, z] } return [-1, -1] }
        for (let y = 1; y < h - 1; y++) for (let x = 2; x < w - 2; x++) {
          const [i, z] = flank(x, y), [il, zl] = flank(x - 2, y), [ir, zr] = flank(x + 2, y)
          if (i < 0 || il < 0 || ir < 0 || Math.abs(z - zl) > 2 || Math.abs(z - zr) > 2) continue
          const k = out[i], l = out[il], r = out[ir]
          if (!paint(k) || lightOf(k) < 4) continue
          if (lightOf(k) > lightOf(l) && lightOf(k) > lightOf(r)) seam[i] = 1
        }
      }
      for (let i = 0; i < out.length; i++) {
        const k = out[i], c = colourOf(k)
        if (!k || !paint(k)) continue
        if (grey) {
          const step = c - 1
          if (seam![i] && !broad[i] && c >= 1 && c <= 15 && step <= ownStep) { set(i, material(k) | ((ownStep - 1) << 8)); continue }
          if (c < 1 || c > 15 || step < ownStep - 3 || step > ownStep) continue
          set(i, material(k) | ((step === ownStep && !broad[i] ? ownStep - 1 : ownStep - 2) << 8))
        } else {
          const tone = c >= 16 ? (c - 16) % 10 : -1
          if (tone < ownTone - 2 || tone > ownTone + 1) continue
          set(i, material(k) | ((oc - ownTone + (tone === ownTone + 1 && !broad[i] ? ownTone : ownTone - 1)) << 8))
        }
      }
    }
  }

  // ── 4. Lamps, glass, chrome and the grille, drawn as the reference photos show them ──
  const GLASS = 11, STEEL_ = 12, ROOFING = 14
  const air4 = outsideAir(out, size)
  const open = (x: number, y: number, z: number) => !inBounds(x, y, z) || air4[idxOf(x, y, z)]
  // Headlamps: a smoked housing with a bright edge along its top and its brightest cells (the projector, the LED rings)
  // bright; the body's colour and the sky seen in the photographed lens are not kept (amber stays amber).
  // The housing as the reference photos have it: the Marconi 3's smoked dark, the Richter K3's clear lens over chrome.
  let lampsNeutral = 0
  const amber = (c: number) => c >= 16 && Math.floor((c - 16) / 10) >= 2 && Math.floor((c - 16) / 10) <= 4
  const housing = id === 'saloon' ? 12 : 4
  // First its outline smoothed: a lamp cell with almost no lamp round it on the skin is the paint's, and paint with
  // lamp nearly all round it is lamp, so the lamp is a shape and not a sawtooth.
  {
    const skinAt = (x: number, y: number, z: number) => inBounds(x, y, z) && !!out[idxOf(x, y, z)] && FACES.some(([a, b, c]) => open(x + a, y + b, z + c))
    const src = Uint16Array.from(out)
    for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = Math.floor(w * 0.6); x < w - 1; x++) {
      const i = idxOf(x, y, z), k = src[i]
      if (!k || !skinAt(x, y, z) || (material(k) !== LAMP && !paint(k)) || (material(k) === LAMP && amber(colourOf(k)))) continue
      let lamps = 0
      const others = new Map<number, number>()
      for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
        if (!a && !b && !c) continue
        const q = src[idxOf(x + a, y + b, z + c)]
        if (!q || !skinAt(x + a, y + b, z + c)) continue
        if (material(q) === LAMP) lamps++
        else if (paint(q)) others.set(q, (others.get(q) ?? 0) + 1)
      }
      if (material(k) === LAMP && lamps <= 2 && others.size) out[i] = [...others].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0]
      else if (paint(k) && lamps >= 10) out[i] = LAMP | ((1 + 12) << 8)
    }
  }
  const lampTop = new Int16Array(d).fill(-1)
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = Math.floor(w * 0.6); x < w; x++) {
    const k = out[idxOf(x, y, z)]
    if (k && material(k) === LAMP && !amber(colourOf(k))) lampTop[z] = y
  }
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = Math.floor(w * 0.6); x < w; x++) {
    const i = idxOf(x, y, z), k = out[i]
    if (!k || material(k) !== LAMP || amber(colourOf(k))) continue
    // Its top edge: the highest lamp cell across the car at its place (a sloped lamp is a stair, and every step's top
    // is not its edge). The Marconi 3's is a silver line over its smoked lens (grey, not white, so its steps do not
    // glare); the Richter K3's clear lens has a dark rim all round it, so it reads as a lamp on a white car as on a grey one.
    const top = y === lampTop[z]
    let rimmed = false
    if (id === 'suv') for (const [b, c] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const q = at(out, x, y + b, z + c), q2 = at(out, x + 1, y + b, z + c), q0 = at(out, x - 1, y + b, z + c)
      if (q && material(q) !== LAMP && material(q) !== GLASS && material(q2) !== LAMP && material(q0) !== LAMP) { rimmed = true; break }
    }
    const step = rimmed ? 12 : id === 'saloon' ? (top ? 5 : lightOf(k) <= 1 ? 1 : housing) : top || lightOf(k) <= 2 ? 0 : housing
    const next = LAMP | ((1 + step) << 8)
    if (next !== k) { out[i] = next; lampsNeutral++ }
  }
  // Tail lamps: their reds a tone brighter and all of one hue, a bright red rim where the lamp meets the body (the
  // reference photos' red outline round a smoked middle, lighter than a red car's paint), so they read as lamps.
  // A lamp cell with no more than one other lamp round it, at the back, is a fleck of the scan (red specks round the
  // Richter K3's rear window): it takes what is round it.
  for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < Math.floor(w * 0.3); x++) {
    const i = idxOf(x, y, z), k = out[i]
    if (!k || material(k) !== LAMP) continue
    let lamps = 0
    const round = new Map<number, number>()
    for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
      if (!a && !b && !c) continue
      const q = out[idxOf(x + a, y + b, z + c)]
      if (material(q) === LAMP) lamps++
      else if (q && !open(x + a, y + b, z + c)) round.set(q, (round.get(q) ?? 0) + 1)
    }
    if (lamps <= 1 && round.size) out[i] = [...round].sort((p, q) => q[1] - p[1] || p[0] - q[0])[0][0]
  }
  const snapLamps = Uint16Array.from(out)
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < Math.floor(w * 0.3); x++) {
    const i = idxOf(x, y, z), k = out[i], c = colourOf(k)
    if (!k || material(k) !== LAMP) continue
    let rim = false
    for (const [a, b, e] of FACES) {
      if (open(x - a, y - b, z - e)) continue   // the way it faces out: what is behind it is not beside it
      const q = at(snapLamps, x + a, y + b, z + e)
      if (q && material(q) !== LAMP && material(q) !== GLASS && !open(x + a, y + b, z + e)) { rim = true; break }
    }
    if (c >= 16 && [22, 23, 0, 1].includes(Math.floor((c - 16) / 10))) {
      const tone = (c - 16) % 10, bright = tone >= 7 ? Math.min(5, tone - 4) : tone >= 5 ? tone - 1 : tone
      out[i] = LAMP | ((16 + (rim ? 3 : bright)) << 8)
    } else if (rim && lightOf(k) >= 6) out[i] = LAMP | ((16 + 3) << 8)
    // Its smoked middle: the Marconi 3's dark red (its red rim round smoked glass, so the lamp reads on a red car), the
    // Richter K3's red glass; both glow red as tail and brake lights. Only its palest cells, the reversing light, stay white.
    else if (lightOf(k) >= 3) out[i] = LAMP | ((id === 'saloon' ? 16 + 6 : 16 + 9) << 8)
  }
  // Glass: tinted uniformly per pane by smooth outward air normal (R = 3) so sloped windscreens and rear windows
  // never alternate light front-open cells with pitch-black top-open cells on every voxel row.
  let panes = 0
  const Rg = 3
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = idxOf(x, y, z)
    if (material(out[i]) !== GLASS) continue
    let nx = 0, ny = 0, nz = 0
    for (let b = -Rg; b <= Rg; b++) for (let c = -Rg; c <= Rg; c++) for (let a = -Rg; a <= Rg; a++) {
      if (open(x + a, y + b, z + c)) { nx += a; ny += b; nz += c }
    }
    const l = Math.hypot(nx, ny, nz) || 1
    nx /= l; ny /= l; nz /= l
    const step = Math.abs(nz) > 0.45 ? 12 : nx > 0.20 ? 10 : nx < -0.18 ? 11 : ny > 0.75 ? 14 : 12
    out[i] = GLASS | ((1 + step) << 8)
    panes++
  }
  // On the grey car, the palest steel where its chrome is (the window line beside the glass, the sill strip and lower
  // bumper, the front) is drawn as chrome, which no repaint takes, so a white or navy Richter K3 keeps it. Other pale steel is
  // the sky's light on its panels (glints on the bonnet, bands across the doors and tailgate), and goes into the paint:
  // on a white or beige Richter K3 it read as dirt.
  const n4 = new Map<number, number>()
  for (const k of out) if (k && paint(k)) n4.set(k, (n4.get(k) ?? 0) + 1)
  const own4 = [...n4].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? 0, greyCar = colourOf(own4) >= 1 && colourOf(own4) <= 15
  const CHROME = STEEL_ | ((16 + 14 * 10 + 0) << 8)
  let chrome = 0
  if (greyCar) {
    for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < w - 1; x++) {
      const i = idxOf(x, y, z), k = out[i]
      if (!k || material(k) !== STEEL_ || !paint(k)) continue
      const sideways = open(x + 1, y, z) || open(x - 1, y, z) || open(x, y, z + 1) || open(x, y, z - 1)
      if (!sideways && !open(x, y + 1, z)) continue
      let byGlass = false
      for (let b = -1; b <= 1 && !byGlass; b++) for (let c = -1; c <= 1 && !byGlass; c++) for (let a = -1; a <= 1; a++) if (material(at(out, x + a, y + b, z + c)) === GLASS) { byGlass = true; break }
      const trimmed = byGlass || y < h * 0.35 || (x >= w * 0.9 && y < h * 0.5)
      if (lightOf(k) <= 3 && sideways && trimmed) { out[i] = CHROME; chrome++ }
      else if (lightOf(k) <= 9) { out[i] = own4; chrome++ }
    }
  }
  // The Marconi 3's side windows: a ledge of paint the scan drew across them a third of the way up (glass under it, the
  // pane a few cells in beside it), which read as a red bar through the windows, is glass, as its photos have it.
  if (id === 'saloon') {
    const ledge: number[] = []
    for (let y = 1; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = idxOf(x, y, z), k = out[i]
      if (!k || !paint(k) || material(out[idxOf(x, y - 1, z)]) !== GLASS) continue
      const inward = z < zc ? 1 : -1
      let pane = false
      for (let n = 1; n <= 7 && !pane; n++) if (material(at(out, x, y, z + inward * n)) === GLASS) pane = true
      if (pane) ledge.push(i)
    }
    for (const i of ledge) { out[i] = out[i - w * d]; panes++ }
  }
  // Wing mirrors: their caps the body's colour, as both cars' photos have them (the Richter K3's scanned black, which stayed
  // black on a white car). A mirror is what stands out past the door below it, beside where the slab was cut.
  let mirrors = 0
  if (slabX0 >= 0) {
    for (let y = Math.floor(h * 0.5); y < Math.floor(h * 0.85); y++) for (let x = Math.max(0, slabX0 - 4); x <= Math.min(w - 1, slabX1 + 4); x++) for (let z = 0; z < d; z++) {
      if (z >= baseL - 2 && z <= baseR + 2) continue
      const i = idxOf(x, y, z), k = out[i]
      if (!k || paint(k) || material(k) === GLASS || material(k) === LAMP || lightOf(k) < 9) continue
      out[i] = own4
      mirrors++
    }
  }
  // The Richter K3's twin grille: black slats in a chrome frame, the paint between the two, as the photos have them.
  let grille = 0
  if (id === 'suv') {
    const frontAt = (y: number, z: number) => { for (let x = w - 1; x >= w * 0.8; x--) if (out[idxOf(x, y, z)]) return x; return -1 }
    const slat = (k: number) => material(k) === ROOFING && colourOf(k) >= 13 && colourOf(k) <= 15
    for (const sideOf of [(z: number) => z < zc - 1, (z: number) => z > zc + 1]) {
      let y0 = h, y1 = -1, z0 = d, z1 = -1
      for (let y = Math.floor(h * 0.3); y <= Math.floor(h * 0.62); y++) for (let z = 0; z < d; z++) {
        if (!sideOf(z) || Math.abs(z - zc) > d * 0.3) continue
        const x = frontAt(y, z)
        if (x >= 0 && slat(out[idxOf(x, y, z)])) { y0 = Math.min(y0, y); y1 = Math.max(y1, y); z0 = Math.min(z0, z); z1 = Math.max(z1, z) }
      }
      if (y1 - y0 < 4 || z1 - z0 < 3) continue
      for (let y = y0 - 1; y <= y1 + 1; y++) for (let z = z0 - 1; z <= z1 + 1; z++) {
        const x = frontAt(y, z)
        if (x < 0) continue
        const i = idxOf(x, y, z), k = out[i]
        if (material(k) === LAMP || material(k) === GLASS) continue
        // A frame two cells thick, its corners rounded, as the photos' broad bright surrounds are.
        const fromY = Math.min(y - (y0 - 1), y1 + 1 - y), fromZ = Math.min(z - (z0 - 1), z1 + 1 - z)
        if (fromY + fromZ < 2) continue
        const next = fromY <= 1 || fromZ <= 1 || fromY + fromZ < 4 ? CHROME : slat(k) ? k : ROOFING | (12 << 8)
        if (next !== k) { out[i] = next; grille++ }
      }
    }
  }

  // The front's black trim (intakes, the lower grille) smoothed as the lamps are: a black cell with almost no black
  // round it on the skin is paint, and paint nearly ringed by black is black, so an intake is a shape, not a ragged
  // blot on a white car.
  {
    const dark = (k: number) => !!k && !paint(k) && material(k) !== LAMP && material(k) !== GLASS && lightOf(k) >= 11
    const skinAt = (x: number, y: number, z: number) => inBounds(x, y, z) && !!out[idxOf(x, y, z)] && FACES.some(([a, b, c]) => open(x + a, y + b, z + c))
    for (let pass = 0; pass < 2; pass++) {
      const src = Uint16Array.from(out)
      for (let y = 1; y < Math.floor(h * 0.45); y++) for (let z = 1; z < d - 1; z++) for (let x = Math.floor(w * 0.85); x < w - 1; x++) {
        const i = idxOf(x, y, z), k = src[i]
        if (!k || !skinAt(x, y, z) || (!dark(k) && !paint(k))) continue
        let darks = 0
        const tally = new Map<number, number>()
        for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (let a = -1; a <= 1; a++) {
          if (!a && !b && !c) continue
          const q = src[idxOf(x + a, y + b, z + c)]
          if (!q || !skinAt(x + a, y + b, z + c)) continue
          if (dark(q)) darks++
          tally.set(q, (tally.get(q) ?? 0) + 1)
        }
        const most = (want: (k: number) => boolean) => [...tally].filter(([q]) => want(q)).sort((p, q) => q[1] - p[1] || p[0] - q[0])[0]?.[0]
        if (dark(k) && darks <= 2 && most(paint)) out[i] = most(paint)
        else if (paint(k) && darks >= 11 && most(dark)) out[i] = most(dark)
      }
    }
  }

  // ── 5. Mirror-symmetrize exterior shell cleanly across its true centerline (preserving Richter K3 rear wiper) ──
  // Copy the cleaner side (left half z <= zc -> right half z > zc, since left side has cleaner continuous fender/A-pillar
  // geometry) across the exterior while keeping any asymmetric rear-glass wiper untouched.
  let symmetrized = 0
  const preSym = Uint16Array.from(out)
  for (let y = 0; y < h; y++) {
    for (let z = 0; z < d; z++) {
      if (z <= zc) continue
      const mz = mirrorSum - z
      if (mz < 0 || mz >= d) continue
      for (let x = 0; x < w; x++) {
        if (isSuvRearWiper(x, y, z) || isSuvRearWiper(x, y, mz)) continue
        const src = preSym[idxOf(x, y, mz)]
        const dstI = idxOf(x, y, z)
        if (out[dstI] !== src) { out[dstI] = src; symmetrized++ }
      }
    }
  }

  // ── 6. Gentle 1-voxel de-jagging of isolated surface teeth & notches + leak sealing ──
  // Removes stray 1-cell scan spikes on smooth curves (outside mirrors, rails, antennas, and badges) and fills
  // 1-cell surface dimples so smooth-normal curves flow cleanly without losing real creases.
  const outAir = outsideAir(out, size)
  const deJagDel: number[] = [], deJagAdd: number[][] = []
  for (let y = 6; y < h - 1; y++) {
    for (let z = 1; z < d - 1; z++) {
      for (let x = 1; x < w - 1; x++) {
        // Leave wing mirror caps & Richter K3 roof rails/antenna untouched.
        if (id === 'saloon' && x >= 115 && x <= 127 && y >= 37 && y <= 45) continue
        if (id === 'suv' && ((x >= 111 && x <= 122 && y >= 46 && y <= 56) || y >= 62)) continue
        if (isSuvRearWiper(x, y, z)) continue
        const i = idxOf(x, y, z), k = out[i]
        let f = 0, r = 0
        for (const [dx, dy, dz] of FACES) if (out[idxOf(x + dx, y + dy, z + dz)]) f++
        for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          if ((dx || dy || dz) && out[idxOf(x + dx, y + dy, z + dz)]) r++
        }
        if (k) {
          // Single-voxel protruding tooth on a panel (only 1 face neighbor and sparse 26-neighborhood).
          if (f === 1 && r <= 7 && material(k) !== LAMP) deJagDel.push(i)
        } else if (outAir[i]) {
          // Single-voxel concave dimple/notch surrounded on 4+ faces.
          if (f >= 4 || (f >= 3 && r >= 17)) {
            const fillK = mostAround(out, size, i, paint)
            if (fillK) deJagAdd.push([i, fillK])
          }
        }
      }
    }
  }
  for (const i of deJagDel) out[i] = 0
  for (const [i, k] of deJagAdd) out[i] = k


  const leaks = sealLeaks(out, size, paint)
  return { kinds: out, slabRemoved, specks, evened, lampsNeutral, panes, chrome, grille, mirrors, symmetrized, leaks }
}

/** The outside air of a look, filled from round it, in a grid a cell wider each way: [air, W, D, H]. */
function airRound(kinds: Uint16Array<ArrayBuffer>, [w, h, d]: Vec3): [air: Uint8Array<ArrayBuffer>, W: number, D: number, H: number] {
  const W = w + 2, D = d + 2, H = h + 2, sy = W * D, air = new Uint8Array(W * D * H), queue = new Int32Array(W * D * H)
  const solid = (x: number, y: number, z: number) => x > 0 && y > 0 && z > 0 && x <= w && y <= h && z <= d && kinds[x - 1 + w * (z - 1 + d * (y - 1))] !== 0
  let head = 0, tail = 0
  air[0] = 1; queue[tail++] = 0
  while (head < tail) {
    const i = queue[head++], x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / sy)
    for (const [nx, ny, nz] of [[x - 1, y, z], [x + 1, y, z], [x, y - 1, z], [x, y + 1, z], [x, y, z - 1], [x, y, z + 1]]) {
      if (nx < 0 || ny < 0 || nz < 0 || nx >= W || ny >= H || nz >= D || solid(nx, ny, nz)) continue
      const j = nx + W * (nz + D * ny)
      if (!air[j]) { air[j] = 1; queue[tail++] = j }
    }
  }
  return [air, W, D, H]
}

/**
 * A shelf car's outside look left as its skin alone, where a finer look has its inside. The bench filled the look
 * with what it guessed lay within: panes behind panes, slabs behind the glass. Through tinted windows they showed as
 * slats and patches. Kept: every cell within `deep` cells of the outside air; but nothing that is not glass straight
 * behind a pane of the skin. What is kept and does not touch the outside air is made the skin's dark lining.
 */
export function hollowShell(kinds: Uint16Array<ArrayBuffer>, size: Vec3, deep = 2) {
  const [w, h, d] = size, [air, W, D, H] = airRound(kinds, size), out = Uint16Array.from(kinds), GLASS = 11, LAMP = 15, LINING = 14 | (14 << 8)
  const depth = new Uint8Array(w * h * d)
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = x + w * (z + d * y)
    if (!kinds[i]) continue
    let near = deep + 1
    for (let b = -deep; b <= deep; b++) for (let c = -deep; c <= deep; c++) for (let a = -deep; a <= deep; a++) {
      const reach = Math.max(Math.abs(a), Math.abs(b), Math.abs(c))
      if (reach < near && air[x + 1 + a + W * (z + 1 + c + D * (y + 1 + b))]) near = reach
    }
    depth[i] = near
  }
  let removed = 0, lined = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = x + w * (z + d * y)
    if (!kinds[i]) continue
    let gone = depth[i] > deep
    if (!gone && depth[i] > 1 && (kinds[i] & 15) !== GLASS) {
      for (const [a, b, c] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const px = x + a, py = y + b, pz = z + c
        if (px < 0 || py < 0 || pz < 0 || px >= w || py >= h || pz >= d) continue
        const j = px + w * (pz + d * py)
        if (depth[j] === 1 && (kinds[j] & 15) === GLASS) gone = true
      }
    }
    if (gone) { out[i] = 0; removed++ }
    // What is left behind the skin is its lining: dark, as the inside of a pillar or a door is, and not the body's
    // paint, which showed through the windows as a second car within the first.
    else if (depth[i] > 1 && (kinds[i] & 15) !== GLASS && (kinds[i] & 15) !== LAMP) { out[i] = LINING; lined++ }
  }
  return { kinds: out, removed, lined }
}

/**
 * Clips a finer look of a car's inside (`look[1..]`, 1.25 cm cells) to within its polished outside look (`look[0]`).
 * The outside is drawn with its corners moved onto the surface its cells were cut from (page/fine.ts, #257), as much
 * as a cell and a half in where it curves, and the inside is a look of its own: whatever of the inside lies within
 * `deep` of the outside look's cells of the outside air, beside it or above it, would stand through the skin (a door's
 * card through the shoulder under its window, a parcel shelf through the rear pane), and is cut. Air below does not
 * count: the floor stays.
 */
export function clipInteriorToShell(interior: LookPart, shell: LookPart, deep = 2) {
  const [w1, h1, d1] = interior.size, [w0, h0, d0] = shell.size
  const out = Uint16Array.from(interior.kinds), [air, W, D, H] = airRound(shell.kinds, shell.size)
  // Which of the shell's cells are within `deep` of that air, beside or above.
  const near = new Uint8Array(w0 * h0 * d0)
  for (let y = 0; y < h0; y++) for (let z = 0; z < d0; z++) for (let x = 0; x < w0; x++) {
    let found: number | boolean = 0
    for (let b = 0; b <= deep && !found; b++) for (let c = -deep; c <= deep && !found; c++) for (let a = -deep; a <= deep && !found; a++) {
      const px = x + 1 + a, py = y + 1 + b, pz = z + 1 + c
      found = px < 0 || pz < 0 || px >= W || py >= H || pz >= D || air[px + W * (pz + D * py)]
    }
    near[x + w0 * (z + d0 * y)] = found ? 1 : 0
  }
  let clipped = 0
  for (let y1 = 0; y1 < h1; y1++) {
    const y0 = Math.floor(((y1 + 0.5) / interior.per + interior.low[1] - shell.low[1]) * shell.per)
    for (let z1 = 0; z1 < d1; z1++) {
      const z0 = Math.floor(((z1 + 0.5) / interior.per + interior.low[2] - shell.low[2]) * shell.per)
      for (let x1 = 0; x1 < w1; x1++) {
        const i1 = x1 + w1 * (z1 + d1 * y1)
        if (!out[i1]) continue
        const x0 = Math.floor(((x1 + 0.5) / interior.per + interior.low[0] - shell.low[0]) * shell.per)
        if (x0 < 0 || y0 < 0 || z0 < 0 || x0 >= w0 || y0 >= h0 || z0 >= d0 || near[x0 + w0 * (z0 + d0 * y0)]) { out[i1] = 0; clipped++ }
      }
    }
  }
  return { kinds: out, clipped }
}

/**
 * How much lower and narrower the kept shelf cars stand than the bench made them (`squash`): the saloon is 1.44 m tall
 * for its 4.69 m and came 1.50 m; the SUV is 1.68 m tall and 1.89 m wide (without its mirrors) for its 4.71 m and came
 * 1.78 m and 1.93 m. (The saloon's width was right, once the slab the bench left under its mirrors was cut.)
 */
export const SHELF_SCALE: Record<'saloon' | 'suv', [tall: number, wide: number]> = { saloon: [0.96, 1], suv: [0.945, 0.98] }

/**
 * A look's cells brought to another height and width, its length kept: about `ground` (the row its wheels stand on,
 * which may lie below the look) and about `middle` (the plane its two sides mirror in), both in its own cells, by
 * `tall` and `wide` (under 1: lower, narrower). The look keeps its size, so nothing that says where it lies changes.
 * Each cell takes the cell its middle came from; where that is air it takes the other cell that came to lie in it,
 * if that is near half of it, so that nothing a cell thick is lost between two rows (a pane, a lip).
 *
 * The kept saloon and SUV need it (#257): the sheets they were made from drew both cars about a twentieth short for
 * their height, and the bench set them to their true length, so they stood a twentieth too tall, and the saloon
 * read as the taller car its maker also sells.
 */
export function squash(kinds: Uint16Array<ArrayBuffer>, [w, h, d]: number[], tall: number, wide: number, ground: number, middle: number) {
  const out = new Uint16Array(kinds.length)
  // The cell a stretch of the new look came from (its ends as they lay before), and the other it came from if that
  // was near half of it: a cell a share of 0.45 or more of the stretch is never the lesser share of both the
  // stretches it lies in, so nothing a cell thick is lost; and a cell is not taken for a sliver of it.
  const from = (lo: number, hi: number) => {
    const mid = Math.floor((lo + hi) / 2), other = Math.floor(lo) === mid ? Math.ceil(hi) - 1 : Math.floor(lo)
    const share = other < mid ? (mid - lo) / (hi - lo) : (hi - mid - 1) / (hi - lo)
    return other !== mid && share >= 0.45 ? [mid, other] : [mid]
  }
  // Across the car the cells are counted from its middle outward, so that the two sides come out alike: a column
  // and its twin take the columns that were twins. (Where the middle is neither at the edge of a cell nor at the
  // middle of one, as a body's may be, they are counted from the low side.)
  const whole = Math.abs(middle - Math.round(middle)) < 1e-6, half = Math.abs(middle * 2 - Math.round(middle * 2)) < 1e-6 && !whole, e = whole ? 0 : 0.5
  const cols: number[][] = []
  for (let z = 0; z < d; z++) {
    if (!whole && !half) { cols.push(from(middle + (z - middle) / wide, middle + (z + 1 - middle) / wide)); continue }
    const t = z + 0.5 - middle, side = t < 0 ? -1 : 1, j = Math.round(Math.abs(t) - 0.5 + e)
    cols.push(from((j - e) / wide + e, (j + 1 - e) / wide + e).map((k) => Math.round(middle - 0.5 + side * (k + 0.5 - e))))
  }
  for (let y = 0; y < h; y++) {
    const rows = from(ground + (y - ground) / tall, ground + (y + 1 - ground) / tall)
    for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      let k = 0
      for (const sy of rows) for (const sz of cols[z]) if (!k && sy >= 0 && sz >= 0 && sy < h && sz < d) k = kinds[x + w * (sz + d * sy)]
      out[x + w * (z + d * y)] = k
    }
  }
  return out
}

// standingOut extracted to sf/standing-out.ts and re-exported above.

/**
 * A shelf car's wing mirrors made again. The bench made each from two or three views of a thing eight cells across:
 * a heap of cells on a ragged arm, with loose cells beside it, which no smoothing makes a mirror. What stands out
 * from the car's side at its windows' height, well clear of where the side is before and behind it, is taken away,
 * and in its place and to its size a housing is set, rounded, flat behind where its glass is, on a short arm to the
 * door: the same either side. `paintKind` is what it is made of (the picture laid over it draws the rest).
 * Gives the cells and what was found: { kinds, box: [x0, x1, y0, y1, tip, root] } (null where no mirror was found).
 */
export function wingMirrors(kinds: Uint16Array<ArrayBuffer>, [w, h, d]: Vec3, paintKind: number) {
  const out = Uint16Array.from(kinds), at = (x: number, y: number, z: number) => x + w * (z + d * y), found = standingOut(kinds, [w, h, d])
  if (found[0].length < 20 || found[1].length < 20) return { kinds: out, box: null }
  // One mirror for both sides: the box of what was found, both sides together.
  const all = [...found[0], ...found[1]], tip = Math.min(...all.map((c) => c[2]))
  // Its housing is the part that stands furthest out; the rest is its arm and what the bench left beside it.
  const outer = all.filter((c) => c[2] <= tip + 3), mean = (k: number) => outer.reduce((s, c) => s + c[k], 0) / outer.length
  const cx = mean(0), cy = mean(1), root = Math.round(all.reduce((s, c) => s + c[3], 0) / all.length)
  const x0 = Math.min(...all.map((c) => c[0])), x1 = Math.max(...all.map((c) => c[0])), y0 = Math.min(...all.map((c) => c[1])), y1 = Math.max(...all.map((c) => c[1]))
  const hz = Math.max(3.5, Math.min(4.5, (root - tip) * 0.55)), hy = 2.75, hx = 3, cz = tip + hz
  for (const low of [true, false]) for (const [x, y, t] of found[low ? 0 : 1]) out[at(x, y, low ? t : d - 1 - t)] = 0
  // It stands on the door's shoulder below it, sunk in so that the two are one thing and it lies where the sheet
  // drew it (across the foot of the window): the shoulder is the highest of what is left under where it will be.
  let sill = 0
  for (const low of [true, false]) for (let x = Math.floor(cx - hx); x <= Math.ceil(cx + hx); x++) for (let t = Math.floor(tip); t < root - 1; t++) for (let y = Math.floor(cy + hy); y > sill; y--) if (x >= 0 && x < w && out[at(x, y, low ? t : d - 1 - t)]) { sill = y; break }
  const my = Math.max(cy, sill + 1.75)
  for (const low of [true, false]) {
    const zOf = (t: number) => (low ? t : d - 1 - t)
    for (let y = Math.floor(my - hy - 1); y <= Math.ceil(my + hy + 1); y++) for (let x = Math.floor(cx - hx - 1); x <= Math.ceil(cx + hx + 1); x++) for (let t = Math.max(0, Math.floor(tip)); t <= root + 2; t++) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue
      const px = x + 0.5 - cx, py = y + 0.5 - my, pz = t + 0.5 - cz
      // The housing: rounded, cut flat behind where its glass is.
      const housing = Math.abs(px / hx) ** 2.6 + Math.abs(py / hy) ** 2.6 + Math.abs(pz / hz) ** 2.6 <= 1 && px > -hx * 0.62
      // Its arm: from within the housing to the door, the lower half of its height, so that no slit is left under it.
      const arm = t + 0.5 > cz && py <= 0.5 && py > -hy && Math.abs(px) <= 2.2 && px > -hx * 0.62
      if ((housing || arm) && !out[at(x, y, zOf(t))]) out[at(x, y, zOf(t))] = paintKind
    }
  }
  return { kinds: out, box: [x0, x1, y0, y1, tip, root] }
}

/**
 * A look's small pockets filled. The page smooths the faces the outside air reaches (page/fine.ts), and takes air
 * walled by cells on four sides or more as stopping it: a face onto a pocket shut in behind such a hole is drawn as
 * the square it is, a raw cell on a smooth panel. Every part of the air that is shut in so, but the largest (the
 * cabin), is filled with what stands beside it, and leaks across edges are sealed. Gives { kinds, filled, leaks }.
 */
export function fillPockets(kinds: Uint16Array<ArrayBuffer>, [w, h, d]: Vec3) {
  const W = w + 2, H = h + 2, D = d + 2, N = W * H * D, sy = W * D, wall = new Uint8Array(N), out = Uint16Array.from(kinds)
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if (kinds[x + w * (z + d * y)]) wall[x + 1 + W * (z + 1 + D * (y + 1))] = 1
  const holes: number[] = []
  for (let y = 1; y <= h; y++) for (let z = 1; z <= d; z++) for (let x = 1; x <= w; x++) {
    const i = x + W * (z + D * y)
    if (!wall[i] && (wall[i - 1] & 1) + (wall[i + 1] & 1) + (wall[i - W] & 1) + (wall[i + W] & 1) + (wall[i - sy] & 1) + (wall[i + sy] & 1) >= 4) holes.push(i)
  }
  for (const i of holes) wall[i] = 3
  const air = new Uint8Array(N), queue = new Int32Array(N)
  let head = 0, tail = 0
  air[0] = 1; queue[tail++] = 0
  const round = (i: number) => { const x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / sy), r = []; if (x > 0) r.push(i - 1); if (x < W - 1) r.push(i + 1); if (z > 0) r.push(i - W); if (z < D - 1) r.push(i + W); if (y > 0) r.push(i - sy); if (y < H - 1) r.push(i + sy); return r }
  while (head < tail) { const i = queue[head++]; for (const j of round(i)) if (!wall[j] && !air[j]) { air[j] = 1; queue[tail++] = j } }
  // (A hole the outside air stands beside is the outside's, as the page has it.)
  const shut = (i: number) => wall[i] !== 1 && !air[i] && !(wall[i] === 3 && round(i).some((j) => air[j]))
  const seen = new Uint8Array(N), parts: number[][] = []
  for (let s = 0; s < N; s++) {
    if (seen[s] || !shut(s)) continue
    const part = [s]
    seen[s] = 1
    for (let k = 0; k < part.length; k++) for (const j of round(part[k])) if (!seen[j] && shut(j)) { seen[j] = 1; part.push(j) }
    parts.push(part)
  }
  parts.sort((a, b) => b.length - a.length)
  let filled = 0
  for (const part of parts.slice(1)) for (const i of part) {
    const x = i % W - 1, z = Math.floor(i / W) % D - 1, y = Math.floor(i / sy) - 1, k = mostAround(kinds, [w, h, d], x + w * (z + d * y))
    if (k) { out[x + w * (z + d * y)] = k; filled++ }
  }
  // (And where the air within still touches the outside air across an edge, as a thin wall of lining may leave it.)
  return { kinds: out, filled, leaks: sealLeaks(out, [w, h, d]) }
}

/**
 * What a shelf car's sheet drew on the ground under it taken away: the bench carved each tyre's shadow as a plate of
 * cells a few centimetres thick lying before and behind the tyre. Below a car's floor (the lowest `rows` rows of its
 * look) only its tyres stand: a cell there further along the car from every wheel's middle (`feet`, in the look's
 * cells) than a tyre of `radius` reaches at that height is taken away. Gives { kinds, cleared }.
 */
export function groundClear(kinds: Uint16Array<ArrayBuffer>, [w, h, d]: Vec3, feet: number[], radius = 14, rows = 4) {
  const out = Uint16Array.from(kinds)
  let cleared = 0
  for (let y = 0; y < Math.min(rows, h); y++) {
    const reach = Math.sqrt(Math.max(0, radius * radius - (radius - y - 0.5) ** 2)) + 1
    for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = x + w * (z + d * y)
      if (out[i] && !feet.some((f) => Math.abs(x + 0.5 - f) <= reach)) { out[i] = 0; cleared++ }
    }
  }
  return { kinds: out, cleared }
}
