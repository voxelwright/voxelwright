// CPU only. WS1 slice S4 (#2646): where the brick surface cache holds a wall's cell, the shade reads the wall's fitted normal
// and its worn edges from the cell's second word and asks the tree for neither. This runs the bake's own WGSL, turned into
// JavaScript, over made-up walls and holds what the shade reads back against what the sixteen ring probes and the bevel's
// probes answer there. Then it reads the shader as built: who may take the short way, that `CACHE_WALL_NORMAL = false` is the
// probes again (what scripts/frame-ledger.mjs times it against), and that naga accepts it by day and by night.
// The probes' answers are a copy in JavaScript, so the shader's own lines are compared with what was copied.
// What it can't see is the picture, nor how soon a blast's bake lands: test/brick-surface.mjs and the frames show those.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BRICK_BAKE_WGSL, createBrickSurface } from '../page/brick-surface.ts'
import { BRICK_FIT_BAKE_WGSL, BRICK_FIT_REACH, BRICK_FIT_WGSL, BRICK_SURF_CODEC_WGSL, BRICK_SURF_PRESETS, BRICK_SURF_TUNE } from '../page/brick-surface-wgsl.ts'
import { RING_OFF_LIST } from '../page/march-shade/common.ts'
import { EDITS, LIT_LETTERS, PANE_LIGHT, THROUGH, TRIES } from '../page/march/config.ts'
import { AUTOTILE, LANDMARK_LIGHT, LEAF_NIGHT, NIGHT_WALL, PAINT } from '../page/march/materials.ts'
import { AIR, FOG, GLASS, GLOBALS, NOISE, SCREEN, lightWgsl, sunlitText } from '../page/march/wgsl-lib.ts'
import { shadeCode } from '../page/march-shade.ts'
import { SUN_AROUND, SUN_SIDE, SUN_TILE } from '../page/sun.ts'
import { WATER_CAUSTICS_WGSL, waterCausticsBinding } from '../page/water.ts'

/** What the cached normal may be off by, in degrees: seven bits a side leave half a step in 63. */
const MOST_DEGREES = 0.5

const shade = ({ surveyedWalls = true, bricks = false, f16 = false, probe = false } = {}) => shadeCode(
  { stride: 512, options: { grid: [8, 4, 8], fine: 0, bricks, fineSun: false, surveyedWalls } },
  {
    GLOBALS, SCREEN, LIGHT: lightWgsl(f16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG,
    sunlitText, PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, SUN_AROUND, SUN_SIDE, SUN_TILE,
    WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
  }, f16, probe, true)
const plain = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ')
const count = (source, text) => source.split(text).length - 1
const body = (wgsl, name) => {
  const start = wgsl.indexOf(`fn ${name}(`)
  assert.ok(start >= 0, name)
  let depth = 0, i = wgsl.indexOf('{', start)
  do { depth += wgsl[i] === '{' ? 1 : wgsl[i] === '}' ? -1 : 0; i++ } while (depth)
  return wgsl.slice(start, i)
}

// ── The bake's and the reader's WGSL, run here ──
/** Turns the scalar WGSL those functions are written in into JavaScript. */
const toJs = (wgsl) => wgsl.replace(/\/\/[^\n]*/g, '')
  .replace(/const (\w+) = array<\w+, 8>\(([^;]+)\);/g, (_, name, list) => `const ${name} = [${list}];`)
  .replace(/fn (\w+)\(([^)]*)\) -> \w+ \{/g, (_, name, args) => `function ${name}(${args.replace(/: \w+/g, '')}) {`)
  .replace(/\bvar (\w+)/g, 'let $1')
  .replace(/\b(0x[\da-f]+?|\d+)u\b/g, '$1')
  .replace(/(?<!=)==(?!=)/g, '===')
const run = (fitSolid, tileSolid) => new Function('fitSolid', 'tileSolid', `
  const select = (no, yes, when) => when ? yes : no, vec2f = (x, y) => ({ x, y }), vec2i = vec2f, u32 = (x) => Math.trunc(Number(x)) >>> 0, i32 = (x) => Math.trunc(x)
  const f32 = Number, { min, max, abs, floor, sqrt } = Math
  ${toJs(BRICK_SURF_CODEC_WGSL.slice(BRICK_SURF_CODEC_WGSL.indexOf('fn isArchStuff')))}
  ${toJs(BRICK_FIT_WGSL)}
  ${toJs(BRICK_FIT_BAKE_WGSL)}
  return { brickFitPack, brickFitHeld, brickFitPlan, brickFitEdge, brickFitBake, isArchKind, RING_OFF, RING_DIR }`)(fitSolid, tileSolid)
const idle = run(() => false, () => false)

// ── The probes the shade makes without the cache (compared with the shader's own text below) ──
const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
const probeRing = (solid, x, y, z) => {
  let ox = 0, oz = 0
  for (const [i, [dx, dz]] of RING_OFF_LIST.entries()) {
    const delta = Number(solid(x - dx, y, z - dz)) - Number(solid(x + dx, y, z + dz))
    ox = Math.fround(ox + Math.fround(idle.RING_DIR[i].x) * delta)
    oz = Math.fround(oz + Math.fround(idle.RING_DIR[i].y) * delta)
  }
  return [ox, oz]
}
const probeEdge = (solid, c, n, side) => {
  const beside = c.map((v, i) => v + side[i])
  return !solid(...beside) && !solid(...beside.map((v, i) => v + n[i]))
}
/** The normal in plan a fit gives a face, or null where it leaves the face alone. */
const fitted = ([x, z], n, least) => Math.hypot(x, z) > least && x * n[0] + z * n[2] > 0 ? [x, z] : null
const degrees = ([ax, az], [bx, bz]) => Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz)) * 180 / Math.PI

