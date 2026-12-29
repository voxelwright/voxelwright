#!/usr/bin/env node
// Far outer wall planes for levels 1..5 (#2580, page/wall-surface.ts + core/src/bay/wall_planes.rs).
//
//   node engine/test/far-wall-surface.mjs
//
// Builds a rotated facade (~30 deg, plus 15 deg and 45 deg) with recessed/flush glass windows,
// horizontal floor bands, a projecting balcony (>1 cell proud), and a 90 deg corner at level 2
// (40 cm cells) and level 1 (20 cm cells), viewed from 150 m away. Runs the shipped `FAR_WALL_SURFACE`
// WGSL on Chrome SwiftShader WebGPU and verifies:
//   - Before (`farWallHit` bypassed): raw voxel hits fail with sawtooth window edges, stepped faces,
//     and off-plane depth.
//   - After (`farWallHit`): window vertical edges are straight upright lines, floor bands are straight
//     level lines, wall hits lie on the exact plane with one normal, projecting balconies keep their
//     own cells, and corners stay clean.
//   - The heads of flat roofs' walls and a machine on one (#2840): from above and from the street every look meets what the
//     thin boxes they were meant as have there, to a pixel.
//   - Rust/TS constant parity and 40 m refresh cadence / separate-frame scheduling.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { CHROME, launchChrome, serve } from './kit.mjs'
import { servePagedSectors } from './lib/paged-sectors.mjs'
import { fineCellWgsl } from '../page/march-trace/common.ts'
import {
  FAR_WALL_AT, FAR_WALL_BIN, FAR_WALL_PLANE, FAR_WALL_SIDE, FAR_WALL_SLOTS, FAR_WALL_SURFACE, FAR_WALL_WORDS,
  WALL_PACK_WGSL, farWallFieldUpdater,
} from '../page/wall-surface.ts'
import { createSurveyScheduler } from '../page/survey-scheduler.ts'
import { ROAD_WORDS } from '../page/road-surface.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// 1. Rust <-> TS constant parity
const rust = readFileSync(new URL('../core/src/bay/wall_planes.rs', import.meta.url), 'utf8')
const rustConst = (name) => Number(new RegExp(`const ${name}: \\w+ = (\\d+);`).exec(rust)?.[1])
for (const [name, ours] of [
  ['FAR_BIN', FAR_WALL_BIN],
  ['FAR_SIDE', FAR_WALL_SIDE],
  ['FAR_PLANE', FAR_WALL_PLANE],
  ['FAR_SLOTS', FAR_WALL_SLOTS],
  ['FAR_CAPACITY', FAR_WALL_WORDS],
]) {
  check(rustConst(name) === ours, `${name} is ${ours} in Rust and wall-surface.ts`)
}

// 2. Rotated facade with windows, floor bands, and a projecting balcony at L2 (40 cm) and L1 (20 cm), viewed from 150 m.
const PLASTER = 9, CONCRETE = 7, GLASS = 11, ROOM = PLASTER | (99 << 8)
const NX = 96, NY = 80, NZ = 96
const RAYS = 160

/**
 * Builds a level-L grid (cell size `s = 1 << level` dm) holding a tower wall rotated by `degrees`,
 * with 3 vertical window columns (GLASS), horizontal floor bands (CONCRETE), and a projecting balcony
 * (`+1.8 * s` proud of the wall plane).
 */
function makeFacadeScene(degrees, level) {
  const s = 1 << level // 10 cm cells per level-L voxel (2 for L1, 4 for L2)
  const scale = 1 / s
  const a = (degrees * Math.PI) / 180
  const n = [Math.sin(a), Math.cos(a)]
  const tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7] // dm
  const halfLen = 28 * s // dm
  const baseY = 0
  const topY = (NY - 6) * s
  const cells = new Uint32Array(NX * NY * NZ)

  // Window bays in u (dm): three columns spanning y in [12*s, 58*s], interrupted by horizontal floor bands.
  const inWindowU = (u) => [-14 * s, 0, 14 * s].some((c) => Math.abs(u - c) < 4.0 * s)
  const inFloorBandY = (y) => (y % (14 * s)) < 2.5 * s
  const inBalcony = (u, y, out) =>
    Math.abs(u + 14 * s) < 5.0 * s && y >= 28 * s && y < 32 * s && out > 0 && out <= 2.2 * s

  for (let iy = 0; iy < NY; iy++) {
    const y = (iy + 0.5) * s
    if (y < baseY || y > topY) continue
    for (let iz = 0; iz < NZ; iz++) {
      const z = (iz + 0.5) * s
      for (let ix = 0; ix < NX; ix++) {
        const x = (ix + 0.5) * s
        const dx = x - mid[0], dz = z - mid[1]
        const out = dx * n[0] + dz * n[1]
        const u = dx * tang[0] + dz * tang[1]
        if (inBalcony(u, y, out)) {
          cells[ix + NX * (iz + NZ * iy)] = CONCRETE
          continue
        }
        // Solid building volume from out = 0 inward to -10 * s, with a 1-cell-thick outer wall
        // (`out >= -1.0 * s`, matching houses/common.rs) and a distinct coloured room (`ROOM`) behind it.
        if (out > 0 || out < -10 * s || Math.abs(u) > halfLen) continue
        let kind = out >= -1.0 * s ? PLASTER : ROOM
        if (inFloorBandY(y) && out >= -1.0 * s) {
          kind = CONCRETE
        } else if (out >= -1.5 * s && y >= 12 * s && y <= 58 * s && inWindowU(u)) {
          kind = GLASS
        }
        cells[ix + NX * (iz + NZ * iy)] = kind
      }
    }
  }

  // Far field header + single plane referenced from every bin in range.
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE
  const firstPlane = 4 + bins + 1
  const binCode = (4 + bins) * FAR_WALL_SLOTS + 1
  const planeData = [mid[0], mid[1], halfLen, n[0], n[1], baseY, topY, 0.0]

  // Real perspective camera 150 m (1500 dm) away, elevated 65 m (looking down ~23 deg) and ~30 deg oblique,
  // matching aerial/mid-city SF views where rotated facades show sawtooth window edges and zigzag floor bands.
  const distDm = 1500
  const eye = [mid[0] + n[0] * 1200 + tang[0] * 650, topY * 0.48 + 650, mid[1] + n[1] * 1200 + tang[1] * 650]
  const aim = [mid[0], topY * 0.48, mid[1]]
  const fwd = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
  const fwdLen = Math.hypot(...fwd)
  const forward = fwd.map((v) => v / fwdLen)
  const rawRight = [-forward[2], 0, forward[0]]
  const rLen = Math.hypot(...rawRight)
  const camRight = rawRight.map((v) => v / rLen)
  const camUp = [
    camRight[1] * forward[2] - camRight[2] * forward[1],
    camRight[2] * forward[0] - camRight[0] * forward[2],
    camRight[0] * forward[1] - camRight[1] * forward[0],
  ]
  const spanU = halfLen * 1.15
  const spanY = topY * 0.55
  return { degrees, level, s, scale, n, tang, mid, halfLen, baseY, topY, cells, bins, firstPlane, binCode, planeData, eye, aim, camRight, camUp, spanU, spanY }
}

const shader = /* wgsl */ `
const ROAD_UNIT = 1.0;
struct Level { boxMin: vec3f, scale: f32, boxSize: vec3f, pad0: f32, cells: vec3i, pad1: i32 }
struct G { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, level: array<Level, 6>, pixel: f32 }
@group(0) @binding(0) var<uniform> g: G;
@group(0) @binding(1) var<storage, read> roadField: array<f32>;
@group(0) @binding(2) var<storage, read> cells: array<u32>;
@group(0) @binding(3) var<storage, read_write> outs: array<vec4f>;
struct View { aim: vec4f, right: vec4f, up: vec4f, params: vec4f }
@group(0) @binding(4) var<uniform> view: View;
// Where each look goes on from, and the side it goes into the next cell by.
@group(0) @binding(5) var<storage, read_write> legs: array<vec2f>;
fn kindExactAt(c: vec3i, L: u32) -> u32 {
  if (any(c < vec3i(0)) || any(c >= vec3i(${NX}, ${NY}, ${NZ}))) { return 0u; }
  return cells[u32(c.x + ${NX} * (c.z + ${NZ} * c.y))];
}
fn unpackFace(i: u32) -> vec3f {
  if (i == 1u) { return vec3f(1, 0, 0); } if (i == 2u) { return vec3f(-1, 0, 0); }
  if (i == 3u) { return vec3f(0, 1, 0); } if (i == 4u) { return vec3f(0, -1, 0); }
  if (i == 5u) { return vec3f(0, 0, 1); } return vec3f(0, 0, -1);
}
${WALL_PACK_WGSL}
${FAR_WALL_SURFACE}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= vec2u(${RAYS}))) { return; }
  let L = u32(view.params.x);
  let at = (vec2f(id.xy) + 0.5) / ${RAYS}.0 * 2.0 - 1.0;
  let aimPt = view.aim.xyz + view.right.xyz * (at.x * view.params.y) + view.up.xyz * (at.y * view.params.z);
  let rd = normalize(aimPt - g.eye);
  let outIdx = (id.x + id.y * ${RAYS}u) * 3u;
  // As the marcher does (page/march-trace/vis.ts): on from where the wall is no more. (A pass for each time, as the software
  // renderer takes minutes over one loop round both of these.)
  let went = legs[outIdx / 3u];
  let first = view.params.w == 0.0;
  if (!first && went.x <= 0.0) { return; }
  let met = lookFrom(rd, select(went.x, 0.0, first), L, select(u32(went.y), 0u, first));
  let fw = farWallHit(rd, met.t, met.cell, L, met.kind, met.face);
  // (From the far side of the cell at least, and into the next by the side it is left by.)
  let lv = g.level[L];
  let out = ((vec3f(met.cell) + max(sign(rd), vec3f(0.0))) / lv.scale + lv.boxMin - g.eye) / rd;
  let left = min(out.x, min(out.y, out.z));
  let side = select(select(select(5u, 6u, rd.z > 0.0), select(3u, 4u, rd.y > 0.0), out.y == left), select(1u, 2u, rd.x > 0.0), out.x == left);
  legs[outIdx / 3u] = vec2f(select(0.0, max(left, fw.over) + 0.002, fw.over > 0.0), f32(select(side, fw.by, fw.over > left)));
  let raw = select(vec3f(outs[outIdx].w, outs[outIdx + 1u].z, outs[outIdx + 2u].w % 16.0), vec3f(met.t, f32(met.kind), f32(met.face)), first);
  let nOut = select(unpackFace(fw.face), wallNormal(fw.packed), fw.packed != 0.0);
  outs[outIdx] = vec4f(rd, raw.x);
  outs[outIdx + 1u] = vec4f(fw.t, fw.packed, raw.y, f32(fw.kind));
  outs[outIdx + 2u] = vec4f(nOut, raw.z + f32(fw.face * 16u));
}
struct Met { t: f32, cell: vec3i, kind: u32, face: u32 }
/** The first cell a look meets from \`start\` on in the level-L box [0, boxSize / scale]. */
fn lookFrom(rd: vec3f, start: f32, L: u32, came: u32) -> Met {
  let lv = g.level[L];
  let inv = 1.0 / select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));
  let bMax = lv.boxSize / lv.scale;
  let tA = (lv.boxMin - g.eye) * inv;
  let tB = (lv.boxMin + bMax - g.eye) * inv;
  let t0 = max(max(min(tA.x, tB.x), min(tA.y, tB.y)), max(min(tA.z, tB.z), start));
  let t1 = min(min(max(tA.x, tB.x), max(tA.y, tB.y)), max(max(tA.z, tB.z), 0.0));
  var t = t0;
  var face = came;
  var kind = 0u;
  var c = vec3i(0);
  if (t1 > t0) {
    let qStart = (g.eye + rd * (t0 + 0.001) - lv.boxMin) * lv.scale;
    c = clamp(vec3i(floor(qStart)), vec3i(0), vec3i(lv.boxSize) - vec3i(1));
    let q0 = (g.eye - lv.boxMin) * lv.scale;
    let k = inv / lv.scale;
    let way = vec3i(sign(rd));
    let ahead = max(sign(rd), vec3f(0.0));
    var side = (vec3f(c) + ahead - q0) * k;
    let step = abs(k);
    for (var i = 0; i < 400; i++) {
      if (any(c < vec3i(0)) || any(c >= vec3i(lv.boxSize))) { break; }
      kind = kindExactAt(c, L);
      if (kind != 0u) { break; }
      if (side.x < side.y && side.x < side.z) { t = side.x; side.x += step.x; c.x += way.x; face = select(1u, 2u, way.x > 0); }
      else if (side.y < side.z) { t = side.y; side.y += step.y; c.y += way.y; face = select(3u, 4u, way.y > 0); }
      else { t = side.z; side.z += step.z; c.z += way.z; face = select(5u, 6u, way.z > 0); }
    }
  }
  return Met(t, c, kind, face);
}`

