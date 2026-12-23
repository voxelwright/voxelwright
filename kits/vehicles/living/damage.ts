// Vehicle fine-look wear/unwear, window pane slicing, window shatter, and crash denting.
import { PANE } from '../../../engine/rules/shots.mjs'
import type { PanelCrumbHeat } from "../../../engine/page/crumbs.ts"
import { isWornLook } from "../../../engine/page/hero-limits.mjs"
import { releaseWornHero, updateHeroOccupancy } from "../../../engine/page/hero-vehicle.ts"
import { damageOf } from "../../../engine/page/vehicle-damage.ts"
import { SCULPTED_GLASS_SHATTER_THRESHOLD } from "../../../engine/page/vehicle-damage-map.ts"
import {
  applyVehicleBulletGlassHit,
  emitGlassShatterShards,
  evaluateVehicleGlassDamage,
  rayHitVehicleGlass,
  restoreVehicleBulletGlass,
} from "../../../engine/page/vehicle-damage-glass.ts"
import { computeOccupantSurvivalEnvelope } from "../../../engine/page/vehicle-damage-understructure.ts"
import { getSculptedCarManifest } from "../../../engine/page/sculpted-car-manifest.ts"
import { huskStreet } from "../../../engine/page/husk-car.ts"
import { DEVICE } from "../../../engine/page/bay.ts"
import { CRASH_IMPACT_FLOATS, CRASH_WHEEL_FLOATS, ENGINE_FIRE, engineLevel, type CrashWheel } from "../../../engine/page/crash-field.ts"
import type { Piece } from "../../../engine/page/pieces.ts"
import type { Placed, Struck } from "../../../engine/page/told.ts"
import { decodeSurface } from "../../../engine/page/fine.ts"
import { clearVehicleSteer } from "../../../engine/page/wheels.ts"
import { carveWheelWells, filterCarvedSurface, rollsOnCarWheels } from "../../../engine/page/wheel-carve.ts"
import {
  clusterCentroids, glassPaneSteps, stripWindowGlass, takeWindowGlass,
  type GlassPanes, type VehicleFront, type WindowZone,
} from "../../../engine/page/skin-clip.ts"
import { lookWork } from "../../../engine/page/look-kit.ts"
import { releaseBuffer } from "../../../engine/page/wasm.ts"
import {
  DENTS_FROM, FINE_PARTS, HEAD_ROOM, PANE_BUDGET_MS, SITTING_EYE,
  cachedOutsideAir, exteriorAirCache, filterGlassCoords, lookOver, turned,
  type Thing,
} from "../../../engine/page/living/types.ts"
import { clearEye, fitCabin } from "../../../engine/page/living/cabin.ts"
import { isSculptedThing, recordSculptedNoLooksImpact, type Broke, type LivingShared, type OrigSkin, type WearPart, type Worn } from "./state.ts"

