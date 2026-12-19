// Reusable cell props in the measured room. Coordinates are in 10 cm cells from the door lane.
import { faces } from '../../../../../engine/page/fine.ts'
import { toWorld, type Bay } from '../garages.ts'
import { HERO_ALL_PARTS, HERO_PART_ID } from '../../../../../engine/page/hero-limits.mjs'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { PlayFeaturesDeps } from '../main/play-features.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import { quatMul, quatRotate, type Quat, type Vec3 } from '../../../../../engine/page/ragdoll-bridge.ts'
import type { Born } from '../../../../../engine/page/told.ts'

const steel = (colour: number) => 12 | (colour << 8)
const lamp = (colour: number) => 15 | (colour << 8)
const iron = steel(12), aluminium = steel(5), rubber = steel(15), brass = steel(51), gold = steel(50)
const cyan = lamp(140), white = lamp(2)

function shape(size: Vec3, cell: (x: number, y: number, z: number) => number, com = size.map(n => n / 2) as Vec3): Born {
  const [w, h, d] = size, cells = new Uint16Array(w * h * d)
  let i = 0, count = 0
  for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    const kind = cell(x, y, z)
    cells[i++] = kind
    if (kind) count++
  }
  return { id: 0, cells: count, size, com, low: [0, 0, 0], faces: faces(cells, size) }
}

function moduleCell(x: number, y: number, z: number) {
  // A truncated octahedron. Raised gold ribs and black gaskets cast a lip
  // over the recessed cyan windows, even when a face points at the camera.
  const a = Math.abs(x - 15), b = Math.abs(y - 15), c = Math.abs(z - 15)
  const far = Math.max(a, b, c), distance = a + b + c
  if (distance > 25) return 0
  const near = Math.min(a, b, c)
  if (distance >= 23 && (far >= 14 || near <= 1)) {
    if (far === 15 && !near && distance === 24) return white
    return far === 15 || distance === 25 ? gold : brass
  }
  if (far === 15 || distance > 23) return 0
  if (distance >= 21 && (far >= 12 || near <= 2)) return iron
  if (far === 14) return distance <= 17 ? white : distance >= 20 ? steel(141) : cyan
  if (distance === 23 && (far >= 11 || near <= 3)) return steel(140)
  return far <= 9 && near >= 6 ? white : cyan
}

export function baySpace({ fit, lane }: Bay) {
  const [x, z] = toWorld(fit, lane, 0)
  const yaw = Math.atan2(-fit.nx, -fit.nz)
  const rotation: Quat = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)]
  const point = (across: number, up: number, depth: number): Vec3 =>
    [x - across * fit.nz - depth * fit.nx, fit.floorYCells + 1 + up, z + across * fit.nx - depth * fit.nz]
  return { point, rotation }
}

