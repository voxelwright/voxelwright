// Realistic PBR SF street-tree templates (#2647). Right-handed, +y up.
// Zero icospheres: lush curved/crossed botanical leaf-card canopies across all 5 broadleaf forms,
// distinct palmate fan & arching pinnate feather palm fronds, S-curved tapered trunks with recursive
// 2-level branching, and recessed concrete sidewalk tree wells with deep hill-proof foundation skirts
// and scattered fallen leaf cards.
import { TREE_ATLAS_TILE } from './street-tree-atlas.ts'

export type TreeLod = 0 | 1 | 2
export type LobeForm = 'broadleaf' | 'plane' | 'ficus' | 'gum' | 'cypress'
export type PalmForm = 'fan' | 'feather'

export const TRIANGLE_CAPS = {
  lobe: [280, 108, 36],
  palm: [288, 120, 44],
  stem: [360, 128, 36],
} as const

/** Triangle cap for the companion alpha-clipped scattered fallen leaf cards in L0 tree wells. */
export const WELL_LEAF_TRI_CAP = 20

/**
 * Physical 10 cm cell Y geometry of the concrete tree well relative to `base_g`, shared between
 * `emitConcreteTreeWell` and `StreetTrees.probeStemWell` so slope lift matches exact rendered bounds.
 */
export const TREE_WELL_Y = {
  soilMin: 2.22,
  soil: 2.24,
  rimTop: 2.68,
  skirtMin: -4.0,
} as const

/** Material / atlas sub-kind stored in vertex word 10 (`uvMeta.z`). Matches `TREE_ATLAS_TILE` for 0..7. */
export const TREE_SUB_KIND = {
  leafBroadleaf: TREE_ATLAS_TILE.broadleaf,
  leafFicus: TREE_ATLAS_TILE.ficus,
  leafGum: TREE_ATLAS_TILE.gum,
  leafCypress: TREE_ATLAS_TILE.cypress,
  leafPalm: TREE_ATLAS_TILE.palm,
  bark: TREE_ATLAS_TILE.bark,
  wellSoil: TREE_ATLAS_TILE.soil,
  wellConcrete: TREE_ATLAS_TILE.concrete,
  wellLeaf: 8,
} as const

/**
 * Unindexed triangle list. Three float32x4 attributes (48 bytes/vertex):
 *   loc 0: pos.xyz, localAo (0..1)
 *   loc 1: normal.xyz, clumpId (exact integer 0..31 at word 7; 0 for stems/wells)
 *   loc 2: u, v, subKind (0..8), aux (cardSeed 0..1 on foliage/well leaves; branchTier 0/1/2 on stems)
 */
export const VERTEX_WORDS = 12
export type TreeMesh = Float32Array<ArrayBuffer>
const TRI_WORDS = 3 * VERTEX_WORDS

type V3 = [number, number, number]
interface Vert {
  readonly p: V3
  readonly ao: number
  readonly n: V3
  readonly u: number
  readonly v: number
}

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const scale = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
const unit = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2])
  return l > 1e-7 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0]
}
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)
const clampSphere = (p: V3, maxR = 0.992): V3 => {
  const r = Math.hypot(p[0], p[1], p[2])
  return r > maxR ? scale(p, maxR / r) : p
}
const variation = (i: number): number => (Math.imul(i + 17, 0x9e3779b9) >>> 0) / 2 ** 32

class Build {
  private words: TreeMesh
  private used = 0

  constructor(cap: number) {
    this.words = new Float32Array(cap * TRI_WORDS)
  }

  /** Emits one triangle wound strictly CCW around `outward` (`dot(faceNormal, outward) >= 0`). */
  tri(a: Vert, b: Vert, c: Vert, outward: V3, clump: number, subKind: number, aux: number): void {
    const face = cross(sub(b.p, a.p), sub(c.p, a.p))
    const flip = dot(face, outward) < 0
    const v1 = flip ? c : b
    const v2 = flip ? b : c
    for (const v of [a, v1, v2]) {
      this.words[this.used + 0] = v.p[0]
      this.words[this.used + 1] = v.p[1]
      this.words[this.used + 2] = v.p[2]
      this.words[this.used + 3] = clamp(v.ao, 0, 1)
      this.words[this.used + 4] = v.n[0]
      this.words[this.used + 5] = v.n[1]
      this.words[this.used + 6] = v.n[2]
      this.words[this.used + 7] = clump
      this.words[this.used + 8] = v.u
      this.words[this.used + 9] = v.v
      this.words[this.used + 10] = subKind
      this.words[this.used + 11] = aux
      this.used += VERTEX_WORDS
    }
  }

  quad(a: Vert, b: Vert, c: Vert, d: Vert, outward: V3, clump: number, subKind: number, aux: number): void {
    this.tri(a, b, c, outward, clump, subKind, aux)
    this.tri(a, c, d, outward, clump, subKind, aux)
  }

  done(): TreeMesh {
    return this.words.slice(0, this.used)
  }
}

/** CPU reference for the per-instance live mask. Copies whole triangles by `clumpId` at word 7. */
export function collapseMeshByMask(mesh: TreeMesh, clumpMask32: number): TreeMesh {
  const out = new Float32Array(mesh.length)
  let used = 0
  for (let i = 0; i < mesh.length; i += TRI_WORDS) {
    if ((clumpMask32 >>> mesh[i + 7]) & 1) {
      out.set(mesh.subarray(i, i + TRI_WORDS), used)
      used += TRI_WORDS
    }
  }
  return out.slice(0, used)
}

/** Builds an orthonormal tangent basis `(right, forward, up)` around a unit direction `dir`. */
function tangentBasis(dir: V3, roll: number): { right: V3; forward: V3; up: V3 } {
  const ref: V3 = Math.abs(dir[1]) < 0.92 ? [0, 1, 0] : [1, 0, 0]
  const t0 = unit(cross(ref, dir))
  const b0 = cross(dir, t0)
  const cr = Math.cos(roll), sr = Math.sin(roll)
  const right: V3 = add(scale(t0, cr), scale(b0, sr))
  const forward: V3 = sub(scale(b0, cr), scale(t0, sr))
  return { right: unit(right), forward: unit(forward), up: unit(dir) }
}

/** Golden-spiral Fibonacci sphere unit directions for balanced 3D coverage across all viewing angles. */
function fibonacciDirs(count: number, offset = 0): V3[] {
  const golden = Math.PI * (3 - Math.sqrt(5))
  const dirs: V3[] = []
  for (let i = 0; i < count; i++) {
    const y = 1 - ((i + 0.5) / count) * 2
    const r = Math.sqrt(Math.max(0, 1 - y * y))
    const theta = golden * (i + offset)
    dirs.push([Math.cos(theta) * r, y, Math.sin(theta) * r])
  }
  return dirs
}

// 32 canonical uniformly distributed directions partitioning every broadleaf lobe into 32 tearable clumps.
const L0_CLUMP_DIRS: readonly V3[] = fibonacciDirs(32, 0.37)

function nearestClumpDir(dir: V3): number {
  let best = 0
  let bestDot = -Infinity
  for (let i = 0; i < 32; i++) {
    const s = dot(dir, L0_CLUMP_DIRS[i])
    if (s > bestDot) {
      bestDot = s
      best = i
    }
  }
  return best
}

