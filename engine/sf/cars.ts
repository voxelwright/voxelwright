// The SF realm's kept vehicles (#450): a small library of things that drive or run, each a plain file a static page
// reads. Nothing in it is made on a visitor's asking: the cars are the shelf's kept records (made once from words in
// the fast-voxels bench), and the cable car is written here by hand.
//
//   node sf/cars.ts <out dir> [--shelf ~/.village/engine/kept-cars/shelf] [--baked <glb dir>] [--cars id1,id2] [--primary-only] [--no-badges]
//
// --baked <dir> bakes true-surface GLB models (`marconi-3.glb` / `richter-k3.glb`, or `<id>.glb`) via
// sf/bake-mesh.mjs when present, pairing shelf `.sheet.png`/`.materials.png` for untextured geometry GLBs.
// --primary-only skips rebuilding the secondary per=8 interior cabin look when `<out dir>/<id>.json` already has one,
// reusing the existing cabin look & variant palettes verbatim (falls back to full build if missing).
// --no-badges leaves brand badges out of the kept cars' detail atlases (sf/detail.ts).
//
// Each file is a record's own cells as runs (make/cells.ts), with its palette as the core's kinds so the page needs
// no table of names:
//
//   { name, kind, size, body: { palette, roles, runs }, motor?, controls?, seats?, eye?, looks, variants }
//
// (the shape sf/kept.ts writes, #459). size is the body in 10 cm cells; palette [0, k1, ...] and runs (base64 of LEB128 count and palette index pairs, x
// fastest, then z, then y) are its cells; roles say what each palette entry is on the vehicle (`rolesOf`). `looks` are its look in finer cells, finest first: the record's own (4 or 8
// to a body cell, the inside of a car as well as its outside) and then its outside made coarser (2 and 1 to a body
// cell) for drawing it far off. `variants` are colours it is also seen in: for each, the palette of the body and of
// every look with its paint changed. A thing with no motor (the cable car) is drawn, not driven.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { read } from '../make/cells.ts'
import { coarser } from '../page/voxel-shell.ts'
import { encodeSurface } from '../page/fine.ts'
import { boxTruck, cableCar, cityBus, HANDLING, streetcar, trolleybus, van } from './fleet.ts'
import { cleanInterior, cleanShell, clipInteriorToShell, fillPockets, groundClear, hollowShell, lightOf, paintOf, polishHatch, polishShelfCar, SHELF_SCALE, squash, wingMirrors } from './sculpt-cars.ts'
import { DETAIL_SIZE, detailOf, readPng } from './detail.ts'
import { brandForCar } from './badges.ts'
import { cabinOf } from './cabin.ts'
import { HERO_VEHICLES, heroVehicle, WHEEL_PRESETS } from './hero-vehicles.ts'
import { paintBase, paintColour } from './paints.ts'
import type { LookPart } from '../make/alive.ts'
import type { Motor } from '../page/living/types.ts'
import type { HandBuilt } from './fleet.ts'
import type { CoarseRuns, HeroVehicle, IsPaint, Vec3 } from './shapes.ts'

const hereDir = dirname(fileURLToPath(import.meta.url))
const root = dirname(hereDir)

const CARS_BOOL_FLAGS = new Set(['no-cache', 'no-badges', 'provenance', 'no-provenance', 'primary-only'])

