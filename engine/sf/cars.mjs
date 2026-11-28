// The SF realm's kept vehicles (#450): a small library of things that drive or run, each a plain file a static page
// reads. Nothing in it is made on a visitor's asking: the cars are the shelf's kept records (made once from words in
// the fast-voxels bench), and the cable car is written here by hand.
//
//   node sf/cars.mjs <out dir> [--shelf ~/.village/engine/kept-cars/shelf] [--no-badges]
//
// --no-badges leaves the makers' badges out of the kept cars' detail atlases (sf/detail.mjs).
//
// Each file is a record's own cells as runs (make/cells.mjs), with its palette as the core's kinds so the page needs
// no table of names:
//
//   { name, kind, size, body: { palette, roles, runs }, motor?, controls?, seats?, eye?, looks, variants }
//
// (the shape sf/kept.mjs writes, #459). size is the body in 10 cm cells; palette [0, k1, ...] and runs (base64 of LEB128 count and palette index pairs, x
// fastest, then z, then y) are its cells; roles say what each palette entry is on the vehicle (`rolesOf`). `looks` are its look in finer cells, finest first: the record's own (4 or 8
// to a body cell, the inside of a car as well as its outside) and then its outside made coarser (2 and 1 to a body
// cell) for drawing it far off. `variants` are colours it is also seen in: for each, the palette of the body and of
// every look with its paint changed. A thing with no motor (the cable car) is drawn, not driven.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { read } from '../make/cells.mjs'
import { coarser } from '../page/car-sculpt.ts'
import { ROBOTAXI_SERVICES } from '../page/robotaxi-services.ts'
import { boxTruck, cableCar, cityBus, HANDLING, robotaxi, sportsCoupe, streetcar, trolleybus, van } from './fleet.mjs'
import { cleanInterior, cleanShell, clipInteriorToShell, hollowShell, lightOf, paintOf, polishHatch, polishShelfCar } from './sculpt-cars.mjs'
import { DETAIL_SIZE, detailOf, readPng } from './detail.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const out = process.argv[2]
if (!out) { console.error('node sf/cars.mjs <out dir> [--shelf dir]'); process.exit(1) }
const shelf = arg('shelf', join(homedir(), '.village', 'engine', 'kept-cars', 'shelf'))

// ── Runs ──
const leb = (bytes, v) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
/** A grid of kinds as a palette and runs. */
function runsOf(cells) {
  const kinds = [0], index = new Map([[0, 0]]), bytes = []
  for (let i = 0; i < cells.length;) {
    const k = cells[i]
    let j = i + 1
    while (j < cells.length && cells[j] === k) j++
    if (!index.has(k)) { index.set(k, kinds.length); kinds.push(k) }
    leb(bytes, j - i); leb(bytes, index.get(k))
    i = j
  }
  if (kinds.length > 256) throw new Error(`${kinds.length} kinds: a palette holds 255`)
  return { palette: kinds, runs: Buffer.from(bytes).toString('base64') }
}

// ── Paint ──
const material = (k) => k & 15, colourOf = (k) => (k >> 8) & 255
/**
 * A paint colour for a step of grey (0 white to 14 black) or a tone of the hue it was: the same light in a new colour.
 * Navy, green and beige take their lighter tone only for the lightest steps (chrome, a highlight): the SUV's paint was
 * photographed across five steps of grey, and a step in the middle of them striped a navy or beige SUV in two tones.
 */
const COLOURS = {
  white: (g) => 1 + Math.max(0, Math.min(14, g - 7)),
  silver: (g) => 1 + Math.max(0, Math.min(14, g - 3)),
  black: (g) => 1 + Math.min(14, g + 4),
  red: (g) => 16 + 0 * 10 + (g < 5 ? 3 : g < 9 ? 4 : g < 11 ? 5 : 6),
  navy: (g) => 16 + 16 * 10 + (g < 4 ? 5 : 6),
  green: (g) => 16 + 9 * 10 + (g < 4 ? 8 : 9),
  beige: (g) => 16 + 3 * 10 + (g < 4 ? 0 : g < 9 ? 7 : 8),
  blue: (g) => 16 + 15 * 10 + (g < 5 ? 3 : g < 9 ? 4 : 5),
  taxi: (g) => 16 + 4 * 10 + (g < 9 ? 4 : 5),
}
/**
 * What each entry of a palette is on a vehicle (the parts-and-kits report's roles, #450): paint (its body's colour,
 * drawn as car paint, page/pieces.ts), glass, lamp, tyre (and dark rubber), or trim (all else: hubs, poles, brass,
 * lining, seats). By material for glass and lamps; paint and tyres as the vehicle says, or as `paintOf` and dark
 * roofing find them on a kept record. Kept beside each palette, so a repainted variant keeps them.
 */
