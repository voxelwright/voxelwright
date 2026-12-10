// Original low-poly props in 10 cm cells. Local -Y is forward, -Z is up, and the hand closes at the origin.
// Broad satin planes carry the silhouette, with darker grips and small brighter fittings.
import type { FirearmId } from './sound/combat.ts'

type V3 = readonly [number, number, number]
type Profile = readonly (readonly [number, number])[]
export type WeaponToolName = 'saber' | 'rifle' | FirearmId | 'rocket' | 'laser' | 'grapple' | 'tennis'

export const WEAPON_VERTEX_FLOATS = 10 // position, flat normal, linear colour and roughness
export interface WeaponMesh {
  readonly vertices: Float32Array<ArrayBuffer>
  readonly muzzle: V3
}

export interface WeaponMount {
  weaponMesh: WeaponMesh
  handR: Float64Array
}

type Material = readonly [number, number, number, number]
const finish = (rgb: number, rough: number): Material => {
  const linear = (s: number) => (s / 255) ** 2.2
  return [linear(rgb >> 16), linear((rgb >> 8) & 255), linear(rgb & 255), rough]
}
const dark = finish(0x252b3a, 0.50)
const steel = finish(0x465368, 0.38)
const alloy = finish(0xa7b8cb, 0.31)
const grip = finish(0x282638, 0.85)
const bore = finish(0x0c1018, 0.87)
const copper = finish(0xb86442, 0.48)
const ochre = finish(0xf1aa45, 0.58)
const petrol = finish(0x276e79, 0.62)
const ice = finish(0x74e9e5, 0.31)
const plum = finish(0x704c83, 0.62)
const violet = finish(0xc195f4, 0.36)
const lacquer = finish(0xb0643f, 0.57)
const jade = finish(0x486c5b, 0.59)
const coral = finish(0xf46747, 0.47)
const string = finish(0xd8cfbb, 0.76)

function buildWeapon(muzzle: V3, build: (parts: Parts) => void): WeaponMesh {
  const data: number[] = []
  const tri = (a: V3, b: V3, c: V3, material: Material) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2]
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2]
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const length = Math.hypot(nx, ny, nz)
    for (const p of [a, b, c]) data.push(...p, nx / length, ny / length, nz / length, ...material)
  }
  // Rings are counterclockwise looking down the extrusion axis. Outer walls face away from it.
  const join = (lo: readonly V3[], hi: readonly V3[], material: Material) => {
    for (let i = 0; i < lo.length; i++) {
      const j = (i + 1) % lo.length
      tri(lo[i], lo[j], hi[j], material)
      tri(lo[i], hi[j], hi[i], material)
    }
  }
  const cap = (ring: readonly V3[], material: Material, reverse: boolean) => {
    for (let i = 1; i < ring.length - 1; i++) {
      tri(ring[0], ring[reverse ? i + 1 : i], ring[reverse ? i : i + 1], material)
    }
  }
  const prism = (profile: Profile, width: number, material: Material, x = 0) => {
    const half = width * 0.5
    const bevel = Math.min(0.11, half * 0.4)
    const cy = profile.reduce((sum, p) => sum + p[0], 0) / profile.length
    const cz = profile.reduce((sum, p) => sum + p[1], 0) / profile.length
    const ring = (at: number, inset: number): V3[] => profile.map(([y, z]) => [x + at, y + (cy - y) * inset, z + (cz - z) * inset])
    const a = ring(-half, 0.13), b = ring(-half + bevel, 0), c = ring(half - bevel, 0), d = ring(half, 0.13)
    cap(a, material, true)
    join(a, b, material)
    join(b, c, material)
    join(c, d, material)
    cap(d, material, false)
  }
  const tube = (x: number, z: number, rings: readonly TubeRing[], material: Material, sides = 8, opening = 0) => {
    const circle = (y: number, radius: number): V3[] => Array.from({ length: sides }, (_, i) => {
      const angle = (i + 0.5) * 2 * Math.PI / sides
      return [x + radius * Math.cos(angle), y, z - radius * Math.sin(angle)]
    })
    const outer = rings.map(([y, radius]) => circle(y, radius))
    for (let i = 1; i < outer.length; i++) join(outer[i - 1], outer[i], material)
    cap(outer[outer.length - 1], material, false)
    if (opening > 0) {
      const mouth = circle(rings[0][0], opening)
      const back = circle(rings[0][0] + 0.22, opening * 0.90)
      join(mouth, outer[0], material)
      join(back, mouth, bore)
      cap(back, bore, true)
    } else {
      cap(outer[0], material, true)
    }
  }
  const racketHead = () => {
    const oval = (rx: number, ry: number, z: number): V3[] => Array.from({ length: 18 }, (_, i) => {
      const angle = i * 2 * Math.PI / 18
      return [rx * Math.cos(angle), muzzle[1] + ry * Math.sin(angle), z]
    })
    const lo = oval(1.23, 1.52, -0.08), hi = oval(1.23, 1.52, 0.08)
    const inLo = oval(1.04, 1.34, -0.065), inHi = oval(1.04, 1.34, 0.065)
    join(lo, hi, petrol)
    join(inHi, inLo, petrol)
    join(inLo, lo, ice)
    join(hi, inHi, petrol)
    const thread = 0.019
    for (const x of [-0.76, -0.51, -0.25, 0, 0.25, 0.51, 0.76]) {
      const span = 1.36 * Math.sqrt(1 - (x / 1.04) ** 2)
      tube(x, 0, [[muzzle[1] - span, thread], [muzzle[1] + span, thread]], string, 5)
    }
    for (const y of [-1.02, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1.02]) {
      const width = 2.12 * Math.sqrt(1 - (y / 1.34) ** 2)
      const at = muzzle[1] + y
      prism([[at - thread, 0], [at, -thread], [at + thread, 0], [at, thread]], width, string)
    }
  }
  build({ prism, tube, racketHead })
  return { vertices: new Float32Array(data), muzzle }
}