const ROOFING = 14, BRICK = 8

/**
 * Builds a turned flat-roofed building seen from above at ~150 m (`parapetFlag = 0.0` for clean flat parapet,
 * `-1.0` for cornice/gable that must stay untouched) to test straight parapet edges.
 */
function makeParapetScene(degrees, level, parapetFlag = 0.0) {
  const s = 1 << level
  const scale = 1 / s
  const a = (degrees * Math.PI) / 180
  const n = [Math.sin(a), Math.cos(a)]
  const tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7]
  const halfLen = 28 * s
  const baseY = 0
  const topY = 36 * s // exact multiple of s so coarse roof top is at topY
  const cells = new Uint32Array(NX * NY * NZ)
  for (let iy = 0; iy < NY; iy++) {
    const y = (iy + 0.5) * s
    if (y < baseY || y > topY) continue
    for (let iz = 0; iz < NZ; iz++) {
      const z = (iz + 0.5) * s
      for (let ix = 0; ix < NX; ix++) {
        const x = (ix + 0.5) * s
        const dx = x - mid[0], dz = z - mid[1]
        const out = dx * n[0] + dz * n[1]
        const u = dx * tang[0] + dz * tang[1]
        if (out > 0 || out < -22 * s || Math.abs(u) > halfLen) continue
        // Flat roof felt/concrete on top layer, plaster walls below.
        cells[ix + NX * (iz + NZ * iy)] = y > topY - 1.5 * s ? CONCRETE : PLASTER
      }
    }
  }
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE
  const firstPlane = 4 + bins + 1
  const binCode = (4 + bins) * FAR_WALL_SLOTS + 1
  const planes = [[mid[0], mid[1], halfLen, n[0], n[1], baseY, topY, parapetFlag]]
  // High aerial camera (~50 deg down) looking squarely over the turned front parapet edge.
  const eye = [mid[0] + n[0] * 900 + tang[0] * 180, topY + 1100, mid[1] + n[1] * 900 + tang[1] * 180]
  const aim = [mid[0], topY, mid[1]]
  const fwd = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
  const fwdLen = Math.hypot(...fwd)
  const forward = fwd.map((v) => v / fwdLen)
  const rawRight = [-forward[2], 0, forward[0]]
  const rLen = Math.hypot(...rawRight)
  const camRight = rawRight.map((v) => v / rLen)
  const camUp = [
    camRight[1] * forward[2] - camRight[2] * forward[1],
    camRight[2] * forward[0] - camRight[0] * forward[2],
    camRight[0] * forward[1] - camRight[1] * forward[0],
  ]
  return {
    kind: 'parapet', degrees, level, parapetFlag, s, scale, n, tang, mid, halfLen, baseY, topY,
    cells, bins, firstPlane, binCode, planes, eye, aim, camRight, camUp, spanU: halfLen * 0.85, spanY: 8 * s,
  }
}

/**
 * Builds a turned gabled house (`ROOFING` two-slope roof) with a projecting `BRICK` chimney rising
 * 4 cells above the roof, seen from above at ~150 m.
 */
function makeGableScene(degrees, level) {
  const s = 1 << level
  const scale = 1 / s
  const a = (degrees * Math.PI) / 180
  const nL = [Math.sin(a), Math.cos(a)] // slope 0 outward normal
  const nR = [-nL[0], -nL[1]]           // slope 1 outward normal
  const tang = [nL[1], -nL[0]]
  const center = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7]
  const halfRun = 18 * s // each slope runs 18 cells inward from eave to ridge
  const halfLen = 26 * s
  const eaveY = 24 * s
  const slope = 0.65
  const ridgeY = eaveY + halfRun * slope
  const cells = new Uint32Array(NX * NY * NZ)
  // Chimney placed on slope 0 at (u = 8*s, dIn = 8*s), 2x2 cells wide, rising 5*s above the slope.
  const chimU = 8 * s, chimIn = 8 * s
  const chimBase = eaveY + chimIn * slope
  const chimTop = chimBase + 5 * s

  for (let iy = 0; iy < NY; iy++) {
    const y = (iy + 0.5) * s
    for (let iz = 0; iz < NZ; iz++) {
      const z = (iz + 0.5) * s
      for (let ix = 0; ix < NX; ix++) {
        const x = (ix + 0.5) * s
        const dx = x - center[0], dz = z - center[1]
        const across = dx * nL[0] + dz * nL[1] // [-halfRun, +halfRun]: +halfRun is slope 0 eave, -halfRun is slope 1 eave
        const u = dx * tang[0] + dz * tang[1]
        // Brick chimney protruding above slope 0
        const dIn0 = halfRun - across
        if (Math.abs(u - chimU) <= 1.6 * s && Math.abs(dIn0 - chimIn) <= 1.6 * s && y >= chimBase - s && y <= chimTop) {
          cells[ix + NX * (iz + NZ * iy)] = BRICK
          continue
        }
        if (Math.abs(across) > halfRun || Math.abs(u) > halfLen) continue
        const roofAt = ridgeY - Math.abs(across) * slope
        if (y <= eaveY) {
          cells[ix + NX * (iz + NZ * iy)] = PLASTER
        } else if (y <= roofAt && y >= roofAt - 2.2 * s) {
          cells[ix + NX * (iz + NZ * iy)] = ROOFING
        } else if (y < roofAt - 2.2 * s) {
          cells[ix + NX * (iz + NZ * iy)] = PLASTER
        }
      }
    }
  }

  const eave0 = [center[0] + nL[0] * halfRun, center[1] + nL[1] * halfRun]
  const eave1 = [center[0] + nR[0] * halfRun, center[1] + nR[1] * halfRun]
  const planes = [
    [eave0[0], eave0[1], halfLen, nL[0], nL[1], eaveY, ridgeY, slope],
    [eave1[0], eave1[1], halfLen, nR[0], nR[1], eaveY, ridgeY, slope],
    [eave0[0], eave0[1], halfLen, nL[0], nL[1], 0, eaveY, -1.0],
    [eave1[0], eave1[1], halfLen, nR[0], nR[1], 0, eaveY, -1.0],
  ]
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE
  const firstPlane = 4 + bins + planes.length
  const binCode = (4 + bins) * FAR_WALL_SLOTS + planes.length
  // Aerial camera seeing slope 0 broadly (plus chimney and ridge).
  const eye = [center[0] + nL[0] * 1000 + tang[0] * 350, ridgeY + 1050, center[1] + nL[1] * 1000 + tang[1] * 350]
  const aim = [center[0] + nL[0] * (halfRun * 0.35), (eaveY + ridgeY) * 0.5, center[1] + nL[1] * (halfRun * 0.35)]
  const fwd = [aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]
  const fwdLen = Math.hypot(...fwd)
  const forward = fwd.map((v) => v / fwdLen)
  const rawRight = [-forward[2], 0, forward[0]]
  const rLen = Math.hypot(...rawRight)
  const camRight = rawRight.map((v) => v / rLen)
  const camUp = [
    camRight[1] * forward[2] - camRight[2] * forward[1],
    camRight[2] * forward[0] - camRight[0] * forward[2],
    camRight[0] * forward[1] - camRight[1] * forward[0],
  ]
  const invLen = 1 / Math.hypot(1, slope)
  const expectN0 = [nL[0] * slope * invLen, invLen, nL[1] * slope * invLen]
  return {
    kind: 'gable', degrees, level, s, scale, nL, tang, center, halfRun, halfLen, eaveY, ridgeY, slope, expectN0,
    chimU, chimIn, chimBase, chimTop, cells, bins, firstPlane, binCode, planes, eye, aim, camRight, camUp,
    spanU: halfLen * 0.9, spanY: halfRun * 0.95,
  }
}

/**
 * A tower of ribbon windows seen from well above: concrete bands flush with the wall, glass a cell behind them, and at
 * the foot of the wall a lower wing's roof that runs out from it. Each band has a top of its own, a row of steps; and from
 * the street (`below`) an underside.
 */
