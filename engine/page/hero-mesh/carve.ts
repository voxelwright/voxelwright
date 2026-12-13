// Hero mesh carving caps, triangle ray picking, and carved occupancy slab builder (#1500).
import { HERO_ALL_PARTS, HERO_PART_ID } from "../hero-limits.mjs"
import { DEVICE } from "../bay.ts"
import { releaseBuffer } from "../wasm.ts"
import type { HeroInstance, HeroSkin, SkinState } from "./renderer.ts"
import type { DeformState } from "../crash-field.ts"
import {
  CAP_VERTEX_BYTES, HERO_BODY_PANEL_MASK, HERO_CUT_CORE, VERTEX_BYTES,
  occupancyWrites, wholeWhy, add, mul, dot, cross, vecLen as length, planeNormal, planeDist as distance, readHalf, readNormal,
  type V3, type HeroCrop, type HeroPlane, type MeshData,
} from "./format.ts"
import { heroBackingStep, heroCropExempt, packVolumeBytes, writeVolume, type Asset } from "./occupancy.ts"
import { heroPickMove } from "./shaders.ts"


interface CapCorner { readonly rest: V3; readonly support: V3 }
function interpolate(a: CapCorner, b: CapCorner, t: number): CapCorner {
  return { rest: add(a.rest, add(b.rest,a.rest,-1),t), support: add(a.support,add(b.support,a.support,-1),t) }
}
function clipPolygon(poly: CapCorner[], plane: HeroPlane) {
  const out: CapCorner[] = []
  for (const [i,a] of poly.entries()) {
    const b = poly[(i+1)%poly.length], da = distance(plane,a.rest), db = distance(plane,b.rest)
    if (da >= 0) out.push(a)
    if ((da < 0) !== (db < 0)) out.push(interpolate(a,b,da/(da-db)))
  }
  return out
}

export const capThickness = (thickness = 1.2) => Math.max(0,Math.min(1.5,thickness))

export function makeCaps(mesh: MeshData, planes: readonly HeroPlane[], thickness: number, backWall = false, partMask = HERO_ALL_PARTS): Float32Array<ArrayBuffer> {
  if (!planes.length || thickness <= 0) return new Float32Array()
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const positions: V3[] = []
  const normals: V3[] = []
  for (let i = 0; i < v.byteLength; i += VERTEX_BYTES) {
    positions.push([readHalf(v.getUint16(i,true)),readHalf(v.getUint16(i+2,true)),readHalf(v.getUint16(i+4,true))])
    normals.push(readNormal(v,i))
  }

  const out: number[] = []
  for (const plane of planes) {
    const n = planeNormal(plane), faceNormal = mul(n,-1)
    interface Junction { readonly point: V3; normal: V3 }
    const joints = new Map<string,Junction>()
    const segments = new Map<string,readonly [Junction,Junction]>()
    const keyFor = (p: V3) => p.map(x => Math.round(x*10000)).join(',')
    // Charts and smooth fans duplicate vertices. Weld the intersections in rest space.
    // Only cap exterior body shells along the cleave plane (skip thin interior ENGINE_BAY boxes & wheel liners).
    for (const range of mesh.ranges) {
      // Include exterior glass (`layer === 1`) when sealing a coarse-core `backWall` so a cut through the
      // windshield closes the full perimeter and never leaves road showing through the thrown roof half (#1141).
      if ((!backWall && range.layer === 1) || range.layer === 5 || range.layer === 6) continue
      for (let i = range.first; i < range.first+range.count; i += 3) {
        const ids = [0,1,2].map(k => indices.getUint16((i+k)*2,true))
        const v0Off = ids[0] * VERTEX_BYTES
        const part0 = v.getUint8(v0Off + 19)
        const flags0 = v.getUint8(v0Off + 17)
        if (part0 === HERO_PART_ID.ENGINE_BAY || (flags0 & 4) !== 0 || !((partMask >>> part0) & 1)) continue
        const ds = ids.map(id => distance(plane,positions[id]))
        if (ds.every(d => d >= 0) || ds.every(d => d < 0)) continue
        const edge: { key: string; joint: Junction }[] = []
        for (let j = 0; j < 3; j++) {
          const k = (j+1)%3
          if ((ds[j] < 0) === (ds[k] < 0)) continue
          const a = ids[j], b = ids[k], t = ds[j]/(ds[j]-ds[k])
          const p = add(positions[a],add(positions[b],positions[a],-1),t)
          const normal = add(mul(normals[a],1-t),normals[b],t)
          const key = keyFor(p)
          let joint = joints.get(key)
          if (joint) joint.normal = add(joint.normal,normal)
          else { joint = { point: p, normal }; joints.set(key,joint) }
          edge.push({ key, joint })
        }
        if (edge.length !== 2 || edge[0].key === edge[1].key) continue
        const key = [edge[0].key,edge[1].key].sort().join(':')
        segments.set(key, [edge[0].joint,edge[1].joint])
      }
    }
    const corners = (joint: Junction): readonly [CapCorner, CapCorner] => {
      const inward = add(joint.normal,n,-dot(joint.normal,n))
      const len = length(inward)
      const support = add(joint.point,n,0.55)
      const inset = len > 1e-5 ? add(joint.point,inward,-thickness/len) : joint.point
      return [{ rest: joint.point, support }, { rest: inset, support }]
    }
    let cSum: V3 = [0, 0, 0]
    let cCount = 0
    if (backWall && segments.size > 0) {
      for (const j of joints.values()) { cSum = add(cSum, j.point); cCount++ }
    }
    const recessDepth = 1.4
    const centerRest: V3 = cCount > 0 ? add(mul(cSum, 1 / cCount), n, recessDepth + 0.2) : [0, 0, 0]
    const centerSupport: V3 = cCount > 0 ? add(mul(cSum, 1 / cCount), n, -3.0) : [0, 0, 0]
    const centerCorner: CapCorner = { rest: centerRest, support: centerSupport }
    for (const [a,b] of segments.values()) {
      const [aOuter,aInner] = corners(a), [bOuter,bInner] = corners(b)
      const edge = add(b.point,a.point,-1)
      const strip = add(aInner.rest,a.point,-1)
      const crossV: V3 = [edge[1]*strip[2]-edge[2]*strip[1],edge[2]*strip[0]-edge[0]*strip[2],edge[0]*strip[1]-edge[1]*strip[0]]
      const forward = dot(crossV,faceNormal) >= 0
      let poly = forward
        ? [aOuter,bOuter,bInner,aInner] : [bOuter,aOuter,aInner,bInner]
      for (const other of planes) if (other !== plane) poly = clipPolygon(poly,other)
      for (let i = 1; i + 1 < poly.length; i++) {
        for (const c of [poly[0],poly[i],poly[i+1]]) out.push(...c.rest,...faceNormal,...c.support)
      }
      if (backWall && cCount > 0) {
        // Dark recessed sheared-steel interior backing wall inside the detached front nose cone's cut section
        // (encoded via support offset >= 3.0 so CUT_CORE shades it as dark recessed steel with zero atlas).
        const aBack: CapCorner = { rest: add(aInner.rest, n, recessDepth), support: add(a.point, n, -3.0) }
        const bBack: CapCorner = { rest: add(bInner.rest, n, recessDepth), support: add(b.point, n, -3.0) }
        const aFlange: CapCorner = { rest: aInner.rest, support: add(a.point, n, -3.0) }
        const bFlange: CapCorner = { rest: bInner.rest, support: add(b.point, n, -3.0) }
        const fEdge = add(bBack.rest, aBack.rest, -1)
        const fDepth = add(aBack.rest, aFlange.rest, -1)
        const fNormRaw = cross(fEdge, fDepth)
        const fNormLen = length(fNormRaw)
        const fNorm = fNormLen > 1e-5 ? mul(fNormRaw, (forward ? -1 : 1) / fNormLen) : faceNormal
        let flange = forward ? [aFlange, bFlange, bBack, aBack] : [bFlange, aFlange, aBack, bBack]
        for (const other of planes) if (other !== plane) flange = clipPolygon(flange, other)
        for (let i = 1; i + 1 < flange.length; i++) {
          for (const c of [flange[0], flange[i], flange[i+1]]) out.push(...c.rest, ...fNorm, ...c.support)
        }
        const fanCross = cross(add(bBack.rest, aBack.rest, -1), add(centerRest, aBack.rest, -1))
        let fan = dot(fanCross, faceNormal) >= 0 ? [aBack, bBack, centerCorner] : [bBack, aBack, centerCorner]
        for (const other of planes) if (other !== plane) fan = clipPolygon(fan, other)
        for (let i = 1; i + 1 < fan.length; i++) {
          for (const c of [fan[0], fan[i], fan[i+1]]) out.push(...c.rest, ...faceNormal, ...c.support)
        }
      }
    }
  }
  return Float32Array.from(out)
}