function weapon(muzzle: V3, build: (parts: Parts) => void): () => WeaponMesh {
  let mesh: WeaponMesh | undefined
  return () => mesh ??= buildWeapon(muzzle, build)
}

type TubeRing = readonly [y: number, radius: number]
interface Parts {
  prism(profile: Profile, width: number, material: Material, x?: number): void
  tube(x: number, z: number, rings: readonly TubeRing[], material: Material, sides?: number, opening?: number): void
  racketHead(): void
}

const pistolGrip: Profile = [[-0.63, -0.04], [0.41, -0.04], [0.69, 0.81], [0.43, 1.08], [-0.19, 1], [-0.4, 0.76]]
const guardFront: Profile = [[-1.34, 0.03], [-1.18, 0.02], [-1.05, 0.51], [-1.25, 0.58], [-1.43, 0.39]]
const guardBase: Profile = [[-1.25, 0.53], [-0.39, 0.62], [-0.37, 0.81], [-1.18, 0.70]]

const sixSeven = weapon([0, -3.5, -0.45], ({ prism, tube }) => {
  prism([[-3.38, -0.53], [-3.1, -0.79], [-0.16, -0.82], [0.26, -0.66], [0.20, -0.25], [-2.97, -0.27]], 0.46, petrol)
  prism([[-3.17, -0.3], [0.19, -0.31], [0.27, -0.02], [-0.5, 0.19], [-2.89, 0.04]], 0.38, dark)
  prism(pistolGrip, 0.39, grip)
  prism(guardFront, 0.18, dark)
  prism(guardBase, 0.17, dark)
  tube(0, -0.45, [[-3.5, 0.145], [-3.38, 0.18], [-3.09, 0.17]], steel, 8, 0.082)
  prism([[-3.1, -0.76], [-2.98, -0.91], [-2.83, -0.88], [-2.82, -0.76]], 0.11, ice)
})

const deagle = weapon([0, -4.6, -0.52], ({ prism, tube }) => {
  prism([[-4.49, -0.41], [-4.25, -0.86], [-2.68, -1.03], [0.34, -0.89], [0.49, -0.44], [-0.12, -0.21], [-3.97, -0.25]], 0.73, alloy)
  prism([[-4.0, -0.31], [0.31, -0.37], [0.42, 0.04], [-0.21, 0.25], [-3.38, 0.10]], 0.58, plum)
  prism(pistolGrip, 0.52, grip)
  prism(guardFront, 0.25, steel)
  prism(guardBase, 0.24, steel)
  tube(0, -0.52, [[-4.6, 0.245], [-4.48, 0.30], [-4.21, 0.31]], dark, 8, 0.15)
  prism([[-3.85, -0.92], [-3.58, -1.10], [-3.31, -1.07], [-3.31, -0.95]], 0.16, violet)
})