export function bayProps(d: PlayFeaturesDeps, bay: Bay, toro: Thing | null) {
  const { point, rotation } = baySpace(bay)
  const props: Piece[] = []
  function add(born: Born, cell: number, at: Vec3) {
    const piece = d.falling.add(born, true)
    props.push(piece)
    piece.cell = cell
    piece.pos = at
    piece.rot = rotation
    return piece
  }
  const hidden = point(0, -80, 0)
  const width = bay.door.right - bay.door.left, sh = bay.door.high
  const leaf = shape([width * 2, 6, 3], (x, y, z) =>
    x === 2 || x === 2 * width - 3 ? iron : y === 0 ? rubber : y === 5 ? aluminium : z === 1 ? iron : steel(8))
  const slats = Array.from({ length: Math.ceil(sh / 3) }, () => add(leaf, 0, hidden))
  const rail = add(shape([width, 2, 2], (x, y) => y === 0 ? rubber : (x >> 2) % 2 ? brass : iron), 0, hidden)
  function shutter(closed: number) {
    const bottom = (1 - closed) * sh
    for (let i = 0; i < slats.length; i++) {
      const y = bottom + 1.5 + i * 3
      slats[i].pos = point(0, Math.min(y, sh - 1), 0)
      slats[i].cell = y < sh + 1.5 ? 0.5 : 0
    }
    rail.pos = point(0, bottom + 1, 0)
    rail.cell = closed > 0.01 ? 1 : 0
  }

  const core = add(shape([31, 31, 31], moduleCell), 0, hidden)
  const tray = add(shape([19, 2, 16], (x, y, z) => !y || !x || !z || x === 18 || z === 15 ? rubber : 0), 0, hidden)
  const stand = add(shape([24, 18, 17], (x, y, z) => {
    if (y > 15) return steel(8)
    if ((x < 3 || x > 20) && (z < 3 || z > 13)) return y < 3 ? rubber : iron
    return y === 4 ? aluminium : 0
  }), 0.5, point(-16, 4.5, 72))
  const body = add(shape([23, 10, 16], (x, y, z) => {
    if (y > 1 && x > 1 && x < 21 && z > 1 && z < 14) return 0
    if ((x < 3 || x > 19) && (z < 3 || z > 12)) return aluminium
    return y === 9 ? rubber : (x === 5 || x === 17) ? gold : iron
  }), 0.45, point(-16, 11.25, 72))
  const lid = add(shape([23, 3, 16], (x, y, z) =>
    !x || x === 22 || !z || z === 15 ? aluminium : y === 0 ? rubber : x === 5 || x === 17 ? gold : iron,
  [11.5, 0, 16]), 0.45, point(-16, 13.5, 75.6))
  const latch = add(shape([9, 4, 2], x => x < 2 || x > 6 ? gold : aluminium), 0, hidden)
  // The little phosphor terminal sits on the driver's-side worktop, by its key deck.
  const crt = add(shape([12, 17, 24], (x, y, z) => {
    if (y < 2 || x < 10 || y < 4 || y > 14 || z < 2 || z > 19) return y === 9 && z === 22 ? gold : iron
    if (y === 13 || z > 11 && z < 18 && y % 3 === 0) return cyan
    return steel(140)
  }), 0.43, point(-28, 14.8, 56))
  const keyboard = add(shape([7, 2, 21], (x, y, z) => !y ? iron : z % 2 && x % 2 ? z < 3 ? gold : steel(5) : rubber), 0.4, point(-24, 11.7, 56))

  // The real hood is its own tagged mesh part (`HERO_PART_ID.HOOD`). On legacy HMS1 hero meshes
  // fork the skin and rotate about the cowl; on HSK1 meshes clear the hood bit on `toro.partMask`
  // so `husk-street.ts` hides the hood range cleanly while exposing the frunk tray.
  const panel = toro ? d.alive.pieces(toro).worn.find(p => p.hero) : null
  const hero = panel?.hero, original = hero?.partMask, originalThingMask = toro?.partMask
  const renderer = d.getHeroRenderer(), mask = 1 << HERO_PART_ID.HOOD
  let hood: Piece | undefined
  function frunk(angle: number) {
    if (!toro || !angle) return
    if (panel && hero && renderer) {
      if (!hood) {
        const skin = renderer.forkSkin(hero.skin, 'bay-lid-' + toro.id, hero.skin.generation + 1)
        hood = add({ ...panel.born, com: [145.25, 25, 48] }, panel.cell, panel.pos)
        hood.hero = { skin, original: hero.original, front: hero.front, planes: [], partMask: mask, ejected: true,
          tint: hero.tint, paintMaterialId: hero.paintMaterialId }
        hero.partMask = ((original ?? HERO_ALL_PARTS) & ~mask) >>> 0
      }
      const diff = hood.born.com.map((a, i) => (a - panel.born.com[i]) * panel.cell) as Vec3
      const hinge = quatRotate(panel.rot, diff)
      hood.pos = panel.pos.map((n, i) => n + hinge[i]) as Vec3
      hood.rot = quatMul(panel.rot, [0, 0, Math.sin(angle / 2), Math.cos(angle / 2)])
    } else if (toro.husk) {
      toro.partMask = ((originalThingMask ?? HERO_ALL_PARTS) & ~mask) >>> 0
    } else return
    tray.pos = point(0, 5.6, 58.5)
    tray.cell = 0.43
  }
  function pack(closed: number) {
    const a = (1 - closed) * 0.89
    lid.rot = quatMul(rotation, [Math.sin(a), 0, 0, Math.cos(a)])
    latch.cell = closed > 0.94 ? 0.5 : 0
    latch.pos = point(-16, 14 - closed, 68.1)
  }
  return {
    shutter, core, frunk, pack,
    clearBench() {
      for (const p of [stand, body, lid, latch, crt, keyboard, tray, core]) p.cell = 0
      if (hood) hood.cell = 0
    },
    destroy() {
      if (hero) hero.partMask = original
      if (toro?.husk) toro.partMask = originalThingMask
      for (const p of props) p.destroy()
    },
  }
}
