// The cars' shapes and shells (#39), without a page:
//
//   - `cleanShell` (sf/sculpt-cars.mjs) on a box of a car's skin made with each fault on purpose: a pinhole in its
//     roof is sealed, a speck beside it taken off, a sloped sheet whose steps meet only at their edges sealed from
//     inside, a nub on its roof smoothed; and what is meant stays: a window, an aerial, a pair of mirrors, a pinhole
//     among the tyres' rows, a diagonal pole;
//   - `coarser` (page/car-sculpt.ts) keeps a skin one cell thick shut at every coarseness: the rule it replaced (a
//     coarse cell where a third of its cells are) opened it, and is run here to show it still would;
//   - the hand-written car (page/living.ts `fineCar`): within what a look may be, its paint polished, no specks, holes,
//     leaks or pimples, and nothing but glass between the driver's eye and the road ahead;
//   - the SF library (sf/cars.mjs, made afresh): the coupe repainted in each of its colours keeps none of its red, its
//     looks and those of the kept cars on this machine are shut at every coarseness, with no leaks.
//
//   node test/sculpt-cars.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { coarser, COUPE_KINDS, GT_COUPE, leaksOf, outsideAir, sculptCoupe } from '../page/car-sculpt.ts'
import { car as makeCar, exposedFaces, fineCar, lookWithin } from '../page/living.ts'
import { carveWheelWells } from '../page/wheels.ts'
import { KEPT } from '../rules/kept.mjs'
import { buildRobotaxiModel, ROBOTAXI_SERVICES } from '../page/robotaxi.ts'
import { read } from '../make/cells.mjs'
import { cleanShell, fillPockets, groundClear, lightOf, paintOf, polishShelfCar, SHELF_SCALE, squash, standingOut } from '../sf/sculpt-cars.mjs'
import { readPng } from '../sf/detail.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const STEEL = 12, GLASS = 11, PAINT = STEEL | (20 << 8), TRIM = STEEL | (12 << 8), GLASS_ = GLASS | (13 << 8)
/** A kept car's outside look as the shelf on this machine holds it (sf/cars.mjs reads the same), or null. */
const shelfRecord = (id) => {
  const file = join(homedir(), '.village', 'engine', 'kept-cars', 'shelf', { saloon: '1cb43f52cfc96e74e974e0a7', suv: '3fa7e950af55009f59480a4c' }[id] + '.json')
  if (!existsSync(file)) return null
  const look = read(JSON.parse(readFileSync(file, 'utf8')).made, { joined: true }).living?.look?.[0]
  return look ? { kinds: look.kinds, size: look.size } : null
}
const shut = (kinds, size) => { const o = outsideAir(kinds, size); let n = 0; for (let i = 0; i < kinds.length; i++) if (!kinds[i] && !o[i]) n++; return n }

