// CPU checks for `sf/oracle-diff.mjs`, the analysis half of `workbench diff-oracle` (#696): containers, blob
// extraction and ranking, the paint/trim mask, normalised luminance, the three channels on a synthetic capture, and
// baseline classification. No GPU: the captures here are built by hand.

import assert from 'node:assert/strict'
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { HERO_SUBROLES } from '../page/hero-limits.mjs'
import {
  fitAffine, vertexTangentFrames,
  albedoChannel, analyzeCapture, captureFields, compareWithBaseline, decodeCapture, encodeCapture, extractBlobs, GRILLE_INTAKE_SUBROLE, isListed, LAYER,
  linearDepth, NO_LAYER, normalizePaintTrim, paintTrimLevels, PROMOTE_MIN_SCORE, promoteChanged, readContainer,
  reflectionStraightness, SMOOTHNESS_DEFAULTS, smoothnessChannel, surfaceSmoothness, tolerantDifference, writeContainer, zebraImage,
} from '../sf/oracle-diff.mjs'
import { camera, viewProjection } from '../probe/gpu.ts'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ok = (name) => console.log(`  ok   ${name}`)

// ── Containers ──
{
  const sections = { a: new Uint8Array([1, 2, 3]), b: new Float32Array([1.5, -2]) }
  const buf = writeContainer('TEST', { hello: 'world' }, sections)
  const { header, section } = readContainer(buf, 'TEST')
  assert.equal(header.hello, 'world')
  assert.deepEqual([...section('a')], [1, 2, 3])
  const b = section('b')
  assert.deepEqual([...new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength))], [1.5, -2])
  assert.throws(() => readContainer(buf, 'NOPE'), /not an NOPE container/)
  assert.throws(() => section('missing'), /no missing section/)
  assert.throws(() => readContainer(buf.subarray(0, buf.length - 8), 'TEST').section('b'), /b section is truncated/)
  assert.throws(() => readContainer(buf.subarray(0, 12), 'TEST'), /header is truncated/)
  ok('container round trip; wrong magic, missing and truncated sections throw')
}

// ── Synthetic capture ──
// A 64x40 frame (ss 1): a paint panel with a trim band, a lamp, a glass pane, a wheel, and an engine-bay patch.
const W = 64, H = 40, N = W * H, NEAR = 1, FAR = 100000
const depthAt = (dist) => NEAR / dist // inverse of linearDepth (infinite reversed-Z)
const PAINT_SRC = 210, TRIM_SRC = 40, TINT = 12 // the source is 12 sRGB darker overall, as richter-k3-lci.glb is

