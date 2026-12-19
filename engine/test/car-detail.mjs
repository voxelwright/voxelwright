// A kept car's detail atlas (#257, sf/detail.mjs), without a page.
//
// The owner sent the kept Marconi 3 and Richter K3 back twice: jagged, raw and unpolished as cells; then, polished, with the finer
// detail of the photos they were made from lost. That detail cannot be kept in cells of 2.5 cm, so the sheet a car was
// made from is laid over its look as a picture. Held here, on a small car made for it (a body, a cabin of glass, a
// seam down its door, lamps at its nose, and each fault the bench leaves put in on purpose) and on the shelf's two
// cars where this machine has them:
//
//   - a PNG written and read again is the same picture;
//   - the sheet's five views are found and named by what they show, and each agrees with the look's outline;
//   - paint is the engine's (nothing of the sheet's shade is drawn over it) but for its seams, which are drawn where
//     the sheet has them, four texels to a cell: on cells alone a seam is a stair a cell wide, or is lost;
//   - a lamp is in the picture and in its map of lamps, and a lamp cell stays only within its lens: one the picture
//     has as paint would show at the lamp's edge, and is paint;
//   - glass is glass to the foot of its window: the skin the bench stands up before the lower half of a pane is taken
//     away, the pane's edge is the picture's, and the pane is brought out flush with its frame;
//   - a pane has a black band round it and is clear within; a blot on the paint is not a seam; a lamp's edge has none
//     of the paint's colour in it; a reflector low in a bumper is drawn and does not light;
//   - a cell of trim that the picture has as paint is paint, and the car stays the same either side;
//   - the shelf's cars: their cabins stay shut with the skin hollowed and the fins cut, and the library carries the atlas.
//
//   - and, where the assembler's Python is (#2096): orthographic views of a sloped, curved tail carry a lamp painted on
//     them to the atlas within 2 mm (a pinhole view of the same car does not), and the mask's contour snap runs without a GPU.
//
//   node test/car-detail.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { outsideAir } from '../page/car-sculpt.ts'
import { read } from '../make/cells.mjs'
import { cutSheet, DETAIL_SIZE, detailOf, readPng, writePng } from '../sf/detail.mjs'
import { BRANDS, loadBadge, stampAtlasBadge } from '../sf/badges.mjs'
import { cleanShell, hollowShell, paintOf, polishShelfCar } from '../sf/sculpt-cars.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const GLASS = 11, STEEL = 12, LAMP = 15, PAINT = STEEL | (20 << 8), TRIM = STEEL | (14 << 8), PANE = GLASS | (13 << 8), LENS = LAMP | (2 << 8)
/** The atlas's texel at a cell of a view's slot (its middle), and its lamp and pane shares there. */
const SLOT = { right: [0, 0], left: [0, 328], top: [0, 656], front: [1032, 0], rear: [1032, 328] }
const texel = (rgba, view, u, v, a = 2, b = 2) => { const o = ((SLOT[view][1] + v * 4 + b) * DETAIL_SIZE[0] + SLOT[view][0] + u * 4 + a) * 4; return rgba.subarray(o, o + 4) }
const mapped = (rgba, view, u, v) => { const o = ((656 + SLOT[view][1] / 4 + v) * DETAIL_SIZE[0] + 1032 + SLOT[view][0] / 4 + u) * 4; return { lamp: rgba[o] / 255, pane: rgba[o + 1] / 255 } }
/** How many cells stand before the car's own glass (or the cell or two of trim it wears) across a gap of the outside air, where a side has a window. */
const fins = (kinds, [w, h, d], windows) => {
  const air = outsideAir(kinds, [w, h, d])
  let n = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const i = x + w * (z + d * y)
    if (!kinds[i] || !windows(x, y, z)) continue
    const inward = z >= d / 2 ? -1 : 1
    let t = 1, gap = 0
    while (t <= 2 && kinds[i + inward * t * w]) t++
    while (gap < 6 && z + inward * (t + gap) >= 0 && z + inward * (t + gap) < d && !kinds[i + inward * (t + gap) * w] && air[i + inward * (t + gap) * w]) gap++
    let far = t + gap
    while (far < t + gap + 2 && z + inward * far >= 0 && z + inward * far < d && kinds[i + inward * far * w] && (kinds[i + inward * far * w] & 15) !== GLASS) far++
    const end = z + inward * far
    if (gap >= 1 && end >= 0 && end < d && (kinds[i + inward * far * w] & 15) === GLASS) n++
  }
  return n
}

