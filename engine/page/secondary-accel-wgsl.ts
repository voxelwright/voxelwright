// Phase 6 (#1768): 6-Axis Asymmetric Axis-Aligned Distance Field (NAADF, Ulschmid et al. EG 2026)
// + Cascade Brick Occupancy Acceleration for incoherent secondary rays (GI, reflections, AO, ReSTIR).
//
// Plane 3 ephemeral derived cache: never persisted, never networked, rebuildable from Plane 1 4^3
// brick occupancy in 3 separable compute sweeps (X -> Y -> Z), strictly conservative (never skips
// newly occupied solid geometry), and gracefully falls back to 1-brick DDA whenever VALID == 0.
//
// Packed 32-bit NAADF word layout (4 bytes per brick):
//   bits [0..4]   nx (0..31 empty bricks strictly in -X)
//   bits [5..9]   px (0..31 empty bricks strictly in +X)
//   bits [10..14] ny (0..31 empty bricks strictly in -Y)
//   bits [15..19] py (0..31 empty bricks strictly in +Y)
//   bits [20..24] nz (0..31 empty bricks strictly in -Z)
//   bits [25..29] pz (0..31 empty bricks strictly in +Z)
//   bit  30       NAADF_OCC_BIT   (1 = brick has >= 1 solid voxel)
//   bit  31       NAADF_VALID_BIT (1 = distances valid; 0 = invalidated, fall back to direct brick check)

export const NAADF_DIM_X = 64
export const NAADF_DIM_Y = 32
export const NAADF_DIM_Z = 64
export const NAADF_BRICKS_PER_CASCADE = NAADF_DIM_X * NAADF_DIM_Y * NAADF_DIM_Z // 131,072
export const NAADF_OCC_BIT = 0x40000000
export const NAADF_VALID_BIT = 0x80000000

/** Shared WGSL packing/unpacking and conservative 6-axis AABB exit stepping for NAADF acceleration. */
export const NAADF_COMMON_WGSL = /* wgsl */ `
const NAADF_DIM = vec3u(64u, 32u, 64u);
const NAADF_DIM_I = vec3i(64, 32, 64);
const NAADF_CASCADE_STRIDE: u32 = 131072u;
const NAADF_OCC_BIT: u32 = 0x40000000u;
const NAADF_VALID_BIT: u32 = 0x80000000u;

struct NaadfBox {
  nx: u32,
  px: u32,
  ny: u32,
  py: u32,
  nz: u32,
  pz: u32,
  occupied: bool,
  valid: bool,
}

fn naadfIndex(c: vec3u, cascadeIdx: u32) -> u32 {
  return cascadeIdx * NAADF_CASCADE_STRIDE + c.x + 64u * (c.z + 64u * c.y);
}

fn naadfPack(nx: u32, px: u32, ny: u32, py: u32, nz: u32, pz: u32, occ: bool, valid: bool) -> u32 {
  return (min(nx, 31u))
    | (min(px, 31u) << 5u)
    | (min(ny, 31u) << 10u)
    | (min(py, 31u) << 15u)
    | (min(nz, 31u) << 20u)
    | (min(pz, 31u) << 25u)
    | select(0u, NAADF_OCC_BIT, occ)
    | select(0u, NAADF_VALID_BIT, valid);
}

fn naadfUnpack(word: u32) -> NaadfBox {
  return NaadfBox(
    word & 31u,
    (word >> 5u) & 31u,
    (word >> 10u) & 31u,
    (word >> 15u) & 31u,
    (word >> 20u) & 31u,
    (word >> 25u) & 31u,
    (word & NAADF_OCC_BIT) != 0u,
    (word & NAADF_VALID_BIT) != 0u,
  );
}

// Computes conservative exit t (in brick units along rd) out of the guaranteed-empty 6-axis AABB
// [b - (nx, ny, nz), b + (px, py, pz) + 1] inside cascade-local coordinates.
struct NaadfStep {
  tExit: f32,
  exitAxis: u32, // 0=X, 1=Y, 2=Z
  nextBrick: vec3i,
}

fn naadfExitEmptyBox(
  roLocal: vec3f,
  rd: vec3f,
  invRd: vec3f,
  b: vec3i,
  box: NaadfBox,
  curT: f32,
) -> NaadfStep {
  let bMinI = b - vec3i(i32(box.nx), i32(box.ny), i32(box.nz));
  let bMaxI = b + vec3i(i32(box.px), i32(box.py), i32(box.pz));
  let bMin = vec3f(bMinI);
  let bMax = vec3f(bMaxI + vec3i(1));
  let exitPlane = select(bMin, bMax, rd >= vec3f(0.0));
  let axisOn = abs(rd) >= vec3f(1e-6);
  let tAxes = select(vec3f(1e20), (exitPlane - roLocal) * invRd, axisOn);

  var tNext = tAxes.x;
  var axis = 0u;
  if (tAxes.y < tNext) {
    tNext = tAxes.y;
    axis = 1u;
  }
  if (tAxes.z < tNext) {
    tNext = tAxes.z;
    axis = 2u;
  }
  let tSafe = max(tNext, curT);
  // Exact plane intersection without off-axis bias so grazing rays near corners never skip adjacent solid bricks (#1768).
  let pExit = roLocal + rd * tSafe;
  var nb = clamp(vec3i(floor(pExit)), bMinI, bMaxI);
  if (axis == 0u) {
    nb.x = select(bMinI.x - 1, bMaxI.x + 1, rd.x >= 0.0);
  } else if (axis == 1u) {
    nb.y = select(bMinI.y - 1, bMaxI.y + 1, rd.y >= 0.0);
  } else {
    nb.z = select(bMinI.z - 1, bMaxI.z + 1, rd.z >= 0.0);
  }
  return NaadfStep(tSafe, axis, nb);
}
`