// ── Walls ──
/** A wall 3 cells thick or more whose outside face runs at `angle` to the grid, as the world stores it: a stair of cells. */
const slab = (angle, thick = 6) => {
  const s = Math.sin(angle * Math.PI / 180), k = Math.cos(angle * Math.PI / 180)
  return (x, _y, z) => { const d = (x - 31.5) * s + (z - 31.5) * k; return d <= 0 && d > -thick }
}
const flat = (x, _y, z) => z <= 30 && z > 24
const WALLS = {
  'flat wall': flat,
  'wall 10° off the grid': slab(10),
  'wall 20° off the grid': slab(20),
  'wall 36° off the grid': slab(36),
  'wall 45° off the grid': slab(45),
  'inside corner': (x, y, z) => flat(x, y, z) || (x <= 26 && x > 20),
  'outside corner': (x, _y, z) => z <= 30 && x <= 34,
  'window reveal': (x, y, z) => flat(x, y, z) && !(x >= 28 && x < 38 && y >= 20 && y < 34 && z > 27),
  'cornice overhang': (x, y, z) => flat(x, y, z) || (y >= 40 && y < 43 && z > 24 && z <= 33),
  'pier one cell wide': (x, _y, z) => x === 31 && z >= 24 && z <= 31,
}
/** Every open face of a wall's cells well inside one sector, by the cache and by the probes. */
const compare = (solid) => {
  const wgsl = run(solid, solid), said = { faces: 0, fits: 0, most: 0, sum: 0, kinds: 0, edges: 0, wrong: 0, open: 0, bent: 0, bentOver: 0 }
  for (let y = 16; y < 48; y++) for (let z = 14; z < 50; z++) for (let x = 14; x < 50; x++) {
    if (!solid(x, y, z) || FACES.every((f) => solid(x + f[0], y + f[1], z + f[2]))) continue
    const fit = wgsl.brickFitBake(x, y, z, x, y, z, x, y, z, true) >>> 0
    assert.ok(wgsl.brickFitHeld(fit), 'a cell inside its sector is baked')
    const plan = wgsl.brickFitPlan(fit), ring = probeRing(solid, x, y, z)
    for (const [f, n] of FACES.entries()) {
      if (solid(x + n[0], y + n[1], z + n[2])) continue
      if (n[1] === 0) {
        said.faces++
        const cached = fitted([plan.x, plan.y], n, 3.3), probed = fitted(ring, n, 3.3)
        if ((cached === null) !== (probed === null)) said.kinds++
        else if (cached) {
          const off = degrees(cached, probed), bent = degrees(bentNormal(solid, x, y, z), probed)
          said.fits++; said.sum += off; said.most = Math.max(said.most, off)
          said.bent = Math.max(said.bent, bent); if (bent > 6) said.bentOver++
        }
      }
      for (const [s, side] of FACES.entries()) {
        if (s >> 1 === f >> 1) continue
        const want = probeEdge(solid, [x, y, z], n, side)
        said.edges++; if (want) said.open++
        if (wgsl.brickFitEdge(fit, f, s) !== want) said.wrong++
      }
    }
  }
  return said
}
/** The cache's first word's normal in plan (cs_bake_bricks): the way out of the 3x3x3 cells round a cell. */
const bentNormal = (solid, x, y, z) => {
  let bx = 0, bz = 0
  for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
    const near = Math.abs(dx) + Math.abs(dy) + Math.abs(dz)
    if (near === 0 || solid(x + dx, y + dy, z + dz)) continue
    const w = near === 1 ? 1 : near === 2 ? 0.5 : 0.25
    bx += dx * w; bz += dz * w
  }
  return [bx, bz]
}