const mac10 = weapon([0, -4.8, -0.38], ({ prism, tube }) => {
  prism([[-3.65, -0.65], [-3.26, -0.91], [0.21, -0.87], [0.53, -0.55], [0.22, 0.12], [-3.13, 0.18], [-3.59, -0.04]], 0.87, plum)
  prism([[-0.54, 0.02], [0.31, 0.05], [0.57, 1.87], [0.46, 2.02], [-0.13, 1.97], [-0.27, 1.72]], 0.47, dark)
  prism(guardFront, 0.21, dark)
  prism(guardBase, 0.18, dark)
  for (const x of [-0.40, 0.40]) {
    prism([[0.08, -0.72], [1.59, -0.70], [1.70, -0.54], [0.06, -0.54]], 0.13, steel, x)
    prism([[-3.08, -0.55], [-2.78, -0.62], [-2.5, -0.48], [-2.64, -0.33], [-3.04, -0.35]], 0.08, copper, x * 1.09)
  }
  tube(0, -0.38, [[-4.8, 0.21], [-4.69, 0.29], [-3.64, 0.31], [-3.48, 0.37]], steel, 8, 0.13)
})

const ak47 = weapon([0, -8.4, -0.45], ({ prism, tube }) => {
  prism([[-5.1, -0.63], [-4.72, -0.88], [-0.36, -0.84], [0.65, -0.53], [0.62, -0.10], [-4.77, 0.15], [-5.05, 0]], 0.68, dark)
  prism([[0.49, -0.57], [3.72, -0.34], [4.01, -0.01], [3.71, 0.70], [3.34, 0.81], [0.57, 0.07]], 0.61, lacquer)
  prism([[-7.05, -0.50], [-6.75, -0.71], [-4.87, -0.65], [-4.62, -0.22], [-4.81, 0.14], [-6.69, 0.11], [-7.02, -0.14]], 0.66, copper)
  prism([[-2.89, -0.03], [-1.76, -0.04], [-1.91, 0.79], [-2.26, 1.48], [-3.13, 2.18], [-3.72, 1.81]], 0.50, steel)
  prism(pistolGrip, 0.43, grip)
  prism(guardFront, 0.18, dark)
  prism(guardBase, 0.17, dark)
  tube(0, -0.45, [[-8.4, 0.15], [-8.22, 0.21], [-7.72, 0.18], [-6.64, 0.16]], steel, 8, 0.086)
  prism([[-7.96, -0.51], [-7.77, -1.04], [-7.63, -1.04], [-7.33, -0.53]], 0.17, steel)
})

const awp = weapon([0, -10.8, -0.48], ({ prism, tube }) => {
  prism([[-6.85, -0.47], [-6.52, -0.69], [0.81, -0.69], [1.75, -0.55], [1.64, -0.22], [-1.08, 0.29], [-6.46, 0.24]], 0.72, jade)
  prism([[1.31, -0.57], [4.17, -0.54], [4.42, -0.35], [4.35, 0.82], [3.85, 0.72], [1.56, -0.14]], 0.67, jade)
  prism([[0.51, 0.74], [3.99, 0.46], [4.27, 0.76], [3.86, 0.99], [0.57, 1.02]], 0.53, jade)
  prism(pistolGrip, 0.51, grip)
  prism([[-2.83, 0.02], [-1.46, 0.03], [-1.51, 0.75], [-2.6, 0.77]], 0.45, dark)
  tube(0, -0.48, [[-10.8, 0.21], [-10.66, 0.28], [-10.16, 0.27], [-10.04, 0.16], [-6.25, 0.18]], steel, 10, 0.115)
  for (const y of [-3.78, -1.56]) {
    prism([[y - 0.25, -0.69], [y - 0.19, -1.22], [y + 0.16, -1.23], [y + 0.22, -0.68]], 0.33, steel)
  }
  tube(0, -1.25, [[-4.88, 0.27], [-4.74, 0.34], [-4.15, 0.33], [-3.75, 0.22], [-0.93, 0.22], [-0.71, 0.28], [-0.39, 0.28]], dark, 10, 0.22)
  tube(0, -1.25, [[-0.40, 0.23], [-0.37, 0.23]], ice, 10)
})

const saber = weapon([0, -1.45, 0], ({ tube }) => {
  tube(0, 0, [[-1.45, 0.28], [-1.33, 0.37], [-0.92, 0.31], [-0.74, 0.25]], alloy, 10, 0.19)
  tube(0, 0, [[-0.81, 0.22], [-0.68, 0.29], [0.96, 0.27], [1.11, 0.22]], grip, 10)
  for (const y of [-0.66, 0.40, 0.62]) tube(0, 0, [[y, 0.285], [y + 0.08, 0.285]], steel, 10)
  tube(0, 0, [[0.88, 0.26], [1.03, 0.34], [1.28, 0.33], [1.42, 0.25]], alloy, 10)
  tube(0.275, -0.044, [[-0.71, 0.068], [-0.57, 0.068]], ice, 6)
})