/**
 * Compute shader module for building, sweeping, and invalidating the 6-axis NAADF cascade buffer.
 * Entry points:
 *   1. `cs_naadf_from_brick_occ`: seeds brick occupancy from a dense 64-bit (`vec2u`) brick occupancy array.
 *   2. `cs_naadf_sweep_x`: exact 1D empty run lengths along -X/+X (per (y, z) row).
 *   3. `cs_naadf_sweep_y`: conservative 2D empty rectangle expansion along -Y/+Y (per (x, z) column).
 *   4. `cs_naadf_sweep_z`: conservative 3D max-volume empty box expansion along -Z/+Z (per (x, y) line).
 *   5. `cs_naadf_invalidate_box`: clears VALID bit inside an edited brick AABB for fail-safe fallback.
 */
export const NAADF_BUILD_WGSL = /* wgsl */ `
${NAADF_COMMON_WGSL}

struct NaadfBuildParams {
  // x: cascadeIdx (0..1), y: flags, z: minX, w: maxX (inclusive for invalidate)
  info0: vec4i,
  // x: minY, y: maxY, z: minZ, w: maxZ (inclusive for invalidate)
  info1: vec4i,
}

@group(0) @binding(0) var<uniform> bp: NaadfBuildParams;
// Packed 2-word 64-bit brick occupancy (occ_lo, occ_hi) per brick in the cascade.
@group(0) @binding(1) var<storage, read> brickOccIn: array<vec2u>;
// Scratch buffer A (X sweep output) and B (Y sweep output), and final NAADF buffer.
@group(0) @binding(2) var<storage, read_write> naadfScratchA: array<u32>;
@group(0) @binding(3) var<storage, read_write> naadfScratchB: array<u32>;
@group(0) @binding(4) var<storage, read_write> naadfOut: array<u32>;

// Pass 1: Read 64-bit brick occupancy and sweep along X in one fused pass (0 extra barrier!).
// Dispatch: (1, ceil(32 / 8), ceil(64 / 8)) = (1, 4, 8)
@compute @workgroup_size(1, 8, 8)
fn cs_naadf_sweep_x(@builtin(global_invocation_id) gid: vec3u) {
  let y = gid.y;
  let z = gid.z;
  if (y >= NAADF_DIM.y || z >= NAADF_DIM.z) { return; }
  let cIdx = u32(max(bp.info0.x, 0));
  let rowBase = cIdx * NAADF_CASCADE_STRIDE + 64u * (z + 64u * y);

  // Forward pass (+X): compute nx = empty bricks strictly to the left.
  var run: u32 = 0u;
  for (var x = 0u; x < 64u; x++) {
    let idx = rowBase + x;
    let occ = brickOccIn[idx];
    if ((occ.x | occ.y) != 0u) {
      naadfScratchA[idx] = NAADF_OCC_BIT | NAADF_VALID_BIT;
      run = 0u;
    } else {
      naadfScratchA[idx] = min(run, 31u) | NAADF_VALID_BIT;
      run += 1u;
    }
  }
  // Backward pass (-X): compute px = empty bricks strictly to the right.
  run = 0u;
  for (var xi = 63; xi >= 0; xi--) {
    let idx = rowBase + u32(xi);
    let w = naadfScratchA[idx];
    if ((w & NAADF_OCC_BIT) != 0u) {
      run = 0u;
    } else {
      let nx = w & 31u;
      let px = min(run, 31u);
      naadfScratchA[idx] = nx | (px << 5u) | NAADF_VALID_BIT;
      run += 1u;
    }
  }
}

// Pass 2: Expand conservative 2D empty rectangles along Y.
// Shared memory: 8 * 8 = 64 threads * 32 u32 = 2048 u32 = 8 KiB (well within 16 KiB WebGPU baseline).
var<workgroup> wgColY: array<u32, 2048>;

// Dispatch: (ceil(64 / 8), 1, ceil(64 / 8)) = (8, 1, 8)
@compute @workgroup_size(8, 1, 8)
fn cs_naadf_sweep_y(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let x = gid.x;
  let z = gid.z;
  if (x >= NAADF_DIM.x || z >= NAADF_DIM.z) { return; }
  let cIdx = u32(max(bp.info0.x, 0));
  let baseXZ = cIdx * NAADF_CASCADE_STRIDE + x + 64u * z;
  let lane = lid.z * 8u + lid.x;
  let smBase = lane * 32u;

  for (var y = 0u; y < 32u; y++) {
    wgColY[smBase + y] = naadfScratchA[baseXZ + y * 4096u];
  }

  for (var y = 0u; y < 32u; y++) {
    let w0 = wgColY[smBase + y];
    let dstIdx = baseXZ + y * 4096u;
    if ((w0 & NAADF_OCC_BIT) != 0u) {
      naadfScratchB[dstIdx] = NAADF_OCC_BIT | NAADF_VALID_BIT;
      continue;
    }
    var curNx = w0 & 31u;
    var curPx = (w0 >> 5u) & 31u;
    var bestNx = curNx;
    var bestPx = curPx;
    var bestNy = 0u;
    var bestPy = 0u;
    var bestArea = (curNx + curPx + 1u);

    var ny = 0u;
    var py = 0u;
    var canDown = true;
    var canUp = true;
    for (var step = 0u; step < 31u; step++) {
      if (!canDown && !canUp) { break; }
      var grew = false;
      if (canUp && (y + py + 1u) < 32u && py < 31u) {
        let wu = wgColY[smBase + y + py + 1u];
        if ((wu & NAADF_OCC_BIT) != 0u) {
          canUp = false;
        } else {
          let uNx = min(curNx, wu & 31u);
          let uPx = min(curPx, (wu >> 5u) & 31u);
          let areaU = (uNx + uPx + 1u) * (ny + py + 2u);
          if (areaU >= bestArea) {
            py += 1u;
            curNx = uNx;
            curPx = uPx;
            bestNx = curNx;
            bestPx = curPx;
            bestNy = ny;
            bestPy = py;
            bestArea = areaU;
            grew = true;
          } else {
            canUp = false;
          }
        }
      } else {
        canUp = false;
      }

      if (canDown && y > ny && ny < 31u) {
        let wd = wgColY[smBase + (y - ny - 1u)];
        if ((wd & NAADF_OCC_BIT) != 0u) {
          canDown = false;
        } else {
          let dNx = min(curNx, wd & 31u);
          let dPx = min(curPx, (wd >> 5u) & 31u);
          let areaD = (dNx + dPx + 1u) * (ny + py + 2u);
          if (areaD >= bestArea) {
            ny += 1u;
            curNx = dNx;
            curPx = dPx;
            bestNx = curNx;
            bestPx = curPx;
            bestNy = ny;
            bestPy = py;
            bestArea = areaD;
            grew = true;
          } else {
            canDown = false;
          }
        }
      } else {
        canDown = false;
      }
      if (!grew) { break; }
    }

    naadfScratchB[dstIdx] = naadfPack(bestNx, bestPx, bestNy, bestPy, 0u, 0u, false, true);
  }
}

// Pass 3: Expand conservative 3D max-volume empty AABBs along Z.
// Shared memory: 4 * 8 = 32 threads * 64 u32 = 2048 u32 = 8 KiB (well within 16 KiB baseline).
var<workgroup> wgLineZ: array<u32, 2048>;

// Dispatch: (ceil(64 / 4), ceil(32 / 8), 1) = (16, 4, 1)
@compute @workgroup_size(4, 8, 1)
fn cs_naadf_sweep_z(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let x = gid.x;
  let y = gid.y;
  if (x >= NAADF_DIM.x || y >= NAADF_DIM.y) { return; }
  let cIdx = u32(max(bp.info0.x, 0));
  let baseXY = cIdx * NAADF_CASCADE_STRIDE + x + y * 4096u;
  let lane = lid.y * 4u + lid.x;
  let smBase = lane * 64u;

  for (var z = 0u; z < 64u; z++) {
    wgLineZ[smBase + z] = naadfScratchB[baseXY + z * 64u];
  }

  for (var z = 0u; z < 64u; z++) {
    let w0 = wgLineZ[smBase + z];
    let dstIdx = baseXY + z * 64u;
    if ((w0 & NAADF_OCC_BIT) != 0u) {
      naadfOut[dstIdx] = NAADF_OCC_BIT | NAADF_VALID_BIT;
      continue;
    }
    var curNx = w0 & 31u;
    var curPx = (w0 >> 5u) & 31u;
    var curNy = (w0 >> 10u) & 31u;
    var curPy = (w0 >> 15u) & 31u;

    var bestNx = curNx;
    var bestPx = curPx;
    var bestNy = curNy;
    var bestPy = curPy;
    var bestNz = 0u;
    var bestPz = 0u;
    var bestVol = (curNx + curPx + 1u) * (curNy + curPy + 1u);

    var nz = 0u;
    var pz = 0u;
    var canBack = true;
    var canFwd = true;
    for (var step = 0u; step < 31u; step++) {
      if (!canBack && !canFwd) { break; }
      var grew = false;
      if (canFwd && (z + pz + 1u) < 64u && pz < 31u) {
        let wf = wgLineZ[smBase + z + pz + 1u];
        if ((wf & NAADF_OCC_BIT) != 0u) {
          canFwd = false;
        } else {
          let fNx = min(curNx, wf & 31u);
          let fPx = min(curPx, (wf >> 5u) & 31u);
          let fNy = min(curNy, (wf >> 10u) & 31u);
          let fPy = min(curPy, (wf >> 15u) & 31u);
          let volF = (fNx + fPx + 1u) * (fNy + fPy + 1u) * (nz + pz + 2u);
          if (volF >= bestVol) {
            pz += 1u;
            curNx = fNx; curPx = fPx; curNy = fNy; curPy = fPy;
            bestNx = curNx; bestPx = curPx; bestNy = curNy; bestPy = curPy;
            bestNz = nz; bestPz = pz;
            bestVol = volF;
            grew = true;
          } else {
            canFwd = false;
          }
        }
      } else {
        canFwd = false;
      }

      if (canBack && z > nz && nz < 31u) {
        let wb = wgLineZ[smBase + (z - nz - 1u)];
        if ((wb & NAADF_OCC_BIT) != 0u) {
          canBack = false;
        } else {
          let bNx = min(curNx, wb & 31u);
          let bPx = min(curPx, (wb >> 5u) & 31u);
          let bNy = min(curNy, (wb >> 10u) & 31u);
          let bPy = min(curPy, (wb >> 15u) & 31u);
          let volB = (bNx + bPx + 1u) * (bNy + bPy + 1u) * (nz + pz + 2u);
          if (volB >= bestVol) {
            nz += 1u;
            curNx = bNx; curPx = bPx; curNy = bNy; curPy = bPy;
            bestNx = curNx; bestPx = curPx; bestNy = curNy; bestPy = curPy;
            bestNz = nz; bestPz = pz;
            bestVol = volB;
            grew = true;
          } else {
            canBack = false;
          }
        }
      } else {
        canBack = false;
      }
      if (!grew) { break; }
    }

    naadfOut[dstIdx] = naadfPack(bestNx, bestPx, bestNy, bestPy, bestNz, bestPz, false, true);
  }
}

// Pass 4: Fail-safe conservative invalidation: clears NAADF_VALID_BIT on every brick whose cached
// 6-axis empty jump box overlaps the mutated AABB [minB, maxB] (as well as bricks inside [minB, maxB]),
// so no neighboring empty jump box can ever skip newly occupied geometry (#1768).
@compute @workgroup_size(4, 4, 4)
fn cs_naadf_invalidate_box(@builtin(global_invocation_id) gid: vec3u) {
  if (any(gid >= NAADF_DIM)) { return; }
  let cIdx = u32(max(bp.info0.x, 0));
  let idx = naadfIndex(gid, cIdx);
  let word = naadfOut[idx];
  if ((word & NAADF_VALID_BIT) == 0u) { return; }
  let p = vec3i(gid);
  let minB = vec3i(bp.info0.z, bp.info1.x, bp.info1.z);
  let maxB = vec3i(bp.info0.w, bp.info1.y, bp.info1.w);
  let nb = naadfUnpack(word);
  let boxMin = select(p - vec3i(i32(nb.nx), i32(nb.ny), i32(nb.nz)), p, nb.occupied);
  let boxMax = select(p + vec3i(i32(nb.px), i32(nb.py), i32(nb.pz)), p, nb.occupied);
  if (all(boxMax >= minB) && all(boxMin <= maxB)) {
    naadfOut[idx] = word & ~NAADF_VALID_BIT;
  }
}
`