console.log('a PNG written and read again')
{
  const w = 37, h = 23, data = new Uint8Array(w * h * 4)
  for (let i = 0; i < data.length; i++) data[i] = (i * 2654435761) >>> 24
  const back = readPng(writePng(w, h, data))
  check(back.width === w && back.height === h && back.data.every((v, i) => v === data[i]), `is the same picture (${w} x ${h}, every byte)`)
}

// ── A small car and its sheet ──
// 40 x 16 x 20 cells, front toward +x: a body 10 high, a cabin of glass on it (set in 3 cells, as the bench sets a
// pane), a roof, lamps at its nose, a cell of trim on its door; and a fin of skin before the lower three rows of each
// side window, a gap of a cell behind it, as the bench leaves one.
const W = 40, H = 16, D = 20, PX = 6
const car = () => {
  const k = new Uint16Array(W * H * D), set = (x, y, z, v) => { k[x + W * (z + D * y)] = v }
  for (let y = 0; y < 10; y++) for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) set(x, y, z, PAINT)
  for (let y = 10; y < 16; y++) for (let z = 3; z < D - 3; z++) for (let x = 4; x < 24; x++) {
    const wall = z === 3 || z === D - 4 || x === 4 || x === 23
    if (y === 15) set(x, y, z, PAINT); else if (wall) set(x, y, z, PANE)
  }
  for (let y = 10; y < 13; y++) for (const z of [0, 1, D - 2, D - 1]) for (let x = 4; x < 24; x++) set(x, y, z, PAINT)
  for (let y = 5; y < 8; y++) for (const z of [2, 3, 4, 5, D - 6, D - 5, D - 4, D - 3]) set(W - 1, y, z, LENS)
  for (const z of [3, D - 4]) set(W - 1, 8, z, LENS)                      // a lamp cell above the lens, where the sheet has paint
  for (const z of [0, D - 1]) set(30, 5, z, TRIM)
  return k
}
/** The sheet (what a photograph would show: the window to its foot, no fin) and its material map, five views on a see-through ground. */
const sheets = () => {
  const SW = 640, SH = 440, sheet = new Uint8Array(SW * SH * 4), mats = new Uint8Array(SW * SH * 4)
  const put = (img, x, y, c) => { const o = (y * SW + x) * 4; img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; img[o + 3] = 255 }
  const RED = [150, 20, 24], MAP = { paint: [255, 0, 0], glass: [0, 0, 255], lamp: [255, 255, 255] }
  // A view: for each cell across and up, what is there ('' for none); `at` gives the pixel of its cell (0, 0) at its foot.
  const view = (x0, y0, across, up, what, seam) => {
    for (let v = 0; v < up; v++) for (let u = 0; u < across; u++) {
      const is = what(u, v)
      if (!is) continue
      for (let b = 0; b < PX; b++) for (let a = 0; a < PX; a++) {
        const px = x0 + u * PX + a, py = y0 + (up - 1 - v) * PX + b
        const dark = seam?.(u, v, a)
        // (A lamp's outermost pixels are lamp and paint mixed, as a photograph has an edge.)
        const lamp = (du, dv) => what(u + du, v + dv) === 'lamp'
        const edge = is === 'lamp' && ((a === 0 && !lamp(-1, 0)) || (a === PX - 1 && !lamp(1, 0)) || (b === 0 && !lamp(0, 1)) || (b === PX - 1 && !lamp(0, -1)))
        put(sheet, px, py, is === 'glass' ? [30, 40, 50] : is === 'lamp' ? (edge ? [192, 130, 134] : [235, 240, 245]) : dark ? [40, 6, 8] : RED)
        put(mats, px, py, MAP[is])
      }
    }
  }
  // From the side: the body, the cabin's glass and roof; its lamps at the nose; a seam down the door at x = 15.
  const side = (flip) => (u, v) => { const x = flip ? W - 1 - u : u; return v < 10 ? (x === W - 1 && v >= 5 && v < 8 ? 'lamp' : 'paint') : x >= 4 && x < 24 ? (v === 15 ? 'paint' : 'glass') : '' }
  // (And a blot on the door, the shade of something mirrored in it: dark as a seam is, and no line.)
  const seam = (flip) => (u, v, a) => { const x = flip ? W - 1 - u : u; return (x === 15 && v < 10 && a >= 2 && a < 4) || (x === 34 && v === 3 && a >= 1 && a < 5) }
  view(20, 20, W, H, side(true), seam(true))                // left: its front to the left
  view(340, 20, W, H, side(false), seam(false))             // right: its front to the right
  const end = (front) => (u, v) => (v < 10 ? (front && v >= 5 && v < 8 && ((u >= 2 && u < 6) || (u >= D - 6 && u < D - 2)) ? 'lamp' : 'paint') : u >= 3 && u < D - 3 ? (v === 15 ? 'paint' : 'glass') : '')
  view(100, 150, D, H, end(true))
  // (The rear has a reflector low in its bumper, which the map calls a lamp as it does the lamps.)
  view(420, 150, D, H, (u, v) => (v === 1 && u >= 4 && u < 7 ? 'lamp' : end(false)(u, v)))
  view(200, 290, W, D, (u, v) => (u >= W - 24 && u < W - 4 && v >= 3 && v < D - 3 ? 'paint' : 'paint'))   // from above, its front to the left
  return { sheet: { width: SW, height: SH, data: sheet }, mats: { width: SW, height: SH, data: mats } }
}

