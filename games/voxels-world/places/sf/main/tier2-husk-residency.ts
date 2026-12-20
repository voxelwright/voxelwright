// HSK1 street-pack residency loop and load-window telemetry (`huskLoad` / `huskResidency`)
// extracted from `tier2.ts` (#1883).
import { LOCAL } from '../../../../../engine/page/local.ts'
import { huskCarsParam, huskPackUrls, huskStreet, type HuskVariant } from '../../../../../engine/page/husk-car.ts'
import { hasSculptedCarManifest, sculptedCarsParam, type ShippedSculptedPackage } from '../../../../../engine/page/sculpted-car-manifest.ts'
import { createHuskResidency, expectedNeeds, isModelExpected, NEED_SUMMONED, onExpectModel } from '../../../../../engine/page/husk-residency.ts'
import { starterIds } from '../../../../../engine/page/driver.ts'
import type { HuskStreet } from '../../../../../engine/page/husk-street.ts'
import type { GameServices } from './services.ts'

export interface HuskResidencyParams {
  readonly phoneMin?: () => boolean
  readonly hs: HuskStreet
  readonly huskModels: readonly { readonly id: string; readonly pack?: string; readonly enabled?: boolean }[]
  readonly shippedSculpted?: readonly ShippedSculptedPackage[]
  readonly huskVariant: HuskVariant
  readonly candidate: { readonly id: string; readonly name: string; pack(variant: string): string } | null
  readonly query: URLSearchParams
  readonly loads: Record<string, Awaited<ReturnType<HuskStreet['loadModel']>>>
  readonly compat: GameServices['compat']
  readonly stale: () => boolean
  readonly getEye: () => readonly [number, number, number]
  readonly getPriorityModels?: () => readonly string[]
  readonly isCovered?: () => boolean
  readonly collectDemand: (eye: readonly [number, number, number], out: Map<string, number>) => void
}

export interface HuskStreetBootParams {
  readonly phoneMin?: () => boolean
  readonly warmShadows?: boolean
  readonly warmVelocity?: boolean
  readonly device: GPUDevice
  readonly sceneFormat: GPUTextureFormat
  readonly huskModels: readonly { readonly id: string; readonly pack?: string; readonly enabled?: boolean }[]
  readonly shippedSculpted?: readonly ShippedSculptedPackage[]
  readonly huskVariant: HuskVariant
  readonly candidate: { readonly id: string; readonly name: string; pack(variant: string): string } | null
  readonly query: URLSearchParams
  readonly compat: GameServices['compat']
  readonly stale: () => boolean
  readonly setHuskStreet: (hs: HuskStreet) => void
  readonly resolveHuskWarm: (ok: boolean) => void
  readonly getEye: () => readonly [number, number, number]
  readonly getPriorityModels?: () => readonly string[]
  readonly isCovered?: () => boolean
  readonly collectDemand: (eye: readonly [number, number, number], out: Map<string, number>) => void
}

const residencyWakers = new Set<() => void>()

/** Wakes any sleeping residency loop immediately when a player/restored car appears (#1645). */
export function pokeHuskResidency(): void {
  for (const fn of [...residencyWakers]) fn()
}

/** Only the opaque loader permits upload bursts. The dive itself is visible. */
function opaqueLoaderUp(): boolean {
  if (typeof document === 'undefined') return false
  const el = document.getElementById('loading')
  return !!el && !el.classList.contains('done') && !el.classList.contains('failed')
}

/** Keep residency demand and starter priority warm through the entire dive (#1645). */
export function isHuskBootCovered(): boolean {
  return opaqueLoaderUp() || (typeof document !== 'undefined' && document.documentElement.classList.contains('arriving'))
}

/**
 * Waits behind the loader / arrival dive until a restored HSK1 player car's full pack is uploaded on the GPU
 * (or fails / is not configured for this build). Pumps multi-slice uploads ONLY while covered so visible
 * gameplay never bypasses `prepare()`'s 1-slice/frame budget (#1645).
 */
export async function waitForHuskModelReady(id: string, timeoutMs = 15_000): Promise<boolean> {
  const until = performance.now() + timeoutMs
  pokeHuskResidency()
  const nextFrame = () => new Promise<void>((r) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => r()) : setTimeout(r, 0)))
  while (performance.now() < until) {
    const hs = huskStreet()
    if (hs) {
      if (hs.packError?.(id)) return false
      if (hs.knowsModel && !hs.knowsModel(id)) return false
      if (hs.hasFullPackReady?.(id, true)) return true
      hs.setPriorityModels?.([id])
      if (opaqueLoaderUp()) hs.tickUploads?.(16)
      pokeHuskResidency()
    }
    await nextFrame()
  }
  return Boolean(huskStreet()?.hasFullPackReady?.(id))
}