const LOBE_SUB_KIND: Record<LobeForm, number> = {
  broadleaf: TREE_SUB_KIND.leafBroadleaf,
  plane: TREE_SUB_KIND.leafBroadleaf,
  ficus: TREE_SUB_KIND.leafFicus,
  gum: TREE_SUB_KIND.leafGum,
  cypress: TREE_SUB_KIND.leafCypress,
}

/** Computes volumetric spherical crown normal blended softly (15%) with the hemisphere-aligned card normal. */
function crownNormal(p: V3, faceN: V3): V3 {
  const pLen = Math.hypot(p[0], p[1], p[2])
  const radial: V3 = pLen > 1e-4 ? [p[0] / pLen, p[1] / pLen, p[2] / pLen] : [0, 1, 0]
  const spherical = unit([radial[0] * 0.78, radial[1] * 0.78 + 0.28, radial[2] * 0.78])
  const aligned = dot(faceN, spherical) >= 0 ? faceN : scale(faceN, -1)
  return unit(add(scale(spherical, 0.85), scale(aligned, 0.15)))
}

/** Emits either a gently V-cupped 4-triangle leaf-sprig card (L0) or a 2-triangle card (L1/L2) strictly inside |p|<=1. */
function emitLeafCard(
  b: Build,
  center: V3,
  right: V3,
  forward: V3,
  up: V3,
  halfW: number,
  halfL: number,
  cupped: boolean,
  clump: number,
  subKind: number,
  cardSeed: number,
  aoFn: (p: V3) => number,
): void {
  const mkVert = (rawP: V3, u: number, v: number): Vert => {
    const p = clampSphere(rawP, 0.992)
    return { p, ao: aoFn(p), n: crownNormal(p, up), u, v }
  }

  if (cupped) {
    // 6-vertex gently V-cupped & arched botanical sprig (4 tris): never looks paper-thin edge-on!
    const cup = halfW * 0.28
    const arch = halfL * 0.16
    const baseW = halfW * 0.88
    const tipW = halfW * 0.94

    const bC = mkVert(add(center, scale(forward, -halfL)), 0.5, 0.0)
    const bL = mkVert(add(add(bC.p, scale(right, -baseW)), scale(up, -cup)), 0.0, 0.0)
    const bR = mkVert(add(add(bC.p, scale(right, baseW)), scale(up, -cup)), 1.0, 0.0)

    const tC = mkVert(add(add(center, scale(forward, halfL)), scale(up, arch)), 0.5, 1.0)
    const tL = mkVert(add(add(tC.p, scale(right, -tipW)), scale(up, -cup * 1.15)), 0.0, 1.0)
    const tR = mkVert(add(add(tC.p, scale(right, tipW)), scale(up, -cup * 1.15)), 1.0, 1.0)

    b.quad(bC, tC, tL, bL, up, clump, subKind, cardSeed)
    b.quad(bC, bR, tR, tC, up, clump, subKind, cardSeed)
  } else {
    const bL = mkVert(add(add(center, scale(forward, -halfL)), scale(right, -halfW)), 0.0, 0.0)
    const bR = mkVert(add(add(center, scale(forward, -halfL)), scale(right, halfW)), 1.0, 0.0)
    const tR = mkVert(add(add(center, scale(forward, halfL)), scale(right, halfW)), 1.0, 1.0)
    const tL = mkVert(add(add(center, scale(forward, halfL)), scale(right, -halfW)), 0.0, 1.0)
    b.quad(bL, bR, tR, tL, up, clump, subKind, cardSeed)
  }
}

/**
 * Dense layered 3D botanical leaf-card canopy inside the unit ellipsoid (zero icospheres).
 * L0 = 64 V-cupped 4-tri finely scaled botanical sprig cards (256 tris, all 32 clump IDs, wrapped underside collar);
 * L1 = 48 flat 2-tri cards (96 tris); L2 = 16 flat 2-tri cards (32 tris, shared across forms).
 */