const rocket = weapon([0.15, -7.6, -0.95], ({ prism, tube }) => {
  tube(0.15, -0.95, [[-7.6, 0.60], [-7.38, 0.76], [-6.92, 0.76], [-6.77, 0.58], [2.77, 0.50], [3.78, 0.74], [4.44, 0.70]], jade, 10, 0.47)
  tube(0.15, -0.95, [[-6.46, 0.58], [-6.07, 0.57]], ochre, 10)
  tube(0.15, -0.95, [[3.76, 0.75], [4.38, 0.73], [4.58, 0.63]], dark, 10)
  prism([[-1.27, -0.6], [0.4, -0.56], [0.44, 0.42], [-0.3, 0.4]], 0.48, grip)
  prism([[-3.19, -1.07], [-3.0, -1.65], [-2.14, -1.62], [-2.1, -0.93]], 0.33, steel, -0.46)
  tube(-0.46, -1.54, [[-2.86, 0.20], [-2.71, 0.24], [-1.74, 0.24]], dark, 8, 0.13)
})

const laser = weapon([0, -6.7, -0.42], ({ prism, tube }) => {
  prism([[-6.43, -0.56], [-5.95, -0.9], [-1.23, -1.03], [1.73, -0.52], [1.92, 0.15], [0.39, 0.61], [-4.94, 0.48], [-6.23, 0.18]], 0.91, petrol)
  prism(pistolGrip, 0.51, grip)
  prism([[-0.94, -0.86], [1.36, -0.74], [2.35, -0.28], [2.01, 0.46], [0.5, 0.75]], 0.71, dark)
  for (const x of [-0.49, 0.49]) {
    for (const y of [-5.0, -4.56, -4.12, -3.68, -3.24]) {
      prism([[y - 0.17, 0.05], [y + 0.03, -0.63], [y + 0.26, -0.61], [y + 0.11, 0.12]], 0.17, y === -5.0 ? coral : steel, x)
    }
  }
  tube(0, -0.42, [[-6.70, 0.34], [-6.55, 0.48], [-6.20, 0.46], [-5.98, 0.39]], coral, 8, 0.25)
  tube(0, -0.42, [[-6.61, 0.21], [-6.58, 0.23]], ochre, 8)
})

const grapple = weapon([0, -3.95, -0.35], ({ prism, tube }) => {
  prism([[-3.68, -0.47], [-3.07, -0.83], [-0.21, -0.69], [0.53, -0.28], [0.30, 0.33], [-2.82, 0.31], [-3.6, -0.08]], 0.85, ochre)
  prism(pistolGrip, 0.46, grip)
  tube(0, -0.35, [[-3.95, 0.30], [-3.82, 0.43], [-3.44, 0.45], [-3.29, 0.31]], alloy, 10, 0.19)
  tube(0.44, -0.64, [[-2.66, 0.28], [-2.49, 0.36], [-1.1, 0.36], [-0.96, 0.26]], dark, 10)
  for (const y of [-2.34, -2.08, -1.82, -1.56, -1.30]) tube(0.44, -0.64, [[y, 0.376], [y + 0.11, 0.376]], copper, 10)
})

const tennis = weapon([0, -4.9, 0], ({ prism, tube, racketHead }) => {
  tube(0, 0, [[-2.46, 0.19], [-2.23, 0.24], [0.16, 0.22], [0.26, 0.27], [0.43, 0.24]], grip, 8)
  for (const y of [-1.94, -1.63, -1.32, -1.01, -0.7, -0.39, -0.08]) tube(0, 0, [[y, 0.24], [y + 0.07, 0.24]], plum, 8)
  prism([[-3.54, -0.065], [-2.31, -0.1], [-2.18, 0.06], [-3.53, 0.075]], 0.19, petrol, -0.44)
  prism([[-3.54, -0.065], [-2.31, -0.1], [-2.18, 0.06], [-3.53, 0.075]], 0.19, petrol, 0.44)
  prism([[-2.56, -0.12], [-2.27, -0.18], [-2.12, 0.14], [-2.47, 0.15]], 0.92, petrol)
  racketHead()
})

export const WEAPON_MESHES: Readonly<Record<WeaponToolName, WeaponMesh>> = {
  get saber() { return saber() },
  get sixSeven() { return sixSeven() },
  get deagle() { return deagle() },
  get mac10() { return mac10() },
  get ak47() { return ak47() },
  get rifle() { return ak47() },
  get awp() { return awp() },
  get rocket() { return rocket() },
  get laser() { return laser() },
  get grapple() { return grapple() },
  get tennis() { return tennis() },
}