function makeRibbonScene(degrees, level, below = false) {
  const s = 1 << level, a = (degrees * Math.PI) / 180
  const n = [Math.sin(a), Math.cos(a)], tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7], halfLen = 28 * s, topY = 74 * s, wingY = 20 * s
  const cells = new Uint32Array(NX * NY * NZ)
  for (let iy = 0; iy < NY; iy++) for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
    const y = (iy + 0.5) * s, dx = (ix + 0.5) * s - mid[0], dz = (iz + 0.5) * s - mid[1]
    const out = dx * n[0] + dz * n[1], u = dx * tang[0] + dz * tang[1]
    if (Math.abs(u) > halfLen || y > topY || out < -10 * s) continue
    const band = y % (9 * s) < 3 * s
    let kind = 0
    if (out > 0) kind = y < wingY && out < 12 * s ? BRICK : 0
    else if (out >= -1.0 * s) kind = band ? CONCRETE : 0
    else if (out >= -2.5 * s) kind = band ? CONCRETE : GLASS
    else kind = ROOM
    if (kind) cells[ix + NX * (iz + NZ * iy)] = kind
  }
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE
  const away = below ? 60 * s : 900 * Math.max(1, s / 4)
  const cam = aimed([mid[0] + n[0] * away + tang[0] * 0.29 * away, below ? 4 * s : topY + away, mid[1] + n[1] * away + tang[1] * 0.29 * away], [mid[0], 46 * s, mid[1]])
  return {
    kind: 'ribbon', degrees, level, below, s, scale: 1 / s, n, tang, mid, halfLen, topY, wingY, cells, bins,
    firstPlane: 4 + bins + 1, binCode: (4 + bins) * FAR_WALL_SLOTS + 1,
    planes: [[mid[0], mid[1], halfLen, n[0], n[1], 0, topY, -1.0]], ...cam, spanU: halfLen * 0.9, spanY: 26 * s,
  }
}

/**
 * A tower of thin fins before glass (#2580): 30 cm wide near by, a cell and more of it in these, and the wall's plane says where
 * they stand and how wide they are (`Bars::code`: core/src/houses/general.rs).
 */
function makeUprightScene(degrees, level, bay) {
  const s = 1 << level, a = (degrees * Math.PI) / 180, wide = 12, first = 100
  const n = [Math.sin(a), Math.cos(a)], tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7], halfLen = 28 * s, topY = 74 * s
  const post = Math.max(4 * s, wide) / Math.max(Math.abs(n[0]), Math.abs(n[1])) / 4
  const off = (u) => { const at = u * 4 / bay - first / 256; return (at - Math.round(at)) * bay / 4 }
  const cells = new Uint32Array(NX * NY * NZ)
  for (let iy = 0; iy < NY; iy++) for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
    const y = (iy + 0.5) * s, dx = (ix + 0.5) * s - mid[0], dz = (iz + 0.5) * s - mid[1]
    const out = dx * n[0] + dz * n[1], u = dx * tang[0] + dz * tang[1]
    if (Math.abs(u) > halfLen || y > topY || out < -10 * s || out > 3) continue
    if (out > -1.5 * s && Math.abs(off(u)) <= post / 2) cells[ix + NX * (iz + NZ * iy)] = CONCRETE
    else if (out <= 0) cells[ix + NX * (iz + NZ * iy)] = out >= -1.5 * s ? GLASS : ROOM
  }
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE, away = 300 * s
  const cam = aimed([mid[0] + n[0] * away + tang[0] * 0.4 * away, topY + 0.4 * away, mid[1] + n[1] * away + tang[1] * 0.4 * away], [mid[0], 46 * s, mid[1]])
  return {
    kind: 'upright', degrees, level, s, scale: 1 / s, n, tang, mid, halfLen, topY, off, wide: wide / 4, cells, bins,
    firstPlane: 4 + bins + 1, binCode: (4 + bins) * FAR_WALL_SLOTS + 1,
    planes: [[mid[0], mid[1], halfLen, n[0], n[1], 0, topY, -(4 + (2 | first << 2 | bay / 2 << 10 | wide / 2 << 19))]], ...cam, spanU: halfLen * 0.9, spanY: 26 * s,
  }
}

/**
 * A front whose thin lines the page draws itself (#2580): fins that stand out before glass, and the frame under each storey's
 * windows and over it. In these cells there is only what is behind them, a course of concrete at each floor and glass.
 */
function makeLinedScene(degrees, level, spanBays, below = false) {
  const s = 1 << level, a = (degrees * Math.PI) / 180, bay = 80, first = 100, tall = 40, wide = 3, out = 14
  const n = [Math.sin(a), Math.cos(a)], tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7], halfLen = 30 * s, topY = 74 * s
  const cells = new Uint32Array(NX * NY * NZ)
  for (let iy = 0; iy < NY; iy++) for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
    const dx = (ix + 0.5) * s - mid[0], dz = (iz + 0.5) * s - mid[1]
    const deep = dx * n[0] + dz * n[1], u = dx * tang[0] + dz * tang[1]
    if (Math.abs(u) > halfLen || (iy + 0.5) * s > topY || deep < -10 * s || deep > 0) continue
    cells[ix + NX * (iz + NZ * iy)] = deep >= -1.5 * s ? GLASS : ROOM
  }
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE, away = 300 * s, firstPlane = 4 + bins + 1
  const aim = [mid[0], 46 * s, mid[1]]
  const cam = aimed([mid[0] + n[0] * away + tang[0] * 0.4 * away, below ? 4 * s : topY + 0.4 * away, mid[1] + n[1] * away + tang[1] * 0.4 * away], aim)
  // As `Lines::of` and `Bars::told` (core/src/houses/general.rs) pack them: a fin and a frame of concrete, frames 5 cm high.
  const sill = 20, head = 8, sash = 2
  const lines = [CONCRETE | CONCRETE << 12, wide | out << 5 | sash << 22, sill | head << 7 | 1 << 17, 0, tall, 0]
  return {
    kind: 'lined', degrees, level, below, s, n, tang, mid, halfLen, topY, cells, bins, firstPlane, lines,
    fin: { bay: bay / 4, phase: first / 256, half: wide / 8, out: out / 4 }, rows: { tall, at: [sill / 4 + sash / 8, tall - head / 4 - sash / 8], half: sash / 8 },
    binCode: (4 + bins) * FAR_WALL_SLOTS + 1,
    planes: [[mid[0], mid[1], halfLen, n[0], n[1], 0, topY, -(4 + (2 | first << 2 | bay / 2 << 10 | 1 << 19)), firstPlane + FAR_WALL_PLANE]],
    ...cam, spanU: Math.min(spanBays * bay / 8, halfLen * 0.8), spanY: Math.min(spanBays * bay / 8, 24 * s),
  }
}

/**
 * The top of a tower and one of its edges against the sky, seen from the street: a turned box of cells, each a row of steps
 * there. Its four walls are told as planes with a flat top, a metre of parapet over the deck where its cells are fine enough.
 */
function makeEdgeScene(degrees, level) {
  const s = 1 << level, a = (degrees * Math.PI) / 180
  const n = [Math.sin(a), Math.cos(a)], tang = [n[1], -n[0]]
  const mid = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7], half = 28 * s, topY = 60 * s + 0.3 * s, built = topY - (s > 7 ? 10 : 0)
  const cells = new Uint32Array(NX * NY * NZ)
  for (let iy = 0; iy < NY; iy++) for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
    const dx = (ix + 0.5) * s - mid[0], dz = (iz + 0.5) * s - mid[1]
    if (Math.abs(dx * tang[0] + dz * tang[1]) <= half && Math.abs(dx * n[0] + dz * n[1] + half) <= half && (iy + 0.5) * s <= built) cells[ix + NX * (iz + NZ * iy)] = CONCRETE
  }
  const middle = [mid[0] - n[0] * half, mid[1] - n[1] * half]
  const planes = [n, tang, n.map((v) => -v), tang.map((v) => -v)].map((m) => [middle[0] + m[0] * half, middle[1] + m[1] * half, half, m[0], m[1], 0, topY, 0.0])
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE, away = 110 * s
  // The edge where `n` meets `-tang`: from here only the first of the two is seen.
  const edge = [mid[0] - tang[0] * half, topY - 9 * s, mid[1] - tang[1] * half]
  const cam = aimed([mid[0] + n[0] * away + tang[0] * 0.1 * away, 2 * s, mid[1] + n[1] * away + tang[1] * 0.1 * away], edge)
  return {
    kind: 'edge', degrees, level, s, n, tang, mid, cells, bins, planes, firstPlane: 4 + bins + 4,
    binCode: (4 + bins) * FAR_WALL_SLOTS + 4, ...cam, spanU: 14 * s, spanY: 14 * s,
  }
}

// What a roof's edge is of in `makeCapScene`, and a machine that stands on it.
const CAP = CONCRETE | (3 << 8), FELT = ROOFING | (5 << 8), MACHINE = 12 | (4 << 8)

/**
 * A flat-roofed building at any bearing, with a parapet 25 cm thick and a machine 2.7 m long on its roof, in the cells
 * `houses/heads.rs` has of them: a cell thick at least, and half a cell over the top. Seen from `away` (dm), `down` degrees under it.
 * `solids` are its boxes as they were meant: from the middle along `tang`, up, and along `n`.
 */
function makeCapScene(degrees, level, away, down) {
  const s = 1 << level, a = (degrees * Math.PI) / 180, b = (down * Math.PI) / 180
  const n = [Math.sin(a), Math.cos(a)], tang = [n[1], -n[0]]
  const middle = [NX * 0.5 * s + 0.3, NZ * 0.5 * s + 0.7], half = 30 * s, thick = 2.5, high = 10, deck = 40 * s + 0.4 * s, topY = deck + high
  const low = Math.ceil(deck / s - 0.5) * s, deep = Math.max(thick, s), over = s * 13 / 32
  const cells = new Uint32Array(NX * NY * NZ)
  for (let iy = 0; iy < NY; iy++) for (let iz = 0; iz < NZ; iz++) for (let ix = 0; ix < NX; ix++) {
    const dx = (ix + 0.5) * s - middle[0], dz = (iz + 0.5) * s - middle[1], y = (iy + 0.5) * s
    const u = dx * tang[0] + dz * tang[1], v = dx * n[0] + dz * n[1], into = half - Math.max(Math.abs(u), Math.abs(v))
    let kind = 0
    if (into >= 0 && y <= deck) kind = into < 10 ? PLASTER : FELT
    if (into >= 0 && y <= deck && y > deck - 2 * s && into >= deep) kind = FELT
    if (into >= 0 && into < deep && y > deck && y <= topY + over) kind = y > topY + over - s ? CAP : PLASTER
    if (Math.abs(u) <= 13.5 && Math.abs(v) <= 8 && y > deck && y <= deck + 16) kind = MACHINE
    cells[ix + NX * (iz + NZ * iy)] = kind
  }
  const told = (cap, body, thick, high, sort) => [cap & 15 | cap >> 8 << 4 | (body & 15 | body >> 8 << 4) << 12, thick * 4 | high * 4 << 7 | sort << 17]
  const planes = [n, tang, n.map((v) => -v), tang.map((v) => -v)]
    .map((m) => [middle[0] + m[0] * half, middle[1] + m[1] * half, half, m[0], m[1], 0, topY, 0, 0, ...told(CAP, PLASTER, thick, high, 0)])
  planes.push([middle[0] + n[0] * 8, middle[1] + n[1] * 8, 13.5, n[0], n[1], deck, deck + 16, 0, 0, ...told(MACHINE, MACHINE, 16, 16, 2)])
  const box = (u0, u1, y0, y1, v0, v1, kind) => ({ lo: [u0, y0, v0], hi: [u1, y1, v1], kind })
  const solids = [
    box(-half, half, 0, low, -half, half, PLASTER), box(-13.5, 13.5, low, deck + 16, -8, 8, MACHINE),
    box(-half, half, low, topY, half - thick, half, CAP), box(-half, half, low, topY, -half, -half + thick, CAP),
    box(-half, -half + thick, low, topY, -half, half, CAP), box(half - thick, half, low, topY, -half, half, CAP),
  ]
  const bins = FAR_WALL_SIDE * FAR_WALL_SIDE, way = [n[0] * 0.8 + tang[0] * 0.6, n[1] * 0.8 + tang[1] * 0.6]
  const cam = aimed([middle[0] + way[0] * away * Math.cos(b), topY + away * Math.sin(b), middle[1] + way[1] * away * Math.cos(b)], [middle[0], topY, middle[1]])
  return {
    kind: 'cap', degrees, level, s, n, tang, mid: middle, away, down, thick, deck, topY, solids, cells, bins, planes, firstPlane: 4 + bins + planes.length,
    binCode: (4 + bins) * FAR_WALL_SLOTS + planes.length, ...cam, spanU: half * 1.35, spanY: half * 1.35,
  }
}

