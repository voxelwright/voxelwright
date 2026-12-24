// Track C half-resolution inputs: the half G-buffer, ReSTIR occlusion rays and patched velocity (#1603: split from march-trace.ts).
import { type TraceCodeDeps, VIS_PACK_WGSL, VIS_SURF_TAG_WGSL, treeCommonWgsl } from './common.ts'
import { UPPER_WINDOW_CI_MIN } from '../upper-window.ts'
import { STYLE_C, styleCWallWgsl } from '../style.ts'
import type { World } from '../world.ts'

/**
 * Generates the raster half-res G-Buffer pass (`vs` + `fs_half_gbuf`) consumed by live Voxel GI
 * and ReSTIR-DI right after Pass 1 (`cs_vis`) and before Pass 2 (`march-shade.ts`). `cs_refl_classify`
 * writes the same targets from compute by default (#2646); this one draws for Phase 6 GI, whose depth
 * binding is a depth texture, and for the A/B switch (`?cs_surface_gbuf=0`).
 * Outputs half-res depth (reversed-Z `depth32float`), world normal + linearZ (`rgba16float`), analytic motion
 * vectors (`rgba16float`, `prevUV - jitUV` in `.xy`), surface material (`rgba8unorm`: rough, metal, wetSurf, surfTag),
 * and linear surface albedo (`rgba8unorm`: baseAlbedo.rgb, surfTag).
 */
