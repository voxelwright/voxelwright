// What is left of a car a blast broke (#2590). The core makes one hulk of it, a few panels thrown off and, if it is cut
// again, loose pieces, and tells each as a body with a `SKIN_CLIP`. A sculpted car has no voxel skin to cut those from,
// so they were drawn as the bare 10 cm cells they collide with, in clean paint. Here the hulk and the
// panels are the car's own mesh again, burnt and crumpled from the side the blast was on, and the rest are dark scraps.
// The bodies stay the core's: nothing here moves one, and the maps are empty when there is no wreck.
import { HERO_ALL_PARTS } from "../../../engine/page/hero-limits.mjs"
import { huskStreet, type HuskCarPose } from "../../../engine/page/husk-car.ts"
import type { HuskPaintOverride } from "../../../engine/page/husk-materials.ts"
import { pushCrashImpact, type DeformState } from "../../../engine/page/crash-field.ts"
import { freshDamageSnapshot, panelPartMask } from "../../../engine/page/vehicle-damage.ts"
import { computeSculptedHiddenMask, isSculptedCarId, sculptedCrashRestBox } from "../../../engine/page/vehicle-damage-map.ts"
import type { SkinClip } from "../../../engine/page/told.ts"
import { FRONTS, controlsOf, type Living, type Motor, type Thing } from "../../../engine/page/living/types.ts"
import type { WheelProfile } from "../../../engine/page/wheel-carve.ts"
import { isSculptedThing, sculptedPoseDamageFields, type LivingShared } from "./state.ts"

type V3 = [number, number, number]

/** How burnt each is, 0 to 1: the hulk burnt out, a panel flew out of the fire, a scrap is soot on what colour it had. */
const HULK_CHAR = 0.94, PANEL_CHAR = 0.88, SCRAP_CHAR = 0.9
/** How long a wreck burns and then smokes (seconds), as an older car's does. */
const SMOULDERS = 28
/** A hulk cut down below this share of the box it had is no longer the shape of the car. */
const STILL_THE_CAR = 0.5
/** How hard the blast's side is struck (cells a second, and the push of it): in the middle, and on both sides of that. */
const BLAST_BLOW = 150, BLAST_BLOW_BESIDE = 105, BLAST_PUSH = 9000
/** How long a car that was taken off the list before its breaking was told is remembered (frames). */
const EXPECTED_FOR = 240
/** And one the world told of, whose pieces may still be on their way to a page that joins (frames). */
const TOLD_FOR = 7200

/** The car as it was when it broke: every piece of it is drawn from this one record. */
interface LostCar {
  readonly modelId: string
  readonly size: V3
  readonly low: V3
  readonly motor: Motor
  readonly front: 0 | 1 | 2 | 3
  readonly wheelProfile?: WheelProfile
  readonly paint: HuskPaintOverride
  readonly detachedPanels: number
  readonly detachedWheels: number
  readonly hullCrush?: readonly number[]
  /** Its dents from before, then the blast's. One for the hulk and its panels, so that the crash grid is built once. */
  readonly deform: DeformState
}

interface Remnant {
  /** `scrap`: drawn as its cells, dark, for the mesh cannot be cut to its shape. */
  as: 'hulk' | 'panel' | 'scrap'
  readonly parentId: number
  readonly cutKind: number
  readonly charred: number
  /** What the core said of it: the panels off a hulk, or which panel this one is; and which way the blast stood from the car. */
  readonly said: number
  readonly blast: V3
  /** The parts of the mesh it is. */
  partMask: number
  /** The box it was made with (cells), and whether it has been cut too small since to be the car. */
  readonly box: number
  cutDown: boolean
  seenOnce: boolean
  waitTicks: number
}

export interface SculptedWrecks {
  /** Takes one of the core's cuts, or says it is not one of these. Before the broken car leaves `things`. `skinned`: the car keeps a
   * skin that can be cut (`origSkins`), so if it is no sculpted one its pieces are drawn from that. */
  hear(clip: SkinClip, broke: ReadonlySet<number>, skinned?: boolean): boolean
  /** A car is leaving the list before the core's word of its breaking may have come: what its wreck will need is kept for a while. */
  expect(thing: Thing): void
  /** A shared world says what a broken car was, to a page that came after it broke: what it drew as dark cells is the car's wreck from now on. */
  tell(wreck: unknown): void
  /** Once a frame: keeps each body dark, and forgets those that are gone. */
  follow(): void
  poses(id: string, out: HuskCarPose[]): void
  needs(eye: readonly number[], out: Map<string, number>): void
  chunks(out: ReturnType<Living['chunks']>): ReturnType<Living['chunks']>
  drop(id: number): void
  clear(): void
  readonly size: number
}