/** Lazy-imports `husk-street.ts`, pre-warms pipelines, uploads LOD2/LOD3 fleet, and runs residency (#961, #1612). */
export function bootTier2HuskStreet(params: HuskStreetBootParams): void {
  const {
    device, sceneFormat, huskModels, shippedSculpted, huskVariant, candidate, query, compat,
    stale, setHuskStreet, resolveHuskWarm, getEye, getPriorityModels, isCovered, collectDemand,
  } = params
  // A lazy chunk of its own in the SF bundle: fetched only here.
  void import('../../../../../engine/page/husk-street.ts').then(async (m) => {
    if (stale()) { resolveHuskWarm(false); return }
    const hs = m.createHuskStreet(device, huskModels.map((x) => x.id), {
      shippedSculpts: candidate ? undefined : (shippedSculpted ?? LOCAL?.sculpted),
      shippedSculpted: candidate ? undefined : (shippedSculpted ?? LOCAL?.sculpted),
      variant: huskVariant,
      indirect: !params.phoneMin?.(),
      warmShadows: params.warmShadows,
      warmVelocity: params.warmVelocity,
    })
    // Pre-warm husk render + shadow pipelines asynchronously BEFORE uploading fleet buffers or publishing `hs`
    // so a failed warm or generation change unloads cleanly without leaving stale fleet readiness (#961, #1796).
    try {
      await hs.warm(sceneFormat)
    } catch (warmErr) {
      hs.unload()
      throw warmErr
    }
    if (stale()) {
      hs.unload()
      resolveHuskWarm(false)
      return
    }
    // Preload the tiny LOD2/LOD3 polygon fleet (~1.5 MB GPU, <5 ms upload) so frame 0 renders
    // clean shaded polygon cars and `#1611` can gate loader dismiss on `whenFleetLod2Ready()`.
    const fleetInfo = hs.preloadFleetLod2()
    setHuskStreet(hs)
    resolveHuskWarm(true)
    const loads: Record<string, Awaited<ReturnType<typeof hs.loadModel>>> = {}
    compat.attach({
      huskStreet: () => {
        const sculptedStream: Record<string, ReturnType<NonNullable<HuskStreet['sculptedStreamStats']>>> = {}
        for (const id of hs.sculptedModels ?? []) sculptedStream[id] = hs.sculptedStreamStats?.(id) ?? null
        return { ...hs.stats(), load: loads[huskModels[0]?.id ?? ''] ?? Object.values(loads)[0] ?? null, loads, fleetLod2: fleetInfo, sculptedStream }
      },
      sculptedLod: {
        stats: (id: string) => hs.sculptedStreamStats?.(id) ?? null,
        setControls: (id: string, controls: Parameters<NonNullable<HuskStreet['setSculptedLodControls']>>[1]) => hs.setSculptedLodControls?.(id, controls) ?? false,
        ensureHi: (id: string) => hs.ensureSculptedHiLoaded?.(id) ?? Promise.resolve(false),
      },
    })
    await runHuskResidencyLoop({
      hs, huskModels, shippedSculpted, huskVariant, candidate, query, loads, compat, stale, getEye, getPriorityModels, isCovered, collectDemand, phoneMin: params.phoneMin,
    })
  }).catch((e) => { resolveHuskWarm(false); console.warn(`huskCar boot failed: ${e instanceof Error ? e.message : String(e)}`) })
}

