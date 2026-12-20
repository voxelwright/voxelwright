// Hero/Husk skin lifecycle, surface decoding, remeshing, deform masks, repair, and damage reconciliation.
import { HERO_ALL_PARTS, HERO_PART_ID, isWornLook } from "../../../engine/page/hero-limits.mjs"
import { clipHeroPlane, detachedPanelsPartMask, mechanicalOwnership, panelPartMask, releaseWornHero, remapCoarseClip, updateHeroOccupancy, type CoarseOccupancyGrid, type HeroOwnership, type WornHero } from "../../../engine/page/hero-vehicle.ts"
import { DEVICE } from "../../../engine/page/bay.ts"
import { coarsePlaneToHeroPlane, damageOf, heroControlsOf, huskControlsOf, resolveHeroControls, type VehicleDamageSnapshot } from "../../../engine/page/vehicle-damage.ts"
import { huskStreet } from "../../../engine/page/husk-car.ts"
import {
  isSculptedCarId,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  sculptedCrashRestBox,
  shatteredGlassMaskFromCracks,
} from "../../../engine/page/vehicle-damage-map.ts"
import type { HeroPlane } from "../../../engine/page/hero-mesh.ts"
import { CRASH_IMPACT_FLOATS, CRASH_WHEEL_FLOATS, pushCrashImpact, type DeformState } from "../../../engine/page/crash-field.ts"
import type { Piece } from "../../../engine/page/pieces.ts"
import type { SkinClip } from "../../../engine/page/told.ts"
import { decodeSurface } from "../../../engine/page/fine.ts"
import { filterCarvedSurface, stripTyres, type WheelProfile } from "../../../engine/page/wheel-carve.ts"
import {
  CUT_CAPSULE, CUT_NONE, CUT_PLANE, CUT_SPHERE, panelCoarseBox, clipFineSkin,
  stripAllGlass, stripPanelFromSkin, stripPanelsFromSkin, takeWindowGlass, type VehicleFront, type WindowZone,
} from "../../../engine/page/skin-clip.ts"
import { exposedFaces, glassCells, lookWork } from "../../../engine/page/look-kit.ts"
import { releaseBuffer } from "../../../engine/page/wasm.ts"
import { FINE_PARTS, HEAD_ROOM, SITTING_EYE, cachedOutsideAir, filterGlassCoords, powertrainOf, turned, type Motor, type Thing } from "../../../engine/page/living/types.ts"
import { fitCabin } from "../../../engine/page/living/cabin.ts"
import type { Broke, LivingShared, OrigSkin, Worn } from "./state.ts"