function blankCapture() {
  const c = {
    header: { width: W, height: H, ss: 1, near: NEAR, far: FAR, reversedZ: true, cellScale: 1, vp: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    bakedLayer: new Uint8Array(N).fill(NO_LAYER), bakedAlbedo: new Uint8Array(N * 3), bakedNormal: new Int8Array(N * 3),
    bakedDepth: new Float32Array(N), rawAlbedo: new Uint8Array(N * 3), rawNormal: new Int8Array(N * 3),
    rawWheel: new Uint8Array(N), rawDepth: new Float32Array(N), bakedTags: new Uint8Array(N * 4).fill(255),
  }
  return c
}
const set3 = (arr, p, v) => { arr[p * 3] = v[0]; arr[p * 3 + 1] = v[1]; arr[p * 3 + 2] = v[2] }
function paintPixel(c, x, y, { layer = LAYER.BODY_PAINT, baked = PAINT_SRC + TINT, raw = PAINT_SRC, subrole = 0, part = 0, dist = 100, rawDist = dist } = {}) {
  const p = y * W + x
  c.bakedLayer[p] = layer
  set3(c.bakedAlbedo, p, [baked, baked, baked]); set3(c.rawAlbedo, p, [raw, raw, raw])
  set3(c.bakedNormal, p, [0, 0, 127]); set3(c.rawNormal, p, [0, 0, 127])
  c.bakedDepth[p] = depthAt(dist); c.rawDepth[p] = depthAt(rawDist)
  c.bakedTags.set([layer, 0, subrole, part], p * 4)
}
/** The clean scene: everything the oracle must not flag. */
function scene() {
  const c = blankCapture()
  for (let y = 4; y < 36; y++) for (let x = 4; x < 60; x++) paintPixel(c, x, y)
  // A trim band (rows 30..33) both sides agree on, under the source's tint.
  for (let y = 30; y < 34; y++) for (let x = 4; x < 60; x++) paintPixel(c, x, y, { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT, raw: TRIM_SRC })
  // A lamp at (48..55, 6..11): the source's own lamp outline reaches 2 px past the bake's procedural lamp (dark there).
  for (let y = 4; y < 14; y++) for (let x = 46; x < 58; x++) paintPixel(c, x, y, { raw: TRIM_SRC })
  for (let y = 6; y < 12; y++) for (let x = 48; x < 56; x++) paintPixel(c, x, y, { layer: LAYER.LAMP, baked: 250, raw: 90 })
  // Glass (6..13, 6..11), wildly different albedo: never an albedo defect.
  for (let y = 6; y < 12; y++) for (let x = 6; x < 14; x++) paintPixel(c, x, y, { layer: LAYER.GLASS, baked: 20, raw: 240 })
  // A grille intake (subrole 3) and an engine-bay patch, both the bake's own: out of every exterior channel.
  for (let y = 16; y < 20; y++) for (let x = 6; x < 12; x++) paintPixel(c, x, y, { raw: TRIM_SRC, subrole: 3 })
  for (let y = 16; y < 20; y++) for (let x = 14; x < 20; x++) paintPixel(c, x, y, { raw: TRIM_SRC, part: HERO_PART_ID.ENGINE_BAY })
  // A procedural grille (12x7): a chrome frame and slats every third column over trim backing, where the source's own
  // slats fall between the bake's. Both its albedo and the normals beside it are the bake's own.
  for (let y = 22; y < 29; y++) for (let x = 6; x < 18; x++) {
    const frame = y === 22 || y === 28 || x === 6 || x === 17, slat = x % 3 === 0
    paintPixel(c, x, y, frame || slat
      ? { layer: LAYER.CHROME_METAL, baked: 240, raw: 200 }
      : { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT, raw: x % 3 === 1 ? PAINT_SRC : TRIM_SRC })
  }
  // Paint beside the lamp, turned 40 degrees: a procedural lamp's own surround.
  const lampTilt = [0, Math.round(127 * Math.sin(0.7)), Math.round(127 * Math.cos(0.7))]
  for (let y = 4; y < 6; y++) for (let x = 40; x < 46; x++) set3(c.bakedNormal, y * W + x, lampTilt)
  // A wheel the source draws as a 140-triangle placeholder: far nearer, different albedo, its own silhouette.
  for (let y = 22; y < 29; y++) for (let x = 28; x < 36; x++) {
    paintPixel(c, x, y, { raw: 10, rawDist: 80 })
    c.rawWheel[y * W + x] = 1
  }
  return c
}

// ── Paint/trim mask ──
{
  const c = scene(), f = captureFields(c, { tolerancePx: 1 })
  const at = (plane, x, y) => plane[y * W + x]
  assert.equal(at(f.paintTrim, 20, 10), 1, 'plain paint is read')
  assert.equal(at(f.paintTrim, 20, 31), 1, 'trim is read')
  assert.equal(at(f.paint, 20, 31), 0, 'trim is not paint for the normal channel')
  assert.equal(at(f.paintTrim, 50, 8), 0, 'a lamp is out')
  assert.equal(at(f.paintTrim, 8, 8), 0, 'glass is out')
  assert.equal(at(f.paintTrim, 8, 18), 0, 'a subrole (grille intake) is out')
  assert.equal(at(f.paintTrim, 16, 18), 0, 'the engine bay is out')
  assert.equal(at(f.paintTrim, 30, 25), 0, 'a source wheel is out')
  assert.equal(at(f.paintTrim, 27, 25), 0, 'a source wheel grows by wheelGrowPx')
  assert.equal(at(f.nearUpgrade, 46, 8), 1, 'paint near a lamp is in the upgrade zone')
  assert.equal(at(f.nearUpgrade, 10, 4), 0, 'glass makes no upgrade zone')
  assert.equal(at(f.paintTrim, 10, 25), 0, 'grille backing enclosed by chrome is out')
  assert.equal(at(f.enclosed, 20, 14), 0, 'paint 8 px above the grille is not enclosed')
  assert.equal(at(f.paint, 42, 4), 0, 'paint beside a lamp is out of the normal channel')
  assert.equal(at(f.paintTrim, 42, 4), 1, '... but still read for spurious trim')
  // Tags that disagree with the drawn layer (a cabin part showing through) do not exclude a pixel.
  c.bakedTags.set([LAYER.GLASS, 0, 5, HERO_PART_ID.ENGINE_BAY], (10 * W + 20) * 4)
  assert.equal(at(captureFields(c).paintTrim, 20, 10), 1)
  ok('paint/trim mask: glass, lamp, grille backing, subroles, engine bay and wheels out; foreign tags ignored')
}

// ── A kidney's slat side (3f8a6086 front albedo #4/#5/#8) ──
{
  // Backing tagged GRILLE_INTAKE either side of one chrome slat; the slat's side is plain trim, dark in the bake where
  // the source draws chrome. The nearest other chrome is far more than 2 x enclosePx away, so only the backing seals it.
  const c = blankCapture()
  for (let y = 2; y < 38; y++) for (let x = 2; x < 62; x++) paintPixel(c, x, y)
  for (let y = 12; y < 30; y++) for (let x = 8; x < 56; x++) {
    if (x === 30) paintPixel(c, x, y, { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT, raw: PAINT_SRC })
    else if (x >= 31 && x < 34) paintPixel(c, x, y, { layer: LAYER.CHROME_METAL, baked: 240, raw: 200 })
    else paintPixel(c, x, y, { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT, raw: TRIM_SRC, subrole: GRILLE_INTAKE_SUBROLE })
  }
  assert.equal(GRILLE_INTAKE_SUBROLE, HERO_SUBROLES.TRIM_MATTE.GRILLE_INTAKE, 'the copied subrole id matches the bake')
  const f = captureFields(c, { tolerancePx: 1 })
  assert.equal(f.paintTrim[20 * W + 30], 0, 'the slat side between backing and chrome is enclosed')
  assert.equal(f.paintTrim[5 * W + 30], 1, 'paint 7 px above the backing is still read')
  assert.equal(analyzeCapture(c, { shot: 'slat' }).blobs.filter((b) => b.channel === 'albedo').length, 0, 'no albedo blob on the slat side')
  // A spurious dash on that paint, 7 px above the backing (the 922f2a9b hood dash), is still found.
  for (let x = 20; x < 30; x++) paintPixel(c, x, 5, { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT })
  assert.deepEqual(analyzeCapture(c, { shot: 'slat' }).blobs.filter((b) => b.channel === 'albedo').map((b) => b.bbox), [[20, 5, 10, 1]])
  ok('kidney slat side: grille backing seeds the enclosure; a dash above it is still found')
}

// ── Normalised luminance ──
{
  const values = new Float32Array(200), shifted = new Float32Array(200), mask = new Uint8Array(200).fill(1)
  for (let i = 0; i < 200; i++) { values[i] = i < 150 ? 0.85 : 0.15; shifted[i] = values[i] - 0.05 }
  const a = paintTrimLevels(values, mask), b = paintTrimLevels(shifted, mask)
  assert.ok(Math.abs(a.hi - 0.85) < 0.01 && Math.abs(a.lo - 0.15) < 0.01, JSON.stringify(a))
  assert.ok(a.split > 0.15 && a.split <= 0.85)
  const na = normalizePaintTrim(values, a), nb = normalizePaintTrim(shifted, b)
  for (let i = 0; i < 200; i++) assert.ok(Math.abs(na[i] - nb[i]) < 0.02, `tint survives normalisation at ${i}`)
  assert.equal(na[0], 0); assert.equal(na[199], 1)
  // A raw luminance diff would read the tint as a 0.05 error everywhere; the normalised one reads nothing.
  assert.deepEqual(paintTrimLevels(new Float32Array(4), new Uint8Array(4)), { lo: 0, hi: 1, split: 0.5, count: 0 }, "an empty mask falls back to 0..1")
  ok('paint/trim levels: Otsu split + medians; a uniform tint normalises out')
}

{
  // Pure unimodal light paint (no trim in f.paintTrim): normal body shading must not be stretched into errors,
  // while a dark trim leak on one side must still register.
  const W = 16, H = 8, N = W * H
  const makeAlbedo = (paintShade, darkPatch) => {
    const out = new Uint8ClampedArray(N * 3)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x
      let v = Math.round(255 * (y < 4 ? 0.96 : paintShade))
      if (darkPatch && y >= 5 && x >= 10) v = Math.round(255 * 0.14)
      out[p * 3] = v; out[p * 3 + 1] = v; out[p * 3 + 2] = v
    }
    return out
  }
  const f = {
    W, H, N,
    tol: 0,
    paintTrim: new Uint8Array(N).fill(1),
    nearUpgrade: new Uint8Array(N),
    o: { albedoThreshold: 0.30 },
  }
  const clean = albedoChannel({
    bakedAlbedo: makeAlbedo(0.84, false),
    rawAlbedo: makeAlbedo(0.79, false),
  }, f)
  assert.equal(clean.err.filter((v) => v > 0).length, 0, 'unimodal light-paint shading produces zero trim error')
  const leaked = albedoChannel({
    bakedAlbedo: makeAlbedo(0.84, false),
    rawAlbedo: makeAlbedo(0.79, true),
  }, f)
  assert.ok(leaked.err.filter((v) => v > 0).length >= 15, 'dark trim leak on one side still fails unimodal guard')
  ok('albedoChannel: unimodal light-paint shading ignored while one-sided trim leak caught')
}