test('on every wall the cached normal is the ring fit to half a degree, and every edge is the same', () => {
  const rows = []
  for (const [name, solid] of Object.entries(WALLS)) {
    const got = compare(solid)
    assert.ok(got.faces > 100 && got.edges > 100, `${name}: ${got.faces} faces looked at`)
    assert.equal(got.kinds, 0, `${name}: a face is fitted by both or by neither`)
    assert.ok(got.most <= MOST_DEGREES, `${name}: ${got.most.toFixed(3)}° off`)
    assert.equal(got.wrong, 0, `${name}: edges`)
    rows.push({ wall: name, 'upright faces': got.faces, fitted: got.fits, 'max °': +got.most.toFixed(3), 'mean °': +(got.sum / Math.max(got.fits, 1)).toFixed(3),
      edges: got.edges, 'open edges': got.open, 'edges wrong': got.wrong, '3x3x3 normal max °': +got.bent.toFixed(1), '3x3x3 over 6°': got.bentOver })
  }
  console.table(rows)
  for (const row of rows.filter((r) => r.wall !== 'pier one cell wide')) assert.ok(row.fitted > 100, `${row.wall}: the ring fits something`)
  assert.ok(rows.filter((r) => r['open edges'] > 0).length >= 6, 'there are open edges to be right about')
  // Why there is a second word: the normal the cache already had is nowhere near a wall off the grid.
  assert.ok(rows.some((r) => r['3x3x3 normal max °'] > 10))
})

test('and so for every ring there can be, not only the ones those walls make', () => {
  let most = 0, sum = 0, fits = 0, nearest = Infinity
  for (let code = 0; code < 3 ** 8; code++) {
    let x = 0, z = 0
    for (let i = 0, c = code; i < 8; i++, c = Math.trunc(c / 3)) { x += idle.RING_DIR[i].x * (c % 3 - 1); z += idle.RING_DIR[i].y * (c % 3 - 1) }
    const length = Math.hypot(x, z), word = idle.brickFitPack(x, z, true, 1, 0) >>> 0, plan = idle.brickFitPlan(word)
    nearest = Math.min(nearest, Math.abs(length - 3.3))
    assert.ok(idle.brickFitHeld(word))
    assert.equal(Math.hypot(plan.x, plan.y) > 3.3, length > 3.3)
    if (length <= 3.3) { assert.deepEqual([plan.x, plan.y], [0, 0]); continue }
    const off = degrees([plan.x, plan.y], [x, z])
    fits++; sum += off; most = Math.max(most, off)
  }
  console.log(`cache-wall-normal: ${fits} rings that fit a wall, max ${most.toFixed(3)}°, mean ${(sum / fits).toFixed(3)}°; none within ${nearest.toFixed(4)} of the 3.3 that decides it`)
  assert.ok(most <= MOST_DEGREES, `${most}°`)
  assert.ok(nearest > 1e-4, 'no ring is so near the limit that rounding decides')
})

