// A generated car's GLB plus its manifest, as the workbench source view's multi-part pack (`HSK1`, #961).
// The Factory uses this same pack for review and play.
//
// The container is ORC1's (oracle-diff.mjs `writeContainer`) under its own magic: ORC1 is one mesh in a registered
// bake's pose with a wheel flag, read by the diff oracle's capture and its checks; this one is several parts, each
// with its own textures and kind, in the car's own frame (it has no bake), so it gets its own reader.
//
// Frame: fine cells (2.5 cm, as ORC1, so `wheelArchFit` reads it unchanged); x forward, y up, z to the car's right;
// origin at the middle of the `outside` node's box, on the lowest default tyre bottom (the manifest's y 0 is the body's
// lowest vertex, the tyres hang below it). Node names decide the part: `outside` (paint, colour + normal map, clear
// coat), `cabin` (its own colour, no coat), `pane_*` (glass), `lamp_*` (a lamp cut out as its own part, drawn as paint
// is, with its own capped triangle pool and optional `lamp_*_lod` flush emissive proxy from LOD1+), `pane_lamp_*` (the
// clear cover over a lamp cut into the body, dropped when opaque or when its LOD emissive proxy takes over). The
// vertex's ninth float is the part kind.
//
// Mask map (#961): an RGBA8 PNG on the colour texture's UVs, R glass, G head lamp, B tail lamp, A reflector, named by
// the part's material as `extras.maskTexture` (a glTF texture info) or as an image called `<node>_mask`. The pack keeps
// it as `<part>.mask` with A inverted (a mask is 0 in A almost everywhere, and a browser decoding an RGBA PNG may
// premultiply or drop texels whose alpha is 0), and puts each side's head and tail lamp centre in the header (`lamps`,
// fine cells) so the light the lamps cast starts where they are.
//
// Levels of detail (#961): the pack also holds the car at five budgets (HUSK_LEVELS), each made by one meshoptimizer
// simplify per part from level 0: sections `<part>.L<n>.vertex|index|frame`, listed in `header.levels` (the header's
// `parts` and the plain `<part>.*` sections are level 0, which is all a version 1 pack has). Level building reads only
// part kinds, never names, so a route that cuts no glass panes (one uncut body plus the mask map) packs at every level:
// pane budgets apply only where panes exist. From level 2 the cabin is dropped and no part keeps a tangent frame (the
// street binds the flat normal map there); from level 2 the page draws what panes are left as opaque dark parts.
//
// Bindings (version 3, #1150, sf/husk-bindings.mjs): every part's index buffer at every level is ordered into ranges
// `[part, pane, firstIndex, indexCount]` (`<level part>.ranges`): part is a HERO_PART_ID (a breakaway panel's, glass,
// cockpit or body), pane an index into `header.bindings.panes` or -1. `header.bindings` lists the panels and the panes
// with their window zones and the body grid the panels were cut in (`body`: the record's, from the bake's own formula,
// or `--body-size` when the record is at hand). A version 2 pack has none.
//
// Normal map (#976): the glTF `normalTexture` (an 8- or 16-bit RGB or RGBA PNG, tangent space `rgb * 2 - 1` in the
// frame `vertexTangentFrames` computes) is kept as `<part>.normalOct`: octahedral, 12 bits a channel in u16, Up row
// deltas in byte planes (page/normal-oct.ts owns the convention), with the part's meta `normalMap` = { encoding, bits,
// width, height }. Every pack writes this one form; the page puts it on the GPU as `rg16float` with a full mip chain.
// Packs written before #976 hold `<part>.normal` as an 8-bit RGB PNG and no `normalMap`; the page still reads them.
//
// Phone variant (`--phone` / `{ variant: 'phone' }`, #961): top level L1 (omits L0) and caps every texture at 1024 px
// so each model's GPU allocation (geometry buffers + full 4-byte-a-texel mip chains) stays within `HUSK_PHONE_MAX_BYTES` (30 MB).
// A phone has no closer mesh than its L1, so that level gets its own budget and keeps trim colours (#1818, `HUSK_VARIANTS.phone.near`),
// its lamp and trim sheets are put back in order (`trim-settle.mjs`), and the normal map is rewritten for the corners it has
// left (`normal-carry.mjs`).
//
//   node sf/husk-pack.mjs <car.glb> <car.json> <out.bin> [--phone]

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import { MeshoptSimplifier as Simplifier } from 'meshoptimizer'
import { readPng, readPng16, writePng } from './detail.mjs'
import { settleTrim } from './trim-settle.mjs'
import { carryNormals } from './normal-carry.mjs'
import { PACK_VERTEX_FLOATS, vertexTangentFrames, wheelArchFit, writeContainer } from './oracle-diff.mjs'
import { HUSK_PHONE_MAX_BYTES } from '../page/husk-car.ts'
import { encodeNormalOctSection, mipChainBytes, NORMAL_OCT_BITS, NORMAL_OCT_ENCODING, quantiseNormals } from '../page/normal-oct.ts'
import { bindLevelPart, bindParts } from './husk-bindings.mjs'
import { decodeHuskPack, HUSK_MAGIC, HUSK_RELEASE_MAX_FILE_BYTES, huskFrame, huskGpuBytes, huskWheels, isLampPart, lampCover, lampLodTarget, MM_PER_FINE, PART_KINDS, partKind, pngDimensions, readGlbParts } from './husk-read.mjs'
import { windowFields } from './husk-windows.mjs'
import { assertValidWheelId } from '../page/wheel-pack.ts'

export { decodeHuskPack, HUSK_MAGIC, HUSK_PHONE_MAX_BYTES, huskFrame, huskGpuBytes, huskWheels, isLampPart, lampCover, lampLodTarget, MM_PER_FINE, PART_KINDS, partKind, pngDimensions, readGlbParts }
/** Per-lamp triangle cap for dedicated `lamp_*` parts (#2096): kept in its own pool so lamps never steal triangles from `outside`. */
export const HUSK_LAMP_MAX_TRIS = Object.freeze({ desktop: 1800, phone: 800 })
/** Dedicated hardware part predicate (`hardware_rear`, etc., #2095/#2097): uses its own pool so exhausts/diffusers never steal phone `outside` tris. */
const isHardwarePart = (name) => name.startsWith('hardware_')
/**
 * Pack variants: desktop carries L0..L4 with full textures; phone starts at L1 with 1K textures (<= 30 MB GPU). `near` replaces
 * budgets of the variant's first level. On a desktop L1 is a car down the street; on a phone it is the one in the garage (#1818).
 * `trim` is the part of `body` legacy split trim gets there; dedicated `lamp_*` and `hardware_*` modules use their own capped pools.
 */
export const HUSK_VARIANTS = Object.freeze({
  desktop: Object.freeze({ topLevel: 0, maxTextureSize: 0 }),
  phone: Object.freeze({ topLevel: 1, maxTextureSize: 1024, near: Object.freeze({ body: 42000, trim: 11000, lamp: HUSK_LAMP_MAX_TRIS.phone, hardware: 3200, cabin: 4000, badge: 4000 }) }),
})
await Simplifier.ready
/**
 * The budgets (triangles) of each level: `body` is shared by `outside` and legacy trim, `lamp` is each dedicated `lamp_*`
 * module's own hard cap (#2096, never taken out of `body`), `hardware` is dedicated `hardware_*` trim's pool, `cabin` by the cabin, `badge` by the brand's emblem (#1373: its own
 * budget, so a badge never makes the body simplify again; gone from level 2, a few pixels there), `pane` is one pane's,
 * `glass` all panes' together. 0 drops the kind. Screen height thresholds are the street's (page/husk-street.ts). A part
 * already under its budget (or within 5 %, except hard-capped lamps) is kept as it is.
 */
