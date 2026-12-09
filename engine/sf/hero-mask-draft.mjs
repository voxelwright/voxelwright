#!/usr/bin/env node
// Drafts a hero's reviewed 5-view semantic masks (#584), the step between a source GLB and `masks/<id>/`:
//
//   1. Stage: pose the GLB with the hero's registry `pose` (the bake's own stage one, largest component), check its
//      body + 4 wheel components, and raster its base colour into the five hero views at scale 4 (`stage/`, with
//      `<view>-colour.png` upright for tracing).
//   2. Seed each view from the texture: transparent none, saturated red/amber lamp, dark trim (opened by a 3x3 box,
//      so thin dark shut lines and crease shading stay paint), the rest paint.
//   3. Apply the car's traced corrections, `masks/<id>/trace.json`: polygons in upright view pixels (y down) that set
//      a class on all, dark or light texels, optionally mirrored across the view's width.
//   4. Cut the posed body with the draft (`segmentHeroMesh`) and write every visible pixel back as its face's layer,
//      so the mask and the cut agree, then bind `mask.json` to the source (sha256, components, component sha256,
//      pose, size) and to each PNG's sha256. `review/<view>-overlay.png` shows the classes over the texture.
//
//   node engine/sf/hero-mask-draft.mjs --id <id> [--glb <path>] [--out <masks dir>] [--work <dir>] [--stage-only | --check [--masks <dir>]]
//
// `--glb` defaults to the entry's `glb`, `--out` to engine/sf/masks/<id>/, `--work` to
// ~/.cache/vw-masks/<id>/. Run `--stage-only` first, trace on `stage/<view>-colour.png`, then run again.
// The Richter's and the patrol's masks were made this way by hand-run scripts before this tool existed.
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { decodeSemanticMask, MASK_CLASSES, MASK_ID, writeSemanticMasks } from './asset-masks.mjs'
import { readGlb } from './bake-mesh.mjs'
import { readPng, writePng } from './detail.mjs'
import { heroVehicle } from './hero-vehicles.mjs'
import { inspectHeroTopology } from './hero-mesh.mjs'
import { lampMirror, lampMirrorFault } from './lamp-mirror.mjs'
import { segmentHeroMesh } from './hero-segment.mjs'

const VIEWS = ['front', 'rear', 'left', 'right', 'top']
const RASTER_ORDER = ['right', 'left', 'top', 'front', 'rear']
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** Poses `glbBytes` with `pose`, checks its components and rasters the five views (scale 4) of the body. */
export async function stageHeroMasks(glbBytes, pose) {
  const { describeCoreFailure, getFineCore, wasmBakeMesh, wasmBakeRasterViews } = await import('../page/fine-core.ts')
  const glb = readGlb(glbBytes, { hero: true })
  const baked = wasmBakeMesh(glb.verts, glb.indices, { ...pose, largestComponentOnly: true })
  if (!baked) throw new Error(describeCoreFailure('wasmBakeMesh'))
  const { components, membership } = inspectHeroTopology(baked.posedVerts, glb.indices)
  if (components.length !== 5 || components.some((c) => c.invalidEdges)) {
    throw new Error(`expected a body and 4 wheels with no invalid edges, got ${JSON.stringify(components.map((c) => [c.triangles, c.invalidEdges]))}`)
  }
  const body = new Uint32Array(components[0].triangles * 3)
  let at = 0
  for (let f = 0; f < membership.length; f++) if (membership[f] === 0) { body.set(glb.indices.subarray(f * 3, f * 3 + 3), at); at += 3 }
  // The raster reads the indices left in the core's room: the body's alone.
  const core = getFineCore()
  new Uint32Array(core.memory.buffer, core.bake_indices_room(body.length), body.length).set(body)
  const raster = wasmBakeRasterViews(glb.uvs, glb.baseTex.data, glb.baseTex.width, glb.baseTex.height, glb.mrTex.data, glb.mrTex.width, glb.mrTex.height, 4)
  const views = {}
  let off = 0
  for (const [i, view] of RASTER_ORDER.entries()) {
    const [W, H] = raster.dims[i]
    views[view] = { W, H, rgba: raster.rgba.slice(off * 4, (off + W * H) * 4) }
    off += W * H
  }
  return {
    sourceSha256: sha256(glbBytes),
    components: components.map((c) => c.triangles),
    componentSha256: sha256(new Uint8Array(membership.buffer)),
    size: baked.size,
    positions: baked.posedVerts,
    indices: body,
    views,
  }
}

