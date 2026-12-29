import { place } from '../../runtime/utm.ts'
import { installMarks, wasmView } from '../wasm.ts'
import { untilCancelled, type Core, type StreamContext, type TileBuffer } from './context.ts'
import { take } from './ingest.ts'
import { LANDMARK_STUB_STEP } from './landmark-demand.ts'
import type { StaticPacks } from './packs.ts'
import type { Residency } from './residency.ts'
import type { Tiles } from './tiles.ts'

const LNDB_MAGIC = 0x42444e4c
const LNDB_VERSION = 1
const LNDB_MAX_PACKS = 256

export function streamLandmarksInto(
  core: Pick<Core, 'memory' | 'bay_room' | 'world_landmark_load' | 'world_landmark_load_min_step'>,
  bytes: TileBuffer | null,
  minStep = 1,
  required = false,
): void {
  const load = minStep > 1 && core.world_landmark_load_min_step
    ? () => core.world_landmark_load_min_step!(minStep)
    : core.world_landmark_load
  const rejected = () => {
    if (required) throw new Error('core rejected the landmarks this city is bound to')
    console.warn('streamed landmarks pack rejected by core')
  }
  if (!bytes || !load) return required ? rejected() : undefined
  const total = bytes.byteLength
  // Stream LNDB bundles one LND1 pack at a time, largest-first, so `bay_room` only ever stages one
  // pack (~7 MiB max) while decoded Rust structures grow, avoiding a 2x (~55 MiB) Wasm linear-memory peak (#1595).
  if (total >= 16) {
    const view = new DataView(bytes)
    const magic = view.getUint32(0, true)
    const version = view.getUint32(4, true)
    const count = view.getUint32(8, true)
    if (magic === LNDB_MAGIC && version === LNDB_VERSION && count > 1 && count <= LNDB_MAX_PACKS) {
      let cursor = 16
      const slices: { offset: number; len: number }[] = []
      let valid = true
      for (let i = 0; i < count; i++) {
        if (cursor + 4 > total) { valid = false; break }
        const len = view.getUint32(cursor, true)
        cursor += 4
        if (len === 0 || cursor + len > total) { valid = false; break }
        slices.push({ offset: cursor, len })
        cursor += len
      }
      if (valid && cursor === total) {
        slices.sort((a, b) => b.len - a.len)
        for (let i = 0; i < slices.length; i++) {
          const { offset, len } = slices[i]
          const at = core.bay_room(len)
          wasmView(Uint8Array, core.memory, at, len).set(new Uint8Array(bytes, offset, len))
          if (load() < 0) rejected()
        }
        return
      }
    }
  }
  const at = core.bay_room(total)
  wasmView(Uint8Array, core.memory, at, total).set(new Uint8Array(bytes))
  if (load() < 0) rejected()
}

type PrepareOptions = { signal?: AbortSignal; deferSurvey?: boolean; roadMarks?: Uint8Array }