// ── Tolerant difference ──
{
  const w = 12, h = 3, a = new Float32Array(w * h), b = new Float32Array(w * h), valid = new Uint8Array(w * h).fill(1)
  for (let y = 0; y < h; y++) { a[y * w + 5] = 1; b[y * w + 6] = 1 } // a one-pixel shift of a thin line
  const strict = tolerantDifference(a, b, valid, w, h, 0), loose = tolerantDifference(a, b, valid, w, h, 1)
  assert.equal(strict[w + 5], 1); assert.equal(strict[w + 6], 1)
  assert.equal(Math.max(...loose), 0, 'a one-pixel misregistration is absorbed at r=1')
  b[w + 6] = 0; b[w + 9] = 1 // a line present on one side only is not absorbed
  assert.equal(tolerantDifference(a, b, valid, w, h, 1)[w + 9], 1)
  ok('tolerant difference: absorbs misregistration within r, keeps one-sided marks')
}

// ── Blob extraction and ranking ──
{
  const w = 40, h = 20, err = new Float32Array(w * h)
  const fill = (x0, y0, x1, y1, v) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) err[y * w + x] = v }
  fill(2, 2, 6, 6, 0.5) // 16 px x 0.5 = 8
  fill(10, 2, 13, 5, 1) // 9 px x 1 = 9 (smaller, more contrast, ranks first)
  fill(20, 10, 21, 11, 1) // 1 px: below minArea
  fill(30, 2, 33, 3, 0.9); fill(35, 2, 38, 3, 0.9) // a dash broken by a 2 px gap
  const { blobs } = extractBlobs(err, w, h, { minArea: 2 })
  assert.deepEqual(blobs.map((b) => b.area), [9, 16, 3, 3])
  assert.equal(blobs[0].score, 9); assert.deepEqual(blobs[0].bbox, [10, 2, 3, 3]); assert.deepEqual(blobs[0].centroid, [11, 3])
  assert.ok(!blobs.some((b) => b.area === 1), 'minArea drops single pixels')
  const joined = extractBlobs(err, w, h, { minArea: 2, join: 2 }).blobs
  const dash = joined.find((b) => b.bbox[0] === 30)
  assert.equal(dash.area, 6, 'join counts error pixels only'); assert.deepEqual(dash.bbox, [30, 2, 8, 1])
  // A ring's centroid lies outside it; the pick pixel is an in-ring pixel.
  const ring = new Float32Array(15 * 15)
  for (let y = 2; y < 13; y++) for (let x = 2; x < 13; x++) if (x === 2 || x === 12 || y === 2 || y === 12) ring[y * 15 + x] = 1
  const r = extractBlobs(ring, 15, 15).blobs[0]
  assert.deepEqual(r.centroid, [7, 7]); assert.equal(ring[r.pickPx[1] * 15 + r.pickPx[0]], 1)
  // Deterministic order on ties.
  const tie = new Float32Array(10); tie[1] = 1; tie[5] = 1
  assert.deepEqual(extractBlobs(tie, 10, 1).blobs.map((b) => b.bbox[0]), [1, 5])
  ok('blobs: 8-connected, area x contrast ranking, minArea, join, in-blob pick pixel, stable ties')
}