const lum = (c, i) => 0.299 * c[i * 4] + 0.587 * c[i * 4 + 1] + 0.114 * c[i * 4 + 2]

/** Step 2: the texture seed of one view (bottom-up, like the mask PNGs). */
export function seedView({ W, H, rgba }, { trimLum = 92 } = {}) {
  const m = new Uint8Array(W * H)
  for (let i = 0; i < W * H; i++) {
    if (!rgba[i * 4 + 3]) continue
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2]
    if (r > 70 && r > 1.6 * b && r > 1.35 * g) m[i] = MASK_ID.LAMP
    else m[i] = lum(rgba, i) < trimLum ? MASK_ID.TRIM : MASK_ID.PAINT
  }
  const trim = (x, y) => x >= 0 && y >= 0 && x < W && y < H && m[y * W + x] === MASK_ID.TRIM
  const eroded = new Uint8Array(W * H)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let all = trim(x, y)
    for (let dy = -1; all && dy <= 1; dy++) for (let dx = -1; all && dx <= 1; dx++) all = trim(x + dx, y + dy)
    eroded[y * W + x] = all ? 1 : 0
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (m[y * W + x] !== MASK_ID.TRIM) continue
    let kept = false
    for (let dy = -1; !kept && dy <= 1; dy++) for (let dx = -1; !kept && dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy
      kept = xx >= 0 && yy >= 0 && xx < W && yy < H && eroded[yy * W + xx] === 1
    }
    if (!kept) m[y * W + x] = MASK_ID.PAINT
  }
  return m
}

const ringPoly = ([cx, cy, r], n = 20) => Array.from({ length: n }, (_, i) => [cx + r * Math.cos(i * 2 * Math.PI / n), cy + r * Math.sin(i * 2 * Math.PI / n)])

/**
 * Step 3: one traced shape `{ views: [...], cls, poly | ring: [cx, cy, r], when?: 'any'|'dark'|'light', mirror? }`
 * in upright pixels (y down) over the seed `m` of a view. `dark` skips texels of luminance 150 or more, `light`
 * texels under `trimLum`. `mirror` also draws the shape reflected about column `axis` (default the view's middle, `W / 2`).
 */
export function applyShape(view, m, shape, { trimLum = 92 } = {}) {
  const { W, H, rgba } = view
  const cls = MASK_ID[shape.cls]
  if (cls === undefined) throw new Error(`unknown mask class ${shape.cls}`)
  const poly = shape.poly ?? ringPoly(shape.ring)
  const when = shape.when ?? 'any'
  // `axis`: the column the mirror copy is reflected about, the view's middle by default. A source whose lamps sit off its
  // bounds' middle needs its own: the furia's tail rings are 4.8 px off, and a copy about the middle stood beside the
  // texture's ring instead of on it, so the lamp read twice its size on that side (#584).
  const axis2 = 2 * (shape.axis ?? W / 2)
  for (const p of [poly, ...(shape.mirror ? [poly.map(([x, y]) => [axis2 - x, y])] : [])]) {
    const ys = p.map((q) => q[1])
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(H - 1, Math.ceil(Math.max(...ys))); y++) {
      const cy = y + 0.5, xs = []
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const [ax, ay] = p[j], [bx, by] = p[i]
        if ((ay <= cy) !== (by <= cy)) xs.push(ax + (cy - ay) / (by - ay) * (bx - ax))
      }
      xs.sort((a, b) => a - b)
      for (let k = 0; k + 1 < xs.length; k += 2) {
        for (let x = Math.max(0, Math.ceil(xs[k] - 0.5)); x <= Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); x++) {
          const t = (H - 1 - y) * W + x
          if (!rgba[t * 4 + 3]) continue
          const l = lum(rgba, t)
          if (when === 'dark' && l >= 150) continue
          if (when === 'light' && l < trimLum) continue
          m[t] = cls
        }
      }
    }
  }
}

/**
 * The views a traced shape is applied to. The bake draws the right side from the left view's mask ("the right view is
 * the left one's mask", below), so the cut must see the same: a shape traced on `left` is applied to `right` too (both
 * views are laid out alike, front at the right edge) and the other way round. Left alone, the right view kept its
 * texture seed only: the cut then drew every lamp, marker and trim piece traced on the left on that side only, and the
 * car's two sides came out different (the pious's headlamps, the furia's tail lamps; #584).
 */