/** Runs the HSK1 LOD0/LOD1 streaming residency loop for the lifetime of one `HuskStreet` instance (#961). */
export async function runHuskResidencyLoop(params: HuskResidencyParams): Promise<void> {
  const { hs, huskModels, shippedSculpted, huskVariant, candidate, query, loads, compat, stale, getEye, getPriorityModels, isCovered, collectDemand } = params
  if (!huskModels.length) return
  // `huskLoad` says when loading began and when every loaded model's last level was ready (the play gate's
  // load-window check, #961). `?huskHold=1` holds the load until `engine.huskGo()`, for a quiet, warm scene.
  // `damaged` is exposed as an enumerable getter so `{ ...engine.huskLoad }` forwards it to `judgeHuskLoad`.
  const stamps: {
    startedAt: number | null
    readyAt: number | null
    error: string | null
    variant: string
    readonly damaged: number
    models: Record<string, { startedAt: number | null; readyAt: number | null; error: string | null; bytes: number; gpuBytes: number; variant: string; url: string }>
  } = {
    startedAt: null, readyAt: null, error: null, variant: huskVariant,
    get damaged() { return hs.stats().damaged },
    models: {},
  }
  compat.attach({ huskLoad: stamps })
  if (query.get('huskHold') === '1') await new Promise<void>((go) => { compat.attach({ huskGo: () => go() }) })
  stamps.startedAt = performance.now()
  // Packs load by need, nearest first, and the far ones make room (husk-residency.ts). The whole fleet would take
  // over a gigabyte. Models named in the URL are always wanted, so a check sees the car it asked for.
  const urls = new Map<string, readonly string[]>(huskModels.map((m) => [m.id, candidate?.id === m.id ? [candidate.pack(huskVariant)] : huskPackUrls(m.pack ?? m.id, huskVariant, location.href)] as const))
  for (const sid of hs.sculptedModels ?? []) {
    if (!urls.has(sid)) urls.set(sid, [])
  }
  const named = huskCarsParam(query)
    .concat(sculptedCarsParam(query).filter((id) => urls.has(id) || hasSculptedCarManifest(id)))
    .concat(candidate ? [candidate.id] : [])
  const loadStarted = new Map<string, number>()
  const priorityScratch: string[] = []
  const residency = createHuskResidency({
    host: {
      loadModel: (id, from) => { loadStarted.set(id, performance.now()); return hs.loadModel(id, from) },
      demoteToLod2: (id) => { delete loads[id]; delete stamps.models[id]; return hs.demoteToLod2(id) },
      whenModelReady: (id) => hs.whenModelReady(id),
    },
    urls, variant: huskVariant,
    // Keep the driven car and nearest other model at full detail. The always-loaded
    // polygon fleet covers other traffic. Preserve explicitly requested inspection sets.
    phoneMin: named.length <= 2 ? params.phoneMin : undefined,
    demand(out) {
      collectDemand(getEye(), out)
      expectedNeeds(out)
      // On desktop, when the starter bay expects the first starter car, warm the remaining starters right behind it
      // (`NEED_SUMMONED + 0.5`) so switching to starter #2 or #3 never shows a stand-in body (#1645).
      if (huskVariant === 'desktop' && starterIds.length > 1 && isModelExpected(starterIds[0])) {
        for (let i = 1; i < starterIds.length; i++) {
          const sid = starterIds[i]
          out.set(sid, Math.min(out.get(sid) ?? Infinity, NEED_SUMMONED + 0.5))
        }
      }
      for (const id of named) out.set(id, Math.min(out.get(id) ?? Infinity, NEED_SUMMONED))
      if (getPriorityModels) {
        for (const id of getPriorityModels()) out.set(id, Math.min(out.get(id) ?? Infinity, NEED_SUMMONED))
      }
      priorityScratch.length = 0
      for (const [id, d] of out) if (d <= NEED_SUMMONED && urls.has(id)) priorityScratch.push(id)
      hs.setPriorityModels?.(priorityScratch)
    },
    onLoaded(id, result) {
      const load = result as Awaited<ReturnType<typeof hs.loadModel>>
      loads[id] = load
      const rec = { startedAt: loadStarted.get(id) ?? performance.now(), readyAt: null as number | null, error: null as string | null, bytes: load.bytes, gpuBytes: load.gpuBytes, variant: load.variant, url: load.url }
      stamps.models[id] = rec
      // A failed upload drops the model and comes to `onFailed`.
      hs.whenModelReady(id).then(() => { rec.readyAt = performance.now() }, () => {})
    },
    onFailed(id, e) {
      if (stale()) return
      const msg = e instanceof Error ? e.message : String(e)
      if (!stamps.error) stamps.error = `${id}: ${msg}`
      console.warn(`huskCar(${id}): ${msg}`)
    },
  })
  compat.attach({ huskResidency: () => ({ resident: [...residency.resident], loading: residency.loading, cap: residency.cap }) })
  const sleepWakeable = (ms: number) => new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      residencyWakers.delete(finish)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    residencyWakers.add(finish)
  })
  const unsubExpect = onExpectModel(pokeHuskResidency)
  try {
    for (;;) {
      if (stale()) return
      // A phone that entered Min stays on the direct path until reload. Do not
      // recreate the geometry copies or compile indirect shaders during play.
      if (params.phoneMin?.() && hs.gpuIndirectEnabled) hs.gpuIndirectEnabled = false
      const loadingNow = residency.tick(performance.now())
      if (loadingNow) await loadingNow
      // The first quiet moment after a load ends the load window the play gate judges.
      else if (stamps.readyAt === null && !stamps.error && residency.resident.length && Object.values(stamps.models).every((m) => m.readyAt !== null)) stamps.readyAt = performance.now()
      const covered = Boolean(isCovered?.())
      await sleepWakeable(loadingNow ? (covered ? 0 : 16) : (covered ? 30 : 250))
    }
  } finally {
    unsubExpect()
  }
}