export const HUSK_LEVELS = Object.freeze([
  Object.freeze({ level: 0, body: 60000, lamp: HUSK_LAMP_MAX_TRIS.desktop, hardware: 3200, cabin: 8000, pane: 2000, glass: 8000, badge: 8000 }),
  Object.freeze({ level: 1, body: 15000, lamp: HUSK_LAMP_MAX_TRIS.phone, hardware: 800, cabin: 2000, pane: 200, glass: 2000, badge: 2000 }),
  Object.freeze({ level: 2, body: 4000, lamp: 400, hardware: 200, cabin: 0, pane: 40, glass: 400, badge: 0 }),
  Object.freeze({ level: 3, body: 1200, lamp: 200, hardware: 60, cabin: 0, pane: 12, glass: 120, badge: 0 }),
  Object.freeze({ level: 4, body: 300, lamp: 100, hardware: 20, cabin: 0, pane: 0, glass: 0, badge: 0 }),
])
export const BUDGET_SLACK = 1.05

/**
 * How each wheel sits in its arch opening, from the pack's `outside` vertices: `wheelArchFit`'s circle fit, read in a
 * thin band at the wheel's lip plane, since a generated body's open wells have liner and floor inside the tyre's own
 * slab. In cm: `dx`, `dy` the hub off the opening's centre, `clearance` tyre to nearest rim, `bottom` tyre to floor.
 */
export function huskArchFit(vertex, wheels, { band = 4, index } = {}) {
  return wheelArchFit(vertex, wheels.map((w) => ({ centre: [w.centre[0], w.centre[1], Math.sign(w.centre[2]) * w.lip], radius: w.radius, width: 0 })), { slab: band, index })
}

const F = PACK_VERTEX_FLOATS

/**
 * The colours a near reduction must keep (#1818): the texture's RGB at each vertex, so a collapse that moves a paint edge costs
 * more, and the smallest swatches pinned whole, up to a quarter of the part's budget. A trim part takes each material from one
 * texel, so a face whose corners share a UV belongs to that swatch. Reduction ranks collapses by how far the surface moves,
 * and a 2 cm red badge moves almost nothing when it goes.
 */
function trimGuard({ vertex, index, texels: { width, height, data } }, target) {
  const n = vertex.length / F, lock = new Uint8Array(n), colour = new Float32Array(n * 3), swatches = new Map()
  for (let i = 0; i < n; i++) {
    const x = Math.min(width - 1, Math.max(0, Math.floor(vertex[i * F + 6] * width)))
    const y = Math.min(height - 1, Math.max(0, Math.floor(vertex[i * F + 7] * height)))
    for (let c = 0; c < 3; c++) colour[i * 3 + c] = data[(y * width + x) * 4 + c] / 255
  }
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => `${vertex[index[i + k] * F + 6]},${vertex[index[i + k] * F + 7]}`)
    if (a !== b || b !== c) continue
    if (!swatches.has(a)) swatches.set(a, [])
    swatches.get(a).push(index[i], index[i + 1], index[i + 2])
  }
  let room = target / 4
  for (const corners of [...swatches.values()].sort((a, b) => a.length - b.length)) {
    room -= corners.length / 3
    if (room < 0) break
    for (const v of corners) lock[v] = 3
  }
  return { lock, colour }
}

/** One part's vertices and indices cut down to `target` triangles (simplify, then sloppy where that stalls), vertices compacted. */
function simplifyPart(part, target, near, trim = false, strictCap = false) {
  const tris = part.index.length / 3
  if (tris <= Math.max(target, 1) * (strictCap ? 1 : BUDGET_SLACK)) return part
  const n = part.vertex.length / F
  const guard = trim && part.texels ? trimGuard(part, target) : null
  // Normals, UVs, then colour. The shell shows in its reflections and needs its normals kept; trim has to hold its place and its
  // colour, and `settleTrim` puts it back in order afterwards.
  const stride = guard ? 8 : 5, normal = !guard ? 0.05 : part.name === 'outside' ? 0.1 : 0.03, colour = part.name === 'outside' ? 0.1 : 0.3
  const weights = [normal, normal, normal, 1, 1, ...(guard ? [colour, colour, colour] : [])]
  const pos = new Float32Array(n * 3), attr = new Float32Array(n * stride)
  for (let i = 0; i < n; i++) {
    const o = i * F
    pos[i * 3] = part.vertex[o]; pos[i * 3 + 1] = part.vertex[o + 1]; pos[i * 3 + 2] = part.vertex[o + 2]
    attr.set(part.vertex.subarray(o + 3, o + 8), i * stride)
    if (guard) attr.set(guard.colour.subarray(i * 3, i * 3 + 3), i * stride + 5)
  }
  // The logo is on the horn pad's existing face. Keep its UV seam and all
  // eight corners through phone reduction, including the coincident bevel ring.
  let lock = part.wheelBadgeFaces ? Uint8Array.from({ length: n }, (_, i) => part.vertex[i * F + 6] > 0.5 ? 3 : 0) : guard?.lock ?? null
  // A projector's pupil sits just behind the reflector. Collapsing even a
  // single edge of the lip can obscure it. Distant levels need no such detail.
  const pins = near && part.nearPins
  if (pins?.length) {
    lock ??= new Uint8Array(n)
    for (const i of pins) lock[i] = 3
  }
  // Normals and UVs ride along so a collapse that would smear a chart or flip a shading edge costs more. Permissive lets the
  // simplifier cross the atlas's chart seams (without it the body stalls near 4,100 triangles with 1,700 charts). A face that
  // crosses one draws whatever lies between the two charts, so the phone's near level, well above that stall, does not (#1818).
  function reduce(index, budget) {
    if (index.length <= budget * 3) return index
    const cut = (flags) => Simplifier.simplifyWithAttributes(index.slice(), pos, 3, attr, stride, weights, lock, budget * 3, 1.0, flags)[0]
    let ids = cut(guard ? [] : ['Permissive'])
    if (guard && ids.length / 3 > budget * (strictCap ? 1.0 : 1.15)) {
      if (!strictCap) console.warn(`${part.name}: ${budget} triangles cannot hold its charts apart (stalled at ${ids.length / 3}); paint may bleed across seams`)
      ids = cut(['Permissive'])
    }
    if (ids.length / 3 > budget * (strictCap ? 1.0 : 1.15)) [ids] = Simplifier.simplifySloppy(index.slice(), pos, 3, lock, budget * 3, 1.0)
    if (strictCap && ids.length / 3 > budget) {
      for (const scale of [0.85, 0.7, 0.5, 0.35]) {
        const next = Simplifier.simplifySloppy(index.slice(), pos, 3, lock, Math.max(8, Math.floor(budget * scale)) * 3, 1.0)[0]
        if (next.length > 0 && next.length < ids.length) ids = next
        if (ids.length / 3 <= budget) break
      }
      if (ids.length / 3 > budget && !pins?.length) {
        const unlocked = Simplifier.simplifySloppy(index.slice(), pos, 3, null, budget * 3, 1.0)[0]
        if (unlocked.length > 0 && unlocked.length <= budget * 3) ids = unlocked
      }
      if (ids.length / 3 > budget) {
        throw new Error(`${part.name}: hard triangle cap ${budget} exceeded (stalled at ${ids.length / 3})`)
      }
    }
    return ids
  }
  let idx, cabinAnim
  if (part.cabinAnim) {
    // The stationary jamb and swinging hem meet at the same points. Reducing
    // them together or assigning the closest surviving face can swap strips.
    const groups = Array.from(new Set(part.cabinAnim), group => {
      const ids = part.index.filter((_, i) => part.cabinAnim[Math.floor(i / 3)] === group)
      return { group, ids: reduce(ids, Math.max(8, Math.round(target * ids.length / part.index.length))) }
    })
    idx = new Uint32Array(groups.reduce((sum, g) => sum + g.ids.length, 0))
    cabinAnim = new Uint8Array(idx.length / 3)
    let at = 0
    for (const { group, ids } of groups) {
      idx.set(ids, at)
      cabinAnim.fill(group, at / 3, (at + ids.length) / 3)
      at += ids.length
    }
  } else idx = reduce(part.index, target)
  const to = new Int32Array(n).fill(-1)
  let used = 0
  for (let i = 0; i < idx.length; i++) if (to[idx[i]] < 0) to[idx[i]] = used++
  if (pins?.length) {
    // A point on a UV seam is several vertices. A copy in a scrap of a chart may go as long as another still holds the point.
    const place = (i) => `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`, gone = pins.filter((i) => to[i] < 0)
    const kept = gone.length ? new Set(Array.from(new Set(idx), place)) : null
    if (gone.some((i) => !kept.has(place(i)))) throw new Error(`${part.name}: reduction discarded pinned points`)
    if (idx.length / 3 > target * (strictCap ? 1.0 : BUDGET_SLACK)) throw new Error(`${part.name}: pinned mesh exceeds its triangle budget (${idx.length / 3} > ${target})`)
  }
  const vertex = new Float32Array(used * F), frame = part.frame ? new Float32Array(used * 9) : null
  for (let i = 0; i < n; i++) {
    const j = to[i]
    if (j < 0) continue
    vertex.set(part.vertex.subarray(i * F, i * F + F), j * F)
    if (frame) frame.set(part.frame.subarray(i * 9, i * 9 + 9), j * 9)
  }
  return { ...part, vertex, index: idx.map((v) => to[v]), frame, cabinAnim, nearPins: part.nearPins?.map((i) => to[i]).filter((i) => i >= 0) }
}