// ── Channels on the synthetic capture ──
{
  const clean = analyzeCapture(scene(), { shot: 'synthetic' })
  assert.deepEqual(clean.blobs.map((b) => b.id), [], `a clean scene has no blobs: ${JSON.stringify(clean.blobs.map((b) => [b.id, b.bbox]))}`)
  assert.ok(clean.alignment.depthP95 < 0.01, 'frames agree in depth')

  const c = scene()
  // 1. A spurious trim dash on a paint panel (the 922f2a9b hood dash).
  for (let x = 20; x < 32; x++) paintPixel(c, x, 14, { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT })
  // 2. Spurious trim next to the lamp is still read (the bake's dark, the source's paint) ...
  for (let y = 4; y < 14; y++) paintPixel(c, 44, y, { layer: LAYER.TRIM_MATTE, baked: TRIM_SRC + TINT })
  // ... but paint where the source draws its own wider lamp outline is not (already in scene()).
  // 3. A collapsed crease: normals tilted 40 degrees over a patch of paint.
  const tilt = [0, Math.round(127 * Math.sin(0.7)), Math.round(127 * Math.cos(0.7))]
  for (let y = 20; y < 26; y++) for (let x = 40; x < 50; x++) set3(c.bakedNormal, y * W + x, tilt)
  // 4. Baked coverage the source lacks (a flange past the shell).
  for (let y = 36; y < 38; y++) for (let x = 10; x < 30; x++) { paintPixel(c, x, y); c.rawDepth[y * W + x] = 0 }
  const a = analyzeCapture(c, { shot: 'synthetic', top: 2 })
  const by = (ch) => a.blobs.filter((b) => b.channel === ch)
  const albedo = by('albedo')
  assert.equal(albedo.length, 2, JSON.stringify(albedo.map((b) => b.bbox)))
  assert.deepEqual(albedo.map((b) => b.bbox), [[20, 14, 12, 1], [44, 4, 1, 10]], 'the hood dash and the lamp-side trim, ranked by score')
  assert.equal(albedo[1].id, 'synthetic:albedo:2'); assert.ok(albedo.every((b) => b.listed))
  assert.ok(albedo[0].score > albedo[1].score)
  const normal = by('normal')
  assert.equal(normal.length, 1); assert.deepEqual(normal[0].bbox, [40, 20, 10, 6])
  assert.ok(Math.abs(normal[0].meanError - 40 / 90) < 0.02, `angle as a fraction of 90: ${normal[0].meanError}`)
  const sil = by('silhouette')
  assert.equal(sil.length, 1); assert.deepEqual(sil[0].bbox, [10, 37, 20, 1], 'one-pixel tolerance eats the first row')
  assert.ok(a.blobs.every((b) => b.pickUv[0] > 0 && b.pickUv[0] < 1 && b.pickUv[1] > 0 && b.pickUv[1] < 1))
  // The capture survives its container.
  const round = decodeCapture(encodeCapture(c.header, Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'header'))))
  assert.deepEqual(analyzeCapture(round, { shot: 'synthetic', top: 2 }).blobs.map((b) => b.bbox), a.blobs.map((b) => b.bbox))
  assert.throws(() => decodeCapture(encodeCapture({ ...c.header, width: W + 1 }, Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'header')))), /expected/)
  // top marks the listed blobs; keep returns the rest.
  const one = analyzeCapture(c, { shot: 'synthetic', top: 1 })
  assert.deepEqual(one.blobs.filter((b) => b.channel === 'albedo').map((b) => b.listed), [true, false])
  // Unmarked legacy standard-Z captures (background depth 1, no reversedZ flag) remain readable without false silhouettes.
  {
    const legacy = structuredClone(c)
    delete legacy.header.reversedZ
    const stdDepth = (d) => (FAR / (FAR - NEAR)) * (1 - NEAR / d)
    for (let p = 0; p < N; p++) {
      legacy.bakedDepth[p] = c.bakedDepth[p] > 0 ? stdDepth(NEAR / c.bakedDepth[p]) : 1
      legacy.rawDepth[p] = c.rawDepth[p] > 0 ? stdDepth(NEAR / c.rawDepth[p]) : 1
    }
    const legA = analyzeCapture(legacy, { shot: 'synthetic', top: 2 })
    assert.deepEqual(legA.blobs.map((b) => [b.channel, b.bbox]), a.blobs.map((b) => [b.channel, b.bbox]), 'legacy standard-Z capture matches reversed-Z analysis')
  }
  ok('channels: tint, glass, lamp outline, grille, intake, engine bay and wheels quiet; dash, lamp-side trim, crease, flange flagged')
}

