// Shared 4x4x4 paged-brick occupancy bitmask lookup and DDA traversal WGSL (#1883).
// Single owner imported by both `secondary-rays-wgsl.ts` and `sharc-gi-wgsl.ts` so the
// inner 4^3 brick ray-marching kernel cannot drift between secondary-ray and SHaRC passes.

export const PAGED_BRICK_TRACE_4X4X4_WGSL = /* wgsl */ `
fn hasBrickVoxel(occ: vec2u, lx: u32, ly: u32, lz: u32) -> bool {
  let bit = lx + 4u * lz + 16u * ly;
  return ((select(occ.x, occ.y, bit >= 32u) >> (bit & 31u)) & 1u) != 0u;
}

struct BrickRayHit {
  hit: bool,
  tCells: f32,
  normal: vec3f,
  steps: u32,
  voxel: vec3i,
}

fn axisNormal(axis: u32, rd: vec3f) -> vec3f {
  if (axis == 0u) { return vec3f(select(1.0, -1.0, rd.x >= 0.0), 0.0, 0.0); }
  if (axis == 1u) { return vec3f(0.0, select(1.0, -1.0, rd.y >= 0.0), 0.0); }
  return vec3f(0.0, 0.0, select(1.0, -1.0, rd.z >= 0.0));
}

fn traceSingleBrick4x4x4(
  roLocal: vec3f,
  rd: vec3f,
  invRd: vec3f,
  b: vec3i,
  tEnterBrick: f32,
  maxTBrick: f32,
  occ: vec2u,
  initAxis: u32,
) -> BrickRayHit {
  let bMin = vec3f(b);
  let pIn = clamp((roLocal + rd * tEnterBrick - bMin) * 4.0, vec3f(0.0), vec3f(3.9995));
  var cell = vec3i(floor(pIn));
  let stepDir = select(vec3i(-1), vec3i(1), rd >= vec3f(0.0));
  let ahead = select(vec3f(0.0), vec3f(1.0), rd >= vec3f(0.0));
  let axisOn = abs(rd) >= vec3f(1e-6);
  // Distance in brick units from roLocal to the next sub-voxel face inside this 4^3 brick.
  var tSide = select(
    vec3f(1e20),
    (bMin + (vec3f(cell) + ahead) * 0.25 - roLocal) * invRd,
    axisOn,
  );
  let tDelta = select(vec3f(1e20), abs(invRd) * 0.25, axisOn);
  var tCur = tEnterBrick;
  var curAxis = initAxis;

  for (var s = 0u; s < 12u; s++) {
    if (tCur > maxTBrick) { break; }
    if (hasBrickVoxel(occ, u32(cell.x), u32(cell.y), u32(cell.z))) {
      return BrickRayHit(true, tCur, axisNormal(curAxis, rd), s + 1u, b * 4 + cell);
    }
    if (tSide.x <= tSide.y && tSide.x <= tSide.z) {
      tCur = tSide.x;
      tSide.x += tDelta.x;
      cell.x += stepDir.x;
      curAxis = 0u;
    } else if (tSide.y <= tSide.z) {
      tCur = tSide.y;
      tSide.y += tDelta.y;
      cell.y += stepDir.y;
      curAxis = 1u;
    } else {
      tCur = tSide.z;
      tSide.z += tDelta.z;
      cell.z += stepDir.z;
      curAxis = 2u;
    }
    if (any(cell < vec3i(0)) || any(cell >= vec3i(4))) { break; }
  }
  return BrickRayHit(false, tCur, vec3f(0.0), 0u, vec3i(0));
}
`