// ── A box of skin with each fault, and each thing that is meant ──
console.log('cleanShell: what it takes off and seals, and what it leaves')
{
  const size = [40, 24, 20], [w, h, d] = size, cells = new Uint16Array(w * h * d), i = (x, y, z) => x + w * (z + d * y)
  const set = (x, y, z, k = PAINT) => { cells[i(x, y, z)] = k }
  // A shell one cell thick from x 4 to 35, y 2 to 15, z 3 to 16; its back third's roof a staircase down to x 4 whose
  // steps meet only at their edges.
  const roof = (x) => (x >= 12 ? 15 : 7 + x - 4)
  for (let y = 2; y <= 15; y++) for (let z = 3; z <= 16; z++) for (let x = 4; x <= 35; x++) {
    if (y > roof(x)) continue
    const skin = x === 4 || x === 35 || z === 3 || z === 16 || y === 2 || y === roof(x)
    if (skin) set(x, y, z)
  }
  // Glazed windows in both sides.
  for (let y = 10; y <= 13; y++) for (let x = 18; x <= 24; x++) { set(x, y, 3, GLASS_); set(x, y, 16, GLASS_) }
  // Faults: a pinhole in the roof, a speck a cell off the side, a nub on the roof.
  cells[i(28, 15, 9)] = 0
  set(30, 8, 0)
  set(26, 16, 6)
  // Meant: an aerial on the roof, a mirror each side, a flap by the tyres with a pinhole in its rows, a diagonal pole.
  for (let y = 16; y <= 19; y++) set(14, y, 10, TRIM)
  set(27, 12, 2); set(27, 12, 17)
  for (let y = 0; y <= 3; y++) for (let x = 6; x <= 12; x++) set(x, y, 1, TRIM)
  cells[i(8, 1, 1)] = 0
  for (let t = 0; t < 4; t++) set(36 + t, 15 + t, 10, TRIM)
  const c = cleanShell(cells, size, (k) => k === PAINT), at = (x, y, z) => c.kinds[i(x, y, z)]
  const sealed = Uint16Array.from(cells); sealed[i(28, 15, 9)] = PAINT
  const before = leaksOf(sealed, size).length, inside = outsideAir(sealed, size)
  check(before > 0 && leaksOf(c.kinds, size).length === 0 && c.leaks >= before, `the staircase's ${before} cells where a ray passes between edges are sealed from inside (${c.leaks} filled), none left`)
  check(at(28, 15, 9) === PAINT && c.holes === 1, `the pinhole in the roof is sealed with paint (${c.holes} hole)`)
  check(!at(30, 8, 0) && c.specks === 1, `the speck beside the side is taken off (${c.specks} speck)`)
  check(!at(26, 16, 6) && c.pimples === 1, `the nub on the roof is smoothed (${c.pimples} pimple)`)
  check([10, 13].every((y) => at(18, y, 3) === GLASS_ && at(24, y, 16) === GLASS_), 'the windows stay glass')
  check([16, 17, 18, 19].every((y) => at(14, y, 10) === TRIM), 'the aerial stays, to its tip')
  check(at(27, 12, 2) === PAINT && at(27, 12, 17) === PAINT, 'the pair of mirrors stays')
  check(!at(8, 1, 1), 'a pinhole among the tyres\' rows is left')
  check([0, 1, 2, 3].every((t) => at(36 + t, 15 + t, 10) === TRIM), 'the diagonal pole stays, to its tip')
  check(c.kinds.every((k, j) => k === cells[j] || [i(28, 15, 9), i(30, 8, 0), i(26, 16, 6)].includes(j) || (!cells[j] && !inside[j])), 'nothing else changes: what it seals for the staircase is shut inside')
  // A window left open stays open: the box opened on one side by a pane's width.
  const open = Uint16Array.from(c.kinds)
  for (let y = 10; y <= 13; y++) for (let x = 18; x <= 24; x++) open[i(x, y, 16)] = 0
  const o = cleanShell(open, size, (k) => k === PAINT)
  check([10, 11, 12, 13].every((y) => [18, 21, 24].every((x) => !o.kinds[i(x, y, 16)])) && o.holes === 0, 'an open window stays open')

  // ── Coarser keeps the skin shut ──
  console.log('coarser: a skin one cell thick stays shut at every coarseness')
  const whole = c.kinds, old = (kinds, by) => {
    const cs = size.map((v) => Math.ceil(v / by)), out = new Uint16Array(cs[0] * cs[1] * cs[2])
    for (let y = 0; y < cs[1]; y++) for (let z = 0; z < cs[2]; z++) for (let x = 0; x < cs[0]; x++) {
      let n = 0, k = 0
      for (let b = 0; b < by; b++) for (let e = 0; e < by; e++) for (let a = 0; a < by; a++) { const X = x * by + a, Y = y * by + b, Z = z * by + e; if (X < w && Y < h && Z < d && whole[i(X, Y, Z)]) { n++; k = whole[i(X, Y, Z)] } }
      if (n * 3 >= by ** 3) out[x + cs[0] * (z + cs[2] * y)] = k
    }
    return { kinds: out, size: cs }
  }
  for (const by of [2, 4]) {
    const now = coarser(whole, size, by), was = old(whole, by)
    check(shut(now.kinds, now.size) > 0 && leaksOf(now.kinds, now.size).length === 0, `by ${by}: shut (${shut(now.kinds, now.size)} cells of air inside), no leaks; the rule it replaced left ${shut(was.kinds, was.size)} shut`)
  }
}

// ── polishShelfCar: grey-car shut lines inside lighter reflection bands stay dark ──
console.log('polishShelfCar: grey-car shut lines stay through highlight bands')
{
  const size = [140, 50, 70], [w, h, d] = size, cells = new Uint16Array(w * h * d), i = (x, y, z) => x + w * (z + d * y)
  const grey = (step) => STEEL | ((1 + step) << 8)
  // Box shell with dominant dark grey L13 paint, a mid-grey flank (L12) with a vertical shut line at x=84,
  // and a studio-reflection band across y=22..25 (L8..L11) where the shut line sits at L9..L12.
  for (let y = 4; y <= 44; y++) for (let z = 6; z <= 63; z++) for (let x = 6; x <= 133; x++) {
    if (x === 6 || x === 133 || z === 6 || z === 63 || y === 4 || y === 44) cells[i(x, y, z)] = grey(13)
  }
  for (let y = 16; y <= 33; y++) for (let x = 60; x <= 120; x++) {
    const band = y <= 21 ? 12 : y <= 23 ? 8 : y <= 25 ? 11 : 12
    const step = x === 84 ? band + 1 : band
    cells[i(x, y, 6)] = grey(step)
    cells[i(x, y, 63)] = grey(step)
  }
  const paint = paintOf(cells), out = polishShelfCar('suv', cells, size, paint).kinds
  let kept = 0
  for (let y = 16; y <= 33; y++) {
    const k = out[i(84, y, 6)], l = out[i(82, y, 6)], r = out[i(86, y, 6)]
    if (k && l && r && lightOf(k) > lightOf(l) && lightOf(k) > lightOf(r)) kept++
  }
  check(kept === 18, `grey-car shut line kept through dark and reflection bands (${kept}/18 rows)`)
}