test('a cell whose neighbours may be in another sector is not baked, and is asked of the tree', () => {
  const wgsl = run(flat, flat)
  const held = (sx, sy, sz, wall = true) => wgsl.brickFitBake(31, 30, 30, 31, 30, 30, sx, sy, sz, wall) >>> 0
  assert.equal(BRICK_FIT_REACH, Math.max(...RING_OFF_LIST.flat().map(Math.abs)), 'the ring reaches as far as the bake allows for')
  for (const at of [0, 63]) for (const cell of [[at, 30, 30], [30, at, 30], [30, 30, at]]) assert.equal(held(...cell), 0, `${cell}`)
  for (let at = 1; at < 63; at++) {
    const inside = at >= BRICK_FIT_REACH && at <= 63 - BRICK_FIT_REACH
    for (const cell of [[at, 30, 30], [30, 30, at]]) {
      assert.notEqual(held(...cell), 0)
      assert.equal(wgsl.brickFitHeld(held(...cell)), inside, `ring at ${cell}`)
    }
    assert.ok(wgsl.brickFitHeld(held(30, at, 30)), 'the ring is level: only the ground axes count')
  }
  // The edges are still right where only the ring is left out, and for stuff no ring is fitted to.
  for (const fit of [held(2, 30, 30), held(30, 30, 30, false)]) {
    assert.equal(wgsl.brickFitHeld(fit), false)
    for (const [s, side] of FACES.entries()) if (s < 4) assert.equal(wgsl.brickFitEdge(fit, 4, s), probeEdge(flat, [31, 30, 30], FACES[4], side))
  }
  assert.equal(wgsl.brickFitHeld(0), false)
})

test("only rock's normal is ever turned past a corner before its bevel, so only rock keeps those probes", () => {
  /** The largest part beside its face a normal has once blended with a bent one (surfaceOf blends where their dot is over 0.35). */
  const beside = (w) => {
    let most = 0
    for (let c = 0.35; c <= 1; c += 0.001) { const s = Math.sqrt(1 - c * c); most = Math.max(most, w * s / Math.hypot(1 - w + w * c, w * s)) }
    return most
  }
  assert.ok(beside(BRICK_SURF_TUNE.smoothNormalBlend) < 0.5)
  assert.ok(beside(BRICK_SURF_TUNE.rockNormalBlend) > 0.5)
})

// ── The shader as built ──
const raw = shade(), built = plain(raw), lit = body(built, 'litPrimary'), surf = body(built, 'surfaceOf'), bevel = body(built, 'microBevelNormal')
const LOOKUP = 'if (USE_BRICK_SURFACE && CACHE_WALL_NORMAL && brickCfg != 0u && hit.level == 0u && (g.flags & 32u) == 0u && archEligible) { brickAt = brickVoxelAt(hit.cell, brickCfg); if (faced && !slope) { brickFit = brickFitAt(brickAt, brickCfg); } }'
const PROBES = 'let c = hit.cell - lvCells; var inward = 0u; var outside = 0u;'
  + ' for (var i = 0u; i < 8u; i++) { inward |= u32(solidNear(c - vec3i(RING_OFF[i].x, 0, RING_OFF[i].y), hit.level)) << i; }'
  + ' for (var i = 0u; i < 8u; i++) { outside |= u32(solidNear(c + vec3i(RING_OFF[i].x, 0, RING_OFF[i].y), hit.level)) << i; }'
  + ' for (var i = 0u; i < 8u; i++) { let delta = i32((inward >> i) & 1u) - i32((outside >> i) & 1u); outward += RING_DIR[i] * f32(delta); }'
