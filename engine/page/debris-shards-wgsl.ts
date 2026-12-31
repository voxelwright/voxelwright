// Deterministic WGSL shaders for Phase 4C 3D instanced chipped GPU debris shards (#1778, #1883).
import { LOCAL_LIGHTS_STRUCT, localLightsEval } from './lights.ts'
import { pagedWgsl } from './paged-bricks-wgsl.ts'

const SHARD_SHARED_WGSL = /* wgsl */ `
struct DebrisShard {
  posAge: vec4f,   // xyz = anchor-relative world pos (cells), w = age (s; < 0 fresh)
  velLife: vec4f,  // xyz = velocity (cells/s), w = total lifetime (s; <= 0 dead)
  quat: vec4f,     // xyzw = unit orientation quaternion
  packed: vec4u,   // x = SurfaceAttr (32-bit), y = pack2x16f(scale, restAge), z = pack4x8snorm(omega/20, 0), w = meshId(3b) | seed(8b<<8) | restFlag(1b<<16) | fadeTenths(8b<<20)
}

struct ShardUniforms {
  eyeDt: vec4f,        // xyz = anchor-rel eye, w = dt
  rightAspect: vec4f,  // xyz = right, w = aspect
  upTanHalf: vec4f,    // xyz = up, w = tanHalfY
  forwardNear: vec4f,  // xyz = forward, w = clipNear
  sunDay: vec4f,       // xyz = sunDir, w = day
  sunUAndFar: vec4f,   // xyz = sunU, w = sunFar
  sunVAndScale: vec4f, // xyz = sunV, w = sunScale
  sunMapParams: vec4f, // x = baseU, y = baseV, z = sunSide, w = sunAroundTexels
  sunLightCol: vec4f,  // rgb = linear HDR sun color, w = sunLayer + (sunEnabled * 256.0)
  simParams: vec4f,    // x = gravity, y = groundY (anchor-rel), z = restSpeedThresh, w = time
  renderParams: vec4f, // x = viewportW, y = viewportH, z = clipFar, w = minPixelSize
  counts: vec4u,       // x = capacity, y = capacityMask, z = spawnCount, w = flags (1:ground,2:screen,4:frustum,8:voxel,32:subpixelCull)
  planes: array<vec4f, 6>,
  anchorShift: vec4f,  // xyz = prevAnchor - curAnchor, w = 0
  voxelOrigin: vec4i,  // xyz = l0Origin - curAnchor, w = slots
  voxelBox: vec4u,     // xyz = grid * 64, w = 0
  voxelWrap: vec4u,    // xyz = l0Wrap, w = 0
  voxelGrid: vec4u,    // xyz = l0Grid, w = 0
  sunDrawn0: vec4u,    // low 128-bit drawn-tile validity mask for sunMap
  sunDrawn1: vec4u,    // high 128-bit drawn-tile validity mask for sunMap
  nightFill: vec4f,    // rgb = the march's night fill (overlayAmbient), w = 0
}

fn linearizeShardDepth(rawD: f32, nearZ: f32, farZ: f32) -> f32 {
  if (rawD <= 0.0) { return farZ; }
  return min(nearZ / rawD, farZ);
}

fn shardQuatMul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  );
}

fn shardQuatRotate(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
`