/** A look in a kept vehicle's file: its cells as runs, `per` of them to a body cell, `low` its low corner on the body. */
export interface KeptLook extends CoarseRuns { size: number[]; per: number; low: number[]; /** Its smooth surface (page/fine.ts `encodeSurface`). */ surface?: string }
/** A colour a kept vehicle is also seen in: the palette of its body and of each look. */
export interface KeptVariant { name: string; body: number[]; looks: number[][] }
/** A kept vehicle's file, as this module writes it. One with no `motor` is driven by the street. */
export interface KeptRecord {
  name: string
  kind: string
  size: number[]
  body: CoarseRuns
  motor?: Motor
  controls?: string
  seats?: Vec3[]
  eye?: Vec3
  looks: KeptLook[]
  variants: KeptVariant[]
  /** Its detail atlas: a PNG in base64 and its width and height. */
  detail?: { size: readonly number[]; png: string }
}
/** The cabin look of a kept vehicle's file, and its palette in each colour. */
export interface ExistingCabin { index: number; look: KeptLook; variantPalettes: Map<string, number[]> }
/** A vehicle's line in the kept library's `index.json`. */
export interface LibraryLine { id: string; name: string; kind: string; size: number[]; front: number; variants: string[]; path: string; bytes: number; sha256: string }
/** The kept library's `index.json`, which this module writes. A release's `cars/` directory has one too. */
export interface LibraryIndex { cars: LibraryLine[] }

export function parseCarsArgs(argv = process.argv.slice(2)) {
  const args = [...argv]
  const flag = (name: string, fallback = '') => {
    const eq = args.find((a) => a.startsWith(`--${name}=`))
    if (eq) return eq.slice(name.length + 3)
    const at = args.indexOf(`--${name}`)
    return at >= 0 && args[at + 1] !== undefined && !args[at + 1].startsWith('--') ? args[at + 1] : fallback
  }
  const hasFlag = (name: string) => args.includes(`--${name}`)
  const positionals: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      if (!a.includes('=') && args[i + 1] !== undefined && !args[i + 1].startsWith('--') && !CARS_BOOL_FLAGS.has(a.slice(2))) i++
      continue
    }
    positionals.push(a)
  }
  const out = positionals[0] ?? ''
  const carsArg = flag('cars', '')
  return {
    out,
    shelf: flag('shelf', join(homedir(), '.village', 'engine', 'kept-cars', 'shelf')),
    bakedDir: flag('baked', ''),
    wantedCars: carsArg ? new Set(carsArg.split(',').map((s) => s.trim()).filter(Boolean)) : null,
    useCache: !hasFlag('no-cache'),
    cacheDir: flag('cache', join(homedir(), '.village', 'engine', 'bake-cache')),
    masksRoot: flag('masks', ''),
    exportMasksRoot: flag('export-masks', ''),
    wantProvenance: !hasFlag('no-provenance'),
    noBadges: hasFlag('no-badges'),
    primaryOnly: hasFlag('primary-only'),
  }
}

/**
 * Extracts a reusable secondary `per === 8` interior cabin look (plus per-variant cabin palettes)
 * from an existing baked `<id>.json` record, or returns null when absent/invalid. The record is a file read back, so
 * what it uses of it is checked.
 */
export function extractExistingCabin(existingRecord: Partial<KeptRecord> | null | undefined): ExistingCabin | null {
  if (!existingRecord || typeof existingRecord !== 'object' || !Array.isArray(existingRecord.looks)) return null
  const cabinIndex = existingRecord.looks.findIndex(
    (l) => l && l.per === 8 && typeof l.runs === 'string' && Array.isArray(l.palette) && Array.isArray(l.size) && l.size.length === 3,
  )
  if (cabinIndex < 1) return null
  const look = existingRecord.looks[cabinIndex]
  const variantPalettes = new Map<string, number[]>()
  if (Array.isArray(existingRecord.variants)) {
    for (const v of existingRecord.variants) {
      if (v && typeof v.name === 'string' && Array.isArray(v.looks) && Array.isArray(v.looks[cabinIndex]) && v.looks[cabinIndex].length === look.palette.length) {
        variantPalettes.set(v.name, [...v.looks[cabinIndex]])
      }
    }
  }
  return {
    index: cabinIndex,
    look: structuredClone(look),
    variantPalettes,
  }
}