const GLASS = 11, LAMP = 15, ROOFING = 14
const rolesOf = (palette, paint, tyre) => palette.map((k) => !k ? '' : material(k) === GLASS ? 'glass' : material(k) === LAMP ? 'lamp' : paint(k) ? 'paint' : tyre(k) ? 'tyre' : 'trim')
const darkRubber = (k) => material(k) === ROOFING && colourOf(k) >= 13 && colourOf(k) <= 15
/**
 * A palette with its paint in another colour, each cell as light as it was. `shift` moves every step of grey by as much
 * first: a car photographed darker than the paint the colours are made for (the kept saloon's deep red, the SUV's dark
 * grey) is shifted so its own paint lands on step 8, and a white one is white where it was its paint, grey only where
 * it was darker (a seam, a shadow under a crease), rather than grey all over. Black is not shifted: the SUV's own dark
 * grey would land it on the grey it already is.
 */
const repaint = (kinds, paint, name, shift = 0) => kinds.map((k) => (k && paint(k) ? material(k) | (COLOURS[name](Math.max(0, Math.min(14, lightOf(k) + (name === 'black' ? 0 : shift)))) << 8) : k))
/** How far a look's paint is from step 8: what `repaint` shifts it by. Its paint is the kind most of its paint cells are. */
function shiftOf(kinds, paint) {
  const n = new Map()
  for (const k of kinds) if (k && paint(k)) n.set(k, (n.get(k) ?? 0) + 1)
  const top = [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0]
  return top === undefined ? 0 : 8 - lightOf(top)
}