export function createLivingSkin(ls: LivingShared) {
  const isSculptedThing = (thing: Thing): boolean => {
    const active = huskStreet()?.sculptedModels
    return isSculptedCarId(thing.husk?.id, active) || isSculptedCarId(thing.modelId, active)
  }
  const strippedTyres = (kinds: Uint16Array, size: [number, number, number], per: number, low: [number, number, number], motor: Motor, profile: WheelProfile) => {
    let out = ls.stripped.get(kinds)
    if (!out) ls.stripped.set(kinds, out = stripTyres(kinds, size, per, low, motor, profile))
    return out
  }
  const filledOf = (kinds: Uint16Array) => {
    let n = ls.filledCache.get(kinds)
    if (n !== undefined) return n
    n = 0
    for (let i = 0; i < kinds.length; i++) if (kinds[i]) n++
    ls.filledCache.set(kinds, n)
    return n
  }
  /** A part's exposed faces, counted once per cells array (a car is worn again each time it wakes). */
  const facesOf = (kinds: Uint16Array, size: readonly number[]) => {
    let n = ls.facesCache.get(kinds)
    if (n === undefined) { lookWork.faces++; n = exposedFaces(kinds, size); ls.facesCache.set(kinds, n) }
    return n
  }
  const glassOf = (kinds: Uint16Array, size: readonly number[]) => {
    let cached = ls.glassCache.get(kinds)
    if (cached) return cached
    lookWork.glass++
    cached = glassCells(kinds, size)
    ls.glassCache.set(kinds, cached)
    return cached
  }
  const dentId = (thing: Thing, part: number) => thing.id * FINE_PARTS + part
  const rootId = (id: number) => `vehicle-root:${id}`
  // Sub-mesh skins get their own ids: roots per thing and sub index, forks per piece and sub index.
  const subRootId = (id: number, index: number) => `${rootId(id)}:sub:${index}`
  const subPieceId = (id: number, index: number) => `vehicle-sub:${id}:${index}`
  // The coarse far exterior (`heroLod1`) likewise: one root per thing, one fork per piece.
  const lod1RootId = (id: number) => `${rootId(id)}:lod1`
  const lod1PieceId = (id: number) => `vehicle-lod1:${id}`
  const isCarved = (thing: Thing) => ls.carvedBodies.has(thing.id)
  const fineShiftOf = (orig: OrigSkin, parentId: number): [number, number, number] => {
    const ob = ls.origBorns.get(parentId) ?? orig.thingLow
    return [orig.low[0] + (orig.thingLow[0] - ob[0]), orig.low[1] + (orig.thingLow[1] - ob[1]), orig.low[2] + (orig.thingLow[2] - ob[2])]
  }
  const pruneEmptySurfaceCorners = (surface: Uint32Array, [w, h, d]: readonly number[], kinds: Uint16Array): Uint32Array<ArrayBuffer> => {
    const cw = w + 1, cd = d + 1, strideY = w * d
    const out = new Uint32Array(surface.length)
    try {
      let n = 0
      for (let i = 0; i + 1 < surface.length; i += 2) {
        const cIdx = surface[i]
        const cx = cIdx % cw, rem = (cIdx - cx) / cw, cz = rem % cd, cy = (rem - cz) / cd
        let solid = false
        for (let dy = -1; dy <= 0 && !solid; dy++) {
          const yy = cy + dy
          if (yy < 0 || yy >= h) continue
          const yOff = yy * strideY
          for (let dz = -1; dz <= 0 && !solid; dz++) {
            const zz = cz + dz
            if (zz < 0 || zz >= d) continue
            const row = yOff + zz * w
            for (let dx = -1; dx <= 0; dx++) {
              const xx = cx + dx
              if (xx >= 0 && xx < w && kinds[row + xx] !== 0) { solid = true; break }
            }
          }
        }
        if (solid) { out[n++] = cIdx; out[n++] = surface[i + 1] }
      }
      return out.slice(0, n)
    } finally {
      releaseBuffer(out.buffer)
    }
  }
  const decodeOrigSurface = (orig: { kinds: Uint16Array; size: readonly number[]; carveWheels?: boolean; surfaceB64?: string; surfaceRef?: Uint32Array }): Uint32Array<ArrayBuffer> | undefined => {
    const prune = (raw: Uint32Array) => orig.carveWheels ? pruneEmptySurfaceCorners(raw, orig.size, orig.kinds) : raw.slice()
    if (orig.surfaceRef) return prune(orig.surfaceRef)
    if (!orig.surfaceB64) return undefined
    const raw = decodeSurface(orig.surfaceB64)
    try { return prune(raw) } finally { releaseBuffer(raw.buffer) }
  }
  const ensureWornSurface = (thingId: number, w: Worn): Uint32Array | undefined => {
    if (w.surface) return w.surface
    const orig = ls.origSkins.get(thingId)
    if (!orig) return undefined
    w.surface = decodeOrigSurface(orig)
    return w.surface
  }
  const releaseHero = (id: number, orig: OrigSkin | undefined) => {
    if (orig?.heroGeneration !== undefined) {
      ls.heroRenderer?.releaseSkin(rootId(id), orig.heroGeneration)
      ls.heroRenderer?.releaseSkin(lod1RootId(id), orig.heroGeneration)
      for (const subId of orig.heroSubIds ?? []) ls.heroRenderer?.releaseSkin(subId, orig.heroGeneration)
    }
    if (orig) { orig.hero = undefined; orig.heroGeneration = undefined; orig.heroSubIds = undefined }
  }
  const attachHero = (
    piece: Piece,
    orig: OrigSkin,
    id: number,
    ejected = false,
    planes: HeroPlane[] = [],
    parent?: WornHero,
    partMask?: number,
    hulk = false,
    coarseLive?: { readonly kinds: ArrayLike<number>; readonly size: readonly [number, number, number]; readonly origin: readonly [number, number, number] },
  ) => {
    if (!orig.hero || !ls.heroRenderer || (!orig.coarseHero && !piece.skin)) return
    releaseWornHero(piece.hero)
    piece.hero = undefined
    const renderer = ls.heroRenderer
    const skin = renderer.forkSkin(parent?.skin ?? orig.hero.root, id, ++ls.heroGeneration)
    // Each sub-mesh forks beside the exterior with the same generation lifecycle (#584).
    const subs = orig.hero.subs.map(({ sub, root }, i) => ({ sub,
      skin: renderer.forkSkin(parent?.subs?.find(s => s.sub.id === sub.id)?.skin ?? root, subPieceId(id, i), ++ls.heroGeneration) }))
    const lod1Root = parent?.lod1 ?? orig.hero.lod1
    const lod1 = lod1Root ? renderer.forkSkin(lod1Root, lod1PieceId(id), ++ls.heroGeneration) : undefined
    piece.hero = { skin, ...(subs.length ? { subs } : {}), ...(lod1 ? { lod1 } : {}), original: orig.hero.original, front: orig.front, ...orig.hero.paint, ejected, hulk, partMask, planes }
    // Burned wreck hulks and intact/ejected-panel coarse mesh cars skip occupancy cropping and stay on Early-Z solid (#1141).
    if (orig.coarseHero) {
      if (coarseLive) updateHeroOccupancy(piece, coarseLive.kinds, coarseLive.size, undefined, undefined, 1 / orig.per, coarseLive.origin)
    } else if (!hulk && piece.skin) {
      updateHeroOccupancy(piece, piece.skin, piece.born.size)
    }
    if (piece.charred) {
      skin.heat.seedBlast(orig.front)
      // Sub-mesh skins keep their own heat fields: scorch the cockpit and engine bay with the shell.
      for (const s of subs) s.skin.heat.seedBlast(orig.front)
      // The coarse far skin has its own heat field too: a burning car stays burnt at racing distance.
      lod1?.heat.seedBlast(orig.front)
    }
  }
  const loadHero = (thing: Thing, orig: OrigSkin) => {
    const config = thing.hero
    if (!config) return
    releaseHero(thing.id, orig)
    const generation = ++ls.heroGeneration
    orig.heroGeneration = generation
    // Rims draw through the wheel mesh (`WheelLook.rimMesh`), not as HMS1 sub-skins.
    // On phones, omit all sub-meshes on ambient traffic and omit interior/bay sub-meshes (`cockpit`/`engineBay`)
    // on non-ridden police/racer cars while preserving exterior `boltOn` assemblies (lightbars/pushbars); mounting loads the rest (#544, #1595).
    const phoneTier = DEVICE === 'phone'
    const subConfigs = (config.subMeshes ?? []).filter((sub) => {
      if (sub.slot === 'rim') return false
      if (!phoneTier || thing === ls.riding) return true
      return !thing.ambient && sub.slot === 'boltOn'
    })
    orig.heroSubIds = subConfigs.map((_, i) => subRootId(thing.id, i))
    ls.heroStatus.set(thing, { status: 'loading' })
    const current = () => ls.origSkins.get(thing.id) === orig && orig.heroGeneration === generation
    void (async () => {
      try {
        if (!ls.o.heroRenderer) throw new Error('Hero renderer unavailable')
        const [renderer, mechanical] = await Promise.all([
          ls.o.heroRenderer(),
          orig.coarseHero ? Promise.resolve(() => false) : mechanicalOwnership(config.mechanical, orig.size),
        ])
        if (!current()) return
        ls.heroRenderer = renderer
        // Coarse mesh cars pass only the ~15 KiB 10 cm body core + restBox metadata (zero 2.5 cm fine skin, #1141).
        const baseline = orig.coarseHero
          ? { kinds: orig.kinds, size: orig.coarseSize, restSize: orig.size, per: orig.per, origin: orig.low }
          : orig
        const lod1Config = phoneTier ? undefined : config.lod1
        const settled = await Promise.allSettled([
          renderer.loadSkin(rootId(thing.id), generation, { descriptor: config.descriptor, charts: config.charts, baseline,
            ...(config.surfaceMask ? { surfaceMask: config.surfaceMask } : {}) }),
          ...subConfigs.map((sub, i) => renderer.loadSkin(subRootId(thing.id, i), generation, { descriptor: sub.descriptor, baseline })),
          ...(lod1Config ? [renderer.loadSkin(lod1RootId(thing.id), generation, { descriptor: lod1Config, charts: config.lod1Charts, baseline })] : []),
        ])
        const loaded = settled.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
        const failed = settled.find(r => r.status === 'rejected')
        if (!current() || failed) {
          for (const skin of loaded) skin.release()
          if (failed) throw failed.reason
          return
        }
        const lod1 = lod1Config ? loaded.pop() : undefined
        const [root, ...subRoots] = loaded
        const cabinSill = thing.eye ? (thing.eye[1] - orig.low[1] - 2.5) * orig.per : 0
        // Compute outsideAir lazily only if a voxel fallback / carve actually inspects heroFaceCovered (#929).
        const origShift = orig.coarseHero ? fineShiftOf(orig, thing.id) : null
        orig.hero = {
          root,
          subs: subConfigs.map((sub, i) => ({ sub, root: subRoots[i] })),
          ...(lod1 ? { lod1 } : {}),
          paint: { tint: config.tint, paintMaterialId: config.paintMaterialId, livery: config.livery, liveryOn: config.liveryOn, lamps: config.lamps },
          original: {
            kinds: orig.kinds,
            size: orig.coarseHero ? orig.coarseSize : orig.size,
            ...(origShift ? { origin: [-origShift[0], -origShift[1], -origShift[2]] as const } : {}),
            mechanical,
            get exteriorAir() { return (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.coarseHero ? orig.coarseSize : orig.size)) },
            cabinSill,
          },
        }
        const worn = ls.looks.get(thing)?.[0]
        if (config.wheels && orig.motor.feet.length === config.wheels.feet.length) {
          orig.wheelProfile = config.wheels
          thing.wheelProfile = config.wheels
        }
        if (worn) attachHero(worn.piece, orig, thing.id, false, worn.heroPlanes ??= [], undefined, worn.heroPartMask, false, worn.coarseLive)
        for (const [id, chunk] of ls.chunkSkins) if (chunk.parentId === thing.id && !chunk.piece.hero) {
          const shift = fineShiftOf(orig, thing.id)
          const coarseLive = orig.coarseHero && (chunk.cutKind <= 3 || chunk.coarseCarved)
            ? { kinds: chunk.kinds, size: chunk.size, origin: [chunk.off[0] - shift[0], chunk.off[1] - shift[1], chunk.off[2] - shift[2]] as const }
            : undefined
          attachHero(chunk.piece, orig, id, chunk.cutKind !== 4, chunk.heroPlanes, undefined, chunk.heroPartMask, chunk.cutKind === 4, coarseLive)
        }
        ls.heroStatus.set(thing, { status: 'ready' })
      } catch (error) {
        if (!current()) return
        releaseHero(thing.id, orig)
        const message = `${thing.name} (${config.descriptor.sha256}): ${String(error)}`
        ls.heroStatus.set(thing, { status: 'failed', error: message })
        console.warn(message)
      }
    })()
  }
  const maybePruneOrigSkin = (parentId: number) => {
    if (ls.things.some((t) => t.id === parentId)) return
    for (const c of ls.chunkSkins.values()) if (c.parentId === parentId) return
    releaseHero(parentId, ls.origSkins.get(parentId))
    ls.origSkins.delete(parentId)
    ls.origBorns.delete(parentId)
  }
  const remeshPiece = (
    current: Piece,
    newKinds: Uint16Array,
    newSize: [number, number, number],
    newSurface: Uint32Array | undefined,
    assign: (p: Piece) => void,
    preserveProps?: Partial<Pick<Piece, 'texOffset' | 'detailSpan' | 'croppedDetail' | 'charred' | 'lampMask'>>,
  ) => {
    let target = current
    if (ls.o.refitLook) {
      ls.o.refitLook(current, newKinds, newSize, newSurface)
    } else if (ls.o.look) {
      const next = ls.o.look(newKinds, newSize, { smooth: current.skin !== undefined, surface: newSurface })
      next.born.com = [0, 0, 0]
      next.pos = [...current.pos] as [number, number, number]
      next.rot = [...current.rot] as [number, number, number, number]
      next.cell = current.cell
      next.lamps = current.lamps
      next.parked = current.parked
      next.strobes = current.strobes
      next.detail = current.detail
      next.deform = current.deform
      next.cracks = current.cracks
      next.lampMask = current.lampMask
      next.texOffset = current.texOffset
      next.detailSpan = current.detailSpan
      next.croppedDetail = current.croppedDetail
      next.charred = current.charred
      next.hero = current.hero
      current.hero = undefined
      current.destroy()
      target = next
    }
    if (preserveProps) {
      if ('texOffset' in preserveProps) target.texOffset = preserveProps.texOffset
      if ('detailSpan' in preserveProps) target.detailSpan = preserveProps.detailSpan
      if ('croppedDetail' in preserveProps) target.croppedDetail = preserveProps.croppedDetail
      if ('charred' in preserveProps) target.charred = preserveProps.charred
      if ('lampMask' in preserveProps) target.lampMask = preserveProps.lampMask
    }
    updateHeroOccupancy(target, newKinds, newSize)
    assign(target)
  }
  const remeshWorn = (
    w: Worn,
    newKinds: Uint16Array,
    newSize: [number, number, number],
    newSurface: Uint32Array | undefined,
    preserveProps?: Partial<Pick<Piece, 'texOffset' | 'detailSpan' | 'croppedDetail' | 'charred' | 'lampMask'>>,
  ) => {
    w.kinds = newKinds
    w.size = [newSize[0], newSize[1], newSize[2]]
    w.surface = newSurface
    w.glass = glassOf(newKinds, newSize)
    remeshPiece(w.piece, newKinds, [newSize[0], newSize[1], newSize[2]], newSurface, (p) => { w.piece = p }, preserveProps)
  }
  const computeLampMask = (deform: DeformState | undefined, nowSec: number, idSeed: number): [number, number, number, number] => {
    if (!deform) return [1, 1, 1, 1]
    const out: [number, number, number, number] = [1, 1, 1, 1]
    for (let k = 0; k < 4; k++) {
      const d = deform.cornerDamage[k]
      if (d >= 0.50) out[k] = 0
      else if (d >= 0.30) out[k] = Math.sin(nowSec * (17 + k * 5) + idSeed * 3.1) * Math.sin(nowSec * (41 + k * 7) + k) > 0.25 ? 0.25 : 0.85
    }
    return out
  }
  const shiftCutParams = (cutKind: number, params: readonly number[], shift: readonly number[]): number[] => {
    if (cutKind === CUT_SPHERE || cutKind === CUT_PLANE) {
      return [params[0] - shift[0], params[1] - shift[1], params[2] - shift[2], ...params.slice(3)]
    }
    if (cutKind === CUT_CAPSULE) {
      return [
        params[0] - shift[0], params[1] - shift[1], params[2] - shift[2],
        params[3] - shift[0], params[4] - shift[1], params[5] - shift[2],
        ...params.slice(6),
      ]
    }
    return [...params]
  }
  const cloneDeform = (src: DeformState | undefined, texOffset: readonly [number, number, number]): DeformState | undefined => {
    if (!src || src.impactCount === 0) return undefined
    const [tx, ty, tz] = texOffset
    const impactCount = src.impactCount
    const impacts = src.impacts.slice(0, Math.max(CRASH_IMPACT_FLOATS * 8, impactCount * CRASH_IMPACT_FLOATS))
    if (tx !== 0 || ty !== 0 || tz !== 0) {
      for (let i = 0; i < impactCount; i++) {
        const o = i * CRASH_IMPACT_FLOATS
        impacts[o] -= tx; impacts[o + 1] -= ty; impacts[o + 2] -= tz
      }
    }
    const wheelCount = src.wheelCount ?? 0
    let wheels: Float32Array | undefined
    if (src.wheels && wheelCount > 0) {
      wheels = src.wheels.slice(0, wheelCount * CRASH_WHEEL_FLOATS)
      if (tx !== 0 || ty !== 0 || tz !== 0) {
        for (let i = 0; i < wheelCount; i++) {
          const o = i * CRASH_WHEEL_FLOATS
          wheels[o] -= tx; wheels[o + 1] -= ty; wheels[o + 2] -= tz
        }
      }
    }
    return {
      revision: src.revision,
      front: src.front,
      health: src.health,
      hoodDamage: src.hoodDamage,
      glassCrack: new Float64Array(src.glassCrack),
      cornerDamage: new Float32Array(src.cornerDamage),
      scuff: src.scuff,
      cabin: new Float64Array([
        src.cabin[0] - tx, src.cabin[1] - ty, src.cabin[2] - tz,
        src.cabin[3] - tx, src.cabin[4] - ty, src.cabin[5] - tz,
      ]),
      impacts,
      impactCount,
      ...(wheels ? { wheels, wheelCount } : {}),
      fineSize: new Float64Array(src.fineSize),
      per: src.per,
    }
  }
  const makeHulkDeform = (
    parentDef: DeformState | undefined,
    texOffset: readonly [number, number, number],
    size: readonly [number, number, number],
    per: number,
    front: 0 | 1 | 2 | 3,
  ): DeformState => {
    const [rw, rh, rd] = size
    const baseDef = cloneDeform(parentDef, texOffset)
    const out: DeformState = baseDef
      ? {
          ...baseDef,
          revision: baseDef.revision + 1,
          health: 0,
          hoodDamage: 1,
          scuff: 1,
          glassCrack: new Float64Array([1, 1, 1, 1]),
          cornerDamage: new Float32Array([1, 1, 1, 1]),
          cabin: new Float64Array([0, 0, 0, 0, 0, 0]),
          fineSize: new Float64Array([rw, rh, rd]),
          per: per > 0 ? per : (baseDef.per > 0 ? baseDef.per : 4),
        }
      : {
          revision: 1,
          front,
          health: 0,
          hoodDamage: 1,
          glassCrack: new Float64Array([1, 1, 1, 1]),
          cornerDamage: new Float32Array([1, 1, 1, 1]),
          scuff: 1,
          cabin: new Float64Array([0, 0, 0, 0, 0, 0]),
          impacts: new Float32Array(CRASH_IMPACT_FLOATS * 8),
          impactCount: 0,
          fineSize: new Float64Array([rw, rh, rd]),
          per: per > 0 ? per : 4,
        }
    // Shallow roof/pillar blast buckling impacts so the greenhouse visibly buckles via crash_field.rs
    // while keeping the wreck's own silhouette (#584, #1147).
    pushCrashImpact(out, [rw * 0.56, rh * 0.94, rd * 0.36], [0.12, -0.96, 0.24], 38, 4000)
    pushCrashImpact(out, [rw * 0.28, rh * 0.90, rd * 0.68], [-0.14, -0.92, -0.34], 38, 4000)
    return out
  }
  const repairLook = (thing: Thing) => {
    ls.pendingDents.delete(thing)
    ls.pendingSelfClips.delete(thing.id)
    ls.carvedBodies.delete(thing.id)
    thing.appliedSnapImpacts = 0
    thing.unmatchedLiveImpacts = undefined
    thing.detachedPanels = 0
    thing.shatteredGlass = 0
    if (!ls.o.world) thing.durableDamage = undefined
    if (thing.state) {
      thing.state.needsRepair = false
      thing.state.wrecked = false
      thing.state.detachedWheels = 0
      thing.state.wear = 0
    }
    ls.dents.repairVehicle(dentId(thing, 0))
    const coarseBody = ls.o.piece(thing.id)
    if (coarseBody) {
      coarseBody.charred = 0
      coarseBody.cracks = undefined
      coarseBody.lampMask = undefined
      coarseBody.opening = undefined
    }
    const worn = ls.looks.get(thing)
    const primary = worn?.[0]
    const hadHeroState = Boolean(primary && (primary.heroPartMask !== undefined || (primary.heroPlanes?.length ?? 0) > 0))
    const hadShattered = Boolean(primary && primary.shatteredGlass !== 0)
    worn?.forEach((w, i) => {
      if (i > 0) ls.dents.repairVehicle(dentId(thing, i))
      w.piece.cracks = undefined
      w.piece.lampMask = undefined
      w.piece.opening = undefined
      w.heroPartMask = undefined
      w.heroPlanes = undefined
      w.strippedPanels = 0
      w.shatteredGlass = 0
      w.appliedCutKeys?.clear()
      if (w.piece.hero) {
        w.piece.hero.partMask = undefined
        w.piece.hero.planes.length = 0
      }
    })
    const orig = ls.origSkins.get(thing.id)
    if (orig && primary && (primary.kinds !== orig.kinds || hadShattered || primary.piece.texOffset || primary.piece.charred || hadHeroState)) {
      primary.low = [...orig.low]
      primary.shatteredGlass = 0
      if (orig.coarseHero) {
        primary.kinds = orig.kinds
        primary.coarseLive = undefined
        primary.glass = primary.pristine.glass
        primary.piece.texOffset = undefined
        primary.piece.detailSpan = undefined
        primary.piece.croppedDetail = false
        primary.piece.charred = 0
        primary.piece.lampMask = undefined
      } else {
        const surf = decodeOrigSurface(orig)
        try {
          remeshWorn(primary, orig.kinds, [...orig.size], surf, {
            texOffset: undefined,
            detailSpan: undefined,
            croppedDetail: false,
            charred: 0,
            lampMask: undefined,
          })
        } finally {
          if (orig.surfaceB64 && surf) releaseBuffer(surf.buffer)
        }
        primary.surface = undefined
      }
    }
    if (orig && primary && thing.hero) {
      const heroHeatDirty = Boolean(
        orig.hero && (
          orig.hero.root.heat.revision > 0
          || orig.hero.subs.some((s) => s.root.heat.revision > 0)
          || (orig.hero.lod1?.heat.revision ?? 0) > 0
        ),
      )
      if (orig.hero && !heroHeatDirty) {
        // Fast-path synchronous fork when orig.hero is already loaded and uncharred; avoids async re-fetch & GPU re-upload.
        if (!primary.piece.hero || hadHeroState || primary.piece.hero.live || primary.piece.hero.ejected || primary.piece.hero.hulk) {
          attachHero(primary.piece, orig, thing.id, false, [], undefined, undefined, false)
        }
        ls.heroStatus.set(thing, { status: 'ready' })
      } else {
        if (primary.piece.hero) { releaseWornHero(primary.piece.hero); primary.piece.hero = undefined }
        loadHero(thing, orig)
      }
    }
    ls.carvedBodies.delete(thing.id)
    if (thing === ls.riding) ls.syncRepairBtn()
  }
  /** F and the Repair button. Not in a race (#704): the race's repair is its reset (a wreck's or R's), partial. */
  const repairByHand = () => {
    if (!ls.riding || ls.race.keep) return
    const pt = powertrainOf(ls.riding)
    if ((ls.riding.controls ?? 'drive') === 'drive' && pt !== 'scooter') {
      ls.o.audio?.event('trunk', 0.72, pt)
    }
    repairCar(ls.riding)
  }
  /** What the core says of how near the driven car is to breaking (#704): its look's health falls to nothing over a
   * few contacts the chassis shrugs off, and the core's wear is what breaks it. A car the page struck while parked
   * has no such word, and its look's health stands in (crash-field.ts `engineLevel`). */
  const chassisOf = (thing: Thing) => (thing === ls.riding ? thing.state : undefined)
  const repairCar = (thing: Thing, wear?: number) => {
    if (!thing.alive) return
    const { feet, steer, upright } = thing.motor
    if (!ls.o.world && feet.length > 0 && !(steer === 0 && upright > 0)) {
      ls.o.send(wear === undefined ? { repair: thing.id } : { repair: thing.id, wear: { id: thing.id, wear } })
      ls.o.wake()
    } else {
      repairLook(thing)
    }
  }
  /**
   * Mounts a mesh vehicle (HMS1 `thing.hero` or HSK1 `thing.coarseMesh`) using ONLY its 10 cm coarse `Body.cells`
   * core (~26 KiB): zero 2.5 cm fine voxel decode, zero 1.25 cm cabin smoothing, zero `pieces.ts` voxel face buffers (#1141).
   */
  const wearHero = (thing: Thing) => {
    const config = thing.hero
    const coarseMesh = thing.coarseMesh
    const canClipCarved = Boolean(thing.durableDamage || ls.pendingSelfClips.has(thing.id))
    if ((!config && !coarseMesh) || !ls.o.look || !thing.alive || !ls.things.includes(thing) || ls.looks.has(thing) || (isCarved(thing) && !canClipCarved)) {
      if (!ls.looks.has(thing)) ls.pendingDents.delete(thing)
      return
    }
    const t0 = performance.now()
    const firstFine = thing.fine?.[0]
    const restBox = config?.restBox ?? coarseMesh ?? (firstFine
      ? { size: [...firstFine.size] as [number, number, number], per: firstFine.per, low: [...firstFine.low] as [number, number, number] }
      : { size: [thing.size[0] * 4, thing.size[1] * 4, thing.size[2] * 4] as [number, number, number], per: 4, low: [0, 0, 0] as [number, number, number] })
    const coarseKinds = Uint16Array.from(thing.cells)
    const coarseSize: [number, number, number] = [thing.size[0], thing.size[1], thing.size[2]]
    const piece = ls.o.look(ls.EMPTY_FINE_CELLS, restBox.size, { smooth: false, meshOnly: true })
    piece.born.com = [0, 0, 0]
    piece.cell = 0
    piece.meshDrawn = true
    if ((thing.controls ?? 'drive') === 'drive') {
      piece.lamps = [0, 0, 0, thing.motor.front + 1]
      piece.parked = thing === ls.riding ? false : (thing.parked ?? true)
      piece.strobes = thing === ls.riding ? (Boolean(config?.liveryOn) && ls.policeHornSiren.sirenOn) : (thing.strobes ?? false)
    }
    const wheels = config?.wheels ?? thing.ownWheels
    if (wheels && thing.motor.feet.length === wheels.feet.length) {
      thing.wheelProfile = wheels
    }
    const primaryOrig: OrigSkin = {
      coarseHero: true,
      kinds: coarseKinds,
      size: [restBox.size[0], restBox.size[1], restBox.size[2]],
      low: [restBox.low[0], restBox.low[1], restBox.low[2]],
      per: restBox.per,
      carveWheels: false,
      motor: thing.motor,
      wheelProfile: thing.wheelProfile,
      thingLow: [thing.low[0], thing.low[1], thing.low[2]],
      coarseSize,
      front: (thing.motor.front & 3) as VehicleFront,
    }
    ls.origSkins.set(thing.id, primaryOrig)
    // Scale coarse glass coordinates into rest units so impact cracks center accurately on windows.
    const rawGlass = glassOf(coarseKinds, coarseSize)
    const restGlass = new Int16Array(rawGlass.length)
    for (let g = 0; g < rawGlass.length; g += 3) {
      restGlass[g] = Math.round((rawGlass[g] - restBox.low[0]) * restBox.per)
      restGlass[g + 1] = Math.round((rawGlass[g + 1] - restBox.low[1]) * restBox.per)
      restGlass[g + 2] = Math.round((rawGlass[g + 2] - restBox.low[2]) * restBox.per)
    }
    ls.looks.set(thing, [{
      piece,
      kinds: coarseKinds,
      size: [restBox.size[0], restBox.size[1], restBox.size[2]],
      low: [restBox.low[0], restBox.low[1], restBox.low[2]],
      per: restBox.per,
      glass: restGlass,
      shatteredGlass: 0,
      coarseHero: true,
      coarseHusk: !config,
      pristine: { kinds: coarseKinds, size: coarseSize, glass: restGlass },
    }])
    const worn = ls.looks.get(thing)!
    const queuedClips = ls.pendingSelfClips.get(thing.id)
    if (queuedClips?.length) {
      ls.pendingSelfClips.delete(thing.id)
      if (worn[0]) for (const clip of queuedClips) applySelfSkinClip(thing, primaryOrig, worn[0], clip)
    }
    if (thing.cells.length) {
      thing.cabin = fitCabin(thing.size, thing.motor.front, thing.seats, thing.eye ?? ls.eyeOf(thing), [{ kinds: thing.cells, size: thing.size, per: 1, low: [0, 0, 0] }])
    }
    const queued = ls.pendingDents.get(thing)
    ls.pendingDents.delete(thing)
    const windows = queued ? ls.replayDents(thing, queued) : 0
    if (thing.durableDamage) reconcileDamage(thing, thing.durableDamage)
    if (config) loadHero(thing, primaryOrig)
    ls.arrivalsWorn.push({ kit: true, late: false, ms: +(performance.now() - t0).toFixed(2), at: t0, scans: 0, cells: coarseKinds.length, faces: 0, glass: restGlass.length / 3, dents: queued?.length ?? 0, windows })
    if (ls.arrivalsWorn.length > 256) ls.arrivalsWorn.shift()
    thing.fine = undefined
    thing.finePending = undefined
  }
  /** Canonical signature of a durable geometric cut (cutKind 1/2/3) so wake/reconcile deduplicates by identity (#1151). */
  const cutSignature = (kind: number, params: readonly number[]) =>
    `${kind}:${params.slice(0, 8).map((v) => Math.round(v * 10)).join(',')}`
  /** Applies one `childId === parentId` `SKIN_CLIP` record onto a worn vehicle's primary fine/coarse-hero skin and hero state (#584, #1141, #1151). */
  const applySelfSkinClip = (thing: Thing, orig: OrigSkin, w: Worn, clip: SkinClip) => {
    const shift = fineShiftOf(orig, clip.parentId)
    const plane = clipHeroPlane(clip, shift, orig.per)
    if (orig.coarseHero) {
      if (clip.cutKind === 5 && clip.params[1] >= 0.5) {
        const panelIdx = Math.round(clip.params[0])
        const pMask = panelPartMask(panelIdx)
        if (pMask) {
          w.heroPartMask = ((w.heroPartMask ?? HERO_ALL_PARTS) & ~pMask) >>> 0
          if (w.piece.hero) w.piece.hero.partMask = w.heroPartMask
        }
        if (panelIdx >= 0 && panelIdx < 6) {
          w.strippedPanels = (w.strippedPanels ?? 0) | (1 << panelIdx)
          thing.detachedPanels = ((thing.detachedPanels ?? 0) | (1 << panelIdx)) & 0x3f
        }
      } else if (clip.cutKind <= 3) {
        if (clip.cutKind >= 1) {
          const sig = cutSignature(clip.cutKind, clip.params)
          if (w.appliedCutKeys?.has(sig)) return
          ;(w.appliedCutKeys ??= new Set()).add(sig)
        }
        const prevGrid: CoarseOccupancyGrid = w.coarseLive ?? { kinds: w.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] }
        const remapped = remapCoarseClip(clip, shift, prevGrid)
        w.kinds = remapped.kinds
        w.coarseLive = { kinds: remapped.kinds, size: remapped.size, origin: remapped.origin }
        w.coarseLiveRev = (w.coarseLiveRev ?? 0) + 1
        if (plane) {
          w.heroPlanes ??= []
          w.heroPlanes.push(plane)
          if (w.piece.hero && w.piece.hero.planes !== w.heroPlanes) w.piece.hero.planes.push(plane)
        }
        updateHeroOccupancy(w.piece, remapped.kinds, remapped.size, undefined, undefined, 1 / orig.per, remapped.origin)
      }
      return
    }
    if (clip.cutKind === 5 && clip.params[1] >= 0.5) {
      const panelIdx = Math.round(clip.params[0])
      const pMask = panelPartMask(panelIdx)
      if (pMask) {
        w.heroPartMask = ((w.heroPartMask ?? HERO_ALL_PARTS) & ~pMask) >>> 0
        if (w.piece.hero) w.piece.hero.partMask = w.heroPartMask
      }
      if (panelIdx >= 0 && panelIdx < 6) {
        thing.detachedPanels = ((thing.detachedPanels ?? 0) | (1 << panelIdx)) & 0x3f
      }
      if (panelIdx >= 0 && panelIdx < 6 && ((w.strippedPanels ?? 0) & (1 << panelIdx)) === 0) {
        w.strippedPanels = (w.strippedPanels ?? 0) | (1 << panelIdx)
        const rawBox = panelCoarseBox(orig.coarseSize, orig.front, panelIdx)
        const shiftedBox: [number, number, number, number, number, number] = [
          rawBox[0] - shift[0], rawBox[1] - shift[1], rawBox[2] - shift[2],
          rawBox[3] - shift[0], rawBox[4] - shift[1], rawBox[5] - shift[2],
        ]
        const panelOutside = w.kinds.length === orig.kinds.length ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
        const res = stripPanelFromSkin(w.kinds, w.size, w.per, ensureWornSurface(thing.id, w), shiftedBox, 2, panelOutside)
        if (res.removedCount > 0) remeshWorn(w, res.kinds, w.size, res.surface)
      }
    } else if (clip.cutKind <= 3) {
      // Only geometric cuts (1=sphere, 2=plane, 3=capsule) are persisted in `controls.damage.cuts`;
      // mask-only bullet chips (`cutKind === 0`) clip the live fine skin without recording a durable cut signature.
      if (clip.cutKind >= 1) {
        const sig = cutSignature(clip.cutKind, clip.params)
        if (w.appliedCutKeys?.has(sig)) return
        ;(w.appliedCutKeys ??= new Set()).add(sig)
      }
      const maskOffset: [number, number, number] = [clip.off[0] - shift[0], clip.off[1] - shift[1], clip.off[2] - shift[2]]
      const res = clipFineSkin({
        kinds: w.kinds,
        size: w.size,
        per: w.per,
        surface: ensureWornSurface(thing.id, w),
        maskBits: clip.mask,
        maskOffset,
        maskSize: clip.size,
        cutKind: clip.cutKind,
        cutParams: shiftCutParams(clip.cutKind, clip.params, shift),
        crop: false,
      })
      if (res.removedCount > 0) {
        if (plane) {
          w.heroPlanes ??= []
          w.heroPlanes.push(plane)
          if (w.piece.hero && w.piece.hero.planes !== w.heroPlanes) w.piece.hero.planes.push(plane)
        }
        remeshWorn(w, res.kinds, res.size, res.surface)
      }
    }
  }

  /** Replays one impact stored in original uncropped vehicle coarse cells (`localBox`), independent of current pose (#1151). */
  const applyLocalImpact = (
    thing: Thing,
    localBox: readonly [number, number, number],
    localNormal: readonly [number, number, number] | undefined,
    speed: number,
    push: number,
    broke?: Broke[],
  ) => {
    const worn = ls.looks.get(thing), body = ls.o.piece(thing.id)
    if (!worn) {
      if (isSculptedThing(thing)) {
        const rest = sculptedCrashRestBox(thing.size, thing.coarseMesh, thing.husk?.id ?? thing.modelId)
        const cell = 1 / rest.per
        const local: [number, number, number] = [localBox[0] - rest.low[0], localBox[1] - rest.low[1], localBox[2] - rest.low[2]]
        let normal: [number, number, number]
        if (localNormal && Math.hypot(localNormal[0], localNormal[1], localNormal[2]) > 1e-6) {
          normal = [localNormal[0], localNormal[1], localNormal[2]]
        } else {
          const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - rest.size[a] / 2) / (rest.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
          if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
          normal = [out[0], out[1], out[2]]
        }
        const eye = ls.eyeOf(thing), lo = [eye[0] - HEAD_ROOM, eye[1] - SITTING_EYE / 2, eye[2] - HEAD_ROOM], hi = [eye[0] + HEAD_ROOM, eye[1] + HEAD_ROOM, eye[2] + HEAD_ROOM]
        for (const seat of thing.seats ?? []) for (let a = 0; a < 3; a++) {
          lo[a] = Math.min(lo[a], seat[a] - (a === 1 ? 0 : HEAD_ROOM))
          hi[a] = Math.max(hi[a], seat[a] + (a === 1 ? SITTING_EYE + HEAD_ROOM : HEAD_ROOM))
        }
        const cabin = { min: lo.map((v, a) => (v - rest.low[a]) * rest.per) as [number, number, number], max: hi.map((v, a) => (v - rest.low[a]) * rest.per) as [number, number, number] }
        const state = ls.dents.recordImpact(
          dentId(thing, 0),
          { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell, born: { com: [0, 0, 0], size: rest.size }, front: thing.motor.front as 0 | 1 | 2 | 3 },
          local,
          normal,
          speed,
          push,
          cabin,
          ls.crashWheels(thing, rest.low, rest.per),
        )
        if (state) {
          if (body) body.deform = state
          thing.shatteredGlass = shatteredGlassMaskFromCracks(state.glassCrack, thing.shatteredGlass ?? 0)
        }
        return
      }
      if (body) {
        const b = body.born
        const localHit: [number, number, number] = [
          localBox[0] - (b.low[0] - thing.low[0]),
          localBox[1] - (b.low[1] - thing.low[1]),
          localBox[2] - (b.low[2] - thing.low[2]),
        ]
        const out = localNormal
          ? [localNormal[0], localNormal[1], localNormal[2]] as [number, number, number]
          : localHit.map((v, a) => { const d = Math.max(-1, Math.min(1, (v - b.size[a] / 2) / Math.max(b.size[a] / 2, 1e-3))); return d * d * d * (a === 1 ? 0.5 : 1) }) as [number, number, number]
        if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
        const state = ls.dents.recordImpact(
          dentId(thing, 0),
          { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: b.size }, front: thing.motor.front as 0 | 1 | 2 | 3 },
          localHit,
          out,
          speed,
          push,
        )
        if (state) body.deform = state
      }
      return
    }
    const eye = ls.eyeOf(thing), lo = [eye[0] - HEAD_ROOM, eye[1] - SITTING_EYE / 2, eye[2] - HEAD_ROOM], hi = [eye[0] + HEAD_ROOM, eye[1] + HEAD_ROOM, eye[2] + HEAD_ROOM]
    for (const seat of thing.seats ?? []) for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], seat[a] - (a === 1 ? 0 : HEAD_ROOM))
      hi[a] = Math.max(hi[a], seat[a] + (a === 1 ? SITTING_EYE + HEAD_ROOM : HEAD_ROOM))
    }
    const poseAt = body?.pos ?? [0, 0, 0]
    const poseRot = body?.rot ?? [0, 0, 0, 1]
    worn.forEach((w, i) => {
      if (i > 0 && w.per > 4) return
      const cell = 1 / w.per
      const local: [number, number, number] = [localBox[0] - w.low[0], localBox[1] - w.low[1], localBox[2] - w.low[2]]
      let normal: [number, number, number]
      if (localNormal && Math.hypot(localNormal[0], localNormal[1], localNormal[2]) > 1e-6) {
        normal = [localNormal[0], localNormal[1], localNormal[2]]
      } else {
        const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - w.size[a] / 2) / (w.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
        if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
        normal = [out[0], out[1], out[2]]
      }
      const cabin = { min: lo.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number], max: hi.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number] }
      const prev = ls.dents.get(dentId(thing, i))?.glassCrack
      const was0 = prev ? prev[0] : 0, was1 = prev ? prev[1] : 0, was2 = prev ? prev[2] : 0, was3 = prev ? prev[3] : 0
      const state = ls.dents.recordImpact(
        dentId(thing, i),
        { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell, born: { com: [0, 0, 0], size: w.size }, front: thing.motor.front as 0 | 1 | 2 | 3 },
        local,
        normal,
        speed,
        push,
        cabin,
        ls.crashWheels(thing, w.low, w.per),
      )
      if (!state) return
      w.piece.deform = state
      const prevs = [was0, was1, was2, was3]
      if (w.glass.length) {
        let nearIdx = -1
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] <= prevs[z]) continue
          if (nearIdx < 0) {
            let best = Infinity
            const x = local[0] / cell, y = local[1] / cell, zz = local[2] / cell
            for (let g = 0; g < w.glass.length; g += 3) {
              const far = (w.glass[g] - x) ** 2 + (w.glass[g + 1] - y) ** 2 + (w.glass[g + 2] - zz) ** 2
              if (far < best) { best = far; nearIdx = g }
            }
          }
          w.piece.cracks ??= [null, null, null, null]
          w.piece.cracks[z] = [w.glass[nearIdx] + 0.5, w.glass[nearIdx + 1] + 0.5, w.glass[nearIdx + 2] + 0.5]
        }
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] < SCULPTED_GLASS_SHATTER_THRESHOLD || (w.shatteredGlass & (1 << z)) !== 0 || !w.glass.length) continue
          w.shatteredGlass |= 1 << z
          if (i === 0) thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | (1 << z)) & 0x0f
          const struckWin: Broke = { w, z: z as WindowZone, at: [poseAt[0], poseAt[1], poseAt[2]], rot: [poseRot[0], poseRot[1], poseRot[2], poseRot[3]], speed }
          if (broke) broke.push(struckWin)
          else ls.breakWindow(thing, struckWin)
        }
      } else if (i === 0 && isSculptedThing(thing)) {
        const nextShattered = shatteredGlassMaskFromCracks(state.glassCrack, w.shatteredGlass)
        w.shatteredGlass = nextShattered
        thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | nextShattered) & 0x0f
      }
    })
  }

  /**
   * Reconciles a living vehicle's visual + hero + structural state against an authoritative durable
   * `VehicleDamageSnapshot` from `world.mjs` (#1151). Idempotent across live fast clients, slow clients that
   * dropped transient `STATE`/`STRUCK` frames, late-joining clients, sleep/wake, and full server restarts.
   */
  const reconcileDamage = (thing: Thing, snap: VehicleDamageSnapshot) => {
    thing.durableDamage = snap
    if ((thing.appliedDamageRev ?? 0) >= snap.rev) return
    const worn = ls.looks.get(thing)
    // Wait until async look loading (`fetchKinds` / `finePending`) completes so impacts/clips land on the fine/hero skin.
    if (!worn && (thing.kept?.length || thing.hero || thing.finePending)) return

    const isClean = snap.impacts.length === 0
      && (snap.partMask >>> 0) === (HERO_ALL_PARTS >>> 0)
      && snap.planes.length === 0
      && !(snap.cuts?.length)
      && snap.charred <= 0
      && snap.glassCrack.every((g) => g <= 0)
      && !(snap.detached_panels)
      && !(snap.detached_wheels)
      && !snap.wrecked
    if (isClean) {
      if ((thing.appliedDamageRev ?? 0) > 0 || (ls.dents.get(dentId(thing, 0))?.impactCount ?? 0) > 0 || thing.detachedPanels || thing.shatteredGlass) repairLook(thing)
      thing.durableDamage = snap
      thing.appliedSnapImpacts = 0
      thing.unmatchedLiveImpacts = undefined
      thing.appliedDamageRev = snap.rev
      return
    }

    // 1. Reconcile `snap.impacts` by spatial/speed identity against unmatched live strikes:
    //    - Fast clients consume matching live strikes with zero duplicate application and preserve >48 live dents.
    //    - Partial-STATE-loss clients (e.g. missed strike A, received strike B) apply A and skip B.
    //    - Slow/late/restarted clients apply all missing impacts deterministically.
    const primaryWorn = worn?.[0]
    const broke: Broke[] = []
    const unmatched = thing.unmatchedLiveImpacts
    const startIdx = thing.appliedSnapImpacts ?? 0
    for (let idx = startIdx; idx < snap.impacts.length; idx++) {
      const imp = snap.impacts[idx]
      let matched = -1
      if (unmatched?.length) {
        const spdTol = Math.max(2.5, imp.speed * 0.05)
        for (let u = 0; u < unmatched.length; u++) {
          const cand = unmatched[u]
          if (Math.abs(cand.speed - imp.speed) <= spdTol
            && Math.hypot(cand.at[0] - imp.at[0], cand.at[1] - imp.at[1], cand.at[2] - imp.at[2]) <= 2.0) {
            matched = u
            break
          }
        }
      }
      if (matched >= 0) {
        unmatched!.splice(matched, 1)
      } else {
        applyLocalImpact(thing, imp.at, imp.normal, imp.speed, imp.push, broke)
      }
    }
    thing.appliedSnapImpacts = Math.max(startIdx, snap.impacts.length)
    // Enforce durable `glassCrack` floor (e.g. if impacts hit MAX_DURABLE_IMPACTS or glass was cracked directly).
    if (snap.glassCrack.some((g) => g > 0)) {
      const target = primaryWorn?.piece ?? ls.o.piece(thing.id)
      const state = ls.dents.get(dentId(thing, 0))
      if (state) {
        let bumped = false
        for (let z = 0; z < 4; z++) {
          if (snap.glassCrack[z] > state.glassCrack[z]) {
            state.glassCrack[z] = snap.glassCrack[z]
            bumped = true
          }
          if (primaryWorn && state.glassCrack[z] >= SCULPTED_GLASS_SHATTER_THRESHOLD && (primaryWorn.shatteredGlass & (1 << z)) === 0 && primaryWorn.glass.length) {
            primaryWorn.shatteredGlass |= 1 << z
            thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | (1 << z)) & 0x0f
            const p = target?.pos ?? [0, 0, 0]
            const r = target?.rot ?? [0, 0, 0, 1]
            broke.push({ w: primaryWorn, z: z as WindowZone, at: [p[0], p[1], p[2]], rot: [r[0], r[1], r[2], r[3]], speed: 60 })
          }
        }
        if (bumped) state.revision++
        if (target) target.deform = state
      }
      const snapShattered = shatteredGlassMaskFromCracks(snap.glassCrack, thing.shatteredGlass ?? 0)
      if (snapShattered !== (thing.shatteredGlass ?? 0)) thing.shatteredGlass = snapShattered
      if (primaryWorn && !primaryWorn.glass.length && isSculptedThing(thing)) {
        primaryWorn.shatteredGlass = (primaryWorn.shatteredGlass | snapShattered) & 0x0f
      }
    }
    if (broke.length) {
      const gathered = new Map<Worn, { kinds: Uint16Array; mask: Uint8Array; taken: { dirty: { low: [number, number, number]; size: [number, number, number] } }[] }>()
      for (const b of broke) {
        if (b.w.coarseHero) {
          ls.breakWindow(thing, b)
          continue
        }
        const found = ls.panesNow(thing, b.w)
        if (!found || found.front !== ((thing.motor.front & 3) as VehicleFront) || !found.size.every((n, a) => n === b.w.size[a])) continue
        let g = gathered.get(b.w)
        if (!g) gathered.set(b.w, (g = { kinds: b.w.kinds.slice(), mask: new Uint8Array(b.w.kinds.length), taken: [] }))
        const { dirty } = takeWindowGlass(g.kinds, b.w.size, found, b.z, g.mask, b.z + 1)
        if (!dirty) continue
        if (b.w.piece.cracks) b.w.piece.cracks[b.z] = null
        b.w.kinds = g.kinds
        b.w.glass = filterGlassCoords(b.w.glass, g.kinds, b.w.size)
        g.taken.push({ dirty })
      }
      for (const [w, g] of gathered) {
        let surface = ensureWornSurface(thing.id, w)
        if (surface) {
          const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
          for (const { dirty } of g.taken) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], dirty.low[a]); hi[a] = Math.max(hi[a], dirty.low[a] + dirty.size[a]) }
          surface = filterCarvedSurface(surface, w.size, g.mask, { low: [lo[0], lo[1], lo[2]], size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] })
        }
        ls.glassCache.set(g.kinds, w.glass)
        remeshWorn(w, g.kinds, w.size, surface)
        releaseBuffer(g.mask.buffer)
      }
    }

    // 2. Sync `partMask` (breakaway panels), structural `cuts`, `planes`, and `charred` on the primary fine/hero skin.
    if (snap.detached_panels) {
      thing.detachedPanels = ((thing.detachedPanels ?? 0) | snap.detached_panels) & 0x3f
    }
    const orig = ls.origSkins.get(thing.id)
    if (primaryWorn && orig) {
      const shift = fineShiftOf(orig, thing.id)
      const nextMask = snap.partMask >>> 0
      if (nextMask !== (HERO_ALL_PARTS >>> 0) || primaryWorn.heroPartMask !== undefined) {
        primaryWorn.heroPartMask = nextMask
        if (primaryWorn.piece.hero) primaryWorn.piece.hero.partMask = nextMask
      }
      if (!orig.coarseHero) for (let panelIdx = 0; panelIdx < 6; panelIdx++) {
        const pBit = panelPartMask(panelIdx)
        if (pBit && (nextMask & pBit) === 0 && ((primaryWorn.strippedPanels ?? 0) & (1 << panelIdx)) === 0) {
          primaryWorn.strippedPanels = (primaryWorn.strippedPanels ?? 0) | (1 << panelIdx)
          const rawBox = panelCoarseBox(orig.coarseSize, orig.front, panelIdx)
          const shiftedBox: [number, number, number, number, number, number] = [
            rawBox[0] - shift[0], rawBox[1] - shift[1], rawBox[2] - shift[2],
            rawBox[3] - shift[0], rawBox[4] - shift[1], rawBox[5] - shift[2],
          ]
          const panelOutside = primaryWorn.kinds.length === orig.kinds.length ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
          const res = stripPanelFromSkin(primaryWorn.kinds, primaryWorn.size, primaryWorn.per, ensureWornSurface(thing.id, primaryWorn), shiftedBox, 2, panelOutside)
          if (res.removedCount > 0) remeshWorn(primaryWorn, res.kinds, primaryWorn.size, res.surface)
        }
      }
      // Replay any durable structural cuts not already applied via live/queued SKIN_CLIP (deduplicated by cut signature).
      const cuts = snap.cuts ?? []
      if (cuts.length) {
        const appliedKeys = (primaryWorn.appliedCutKeys ??= new Set())
        const [csx, csy, csz] = orig.coarseSize
        let fullMask: Uint32Array | null = null
        const maskOffset: [number, number, number] = [-shift[0], -shift[1], -shift[2]]
        for (const c of cuts) {
          const sig = cutSignature(c.kind, c.params)
          if (appliedKeys.has(sig)) continue
          appliedKeys.add(sig)
          let maskBits: Uint32Array
          if (c.kind === 2 && snap.planes.length) {
            // For a cleave without a live SKIN_CLIP mask, derive the surviving-island half-space mask from `snap.planes`
            // so both the kerf AND the detached side are removed instead of retaining both islands (#1151).
            const [cx, cy, cz, cnx, cny, cnz] = c.params
            const clen = Math.hypot(cnx, cny, cnz)
            const half = Math.max(0, c.params[6] ?? 0)
            const matchPlane = clen > 1e-8 ? snap.planes.find(([pnx, pny, pnz, pd]) => {
              const dot = Math.abs((pnx * cnx + pny * cny + pnz * cnz) / clen)
              if (dot < 0.98) return false
              const dist = pnx * cx + pny * cy + pnz * cz + pd
              return Math.abs(Math.abs(dist) - half) < 0.35
            }) : undefined
            if (matchPlane) {
              const [pnx, pny, pnz, pd] = matchPlane
              maskBits = new Uint32Array(Math.ceil((csx * csy * csz) / 32))
              for (let my = 0; my < csy; my++) for (let mz = 0; mz < csz; mz++) for (let mx = 0; mx < csx; mx++) {
                if ((mx + 0.5) * pnx + (my + 0.5) * pny + (mz + 0.5) * pnz + pd >= -1e-3) {
                  const bit = (my * csz + mz) * csx + mx
                  maskBits[bit >>> 5] |= 1 << (bit & 31)
                }
              }
            } else {
              fullMask ??= new Uint32Array(Math.ceil((csx * csy * csz) / 32)).fill(0xffffffff)
              maskBits = fullMask
            }
          } else {
            fullMask ??= new Uint32Array(Math.ceil((csx * csy * csz) / 32)).fill(0xffffffff)
            maskBits = fullMask
          }
          if (orig.coarseHero) {
            const curKinds = primaryWorn.coarseLive?.kinds ?? primaryWorn.kinds
            const curSize = primaryWorn.coarseLive?.size ?? orig.coarseSize
            const curOrigin: [number, number, number] = primaryWorn.coarseLive?.origin ?? [-shift[0], -shift[1], -shift[2]]
            const coarseShift: [number, number, number] = [curOrigin[0] + shift[0], curOrigin[1] + shift[1], curOrigin[2] + shift[2]]
            const res = clipFineSkin({
              kinds: curKinds,
              size: curSize,
              per: 1,
              maskBits,
              maskOffset: [-coarseShift[0], -coarseShift[1], -coarseShift[2]],
              maskSize: orig.coarseSize,
              cutKind: c.kind,
              cutParams: shiftCutParams(c.kind, c.params, coarseShift),
              crop: false,
            })
            if (res.removedCount > 0) {
              primaryWorn.kinds = res.kinds
              primaryWorn.coarseLive = { kinds: res.kinds, size: [...curSize], origin: curOrigin }
              updateHeroOccupancy(primaryWorn.piece, res.kinds, curSize, undefined, undefined, 1 / orig.per, curOrigin)
            }
          } else {
            const res = clipFineSkin({
              kinds: primaryWorn.kinds,
              size: primaryWorn.size,
              per: primaryWorn.per,
              surface: ensureWornSurface(thing.id, primaryWorn),
              maskBits,
              maskOffset,
              maskSize: orig.coarseSize,
              cutKind: c.kind,
              cutParams: shiftCutParams(c.kind, c.params, shift),
              crop: false,
            })
            if (res.removedCount > 0) remeshWorn(primaryWorn, res.kinds, res.size, res.surface)
          }
        }
      }
      // Sync HMS1 cleave planes from durable coarse planes without duplicating planes already applied by SKIN_CLIP.
      if (snap.planes.length) {
        const desired = snap.planes.map((p) => coarsePlaneToHeroPlane(p, shift, orig.per))
        const existing = (primaryWorn.heroPlanes ??= [])
        for (const dp of desired) {
          const dup = existing.some((ep) => Math.hypot(ep[0] - dp[0], ep[1] - dp[1], ep[2] - dp[2]) < 1e-2 && Math.abs(ep[3] - dp[3]) < 0.25)
          if (!dup) {
            existing.push(dp)
            if (primaryWorn.piece.hero && primaryWorn.piece.hero.planes !== existing) primaryWorn.piece.hero.planes.push(dp)
          }
        }
      }
    }

    // 3. Apply durable `charred` intensity across worn parts (or coarse body).
    if (snap.charred > 0) {
      if (worn) {
        for (const w of worn) {
          w.piece.charred = Math.max(w.piece.charred ?? 0, snap.charred)
          if (snap.charred > 0.5 && w.piece.hero && w.piece.hero.skin.heat.revision === 0) {
            w.piece.hero.skin.heat.seedBlast(thing.motor.front)
            for (const s of w.piece.hero.subs ?? []) s.skin.heat.seedBlast(thing.motor.front)
            w.piece.hero.lod1?.heat.seedBlast(thing.motor.front)
          }
        }
      } else {
        const body = ls.o.piece(thing.id)
        if (body) body.charred = Math.max(body.charred ?? 0, snap.charred)
      }
    }

    // 4. Mirror detached wheel / wear / wrecked state when LIVE hasn't arrived yet (e.g. sleeping car on late join).
    if (!thing.state && (snap.detached_wheels || snap.wear || snap.wrecked)) {
      thing.state = {
        id: thing.id,
        speed: 0,
        feet: Math.max(0, thing.motor.feet.length - popcount8(snap.detached_wheels ?? 0)),
        touches: 0,
        go: 0,
        turn: 0,
        rise: 0,
        aloft: false,
        boosting: false,
        launching: false,
        needsRepair: Boolean(snap.detached_wheels || snap.detached_panels || snap.hull_crush?.some((v) => v > 0)),
        wrecked: Boolean(snap.wrecked),
        boost: 1,
        burnout: 0,
        detachedWheels: (snap.detached_wheels ?? 0) & 15,
        wear: snap.wear ?? 0,
        frame: [0, 0, 0, 1],
      }
    }
    thing.appliedDamageRev = snap.rev
    if (thing === ls.riding) ls.syncRepairBtn()
  }
  const popcount8 = (b: number) => { let n = 0; for (let i = 0; i < 8; i++) if (b & (1 << i)) n++; return n }

  return {
    strippedTyres, filledOf, facesOf, glassOf, dentId,
    rootId, subRootId, subPieceId, lod1RootId, lod1PieceId, isCarved,
    fineShiftOf, pruneEmptySurfaceCorners, decodeOrigSurface, ensureWornSurface,
    releaseHero, attachHero, loadHero, maybePruneOrigSkin, remeshPiece,
    remeshWorn, computeLampMask, shiftCutParams, cloneDeform, makeHulkDeform,
    repairLook, repairByHand, chassisOf, repairCar, wearHero, cutSignature,
    applySelfSkinClip, applyLocalImpact, reconcileDamage, popcount8,
  }
}