// ── Baseline classification ──
{
  const blob = (shot, channel, rank, score, bbox) => ({ id: `${shot}:${channel}:${rank}`, shot, channel, rank, score, bbox,
    centroid: [bbox[0] + bbox[2] / 2, bbox[1] + bbox[3] / 2], listed: rank <= 2 })
  const baseline = { shots: [
    { shot: 'front', blobs: [blob('front', 'albedo', 1, 100, [100, 100, 40, 40]), blob('front', 'albedo', 2, 50, [300, 300, 20, 20]),
      blob('front', 'albedo', 3, 20, [500, 100, 10, 10]), blob('front', 'normal', 1, 80, [100, 100, 40, 40]),
      blob('front', 'albedo', 4, 10, [600, 400, 10, 10])] },
    { shot: 'left', blobs: [blob('left', 'albedo', 1, 10, [0, 0, 10, 10])] },
  ] }
  const current = { shots: [
    { shot: 'front', blobs: [blob('front', 'albedo', 1, 200, [104, 102, 40, 40]), blob('front', 'albedo', 2, 21, [502, 101, 10, 10]),
      blob('front', 'normal', 1, 40, [100, 100, 40, 40]), blob('front', 'albedo', 3, 30, [800, 50, 10, 10]),
      blob('front', 'albedo', 4, 9, [601, 401, 10, 10])] },
    { shot: 'rear', blobs: [blob('rear', 'albedo', 1, 99, [0, 0, 10, 10])] },
  ] }
  const { counts, entries } = compareWithBaseline(baseline, current)
  const st = Object.fromEntries(current.shots.flatMap((s) => s.blobs).map((b) => [b.id, b.status]))
  assert.equal(st['front:albedo:1'], 'worse', 'same place, score doubled')
  assert.equal(st['front:albedo:2'], 'unchanged', 'same place, score within 1.25x')
  assert.equal(st['front:normal:1'], 'improved', 'a normal blob matches only a normal blob')
  assert.equal(st['front:albedo:3'], 'new')
  assert.equal(st['front:albedo:4'], 'unchanged')
  assert.equal(st['rear:albedo:1'], undefined, 'a shot only one run has is not compared')
  const fixed = entries.filter((e) => e.status === 'fixed')
  assert.deepEqual(fixed.map((e) => e.baselineId), ['front:albedo:2'], 'the left shot is not in this run, so it is not fixed')
  assert.deepEqual(fixed[0].bbox, [300, 300, 20, 20])
  assert.deepEqual(counts, { new: 1, fixed: 1, worse: 1, improved: 1, unchanged: 2 })
  ok('baseline: new / fixed / worse / improved / unchanged by shot + channel + IoU/proximity')

  // Below the top N, changed blobs are listed new first, then worse, from the score floor up, N per shot + channel.
  const below = (rank, status, score, channel = 'albedo') => ({ id: `front:${channel}:${rank}`, shot: 'front', channel, rank, status, score, listed: false })
  const blobs = [
    { ...below(1, 'unchanged', 900), listed: true }, below(9, 'worse', 300), below(10, 'unchanged', 250), below(11, 'worse', 200),
    below(12, 'new', 40), below(13, 'new', 25), below(14, 'new', PROMOTE_MIN_SCORE - 1), below(15, 'improved', 30),
    below(16, 'new', 50, 'normal'),
  ]
  promoteChanged(blobs, { top: 3 })
  const listed = blobs.filter(isListed).map((b) => `${b.channel}#${b.rank}`)
  assert.deepEqual(listed, ['albedo#1', 'albedo#9', 'albedo#12', 'albedo#13', 'normal#16'], 'two new, then the best worse, capped at 3')
  assert.equal(blobs[4].promoted, 'new'); assert.equal(blobs[1].promoted, 'worse'); assert.equal(blobs[0].promoted, undefined)
  assert.equal(isListed({}), true, 'a blob without the flag (an older defects.json) is listed')
  ok('promotion: new before worse, score floor, cap per shot + channel')
}

