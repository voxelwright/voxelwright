import { releaseBuffer } from "./wasm.ts"
// Hero mesh thermal/burn glow accumulation and slab diffusion (#1500).
type V3 = readonly [number, number, number]

export class HeroHeat {
  /** Backing 3D grid resolution (coarse 10 cm for hero vehicles, or 1:1 when `scale === 1`). */
  readonly size: V3
  /** Rest-space dimensions in HMS1 coordinates. */
  readonly restSize: V3
  /** Rest units per heat-grid texel (`4` on coarse 10 cm hero cars; `1` by default). */
  readonly scale: number
  private bytes?: Uint8Array<ArrayBuffer>
  private exposure?: Float32Array<ArrayBuffer>
  private blastSeeded = false
  /** The source that burns on (`burn`): where it is, the seconds each slab is owed, the strength that last filled each, and the slab laid next. */
  private burning?: { readonly at: readonly [number, number, number, number]; readonly owed: Float32Array; readonly full: Float32Array; next: number }
  /** Blows' deposits owed (`owe`), oldest first: each row of each laid in that order, a third of its rows a frame (`settle`). */
  private owed: Owed[] = []
  /** The rows changed since `takeDirty`. */
  private dirtyFrom = Infinity
  private dirtyTo = -Infinity
  revision = 0

  constructor(restSize: V3, scale = 1) {
    this.restSize = [...restSize]
    this.scale = scale > 0 ? scale : 1
    this.size = [
      Math.max(1, Math.ceil(restSize[0] / this.scale)),
      Math.max(1, Math.ceil(restSize[1] / this.scale)),
      Math.max(1, Math.ceil(restSize[2] / this.scale)),
    ]
  }

  private toGrid(rest: V3): V3 {
    const s = this.scale
    return s === 1 ? rest : [rest[0] / s, rest[1] / s, rest[2] / s]
  }

  /** Absent until the first deposit. Healthy lineages only need the shared dummy texture. */
  get values() { return this.bytes }

  /** Detaches backing buffers when a hero lineage is retired so phone ArrayBuffer backing drops immediately (#544). */
  release(): void {
    releaseBuffer(this.bytes?.buffer)
    releaseBuffer(this.exposure?.buffer)
    this.bytes = undefined
    this.exposure = undefined
    this.burning = undefined
    this.owed.length = 0
  }

  at(rest: V3): number {
    this.payOwed(0,this.size[1])
    const g = this.toGrid(rest)
    const [x,y,z] = g.map(Math.floor), [sx,sy,sz] = this.size
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return 0
    return (this.bytes?.[(y*sz+z)*sx+x] ?? 0)/255
  }

  /** The hulk and its ejected panels inherit one uniform charred wreck floor plus localized hotter blast zones in the original rest grid. */
  seedBlast(front: number): void {
    if (this.blastSeeded) return
    this.blastSeeded = true
    const [sx,sy,sz] = this.size
    const n = sx * sy * sz
    const values = this.bytes ??= new Uint8Array(n)
    const dose = this.exposure ??= new Float32Array(n)
    // Continuous >= 0.88 base char floor across the entire grid so zero uncharred paint islands or boundary specks remain.
    const floorDose = 0.88
    const floorByte = Math.round(floorDose * 255)
    for (let i = 0; i < n; i++) {
      if (dose[i] < floorDose) dose[i] = floorDose
      if (values[i] < floorByte) values[i] = floorByte
    }
    this.revision++
    const axis = front >= 2 ? 2 : 0
    const across = 2-axis
    const span = this.restSize[axis]
    const deposit = (long: number, height: number, side: number, radius: number, gain: number) => {
      const center: [number,number,number] = [0,this.restSize[1]*height,0]
      center[axis] = span*((front & 1) ? 1-long : long)
      center[across] = this.restSize[across]*side
      this.deposit(center,span*radius,1,gain)
    }
    deposit(.79,.48,.5,.34,1.25)
    deposit(.52,.82,.30,.32,1.08)
    deposit(.28,.57,.69,.38,1.14)
    deposit(.12,.32,.38,.32,1.06)
  }

  /**
   * Integrate simulated exposure, keeping the strongest local Gaussian contribution: each cell rises by its share of
   * the Gaussian for each second, up to that share (or 1). The whole of it at once: a blow, a blast's seed.
   */
  deposit(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const gc = this.toGrid(center), gs = sigma / this.scale
    this.payOwed(0,this.size[1])
    this.lay(gc,gs,seconds,gain,0,this.size[1])
  }

