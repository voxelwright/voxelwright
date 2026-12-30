// Render the phone's WebP portraits from the actual vehicle cells, for the cars with no mesh. A mesh car's portrait
// is photographed on the podium (sf/valet-podium.ts, #938). Uses ImageMagick (`magick`) or `ffmpeg`.
// node engine/sf/valet-portraits.ts [scooter ...]
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { unrun } from '../page/runs.ts'
import { carModels, carColors } from '../page/summon.ts'
import { meshFleet } from '../page/valet-models.ts'
import type { ValetRecord } from './valet-fleet.ts'

function hasCmd(cmd: string, args: string[]) {
  try { execFileSync(cmd, args, { stdio: 'ignore' }); return true } catch { return false }
}
const encoder = hasCmd('magick', ['-version']) ? 'magick' : hasCmd('ffmpeg', ['-version']) ? 'ffmpeg' : null
if (!encoder) throw new Error('valet-portraits.ts requires ImageMagick (`magick`) or `ffmpeg`')

const width = 900, height = 410
const folder = new URL('../page/valet/', import.meta.url)
const paintMarker = 128
const models = process.argv.slice(2)
for (const model of models) if (meshFleet.includes(model)) throw new Error(`${model} has a mesh: its portraits come from the podium (sf/valet-podium.ts)`)
for (const model of models.length ? models : Object.keys(carModels).filter((m) => !meshFleet.includes(m))) render(model)

function vehicle(model: string) {
  // valet-fleet.ts writes these files. `as unknown as string`: JSON.parse reads a Buffer as its text.
  const rec: ValetRecord = JSON.parse(readFileSync(new URL(model + '.json', folder)) as unknown as string)
  const look = rec.fine?.[0]
  const { runs, palette, roles } = look ?? rec.body
  const size = look?.size ?? rec.size
  const kinds = palette.map((kind, i) => roles?.[i] === 'paint' ? 12 | paintMarker : kind & ~paintMarker)
  // Only what a player can drive is in the Valet, so it has a motor.
  return { size, cells: unrun(runs, size[0] * size[1] * size[2], kinds), reverse: rec.motor!.front === 1 }
}