// ── Surface smoothness (#584 B2) ──
{
  // A gently curved panel (a cylinder seen side-on) with a sharp crease, a 2-pixel shut-line gap and a soft
  // character line: the creases are smooth along themselves, so none of it reads as crumple.
  const W = 320, H = 200, ss = 2, N = W * H
  const panel = (lumps) => {
    const normals = new Float32Array(N * 3), paint = new Uint8Array(N)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x
      if (x === 150 || x === 151) continue // shut line: no paint
      paint[p] = 1
      let a = (x - W / 2) / 900 + (y > 120 ? 0.35 : 0) // crease at y 120 (20 degrees)
      let b = 0.06 * Math.tanh((y - 60) / 3) // soft character line
      if (lumps) { // generator crumple: about a degree, 12-16 capture pixels (2-3 cm) across, every way
        a += 0.018 * Math.sin(x * 0.5 + y * 0.2) * Math.sin(y * 0.45 - x * 0.15)
        b += 0.018 * Math.sin(y * 0.5 + x * 0.25) * Math.cos(x * 0.4)
      }
      const n = [Math.sin(a), Math.sin(b), Math.cos(a) * Math.cos(b)], l = Math.hypot(...n)
      normals.set(n.map((v) => v / l), p * 3)
    }
    return { normals, paint }
  }
  const smooth = panel(false), rough = panel(true)
  const a = surfaceSmoothness(smooth.normals, smooth.paint, W, H, ss), b = surfaceSmoothness(rough.normals, rough.paint, W, H, ss)
  assert.ok(a.fine < 0.02 && a.mid < 0.02, `a panel with a crease, a gap and a soft line is smooth (fine ${a.fine}, mid ${a.mid})`)
  assert.ok(a.lines > 0, 'the crease registers as a line, not as crumple')
  assert.ok(b.fine > SMOOTHNESS_DEFAULTS.maxCrumple && b.fine > 0.5, `the same panel with one-degree lumps is crumpled (fine ${b.fine})`)
  // Through the capture path: the 8-bit planes of a synthetic capture keep the verdicts.
  const i8 = (n) => Int8Array.from(n, (v) => Math.round(v * 127))
  const f = { N, W, H, ss, paint: smooth.paint }
  const both = smoothnessChannel({ bakedNormal: i8(smooth.normals), rawNormal: i8(rough.normals) }, f)
  assert.equal(both.baked.pass, true, `8-bit smooth panel passes (fine ${both.baked.fine})`)
  assert.equal(both.raw.pass, false, `8-bit crumpled panel fails (fine ${both.raw.fine})`)
  ok('smoothness: creases, gaps and soft lines score ~0; lumps fail, also through 8-bit capture normals')

  // The old output: the patrol's Tripo source on the 109be2bb oracle capture (local archive; skipped elsewhere).
  const archived = join(homedir(), '.cache', 'vw-workbench-archive', 'car2-patrol-109be2bb', 'oracle', 'podium-white-3q.capture.bin')
  if (existsSync(archived)) {
    const capture = decodeCapture(readFileSync(archived))
    const r = smoothnessChannel(capture, captureFields(capture))
    assert.equal(r.raw.pass, false, `the patrol's Tripo source is crumpled (fine ${r.raw.fine})`)
    ok(`smoothness: the archived patrol source fails (fine ${r.raw.fine}, bake ${r.baked.fine})`)
  } else console.log(`  skip smoothness on the archived patrol capture (no ${archived})`)
}

