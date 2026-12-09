// The faces of the street's vehicles (#450, street.ts), made off the page's thread: a car's look in 2.5 cm cells is
// a million cells, and its faces took a frame's worth of time and more to make. Each ask is a look as runs and the
// palette to read them with; the answer is its outside faces (fine.ts `faces`), handed back without a copy. Asked with
// `cells`, the answer is the look's cells themselves instead, for a car brought to life (decoding them on the page's
// thread cost a frame when someone got in). Asked with `reach`, its faces come with their smooth words too (#38,
// fine.ts `facesWithSmooth`): an outside look's, and the kept cars' finer look of their cabin (sf/cabin.mjs). Asked
// with `cells` and `kit`, the cells come with their look kit (look-kit.ts, #958): what a woken car's look needs found
// in them, found here rather than on the page's thread as the car is struck.
import { coarser, sculptCoupe, sculptKart, type CoupeSpec } from './car-sculpt.ts'
import { decodeSurface, faces, facesWithSmooth } from './fine.ts'
import { loadFineCore, wasmSculptCoupeBundle, wasmUnrunAndFaces } from './fine-core.ts'
import { buildRobotaxiModel } from './robotaxi.ts'
import { ROBOTAXI_SERVICES } from './robotaxi-services.ts'
import { unrun } from './runs.ts'
import { sortFaces } from './sort-faces.ts'
import { kitBuffers, makeLookKit, type LookKit } from './look-kit.ts'
import type { VehicleFront } from './skin-clip.ts'
import { releaseBuffer } from './wasm.ts'
import { carveWheelWells, stripTyres, type CarveMotor, type WheelProfile } from './wheel-carve.ts'

export interface WorkerCarveSpec {
  per: number
  low: [number, number, number]
  motor: CarveMotor
  thingSize: [number, number, number]
  heroFeet?: WheelProfile
  /** The record's own wheels (`wheelProfile`, #961): carved where it says, not measured. */
  ownFeet?: WheelProfile
  surface?: string
}

type AskMsg = {
  key: string | number
  runs?: string
  kinds?: number[]
  raw?: Uint16Array
  surface?: string | Uint32Array
  size?: [number, number, number]
  cells?: boolean
  carve?: WorkerCarveSpec
  reach?: number
  /** With `reach`: the faces sorted for the GPU as well (sort-faces.ts), for a look the page refits pieces to (#958). */
  sort?: boolean
  kartPaint?: number
  sculptCoupe?: CoupeSpec
  coarserBy?: number
  buildRobotaxis?: boolean
  /** With `cells`: the look's kit too (look-kit.ts), for a car of `front` whose look this is an `outside` part of. */
  kit?: { per: number; front: number; outside: boolean }
}

/** A look's kit when asked for one (look-kit.ts): made from its cells as they will be worn, before they are handed over. */
const kitOf = (cells: Uint16Array, size: [number, number, number], ask: AskMsg['kit']): LookKit | undefined =>
  ask ? makeLookKit(cells, size, ask.per, (ask.front & 3) as VehicleFront, ask.outside) : undefined

const worker = self as unknown as Worker
let coreReady = false
const sharedWasm = new URLSearchParams(globalThis.location?.search ?? '').get('wasm') === '1'
let wasmCame: (m: WebAssembly.Module | null) => void = () => {}
const wasmReady = sharedWasm ? new Promise<WebAssembly.Module | null>((r) => (wasmCame = r)) : Promise.resolve(null)
const boot = wasmReady.then((mod) => loadFineCore(mod)).finally(() => { coreReady = true })
let chain: Promise<void> = boot.then(() => {})

