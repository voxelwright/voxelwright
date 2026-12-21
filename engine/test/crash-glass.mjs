// A window blown out in a crash (page/skin-clip.ts `stripWindowGlass`, #958). Which window each glass cell is was found
// inside the blow's frame, every cell probed for the way to the outside air round it: 10 to 12 ms a window on the page's
// thread in a chase, 20 to 35 ms here. `glassPaneSteps` finds a look's panes once, ahead, a slice at a time (living.ts
// `tendPanes`); the blow then walks only its window's cells. This holds the strip to the same cells it took before, to a
// small part of the work in the blow, the finding to slices, and the surface filter to the window's box.
//
//   node test/crash-glass.mjs
import { outsideAir } from '../page/voxel-shell.ts'
import { GT_COUPE, sculptCoupeScript } from './fixtures/coupe-shell.ts'
import { MAT_GLASS, glassPaneSteps, glassPanes, stripWindowGlass } from '../page/skin-clip.ts'
import { filterCarvedSurface } from '../page/wheel-carve.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const same = (a, b) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true }
const best = (fn, n) => { let low = Infinity; for (let i = 0; i < n; i++) { const t = performance.now(); fn(); low = Math.min(low, performance.now() - t) } return low }

// The coupe at the page's 4 cells to a body cell: 0.72 M cells, 14 K of them glass.
const per = 4, car = sculptCoupeScript({ ...GT_COUPE, per }), { cells: kinds, size } = car, [w, h, d] = size
const glass = []
for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) if ((kinds[(y * d + z) * w + x] & 15) === MAT_GLASS) glass.push(x, y, z)
const known = { outside: outsideAir(kinds, size), glass: Int16Array.from(glass) }
// A baked surface of corner words over every corner of a solid cell, as the page's looks carry.
const corners = []
for (let i = 0; i < kinds.length; i += 7) if (kinds[i]) { const x = i % w, r = (i - x) / w, z = r % d, y = (r - z) / d; corners.push((y * (d + 1) + z) * (w + 1) + x, i) }
const surface = Uint32Array.from(corners)
check(glass.length > 10_000, `the coupe has its glass (${glass.length / 3} cells)`)

for (const front of [0, 1, 2, 3]) {
  // Found ahead, a slice at a time, as a page finds them between frames.
  const steps = glassPaneSteps(kinds, size, per, front, known)
  let slices = 0, step
  do { step = steps.next(); slices++ } while (!step.done)
  const panes = step.value
  check(panes !== null && slices >= 20, `front ${front}: the panes are found in ${slices} slices, not in one go`)
  for (const zone of [0, 1, 2, 3]) {
    const before = stripWindowGlass(kinds, size, per, front, zone, surface, known)
    const ahead = stripWindowGlass(kinds, size, per, front, zone, surface, { ...known, panes })
    check(before.removedCount > 0 && ahead.removedCount === before.removedCount && same(ahead.kinds, before.kinds) && same(ahead.surface, before.surface)
      && JSON.stringify(ahead.centroids) === JSON.stringify(before.centroids) && JSON.stringify(ahead.dirty) === JSON.stringify(before.dirty),
      `front ${front}, window ${zone}: with the panes found ahead the blow takes the same ${before.removedCount} cells, surface and shards`)
  }
}

// The blow's own work, with the panes found ahead, against finding them in it (as each blow did).
const panes = glassPanes(kinds, size, per, 0, known)
const inBlow = best(() => stripWindowGlass(kinds, size, per, 0, 0, surface, known), 5)
const withPanes = best(() => stripWindowGlass(kinds, size, per, 0, 0, surface, { ...known, panes }), 5)
check(withPanes * 5 < inBlow, `a blow with the panes found ahead is under a fifth of one finding them (${withPanes.toFixed(2)} ms against ${inBlow.toFixed(2)})`)
// (A frame at 60 is 16.7 ms; a slice is a cell budget, so its time is the machine's: 4 ms leaves room for a busy one.)
const slicesOf = glassPaneSteps(kinds, size, per, 0, known)
let worstSlice = 0, s
do { const t = performance.now(); s = slicesOf.next(); worstSlice = Math.max(worstSlice, performance.now() - t) } while (!s.done)
check(worstSlice < 4, `no slice of the finding holds the thread 4 ms (${worstSlice.toFixed(2)} ms at worst)`)

// A second window after the first: the panes as found for the whole look still take every cell of it, and only it.
const first = stripWindowGlass(kinds, size, per, 0, 0, surface, { ...known, panes })
const second = stripWindowGlass(first.kinds, size, per, 0, 1, first.surface, { ...known, panes })
let left0 = 0, left1 = 0, other = 0
for (let g = 0; g < panes.idx.length; g++) {
  const glassNow = (second.kinds[panes.idx[g]] & 15) === MAT_GLASS
  if (panes.zone[g] === 0 && glassNow) left0++
  else if (panes.zone[g] === 1 && glassNow) left1++
  else if (panes.zone[g] > 1 && glassNow) other++
}
const others = panes.zone.filter((z) => z > 1).length
check(left0 === 0 && left1 === 0 && other === others && second.removedCount > 0, `a second blow takes the rear window and leaves the sides (${other} of ${others} side cells kept)`)
// Panes for a look of another size are not trusted: the strip finds its own.
const wrong = { ...panes, size: [w + 1, h, d] }
const fallback = stripWindowGlass(kinds, size, per, 0, 0, surface, { ...known, panes: wrong })
check(same(fallback.kinds, first.kinds), 'panes found for another grid are set aside, and the window found again')

// The surface filter, told the carved cells' box, keeps exactly what the whole walk keeps.
const mask = new Uint8Array(kinds.length)
for (let g = 0; g < panes.idx.length; g++) if (panes.zone[g] === 0) mask[panes.idx[g]] = 1
check(same(filterCarvedSurface(surface, size, mask, first.dirty), filterCarvedSurface(surface, size, mask)), 'the surface filter in the window\'s box keeps the corners the whole walk keeps')

if (failures.length) { console.log(`\ncrash-glass: FAIL (${failures.length})`); process.exit(1) }
console.log('\ncrash-glass: PASS')