  /**
   * `deposit`, owed (#958): a blow's scorch on a burning car reaches most of its volume, and laid whole on each of a car's
   * fields (its exterior, each sub-mesh, its far skin) it held the blow's frame 11 ms on a ROG Ally. Each `settle`
   * (`settleHeroHeat`, once a drawn frame) lays a third of its rows, so it is whole on the third frame drawn after the
   * blow. Every row of the field gets the deposits and burns in the order they were asked for: `burn`, `deposit` and
   * `at` first lay the owed rows they reach. The field counts as changed (`revision`) from the blow.
   */
  owe(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const gc = this.toGrid(center), gs = sigma / this.scale
    const from = Math.max(0,Math.floor(gc[1]-gs*3.5)), to = Math.min(this.size[1],Math.ceil(gc[1]+gs*3.5))
    if (to <= from) return
    this.owed.push({ center: [gc[0],gc[1],gc[2]], sigma: gs, seconds, gain, from, laid: new Uint8Array(to-from), next: from, each: Math.ceil((to-from)/HEAT_OWED_FRAMES) })
    owingHeat.add(this)
    this.revision++
  }

  /** Lays the next third of each owed deposit's rows, oldest first; whether any is still owed. */
  settle(): boolean {
    for (const o of this.owed) {
      let n = o.each
      while (n > 0 && o.next < o.from+o.laid.length) {
        const y = o.next++
        if (o.laid[y-o.from]) continue
        this.payOwed(y,y+1)
        n--
      }
    }
    while (this.owed.length && this.owed[0].next >= this.owed[0].from+this.owed[0].laid.length) this.owed.shift()
    return this.owed.length > 0
  }

  /** Lays every owed deposit's rows `y0` to `y1` not yet laid, oldest deposit first. */
  private payOwed(y0: number, y1: number): void {
    for (const o of this.owed) {
      const end = o.from+o.laid.length
      for (let y = Math.max(y0,o.from), last = Math.min(y1,end); y < last; y++) {
        if (o.laid[y-o.from]) continue
        o.laid[y-o.from] = 1
        this.lay(o.center,o.sigma,o.seconds,o.gain,y,y+1)
      }
    }
  }

  /**
   * A source that burns on (an engine fire): `deposit`'s exposure, laid a slab of the volume a call. A burning engine
   * reaches nearly the whole car (3.5 sigma of 0.18 body lengths each way) for as long as it burns, and laying all of
   * it every frame was 24 ms a call in a chase, twice a frame (#942). Here each call adds its seconds to what every
   * slab is owed and lays one slab with what that slab is owed, so every cell is given the same seconds, a few frames
   * apart, and a frame pays for a twelfth of the volume. A slab that a strength has already filled is skipped until
   * the strength rises.
   */
  burn(center: V3, sigma: number, seconds: number, gain = 1): void {
    if (!center.every(Number.isFinite) || !(sigma > 0 && seconds > 0 && gain > 0)
        || !Number.isFinite(sigma+seconds+gain)) return
    const gc = this.toGrid(center), gs = sigma / this.scale
    let b = this.burning
    if (!b || b.at[0] !== gc[0] || b.at[1] !== gc[1] || b.at[2] !== gc[2] || b.at[3] !== gs) {
      b = this.burning = { at: [gc[0],gc[1],gc[2],gs], owed: new Float32Array(BURN_SLABS), full: new Float32Array(BURN_SLABS), next: 0 }
    }
    for (let j = 0; j < BURN_SLABS; j++) b.owed[j] += seconds
    const j = b.next
    b.next = (j+1)%BURN_SLABS
    const owed = b.owed[j]
    b.owed[j] = 0
    if (gain <= b.full[j]) return
    const from = Math.max(0,Math.floor(gc[1]-gs*3.5)), to = Math.min(this.size[1],Math.ceil(gc[1]+gs*3.5))
    const y0 = from+Math.floor((to-from)*j/BURN_SLABS), y1 = from+Math.floor((to-from)*(j+1)/BURN_SLABS)
    if (y1 <= y0) return
    this.payOwed(y0,y1)
    b.full[j] = this.lay(gc,gs,owed,gain,y0,y1) ? 0 : gain
  }