export function tracedViews(views) {
  const out = new Set(views)
  if (out.has('left')) out.add('right')
  if (out.has('right')) out.add('left')
  return [...out]
}

const upright = (W, H, rgba) => {
  const up = new Uint8Array(W * H * 4)
  for (let y = 0; y < H; y++) up.set(rgba.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4)
  return up
}

/**
 * A LAMP label over bright, unsaturated paint is a spill: a traced lamp polygon that reaches past the lens onto the
 * hood cuts those faces as LAMP and they draw dark (the Rove "flap" above each headlamp). Paint reference is the
 * median luminance of the view's PAINT pixels; a LAMP pixel is "paint-coloured" within 30 of it and unsaturated.
 * Spill = 4-connected components of paint-coloured LAMP pixels that touch a PAINT pixel. Lens highlights sit inside
 * the lens's dark rim and so never touch paint. `rgba` and `mask` share one pixel index (any one orientation).
 * Counted pixels are the component's core, 4 px or more from its edge (three 4-neighbour erosions): measured on the
 * committed cars, white light bars and 1-3 px fringes where a lens meets white paint are legitimate (polygon's
 * front light bar is 4 px thick, 476 raw pixels, core 0), while the old Rove top flap had a core of 468 and the
 * old Rove front 38. `largest` is the biggest component's core.
 */
export const LAMP_SPILL_MAX = 8
/** A view's spill limit: `LAMP_SPILL_MAX`, or a reviewed allowance in trace.json (`lampSpill: { <view>: { max, why } }`)
 * where the texture paints a real lens body in body colour (the pious's top-view blades: traced tighter, the lamp lost
 * its lens and read as broken paint). An allowance without a reason is refused. */
export function lampSpillLimit(trace, view) {
  const allow = trace?.lampSpill?.[view]
  if (!allow) return LAMP_SPILL_MAX
  if (!(allow.max >= 0) || !String(allow.why ?? '').trim()) throw new Error(`trace.json lampSpill.${view} needs a max and a why`)
  return allow.max
}
export function lampSpill({ W, H, rgba, mask }) {
  const lumAt = (t) => 0.2126 * rgba[t * 4] + 0.7152 * rgba[t * 4 + 1] + 0.0722 * rgba[t * 4 + 2]
  const lums = []
  for (let t = 0; t < W * H; t++) if (mask[t] === MASK_ID.PAINT && rgba[t * 4 + 3] > 0) lums.push(lumAt(t))
  if (!lums.length) return { pixels: 0, components: 0, largest: 0 }
  lums.sort((a, b) => a - b)
  const ref = lums[lums.length >> 1]
  const light = new Uint8Array(W * H)
  for (let t = 0; t < W * H; t++) {
    if (mask[t] !== MASK_ID.LAMP || !rgba[t * 4 + 3]) continue
    const r = rgba[t * 4], g = rgba[t * 4 + 1], b = rgba[t * 4 + 2], mx = Math.max(r, g, b), mn = Math.min(r, g, b)
    if (lumAt(t) >= ref - 30 && mx > 0 && (mx - mn) / mx < 0.18) light[t] = 1
  }
  const seen = new Uint8Array(W * H)
  const nb = (t) => { const x = t % W, y = (t - x) / W, o = []; if (x > 0) o.push(t - 1); if (x < W - 1) o.push(t + 1); if (y > 0) o.push(t - W); if (y < H - 1) o.push(t + W); return o }
  let core = light
  for (let k = 0; k < 3; k++) {
    const next = new Uint8Array(W * H)
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const t = y * W + x; if (core[t] && core[t - 1] && core[t + 1] && core[t - W] && core[t + W]) next[t] = 1 }
    core = next
  }
  let pixels = 0, components = 0, largest = 0
  for (let s = 0; s < W * H; s++) {
    if (!light[s] || seen[s]) continue
    const stack = [s], comp = []
    let touches = false, deep = 0
    seen[s] = 1
    while (stack.length) {
      const t = stack.pop()
      comp.push(t)
      deep += core[t]
      for (const n of nb(t)) {
        if (mask[n] === MASK_ID.PAINT) touches = true
        if (light[n] && !seen[n]) { seen[n] = 1; stack.push(n) }
      }
    }
    if (!touches || !deep) continue
    components++; pixels += deep; largest = Math.max(largest, deep)
  }
  return { pixels, components, largest }
}