function render(model: string) {
  const { cells, size: [length, tall, wide], reverse } = vehicle(model)
  const at = (x: number, y: number, z: number) => {
    if (x < 0 || x >= length || y < 0 || y >= tall || z < 0 || z >= wide) return 0
    return cells[(reverse ? length - 1 - x : x) + length * ((reverse ? wide - 1 - z : z) + wide * y)]
  }

  // Front three-quarter from headlamp height. A finite camera distance gives the near wheel
  // and bumper more presence than the far wheel, while keeping both ends inside the frame.
  const yaw = 46 * Math.PI / 180, sin = Math.sin(yaw), cos = Math.cos(yaw)
  const distance = (model === 'scooter' ? 2.65 : 2.35) * length
  const lensY = tall * (model === 'kart' ? 1.16 : model === 'scooter' ? 0.62 : 0.77)
  const eye = [length / 2 + distance * sin, lensY, wide / 2 - distance * cos]
  // Fit occupied cells, since the empty corners of a bounding box can be well outside the silhouette.
  let left = Infinity, right = -Infinity, top = -Infinity, bottom = Infinity
  for (let y = 0; y < tall; y++) for (let z = 0; z < wide; z++) for (let x = 0; x < length; x++) {
    if (!at(x, y, z)) continue
    const dx = x + 0.5 - eye[0], dz = z + 0.5 - eye[2]
    const zoom = distance / (dz * cos - dx * sin)
    const u = (dx * cos + dz * sin) * zoom, v = (y + 0.5 - lensY) * zoom
    left = Math.min(left, u); right = Math.max(right, u)
    bottom = Math.min(bottom, v); top = Math.max(top, v)
  }
  const scale = Math.min(width * 0.88 / (right - left), height * 0.76 / (top - bottom))
  const images = Object.entries(carColors).map(([name, color]) => ({ name, color, pixels: Buffer.alloc(width * height * 3) }))
  const normals = new Map<number, number[]>()
  function normal(x: number, y: number, z: number) {
    const index = x + length * (z + wide * y)
    if (normals.has(index)) return normals.get(index)!
    let nx = 0, ny = 0, nz = 0
    for (let j = -3; j <= 3; j++) for (let k = -3; k <= 3; k++) for (let i = -3; i <= 3; i++) {
      const r = i * i + j * j + k * k
      if (r && r <= 11 && at(x + i, y + j, z + k)) {
        nx -= i / r; ny -= j / r; nz -= k / r
      }
    }
    const norm = Math.hypot(nx, ny, nz) || 1, result = [nx / norm, ny / norm, nz / norm]
    normals.set(index, result)
    return result
  }

  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) {
    const u = (px + 0.5 - width / 2) / scale + (left + right) / 2
    const v = (height / 2 - py - 0.5) / scale + (top + bottom) / 2
    const ray = [-sin + u * cos / distance, v / distance, cos + u * sin / distance]
    const inv = ray.map(n => 1 / (n || 1e-12))
    const enter = [length, tall, wide].map((extent, i) => Math.min(-eye[i] * inv[i], (extent - eye[i]) * inv[i]))
    const exit = [length, tall, wide].map((extent, i) => Math.max(-eye[i] * inv[i], (extent - eye[i]) * inv[i]))
    let t = Math.max(...enter) + 1e-5, end = Math.min(...exit)
    let kind = 0, light = 1, specular = 0
    while (t < end) {
      const p = ray.map((n, i) => eye[i] + t * n)
      const [x, y, z] = p.map(Math.floor)
      kind = at(x, y, z)
      if (kind) {
        const [nx, ny, nz] = normal(x, y, z)
        light = 0.43 + 0.67 * Math.max(0, nx * 0.24 + ny * 0.85 - nz * 0.46) + 0.17 * Math.max(0, -nx * 0.77 + ny * 0.62)
        const norm = Math.hypot(...ray)
        const reflectedY = (ray[1] - 2 * ny * (nx * ray[0] + ny * ray[1] + nz * ray[2])) / norm
        const gloss = kind & paintMarker ? 44 : (kind & 15) === 11 ? 32 : 9
        specular = gloss * (Math.exp(-((reflectedY - 0.36) ** 2) / 0.016) + 0.5 * Math.exp(-((reflectedY - 0.8) ** 2) / 0.03))
        break
      }
      const step = p.map((a, i) => (Math.floor(a) + (ray[i] > 0 ? 1 : 0) - a) * inv[i])
      t += Math.min(...step) + 1e-5
    }
    let shade = 22 + 22 * py / height + 13 * Math.exp(-(((px - width * 0.48) / (width * 0.47)) ** 2))
    if (!kind && ray[1] < 0) {
      const floor = -lensY / ray[1]
      const fx = (eye[0] + floor * ray[0] - length * 0.48) / (length * 0.51)
      const fz = (eye[2] + floor * ray[2] - wide * 0.48) / (wide * 0.58)
      shade *= 1 - 0.64 * Math.exp(-1.65 * (fx ** 4 + fz ** 4))
    }
    for (const image of images) {
      const color = kind & paintMarker ? image.color : kind >> 8
      const rgb = kind ? surfaceColor(kind, color) : [shade, shade * 0.99, shade * 0.95]
      const i = 3 * (py * width + px)
      for (let c = 0; c < 3; c++) image.pixels[i + c] = Math.min(255, Math.round(rgb[c] * light + specular))
    }
  }
  for (const { name, pixels } of images) {
    const path = fileURLToPath(new URL(`${model}-${name}.webp`, folder))
    if (encoder === 'magick') {
      execFileSync('magick', ['-size', `${width}x${height}`, '-depth', '8', 'rgb:-', '-resize', '600x273!', '-quality', '84', path], { input: pixels })
    } else {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${width}x${height}`, '-i', 'pipe:0', '-vf', 'scale=600:273', '-quality', '84', path], { input: pixels })
    }
  }
}

function surfaceColor(kind: number, color: number) {
  if ((kind & 15) === 11) return [46, 57, 63]
  if (color <= 15) {
    const grey = 255 * (0.86 - (color - 1) * 0.8 / 14)
    return [grey, grey, grey * 0.99]
  }
  const hue = Math.floor((color - 16) / 10) / 4
  return [5, 3, 1].map(channel => {
    const v = (channel + hue) % 6
    return 184 * (1 - 0.78 * Math.max(0, Math.min(v, 4 - v, 1)))
  })
}