// ── Reflection-line straightness (#584) ──
{
  // A panel curving both ways (its reflection lines bend gently), then the same with 15-cm waves in its normals: the
  // waves wobble the lines and score worse; a crease and a shut-line gap do not.
  const W = 640, H = 240, N = W * H
  const panel = (amp) => {
    const normals = new Float32Array(N * 3), paint = new Uint8Array(N)
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const p = y * W + x
      if (x === 300 || x === 301) continue
      paint[p] = 1
      const wave = amp * Math.sin(2 * Math.PI * x / 34) * Math.cos(2 * Math.PI * y / 50)
      const up = (y - H / 2) / 260 + (x - W / 2) * (y - H / 2) / 400000 + (y > 170 ? 0.3 : 0) + wave
      const n = [(x - W / 2) / 1500, up, 1], l = Math.hypot(...n)
      normals.set(n.map((v) => v / l), p * 3)
    }
    return { normals, paint }
  }
  const clean = panel(0), wavy = panel(0.03)
  const a = reflectionStraightness(clean.normals, clean.paint, W, H, 1), b = reflectionStraightness(wavy.normals, wavy.paint, W, H, 1)
  assert.ok(a.wobbleDeg < 2, `straight bending lines read straight (${JSON.stringify(a)})`)
  assert.ok(b.wobbleDeg > 3 * a.wobbleDeg && b.wobbleDeg > 4, `wavy lines read wavy (${JSON.stringify(a)} vs ${JSON.stringify(b)})`)
  ok(`straightness: clean ${a.wobbleDeg} degrees, wavy ${b.wobbleDeg}`)
}