/** Reads `<outDir>/<id>.json` and extracts its existing `per === 8` cabin look when present and valid. */
export function loadExistingCabin(outDir: string, id: string) {
  const existingPath = join(outDir, `${id}.json`)
  if (!existsSync(existingPath)) return null
  try {
    const existing: Partial<KeptRecord> | null = JSON.parse(readFileSync(existingPath, 'utf8'))
    const cabin = extractExistingCabin(existing)
    return cabin ? { ...cabin, sourcePath: existingPath } : null
  } catch {
    return null
  }
}

/**
 * Merges a freshly baked primary-only car record (exterior `per = 4` + coarse LODs `per = 2, 1`)
 * with an existing `per = 8` cabin look, preserving exact JSON schema and variant look alignment.
 */
export function mergePrimaryWithExistingCabin(record: KeptRecord, existingCabin: ExistingCabin | null): KeptRecord {
  if (!existingCabin || !record || !Array.isArray(record.looks)) return record
  if (record.looks.some((l) => l && l.per === 8)) return record
  const insertAt = Math.min(1, record.looks.length)
  const looks = [
    ...record.looks.slice(0, insertAt),
    structuredClone(existingCabin.look),
    ...record.looks.slice(insertAt),
  ]
  const variants = (record.variants ?? []).map((v) => {
    const cabinPal = existingCabin.variantPalettes?.get(v.name) ?? [...existingCabin.look.palette]
    return {
      ...v,
      looks: [
        ...v.looks.slice(0, insertAt),
        cabinPal,
        ...v.looks.slice(insertAt),
      ],
    }
  })
  return { ...record, looks, variants }
}

// ── Runs ──
const leb = (bytes: number[], v: number) => { do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; bytes.push(b) } while (v) }
/** A grid of kinds as a palette and runs. */
function runsOf(cells: ArrayLike<number>): CoarseRuns {
  const kinds = [0], index = new Map([[0, 0]]), bytes: number[] = []
  for (let i = 0; i < cells.length;) {
    const k = cells[i]
    let j = i + 1
    while (j < cells.length && cells[j] === k) j++
    if (!index.has(k)) { index.set(k, kinds.length); kinds.push(k) }
    leb(bytes, j - i); leb(bytes, index.get(k)!)
    i = j
  }
  if (kinds.length > 256) throw new Error(`${kinds.length} kinds: a palette holds 255`)
  return { palette: kinds, runs: Buffer.from(bytes).toString('base64') }
}

// ── Paint ──
const material = (k: number) => k & 15, colourOf = (k: number) => (k >> 8) & 255
/**
 * What each entry of a palette is on a vehicle (the parts-and-kits report's roles, #450): paint (its body's colour,
 * drawn as car paint, page/pieces.ts), glass, lamp, tyre (and dark rubber), or trim (all else: hubs, poles, brass,
 * lining, seats). By material for glass and lamps; paint and tyres as the vehicle says, or as `paintOf` and dark
 * roofing find them on a kept record. Kept beside each palette, so a repainted variant keeps them.
 */
const GLASS = 11, LAMP = 15, ROOFING = 14
const rolesOf = (palette: number[], paint: IsPaint, tyre: IsPaint) => palette.map((k) => !k ? '' : material(k) === GLASS ? 'glass' : material(k) === LAMP ? 'lamp' : paint(k) ? 'paint' : tyre(k) ? 'tyre' : 'trim')
const darkRubber = (k: number) => material(k) === ROOFING && colourOf(k) >= 13 && colourOf(k) <= 15
/**
 * A palette with its paint in another colour, each cell as light as it was. `shift` moves every step of grey by as much
 * first: a car photographed darker than the paint the colours are made for (the kept saloon's deep red, the SUV's dark
 * grey) is shifted so its own paint lands on step 8, and a white one is white where it was its paint, grey only where
 * it was darker (a seam, a shadow under a crease), rather than grey all over. Black is not shifted: the SUV's own dark
 * grey would land it on the grey it already is.
 */