// ── The library ──
const library = []
const wrote = (id, record) => {
  const body = JSON.stringify(record)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, `${id}.json`), body)
  library.push({ id, name: record.name, kind: record.kind, size: record.size, front: record.motor?.front ?? 0, variants: record.variants.map((v) => v.name), path: `${id}.json`, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') })
}
/** Applies the SF class handling archetype (`HANDLING[id]`) over a kept vehicle's base motor, keeping its geometry/feet intact. */
function tuneMotor(id, motor) {
  const spec = HANDLING[id]
  if (!motor || !spec) return motor
  return { ...motor, power: spec.power, top: spec.top, grip: spec.grip, steer: spec.steer, tough: spec.tough }
}

/** A kept record of the shelf, as a library entry. */
function kept(id, file, name, kind, colours) {
  if (!existsSync(file)) { console.error(`  ${id}: ${file} is not on this machine: left out`); return }
  const record = JSON.parse(readFileSync(file, 'utf8')), t = read(record.made, { joined: true })
  if (!t.living) throw new Error(`${file} is not a living thing`)
  // The outside look (the first part is the whole of the body, the others its inside), cleaned of what the bench left
  // in it (sf/sculpt-cars.mjs) before anything is made from it.
  const outside = t.living.look?.[0]
  const paint = paintOf(outside?.kinds ?? t.cells)
  let detail = null
  if (outside) {
    const c = cleanShell(outside.kinds, outside.size, paint)
    console.log(`  ${id}: cleaned its outside look: ${c.specks} specks taken off, ${c.holes} holes and ${c.leaks} leaks between edges sealed, ${c.pimples} pimples smoothed`)
    outside.kinds = c.kinds
    if (id === 'saloon' || id === 'suv') {
      const p = polishShelfCar(id, outside.kinds, outside.size, paint)
      outside.kinds = p.kinds
      console.log(`  ${id}: polished its outside look: ${p.slabRemoved} cells of mirror slab cut, ${p.specks} specks of paint, ${p.evened} of paint evened, ${p.lampsNeutral} headlamp cells redrawn, ${p.panes} panes tinted, ${p.chrome} chrome, ${p.grille} grille, ${p.mirrors} mirror cap, ${p.symmetrized} made symmetric, ${p.leaks} leaks sealed`)
      // Its detail atlas (sf/detail.mjs), where the sheet it was made from and that sheet's material map lie beside
      // its record: the sheet laid over the look, and the look's cells made to agree with it.
      const sheet = file.replace(/\.json$/, '.sheet.png'), mats = file.replace(/\.json$/, '.materials.png')
      if (existsSync(sheet) && existsSync(mats)) {
        const feet = [...new Set((t.living.motor?.feet ?? []).map((f) => (f.at[0] - outside.low[0]) * outside.per))]
        const made = detailOf({ kinds: outside.kinds, size: outside.size, sheet: readPng(readFileSync(sheet)), mats: readPng(readFileSync(mats)), paint, feet, badges: !process.argv.includes('--no-badges') })
        outside.kinds = made.kinds
        detail = { size: DETAIL_SIZE, png: made.png.toString('base64') }
        console.log(`  ${id}: its detail atlas, ${(made.png.length / 1024).toFixed(0)} KB: the views agree with its outline ${Object.entries(made.fit).map(([k, v]) => `${k} ${v}`).join(', ')}; ${made.counts.paint} cells made paint, ${made.counts.unlamp} lamp cells and ${made.counts.unglass} of glass made what the picture shows, ${made.counts.glass} made glass, ${made.counts.cut} standing before its glass cut`)
      } else console.log(`  ${id}: no sheet beside its record (${sheet}): it has no detail atlas`)
      if (t.living.look.length > 1) { const hollow = hollowShell(outside.kinds, outside.size); outside.kinds = hollow.kinds; console.log(`  ${id}: ${hollow.removed} cells within its skin taken out (its finer look has its inside)`) }
    } else if (id === 'hatch') {
      const h = polishHatch(outside.kinds, outside.size)
      outside.kinds = h.kinds
      console.log(`  ${id}: polished cabin interior (${h.changed} voxels updated)`)
    }
  }
  for (let i = 1; i < (t.living.look?.length ?? 0); i++) {
    const l = t.living.look[i]
    const ci = cleanInterior(l.kinds, l.size)
    l.kinds = ci.kinds
    let clipped = 0
    if (outside && (id === 'saloon' || id === 'suv')) {
      const cl = clipInteriorToShell(l, outside)
      l.kinds = cl.kinds
      clipped = cl.clipped
    }
    console.log(`  ${id}: cleaned interior look[${i}]: ${ci.specks} specks, ${ci.chromFixed} stray colours, ${ci.smoothed} speckles smoothed${clipped ? `, ${clipped} protruding clipped` : ''}`)
  }
  let motor = tuneMotor(id, t.living.motor)
  // Their drawn wheels as the reference photos show the cars' own (page/wheels.ts): the Model 3 Performance's silver
  // twenty-inch turbine wheels on low tyres with red calipers, the X3's dark grey double-spoke Y wheels.
  const WHEELS = {
    saloon: { spokes: 10, swept: 0.32, rim: [0.74, 0.76, 0.79], caliper: [0.66, 0.07, 0.05], cap: [0.62, 0.64, 0.67], size: 0.72 },
    suv: { spokes: 5, paired: true, rim: [0.34, 0.35, 0.37], caliper: [0.2, 0.21, 0.23], cap: [0.14, 0.17, 0.26], size: 0.7 },
  }
  if (motor && WHEELS[id]) motor = { ...motor, wheels: WHEELS[id] }
  let eye = t.living.eye
  if (id === 'hatch') {
    // Level stance (front wheels had reach 5.38 vs rear 6.10, pitching the hood and dash down) and clear driver eye.
    if (motor?.feet?.length) motor = { ...motor, feet: motor.feet.map((f) => ({ ...f, reach: 5.75 })) }
    eye = [23.0, 11.35, 13.75]
  }
  const body = runsOf(t.cells), looks = (t.living.look ?? []).map((l) => ({ size: l.size, per: l.per, low: l.low, ...runsOf(l.kinds) }))
  // The outside look, coarser, for drawing it further off.
  if (outside) for (const by of [2, 4]) { const c = coarser(outside.kinds, outside.size, by); looks.push({ size: c.size, per: outside.per / by, low: outside.low, ...runsOf(c.kinds) }) }
  body.roles = rolesOf(body.palette, paint, darkRubber)
  for (const l of looks) l.roles = rolesOf(l.palette, paint, darkRubber)
  const shift = outside && (id === 'saloon' || id === 'suv') ? shiftOf(outside.kinds, paint) : 0
  const variants = colours.map((c) => ({ name: c, body: repaint(body.palette, paint, c, shift), looks: looks.map((l) => repaint(l.palette, paint, c, shift)) }))
  wrote(id, { name, kind, size: t.size, body, motor, controls: t.living.scheme ?? 'drive', ...(t.living.seats ? { seats: t.living.seats } : {}), ...(eye ? { eye } : {}), looks, variants, ...(detail ? { detail } : {}) })
}
kept('saloon', join(shelf, '1cb43f52cfc96e74e974e0a7.json'), 'grey saloon', 'car', ['white', 'black', 'red', 'navy', 'silver'])
kept('suv', join(shelf, '3fa7e950af55009f59480a4c.json'), 'grey SUV', 'car', ['white', 'black', 'green', 'beige', 'navy'])
kept('hatch', join(root, 'make/kept/0782ba87f3267813204077d0.json'), 'blue saloon', 'car', ['red', 'silver', 'white', 'taxi', 'green'])

// ── The fleet, written by hand (sf/fleet.mjs): what no kept record has ──
// Each look as written, then coarser by halves down to a cell of 10 cm, which is its body. The coupe, van and truck are
// driven like any kept car (a motor, seats); the rest are driven by the street.
for (const [id, make, colours] of [['coupe', sportsCoupe, ['white', 'black', 'silver', 'blue', 'green']], ...ROBOTAXI_SERVICES.map((s) => [s.id, () => robotaxi(s), []]), ['streetcar', streetcar, []], ['bus', cityBus, []], ['trolley', trolleybus, []], ['van', van, ['silver', 'black', 'navy', 'red']], ['truck', boxTruck, ['beige', 'white']], ['cable-car', cableCar, []]]) {
  const v = make(), clean = cleanShell(v.cells, v.size, (k) => v.paint.includes(k))
  if (clean.specks + clean.holes + clean.leaks + clean.pimples) console.log(`  ${id}: cleaned its look: ${clean.specks} specks, ${clean.holes} holes, ${clean.leaks} leaks, ${clean.pimples} pimples`)
  v.cells = clean.kinds
  const looks = [{ size: v.size, per: v.per, low: [0, 0, 0], ...runsOf(v.cells) }]
  for (let by = 2; v.per / by >= 1; by *= 2) { const c = coarser(v.cells, v.size, by); looks.push({ size: c.size, per: v.per / by, low: [0, 0, 0], ...runsOf(c.kinds) }) }
  const b = coarser(v.cells, v.size, v.per), body = runsOf(b.kinds), paint = (k) => v.paint.includes(k), tyre = (k) => v.tyre.includes(k)
  body.roles = rolesOf(body.palette, paint, tyre)
  for (const l of looks) l.roles = rolesOf(l.palette, paint, tyre)
  const variants = colours.map((c) => ({ name: c, body: repaint(body.palette, paint, c), looks: looks.map((l) => repaint(l.palette, paint, c)) }))
  wrote(id, { name: v.name, kind: v.kind, size: b.size, body, ...(v.motor ? { motor: v.motor, controls: 'drive', seats: v.seats, ...(v.eye ? { eye: v.eye } : {}) } : {}), looks, variants })
}

writeFileSync(join(out, 'index.json'), JSON.stringify({ version: 1, cars: library }, null, 1))
for (const c of library) console.log(`  ${c.id}: ${c.name}, ${c.size.join('x')}, ${(c.bytes / 1024).toFixed(0)} KB, colours ${c.variants.join(' ') || 'its own'}`)