/** A camera at `eye` that looks at `aim`, upright. */
function aimed(eye, aim) {
  const unit = (v) => v.map((x) => x / Math.hypot(...v))
  const f = unit([aim[0] - eye[0], aim[1] - eye[1], aim[2] - eye[2]]), r = unit([-f[2], 0, f[0]])
  return { eye, aim, camRight: r, camUp: [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]] }
}

const scenes = [
  makeCapScene(30, 1, 800, 40),
  makeCapScene(30, 2, 1600, 40),
  makeCapScene(30, 3, 2600, 40),
  makeCapScene(12, 1, 800, 18),
  makeCapScene(45, 2, 1600, 25),
  makeCapScene(0, 2, 1600, 40),
  makeCapScene(30, 1, 800, -20),
  makeLinedScene(30, 1, 4),
  makeLinedScene(30, 2, 4),
  makeLinedScene(20, 3, 4),
  makeLinedScene(45, 4, 4),
  makeLinedScene(30, 2, 4, true),
  makeEdgeScene(30, 1),
  makeEdgeScene(20, 2),
  makeEdgeScene(45, 2),
  makeEdgeScene(30, 3),
  makeEdgeScene(9, 4),
  makeRibbonScene(30, 2, true),
  makeRibbonScene(45, 1, true),
  makeRibbonScene(20, 3, true),
  makeUprightScene(30, 2, 100),
  makeUprightScene(9, 3, 156),
  makeUprightScene(45, 3, 160),
  makeUprightScene(20, 4, 240),
  makeRibbonScene(45, 2),
  makeRibbonScene(30, 2),
  makeRibbonScene(45, 1),
  makeRibbonScene(45, 4),
  makeRibbonScene(20, 5),
  makeFacadeScene(30, 2),
  makeFacadeScene(15, 2),
  makeFacadeScene(45, 2),
  makeFacadeScene(30, 1),
  makeParapetScene(30, 2, 0.0),
  makeParapetScene(15, 2, 0.0),
  makeParapetScene(30, 1, 0.0),
  makeParapetScene(30, 2, -1.0),
  makeGableScene(30, 2),
  makeGableScene(22, 1),
]

const server = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>far-walls</title>') })
await new Promise((done) => server.listen(0, '127.0.0.1', done))
const browser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
const results = []
try {
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  for (const sc of scenes) {
    const out = await page.evaluate(async ({ shader, sc, rays, FAR_WALL_AT, FAR_WALL_WORDS, FAR_WALL_SIDE }) => {
      const device = globalThis.device ??= await (await navigator.gpu.requestAdapter()).requestDevice()
      let pipeline = globalThis.pipeline
      if (!pipeline) {
        const module = device.createShaderModule({ code: shader })
        const errs = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error')
        if (errs.length) throw new Error(errs.map((e) => `${e.lineNum}: ${e.message}`).join('\n'))
        pipeline = globalThis.pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      }
      const make = (data, usage) => {
        const b = device.createBuffer({ size: Math.max(data.byteLength, 16), usage: usage | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(b, 0, data)
        return b
      }
      // Uniform G: eye(4) + fog(4) + fogTint(4) + 6 * Level(12 floats each) + how wide a pixel is a dm away
      const g = new Float32Array(88)
      g[84] = sc.pixel
      g.set(sc.eye, 0)
      for (let L = 0; L < 6; L++) {
        const off = 12 + L * 12
        g[off + 3] = 1 / (1 << L) // scale
        g[off + 4] = sc.nx; g[off + 5] = sc.ny; g[off + 6] = sc.nz
      }
      const field = new Float32Array(FAR_WALL_AT + FAR_WALL_WORDS)
      field.set([0, 0, FAR_WALL_SIDE, sc.firstPlane], FAR_WALL_AT)
      field.fill(sc.binCode, FAR_WALL_AT + 4, FAR_WALL_AT + 4 + sc.bins)
      for (let pi = 0; pi < sc.planes.length; pi++) {
        field[FAR_WALL_AT + 4 + sc.bins + pi] = pi
        field.set(sc.planes[pi], FAR_WALL_AT + sc.firstPlane + pi * sc.planeStride)
      }
      const view = new Float32Array([
        sc.aim[0], sc.aim[1], sc.aim[2], 0,
        sc.camRight[0], sc.camRight[1], sc.camRight[2], 0,
        sc.camUp[0], sc.camUp[1], sc.camUp[2], 0,
        sc.level, sc.spanU, sc.spanY, 0,
      ])
      const size = rays * rays * 48
      const outBuf = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      field.set(sc.lines, FAR_WALL_AT + sc.firstPlane + sc.planes.length * sc.planeStride)
      const bufs = [
        make(g, GPUBufferUsage.UNIFORM),
        make(field, GPUBufferUsage.STORAGE),
        make(new Uint32Array(sc.cells), GPUBufferUsage.STORAGE),
        outBuf,
        make(view, GPUBufferUsage.UNIFORM),
        make(new Float32Array(rays * rays * 2), GPUBufferUsage.STORAGE),
      ]
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: bufs.map((buffer, binding) => ({ binding, resource: { buffer } })) })
      for (let leg = 0; leg < 8; leg++) {
        device.queue.writeBuffer(bufs[4], 60, new Float32Array([leg]))
        const enc = device.createCommandEncoder()
        const pass = enc.beginComputePass()
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, group)
        pass.dispatchWorkgroups(Math.ceil(rays / 8), Math.ceil(rays / 8))
        pass.end()
        device.queue.submit([enc.finish()])
      }
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, size)
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const arr = Array.from(new Float32Array(readBuf.getMappedRange()))
      for (const b of [...bufs, readBuf]) b.destroy()
      return arr
    }, {
      shader, rays: RAYS, FAR_WALL_AT, FAR_WALL_WORDS, FAR_WALL_SIDE,
      sc: {
        eye: sc.eye, aim: sc.aim, camRight: sc.camRight, camUp: sc.camUp, level: sc.level, spanU: sc.spanU, spanY: sc.spanY,
        nx: NX, ny: NY, nz: NZ, cells: Array.from(sc.cells),
        bins: sc.bins, firstPlane: sc.firstPlane, binCode: sc.binCode,
        planes: sc.planes ?? [sc.planeData], planeStride: FAR_WALL_PLANE, lines: sc.lines ?? [],
        pixel: 2 * sc.spanU / RAYS / Math.hypot(...sc.aim.map((v, i) => v - sc.eye[i])),
      },
    })
    results.push([sc, out])
  }
} finally {
  await browser.close()
  server.close()
}

