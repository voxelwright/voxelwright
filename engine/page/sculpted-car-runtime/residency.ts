import type { createHuskGpu, HuskLoaded } from '../husk-view.ts'
import { extractSculptedPaneGeometry } from '../vehicle-damage-glass.ts'
import { SCULPTED_LOD_COUNT } from '../sculpted-car-decode.ts'
import { stepSculptedHiStream } from '../sculpted-car-lod.ts'
import type { SculptedLoadAssetResult, SculptedCarRuntimeOptions } from './types.ts'
import { fetchAndDecodeVlod, fetchAndDecodeTier } from './decode.ts'
import type { CarBindings } from './bindings.ts'
import { type SculptedTierMesh, type SculptedModelSlot, hasAnyLoadedTier, type RuntimeState } from './model.ts'
import { createTierStorage } from './upload.ts'
import { createReadAhead } from './read-ahead.ts'

export function createResidency(
  state: RuntimeState,
  gpu: ReturnType<typeof createHuskGpu>,
  opts: SculptedCarRuntimeOptions,
  bindings: CarBindings,
) {
  const { device, slots, byId, damageBridge } = state
  const { createBatchBindGroup } = bindings
  const { uploadTier, uploadVlodBase, destroyTier, destroyAllTiers } = createTierStorage(device, gpu, { unseen: opts.unseen })
  const warnedTrafficFallback = new Set<string>()

  function evictHi(slot: SculptedModelSlot, countEviction = false): void {
    slot.hiSeq++
    const doomed = slot.tiers[0]
    slot.tiers[0] = null
    slot.hiGpuBytes = 0
    if (countEviction && doomed) {
      slot.hiStream.evictions++
    }
    slot.hiStream.state = 'unloaded'
    slot.hiStream.farSeconds = 0
    if (doomed) {
      void device.queue.onSubmittedWorkDone().then(
        () => { destroyTier(doomed) },
        () => { destroyTier(doomed) },
      )
    }
  }

  /**
   * Evicts every GPU tier and understructure for `modelId` when `husk-residency` drops a far car,
   * deferring buffer/texture destruction until in-flight GPU work finishes (#2509).
   */
  function evictModel(modelId: string): boolean {
    const slot = byId.get(modelId)
    if (!slot || !hasAnyLoadedTier(slot)) return false
    slot.hiSeq++
    const doomed: SculptedTierMesh[] = []
    for (let t = 0; t < SCULPTED_LOD_COUNT; t++) {
      const tier = slot.tiers[t]
      if (tier) doomed.push(tier)
      slot.tiers[t] = null
    }
    if (slot.understructure) {
      doomed.push(slot.understructure)
      slot.understructure = null
    }
    slot.baseGpuBytes = 0
    slot.hiGpuBytes = 0
    slot.baseRig = null
    slot.paneGeometry = null
    slot.boundLightBuf = null
    slot.boundKnobBuf = null
    slot.hiStream.state = 'unloaded'
    slot.hiStream.farSeconds = 0
    slot.hiError = null
    slot.lod.reset()
    slot.lastByTier = [0, 0, 0, 0, 0, 0]
    slot.lastActiveTransitions = 0
    slot.lastL0HeldAtL1 = 0
    const finish = () => { for (const tier of doomed) destroyTier(tier) }
    void device.queue.onSubmittedWorkDone().then(finish, finish)
    return true
  }

  async function requestHiLoad(slot: SculptedModelSlot): Promise<boolean> {
    if (state.unloaded) return false
    if (slot.tiers[0] && slot.hiStream.state === 'resident') return true
    const seq = ++slot.hiSeq
    slot.hiStream.state = 'loading'
    slot.hiError = null
    try {
      const [data, underData] = await Promise.all([
        fetchAndDecodeTier(slot.assets.near, slot.manifest, 'hero', false),
        !slot.understructure && slot.assets.understructure
          ? fetchAndDecodeTier(slot.assets.understructure, slot.manifest, 'coarse', !slot.assets.understructure.sha256, true)
          : Promise.resolve(null),
      ])
      if (state.unloaded || seq !== slot.hiSeq || !data) return false
      const uploaded = await uploadTier(slot, data.decoded, data.fetchMs, data.decodeMs, data.url, 0)
      let underMesh: SculptedTierMesh | null = null
      if (underData && !slot.understructure) {
        underMesh = await uploadTier(slot, underData.decoded, underData.fetchMs, underData.decodeMs, underData.url, 9)
      }
      await device.queue.onSubmittedWorkDone()
      if (state.unloaded || seq !== slot.hiSeq) {
        destroyTier(uploaded)
        if (underMesh) destroyTier(underMesh)
        return false
      }
      const prev = slot.tiers[0]
      slot.tiers[0] = uploaded
      slot.paneGeometry = extractSculptedPaneGeometry(data.decoded)
      if (underMesh && underData && !slot.understructure) {
        slot.understructure = underMesh
        const parsedAnchors = underData.decoded.understructureAnchors
        slot.understructureAnchors = {
          radiatorAnchor: parsedAnchors?.radiatorAnchor ?? slot.manifest.understructureAnchors?.radiatorAnchor ?? null,
          engineBaySteamAnchor:
            parsedAnchors?.engineBaySteamAnchor ?? slot.manifest.understructureAnchors?.engineBaySteamAnchor ?? null,
        }
        if (slot.boundLightBuf && slot.boundKnobBuf) {
          for (const batch of underMesh.batches) {
            batch.damagedGroups = undefined
            batch.group = createBatchBindGroup(
              slot,
              underMesh,
              batch,
              slot.boundLightBuf,
              slot.boundKnobBuf,
              damageBridge.fallbackView,
              damageBridge.fallbackView,
              'under-intact',
            )
          }
        }
      }
      slot.hiGpuBytes = uploaded.timing.geometryBytes + uploaded.timing.textureBytes + uploaded.timing.materialBytes
      slot.hiStream.state = 'resident'
      if (slot.boundLightBuf && slot.boundKnobBuf) {
        for (const batch of uploaded.batches) {
          batch.damagedGroups = undefined
          batch.group = createBatchBindGroup(
            slot,
            uploaded,
            batch,
            slot.boundLightBuf,
            slot.boundKnobBuf,
            damageBridge.fallbackView,
            damageBridge.fallbackView,
            'intact',
          )
        }
      }
      if (prev) {
        void device.queue.onSubmittedWorkDone().then(
          () => { destroyTier(prev) },
          () => { destroyTier(prev) },
        )
      }
      return true
    } catch (err) {
      if (seq === slot.hiSeq) {
        slot.hiError = err instanceof Error ? err.message : String(err)
        slot.hiStream.state = 'error'
        slot.hiStream.errorSeconds = 0
        console.warn(`[SculptedCar] "${slot.id}": on-demand _hi.glb load failed (${slot.hiError}); holding L1`)
      }
      return false
    }
  }

  async function ensureHiLoaded(modelId: string): Promise<boolean> {
    const slot = byId.get(modelId)
    if (!slot || state.unloaded || slot.lod.maxL0 === 0) return false
    if (slot.tiers[0]) {
      slot.hiStream.state = 'resident'
      return true
    }
    if (!slot.vlodMode) return false
    if (slot.hiStream.state === 'unloaded' || slot.hiStream.state === 'error') {
      slot.hiStream.loads++
    }
    return requestHiLoad(slot)
  }

  /** Fetches and decodes the files `loadModel` uploads: the base package (L1..L4) alone, or every tier of a car that ships them apart. */
  async function decodeModel(slot: SculptedModelSlot) {
    if (slot.assets.vlodBase) return { base: await fetchAndDecodeVlod(slot.assets.vlodBase, slot.manifest), tiers: null }
    const trafficOptional = slot.assets.traffic ? slot.assets.traffic.sha256 === null && !opts.query?.get('sculptedCarTrafficUrl') : true
    return {
      base: null,
      tiers: await Promise.all([
        fetchAndDecodeTier(slot.assets.near, slot.manifest, 'hero', false),
        slot.assets.traffic ? fetchAndDecodeTier(slot.assets.traffic, slot.manifest, 'traffic', trafficOptional) : null,
        slot.assets.understructure
          ? fetchAndDecodeTier(slot.assets.understructure, slot.manifest, 'coarse', !slot.assets.understructure.sha256, true)
          : null,
        ...slot.assets.coarse.map((c) => fetchAndDecodeTier(c, slot.manifest, 'coarse', !c.sha256)),
      ]),
    }
  }
  const ahead = createReadAhead<Awaited<ReturnType<typeof decodeModel>>>()
  /** Decodes one more car while another uploads (null lets it go), so its own load has only the upload left. */
  function readAhead(modelId: string | null): void {
    const slot = modelId === null ? undefined : byId.get(modelId)
    if (!slot || state.unloaded) ahead.drop()
    else ahead.start(slot.id, () => decodeModel(slot))
  }

  /** `onDecoded` runs once the car is off the network and out of the workers, as its upload starts. */
  async function loadModel(modelId: string, onDecoded?: () => void): Promise<SculptedLoadAssetResult> {
    const slot = byId.get(modelId)
    if (!slot) throw new Error(`SculptedCar: model "${modelId}" is not active`)
    const uploadStart = performance.now()
    const data = await (ahead.take(slot.id, () => decodeModel(slot)) ?? decodeModel(slot))
    if (!state.unloaded) onDecoded?.()

    // Two-file VLOD1 streaming mode: load ONLY `<id>_base.vlod` (L1..L4) at boot; stream `<id>_hi.glb` (L0) + optional understructure on demand!
    if (data.base) {
      slot.vlodMode = true
      const baseData = data.base
      if (state.unloaded) {
        const err = new Error(`SculptedCar "${modelId}" arrived after street was unloaded`)
        err.name = 'AbortError'
        throw err
      }
      slot.hiSeq++
      destroyAllTiers(slot)
      slot.hiStream.state = 'unloaded'
      slot.hiStream.farSeconds = 0
      slot.hiError = null
      slot.lod.reset()
      slot.boundLightBuf = null
      slot.boundKnobBuf = null

      const { primary, allTiers } = await uploadVlodBase(slot, baseData.decoded, baseData.fetchMs, baseData.decodeMs, baseData.url)
      await device.queue.onSubmittedWorkDone()
      if (state.unloaded) {
        destroyAllTiers(slot)
        const err = new Error(`SculptedCar "${modelId}" unloaded while waiting for GPU upload`)
        err.name = 'AbortError'
        throw err
      }
      return {
        loaded: primary.model,
        allTiers,
        bytes: baseData.decoded.info.bytes,
        uploadMs: performance.now() - uploadStart,
        url: baseData.url,
      }
    }

    const [nearData, trafficData, underData, ...coarseData] = data.tiers
    if (state.unloaded) {
      const err = new Error(`SculptedCar "${modelId}" arrived after street was unloaded`)
      err.name = 'AbortError'
      throw err
    }

    // Upload every tier first (over frames, #2269), then swap them all in at once: the slot keeps what it had while
    // the new tiers are written, and is never seen with some tiers and not others.
    slot.hiSeq++
    const primary = await uploadTier(slot, nearData!.decoded, nearData!.fetchMs, nearData!.decodeMs, nearData!.url, 0)
    const secondary = trafficData
      ? await uploadTier(slot, trafficData.decoded, trafficData.fetchMs, trafficData.decodeMs, trafficData.url, 1)
      : undefined
    const coarseTiers: [number, SculptedTierMesh][] = []
    for (let ci = 0; ci < coarseData.length; ci++) {
      const cd = coarseData[ci]
      const tierIdx = 2 + ci
      if (!cd || tierIdx >= SCULPTED_LOD_COUNT) continue
      coarseTiers.push([tierIdx, await uploadTier(slot, cd.decoded, cd.fetchMs, cd.decodeMs, cd.url, tierIdx)])
    }
    const underMesh = underData
      ? await uploadTier(slot, underData.decoded, underData.fetchMs, underData.decodeMs, underData.url, 9)
      : null

    // Release any previously uploaded tiers & under-structure for this slot on reload.
    destroyAllTiers(slot)
    slot.boundLightBuf = null
    slot.boundKnobBuf = null

    slot.paneGeometry = extractSculptedPaneGeometry(nearData!.decoded)
    slot.tiers[0] = primary
    slot.hiGpuBytes = primary.timing.geometryBytes + primary.timing.textureBytes + primary.timing.materialBytes
    slot.hiStream.state = 'resident'
    const allTiers: HuskLoaded[] = [primary.model]
    if (secondary) {
      slot.tiers[1] = secondary
      allTiers.push(secondary.model)
      primary.model.levels.push({ level: 1, triangles: secondary.info.triangles, draws: [] })
    } else if (slot.assets.traffic && !warnedTrafficFallback.has(slot.id)) {
      warnedTrafficFallback.add(slot.id)
      console.warn(`[SculptedCar] "${slot.id}": optional traffic GLB unavailable; rendering traffic distances with L0 near tier`)
    }
    for (const [tierIdx, coarseTier] of coarseTiers) {
      slot.tiers[tierIdx] = coarseTier
      allTiers.push(coarseTier.model)
      primary.model.levels.push({ level: tierIdx, triangles: coarseTier.info.triangles, draws: [] })
    }
    if (underMesh && underData) {
      slot.understructure = underMesh
      allTiers.push(underMesh.model)
      const parsedAnchors = underData.decoded.understructureAnchors
      slot.understructureAnchors = {
        radiatorAnchor: parsedAnchors?.radiatorAnchor ?? slot.manifest.understructureAnchors?.radiatorAnchor ?? null,
        engineBaySteamAnchor:
          parsedAnchors?.engineBaySteamAnchor ?? slot.manifest.understructureAnchors?.engineBaySteamAnchor ?? null,
      }
    }
    await device.queue.onSubmittedWorkDone()
    if (state.unloaded) {
      destroyAllTiers(slot)
      const err = new Error(`SculptedCar "${modelId}" unloaded while waiting for GPU upload`)
      err.name = 'AbortError'
      throw err
    }
    return {
      loaded: primary.model,
      secondary: secondary?.model,
      allTiers,
      bytes: primary.info.bytes,
      uploadMs: performance.now() - uploadStart,
      url: primary.url,
    }
  }

  function tickStreams(dtSec: number, heroModelIds?: ReadonlySet<string>): void {
    if (state.unloaded) return
    const nowSec = performance.now() / 1000
    for (const slot of slots) {
      if (!slot.vlodMode || !hasAnyLoadedTier(slot)) continue
      // Slots that already stepped inside `prepareModel` this frame don't double-tick.
      if (slot.preparedThisFrame) {
        slot.preparedThisFrame = false
        continue
      }
      const nearestDistM = slot.nearestPlannedDistM
      if (slot.lod.maxL0 > 0) {
        const pinned = slot.hiPinned || Boolean(heroModelIds && heroModelIds.has(slot.id))
        const action = stepSculptedHiStream(
          slot.hiStream,
          nearestDistM,
          pinned,
          dtSec,
          nowSec,
          { evictHoldSec: slot.evictHoldSec, allowEvict: slot.allowEvict },
        )
        if (action === 'load') {
          void requestHiLoad(slot)
        } else if (action === 'evict') {
          evictHi(slot, false)
        }
      }
      slot.lastByTier = [0, 0, 0, 0, 0, 0]
      slot.lastActiveTransitions = 0
      slot.lastL0HeldAtL1 = 0
      slot.lastNearestDistM = nearestDistM
    }
  }

  return { loadModel, readAhead, ensureHiLoaded, requestHiLoad, evictHi, evictModel, tickStreams, destroyAllTiers }
}

export type Residency = ReturnType<typeof createResidency>