export function lobeMesh(form: LobeForm, lod: TreeLod): TreeMesh {
  const b = new Build(TRIANGLE_CAPS.lobe[lod])
  const sharedL2 = lod === 2
  const effForm: LobeForm = sharedL2 || (lod === 1 && form === 'plane') ? 'broadleaf' : form
  const subKind = sharedL2 ? TREE_SUB_KIND.leafBroadleaf : LOBE_SUB_KIND[effForm]
  const formSalt =
    effForm === 'plane' ? 19 : effForm === 'ficus' ? 41 : effForm === 'gum' ? 73 : effForm === 'cypress' ? 109 : 0

  const isPlane = effForm === 'plane'
  const isFicus = effForm === 'ficus'
  const isGum = effForm === 'gum'
  const isCypress = effForm === 'cypress'

  // Interior-to-exterior + bottom-to-top canopy AO gradient: lift shadow floor (>=0.44) so undersides read rich deep green.
  const aoFn = (p: V3): number => {
    const r = Math.hypot(p[0], p[1], p[2])
    const up = clamp(p[1] * 0.5 + 0.5, 0, 1)
    const outer = clamp((r - 0.28) / 0.66, 0, 1)
    return clamp(0.45 + 0.34 * up + 0.21 * outer - (isFicus ? 0.02 : 0), 0.44, 1.0)
  }

  // Asymmetric 6-tuft foliage sub-clusters break up smooth spherical envelopes into airy, ragged natural crowns.
  const tuftDirs: readonly V3[] = [
    unit([0.78, 0.42, 0.46]),
    unit([-0.74, 0.48, 0.47]),
    unit([0.24, 0.86, -0.45]),
    unit([-0.42, -0.18, -0.89]),
    unit([0.84, -0.24, -0.49]),
    unit([-0.68, -0.34, 0.65]),
  ].map((d, k) => {
    const yaw = (formSalt * 0.13 + k * 0.37) % (Math.PI * 2)
    const c = Math.cos(yaw), s = Math.sin(yaw)
    return unit([d[0] * c - d[2] * s, d[1], d[0] * s + d[2] * c])
  })
  const tuftMod = (dir: V3): number => {
    let best = -1
    for (const td of tuftDirs) best = Math.max(best, dot(dir, td))
    // Maps tuft alignment into [-0.20, +0.24] radial relief: notched shadow bays between projecting sunlit leaf clusters.
    return clamp((best - 0.62) * 0.68, -0.20, 0.24)
  }

  interface CardPlacement {
    readonly dir: V3
    readonly radius: number
    readonly halfW: number
    readonly halfL: number
    readonly tiltBias: number
    readonly seedIdx: number
    readonly forcedClump: number
  }
  const placements: CardPlacement[] = []

  if (lod === 0) {
    // 32 primary outer+mid shell cards (1-to-1 with L0_CLUMP_DIRS so every clump bit 0..31 is occupied)
    // + 18 inner depth body cards + 14 irregular lower-canopy collar cards = 64 cards = 256 tris.
    for (let i = 0; i < 32; i++) {
      const baseDir = L0_CLUMP_DIRS[i]
      const jx = (variation(i * 11 + formSalt + 1) - 0.5) * 0.22
      const jy = (variation(i * 11 + formSalt + 2) - 0.5) * 0.18
      const jz = (variation(i * 11 + formSalt + 3) - 0.5) * 0.22
      const dir = unit([baseDir[0] + jx, baseDir[1] + jy, baseDir[2] + jz])
      const isOuter = i % 3 !== 0
      const isLower = dir[1] < -0.22
      const tRelief = tuftMod(dir)
      const jitterR = (variation(i * 17 + formSalt + 5) - 0.5) * 0.24
      const baseR = isLower ? 0.56 : isOuter ? 0.66 : 0.42
      const rad = clamp(baseR + tRelief * 0.85 + jitterR, 0.30, 0.83)
      // Varied card scales with ragged projecting outer tufts break uniform ball silhouettes.
      const sz = (isLower ? 0.24 : isOuter ? 0.265 : 0.30) * (0.82 + 0.36 * variation(i * 23 + formSalt + 7))
      placements.push({
        dir,
        radius: rad,
        halfW: sz * (isFicus ? 1.10 : isPlane ? 1.06 : isGum ? 0.88 : isCypress ? 1.06 : 1.02),
        halfL: sz * (isGum ? 1.34 : isPlane ? 1.12 : isCypress ? 1.06 : 1.14),
        tiltBias: isLower ? 0.64 : isOuter ? 0.46 : 0.28,
        seedIdx: i,
        forcedClump: i,
      })
    }
    const innerDirs = fibonacciDirs(18, 1.83)
    for (let i = 0; i < 18; i++) {
      const d = innerDirs[i]
      const rad = clamp(0.18 + 0.30 * variation(i * 29 + formSalt + 13) + tuftMod(d) * 0.30, 0.14, 0.56)
      const sz = 0.30 * (0.86 + 0.28 * variation(i * 31 + formSalt + 17))
      placements.push({
        dir: d,
        radius: rad,
        halfW: sz * (isFicus ? 1.08 : isGum ? 0.90 : 1.02),
        halfL: sz * (isGum ? 1.26 : 1.12),
        tiltBias: 0.22,
        seedIdx: 32 + i,
        forcedClump: nearestClumpDir(d),
      })
    }
    // 14 irregular lower-collar cards soften the underside silhouette without forming a hard smooth shell.
    for (let i = 0; i < 14; i++) {
      const az = (i / 14) * Math.PI * 2 + 0.21 + variation(i * 19 + formSalt) * 0.30
      const elev = -0.58 + 0.48 * variation(i * 23 + formSalt + 4)
      const ch = Math.sqrt(Math.max(0.05, 1 - elev * elev))
      const d = unit([Math.cos(az) * ch, elev, Math.sin(az) * ch])
      const rad = clamp(0.50 + 0.18 * variation(i * 37 + formSalt + 9) + tuftMod(d) * 0.55, 0.36, 0.76)
      const sz = 0.245 * (0.84 + 0.32 * variation(i * 41 + formSalt + 11))
      placements.push({
        dir: d,
        radius: rad,
        halfW: sz * (isFicus ? 1.08 : isGum ? 0.92 : 1.04),
        halfL: sz * (isGum ? 1.22 : 1.10),
        tiltBias: 0.62,
        seedIdx: 50 + i,
        forcedClump: nearestClumpDir(d),
      })
    }
  } else if (lod === 1) {
    // 48 flat 2-tri cards (96 tris <= 108 cap), scaled to match L0 volume seamlessly.
    const outerDirs = fibonacciDirs(32, 0.51)
    for (let i = 0; i < 32; i++) {
      const d = outerDirs[i]
      const rad = 0.50 + 0.20 * variation(i * 19 + formSalt + 3)
      const sz = 0.36 * (0.90 + 0.20 * variation(i * 23 + formSalt + 9))
      placements.push({
        dir: d,
        radius: rad,
        halfW: sz * (isFicus ? 1.10 : isGum ? 0.90 : 1.02),
        halfL: sz * (isGum ? 1.32 : 1.14),
        tiltBias: d[1] < -0.2 ? 0.80 : 0.60,
        seedIdx: i,
        forcedClump: nearestClumpDir(d),
      })
    }
    const coreDirs = fibonacciDirs(16, 2.17)
    for (let i = 0; i < 16; i++) {
      const d = coreDirs[i]
      const rad = 0.16 + 0.26 * variation(i * 37 + formSalt + 11)
      const sz = 0.39
      placements.push({
        dir: d,
        radius: rad,
        halfW: sz,
        halfL: sz * 1.12,
        tiltBias: 0.18,
        seedIdx: 32 + i,
        forcedClump: nearestClumpDir(d),
      })
    }
  } else {
    // L2: 16 well-distributed 2-tri cards (32 tris <= 32 cap), shared across all 5 lobe forms.
    const dirs = fibonacciDirs(13, 0.61)
    for (let i = 0; i < 13; i++) {
      const d = dirs[i]
      placements.push({
        dir: d,
        radius: 0.44 + 0.16 * variation(i * 17 + 5),
        halfW: 0.52,
        halfL: 0.58,
        tiltBias: 0.5,
        seedIdx: i,
        forcedClump: nearestClumpDir(d),
      })
    }
    for (const [k, d] of ([[0, [1, 0.15, 0]], [1, [0, 1, 0.12]], [2, [0.12, 0.1, 1]]] as const)) {
      const ud = unit([d[0], d[1], d[2]])
      placements.push({
        dir: ud,
        radius: 0.08,
        halfW: 0.66,
        halfL: 0.70,
        tiltBias: 0.0,
        seedIdx: 13 + k,
        forcedClump: nearestClumpDir(ud),
      })
    }
  }

  const cupped = lod === 0
  for (let i = 0; i < placements.length; i++) {
    const pl = placements[i]
    const sIdx = pl.seedIdx * 43 + formSalt
    // Apply species silhouette shaping inside the unit sphere
    let cx = pl.dir[0] * pl.radius
    let cy = pl.dir[1] * pl.radius
    let cz = pl.dir[2] * pl.radius
    if (isPlane) {
      cy = cy * 0.90 + 0.04
    } else if (isGum) {
      // Eucalyptus: taller, looser drooping silhouette
      cx *= 0.96
      cy -= 0.05
      cz *= 0.96
    } else if (isCypress) {
      // Monterey cypress: windswept horizontal layered coastal shelves
      const strata = Math.round(cy * 2.4) / 2.4
      cy = cy * 0.45 + strata * 0.55 + 0.04
      cx += 0.05 * clamp(cy + 0.5, 0, 1)
    }
    const center = clampSphere([cx, cy, cz], 0.84)

    // Randomized 3D card orientation so viewing from ANY direction (side, below, above) shows lush foliage.
    const rx = (variation(sIdx + 1) - 0.5) * 2
    const ry = (variation(sIdx + 2) - 0.5) * 2
    const rz = (variation(sIdx + 3) - 0.5) * 2
    const randDir = unit([rx, ry, rz])
    let cardUp: V3
    if (isCypress) {
      // Horizontal layered coastal shelves tilted gently into the sky
      cardUp = unit(add(scale([0, 1, 0], 0.68), scale(add(pl.dir, scale(randDir, 0.45)), 0.32)))
    } else if (isGum) {
      // Eucalyptus drooping sprays: outward-radial cards with forward pointing downward
      cardUp = unit(add(scale(pl.dir, 0.58), scale(randDir, 0.42)))
    } else {
      cardUp = unit(add(scale(pl.dir, pl.tiltBias), scale(randDir, 1 - pl.tiltBias)))
    }
    const roll = variation(sIdx + 4) * Math.PI * 2
    let { right, forward, up } = tangentBasis(cardUp, roll)
    if (isGum) {
      // Pitch eucalyptus leaf tips gracefully downward so narrow willow blades hang organically!
      const down: V3 = [pl.dir[0] * 0.42, -0.82, pl.dir[2] * 0.42]
      forward = unit(add(scale(down, 0.72), scale(forward, 0.28)))
      right = unit(cross(forward, up))
      up = unit(cross(right, forward))
    }

    const cardSeed = variation(sIdx + 7)
    emitLeafCard(b, center, right, forward, up, pl.halfW, pl.halfL, cupped, pl.forcedClump, subKind, cardSeed, aoFn)
  }

  return b.done()
}