function buildShardComputeWgsl(useSubgroups: boolean): string {
  const header = useSubgroups ? 'enable subgroups;\n' : ''
  const sharedDecl = useSubgroups
    ? ''
    : `
var<workgroup> wgVisibleCount: atomic<u32>;
var<workgroup> wgBaseSlot: u32;
`
  const compactBlock = useSubgroups
    ? /* wgsl */ `
  let ballot = subgroupBallot(visible);
  let sgCount = subgroupAdd(select(0u, 1u, visible));
  let sgOffset = subgroupExclusiveAdd(select(0u, 1u, visible));
  let isLeader = subgroupElect();
  var sgBase = 0u;
  if (isLeader && any(ballot != vec4u(0u))) {
    sgBase = atomicAdd(&drawArgs.instanceCount, sgCount);
  }
  let baseSlot = subgroupBroadcastFirst(sgBase);
  if (visible) {
    visibleShards[baseSlot + sgOffset] = idx;
  }
`
    : /* wgsl */ `
  if (lid.x == 0u) {
    atomicStore(&wgVisibleCount, 0u);
  }
  workgroupBarrier();

  var localOffset = 0u;
  if (visible) {
    localOffset = atomicAdd(&wgVisibleCount, 1u);
  }
  workgroupBarrier();

  if (lid.x == 0u) {
    let total = atomicLoad(&wgVisibleCount);
    if (total > 0u) {
      wgBaseSlot = atomicAdd(&drawArgs.instanceCount, total);
    }
  }
  workgroupBarrier();

  if (visible) {
    visibleShards[wgBaseSlot + localOffset] = idx;
  }
`

  return /* wgsl */ `${header}
${SHARD_SHARED_WGSL}

struct ShardSimState {
  spawnCursor: atomic<u32>,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

struct DrawIndexedIndirectArgs {
  indexCount: u32,
  instanceCount: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
}

@group(0) @binding(0) var<uniform> u: ShardUniforms;
@group(0) @binding(1) var<storage, read_write> shards: array<DebrisShard>;
@group(0) @binding(2) var<storage, read> shardSpawns: array<DebrisShard>;
@group(0) @binding(3) var<storage, read_write> simState: ShardSimState;
@group(0) @binding(4) var<storage, read_write> visibleShards: array<u32>;
@group(0) @binding(5) var<storage, read_write> drawArgs: DrawIndexedIndirectArgs;
@group(0) @binding(6) var depthTex: texture_depth_2d;
@group(0) @binding(7) var<storage, read> voxelPool: array<u32>;
@group(0) @binding(8) var<storage, read> voxelTop: array<u32>;
${sharedDecl}

const VOX_UNIFORM_BIT: u32 = 0x80000000u;

fn voxHasBit64(lo: u32, hi: u32, i: u32) -> bool {
  return ((select(lo, hi, i >= 32u) >> (i & 31u)) & 1u) != 0u;
}

${pagedWgsl('voxelPool')}

fn voxBeforeBit64(lo: u32, hi: u32, i: u32) -> u32 {
  if (i >= 32u) { return countOneBits(lo) + countOneBits(hi & ((1u << (i - 32u)) - 1u)); }
  return countOneBits(lo & ((1u << i) - 1u));
}

fn shardVoxIsSolid(relPos: vec3f) -> bool {
  let c = vec3i(floor(relPos)) - u.voxelOrigin.xyz;
  let boxSize = u.voxelBox.xyz;
  if (any(c < vec3i(0)) || any(c >= vec3i(boxSize))) { return false; }
  let grid = u.voxelGrid.xyz;
  let wrap = u.voxelWrap.xyz;
  let w = (vec3u(c >> vec3u(6u)) + wrap) % max(grid, vec3u(1u));
  let entry = voxelTop[w.x + grid.x * (w.z + grid.z * w.y)];
  if (entry == 0u || entry == 0x80000000u) { return false; }
  var kind = 0u;
  if ((entry & VOX_UNIFORM_BIT) != 0u) {
    kind = entry & 0xffffu;
  } else {
    let rootLo = voxelPool[entry];
    let rootHi = voxelPool[entry + 1u];
    let cm = vec3u(c >> vec3u(4u)) & vec3u(3u);
    let rbit = cm.x + 4u * cm.z + 16u * cm.y;
    if (!voxHasBit64(rootLo, rootHi, rbit)) { return false; }
    let mid = entry + (voxelPool[entry + 2u] & 0xfffffu) + 4u * voxBeforeBit64(rootLo, rootHi, rbit);
    let mInfo = voxelPool[mid + 3u];
    if ((mInfo & VOX_UNIFORM_BIT) != 0u) {
      kind = mInfo & 0xffffu;
    } else {
      let cl = vec3u(c >> vec3u(2u)) & vec3u(3u);
      let midLo = voxelPool[mid];
      let midHi = voxelPool[mid + 1u];
      let mbit = cl.x + 4u * cl.z + 16u * cl.y;
      if (!voxHasBit64(midLo, midHi, mbit)) { return false; }
      let cc = vec3u(c) & vec3u(3u);
      let cell = cc.x + 4u * cc.z + 16u * cc.y;
      let tableAddr = voxelPool[entry + (voxelPool[mid + 2u] & 0x7ffffu)];
      let brickAddr = voxelPool[tableAddr + voxBeforeBit64(midLo, midHi, mbit)];
      let bInfo = voxelPool[brickAddr + 3u];
      if ((bInfo & VOX_UNIFORM_BIT) != 0u) {
        kind = bInfo & 0xffffu;
      } else {
        if (!voxHasBit64(voxelPool[brickAddr], voxelPool[brickAddr + 1u], cell)) { return false; }
        // Decode the exact occupied cell's Kind via shared pagedKind() so mixed water+solid bricks collide accurately (#1778).
        kind = pagedKind(brickAddr, cell);
      }
    }
  }
  let mat = kind & 15u;
  return kind != 0u && mat != 5u;
}

// The sector \`relPos\` is in, as the top table says it: 0 when it is not loaded, or outside the paged box.
fn shardVoxSector(relPos: vec3f) -> u32 {
  let c = vec3i(floor(relPos)) - u.voxelOrigin.xyz;
  if (any(c < vec3i(0)) || any(c >= vec3i(u.voxelBox.xyz))) { return 0u; }
  let grid = u.voxelGrid.xyz;
  let w = (vec3u(c >> vec3u(6u)) + u.voxelWrap.xyz) % max(grid, vec3u(1u));
  return voxelTop[w.x + grid.x * (w.z + grid.z * w.y)];
}

// Just under a shard that lies: what must be solid for it to lie there.
fn shardUnder(pos: vec3f, scale: f32) -> vec3f {
  return pos - vec3f(0.0, scale * 0.5 + 0.7, 0.0);
}

// The picture's own pixels: while the resolution is lowered it is drawn in the top left corner of a larger texture.
fn shardSceneDims() -> vec2i {
  return clamp(vec2i(u.renderParams.xy), vec2i(1), max(vec2i(textureDimensions(depthTex)), vec2i(1)));
}

fn shardScenePixel(ndc: vec2f, dims: vec2i) -> vec2i {
  return clamp(
    vec2i(i32((ndc.x * 0.5 + 0.5) * f32(dims.x)), i32((0.5 - ndc.y * 0.5) * f32(dims.y))),
    vec2i(0),
    dims - vec2i(1),
  );
}

// Does it lie on something drawn that is no voxel, as a car's roof? The point under it is then hidden a little way behind
// the surface it lies on. Beside a wall or a person that point is in front of them, and nothing holds it.
fn shardHeldByScene(pos: vec3f, scale: f32) -> bool {
  let rel = shardUnder(pos, scale) - u.eyeDt.xyz;
  let z = dot(rel, u.forwardNear.xyz);
  if (z <= u.forwardNear.w) { return false; }
  let ndc = vec2f(
    dot(rel, u.rightAspect.xyz) / (z * u.upTanHalf.w * u.rightAspect.w),
    dot(rel, u.upTanHalf.xyz) / (z * u.upTanHalf.w),
  );
  if (any(abs(ndc) >= vec2f(0.99))) { return false; }
  let rawD = textureLoad(depthTex, shardScenePixel(ndc, shardSceneDims()), 0);
  if (rawD <= 0.0) { return false; }
  let sceneZ = linearizeShardDepth(rawD, u.forwardNear.w, u.renderParams.z);
  return sceneZ < z && z - sceneZ < max(4.0, z * 0.15);
}

fn shardMaterialBounceFriction(mat: u32) -> vec2f {
  // Returns (restitution, tangentialKeep) per voxel material class.
  if (mat == 11u) { return vec2f(0.42, 0.78); } // GLASS: lively bounce, slick slide
  if (mat == 12u) { return vec2f(0.48, 0.72); } // STEEL: metallic clatter
  if (mat == 10u) { return vec2f(0.34, 0.62); } // WOOD: splinter skip
  if (mat == 15u) { return vec2f(0.38, 0.70); } // LAMP / EMBER
  return vec2f(0.24, 0.48);                     // BRICK / CONCRETE / ROCK: heavy rubble thud
}

fn shardInFrustumSphere(center: vec3f, radius: f32) -> bool {
  for (var i = 0u; i < 6u; i++) {
    let pl = u.planes[i];
    if (dot(pl.xyz, center) + pl.w < -radius) {
      return false;
    }
  }
  return true;
}

@compute @workgroup_size(64, 1, 1)
fn cs_shard_spawn(@builtin(global_invocation_id) gid: vec3u) {
  let sIdx = gid.x;
  if (sIdx >= u.counts.z) { return; }
  let slot = atomicAdd(&simState.spawnCursor, 1u) & u.counts.y;
  shards[slot] = shardSpawns[sIdx];
}

@compute @workgroup_size(64, 1, 1)
fn cs_shard_step(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
) {
  let idx = gid.x;
  var visible = false;

  if (idx < u.counts.x) {
    var s = shards[idx];
    let life = s.velLife.w;
    if (life > 0.0) {
      let dt = max(u.eyeDt.w, 0.0);
      let isFresh = s.posAge.w < 0.0;
      let curAge = max(s.posAge.w, 0.0);
      let newAge = curAge + dt;
      if (newAge >= life) {
        s.posAge.w = life;
        s.velLife.w = 0.0;
        shards[idx] = s;
      } else {
        let oldPos = s.posAge.xyz + select(u.anchorShift.xyz, vec3f(0.0), isFresh);
        var pos = oldPos;
        var vel = s.velLife.xyz;
        var q = s.quat;
        let sr = unpack2x16float(s.packed.y);
        let scale = max(sr.x, 0.05);
        var restAge = sr.y;
        var omega = unpack4x8snorm(s.packed.z).xyz * 20.0;
        var restFlag = (s.packed.w >> 16u) & 1u;
        let mat = (s.packed.x >> 16u) & 15u;
        let bf = shardMaterialBounceFriction(mat);
        let restThresh = u.simParams.z;

        if (restFlag == 0u) {
          // Airborne / tumbling integration.
          let slow = exp(-0.18 * dt);
          vel *= slow;
          vel.y += u.simParams.x * dt;
          pos += vel * dt;

          // Quaternion angular integration (first-order exact + renormalize).
          let dq = shardQuatMul(vec4f(omega, 0.0), q) * (0.5 * dt);
          q = normalize(q + dq);

          var hitSurface = false;
          var hitNormal = vec3f(0.0, 1.0, 0.0);

          var hitPlane = false;
          var hitScene = false;

          // 1. Ground plane collision, where there are no voxels to land on. It is as high as the ground under the player
          // and level: down a street from there, shards lay on it in the air (#2590).
          if ((u.counts.w & 9u) == 1u) {
            let floorY = u.simParams.y + scale * 0.45;
            if (pos.y < floorY) {
              pos.y = floorY;
              if (vel.y < 0.0) {
                vel.y = -vel.y * bf.x;
                vel.x *= bf.y;
                vel.z *= bf.y;
                omega = omega * 0.52 + vec3f(vel.z * 0.14, 0.0, -vel.x * 0.14);
                hitSurface = true;
                hitPlane = true;
                hitNormal = vec3f(0.0, 1.0, 0.0);
              }
            }
          }

          // 2. Paged L0 voxel collision.
          if ((u.counts.w & 8u) != 0u) {
            if (shardVoxIsSolid(pos)) {
              let sx = shardVoxIsSolid(vec3f(pos.x, oldPos.y, oldPos.z));
              let sy = shardVoxIsSolid(vec3f(oldPos.x, pos.y, oldPos.z));
              let sz = shardVoxIsSolid(vec3f(oldPos.x, oldPos.y, pos.z));
              var nrm = vec3f(0.0);
              if (sx) { nrm.x = select(1.0, -1.0, vel.x > 0.0); }
              if (sy) { nrm.y = select(1.0, -1.0, vel.y > 0.0); }
              if (sz) { nrm.z = select(1.0, -1.0, vel.z > 0.0); }
              if (dot(nrm, nrm) < 0.25) {
                let d = oldPos - pos;
                let ad = abs(d);
                if (ad.y >= ad.x && ad.y >= ad.z) { nrm = vec3f(0.0, select(1.0, -1.0, d.y < 0.0), 0.0); }
                else if (ad.x >= ad.z) { nrm = vec3f(select(1.0, -1.0, d.x < 0.0), 0.0, 0.0); }
                else { nrm = vec3f(0.0, 0.0, select(1.0, -1.0, d.z < 0.0)); }
              }
              nrm = normalize(nrm);
              pos = oldPos + nrm * 0.18;
              let vn = dot(vel, nrm);
              if (vn < 0.0) {
                let vNorm = nrm * vn;
                let vTang = vel - vNorm;
                vel = vTang * bf.y - vNorm * bf.x;
                omega = omega * 0.50 + cross(nrm, vTang) * 0.12;
              }
              hitSurface = true;
              hitNormal = nrm;
            }
          }

          // 3. Reversed-Z scene depth buffer collision.
          if ((u.counts.w & 2u) != 0u) {
            let rel = pos - u.eyeDt.xyz;
            let zCam = dot(rel, u.forwardNear.xyz);
            let nearZ = u.forwardNear.w;
            let farZ = u.renderParams.z;
            if (zCam > nearZ && zCam < farZ * 0.5) {
              let xCam = dot(rel, u.rightAspect.xyz);
              let yCam = dot(rel, u.upTanHalf.xyz);
              let tanH = u.upTanHalf.w;
              let ndcX = xCam / max(zCam * tanH * u.rightAspect.w, 1e-4);
              let ndcY = yCam / max(zCam * tanH, 1e-4);
              if (abs(ndcX) < 0.99 && abs(ndcY) < 0.99) {
                let dims = shardSceneDims();
                let pix = shardScenePixel(vec2f(ndcX, ndcY), dims);
                let rawD = textureLoad(depthTex, pix, 0);
                if (rawD > 0.0) {
                  let sceneZ = linearizeShardDepth(rawD, nearZ, farZ);
                  let prevZ = dot(oldPos - u.eyeDt.xyz, u.forwardNear.xyz);
                  let thick = max(scale * 2.5, 4.0);
                  if (prevZ <= sceneZ + scale && zCam >= sceneZ - scale * 0.4 && (zCam - sceneZ) < thick) {
                    // Estimate screen-space surface normal from neighbor depth samples.
                    let pixR = min(pix + vec2i(1, 0), dims - vec2i(1));
                    let pixD = min(pix + vec2i(0, 1), dims - vec2i(1));
                    let zR = linearizeShardDepth(textureLoad(depthTex, pixR, 0), nearZ, farZ);
                    let zD = linearizeShardDepth(textureLoad(depthTex, pixD, 0), nearZ, farZ);
                    let dzX = clamp((zR - sceneZ) / max(sceneZ * 0.015, 0.5), -2.5, 2.5);
                    let dzY = clamp((zD - sceneZ) / max(sceneZ * 0.015, 0.5), -2.5, 2.5);
                    let nrm = normalize(-u.forwardNear.xyz + u.rightAspect.xyz * dzX - u.upTanHalf.xyz * dzY + vec3f(0.0, 0.25, 0.0));
                    pos = oldPos + nrm * 0.25;
                    let vn = dot(vel, nrm);
                    if (vn < 0.0) {
                      let vNorm = nrm * vn;
                      let vTang = vel - vNorm;
                      vel = vTang * bf.y - vNorm * bf.x;
                      omega = omega * 0.52 + cross(nrm, vTang) * 0.10;
                    }
                    hitSurface = true;
                    hitScene = true;
                    hitNormal = nrm;
                  }
                }
              }
            }
          }

          // Settle into resting rubble when resting on a support surface with low speed (5-10 s rest life).
          if (hitSurface && hitNormal.y > 0.45) {
            let horizSpeed = length(vel.xz);
            if (abs(vel.y) < restThresh && horizSpeed < restThresh * 1.45) {
              if (hitPlane || shardVoxIsSolid(shardUnder(pos, scale))) {
                restFlag = 1u;
                vel = vec3f(0.0);
                omega = vec3f(0.0);
                restAge = max(restAge, 0.001);
              } else if (hitScene && shardHeldByScene(pos, scale)) {
                // Still while that is under it, and asked again every step: it falls when the car drives off.
                pos = oldPos;
                vel = vec3f(0.0);
                omega = vec3f(0.0);
              }
            }
          }
        } else if ((u.counts.w & 8u) != 0u && shardVoxSector(shardUnder(pos, scale)) != 0u && !shardVoxIsSolid(shardUnder(pos, scale))) {
          // What it lay on was blown or dug away.
          restFlag = 0u;
        } else {
          // Resting rubble: rock-solid pose until smooth end-of-life fade.
          vel = vec3f(0.0);
          omega = vec3f(0.0);
          restAge += dt;
        }

        // Write updated 64-byte DebrisShard back to storage.
        s.posAge = vec4f(pos, newAge);
        s.velLife = vec4f(vel, life);
        s.quat = q;
        s.packed.y = pack2x16float(vec2f(scale, min(restAge, 60.0)));
        let clOmega = clamp(omega * 0.05, vec3f(-1.0), vec3f(1.0));
        s.packed.z = pack4x8snorm(vec4f(clOmega, 0.0));
        s.packed.w = (s.packed.w & ~(1u << 16u)) | (restFlag << 16u);
        shards[idx] = s;

        // Frustum cull + sub-pixel (< ~1 px) compute cull.
        let rel = pos - u.eyeDt.xyz;
        let zCam = dot(rel, u.forwardNear.xyz);
        if (zCam > u.forwardNear.w * 0.5 && zCam < u.renderParams.z) {
          var passVis = true;
          if ((u.counts.w & 4u) != 0u) {
            passVis = shardInFrustumSphere(pos, scale * 1.6);
          }
          if (passVis && (u.counts.w & 32u) != 0u) {
            let pxDiam = (scale * 2.0 * u.renderParams.y) / max(zCam * 2.0 * u.upTanHalf.w, 1e-3);
            if (pxDiam < u.renderParams.w) {
              passVis = false;
            }
          }
          visible = passVis;
        }
      }
    }
  }

${compactBlock}
}
`
}