console.log('a small car and its sheet')
{
  const kinds = car(), size = [W, H, D], { sheet, mats } = sheets(), paint = (k) => k === PAINT
  const views = cutSheet(sheet)
  check(views.left.x0 < views.right.x0 && views.front.x0 < views.rear.x0 && views.top.y0 > views.front.y0 && views.left.w === W * PX && views.front.w === D * PX && views.top.h === D * PX,
    `its five views are found and named: sides ${views.left.w} x ${views.left.h} at ${views.left.x0} and ${views.right.x0}, ends ${views.front.w} x ${views.front.h}, from above ${views.top.w} x ${views.top.h}`)
  const windows = (x, y) => x >= 4 && x < 24 && y >= 10 && y < 15
  const before = fins(kinds, size, windows)
  const made = detailOf({ kinds, size, sheet, mats, paint })
  check(Object.values(made.fit).every((v) => v >= 0.9), `each view agrees with the look's outline (${Object.entries(made.fit).map(([k, v]) => `${k} ${v}`).join(', ')})`)
  const back = readPng(made.png)
  check(back.width === DETAIL_SIZE[0] && back.height === DETAIL_SIZE[1] && back.data.every((v, i) => v === made.rgba[i]), `its atlas is a PNG of ${DETAIL_SIZE.join(' x ')}`)
  // Paint, and the seam in it: on the door of the right side (rows 1..8), the seam's column and every other.
  let seamed = 0, seamRows = 0, clear = 0, door = 0
  for (let y = 1; y < 9; y++) {
    seamRows++
    let line = 0
    for (let a = 0; a < 4; a++) line = Math.max(line, texel(made.rgba, 'right', 15, y, a)[3])
    if (line >= 100) seamed++
    for (let x = 6; x < 36; x++) { if (Math.abs(x - 15) < 2 || x === 30) continue; for (let a = 0; a < 4; a++) { door++; if (texel(made.rgba, 'right', x, y, a)[3] === 0) clear++ } }
  }
  check(seamed === seamRows, `the door's seam is drawn where the sheet has it (${seamed} of ${seamRows} rows)`)
  check(clear === door, `and nothing else is drawn over its paint (${clear} of ${door} texels clear)`)
  // Its lamps: drawn, in the map of lamps, and the lamp cell outside the lens made paint.
  const lit = [2, 3, 4, 5].every((z) => texel(made.rgba, 'front', z, 6)[3] === 255 && texel(made.rgba, 'front', z, 6)[0] > 200 && mapped(made.rgba, 'front', z, 6).lamp === 1)
  let lamps = 0
  for (const k of made.kinds) if ((k & 15) === LAMP) lamps++
  check(lit && mapped(made.rgba, 'front', 10, 6).lamp === 0 && lamps === 24 && made.counts.unlamp === 2 && made.kinds[W - 1 + W * (3 + D * 8)] === PAINT,
    `its lamps are in the picture and its map of lamps, and a lamp cell stays only within a lens (${lamps} stay, ${made.counts.unlamp} outside one made paint)`)
  // Its glass: the fins gone, the pane seen to its foot, drawn by the picture at its edge with trim round it.
  const after = fins(made.kinds, size, windows)
  check(before === 240 && made.counts.cut === 240 && after === 0, `the skin stood before its windows is taken away (${before} cells before, ${made.counts.cut} cut, ${after} after)`)
  const k = (x, y, z) => made.kinds[x + W * (z + D * y)]
  // (And flush with its frame: the pane was set in three cells from the door's face, a wall three cells deep at its
  // foot. Now it leans from the door's face at its foot to the roof's edge, set in three, at its head.)
  check((k(12, 12, 3) & 15) === GLASS && (k(12, 10, 1) & 15) === GLASS && (k(12, 12, 2) & 15) === GLASS && k(12, 14, 1) === 0 && mapped(made.rgba, 'right', 12, 10).pane === 1 && texel(made.rgba, 'right', 12, 10)[3] === 255 && made.counts.flush >= 500,
    `a window is glass to its foot, and flush with its frame (${made.counts.flush} cells of glass laid before the pane, ${made.counts.unglass} at its edges made trim or paint)`)
  // The pane's black band: black at its edge, and the dark of a tinted window in its middle (the page tells them by
  // the green), so that the stair where glass meets what is not glass lies under one band with the picture's edges.
  const foot = texel(made.rgba, 'right', 12, 10, 2, 1), within = texel(made.rgba, 'right', 12, 12)
  check(foot[1] <= 14 && foot[3] === 255 && within[1] >= 45 && within[3] === 255, `a pane has a black band round it and is clear within (green ${foot[1]} a texel from its foot, ${within[1]} at its middle)`)
  // A lamp's edge on the sheet is lamp and paint mixed: drawn as it is, a rim of the car's first colour on a repaint.
  let rim = 0, red = 0
  for (let y = 4; y < 9; y++) for (let z = 1; z < 7; z++) for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) { const t = texel(made.rgba, 'front', z, y, a, b); if (t[3] >= 30) { rim++; if (t[0] - t[1] > 30) red++ } }
  check(rim > 150 && red === 0, `a lamp's edge is the lamp's colour, less of it, and none of the paint's (${red} of ${rim} texels reddish)`)
  // A reflector low in the bumper is drawn and does not light.
  check(mapped(made.rgba, 'rear', 5, 1).lamp === 0 && texel(made.rgba, 'rear', 5, 1)[3] === 255 && texel(made.rgba, 'rear', 5, 1)[0] > 200, 'a reflector low in its bumper is drawn, and is not in the map of lamps')
  check(k(30, 5, 0) === PAINT && k(30, 5, D - 1) === PAINT && made.counts.paint >= 2, `a cell of trim the picture has as paint is paint (${made.counts.paint})`)
  let odd = 0
  for (let y = 0; y < H; y++) for (let z = 0; z < D / 2; z++) for (let x = 0; x < W; x++) if (k(x, y, z) !== k(x, y, D - 1 - z)) odd++
  check(odd === 0, `the car is the same either side (${odd} cells differ)`)
}