for (const [sc, out] of results) {
  if (sc.kind === 'parapet') {
    const tag = `${sc.degrees} deg flat parapet (flag=${sc.parapetFlag}) at L${sc.level} (${sc.s * 10} cm)`
    let rawMaxTooth = 0, afterMaxTooth = 0, rawEdgeCount = 0, afterEdgeCount = 0, topClipped = 0
    for (let x = 0; x < RAYS; x++) {
      let prevRawTop = null, prevAfterTop = null
      for (let y = 0; y < RAYS; y++) {
        const k = (x + y * RAYS) * 12
        const [rx, ry, rz, t, t2, meta, rawKind, , , , , facePack] = out.slice(k, k + 12)
        if (!rawKind) { prevRawTop = null; prevAfterTop = null; continue }
        const rawFace = facePack % 16
        const afterFace = Math.floor(facePack / 16)
        const pRaw = [sc.eye[0] + rx * t, sc.eye[1] + ry * t, sc.eye[2] + rz * t]
        const uRaw = (pRaw[0] - sc.mid[0]) * sc.tang[0] + (pRaw[2] - sc.mid[1]) * sc.tang[1]
        if (Math.abs(uRaw) > sc.halfLen - 3 * sc.s) { prevRawTop = null; prevAfterTop = null; continue }
        const outRaw = (pRaw[0] - sc.mid[0]) * sc.n[0] + (pRaw[2] - sc.mid[1]) * sc.n[1]
        const p2 = [sc.eye[0] + rx * t2, sc.eye[1] + ry * t2, sc.eye[2] + rz * t2]
        const out2 = (p2[0] - sc.mid[0]) * sc.n[0] + (p2[2] - sc.mid[1]) * sc.n[1]
        const isRawTop = rawFace === 3
        const isAfterTop = afterFace === 3 && meta === 0
        if (isRawTop && !isAfterTop) topClipped++
        if (prevRawTop !== null && prevRawTop !== isRawTop && Math.abs(outRaw) < 3 * sc.s) {
          rawMaxTooth = Math.max(rawMaxTooth, Math.abs(outRaw))
          rawEdgeCount++
        }
        if (prevAfterTop !== null && prevAfterTop !== isAfterTop && Math.abs(out2) < 3 * sc.s) {
          afterMaxTooth = Math.max(afterMaxTooth, Math.abs(out2))
          afterEdgeCount++
        }
        prevRawTop = isRawTop
        prevAfterTop = isAfterTop
      }
    }
    if (sc.parapetFlag === 0.0) {
      check(rawEdgeCount > 40 && rawMaxTooth > 0.35 * sc.s,
        `${tag}: raw flat roof edge fails with saw teeth (maxTooth=${(rawMaxTooth / sc.s).toFixed(2)} cells, edges=${rawEdgeCount})`)
      check(afterEdgeCount > 40 && afterMaxTooth <= 0.25 * sc.s,
        `${tag}: farWallHit parapet edge straight within 0.25 cells (maxTooth=${(afterMaxTooth / sc.s).toFixed(3)} cells, edges=${afterEdgeCount})`)
    } else {
      check(topClipped === 0, `${tag}: cornice/gable wall keeps its roof edge untouched (${topClipped} top hits clipped)`)
    }
    continue
  }
  if (sc.kind === 'upright') {
    const tag = `${sc.degrees} deg wall of 30 cm fins at L${sc.level}`
    let rays = 0, fins = 0, rawFins = 0, wrong = 0
    for (let i = 0; i < RAYS * RAYS; i++) {
      const [rx, ry, rz, , , , rawKind, afterKind] = out.slice(i * 12, i * 12 + 8)
      if (!rawKind) continue
      const from = (sc.eye[0] - sc.mid[0]) * sc.n[0] + (sc.eye[2] - sc.mid[1]) * sc.n[1], q = -from / (rx * sc.n[0] + rz * sc.n[1])
      const y = sc.eye[1] + ry * q, u = (sc.eye[0] + rx * q - sc.mid[0]) * sc.tang[0] + (sc.eye[2] + rz * q - sc.mid[1]) * sc.tang[1]
      const past = Math.abs(sc.off(u)) - sc.wide / 2
      if (Math.abs(u) > sc.halfLen - 4 * sc.s || y > sc.topY - 5 * sc.s || y < 5 * sc.s || Math.abs(past) < 0.1) continue
      rays++
      if (past < 0) fins++
      if (rawKind === CONCRETE) rawFins++
      if (afterKind !== (past < 0 ? CONCRETE : GLASS)) wrong++
    }
    check(fins > 300 && rawFins > 1.6 * fins, `${tag}: as cells ${(100 * rawFins / rays).toFixed(1)}% of the wall is fins, and ${(100 * fins / rays).toFixed(1)}% of the building's`)
    check(wrong <= 0.004 * rays, `${tag}: every fin is as wide as near by, and whole (${wrong}/${rays} looks see the wrong side of an edge)`)
    continue
  }
  if (sc.kind === 'lined') {
    // What is met first along each look is worked out from the front itself: a fin by its front or its side, or the wall behind.
    const tag = `${sc.degrees} deg front of 8 cm fins at L${sc.level}${sc.below ? ' from the street' : ''}`
    const { bay, phase, half, out: deep } = sc.fin
    let rays = 0, fins = 0, frames = 0, rawLines = 0, wrong = 0, far = 0
    for (let i = 0; i < RAYS * RAYS; i++) {
      const [rx, ry, rz, , t2, , rawKind, afterKind] = out.slice(i * 12, i * 12 + 8)
      if (!rawKind) continue
      const into = -(rx * sc.n[0] + rz * sc.n[1]), along = rx * sc.tang[0] + rz * sc.tang[1]
      const from = (sc.eye[0] - sc.mid[0]) * sc.n[0] + (sc.eye[2] - sc.mid[1]) * sc.n[1], side = (sc.eye[0] - sc.mid[0]) * sc.tang[0] + (sc.eye[2] - sc.mid[1]) * sc.tang[1]
      const wall = from / into, u = side + along * wall, y = sc.eye[1] + ry * wall
      if (Math.abs(u) > sc.halfLen - 4 * sc.s - deep || y > sc.topY - 2 * sc.rows.tall || y < 5 * sc.s) continue
      let met = wall, near = 1e9
      for (let k = Math.floor((u - 2 * deep) / bay - phase) - 1; k <= Math.ceil((u + 2 * deep) / bay - phase) + 1; k++) {
        const mid = (k + phase) * bay, ends = [mid - half, mid + half].map((e) => (e - side) / along).sort((a, b) => a - b)
        const enter = Math.max((from - deep) / into, ends[0]), leave = Math.min(wall, ends[1])
        if (enter < leave) met = Math.min(met, enter)
        near = Math.min(near, Math.abs(enter - leave) * Math.abs(along))
      }
      const up = (y / sc.rows.tall % 1) * sc.rows.tall, row = Math.min(...sc.rows.at.map((at) => Math.abs(up - at))) - sc.rows.half
      // (An edge itself is not asked.)
      if (near < 0.08 || Math.abs(row) < 0.08) continue
      rays++
      const fin = met < wall, frame = !fin && row < 0
      if (fin) fins++
      if (frame) frames++
      if (rawKind === CONCRETE) rawLines++
      if (afterKind !== (fin || frame ? CONCRETE : GLASS)) wrong++
      else if (Math.abs(t2 - met) > 0.05) far++
    }
    check(rays > 5000 && fins > 150 && fins + frames > 400 && rawLines === 0, `${tag}: its cells have none of its lines (${rawLines}), and ${(100 * (fins + frames) / rays).toFixed(1)}% of what is seen of it is fins and frames`)
    check(wrong <= 0.004 * rays, `${tag}: each is drawn where it stands and as wide as it is (${wrong}/${rays} looks see something else)`)
    check(far === 0, `${tag}: and as far off as it is (${far}/${rays} are not)`)
    continue
  }
  if (sc.kind === 'cap') {
    // Every look beside the same one into the boxes as they were meant: of what stuff, which way it looks, how far off. A look within
    // a pixel of an edge there may be of either side of it.
    const tag = `${sc.degrees} deg flat roof at L${sc.level}, ${sc.away / 10} m off and ${sc.down} deg down`
    const want = []
    for (let i = 0; i < RAYS * RAYS; i++) {
      const rd = out.slice(i * 12, i * 12 + 3), e = [sc.eye[0] - sc.mid[0], 0, sc.eye[2] - sc.mid[1]]
      const turned = (v) => [v[0] * sc.tang[0] + v[2] * sc.tang[1], v[1], v[0] * sc.n[0] + v[2] * sc.n[1]]
      const o = turned([e[0], sc.eye[1], e[2]]), d = turned(rd)
      let best = { t: Infinity, face: '', kind: 0 }
      for (const { lo, hi, kind } of sc.solids) {
        const near = lo.map((_, k) => Math.min((lo[k] - o[k]) / d[k], (hi[k] - o[k]) / d[k])), t = Math.max(...near), k = near.indexOf(t)
        if (t < best.t && t < Math.min(...lo.map((_, k) => Math.max((lo[k] - o[k]) / d[k], (hi[k] - o[k]) / d[k])))) {
          const y = o[1] + d[1] * t
          best = { t, face: `${k}${Math.sign(-d[k])}`, kind: kind === CAP && k !== 1 && y < sc.topY - 0.75 ? PLASTER : kind === PLASTER && k === 1 ? FELT : kind, y }
        }
      }
      want.push(best)
    }
    const heads = (w) => w.kind === CAP || w.kind === MACHINE || w.y > sc.deck
    const judged = (word, tWord, faceOf) => {
      let asked = 0, wrong = 0, far = 0, holes = 0
      for (let y = 1; y < RAYS - 1; y++) for (let x = 1; x < RAYS - 1; x++) {
        const i = x + y * RAYS, w = want[i]
        let even = true, near = heads(w), inside = w.kind !== 0
        for (const j of [-RAYS - 1, -RAYS, 1 - RAYS, -1, 1, RAYS - 1, RAYS, RAYS + 1]) {
          even &&= want[i + j].face === w.face && want[i + j].kind === w.kind
          near ||= heads(want[i + j])
          inside &&= want[i + j].kind !== 0
        }
        if (inside && !out[i * 12 + word]) holes++
        if (!even || w.y < 4 * sc.s) continue
        asked++
        const kind = out[i * 12 + word]
        if (kind !== w.kind || (kind && faceOf(i) !== w.face)) wrong++
        else if (near && kind && Math.abs(out[i * 12 + tWord] - w.t) > 0.1) far++
      }
      return { asked, wrong, far, holes }
    }
    const side = (x, y, z) => {
      const v = [x * sc.tang[0] + z * sc.tang[1], y, x * sc.n[0] + z * sc.n[1]], k = v.map(Math.abs).indexOf(Math.max(...v.map(Math.abs)))
      return `${k}${Math.sign(v[k])}`
    }
    const raw = judged(6, 3, (i) => { const f = out[i * 12 + 11] % 16; return side(f === 1 ? 1 : f === 2 ? -1 : 0, f === 3 ? 1 : f === 4 ? -1 : 0, f === 5 ? 1 : f === 6 ? -1 : 0) })
    const after = judged(7, 4, (i) => side(...out.slice(i * 12 + 8, i * 12 + 11)))
    if (sc.degrees) check(raw.wrong > 0.005 * raw.asked, `${tag}: as cells ${raw.wrong} of ${raw.asked} looks are of something else`)
    check(after.wrong <= 0.001 * after.asked, `${tag}: its cap, its walls and its machine have the edges they were meant to, to a pixel (${after.wrong} of ${after.asked} looks wrong)`)
    check(after.far === 0 && after.holes === 0, `${tag}: and stand where they were meant to (${after.far} looks off, ${after.holes} through a hole)`)
    continue
  }
  if (sc.kind === 'edge') {
    // The outline is the last row, and the last column, in which something is met. Its steps are told by how far it is off a
    // straight line through its ends (rows and columns of looks; a cell is `RAYS / 28` of them).
    const tag = `${sc.degrees} deg tower against the sky at L${sc.level}`
    const cell = RAYS / 28
    const saw = (word) => {
      const met = (x, y) => out[(x + y * RAYS) * 12 + word] !== 0
      const off = (line) => {
        const at = line.map((v, i) => [i, v]).filter(([, v]) => v !== null), k = at.length
        const mean = at.reduce(([a, b], [i, v]) => [a + i / k, b + v / k], [0, 0])
        const slope = at.reduce((sum, [i, v]) => sum + (i - mean[0]) * (v - mean[1]), 0) / at.reduce((sum, [i]) => sum + (i - mean[0]) ** 2, 0)
        return k < RAYS / 4 ? NaN : Math.max(...at.map(([i, v]) => Math.abs(v - mean[1] - slope * (i - mean[0]))))
      }
      const span = [...Array(RAYS).keys()]
      const top = span.map((x) => { const y = span.findLastIndex((y) => met(x, y)); return y < 0 ? null : y })
      const highest = Math.min(...top.filter((v) => v !== null && v > RAYS / 2))
      // (Of the wall well under its top, and of the top well within the wall.)
      const end = span.map((y) => { const x = span.findIndex((x) => met(x, y)); return y > highest - 2 * cell || x < 0 ? null : x })
      const last = Math.max(...end.filter((v) => v !== null))
      const holes = span.reduce((sum, x) => sum + (x > last + cell ? span.filter((y) => y < top[x] && !met(x, y)).length : 0), 0)
      return { top: off(top.map((v, x) => (x > last + 2 * cell ? v : null))), end: off(end), holes }
    }
    const raw = saw(6), after = saw(7)
    let kept = 0
    for (let i = 0; i < RAYS * RAYS; i++) if (out[i * 12 + 7] && !out[i * 12 + 5]) kept++
    check(raw.top > 0.2 * cell, `${tag}: as cells its top is ${(raw.top / cell).toFixed(2)} of a cell off a straight line`)
    check(after.top <= 1 && after.end <= 1, `${tag}: its top and its edge are straight (${after.top.toFixed(2)} and ${after.end.toFixed(2)} looks off, of ${cell.toFixed(1)} to a cell)`)
    check(after.holes === 0 && kept === 0, `${tag}: with no hole in the wall (${after.holes}) nor a cell left standing out of it (${kept})`)
    continue
  }
  if (sc.kind === 'ribbon') {
    // What a look sees of such a wall is told by where it goes through the wall's plane, by its height alone: a band, or
    // the glass between two. (Half a cell each side of a band's edge is not asked: the cells there are cut either way.)
    const tag = `${sc.degrees} deg ribbon windows from ${sc.below ? 'the street' : 'above'} at L${sc.level}`
    let rays = 0, rawWrong = 0, wrong = 0, wing = 0, wingLost = 0
    for (let i = 0; i < RAYS * RAYS; i++) {
      const [rx, ry, rz, t, t2, , rawKind, afterKind, , , , facePack] = out.slice(i * 12, i * 12 + 12)
      if (!rawKind) continue
      const off = (sc.eye[0] - sc.mid[0]) * sc.n[0] + (sc.eye[2] - sc.mid[1]) * sc.n[1], q = -off / (rx * sc.n[0] + rz * sc.n[1])
      const y = sc.eye[1] + ry * q, u = (sc.eye[0] + rx * q - sc.mid[0]) * sc.tang[0] + (sc.eye[2] + rz * q - sc.mid[1]) * sc.tang[1]
      const rawY = sc.eye[1] + ry * t
      if (rawKind === BRICK) {
        if (facePack % 16 !== 3 || rawY < sc.wingY - 0.1 * sc.s || y > sc.wingY - 1.5 * sc.s) continue
        wing++
        if (Math.floor(facePack / 16) !== 3 || Math.abs(t2 - t) > 1e-3) wingLost++
        continue
      }
      if (Math.abs(u) > sc.halfLen - 4 * sc.s || y < sc.wingY + 3 * sc.s || y > sc.topY - 5 * sc.s) continue
      const at = y / sc.s % 9
      if (at < 0.5 || at > 8.5 || Math.abs(at - 3) < 0.5) continue
      rays++
      const want = at < 3 ? CONCRETE : GLASS
      if (rawKind !== want) rawWrong++
      if (afterKind !== want || [3, 4].includes(Math.floor(facePack / 16))) wrong++
    }
    check(rays > 5000 && rawWrong > (sc.below ? 0.008 : 0.03) * rays, `${tag}: as cells ${(100 * rawWrong / rays).toFixed(1)}% of the wall is the wrong side of a band's edge`)
    check(wrong <= 0.002 * rays, `${tag}: every band is straight (${wrong}/${rays} looks see a step's top or the wrong side of an edge)`)
    if (!sc.below) check(wing > 200 && wingLost === 0, `${tag}: a lower wing's roof keeps its cells up to the wall (${wingLost}/${wing} lost)`)
    continue
  }
  if (sc.kind === 'gable') {
    const tag = `${sc.degrees} deg pitched roof at L${sc.level} (${sc.s * 10} cm)`
    const rawFaces = new Set()
    let roofRays = 0, roofSloped = 0, maxAngleDeg = 0, maxOffPlane = 0
    let chimneyRays = 0, chimneySwallowed = 0
    for (let i = 0; i < RAYS * RAYS; i++) {
      const k = i * 12
      const [rx, ry, rz, t, t2, meta, rawKind, , nx, ny, nz, facePack] = out.slice(k, k + 12)
      if (!rawKind) continue
      const rawFace = facePack % 16
      const pRaw = [sc.eye[0] + rx * t, sc.eye[1] + ry * t, sc.eye[2] + rz * t]
      const dx = pRaw[0] - sc.center[0], dz = pRaw[2] - sc.center[1]
      const across = dx * sc.nL[0] + dz * sc.nL[1]
      const u = dx * sc.tang[0] + dz * sc.tang[1]
      const dIn0 = sc.halfRun - across
      if (rawKind === BRICK && pRaw[1] > sc.chimBase + 0.5 * sc.s) {
        chimneyRays++
        if (meta !== 0) chimneySwallowed++
        continue
      }
      // Interior of slope 0 away from chimney, ridge, eave and gable ends
      const onSlope0 = rawKind === ROOFING && dIn0 > 2 * sc.s && dIn0 < sc.halfRun - 2 * sc.s
        && Math.abs(u) < sc.halfLen - 2 * sc.s
        && !(Math.abs(u - sc.chimU) < 3 * sc.s && Math.abs(dIn0 - sc.chimIn) < 3 * sc.s)
      if (onSlope0) {
        roofRays++
        rawFaces.add(rawFace)
        if (meta < 0) {
          roofSloped++
          const dot = Math.max(-1, Math.min(1, nx * sc.expectN0[0] + ny * sc.expectN0[1] + nz * sc.expectN0[2]))
          maxAngleDeg = Math.max(maxAngleDeg, Math.acos(dot) * 180 / Math.PI)
          const p2 = [sc.eye[0] + rx * t2, sc.eye[1] + ry * t2, sc.eye[2] + rz * t2]
          const dIn2 = sc.halfRun - ((p2[0] - sc.center[0]) * sc.nL[0] + (p2[2] - sc.center[1]) * sc.nL[1])
          const planeDist = ((p2[1] - sc.eaveY) * sc.expectN0[1]) - (dIn2 * sc.slope * sc.expectN0[1])
          maxOffPlane = Math.max(maxOffPlane, Math.abs(planeDist))
        }
      }
    }
    check(roofRays > 1000 && rawFaces.size >= 2,
      `${tag}: raw pitched roof fails with checker treads/risers (${rawFaces.size} distinct voxel faces, rays=${roofRays})`)
    check(roofSloped === roofRays && maxAngleDeg < 0.5 && maxOffPlane < 0.05,
      `${tag}: slope normals all one plane (${roofSloped}/${roofRays} sloped, maxAngle=${maxAngleDeg.toFixed(3)} deg, maxOff=${maxOffPlane.toFixed(3)} dm)`)
    check(chimneyRays > 10 && chimneySwallowed === 0,
      `${tag}: brick chimney stays cells (${chimneySwallowed}/${chimneyRays} swallowed)`)
    continue
  }
  const tag = `${sc.degrees} deg wall at L${sc.level} (${sc.s * 10} cm) from 150 m`
  // Measure BOTH:
  // (a) Vertical window edge straightness: along every image column inside a single storey span
  //     (no floor bands), a straight upright edge has at most 1 GLASS<->PLASTER crossing (due to slight
  //     perspective convergence), whereas stepped voxels can flip repeatedly or shift jaggedly across steps.
  // (b) Horizontal floor band straightness: along every wall-space horizontal strip near a floor band edge
  //     (y_plane in [41.5*s, 43.0*s]), stepped voxels zigzag across the band (many PLASTER<->CONCRETE flips
  //     per row), whereas farWallHit cuts a clean horizontal line (0 or 1 flip).
  let maxRawColFlips = 0, maxAfterColFlips = 0
  let rawEdgeTeeth = 0, afterEdgeTeeth = 0
  let wallRays = 0, wallSmooth = 0, maxOffPlane = 0
  const facings = new Set()
  let rawFacings = new Set()
  let balconyRays = 0, balconySwallowed = 0
  let roomLeaked = 0

  for (let x = 0; x < RAYS; x++) {
    let rawFlips = 0, afterFlips = 0
    let prevRaw = 0, prevAfter = 0
    for (let y = 0; y < RAYS; y++) {
      const k = (x + y * RAYS) * 12
      const [rx, ry, rz, t, t2, meta, rawKind, afterKind, , , , facePack] = out.slice(k, k + 12)
      const face = facePack % 16
      if (!rawKind) { prevRaw = 0; prevAfter = 0; continue }
      const pRaw = [sc.eye[0] + rx * t, sc.eye[1] + ry * t, sc.eye[2] + rz * t]
      const dRaw = [pRaw[0] - sc.mid[0], pRaw[2] - sc.mid[1]]
      const outRaw = dRaw[0] * sc.n[0] + dRaw[1] * sc.n[1]
      const uRaw = dRaw[0] * sc.tang[0] + dRaw[1] * sc.tang[1]

      // Projecting balcony (> 1.2 * s proud of plane) must keep its own voxel hit (meta == 0).
      if (outRaw > 1.2 * sc.s && Math.abs(uRaw + 14 * sc.s) < 4.0 * sc.s && pRaw[1] > 28 * sc.s && pRaw[1] < 32 * sc.s && face !== 3 && face !== 4) {
        balconyRays++
        if (meta > 0) balconySwallowed++
        prevRaw = 0; prevAfter = 0
        continue
      }

      // Main facade interior (clear of balcony, corners, roof edge).
      const onFacade = Math.abs(uRaw) < sc.halfLen - 2 * sc.s && pRaw[1] > 8 * sc.s && pRaw[1] < sc.topY - 3 * sc.s
        && !(Math.abs(uRaw + 14 * sc.s) < 6.5 * sc.s && pRaw[1] >= 25 * sc.s && pRaw[1] <= 35 * sc.s)
        && face !== 3 && face !== 4
      if (onFacade) {
        wallRays++
        rawFacings.add(face)
        if (afterKind === ROOM) roomLeaked++
        if (meta > 0) {
          wallSmooth++
          facings.add((meta - 1) & 4095)
          const p2 = [sc.eye[0] + rx * t2, sc.eye[1] + ry * t2, sc.eye[2] + rz * t2]
          const off2 = (p2[0] - sc.mid[0]) * sc.n[0] + (p2[2] - sc.mid[1]) * sc.n[1]
          maxOffPlane = Math.max(maxOffPlane, Math.abs(off2))
        }
      }

      // Inside a single storey window span (no floor bands, y in [45*s, 54*s]) near the center window (u in [-7*s, 7*s]):
      const inStoreySpan = Math.abs(uRaw) < 7 * sc.s && pRaw[1] > 45 * sc.s && pRaw[1] < 54 * sc.s
      if (inStoreySpan) {
        if (prevRaw && rawKind !== prevRaw && (rawKind === GLASS || prevRaw === GLASS)) rawFlips++
        if (prevAfter && afterKind !== prevAfter && (afterKind === GLASS || prevAfter === GLASS)) afterFlips++
        prevRaw = rawKind
        prevAfter = afterKind
      } else {
        prevRaw = 0; prevAfter = 0
      }
    }
    maxRawColFlips = Math.max(maxRawColFlips, rawFlips)
    maxAfterColFlips = Math.max(maxAfterColFlips, afterFlips)
  }

  // Horizontal scan across the facade right along the floor-band boundary: raw voxels zigzag back and forth
  // multiple times within a single row (sawtooth), whereas farWallHit crosses a straight line at most once per row.
  let maxRawRowFlips = 0, maxAfterRowFlips = 0
  for (let y = 0; y < RAYS; y++) {
    let prevRaw = 0, prevAfter = 0
    let rowRaw = 0, rowAfter = 0
    for (let x = 0; x < RAYS; x++) {
      const k = (x + y * RAYS) * 12
      const [rx, ry, rz, t, t2, meta, rawKind, afterKind, , , , facePack] = out.slice(k, k + 12)
      const face = facePack % 16
      if (!rawKind || face === 3 || face === 4) { prevRaw = 0; prevAfter = 0; continue }
      const p2 = [sc.eye[0] + rx * t2, sc.eye[1] + ry * t2, sc.eye[2] + rz * t2]
      const u2 = (p2[0] - sc.mid[0]) * sc.tang[0] + (p2[2] - sc.mid[1]) * sc.tang[1]
      const onBandStrip = Math.abs(u2) < sc.halfLen - 3 * sc.s && p2[1] > 40.5 * sc.s && p2[1] < 43.5 * sc.s && ![-14 * sc.s, 0, 14 * sc.s].some((c) => Math.abs(u2 - c) < 5.0 * sc.s)
      if (onBandStrip) {
        if (prevRaw && rawKind !== prevRaw) { rawEdgeTeeth++; rowRaw++ }
        if (prevAfter && afterKind !== prevAfter) { afterEdgeTeeth++; rowAfter++ }
        prevRaw = rawKind
        prevAfter = afterKind
      } else {
        prevRaw = 0; prevAfter = 0
      }
    }
    maxRawRowFlips = Math.max(maxRawRowFlips, rowRaw)
    maxAfterRowFlips = Math.max(maxAfterRowFlips, rowAfter)
  }

  // Defect check: BEFORE fails (multiple voxel step faces + non-monotonic sawtooth rows >= 2 flips/row); AFTER passes (<= 1 crossing/row, <= 1/col).
  check(rawFacings.size >= 2 && maxRawRowFlips >= 2, `${tag}: raw voxels fail with stepped faces (${rawFacings.size}) and sawtooth rows (maxRowFlips=${maxRawRowFlips}, total=${rawEdgeTeeth})`)
  check(maxAfterColFlips <= 1 && maxAfterRowFlips <= 1, `${tag}: farWallHit window edges straight (maxColFlips=${maxAfterColFlips}, raw=${maxRawColFlips}) and floor band straight (maxRowFlips=${maxAfterRowFlips}, raw=${maxRawRowFlips})`)
  check(wallRays > 1500 && wallSmooth / wallRays >= 0.98 && maxOffPlane < 0.05 && facings.size === 1,
    `${tag}: ${(100 * wallSmooth / Math.max(wallRays, 1)).toFixed(1)}% smooth, max ${maxOffPlane.toFixed(3)} dm off plane, ${facings.size} facing`)
  check(balconyRays > 10 && balconySwallowed === 0, `${tag}: projecting balcony kept its own cells (${balconySwallowed}/${balconyRays} swallowed)`)
  check(roomLeaked === 0, `${tag}: no wall pixel shows the coloured room behind it (${roomLeaked}/${wallRays} leaked)`)
}

