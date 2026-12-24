// The smooth pieces over the fronts that architectural forms draw (#2580, core/src/bay/forms/joinery.rs), held to the
// cells they are laid over, on a made-up street:
//   node test/form-joinery.mjs [Form ...] [--core core.wasm]
// 1. Nothing hangs in the air: behind every plate stand cells of its own kind.
// 2. Nothing is left rough: whatever stands out of a wall is covered, and so is the glass of every window.
// 3. A wall worked out a little at a time is the wall worked out at once, and the street says when one is ready.
// 4. Every piece reaches the panel shader under a material that nothing else has.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { FORMS } from '../sf/architecture.mjs'
import { openCore, madeUpStreet, world, FRONT, STOREY } from '../sf/facade-street.mjs'
import { housePanels, isHousePiece, HOUSE_ARCH, HOUSE_PLATE, HOUSE_WINDOW } from '../page/house-joinery.ts'
import { CABINET_FACE, CABINET_SIDE } from '../page/cabinet-signs.ts'

const args = process.argv.slice(2), given = args.indexOf('--core')
const wasm = given < 0 ? join(import.meta.dirname, '../page/core.wasm') : args.splice(given, 2)[1]
// (A plain front has no form: street_faces.rs gives it the ordinary joinery.)
const forms = args.length ? args : FORMS.filter((f) => f !== 'Plain')
/** As facade-forms.mjs has them, without the fire escape: that is a thing of its own before the wall, made of rods. */
const LOTS = '76x3g 76x3s 52x2 150x3s 76x4'
const GLASS = 11, WORDS = 12, OUT = 14
/** How far a plate stands past the cells it covers, and how much of a front may stay rough, in hundredths. */
const COVER = 0.6, ROUGH = 4, LOOSE = 3

/** The house pieces seen from a place, once every wall is worked out, `step` places read at a time. */
function pieces(core, x, z, step) {
  let calls = 0
  const read = () => {
    const at = core.bay_street_faces_local(x, z), n = core.bay_street_face_count()
    return new Float32Array(core.memory.buffer, at, n * WORDS).slice()
  }
  const first = core.bay_street_revision()
  read()
  while (core.bay_street_work(step)) assert.ok(++calls < 1e6, 'the work never ends')
  const all = read()
  assert.equal(core.bay_street_work(step), 0, 'the same street asks for its walls twice')
  return { all, calls, changed: core.bay_street_revision() !== first }
}

const only = (runs) => {
  const list = []
  for (let i = 0; i < runs.length; i += WORDS) if (isHousePiece(runs[i + 9])) list.push(runs.subarray(i, i + WORDS))
  return list
}