  /** The rows changed since they were last taken (for an upload of only those), or null; taking them clears them. */
  takeDirty(): { readonly low: V3; readonly size: V3 } | null {
    if (this.dirtyTo <= this.dirtyFrom) return null
    const box = { low: [0,this.dirtyFrom,0] as V3, size: [this.size[0],this.dirtyTo-this.dirtyFrom,this.size[2]] as V3 }
    this.dirtyFrom = Infinity; this.dirtyTo = -Infinity
    return box
  }

  /**
   * Lays `seconds` of the Gaussian on rows `yFrom` to `yTo` of its box; whether any cell rose. The Gaussian is
   * separable, so each axis's part is made once a call and a cell is two multiplies (it was `Math.exp` a cell), and
   * a row whose best cell would not reach half a byte is not walked.
   */
  private lay(center: V3, sigma: number, seconds: number, gain: number, yFrom: number, yTo: number): boolean {
    const [sx,sy,sz] = this.size
    const from = center.map(p => Math.max(0,Math.floor(p-sigma*3.5)))
    const to = center.map((p,i) => Math.min(this.size[i],Math.ceil(p+sigma*3.5)))
    if (from.some((n,i) => n >= to[i])) return false
    const values = this.bytes ??= new Uint8Array(sx*sy*sz)
    const dose = this.exposure ??= new Float32Array(values.length)
    const inv = 0.5/(sigma*sigma)
    // Each axis's part of the Gaussian over the box, x then y then z in one scratch array.
    const nx = to[0]-from[0], ny = to[1]-from[1], nz = to[2]-from[2]
    if (heatWeights.length < nx+ny+nz) heatWeights = new Float64Array(nx+ny+nz)
    const w = heatWeights
    for (let a = 0, at = 0; a < 3; a++) for (let p = from[a]; p < to[a]; p++) w[at++] = Math.exp(-((p+.5-center[a])**2)*inv)
    let changedFrom = Infinity, changedTo = -Infinity, grew = false
    for (let y = Math.max(from[1],yFrom), yEnd = Math.min(to[1],yTo); y < yEnd; y++) {
      const gy = gain*w[nx+y-from[1]]
      let changed = false
      for (let z = from[2]; z < to[2]; z++) {
        const gyz = gy*w[nx+ny+z-from[2]]
        // (No cell of this row reaches half a byte: its doses stay under what a byte can show.)
        if (gyz < HEAT_UNSEEN) continue
        let i = (y*sz+z)*sx+from[0]
        for (let x = 0; x < nx; x++, i++) {
          if (values[i] === 255) continue
          const peak = gyz*w[x], cap = peak < 1 ? peak : 1, was = dose[i]
          // (The dose is kept in 32 bits: a cell at its cap holds the cap rounded to them.)
          if (was >= Math.fround(cap)) continue
          const risen = was+peak*seconds, next = risen < cap ? risen : cap
          dose[i] = next
          grew = true
          const byte = Math.round(next*255)
          if (values[i] === byte) continue
          values[i] = byte
          changed = true
        }
      }
      if (changed) { if (y < changedFrom) changedFrom = y; changedTo = y+1 }
    }
    if (changedTo > changedFrom) {
      if (changedFrom < this.dirtyFrom) this.dirtyFrom = changedFrom
      if (changedTo > this.dirtyTo) this.dirtyTo = changedTo
      this.revision++
    }
    return grew
  }
}
/** A blow's deposit owed (`HeroHeat.owe`): its rows `from` on, which are laid, and the row its settling reaches next. */
interface Owed { readonly center: V3; readonly sigma: number; readonly seconds: number; readonly gain: number; readonly from: number; readonly laid: Uint8Array; next: number; readonly each: number }
/** Drawn frames a blow's deposit is laid over (`HeroHeat.settle`): whole on the third. */
export const HEAT_OWED_FRAMES = 3
/** Fields with deposits owed, drawn or not. */
const owingHeat = new Set<HeroHeat>()
/** A third of every owed deposit's rows (`HeroHeat.owe`), once a drawn frame (the hero renderer's main `prepare`). */
export function settleHeroHeat(): void {
  for (const heat of owingHeat) if (!heat.settle()) owingHeat.delete(heat)
}
/** A burning source's volume is laid in this many slabs, one a call (`HeroHeat.burn`). */
export const BURN_SLABS = 12
/** A dose under this never shows: it rounds to no byte of heat. */
export const HEAT_UNSEEN = 0.5/255
/** `HeroHeat.lay`'s scratch: each axis's part of a Gaussian, grown to the longest box asked for. */
let heatWeights = new Float64Array(0)