// 3. Refresh cadence (40 m stride) and never in same frame as near wall field.
{
  const sent = [], update = farWallFieldUpdater(true)
  const core = { memory: new WebAssembly.Memory({ initial: 1 }), epoch: 1, bay_road_epoch() { return this.epoch }, bay_far_wall_field: () => 0, bay_far_wall_field_words: () => 4 }
  const march = { farWallField: (f) => sent.push(f) }
  update(core, march, 1000, 1000, true)
  update(core, march, 1200, 1200, true) // +20 m: within 40 m stride -> no refresh
  update(core, march, 1400, 1400, true) // +40 m exact -> still <= 400 -> no refresh
  update(core, march, 1401, 1000, true) // +40.1 m -> refreshes
  core.epoch = 2
  update(core, march, 1401, 1000, true) // new pack -> refreshes
  check(sent.length === 3, `farWallFieldUpdater refreshes on init, >40 m move, and epoch change only (got ${sent.length})`)

  const offSent = [], updateOff = farWallFieldUpdater(false)
  updateOff(core, { farWallField: (f) => offSent.push(f) }, 1000, 1000, true)
  check(offSent.length === 0, `farWallFieldUpdater(false) emits nothing when disabled (got ${offSent.length})`)
}

{
  const queue = []
  let nextH = 1
  const sched = createSurveyScheduler(
    (fn) => { const h = nextH++; queue.push({ h, fn }); return h },
    (h) => { const i = queue.findIndex((q) => q.h === h); if (i >= 0) queue.splice(i, 1) },
    true,
  )
  const mem = new WebAssembly.Memory({ initial: 16 })
  let epoch = 1
  const core = {
    memory: mem,
    bay_road_epoch: () => epoch,
    bay_road_field: () => 4096,
    bay_road_field_words: () => ROAD_WORDS + 1,
    bay_sidewalks: () => 4096,
    bay_sidewalk_words: () => 16,
    bay_wall_field: () => 4096,
    bay_wall_field_words: () => 16,
    bay_far_wall_field: () => 4096,
    bay_far_wall_field_words: () => 16,
    bay_marks_room: () => 64,
    bay_road_finish: () => 1,
  }
  let wallFrame = false, farFrame = false, sameFrame = 0
  const march = {
    roadField() {},
    wallField() { wallFrame = true },
    farWallField() { farFrame = true },
  }
  // Boot sync frame
  sched.frame(core, march, null, 0, 0, 0, true, true)
  // Trigger epoch change + 50 m jump in live play: both wall and farWall want refresh, must NEVER upload in same frame.
  epoch = 2
  for (let f = 1; f <= 20; f++) {
    wallFrame = false; farFrame = false
    sched.frame(core, march, null, 500, 0, f * 16.67, true, false)
    if (wallFrame && farFrame) sameFrame++
    sched.kickAfterSubmit()
    if (queue.length > 0) queue.shift().fn()
  }
  check(sameFrame === 0 && sched.stats.wallCommits >= 1 && sched.stats.farWallCommits >= 1,
    `scheduler refreshes near and far walls in separate frames (sameFrame=${sameFrame}, wall=${sched.stats.wallCommits}, far=${sched.stats.farWallCommits})`)
  sched.dispose()
}