/** Stage colour PNGs are written upright (y down); masks and the stage's raw rgba are bottom-up. Flip one to the other. */
const flipRows = (W, H, rgba) => upright(W, H, rgba)

/** `--check`: read-only. Stage colour from the work dir against the committed (or `--masks`) mask PNGs. */
function checkLampSpill(id, work, masksDir) {
  const bad = []
  const tracePath = join(masksDir, 'trace.json')
  const trace = existsSync(tracePath) ? JSON.parse(readFileSync(tracePath, 'utf8')) : {}
  for (const view of VIEWS) {
    const { W, H, mask } = decodeSemanticMask(readFileSync(join(masksDir, `${view}.png`)))
    const png = readPng(readFileSync(join(work, 'stage', `${view}-colour.png`)))
    if (png.width !== W || png.height !== H) throw new Error(`${id} ${view}: stage colour is ${png.width}x${png.height}, mask is ${W}x${H}`)
    const r = lampSpill({ W, H, rgba: flipRows(W, H, png.data), mask })
    const max = lampSpillLimit(trace, view)
    console.error(`${id} ${view}: lamp spill core ${r.pixels} px in ${r.components} parts, largest ${r.largest} (max ${max})`)
    if (r.pixels > max) bad.push(view)
  }
  if (bad.length) { console.error(`lamp spill over the limit in: ${bad.join(', ')}`); process.exitCode = 1 }
}