export const SHARD_COMPUTE_WGSL = buildShardComputeWgsl(false)
export const SHARD_COMPUTE_SUBGROUPS_WGSL = buildShardComputeWgsl(true)

const SHARD_RENDER_COMMON_WGSL = /* wgsl */ `
${SHARD_SHARED_WGSL}

struct ShardMeshVert {
  pos: vec4f,
  nrm: vec4f,
}

@group(0) @binding(0) var<uniform> u: ShardUniforms;
@group(0) @binding(1) var<storage, read> shards: array<DebrisShard>;
@group(0) @binding(2) var<storage, read> visibleShards: array<u32>;
@group(0) @binding(3) var<storage, read> shardMeshes: array<ShardMeshVert>;
@group(0) @binding(4) var<storage, read> skySh: array<vec4f, 9>;
@group(0) @binding(5) var depthTex: texture_depth_2d;
@group(0) @binding(6) var sunMap: texture_2d_array<f32>;
${LOCAL_LIGHTS_STRUCT}
@group(0) @binding(7) var<uniform> localLights: LocalLights;
${localLightsEval()}

struct ShardVOut {
  @builtin(position) pos: vec4f,
  @location(0) litColor: vec3f,
  @location(1) alphaReact: vec2f, // x = alpha, y = continuous TAA reactive weight
  @location(2) linearZ: f32,
}

fn unpackRgb565Linear(attr: u32) -> vec3f {
  let r = f32((attr >> 11u) & 31u) / 31.0;
  let g = f32((attr >> 5u) & 63u) / 63.0;
  let b = f32(attr & 31u) / 31.0;
  let srgb = vec3f(r, g, b);
  return srgb * srgb;
}

// L2 Spherical Harmonics sky irradiance matching engine/page/march-shade-wgsl.ts.
fn evalShardSkySh(n: vec3f) -> vec3f {
  let x = n.x;
  let y = n.y;
  let z = n.z;
  var irr = skySh[0].rgb * 0.28209479;
  irr += skySh[1].rgb * (0.48860251 * y);
  irr += skySh[2].rgb * (0.48860251 * z);
  irr += skySh[3].rgb * (0.48860251 * x);
  irr += skySh[4].rgb * (1.09254843 * x * y);
  irr += skySh[5].rgb * (1.09254843 * y * z);
  irr += skySh[6].rgb * (0.31539157 * (3.0 * z * z - 1.0));
  irr += skySh[7].rgb * (1.09254843 * x * z);
  irr += skySh[8].rgb * (0.54627422 * (x * x - y * y));
  return max(irr, vec3f(0.02));
}

// Single-tap per-shard sun shadow lookup from sunMap (texture_2d_array<f32>).
fn sampleShardSunShadow(pRel: vec3f, nW: vec3f) -> f32 {
  let sunMeta = u32(max(u.sunLightCol.w, 0.0));
  let enabled = (sunMeta >> 8u) & 1u;
  if (enabled == 0u) { return 1.0; }
  let layer = sunMeta & 255u;
  let sunScale = u.sunVAndScale.w;
  let sunSide = i32(max(u.sunMapParams.z, 1.0));
  let around = u.sunMapParams.w;
  let pU = dot(pRel, u.sunUAndFar.xyz);
  let pV = dot(pRel, u.sunVAndScale.xyz);
  let eU = dot(u.eyeDt.xyz, u.sunUAndFar.xyz);
  let eV = dot(u.eyeDt.xyz, u.sunVAndScale.xyz);
  let uv = vec2f(pU * sunScale, pV * sunScale);
  let eyeUv = vec2f(eU * sunScale, eV * sunScale);
  if (any(abs(uv - eyeUv) > vec2f(around))) { return 1.0; }
  let wrap = vec2i(sunSide - 1);
  let texel = vec2i(floor(uv + u.sunMapParams.xy)) & wrap;
  // Verify the target 64x64 sun-map tile is currently drawn/valid before sampling depth (Finding #16).
  let tilesPerRow = max(u32(sunSide) >> 6u, 1u);
  let tileIdx = u32(texel.x >> 6) + tilesPerRow * u32(texel.y >> 6);
  if (tileIdx < 256u) {
    let wordIdx = tileIdx >> 5u;
    let maskWord = select(u.sunDrawn0[wordIdx & 3u], u.sunDrawn1[wordIdx & 3u], wordIdx >= 4u);
    if (((maskWord >> (tileIdx & 31u)) & 1u) == 0u) { return 1.0; }
  }
  let dims = vec2i(textureDimensions(sunMap));
  let safeTexel = clamp(texel, vec2i(0), max(dims - vec2i(1), vec2i(0)));
  let mapDepth = textureLoad(sunMap, safeTexel, i32(layer), 0).r;
  let pS = dot(pRel, u.sunDay.xyz) + u.sunUAndFar.w + (0.65 * max(dot(nW, u.sunDay.xyz), 0.0) + 0.45) / max(sunScale, 1e-4);
  return step(mapDepth, pS);
}

@vertex
fn vs_shard(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst: u32,
) -> ShardVOut {
  var out: ShardVOut;
  let sIdx = visibleShards[inst];
  let s = shards[sIdx];
  let life = s.velLife.w;
  let age = max(s.posAge.w, 0.0);
  let sr = unpack2x16float(s.packed.y);
  let baseScale = sr.x;
  let meshId = min(s.packed.w & 7u, 5u);
  let restFlag = (s.packed.w >> 16u) & 1u;
  let fadeTenths = f32((s.packed.w >> 20u) & 255u) * 0.1;
  let fadeDur = max(fadeTenths, 0.8);
  let rem = max(life - age, 0.0);
  let fade = clamp(rem / fadeDur, 0.0, 1.0);
  // (A shard that flies past the lens dwindles over the last four metres, as crumbs.ts's bits do, instead of a pale sheet across the picture.)
  let scale = baseScale * (0.35 + 0.65 * fade) * smoothstep(6.0, 40.0, length(s.posAge.xyz - u.eyeDt.xyz));

  let mv = shardMeshes[meshId * 60u + vid];
  let localP = shardQuatRotate(s.quat, mv.pos.xyz * scale);
  let worldPos = s.posAge.xyz + localP;
  let rel = worldPos - u.eyeDt.xyz;
  let d = dot(rel, u.forwardNear.xyz);
  let clipNear = u.forwardNear.w;

  if (life <= 0.0 || fade <= 0.002 || d <= clipNear * 0.35) {
    out.pos = vec4f(0.0, 0.0, 2.0, 1.0);
    out.litColor = vec3f(0.0);
    out.alphaReact = vec2f(0.0);
    out.linearZ = u.renderParams.z;
    return out;
  }

  out.pos = vec4f(
    dot(rel, u.rightAspect.xyz) / (u.upTanHalf.w * u.rightAspect.w),
    dot(rel, u.upTanHalf.xyz) / u.upTanHalf.w,
    clipNear,
    d,
  );
  out.linearZ = d;

  // Unpack inherited 32-bit SurfaceAttr (RGB565 albedo, roughness, metallic, emissive, translucent).
  let attr = s.packed.x;
  let albedo = unpackRgb565Linear(attr);
  let r = f32((attr >> 20u) & 15u) / 15.0;
  let roughness = max(0.045, r * r);
  let metallic = f32((attr >> 24u) & 7u) / 7.0;
  let emissive = f32((attr >> 27u) & 7u) * (4.0 / 7.0);
  let translucent = (attr & 0x80000000u) != 0u;

  let nW = normalize(shardQuatRotate(s.quat, mv.nrm.xyz));
  let viewDir = normalize(-rel);
  let sunDir = u.sunDay.xyz;
  let day = u.sunDay.w;
  let shadow = sampleShardSunShadow(s.posAge.xyz, nW);

  let ndl = max(dot(nW, sunDir), 0.0);
  let halfVec = normalize(sunDir + viewDir);
  let ndh = max(dot(nW, halfVec), 0.0);
  let ndv = max(dot(nW, viewDir), 0.0);

  // Per-shard diffuse + L2 sky SH irradiance + crisp HDR sun glints on glossy/glass/metal facets.
  let skyIrr = evalShardSkySh(nW);
  // Clear glass has almost no colour of its own: what is seen of it is the glint and the sky on it. Lit as paint it was white card.
  let diffTint = albedo * ((1.0 - metallic * 0.85) * select(1.0, 0.25, translucent));
  let sunRad = u.sunLightCol.rgb * (0.15 + 0.85 * day);
  let directDiff = diffTint * sunRad * (ndl * shadow * 0.34);
  let ambient = diffTint * skyIrr * (0.42 + 0.25 * (nW.y * 0.5 + 0.5));

  let f0 = mix(vec3f(0.04), albedo, metallic);
  let fresnel = f0 + (vec3f(1.0) - f0) * pow(1.0 - ndv, 4.0);
  let smoothFactor = 1.0 - roughness;
  let specExp = mix(10.0, 140.0, smoothFactor * smoothFactor);
  let glintGain = mix(0.25, 3.8, smoothFactor * smoothFactor) * select(1.0, 1.85, translucent || metallic > 0.45);
  let sunGlint = fresnel * sunRad * (pow(ndh, specExp) * glintGain * shadow * (0.25 + 0.75 * ndl));
  let skyRefl = fresnel * skyIrr * (0.22 + 0.55 * smoothFactor);
  let emitCol = albedo * (emissive * 1.45);

  // At night a shard takes the march's night fill and the street's lamps, as crumbs.ts's bits do: the night sky alone left
  // it pitch black on a lamp-lit pavement (#2590). Of the lamps it takes a share, as it does of the sun above: nothing here
  // knows what stands between, and the bloom cannot tell a chip from a lamp, so before a shop a lit brick glowed like coal.
  let nightDiff = diffTint * u.nightFill.rgb * (1.0 - day);
  let lampLit = evalLocalLights(rel + u.eyeDt.xyz, nW, -viewDir, diffTint, max(roughness, 0.3), 0.0, 0.0) * 0.4;

  out.litColor = directDiff + ambient + nightDiff + lampLit + sunGlint + skyRefl + emitCol;

  let alpha = fade * select(1.0, 0.55, translucent);
  // Continuous TAA reactive weight: high for fast/spinning/glinting shards, low for quiet resting rubble.
  let spd = length(s.velLife.xyz);
  let speedNorm = clamp(spd / 45.0, 0.0, 1.0);
  let glintLuma = max(sunGlint.r, max(sunGlint.g, sunGlint.b)) + emissive * 0.35;
  let glintNorm = clamp(glintLuma * 0.45, 0.0, 1.0);
  let baseReact = select(0.18, 0.06, restFlag == 1u);
  let react = clamp(baseReact + speedNorm * 0.56 + glintNorm * 0.32, 0.04, 0.95);
  out.alphaReact = vec2f(alpha, react);
  return out;
}

fn evalShardDepthPass(in: ShardVOut) -> bool {
  let dims = vec2i(textureDimensions(depthTex));
  let px = clamp(vec2i(in.pos.xy), vec2i(0), max(dims - vec2i(1), vec2i(0)));
  let rawSceneDepth = textureLoad(depthTex, px, 0);
  let sceneLinearZ = linearizeShardDepth(rawSceneDepth, u.forwardNear.w, u.renderParams.z);
  return in.linearZ < sceneLinearZ + 0.15;
}
`

export const SHARD_RENDER_WGSL = /* wgsl */ `
${SHARD_RENDER_COMMON_WGSL}

@fragment
fn fs_shard(in: ShardVOut) -> @location(0) vec4f {
  if (!evalShardDepthPass(in)) { discard; }
  return vec4f(in.litColor, in.alphaReact.x);
}
`

export const SHARD_RENDER_REACTIVE_WGSL = /* wgsl */ `
${SHARD_RENDER_COMMON_WGSL}

struct ShardReactOut {
  @location(0) color: vec4f,
  @location(1) reactive: vec4f,
}

@fragment
fn fs_shard(in: ShardVOut) -> ShardReactOut {
  if (!evalShardDepthPass(in)) { discard; }
  let a = in.alphaReact.x;
  return ShardReactOut(vec4f(in.litColor, a), vec4f(in.alphaReact.y * a, 0.0, 0.0, 1.0));
}
`