export function createPreparation(
  env: StreamContext, packs: StaticPacks, { dropped }: Residency, { whole }: Tiles, opened: Core[],
  bridgesWait: WeakMap<object, Promise<void>>, query: URLSearchParams,
) {
  const { BASE, FRAME, SQUARES } = env
  const { heroes, markedSquares, surveyedBridges, surveyedKerbs, streamedLandmarks, landmarkDemandBoxes,
    streamedRules, streamedTunnels, mainPackReleaseGuard } = packs
  const surveyWait = new WeakMap<object, Promise<void>>()
  /** Resolves once deferred `kerbs.bin` and `bridges.bin` have been ingested into `core` (no-op if already loaded). */
  const surveyReady = (core: object): Promise<void> => surveyWait.get(core) ?? Promise.resolve()

  /** In a rebuilt city (building-inputs.ts) a file that is not there, or that a core cannot take, is another city: an error, never one without it. */
  const bindsAll = (name: string, bytes: TileBuffer | null, load: unknown): void => {
    if (packs.buildingInputs && (!bytes || !load)) throw new Error(`core cannot load ${name}, which this city is bound to`)
  }

  function applyKerbs(core: Core, kerbs: TileBuffer | null): void {
    bindsAll('kerbs.bin', kerbs, core.bay_kerbs)
    if (!opened.includes(core) || !kerbs || !core.bay_kerbs) return
    const at = core.bay_room(kerbs.byteLength)
    wasmView(Uint8Array, core.memory, at, kerbs.byteLength).set(new Uint8Array(kerbs))
    if (core.bay_kerbs() < 0) throw new Error('kerbs this core does not read')
  }

  function applyBridges(core: Core, bridges: TileBuffer | null): void {
    bindsAll('bridges.bin', bridges, core.bay_bridges)
    if (!opened.includes(core) || !bridges || !core.bay_bridges) return
    const at = core.bay_room(bridges.byteLength)
    wasmView(Uint8Array, core.memory, at, bridges.byteLength).set(new Uint8Array(bridges))
    if (core.bay_bridges() < 0) throw new Error('bridges this core does not read')
  }

  function applyLandmarksPack(core: Core, bytes: TileBuffer | null, minStep = 1): void {
    if (!opened.includes(core)) return
    streamLandmarksInto(core, bytes, minStep, !!packs.buildingInputs)
  }

  function applyTunnelsPack(core: Core, bytes: TileBuffer | null): void {
    bindsAll('tunnels.bin', bytes, core.world_tunnel_load)
    if (!opened.includes(core) || !bytes || !core.world_tunnel_load) return
    const at = core.bay_room(bytes.byteLength)
    wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(new Uint8Array(bytes))
    if (core.world_tunnel_load() < 0) {
      if (packs.buildingInputs) throw new Error('core rejected the tunnels this city is bound to')
      console.warn('streamed tunnels pack rejected by core')
    }
  }

  function applyRulesPack(core: Core, bytes: TileBuffer | null): void {
    if (!opened.includes(core)) return
    const required = packs.buildingRules || packs.generated
    if (required && (!bytes || !core.world_rules_load)) throw new Error('core cannot load required building rules')
    if (!bytes || !core.world_rules_load) return
    const at = core.bay_room(bytes.byteLength)
    wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(new Uint8Array(bytes))
    if (core.world_rules_load() < 0) {
      if (required) throw new Error('core rejected required building rules')
      console.warn('streamed place rules pack rejected by core')
    }
  }

  function applySurvey(core: Core, kerbs: TileBuffer | null, bridges: TileBuffer | null): void {
    let kerbErr: unknown = null
    try {
      applyKerbs(core, kerbs)
    } catch (err) {
      kerbErr = err
    }
    applyBridges(core, bridges)
    if (kerbErr) throw kerbErr
  }

  /** Has a core just made hold what every core of this world holds before it is asked anything: the Bay begun, its landmarks, the squares its road's marks cover, any squares held whole. */
  async function prepare<T>(instance: object, opts?: PrepareOptions): Promise<T> {
    const core = instance as Core
    opts?.signal?.throwIfAborted()
    opened.push(core)
    underWay++
    try {
      await prepareRegistered(core, opts)
      return instance as T
    } catch (err) {
      dropped(core)
      packs.forgetLentRules()
      throw err
    } finally {
      underWay--
    }
  }
  /** How many cores are being prepared now: two of one worker (a core replaced while it opened) may read the same packs. */
  let underWay = 0

  async function prepareRegistered(core: Core, opts?: PrepareOptions) {
    let prepareTracked = false
    let prepareHandedOff = false
    let prepareApplied = false
    if (env.owns) { mainPackReleaseGuard.beginPrepare(); prepareTracked = true }
    try {
      if (env.STREAM) core.bay_begin()
      // Landmarks by rule (#450, core/src/heroes.rs): every core is told where each stands before it makes a sector.
      // `?heroes=0` leaves them out (as the tiles have the place), for what they cost.
      if (query.get('heroes') === '0') core.bay_landmarks(0)
      // Start kerbs.bin + bridges.bin + streamed Place packs immediately so they overlap heroes/marks, GPU pipelines, and worker spin-up.
      const kerbsP = surveyedKerbs()
      const bridgesP = surveyedBridges()
      const landmarksP = streamedLandmarks()
      const tunnelsP = streamedTunnels()
      const rulesP = streamedRules()
      // (Awaited below, after what comes first; one that fails meanwhile is not unhandled.)
      kerbsP.catch(() => {}); bridgesP.catch(() => {})
      let kerbsReadyNow = false, kerbsNow: TileBuffer | null = null
      let bridgesReadyNow = false, bridgesNow: TileBuffer | null = null
      if (opts?.deferSurvey && env.owns) {
        void kerbsP.then((v) => { kerbsReadyNow = true; kerbsNow = v }, () => {})
        void bridgesP.then((v) => { bridgesReadyNow = true; bridgesNow = v }, () => {})
      }
      const [hList, lines, lndBytes, lmBoxes, tunBytes, rulBytes] = await untilCancelled(
        Promise.all([heroes(), markedSquares(), landmarksP, landmarkDemandBoxes(), tunnelsP, rulesP]),
        opts?.signal,
      )
      const bindings = packs.buildingInputs
      if (packs.buildingRules && !bindings) throw new Error('this city names no files its cells are made of')
      if (bindings && query.get('heroes') === '0') throw new Error('?heroes=0 leaves landmarks out, and this city is bound to its release')
      bindsAll('marks-squares.bin', lines, core.bay_marks)
      // Its kerbs and bridges are waited for: a city that goes on without them is another one.
      const deferSurvey = !!opts?.deferSurvey && env.owns && !bindings
      applyRulesPack(core, rulBytes)
      applyTunnelsPack(core, tunBytes)
      // Ingest smaller kerbs/bridges packs BEFORE the 24 MB landmarks bundle whenever already available:
      // avoids allocating kerbs/bridges on top of landmarks' ~7 MB `bay_room` staging Vec, saving ~4.1 MB
      // of permanent Wasm linear memory per core (~16.5 MB across page + 2 makers + mover, #1659).
      let kerbsAppliedEarly = false
      let bridgesAppliedEarly = false
      let workerKerbs: TileBuffer | null = null
      let workerBridges: TileBuffer | null = null
      if (deferSurvey) {
        if (kerbsReadyNow) { applyKerbs(core, kerbsNow); kerbsAppliedEarly = true }
        if (bridgesReadyNow) { applyBridges(core, bridgesNow); bridgesAppliedEarly = true }
      } else {
        const [kerbs, bridges] = await untilCancelled(Promise.all([kerbsP, bridgesP]), opts?.signal)
        workerKerbs = kerbs
        workerBridges = bridges
        applySurvey(core, kerbs, bridges)
        kerbsAppliedEarly = true
        bridgesAppliedEarly = true
      }
      applyLandmarksPack(core, lndBytes, lmBoxes ? LANDMARK_STUB_STEP : 1)
      for (const h of hList) { if (h.only === 'night') continue; const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1]); core.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)) }
      // A server has the full graph up front. If it is damaged, keep the
      // independent coverage file so the world can still start and swap cores.
      if (!opts?.roadMarks || !installMarks(core, opts.roadMarks)) {
        if (opts?.roadMarks && bindings) throw new Error('core rejected the road marks this city is bound to')
        if (opts?.roadMarks) console.warn('Could not load road marks, continuing without tire contact markings')
        if (lines && !installMarks(core, new Uint8Array(lines), true)) throw new Error('marks this core does not read')
      }
      if (deferSurvey) {
        const bDone = bridgesAppliedEarly
          ? Promise.resolve()
          : bridgesP
              .then((bridges) => { applyBridges(core, bridges) })
              .catch((err) => { console.error(`bridge survey ingest failed: ${err instanceof Error ? err.message : String(err)}`) })
        const kDone = kerbsAppliedEarly
          ? Promise.resolve()
          : kerbsP.then((kerbs) => { applyKerbs(core, kerbs) })
        prepareHandedOff = true
        const pending = Promise.all([kDone, bDone]).then(
          () => {
            try { core.bay_room(0); core.bay_trim_lean?.() } catch { /* ignore */ }
            mainPackReleaseGuard.endPrepare(true)
          },
          (err) => {
            mainPackReleaseGuard.endPrepare(false)
            throw err
          },
        )
        pending.catch(() => {})
        // Wait for the initial `bridges.bin` install attempt before ingesting raw fine `BAY1` fallback tiles;
        // `bay.rs` skips `level_street_mounds` whenever `bridges.bin` was missing or invalid, so a missing or
        // truncated survey safely disables repair without permanently blocking fine tile loads (#1115).
        bridgesWait.set(core, bDone)
        surveyWait.set(core, pending)
      } else {
        try { core.bay_room(0); core.bay_trim_lean?.() } catch { /* ignore */ }
        if (env.owns) {
          prepareApplied = true
        } else {
          packs.releaseWorkerPacks(lndBytes, workerKerbs, workerBridges, lines, tunBytes, rulBytes, underWay > 1)
        }
      }
      for (const name of SQUARES) await take(core, await untilCancelled(whole(`${BASE}${name}.bay`), opts?.signal))
    } finally {
      if (prepareTracked && !prepareHandedOff) mainPackReleaseGuard.endPrepare(prepareApplied)
    }
  }

  /**
   * Loads streamed Place packs (`rules.bin`, `tunnels.bin`, `landmarks.bin`) into a standalone core instance
   * (e.g. `maker.ts` validation cores not registered via `prepare`).
   */
  async function applyPlacePacks(core: unknown): Promise<void> {
    if (!env.ON || FRAME !== '10n4250') return
    const c = core as Partial<Core>
    if (!c.memory || !c.bay_room) return
    const [rulBytes, tunBytes, lndBytes, lmBoxes] = await Promise.all([
      streamedRules(), streamedTunnels(), streamedLandmarks(), landmarkDemandBoxes(),
    ])
    const stage = (bytes: TileBuffer | null, fn: (() => number) | undefined, label: string, required = false) => {
      if (required && (!bytes || !fn)) throw new Error(`core cannot load the ${label} this city is bound to`)
      if (!bytes || !fn) return
      const at = c.bay_room!(bytes.byteLength)
      wasmView(Uint8Array, c.memory!, at, bytes.byteLength).set(new Uint8Array(bytes))
      if (fn() < 0) {
        if (required) throw new Error(`core rejected the ${label} this city is bound to`)
        console.warn(`streamed ${label} pack rejected by core`)
      }
    }
    stage(rulBytes, c.world_rules_load, 'place rules', !!packs.buildingRules || packs.generated)
    stage(tunBytes, c.world_tunnel_load, 'tunnels', !!packs.buildingInputs)
    streamLandmarksInto(
      { memory: c.memory, bay_room: c.bay_room, world_landmark_load: c.world_landmark_load, world_landmark_load_min_step: c.world_landmark_load_min_step },
      lndBytes,
      lmBoxes ? LANDMARK_STUB_STEP : 1,
      !!packs.buildingInputs,
    )
  }

  return { prepare, surveyReady, applyPlacePacks }
}