console.log(`fictional brand badges (${BRANDS.length} brands)`)
{
  const uiBrandsDir = join(here, 'page', 'brands')
  for (const brand of BRANDS) {
    const b = loadBadge(brand)
    let opaque = 0
    for (let i = 0; i < b.width * b.height; i++) if (b.data[i * 4 + 3] >= 200) opaque++
    const cornersClear = [0, b.width - 1, (b.height - 1) * b.width, b.height * b.width - 1].every((i) => b.data[i * 4 + 3] === 0)
    // Badges are square RGBA at 128 or 256 (all 9 shipped brands are 256 x 256).
    check((b.width === 128 || b.width === 256) && b.width === b.height && opaque > 2500 && cornersClear, `${brand}: ${b.width}x${b.height} square RGBA badge loads with clean transparent corners (${opaque} opaque px)`)
    const atlas = new Uint8Array(DETAIL_SIZE[0] * DETAIL_SIZE[1] * 4)
    const stampedFront = stampAtlasBadge(atlas, DETAIL_SIZE[0], 'front', 320, 240, b, 160, 120, 20)
    const stampedRear = stampAtlasBadge(atlas, DETAIL_SIZE[0], 'rear', 320, 240, b, 160, 120, 20)
    const stampedTop = stampAtlasBadge(atlas, DETAIL_SIZE[0], 'top', 720, 320, b, 680, 160, 20)
    check(stampedFront > 80 && stampedRear > 80 && stampedTop > 80, `${brand}: stamps cleanly onto front (${stampedFront}), rear (${stampedRear}), and top (${stampedTop}) slots`)
    check(existsSync(join(uiBrandsDir, `${brand}-icon.webp`)) && existsSync(join(uiBrandsDir, `${brand}-badge.webp`)), `${brand}: UI icon and 3D badge WebP assets present in engine/page/brands/`)
  }
}