export function createLivingDamage(ls: LivingShared) {
  const canClipCarved = (thing: Thing) => Boolean(thing.durableDamage || ls.pendingSelfClips.has(thing.id))
  const wear = (thing: Thing, parts: WearPart[], late = false) => {
    if (thing.hero) { ls.wearHero(thing); return }
    if (!ls.o.look || !thing.alive || !ls.things.includes(thing) || ls.looks.has(thing) || (ls.isCarved(thing) && !canClipCarved(thing)) || !parts.length) { if (!ls.looks.has(thing)) ls.pendingDents.delete(thing); return }
    const t0 = performance.now(), work0 = lookWork.faces + lookWork.glass + lookWork.air + lookWork.panes
    const wornParts = parts
    // Within what a look may be, counted before any of it is made into faces: its parts' boxes, and their exposed faces
    // (counted with its kit, off the page's thread, where it came with one: look-kit.ts, #958).
    let faces = 0
    for (const f of wornParts) if (f.kit) ls.facesCache.set(f.kinds, f.kit.faces)
    for (const f of wornParts) if (isWornLook(f)) faces += ls.facesOf(f.kinds, f.size)
    const over = lookOver(wornParts, faces)
    if (over) { console.warn(`a look of ${wornParts.length} parts is more than a look may be (${over}): the thing is drawn as its own cells`); return }
    const carveWheels = rollsOnCarWheels(thing.motor, thing.controls)
    let primaryOrig: OrigSkin | undefined
    let insideOrig: OrigSkin['inside'] | undefined
    let fromKit = 0
    ls.looks.set(thing, wornParts.map((f, i) => {
      // High-resolution interior cabin parts (i > 0 && per > 4, the kept cars' 1.25 cm seats and dash) need no wheel-well
      // carving; they are drawn smooth as the outside is (sf/cabin.mjs makes them solids for it, #257), but not pictured.
      const interior = i > 0 && f.per > 4
      const carving = carveWheels && !interior
      const preCarved = carving && f.wheelProfile !== undefined
      const decodedRawSurface = !preCarved && typeof f.surface === 'string'
      // A car of a model and paint already worn: its carve is kept (wheel-carve.ts) and so is its carved surface.
      const kept = carving && !preCarved && f.surface ? ls.carvedSurfaces.get(f.kinds)?.get(f.surface) : undefined
      const rawSurface = preCarved
        ? (typeof f.surface === 'string' ? undefined : f.surface as Uint32Array | undefined)
        : kept !== undefined ? (decodedRawSurface ? undefined : f.surface as Uint32Array)
        : f.surface ? (decodedRawSurface ? decodeSurface(f.surface as string) : f.surface as Uint32Array) : undefined
      // A mesh car's looks carry tyres for the street and the garage (sf/bake-mesh.mjs `fillTyres`, #584); awake, its
      // wheels are drawn by the wheel pass in the same cylinders, so its look is carved from a copy without them.
      const heroFeet = thing.hero?.wheels
      const uncarved = carving && !preCarved && heroFeet && heroFeet.feet.length === thing.motor.feet.length
        ? ls.strippedTyres(f.kinds, f.size, f.per, f.low, thing.motor, heroFeet) : f.kinds
      let carved = carving && !preCarved ? carveWheelWells(uncarved, f.size, f.per, f.low, thing.motor, thing.size, kept !== undefined ? null : rawSurface, thing.ownWheels ? { own: thing.ownWheels } : undefined) : null
      if (preCarved && !thing.wheelProfile) thing.wheelProfile = f.wheelProfile
      else if (carved && !thing.wheelProfile) thing.wheelProfile = carved.profile
      if (carved && f.surface && kept === undefined) {
        let bySource = ls.carvedSurfaces.get(f.kinds)
        if (!bySource) ls.carvedSurfaces.set(f.kinds, (bySource = new Map()))
        bySource.set(f.surface, carved.surface ?? null)
      }
      const kinds = carved ? carved.kinds : f.kinds
      const surface = carved ? (kept !== undefined ? kept ?? undefined : carved.surface) : rawSurface
      let piece: Piece
      try {
        piece = ls.o.look!(kinds, f.size, { smooth: true, fallback: f.carvedFallback ?? (carved ? f.kinds : undefined), surface })
      } finally {
        if (decodedRawSurface && rawSurface) releaseBuffer(rawSurface.buffer)
        // (A carved surface is kept for the next car of this model and paint: never let go here.)
        if (carved?.surface && !f.surface) releaseBuffer(carved.surface.buffer)
      }
      // Placed by its low corner, so that a part is where `low` says however it is turned.
      piece.born.com = [0, 0, 0]
      piece.cell = 0
      // Keep unmounted/woken parked vehicle lamps explicitly off (lampAxis = front + 1) so pieces.ts never lights them as generic lamps.
      if ((thing.controls ?? 'drive') === 'drive') {
        piece.lamps = [0, 0, 0, thing.motor.front + 1]
        piece.parked = thing === ls.riding ? false : (thing.parked ?? true)
        piece.strobes = thing === ls.riding ? (Boolean(piece.hero?.liveryOn) && ls.policeHornSiren.sirenOn) : (thing.strobes ?? false)
      }
      // Its detail atlas: four of its texels to a cell of 2.5 cm, so sixteen over this look's cells to the 10 cm.
      if (f.detail && !interior) piece.detail = f.detail + Math.round(16 / f.per)
      if (i === 0 && !interior) {
        primaryOrig = {
          kinds,
          size: [f.size[0], f.size[1], f.size[2]],
          low: [f.low[0], f.low[1], f.low[2]],
          per: f.per,
          ...(piece.detail !== undefined ? { detail: piece.detail } : {}),
          ...(decodedRawSurface ? { surfaceB64: f.surface as string } : rawSurface ? { surfaceRef: rawSurface } : {}),
          carveWheels,
          motor: thing.motor,
          wheelProfile: f.wheelProfile ?? carved?.profile ?? thing.wheelProfile,
          thingLow: [thing.low[0], thing.low[1], thing.low[2]],
          coarseSize: [thing.size[0], thing.size[1], thing.size[2]],
          front: (thing.motor.front & 3) as VehicleFront,
        }
        ls.origSkins.set(thing.id, primaryOrig)
      } else if (interior && !insideOrig) {
        insideOrig = {
          kinds: kinds.slice(),
          size: [f.size[0], f.size[1], f.size[2]],
          low: [f.low[0], f.low[1], f.low[2]],
          per: f.per,
          ...(decodedRawSurface ? { surfaceB64: f.surface as string } : rawSurface ? { surfaceRef: rawSurface.slice() } : {}),
        }
      }
      // Its glass, outside air and windows from its kit when it is worn as its kit was made (not carved again here).
      const kit = f.kit && kinds === f.kinds && !interior ? f.kit : undefined
      if (kit) {
        ls.glassCache.set(kinds, kit.glass)
        if (kit.air) exteriorAirCache.set(kinds, kit.air)
        if (kit.panes !== undefined) ls.panes.set(kit.glass, { steps: null, found: kit.panes })
        if (kit.air && i === 0) primaryOrig!.exteriorAir = kit.air
        fromKit++
      }
      const glass = interior ? ls.EMPTY_GLASS : ls.glassOf(kinds, f.size)
      return { piece, kinds, size: f.size, low: f.low, per: f.per, glass, shatteredGlass: 0, pristine: { kinds, size: f.size, glass }, ...(piece.detail !== undefined ? { detail: piece.detail } : {}) }
    }))
    if (primaryOrig && insideOrig) primaryOrig.inside = insideOrig
    // Drain any self-clips (`SKIN_CLIP`) buffered before `wear()` finished (e.g. late client log replay, #1151).
    const worn = ls.looks.get(thing)!
    const queuedClips = ls.pendingSelfClips.get(thing.id)
    if (queuedClips?.length) {
      ls.pendingSelfClips.delete(thing.id)
      if (primaryOrig && worn[0]) for (const clip of queuedClips) ls.applySelfSkinClip(thing, primaryOrig, worn[0], clip)
    }
    // The eye where it sees out (#74) and the cabin envelope where the rider sits: measured once as its look is worn.
    const eye = clearEye(ls.eyeOf(thing), thing.motor.front, wornParts)
    if (eye) thing.eye = eye
    thing.cabin = fitCabin(thing.size, thing.motor.front, thing.seats, thing.eye ?? ls.eyeOf(thing), wornParts)
    // Replay buffered live strikes FIRST so `unmatchedLiveImpacts` tracks them; `reconcileDamage` then consumes
    // snapshot-covered hits without duplication while preserving newer/post-cap buffered strikes (#1151).
    const queued = ls.pendingDents.get(thing)
    ls.pendingDents.delete(thing)
    const windows = queued ? replayDents(thing, queued) : 0
    // Reconcile durable damage snapshot (`controls.damage`) BEFORE `loadHero` so HMS1 mounts with exact `partMask`/`planes`/`charred`/`deform`.
    if (thing.durableDamage) ls.reconcileDamage(thing, thing.durableDamage)
    if (primaryOrig && thing.hero) ls.loadHero(thing, primaryOrig)
    ls.arrivalsWorn.push({ kit: fromKit > 0 && fromKit === worn.filter((w, i) => !(i > 0 && w.per > 4)).length, late, ms: +(performance.now() - t0).toFixed(2), at: t0, scans: lookWork.faces + lookWork.glass + lookWork.air + lookWork.panes - work0, cells: worn.reduce((n, w) => n + w.kinds.length, 0), faces, glass: worn.reduce((n, w) => n + w.glass.length / 3, 0), dents: queued?.length ?? 0, windows })
    if (ls.arrivalsWorn.length > 256) ls.arrivalsWorn.shift()
    // On phones, solo cars (ambient and summoned/kept) keep carved skins on `looks`/`piece.skin`/`origSkins` and only
    // need box metadata on `thing.fine`, so drop the duplicate uncarved `Uint16Array` reference right after `wear()` (#544, #929).
    if (!ls.o.world && DEVICE === 'phone' && thing.fine?.length) {
      thing.fine = thing.fine.map((f) => ({
        size: f.size,
        per: f.per,
        low: f.low,
        cells: ls.EMPTY_FINE_CELLS,
        ...(f.detail !== undefined ? { detail: f.detail } : {}),
      }))
    }
  }
  const unwear = (thing: Thing, keepPrimaryDent = false) => {
    ls.pendingDents.delete(thing)
    clearVehicleSteer(thing.id)
    // Its dents go with its look: a body's id may be given to another thing later.
    ls.looks.get(thing)?.forEach((w, i) => {
      w.piece.destroy()
      if (i > 0) ls.dents.clearVehicle(ls.dentId(thing, i))
    })
    if (!keepPrimaryDent) ls.dents.clearVehicle(ls.dentId(thing, 0))
    ls.looks.delete(thing)
    thing.fine = undefined
    thing.finePending = undefined
  }
  /**
   * A thing cut, living on (#332): its fine look is of the whole of it and nothing here can cut it as the core cut
   * the cells (the page is told faces, not cells), so it is let go for good and its own cells, as cut, are drawn. Its
   * wheels are drawn on its feet as on any coarse body, and its riders sit where its own cells have room for them
   * (`bare`). Dents from the main fine part carry over to the coarse grid's corner.
   */
  const cut = (thing: Thing) => {
    unwear(thing, true)
    thing.kept = undefined
    thing.cabin = undefined
    thing.wheelProfile = undefined
    if (thing.bare) {
      thing.seats = thing.bare.seats
      thing.eye = thing.bare.eye
      thing.seat = thing.seats[0] ? [thing.seats[0][0] - thing.size[0] / 2, thing.seats[0][1] - thing.size[1] / 2, thing.seats[0][2] - thing.size[2] / 2] : undefined
    }
    if (thing === ls.riding) ls.syncRepairBtn()
  }
  /** Where a part of a thing's look is when its body is at `pos` turned `rot` (as `follow` places it). */
  const partAt = (thing: Thing, body: Piece, w: Worn, pos: readonly number[], rot: readonly number[]): [number, number, number] => {
    const b = body.born, v = turned(rot, [w.low[0] - (b.low[0] - thing.low[0]) - b.com[0], w.low[1] - (b.low[1] - thing.low[1]) - b.com[1], w.low[2] - (b.low[2] - thing.low[2]) - b.com[2]])
    return [pos[0] + v[0], pos[1] + v[1], pos[2] + v[2]]
  }
  /**
   * A vehicle struck hard (#37): each part of its look is dented where it was struck, pushed in from where it was
   * struck. The core says where and how fast, not which way: the way out of the look's own box at that place, so
   * a corner is struck from both its sides. The driver's eye and every seat are kept clear, with room for the head.
   */
  /** The tyres a worn part's crash field keeps its skin clear of (#584), in that part's fine cells: each foot's
   * carved hub with its tyre's radius and width and 3 cm of clearance. None without a carved wheel profile; every page
   * carves the same profile from the same look, so every page builds the same field. */
  const crashWheels = (thing: Thing, low: readonly number[], per: number): CrashWheel[] => {
    const feet = thing.motor.feet, profile = thing.wheelProfile?.feet
    if (!profile || profile.length !== feet.length) return []
    const alongX = thing.motor.front < 2, out: CrashWheel[] = []
    for (let i = 0; i < feet.length; i++) {
      const at = feet[i].at, p = profile[i]
      const hub = [alongX ? at[0] : p.centerLat, p.restHubY, alongX ? p.centerLat : at[2]]
      out.push({ center: [(hub[0] - low[0]) * per, (hub[1] - low[1]) * per, (hub[2] - low[2]) * per],
        radius: (p.radius + 0.3) * per, halfWidth: (0.5 * p.width + 0.3) * per, axis: alongX ? 2 : 0 })
    }
    return out
  }
  /**
   * Each look's windows (#958): which window each glass cell is, found once per look before a crash rather than in the
   * blow's frame, where it held the page's thread 10 to 12 ms a window. Keyed by the look's glass as worn, which the
   * cars of one model share; `tendPanes` finds them a slice at a time, under `PANE_BUDGET_MS` a frame.
   */
  function* paneSteps(thing: Thing, w: Worn): Generator<void, GlassPanes | null, void> {
    if (w.coarseHero) return null
    const { kinds, size, glass } = w.pristine, orig = ls.origSkins.get(thing.id)
    lookWork.panes++
    let outside: Uint8Array | undefined
    if (orig && kinds.length === orig.kinds.length) {
      if (!orig.exteriorAir) { orig.exteriorAir = cachedOutsideAir(orig.kinds, orig.size); yield }
      outside = orig.exteriorAir
    }
    return yield* glassPaneSteps(kinds, size, w.per, (thing.motor.front & 3) as VehicleFront, { outside, glass })
  }
  const paneJob = (thing: Thing, w: Worn) => {
    let job = ls.panes.get(w.pristine.glass)
    if (!job) { job = { steps: paneSteps(thing, w), found: null }; ls.panes.set(w.pristine.glass, job) }
    return job
  }
  /** A look's panes now: those found ahead, else the rest found here (the blow came first). */
  const panesNow = (thing: Thing, w: Worn): GlassPanes | null => {
    const job = paneJob(thing, w)
    while (job.steps) { const step = job.steps.next(); if (step.done) { job.found = step.value; job.steps = null } }
    return job.found
  }
  /** Finds the panes of the looks worn near the eye, the ridden thing's first, under a budget a frame. */
  const tendPanes = () => {
    const until = performance.now() + PANE_BUDGET_MS
    const tend = (thing: Thing, worn: readonly Worn[]) => {
      for (const w of worn) {
        if (w.coarseHero || !w.pristine.glass.length) continue
        const job = paneJob(thing, w)
        while (job.steps) {
          if (performance.now() >= until) return false
          const step = job.steps.next()
          if (step.done) { job.found = step.value; job.steps = null }
        }
      }
      return true
    }
    const mine = ls.riding ? ls.looks.get(ls.riding) : undefined
    if (ls.riding && mine && !tend(ls.riding, mine)) return
    for (const [thing, worn] of ls.looks) if (thing !== ls.riding && !tend(thing, worn)) return
  }
  /**
   * The blows that waited for a look, replayed onto it as it is worn (#958), in the order they came: each dents and
   * cracks it as it would a look worn first, and each window they broke is taken from one copy of its part's cells, its
   * surface filtered once for all of them and its look made again once, not once a window. Every later blow finds its
   * cracks on the glass the earlier left. Returns how many windows were taken.
   */
  const replayDents = (thing: Thing, queued: readonly { at: readonly [number, number, number]; normal?: readonly [number, number, number]; speed: number; push: number; pose?: Placed }[]): number => {
    const gathered = new Map<Worn, { kinds: Uint16Array; mask: Uint8Array; taken: (Broke & { removed: number[]; dirty: { low: [number, number, number]; size: [number, number, number] } })[] }>()
    const broke: Broke[] = []
    let windows = 0
    for (const q of queued) {
      broke.length = 0
      applyDent(thing, q.at, q.normal, q.speed, q.push, q.pose, broke)
      for (const b of broke) {
        if (b.w.coarseHero) {
          breakWindow(thing, b)
          windows++
          continue
        }
        const found = panesNow(thing, b.w)
        if (!found || found.front !== ((thing.motor.front & 3) as VehicleFront) || !found.size.every((n, a) => n === b.w.size[a])) continue
        let g = gathered.get(b.w)
        if (!g) gathered.set(b.w, (g = { kinds: b.w.kinds.slice(), mask: new Uint8Array(b.w.kinds.length), taken: [] }))
        const { removed, dirty } = takeWindowGlass(g.kinds, b.w.size, found, b.z, g.mask, b.z + 1)
        if (!dirty) continue
        if (b.w.piece.cracks) b.w.piece.cracks[b.z] = null
        b.w.kinds = g.kinds
        b.w.glass = filterGlassCoords(b.w.glass, g.kinds, b.w.size)
        g.taken.push({ ...b, removed, dirty })
        windows++
      }
    }
    for (const [w, g] of gathered) {
      let surface = ls.ensureWornSurface(thing.id, w)
      if (surface) {
        const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity]
        for (const { dirty } of g.taken) for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], dirty.low[a]); hi[a] = Math.max(hi[a], dirty.low[a] + dirty.size[a]) }
        surface = filterCarvedSurface(surface, w.size, g.mask, { low: [lo[0], lo[1], lo[2]], size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] })
      }
      // Its glass is what it was less what was taken, in the same order: what `glassOf` would find, without looking.
      ls.glassCache.set(g.kinds, w.glass)
      ls.remeshWorn(w, g.kinds, w.size, surface)
      for (const t of g.taken) for (const [fx, fy, fz] of clusterCentroids(t.removed, g.mask, w.size, t.z + 1)) {
        const offset = turned(t.rot, [fx / w.per, fy / w.per, fz / w.per])
        ls.o.fx?.shatterGlass?.([t.at[0] + offset[0], t.at[1] + offset[1], t.at[2] + offset[2]], Math.min(1, t.speed / 95))
      }
      releaseBuffer(g.mask.buffer)
    }
    return windows
  }
  /**
   * Blows a struck window out into shards: its cells still glass taken (`stripWindowGlass`), the look made again or the
   * hero's occupancy cut (#584). Each took 1.7 to 5.5 ms on a ROG Ally, and a blow can break all four (#958).
   */
  const breakWindow = (thing: Thing, { w, z, at, rot, speed }: Broke) => {
    const orig = ls.origSkins.get(thing.id)
    if (w.coarseHero && orig) {
      const shift = ls.fineShiftOf(orig, thing.id)
      const curKinds = w.coarseLive?.kinds ?? w.kinds
      const curSize = w.coarseLive?.size ?? orig.coarseSize
      const curOrigin: [number, number, number] = w.coarseLive?.origin ?? [-shift[0], -shift[1], -shift[2]]
      const res = stripWindowGlass(curKinds, curSize, 1, (thing.motor.front & 3) as VehicleFront, z, undefined)
      if (res.removedCount <= 0) return
      if (w.piece.cracks) w.piece.cracks[z] = null
      const before = curKinds
      w.kinds = res.kinds
      w.coarseLive = { kinds: res.kinds, size: [...curSize], origin: [...curOrigin] }
      w.coarseLiveRev = (w.coarseLiveRev ?? 0) + 1
      const rawGlass = ls.glassOf(res.kinds, curSize)
      const restGlass = new Int16Array(rawGlass.length)
      for (let g = 0; g < rawGlass.length; g += 3) {
        restGlass[g] = Math.round((rawGlass[g] + curOrigin[0] + 0.5) * w.per)
        restGlass[g + 1] = Math.round((rawGlass[g + 1] + curOrigin[1] + 0.5) * w.per)
        restGlass[g + 2] = Math.round((rawGlass[g + 2] + curOrigin[2] + 0.5) * w.per)
      }
      w.glass = restGlass
      const dirty = !w.piece.hero?.live || w.piece.hero.live.kinds === before ? res.dirty : undefined
      updateHeroOccupancy(w.piece, res.kinds, curSize, dirty, before, 1 / w.per, curOrigin)
      for (const [fx, fy, fz] of res.centroids) {
        const offset = turned(rot, [fx + curOrigin[0], fy + curOrigin[1], fz + curOrigin[2]])
        ls.o.fx?.shatterGlass?.([at[0] + offset[0], at[1] + offset[1], at[2] + offset[2]], Math.min(1, speed / 95))
      }
      return
    }
    const heroActive = Boolean(w.piece.hero)
    const surf = heroActive ? w.surface : ls.ensureWornSurface(thing.id, w)
    // Its panes, found ahead (`tendPanes`): the outside air is only needed to find them here, for a look cut since.
    const found = panesNow(thing, w)
    const fits = found && found.size.every((n, a) => n === w.size[a])
    const outside = !fits && orig && w.kinds.length === orig.kinds.length ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
    const res = stripWindowGlass(w.kinds, w.size, w.per, (thing.motor.front & 3) as VehicleFront, z, surf, { outside, glass: w.glass, panes: found })
    if (res.removedCount <= 0) return
    if (w.piece.cracks) w.piece.cracks[z] = null
    if (heroActive) {
      // Hero mesh owns the glass surface via occupancy clipping (`heroFaceCovered` already hides MAT_GLASS
      // and glass-adjacent voxel faces on `w.piece`), so update occupancy + glass list without remeshing voxels.
      const before = w.kinds
      w.kinds = res.kinds
      w.surface = res.surface
      w.glass = filterGlassCoords(w.glass, res.kinds, w.size)
      updateHeroOccupancy(w.piece, res.kinds, w.size, res.dirty, before)
    } else {
      // Its glass is what it was less the window taken, in the same order: no need to look again (#958).
      ls.glassCache.set(res.kinds, filterGlassCoords(w.glass, res.kinds, w.size))
      ls.remeshWorn(w, res.kinds, w.size, res.surface)
    }
    for (const [fx, fy, fz] of res.centroids) {
      const offset = turned(rot, [fx / w.per, fy / w.per, fz / w.per])
      ls.o.fx?.shatterGlass?.([at[0] + offset[0], at[1] + offset[1], at[2] + offset[2]], Math.min(1, speed / 95))
    }
  }
  /** Windows live blows broke beyond the first of a frame, oldest first (`breakOwedWindow`), and the frame one last broke. */
  /** The oldest window owed whose look is still worn, once a frame: a window of a look worn since (repaired, cut) is dropped. */
  const breakOwedWindow = () => {
    ls.frameCount++
    while (ls.windowsOwed.length) {
      const owed = ls.windowsOwed.shift()!
      if (!ls.looks.get(owed.thing)?.includes(owed.w)) continue
      ls.windowBrokeAt = ls.frameCount
      breakWindow(owed.thing, owed)
      if (owed.thing === ls.riding) ls.syncRepairBtn()
      return
    }
  }
  const applyDent = (thing: Thing, hitAt: readonly [number, number, number], worldNormal: readonly [number, number, number] | undefined, speed: number, push: number, pose: Placed | undefined, broke?: Broke[]) => {
    const worn = ls.looks.get(thing), body = ls.o.piece(thing.id)
    if (!worn || !body) {
      if (!worn && (thing.fine?.length || thing.kept?.length || thing.finePending || thing.hero)) {
        const list = ls.pendingDents.get(thing) ?? []
        const snap: Placed | undefined = pose ? { id: pose.id, pos: [pose.pos[0], pose.pos[1], pose.pos[2]], rot: [pose.rot[0], pose.rot[1], pose.rot[2], pose.rot[3]] } : (body ? { id: thing.id, pos: [...body.pos] as [number, number, number], rot: [...body.rot] as [number, number, number, number] } : undefined)
        if (list.length < ls.PENDING_IMPACTS) { list.push({ at: [hitAt[0], hitAt[1], hitAt[2]], normal: worldNormal ? [worldNormal[0], worldNormal[1], worldNormal[2]] : undefined, speed, push, pose: snap }); ls.pendingDents.set(thing, list) }
        if (thing === ls.riding) ls.syncRepairBtn()
        return
      }
      // Sculpted cars with `looks: []` record impacts directly onto `DeformState` using coarse box / manifest rest dimensions (#2166).
      if (!worn && body && isSculptedThing(thing)) {
        const rec = recordSculptedNoLooksImpact(ls, thing, body, { worldHit: hitAt, normal: worldNormal, pose, speed, push })
        if (!rec) return
        const { state, localInBox } = rec
        const live = (thing.unmatchedLiveImpacts ??= [])
        if (live.length >= 96) live.shift()
        live.push({ at: localInBox, speed })
        const sculptedId = thing.husk?.id ?? thing.modelId
        const manifest = sculptedId ? getSculptedCarManifest(sculptedId) : null
        const paneGeometry = sculptedId ? (huskStreet()?.paneGeometryFor?.(sculptedId) ?? null) : null
        const prevPaneMask = thing.shatteredPaneMask ?? 0
        const glassEval = evaluateVehicleGlassDamage(
          {
            glassCrack: state.glassCrack,
            shatteredGlass: thing.shatteredGlass ?? 0,
            shatteredPanes: state.shatteredPanes ?? 0,
            partMask: thing.partMask,
            detachedPanels: thing.detachedPanels ?? 0,
            wrecked: Boolean(thing.state?.wrecked),
          },
          thing.detachedPanels ?? 0,
          prevPaneMask,
        )
        thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | glassEval.shatteredZoneMask) & 0x0f
        thing.shatteredPaneMask = glassEval.shatteredPaneMask
        if (glassEval.newlyShattered.length > 0) {
          const boxBottom = !pose ? ls.placeOf(thing, [thing.size[0] * 0.5, 0, thing.size[2] * 0.5]) : null
          emitGlassShatterShards(
            null,
            glassEval.newlyShattered,
            {
              at: boxBottom ?? pose?.pos ?? body.pos,
              rot: pose?.rot ?? body.rot,
              size: thing.size,
              manifest,
              paneGeometry,
              originMode: boxBottom ? 'bottom-center' : 'center',
              reducedMotion: ls.reducedMotion.matches,
            },
            ls.o.fx ? { shatterGlass: ls.o.fx.shatterGlass } : null,
          )
        }
        if (thing === ls.riding) ls.syncRepairBtn()
      }
      return
    }
    const pos = pose?.pos ?? body.pos, rot = pose?.rot ?? body.rot
    const eye = ls.eyeOf(thing), lo = [eye[0] - HEAD_ROOM, eye[1] - SITTING_EYE / 2, eye[2] - HEAD_ROOM], hi = [eye[0] + HEAD_ROOM, eye[1] + HEAD_ROOM, eye[2] + HEAD_ROOM]
    for (const seat of thing.seats ?? []) for (let a = 0; a < 3; a++) {
      lo[a] = Math.min(lo[a], seat[a] - (a === 1 ? 0 : HEAD_ROOM))
      hi[a] = Math.max(hi[a], seat[a] + (a === 1 ? SITTING_EYE + HEAD_ROOM : HEAD_ROOM))
    }
    worn.forEach((w, i) => {
      // Do not deform high-resolution interior cabin meshes (350k–422k unit faces): cabin seats/dash sit inside the survival box anyway.
      if (i > 0 && w.per > 4) return
      const at = partAt(thing, body, w, pos, rot), cell = 1 / w.per
      // Where it was struck in the part's own cells, and from there the way out of its box.
      const local = turned([-rot[0], -rot[1], -rot[2], rot[3]], [hitAt[0] - at[0], hitAt[1] - at[1], hitAt[2] - at[2]])
      let normal: [number, number, number]
      if (worldNormal && Math.hypot(worldNormal[0], worldNormal[1], worldNormal[2]) > 1e-6) {
        normal = [worldNormal[0], worldNormal[1], worldNormal[2]]
      } else {
        const out = local.map((v, a) => { const d = Math.max(-1, Math.min(1, (v / cell - w.size[a] / 2) / (w.size[a] / 2))); return d * d * d * (a === 1 ? 0.5 : 1) })
        if (Math.hypot(out[0], out[1], out[2]) < 1e-6) out[0] = 1
        normal = turned(rot, out)
      }
      const sculptedManifest = isSculptedThing(thing) ? getSculptedCarManifest(thing.husk?.id ?? thing.modelId ?? '') : null
      const cabin = sculptedManifest
        ? (() => {
            const env = computeOccupantSurvivalEnvelope({
              manifest: sculptedManifest,
              coarseSize: thing.size,
              per: w.per,
              low: w.low,
              fineSize: w.size,
            })
            return {
              min: [env.cabinBox.min[0], env.cabinBox.min[1], env.cabinBox.min[2]] as [number, number, number],
              max: [env.cabinBox.max[0], env.cabinBox.max[1], env.cabinBox.max[2]] as [number, number, number],
            }
          })()
        : { min: lo.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number], max: hi.map((v, a) => (v - w.low[a]) * w.per) as [number, number, number] }
      const prev = ls.dents.get(ls.dentId(thing, i))?.glassCrack
      const was0 = prev ? prev[0] : 0, was1 = prev ? prev[1] : 0, was2 = prev ? prev[2] : 0, was3 = prev ? prev[3] : 0
      const state = ls.dents.recordImpact(ls.dentId(thing, i), { pos: at, rot: [rot[0], rot[1], rot[2], rot[3]], cell, born: { com: [0, 0, 0], size: w.size }, front: thing.motor.front as 0 | 1 | 2 | 3 }, hitAt, normal, speed, push, cabin, crashWheels(thing, w.low, w.per))
      if (!state) return
      w.piece.deform = state
      if (i === 0) {
        const live = (thing.unmatchedLiveImpacts ??= [])
        if (live.length >= 96) live.shift()
        live.push({ at: [local[0] + w.low[0], local[1] + w.low[1], local[2] + w.low[2]], speed })
      }
      // A blow chars paint only on a car already burning (#584, #704): a cold crash bends and scrapes, it leaves no soot.
      if (w.piece.hero && speed > 50 && engineLevel(state.hoodDamage, ls.chassisOf(thing), state.health) >= ENGINE_FIRE) {
        const at = [local[0] / cell, local[1] / cell, local[2] / cell] as const, heat = Math.min(0.4, speed / 200)
        // Laid over the next three drawn frames (`HeroHeat.owe`, #958): whole on every field, it held the blow 11 ms on an Ally.
        w.piece.hero.skin.heat.owe(at, 3 / cell, 0.06, heat)
        // Sub-meshes share the parent's rest grid, so the same deposit lands on the cockpit and bay beneath.
        for (const s of w.piece.hero.subs ?? []) s.skin.heat.owe(at, 3 / cell, 0.06, heat)
        w.piece.hero.lod1?.heat.owe(at, 3 / cell, 0.06, heat)
      }
      // Each struck window keeps its own crack origin (#61): a blow on one window does not move another's cracks.
      const prevs = [was0, was1, was2, was3]
      if (w.glass.length) {
        let near = -1
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] <= prevs[z]) continue
          if (near < 0) {
            let best = Infinity
            const x = local[0] / cell, y = local[1] / cell, zz = local[2] / cell
            for (let g = 0; g < w.glass.length; g += 3) { const far = (w.glass[g] - x) ** 2 + (w.glass[g + 1] - y) ** 2 + (w.glass[g + 2] - zz) ** 2; if (far < best) { best = far; near = g } }
          }
          w.piece.cracks ??= [null, null, null, null]
          w.piece.cracks[z] = [w.glass[near] + 0.5, w.glass[near + 1] + 0.5, w.glass[near + 2] + 0.5]
        }
        // Heavy glass crack (>= 0.72): cleanly blow that window out into reflective shards (#584).
        for (let z = 0; z < 4; z++) {
          if (state.glassCrack[z] < SCULPTED_GLASS_SHATTER_THRESHOLD || (w.shatteredGlass & (1 << z)) !== 0 || !w.glass.length) continue
          w.shatteredGlass |= 1 << z
          if (i === 0) thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | (1 << z)) & 0x0f
          const struck: Broke = { w, z: z as WindowZone, at: [at[0], at[1], at[2]], rot: [rot[0], rot[1], rot[2], rot[3]], speed }
          // (A look being worn with its waiting blows takes its windows together: `replayDents`.)
          if (broke) { broke.push(struck); continue }
          // One window a frame (#958): the first on the blow, any others it broke on the frames after (`breakOwedWindow`).
          if (ls.windowBrokeAt === ls.frameCount) ls.windowsOwed.push({ thing, ...struck })
          else { ls.windowBrokeAt = ls.frameCount; breakWindow(thing, struck) }
        }
      } else if (i === 0 && isSculptedThing(thing)) {
        const sculptedId = thing.husk?.id ?? thing.modelId
        const manifest = sculptedId ? getSculptedCarManifest(sculptedId) : null
        const paneGeometry = sculptedId ? (huskStreet()?.paneGeometryFor?.(sculptedId) ?? null) : null
        const prevPaneMask = thing.shatteredPaneMask ?? 0
        const glassEval = evaluateVehicleGlassDamage(
          {
            glassCrack: state.glassCrack,
            shatteredGlass: (thing.shatteredGlass ?? 0) | w.shatteredGlass,
            shatteredPanes: state.shatteredPanes ?? 0,
            partMask: thing.partMask,
            detachedPanels: thing.detachedPanels ?? 0,
            wrecked: Boolean(thing.state?.wrecked),
          },
          thing.detachedPanels ?? 0,
          prevPaneMask,
        )
        w.shatteredGlass = (w.shatteredGlass | glassEval.shatteredZoneMask) & 0x0f
        thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | glassEval.shatteredZoneMask) & 0x0f
        thing.shatteredPaneMask = glassEval.shatteredPaneMask
        if (glassEval.newlyShattered.length > 0) {
          const boxBottom = !pose ? ls.placeOf(thing, [thing.size[0] * 0.5, 0, thing.size[2] * 0.5]) : null
          emitGlassShatterShards(
            null,
            glassEval.newlyShattered,
            {
              at: boxBottom ?? pos,
              rot,
              size: thing.size,
              manifest,
              paneGeometry,
              originMode: boxBottom ? 'bottom-center' : 'center',
              reducedMotion: ls.reducedMotion.matches,
            },
            ls.o.fx ? { shatterGlass: ls.o.fx.shatterGlass } : null,
          )
        }
      }
    })
    if (thing === ls.riding) ls.syncRepairBtn()
  }
  const dent = (thing: Thing, s: Struck, pose: Placed | undefined) => applyDent(thing, s.at, undefined, s.speed, s.push, pose)
  // Separate requests can overtake each other. Preserve first-hole and repair order per vehicle.
  const glassRequests = new WeakMap<Thing, Promise<void>>()
  const sendBulletGlass: LivingShared['sendBulletGlass'] = (thing, bulletGlass) => {
    const world = ls.o.world, id = thing.ref
    if (!world || !id) return
    // A shot goes with the rest of what the hands fired (page/fired.ts), whoever's car it is; a repair is an ask of its owner's.
    if (bulletGlass !== 'repair' && world.shots) return world.shots.fire([PANE, id, bulletGlass])
    world.shots?.flush()
    const send = async () => {
      const accepted = await world.ask({ thing: { id, bulletGlass } }).catch(() => false)
      if (accepted || !thing.alive) return
      // Undo local prediction when the host refuses a change (e.g. ownership limits).
      const d = ls.dents.get(ls.dentId(thing, 0))
      if (!d) return
      const snap = thing.durableDamage
      restoreVehicleBulletGlass(d, snap?.bulletGlass, d.frontCollisionCrack)
      thing.shatteredPaneMask = evaluateVehicleGlassDamage(d, thing.detachedPanels ?? 0, null).shatteredPaneMask
      if (thing === ls.riding) ls.syncRepairBtn()
    }
    const previous = glassRequests.get(thing)
    glassRequests.set(thing, previous ? previous.then(send) : send())
  }
  const applyBulletGlass: LivingShared['applyBulletGlass'] = (thing, hitAt, worldNormal, rayOrigin, rayDir) => {
    if (!thing.alive || (thing.controls ?? 'drive') !== 'drive') return null
    const body = ls.o.piece(thing.id)
    if (!body) return null
    const worn = ls.looks.get(thing)
    const w0 = worn?.[0]
    const sculptedId = thing.husk?.id ?? thing.modelId
    const manifest = sculptedId ? getSculptedCarManifest(sculptedId) : null
    const paneGeometry = sculptedId ? (huskStreet()?.paneGeometryFor?.(sculptedId) ?? null) : null
    const boxBottom = ls.placeOf(thing, [thing.size[0] * 0.5, 0, thing.size[2] * 0.5])
    const carInput = {
      at: boxBottom ?? body.pos,
      rot: body.rot,
      size: thing.size,
      front: (thing.motor.front & 3) as 0 | 1 | 2 | 3,
      manifest,
      paneGeometry,
      originMode: (boxBottom ? 'bottom-center' : 'center') as 'bottom-center' | 'center',
      shatteredGlass: ((thing.shatteredGlass ?? 0) | (w0?.shatteredGlass ?? 0)) & 0x0f,
      shatteredPanes: ls.dents.get(ls.dentId(thing, 0))?.shatteredPanes ?? 0,
      detachedPanels: thing.detachedPanels ?? 0,
      partMask: thing.partMask,
      wrecked: Boolean(thing.state?.wrecked),
      reducedMotion: ls.reducedMotion.matches,
    }
    const glassHit = rayHitVehicleGlass(carInput, hitAt, rayOrigin, rayDir, worldNormal)
    if (!glassHit) return null

    const deform = ls.dents.ensureVehicle(ls.dentId(thing, 0), (thing.motor.front & 3) as 0 | 1 | 2 | 3)
    if (body && !body.deform) body.deform = deform
    if (w0 && !w0.piece.deform) w0.piece.deform = deform

    const prevPaneMask = thing.shatteredPaneMask ?? 0
    const res = applyVehicleBulletGlassHit(
      carInput,
      deform,
      glassHit,
      prevPaneMask,
      ls.o.fx ? { audio: { shatterGlass: ls.o.fx.shatterGlass } } : null,
    )
    sendBulletGlass(thing, res.glassType === 'laminated' ? glassHit.paneUv : glassHit.paneId)
    if (res.shattered) {
      thing.shatteredGlass = ((thing.shatteredGlass ?? 0) | res.glassEval.shatteredZoneMask) & 0x0f
      thing.shatteredPaneMask = res.glassEval.shatteredPaneMask
      if (w0) {
        w0.shatteredGlass = (w0.shatteredGlass | res.glassEval.shatteredZoneMask) & 0x0f
        if (w0.glass.length && !isSculptedThing(thing)) {
          const at = partAt(thing, body, w0, body.pos, body.rot)
          const struck: Broke = {
            w: w0,
            z: glassHit.zone as WindowZone,
            at,
            rot: [body.rot[0], body.rot[1], body.rot[2], body.rot[3]],
            speed: 90,
          }
          if (ls.windowBrokeAt === ls.frameCount) ls.windowsOwed.push({ thing, ...struck })
          else { ls.windowBrokeAt = ls.frameCount; breakWindow(thing, struck) }
        }
      }
    }
    if (thing === ls.riding) ls.syncRepairBtn()
    return {
      paneId: glassHit.paneId,
      glassType: res.glassType,
      shattered: res.shattered,
      crackWebCount: res.crackWebCount,
      hitWorld: glassHit.hitWorld,
      normalWorld: glassHit.normalWorld,
    }
  }
  const panelHeatAt = (thing: Thing, at: readonly [number, number, number]): PanelCrumbHeat | undefined => {
    const piece = ls.looks.get(thing)?.[0]?.piece
    if (!piece?.hero || !piece.cell) return undefined
    const [x, y, z, w] = piece.rot
    const local = turned([-x, -y, -z, w], at.map((n, i) => n - piece.pos[i]))
    const crop = piece.texOffset ?? [0, 0, 0]
    return { field: piece.hero.skin.heat, rest: [
      local[0] / piece.cell + piece.born.com[0] + crop[0],
      local[1] / piece.cell + piece.born.com[1] + crop[1],
      local[2] / piece.cell + piece.born.com[2] + crop[2],
    ] }
  }
  return {
    canClipCarved, wear, unwear, cut, partAt, crashWheels,
    paneJob, panesNow, tendPanes, replayDents, breakWindow, breakOwedWindow,
    applyDent, sendBulletGlass, applyBulletGlass, dent, panelHeatAt,
  }
}