export function halfGbufCode(deps: Pick<TraceCodeDeps, 'GLOBALS' | 'LIT_LETTERS' | 'EDITS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}
${VIS_PACK_WGSL}
${VIS_SURF_TAG_WGSL}

struct Material { colour: vec3f, wander: f32, rough: f32, mirror: f32, glow: f32, metallic: f32 }
struct Looks { palette: array<vec4f, 256>, material: array<Material, 16>, far: vec4f, cover: array<vec4u, 32>, wedge: vec4f, bear: vec4f, keep0: vec4f, keep1: vec4f, letters: array<vec4f, ${2 + 2 * deps.LIT_LETTERS}>, edits: array<vec4f, ${2 * deps.EDITS}> }
struct ShadeExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
  atmoInfo: vec4f,
  skySunDir: vec4f,
  skyOvercast: vec4f,
  anchorInfo: vec4f,
  moonshotInfo: vec4f,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> looks: Looks;
@group(1) @binding(0) var<uniform> shadeExtra: ShadeExtra;
@group(1) @binding(1) var vis0Tex: texture_2d<u32>;
@group(1) @binding(2) var vis1Tex: texture_2d<f32>;

const NEAR = 1.0;
const FAR = 100000.0;

struct HalfGbufOut {
  @location(0) geom: vec4f,
  @location(1) velocity: vec4f,
  @location(2) material: vec4f,
  @location(3) albedo: vec4f,
  @builtin(frag_depth) depth: f32,
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

@fragment fn fs_half_gbuf(@builtin(position) at: vec4f) -> HalfGbufOut {
  let hpx = vec2i(at.xy);
  let maxFull = max(vec2i(g.res) - vec2i(1), vec2i(0));
  let fpx = clamp(hpx * 2, vec2i(0), maxFull);
  let v1 = textureLoad(vis1Tex, fpx, 0);
  if (v1.x < 0.0) {
    return HalfGbufOut(vec4f(0.0), vec4f(0.0), vec4f(0.9, 0.0, 0.0, 0.0), vec4f(1.0, 1.0, 1.0, 0.0), 0.0);
  }
  let jitUV = (vec2f(fpx) + vec2f(0.5) + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  let linZ = max(v1.x * dot(rd, g.forward), NEAR);
  let d = clamp(NEAR / linZ, 0.0, 1.0);

  let v0 = textureLoad(vis0Tex, fpx, 0);
  let kind = v0.w & 0xffffu;
  let stuff = kind & 15u;
  let ci = (kind >> 8u) & 255u;
  var n = surfaceNormal(v0.w, v1.z);
  if (dot(n, n) < 0.5) { n = -rd; }
  if (abs(n.y) < 0.5) {
    // A kerb off the grid is a stair of faces two ways round, and lamps lit it as a comb. It is lit as the walk over it (#2591).
    let kerbLip = stuff == 7u && v1.z <= -5.0;
    if (stuff == 1u || stuff == 3u || stuff == 4u || stuff == 6u || kerbLip) {
      n = vec3f(0.0, 1.0, 0.0);
    } else if (stuff == 7u && fpx.y > 0) {
      let above = textureLoad(vis0Tex, vec2i(fpx.x, fpx.y - 1), 0);
      if (((above.w >> 20u) & 7u) == 3u && above.y == v0.y) {
        n = vec3f(0.0, 1.0, 0.0);
      }
    }
  }

  var vel = vec2f(0.0);
  if (shadeExtra.info.x >= 0.5) {
    let prevClip = shadeExtra.prevViewProj * vec4f(g.eye + rd * v1.x, 1.0);
    if (prevClip.w <= 1e-4) {
      vel = vec2f(2.0, 2.0);
    } else {
      let prevNdc = prevClip.xy / prevClip.w;
      let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
      vel = prevUV - jitUV;
    }
  }

  let m = looks.material[stuff];
  let surfRough = select(m.rough, min(m.rough, 0.22), (kind & 128u) != 0u);
  let surfMet = select(m.metallic, max(m.metallic, 0.65), stuff == 12u && (((kind & 128u) != 0u) || ci == 0u));
  let wetSurf = select(0.0, 1.0, (stuff == 6u || stuff == 7u) && n.y > 0.5);
  let surfTagNorm = f32(visSurfTag(v0, true)) / 255.0;
  let lodLevel = (v0.w >> 16u) & 15u;
  // Pack 1-based cascade LOD level (1..16 -> 1/255..16/255; 0/255 = untagged) into albedo.a for LOD-aware ReSTIR (#1768).
  let lodCodeNorm = f32(min(lodLevel + 1u, 16u)) / 255.0;
  var baseAlb = m.colour;
  if (ci != 0u && !(stuff == 11u && ci >= ${UPPER_WINDOW_CI_MIN}u)) { baseAlb = looks.palette[ci].rgb${STYLE_C ? ` * ${styleCWallWgsl('stuff', 'ci')}` : ''}; }
  baseAlb = clamp(baseAlb, vec3f(0.04), vec3f(1.0));
  return HalfGbufOut(vec4f(n, min(linZ, 65000.0)), vec4f(vel, 0.0, 0.0), vec4f(surfRough, surfMet, wetSurf, surfTagNorm), vec4f(baseAlb, lodCodeNorm), d);
}
`
}
/**
 * Generates Voxelwright's real 64-tree voxel occlusion snippet for `restir.ts`'s `occlusionWgsl` hook.
 * Binds `march.ts`'s `beamLayout0` (`@group(1)`: `g`, `pool`, `top`) and traces a bounded 64-tree DDA
 * shadow ray (`traceShadowRay(origin, dir, maxDist) -> f32`) skipping glass (11) and lamp housings (15)
 * while blocking light cleanly on buildings, walls, and solid terrain.
 */
export function restirOcclusionWgsl(world: World, deps: Pick<TraceCodeDeps, 'GLOBALS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}

@group(1) @binding(0) var<uniform> g: Globals;
@group(1) @binding(1) var<storage, read> pool: array<u32>;
@group(1) @binding(2) var<storage, read> top: array<u32>;

${treeCommonWgsl(world)}

fn traceShadowRay(ro: vec3f, rdIn: vec3f, maxDist: f32) -> f32 {
  if (maxDist <= 0.5) { return 1.0; }
  let rd = select(rdIn, vec3f(0.00001), abs(rdIn) < vec3f(0.00001));
  let inv = 1.0 / rd;
  let ahead = max(sign(rd), vec3f(0.0));
  let toward = vec3i(sign(rd));
  var t = 0.0;
  var L = 0u;
  var have = 0u;
  var held = vec3i(0);
  var supAt = 0xffffffffu;
  var supLo = 0u; var supHi = 0u;
  var entry = 0u; var rootLo = 0u; var rootHi = 0u; var rootChild = 0u;
  var midLo = 0u; var midHi = 0u; var midChild = 0u;
  var leafLo = 0u; var leafHi = 0u; var leafAt = 0u;
  var lv: Level;
  var q0 = vec3f(0.0);
  var k = vec3f(0.0);
  var eps = 0.0;
  var leaveAt = 0.0;
  var last = vec3i(0);
  var fresh = true;

  let maxL = min(g.levels, 3u);
  for (var i = 0u; i < 32u; i++) {
    if (t >= maxDist) { return 1.0; }
    if (fresh) {
      if (L >= maxL) { return 1.0; }
      lv = g.level[L];
      q0 = (ro - lv.boxMin) * lv.scale;
      k = inv / lv.scale;
      eps = 0.004 / lv.scale;
      last = vec3i(lv.boxSize) - 1;
      let a = -q0 * k;
      let b = (lv.boxSize - q0) * k;
      let nearT = min(a, b);
      let farT = max(a, b);
      let comeAt = max(nearT.x, max(nearT.y, nearT.z));
      leaveAt = min(min(farT.x, min(farT.y, farT.z)), maxDist);
      if (rd.y > 0.0) { leaveAt = min(leaveAt, (lv.roof - ro.y) * inv.y); }
      have = 0u;
      supAt = 0xffffffffu;
      fresh = false;
      if (comeAt > t || leaveAt <= t) { L += 1u; fresh = true; continue; }
      if (rd.y < 0.0 && ro.y + rd.y * t > lv.roof) { t = min((lv.roof - ro.y) * inv.y, leaveAt) + eps; }
    }
    if (t >= leaveAt) {
      if (leaveAt >= maxDist - eps) { return 1.0; }
      L += 1u;
      fresh = true;
      continue;
    }
    let q = q0 + rd * (t * lv.scale);
    let c = clamp(vec3i(floor(q)), vec3i(0), last);
    let moved = c ^ held;
    let apart = u32(moved.x | moved.y | moved.z);
    if (apart >= 64u) { have = 0u; } else if (apart >= 16u) { have = min(have, 1u); } else if (apart >= 4u) { have = min(have, 2u); }
    held = c;
    var size = 0;
    var low = c;
    var kind = 0u;
    var skip = -1.0;

    if (have == 0u) {
      let kSec = c >> vec3u(6u);
      let lg = levelGrid(L);
      let w = wrapSec(vec3u(kSec), lv.wrap, lg);
      let base = levelBase(L);
      let sup = w >> vec3u(2u);
      let roofTop = f32(bitcast<i32>(top[base + levelRoofs(L) + w.x + lg.x * w.z]) - lv.cells.y);
      if (q.y > roofTop) {
        let o = ((vec2f(kSec.xz * 64) + ahead.xz * 64.0) - q0.xz) * k.xz;
        let leave = min(o.x, o.y);
        if (q0.y + rd.y * (leave * lv.scale) > roofTop) {
          t = min(max(leave, t), leaveAt) + eps;
          continue;
        }
        let down = (roofTop - q0.y) * k.y;
        if (down > t) { t = min(down, leaveAt) + eps; continue; }
      }
      let at = base + levelSlots(L) + 2u * (sup.x + (lg.x >> 2u) * (sup.z + (lg.z >> 2u) * sup.y));
      if (at != supAt) { supAt = at; supLo = top[at]; supHi = top[at + 1u]; }
      if ((supLo | supHi) == 0u) {
        size = 256;
        low = (kSec - vec3i(w & vec3u(3u))) * 64;
      } else if (!has(supLo, supHi, (w.x & 3u) + 4u * (w.z & 3u) + 16u * (w.y & 3u))) {
        size = 64;
        low = kSec * 64;
      } else {
        entry = top[base + w.x + lg.x * (w.z + lg.z * w.y)];
        if ((entry & UNIFORM) != 0u) {
          kind = entry & 0xffffu;
          size = 64;
          low = kSec * 64;
        } else {
          let info = pool[entry + 3u];
          let child = pool[entry + 2u];
          let m = meet(vec3f(kSec * 64 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u)) * 4), vec3f(kSec * 64 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u) * 4), q0, k);
          let enter = max(m.near.x, max(m.near.y, m.near.z));
          if (m.leave <= max(enter, t)) {
            size = 64;
            low = kSec * 64;
          } else {
            rootLo = pool[entry]; rootHi = pool[entry + 1u]; rootChild = entry + (child & 0xfffffu);
            have = 1u;
            if (enter > t) { skip = enter; }
          }
        }
      }
    }
    if (have == 1u && skip < 0.0 && size == 0) {
      let kMid = c >> vec3u(4u);
      let cc = vec3u(kMid) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(rootLo, rootHi, bit)) {
        size = 16;
        low = kMid * 16;
      } else {
        let node = rootChild + 4u * before(rootLo, rootHi, bit);
        let info = pool[node + 3u];
        let child = pool[node + 2u];
        let m = meet(vec3f(kMid * 16 + vec3i((vec3u(info) >> vec3u(16u, 20u, 24u)) & vec3u(15u))), vec3f(kMid * 16 + vec3i(((vec3u(child) >> vec3u(20u, 24u, 28u)) & vec3u(15u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 16;
          low = kMid * 16;
        } else if ((info & UNIFORM) != 0u) {
          kind = info & 0xffffu;
          size = 16;
          low = kMid * 16;
        } else {
          midLo = pool[node]; midHi = pool[node + 1u]; midChild = entry + (child & 0xfffffu);
          have = 2u;
          if (enter > t) { skip = enter; }
        }
      }
    }
    if (have == 2u && skip < 0.0 && size == 0 && kind == 0u) {
      let kLeaf = c >> vec3u(2u);
      let cc = vec3u(kLeaf) & vec3u(3u);
      let bit = cc.x + 4u * cc.z + 16u * cc.y;
      if (!has(midLo, midHi, bit)) {
        size = 4;
        low = kLeaf * 4;
      } else {
        let node = leafNode(midChild, before(midLo, midHi, bit));
        let info = pool[node + 3u];
        let m = meet(vec3f(kLeaf * 4 + vec3i((vec3u(info) >> vec3u(16u, 18u, 20u)) & vec3u(3u))), vec3f(kLeaf * 4 + vec3i(((vec3u(info) >> vec3u(22u, 24u, 26u)) & vec3u(3u)) + 1u)), q0, k);
        let enter = max(m.near.x, max(m.near.y, m.near.z));
        if (m.leave <= max(enter, t)) {
          size = 4;
          low = kLeaf * 4;
        } else if ((info & UNIFORM) != 0u) {
          kind = info & 0xffffu;
          size = 4;
          low = kLeaf * 4;
        } else {
          leafLo = pool[node]; leafHi = pool[node + 1u]; leafAt = node;
          have = 3u;
          if (enter > t) { skip = enter; }
        }
      }
    }
    if (skip >= 0.0) {
      t = skip + eps;
      continue;
    }
    if (have == 3u && size == 0 && kind == 0u) {
      var cell = c;
      let leaf = c >> vec3u(2u);
      var side = ((vec3f(cell) + ahead) - q0) * k;
      let each = abs(k);
      loop {
        if (t >= maxDist) { return 1.0; }
        let cc = vec3u(cell) & vec3u(3u);
        let bit = cc.x + 4u * cc.z + 16u * cc.y;
        if (has(leafLo, leafHi, bit)) {
          if (leafOpaque(pool[leafAt + 3u])) { return 0.0; }
          let kCell = pagedKind(leafAt, bit);
          let st = kCell & 15u;
          if (st != 0u && st != 11u && st != 15u) { return 0.0; }
        }
        if (side.x <= side.y && side.x <= side.z) {
          t = side.x; side.x += each.x; cell.x += toward.x;
        } else if (side.y <= side.z) {
          t = side.y; side.y += each.y; cell.y += toward.y;
        } else {
          t = side.z; side.z += each.z; cell.z += toward.z;
        }
        if (any((cell >> vec3u(2u)) != leaf)) { break; }
      }
      t += eps;
      continue;
    }
    if (kind != 0u) {
      let st = kind & 15u;
      if (st != 11u && st != 15u) { return 0.0; }
    }
    let out = ((vec3f(low) + ahead * f32(size)) - q0) * k;
    let next = min(out.x, min(out.y, out.z));
    t = min(max(next, t), leaveAt) + eps;
  }
  return 1.0;
}
`
}
/**
 * Generates the post-overlay velocity patch pass (`vs` + `fs_patch_vel`) that runs right before
 * `taa.resolve()` when TAA is active:
 *   - Any dynamic overlay pixel written to `to.depth` in front of static world (`march` + `far`)
 *     — moving cars, wheels, pedestrians, flying airplane + tow banner, debris, animated water,
 *     or unjittered billboards — writes `(2.0, 2.0)` to `velocity` so TAA reconstructs it cleanly
 *     with zero temporal smearing or ghosting.
 *   - Static `farModel` skyline pixels (`farInvZ > 0` and closer than marched cells) get exact 3D
 *     camera reprojection motion vectors (`prevUV - curUV`) so moving cameras keep far towers crisp.
 *   - Static marched world and sky pixels execute `discard` and keep their exact unjittered velocity.
 */
export function patchVelocityCode(deps: Pick<TraceCodeDeps, 'GLOBALS'>): string {
  return /* wgsl */ `
${deps.GLOBALS}
struct ShadeExtra {
  prevViewProj: mat4x4f,
  info: vec4f,
  jitter: vec4f,
  gtaoInfo: vec4f,
}

@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var<uniform> shadeExtra: ShadeExtra;
@group(0) @binding(2) var vis1Tex: texture_2d<f32>;
@group(0) @binding(3) var sceneDepth: texture_depth_2d;
@group(0) @binding(4) var farDepth: texture_depth_2d;

const NEAR = 1.0;
const FAR = 100000.0;

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}

@fragment fn fs_patch_vel(@builtin(position) at: vec4f) -> @location(0) vec2f {
  let px = vec2i(at.xy);
  var visT = textureLoad(vis1Tex, px, 0).x;
  let jitUV = (at.xy + shadeExtra.jitter.xy) / g.res;
  let uv = jitUV * 2.0 - 1.0;
  let rd = normalize(g.forward + g.right * (uv.x * g.tanHalf * g.aspect) - g.up * (uv.y * g.tanHalf));
  if ((g.flags & 128u) != 0u && visT < 0.0 && rd.y > 0.0) {
    visT = max((g.sea - g.eye.y) / rd.y, 0.0);
  }
  var marchD = 0.0;
  if (visT >= 0.0) {
    marchD = clamp(NEAR / max(visT * dot(rd, g.forward), NEAR), 0.0, 1.0);
  }
  let fdDim = vec2i(textureDimensions(farDepth, 0));
  var farInvZ = 0.0;
  if (fdDim.x > 1 && px.x < fdDim.x && px.y < fdDim.y) {
    farInvZ = textureLoad(farDepth, px, 0);
  }
  let staticD = max(marchD, farInvZ);
  let finalD = textureLoad(sceneDepth, px, 0);

  if (finalD > staticD + max(1e-7, staticD * 1e-4)) {
    return vec2f(2.0, 2.0);
  }

  if (farInvZ > 0.0 && farInvZ > marchD) {
    if (shadeExtra.info.x < 0.5) { return vec2f(0.0); }
    let curUV = at.xy / g.res;
    let ndc = curUV * 2.0 - 1.0;
    let ray = g.forward + g.right * (ndc.x * g.tanHalf * g.aspect) - g.up * (ndc.y * g.tanHalf);
    let worldPos = g.eye + ray / farInvZ;
    let prevClip = shadeExtra.prevViewProj * vec4f(worldPos, 1.0);
    if (prevClip.w <= 1e-4) { return vec2f(2.0, 2.0); }
    let prevNdc = prevClip.xy / prevClip.w;
    let prevUV = vec2f(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
    return prevUV - curUV;
  }

  discard;
  return vec2f(0.0);
}
`
}