// ── The shelf's cars, where this machine has them and their sheets ──
console.log('the shelf\'s cars')
{
  const shelf = join(homedir(), '.village', 'engine', 'kept-cars', 'shelf'), ids = { saloon: '1cb43f52cfc96e74e974e0a7', suv: '3fa7e950af55009f59480a4c' }
  const have = Object.entries(ids).filter(([, hash]) => ['.json', '.sheet.png', '.materials.png'].every((end) => existsSync(join(shelf, hash + end))))
  if (!have.length) console.log('  (none on this machine: nothing held)')
  for (const [id, hash] of have) {
    const t = read(JSON.parse(readFileSync(join(shelf, `${hash}.json`), 'utf8')).made, { joined: true }), o = t.living.look[0], paint = paintOf(o.kinds)
    const polished = polishShelfCar(id, cleanShell(o.kinds, o.size, paint).kinds, o.size, paint).kinds, [w, h, d] = o.size
    const feet = [...new Set(t.living.motor.feet.map((f) => (f.at[0] - o.low[0]) * o.per))], began = Date.now()
    const made = detailOf({ kinds: polished, size: o.size, sheet: readPng(readFileSync(join(shelf, `${hash}.sheet.png`))), mats: readPng(readFileSync(join(shelf, `${hash}.materials.png`))), paint, feet }), took = Date.now() - began
    check(Object.values(made.fit).every((v) => v >= 0.92) && took < 15000, `${id}: each view agrees with its outline (${Object.entries(made.fit).map(([k, v]) => `${k} ${v}`).join(', ')}), made in ${took} ms`)
    // Its windows by the picture: where a side's map of panes has a whole cell of glass.
    const windows = (x, y, z) => mapped(made.rgba, z >= d / 2 ? 'right' : 'left', x, y).pane >= 0.5
    const before = fins(polished, o.size, windows), after = fins(made.kinds, o.size, windows)
    check(before > 100 && after === 0, `${id}: the skin stood before its side windows is taken away (${before} cells before, ${after} after)`)
    // Its seams: paint darkened in thin lines, a few of its texels in a hundred, and the rest of it left to the engine.
    let paintTexels = 0, seams = 0, lamps = 0
    for (const view of ['right', 'left']) for (let y = 0; y < h * 4; y++) for (let x = 0; x < w * 4; x++) { const a = made.rgba[((SLOT[view][1] + y) * DETAIL_SIZE[0] + x) * 4 + 3]; if (a < 250) { paintTexels++; if (a >= 60) seams++ } }
    for (const view of ['front', 'rear']) for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) if (mapped(made.rgba, view, z, y).lamp >= 0.5) lamps++
    const share = seams / paintTexels
    // (Thin: a seam's texel has paint left clear within two texels of it, across it or along it. A shade is not drawn.)
    const alpha = (view, x, y) => made.rgba[((SLOT[view][1] + y) * DETAIL_SIZE[0] + x) * 4 + 3]
    let thin = 0, seamTexels = 0
    for (const view of ['right', 'left']) for (let y = 2; y < h * 4 - 2; y++) for (let x = 2; x < w * 4 - 2; x++) {
      const a = alpha(view, x, y)
      if (a < 60 || a >= 250) continue
      seamTexels++
      if ((alpha(view, x - 2, y) < 60 || alpha(view, x + 2, y) < 60) || (alpha(view, x, y - 2) < 60 || alpha(view, x, y + 2) < 60)) thin++
    }
    check(share > 0.002 && thin >= seamTexels * 0.9, `${id}: its sides' seams are thin lines in its paint (${(share * 100).toFixed(2)}% of ${paintTexels} texels, ${((100 * thin) / Math.max(1, seamTexels)).toFixed(1)}% of them thin)`)
    let left = 0
    for (const k of made.kinds) if ((k & 15) === LAMP) left++
    check(lamps >= 60 && made.counts.unlamp > 100 && left > 100, `${id}: its lamps are in the picture's map (${lamps} cells of lamp at its ends; ${made.counts.unlamp} lamp cells outside a lens made what the picture shows, ${left} stay)`)
    // Its maker's badges are in the picture, and are left out when asked: as many texels as the map has pixels of badge.
    const mats = readPng(readFileSync(join(shelf, `${hash}.materials.png`)))
    let asked = 0, differ = 0
    for (let i = 0; i < mats.width * mats.height; i++) if (mats.data[i * 4 + 3] >= 128 && mats.data[i * 4] > 200 && mats.data[i * 4 + 1] < 60 && mats.data[i * 4 + 2] > 200) asked++
    const bare = detailOf({ kinds: polished, size: o.size, sheet: readPng(readFileSync(join(shelf, `${hash}.sheet.png`))), mats, paint, feet, badges: false })
    for (let i = 0; i < made.rgba.length; i += 4) if (i / 4 % DETAIL_SIZE[0] < 1416 && (made.rgba[i + 3] >= 128) !== (bare.rgba[i + 3] >= 128)) differ++
    check(asked > 100 && differ > asked * 0.5 && differ < asked * 1.6, `${id}: its badges are in its picture, and left out when asked (${differ} texels, for the map's ${asked} pixels of badge)`)
    // Fictional brand badge replacement: source badge erased, custom emblem stamped on front/rear/top (or left clear with badges: false).
    const brand = id === 'saloon' ? 'marconi' : 'richter'
    const branded = detailOf({ kinds: polished, size: o.size, sheet: readPng(readFileSync(join(shelf, `${hash}.sheet.png`))), mats, paint, feet, brand, badges: true })
    const brandedBare = detailOf({ kinds: polished, size: o.size, sheet: readPng(readFileSync(join(shelf, `${hash}.sheet.png`))), mats, paint, feet, brand, badges: false })
    let stampedDiff = 0
    for (let i = 0; i < branded.rgba.length; i += 4) if (Math.abs(branded.rgba[i + 3] - brandedBare.rgba[i + 3]) > 30) stampedDiff++
    check(stampedDiff > 250, `${id}: stamps ${brand} badge over erased original (${stampedDiff} texels vs --no-badges)`)
    // The Richter K3's tail lamps are drawn anew: within each lamp of the
    // rear's view a smoked lens with a band of red light in it, where the sheet's older lamp was red all over.
    if (id === 'suv') {
      const looped = detailOf({ kinds: polished, size: o.size, sheet: readPng(readFileSync(join(shelf, `${hash}.sheet.png`))), mats, paint, feet, tail: 'loop' })
      const count = (rgba) => { let lens = 0, band = 0, all = 0; for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) { if (mapped(rgba, 'rear', z, y).lamp < 1) continue; for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) { const t = texel(rgba, 'rear', z, y, a, b); all++; if (t[0] < 60 && t[1] < 30) lens++; else if (t[0] > 180 && t[1] < 120) band++ } } return { lens, band, all } }
      const was = count(made.rgba), now = count(looped.rgba)
      check(now.all > 1500 && now.band > now.all * 0.25 && now.lens > now.all * 0.25 && was.lens < was.all * 0.15, `suv: its tail lamps are drawn anew, a band of light in a smoked lens (${now.band} texels of band and ${now.lens} of lens in ${now.all}; the sheet's had ${was.lens} dark)`)
    }
    // Its cabin stays shut, hollowed to its skin: the outside air does not get in where a fin was cut.
    const skin = hollowShell(made.kinds, o.size).kinds, air = outsideAir(skin, o.size)
    let shut = 0
    for (let i = 0; i < skin.length; i++) if (!skin[i] && !air[i]) shut++
    check(shut > w * h * d * 0.2, `${id}: its cabin is shut, its skin hollowed (${shut} cells of air within it)`)
  }
  if (have.length) {
    const dir = mkdtempSync(join(tmpdir(), 'car-detail-'))
    try {
      const built = spawnSync(process.execPath, ['sf/cars.mjs', dir], { cwd: here, encoding: 'utf8' })
      if (built.status !== 0) throw new Error(built.stderr)
      for (const [id] of have) {
        const record = JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')), picture = record.detail && readPng(Buffer.from(record.detail.png, 'base64'))
        check(!!picture && picture.width === DETAIL_SIZE[0] && picture.height === DETAIL_SIZE[1], `${id}: the library carries its atlas (${record.detail ? (record.detail.png.length / 1024).toFixed(0) : 0} KB of its ${(JSON.stringify(record).length / 1024).toFixed(0)})`)
      }
      const plain = JSON.parse(readFileSync(join(dir, 'coupe.json'), 'utf8'))
      check(!plain.detail, 'and a car with no sheet has none')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
}

// ── The car assembler's orthographic views and contour snap (#2096), where its Python is ──
console.log('orthographic views and contour snap (assembler Python, no GPU)')
{
  const python = process.env.VW_ASSEMBLE_PYTHON || join(homedir(), '.village', 'engine', 'assemble', 'venv', 'bin', 'python')
  if (!existsSync(python)) console.log(`  (not run: no assembler Python at ${python})`)
  else {
    const dir = mkdtempSync(join(tmpdir(), 'car-ortho-'))
    // No GPU here: CUDA is hidden and the segmentation venv points nowhere, so SAM cannot be started.
    const env = { ...process.env, CAR_MM: '4600', CUDA_VISIBLE_DEVICES: '', VW_SEG_VENV: join(dir, 'no-venv') }
    const run = (program, ...args) => {
      const r = spawnSync(python, ['-I', '-B', join(here, 'sf', 'assemble', program), ...args], { env, encoding: 'utf8', maxBuffer: 1 << 26 })
      if (r.status !== 0) throw new Error(`${program} ${args.join(' ')} exited ${r.status}:\n${r.stderr.slice(-4000)}`)
      return JSON.parse(r.stdout.trim().split('\n').at(-1))
    }
    try {
      const v = run('render_views.py', '--selftest', dir)
      check(v.views.join() === 'front,left,rear,right' && v.projection_reused, `four views and their cameras are written (${v.mm_per_px} mm a pixel), and the gates can reuse the fit`)
      check(v.ortho_mm !== null && v.ortho_mm <= 2, `a tail lamp painted on the orthographic rear lands within 2 mm in height (${v.ortho_mm} mm)`)
      check(v.drift_mm !== null && v.drift_mm <= 2, `and does when the painted picture comes back a few pixels off (${v.drift_mm} mm)`)
      check(v.perspective_mm === null || v.perspective_mm > 5, `the control, a pinhole view of the same car fitted the old way, misses (${v.perspective_mm} mm)`)
      check(v.snap_mode === 'cpu-edge' && v.snap_mm !== null && v.snap_mm <= 3, `--sam-snap with --cpu-fallback keeps the lamp there (${v.snap_mm} mm, ${v.snap_mode})`)
      check(v.stale_refused, 'views changed after their record was written are refused')
      for (const args of [['--cpu-fallback'], []]) {
        const s = run('sam_snap.py', '--selftest', ...args), how = args.length ? 'asked for' : 'no venv'
        check(s.mode === 'cpu-edge' && !!s.reason, `contour snap (${how}) says it ran on the CPU: ${s.reason}`)
        check(s.shapes && s.outside_band === 0 && s.thin_kept && s.empty_kept && s.flat_unchanged, `it keeps shapes, moves nothing outside its band, and leaves thin, empty and edgeless masks alone`)
        check(s.after.grown > s.before.grown + 0.1 && s.after.shrunk > s.before.shrunk + 0.1 && s.after.shifted > 0.98, `and brings wrong edges toward the picture's (overlap ${Object.keys(s.after).map((k) => `${k} ${s.before[k]} -> ${s.after[k]}`).join(', ')})`)
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
}

if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\ncar-detail: ok')
