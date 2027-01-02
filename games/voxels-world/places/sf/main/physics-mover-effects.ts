// Mover answer presentation & collision helpers extracted from `physics-bridge.ts` (#1883):
// invisible-hit audit, fast projectile-vs-street-car collision, settled/dust particle bursts, and GPU piece rebinding.
import { FURNITURE_ON } from '../../../../../engine/page/bay.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { HERO_SOOT } from '../../../../../engine/page/hero-constants.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { fallenFittings } from '../../../../../engine/page/fitting-wire.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import type { Went } from '../../../../../engine/page/main/types.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import type { Told } from '../../../../../engine/page/told.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { FellStats, MoverBridgeDeps, MoverProxy, V3 } from './physics-bridge-contract.ts'

/** Logs collisions against un-uploaded street furniture tiles or L0 sectors (#1613). Returns newly recorded hit count. */
export function auditInvisibleHits(
  told: Told,
  world: MoverBridgeDeps['world'],
  rideId: number,
  meId: number,
  tileSize: number,
  telemetry: Pick<Recorder, 'recordInvisibleHit'> | null,
): number {
  let count = 0
  for (const s of told.struck) {
    if (s.b !== 0 || s.speed < 15) continue
    if (s.a !== rideId && s.a !== meId) continue
    if ((s.flags & 4) !== 0 && FURNITURE_ON && !furniture.isTileUploaded(s.at[0], s.at[2], tileSize)) {
      count++
      const tx = Math.floor(s.at[0] / tileSize), tz = Math.floor(s.at[2] / tileSize)
      telemetry?.recordInvisibleHit(s.at, { kind: 'pole', speed: s.speed, tile: `${tx}_${tz}` })
    } else if (!world.isSectorReady(0, s.at[0], s.at[1], s.at[2])) {
      count++
      telemetry?.recordInvisibleHit(s.at, { kind: 'sector', speed: s.speed })
    } else if (
      world.isPredictedOpening(Math.floor(s.at[0]), Math.floor(s.at[1]), Math.floor(s.at[2]), s.kindB || 8)
      || world.isPredictedOpening(Math.round(s.at[0]), Math.round(s.at[1]), Math.round(s.at[2]), s.kindB || 8)
    ) {
      count++
      telemetry?.recordInvisibleHit(s.at, { kind: 'predicted_opening', speed: s.speed })
    }
  }
  if (FURNITURE_ON) {
    for (const f of told.felled) {
      if (!fallenFittings.owns(f) && !fallenTrees.owns(f) && !furniture.isTileUploaded(f.at[0], f.at[2], tileSize)) {
        count++
        const tx = Math.floor(f.at[0] / tileSize), tz = Math.floor(f.at[2] / tileSize)
        telemetry?.recordInvisibleHit(f.at, { kind: 'pole', tile: `${tx}_${tz}` })
      }
    }
  }
  return count
}