const isRearLamp = (name) => /(?:^|_)tail(?:_|$)|(?:^|_)rear(?:_|$)/.test(name)

/** Interior centroid UV of the brightest emissive swatch so linear/mip-2 filtering never bleeds neighboring dark swatches (#2096). */
function pickEmissiveUv(maskImg, colImg, rear) {
  const ch = rear ? 2 : 1
  const mw = maskImg.width, mh = maskImg.height, md = maskImg.data
  const cw = colImg.width, chh = colImg.height, cd = colImg.data
  const scores = new Float32Array(mw * mh)
  let bestScore = -1
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const m = md[(y * mw + x) * 4 + ch]
      if (m <= 127) continue
      const u = (x + 0.5) / mw, v = (y + 0.5) / mh
      const cx = Math.min(cw - 1, Math.floor(u * cw)), cy = Math.min(chh - 1, Math.floor(v * chh))
      const co = (cy * cw + cx) * 4
      const r = cd[co] / 255, g = cd[co + 1] / 255, b = cd[co + 2] / 255
      const lum = rear ? Math.max(0, r - Math.max(g, b)) : Math.min(r, g, b)
      const score = (m / 255) * (0.05 + lum)
      scores[y * mw + x] = score
      if (score > bestScore) bestScore = score
    }
  }
  if (bestScore <= 0) return null
  const cut = bestScore * 0.96
  // Compute L-inf interior clearance inside the qualifying bright set (two-pass distance transform),
  // so disconnected bright swatches never average into a border/gap texel vulnerable to mip-2 bleeding (#2012 review).
  const dist = new Int32Array(mw * mh)
  const INF = mw + mh
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const i = y * mw + x
      if (scores[i] < cut) { dist[i] = 0; continue }
      let d = (x === 0 || y === 0) ? 1 : INF
      if (x > 0) d = Math.min(d, dist[i - 1] + 1)
      if (y > 0) d = Math.min(d, dist[i - mw] + 1)
      dist[i] = d
    }
  }
  let bestClear = -1, bestTieScore = -1, bestU = 0.5, bestV = 0.5
  for (let y = mh - 1; y >= 0; y--) {
    for (let x = mw - 1; x >= 0; x--) {
      const i = y * mw + x
      if (dist[i] === 0) continue
      let d = (x === mw - 1 || y === mh - 1) ? 1 : dist[i]
      if (x + 1 < mw) d = Math.min(d, dist[i + 1] + 1)
      if (y + 1 < mh) d = Math.min(d, dist[i + mw] + 1)
      dist[i] = d
      if (d > bestClear || (d === bestClear && scores[i] > bestTieScore)) {
        bestClear = d; bestTieScore = scores[i]; bestU = (x + 0.5) / mw; bestV = (y + 0.5) / mh
      }
    }
  }
  return bestClear > 0 ? [bestU, bestV] : null
}

/**
 * The car at each of HUSK_LEVELS from its level-0 parts `{ name, kind, vertex, index, frame }` (vertices as the pack holds
 * them). `outside` and legacy trim share `body`; each dedicated `lamp_*` module takes its own capped `lamp` budget (#2096)
 * and swaps to its flush emissive `lodProxy` from `lodProxyFrom` onward; the cabin has `cabin`, panes (if any) each take
 * min(`pane`, `glass` / panes). Level 2 and below drop the tangent frames; a kind with budget 0 is dropped.
 */
export function buildLevels(parts, levels = HUSK_LEVELS, { lodProxyFrom = 1 } = {}) {
  return levels.map((b) => {
    const out = []
    const share = (group, budget) => {
      const total = group.reduce((a, p) => a + p.index.length / 3, 0)
      for (const p of group) out.push(simplifyPart(p, Math.max(8, Math.round(budget * (p.index.length / 3) / total)), b.level <= 1, b.trim > 0))
    }
    const paint = parts.filter((p) => p.kind === 'paint'), cabin = parts.filter((p) => p.kind === 'cabin')
    const hasLampPool = typeof b.lamp === 'number'
    const hasHwPool = typeof b.hardware === 'number'
    const lamps = hasLampPool ? paint.filter((p) => isLampPart(p.name)) : []
    const hwParts = hasHwPool ? paint.filter((p) => isHardwarePart(p.name)) : []
    const bodyPaint = paint.filter((p) => !(hasLampPool && isLampPart(p.name)) && !(hasHwPool && isHardwarePart(p.name)))
    const trim = b.trim ? bodyPaint.filter((p) => p.name !== 'outside') : []
    if (trim.length) {
      // What little trim leaves over goes back to the shell.
      const budget = Math.min(b.trim, trim.reduce((sum, p) => sum + p.index.length / 3, 0))
      share(bodyPaint.filter((p) => !trim.includes(p)), b.body - budget)
      share(trim, budget)
    } else if (bodyPaint.length && b.body > 0) share(bodyPaint, b.body)
    if (hwParts.length && b.hardware > 0) share(hwParts, b.hardware)
    const proxied = { front: false, rear: false }
    if (lamps.length && b.lamp > 0) {
      for (const p of lamps) {
        const useProxy = Boolean(p.lodProxy && b.level >= Math.max(p.lodProxyMinLevel ?? 1, lodProxyFrom))
        if (useProxy) proxied[isRearLamp(p.name) ? 'rear' : 'front'] = true
        const src = useProxy ? { ...p, vertex: p.lodProxy.vertex, index: p.lodProxy.index, frame: null, nearPins: undefined } : p
        out.push(simplifyPart(src, b.lamp, b.level <= 1, b.trim > 0 && !useProxy, true))
      }
    }
    // Coarse levels draw panes as opaque dark parts, which would black out the lamp under a clear cover;
    // levels using a flush emissive lamp proxy also drop the matching clear cover to prevent z-fighting and dimming.
    const dropCover = (name) => lampCover(name) && (b.level >= 2 || proxied[isRearLamp(name) ? 'rear' : 'front'])
    const glass = parts.filter((p) => p.kind === 'glass' && !dropCover(p.name))
    if (cabin.length && b.cabin > 0) share(cabin, b.cabin)
    const badge = parts.filter((p) => p.kind === 'badge')
    if (badge.length && b.badge > 0) share(badge, b.badge)
    const pane = glass.length ? Math.min(b.pane, Math.floor(b.glass / glass.length)) : 0
    if (pane >= 4) for (const p of glass) out.push(simplifyPart(p, pane, b.level <= 1))
    const kept = b.level >= 2 ? out.map((p) => ({ ...p, frame: null })) : out
    return { level: b.level, parts: kept }
  })
}