// ── The hand-written car ──
console.log('fineCar: its look')
{
  const car = fineCar([0, 0, 0]), look = car.fine[0], [w, h, d] = look.size, kinds = look.cells, per = look.per
  let filled = 0, polished = 0, paint = 0
  for (const k of kinds) if (k) { filled++; if (k & 128) polished++; if ((k & 15) === STEEL && ((k >> 8) & 255) === 20) paint++ }
  const faces = exposedFaces(kinds, look.size)
  check(lookWithin([look], faces) && look.size.join() === '168,52,72' && per === 4, `${filled} cells filled of ${look.size.join(' x ')}, ${faces} faces: within what a page draws`)
  check(polished > 20000 && polished === paint, `its paint is polished: ${polished} cells, every one of its red steel`)
  const c = cleanShell(kinds, look.size, (k) => (k & 128) !== 0)
  check(c.specks + c.holes + c.leaks + c.pimples === 0, `no specks, holes, leaks or pimples (${c.specks}, ${c.holes}, ${c.leaks}, ${c.pimples})`)
  // From the driver's eye: rays ahead (20 degrees either way, 4 below to 15 above) meet nothing but glass before they
  // leave the car, and nothing is within 7.5 cm of the eye.
  const eye = car.eye.map((v) => v * per), at = (x, y, z) => { const X = Math.floor(x), Y = Math.floor(y), Z = Math.floor(z); return X < 0 || Y < 0 || Z < 0 || X >= w || Y >= h || Z >= d ? -1 : kinds[X + w * (Z + d * Y)] }
  let near = 0
  for (let c2 = -3; c2 <= 3; c2++) for (let b = -3; b <= 3; b++) for (let a = -3; a <= 3; a++) if (Math.hypot(a, b, c2) <= 3 && at(eye[0] + a, eye[1] + b, eye[2] + c2) > 0) near++
  const blocked = []
  for (let yaw = -20; yaw <= 20; yaw += 4) for (let pitch = -4; pitch <= 15; pitch += 3) {
    const ya = (yaw * Math.PI) / 180, pa = (pitch * Math.PI) / 180, dir = [Math.cos(pa) * Math.cos(ya), Math.sin(pa), Math.cos(pa) * Math.sin(ya)]
    for (let t = 0; t < 400; t += 0.25) {
      const k = at(eye[0] + dir[0] * t, eye[1] + dir[1] * t, eye[2] + dir[2] * t)
      if (k < 0 || (k && (k & 15) === GLASS)) break
      if (k) { blocked.push(`${yaw},${pitch}`); break }
    }
  }
  check(near === 0, `nothing within 7.5 cm of the driver's eye (${near} cells)`)
  check(!blocked.length, `from the driver's seat ahead, nothing but glass before the road (${blocked.length ? `blocked at ${blocked.join(' ')}` : '88 rays'})`)
  const summonLike = sculptCoupe({ ...GT_COUPE, paint: PAINT })
  check(summonLike.size.join() === '180,52,77', `the GT coupe (the library's and G's) is ${summonLike.size.join(' x ')} cells at 2.5 cm`)

  // #61: every car wears a fine look (car(), KEPT.car, KEPT.kart), carving wheel wells bites zero painted fender
  // voxels, and the wheel-well backing wall is dark matte liner rather than body paint.
  const plainCar = makeCar([0, 0, 0])
  check(plainCar.fine?.length === 1 && plainCar.fine[0].per === 4, 'car() wears a 2.5 cm fine look (no plain coarse cars)')
  const carved = carveWheelWells(kinds, look.size, per, look.low, car.motor, car.size)
  let paintToAir = 0, outerLiner = 0, wallLiner = 0, wallPaint = 0
  const isRed = (k) => (k & 15) === STEEL && ((k >> 8) & 255) === 20
  for (let i = 0; i < kinds.length; i++) {
    if (isRed(kinds[i]) && carved && carved.kinds[i] === 0) paintToAir++
  }
  const S = per * 10, archR = 0.3 + 0.045
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const k = carved ? carved.kinds[x + w * (z + d * y)] : kinds[x + w * (z + d * y)]
    if (!k) continue
    const X = (x + 0.5) / S, Y = (y + 0.5) / S
    const rArch = Math.min(Math.hypot(X - 0.7, Y - 0.3), Math.hypot(X - 3.5, Y - 0.3))
    if ((z <= 1 || z >= d - 2) && y >= 8 && y <= 28 && rArch < archR + 0.08 && k === COUPE_KINDS.liner) outerLiner++
    if ((z === 12 || z === d - 13) && rArch < archR - 0.04 && Y > 0.22) {
      if (k === COUPE_KINDS.liner) wallLiner++
      else if (isRed(k)) wallPaint++
    }
  }
  check(!!carved && paintToAir === 0, `carveWheelWells bites zero painted fender voxels to air (${paintToAir} removed)`)
  check(outerLiner === 0 && wallLiner > 100 && wallPaint === 0, `wheel-well backing wall is dark matte liner with no liner bleeding onto outer fender skin (outerLiner=${outerLiner}, wallLiner=${wallLiner}, wallPaint=${wallPaint})`)

  const keptCar = KEPT.car(0), keptKart = KEPT.kart(2)
  let kartFilled = 0, kartPolished = 0
  for (const k of keptKart.fine?.[0]?.cells ?? []) if (k) { kartFilled++; if (k & 128) kartPolished++ }
  check(keptCar.fine?.length === 1 && keptCar.fine[0].per === 4 && Array.isArray(keptCar.eye), 'KEPT.car wears a 2.5 cm fine look with driver eye')
  check(keptKart.fine?.length === 1 && keptKart.fine[0].per === 4 && kartFilled > 5000 && lookWithin(keptKart.fine, exposedFaces(keptKart.fine[0].cells, keptKart.fine[0].size)) && kartPolished > 1000 && Array.isArray(keptKart.eye), `KEPT.kart wears a 2.5 cm sculpted fine look (${kartFilled} cells, ${kartPolished} polished paint)`)
}

