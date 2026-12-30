#!/usr/bin/env node
// Offline turntable for a character (`.chr` pack or source `.glb`): a CPU z-buffer rasterizer that draws the
// bind pose with its base-colour texture and a fixed key light, so the importer's geometry and normals can be
// judged beside a reference sheet without a GPU or the game. It reads the same stream the game uploads
// (`pos3 nrm3 tan4 uv2`, interpolated vertex normals), so smooth normals read smooth here and flat ones read flat.
//
// Usage:
//   node engine/sf/character-render.ts <file.chr|file.glb> --out shot.png [--yaw 0] [--mode tex|geo] [--w 680] [--h 1530]
//     --yaw   camera yaw in degrees around the character (0 = front, 35 = three-quarter from its left, 90 = side)
//     --mode  tex: base colour x light; geo: flat grey x light (geometry and normals only)
//     --no-map  ignore normal maps (they are applied as evalCharacter does by default)
//     --flat  shade each triangle by its own plane instead of the stored vertex normals (shows the raw geometry)
//     --crop  x,y,w,h in output pixels, applied after drawing (for close-ups)

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHR_STATIC_FLOATS, parseCharacterAuto, type CharacterAsset, type CharacterImage, type CharacterPrimitive } from '../page/character-format.ts'
import type { Bytes, Floats, Vec3 } from './shapes.ts'

/** Eight bits a sample, RGB, rows from the top. */
export interface RgbPicture<B extends Uint8Array = Uint8Array> { w: number; h: number; rgb: B }
export interface CharacterRenderOptions {
  yawDeg?: number
  /** `tex` draws the base colour; anything else is grey. */
  mode?: string
  w?: number
  h?: number
  /** Red, green and blue, 0 to 255. */
  bg?: readonly number[]
  /** Shade each triangle by its own plane. */
  flat?: boolean
  useNormalMap?: boolean
  /** Pixels to a cell, and where the character's origin is drawn. Left out: it fills the picture, and yaw 0 is its front. */
  camera?: { scale?: number; ox?: number; oy?: number }
  /** Decoded base colours by image, kept between pictures of one pack. */
  textures?: Map<number, RgbPicture | null>
}