const SRGB_TO_LIN = Float32Array.from({ length: 256 }, (_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
const linToSrgbByte = (v) => {
  const c = Math.max(0, Math.min(1, v))
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  return Math.round(s * 255)
}

/**
 * Downsamples an RGBA pixel buffer so neither side exceeds `maxSize`, preserving aspect ratio.
 * `mode`: `'srgb'` (colour, box-averaged in linear space) or `'linear'` (mask). Normal maps go through `downsampleNormals`.
 */
export function downsampleRgba({ width, height, data }, maxSize, mode = 'linear') {
  if (!(maxSize > 0) || (width <= maxSize && height <= maxSize)) return { width, height, data }
  const scale = maxSize / Math.max(width, height)
  const tw = Math.max(1, Math.round(width * scale)), th = Math.max(1, Math.round(height * scale))
  const out = new Uint8Array(tw * th * 4)
  for (let y = 0; y < th; y++) {
    const sy0 = Math.floor(y * height / th), sy1 = Math.max(sy0 + 1, Math.ceil((y + 1) * height / th))
    for (let x = 0; x < tw; x++) {
      const sx0 = Math.floor(x * width / tw), sx1 = Math.max(sx0 + 1, Math.ceil((x + 1) * width / tw))
      let r = 0, g = 0, b = 0, a = 0, n = 0
      for (let sy = sy0; sy < sy1 && sy < height; sy++) {
        for (let sx = sx0; sx < sx1 && sx < width; sx++) {
          const i = (sy * width + sx) * 4
          if (mode === 'srgb') {
            r += SRGB_TO_LIN[data[i]]; g += SRGB_TO_LIN[data[i + 1]]; b += SRGB_TO_LIN[data[i + 2]]; a += data[i + 3]
          } else {
            r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]
          }
          n++
        }
      }
      const o = (y * tw + x) * 4
      if (mode === 'srgb') {
        out[o] = linToSrgbByte(r / n); out[o + 1] = linToSrgbByte(g / n); out[o + 2] = linToSrgbByte(b / n); out[o + 3] = Math.round(a / n)
      } else {
        out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = Math.round(a / n)
      }
    }
  }
  return { width: tw, height: th, data: out }
}

/** A tangent-space normal map PNG (8- or 16-bit) as unit normals, xyz a texel; a texel of length 0 reads as flat (0, 0, 1). */
export function normalsFromPng(pngBytes) {
  const { width, height, data } = readPng16(pngBytes)
  const normals = new Float32Array(width * height * 3)
  for (let t = 0; t < width * height; t++) {
    const x = data[t * 4] / 32767.5 - 1, y = data[t * 4 + 1] / 32767.5 - 1, z = data[t * 4 + 2] / 32767.5 - 1
    const l = Math.sqrt(x * x + y * y + z * z)
    if (l > 1e-6) { normals[t * 3] = x / l; normals[t * 3 + 1] = y / l; normals[t * 3 + 2] = z / l } else normals[t * 3 + 2] = 1
  }
  return { width, height, normals }
}

/** Unit normals cut so neither side exceeds `maxSize` (the same boxes as `downsampleRgba`): unit vectors averaged, renormalised. */
export function downsampleNormals({ width, height, normals }, maxSize) {
  if (!(maxSize > 0) || (width <= maxSize && height <= maxSize)) return { width, height, normals }
  const scale = maxSize / Math.max(width, height)
  const tw = Math.max(1, Math.round(width * scale)), th = Math.max(1, Math.round(height * scale))
  const out = new Float32Array(tw * th * 3)
  for (let y = 0; y < th; y++) {
    const ay = y * height / th, by = (y + 1) * height / th
    const sy0 = Math.floor(ay), sy1 = Math.max(sy0 + 1, Math.ceil(by))
    for (let x = 0; x < tw; x++) {
      const ax = x * width / tw, bx = (x + 1) * width / tw
      const sx0 = Math.floor(ax), sx1 = Math.max(sx0 + 1, Math.ceil(bx))
      let r = 0, g = 0, b = 0
      for (let sy = sy0; sy < sy1 && sy < height; sy++) {
        const wy = Math.max(0, Math.min(by, sy + 1) - Math.max(ay, sy))
        for (let sx = sx0; sx < sx1 && sx < width; sx++) {
          const w = wy * Math.max(0, Math.min(bx, sx + 1) - Math.max(ax, sx))
          const i = (sy * width + sx) * 3
          r += normals[i] * w; g += normals[i + 1] * w; b += normals[i + 2] * w
        }
      }
      const l = Math.sqrt(r * r + g * g + b * b), o = (y * tw + x) * 3
      if (l > 1e-6) { out[o] = r / l; out[o + 1] = g / l; out[o + 2] = b / l } else out[o + 2] = 1
    }
  }
  return { width: tw, height: th, normals: out }
}

/** A normal map PNG as the pack keeps it (#976): `{ bytes, meta }`, the `.normalOct` section and the part's `normalMap`. */
export const packNormalMap = (pngBytes, maxSize = 0) => packNormals(normalsFromPng(pngBytes), maxSize)

/** The same from unit normals `{ width, height, normals }`. */
export function packNormals(map, maxSize = 0) {
  const { width, height, normals } = downsampleNormals(map, maxSize)
  const bytes = encodeNormalOctSection(quantiseNormals(normals, width * height), width, height)
  return { bytes, meta: { encoding: NORMAL_OCT_ENCODING, bits: NORMAL_OCT_BITS, width, height } }
}

/** Downsamples a PNG buffer if larger than `maxSize`; returns the input unchanged when already within bounds. */
function downsamplePng(pngBytes, maxSize, mode, decode = readPng) {
  if (!(maxSize > 0)) return pngBytes
  const { width, height } = pngDimensions(pngBytes)
  if (width <= maxSize && height <= maxSize) return pngBytes
  const resized = downsampleRgba(decode(pngBytes), maxSize, mode)
  return new Uint8Array(writePng(resized.width, resized.height, resized.data, 2))
}

/** Parts (as `readGlbParts` gives them) and the manifest into an HSK1 container. */
export function packHusk(parts, manifest, options = {}) {
  return packVariant(parts, manifest, options, {})
}

/** Immutable geometry, image decodes and bindings live exactly as long as the pair.
 * A phone retry may change its near budget but must never inherit a desktop door cut. */
export function packHuskPair(parts, manifest, options = {}, onDesktop) {
  const shared = {}
  const desktop = packVariant(parts, manifest, { ...options, variant: 'desktop', maxBytes: HUSK_RELEASE_MAX_FILE_BYTES }, shared)
  onDesktop?.(desktop)
  const phone = packVariant(parts, manifest, { ...options, variant: 'phone' }, shared)
  return { desktop, phone }
}

function packVariant(parts, manifest, options, shared) {
  const decoded = shared.images ??= new Map()
  function decode(bytes, fn = readPng) {
    if (!decoded.has(bytes)) decoded.set(bytes, fn(bytes))
    return decoded.get(bytes)
  }
  const normalMap = (png) => decode(png, normalsFromPng)
  const { source = '', variant = 'desktop', maxTextureSize, maxBytes, bodySize = null, wheelId = null, nearScale = 1 } = options
  const rawWheelId = wheelId ?? (typeof manifest?.wheel_id === 'string' && manifest.wheel_id ? manifest.wheel_id : null)
  const resolvedWheelId = rawWheelId ? assertValidWheelId(rawWheelId) : null
  const spec = HUSK_VARIANTS[variant]
  if (!spec) throw new Error(`unknown husk variant "${variant}" (expected desktop or phone)`)
  const capTex = maxTextureSize ?? spec.maxTextureSize
  const levelSpecs = HUSK_LEVELS.filter((b) => b.level >= spec.topLevel).map((b) => b.level === spec.topLevel ? { ...b, ...Object.fromEntries(Object.entries(spec.near ?? {}).map(([k, v]) => [k, Math.max(b[k] ?? 0, Math.round(v * nearScale))])) } : b)
  const renderParts = [], lodProxies = []
  for (const p of parts) {
    const target = lampLodTarget(p.name, p.extras)
    if (target) lodProxies.push({ part: p, target })
    else renderParts.push(p)
  }
  const outside = renderParts.find((p) => p.name === 'outside')
  if (!outside) throw new Error('the GLB has no node named outside')
  const hasFrontLamp = renderParts.some((q) => isLampPart(q.name) && !isRearLamp(q.name))
  const hasRearLamp = renderParts.some((q) => isLampPart(q.name) && isRearLamp(q.name))
  const frame = shared.frame ??= huskFrame(outside, manifest)
  const toVertex = (p, kind) => {
    const n = p.positions.length / 3, vertex = new Float32Array(n * PACK_VERTEX_FLOATS)
    for (let i = 0; i < n; i++) {
      const P = frame.point(p.positions[i * 3], p.positions[i * 3 + 1], p.positions[i * 3 + 2])
      const nx = p.normals[i * 3] * frame.sx, ny = p.normals[i * 3 + 1], nz = p.normals[i * 3 + 2] * frame.sx
      const nl = Math.hypot(nx, ny, nz) || 1
      vertex.set([P[0], P[1], P[2], nx / nl, ny / nl, nz / nl, p.uvs ? p.uvs[i * 2] : 0, p.uvs ? p.uvs[i * 2 + 1] : 0, PART_KINDS[kind]], i * PACK_VERTEX_FLOATS)
    }
    return vertex
  }
  const sections = {}, metas = [], base = shared.base ?? []
  const lampSums = { head: [[0, 0, 0, 0], [0, 0, 0, 0]], tail: [[0, 0, 0, 0], [0, 0, 0, 0]] }
  const hadBase = Boolean(shared.base)
  for (const p of renderParts) {
    const kind = partKind(p.name)
    if (!kind) throw new Error(`node "${p.name}" is not outside, lamp_*, hardware_*, badge, cabin or pane_*`)
    if (kind !== 'glass' && (!p.uvs || !p.basePng)) throw new Error(`${p.name} needs UVs and a PNG base colour`)
    const n = p.positions.length / 3
    if (!hadBase) {
      const upholstery = kind === 'cabin' ? p.extras?.upholstery : null
      const wheelBadgeFaces = kind === 'cabin' ? p.extras?.wheelBadgeFaces ?? 0 : 0
      if (!Number.isInteger(wheelBadgeFaces) || wheelBadgeFaces < 0) throw new Error('Invalid steering badge face count')
      const nearPins = p.extras?.nearPins
      if (nearPins !== undefined && (!Array.isArray(nearPins) || nearPins.length > n ||
        nearPins.some(i => !Number.isInteger(i) || i < 0 || i >= n))) throw new Error(`${p.name}: invalid nearPins`)
      const vertex = toVertex(p, kind)
      // Only tagged swatches are repaintable. Old cabins and arbitrary atlas UVs
      // keep their original material. The three tags cover pads, bolsters and inserts.
      if (upholstery != null) {
        if (!Array.isArray(upholstery) || upholstery.length !== 3 || upholstery.some(pair =>
          !Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isFinite))) throw new Error('Invalid cabin upholstery swatches')
        for (let j = 0; j < 3; j++) {
          const [u, v] = upholstery[j]
          let found = false
          for (let i = 0; i < vertex.length; i += F) {
            if (vertex[i + 6] !== u || vertex[i + 7] !== v) continue
            if (vertex[i + 8] !== PART_KINDS.cabin) throw new Error('Duplicate cabin upholstery swatch')
            vertex[i + 8] = 4 + j
            found = true
          }
          if (!found) throw new Error(`Missing cabin upholstery swatch ${j}`)
        }
      }
      base.push({ name: p.name, kind, vertex, index: p.indices, frame: null, wheelBadgeFaces, nearPins, texels: null })
      if (p.normalPng && p.uvs) {
        // Turning about y keeps handedness, so the frames turn like the normals.
        const f = vertexTangentFrames(p.positions, p.normals, p.uvs, p.indices)
        if (frame.sx < 0) for (let i = 0; i < f.length; i += 3) { f[i] = -f[i]; f[i + 2] = -f[i + 2] }
        base[base.length - 1].frame = f
      }
    }
    const part = base[metas.length]
    if (spec.near && kind === 'paint') part.texels = decode(p.basePng)
    const { vertex } = part
    const meta = { name: p.name, kind, vertexCount: n, indexCount: p.indices.length, triangles: p.indices.length / 3, colour: null, normal: null, normalMap: null, mask: null, material: null, frame: false, roughness: p.roughness, tint: null }
    if (kind === 'glass') meta.tint = p.baseColor
    if (p.basePng) { sections[`${p.name}.colour`] = downsamplePng(p.basePng, capTex, 'srgb', decode); meta.colour = `${p.name}.colour` }
    // Edge encoding (#2004): the page reads a distance map and a hard one differently, so the pack says which this part
    // carries. partmaps.py writes both maps from one set of outlines; one without the other is not a car it wrote.
    if (p.maskEdges || p.materialEdges) {
      if (p.maskEdges !== 'distance' || p.materialEdges !== 'distance' || !p.maskPng || !p.materialPng) throw new Error(`${p.name}: mask and material must both be distance maps (mask ${p.maskEdges}, material ${p.materialEdges})`)
      meta.edges = 'distance'
    }
    if (p.maskPng && p.uvs && kind !== 'glass') {
      const mask = decode(p.maskPng)
      lampSamples(mask, vertex, p.indices, lampSums)
      // A distance mask keeps its edges when shrunk. When both front and rear lamps live on dedicated `lamp_*`
      // modules (#2096), `outside.mask` no longer draws the small lamps, so phone packs halve it like `outside.material`
      // to keep `outside >= 40k` tris inside the 30 MB GPU cap without tripping near-budget retries.
      const maskSide = p.name === 'outside' && p.maskEdges === 'distance' && spec.maxTextureSize && hasFrontLamp && hasRearLamp
        ? Math.min(capTex, spec.maxTextureSize / 2)
        : capTex
      sections[`${p.name}.mask`] = packMask(downsampleRgba(mask, maskSide, 'linear'))
      meta.mask = `${p.name}.mask`
    }
    if (p.materialPng && p.uvs) {
      // A distance map keeps its edges when it shrinks, so a phone takes the paint one at half its texture cap: at 1024 it cost the
      // phone's near mesh half its triangles (30 MB budget, #2004). The mask stays at the cap, for the small lamps.
      const side = p.materialEdges === 'distance' && spec.maxTextureSize ? Math.min(capTex, spec.maxTextureSize / 2) : capTex
      sections[`${p.name}.material`] = downsamplePng(p.materialPng, side, 'linear', decode)
      meta.material = `${p.name}.material`
    }
    if (p.normalPng && p.uvs) {
      meta.normal = `${p.name}.normalOct`
      // A near level's map waits for the mesh it will be read on.
      if (spec.near) sections[meta.normal] = null
      else if (!(maxBytes && p === outside)) {
        const nm = packNormals(normalMap(p.normalPng), capTex)
        sections[meta.normal] = nm.bytes
        meta.normalMap = nm.meta
      }
      meta.frame = true
    }
    metas.push(meta)
  }
  if (!hadBase) {
    // Attach explicit flush emissive LOD1+ proxy meshes (`lamp_*_lod`) onto their parent `lamp_*` part (#2096).
    for (const { part: lp, target } of lodProxies) {
      const host = base.find((q) => q.name === target)
      if (!host) throw new Error(`${lp.name}: LOD fallback target "${target}" is missing from the GLB`)
      if (!lp.uvs) throw new Error(`${lp.name}: LOD fallback needs UVs`)
      host.lodProxy = { vertex: toVertex(lp, 'paint'), index: lp.indices }
      host.lodProxyMinLevel = Number.isInteger(lp.extras?.minLevel) ? lp.extras.minLevel : 1
    }
    // Synthesize a flush lens-wide emissive proxy from matching `pane_lamp_*` covers when a recessed lamp has no explicit `*_lod`.
    for (const host of base) {
      if (!isLampPart(host.name) || host.lodProxy) continue
      const src = renderParts.find((q) => q.name === host.name)
      if (!src?.maskPng || !src?.basePng) continue
      const rear = isRearLamp(host.name)
      const covers = base.filter((q) => lampCover(q.name) && isRearLamp(q.name) === rear)
      if (!covers.length) continue
      const uv = pickEmissiveUv(decode(src.maskPng), decode(src.basePng), rear)
      if (!uv) continue
      const totalV = covers.reduce((s, c) => s + c.vertex.length / F, 0)
      const totalI = covers.reduce((s, c) => s + c.index.length, 0)
      const vertex = new Float32Array(totalV * F), index = new Uint32Array(totalI)
      let vOff = 0, iOff = 0
      for (const c of covers) {
        const vn = c.vertex.length / F
        for (let i = 0; i < vn; i++) {
          const s = i * F, d = (vOff + i) * F
          vertex.set(c.vertex.subarray(s, s + 6), d)
          vertex[d + 6] = uv[0]; vertex[d + 7] = uv[1]; vertex[d + 8] = PART_KINDS.paint
        }
        for (let i = 0; i < c.index.length; i++) index[iOff + i] = c.index[i] + vOff
        vOff += vn; iOff += c.index.length
      }
      host.lodProxy = { vertex, index }
      host.lodProxyMinLevel = 1
    }
  }
  const lodProxyFrom = spec.near ? 2 : 1
  for (let i = 0; i < base.length; i++) {
    if (base[i].lodProxy) metas[i].lodProxyFrom = Math.max(base[i].lodProxyMinLevel ?? 1, lodProxyFrom)
  }
  // Panel and pane bindings (#1150, sf/husk-bindings.mjs): labelled on the unsimplified parts, each level's index
  // buffer reordered into contiguous (part, pane) ranges. When the cabin node carries `extras.entry` (#1409), near and shadow levels
  // also order independent front-door `animRanges` inside each (part, pane) bucket and emit `header.doors`.
  const cabinPart = renderParts.find((p) => p.name === 'cabin')
  shared.base = base
  const { labels, bindings, doors } = shared.bound ??= bindParts(base, new Map(renderParts.filter((p) => p.maskPng && p.uvs).map((p) => [p.name, p.maskPng])), {
    windowFields: outside.extras?.glassSurfaces ? windowFields(outside.extras.glassSurfaces, frame) : null,
    lengthMm: frame.lengthMm, bodySize, entry: cabinPart?.extras?.entry ?? null, groundMm: frame.groundMm,
  })
  for (const p of base) if (p.kind === 'cabin') p.cabinAnim = labels.get(p.name).anim
  const baseIndex = new Map(base.map((p) => [p.name, p.index]))
  // A phone's legacy lamps and trim are cut from the desktop's full level: straight from the Hoshi's GLB, 3.7 % of them showed the wrong
  // colour from outside, against 2.9 % in two steps. `settleTrim` then takes it under 2 %. Dedicated `lamp_*` modules use their own pool.
  const legacyTrim = spec.near && base.some((p) => p.kind === 'paint' && p.name !== 'outside' && !isLampPart(p.name) && !isHardwarePart(p.name))
  const full = legacyTrim ? new Map((shared.level0 ??= buildLevels(base, HUSK_LEVELS.slice(0, 1), { lodProxyFrom: 1 })[0].parts)
    .map((p) => [p.name, { ...p, texels: base.find(q => q.name === p.name).texels }])) : null
  const from = full ? base.map((p) => p.kind === 'paint' && p.name !== 'outside' && !isLampPart(p.name) && !isHardwarePart(p.name) ? full.get(p.name) : p) : base
  // L2 and below have identical budgets and bindings. A legacy trim stack
  // derives its phone paint from L0, so its input geometry is different.
  const coarse = shared.coarse ??= new Map()
  const built = levelSpecs.map(b => {
    if (full || b.level < 2) return buildLevels(from, [b], { lodProxyFrom })[0]
    if (!coarse.has(b)) coarse.set(b, buildLevels(from, [b], { lodProxyFrom })[0])
    return coarse.get(b)
  })
  if (built[0].level === 0) shared.level0 = built[0].parts.slice()
  const cuts = new WeakMap()
  const far = shared.far ??= new WeakMap()
  function bind(part, level) {
    const cache = level <= 1 ? cuts : far
    if (cache.has(part)) return cache.get(part)
    const result = bindLevelPart(labels, part, part.index === baseIndex.get(part.name), { includeAnim: level <= 3, cut: level <= 1 })
    cache.set(part, result)
    return result
  }
  if (doors) built.forEach((L, li) => {
    if (L.level > 1) return
    // Both door cuts add faces after reduction. Charge the measured cost
    // to the shell alone, keeping separate trim and dedicated lamps at their full share.
    const at = L.parts.findIndex((p) => p.name === 'outside')
    const other = L.parts.reduce((sum, q, i) => sum + (q.kind === 'paint' && i !== at && !isLampPart(q.name) && !isHardwarePart(q.name) ? q.index.length / 3 : 0), 0)
    const budget = levelSpecs[li].body, limit = Math.floor(budget * BUDGET_SLACK) - other
    for (let retry = 0; ; retry++) {
      const triangles = bind(L.parts[at], L.level).index.length / 3
      if (triangles <= limit) break
      const target = budget - other - (triangles - L.parts[at].index.length / 3)
      if (retry >= 3 || target < 8) throw new Error(`outside.L${L.level}: door cuts exceed the body triangle budget`)
      L.parts[at] = simplifyPart(base.find((q) => q.name === 'outside'), target, true, levelSpecs[li].trim > 0)
    }
  })
  if (full) {
    // After the shell is final, since legacy trim is put in order over it (recessed `lamp_*` and `hardware_*` modules sit in their own pools).
    const paint = (list) => list.filter((p) => p.kind === 'paint' && !isLampPart(p.name) && !isHardwarePart(p.name)), settled = settleTrim(paint([...full.values()]), paint(built[0].parts))
    built[0].parts = built[0].parts.map((p) => settled.find((q) => q.name === p.name) ?? p)
  }
  const levels = built.map((L) => ({
    level: L.level,
    parts: L.parts.map((p) => {
      const stem = L.level === 0 ? p.name : `${p.name}.L${L.level}`
      const bound = bind(p, L.level)
      const { index, ranges, animRanges, vertex = p.vertex, frame = p.frame } = bound
      // Check the final indices, including the phone mesh. A single shared UV
      // across the bevel can smear the entire emblem down the side of the hub.
      if (p.wheelBadgeFaces) {
        let faces = 0
        for (let i = 0; i < index.length; i += 3) {
          const count = Number(vertex[index[i] * F + 6] > 0.5) + Number(vertex[index[i + 1] * F + 6] > 0.5) + Number(vertex[index[i + 2] * F + 6] > 0.5)
          if (count === 3) faces++
          else if (count) throw new Error(`${stem}: steering badge crosses the hub bevel`)
        }
        if (faces !== p.wheelBadgeFaces) throw new Error(`${stem}: steering badge lost triangles`)
      }
      sections[`${stem}.vertex`] = vertex
      sections[`${stem}.index`] = index
      if (frame) sections[`${stem}.frame`] = frame
      return {
        name: p.name, kind: p.kind, vertexCount: vertex.length / F, indexCount: index.length, triangles: index.length / 3, frame: frame !== null, ranges,
        ...(animRanges ? { animRanges } : {}),
      }
    }),
  }))
  for (const L of levels) L.triangles = L.parts.reduce((n, p) => n + p.triangles, 0)
  // The header's parts reflect the top level present in this pack (L0 on desktop, L1 on phone).
  for (const m of metas) {
    const top = levels[0].parts.find((p) => p.name === m.name)
    if (top) {
      m.vertexCount = top.vertexCount; m.indexCount = top.indexCount; m.triangles = top.triangles; m.frame = top.frame; m.ranges = top.ranges
      if (top.animRanges) m.animRanges = top.animRanges
    } else {
      m.vertexCount = 0; m.indexCount = 0; m.triangles = 0; m.frame = false; m.ranges = []
    }
  }
  if (spec.near) for (const m of metas) {
    if (!m.normal) continue
    const top = `${m.name}.L${levels[0].level}`
    const near = { vertex: sections[`${top}.vertex`], index: sections[`${top}.index`], frame: sections[`${top}.frame`] }
    const nm = packNormals(carryNormals(base.find((p) => p.name === m.name), near, normalMap(renderParts.find((p) => p.name === m.name).normalPng)), capTex)
    sections[m.normal] = nm.bytes
    m.normalMap = nm.meta
  }
  const hasAnyAnimRanges = levels.some((L) => L.parts.some((p) => p.animRanges && p.animRanges.length > 0))
  const exhaustTips = Array.isArray(manifest?.exhaust_tips)
    ? manifest.exhaust_tips
        .filter((t) => Array.isArray(t?.centre_mm) && t.centre_mm.length === 3 && t.centre_mm.every(Number.isFinite))
        .map((t) => [
          Number(((t.centre_mm[0] * frame.sx) / MM_PER_FINE).toFixed(3)),
          Number(((t.centre_mm[1] - frame.groundMm) / MM_PER_FINE).toFixed(3)),
          Number(((t.centre_mm[2] * frame.sx) / MM_PER_FINE).toFixed(3)),
        ])
    : null
  const header = {
    version: 3, variant, maxTextureSize: capTex || null, source,
    frame: 'fine cells (2.5 cm); x forward, y up, z right; origin: outside box middle on the lowest tyre bottom',
    lengthMm: frame.lengthMm, mmPerUnit: frame.mmPerUnit, groundMm: frame.groundMm, turned: frame.sx < 0,
    parts: metas, wheels: huskWheels(manifest, frame),
    ...(resolvedWheelId ? { wheelId: resolvedWheelId } : {}),
    lamps: lampCentres(lampSums),
    ...(exhaustTips !== null ? { exhaustTips } : {}),
    levels, bindings,
    ...(doors && hasAnyAnimRanges ? { doors } : {}),
  }
  // Factory pairs go to the static asset store. Fit just the exterior normal map
  // into the remaining bytes, preserving every vertex, colour texel, badge and mask.
  const skin = metas.find(m => m.name === 'outside')
  if (maxBytes && skin.normal && !spec.near) {
    const { width, height } = pngDimensions(outside.normalPng)
    const side = Math.max(width, height)
    // The octahedral map uses four bytes per pixel. Reserve space for its header.
    const room = maxBytes - writeContainer(HUSK_MAGIC, header, sections).byteLength - 256
    const scale = Math.sqrt(Math.max(0, room) / (4 * width * height))
    const limit = Math.min(capTex || side, side, Math.floor(side * scale))
    if (limit < Math.min(side, HUSK_VARIANTS.phone.maxTextureSize)) throw new Error('No room for a phone-quality exterior normal map')
    const nm = packNormals(normalMap(outside.normalPng), limit)
    sections[skin.normal] = nm.bytes
    skin.normalMap = nm.meta
  }
  const container = writeContainer(HUSK_MAGIC, header, sections)
  if (maxBytes && container.byteLength > maxBytes) throw new Error(`Husk pack exceeds ${maxBytes} bytes`)
  if (variant === 'phone') {
    // The phone tier also runs on Intel, which expands the paint mesh.
    // Fit both layouts before returning this pack to any caller.
    const gpu = huskGpuBytes(container, { separatePaintCorners: true })
    // A car with heavy textures trims only the near triangles needed to fit the 30 MB budget (min 4% step to converge quickly).
    if (gpu.total > HUSK_PHONE_MAX_BYTES && nearScale > 0.4) {
      const over = gpu.total - HUSK_PHONE_MAX_BYTES
      const drop = Math.max(0.04, Math.min(0.25, (over / Math.max(gpu.geometry, 1)) * 1.15))
      const nextScale = Math.max(0.35, Math.round((nearScale - drop) * 100) / 100)
      console.warn(`phone pack: ${(gpu.total / 1e6).toFixed(2)} MB on the GPU; packing again with ${Math.round(nextScale * 100)}% of the near budget`)
      return packVariant(parts, manifest, { ...options, nearScale: nextScale }, shared)
    }
    if (gpu.total > HUSK_PHONE_MAX_BYTES) {
      throw new Error(`phone husk pack GPU footprint ${(gpu.total / 1e6).toFixed(2)} MB exceeds ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB budget`)
    }
  }
  return container
}