let failed = 0
for (const slope of [0, 0.14]) for (const form of forms) {
  const core = openCore(wasm), lots = madeUpStreet(core, { forms: [form], lots: LOTS, slope }), { kindAt } = world(core)
  const where = slope ? 'on a hill' : 'on the flat'
  let plates = 0, loose = 0, cells = 0, rough = 0, glass = 0, dark = 0, total = 0, example = '', bare = '', unlit = ''
  for (const lot of lots) {
    const eye = [Math.round((lot.x0 + lot.x1) / 2), FRONT + 60]
    const { all, changed } = pieces(core, ...eye, 700)
    const own = only(all).filter((p) => p[0] + eye[0] > lot.x0 - 6 && p[0] + eye[0] < lot.x1 + 6)
    assert.ok(own.length, `${form} ${where}: a lot of ${lot.wide} x ${lot.storeys} has no pieces`)
    if (lot === lots[0]) assert.ok(changed, `${form}: walls were made and the street did not say so`)
    total += own.length

    /** What covers each place of the front, by how far out it stands. */
    const w = lot.x1 - lot.x0, y0 = Math.floor(lot.base), h = lot.eave + 40 - y0
    const cover = new Float32Array(w * h).fill(-99), pane = new Float32Array(w * h).fill(-99)
    for (const p of own) {
      const [x, ground, z, width, nx, nz] = p, height = p[10], kind = p[9]
      if (kind !== HOUSE_PLATE && kind !== HOUSE_ARCH && kind !== HOUSE_WINDOW) continue
      const half = Math.abs(nz) * width / 2, far = z + eye[1] - FRONT
      // Seen from straight ahead, a steep face covers every column it touches.
      const steep = Math.abs(nx) > 0.01 ? 0.5 : 0
      for (let i = Math.max(0, Math.round(x + eye[0] - half - lot.x0 - steep)); i < Math.min(w, Math.round(x + eye[0] + half - lot.x0 + steep)); i++) {
        for (let j = Math.max(0, Math.round(ground - y0)); j < Math.min(h, Math.round(ground + height - y0)); j++) {
          // (Corners of cells reach through a slanted face.)
          const lean = Math.abs(nx) > 0.01 ? (x + eye[0] - lot.x0 - i - 0.5) * nx / nz + 0.5 : 0
          if (kind === HOUSE_WINDOW) pane[j * w + i] = Math.max(pane[j * w + i], far + lean)
          cover[j * w + i] = Math.max(cover[j * w + i], far + lean)
        }
      }
      if (kind !== HOUSE_PLATE) continue
      for (const s of [-0.3, 0, 0.3]) for (const t of [0.2, 0.5, 0.8]) {
        const back = COVER + 0.5
        const at = [x + eye[0] + nz * s * width - nx * back, ground + t * height, z + eye[1] - nx * s * width - nz * back]
        // An edge is found to a part of a cell, and a slanted or a round face passes between the middles of its cells.
        const about = [0, -1, 1]
        // (The bands that climb round a thin shaft are finer than a cell: there any part of it will do.)
        const fits = (k) => k === p[6] || (width < 2.5 && k !== 0 && (k & 15) !== GLASS)
        plates++
        if (!about.some((a) => about.some((b) => fits(kindAt(Math.floor(at[0]) + a, Math.floor(at[1]), Math.floor(at[2]) + b))))) {
          loose++
          example ||= `kind ${p[6]} at ${(at[0] - lot.x0).toFixed(1)} along, ${(at[1] - lot.base).toFixed(1)} up, ${(at[2] - FRONT).toFixed(1)} out`
        }
      }
    }
    for (let i = 0; i < w; i++) {
      const low = core.ground_at(lot.x0 + i, FRONT + 6) + (lot.shop ? STOREY + 8 : 34)
      for (let y = low; y < lot.eave; y++) {
        let z = FRONT + OUT
        while (z > FRONT - 8 && !kindAt(lot.x0 + i, y, z)) z--
        const kind = kindAt(lot.x0 + i, y, z), at = (y - y0) * w + i
        // The nearest face of what stands there, which its piece has to be in front of.
        const face = z + 1 - FRONT
        if ((kind & 15) === GLASS || pane[at] >= face) {
          glass++
          if (Math.max(pane[at], cover[at]) < face) { dark++; unlit ||= `${i} along, ${y - lot.base} up, ${z - FRONT} out` }
        } else if (z >= FRONT) {
          cells++
          if (cover[at] < face) { rough++; bare ||= `${i} along, ${y - lot.base} up, ${z - FRONT} out` }
        }
      }
    }
  }
  const part = (n, of) => of ? 100 * n / of : 0
  const wrong = [
    part(loose, plates) > LOOSE && `${part(loose, plates).toFixed(1)}% of its plates have nothing of their kind behind them, first ${example}`,
    part(rough, cells) > ROUGH && `${part(rough, cells).toFixed(1)}% of what stands out has no smooth piece over it, first ${bare}`,
    part(dark, glass) > ROUGH && `${part(dark, glass).toFixed(1)}% of its glass has no window over it, first ${unlit}`,
  ].filter(Boolean)
  if (wrong.length) { failed++; console.error(`form-joinery: ${form} ${where}: ${wrong.join('; ')}`) }
  else console.log(`form-joinery: ${form} holds ${where}, ${total} pieces, ${part(loose, plates).toFixed(1)}% loose, ${part(rough, cells).toFixed(1)}% rough, ${part(dark, glass).toFixed(1)}% dark`)
}

{
  const all = [1e7, 300].map((step) => {
    const core = openCore(wasm)
    madeUpStreet(core, { forms: ['QueenAnne', 'EdwardianFlats'], lots: LOTS })
    return pieces(core, 1280, FRONT + 60, step)
  })
  assert.ok(all[1].calls > 50, 'a wall is not spread over calls')
  assert.deepEqual(all[1].all, all[0].all, 'a wall worked out a little at a time differs')
  const panels = new Float32Array(all[0].all.length / WORDS * 20), end = housePanels(all[0].all, panels, 0)
  assert.equal(end / 20, only(all[0].all).length, 'every piece is a panel')
  for (let i = 0; i < end; i += 20) {
    assert.ok(panels.subarray(i, i + 20).every(Number.isFinite))
    assert.ok(-panels[i + 3] >= HOUSE_WINDOW && panels[i + 3] !== CABINET_SIDE && panels[i + 3] !== CABINET_FACE, `material ${panels[i + 3]} is a sign cabinet's`)
  }
  console.log(`form-joinery: ${end / 20} panels, and a wall comes in ${all[1].calls} short calls as in one`)
}
process.exitCode = failed ? 1 : 0