async function main(argv) {
  const flag = (name, fallback = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : fallback }
  const id = flag('id')
  const hero = id && heroVehicle(id)
  if (!hero) throw new Error('usage: hero-mask-draft.mjs --id <hero id> [--glb <path>] [--out <dir>] [--work <dir>] [--stage-only | --check [--masks <dir>]]')
  const here = fileURLToPath(new URL('.', import.meta.url))
  const out = resolve(flag('out', join(here, 'masks', id)))
  const work = resolve(flag('work', join(homedir(), '.cache', 'vw-masks', id)))
  if (argv.includes('--check')) return checkLampSpill(id, work, resolve(flag('masks', out)))
  const stageDir = join(work, 'stage'), reviewDir = join(work, 'review')
  mkdirSync(stageDir, { recursive: true }); mkdirSync(reviewDir, { recursive: true })
  const glbBytes = readFileSync(resolve(flag('glb', hero.glb)))
  let t0 = performance.now()
  const stage = await stageHeroMasks(glbBytes, hero.pose)
  console.error(`stage: ${(performance.now() - t0) / 1000 | 0} s, size ${stage.size}, components ${stage.components}`)
  for (const view of VIEWS) {
    const { W, H, rgba } = stage.views[view]
    writeFileSync(join(stageDir, `${view}-colour.png`), writePng(W, H, upright(W, H, rgba)))
  }
  if (argv.includes('--stage-only')) return
  const tracePath = join(out, 'trace.json')
  const trace = existsSync(tracePath) ? JSON.parse(readFileSync(tracePath, 'utf8')) : { shapes: [] }
  const seedOpts = { trimLum: trace.seed?.trimLum ?? 92 }
  const draft = {}
  for (const view of VIEWS) draft[view] = seedView(stage.views[view], seedOpts)
  for (const shape of trace.shapes) for (const view of tracedViews(shape.views)) applyShape(stage.views[view], draft[view], shape, seedOpts)
  t0 = performance.now()
  const masks = Object.fromEntries(VIEWS.map((v) => [v, { W: stage.views[v].W, H: stage.views[v].H, mask: draft[v] }]))
  const cut = segmentHeroMesh({ positions: stage.positions, indices: stage.indices, size: stage.size, scale: 4, masks })
  const counts = Array(7).fill(0)
  for (const l of cut.labels) counts[l]++
  console.error(`cut ${stage.indices.length / 3} triangles in ${(performance.now() - t0) / 1000 | 0} s; per layer ${counts}`)
  const LAYER_TO_MASK = [MASK_ID.PAINT, MASK_ID.GLASS, MASK_ID.TRIM, MASK_ID.CHROME, MASK_ID.LAMP, MASK_ID.NONE]
  const swatch = new Map(MASK_CLASSES.map((c) => [c.id, c.rgba]))
  const classified = {}, spill = {}
  let changed = 0
  for (const view of ['front', 'rear', 'left', 'top']) {
    const { W, H, rgba } = stage.views[view]
    const ids = cut.views[view].ids
    const mask = new Uint8Array(W * H), overlay = new Uint8Array(W * H * 4)
    for (let t = 0; t < W * H; t++) {
      if (!rgba[t * 4 + 3]) continue
      const layer = cut.labels[ids[t]]
      mask[t] = layer === 6 ? (draft[view][t] === MASK_ID.PLATE ? MASK_ID.PLATE : MASK_ID.BADGE) : LAYER_TO_MASK[layer] ?? MASK_ID.NONE
      if (mask[t] !== draft[view][t]) changed++
      const o = ((H - 1 - Math.floor(t / W)) * W + t % W) * 4
      const k = mask[t] === MASK_ID.PAINT ? 0.12 : 0.5, s = swatch.get(mask[t])
      for (let i = 0; i < 3; i++) overlay[o + i] = Math.round(rgba[t * 4 + i] * (1 - k) + s[i] * k)
      overlay[o + 3] = 255
    }
    classified[view] = { W, H, maskCls: mask }
    spill[view] = lampSpill({ W, H, rgba, mask })
    console.error(`${view}: lamp spill core ${spill[view].pixels} px in ${spill[view].components} parts, largest ${spill[view].largest} (max ${lampSpillLimit(trace, view)})`)
    writeFileSync(join(reviewDir, `${view}-overlay.png`), writePng(W, H, overlay))
  }
  // The bake symmetrises the car: the right view is the left one's mask.
  classified.right = classified.left
  console.error(`${changed} visible pixels changed class through the cut`)
  const written = writeSemanticMasks(out, classified, { assetId: id, assetType: 'vehicle', mode: 'override' })
  // The contact sheet is for review, not the committed folder.
  // Copy and unlink, not rename: the work folder may sit on another device (a tmpfs scratch dir), where rename throws
  // EXDEV after the masks are written and before mask.json is.
  if (existsSync(join(out, 'sheet.png'))) { copyFileSync(join(out, 'sheet.png'), join(reviewDir, 'sheet.png')); unlinkSync(join(out, 'sheet.png')) }
  const maskSha256 = Object.fromEntries(VIEWS.map((v) => [v, sha256(readFileSync(join(out, `${v}.png`)))]))
  const { long, pad, fitTall, fitWide, bilateralIters } = hero.pose
  writeFileSync(join(out, 'mask.json'), `${JSON.stringify({
    ...written.manifest,
    review: trace.review ?? '',
    sourceSha256: stage.sourceSha256,
    components: stage.components,
    componentSha256: stage.componentSha256,
    projection: { pose: { long, pad, fitTall, fitWide, bilateralIters }, scale: 4, axes: RASTER_ORDER, size: stage.size, component: 0 },
    maskSha256,
    seeds: [],
    marks: trace.marks ?? [],
    ...(trace.lampMirror ? { lampMirror: trace.lampMirror } : {}),
  }, null, 2)}\n`)
  console.error(`masks -> ${out} (review overlays in ${reviewDir})`)
  // Thrown after the writes on purpose: the overlays and masks are what a human needs to see the spill / lopsided lamps.
  const spilled = Object.keys(spill).filter((v) => spill[v].pixels > lampSpillLimit(trace, v))
  if (spilled.length) throw new Error(`lamp spill over the limit in view(s) ${spilled.join(', ')}: a LAMP trace reaches over paint; tighten it in trace.json, or, where the texture paints a real lens in body colour, give the view a reviewed lampSpill allowance`)
  const lopsided = Object.fromEntries(Object.entries(classified).map(([v, c]) => [v, { W: c.W, H: c.H, mask: c.maskCls }]))
  for (const [view, r] of Object.entries(lampMirror(lopsided, trace.lampMirror))) console.error(`${view}: lamp sides ${r.a} / ${r.b}, ratio ${r.ratio.toFixed(2)} (least ${r.min})`)
  const fault = lampMirrorFault(lopsided, trace.lampMirror, id)
  if (fault) throw new Error(fault)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => { console.error(err instanceof Error ? err.stack : err); process.exit(1) })
}