/**
 * Generates 3D torn-metal rim collars and (for coarse-core mesh cars) hull-clamped recessed structural chassis
 * backing walls for non-planar carves (`carve_sphere` blasts, `carve_capsule` lasers/beams, bullet carving, #1146).
 * Uses the same `CUT_CORE` vertex layout (`rest`, `normal`, `support`) as planar `makeCaps`, clipped against any
 * active `planes` so planar Cleave cuts and non-planar craters compose cleanly.
 */
export function makeCarveCaps(
  asset: Asset,
  carveMask: Uint8Array,
  carvedBytes: Uint8Array,
  carveBox: readonly [number, number, number, number, number, number],
  live: HeroCrop,
  occScale: number,
  planes: readonly HeroPlane[],
  thickness: number,
  backWall = false,
  partMask = HERO_ALL_PARTS,
): Float32Array<ArrayBuffer> {
  if (thickness <= 0) return new Float32Array()
  const { mesh, backing, solidMask, gridSize: [gw, gh, gd], gridPer, gridOrigin } = asset
  const [sx, sy, sz] = live.size
  const [ox, oy, oz] = live.origin
  const slice = sx * sz, gSlice = gw * gd
  const invOcc = 1 / (occScale || 1)
  const invPer = 1 / (gridPer || 1)
  const gridFactor = invOcc * invPer
  const [gox, goy, goz] = gridOrigin
  const baseSolid = (lx: number, ly: number, lz: number): boolean => {
    const gx = Math.floor((lx + ox + 0.5) * gridFactor + gox)
    const gy = Math.floor((ly + oy + 0.5) * gridFactor + goy)
    const gz = Math.floor((lz + oz + 0.5) * gridFactor + goz)
    return gx >= 0 && gx < gw && gy >= 0 && gy < gh && gz >= 0 && gz < gd && solidMask[gy * gSlice + gz * gw + gx] !== 0
  }
  const backingSolid = (gx: number, gy: number, gz: number): boolean => {
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
    return x >= 0 && x < gw && y >= 0 && y < gh && z >= 0 && z < gd && backing[y * gSlice + z * gw + x] !== 0
  }
  const planeClippedCell = (lx: number, ly: number, lz: number): boolean => {
    if (!planes.length) return false
    const rx = (lx + ox + 0.5) * invOcc, ry = (ly + oy + 0.5) * invOcc, rz = (lz + oz + 0.5) * invOcc
    for (let k = 0; k < planes.length; k++) {
      const p = planes[k]
      if (p[0] * rx + p[1] * ry + p[2] * rz + p[3] < 0.25 * invOcc) return true
    }
    return false
  }
  const isCarved = (lx: number, ly: number, lz: number): boolean => {
    if (lx >= 0 && lx < sx && ly >= 0 && ly < sy && lz >= 0 && lz < sz) {
      return carveMask[ly * slice + lz * sx + lx] !== 0
    }
    return baseSolid(lx, ly, lz) && !planeClippedCell(lx, ly, lz)
  }
  // Exact CPU mirror of the fragment shader's `occStatus` + `carvedRimDist` quarter-circle signed distance field,
  // so the 3D torn-metal collar seats flush against the carved silhouette with zero mismatched arcs or wedges.
  const occAt = (lx: number, ly: number, lz: number): number => {
    if (lx < 0 || lx >= sx || ly < 0 || ly >= sy || lz < 0 || lz >= sz) return 0
    return carvedBytes[ly * slice + lz * sx + lx]
  }
  const deformHashJs = (x: number, y: number, z: number): number => {
    const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453
    return s - Math.floor(s)
  }
  const deformNoiseJs = (x: number, y: number, z: number): number => {
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
    const fx = x - cx, fy = y - cy, fz = z - cz
    const ex = fx * fx * (3 - 2 * fx), ey = fy * fy * (3 - 2 * fy), ez = fz * fz * (3 - 2 * fz)
    const n000 = deformHashJs(cx, cy, cz), n100 = deformHashJs(cx + 1, cy, cz)
    const n010 = deformHashJs(cx, cy + 1, cz), n110 = deformHashJs(cx + 1, cy + 1, cz)
    const n001 = deformHashJs(cx, cy, cz + 1), n101 = deformHashJs(cx + 1, cy, cz + 1)
    const n011 = deformHashJs(cx, cy + 1, cz + 1), n111 = deformHashJs(cx + 1, cy + 1, cz + 1)
    const nx00 = n000 + (n100 - n000) * ex, nx10 = n010 + (n110 - n010) * ex
    const nx01 = n001 + (n101 - n001) * ex, nx11 = n011 + (n111 - n011) * ex
    const nxy0 = nx00 + (nx10 - nx00) * ey, nxy1 = nx01 + (nx11 - nx01) * ey
    return nxy0 + (nxy1 - nxy0) * ez
  }
  const carveRipJs = (px: number, py: number, pz: number): number =>
    (deformNoiseJs(px * 1.15, py * 1.15, pz * 1.15) - 0.5) * 0.06
    + (deformNoiseJs(px * 2.8, py * 2.8, pz * 2.8) - 0.5) * 0.03
  const signedDistAndGrad = (
    qx: number, qy: number, qz: number, nx: number, ny: number, nz: number,
    px: number, py: number, pz: number,
  ): readonly [number, V3] => {
    let hx = qx, hy = qy, hz = qz
    let cx = Math.floor(hx), cy = Math.floor(hy), cz = Math.floor(hz)
    let v = occAt(cx, cy, cz)
    if (v === 0) {
      const q1x = qx - nx * 0.25, q1y = qy - ny * 0.25, q1z = qz - nz * 0.25
      const c1x = Math.floor(q1x), c1y = Math.floor(q1y), c1z = Math.floor(q1z)
      if (c1x !== cx || c1y !== cy || c1z !== cz) {
        const v1 = occAt(c1x, c1y, c1z)
        if (v1 !== 0) { v = v1; hx = q1x; hy = q1y; hz = q1z; cx = c1x; cy = c1y; cz = c1z }
      }
    }
    if (v === 0) {
      // Inside carved cavity: compute negative distance to nearest alive rim cell for smooth edge interpolation.
      // Outside air (not carved baseline solid) returns NaN so collars are never emitted between outside air and carved holes.
      if (!isCarved(cx, cy, cz)) return [Number.NaN, [0, 1, 0]]
      const fx = Math.max(0, Math.min(1, qx - cx))
      const fy = Math.max(0, Math.min(1, qy - cy))
      const fz = Math.max(0, Math.min(1, qz - cz))
      let dMin = 0.5
      let gx = 0, gy = 0, gz = 0
      if (occAt(cx - 1, cy, cz) !== 0) { const d = fx; if (d < dMin) dMin = d; gx += 1 / (d + 0.08) }
      if (occAt(cx + 1, cy, cz) !== 0) { const d = 1 - fx; if (d < dMin) dMin = d; gx -= 1 / (d + 0.08) }
      if (occAt(cx, cy - 1, cz) !== 0) { const d = fy; if (d < dMin) dMin = d; gy += 1 / (d + 0.08) }
      if (occAt(cx, cy + 1, cz) !== 0) { const d = 1 - fy; if (d < dMin) dMin = d; gy -= 1 / (d + 0.08) }
      if (occAt(cx, cy, cz - 1) !== 0) { const d = fz; if (d < dMin) dMin = d; gz += 1 / (d + 0.08) }
      if (occAt(cx, cy, cz + 1) !== 0) { const d = 1 - fz; if (d < dMin) dMin = d; gz -= 1 / (d + 0.08) }
      return [-Math.max(0.01, dMin), [gx, gy, gz]]
    }
    const mask = (v & 3) === 2 ? (v >> 2) : 0
    if (mask === 0) return [1.0, [0, 1, 0]]
    const fx = Math.max(0, Math.min(1, hx - cx))
    const fy = Math.max(0, Math.min(1, hy - cy))
    const fz = Math.max(0, Math.min(1, hz - cz))
    const dNX = (mask & 1) ? fx : 2, dPX = (mask & 2) ? 1 - fx : 2
    const dNY = (mask & 4) ? fy : 2, dPY = (mask & 8) ? 1 - fy : 2
    const dNZ = (mask & 16) ? fz : 2, dPZ = (mask & 32) ? 1 - fz : 2
    const dX = Math.min(dNX, dPX), dY = Math.min(dNY, dPY), dZ = Math.min(dNZ, dPZ)
    let d = Math.min(dX, dY, dZ)
    const cx0 = Math.max(0.5 - dX, 0), cy0 = Math.max(0.5 - dY, 0), cz0 = Math.max(0.5 - dZ, 0)
    const cLen = Math.hypot(cx0, cy0, cz0)
    if (cLen > 1e-4) d = 0.5 - cLen
    let gx = 0, gy = 0, gz = 0
    if (mask & 1) gx -= 1 / (dNX + 0.08)
    if (mask & 2) gx += 1 / (dPX + 0.08)
    if (mask & 4) gy -= 1 / (dNY + 0.08)
    if (mask & 8) gy += 1 / (dPY + 0.08)
    if (mask & 16) gz -= 1 / (dNZ + 0.08)
    if (mask & 32) gz += 1 / (dPZ + 0.08)
    return [d + carveRipJs(px, py, pz), [gx, gy, gz]]
  }
  interface SubV { readonly p: V3; readonly n: V3; readonly s: V3 }
  const scalarAt = (v0: SubV): number =>
    signedDistAndGrad(
      v0.s[0] * occScale - ox, v0.s[1] * occScale - oy, v0.s[2] * occScale - oz,
      v0.n[0], v0.n[1], v0.n[2],
      v0.p[0], v0.p[1], v0.p[2],
    )[0]

  const out: number[] = []
  const emitClippedQuad = (corners: CapCorner[], normal: V3) => {
    let poly = corners
    for (const pl of planes) {
      poly = clipPolygon(poly, pl)
      if (poly.length < 3) return
    }
    for (let i = 1; i + 1 < poly.length; i++) {
      for (const c of [poly[0], poly[i], poly[i + 1]]) out.push(...c.rest, ...normal, ...c.support)
    }
  }

  // Part A: 3D extruded torn-metal sheet-thickness collar along the smooth non-planar carved contour on the exterior shell.
  const padRest = 1.6 * invOcc
  const rMinX = (carveBox[0] + ox) * invOcc - padRest
  const rMinY = (carveBox[1] + oy) * invOcc - padRest
  const rMinZ = (carveBox[2] + oz) * invOcc - padRest
  const rMaxX = (carveBox[3] + 1 + ox) * invOcc + padRest
  const rMaxY = (carveBox[4] + 1 + oy) * invOcc + padRest
  const rMaxZ = (carveBox[5] + 1 + oz) * invOcc + padRest
  const maxSubEdge = Math.max(0.55 * invOcc, 0.55)
  const collarDepth = Math.max(thickness, 1.35)
  const v = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vCount = v.byteLength / VERTEX_BYTES
  const posCache = new Float32Array(vCount * 3)
  const nrmCache = new Float32Array(vCount * 3)
  const depthCache = new Float32Array(vCount).fill(-1)
  const maxCarveOutFloats = DEVICE === 'phone' ? 36_000 * (CAP_VERTEX_BYTES / 4) : Infinity
  const carveSubDepth = DEVICE === 'phone' ? 2 : 5
  try {
  for (let i = 0; i < vCount; i++) {
    const o = i * VERTEX_BYTES
    posCache[i * 3] = readHalf(v.getUint16(o, true))
    posCache[i * 3 + 1] = readHalf(v.getUint16(o + 2, true))
    posCache[i * 3 + 2] = readHalf(v.getUint16(o + 4, true))
    const n = readNormal(v, o)
    nrmCache[i * 3] = n[0]; nrmCache[i * 3 + 1] = n[1]; nrmCache[i * 3 + 2] = n[2]
  }
  const depthOfVertex = (id: number): number => {
    let d = depthCache[id]
    if (d >= 0) return d
    const px = posCache[id * 3], py = posCache[id * 3 + 1], pz = posCache[id * 3 + 2]
    const nx = nrmCache[id * 3], ny = nrmCache[id * 3 + 1], nz = nrmCache[id * 3 + 2]
    d = Math.max(0, heroBackingStep(backingSolid, px * invPer + gox, py * invPer + goy, pz * invPer + goz, nx, ny, nz)) * 0.25 * gridPer
    depthCache[id] = d
    return d
  }

  const lerpSubV = (u: SubV, w: SubV, t: number): SubV => {
    const rawN = add(mul(u.n, 1 - t), w.n, t)
    const nl = length(rawN)
    return {
      p: [u.p[0] + (w.p[0] - u.p[0]) * t, u.p[1] + (w.p[1] - u.p[1]) * t, u.p[2] + (w.p[2] - u.p[2]) * t],
      n: nl > 1e-5 ? mul(rawN, 1 / nl) : u.n,
      s: [u.s[0] + (w.s[0] - u.s[0]) * t, u.s[1] + (w.s[1] - u.s[1]) * t, u.s[2] + (w.s[2] - u.s[2]) * t],
    }
  }
  const processTri = (a: SubV, b: SubV, c: SubV, depthLeft: number) => {
    if (out.length >= maxCarveOutFloats) return
    const minX = Math.min(a.p[0], b.p[0], c.p[0]), maxX = Math.max(a.p[0], b.p[0], c.p[0])
    if (maxX < rMinX || minX > rMaxX) return
    const minY = Math.min(a.p[1], b.p[1], c.p[1]), maxY = Math.max(a.p[1], b.p[1], c.p[1])
    if (maxY < rMinY || minY > rMaxY) return
    const minZ = Math.min(a.p[2], b.p[2], c.p[2]), maxZ = Math.max(a.p[2], b.p[2], c.p[2])
    if (maxZ < rMinZ || minZ > rMaxZ) return
    if (depthLeft > 0) {
      const eAB = Math.hypot(b.p[0] - a.p[0], b.p[1] - a.p[1], b.p[2] - a.p[2])
      const eBC = Math.hypot(c.p[0] - b.p[0], c.p[1] - b.p[1], c.p[2] - b.p[2])
      const eCA = Math.hypot(a.p[0] - c.p[0], a.p[1] - c.p[1], a.p[2] - c.p[2])
      const maxE = Math.max(eAB, eBC, eCA)
      if (maxE > maxSubEdge) {
        if (eAB >= eBC && eAB >= eCA) {
          const m = lerpSubV(a, b, 0.5)
          processTri(a, m, c, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
        } else if (eBC >= eCA) {
          const m = lerpSubV(b, c, 0.5)
          processTri(a, b, m, depthLeft - 1); processTri(a, m, c, depthLeft - 1)
        } else {
          const m = lerpSubV(c, a, 0.5)
          processTri(a, b, m, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
        }
        return
      }
    }
    const verts = [a, b, c] as const
    const ds = [scalarAt(a), scalarAt(b), scalarAt(c)]
    const fin = [Number.isFinite(ds[0]), Number.isFinite(ds[1]), Number.isFinite(ds[2])] as const
    const finCount = (fin[0] ? 1 : 0) + (fin[1] ? 1 : 0) + (fin[2] ? 1 : 0)
    if (finCount < 2) return
    const pts: SubV[] = []
    if (finCount === 3) {
      if (ds[0] < 0 && ds[1] < 0 && ds[2] < 0) return
      if (ds[0] >= 0 && ds[1] >= 0 && ds[2] >= 0) {
        // A small triangle below maxSubEdge can still clip a corner of a removed cell between two covered vertices.
        // Check midpoints of cross-cell edges before rejecting an all-covered leaf.
        if (depthLeft > 0) {
          const sameCell = (u: SubV, w: SubV) =>
            Math.floor(u.s[0] * occScale - ox) === Math.floor(w.s[0] * occScale - ox)
            && Math.floor(u.s[1] * occScale - oy) === Math.floor(w.s[1] * occScale - oy)
            && Math.floor(u.s[2] * occScale - oz) === Math.floor(w.s[2] * occScale - oz)
          if (!sameCell(a, b)) {
            const m = lerpSubV(a, b, 0.5)
            const dm = scalarAt(m)
            if (Number.isFinite(dm) && dm < 0) {
              processTri(a, m, c, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
              return
            }
          }
          if (!sameCell(b, c)) {
            const m = lerpSubV(b, c, 0.5)
            const dm = scalarAt(m)
            if (Number.isFinite(dm) && dm < 0) {
              processTri(a, b, m, depthLeft - 1); processTri(a, m, c, depthLeft - 1)
              return
            }
          }
          if (!sameCell(c, a)) {
            const m = lerpSubV(c, a, 0.5)
            const dm = scalarAt(m)
            if (Number.isFinite(dm) && dm < 0) {
              processTri(a, b, m, depthLeft - 1); processTri(m, b, c, depthLeft - 1)
              return
            }
          }
        }
        return
      }
      for (let j = 0; j < 3; j++) {
        const k = (j + 1) % 3
        if ((ds[j] < 0) === (ds[k] < 0)) continue
        const t = ds[j] / (ds[j] - ds[k])
        pts.push(lerpSubV(verts[j], verts[k], t))
      }
    } else {
      // One vertex lies in outside air (NaN): preserve the valid carve crossing if the other two straddle alive/carved,
      // terminating the collar cleanly where the alive shell ends along the (alive, outside-air) edge.
      const airIdx = !fin[0] ? 0 : !fin[1] ? 1 : 2
      const i0 = (airIdx + 1) % 3, i1 = (airIdx + 2) % 3
      if ((ds[i0] < 0) === (ds[i1] < 0)) return
      const aliveIdx = ds[i0] >= 0 ? i0 : i1
      const carvedIdx = ds[i0] < 0 ? i0 : i1
      const tCross = ds[aliveIdx] / (ds[aliveIdx] - ds[carvedIdx])
      pts.push(lerpSubV(verts[aliveIdx], verts[carvedIdx], tCross))
      let lo = 0, hi = 1
      for (let step = 0; step < 4; step++) {
        const mid = (lo + hi) * 0.5
        const sv = scalarAt(lerpSubV(verts[aliveIdx], verts[airIdx], mid))
        if (Number.isFinite(sv) && sv >= 0) lo = mid; else hi = mid
      }
      pts.push(lerpSubV(verts[aliveIdx], verts[airIdx], (lo + hi) * 0.5))
    }
    if (pts.length !== 2) return
    const p0 = pts[0], p1 = pts[1]
    const seg = add(p1.p, p0.p, -1)
    if (length(seg) < 1e-4) return
    const avgNRaw = add(p0.n, p1.n)
    const avgNLen = length(avgNRaw)
    const avgN = avgNLen > 1e-5 ? mul(avgNRaw, 1 / avgNLen) : p0.n
    const midP: V3 = [(p0.p[0] + p1.p[0]) * 0.5, (p0.p[1] + p1.p[1]) * 0.5, (p0.p[2] + p1.p[2]) * 0.5]
    const midS: V3 = [(p0.s[0] + p1.s[0]) * 0.5, (p0.s[1] + p1.s[1]) * 0.5, (p0.s[2] + p1.s[2]) * 0.5]
    const [, grad] = signedDistAndGrad(
      midS[0] * occScale - ox, midS[1] * occScale - oy, midS[2] * occScale - oz,
      avgN[0], avgN[1], avgN[2],
      midP[0], midP[1], midP[2],
    )
    const holeTanRaw = add(grad, avgN, -dot(grad, avgN))
    const holeTanLen = length(holeTanRaw)
    const holeDir = holeTanLen > 1e-4 ? mul(holeTanRaw, 1 / holeTanLen) : [0, 1, 0] as V3
    // Tuck outer edge slightly beneath the surviving exterior rim so organic noise ripples leave zero pinholes,
    // then curl the inner edge subtly into the cavity like blast-torn sheet steel.
    const lipOut0 = add(add(p0.p, p0.n, -0.04), holeDir, -0.14)
    const lipOut1 = add(add(p1.p, p1.n, -0.04), holeDir, -0.14)
    const lipIn0 = add(add(p0.p, p0.n, -collarDepth), holeDir, collarDepth * 0.14)
    const lipIn1 = add(add(p1.p, p1.n, -collarDepth), holeDir, collarDepth * 0.14)
    const edgeA = add(lipOut1, lipOut0, -1)
    const edgeB = add(lipIn0, lipOut0, -1)
    const rawWallN = cross(edgeA, edgeB)
    const wallNLen = length(rawWallN)
    const flip = wallNLen > 1e-5 && dot(rawWallN, holeDir) < 0
    const wallN = wallNLen > 1e-5 ? mul(rawWallN, (flip ? -1 : 1) / wallNLen) : holeDir
    // Keep both support offsets on the same inward side so length(rest - support) increases monotonically from
    // outer torn steel lip (~2.15 -> bright sheared steel) to inner recessed edge (~3.6 -> dark charred steel).
    const c0Out: CapCorner = { rest: lipOut0, support: add(lipOut0, p0.n, -2.15) }
    const c1Out: CapCorner = { rest: lipOut1, support: add(lipOut1, p1.n, -2.15) }
    const c0In: CapCorner = { rest: lipIn0, support: add(lipIn0, p0.n, -3.6) }
    const c1In: CapCorner = { rest: lipIn1, support: add(lipIn1, p1.n, -3.6) }
    emitClippedQuad(flip ? [c1Out, c0Out, c0In, c1In] : [c0Out, c1Out, c1In, c0In], wallN)
  }

  for (const range of mesh.ranges) {
    if (range.layer === 1 || range.layer === 5 || range.layer === 6) continue
    for (let i = range.first; i < range.first + range.count; i += 3) {
      const i0 = indices.getUint16(i * 2, true)
      const o0 = i0 * VERTEX_BYTES
      const part0 = v.getUint8(o0 + 19)
      const flags0 = v.getUint8(o0 + 17)
      if (part0 === HERO_PART_ID.ENGINE_BAY || (flags0 & 4) !== 0 || !((partMask >>> part0) & 1)) continue
      const i1 = indices.getUint16((i + 1) * 2, true)
      const i2 = indices.getUint16((i + 2) * 2, true)
      const x0 = posCache[i0 * 3], y0 = posCache[i0 * 3 + 1], z0 = posCache[i0 * 3 + 2]
      const x1 = posCache[i1 * 3], y1 = posCache[i1 * 3 + 1], z1 = posCache[i1 * 3 + 2]
      const x2 = posCache[i2 * 3], y2 = posCache[i2 * 3 + 1], z2 = posCache[i2 * 3 + 2]
      if (Math.max(x0, x1, x2) < rMinX || Math.min(x0, x1, x2) > rMaxX
        || Math.max(y0, y1, y2) < rMinY || Math.min(y0, y1, y2) > rMaxY
        || Math.max(z0, z1, z2) < rMinZ || Math.min(z0, z1, z2) > rMaxZ) continue
      const n0: V3 = [nrmCache[i0 * 3], nrmCache[i0 * 3 + 1], nrmCache[i0 * 3 + 2]]
      const n1: V3 = [nrmCache[i1 * 3], nrmCache[i1 * 3 + 1], nrmCache[i1 * 3 + 2]]
      const n2: V3 = [nrmCache[i2 * 3], nrmCache[i2 * 3 + 1], nrmCache[i2 * 3 + 2]]
      const d0 = depthOfVertex(i0), d1 = depthOfVertex(i1), d2 = depthOfVertex(i2)
      processTri(
        { p: [x0, y0, z0], n: n0, s: [x0 - n0[0] * d0, y0 - n0[1] * d0, z0 - n0[2] * d0] },
        { p: [x1, y1, z1], n: n1, s: [x1 - n1[0] * d1, y1 - n1[1] * d1, z1 - n1[2] * d1] },
        { p: [x2, y2, z2], n: n2, s: [x2 - n2[0] * d2, y2 - n2[1] * d2, z2 - n2[2] * d2] },
        carveSubDepth,
      )
    }
  }

  // Part B (coarse-core mesh cars): watertight recessed dark structural chassis backing walls on surviving coarse
  // cells directly behind the non-planar carved cavity, clamped inside the hull so they never poke through paint.
  if (backWall) {
    // Compute exterior mesh rest AABB so chassis backing never pokes beyond the outer shell bounds.
    let mMinX = Infinity, mMinY = Infinity, mMinZ = Infinity
    let mMaxX = -Infinity, mMaxY = -Infinity, mMaxZ = -Infinity
    for (let i = 0; i < vCount; i++) {
      const px = posCache[i * 3], py = posCache[i * 3 + 1], pz = posCache[i * 3 + 2]
      if (px < mMinX) mMinX = px; if (px > mMaxX) mMaxX = px
      if (py < mMinY) mMinY = py; if (py > mMaxY) mMaxY = py
      if (pz < mMinZ) mMinZ = pz; if (pz > mMaxZ) mMaxZ = pz
    }
    const hullPad = 0.6
    const clampAxis = (val: number, lo: number, hi: number): number =>
      hi - lo > hullPad * 2 ? Math.max(lo + hullPad, Math.min(hi - hullPad, val)) : val
    const clampHull = (v3: V3): V3 => [
      clampAxis(v3[0], mMinX, mMaxX),
      clampAxis(v3[1], mMinY, mMaxY),
      clampAxis(v3[2], mMinZ, mMaxZ),
    ]
    const FACES: readonly { readonly dir: V3; readonly u: V3; readonly v: V3 }[] = [
      { dir: [-1, 0, 0], u: [0, 0, 1], v: [0, 1, 0] },
      { dir: [1, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
      { dir: [0, -1, 0], u: [1, 0, 0], v: [0, 0, 1] },
      { dir: [0, 1, 0], u: [0, 0, 1], v: [1, 0, 0] },
      { dir: [0, 0, -1], u: [0, 1, 0], v: [1, 0, 0] },
      { dir: [0, 0, 1], u: [1, 0, 0], v: [0, 1, 0] },
    ]
    const x0 = Math.max(0, carveBox[0] - 1), x1 = Math.min(sx - 1, carveBox[3] + 1)
    const y0 = Math.max(0, carveBox[1] - 1), y1 = Math.min(sy - 1, carveBox[4] + 1)
    const z0 = Math.max(0, carveBox[2] - 1), z1 = Math.min(sz - 1, carveBox[5] + 1)
    const cornerSigns: readonly (readonly [number, number])[] = [[-1, -1], [1, -1], [1, 1], [-1, 1]]
    for (let y = y0; y <= y1; y++) {
      const yOff = y * slice
      for (let z = z0; z <= z1; z++) {
        const row = yOff + z * sx
        for (let x = x0; x <= x1; x++) {
          const val = carvedBytes[row + x]
          if ((val & 3) !== 2) continue
          const faceMask = val >> 2
          if (faceMask === 0) continue
          for (let f = 0; f < 6; f++) {
            if (((faceMask >>> f) & 1) === 0) continue
            const { dir, u, v: vAxis } = FACES[f]
            // Sit flush on the exact coarse cell face (0.5) so adjacent and perpendicular backing quads join watertight with zero pinholes.
            const cx = x + 0.5 + dir[0] * 0.50
            const cy = y + 0.5 + dir[1] * 0.50
            const cz = z + 0.5 + dir[2] * 0.50
            const quad: CapCorner[] = []
            for (const [su, sv] of cornerSigns) {
              const uAir = !baseSolid(x + u[0] * su, y + u[1] * su, z + u[2] * su)
                || !baseSolid(x + dir[0] + u[0] * su, y + dir[1] + u[1] * su, z + dir[2] + u[2] * su)
              const vAir = !baseSolid(x + vAxis[0] * sv, y + vAxis[1] * sv, z + vAxis[2] * sv)
                || !baseSolid(x + dir[0] + vAxis[0] * sv, y + dir[1] + vAxis[1] * sv, z + dir[2] + vAxis[2] * sv)
              // Full 0.51 overlap on interior corners for watertight backing; tuck corners bordering outside air safely inside the hull.
              const uSpan = uAir ? 0.28 : 0.51
              const vSpan = vAir ? 0.28 : 0.51
              const dInset = (uAir || vAir) ? 0.14 : 0.0
              const rx = (cx + u[0] * su * uSpan + vAxis[0] * sv * vSpan - dir[0] * dInset + ox) * invOcc
              const ry = (cy + u[1] * su * uSpan + vAxis[1] * sv * vSpan - dir[1] * dInset + oy) * invOcc
              const rz = (cz + u[2] * su * uSpan + vAxis[2] * sv * vSpan - dir[2] * dInset + oz) * invOcc
              const rest = clampHull([rx, ry, rz])
              // Support offset >= 4.0 shades as recessed dark charred structural chassis steel in CUT_CORE.
              quad.push({ rest, support: [rest[0] - dir[0] * 4.5, rest[1] - dir[1] * 4.5, rest[2] - dir[2] * 4.5] })
            }
            const e1 = add(quad[1].rest, quad[0].rest, -1)
            const e2 = add(quad[2].rest, quad[0].rest, -1)
            const nCross = cross(e1, e2)
            if (length(nCross) < 1e-4) continue
            emitClippedQuad(dot(nCross, dir) >= 0 ? quad : [quad[0], quad[3], quad[2], quad[1]], dir)
          }
        }
      }
    }
  }
  return Float32Array.from(out)
  } finally {
    releaseBuffer(posCache.buffer)
    releaseBuffer(nrmCache.buffer)
    releaseBuffer(depthCache.buffer)
  }
}

/** Per-lineage fine-cell thermal dose. Positions and sigma are in original primary fine cells. */
export interface HeroHit {
  triangle: number | null
  rest: [number, number, number]
  uv: [number, number]
  layer: number
  subrole: number
  instanceId: HeroSkin['id']
  distanceCells: number
}

export function pickAsset(
  asset: Asset,
  instance: HeroInstance,
  eye: V3,
  direction: V3,
  maxDistance: number,
  cachedLive?: SkinState['live'],
): HeroHit | undefined {
  const { mesh, backing, size: [w, h, d], gridSize: [gw, gh, gd], gridPer, gridOrigin } = asset
  const planes = normalizePlanes(instance.planes ?? [])
  const restOrigin = instance.deformOrigin ?? [0, 0, 0], scale = instance.deformScale ?? 1
  const m = instance.worldMat
  const transform = (p: V3, layer: number, subrole: number, part: number): V3 => {
    const [x, y, z] = heroPickMove(instance.deform, p, layer, subrole, part, restOrigin, scale)
    return [m[0]*x + m[4]*y + m[8]*z + m[12], m[1]*x + m[5]*y + m[9]*z + m[13], m[2]*x + m[6]*y + m[10]*z + m[14]]
  }
  const live = instance.live
  const liveScale = live?.scale ?? 1
  const planesKey = planes.length ? planes.map(p => `${p[0]},${p[1]},${p[2]},${p[3]}`).join(';') : ''
  const liveCarved = live
    ? (cachedLive && cachedLive.grid === live && cachedLive.revision === live.revision
        && Math.abs(cachedLive.scale - liveScale) < 1e-6 && cachedLive.planesKey === planesKey && cachedLive.carvedBytes
        ? { bytes: cachedLive.carvedBytes, hasNonPlanarCarve: cachedLive.hasNonPlanarCarve, carveMask: cachedLive.carveMask, carveBox: cachedLive.carveBox }
        : buildCarvedOccupancy(live, asset, liveScale, planes))
    : null
  const deformHashPick = (x: number, y: number, z: number): number => {
    const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453
    return s - Math.floor(s)
  }
  const deformNoisePick = (x: number, y: number, z: number): number => {
    const cx = Math.floor(x), cy = Math.floor(y), cz = Math.floor(z)
    const fx = x - cx, fy = y - cy, fz = z - cz
    const ex = fx * fx * (3 - 2 * fx), ey = fy * fy * (3 - 2 * fy), ez = fz * fz * (3 - 2 * fz)
    const n000 = deformHashPick(cx, cy, cz), n100 = deformHashPick(cx + 1, cy, cz)
    const n010 = deformHashPick(cx, cy + 1, cz), n110 = deformHashPick(cx + 1, cy + 1, cz)
    const n001 = deformHashPick(cx, cy, cz + 1), n101 = deformHashPick(cx + 1, cy, cz + 1)
    const n011 = deformHashPick(cx, cy + 1, cz + 1), n111 = deformHashPick(cx + 1, cy + 1, cz + 1)
    const nx00 = n000 + (n100 - n000) * ex, nx10 = n010 + (n110 - n010) * ex
    const nx01 = n001 + (n101 - n001) * ex, nx11 = n011 + (n111 - n011) * ex
    const nxy0 = nx00 + (nx10 - nx00) * ey, nxy1 = nx01 + (nx11 - nx01) * ey
    return nxy0 + (nxy1 - nxy0) * ez
  }
  const liveCarvedCovered = (sup: V3, norm: V3, pt: V3, layer: number): boolean => {
    if (!live || !liveCarved) return true
    const [sx, sy, sz] = live.size
    const [ox, oy, oz] = live.origin
    const slice = sx * sz
    const at = (cx: number, cy: number, cz: number): number =>
      cx >= 0 && cx < sx && cy >= 0 && cy < sy && cz >= 0 && cz < sz ? liveCarved.bytes[cy * slice + cz * sx + cx] : 0
    const qx = sup[0] * liveScale - ox, qy = sup[1] * liveScale - oy, qz = sup[2] * liveScale - oz
    let hx = qx, hy = qy, hz = qz
    let cx = Math.floor(hx), cy = Math.floor(hy), cz = Math.floor(hz)
    let hitV = at(cx, cy, cz)
    if (hitV === 0) {
      const q1x = qx - norm[0] * 0.25, q1y = qy - norm[1] * 0.25, q1z = qz - norm[2] * 0.25
      const c1x = Math.floor(q1x), c1y = Math.floor(q1y), c1z = Math.floor(q1z)
      if (c1x !== cx || c1y !== cy || c1z !== cz) {
        hitV = at(c1x, c1y, c1z)
        hx = q1x; hy = q1y; hz = q1z; cx = c1x; cy = c1y; cz = c1z
      }
    }
    if (hitV === 0) return false
    if ((hitV & 3) === 2 && (hitV >> 2) !== 0 && layer !== 1) {
      const mask = hitV >> 2
      const fx = Math.max(0, Math.min(1, hx - cx))
      const fy = Math.max(0, Math.min(1, hy - cy))
      const fz = Math.max(0, Math.min(1, hz - cz))
      const dNX = (mask & 1) ? fx : 2, dPX = (mask & 2) ? 1 - fx : 2
      const dNY = (mask & 4) ? fy : 2, dPY = (mask & 8) ? 1 - fy : 2
      const dNZ = (mask & 16) ? fz : 2, dPZ = (mask & 32) ? 1 - fz : 2
      const dX = Math.min(dNX, dPX), dY = Math.min(dNY, dPY), dZ = Math.min(dNZ, dPZ)
      let dRim = Math.min(dX, dY, dZ)
      const cx0 = Math.max(0.5 - dX, 0), cy0 = Math.max(0.5 - dY, 0), cz0 = Math.max(0.5 - dZ, 0)
      const cLen = Math.hypot(cx0, cy0, cz0)
      if (cLen > 1e-4) dRim = 0.5 - cLen
      const rip = (deformNoisePick(pt[0] * 1.15, pt[1] * 1.15, pt[2] * 1.15) - 0.5) * 0.06
        + (deformNoisePick(pt[0] * 2.8, pt[1] * 2.8, pt[2] * 2.8) - 0.5) * 0.03
      if (dRim + rip < 0) return false
    }
    return true
  }
  const invPer = 1 / (gridPer || 1)
  const backingSolid = (gx: number, gy: number, gz: number) => {
    const x = Math.floor(gx), y = Math.floor(gy), z = Math.floor(gz)
    return x >= 0 && x < gw && y >= 0 && y < gh && z >= 0 && z < gd && backing[(y * gd + z) * gw + x] !== 0
  }
  const backingDepthOf = (p: V3, n: V3): number => Math.max(0, heroBackingStep(backingSolid,
    p[0] * invPer + gridOrigin[0], p[1] * invPer + gridOrigin[1], p[2] * invPer + gridOrigin[2], n[0], n[1], n[2])) * 0.25 * gridPer
  const partMask = (instance.partMask ?? HERO_ALL_PARTS) >>> 0
  const shellOpened = gridPer > 1 && (planes.length > 0 || Boolean(live) || ((partMask & HERO_BODY_PANEL_MASK) !== HERO_BODY_PANEL_MASK))
  const ray = mul(direction, 1 / (Math.hypot(...direction) || 1))
  type Vertex = { p: V3; q: V3; n: V3; uv: readonly [number, number]; support: V3; flags: number; part: number }
  let hit: HeroHit | undefined
  let best = maxDistance
  const test = (a: Vertex, b: Vertex, c: Vertex, layer: number, subrole: number, triangle: number | null) => {
    const e = add(b.q, a.q, -1), f = add(c.q, a.q, -1)
    const perpendicular = cross(ray, f)
    const det = dot(e, perpendicular)
    if (Math.abs(det) < 1e-9 || (det < 0 && layer !== 1 && layer !== 5 && layer !== HERO_CUT_CORE && !instance.ejected && !shellOpened && !(a.flags & 4))) return
    const rel = add(eye, a.q, -1), q = cross(rel, e)
    const u = dot(rel, perpendicular) / det, v = dot(ray, q) / det
    if (u < 0 || v < 0 || u + v > 1) return
    const distance = dot(f, q) / det
    if (distance <= 0 || distance >= best) return
    const interp = (p: V3, r: V3, s: V3) => add(add(mul(p, 1-u-v), r, u), s, v)
    const point = interp(a.p, b.p, c.p)
    if (planes.slice(-4).some(plane => dot(planeNormal(plane), point) + plane[3] < -.0001)) return
    const cropExempt = layer !== HERO_CUT_CORE && heroCropExempt(layer, subrole, a.part, a.flags)
    const skipOccupancy = (layer === HERO_CUT_CORE)
      || (!!instance.ejected && partMask !== HERO_ALL_PARTS && layer !== HERO_CUT_CORE)
      || cropExempt
    if (skipOccupancy) {
      if (layer === HERO_CUT_CORE) {
        if (point[0] < -0.5 || point[1] < -0.5 || point[2] < -0.5 || point[0] > w + 0.5 || point[1] > h + 0.5 || point[2] > d + 0.5) return
        if (live) {
          const [sx, sy, sz] = live.size
          const pad = liveScale < 0.99 ? 0.75 : 2
          const ox = point[0] * liveScale - live.origin[0], oy = point[1] * liveScale - live.origin[1], oz = point[2] * liveScale - live.origin[2]
          if (ox < -pad || oy < -pad || oz < -pad || ox > sx + pad || oy > sy + pad || oz > sz + pad) return
        }
      } else if (cropExempt && live) {
        const [sx, sy, sz] = live.size
        const ox = Math.floor(point[0] * liveScale - live.origin[0]), oy = Math.floor(point[1] * liveScale - live.origin[1]), oz = Math.floor(point[2] * liveScale - live.origin[2])
        if (ox < 0 || ox >= sx || oy < 0 || oy >= sy || oz < 0 || oz >= sz) return
      }
    } else if (live) {
      const sup = interp(a.support, b.support, c.support)
      const norm = interp(a.n, b.n, c.n)
      if (!liveCarvedCovered(sup, norm, point, layer)) return
    }
    best = distance
    hit = { triangle, rest: [...point], uv: [a.uv[0]*(1-u-v)+b.uv[0]*u+c.uv[0]*v, a.uv[1]*(1-u-v)+b.uv[1]*u+c.uv[1]*v],
      layer, subrole, instanceId: instance.skin.id, distanceCells: distance }
  }
  const bytes = new DataView(mesh.vertices.buffer, mesh.vertices.byteOffset, mesh.vertices.byteLength)
  const indices = new DataView(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)
  const vertices: Vertex[] = []
  for (let i = 0; i < bytes.byteLength; i += VERTEX_BYTES) {
    const p: V3 = [readHalf(bytes.getUint16(i, true)), readHalf(bytes.getUint16(i+2, true)), readHalf(bytes.getUint16(i+4, true))]
    let x = Math.max(-1, bytes.getInt16(i+8, true)/32767), y = Math.max(-1, bytes.getInt16(i+10, true)/32767)
    const z = 1-Math.abs(x)-Math.abs(y)
    if (z < 0) [x,y] = [(1-Math.abs(y))*Math.sign(x || 1), (1-Math.abs(x))*Math.sign(y || 1)]
    const n = mul([x,y,z], 1/Math.hypot(x,y,z))
    const depth = backingDepthOf(p, n)
    vertices.push({ p, q: transform(p, bytes.getUint8(i+16), bytes.getUint8(i+18), bytes.getUint8(i+19)), support: add(p, n, -depth), n,
      uv: [bytes.getUint16(i+12, true)/65535, bytes.getUint16(i+14, true)/65535], flags: bytes.getUint8(i+17), part: bytes.getUint8(i+19) })
  }
  for (const range of mesh.ranges) for (let i = range.first; i < range.first + range.count; i += 3) {
    const a = vertices[indices.getUint16(i*2, true)]!
    if (!((partMask >>> a.part) & 1)) continue
    test(a, vertices[indices.getUint16(i*2+2, true)]!, vertices[indices.getUint16(i*2+4, true)]!,
      range.layer, range.subrole, i/3)
  }
  const backWall = asset.gridPer > 1 || (!!instance.ejected && (instance.hasEngineBay ?? mesh.hasEngineBay))
  const thick = capThickness(instance.sheetThickness)
  const testCapStream = (caps: Float32Array) => {
    const cap = (i: number): Vertex => {
      const p: V3 = [caps[i], caps[i+1], caps[i+2]]
      return { p, q: transform(p, HERO_CUT_CORE, 0, 0), support: [caps[i+6], caps[i+7], caps[i+8]], n: [caps[i+3], caps[i+4], caps[i+5]], uv: [0, 0], flags: 0, part: 0 }
    }
    for (let i = 0; i < caps.length; i += 27) test(cap(i), cap(i+9), cap(i+18), HERO_CUT_CORE, 0, null)
  }
  if (planes.length) {
    testCapStream(makeCaps(mesh, planes, thick, backWall, partMask))
  }
  if (live && liveCarved?.hasNonPlanarCarve && liveCarved.carveMask && liveCarved.carveBox) {
    testCapStream(makeCarveCaps(asset, liveCarved.carveMask, liveCarved.bytes, liveCarved.carveBox, live, liveScale, planes, thick, backWall, partMask))
  }
  return hit
}


export function normalizePlanes(planes: readonly HeroPlane[]): HeroPlane[] {
  return planes.map(p => {
    const len = length(planeNormal(p))
    if (!Number.isFinite(len+p[3]) || len < 1e-8) throw new RangeError('Invalid hero cut plane')
    return [p[0]/len,p[1]/len,p[2]/len,p[3]/len]
  })
}

export function checkCrop(crop: HeroCrop, original: V3) {
  if (!Number.isSafeInteger(crop.revision)) throw new RangeError('Invalid hero occupancy crop')
  if (crop.scale !== undefined) {
    if (!Number.isFinite(crop.scale) || crop.scale <= 0 || !crop.origin.every(Number.isFinite)
        || crop.size.some(n => !Number.isSafeInteger(n) || n <= 0)) {
      throw new RangeError('Invalid hero occupancy crop')
    }
    return
  }
  if (crop.origin.some((n,i) =>
    !Number.isSafeInteger(n) || n < 0 || n + crop.size[i] > original[i])) throw new RangeError('Invalid hero occupancy crop')
}

export interface CarvedOccupancyResult {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly carveMask: Uint8Array<ArrayBuffer> | null
  readonly hasNonPlanarCarve: boolean
  readonly carveBox: readonly [number, number, number, number, number, number] | null
}

/**
 * Packs a carved live occupancy grid into r8uint bytes (#1141, #1146):
 * - `0` = empty (carved or outside air)
 * - `1` = intact live cell (no non-planar carved neighbor within 1 cell)
 * - `2` = live cell diagonally (26-connected) bordering a non-planar carved hole
 * - `2 | (faceMask << 2)` = live cell 6-face bordering one or more non-planar carved-away baseline solid cells
 *   (bits 2..7 encode `-X,+X,-Y,+Y,-Z,+Z` carved neighbors so the fragment shader computes continuous distance & edge curl
 *   with zero extra texture loads).
 */
export function buildCarvedOccupancy(
  live: HeroCrop,
  asset: Asset,
  occScale: number,
  planes: readonly HeroPlane[],
): CarvedOccupancyResult {
  const [sx, sy, sz] = live.size
  const n = sx * sy * sz
  const out = new Uint8Array(n)
  const kinds = live.kinds
  for (let i = 0; i < n; i++) if (kinds[i] !== 0) out[i] = 1
  const [gw, gh, gd] = asset.gridSize
  const backing = asset.solidMask
  if (!backing.length || backing.length !== gw * gh * gd) {
    return { bytes: out, carveMask: null, hasNonPlanarCarve: false, carveBox: null }
  }
  const slice = sx * sz, gSlice = gw * gd
  const invScale = 1 / (occScale || 1)
  const gridFactor = invScale / (asset.gridPer || 1)
  const ox = live.origin[0], oy = live.origin[1], oz = live.origin[2]
  const gox = asset.gridOrigin[0], goy = asset.gridOrigin[1], goz = asset.gridOrigin[2]
  const baseSolid = (lx: number, ly: number, lz: number): boolean => {
    const gx = Math.floor((lx + ox + 0.5) * gridFactor + gox)
    const gy = Math.floor((ly + oy + 0.5) * gridFactor + goy)
    const gz = Math.floor((lz + oz + 0.5) * gridFactor + goz)
    return gx >= 0 && gx < gw && gy >= 0 && gy < gh && gz >= 0 && gz < gd && backing[gy * gSlice + gz * gw + gx] !== 0
  }
  const planeClipped = (lx: number, ly: number, lz: number): boolean => {
    if (!planes.length) return false
    const rx = (lx + ox + 0.5) * invScale, ry = (ly + oy + 0.5) * invScale, rz = (lz + oz + 0.5) * invScale
    for (let k = 0; k < planes.length; k++) {
      const p = planes[k]
      if (p[0] * rx + p[1] * ry + p[2] * rz + p[3] < 0.25 * invScale) return true
    }
    return false
  }
  const carveMask = new Uint8Array(n)
  let minX = sx, minY = sy, minZ = sz, maxX = -1, maxY = -1, maxZ = -1
  let hasNonPlanarCarve = false
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      for (let x = 0; x < sx; x++) {
        if (out[row + x] === 0 && baseSolid(x, y, z) && !planeClipped(x, y, z)) {
          carveMask[row + x] = 1
          hasNonPlanarCarve = true
          if (x < minX) minX = x; if (x > maxX) maxX = x
          if (y < minY) minY = y; if (y > maxY) maxY = y
          if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
        }
      }
    }
  }
  const isCarvedSolid = (nx: number, ny: number, nz: number): boolean => {
    if (nx >= 0 && nx < sx && ny >= 0 && ny < sy && nz >= 0 && nz < sz) {
      return carveMask[ny * slice + nz * sx + nx] !== 0
    }
    return baseSolid(nx, ny, nz) && !planeClipped(nx, ny, nz)
  }
  const DIRS = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]] as const
  for (let y = 0; y < sy; y++) {
    const yOff = y * slice
    for (let z = 0; z < sz; z++) {
      const row = yOff + z * sx
      for (let x = 0; x < sx; x++) {
        if (out[row + x] === 0) continue
        let faceMask = 0
        for (let d = 0; d < 6; d++) {
          const nx = x + DIRS[d][0], ny = y + DIRS[d][1], nz = z + DIRS[d][2]
          if (isCarvedSolid(nx, ny, nz)) {
            faceMask |= 1 << d
            hasNonPlanarCarve = true
            if (nx < minX) minX = nx; if (nx > maxX) maxX = nx
            if (ny < minY) minY = ny; if (ny > maxY) maxY = ny
            if (nz < minZ) minZ = nz; if (nz > maxZ) maxZ = nz
          }
        }
        if (faceMask !== 0) out[row + x] = 2 | (faceMask << 2)
      }
    }
  }
  if (!hasNonPlanarCarve) {
    return { bytes: out, carveMask: null, hasNonPlanarCarve: false, carveBox: null }
  }
  // Tag 26-connected diagonal-only rim neighbors as `3 | (diagMask << 2)` so carved rim shading is
  // C0-continuous across cell corners and handles sparse 1-cell shells without midpoint jumps.
  const dx0 = Math.max(0, minX - 1), dx1 = Math.min(sx - 1, maxX + 1)
  const dy0 = Math.max(0, minY - 1), dy1 = Math.min(sy - 1, maxY + 1)
  const dz0 = Math.max(0, minZ - 1), dz1 = Math.min(sz - 1, maxZ + 1)
  for (let y = dy0; y <= dy1; y++) {
    const yOff = y * slice
    for (let z = dz0; z <= dz1; z++) {
      const row = yOff + z * sx
      for (let x = dx0; x <= dx1; x++) {
        if (out[row + x] !== 1) continue
        let diagMask = 0
        for (let oy2 = -1; oy2 <= 1; oy2++) {
          for (let oz2 = -1; oz2 <= 1; oz2++) {
            for (let ox2 = -1; ox2 <= 1; ox2++) {
              if ((ox2 === 0 ? 0 : 1) + (oy2 === 0 ? 0 : 1) + (oz2 === 0 ? 0 : 1) < 2) continue
              if (isCarvedSolid(x + ox2, y + oy2, z + oz2)) {
                if (ox2 < 0) diagMask |= 1; else if (ox2 > 0) diagMask |= 2
                if (oy2 < 0) diagMask |= 4; else if (oy2 > 0) diagMask |= 8
                if (oz2 < 0) diagMask |= 16; else if (oz2 > 0) diagMask |= 32
              }
            }
          }
        }
        if (diagMask !== 0) {
          // If removed diagonals sit on opposite sides of any axis, clear diagMask to 0 (tag 3) so the decoder never
          // combines opposite signs from different diagonal neighbors into a phantom uncarved corner.
          if ((diagMask & 3) === 3 || (diagMask & 12) === 12 || (diagMask & 48) === 48) diagMask = 0
          out[row + x] = 3 | (diagMask << 2)
        }
      }
    }
  }
  return {
    bytes: out,
    carveMask,
    hasNonPlanarCarve: true,
    carveBox: [minX, minY, minZ, maxX, maxY, maxZ],
  }
}

/** A new device gets a fresh renderer. Reuse validated descriptors and the authoritative coarse core grids. */