/** Per-instance fast projectile-vs-street-car raycast collider with zero module-level mutable scratch. */
export function createBallCarCollider() {
  const livingIdsScratch = new Set<number>()
  const ballCarHits = new WeakMap<Piece, Map<number, number>>()
  return (
    moving: Map<number, Piece>,
    went: WeakMap<Piece, Went>,
    stepped: number,
    stepDt: number,
    nowMs: number,
    aliveThings: readonly Thing[],
    streetLife: Pick<Street, 'raycast' | 'hitCar'>,
    policeFeat: Pick<PoliceFeature, 'onVehicleHit'> | null,
    debris: Crumbs,
    smoke: Puffs,
    far: Link | null,
    mover: MoverProxy,
  ): void => {
    const minStepSq = (150 * stepDt) ** 2
    livingIdsScratch.clear()
    for (let i = 0; i < aliveThings.length; i++) livingIdsScratch.add(aliveThings[i].id)
    for (const [id, piece] of moving) {
      if (piece.born.cells > 512 || livingIdsScratch.has(id)) continue
      const motion = went.get(piece)
      if (!motion?.hasFrom || motion.step !== stepped) continue
      const dx = motion.toPos[0] - motion.fromPos[0]
      const dy = motion.toPos[1] - motion.fromPos[1]
      const dz = motion.toPos[2] - motion.fromPos[2]
      const distSq = dx * dx + dy * dy + dz * dz
      if (distSq <= minStepSq || distSq >= 60 * 60) continue
      const dist = Math.sqrt(distSq)
      const dir: V3 = [dx / dist, dy / dist, dz / dist]
      const ballR = Math.max(2, Math.min(6, piece.born.size[0] * (piece.cell || 1) * 0.5))
      const carHit = streetLife.raycast(motion.fromPos, dir, dist + ballR)
      if (!carHit) continue
      let hitMap = ballCarHits.get(piece)
      if (!hitMap) ballCarHits.set(piece, hitMap = new Map())
      if (nowMs - (hitMap.get(carHit.id) ?? -9999) < 350) continue
      hitMap.set(carHit.id, nowMs)
      streetLife.hitCar(carHit.id, carHit.pos, dir, 'cannon', carHit.normal)
      policeFeat?.onVehicleHit(carHit.id, carHit.emergency === 'police', 'cannon', carHit.pos)
      debris.spark(carHit.pos, 14, { dir: carHit.normal, speed: 95, spread: 0.65, lasts: 0.4, size: 0.16 })
      smoke.paint(carHit.pos, [carHit.normal[0] * 14, carHit.normal[1] * 14 + 5, carHit.normal[2] * 14], [0.48, 0.46, 0.44], true)
      const vn = dir[0] * carHit.normal[0] + dir[1] * carHit.normal[1] + dir[2] * carHit.normal[2]
      if (vn < 0 && !far) {
        const speed = dist / stepDt
        const bounceSpeed = Math.min(220, speed * 0.45)
        const rx = dir[0] - 2 * vn * carHit.normal[0]
        const ry = dir[1] - 2 * vn * carHit.normal[1]
        const rz = dir[2] - 2 * vn * carHit.normal[2]
        const bouncePos: V3 = [
          carHit.pos[0] + carHit.normal[0] * (ballR + 0.5),
          carHit.pos[1] + carHit.normal[1] * (ballR + 0.5),
          carHit.pos[2] + carHit.normal[2] * (ballR + 0.5),
        ]
        const bounceVel: V3 = [rx * bounceSpeed, ry * bounceSpeed + 18, rz * bounceSpeed]
        piece.pos = bouncePos
        motion.hasFrom = false
        motion.toPos[0] = bouncePos[0]; motion.toPos[1] = bouncePos[1]; motion.toPos[2] = bouncePos[2]
        mover.postMessage({ pose: { id, pos: bouncePos, rot: [piece.rot[0], piece.rot[1], piece.rot[2], piece.rot[3]], vel: bounceVel, spin: [0, 0, 0] } } satisfies Ask)
      }
    }
  }
}

/** Moves settled `told.gone` pieces to `lying` and emits landing dust & rubble crumbs. */
export function emitSettledPieceEffects(
  gone: Told['gone'],
  moving: Map<number, Piece>,
  lying: { piece: Piece; shown: number }[],
  hue: (kind: number) => Float32Array,
  smoke: Puffs,
  debris: Crumbs,
): void {
  for (const { id } of gone) {
    const piece = moving.get(id)
    if (!piece) continue
    furniture.gone(id)
    fallenTrees.gone(id)
    moving.delete(id)
    lying.push({ piece, shown: 0 })
    // Dust of what it is made of, where it came to rest.
    const c = hue(piece.born.faces[1] >> 16), size = piece.born.size
    // Paler than the stuff itself, and as the screen shows it.
    if (piece.born.cells > 20) {
      smoke.dust(piece.pos, (size[0] + size[2]) / 4, Math.min(8, 2 + Math.round(piece.born.cells / 120)), [0.35 + 0.5 * c[0] ** 0.45, 0.35 + 0.5 * c[1] ** 0.45, 0.35 + 0.5 * c[2] ** 0.45])
      // And small bits of it, scattered round where it lies. They are for the eye only, and lie for most of a minute.
      debris.burst(piece.pos, (size[0] + size[2]) / 4, Math.min(10, 1 + Math.round(piece.born.cells / 70)), [c[0], c[1], c[2]], 0.9, 40, 0.45)
    }
  }
}