function handle(data: AskMsg) {
  const { key } = data
  // Phone tier shares this single lent Wasm worker for robotaxi sculpting too so two fine-core instances never overlap (#255).
  if (data.buildRobotaxis) {
    worker.postMessage({ key, robotaxis: ROBOTAXI_SERVICES.map(buildRobotaxiModel) })
    return
  }
  // Off-thread sports coupe sculpt + coarse body + smooth faces in one Wasm pass (#139, summon.ts).
  if (data.sculptCoupe || data.kartPaint !== undefined) {
    const by = data.coarserBy ?? data.sculptCoupe?.per ?? 4
    const reach = data.reach ?? 5
    const fast = data.sculptCoupe && wasmSculptCoupeBundle(data.sculptCoupe, by, reach)
    if (fast) {
      worker.postMessage({ key, ...fast }, [fast.cells.buffer, fast.coarseKinds.buffer, fast.faces.buffer, fast.smooth.buffer])
      return
    }
    const { cells, size } = data.sculptCoupe ? sculptCoupe(data.sculptCoupe) : sculptKart({ paint: data.kartPaint! })
    const body = coarser(cells, size, by)
    let filled = 0
    for (let i = 0; i < cells.length; i++) if (cells[i]) filled++
    const made = facesWithSmooth(cells, size, reach)
    const cBuf = (cells.buffer instanceof ArrayBuffer ? cells : cells.slice()).buffer
    const bBuf = (body.kinds.buffer instanceof ArrayBuffer ? body.kinds : body.kinds.slice()).buffer
    worker.postMessage({ key, cells, size, coarseKinds: body.kinds, coarseSize: body.size, faces: made.faces, smooth: made.smooth, filled }, [cBuf, bBuf, made.faces.buffer, made.smooth.buffer])
    return
  }

  const { runs, kinds, size } = data
  if (!size) { worker.postMessage({ key, error: 'asked with no size' }); return }
  // Zero-copy Wasm decode + face meshing when runs are sent and neither raw cells nor wheel-well carving are requested.
  if (!data.raw && !data.cells && !data.carve && runs !== undefined && kinds) {
    const surfaceB64 = typeof data.surface === 'string' ? data.surface : undefined
    const fast = wasmUnrunAndFaces(runs, size, kinds, data.reach, surfaceB64)
    if (fast) {
      if (fast.smooth) worker.postMessage({ key, faces: fast.faces, smooth: fast.smooth, filled: fast.filled }, [fast.faces.buffer, fast.smooth.buffer])
      else worker.postMessage({ key, faces: fast.faces, filled: fast.filled }, [fast.faces.buffer])
      return
    }
  }
  // (Or the cells themselves, `raw`: a look the page has already, carved for its wheels, main.ts `look`.)
  const cells = data.raw ?? unrun(runs!, size[0] * size[1] * size[2], kinds!)
  if (data.cells) {
    if (data.carve) {
      const { per, low, motor, thingSize, heroFeet, ownFeet, surface } = data.carve
      const uncarved = heroFeet && heroFeet.feet.length === motor.feet.length
        ? stripTyres(cells, size, per, low, motor, heroFeet) : cells
      const rawSurface = surface ? decodeSurface(surface) : null
      try {
        const carved = carveWheelWells(uncarved, size, per, low, motor, thingSize, rawSurface, { cache: false, ...(ownFeet ? { own: ownFeet } : {}) })
        if (carved) {
          const outCells = carved.kinds
          const outSurf = carved.surface
          if (uncarved !== cells) releaseBuffer(uncarved.buffer)
          releaseBuffer(cells.buffer)
          const kit = kitOf(outCells, size, data.kit)
          const xfer: Transferable[] = outSurf ? [outCells.buffer, outSurf.buffer] : [outCells.buffer]
          if (kit) xfer.push(...kitBuffers(kit))
          worker.postMessage({
            key,
            cells: outCells,
            wheelProfile: carved.profile,
            ...(outSurf ? { carvedSurface: outSurf } : {}),
            ...(kit ? { kit } : {}),
          }, xfer)
          return
        }
      } finally {
        if (rawSurface) releaseBuffer(rawSurface.buffer)
      }
      if (uncarved !== cells) releaseBuffer(uncarved.buffer)
    }
    const kit = kitOf(cells, size, data.kit)
    worker.postMessage({ key, cells, ...(kit ? { kit } : {}) }, [cells.buffer, ...(kit ? kitBuffers(kit) : [])])
    return
  }
  // Wheel-well carving for sleeping non-mesh cars' finest exterior LOD so waking/sleeping never pops wheels.
  let meshCells = cells
  let meshSurface: Uint32Array | null = null
  let wheelProfile: WheelProfile | undefined
  let carvedTemp = false
  if (data.carve) {
    const { per, low, motor, thingSize, heroFeet, ownFeet, surface } = data.carve
    const uncarved = heroFeet && heroFeet.feet.length === motor.feet.length
      ? stripTyres(cells, size, per, low, motor, heroFeet) : cells
    const rawSurface = surface ? decodeSurface(surface) : null
    try {
      const carved = carveWheelWells(uncarved, size, per, low, motor, thingSize, rawSurface, { cache: false, ...(ownFeet ? { own: ownFeet } : {}) })
      if (carved) {
        meshCells = carved.kinds
        meshSurface = carved.surface ?? null
        wheelProfile = carved.profile
        carvedTemp = true
      }
    } finally {
      if (rawSurface) releaseBuffer(rawSurface.buffer)
      if (uncarved !== cells) releaseBuffer(uncarved.buffer)
    }
  }
  try {
    let filled = 0
    for (let i = 0; i < meshCells.length; i++) if (meshCells[i]) filled++
    if (data.reach) {
      const surfacePairs = meshSurface ?? (data.surface ? (typeof data.surface === 'string' ? decodeSurface(data.surface) : data.surface) : null)
      const made = facesWithSmooth(meshCells, size, data.reach, surfacePairs)
      // Sorted here, not on the page's thread: a car's 90 000 faces took 128 ms there in one frame on an Ally (#958).
      const sortedFaces = data.sort ? sortFaces(made, undefined, []) : undefined
      const xfer: Transferable[] = [made.faces.buffer, made.smooth.buffer]
      if (sortedFaces) xfer.push(sortedFaces.sorted.buffer)
      worker.postMessage({ key, faces: made.faces, smooth: made.smooth, filled, ...(sortedFaces ? { sortedFaces } : {}), ...(wheelProfile ? { wheelProfile } : {}) }, xfer)
      return
    }
    const made = faces(meshCells, size)
    worker.postMessage({ key, faces: made, filled, ...(wheelProfile ? { wheelProfile } : {}) }, [made.buffer])
  } finally {
    if (carvedTemp) {
      releaseBuffer(meshCells.buffer)
      if (meshSurface) releaseBuffer(meshSurface.buffer)
    }
  }
}

self.onmessage = (e: MessageEvent<AskMsg | { wasm?: WebAssembly.Module | null }>) => {
  const raw = e.data
  if (raw && typeof raw === 'object' && 'wasm' in raw && !('key' in raw)) {
    wasmCame(raw.wasm ?? null)
    return
  }
  const data = raw as AskMsg
  const run = () => {
    try {
      handle(data)
    } catch (err) {
      worker.postMessage({ key: data?.key, error: err instanceof Error ? err.message : String(err) })
    } finally {
      if (data?.raw) releaseBuffer(data.raw.buffer)
      if (data?.surface instanceof Uint32Array) releaseBuffer(data.surface.buffer)
    }
  }
  if (coreReady) { run(); return }
  chain = chain.then(run, run)
}