/** What the shader must say for the short way to be taken where it is right, and nowhere else. */
const RULES = {
  'the ring is read or probed, never both': (s) => s.lit.includes(`var outward = vec2f(0.0); if (USE_BRICK_SURFACE && CACHE_WALL_NORMAL && brickFitHeld(brickFit)) { outward = brickFitPlan(brickFit); } else { ${PROBES} } if (length(outward) > 3.3 && dot(outward,n.xz) > 0.0) {`),
  'the cache is asked once, for near walls only': (s) => s.lit.includes(LOOKUP) && count(s.lit, 'brickVoxelAt(') === 1 && count(s.lit, 'brickFitAt(') === 1 && count(s.lit, 'brickFit = ') === 2,
  'ground, kerbs and refined roads are not walls': (s) => s.lit.includes('let archEligible = isArchKind(paintKind) && !tread && !kerbFace && !refinedRoad(v0Center.w, roadMeta);'),
  'it is off with the cache': (s) => s.lit.includes('var brickCfg = 0u; if (USE_BRICK_SURFACE && !FAST_SHADE) { brickCfg = brickSurfaceConfig(); }'),
  'a bevel is read or probed, never both': (s) => s.bevel.includes('let cached = USE_BRICK_SURFACE && CACHE_WALL_NORMAL && fit != 0u;')
    && ['U', 'V'].every((a) => s.bevel.includes(`if (cached) { open = brickFitEdge(fit, nFace, ${a.toLowerCase()}Face); } else { open = !solidNear(cellLocal + dir${a}, level) && !solidNear(cellLocal + dir${a} + nInt, level); } if (open) {`))
    && count(s.bevel, 'solidNear(') === 4,
  'rock bevels by its probes': (s) => s.surf.includes('brickSurfOn, select(geo.brickFit, 0u, stuff == 2u));'),
  'the weathering comes from the same place': (s) => s.surf.includes('if (CACHE_WALL_NORMAL) { brickPacked = brickPackedAt(geo.brickAt); } else { brickPacked = sampleBrickPacked(hit.cell, geo.brickCfg); }'),
  // (#2580: these drew upright stripes on flat rooms.)
  'flat walls and quarter cells still take no crevice AO or bent light': (s) => s.lit.includes('let flatWall = onWall || (hit.kind & 64u) != 0u;')
    && count(s.lit, 'brickPacked.x != 0u && !bwSmooth && !flatWall') === 2 && s.lit.includes('if (USE_BRICK_SURFACE && !flatWall && brickPacked.x != 0u'),
}
const whole = { lit, surf, bevel }

test('the shader takes the short way where it should', () => {
  for (const [name, holds] of Object.entries(RULES)) assert.ok(holds(whole), name)
})

test('and a guard taken out is caught', () => {
  const breaks = [
    ['lit', 'USE_BRICK_SURFACE && CACHE_WALL_NORMAL && brickFitHeld(brickFit)', 'CACHE_WALL_NORMAL && brickFitHeld(brickFit)'],
    ['lit', 'USE_BRICK_SURFACE && CACHE_WALL_NORMAL && brickCfg', 'CACHE_WALL_NORMAL && brickCfg'],
    ['lit', 'brickFitHeld(brickFit)', 'brickFit != 0u'],
    ['lit', 'outward = brickFitPlan(brickFit);', ''],
    ['lit', 'brickCfg != 0u && hit.level == 0u', 'brickCfg != 0u'],
    ['lit', '&& archEligible)', ')'],
    ['lit', '!tread && !kerbFace && !refined', '!refined'],
    ['lit', 'faced && !slope) { brickFit', 'faced) { brickFit'],
    ['bevel', 'USE_BRICK_SURFACE && CACHE_WALL_NORMAL && fit', 'CACHE_WALL_NORMAL && fit'],
    ['bevel', 'brickFitEdge(fit, nFace, vFace)', 'brickFitEdge(fit, nFace, uFace)'],
    ['surf', 'select(geo.brickFit, 0u, stuff == 2u)', 'geo.brickFit'],
    ['lit', 'let flatWall = onWall ||', 'let flatWall ='],
  ]
  for (const [part, from, to] of breaks) {
    assert.equal(count(whole[part], from), 1, from)
    const broken = { ...whole, [part]: whole[part].replace(from, to) }
    assert.ok(Object.values(RULES).some((holds) => !holds(broken)), `${part}: ${from}`)
  }
})

test('what is never in the cache: ground, paving, water, glass and leaves', () => {
  const inCache = Array.from({ length: 16 }, (_, stuff) => stuff).filter((stuff) => idle.isArchKind(stuff))
  assert.deepEqual(inCache, [2, 7, 8, 9, 10, 12, 14])
  assert.equal(idle.isArchKind(0x0607), false, 'surveyed paving is concrete')
  // A step's fit of 26 cells comes before the lookup and is as it was: a step it fits is a slope, which is not looked up.
  const step = lit.indexOf('grad += vec3f(AROUND13[i])')
  assert.ok(step > 0 && step < lit.indexOf(LOOKUP))
})