/** Burnt paint: soot, with a little of its own colour left. */
const burntPaint = (own?: HuskPaintOverride | null): HuskPaintOverride => {
  const c = own?.color ?? [0.12, 0.11, 0.1]
  return {
    color: [0.022 + c[0] * 0.09, 0.02 + c[1] * 0.09, 0.019 + c[2] * 0.09],
    finish: { roughness: 0.92, metallic: 0, clearcoat: 0, flake: 0 },
  }
}

/**
 * Crumples the side the blast stood on: one blow where the line from the middle of the car leaves its box, and a lighter
 * one to each side. `to` points from the car at the blast, in the car's own axes; one from straight above has no side.
 */
export function crumpleTowards(deform: DeformState, size: readonly number[], to: readonly [number, number, number]): number {
  const flat = Math.hypot(to[0], to[2])
  if (!(flat > 0.2)) return 0
  const dx = to[0] / flat, dz = to[2] / flat, hx = size[0] / 2, hz = size[2] / 2
  const reach = 1 / Math.max(Math.abs(dx) / hx, Math.abs(dz) / hz)
  const alongX = Math.abs(dx) / hx < Math.abs(dz) / hz
  const within = (v: number, most: number) => Math.max(0, Math.min(most, v))
  for (const [beside, speed] of [[0, BLAST_BLOW], [-0.27, BLAST_BLOW_BESIDE], [0.27, BLAST_BLOW_BESIDE]] as const) {
    pushCrashImpact(deform, [
      within(hx + dx * reach + (alongX ? beside * size[0] : 0), size[0]),
      size[1] * 0.46,
      within(hz + dz * reach + (alongX ? 0 : beside * size[2]), size[2]),
    ], [-dx * 0.985, -0.17, -dz * 0.985], speed, BLAST_PUSH)
  }
  deform.revision++
  return 3
}

/** No car is longer than this many cells: a server that says so is not believed. */
const LARGEST = 400
const cornerOf = (v: unknown): V3 | null => (Array.isArray(v) && v.length === 3 && v.every(Number.isSafeInteger) ? [v[0], v[1], v[2]] : null)