/** A mask map as the pack keeps it: RGBA PNG, A inverted (see the head of this file). */
export function packMask({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, o = row + 1 + x * 4
      raw[o] = data[i]; raw[o + 1] = data[i + 1]; raw[o + 2] = data[i + 2]; raw[o + 3] = 255 - data[i + 3]
    }
  }
  const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c })
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32BE(body.length, 0); out.write(type, 4, 'latin1'); body.copy(out, 8)
    let c = -1
    for (let i = 4; i < 8 + body.length; i++) c = crcTable[(c ^ out[i]) & 255] ^ (c >>> 8)
    out.writeInt32BE(c ^ -1, 8 + body.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
}

/** Adds each triangle whose middle the mask calls head lamp (G) or tail lamp (B) to its side's sum, by its area. One that is
 * both is a warning lamp (a patrol car's light bar) and shines where it is, not where the car's lamps do. */
function lampSamples({ width, height, data }, vertex, indices, sums) {
  const F = PACK_VERTEX_FLOATS
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t] * F, b = indices[t + 1] * F, c = indices[t + 2] * F
    const u = (vertex[a + 6] + vertex[b + 6] + vertex[c + 6]) / 3, v = (vertex[a + 7] + vertex[b + 7] + vertex[c + 7]) / 3
    const px = Math.min(width - 1, Math.max(0, Math.floor((u - Math.floor(u)) * width)))
    const py = Math.min(height - 1, Math.max(0, Math.floor((v - Math.floor(v)) * height)))
    const i = (py * width + px) * 4
    const head = data[i + 1] > 127, tail = data[i + 2] > 127
    if (head === tail) continue
    const e1 = [vertex[b] - vertex[a], vertex[b + 1] - vertex[a + 1], vertex[b + 2] - vertex[a + 2]]
    const e2 = [vertex[c] - vertex[a], vertex[c + 1] - vertex[a + 1], vertex[c + 2] - vertex[a + 2]]
    const area = 0.5 * Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0])
    const mid = [(vertex[a] + vertex[b] + vertex[c]) / 3, (vertex[a + 1] + vertex[b + 1] + vertex[c + 1]) / 3, (vertex[a + 2] + vertex[b + 2] + vertex[c + 2]) / 3]
    const s = (head ? sums.head : sums.tail)[mid[2] < 0 ? 0 : 1]
    s[0] += mid[0] * area; s[1] += mid[1] * area; s[2] += mid[2] * area; s[3] += area
  }
}