/**
 * Three natural whorls of palm fronds anchored strictly at the stem tip `(0, 0, 0)`.
 *   - `feather` (Canary Island date palm): long sweeping arched segmented pinnate ribbons (Tile 4 pinnae).
 *   - `fan` (Washingtonia / Trachycarpus): slender petiole stalks carrying radial pleated palmate fan rosettes.
 * Each clump bit `0..31` owns one frond at L0; lower LODs retain an exact subset of the same headings.
 */
export function palmMesh(form: PalmForm, lod: TreeLod): TreeMesh {
  const b = new Build(TRIANGLE_CAPS.palm[lod])
  const fan = form === 'fan'
  const subKind = TREE_SUB_KIND.leafPalm
  const aoFn = (p: V3): number => clamp(0.44 + 0.44 * Math.hypot(p[0], p[1], p[2]) + 0.12 * p[1], 0.42, 1.0)

  // Lush 2-tier/3-whorl arching crowns: upright fountain plumes + sweeping main arch + drooping lower skirt (never flat spokes).
  const whorls: readonly (readonly [number, number, number, number])[] = fan
    ? [
        [0, 8, 0.66, 0.78],   // upright starburst spire fronds
        [8, 12, 0.96, 0.24],  // sweeping arched mid crown fans
        [20, 12, 0.84, -0.36], // lush lower drooping fan skirt
      ]
    : [
        [0, 8, 0.66, 0.82],   // rising crown plume fronds
        [8, 12, 1.00, 0.22],  // long sweeping arched feather fronds
        [20, 12, 0.88, -0.36], // gracefully drooping lower feather fronds
      ]

  const step = 1 << lod
  for (const [start, count, reach, rise] of whorls) {
    for (let i = 0; i < count; i += step) {
      const id = start + i
      const angle = 2 * Math.PI * (i / count + variation(start + (fan ? 3 : 11)))
      const cx = Math.cos(angle), cz = Math.sin(angle)
      const sideX = -cz, sideZ = cx
      const length = reach * (0.90 + 0.14 * variation(id * 3 + 1))
      const height = rise + 0.14 * (variation(id * 5 + 2) - 0.5)
      const arch = fan ? 0.24 : 0.38 // both fan and feather fronds arch up gracefully before drooping at tips
      const roll = (variation(id * 7 + 3) - 0.5) * (fan ? 0.34 : 0.44)
      const cRoll = Math.cos(roll), sRoll = Math.sin(roll)
      const cardSeed = variation(id * 13 + 5)

      // Frond spline point at t in [0..1] with lateral offset `lat` and perpendicular lift `lift`
      const spineAt = (t: number): V3 => {
        const droop = fan ? -0.18 * t * t : -0.34 * t * t * t
        const yArch = 4 * t * (1 - t) * arch
        return [cx * length * t, height * t + yArch + droop, cz * length * t]
      }
      const ptAt = (t: number, lat: number, lift: number): V3 => {
        const sp = spineAt(t)
        const sLat = lat * cRoll
        const sLift = lift + lat * sRoll
        return [sp[0] + sideX * sLat, sp[1] + sLift, sp[2] + sideZ * sLat]
      }
      const mk = (p: V3, u: number, v: number, faceN: V3): Vert => ({
        p,
        ao: aoFn(p),
        n: crownNormal(p, faceN),
        u,
        v,
      })
      const upHint: V3 = unit([cx * 0.25, 0.94, cz * 0.25])

      if (fan) {
        // 1. Petiole stalk anchored strictly at (0,0,0) -> t = 0.38 (2 tris) so the pleated fan dominates the frond.
        const stalkT = 0.38
        const stalkW = 0.036 * (1 + lod * 0.25)
        const s0L = mk([0, 0, 0], 0.47, 0.08, upHint)
        const s0R = mk([sideX * stalkW * 0.4, 0, sideZ * stalkW * 0.4], 0.53, 0.08, upHint)
        const s1L = mk(ptAt(stalkT, -stalkW, 0), 0.47, 0.40, upHint)
        const s1R = mk(ptAt(stalkT, stalkW, 0), 0.53, 0.40, upHint)
        b.quad(s0L, s0R, s1R, s1L, upHint, id, subKind, cardSeed)

        // 2. Full radial pleated palmate fan rosette from t = 0.34 -> 1.0 (lush on small & tall palms alike).
        // UVs stay strictly inset inside [0.06, 0.94] x [0.08, 0.96] so outer frond edges land inside
        // Tile 4's transparent tip margin across mips 0..2 (zero horizontal cut-end band).
        const fanW = 0.41 * (1 + lod * 0.18)
        const hub = mk(ptAt(0.34, 0, 0), 0.50, 0.14, upHint)
        if (lod === 0) {
          // 3 symmetric pleated fan-wedge quads (6 tris) forming a ribbed circular palmate fan silhouette
          const leftBase = mk(ptAt(0.46, -fanW * 0.62, -0.025), 0.10, 0.24, upHint)
          const leftWing = mk(ptAt(0.74, -fanW, -0.045), 0.06, 0.62, upHint)
          const leftMid = mk(ptAt(0.94, -fanW * 0.46, 0.035), 0.26, 0.955, upHint)
          const rightMid = mk(ptAt(0.94, fanW * 0.46, 0.035), 0.74, 0.955, upHint)
          const rightWing = mk(ptAt(0.74, fanW, -0.045), 0.94, 0.62, upHint)
          const rightBase = mk(ptAt(0.46, fanW * 0.62, -0.025), 0.90, 0.24, upHint)
          const tip = mk(ptAt(1.0, 0, -0.02), 0.50, 0.96, upHint)
          b.quad(hub, leftMid, leftWing, leftBase, upHint, id, subKind, cardSeed)
          b.quad(hub, rightMid, tip, leftMid, upHint, id, subKind, cardSeed)
          b.quad(hub, rightBase, rightWing, rightMid, upHint, id, subKind, cardSeed)
        } else if (lod === 1) {
          // 2 pleated fan halves (4 tris) + 2-tri stalk = 6 tris/frond
          const leftEdge = mk(ptAt(0.78, -fanW, -0.035), 0.06, 0.70, upHint)
          const tip = mk(ptAt(1.0, 0, 0.02), 0.50, 0.96, upHint)
          const rightEdge = mk(ptAt(0.78, fanW, -0.035), 0.94, 0.70, upHint)
          const leftBase = mk(ptAt(0.46, -fanW * 0.56, -0.02), 0.12, 0.26, upHint)
          const rightBase = mk(ptAt(0.46, fanW * 0.56, -0.02), 0.88, 0.26, upHint)
          b.quad(hub, tip, leftEdge, leftBase, upHint, id, subKind, cardSeed)
          b.quad(hub, rightBase, rightEdge, tip, upHint, id, subKind, cardSeed)
        } else {
          // L2: single fan quad (2 tris) + 2-tri stalk = 4 tris/frond
          const bL = mk(ptAt(0.38, -fanW * 0.78, 0), 0.08, 0.20, upHint)
          const bR = mk(ptAt(0.38, fanW * 0.78, 0), 0.92, 0.20, upHint)
          const tL = mk(ptAt(1.0, -fanW * 0.88, -0.02), 0.08, 0.96, upHint)
          const tR = mk(ptAt(1.0, fanW * 0.88, -0.02), 0.92, 0.96, upHint)
          b.quad(bL, bR, tR, tL, upHint, id, subKind, cardSeed)
        }
      } else {
        // Feather palm: lush smoothly arching segmented pinnate ribbon (4/3/2 segments = 8/6/4 tris/frond).
        // UVs inset strictly inside [0.06, 0.94] x [0.06, 0.96] so t=1.0 lands inside Tile 4's transparent tip margin.
        const segs = lod === 0 ? 4 : lod === 1 ? 3 : 2
        const maxW = (lod === 0 ? 0.24 : lod === 1 ? 0.28 : 0.34) * (0.92 + 0.16 * variation(id * 9 + 1))
        for (let s = 0; s < segs; s++) {
          const t0 = s / segs
          const t1 = (s + 1) / segs
          const w0 = s === 0 ? 0.0 : maxW * (0.45 + 0.55 * Math.sin(t0 * Math.PI))
          const w1 = maxW * (0.28 + 0.72 * Math.sin(Math.min(0.95, t1) * Math.PI))
          const v0 = 0.06 + t0 * 0.90
          const v1 = 0.06 + t1 * 0.90
          const p0L = s === 0 ? ([0, 0, 0] as V3) : ptAt(t0, -w0, -w0 * 0.18)
          const p0R = s === 0 ? ptAt(0.03, maxW * 0.18, 0) : ptAt(t0, w0, -w0 * 0.18)
          const p1L = ptAt(t1, -w1, -w1 * 0.18)
          const p1R = ptAt(t1, w1, -w1 * 0.18)
          b.quad(
            mk(p0L, 0.06, v0, upHint),
            mk(p0R, 0.94, v0, upHint),
            mk(p1R, 0.94, v1, upHint),
            mk(p1L, 0.06, v1, upHint),
            upHint,
            id,
            subKind,
            cardSeed,
          )
        }
      }
    }
  }
  return b.done()
}