// ── The library ──
console.log('the SF library: repainted cleanly, shut at every coarseness')
{
  const dir = mkdtempSync(join(tmpdir(), 'sculpt-cars-'))
  try {
    const made = spawnSync(process.execPath, ['sf/cars.mjs', dir], { cwd: here, encoding: 'utf8' })
    if (made.status !== 0) throw new Error(made.stderr)
    const unrun = (runs, palette, n) => { const b = Buffer.from(runs, 'base64'), c = new Uint16Array(n); let i = 0, at = 0; const leb = () => { let v = 0, s = 1, x; do { x = b[i++]; v += (x & 127) * s; s *= 128 } while (x & 128); return v }; while (i < b.length) { const n2 = leb(), which = leb(); c.fill(palette[which], at, at + n2); at += n2 } return c }
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    const missingShelf = Array.isArray(index.missingShelf) ? index.missingShelf : []
    // #100 / #319: every drivable vehicle in the SF library and every procedural robotaxi service wears a fine look (per >= 4).
    // Two kept cars (saloon, suv) live in ~/.village/engine/kept-cars/shelf on the Mac; off the Mac, check every repo-backed
    // vehicle plus any shelf cars present and report the skipped shelf cars explicitly.
    const drivable = index.cars.map((entry) => ({ entry, car: JSON.parse(readFileSync(join(dir, entry.path), 'utf8')) })).filter(({ car }) => !!car.motor)
    const expectedDrivable = Math.max(5, 7 - missingShelf.length)
    if (missingShelf.length) {
      console.log(`  skip shelf-only cars absent on this machine (${missingShelf.join(', ')} not in ~/.village/engine/kept-cars/shelf); checking ${drivable.length} of 7 drivable vehicles`)
    }
    check(drivable.length >= expectedDrivable && drivable.every(({ car }) => car.looks?.some((l) => l.per >= 4)), `every drivable SF vehicle wears a fine look (per >= 4, ${drivable.length}/${expectedDrivable} expected): ${drivable.map(({ entry, car }) => `${entry.id}@${Math.max(...(car.looks ?? []).map((l) => l.per))}`).join(', ')}`)
    for (const svc of ROBOTAXI_SERVICES) {
      const m = buildRobotaxiModel(svc)
      check(!!m.motor && m.looks.some((l) => l.per >= 4), `procedural robotaxi ${svc.id} is drivable and wears a fine look (per >= 4)`)
    }
    for (const entry of index.cars.filter((c) => ['coupe', 'saloon', 'suv', 'hatch', 'van', 'truck'].includes(c.id))) {
      const car = JSON.parse(readFileSync(join(dir, entry.path), 'utf8')), first = car.looks[0], n = (l) => l.size[0] * l.size[1] * l.size[2]
      const looks = car.looks.map((l) => ({ l, kinds: unrun(l.runs, l.palette, n(l)) })).filter(({ l }) => Math.abs(l.size[0] / l.per - first.size[0] / first.per) < 3)
      const said = looks.map(({ l, kinds }) => `${l.per}: ${shut(kinds, l.size)} shut, ${leaksOf(kinds, l.size).length} leaks`)
      check(looks.every(({ l, kinds }) => shut(kinds, l.size) > 0 && leaksOf(kinds, l.size).length === 0), `${car.name}, its outside at each coarseness (${said.join('; ')})`)
      if (entry.id === 'saloon' || entry.id === 'suv') {
        // The kept Marconi 3 and Richter K3, polished in place (sf/sculpt-cars.mjs `polishShelfCar`).
        // 1. The paint is more than one kind: its thin shade (seams, shut lines), chrome and pale badges stay apart from
        //    it. The polish that made it one kind took them with it, and the owner sent it back.
        const paintKinds = first.palette.filter((k, j) => k && first.roles?.[j] === 'paint')
        check(paintKinds.length >= 8, `${entry.id}: its paint is not one flat kind (${paintKinds.length} kinds of paint >= 8)`)
        // 2. Real high-res 1.25 cm (per=8) interior look preserved alongside cleaned exterior.
        check(car.looks.some((l) => l.per === 8), `${entry.id}: preserves real 1.25 cm (per=8) interior detail`)
        const kinds = looks[0].kinds, [w, h, d] = first.size
        // (#257) The owner asked for the two to be lifelike, and a fresh eye beside photographs listed what was not.
        // Held here, of the look the library ships:
        // a. Its height and width for its length are the car's own. The sheets drew both about a twentieth short, the
        //    bench set them to their true length, and the saloon stood so tall it read as its maker's taller car.
        {
          const TRUE = { saloon: [1.443 / 4.694, 1.849 / 4.694], suv: [1.676 / 4.708, 1.891 / 4.708] }[entry.id]
          let x0 = w, x1 = 0, top = 0, z0 = d, z1 = 0
          for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if (kinds[x + w * (z + d * y)]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y > top) top = y; if (y < h * 0.45) { if (z < z0) z0 = z; if (z > z1) z1 = z } }
          const long = x1 - x0 + 1, tall = (top + 1) / long / TRUE[0] - 1, wide = (z1 - z0 + 1) / long / TRUE[1] - 1
          check(Math.abs(tall) < 0.02 && Math.abs(wide) < 0.03, `${entry.id}: as tall and as wide for its length as the car is (${(tall * 100).toFixed(1)}% and ${(wide * 100).toFixed(1)}% off; within 2% and 3%)`)
        }
        // b. Each wing mirror is one rounded housing: what stands out from a side at its windows' height is one part
        //    (a stray cell or two at the door's edge aside) that fills half the box round it or more. The bench's was
        //    a heap on a ragged arm with loose cells beside it: three or four parts, a fifth of their box or less.
        {
          const said = [], ok = standingOut(kinds, first.size).map((cells) => {
            const key = (c) => c[0] + 1000 * (c[1] + 1000 * c[2]), all = new Map(cells.map((c) => [key(c), c])), seen = new Set()
            let most = []
            for (const c of cells) {
              if (seen.has(key(c))) continue
              const part = [], stack = [c]
              seen.add(key(c))
              while (stack.length) { const q = stack.pop(); part.push(q); for (const [a, b, e] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) { const k = q[0] + a + 1000 * (q[1] + b + 1000 * (q[2] + e)); if (all.has(k) && !seen.has(k)) { seen.add(k); stack.push(all.get(k)) } } }
              if (part.length > most.length) most = part
            }
            const span = (k) => Math.max(...most.map((p) => p[k])) - Math.min(...most.map((p) => p[k])) + 1, full = most.length / Math.max(1, span(0) * span(1) * span(2))
            said.push(`${most.length} of ${cells.length} cells, ${full.toFixed(2)} of its box`)
            return most.length >= 60 && most.length >= cells.length * 0.95 && full >= 0.4
          })
          check(ok.every(Boolean), `${entry.id}: each wing mirror is one rounded housing (${said.join('; ')})`)
        }
        // c. Nothing of the sheet's shadow lies on the ground beside its tyres, no paint lies behind its skin (the
        //    inside of a pillar is its dark lining, not a second car seen through the glass), and no small pocket of
        //    air is shut in its skin (a face onto one is drawn as the raw cell it is).
        {
          const feet = [...new Set(car.motor.feet.map((f) => (f.at[0] - first.low[0]) * first.per))], air = outsideAir(kinds, first.size), painted = new Set(paintKinds)
          let behind = 0
          for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < w - 1; x++) {
            const i = x + w * (z + d * y)
            if (!painted.has(kinds[i])) continue
            let near = false
            for (let b = -1; b <= 1 && !near; b++) for (let c = -1; c <= 1 && !near; c++) for (let a = -1; a <= 1 && !near; a++) near = !!air[i + a + w * (c + d * b)]
            if (!near) behind++
          }
          const shadow = groundClear(kinds, first.size, feet).cleared, pockets = fillPockets(kinds, first.size).filled
          check(shadow === 0 && behind < 100 && pockets === 0, `${entry.id}: no shadow on the ground (${shadow} cells), no paint behind its skin (${behind}), no pockets shut in it (${pockets})`)
        }
        // 3. Every cell of the skin on the side kept as scanned (the left; the right is its mirror) that the scan had as
        //    trim or a badge is the kind the scan gave it, but where the mirror slab was cut, the kidneys were framed,
        //    or the paint's colour two hues off was folded into the paint or drawn grey as chrome is. (Lamps and glass
        //    are redrawn as the reference photos have them, and held below.)
        //    4. Its shut lines (cells on the door flank darker than the flank two cells either side) are kept: evening
        //    the grey car's paint without keeping its thin shade took 17 of the SUV's 21.
        const record = shelfRecord(entry.id)
        if (record) {
          const scannedPaint = paintOf(record.kinds), scanned = cleanShell(record.kinds, record.size, scannedPaint).kinds
          // A car with a detail atlas (sf/detail.mjs) has its seams, badges and trim in the picture, and its cells are
          // made to agree with it. Its seams are then looked for in the picture, at the scan's own places. Its trim is
          // held as the polish leaves it, before the picture is laid on: what the scan called trim is partly shade the
          // sheet's light left in the paint, which the picture's own map calls paint, so the scan's trim is not a list
          // of what the picture must draw (test/car-detail.mjs holds the picture to its lamps, badges and windows).
          const atlas = car.detail ? readPng(Buffer.from(car.detail.png, 'base64')) : null
          // Without a detail atlas (hosts with the shelf .json but no .sheet.png/.materials.png), `kinds` is the shipped
          // look after `squash(SHELF_SCALE[entry.id])`; squash `scanned` by the same factor so cells align 1:1.
          const [tall, wide] = SHELF_SCALE[entry.id]
          const ref = atlas ? scanned : squash(scanned, record.size, tall, wide, 0, d / 2)
          const own = atlas ? polishShelfCar(entry.id, scanned, record.size, scannedPaint).kinds : kinds, air = outsideAir(own, first.size)
          // How much the picture draws over a cell seen from a side ('left', 'right'), from above ('top') or an end: the most of its texels' alpha.
          const SLOT = { right: [0, 0], left: [0, 328], top: [0, 656], front: [1032, 0], rear: [1032, 328] }
          const drawn = (view, u, v) => { let most = 0; for (let b = 0; b < 4; b++) for (let a = 0; a < 4; a++) most = Math.max(most, atlas.data[((SLOT[view][1] + v * 4 + b) * atlas.width + SLOT[view][0] + u * 4 + a) * 4 + 3]); return most }
          const paintHue = (() => { const k = ref.find((q) => q && scannedPaint(q) && ((q >> 8) & 255) >= 16); return k ? Math.floor((((k >> 8) & 255) - 16) / 10) : -1 })()
          const twoOff = (k) => { const c = (k >> 8) & 255; if (paintHue < 0 || c < 16) return false; const d = Math.abs(Math.floor((c - 16) / 10) - paintHue) % 24; return Math.min(d, 24 - d) === 2 }
          let skin = 0, same = 0
          for (let y = 1; y < h - 1; y++) for (let z = 1; z < Math.floor(d / 2) - 2; z++) for (let x = 1; x < w - 1; x++) {
            if (x >= w * 0.55 && x <= w * 0.75 && y < h * 0.75) continue
            const i = x + w * (z + d * y), k = own[i], was = ref[i]
            if (!k || !was || scannedPaint(was) || twoOff(was) || (was & 15) === 15 || (was & 15) === 11 || (entry.id === 'suv' && x >= w * 0.9)) continue
            if (!(air[i - 1] || air[i + 1] || air[i - w] || air[i + w] || air[i - w * d] || air[i + w * d])) continue
            skin++
            if (k === was) same++
          }
          const pct = (100 * same) / Math.max(1, skin)
          check(pct >= 97, `${entry.id}: its trim and badges are as scanned${atlas ? ', polished, before its picture is laid on' : ''} (${same}/${skin} = ${pct.toFixed(1)}% >= 97%)`)
          const seams = (cells) => {
            const flank = (x, y) => { for (let z = 0; z < d / 2; z++) { const k = cells[x + w * (z + d * y)]; if (k) return k } return 0 }
            let n = 0
            for (let x = 62; x <= 128; x++) for (let y = 16; y <= 33; y++) {
              const k = flank(x, y), l = flank(x - 2, y), r = flank(x + 2, y)
              if (k && l && r && lightOf(k) > lightOf(l) && lightOf(k) > lightOf(r)) n++
            }
            return n
          }
          // (In the picture: a seam drawn on the flank at the scan's seam, or a cell either side of it.)
          const seamsDrawn = () => {
            const flank = (x, y) => { for (let z = 0; z < d / 2; z++) { const k = scanned[x + w * (z + d * y)]; if (k) return k } return 0 }
            let n = 0
            for (let x = 62; x <= 128; x++) for (let y = 16; y <= 33; y++) {
              const k = flank(x, y), l = flank(x - 2, y), r = flank(x + 2, y)
              if (k && l && r && lightOf(k) > lightOf(l) && lightOf(k) > lightOf(r) && Math.max(drawn('left', x - 1, y), drawn('left', x, y), drawn('left', x + 1, y)) >= 60) n++
            }
            return n
          }
          const had = seams(ref), has = atlas ? seamsDrawn() : seams(own)
          if (had >= 10) check(has >= had * 0.75, `${entry.id}: its shut lines are kept${atlas ? ' in its picture' : ''} (${has} of the scan's ${had} >= 75%)`)
        }
        // 4. Clean L/R exterior symmetry (< 0.5% asymmetric exterior cells, allowing Richter K3's real rear-glass wiper).
        let sumMid = 0, midCount = 0
        for (let x = Math.floor(w * 0.32); x <= Math.floor(w * 0.58); x++) {
          for (let y = Math.floor(h * 0.25); y <= Math.floor(h * 0.50); y++) {
            let lz = d, rz = -1
            for (let z = 0; z < d; z++) if (kinds[x + w * (z + d * y)]) { if (z < lz) lz = z; if (z > rz) rz = z }
            if (rz > lz + d * 0.5) { sumMid += lz + rz; midCount++ }
          }
        }
        const mirrorSum = midCount > 0 ? Math.round(sumMid / midCount) : d - 1
        const outAir = outsideAir(kinds, first.size)
        let extTotal = 0, extAsym = 0
        for (let y = 0; y < h; y++) for (let z = 0; z < Math.floor(d / 2); z++) {
          const mz = mirrorSum - z
          if (mz < 0 || mz >= d) continue
          for (let x = 0; x < w; x++) {
            const iL = x + w * (z + d * y), iR = x + w * (mz + d * y)
            const kL = kinds[iL], kR = kinds[iR]
            if (!kL && !kR) continue
            const exposed = (i) => {
              const xx = i % w, zz = Math.floor(i / w) % d, yy = Math.floor(i / (w * d))
              return xx === 0 || xx === w - 1 || yy === 0 || yy === h - 1 || zz === 0 || zz === d - 1
                || outAir[i - 1] || outAir[i + 1] || outAir[i - w] || outAir[i + w] || outAir[i - w * d] || outAir[i + w * d]
            }
            if (!exposed(iL) && !exposed(iR)) continue
            extTotal++
            if (kL !== kR) extAsym++
          }
        }
        const asymPct = (100 * extAsym) / Math.max(1, extTotal)
        check(asymPct < 0.5, `${entry.id}: symmetric exterior shell (${extAsym}/${extTotal} = ${asymPct.toFixed(2)}% < 0.5%)`)
        // 5. Zero vertical mirror-extrusion buttress slab (including 1-cell shoulder steps) down lower front doors.
        const midDoorX = 104
        let maxDoorProtrusion = 0
        for (let x = 113; x <= 126; x++) {
          for (let y = 12; y <= 32; y++) {
            let zMir = d, zMid = d
            for (let z = 0; z < d / 2; z++) { if (kinds[x + w * (z + d * y)]) { zMir = z; break } }
            for (let z = 0; z < d / 2; z++) { if (kinds[midDoorX + w * (z + d * y)]) { zMid = z; break } }
            if (zMid < d && zMir < d) maxDoorProtrusion = Math.max(maxDoorProtrusion, zMid - zMir)
          }
        }
        check(maxDoorProtrusion === 0, `${entry.id}: zero vertical mirror-extrusion slab or shoulder down front door (max protrusion ${maxDoorProtrusion} cells)`)
        // 6. White is white on its doors: in white, the door flank (y=16..33, x=60..130, as seen from its side) is near
        //    white but for seams and shade, with no black blotches where the SUV's photographed dark grey was left out
        //    of its paint (the owner saw them).
        const white = car.variants.find((v) => v.name === 'white')
        if (white) {
          const wk = unrun(first.runs, white.looks[0], n(first))
          let door = 0, light = 0, black = 0
          for (let x = 60; x <= 130; x++) for (let y = 16; y <= 33; y++) {
            for (let z = 0; z < d / 2; z++) {
              const k = wk[x + w * (z + d * y)]
              if (!k) continue
              door++
              const c = (k >> 8) & 255, step = c >= 1 && c <= 15 ? c - 1 : 7
              if ((k & 15) !== GLASS && step <= 3) light++
              if ((k & 15) !== GLASS && step >= 11) black++
              break
            }
          }
          check(light >= door * 0.85 && black <= door * 0.03, `${entry.id}: in white, its doors are white (${light}/${door} light >= 85%, ${black} black <= 3%)`)
        }
        // 8. Its glass is tinted as the cars' is: the roof dark, not a clear bubble (the reviewers' first fault against
        //    the photos), and the windscreen lighter than the roof.
        //    (The roof: glass that looks up within three cells of the highest. A windscreen brought flush with its
        //    frame is a few cells thick, and its steps look up too.)
        let roof = 0, roofDark = 0, screen = 0, screenLight = 0, highest = 0
        for (let i = 0; i < kinds.length; i++) if ((kinds[i] & 15) === GLASS) highest = Math.floor(i / (w * d))
        for (let y = 1; y < h - 1; y++) for (let z = 1; z < d - 1; z++) for (let x = 1; x < w - 1; x++) {
          const i = x + w * (z + d * y), k = kinds[i]
          if ((k & 15) !== GLASS || kinds[i + w * d]) continue
          const c = (k >> 8) & 255
          if (!kinds[i + 1] && kinds[i - 1]) { screen++; if (c >= 1 && c <= 12) screenLight++ }
          else if (kinds[i + 1] && kinds[i - 1] && y >= highest - 3) { roof++; if (c >= 13 && c <= 15) roofDark++ }
        }
        check(roofDark >= roof * 0.8 && screenLight >= screen * 0.6, `${entry.id}: tinted glass (roof ${roofDark}/${roof} dark, windscreen ${screenLight}/${screen} lighter than the roof)`)
        // 9. It drives on wheels drawn as its own are (page/wheels.ts `WheelLook`), not the stock five silver spokes.
        check(!!car.motor?.wheels?.spokes && !!car.motor.wheels.rim, `${entry.id}: its own wheels' look (${JSON.stringify(car.motor?.wheels)})`)
        if (entry.id === 'saloon') {
          // 11. No bar of paint across the side windows (the reviewers: each window two stacked panes, split by red).
          //     Held on the cells that ship. With a detail atlas, a cell that touches the pane is the band of trim the
          //     picture draws round it as pane (sf/detail.mjs `rebase`), and no bar: what stands before the pane across
          //     a gap, as the bar did, still is.
          const barOf = (cells, apart = false) => {
            let bar = 0
            for (let y = 1; y < Math.floor(h * 0.78); y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
              const k = cells[x + w * (z + d * y)]
              if (!k || (k & 15) === GLASS || (k & 15) === 15 || (cells[x + w * (z + d * (y - 1))] & 15) !== GLASS) continue
              const inward = z < d / 2 ? 1 : -1
              if (apart && cells[x + w * (z + inward + d * y)]) continue
              for (let n = 1; n <= 7; n++) { const q = z + inward * n; if (q >= 0 && q < d && (cells[x + w * (q + d * y)] & 15) === GLASS) { bar++; break } }
            }
            return bar
          }
          const scannedBar = record ? barOf(cleanShell(record.kinds, record.size, paintOf(record.kinds)).kinds) : null, bar = barOf(kinds, !!car.detail)
          if (scannedBar) check(bar <= scannedBar * 0.25, `${entry.id}: no bar of paint across its side windows (${bar} cells, the scan's ${scannedBar}: <= 25%)`)
        }
        if (entry.id === 'suv') {
          // 10. The kidneys in a chrome frame (the reviewers: a barcode with no frame).
          const CHROME = 12 | ((16 + 140) << 8)
          let framed = 0
          for (let i = 0; i < kinds.length; i++) if (kinds[i] === CHROME && i % w >= w * 0.9) framed++
          check(framed >= 40, `${entry.id}: its kidneys are framed in chrome (${framed} cells >= 40)`)
        }
        // 7. Headlamps are not tinted by the red of the body reflected in their photographed lenses; tail lamps keep red.
        let redHead = 0, redTail = 0
        for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
          const k = kinds[x + w * (z + d * y)], c = (k >> 8) & 255
          if ((k & 15) !== 15 || c < 16 || ![22, 23, 0, 1].includes(Math.floor((c - 16) / 10))) continue
          if (x >= w * 0.6) redHead++
          if (x < w * 0.3) redTail++
        }
        check(redHead === 0 && redTail >= 50, `${entry.id}: headlamps neutral (${redHead} red cells), tail lamps red (${redTail} cells >= 50)`)
        // 8. Properly proportioned wheels matching real baked tire arches, and wheel-well liner keeps shell watertight
        // so carving arches never floods hollow doors with outside air or bends flat door smooth normals.
        const wCarved = carveWheelWells(kinds, first.size, first.per, first.low, car.motor, car.size)
        const minW = Math.min(...(wCarved?.profile.feet.map((f) => f.radius) ?? [0]))
        const wantMinW = entry.id === 'suv' ? 3.7 : 3.35
        check(minW >= wantMinW, `${entry.id}: arch-fitted wheels (radius ${minW.toFixed(2)} >= ${wantMinW})`)
        const carvedShut = wCarved ? shut(wCarved.kinds, first.size) : 0
        check(carvedShut > 300000, `${entry.id}: carved wheel wells stay sealed (${carvedShut} shut interior cells)`)
        // 9. Zero per=8 interior voxels poking through or flush with the outer flank skin of look[0].
        const intLook = car.looks.find((l) => l.per === 8)
        let intPoke = 0
        if (intLook) {
          const iK = unrun(intLook.runs, intLook.palette, n(intLook))
          const [w1, h1, d1] = intLook.size
          const minZ = new Int16Array(w * h).fill(d), maxZ = new Int16Array(w * h).fill(-1)
          for (let y0 = 0; y0 < h; y0++) for (let x0 = 0; x0 < w; x0++) {
            let lz = d, rz = -1
            for (let z0 = 0; z0 < d; z0++) if (kinds[x0 + w * (z0 + d * y0)]) { if (z0 < lz) lz = z0; if (z0 > rz) rz = z0 }
            minZ[y0 * w + x0] = lz; maxZ[y0 * w + x0] = rz
          }
          for (let y1 = 0; y1 < h1; y1++) {
            const y0 = Math.floor(((y1 + 0.5) / intLook.per + intLook.low[1] - first.low[1]) * first.per)
            if (y0 < 0 || y0 >= h) continue
            for (let x1 = 0; x1 < w1; x1++) {
              const x0 = Math.floor(((x1 + 0.5) / intLook.per + intLook.low[0] - first.low[0]) * first.per)
              if (x0 < 0 || x0 >= w) continue
              const lz = minZ[y0 * w + x0], rz = maxZ[y0 * w + x0]
              if (rz <= lz) continue
              for (let z1 = 0; z1 < d1; z1++) {
                if (!iK[x1 + w1 * (z1 + d1 * y1)]) continue
                const z0 = ((z1 + 0.5) / intLook.per + intLook.low[2] - first.low[2]) * first.per
                if (z0 <= lz + 0.5 || z0 >= rz + 0.5) intPoke++
              }
            }
          }
        }
        check(intPoke === 0, `${entry.id}: zero per=8 interior voxels poking through outer door skin (${intPoke})`)
      }
      if (entry.id !== 'coupe') continue
      // Repainted: none of its own red left in any colour it is also seen in (test/street.mjs asks under 0.3% of every car).
      const kinds = looks[0].kinds, count = new Map()
      for (const k of kinds) if (k) count.set(k, (count.get(k) ?? 0) + 1)
      for (const v of car.variants) {
        const pal = v.looks[0], hue = (k) => { const c = (k >> 8) & 255; return c >= 16 ? Math.floor((c - 16) / 10) : -1 }
        let left = 0
        first.palette.forEach((k, j) => { const to = pal[j]; if (to && (to & 15) !== GLASS && (to & 15) !== 15 && [23, 0, 1].includes(hue(to))) left += count.get(k) ?? 0 })
        check(left === 0, `the coupe in ${v.name}: ${left} cells still red (0.00%)`)
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

if (failures.length) { console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('\nsculpt-cars: ok')
