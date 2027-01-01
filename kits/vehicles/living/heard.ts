// Solver answer & told-stream ingestion (heard), husk car pose export, hit handling, and forget.
import { HERO_ALL_PARTS, HERO_PART_ID, isWornLook } from "../../../engine/page/hero-limits.ts"
import { clipHeroPlane, detachedPanelsPartMask, panelPartMask, releaseWornHero, remapCoarseClip, updateHeroOccupancy, type CoarseOccupancyGrid, type HeroPlane, type WornHero } from "../../../engine/page/hero-vehicle.ts"
import { coarsePlaneToHeroPlane, damageOf } from "../../../engine/page/vehicle-damage.ts"
import { isSculptedCarId, parseDetachedPanelSkinClip } from "../../../engine/page/vehicle-damage-map.ts"
import { huskStreet } from "../../../engine/page/husk-car.ts"
import { NEED_RIDDEN, NEED_SUMMONED } from "../../../engine/page/husk-residency.ts"
import { MARKED_PATROL, emergencyPulse } from "../../../engine/page/traffic-ai.ts"
import { BUDGET } from "../../../engine/page/bay.ts"
import { ENGINE_FIRE, engineLevel, type DeformState } from "../../../engine/page/crash-field.ts"
import type { Piece } from "../../../engine/page/pieces.ts"
import type { Born, Placed, SkinClip, Struck } from "../../../engine/page/told.ts"
import { setVehicleSteer } from "../../../engine/page/wheels.ts"
import { filterCarvedSurface } from "../../../engine/page/wheel-carve.ts"
import { CUT_CAPSULE, CUT_NONE, CUT_PLANE, CUT_SPHERE, clipFineSkin, keepExteriorPanelShell, panelCoarseBox, stripAllGlass, stripPanelsFromSkin } from "../../../engine/page/skin-clip.ts"
import { releaseBuffer } from "../../../engine/page/wasm.ts"
import { CRASH_FROM, DENTS_FROM, ENGINE_SEEN, FINE_PARTS, FINE_PART_CELLS, FRONTS, cachedOutsideAir, controlsOf, kindsOf, turned, type Fine, type Living, type Thing } from "../../../engine/page/living/types.ts"
import { BLOW_FROM, ONE_BLOW, blowForce, blowTo, changeOf, inFrame, moreOf, pushOn } from "../../../engine/page/living/blows.ts"
import { hearTyres, restTyres } from "../../../engine/page/living/tyres.ts"
import { hearScrape } from "../../../engine/page/living/scrape.ts"
import { fitCabin, pickAmbientVictim } from "../../../engine/page/living/cabin.ts"
import { isSculptedThing, sculptedPoseDamageFields, sculptedPoseMasks, type LivingShared } from "./state.ts"

/** Slower than this (cells a second) for a second, a car its driver left rolling has come to rest. */
const LEFT_STILL = 3