interface TubeStation {
  readonly center: V3
  readonly radius: number
  readonly vCoord: number
  readonly ao: number
  readonly flute: number
}

/**
 * Typical urban tree height-to-radius ratio (`height / rBase` ~ 18:1).
 * `emitBarkTube` builds trunks & angled recursive branches in isotropic world proportions (`Y_iso = y * 18`)
 * and applies exact inverse-transpose `(1, 18, 1)` to vertex normals so `vs`'s `(rBase, height, rBase)`
 * non-uniform stem scaling recovers perfectly circular cross-sections and zero-distortion normals.
 */
const STEM_ISO_ASPECT = 18.0
const toIso = (p: V3): V3 => [p[0], p[1] * STEM_ISO_ASPECT, p[2]]
const fromIso = (p: V3): V3 => [p[0], p[1] / STEM_ISO_ASPECT, p[2]]
const normFromIso = (n: V3): V3 => unit([n[0], n[1] * STEM_ISO_ASPECT, n[2]])

/** Emits a smooth closed outward-wound curved tapered bark tube along `stations` with isotropic cross-sections and closed tip cap. */
function emitBarkTube(
  b: Build,
  stations: readonly TubeStation[],
  sides: number,
  uRepeat: number,
  branchTier: number,
  capBottom = false,
): void {
  const isoCenters = stations.map((st) => toIso(st.center))
  const rings: { verts: V3[]; norms: V3[]; normsIso: V3[]; uCoords: number[]; ao: number; v: number; centerIso: V3 }[] = []
  let prevRight: V3 = [1, 0, 0]

  for (let s = 0; s < stations.length; s++) {
    const st = stations[s]
    const prev = isoCenters[Math.max(0, s - 1)]
    const next = isoCenters[Math.min(stations.length - 1, s + 1)]
    const tangent = unit(sub(next, prev))
    // Parallel-transport frame in isotropic coordinates so angled branches stay circular (never vertical fins)
    let right = sub(prevRight, scale(tangent, dot(prevRight, tangent)))
    if (Math.hypot(right[0], right[1], right[2]) < 1e-4) {
      right = cross(Math.abs(tangent[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], tangent)
    }
    right = unit(right)
    prevRight = right
    const fwd = unit(cross(tangent, right))

    // Taper tilt along the tube axis for accurate smooth surface normals
    const sPrev = Math.max(0, s - 1)
    const sNext = Math.min(stations.length - 1, s + 1)
    const segLen = Math.hypot(
      isoCenters[sNext][0] - isoCenters[sPrev][0],
      isoCenters[sNext][1] - isoCenters[sPrev][1],
      isoCenters[sNext][2] - isoCenters[sPrev][2],
    )
    const dr = stations[sPrev].radius - stations[sNext].radius
    const taperSlope = segLen > 1e-4 ? clamp(dr / segLen, -0.35, 0.35) : 0

    const verts: V3[] = []
    const norms: V3[] = []
    const normsIso: V3[] = []
    const uCoords: number[] = []
    for (let i = 0; i <= sides; i++) {
      const ang = (2 * Math.PI * (i % sides)) / sides
      const ca = Math.cos(ang), sa = Math.sin(ang)
      const dir = unit(add(scale(right, ca), scale(fwd, sa)))
      // Flared root buttresses at base (even vertices flare organically outward)
      const r = st.radius * (1 + (i % 2 === 0 ? st.flute : -st.flute * 0.25))
      const pIso = add(isoCenters[s], scale(dir, r))
      const nIso = unit(add(dir, scale(tangent, taperSlope)))
      verts.push(fromIso(pIso))
      normsIso.push(nIso)
      norms.push(normFromIso(nIso))
      uCoords.push((i / sides) * uRepeat)
    }
    rings.push({ verts, norms, normsIso, uCoords, ao: st.ao, v: st.vCoord, centerIso: isoCenters[s] })
  }

  for (let s = 0; s + 1 < rings.length; s++) {
    const r0 = rings[s], r1 = rings[s + 1]
    for (let i = 0; i < sides; i++) {
      const a: Vert = { p: r0.verts[i], ao: r0.ao, n: r0.norms[i], u: r0.uCoords[i], v: r0.v }
      const c: Vert = { p: r0.verts[i + 1], ao: r0.ao, n: r0.norms[i + 1], u: r0.uCoords[i + 1], v: r0.v }
      const d: Vert = { p: r1.verts[i + 1], ao: r1.ao, n: r1.norms[i + 1], u: r1.uCoords[i + 1], v: r1.v }
      const e: Vert = { p: r1.verts[i], ao: r1.ao, n: r1.norms[i], u: r1.uCoords[i], v: r1.v }
      // Contravariant outward vector `S * outIso` makes `dot(face_tpl, outward) == (1/A) * dot(face_iso, outIso)` exact.
      const outIso = unit(add(add(r0.normsIso[i], r0.normsIso[i + 1]), add(r1.normsIso[i], r1.normsIso[i + 1])))
      b.quad(a, c, d, e, fromIso(outIso), 0, TREE_SUB_KIND.bark, branchTier)
    }
  }

  // Closed tip cap with smoothly bevelled outward-upward normals
  const top = rings[rings.length - 1]
  const tipDirIso = unit(sub(top.centerIso, rings[rings.length - 2].centerIso))
  const tipDirTpl = normFromIso(tipDirIso)
  const tipOutVec = fromIso(tipDirIso)
  const tipCenter: Vert = {
    p: fromIso(add(top.centerIso, scale(tipDirIso, stations[stations.length - 1].radius * 0.45))),
    ao: top.ao,
    n: tipDirTpl,
    u: 0.5,
    v: top.v + 0.1,
  }
  for (let i = 0; i < sides; i++) {
    const nA = normFromIso(unit(add(top.normsIso[i], scale(tipDirIso, 0.85))))
    const nC = normFromIso(unit(add(top.normsIso[i + 1], scale(tipDirIso, 0.85))))
    const a: Vert = { p: top.verts[i], ao: top.ao, n: nA, u: top.uCoords[i], v: top.v }
    const c: Vert = { p: top.verts[i + 1], ao: top.ao, n: nC, u: top.uCoords[i + 1], v: top.v }
    b.tri(tipCenter, a, c, tipOutVec, 0, TREE_SUB_KIND.bark, branchTier)
  }

  if (capBottom) {
    const bot = rings[0]
    const botDirIso = unit(sub(bot.centerIso, rings[1].centerIso))
    const botDirTpl = normFromIso(botDirIso)
    const botOutVec = fromIso(botDirIso)
    const botCenter: Vert = { p: fromIso(bot.centerIso), ao: bot.ao, n: botDirTpl, u: 0.5, v: bot.v }
    for (let i = 0; i < sides; i++) {
      const a: Vert = { p: bot.verts[i], ao: bot.ao, n: botDirTpl, u: bot.uCoords[i], v: bot.v }
      const c: Vert = { p: bot.verts[i + 1], ao: bot.ao, n: botDirTpl, u: bot.uCoords[i + 1], v: bot.v }
      b.tri(botCenter, a, c, botOutVec, 0, TREE_SUB_KIND.bark, branchTier)
    }
  }
}

/**
 * Emits the recessed urban concrete sidewalk tree well in normalized well-half XZ (`[-1..+1]`) and
 * physical 10 cm cell Y coordinates relative to `base_g`. Sidewalks (`PAVEMENT`, `kerb = 1` in `bay/query.rs`)
 * sit at `base_g + 2.0` cells (+ `wellLift` to clear discrete sloped sidewalk steps), so the dark soil pan sits
 * cleanly visible above the voxel sidewalk depth buffer at `+2.24` (core `+2.22`), the crisp concrete curb lip
 * rises proud to `+2.68` (stepping 4.4 cm down to the dirt bed), and the deep outer concrete foundation skirt
 * drops to `-4.0` (-66.8 cm below rim) so downhill corners never float on steep 25% SF hills or beside kerbs.
 */
function emitConcreteTreeWell(b: Build, lod: TreeLod): void {
  const outer = 1.0
  const inner = 0.74               // crisp 18-20 cm sculpted light-concrete sidewalk curb border
  const topY = TREE_WELL_Y.rimTop  // +6.8 cm proud curb rim framing the recessed dirt bed
  const soilY = TREE_WELL_Y.soil   // +2.4 cm above sloped sidewalk depth plane, recessed 4.4 cm below curb lip
  const skirtY = TREE_WELL_Y.skirtMin // -66.8 cm deep concrete retaining skirt for steep SF hills (Clay St / Nob Hill)

  const up: V3 = [0, 1, 0]
  const mk = (x: number, y: number, z: number, n: V3, ao: number, u: number, v: number): Vert => ({
    p: [x, y, z], ao, n, u, v,
  })

  // Four sides of the square concrete border: top rim, inner curb drop, and deep outer foundation skirt (24 tris)
  const sides: readonly {
    readonly aOut: readonly [number, number]
    readonly bOut: readonly [number, number]
    readonly aIn: readonly [number, number]
    readonly bIn: readonly [number, number]
    readonly outN: V3
    readonly inN: V3
  }[] = [
    { aOut: [-outer, -outer], bOut: [outer, -outer], aIn: [-inner, -inner], bIn: [inner, -inner], outN: [0, 0, -1], inN: [0, 0, 1] },
    { aOut: [outer, -outer], bOut: [outer, outer], aIn: [inner, -inner], bIn: [inner, inner], outN: [1, 0, 0], inN: [-1, 0, 0] },
    { aOut: [outer, outer], bOut: [-outer, outer], aIn: [inner, inner], bIn: [-inner, inner], outN: [0, 0, 1], inN: [0, 0, -1] },
    { aOut: [-outer, outer], bOut: [-outer, -outer], aIn: [-inner, inner], bIn: [-inner, -inner], outN: [-1, 0, 0], inN: [1, 0, 0] },
  ]

  for (const s of sides) {
    // Top horizontal concrete rim
    b.quad(
      mk(s.aOut[0], topY, s.aOut[1], up, 0.94, 0, 0),
      mk(s.bOut[0], topY, s.bOut[1], up, 0.94, 1.4, 0),
      mk(s.bIn[0], topY, s.bIn[1], up, 0.88, 1.22, 0.28),
      mk(s.aIn[0], topY, s.aIn[1], up, 0.88, 0.18, 0.28),
      up, 0, TREE_SUB_KIND.wellConcrete, 0,
    )
    // Inner vertical curb wall dropping down cleanly to the dark soil pan
    b.quad(
      mk(s.aIn[0], topY, s.aIn[1], s.inN, 0.86, 0, 0),
      mk(s.bIn[0], topY, s.bIn[1], s.inN, 0.86, 1.2, 0),
      mk(s.bIn[0], soilY - 0.10, s.bIn[1], s.inN, 0.48, 1.2, 0.38),
      mk(s.aIn[0], soilY - 0.10, s.aIn[1], s.inN, 0.48, 0, 0.38),
      s.inN, 0, TREE_SUB_KIND.wellConcrete, 0,
    )
    // Outer deep concrete foundation skirt (-6.68 cells down into steep sloped SF sidewalk / kerb)
    b.quad(
      mk(s.aOut[0], topY, s.aOut[1], s.outN, 0.90, 0, 0),
      mk(s.bOut[0], topY, s.bOut[1], s.outN, 0.90, 1.4, 0),
      mk(s.bOut[0], skirtY, s.bOut[1], s.outN, 0.58, 1.4, 2.0),
      mk(s.aOut[0], skirtY, s.aOut[1], s.outN, 0.58, 0, 2.0),
      s.outN, 0, TREE_SUB_KIND.wellConcrete, 0,
    )
  }

  // Recessed dark urban soil pan with crisp radial root-contact AO around the flared trunk base
  const pan = inner + 0.03
  if (lod === 0) {
    // 4 trapezoidal quads + center root disc (10 tris) for natural root-contact shadow falloff
    const core = 0.28
    const ring: readonly [number, number][] = [[-1, -1], [1, -1], [1, 1], [-1, 1]]
    for (let i = 0; i < 4; i++) {
      const a = ring[i], c = ring[(i + 1) % 4]
      b.quad(
        mk(a[0] * pan, soilY + 0.01, a[1] * pan, up, 0.86, a[0] * 0.7 + 0.7, a[1] * 0.7 + 0.7),
        mk(c[0] * pan, soilY + 0.01, c[1] * pan, up, 0.86, c[0] * 0.7 + 0.7, c[1] * 0.7 + 0.7),
        mk(c[0] * core, soilY - 0.02, c[1] * core, up, 0.36, c[0] * 0.24 + 0.7, c[1] * 0.24 + 0.7),
        mk(a[0] * core, soilY - 0.02, a[1] * core, up, 0.36, a[0] * 0.24 + 0.7, a[1] * 0.24 + 0.7),
        up, 0, TREE_SUB_KIND.wellSoil, 0,
      )
    }
    b.quad(
      mk(-core, soilY - 0.02, -core, up, 0.32, 0.46, 0.46),
      mk(core, soilY - 0.02, -core, up, 0.32, 0.94, 0.46),
      mk(core, soilY - 0.02, core, up, 0.32, 0.94, 0.94),
      mk(-core, soilY - 0.02, core, up, 0.32, 0.46, 0.94),
      up, 0, TREE_SUB_KIND.wellSoil, 0,
    )
  } else {
    // L1: simple 2-tri recessed soil pan
    b.quad(
      mk(-pan, soilY, -pan, up, 0.70, 0, 0),
      mk(pan, soilY, -pan, up, 0.70, 1.4, 0),
      mk(pan, soilY, pan, up, 0.70, 1.4, 1.4),
      mk(-pan, soilY, pan, up, 0.70, 0, 1.4),
      up, 0, TREE_SUB_KIND.wellSoil, 0,
    )
  }
}

/**
 * Companion alpha-clipped fallen leaf cards (10 tiny flat cards = 20 tris) resting right on top of the
 * recessed L0 tree-well soil pan (`y = 2.28..2.31` cells). Drawn on the foliage pipeline for L0 stems.
 */
export function wellLeafMesh(): TreeMesh {
  const b = new Build(WELL_LEAF_TRI_CAP)
  const up: V3 = [0, 1, 0]
  const placements: readonly [number, number, number, number][] = [
    [-0.50, -0.44, 0.40, 0.16],
    [0.46, -0.48, 1.35, 0.14],
    [0.52, 0.34, 2.20, 0.15],
    [-0.44, 0.48, 3.05, 0.16],
    [0.12, -0.56, 4.10, 0.14],
    [-0.56, 0.08, 5.05, 0.14],
    [0.32, 0.54, 0.85, 0.14],
    [-0.20, -0.52, 2.65, 0.13],
    [0.54, -0.10, 3.80, 0.14],
    [-0.08, 0.54, 1.90, 0.14],
  ]
  for (let i = 0; i < placements.length; i++) {
    const [cx, cz, ang, sz] = placements[i]
    const y = 2.28 + (i % 3) * 0.015
    const ca = Math.cos(ang), sa = Math.sin(ang)
    const rx = ca * sz, rz = sa * sz
    const fx = -sa * sz * 1.15, fz = ca * sz * 1.15
    const ao = 0.66 + 0.22 * variation(i * 11 + 3)
    const seed = variation(i * 19 + 7)
    const n: V3 = unit([sa * 0.08, 0.99, -ca * 0.08])
    const v0: Vert = { p: [cx - rx - fx, y, cz - rz - fz], ao, n, u: 0, v: 0 }
    const v1: Vert = { p: [cx + rx - fx, y, cz + rz - fz], ao, n, u: 1, v: 0 }
    const v2: Vert = { p: [cx + rx + fx, y, cz + rz + fz], ao, n, u: 1, v: 1 }
    const v3: Vert = { p: [cx - rx + fx, y, cz - rz + fz], ao, n, u: 0, v: 1 }
    b.quad(v0, v1, v2, v3, up, 0, TREE_SUB_KIND.wellLeaf, seed)
  }
  return b.done()
}

/**
 * S-curved tapered trunk with pronounced root flare, lower visible 3D scaffold branching (non-palm),
 * and slope-ready recessed concrete sidewalk tree well.
 *   - Broadleaf/plane/ficus/gum/cypress L0: curved flared 5-seg trunk + 4 lower curved scaffold boughs + 8 secondary twigs + well (318 tris <= 360).
 *   - Palms L0: ringed/scarred organically curved tapered trunk with crownshaft collar + well (138 tris <= 360).
 *   - L1: curved trunk + 3 lower scaffold boughs + well (104 tris <= 128); L2: tapered trunk (25 tris <= 36).
 */
export function stemMesh(form: LobeForm | PalmForm, lod: TreeLod): TreeMesh {
  const b = new Build(TRIANGLE_CAPS.stem[lod])
  const palm = lod !== 2 && (form === 'fan' || form === 'feather')

  if (lod === 2) {
    // Distant simplified tapered trunk (25 tris <= 36)
    emitBarkTube(
      b,
      [
        { center: [0, -0.05, 0], radius: 1.12, vCoord: 0.0, ao: 0.34, flute: 0 },
        { center: [0.22, 0.48, 0.08], radius: 0.78, vCoord: 1.5, ao: 0.68, flute: 0 },
        { center: [-0.14, 1.0, 0.04], radius: 0.52, vCoord: 3.0, ao: 0.84, flute: 0 },
      ],
      5,
      1.5,
      0,
    )
    return b.done()
  }

  if (palm) {
    const segs = lod === 0 ? 6 : 4
    const sides = lod === 0 ? 8 : 6
    const stations: TubeStation[] = []
    for (let i = 0; i <= segs; i++) {
      const t = i / segs
      const y = i === 0 ? -0.06 : t
      // Genuine organic urban palm curve & ringed taper with flared root base and fibrous crownshaft collar
      const bendX = Math.sin(t * Math.PI) * 0.42
      const bendZ = Math.sin(t * Math.PI * 1.4) * 0.18
      const ringWave = lod === 0 && i > 0 && i < segs ? (i % 2 === 0 ? 0.045 : -0.03) : 0
      const collar = t > 0.82 ? 0.07 * Math.sin(((t - 0.82) / 0.18) * Math.PI) : 0
      const rootFlare = i === 0 ? 0.24 : i === 1 ? 0.08 : 0
      const r = (1.02 - 0.16 * t) + ringWave + collar + rootFlare
      stations.push({
        center: [bendX, y, bendZ],
        radius: r,
        vCoord: t * 5.0,
        ao: clamp(0.28 + 0.64 * t, 0.26, 0.92),
        flute: i === 0 ? 0.12 : 0,
      })
    }
    emitBarkTube(b, stations, sides, 2.0, 0)
    emitConcreteTreeWell(b, lod)
    return b.done()
  }

  // Broadleaf / Plane / Ficus / Gum / Cypress: genuinely S-curved trunk + organic root flare + curved lower scaffold boughs
  const trunkSides = lod === 0 ? 8 : 6
  const trunkStations: TubeStation[] = lod === 0
    ? [
        { center: [0.00, -0.08, 0.00], radius: 1.36, vCoord: 0.00, ao: 0.24, flute: 0.22 },
        { center: [0.05, 0.05, 0.02], radius: 1.22, vCoord: 0.48, ao: 0.32, flute: 0.16 },
        { center: [0.19, 0.17, 0.08], radius: 0.98, vCoord: 0.95, ao: 0.54, flute: 0.06 },
        { center: [0.50, 0.42, 0.18], radius: 0.82, vCoord: 1.90, ao: 0.72, flute: 0.02 },
        { center: [0.18, 0.70, -0.14], radius: 0.60, vCoord: 2.95, ao: 0.80, flute: 0.0 },
        { center: [-0.22, 1.00, 0.08], radius: 0.36, vCoord: 4.00, ao: 0.86, flute: 0.0 },
      ]
    : [
        { center: [0.00, -0.06, 0.00], radius: 1.30, vCoord: 0.0, ao: 0.28, flute: 0.16 },
        { center: [0.44, 0.38, 0.16], radius: 0.82, vCoord: 1.5, ao: 0.66, flute: 0.0 },
        { center: [0.15, 0.70, -0.12], radius: 0.60, vCoord: 2.6, ao: 0.78, flute: 0.0 },
        { center: [-0.18, 1.00, 0.06], radius: 0.40, vCoord: 3.6, ao: 0.86, flute: 0.0 },
      ]
  emitBarkTube(b, trunkStations, trunkSides, 2.0, 0)

  // Exact piecewise-linear interpolation along `trunkStations` so primary scaffold boughs root cleanly inside the curved trunk.
  const trunkAt = (y: number): V3 => {
    for (let i = 0; i + 1 < trunkStations.length; i++) {
      const a = trunkStations[i].center, c = trunkStations[i + 1].center
      if (y <= c[1] || i + 2 === trunkStations.length) {
        const t = clamp((y - a[1]) / Math.max(c[1] - a[1], 1e-4), 0, 1)
        return [a[0] + (c[0] - a[0]) * t, y, a[2] + (c[2] - a[2]) * t]
      }
    }
    return [0, y, 0]
  }

  // Lower, gracefully curved 3D dark-bark scaffold boughs forking out at y0 = 0.42..0.59 into the lower canopy collar
  const boughs: readonly { readonly y0: number; readonly az: number; readonly reach: number; readonly rise: number; readonly r0: number }[] =
    lod === 0
      ? [
          { y0: 0.42, az: 0.25, reach: 6.0, rise: 0.28, r0: 0.42 },
          { y0: 0.48, az: 1.82, reach: 6.4, rise: 0.27, r0: 0.40 },
          { y0: 0.53, az: 3.40, reach: 5.7, rise: 0.28, r0: 0.38 },
          { y0: 0.59, az: 4.98, reach: 5.2, rise: 0.26, r0: 0.35 },
        ]
      : [
          { y0: 0.44, az: 0.35, reach: 5.5, rise: 0.28, r0: 0.41 },
          { y0: 0.52, az: 2.45, reach: 5.9, rise: 0.27, r0: 0.39 },
          { y0: 0.59, az: 4.55, reach: 5.1, rise: 0.26, r0: 0.36 },
        ]

  for (let bi = 0; bi < boughs.length; bi++) {
    const bg = boughs[bi]
    const root = trunkAt(bg.y0)
    const dx = Math.cos(bg.az), dz = Math.sin(bg.az)
    const perpX = -dz, perpZ = dx
    const swaySign = bi % 2 === 0 ? 1 : -1
    // 4-station organic limb arc: sweeps outward gently from the fork before curving up into the crown (zero stiff V-sticks).
    const bend1: V3 = [
      root[0] + dx * bg.reach * 0.34 + perpX * 0.36 * swaySign,
      root[1] + bg.rise * 0.28,
      root[2] + dz * bg.reach * 0.34 + perpZ * 0.36 * swaySign,
    ]
    const bend2: V3 = [
      root[0] + dx * bg.reach * 0.70 + perpX * 0.52 * swaySign,
      root[1] + bg.rise * 0.68,
      root[2] + dz * bg.reach * 0.70 + perpZ * 0.52 * swaySign,
    ]
    const tip: V3 = [
      root[0] + dx * bg.reach + perpX * 0.18 * swaySign,
      root[1] + bg.rise,
      root[2] + dz * bg.reach + perpZ * 0.18 * swaySign,
    ]
    if (lod === 0) {
      emitBarkTube(
        b,
        [
          { center: root, radius: bg.r0, vCoord: 0.0, ao: 0.38, flute: 0 },
          { center: bend1, radius: bg.r0 * 0.76, vCoord: 0.85, ao: 0.52, flute: 0 },
          { center: bend2, radius: bg.r0 * 0.52, vCoord: 1.70, ao: 0.66, flute: 0 },
          { center: tip, radius: bg.r0 * 0.28, vCoord: 2.50, ao: 0.78, flute: 0 },
        ],
        5,
        1.25,
        1,
      )
      // Recursive Level-2 secondary branches/twigs (2 diverging curved sub-branches per primary bough = 8 total)
      for (const side of [-1, 1] as const) {
        const subOrigin = side < 0 ? bend1 : bend2
        const subAz = bg.az + side * (0.56 + 0.16 * variation(bi * 7 + side + 5))
        const subReach = 2.5 + 0.65 * variation(bi * 11 + side + 9)
        const subRise = 0.15 + 0.06 * variation(bi * 13 + side + 3)
        const sdx = Math.cos(subAz), sdz = Math.sin(subAz)
        const subTip: V3 = [
          subOrigin[0] + sdx * subReach,
          subOrigin[1] + subRise,
          subOrigin[2] + sdz * subReach,
        ]
        emitBarkTube(
          b,
          [
            { center: subOrigin, radius: bg.r0 * 0.40, vCoord: 0.0, ao: 0.54, flute: 0 },
            { center: subTip, radius: bg.r0 * 0.16, vCoord: 1.3, ao: 0.80, flute: 0 },
          ],
          4,
          1.0,
          2,
        )
      }
    } else {
      // L1: 1-segment tapered primary bough (4 sides = 12 tris each)
      emitBarkTube(
        b,
        [
          { center: root, radius: bg.r0, vCoord: 0.0, ao: 0.40, flute: 0 },
          { center: tip, radius: bg.r0 * 0.36, vCoord: 1.9, ao: 0.74, flute: 0 },
        ],
        4,
        1.0,
        1,
      )
    }
  }

  emitConcreteTreeWell(b, lod)
  return b.done()
}