test("the bevel's faces are the cache's", () => {
  // The four lines that number them, run for every face and side.
  const line = (name) => new RegExp(`let ${name} = ([^;]+);`).exec(bevel)[1]
  const js = (text) => text.replace(/\b(\d+)u\b/g, '$1').replace(/==/g, '===').replace('dot(n, vec3f(1.0) - vec3f(uAxis + vAxis))', 'own').replace(/abs\(n\.(\w)\)/g, 'Math.abs(n.$1)')
  const number = new Function('n', 'own', 'fu', 'fv', `const select = (no, yes, when) => when ? yes : no
    const nAxis = ${js(line('nAxis'))}, nFace = ${js(line('nFace'))}, uFace = ${js(line('uFace'))}, vFace = ${js(line('vFace'))}
    return [nFace, uFace, vFace]`)
  assert.match(bevel, /var uAxis = vec3i\(1, 0, 0\); var vAxis = vec3i\(0, 0, 1\); if \(abs\(n\.x\) > 0\.5\) \{ uAxis = vec3i\(0, 1, 0\); vAxis = vec3i\(0, 0, 1\); \} else if \(abs\(n\.z\) > 0\.5\) \{ uAxis = vec3i\(1, 0, 0\); vAxis = vec3i\(0, 1, 0\); \}/)
  const AXES = { 0: [1, 2], 1: [0, 2], 2: [0, 1] }
  for (const [f, n] of FACES.entries()) for (const fu of [0, 1]) for (const fv of [0, 1]) {
    const [u, v] = AXES[f >> 1]
    assert.deepEqual(number({ x: n[0], y: n[1], z: n[2] }, n[f >> 1], fu, fv), [f, 2 * u + (fu ? 0 : 1), 2 * v + (fv ? 0 : 1)])
  }
})

test('the switch is one const line the frame ledger can turn off, and nothing new is bound or keyed', () => {
  const ledger = readFileSync(new URL('../../scripts/frame-ledger.mjs', import.meta.url), 'utf8')
  const partLine = /const constsOf = .+/.exec(ledger)[0], swapLine = /const swap = \(w\) => .+/.exec(ledger)[0]
  const consts = new Function('CUTS', `${partLine}; return constsOf`)({})('wgsl:CACHE_WALL_NORMAL=false'), met = new Set()
  const out = new Function('consts', 'met', `${swapLine}; return swap`)(consts, met)(raw)
  assert.deepEqual([...met], ['CACHE_WALL_NORMAL'])
  assert.equal(count(raw, 'const CACHE_WALL_NORMAL: bool = true;'), 1)
  assert.equal(out, raw.replace('const CACHE_WALL_NORMAL: bool = true;', 'const CACHE_WALL_NORMAL: bool = false;'))
  assert.doesNotMatch(raw, /override (CACHE_WALL_NORMAL|\w*[Ff]it\w*)/)
  assert.equal(count(raw, 'var<storage, read> brickSurf: array<u32>;'), 1)
  for (const name of ['brickVoxelAt', 'brickPackedAt', 'brickFitAt', 'brickFitHeld', 'brickFitPlan', 'brickFitDiag', 'brickFitEdge', 'microBevelNormal']) assert.equal(body(built, name).match(/\breturn\b/g).length, 1, `${name} is single-exit`)
})