export function createLivingHeard(ls: LivingShared): Pick<Living, "huskCars" | "huskNeeds" | "chunks" | "forget" | "heard" | "asleep" | "damage" | "hit" | "hitGlass" | "repair" | "refit"> {
  const __methods: Pick<Living, "huskCars" | "huskNeeds" | "chunks" | "forget" | "heard" | "asleep" | "damage" | "hit" | "hitGlass" | "repair" | "refit"> = {
    huskCars(id, out) {
      const isSculpted = isSculptedCarId(id, huskStreet()?.sculptedModels)
      for (const t of ls.things) {
        const matchId = t.husk?.id === id || (isSculpted && t.modelId === id)
        if (!t.alive || !matchId) continue
        if (out.some((e) => e.key === t.id)) continue
        const dmg = t.durableDamage
        // Keep structurally damaged/cut legacy HSK1-only vehicles out of the intact HSK1 pass (#1151),
        // while sculpted cars ALWAYS stay on their mesh renderer through all damage states (#2166).
        if (!isSculpted && (ls.isCarved(t) || (dmg && (
          (dmg.cuts?.length ?? 0) > 0
          || dmg.planes.length > 0
          || (dmg.partMask >>> 0) !== (HERO_ALL_PARTS >>> 0)
          || (dmg.detached_panels ?? 0) !== 0
          || (dmg.detached_wheels ?? 0) !== 0
          || dmg.wrecked
        )))) continue
        const body = ls.o.piece(t.id)
        if (!body) continue
        // The coarse collision body stays visible until the mesh pass takes
        // over. Hide it with its detail pieces, as for a car woken in traffic.
        const looks = ls.looks.get(t)
        const w0 = looks?.[0]
        const deform = ls.dents.get(ls.dentId(t, 0))
        if (!w0 && deform && !body.deform) body.deform = deform
        const hide = looks?.map((w) => w.piece) ?? []
        if (!hide.includes(body)) hide.push(body)
        const b = body.born
        let partMask: number | undefined
        let shatteredGlass = w0?.shatteredGlass ?? 0
        if (isSculpted) {
          const masks = sculptedPoseMasks(t, w0, deform, body.deform)
          partMask = masks.partMask
          shatteredGlass = masks.shatteredGlass
        } else {
          partMask = t.partMask !== undefined ? t.partMask : w0?.heroPartMask
        }
        const carved = isSculpted && ls.isCarved(t)
        out.push({
          key: t.id,
          pos: body.pos,
          rot: body.rot,
          size: t.size,
          hide,
          lamps: body.lamps,
          ...(t.husk?.paint !== undefined ? { paint: t.husk.paint } : {}),
          ...(t.plate !== undefined ? { plate: t.plate } : {}),
          ...(t.ghost ? { ghost: t.ghost } : {}),
          ...(partMask !== undefined ? { partMask } : {}),
          // By the clock and seed that frame.ts throws its light with.
          ...(id === MARKED_PATROL ? { strobe: t.strobes && !t.durableDamage?.wrecked ? emergencyPulse('police', ls.lampClock, t.id) : [0, 0] as [number, number] } : {}),
          ...(shatteredGlass ? { shatteredGlass } : {}),
          ...(w0?.heroPlanes?.length ? { planes: w0.heroPlanes } : {}),
          ...(carved ? { carved: true } : {}),
          ...(t.doorFL && t.doorFL > 0 ? { doorFL: t.doorFL } : {}),
          ...(t.doorFR && t.doorFR > 0 ? { doorFR: t.doorFR } : {}),
          ...(t.doorRL && t.doorRL > 0 ? { doorRL: t.doorRL } : {}),
          ...(t.doorRR && t.doorRR > 0 ? { doorRR: t.doorRR } : {}),
          ...(isSculpted ? sculptedPoseDamageFields(t, w0) : {}),
          off: [b.low[0] - t.low[0] + b.com[0], b.low[1] - t.low[1] + b.com[1], b.low[2] - t.low[2] + b.com[2]],
        })
      }
      if (isSculpted && ls.wrecks.size) ls.wrecks.poses(id, out)
      return out
    },
    huskNeeds(eye, out) {
      const active = huskStreet()?.sculptedModels
      for (const t of ls.things) {
        const id = t.husk?.id ?? (isSculptedCarId(t.modelId, active) ? t.modelId : undefined)
        if (!t.alive || !id) continue
        const at = ls.o.piece(t.id)?.pos
        const dist = at ? Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2]) : Infinity
        // Prefer a nearby placed player/summoned car over ambient traffic without promoting it to un-evictable NEED_SUMMONED (#1645).
        const d = t === ls.riding ? NEED_RIDDEN : !at ? NEED_SUMMONED : dist <= 500 ? dist * 0.05 : dist
        if (d < (out.get(id) ?? Infinity)) out.set(id, d)
      }
      if (ls.wrecks.size) ls.wrecks.needs(eye, out)
    },
    chunks: () => ls.wrecks.chunks([...ls.chunkSkins.entries()].map(([id, c]) => {
      const orig = c.cutKind === 4 ? ls.origSkins.get(c.parentId) : undefined
      const ob = orig ? (ls.origBorns.get(c.parentId) ?? orig.thingLow) : undefined
      return {
        id,
        parentId: c.parentId,
        cutKind: c.cutKind,
        charred: c.charred,
        per: c.per,
        size: (c.coarseHero ? [c.size[0] * c.per, c.size[1] * c.per, c.size[2] * c.per] : [...c.size]) as [number, number, number],
        ...(c.coarseHero ? {
          boxOff: [
            (c.off[0] - c.fineOriginInOrig[0]) * c.per,
            (c.off[1] - c.fineOriginInOrig[1]) * c.per,
            (c.off[2] - c.fineOriginInOrig[2]) * c.per,
          ] as [number, number, number],
        } : {}),
        texOffset: [...c.texOffset] as [number, number, number],
        piece: c.piece,
        ...(orig && ob ? {
          hulkWheels: {
            size: orig.coarseSize,
            low: orig.thingLow,
            bornLow: [ob[0] + c.off[0], ob[1] + c.off[1], ob[2] + c.off[2]] as [number, number, number],
            motor: orig.motor,
            wheelProfile: orig.wheelProfile,
          },
        } : {}),
      }
    })),
    forget() {
      ls.carvedBodies.clear()
      ls.pendingSelfClips.clear()
      for (const c of ls.chunkSkins.values()) { c.piece.destroy(); c.cabinPiece?.destroy() }
      ls.chunkSkins.clear()
      for (const [id, orig] of ls.origSkins) ls.releaseHero(id, orig)
      ls.origSkins.clear()
      ls.origBorns.clear()
      ls.wrecks.clear()
      ls.smolderingWrecks.clear()
      ls.lampClock = 0
      ls.rimSparkAcc = 0
      if (ls.riding) ls.mount(null)
      ls.left = null
      ls.dismountSuppressed = false
      for (const thing of ls.things) { thing.alive = false; ls.unwear(thing) }
      ls.things.length = 0; ls.struck.length = 0; ls.near = null; ls.reach(null)
      for (const w of ls.waiting.splice(0)) w.done({ ...w.making, id: 0, alive: false })
    },
    asleep: (thing) => thing.toldAt !== undefined && ls.advanced > thing.toldAt,
    heard(answer, told) {
      const placing = ls.awaitingDrivePose
      const brokeSet = ls.brokeSetScratch
      brokeSet.clear()
      for (let i = 0; i < told.broke.length; i++) brokeSet.add(told.broke[i])
      const clips = told.skinClips
      const hasClips = Boolean(clips && clips.length > 0)
      const selfSkinClips = ls.selfSkinClipsScratch
      if (selfSkinClips.size) selfSkinClips.clear()
      if (hasClips && clips) {
        for (let i = 0; i < clips.length; i++) {
          const clip = clips[i]
          if (clip.childId === clip.parentId && ls.origSkins.has(clip.parentId)) selfSkinClips.set(clip.childId, clip)
        }
      }
      // A thing cut and living on is born again under its own id, told as carved (#332): drawn on, its fine look
      // stays mounted and is clipped locally via SKIN_CLIP (#584) when origSkins has the parent's skin, falling back
      // to `cut()` for legacy coarse-only vehicles (`riding.mjs`). Notice `carvedBodies` is ALWAYS updated so
      // `alive.carved(t)` accurately triggers street.ts parked-slot release on cleave.
      for (const born of told.born) {
        if (!born.carved) {
          if (!ls.origBorns.has(born.id)) ls.origBorns.set(born.id, [born.low[0], born.low[1], born.low[2]])
          ls.carvedBodies.delete(born.id)
          continue
        }
        const thing = ls.things.find((t) => t.id === born.id), previous = ls.carvedBodies.get(born.id)
        ls.carvedBodies.set(born.id, born.low)
        if (!thing) continue
        // Sculpted cars stay on their mesh renderer with rest-box crash coordinates; never drop looks or shift fine dents (#2166).
        if (isSculptedThing(thing)) continue
        if (ls.looks.has(thing) && selfSkinClips.has(born.id)) continue
        const part = ls.looks.get(thing)?.[0]
        if (previous || part) {
          const offset: [number, number, number] = [0, 0, 0]
          for (let a = 0; a < 3; a++) offset[a] = (previous?.[a] ?? (thing.low[a] + (part?.low[a] ?? 0))) - born.low[a]
          ls.dents.reframeVehicle(ls.dentId(thing, 0), part ? 1 / part.per : 1, offset)
        }
        if (!previous) ls.cut(thing)
      }
      if (answer.spawned !== undefined && !told.figures.length) {
        const next = ls.waiting.shift()
        if (next) {
          const m = next.making, thing: Thing = { ...m, id: answer.spawned, alive: answer.spawned > 0, seat: m.seats?.[0] ? [m.seats[0][0] - m.size[0] / 2, m.seats[0][1] - m.size[1] / 2, m.seats[0][2] - m.size[2] / 2] : undefined }
          if (thing.alive) {
            // Hard tier cap on ambient street vehicles (#255): counts and retires ONLY ambient traffic/parked
            // cars (never kept, summoned, or owned vehicles, and never one the player is in or near).
            const maxAmbient = ls.o.maxAmbient ?? BUDGET.maxLiving
            while (!ls.o.world && thing.ambient) {
              const riderAt = ls.riding ? ls.where(ls.riding) : null
              const bodyAt = !riderAt ? ls.o.body?.() : null
              const playerCell: [number, number] = riderAt ? [riderAt.at[0], riderAt.at[2]] : bodyAt ? [bodyAt[0], bodyAt[2]] : [ls.o.pose.x * ls.M, ls.o.pose.z * ls.M]
              const victim = pickAmbientVictim(ls.things, { maxAmbient, riding: ls.riding, near: ls.near, playerCell, where: ls.where })
              if (!victim) break
              ls.o.send({ vanish: victim.id })
              victim.alive = false
              victim.retired = true
              ls.things.splice(ls.things.indexOf(victim), 1)
              ls.unwear(victim)
              victim.fine = undefined
              victim.finePending = undefined
              if (ls.near === victim) { ls.near = null; ls.reach(null) }
              ls.o.piece(victim.id)?.destroy()
              ls.o.dropped?.(victim.id)
              ls.smolderingWrecks.delete(victim.id)
              ls.maybePruneOrigSkin(victim.id)
            }
            ls.things.push(thing)
            const toWearParts = (fine: readonly Fine[]) => fine.flatMap((f) => {
              const kinds = kindsOf(f)
              return kinds ? [{ kinds, size: f.size, per: f.per, low: f.low, detail: f.detail, surface: f.surface, ...(f.wheelProfile ? { wheelProfile: f.wheelProfile } : {}), ...(f.carvedFallback ? { carvedFallback: f.carvedFallback } : {}), ...(f.kit ? { kit: f.kit } : {}) }] : []
            })
            const parts = toWearParts(m.fine ?? [])
            if ((thing.hero || thing.coarseMesh) && ls.o.look) ls.wearHero(thing)
            else if (parts.length) ls.wear(thing, parts)
            else if (m.finePending) {
              void m.finePending.then((fine) => {
                if (!thing.alive || !ls.things.includes(thing)) return
                thing.finePending = undefined
                if (!fine?.length || ls.isCarved(thing)) { ls.pendingDents.delete(thing); return }
                thing.fine = fine
                ls.wear(thing, toWearParts(fine), true)
              }, () => {
                thing.finePending = undefined
                ls.pendingDents.delete(thing)
              })
            } else if (m.cells.length) {
              thing.cabin = fitCabin(m.size, m.motor.front, m.seats, m.eye, [{ kinds: m.cells, size: m.size, per: 1, low: [0, 0, 0] }])
            }
          }
          next.done(thing)
        }
      }
      // Process fine-skin clips / breakaway panels / charred wreck hulks BEFORE `told.broke` clears parent `looks`/`dents` (#584).
      // Capture pre-tick parent skin references before `childId === parentId` clips mutate `w.kinds` so split islands
      // (cutKind <= 3) in the same batch still extract their voxels while preserving earlier ticks' panel/glass loss.
      const preTickSkins = ls.preTickSkinsScratch
      if (preTickSkins.size) preTickSkins.clear()
      const preTickCoarse = new Map<number, { readonly grid: CoarseOccupancyGrid; readonly heroPlanes: readonly HeroPlane[]; readonly deform?: DeformState }>()
      const activeCoarseSource = new Map<number, { readonly grid: CoarseOccupancyGrid; readonly heroPlanes: readonly HeroPlane[]; readonly deform?: DeformState }>()
      if (hasClips && clips) for (const clip of clips) {
        if (clip.childId !== clip.parentId && clip.cutKind <= 3) {
          const orig = ls.origSkins.get(clip.parentId)
          if (orig?.coarseHero) {
            if (!preTickCoarse.has(clip.parentId)) {
              const shift = ls.fineShiftOf(orig, clip.parentId)
              const pt = ls.things.find((t) => t.id === clip.parentId)
              const pw = pt && ls.looks.get(pt)?.[0]
              const srcLive = pw?.coarseLive
              preTickCoarse.set(clip.parentId, {
                grid: srcLive ?? { kinds: pw?.kinds ?? orig.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] },
                heroPlanes: pw?.heroPlanes ? [...pw.heroPlanes] : [],
                deform: pt ? ls.dents.get(ls.dentId(pt, 0)) : undefined,
              })
            }
            continue
          }
          if (!preTickSkins.has(clip.parentId)) {
            const pt = ls.things.find((t) => t.id === clip.parentId)
            const pw = pt && ls.looks.get(pt)?.[0]
            if (pw) preTickSkins.set(clip.parentId, { kinds: pw.kinds, surface: ls.ensureWornSurface(clip.parentId, pw) })
          }
        }
      }
      if (hasClips && clips) for (const clip of clips) {
        // Record breakaway panel detachment on `Thing` directly so `looks: []` sculpted cars stay synced (#2166).
        const parsedPanel = parseDetachedPanelSkinClip(clip)
        if (parsedPanel?.role === 'parent') {
          const thing = ls.things.find((t) => t.id === clip.childId)
          if (thing) thing.detachedPanels = ((thing.detachedPanels ?? 0) | parsedPanel.panel.panelBit) & 0x3f
        }
        const bufferSelfClip = () => {
          if (!ls.pendingSelfClips.has(clip.parentId) && ls.pendingSelfClips.size >= 64) {
            const oldest = ls.pendingSelfClips.keys().next().value
            if (oldest !== undefined) ls.pendingSelfClips.delete(oldest)
          }
          const list = ls.pendingSelfClips.get(clip.parentId) ?? []
          if (list.length < 32) { list.push(clip); ls.pendingSelfClips.set(clip.parentId, list) }
        }
        const orig = ls.origSkins.get(clip.parentId)
        // (A sculpted car with a coarse mesh look has one of these too, and no mesh of its own to cut: its wreck goes there first.)
        if (ls.wrecks.hear(clip, brokeSet, Boolean(orig))) continue
        if (!orig || !ls.o.look) {
          if (clip.childId === clip.parentId && ls.o.look) bufferSelfClip()
          continue
        }
        const shift = ls.fineShiftOf(orig, clip.parentId)
        const plane = clipHeroPlane(clip, shift, orig.per)
        if (orig.coarseHero) {
          // Coarse 10 cm hero destruction path (#1141): zero 2.5 cm `clipFineSkin` scans and zero voxel remeshing.
          if (clip.childId === clip.parentId) {
            const thing = ls.things.find((t) => t.id === clip.childId)
            const w = thing && ls.looks.get(thing)?.[0]
            if (!thing || !w) { bufferSelfClip(); continue }
            if (clip.cutKind <= 3) {
              activeCoarseSource.set(clip.parentId, {
                grid: w.coarseLive ?? { kinds: w.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] },
                heroPlanes: w.heroPlanes ? [...w.heroPlanes] : [],
                deform: ls.dents.get(ls.dentId(thing, 0)),
              })
            }
            ls.applySelfSkinClip(thing, orig, w, clip)
            continue
          }
          const existing = ls.chunkSkins.get(clip.childId)
          if (existing) {
            const hasPrevGrid = existing.kinds.length === existing.size[0] * existing.size[1] * existing.size[2]
            const prevGrid: CoarseOccupancyGrid | undefined = hasPrevGrid
              ? { kinds: existing.kinds, size: existing.size, origin: [existing.off[0] - shift[0], existing.off[1] - shift[1], existing.off[2] - shift[2]] }
              : undefined
            if (clip.cutKind <= 3) {
              activeCoarseSource.set(clip.parentId, {
                grid: prevGrid ?? { kinds: orig.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] },
                heroPlanes: [...(existing.heroPlanes ?? [])],
                deform: existing.piece.deform,
              })
            }
            const remapped = remapCoarseClip(clip, shift, prevGrid)
            if (!remapped.anySolid) {
              existing.piece.destroy()
              existing.cabinPiece?.destroy()
              ls.chunkSkins.delete(clip.childId)
              ls.smolderingWrecks.delete(clip.childId)
              ls.maybePruneOrigSkin(existing.parentId)
              continue
            }
            existing.off = [clip.off[0], clip.off[1], clip.off[2]]
            existing.size = remapped.size
            existing.kinds = remapped.kinds
            existing.coarseCarved = true
            if (plane) {
              (existing.heroPlanes ??= []).push(plane)
              if (existing.piece.hero && !existing.piece.hero.planes.includes(plane)) existing.piece.hero.planes.push(plane)
            }
            updateHeroOccupancy(existing.piece, remapped.kinds, remapped.size, undefined, undefined, 1 / orig.per, remapped.origin)
            continue
          }
          if (clip.cutKind === 5 && clip.params[1] >= 0.5) continue
          const parentThing = ls.things.find((t) => t.id === clip.parentId)
          const parentWorn = parentThing && ls.looks.get(parentThing)?.[0]
          let heroPartMask: number | undefined
          if (clip.cutKind === 4) {
            const detachedBits = Math.round(clip.params[0])
            heroPartMask = (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.GLASS_FIXED) & ~detachedPanelsPartMask(detachedBits)) >>> 0
          } else if (clip.cutKind === 5) {
            const pMask = panelPartMask(Math.round(clip.params[0]))
            if (pMask !== 0) heroPartMask = pMask
          }
          const splitSrc = activeCoarseSource.get(clip.parentId) ?? preTickCoarse.get(clip.parentId)
          let coarseKinds: Uint16Array | undefined
          let coarseOrigin: [number, number, number] | undefined
          if (clip.cutKind <= 3) {
            const srcLive = parentWorn?.coarseLive
            const fallbackGrid: CoarseOccupancyGrid = srcLive
              ?? { kinds: parentWorn?.kinds ?? orig.kinds, size: orig.coarseSize, origin: [-shift[0], -shift[1], -shift[2]] }
            const remapped = remapCoarseClip(clip, shift, splitSrc?.grid ?? fallbackGrid)
            if (!remapped.anySolid) {
              ls.o.send({ vanish: clip.childId })
              const rawBody = ls.o.piece(clip.childId)
              if (rawBody) rawBody.cell = 0
              continue
            }
            coarseKinds = remapped.kinds
            coarseOrigin = remapped.origin
          }
          const piece = ls.o.look(ls.EMPTY_FINE_CELLS, orig.size, { smooth: false, meshOnly: true })
          piece.born.com = [0, 0, 0]
          piece.cell = 0
          piece.meshDrawn = true
          piece.lamps = [0, 0, 0, orig.front + 1]
          const isHulk = clip.cutKind === 4
          const isExplodedPanel = clip.cutKind === 5 && (brokeSet.has(clip.parentId) || clip.params[2] >= 0.5 || !ls.things.some((t) => t.id === clip.parentId && t.alive))
          const charred = isHulk ? 0.94 : isExplodedPanel ? 0.90 : 0
          piece.charred = charred
          piece.lampMask = [0, 0, 0, 0]
          if (isHulk) {
            piece.deform = ls.makeHulkDeform(parentThing ? ls.dents.get(ls.dentId(parentThing, 0)) : undefined, [0, 0, 0], orig.size, orig.per, orig.front)
          } else if (clip.cutKind <= 3) {
            const baseDef = splitSrc ? splitSrc.deform : (parentThing ? ls.dents.get(ls.dentId(parentThing, 0)) : undefined)
            piece.deform = ls.cloneDeform(baseDef, [0, 0, 0])
          }
          const inheritedPlanes = clip.cutKind <= 3 ? (splitSrc?.heroPlanes ?? []) : []
          const heroPlanes = plane ? [...inheritedPlanes, plane] : [...inheritedPlanes]
          const coarseLive = coarseKinds && coarseOrigin
            ? { kinds: coarseKinds, size: [clip.size[0], clip.size[1], clip.size[2]] as const, origin: coarseOrigin }
            : undefined
          ls.attachHero(piece, orig, clip.childId, clip.cutKind !== 4, heroPlanes, parentWorn?.piece.hero ?? ls.chunkSkins.get(clip.parentId)?.piece.hero, heroPartMask, isHulk, coarseLive)
          ls.chunkSkins.set(clip.childId, {
            coarseHero: true,
            heroPlanes,
            heroPartMask,
            parentId: clip.parentId,
            cutKind: clip.cutKind,
            charred,
            piece,
            kinds: coarseKinds ?? ls.EMPTY_FINE_CELLS,
            size: coarseKinds || clip.cutKind === 5 ? [clip.size[0], clip.size[1], clip.size[2]] : [...orig.coarseSize],
            per: orig.per,
            off: [clip.off[0], clip.off[1], clip.off[2]],
            texOffset: [0, 0, 0],
            fineOriginInOrig: [shift[0], shift[1], shift[2]],
            seenOnce: false,
            waitTicks: 0,
          })
          if (isHulk) {
            const f = FRONTS[orig.front], half = (orig.front < 2 ? orig.coarseSize[0] : orig.coarseSize[2]) * 0.5
            ls.smolderingWrecks.set(clip.childId, {
              age: 0,
              maxAge: 28,
              hoodFromCom: [f[0] * half * 0.68, orig.coarseSize[1] * 0.06, f[2] * half * 0.68],
            })
          }
          continue
        }
        if (clip.childId === clip.parentId) {
          const thing = ls.things.find((t) => t.id === clip.childId)
          const w = thing && ls.looks.get(thing)?.[0]
          if (!thing || !w) { bufferSelfClip(); continue }
          ls.applySelfSkinClip(thing, orig, w, clip)
          continue
        }
        const existing = ls.chunkSkins.get(clip.childId)
        if (existing) {
          const chunkShift: [number, number, number] = [
            shift[0] + existing.texOffset[0] / existing.per,
            shift[1] + existing.texOffset[1] / existing.per,
            shift[2] + existing.texOffset[2] / existing.per,
          ]
          const maskOffset: [number, number, number] = [clip.off[0] - chunkShift[0], clip.off[1] - chunkShift[1], clip.off[2] - chunkShift[2]]
          const ck = clip.cutKind <= 3 ? clip.cutKind : CUT_NONE
          const cp = clip.cutKind <= 3 ? ls.shiftCutParams(clip.cutKind, clip.params, chunkShift) : []
          const res = clipFineSkin({
            kinds: existing.kinds,
            size: existing.size,
            per: existing.per,
            surface: existing.surface,
            maskBits: clip.mask,
            maskOffset,
            maskSize: clip.size,
            cutKind: ck,
            cutParams: cp,
            crop: true,
          })
          if (res.kinds.length === 0 || ls.filledOf(res.kinds) === 0) {
            existing.piece.destroy()
            existing.cabinPiece?.destroy()
            ls.chunkSkins.delete(clip.childId)
            ls.smolderingWrecks.delete(clip.childId)
            ls.maybePruneOrigSkin(existing.parentId)
            continue
          }
          existing.off = [clip.off[0], clip.off[1], clip.off[2]]
          existing.texOffset = [existing.texOffset[0] + res.texOffset[0], existing.texOffset[1] + res.texOffset[1], existing.texOffset[2] + res.texOffset[2]]
          existing.fineOriginInOrig = [shift[0] + existing.texOffset[0] / existing.per, shift[1] + existing.texOffset[1] / existing.per, shift[2] + existing.texOffset[2] / existing.per]
          existing.kinds = res.kinds
          existing.size = res.size
          existing.surface = res.surface
          if (plane) (existing.heroPlanes ??= []).push(plane)
          ls.remeshPiece(existing.piece, res.kinds, res.size, res.surface, (p) => { existing.piece = p }, {
            texOffset: [...existing.texOffset] as [number, number, number],
            detailSpan: [...orig.size] as [number, number, number],
            croppedDetail: false,
            charred: existing.charred,
            lampMask: existing.piece.lampMask,
          })
          continue
        }
        if (clip.cutKind === 5 && clip.params[1] >= 0.5) continue
        const parentThing = ls.things.find((t) => t.id === clip.parentId)
        const parentWorn = parentThing && ls.looks.get(parentThing)?.[0]
        const snap = clip.cutKind <= 3 ? preTickSkins.get(clip.parentId) : undefined
        let curKinds: Uint16Array = clip.cutKind === 5 ? orig.kinds : (snap ? snap.kinds : parentWorn ? parentWorn.kinds : orig.kinds)
        let curSurface: Uint32Array | undefined = clip.cutKind === 5 ? ls.decodeOrigSurface(orig) : (snap ? snap.surface : parentWorn ? ls.ensureWornSurface(clip.parentId, parentWorn) : ls.decodeOrigSurface(orig))
        let heroPartMask: number | undefined
        if (clip.cutKind === 4) {
          const detachedBits = Math.round(clip.params[0])
          const detachedPartsMask = detachedPanelsPartMask(detachedBits)
          heroPartMask = (HERO_ALL_PARTS & ~(1 << HERO_PART_ID.GLASS_FIXED) & ~detachedPartsMask) >>> 0
          if (!orig.hero) {
            const boxes: [number, number, number, number, number, number][] = []
            for (let p = 0; p < 6; p++) {
              if ((detachedBits & (1 << p)) === 0) continue
              const rawBox = panelCoarseBox(orig.coarseSize, orig.front, p)
              boxes.push([
                rawBox[0] - shift[0], rawBox[1] - shift[1], rawBox[2] - shift[2],
                rawBox[3] - shift[0], rawBox[4] - shift[1], rawBox[5] - shift[2],
              ])
            }
            if (boxes.length > 0) {
              // One outside-air flood for every panel, none when this is the car's own skin (#958).
              const air = curKinds === orig.kinds ? (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)) : undefined
              const stripped = stripPanelsFromSkin(curKinds, orig.size, orig.per, curSurface, boxes, 0, air)
              curKinds = stripped.kinds
              curSurface = stripped.surface
            }
          }
          const noGlass = stripAllGlass(curKinds, orig.size, curSurface)
          if (orig.hero) {
            curKinds = noGlass.kinds
            curSurface = noGlass.surface
          } else {
            // Shear off fragile plastic exterior wing mirrors & roof shark-fin antenna on legacy voxel burned hulks (#584).
            const hulkKinds = Uint16Array.from(noGlass.kinds)
            const [hw, hh, hd] = orig.size
            const isFrontX = orig.front < 2
            const spanW = isFrontX ? hd : hw
            for (let y = Math.floor(hh * 0.44); y < hh; y++) {
              const isFinY = y >= Math.floor(hh * 0.90)
              const isMirrorY = y >= Math.floor(hh * 0.48) && y <= Math.ceil(hh * 0.72)
              if (!isFinY && !isMirrorY) continue
              for (let z = 0; z < hd; z++) {
                for (let x = 0; x < hw; x++) {
                  const across = isFrontX ? z : x
                  const distMid = Math.abs(across - spanW * 0.5)
                  if ((isFinY && distMid <= spanW * 0.08) || (isMirrorY && distMid >= spanW * 0.405)) {
                    hulkKinds[(y * hd + z) * hw + x] = 0
                  }
                }
              }
            }
            curKinds = hulkKinds
            curSurface = noGlass.surface
          }
        } else if (clip.cutKind === 5) {
          const panelIdx = Math.round(clip.params[0])
          const pMask = panelPartMask(panelIdx)
          if (pMask !== 0) heroPartMask = pMask
        }
        const maskOffset: [number, number, number] = [clip.off[0] - shift[0], clip.off[1] - shift[1], clip.off[2] - shift[2]]
        const ck = clip.cutKind <= 3 ? clip.cutKind : CUT_NONE
        const cp = clip.cutKind <= 3 ? ls.shiftCutParams(clip.cutKind, clip.params, shift) : []
        let res = clipFineSkin({
          kinds: curKinds,
          size: orig.size,
          per: orig.per,
          surface: curSurface,
          maskBits: clip.mask,
          maskOffset,
          maskSize: clip.size,
          cutKind: ck,
          cutParams: cp,
          crop: true,
        })
        if (clip.cutKind === 5 && res.kinds.length > 0) {
          const noGlass = stripAllGlass(res.kinds, res.size, res.surface)
          const shell = keepExteriorPanelShell(noGlass.kinds, res.size, noGlass.surface, {
            origKinds: orig.kinds,
            origSize: orig.size,
            texOffset: res.texOffset,
            maxDepth: 2,
            backingKind: 12 | (13 << 8),
            // The car's outside air as its look keeps it (its kit's, or found ahead by `tendPanes`), not flooded again (#958).
            origOutside: (orig.exteriorAir ??= cachedOutsideAir(orig.kinds, orig.size)),
          })
          res = { ...res, kinds: shell.kinds, surface: shell.surface }
        }
        if (res.kinds.length === 0 || ls.filledOf(res.kinds) === 0) {
          // A severed coarse-only nub (e.g. coarse tyre-pad footprint where fine wheel wells are carved out) has no
          // fine skin to display; vanish the orphan coarse body so raw charcoal blocks never drop beside smooth tires!
          ls.o.send({ vanish: clip.childId })
          const rawBody = ls.o.piece(clip.childId)
          if (rawBody) rawBody.cell = 0
          continue
        }
        const piece = ls.o.look(res.kinds, res.size, { smooth: true, surface: res.surface })
        piece.born.com = [0, 0, 0]
        piece.cell = 0
        if (orig.detail) piece.detail = orig.detail
        piece.texOffset = [...res.texOffset]
        piece.detailSpan = [...orig.size]
        piece.croppedDetail = false
        piece.lamps = [0, 0, 0, orig.front + 1]
        const isHulk = clip.cutKind === 4
        const isExplodedPanel = clip.cutKind === 5 && (brokeSet.has(clip.parentId) || clip.params[2] >= 0.5 || !ls.things.some((t) => t.id === clip.parentId && t.alive))
        const charred = isHulk ? 0.94 : isExplodedPanel ? 0.90 : 0
        piece.charred = charred
        // Detached chunks (`cutKind !== 0`, including severed front nose cones, breakaway panels, and burned hulks)
        // lose electrical power immediately (`lampMask = [0,0,0,0]`) so severed headlights never stay lit!
        piece.lampMask = [0, 0, 0, 0]
        if (isHulk) {
          // Clone any prior crash impacts AND add shallow blast roof/pillar buckling impacts via crash_field.rs (#584, #1147).
          piece.deform = ls.makeHulkDeform(parentThing ? ls.dents.get(ls.dentId(parentThing, 0)) : undefined, res.texOffset, res.size, orig.per, orig.front)
        }
        let cabinPiece: Piece | undefined
        let cabinPer: number | undefined
        let cabinOriginInOrig: [number, number, number] | undefined
        if (isHulk && orig.inside && !orig.hero) {
          const cabSurf = ls.decodeOrigSurface({ ...orig.inside, carveWheels: false })
          try {
            cabinPiece = ls.o.look(orig.inside.kinds, orig.inside.size, { smooth: true, surface: cabSurf })
          } finally {
            if (cabSurf) releaseBuffer(cabSurf.buffer)
          }
          cabinPiece.born.com = [0, 0, 0]
          cabinPiece.cell = 0
          cabinPiece.lamps = [0, 0, 0, orig.front + 1]
          cabinPiece.charred = 0.98
          cabinPiece.lampMask = [0, 0, 0, 0]
          if (parentThing) cabinPiece.deform = ls.cloneDeform(ls.dents.get(ls.dentId(parentThing, 1)), [0, 0, 0])
          cabinPer = orig.inside.per
          cabinOriginInOrig = [
            shift[0] + (orig.inside.low[0] - orig.low[0]),
            shift[1] + (orig.inside.low[1] - orig.low[1]),
            shift[2] + (orig.inside.low[2] - orig.low[2]),
          ]
        }
        const heroPlanes = plane ? [plane] : []
        // look() creates the stock mesh. The renderer sorts hero-filtered
        // faces lazily on first draw, after the rest offset and planes are set.
        ls.attachHero(piece, orig, clip.childId, clip.cutKind !== 4, heroPlanes, parentWorn?.piece.hero ?? ls.chunkSkins.get(clip.parentId)?.piece.hero, heroPartMask, isHulk)
        ls.chunkSkins.set(clip.childId, {
          heroPlanes,
          heroPartMask,
          parentId: clip.parentId,
          cutKind: clip.cutKind,
          charred,
          piece,
          ...(cabinPiece ? { cabinPiece, cabinPer, cabinOriginInOrig } : {}),
          kinds: res.kinds,
          size: res.size,
          surface: res.surface,
          per: orig.per,
          off: [clip.off[0], clip.off[1], clip.off[2]],
          texOffset: [...res.texOffset],
          fineOriginInOrig: [shift[0] + res.lowDelta[0], shift[1] + res.lowDelta[1], shift[2] + res.lowDelta[2]],
          seenOnce: false,
          waitTicks: 0,
        })
        if (isHulk) {
          const f = FRONTS[orig.front], half = (orig.front < 2 ? orig.coarseSize[0] : orig.coarseSize[2]) * 0.5
          ls.smolderingWrecks.set(clip.childId, {
            age: 0,
            maxAge: 28,
            hoodFromCom: [f[0] * half * 0.68, orig.coarseSize[1] * 0.06, f[2] * half * 0.68],
          })
        }
      }
      for (const g of told.gone) ls.pendingSelfClips.delete(g.id)
      for (const id of told.broke) {
        ls.carvedBodies.delete(id)
        ls.pendingSelfClips.delete(id)
        ls.smolderingWrecks.delete(id)
        ls.wrecks.drop(id)
        const brokenChunk = ls.chunkSkins.get(id)
        if (brokenChunk) {
          brokenChunk.piece.destroy()
          brokenChunk.cabinPiece?.destroy()
          ls.chunkSkins.delete(id)
          ls.maybePruneOrigSkin(brokenChunk.parentId)
        }
        const thing = ls.things.find((t) => t.id === id)
        if (!thing) {
          ls.maybePruneOrigSkin(id)
          continue
        }
        // Broken: it lives no more, and whoever rode it is on their own feet where it broke — tell them why (#364).
        thing.alive = false
        ls.things.splice(ls.things.indexOf(thing), 1)
        ls.unwear(thing)
        ls.maybePruneOrigSkin(id)
        if (ls.riding === thing) {
          ls.mount(null)
          ls.tellWrecked(thing)
        }
      }
      if (ls.riding) {
        const id = ls.riding.id
        let spoke = false
        for (const w of told.wheels ?? []) if (w.id === id) { hearTyres(ls.tyres, w.words); spoke = true }
        const asleep = !spoke && answer.step && !told.live.some((l) => l.id === id)
        if (asleep) restTyres(ls.tyres)
        // The tyres are told with every answer that moved it, here or in a shared world. One that moved nothing (slow motion) says nothing of a scrape either.
        // Once it says nothing for long (a pilot has the wheel, a shared world has gone quiet), what it said last is over (frame.ts).
        if (spoke || asleep) { hearScrape(ls.scrape, told.scrapes, id); ls.unheard = asleep ? -Infinity : 0 }
      }
      const moved = !answer.step ? 0 : answer.steps !== undefined ? answer.steps / 120 : answer.steppedSeconds ?? 0
      if (moved > 0) ls.advanced++
      for (const state of told.live) {
        const thing = ls.things.find((t) => t.id === state.id)
        if (thing) {
          thing.toldAt = ls.advanced
          const repairChanged = thing.state?.needsRepair !== state.needsRepair
          thing.state = state
          if (thing === ls.riding && answer.step) ls.awaitingDrivePose = false
          if (thing === ls.riding) ls.roadPulse = Math.max(ls.roadPulse, state.roadPulse ?? 0)
          if (thing === ls.riding && repairChanged) ls.syncRepairBtn()
          // A rolling vehicle's LIVE frame is [steer_rad, 0, 0, 1] (#333); anything else is a real turn (a body
          // given its own down), whose x is not a steering angle.
          const f = state.frame
          if (thing.motor.feet.length > 0 && !(thing.motor.steer === 0 && thing.motor.upright > 0) && f[1] === 0 && f[2] === 0 && f[3] === 1) {
            setVehicleSteer(state.id, f[0])
          }
        }
      }
      // The car its driver left rolling: at rest, or asleep (not told of at all), whatever moves it next is not the player's
      // doing. By the solver's own time, since it can be a second behind the picture.
      const { left } = ls
      if (left && moved > 0) {
        const at = told.live.find((l) => l.id === left.id)
        ls.leftStill = at && Math.max(Math.abs(at.speed), at.horizontalSpeed ?? 0) >= LEFT_STILL ? 0 : ls.leftStill + moved
        if (!at || !left.alive || ls.leftStill > 1) ls.left = null
        else if (!at.wrecked && left.motor.feet.length && !left.motor.lift) {
          // A drive command expires after one solver second. Keep the handbrake on while rolling,
          // without asking for reverse or waking a parked car. Mount, pilot and place clear left.
          ls.leftBrakeIn -= moved
          if (!ls.leftStill && ls.leftBrakeIn <= 0) {
            ls.tell(left, 0, 0, 1)
            ls.leftBrakeIn = 0.25
          }
        }
      }
      // The hardest blow each vehicle wearing a look took in this answer (#37): the core tells a pair's meeting each
      // step, and one crash is several of them.
      let hardest: Map<Thing, Struck> | null = null
      // What the ridden one took (#2017): its hardest blow of this answer, and one answer to it. `crashFeel` at 0 goes by how
      // fast the two were closing, for every meeting told, as before.
      const felt = ls.tune.crashFeel >= 0.5
      let blow: Struck | null = null, took = BLOW_FROM
      // (`all` is how hard the whole of it was: a pulse takes the place of the one before, where shakes and sparks add up.)
      // (What an answer tells that was on its way when the car was put somewhere may be the old place's: felt and heard, but the eye, new there, stays still.)
      const still = placing && ls.tune.chaseJolt > 0
      const answerCrash = (s: Struck, hit: number, push?: readonly [number, number], all = hit) => {
        if (!still) ls.cam.shake(hit * 0.032)
        if (ls.inside) ls.cabin.jolt('hit', hit, push)
        ls.o.fx?.sparks(s.at, hit)
        ls.o.input.pulse?.('crash', all)
      }
      for (const s of told.struck) {
        ls.struck.push(s)
        if (ls.struck.length > 64) ls.struck.shift()
        // A person on foot (local figure or remote multiplayer ghost) bumping into a car must never dent bodywork or throw metallic sparks/crash debris.
        const involvesPerson = (s.flags & 24) !== 0 || !!ls.o.person?.(s.a) || (s.b !== 0 && !!ls.o.person?.(s.b))
        if (ls.riding && (s.a === ls.riding.id || s.b === ls.riding.id) && (s.flags & 3) !== 0 && !involvesPerson) {
          if (!felt) { if (s.speed > 18) answerCrash(s, Math.min(1, s.speed / 120)) }
          else if (blowTo(s, ls.riding.id) > took) { blow = s; took = blowTo(s, ls.riding.id) }
        }
        if (involvesPerson || s.speed < DENTS_FROM) continue
        for (const id of [s.a, s.b]) {
          const thing = id ? ls.things.find((t) => t.id === id) : undefined
          if (!thing || (thing.controls ?? 'drive') !== 'drive' || (!ls.looks.has(thing) && !thing.fine?.length && !thing.kept?.length && !thing.finePending && !isSculptedThing(thing))) continue
          hardest ??= new Map()
          if ((hardest.get(thing)?.speed ?? 0) < s.speed) hardest.set(thing, s)
        }
      }
      if (blow && ls.riding) {
        const rot = told.moves.find((m) => m.id === ls.riding!.id)?.rot ?? ls.where(ls.riding)?.rot
        // A crash may load up over some steps, a bumper first and then the car behind it. Within five frames of the first
        // of it a harder one raises the answer to what it should be, and is no second one. (Off another wall it is.)
        const id = ls.riding.id, other = blow.a === id ? blow.b : blow.a, hit = blowForce(took), way = changeOf(blow, id, 1) ?? [0, 0, 0]
        ls.crashes = ls.crashes.filter((c) => ls.frameCount - c.frame <= ONE_BLOW)
        const last = ls.crashes.find((c) => moreOf(c, id, other, way, blow!.at)), before = last?.hit ?? 0
        if (hit > before) {
          const more = took - (last?.took ?? 0)
          // (Up off the road is what the wheels may have told as a landing already; up off something else is its own.)
          if (!still) ls.cam.jolt([way[0] * more, other === 0 && way[1] > 0 ? ls.raised(way[1] * took) : way[1] * more, way[2] * more])
          answerCrash(blow, hit - before, rot && pushOn(blow, id, turned(rot, FRONTS[ls.riding.motor.front] ?? FRONTS[0]), turned(rot, [0, 1, 0])), hit)
          if (last) { last.hit = hit; last.took = took } else ls.crashes.push({ id, other, way, at: [...blow.at], frame: ls.frameCount, hit, took })
        }
      }
      if (hardest) for (const [thing, s] of hardest) {
        const cracked = Math.max(...(ls.dents.get(ls.dentId(thing, 0))?.glassCrack ?? [0]))
        ls.dent(thing, s, told.moves.find((m) => m.id === thing.id))
        const hard = felt ? blowTo(s, thing.id) : s.speed
        if (hard >= CRASH_FROM && !ls.reducedMotion.matches) {
          const hit = felt ? blowForce(hard) : Math.min(1, hard / 120)
          // The ridden one already threw its sparks above.
          if (thing !== ls.riding) ls.o.fx?.sparks(s.at, hit)
          ls.o.fx?.crash?.(s.at, hit, s.a === thing.id ? s.kindA : s.kindB, Math.max(...(ls.dents.get(ls.dentId(thing, 0))?.glassCrack ?? [0])) > cracked + 0.05, ls.panelHeatAt(thing, s.at))
        }
      }
      if (answer.repaired !== undefined) {
        const thing = ls.things.find((t) => t.id === answer.repaired)
        if (thing) ls.repairLook(thing)
      }
    },
    damage: (thing) => ls.dents.get(ls.dentId(thing, 0)) ?? null,
    hit(thing, worldHit, worldNormal, speed, push = 4000, by) {
      // A bus, or a car whose body has yet to come, throws the ridden one back by itself: the core has no crash to tell.
      const took = by ? Math.hypot(...by) : 0
      if (by && thing === ls.riding && thing.alive && ls.tune.crashFeel >= 0.5 && took > BLOW_FROM) {
        const rot = ls.where(thing)?.rot, hit = blowForce(took)
        // (The eye outside was not moved by one before, and with the tuner's crash camera at 0 is not.)
        if (ls.tune.chaseJolt > 0) { ls.cam.shake(hit * 0.032); ls.cam.jolt(by) }
        if (ls.inside) ls.cabin.jolt('hit', hit, rot && inFrame([by[0] / took, by[1] / took, by[2] / took], turned(rot, FRONTS[thing.motor.front] ?? FRONTS[0]), turned(rot, [0, 1, 0])))
        ls.o.input.pulse?.('crash', hit)
      }
      if (!thing.alive || speed < DENTS_FROM || (thing.controls ?? 'drive') !== 'drive') return
      const cracked = Math.max(...(ls.dents.get(ls.dentId(thing, 0))?.glassCrack ?? [0]))
      ls.applyDent(thing, worldHit, worldNormal, speed, push, undefined)
      if (speed >= CRASH_FROM && !ls.reducedMotion.matches) {
        const strength = Math.min(1, speed / 120)
        ls.o.fx?.sparks(worldHit, strength)
        ls.o.fx?.crash?.(worldHit, strength, 12, Math.max(...(ls.dents.get(ls.dentId(thing, 0))?.glassCrack ?? [0])) > cracked + 0.05, ls.panelHeatAt(thing, worldHit))
      }
    },
    hitGlass(thing, worldHit, worldNormal, rayOrigin, rayDir) {
      return ls.applyBulletGlass(thing, worldHit, worldNormal, rayOrigin, rayDir)
    },
    repair: (thing) => ls.repairCar(thing),
    refit: (thing, wear) => ls.repairCar(thing, wear),
}
  return __methods
}