export function createSculptedWrecks(ls: LivingShared): SculptedWrecks {
  const remnants = new Map<number, Remnant>()
  /** By the car's own body, which its pieces name for as long as they are about. */
  const cars = new Map<number, LostCar | null>()
  const expected = new Map<number, { thing: Thing; dents: DeformState | undefined; until: number }>()
  let frame = 0

  /** What the piece of a known car is drawn as. */
  const dress = (r: Remnant, car: LostCar) => {
    if (r.cutDown) return
    if (r.cutKind === 4) {
      r.as = 'hulk'
      r.partMask = computeSculptedHiddenMask({
        partMask: HERO_ALL_PARTS >>> 0, detachedPanels: (r.said & 0x3f) | car.detachedPanels, detachedWheels: car.detachedWheels, wrecked: true,
      }).partMask
    } else if (r.cutKind === 5 && (r.partMask = panelPartMask(r.said))) r.as = 'panel'
  }
  const lose = (parentId: number, blast: V3): LostCar | null => {
    const known = cars.get(parentId)
    if (known) return known
    const late = expected.get(parentId), thing = late?.thing ?? ls.things.find((t) => t.id === parentId)
    if (!thing || !isSculptedThing(thing)) return null
    expected.delete(parentId)
    const active = huskStreet()?.sculptedModels
    const modelId = isSculptedCarId(thing.husk?.id, active) ? thing.husk!.id : thing.modelId!
    const front = (thing.motor.front & 3) as 0 | 1 | 2 | 3
    const rest = sculptedCrashRestBox(thing.size, thing.coarseMesh, modelId)
    const deform = ls.makeHulkDeform(late ? late.dents : ls.dents.get(ls.dentId(thing, 0)), [0, 0, 0], rest.size, rest.per, front)
    crumpleTowards(deform, rest.size, blast)
    deform.burnt = 1
    const told = sculptedPoseDamageFields(thing)
    const car: LostCar = {
      modelId, size: [...thing.size], low: [...thing.low], motor: thing.motor, front, paint: burntPaint(thing.husk?.paint),
      detachedPanels: told.detachedPanels ?? 0, detachedWheels: told.detachedWheels ?? 0, deform,
      ...(thing.wheelProfile ? { wheelProfile: thing.wheelProfile } : {}),
      ...(told.hullCrush ? { hullCrush: [...told.hullCrush] } : {}),
    }
    cars.set(parentId, car)
    return car
  }
  const drop = (id: number) => {
    const gone = remnants.get(id)
    if (!gone) return
    remnants.delete(id)
    if (gone.cutKind === 4) ls.smolderingWrecks.delete(id)
  }
  /** Where a body's own middle is in the box of the car it came from. */
  const offOf = (car: LostCar, born: { readonly low: readonly number[]; readonly com: readonly number[] }): V3 =>
    [born.low[0] - car.low[0] + born.com[0], born.low[1] - car.low[1] + born.com[1], born.low[2] - car.low[2] + born.com[2]]

  return {
    hear(clip, broke, skinned = false) {
      if (clip.childId === clip.parentId) return false
      const box = clip.size[0] * clip.size[1] * clip.size[2]
      const had = remnants.get(clip.childId)
      if (had) {
        // Cut where it lies: the mesh stands for it while most of the car is there.
        if (!had.cutDown && box < had.box * STILL_THE_CAR) {
          had.cutDown = true
          had.as = 'scrap'
          ls.smolderingWrecks.delete(clip.childId)
        }
        return true
      }
      const isHulk = clip.cutKind === 4, flung = clip.cutKind === 5 && clip.params[1] < 0.5 && clip.params[2] >= 0.5
      const thing = ls.things.find((t) => t.id === clip.parentId)
      const blast: V3 = isHulk ? [clip.params[1], clip.params[2], clip.params[3]] : [0, 0, 0]
      let car: LostCar | null = null
      if (isHulk || flung) {
        car = lose(clip.parentId, blast)
        if (!car && skinned) return false
      } else if (!cars.has(clip.parentId) && !(thing && isSculptedThing(thing) && (clip.cutKind === 1 || broke.has(clip.parentId)))) {
        // A clean cut keeps its paint, and so does a panel a crash took off.
        return false
      }
      // Of a car this page knows nothing of (it came later, or its parts are another kind's), the pieces are burnt all the same.
      // (A car that lives on after a blast bit into it is no wreck yet: what it was is written down when it breaks.)
      if ((isHulk || flung) && !cars.has(clip.parentId)) cars.set(clip.parentId, car)
      const made: Remnant = {
        as: 'scrap', parentId: clip.parentId, cutKind: clip.cutKind, said: Math.round(clip.params[0]), blast, partMask: 0, box, cutDown: false, seenOnce: false, waitTicks: 0,
        charred: isHulk ? HULK_CHAR : flung ? PANEL_CHAR : SCRAP_CHAR,
      }
      if (car) dress(made, car)
      remnants.set(clip.childId, made)
      const burns = isHulk ? car ?? thing : undefined
      if (burns) {
        const f = FRONTS[burns.motor.front], half = (burns.motor.front < 2 ? burns.size[0] : burns.size[2]) * 0.5
        ls.smolderingWrecks.set(clip.childId, { age: 0, maxAge: SMOULDERS, hoodFromCom: [f[0] * half * 0.68, burns.size[1] * 0.06, f[2] * half * 0.68] })
      }
      return true
    },
    expect(thing) {
      if (cars.has(thing.id) || !isSculptedThing(thing)) return
      expected.set(thing.id, { thing: { ...thing }, dents: ls.cloneDeform(ls.dents.get(ls.dentId(thing, 0)), [0, 0, 0]), until: frame + EXPECTED_FOR })
    },
    tell(value) {
      const w = value as { body?: unknown; low?: unknown; size?: unknown; panels?: unknown; wheels?: unknown; controls?: unknown } | null
      const controls = controlsOf(w?.controls), low = cornerOf(w?.low), size = cornerOf(w?.size)
      if (!w || !controls?.husk || !low || !size?.every((v) => v > 0 && v <= LARGEST) || !Number.isSafeInteger(w.body)) return
      const id = w.body as number, bits = (v: unknown, most: number) => (Number.isInteger(v) ? (v as number) & most : 0)
      if (cars.get(id)) return
      const thing: Thing = {
        id, alive: false, name: '', cells: new Int32Array(0), size, low, motor: controls.motor, controls: controls.scheme,
        husk: controls.husk, modelId: controls.husk.id, detachedPanels: bits(w.panels, 0x3f),
        durableDamage: { ...freshDamageSnapshot(0), detached_wheels: bits(w.wheels, 0x0f) },
      }
      if (!isSculptedThing(thing)) return
      expected.set(id, { thing, dents: undefined, until: frame + TOLD_FOR })
      if (!cars.has(id)) return
      // (Its pieces came first, as they do for whoever joins: they were taken for a car nobody knows.)
      const its = [...remnants.values()].filter((r) => r.parentId === id), car = lose(id, its.find((r) => r.cutKind === 4)?.blast ?? [0, 0, 0])
      if (car) for (const r of its) dress(r, car)
    },
    follow() {
      if (!remnants.size && !cars.size && !expected.size) return
      frame++
      for (const [id, late] of expected) if (late.until < frame) expected.delete(id)
      for (const [id, r] of remnants) {
        const body = ls.o.piece(id)
        if (!body) {
          if (r.seenOnce || ++r.waitTicks > 4) drop(id)
          continue
        }
        r.seenOnce = true
        // (A body that is cut or burnt is made again under its id, with a new piece.)
        if (body.charred !== r.charred) body.charred = r.charred
      }
      for (const id of cars.keys()) {
        let about = false
        for (const r of remnants.values()) if (r.parentId === id) { about = true; break }
        if (!about) cars.delete(id)
      }
    },
    poses(id, out) {
      for (const [key, r] of remnants) {
        const car = r.as === 'scrap' ? null : cars.get(r.parentId)
        if (!car || car.modelId !== id) continue
        const body = ls.o.piece(key)
        if (!body) continue
        if (body.deform !== car.deform) body.deform = car.deform
        const front = car.front
        const same = {
          key, plate: null, pos: body.pos, rot: body.rot, size: car.size, off: offOf(car, body.born), hide: [body],
          lamps: [0, 0, 0, front + 1] as [number, number, number, number], paint: car.paint, partMask: r.partMask, shatteredGlass: 0xf, front,
        }
        out.push(r.as === 'panel' ? { ...same, loosePart: true } : {
          ...same, wrecked: true, detachedPanels: car.detachedPanels, tirePressure: FLAT, speedMps: 0, grounded: true,
          ...(car.hullCrush ? { hullCrush: car.hullCrush } : {}),
        })
      }
    },
    needs(eye, out) {
      for (const [key, r] of remnants) {
        const car = r.as === 'scrap' ? null : cars.get(r.parentId), at = car && ls.o.piece(key)?.pos
        if (!car || !at) continue
        const dist = Math.hypot(at[0] - eye[0], at[1] - eye[1], at[2] - eye[2])
        if (dist < (out.get(car.modelId) ?? Infinity)) out.set(car.modelId, dist)
      }
    },
    chunks(out) {
      for (const [id, r] of remnants) {
        const piece = ls.o.piece(id), car = cars.get(r.parentId)
        if (!piece || !car || r.as === 'scrap') continue
        const b = piece.born
        out.push({
          id, parentId: r.parentId, cutKind: r.cutKind, charred: r.charred, per: 1, size: [b.size[0], b.size[1], b.size[2]], texOffset: [0, 0, 0], piece,
          ...(r.as === 'hulk' ? { hulkWheels: { size: car.size, low: car.low, bornLow: [b.low[0], b.low[1], b.low[2]], motor: car.motor, ...(car.wheelProfile ? { wheelProfile: car.wheelProfile } : {}) } } : {}),
        })
      }
      return out
    },
    drop,
    clear() {
      for (const id of [...remnants.keys()]) drop(id)
      cars.clear()
      expected.clear()
    },
    get size() { return remnants.size },
  }
}

const FLAT: readonly number[] = [0, 0, 0, 0]