test('the reader looks where the bake writes, and an edit bakes again as far as the ring reaches', async () => {
  const bake = plain(BRICK_BAKE_WGSL)
  assert.ok(bake.includes('let outAddr = poolOff + (slot - 1u) * 64u + vIdx; let fitAddr = outAddr + poolCap * 64u; if (!exposed) { atomicStore(&brickSurf[outAddr], 0u); atomicStore(&brickSurf[fitAddr], 0u); return; }'), 'a cell with no surface keeps no fit of the brick before')
  assert.ok(built.includes('fit = brickSurf[at.x + (((cfg >> 10u) & 0x3ffu) << 14u)];'))
  for (const { poolCap } of Object.values(BRICK_SURF_PRESETS)) assert.equal(((poolCap >> 8) & 0x3ff) << 14, poolCap * 64)

  // The pass itself on a device that only counts.
  const flags = new Proxy({}, { get: () => 1 })
  for (const name of ['GPUBufferUsage', 'GPUShaderStage', 'GPUMapMode']) globalThis[name] ??= flags
  const thing = () => new Proxy({}, { get: (_, key) => key === 'then' ? undefined : key === 'getCompilationInfo' ? async () => ({ messages: [] }) : () => {} })
  const device = new Proxy({}, { get: (_, key) => key === 'queue' ? thing() : key === 'then' ? undefined : key === 'lost' ? new Promise(() => {}) : String(key).endsWith('Async') ? async () => thing() : thing })
  for (const [preset, { gridX, gridY, gridZ, poolCap }] of Object.entries(BRICK_SURF_PRESETS)) {
    const pass = await createBrickSurface(device, { preset, enabled: true })
    assert.equal(pass.stats().vramBytes, 4 * (16 + gridX * gridY * gridZ + poolCap + 2 * poolCap * 64), `${preset} has a second word a voxel`)
    console.log(`cache-wall-normal: ${preset} ${(pass.stats().vramBytes / 2 ** 20).toFixed(1)} MiB, ${(poolCap * 256 / 2 ** 20).toFixed(1)} of them the fits`)
    // One cell cut out: cells 27 to 37 along the ground are four bricks each way, and 32 to 34 up and down are one.
    pass.notifySectorReady(0, 0, 0, [32, 33, 32, 33, 34, 33])
    assert.equal(pass.stats().pendingDirtyBricks, 4 * 4)
    pass.destroy()
  }
})

test('naga accepts the shade both ways, every class, by day and by night, f32 and f16, and the bake', () => {
  const naga = [process.env.NAGA, join(homedir(), '.cargo/bin/naga')].find((p) => p && existsSync(p)) ?? 'naga'
  assert.equal(spawnSync(naga, ['--version']).status, 0, 'expected naga at $NAGA, ~/.cargo/bin/naga, or on PATH')
  const day = ['USE_GTAO', 'USE_GI', 'SPLIT_REFL', 'USE_VOL_CLOUDS', 'USE_GROUND_TRAILS', 'USE_FOLIAGE_SHADE']
  const times = { day, night: [...day, 'NIGHT', 'USE_CLUSTER_LIGHTS', 'USE_CLUSTER_GOBO', 'USE_RESTIR', 'LOCAL_OCCLUDE'] }
  const dir = mkdtempSync(join(tmpdir(), 'cache-wall-normal-'))
  const accept = (name, wgsl, ...out) => {
    const file = join(dir, `${name}.wgsl`)
    writeFileSync(file, wgsl)
    const got = spawnSync(naga, [file, ...out.map((o) => join(dir, o))], { encoding: 'utf8' })
    assert.equal(got.status, 0, `${name}:\n${got.stderr || got.stdout}`)
  }
  try {
    accept('bake', BRICK_BAKE_WGSL, 'bake.spv')
    for (const f16 of [false, true]) {
      const module = shade({ f16 })
      for (const cached of [true, false]) for (const [time, on] of Object.entries(times)) for (const bricks of [true, false]) for (const cls of bricks ? [0, 1, 2, 3, 4, 5] : [0]) {
        // The overrides become consts, as a pipeline's constants make them, so naga writes the code each would run.
        const set = { CLASS: `${cls}u`, USE_BRICK_SURFACE: String(bricks), ...Object.fromEntries(on.map((name) => [name, 'true'])) }
        for (const name of Object.keys(set)) assert.equal(count(module, `override ${name}: `), 1, name)
        accept(`${f16}-${cached}-${time}-${bricks}-${cls}`, module
          .replace(/override (\w+): (\w+) = ([^;]+);/g, (_, name, type, value) => `const ${name}: ${type} = ${set[name] ?? value};`)
          .replace('const CACHE_WALL_NORMAL: bool = true;', `const CACHE_WALL_NORMAL: bool = ${cached};`), 'out.spv')
      }
    }
    for (const kind of [{ surveyedWalls: false }, { bricks: true }, { probe: true }]) accept(Object.keys(kind)[0], shade(kind))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