/** Each side's area-weighted lamp centre (fine cells; left -z first, then right), or null where the mask has none. */
function lampCentres(sums) {
  const centre = (s) => s[3] > 0 ? s.slice(0, 3).map((v) => Math.round((v / s[3]) * 100) / 100) : null
  const pair = (two) => { const c = two.map(centre); return c.every((x) => x === null) ? null : c }
  return { head: pair(sums.head), tail: pair(sums.tail) }
}

function preparePack({ glbPath, manifestPath, outPath, variant = 'desktop', maxTextureSize, maxBytes, bodySize = null, wheelId = null } = {}) {
  const parts = readGlbParts(readFileSync(glbPath))
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bytes = packHusk(parts, manifest, { source: glbPath.split('/').pop(), variant, maxTextureSize, maxBytes, bodySize, wheelId })
  const gpu = huskGpuBytes(bytes)
  return { outPath, bytes, gpu, variant }
}

export function buildHuskPack(options) {
  return publishPack(preparePack(options))
}

function publishPack({ outPath, bytes, gpu, variant }) {
  mkdirSync(dirname(outPath), { recursive: true })
  const tmp = `${outPath}.${process.pid}.part`
  writeFileSync(tmp, bytes)
  renameSync(tmp, outPath)
  return { path: outPath, bytes: bytes.byteLength, variant, gpuBytes: gpu.total, gpu }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2)
  let phoneOut = null, preview = null, variant = 'desktop', bodySize = null, corePath = null, wheelId = null
  const pos = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--phone') variant = 'phone'
    else if (args[i] === '--phone-out' && args[i + 1]) phoneOut = args[++i]
    else if (args[i] === '--preview-desktop' && args[i + 1] && process.send) preview = args[++i]
    else if (args[i] === '--core' && args[i + 1]) { corePath = args[++i] }
    else if (args[i] === '--wheel-id' && args[i + 1]) { wheelId = args[++i] }
    else if (args[i] === '--body-size') {
      bodySize = String(args[++i] ?? '').split(/[x,]/).map(Number)
      if (bodySize.length !== 3 || !bodySize.every((n) => Number.isInteger(n) && n > 0)) { console.error('--body-size wants the record\'s size in 10 cm cells, as 47x18x24'); process.exit(2) }
    }
    else if (args[i] === '--variant' && args[i + 1]) { variant = args[++i] }
    else pos.push(args[i])
  }
  if (!bodySize && corePath) {
    const coreDoc = JSON.parse(readFileSync(corePath, 'utf8'))
    if (Array.isArray(coreDoc?.size) && coreDoc.size.length === 3 && coreDoc.size.every((n) => Number.isInteger(n) && n > 0)) {
      bodySize = coreDoc.size
    } else {
      console.error(`--core ${corePath} has no valid 10 cm size [w, h, d]`)
      process.exit(2)
    }
  }
  const [glbPath, manifestPath, outPath] = pos
  if (!glbPath || !manifestPath || !outPath) {
    console.error('usage: node sf/husk-pack.mjs <car.glb> <car.json> <out.bin> [--phone | --variant desktop|phone] [--core <car-core.json>] [--body-size WxHxD]')
    process.exit(2)
  }
  const t0 = performance.now()
  let prepared
  if (phoneOut) {
    const { checkEntry } = await import('./factory-car.mjs')
    if (variant !== 'desktop' || resolve(phoneOut) === resolve(outPath)) throw new Error('--phone-out needs separate desktop and phone paths')
    const parts = readGlbParts(readFileSync(glbPath))
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const pair = packHuskPair(parts, manifest, { source: glbPath.split('/').pop(), bodySize, wheelId }, desktop => {
      checkEntry(decodeHuskPack(desktop).header)
      // The isolated workbench can draw the desktop file while we build
      // the phone. Sending the bytes themselves blocks until Node can
      // drain the pipe, after the synchronous packer returns.
      if (preview) {
        writeFileSync(preview, desktop, { flag: 'wx' })
        process.send(true)
      }
    })
    checkEntry(decodeHuskPack(pair.phone).header)
    prepared = { outPath, bytes: pair.desktop, gpu: huskGpuBytes(pair.desktop), variant }
    publishPack({ outPath: phoneOut, bytes: pair.phone, gpu: huskGpuBytes(pair.phone), variant: 'phone' })
  } else prepared = preparePack({ glbPath, manifestPath, outPath, variant, bodySize, wheelId })
  const out = publishPack(prepared)
  const buf = prepared.bytes
  const { header, levels } = decodeHuskPack(buf)
  const gpu = prepared.gpu
  console.log(`${out.path} (${variant}): ${out.bytes} bytes on disk, ${(gpu.total / 1e6).toFixed(2)} MB GPU (geom ${(gpu.geometry / 1e6).toFixed(2)} + tex ${(gpu.textures / 1e6).toFixed(2)}) in ${Math.round(performance.now() - t0)} ms`)
  for (const L of levels) console.log(`  L${L.level}: ${String(L.triangles).padStart(6)} tris  ${L.parts.map((p) => `${p.name} ${p.triangles}`).join(', ')}`)
  for (const p of header.parts) console.log(`  ${p.name.padEnd(22)} ${p.kind.padEnd(6)} ${String(p.triangles).padStart(6)} tris${p.colour ? ' colour' : ''}${p.normal ? ' normal' : ''}${p.mask ? ' mask' : ''}${p.material ? ' material' : ''}`)
  for (const t of gpu.textureList) console.log(`  tex ${t.slot.padEnd(7)} ${t.name.padEnd(24)} ${t.width}x${t.height} (${(t.bytes / 1e6).toFixed(2)} MB mipped)`)
  if (header.lamps.head || header.lamps.tail) console.log(`  lamps (fine cells, left then right): head ${JSON.stringify(header.lamps.head)} tail ${JSON.stringify(header.lamps.tail)}`)
  if (variant === 'phone' && gpu.total > HUSK_PHONE_MAX_BYTES) {
    console.error(`FAIL: phone pack GPU footprint ${(gpu.total / 1e6).toFixed(2)} MB exceeds ${(HUSK_PHONE_MAX_BYTES / 1e6).toFixed(0)} MB budget`)
    process.exit(1)
  }
}