/** Emits material-specific dust, splinters, glass shards, and metal sparks for `told.dust`. */
export function emitToldDustEffects(
  dust: Told['dust'],
  alive: Pick<Living, 'chunks'>,
  moving: Map<number, Piece>,
  hue: (kind: number) => Float32Array,
  debris: Crumbs,
  smoke: Puffs,
  fell: FellStats,
  _struck?: Told['struck'],
  _rupture?: boolean,
): void {
  const hulks = alive.chunks().filter(chunk => chunk.cutKind === 4)
  let impactPuffs = 0
  let steelSparks = 0
  for (const d of dust) {
    const mat = d.kind & 15
    if (d.kind === (5 | (1 << 8))) {
      debris.dust(d.at, d.kind, d.amount, [0.88, 0.9, 0.92])
    } else if (mat === 11) {
      const nearHulk = hulks.some(chunk => {
        const at = moving.get(chunk.id)?.pos
        const radius = Math.max(...chunk.size) / chunk.per * .8
        return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
      })
      const c = hue(d.kind)
      const glassCol: [number, number, number] = nearHulk
        ? [0.14, 0.19, 0.22]
        : [0.55 + c[0] * 0.45, 0.65 + c[1] * 0.35, 0.72 + c[2] * 0.28]
      debris.burst(d.at, 1.4, Math.min(48, Math.max(10, d.amount * 3)), glassCol, 0.14, 1.8, 0.72, true)
    } else if (mat === 15) {
      debris.burst(d.at, 1.2, Math.min(28, Math.max(8, d.amount * 3)), [0.95, 0.90, 0.72], 0.12, 1.5, 0.7, true)
      if (steelSparks < 8) {
        steelSparks++
        debris.spark(d.at, Math.min(12, Math.max(4, d.amount * 2)), { speed: 75, lasts: 0.35, size: 0.14 })
      }
    } else {
      const nearHulk = hulks.some(chunk => {
        const at = moving.get(chunk.id)?.pos
        const radius = Math.max(...chunk.size) / chunk.per * .8
        return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
      })
      const c = hue(d.kind)
      const col: [number, number, number] = nearHulk ? [HERO_SOOT[0], HERO_SOOT[1], HERO_SOOT[2]] : [c[0], c[1], c[2]]
      if (mat === 10) {
        debris.burst(d.at, 1.3, Math.min(32, Math.max(6, d.amount * 3)), col, 0.24, 2.2, 0.55, 'splinter')
        if (impactPuffs < 6 && d.amount >= 2) {
          impactPuffs++
          smoke.paint(d.at, [0, 4, 0], [0.45 + 0.45 * col[0], 0.42 + 0.45 * col[1], 0.36 + 0.45 * col[2]], true)
        }
      } else if (mat === 12) {
        debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
        if (!nearHulk && steelSparks < 8) {
          steelSparks++
          debris.spark(d.at, Math.min(16, Math.max(6, d.amount * 3)), { speed: 95, lasts: 0.40, size: 0.15 })
        }
      } else if (mat === 2 || mat === 6 || mat === 7 || mat === 8 || mat === 9) {
        debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
        if (impactPuffs < 6) {
          impactPuffs++
          smoke.paint(d.at, [0, 3.5, 0], [0.42 + 0.45 * col[0] ** 0.5, 0.42 + 0.45 * col[1] ** 0.5, 0.42 + 0.45 * col[2] ** 0.5], true)
        }
      } else {
        debris.dust(d.at, d.kind, d.amount, col)
      }
    }
    fell.dust += d.amount
  }
}

/** Recreates GPU piece handles for surviving loose bodies after `device.lost` recovery (#1495). */
export function rebindSurvivingPieces(
  nextFalling: Pick<Pieces, 'add'>,
  moving: Map<number, Piece>,
  went: WeakMap<Piece, Went>,
): void {
  for (const [id, oldP] of moving) {
    if (!oldP.born) continue
    const nextP = nextFalling.add(oldP.born)
    nextP.pos = [oldP.pos[0], oldP.pos[1], oldP.pos[2]]
    nextP.rot = [oldP.rot[0], oldP.rot[1], oldP.rot[2], oldP.rot[3]]
    nextP.cell = oldP.cell
    nextP.skin = oldP.skin
    nextP.hero = oldP.hero
    nextP.opening = oldP.opening
    nextP.ghost = oldP.ghost
    nextP.meshDrawn = oldP.meshDrawn
    nextP.cellsCast = oldP.cellsCast
    nextP.unlit = oldP.unlit
    nextP.lamps = oldP.lamps
    nextP.parked = oldP.parked
    nextP.strobes = oldP.strobes
    nextP.deform = oldP.deform
    nextP.cracks = oldP.cracks
    nextP.lampMask = oldP.lampMask
    const w = went.get(oldP)
    if (w) { went.delete(oldP); went.set(nextP, w) }
    fallenTrees.rebind(id, nextP)
    moving.set(id, nextP)
  }
}