const repaint = (kinds: number[], paint: IsPaint, name: string, shift = 0) => kinds.map((k) => (k && paint(k) ? material(k) | (paintColour(name, Math.max(0, Math.min(14, lightOf(k) + (paintBase(name) === 'black' ? 0 : shift)))) << 8) : k))
/** How far a look's paint is from step 8: what `repaint` shifts it by. Its paint is the kind most of its paint cells are. */
function shiftOf(kinds: Uint16Array<ArrayBuffer>, paint: IsPaint) {
  const n = new Map<number, number>()
  for (const k of kinds) if (k && paint(k)) n.set(k, (n.get(k) ?? 0) + 1)
  const top = [...n].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0]
  return top === undefined ? 0 : 8 - lightOf(top)
}

// ── The library ──
/** Applies the SF class handling archetype (`HANDLING[id]`) over a kept vehicle's base motor, keeping its geometry/feet intact. */
function tuneMotor(id: string, motor: Motor): Motor {
  const spec = HANDLING[id]
  if (!motor || !spec) return motor
  const mass = typeof spec.mass === 'number' && spec.mass > 0 ? { mass: spec.mass } : spec.mass && typeof spec.mass === 'object' ? spec.mass : undefined
  return { ...motor, power: spec.power, top: spec.top, grip: spec.grip, steer: spec.steer, tough: spec.tough, sport: spec.sport ?? 0, heavy: spec.heavy ?? 0, ...(mass ? { mass } : {}) }
}

/** Tail lamps drawn anew over the sheet's (sf/detail.ts `loopLamp`): a hero's own (the Richter K3's smoked looped band). */
const tailOf = (id: string) => heroVehicle(id)?.tail
/** The kind most of a look's painted cells are. */
const mostOf = (kinds: Uint16Array<ArrayBuffer>, paint: IsPaint) => { const n = new Map<number, number>(); for (const k of kinds) if (k && paint(k)) n.set(k, (n.get(k) ?? 0) + 1); return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] }
/**
 * Real-world proportions & GLB presets for `--baked <dir>` true-surface GLB baking (#262). The hero cars' pose, cabin
 * and handling come from their entry in sf/hero-vehicles.ts.
 */
const BAKED_SPECS = {
  saloon: { glbs: ['marconi-3.glb', 'saloon.glb', 'tesla-views2-colour.glb'], fitTall: 0.307, fitWide: 0.3945, panoramicRoof: true, bilateralIters: 3 },
  ...Object.fromEntries(Object.values(HERO_VEHICLES).map((h) => [h.id, { glbs: h.glbs }])),
}

/**
 * The kept library's line for each registered hero (sf/hero-vehicles.ts), in table order: one with a shelf record
 * reads it (and bakes from its GLB under `--baked`); one without is baked only from its GLB, and left out quietly when
 * `bakedDir` has none of its `glbs`. `exists` is for tests.
 */
export function heroKeptLines(heroes: Readonly<Record<string, Pick<HeroVehicle, 'id' | 'name' | 'shelf' | 'glbs' | 'colours'>>>, { shelf, bakedDir, exists = existsSync }: { shelf: string; bakedDir: string; exists?: (path: string) => boolean }) {
  const lines = []
  for (const h of Object.values(heroes)) {
    if (!h.shelf && !(bakedDir && h.glbs.some((g) => exists(join(bakedDir, g))))) continue
    lines.push({ id: h.id, file: h.shelf ? join(shelf, h.shelf) : '', name: h.name, colours: [...h.colours] })
  }
  return lines
}