// 4. Zero-pinhole GPU trace check (#2580): real 64-tree paged march() + cs_vis_flat + finer()
//    over turned walls, axis walls on sector boundaries, and flat roofs across L0..L3 with jittered cameras.
//    Every hit's met face MUST open onto air (zero hits whose met face has a solid cell across it).
{
  const appServer = await serve('/dev/null')
  const pBrowser = await launchChrome({ ...CHROME, args: [...(CHROME.args ?? []), '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'], headless: true })
  try {
    const context = await pBrowser.newContext({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 })
    const pPage = await context.newPage()
    await servePagedSectors(pPage)
    await pPage.route('**/probe-pinholes-test', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
        body: '<!doctype html><meta charset="utf-8"><title>Pinholes Check</title>',
      }),
    )
    await pPage.goto(`${appServer.url}/probe-pinholes-test`)
    const pinholeReport = await pPage.evaluate(async ({ fineWgsl }) => {
      const gpuMod = await import('/probe/gpu.ts')
      const marchMod = await import('/page/march.ts')
      const { pagedSectors } = await import('/paged-sectors.js')
      const coreModule = await WebAssembly.compileStreaming(fetch('/page/core.wasm'))
      const gpu = await gpuMod.openGpu()
      const { device } = gpu
      const fmt = 'rgba16float'
      const { marcher } = marchMod

      const GRID = [4, 4, 4]
      const SLOTS = GRID[0] * GRID[1] * GRID[2]
      const SUPER = (SLOTS / 64) * 2
      const ROOFS_OFF = SLOTS + SUPER
      const BLOCK_ROOFS_OFF = ROOFS_OFF + GRID[0] * GRID[2]
      const STRIDE = BLOCK_ROOFS_OFF + (GRID[0] * GRID[2]) / 16
      const POOL_WORDS = 1 << 20
      const faceDir = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]

      function lookAt(eye, target, tanHalf = 0.6) {
        let fx = target[0] - eye[0], fy = target[1] - eye[1], fz = target[2] - eye[2]
        const fl = Math.hypot(fx, fy, fz) || 1
        fx /= fl; fy /= fl; fz /= fl
        let rx = -fz, ry = 0, rz = fx
        const rl = Math.hypot(rx, ry, rz) || 1
        rx /= rl; ry /= rl; rz /= rl
        return {
          eye, forward: [fx, fy, fz], right: [rx, ry, rz],
          up: [ry * fz - rz * fy, rz * fx - rx * fz, rx * fy - ry * fx], tanHalf,
        }
      }

      // Build a 4-level cascade world (L0..L3) so rays exercise L0, L1, L2, L3 and level transitions.
      // L0 covers [0..256), L1 covers [0..512), L2 covers [0..1024), L3 covers [0..2048).
      const LEVELS = 4
      const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const topBuffer = device.createBuffer({ size: STRIDE * LEVELS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const levelStates = Array.from({ length: LEVELS }, (_, index) => ({
        index, grid: GRID, origin: [0, 0, 0],
        whole: { low: [0, 0, 0], high: [...GRID] },
        roof: 0, roofs: [0, 0, 0, 0],
      }))
      const world = {
        options: { grid: GRID, levels: LEVELS, poolWords: POOL_WORDS, surveyedWalls: false, bricks: false, fineSun: false, fine: 0, workers: 0 },
        levels: levelStates, stride: STRIDE, poolBuffer, topBuffer, flush() {},
      }

      const ang = 27 * Math.PI / 180
      const nx = Math.sin(ang), nz = Math.cos(ang), tx = nz, tz = -nx
      const cellKindAt = (x, y, z, L) => {
        if (x < 0 || x >= 256 || y < 0 || y >= 256 || z < 0 || z >= 256) return 0
        const s = 1 << L
        const wx = (x + 0.5) * s, wy = (y + 0.5) * s, wz = (z + 0.5) * s
        // 1. Axis-aligned wall right on sector boundary x = 128..170, y = 0..96, z = 40..190
        if (wx >= 128 && wx < 170 && wy < 96 && wz >= 40 && wz < 190) return wy >= 94 ? 7 : 9
        // 2. 27-deg turned building in L0: center (80, 135), flat roof at y = 84
        const u0 = (wx - 80) * tx + (wz - 135) * tz
        const v0 = (wx - 80) * nx + (wz - 135) * nz
        if (wy < 84 && Math.abs(u0) <= 32 && Math.abs(v0) <= 22) return wy >= 82 ? 7 : 9
        // 3. Larger 27-deg turned tower spanning L1 (x=280..420, z=100..360, y=0..160)
        const u1 = (wx - 340) * tx + (wz - 220) * tz
        const v1 = (wx - 340) * nx + (wz - 220) * nz
        if (wy < 160 && Math.abs(u1) <= 64 && Math.abs(v1) <= 44) return wy >= 152 ? 7 : 9
        // 4. Distant 27-deg turned tower in L2/L3 (x=600..900, z=300..700, y=0..240)
        const u2 = (wx - 740) * tx + (wz - 480) * tz
        const v2 = (wx - 740) * nx + (wz - 480) * nz
        if (wy < 240 && Math.abs(u2) <= 120 && Math.abs(v2) <= 80) return wy >= 224 ? 7 : 9
        return 0
      }

      const pages = pagedSectors(coreModule, POOL_WORDS)
      const top = new Uint32Array(STRIDE * LEVELS)
      const topI32 = new Int32Array(top.buffer)
      for (let L = 0; L < LEVELS; L++) {
        const base = L * STRIDE
        for (let i = 0; i < GRID[0] * GRID[2]; i++) topI32[base + ROOFS_OFF + i] = -1000000
        topI32[base + BLOCK_ROOFS_OFF] = -1000000
        let maxRoof = -1000000
        const sectors = new Map()
        const keyOf = (sx, sy, sz) => sx + 4 * (sz + 4 * sy)
        const s = 1 << L
        // Populate only sectors that intersect any building AABB for fast setup
        const boxes = [
          [128, 0, 40, 170, 96, 190],
          [35, 0, 80, 125, 84, 190],
          [240, 0, 120, 440, 160, 320],
          [560, 0, 300, 920, 240, 660],
        ]
        for (const [x0, y0, z0, x1, y1, z1] of boxes) {
          const sx0 = Math.max(0, Math.floor(x0 / (64 * s))), sx1 = Math.min(3, Math.floor((x1 - 1) / (64 * s)))
          const sy0 = Math.max(0, Math.floor(y0 / (64 * s))), sy1 = Math.min(3, Math.floor((y1 - 1) / (64 * s)))
          const sz0 = Math.max(0, Math.floor(z0 / (64 * s))), sz1 = Math.min(3, Math.floor((z1 - 1) / (64 * s)))
          for (let sy = sy0; sy <= sy1; sy++)
            for (let sz = sz0; sz <= sz1; sz++)
              for (let sx = sx0; sx <= sx1; sx++) {
                const k = keyOf(sx, sy, sz)
                if (!sectors.has(k)) sectors.set(k, new Uint16Array(64 * 64 * 64))
              }
        }
        for (const [k, arr] of sectors) {
          const sx = k & 3, sz = (k >> 2) & 3, sy = (k >> 4) & 3
          let any = false
          for (let ly = 0; ly < 64; ly++) {
            const y = sy * 64 + ly
            for (let lz = 0; lz < 64; lz++) {
              const z = sz * 64 + lz
              const row = (ly * 64 + lz) * 64
              for (let lx = 0; lx < 64; lx++) {
                const kind = cellKindAt(sx * 64 + lx, y, z, L)
                if (kind) { arr[row + lx] = kind; any = true }
              }
            }
          }
          if (!any) continue
          const enc = pages.put(arr, [sx + L * 4, sy, sz])
          if (!enc) continue
          const slot = sx + 4 * (sz + 4 * sy)
          top[base + slot] = enc.root
          if (slot < 32) top[base + SLOTS] |= (1 << slot) >>> 0
          else top[base + SLOTS + 1] |= (1 << (slot - 32)) >>> 0
          const topY = sy * 64 + enc.high
          const colIdx = base + ROOFS_OFF + sx + 4 * sz
          if (topY > topI32[colIdx]) topI32[colIdx] = topY
          if (topY > maxRoof) maxRoof = topY
        }
        topI32[base + BLOCK_ROOFS_OFF] = maxRoof
        levelStates[L].roof = maxRoof * s
        levelStates[L].roofs = [maxRoof * s, maxRoof * s, maxRoof * s, maxRoof * s]
      }
      pages.flush((at, words) => device.queue.writeBuffer(poolBuffer, at * 4, words))
      device.queue.writeBuffer(topBuffer, 0, top)

      const W = 256, H = 144
      const m = await marcher(device, fmt, world, false, false, [W, H])
      const target = gpuMod.offscreen(gpu, [W, H], fmt)
      const bpr = Math.ceil((W * 16) / 256) * 256
      const readBuf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

      const views = [
        { name: 'street-axis-L0', eye: [42, 18, 95], target: [128, 42, 115] },
        { name: 'street-turned-L0', eye: [108, 16, 195], target: [80, 42, 135] },
        { name: 'air-flat-roofs-L0-L1', eye: [20, 210, 220], target: [180, 95, 165] },
        { name: 'air-cascade-L0-L3', eye: [40, 260, 40], target: [460, 120, 310] },
      ]

      let totalHits = 0, totalBad = 0
      const levelsHit = new Set()
      for (const v of views) {
        for (let j = 0; j < 6; j++) {
          const jx = ((j * 0.6180339) % 1) - 0.5
          const jy = ((j * 0.3819660) % 1) - 0.5
          const cam = lookAt(
            [v.eye[0] + jx * 2.1, v.eye[1] + jy * 1.5, v.eye[2] + (jx - jy) * 1.3],
            v.target,
          )
          const enc = device.createCommandEncoder()
          m.draw(enc, target, cam, { sun: [0.5, 0.7, 0.5], time: j * 0.1, jitter: [jx, jy] })
          enc.copyTextureToBuffer({ texture: m.vis0Texture }, { buffer: readBuf, bytesPerRow: bpr }, [W, H])
          device.queue.submit([enc.finish()])
          await readBuf.mapAsync(GPUMapMode.READ)
          const raw = new Uint32Array(readBuf.getMappedRange())
          const rawI = new Int32Array(raw.buffer)
          const stride = bpr >> 2
          for (let py = 0; py < H; py++) {
            for (let px = 0; px < W; px++) {
              const idx = py * stride + px * 4
              const w = raw[idx + 3]
              if (((w >>> 23) & 1) === 0) continue
              totalHits++
              const L = (w >>> 16) & 15
              const face = (w >>> 20) & 7
              levelsHit.add(L)
              const x = rawI[idx], y = rawI[idx + 1], z = rawI[idx + 2]
              if (face === 0) { totalBad++; continue }
              const d = faceDir[face]
              if (cellKindAt(x + d[0], y + d[1], z + d[2], L) !== 0) totalBad++
            }
          }
          readBuf.unmap()
        }
      }

      // 4c. Fine quarter-cell exit check: verify shipped finer() r.leave never overshoots a neighbor cell boundary.
      const fineTestShader = /* wgsl */ `
        const UNIFORM = 0x80000000u;
        struct Level { boxMin: vec3f, scale: f32, boxSize: vec3f, pad0: f32, cells: vec3i, pad1: i32 }
        struct G { level: array<Level, 1> }
        struct Hit { t: f32, kind: u32, n: vec3f, level: u32, cell: vec3i, left: bool, out: f32 }
        var<private> work: u32 = 0u;
        @group(0) @binding(0) var<uniform> g: G;
        @group(0) @binding(1) var<storage, read> pool: array<u32>;
        @group(0) @binding(2) var<storage, read_write> outBad: array<u32>;
        fn sectorOf(c: vec3i, L: u32) -> u32 { return 1u; }
        fn fineWord(entry: u32, c: vec3i) -> u32 { return 1u; }
        fn leafFineBlock(word: u32) -> u32 { return 0u; }
        ${fineWgsl}
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3u) {
          let i = gid.x;
          if (i >= 128u) { return; }
          // Grazing rays entering empty fine cell (15, 19, 10) across -X very close to y=20 (0.0005 cells away!)
          // exit across +Y into (15, 20, 10) right before x=16: r.leave MUST stay in x=15 (never overshoot into x=16).
          let fracY = 0.9985 + f32(i) * (0.0014 / 128.0);
          let rd = normalize(vec3f(0.95, 0.12, 0.03));
          // Start at x=14 so the ray crosses x=15 (entering cell (15,19,10)) at y = 19 + fracY (just below y=20),
          // then exits cell (15,19,10) across +Y into (15,20,10) right before x=16.
          let ro = vec3f(14.0, 19.0 + fracY - rd.y / rd.x, 10.25);
          let tEnter = (15.0 - ro.x) / rd.x;
          var h: Hit;
          h.t = tEnter; h.kind = 73u; h.n = vec3f(-1.0, 0.0, 0.0); h.level = 0u; h.cell = vec3i(15, 19, 10);
          let f = finer(ro, rd, h);
          let pLeave = ro + rd * f.leave;
          let cLeave = vec3i(floor(pLeave));
          let expect = vec3i(15, 19, 10) + select(select(vec3i(0, 0, 1), vec3i(0, 1, 0), abs(f.side.y) > 0.5), vec3i(1, 0, 0), abs(f.side.x) > 0.5);
          outBad[i] = u32(any(cLeave != expect));
        }
      `
      const fMod = device.createShaderModule({ code: fineTestShader })
      const fPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: fMod, entryPoint: 'main' } })
      const fG = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(fG, 0, new Float32Array([0, 0, 0, 1, 64, 64, 64, 0, 0, 0, 0, 0]))
      const fPool = device.createBuffer({ size: 64, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const fOut = device.createBuffer({ size: 512, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const fRead = device.createBuffer({ size: 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const fEnc = device.createCommandEncoder()
      const fPass = fEnc.beginComputePass()
      fPass.setPipeline(fPipe)
      fPass.setBindGroup(0, device.createBindGroup({
        layout: fPipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: fG } }, { binding: 1, resource: { buffer: fPool } }, { binding: 2, resource: { buffer: fOut } }],
      }))
      fPass.dispatchWorkgroups(2)
      fPass.end()
      fEnc.copyBufferToBuffer(fOut, 0, fRead, 0, 512)
      device.queue.submit([fEnc.finish()])
      await fRead.mapAsync(GPUMapMode.READ)
      const fineBad = Array.from(new Uint32Array(fRead.getMappedRange())).reduce((a, b) => a + b, 0)
      fRead.unmap()
      for (const b of [fG, fPool, fOut, fRead, readBuf, poolBuffer, topBuffer]) b.destroy()

      return { totalHits, totalBad, levelsHit: Array.from(levelsHit).sort(), fineBad }
    }, { fineWgsl: fineCellWgsl(16).FINE })
    check(pinholeReport.totalHits > 200000 && pinholeReport.levelsHit.length >= 3 && pinholeReport.totalBad === 0,
      `paged march/cs_vis_flat L0..L3 zero solid-across-face hits (${pinholeReport.totalBad}/${pinholeReport.totalHits} bad across levels [${pinholeReport.levelsHit.join(',')}])`)
    check(pinholeReport.fineBad === 0,
      `finer() quarter-cell exit never overshoots adjacent cell boundary (${pinholeReport.fineBad}/128 bad)`)
  } finally {
    await pBrowser.close()
    appServer.stop()
  }
}

console.log(failures.length ? `\n${failures.length} FAILED` : '\nfar walls: all checks passed')
process.exit(failures.length ? 1 : 0)