function decodeImage(img: CharacterImage): RgbPicture | null {
  const dir = mkdtempSync(join(tmpdir(), 'vw-chr-render-'))
  try {
    const ext = img.mimeType === 'image/jpeg' ? 'jpg' : img.mimeType === 'image/webp' ? 'webp' : 'png'
    const src = join(dir, `in.${ext}`)
    writeFileSync(src, img.bytes)
    const info = spawnSync('magick', ['identify', '-format', '%w %h', src], { encoding: 'utf8' })
    const [w, h] = info.stdout.trim().split(/\s+/).map(Number)
    const raw = spawnSync('magick', [src, '-depth', '8', 'rgb:-'], { maxBuffer: 1 << 28 })
    if (raw.status !== 0 || !w || !h) return null
    return { w, h, rgb: raw.stdout }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function mulPoint(m: Floats, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

/** Bind-pose origin of node `node` in mesh space, from its inverse bind matrix (solves `IBM * p = 0`). */
function jointOrigin(asset: CharacterAsset, node: number): Vec3 | null {
  const j = asset.jointNodes.indexOf(node)
  if (j < 0) return null
  const m = asset.inverseBindMatrices.subarray(j * 16, j * 16 + 16)
  const a = [m[0], m[4], m[8], m[1], m[5], m[9], m[2], m[6], m[10]]
  const t = [-m[12], -m[13], -m[14]]
  const det = a[0] * (a[4] * a[8] - a[5] * a[7]) - a[1] * (a[3] * a[8] - a[5] * a[6]) + a[2] * (a[3] * a[7] - a[4] * a[6])
  if (Math.abs(det) < 1e-12) return null
  const solve = (col: number) => {
    const b = a.slice()
    for (let r = 0; r < 3; r++) b[r * 3 + col] = t[r]
    return (b[0] * (b[4] * b[8] - b[5] * b[7]) - b[1] * (b[3] * b[8] - b[5] * b[6]) + b[2] * (b[3] * b[7] - b[4] * b[6])) / det
  }
  return [solve(0), solve(1), solve(2)]
}

/** Yaw (degrees, renderer convention) at which the bind pose faces the camera: forward = left x up from the feet. */
export function bindFrontYaw(asset: CharacterAsset) {
  const { leftFoot, rightFoot, leftHand, rightHand } = asset.bones
  const [l, r] = leftFoot >= 0 && rightFoot >= 0 ? [leftFoot, rightFoot] : [leftHand, rightHand]
  if (l < 0 || r < 0) return 0
  const ol = jointOrigin(asset, l), or = jointOrigin(asset, r)
  if (!ol || !or) return 0
  const L = mulPoint(asset.rootNorm, ...ol), R = mulPoint(asset.rootNorm, ...or)
  const lx = L[0] - R[0], lz = L[2] - R[2]
  // forward = left x up = (-lz, 0, lx)
  const fx = -lz, fz = lx
  // Camera at yaw 0 sits on -Z looking at a character facing -Z; rotate so the camera sits along forward.
  return (Math.atan2(fx, fz) * 180) / Math.PI
}

/** Renders `asset` to an RGB buffer. Returns `{ w, h, rgb }`. */
export function renderCharacter(asset: CharacterAsset, { yawDeg = 0, mode = 'tex', w = 680, h = 1530, bg = [226, 226, 226], flat = false, useNormalMap = true, camera, textures }: CharacterRenderOptions = {}): RgbPicture<Bytes> {
  const F = CHR_STATIC_FLOATS
  const sv = asset.staticVertices
  const V = asset.vertexCount
  const m = asset.rootNorm
  const yaw = ((camera ? yawDeg : yawDeg + bindFrontYaw(asset)) * Math.PI) / 180
  const cy = Math.cos(yaw), sy = Math.sin(yaw)
  // Character faces -Z. Camera sits on -Z (front) and orbits by `yaw` towards the character's left (+X... -X).
  const px = new Float32Array(V), py = new Float32Array(V), pz = new Float32Array(V)
  const nx = new Float32Array(V), ny = new Float32Array(V), nz = new Float32Array(V)
  const tx = new Float32Array(V), ty = new Float32Array(V), tz = new Float32Array(V), tw = new Float32Array(V)
  let minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity
  for (let i = 0; i < V; i++) {
    const o = i * F
    const [x, y, z] = mulPoint(m, sv[o], sv[o + 1], sv[o + 2])
    const [ax, ay, az] = mulPoint(m, sv[o] + sv[o + 3], sv[o + 1] + sv[o + 4], sv[o + 2] + sv[o + 5])
    let dx = ax - x, dy = ay - y, dz = az - z
    const l = Math.hypot(dx, dy, dz) || 1
    dx /= l; dy /= l; dz /= l
    // view space: right = screen x, up = screen y, depth towards camera
    const vx = -(x * cy + z * sy)
    const vz = -(-x * sy + z * cy)
    px[i] = vx; py[i] = y; pz[i] = vz
    nx[i] = -(dx * cy + dz * sy); ny[i] = dy; nz[i] = -(-dx * sy + dz * cy)
    const [bx2, by2, bz2] = mulPoint(m, sv[o] + sv[o + 6], sv[o + 1] + sv[o + 7], sv[o + 2] + sv[o + 8])
    const ex2 = bx2 - x, ey2 = by2 - y, ez2 = bz2 - z
    tx[i] = -(ex2 * cy + ez2 * sy); ty[i] = ey2; tz[i] = -(-ex2 * sy + ez2 * cy); tw[i] = sv[o + 9] < 0 ? -1 : 1
    if (y < minY) minY = y
    if (y > maxY) maxY = y
    if (vx < minX) minX = vx
    if (vx > maxX) maxX = vx
  }
  const margin = 0.06
  const scale = camera?.scale ?? (h * (1 - 2 * margin)) / Math.max(1e-6, maxY - minY)
  const ox = camera?.ox ?? w / 2 - ((minX + maxX) / 2) * scale
  const oy = camera?.oy ?? h * (1 - margin) + minY * scale
  const sx = new Float32Array(V), sy2 = new Float32Array(V)
  for (let i = 0; i < V; i++) { sx[i] = ox + px[i] * scale; sy2[i] = oy - py[i] * scale }

  const tex = textures ?? new Map<number, RgbPicture | null>()
  const texFor = (prim: CharacterPrimitive) => {
    const mat = asset.materials[prim.materialIndex]
    const idx = mat ? mat.baseColorImage : -1
    if (idx === undefined || idx < 0 || !asset.images[idx]) return null
    if (!tex.has(idx)) tex.set(idx, decodeImage(asset.images[idx]))
    return tex.get(idx)
  }
  const nmap = new Map<number, RgbPicture | null>()
  const normalFor = (prim: CharacterPrimitive) => {
    const mat = asset.materials[prim.materialIndex]
    const idx = mat ? mat.normalImage : -1
    if (!useNormalMap || idx === undefined || idx < 0 || !asset.images[idx]?.bytes.byteLength) return null
    if (!nmap.has(idx)) nmap.set(idx, decodeImage(asset.images[idx]))
    return nmap.get(idx)
  }
  const factorFor = (prim: CharacterPrimitive) => asset.materials[prim.materialIndex]?.baseColorFactor ?? [1, 1, 1, 1]

  const rgb = new Uint8Array(w * h * 3)
  for (let i = 0; i < w * h; i++) { rgb[i * 3] = bg[0]; rgb[i * 3 + 1] = bg[1]; rgb[i * 3 + 2] = bg[2] }
  const depth = new Float32Array(w * h).fill(-Infinity)
  // Key light from the viewer's upper left, a little in front; fill keeps shadowed facets readable.
  let lx = -0.45, ly = 0.6, lz = 0.66
  const ll = Math.hypot(lx, ly, lz); lx /= ll; ly /= ll; lz /= ll
  const idx = asset.indices
  for (const prim of asset.primitives) {
    const t = mode === 'tex' ? texFor(prim) : null
    const nm = flat ? null : normalFor(prim)
    const f = factorFor(prim)
    for (let k = prim.firstIndex; k < prim.firstIndex + prim.indexCount; k += 3) {
      const a = idx[k], b = idx[k + 1], c = idx[k + 2]
      const x0 = sx[a], y0 = sy2[a], x1 = sx[b], y1 = sy2[b], x2 = sx[c], y2 = sy2[c]
      const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
      if (Math.abs(area) < 1e-9) continue
      let fnx = 0, fny = 0, fnz = 0
      if (flat) {
        const ux = px[b] - px[a], uy = py[b] - py[a], uz = pz[b] - pz[a]
        const vx = px[c] - px[a], vy = py[c] - py[a], vz = pz[c] - pz[a]
        fnx = uy * vz - uz * vy; fny = uz * vx - ux * vz; fnz = ux * vy - uy * vx
        if (fnx * (nx[a] + nx[b] + nx[c]) + fny * (ny[a] + ny[b] + ny[c]) + fnz * (nz[a] + nz[b] + nz[c]) < 0) { fnx = -fnx; fny = -fny; fnz = -fnz }
      }
      const bx0 = Math.max(0, Math.floor(Math.min(x0, x1, x2))), bx1 = Math.min(w - 1, Math.ceil(Math.max(x0, x1, x2)))
      const by0 = Math.max(0, Math.floor(Math.min(y0, y1, y2))), by1 = Math.min(h - 1, Math.ceil(Math.max(y0, y1, y2)))
      for (let y = by0; y <= by1; y++) {
        for (let x = bx0; x <= bx1; x++) {
          const qx = x + 0.5, qy = y + 0.5
          const w0 = ((x1 - qx) * (y2 - qy) - (x2 - qx) * (y1 - qy)) / area
          const w1 = ((x2 - qx) * (y0 - qy) - (x0 - qx) * (y2 - qy)) / area
          const w2 = 1 - w0 - w1
          if (w0 < 0 || w1 < 0 || w2 < 0) continue
          const z = w0 * pz[a] + w1 * pz[b] + w2 * pz[c]
          const p = y * w + x
          if (z <= depth[p]) continue
          depth[p] = z
          let ex = flat ? fnx : w0 * nx[a] + w1 * nx[b] + w2 * nx[c]
          let ey = flat ? fny : w0 * ny[a] + w1 * ny[b] + w2 * ny[c]
          let ez = flat ? fnz : w0 * nz[a] + w1 * nz[b] + w2 * nz[c]
          let el = Math.hypot(ex, ey, ez) || 1
          ex /= el; ey /= el; ez /= el
          let u = 0, v = 0
          if (t || nm) {
            u = w0 * sv[a * CHR_STATIC_FLOATS + 10] + w1 * sv[b * CHR_STATIC_FLOATS + 10] + w2 * sv[c * CHR_STATIC_FLOATS + 10]
            v = w0 * sv[a * CHR_STATIC_FLOATS + 11] + w1 * sv[b * CHR_STATIC_FLOATS + 11] + w2 * sv[c * CHR_STATIC_FLOATS + 11]
          }
          if (nm) {
            // As evalCharacter: Gram-Schmidt tangent, bVec = cross(n, t) * w, n * max(ts.z, 0.05). The view transform is a
            // rotation, so the frame keeps its handedness.
            let qx = w0 * tx[a] + w1 * tx[b] + w2 * tx[c], qy = w0 * ty[a] + w1 * ty[b] + w2 * ty[c], qz = w0 * tz[a] + w1 * tz[b] + w2 * tz[c]
            const d = qx * ex + qy * ey + qz * ez
            qx -= ex * d; qy -= ey * d; qz -= ez * d
            const ql = Math.hypot(qx, qy, qz)
            if (ql > 1e-6) {
              qx /= ql; qy /= ql; qz /= ql
              const sw = w0 * tw[a] + w1 * tw[b] + w2 * tw[c] < 0 ? -1 : 1
              const bx = (ey * qz - ez * qy) * sw, by = (ez * qx - ex * qz) * sw, bz = (ex * qy - ey * qx) * sw
              const mx = Math.min(nm.w - 1, Math.max(0, Math.floor((u - Math.floor(u)) * nm.w)))
              const my = Math.min(nm.h - 1, Math.max(0, Math.floor((v - Math.floor(v)) * nm.h)))
              const o = (my * nm.w + mx) * 3
              const sx = nm.rgb[o] / 127.5 - 1, sy = nm.rgb[o + 1] / 127.5 - 1, sz = Math.max(nm.rgb[o + 2] / 127.5 - 1, 0.05)
              ex = qx * sx + bx * sy + ex * sz; ey = qy * sx + by * sy + ey * sz; ez = qz * sx + bz * sy + ez * sz
              el = Math.hypot(ex, ey, ez) || 1
              ex /= el; ey /= el; ez /= el
            }
          }
          if (ez < 0) { ex = -ex; ey = -ey; ez = -ez }
          const lit = 0.38 + 0.62 * Math.max(0, ex * lx + ey * ly + ez * lz)
          let r = 0.62, g = 0.62, bl = 0.62
          if (t) {
            const tx = Math.min(t.w - 1, Math.max(0, Math.floor((u - Math.floor(u)) * t.w)))
            const ty = Math.min(t.h - 1, Math.max(0, Math.floor((v - Math.floor(v)) * t.h)))
            const o = (ty * t.w + tx) * 3
            r = (t.rgb[o] / 255) * f[0]; g = (t.rgb[o + 1] / 255) * f[1]; bl = (t.rgb[o + 2] / 255) * f[2]
          } else if (mode === 'tex') {
            r = f[0]; g = f[1]; bl = f[2]
          }
          rgb[p * 3] = Math.min(255, r * lit * 255)
          rgb[p * 3 + 1] = Math.min(255, g * lit * 255)
          rgb[p * 3 + 2] = Math.min(255, bl * lit * 255)
        }
      }
    }
  }
  return { w, h, rgb }
}

export function writePng(path: string, { w, h, rgb }: RgbPicture, crop?: readonly number[]) {
  const dir = mkdtempSync(join(tmpdir(), 'vw-chr-render-'))
  try {
    const raw = join(dir, 'out.rgb')
    writeFileSync(raw, rgb)
    const args = ['-size', `${w}x${h}`, '-depth', '8', `rgb:${raw}`]
    if (crop) args.push('-crop', `${crop[2]}x${crop[3]}+${crop[0]}+${crop[1]}`, '+repage')
    args.push(path)
    const r = spawnSync('magick', args, { stdio: 'inherit' })
    if (r.status !== 0) throw new Error(`magick failed writing ${path}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  const argv = process.argv.slice(2)
  const val = <T extends number | string | null>(flag: string, fallback: T) => {
    const i = argv.indexOf(flag)
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
  }
  const input = argv.find((a) => !a.startsWith('-') && argv[argv.indexOf(a) - 1]?.startsWith('--') !== true)
  if (!input) throw new Error('usage: character-render.ts <file.chr|file.glb> --out shot.png [--yaw 0] [--mode tex|geo]')
  const bytes = readFileSync(input)
  const asset = parseCharacterAuto(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  const img = renderCharacter(asset, {
    yawDeg: Number(val('--yaw', 0)),
    mode: val('--mode', 'tex'),
    w: Number(val('--w', 680)),
    h: Number(val('--h', 1530)),
    flat: argv.includes('--flat'),
    useNormalMap: !argv.includes('--no-map'),
  })
  const crop = val('--crop', null)?.split(',').map(Number)
  writePng(val('--out', 'character.png'), img, crop)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1) })
}