function runCli(argv = process.argv.slice(2)) {
  const { out, shelf, bakedDir, wantedCars, useCache, cacheDir, masksRoot, exportMasksRoot, wantProvenance, noBadges, primaryOnly } = parseCarsArgs(argv)
  if (!out) {
    console.error('node sf/cars.ts <out dir> [--shelf dir] [--baked dir] [--cars id1,id2] [--primary-only] [--cache dir|--no-cache] [--masks dir] [--export-masks dir] [--provenance] [--no-badges]')
    process.exit(1)
  }
  const wantsCar = (id: string) => !wantedCars || wantedCars.has(id)
  const resolveMaskDir = (id: string) => {
    const candidates = [
      ...(masksRoot ? [join(resolve(masksRoot), id)] : []),
      // A hero's checked-in traces belong to its fingerprinted hero recipe.
      ...(heroVehicle(id) ? [] : [join(hereDir, 'masks', id)]),
      ...(bakedDir ? [join(resolve(bakedDir), `${id}-masks`)] : []),
    ]
    return candidates.find((p) => existsSync(p)) ?? ''
  }

  const library: LibraryLine[] = []
  const missingShelf: string[] = []
  const wrote = (id: string, record: KeptRecord) => {
    const body = JSON.stringify(record)
    mkdirSync(out, { recursive: true })
    writeFileSync(join(out, `${id}.json`), body)
    library.push({ id, name: record.name, kind: record.kind, size: record.size, front: record.motor?.front ?? 0, variants: record.variants.map((v) => v.name), path: `${id}.json`, bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex') })
  }

  function kept(id: string, file: string, name: string, kind: string, colours: string[]) {
    if (!wantsCar(id)) return
    if (bakedDir) {
      throw new Error(`${id}: --baked Gen 2 HMS1 baking is retired (#1601); use the Blender sculpt workflow (engine/factory/sculpt/) and HSK1 packs`)
    }
    if (!existsSync(file)) { missingShelf.push(id); console.error(`  ${id}: ${file} is not on this machine: left out`); return }
    const record = JSON.parse(readFileSync(file, 'utf8')), t = read(record.made, { joined: true })
    if (!t.living) throw new Error(`${file} is not a living thing`)
    const existingCabin = primaryOnly && (id === 'saloon' || id === 'suv') ? loadExistingCabin(out, id) : null
    if (primaryOnly && (id === 'saloon' || id === 'suv') && !existingCabin) {
      console.log(`  ${id}: --primary-only fallback to full build (no existing per=8 cabin in ${join(out, `${id}.json`)})`)
    }
    const skipCabin = Boolean(existingCabin)
    // The outside look (the first part is the whole of the body, the others its inside), cleaned of what the bench left
    // in it (sf/sculpt-cars.ts) before anything is made from it.
    // (`alive` gives `low` as a place: three numbers.)
    const outside = t.living.look?.[0] as (LookPart & { low: Vec3 }) | undefined
    const paint = paintOf(outside?.kinds ?? t.cells)
    let detail: ReturnType<typeof detailOf> | NonNullable<KeptRecord['detail']> | null = null
    if (outside) {
      const c = cleanShell(outside.kinds, outside.size, paint)
      console.log(`  ${id}: cleaned its outside look: ${c.specks} specks taken off, ${c.holes} holes and ${c.leaks} leaks between edges sealed, ${c.pimples} pimples smoothed`)
      outside.kinds = c.kinds
      if (id === 'saloon' || id === 'suv') {
        const p = polishShelfCar(id, outside.kinds, outside.size, paint)
        outside.kinds = p.kinds
        console.log(`  ${id}: polished its outside look: ${p.slabRemoved} cells of mirror slab cut, ${p.specks} specks of paint, ${p.evened} of paint evened, ${p.lampsNeutral} headlamp cells redrawn, ${p.panes} panes tinted, ${p.chrome} chrome, ${p.grille} grille, ${p.mirrors} mirror cap, ${p.symmetrized} made symmetric, ${p.leaks} leaks sealed`)
        // Its true height and width (SHELF_SCALE; sf/sculpt-cars.ts `squash`): every look of it, its body, and where its
        // wheels, seats and eye are, about the ground it stands on (the foot of its outside look) and its middle.
        const [tall, wide] = SHELF_SCALE[id], ground = outside.low[1], middle = outside.low[2] + outside.size[2] / outside.per / 2
        const looksToSquash = skipCabin ? t.living.look.slice(0, 1) : t.living.look
        for (const l of looksToSquash) l.kinds = squash(l.kinds, l.size, tall, wide, (ground - l.low[1]) * l.per, (middle - l.low[2]) * l.per)
        t.cells = squash(t.cells, t.size, tall, wide, ground, middle)
        const moved = ([x, y, z]: Vec3): Vec3 => [x, +(ground + (y - ground) * tall).toFixed(3), +(middle + (z - middle) * wide).toFixed(3)]
        if (t.living.seats) t.living.seats = t.living.seats.map(moved)
        if (t.living.eye) t.living.eye = moved(t.living.eye)
        // (A wheel keeps its height: how the car rides is its motor's, and the wheels are drawn to the tyres in its look.)
        if (t.living.motor?.feet) t.living.motor = { ...t.living.motor, feet: t.living.motor.feet.map((f) => ({ ...f, at: [f.at[0], f.at[1], moved(f.at)[2]] })) }
        const feet = [...new Set((t.living.motor?.feet ?? []).map((f) => (f.at[0] - outside.low[0]) * outside.per))]
        const clear = groundClear(outside.kinds, outside.size, feet)
        outside.kinds = clear.kinds
        console.log(`  ${id}: brought to its true height and width (by ${tall} and ${wide}); ${clear.cleared} cells of its sheet's shadow on the ground taken away`)
        // Its detail atlas (sf/detail.ts), where the sheet it was made from and that sheet's material map lie beside
        // its record: the sheet laid over the look, and the look's cells made to agree with it.
        const sheet = file.replace(/\.json$/, '.sheet.png'), mats = file.replace(/\.json$/, '.materials.png')
        if (existsSync(sheet) && existsSync(mats)) {
          const brand = id === 'saloon' ? 'marconi' : id === 'suv' ? 'richter' : undefined
          const made = detailOf({ kinds: outside.kinds, size: outside.size, sheet: readPng(readFileSync(sheet)), mats: readPng(readFileSync(mats)), paint, feet, badges: !noBadges, brand, tail: tailOf(id) })
          outside.kinds = made.kinds
          detail = made
          console.log(`  ${id}: its detail atlas, ${(made.png.length / 1024).toFixed(0)} KB: the views agree with its outline ${Object.entries(made.fit).map(([k, v]) => `${k} ${v}`).join(', ')}; ${made.counts.paint} cells made paint, ${made.counts.unlamp} lamp cells and ${made.counts.unglass} of glass made what the picture shows, ${made.counts.glass} made glass, ${made.counts.cut} standing before its glass cut, ${made.counts.flush} of glass laid to bring its panes flush with their frames, ${made.counts.arch} in its wheel arches made lining and ${made.counts.well} cut back to wells`)
        } else console.log(`  ${id}: no sheet beside its record (${sheet}): it has no detail atlas`)
        // Its wing mirrors made again (after the picture has cleared what stood before its windows: a mirror is told
        // by how far it stands out from them).
        const m = wingMirrors(outside.kinds, outside.size, mostOf(outside.kinds, paint))
        outside.kinds = m.kinds
        console.log(`  ${id}: its wing mirrors made again${m.box ? ` (cells ${m.box.join(' ')})` : ': none found'}`)
        if (t.living.look.length > 1) { const hollow = hollowShell(outside.kinds, outside.size); outside.kinds = hollow.kinds; console.log(`  ${id}: ${hollow.removed} cells within its skin taken out (its finer look has its inside), ${hollow.lined} left behind it made its lining`) }
        const pockets = fillPockets(outside.kinds, outside.size)
        outside.kinds = pockets.kinds
        console.log(`  ${id}: ${pockets.filled} cells of small pockets in its skin filled, ${pockets.leaks} leaks between edges sealed`)
        // (Its picture, with how far in each view first meets the look as it now is.)
        if (detail) detail = { size: DETAIL_SIZE, png: detail.pictureOf(outside.kinds).toString('base64') }
      } else if (id === 'hatch') {
        const h = polishHatch(outside.kinds, outside.size)
        outside.kinds = h.kinds
        console.log(`  ${id}: polished cabin interior (${h.changed} voxels updated)`)
      }
    }
    if (skipCabin) {
      console.log(`  ${id}: [--primary-only] reused existing per=8 cabin from ${existingCabin!.sourcePath} (skipped cabin sculpt/clip/surface)`)
    } else {
      for (let i = 1; i < (t.living.look?.length ?? 0); i++) {
        const l: LookPart & { surface?: string } = t.living.look[i]
        const ci = cleanInterior(l.kinds, l.size)
        l.kinds = ci.kinds
        let clipped = 0
        if (outside && (id === 'saloon' || id === 'suv')) {
          // Its cabin remade as solids (sf/cabin.ts): seats, dash, wheel, screens, door cards, with exact smooth surface on wheel & screen.
          const cab = cabinOf(id, l, outside, t.living)
          l.kinds = cab.kinds
          console.log(`  ${id}: its cabin made again in look[${i}]: ${cab.laid} cells, the windscreen's foot at ${cab.foot}`)
          const cl = clipInteriorToShell(l, outside)
          l.kinds = cl.kinds
          clipped = cl.clipped
          const cs = cab.surfaceOf?.(l.kinds)
          if (cs?.length) l.surface = encodeSurface(cs)
        }
        console.log(`  ${id}: cleaned interior look[${i}]: ${ci.specks} specks, ${ci.chromFixed} stray colours, ${ci.smoothed} speckles smoothed${clipped ? `, ${clipped} protruding clipped` : ''}`)
      }
    }
    let motor = tuneMotor(id, t.living.motor)
    // Their drawn wheels as the reference photos show the cars' own (page/wheels.ts, sf/bake-mesh.mjs `WHEEL_PRESETS`):
    // the Marconi 3's silver twenty-inch turbine wheels, a hero's from its entry.
    if (motor && WHEEL_PRESETS[id]) motor = { ...motor, wheels: WHEEL_PRESETS[id] }
    let eye = t.living.eye
    if (id === 'hatch') {
      // Level stance (front wheels had reach 5.38 vs rear 6.10, pitching the hood and dash down) and clear driver eye.
      if (motor?.feet?.length) motor = { ...motor, feet: motor.feet.map((f) => ({ ...f, reach: 5.75 })) }
      eye = [23.0, 11.35, 13.75]
    }
    const baseLooks: (LookPart & { surface?: string })[] = skipCabin ? (t.living.look ?? []).slice(0, 1) : (t.living.look ?? [])
    const body = runsOf(t.cells), looks: KeptLook[] = baseLooks.map((l) => ({ size: l.size, per: l.per, low: l.low, ...runsOf(l.kinds), ...(l.surface ? { surface: l.surface } : {}) }))
    // The outside look, coarser, for drawing it further off.
    if (outside) for (const by of [2, 4]) { const c = coarser(outside.kinds, outside.size, by); looks.push({ size: c.size, per: outside.per / by, low: outside.low, ...runsOf(c.kinds) }) }
    body.roles = rolesOf(body.palette, paint, darkRubber)
    for (const l of looks) l.roles = rolesOf(l.palette, paint, darkRubber)
    const shift = outside && (id === 'saloon' || id === 'suv') ? shiftOf(outside.kinds, paint) : 0
    const variants = colours.map((c: string) => ({ name: c, body: repaint(body.palette, paint, c, shift), looks: looks.map((l) => repaint(l.palette, paint, c, shift)) }))
    const builtRecord: KeptRecord = { name, kind, size: t.size, body, motor, controls: t.living.scheme ?? 'drive', ...(t.living.seats ? { seats: t.living.seats } : {}), ...(eye ? { eye } : {}), looks, variants, ...(detail ? { detail } : {}) }
    wrote(id, skipCabin ? mergePrimaryWithExistingCabin(builtRecord, existingCabin) : builtRecord)
  }
  kept('saloon', join(shelf, '1cb43f52cfc96e74e974e0a7.json'), 'Marconi 3', 'car', ['white', 'black', 'red', 'navy', 'silver'])
  for (const line of heroKeptLines(HERO_VEHICLES, { shelf, bakedDir })) kept(line.id, line.file, line.name, 'car', line.colours)
  kept('hatch', join(root, 'make/kept/0782ba87f3267813204077d0.json'), 'blue saloon', 'car', ['red', 'silver', 'white', 'taxi', 'green'])

  // ── The fleet, written by hand (sf/fleet.ts): what no kept record has ──
  // Each look as written, then coarser by halves down to a cell of 10 cm, which is its body. The van and truck are
  // driven like any kept car (a motor, seats); the rest are driven by the street.
  for (const [id, make, colours] of [['streetcar', streetcar, []], ['bus', cityBus, []], ['trolley', trolleybus, []], ['van', van, ['silver', 'black', 'navy', 'red']], ['truck', boxTruck, ['beige', 'white']], ['cable-car', cableCar, []]] satisfies [string, () => HandBuilt, string[]][]) {
    if (!wantsCar(id)) continue
    const v = make(), clean = cleanShell(v.cells, v.size, (k) => v.paint.includes(k))
    if (clean.specks + clean.holes + clean.leaks + clean.pimples) console.log(`  ${id}: cleaned its look: ${clean.specks} specks, ${clean.holes} holes, ${clean.leaks} leaks, ${clean.pimples} pimples`)
    v.cells = clean.kinds
    const looks: KeptLook[] = [{ size: v.size, per: v.per, low: [0, 0, 0], ...runsOf(v.cells) }]
    for (let by = 2; v.per / by >= 1; by *= 2) { const c = coarser(v.cells, v.size, by); looks.push({ size: c.size, per: v.per / by, low: [0, 0, 0], ...runsOf(c.kinds) }) }
    const b = coarser(v.cells, v.size, v.per), body = runsOf(b.kinds), paint = (k: number) => v.paint.includes(k), tyre = (k: number) => v.tyre.includes(k)
    body.roles = rolesOf(body.palette, paint, tyre)
    for (const l of looks) l.roles = rolesOf(l.palette, paint, tyre)
    const variants = colours.map((c: string) => ({ name: c, body: repaint(body.palette, paint, c), looks: looks.map((l) => repaint(l.palette, paint, c)) }))
    wrote(id, { name: v.name, kind: v.kind, size: b.size, body, ...(v.motor ? { motor: v.motor, controls: 'drive', seats: v.seats, ...(v.eye ? { eye: v.eye } : {}) } : {}), looks, variants })
  }

  let mergedLibrary = library
  const indexPath = join(out, 'index.json')
  if (wantedCars && existsSync(indexPath)) {
    try {
      const prev: { cars?: LibraryLine[] } = JSON.parse(readFileSync(indexPath, 'utf8'))
      const updatedById = new Map(library.map((c) => [c.id, c]))
      const keptPrev = (prev.cars ?? []).filter((c) => !updatedById.has(c.id))
      mergedLibrary = [...keptPrev, ...library]
    } catch { /* ignore corrupt prior index */ }
  }
  writeFileSync(indexPath, JSON.stringify({ version: 1, cars: mergedLibrary, ...(missingShelf.length ? { missingShelf } : {}) }, null, 1))
  for (const c of library) console.log(`  ${c.id}: ${c.name}, ${c.size.join('x')}, ${(c.bytes / 1024).toFixed(0)} KB, colours ${c.variants.join(' ') || 'its own'}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