{
  // Tangent frames for a glTF (+Y up) normal map (#947): a quad in the XY plane facing +Z, glTF v growing downward
  // (image rows), so B must point to +Y (image-up) and T to +X; mirrored UVs flip B, not T.
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]), nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1])
  const idx = new Uint32Array([0, 1, 2, 0, 2, 3])
  const f = vertexTangentFrames(pos, nrm, new Float32Array([0, 1, 1, 1, 1, 0, 0, 0]), idx)
  assert.deepEqual([...f.subarray(0, 9)].map((x) => Math.round(x) + 0), [1, 0, 0, 0, 1, 0, 0, 0, 1])
  const m = vertexTangentFrames(pos, nrm, new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), idx)
  assert.deepEqual([...m.subarray(0, 9)].map((x) => Math.round(x) + 0), [1, 0, 0, 0, -1, 0, 0, 0, 1])
  // The affine fit recovers a scale, a turn and a shift exactly.
  const raw = new Float32Array(300), posed = new Float32Array(300)
  for (let i = 0; i < 100; i++) {
    const [x, y, z] = [Math.sin(i * 1.3), Math.cos(i * 0.7), Math.sin(i * 2.9 + 1)]
    raw.set([x, y, z], i * 3); posed.set([2 * z + 5, 3 * y - 1, -2 * x + 7], i * 3)
  }
  const fit = fitAffine(raw, posed, 1)
  assert.ok(fit.max < 1e-5, `affine fit max ${fit.max}`)
  ok('tangent frames are glTF +Y up; affine fit is exact on an affine pose')
}

assert.ok(Math.abs(linearDepth(depthAt(123), NEAR, FAR) - 123) < 1e-6)
{
  // zebraImage reconstructs finite rays under both infinite reversed-Z and legacy standard-Z projections.
  const cam = camera([0, 10, 40], [0, 10, 0], 0.5)
  const revVp = viewProjection(cam, W / H, NEAR, FAR)
  const stdVp = Array.from(revVp)
  // Replace infinite reversed-Z projection row 2 with legacy standard-Z (far/(near-far), far*near/(near-far)).
  const c2 = FAR / (NEAR - FAR), c3 = (FAR * NEAR) / (NEAR - FAR)
  for (let col = 0; col < 4; col++) {
    const viewZ = -revVp[col * 4 + 3]
    const isTrans = col === 3 ? 1 : 0
    stdVp[col * 4 + 2] = c2 * viewZ + c3 * isTrans
  }
  const normals = new Float32Array(N * 3), cover = new Uint8Array(N).fill(1)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = y * W + x
    const ny = (y / (H - 1)) * 0.8 - 0.4, nz = Math.sqrt(Math.max(0.01, 1 - ny * ny))
    normals[p * 3] = 0; normals[p * 3 + 1] = ny; normals[p * 3 + 2] = nz
  }
  const zRev = zebraImage(normals, cover, { width: W, height: H, ss: 1, vp: revVp, reversedZ: true })
  const zStd = zebraImage(normals, cover, { width: W, height: H, ss: 1, vp: stdVp })
  let brightRev = 0, darkRev = 0, same = 0
  for (let p = 0; p < N; p++) {
    if (zRev.data[p * 4] === 235) brightRev++; else if (zRev.data[p * 4] === 30) darkRev++
    if (zRev.data[p * 4] === zStd.data[p * 4]) same++
  }
  assert.ok(brightRev > N * 0.25 && darkRev > N * 0.25, `reversed-Z zebra stripes rendered (bright=${brightRev}, dark=${darkRev})`)
  assert.ok(same > N * 0.99, `reversed-Z and legacy standard-Z zebra images agree (${same}/${N})`)
  ok(`zebraImage finite ray reconstruction matches across reversed-Z and legacy standard-Z (${same}/${N})`)
}
console.log('oracle-diff: ok')
