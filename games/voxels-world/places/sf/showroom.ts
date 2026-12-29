// The Marconi showroom on Van Ness (#2359): a room cut into the store's own building behind a glass front, with three
// cars standing in it. A person walks in beside the middle pane; the car in the middle leaves through that pane.
// This file decides, and touches nothing: the room (`fitShowroom`, the garage's measure of a real building), its cells
// (`showroomEdit`), and where the cars and the lights are. features/heist.ts puts them in the world;
// test/heist.mjs checks the rules here, and test/sf-showroom.mjs drives the car out through the glass in the built city.
//
// Units: metres where the site is named, cells (10 cm) for the room and every car.
// Strictly erasable TypeScript.
import type { Edit } from '../../../../engine/page/edits.ts'
import type { InteriorLand, StorePlaceMeta } from '../../../../engine/page/interior-blueprint.ts'
import { nearRefusal, type GuardedLand, type Refusal } from '../../../../engine/page/room-guard.ts'
import { WINDOW_UNLIT_CI } from '../../../../engine/page/upper-window.ts'
import { SHOWROOM_FRONT } from './auto-stores.ts'
import { fitBay, roomCells, toRoom, toWorld, type Bay, type GarageSite } from './garages.ts'

const M = 10
const CONCRETE = 7, PLASTER = 9, GLASS = 11, STEEL = 12, LAMP = 15
/** A cell that mirrors (engine/core/src/kinds.rs `POLISHED`). */
const POLISHED = 128
const k = (material: number, colour = 0) => material | (colour << 8)
const grey = (step: number) => 1 + Math.max(0, Math.min(14, step))
const hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)
/** The glass: a real room is seen through this kind, by day and at night (a plain pane draws a lit or a dark window at night, and a polished one is a mirror). */
export const PANE = k(GLASS, WINDOW_UNLIT_CI)

/**
 * The Marconi store's Van Ness front as a site the garage's measure takes. The tree taken out before it and the kerb kept
 * clear are for this very front, so the room is not moved along it: the floor over the building's back half gives way.
 */
export const SHOWROOM: GarageSite = { id: 'marconi-van-ness', name: 'Marconi Van Ness', street: 'Van Ness Avenue', ...SHOWROOM_FRONT, pinned: true }

/** The room as the building holds it. `door` is the middle pane, which a car can leave through, and `lane` its middle. */
export type Showroom = Bay

/** Least room for three cars side by side and the way in between them (metres). */
export const SHOWROOM_LEAST = { width: 11.5, depth: 9, height: 3.4 } as const

/** The showroom in its building, or null when its tiles are not in or the building cannot hold it. `refused` as in `fitBay`. */
export function fitShowroom(land: InteriorLand & GuardedLand & { feet_at?(x: number, z: number): number }, neighbours: readonly StorePlaceMeta[] = [], refused?: (why: Refusal) => void): Showroom | null {
  const room = fitBay(SHOWROOM, land, neighbours, refused)
  if (!room) return null
  if (room.fit.widthM >= SHOWROOM_LEAST.width && room.fit.depthM >= SHOWROOM_LEAST.depth && room.fit.heightM >= SHOWROOM_LEAST.height) return room
  const near = refused && nearRefusal(land, SHOWROOM.x, SHOWROOM.z)
  if (near) refused(near)
  return null
}

/** The way in for a person: an opening this wide beside the middle pane (cells), left of its post. */
const WALK_WIDE = 14
/** The top of the glass over the floor (cells), and the way in's. */
const GLASS_HIGH = 30, WALK_HIGH = 26
/** How far in front of the glass the shop's old trim is cleared (cells), as a garage clears its door's. */
const FRONT_CLEAR = 14

/**
 * The street tree before the middle pane: its trunk (metres) stood half a metre from the gold car's way out and its
 * crown hid the car from the street, so it is taken out down to the pavement. How far its crown reaches from there
 * (cells: across, toward the street and back), and how high: no other tree's comes into that.
 */
const TREE = { x: 50962.76, z: 67986.23, across: 21, out: 19, back: 19, high: 58 } as const

export interface Front { pane: readonly [number, number]; walk: readonly [number, number]; high: number }
/** Where the glass front opens, across the room (cells): the pane a car leaves through and the way in on foot. */
export const shopFront = (room: Showroom): Front => ({
  pane: [room.door.left, room.door.right],
  walk: [room.door.left - 2 - WALK_WIDE, room.door.left - 2],
  high: GLASS_HIGH,
})

/** Where a car stands: in the drive-out lane, or beside it (left and right as the room is counted, from the street side's right hand). */
export type Spot = 'gold' | 'left' | 'right'
export interface Standing { x: number; y: number; z: number; yaw: number }
/** How far the two side cars are turned from square to the street (radians), both the same way: the left one's nose is off the way in, so whoever comes in stands by the gold car and not at its neighbour's bumper. */
const SIDE_TURN = 0.26
/** Where a car stands (cells across and in), and how it is turned from facing the street. */
export function spotOf(room: Showroom, spot: Spot): { lx: number; lz: number; turn: number } {
  const W = Math.round(room.fit.widthM * M), D = Math.round(room.fit.depthM * M)
  if (spot === 'gold') return { lx: room.lane, lz: D - 34, turn: 0 }
  return spot === 'left' ? { lx: 22, lz: D - 36, turn: -SIDE_TURN } : { lx: W - 20, lz: D - 36, turn: -SIDE_TURN }
}
/** The same in the world (cells, `y` the floor's top cell, `yaw` 0 north). */
export function standingAt(room: Showroom, spot: Spot): Standing {
  const { fit } = room, s = spotOf(room, spot), [x, z] = toWorld(fit, s.lx, s.lz)
  return { x, y: fit.floorYCells, z, yaw: Math.atan2(fit.nx, -fit.nz) + s.turn }
}

/** Whether a place (cells) is inside the showroom. */
export function inShowroom(room: Showroom, at: readonly number[]): boolean {
  const [lx, lz] = toRoom(room.fit, at[0], at[2]), y = room.fit.floorYCells
  return lx > 0 && lx < room.fit.widthM * M && lz > 0 && lz < room.fit.depthM * M && at[1] > y - 10 && at[1] < y + room.fit.heightM * M
}

/**
 * Five by seven letters for the name on the back wall, a row a number, its high bit on the left. Each dot is two cells
 * across and up: the wall is not square to the grid, and a stroke one cell wide falls between its cells here and there.
 */
const LETTERS: Readonly<Record<string, readonly number[]>> = {
  M: [17, 27, 21, 21, 17, 17, 17], A: [14, 17, 17, 31, 17, 17, 17], R: [30, 17, 17, 30, 20, 18, 17], C: [14, 17, 16, 16, 16, 17, 14],
  O: [14, 17, 17, 17, 17, 17, 14], N: [17, 25, 21, 19, 17, 17, 17], I: [14, 4, 4, 4, 4, 4, 14],
}
const NAME = 'MARCONI', DOT = 2

/**
 * The room's cells: a dark polished floor with a line of light round the gold car, white side walls, the name in
 * light on a dark back wall, light strips over each car, and a front of glass one cell thick between thin steel
 * posts. No post stands before the middle pane, so nothing but glass is in the gold car's way.
 */
export function showroomEdit(room: Showroom): Edit {
  const { fit } = room, front = shopFront(room)
  const W = Math.round(fit.widthM * M), H = Math.round(fit.heightM * M), D = Math.round(fit.depthM * M)
  const parts: number[] = []
  const put = (lx0: number, lx1: number, ly0: number, ly1: number, lz0: number, lz1: number, kind: number) => {
    if (lx0 < lx1 && ly0 < ly1 && lz0 < lz1) parts.push(lx0, lx1, ly0, ly1, lz0, lz1, kind)
  }
  const white = k(PLASTER, grey(0)), dark = k(PLASTER, grey(12)), post = k(STEEL, grey(11)), light = k(LAMP, grey(0)), red = k(STEEL, hue(0, 5))
  put(0, W, -3, 0, -2, D, k(CONCRETE, grey(6)))
  put(1, W - 1, 1, H - 1, 1, D - 1, 0)
  put(0, W, 0, 1, -1, D, k(CONCRETE, grey(10)) | POLISHED)
  put(0, W, H - 1, H, 0, D, dark)
  put(0, 1, 1, H - 1, 0, D, white)
  put(W - 1, W, 1, H - 1, 0, D, white)
  put(0, W, 1, H - 1, D - 1, D, dark)
  put(1, W - 1, 1, 2, D - 2, D - 1, red)
  // The line of light in the floor round the gold car.
  const gold = spotOf(room, 'gold'), x0 = gold.lx - 16, x1 = gold.lx + 16, z0 = gold.lz - 30, z1 = gold.lz + 30
  put(x0, x1, 0, 1, z0, z0 + 1, light)
  put(x0, x1, 0, 1, z1 - 1, z1, light)
  put(x0, x0 + 1, 0, 1, z0, z1, light)
  put(x1 - 1, x1, 0, 1, z0, z1, light)
  // Two strips over each car.
  for (const spot of ['gold', 'left', 'right'] as const) {
    const s = spotOf(room, spot)
    for (const lx of [s.lx - 9, s.lx + 7]) put(lx, lx + 2, H - 1, H, s.lz - 24, s.lz + 24, light)
  }
  // The name, read from the street: the room is counted from the right hand of whoever faces its back wall.
  const wide = (NAME.length * 6 - 1) * DOT, left = gold.lx + wide / 2, top = Math.min(H - 3, 35)
  for (let i = 0; i < NAME.length; i++) {
    LETTERS[NAME[i]].forEach((row, r) => {
      for (let c = 0; c < 5; c++) {
        if (!(row & (16 >> c))) continue
        const lx = left - (i * 6 + c + 1) * DOT, up = top - (r + 1) * DOT
        put(lx, lx + DOT, up, up + DOT, D - 2, D - 1, light)
      }
    })
  }
  // The front: what the shop had there is cleared, then glass between posts, and the way in left open.
  put(2, W - 2, 1, H, -FRONT_CLEAR, 1, 0)
  const [tx, tz] = toRoom(fit, TREE.x * M, TREE.z * M).map(Math.round)
  put(tx - TREE.across, tx + TREE.across, 16, TREE.high, tz - TREE.out, tz + TREE.back, 0)
  put(tx - 3, tx + 4, 1, 16, tz - 4, tz + 4, 0)
  put(0, 2, 1, H - 1, -1, 1, white)
  put(W - 2, W, 1, H - 1, -1, 1, white)
  put(0, W, GLASS_HIGH + 1, H, -1, 1, dark)
  for (const [a, b] of panes(room)) put(a, b, 1, GLASS_HIGH + 1, -1, 0, PANE)
  put(front.walk[0], front.walk[1], WALK_HIGH + 1, GLASS_HIGH + 1, -1, 0, PANE)
  for (const lx of [front.walk[0] - 1, front.walk[1], front.pane[1] + 1]) put(lx, lx + 1, 1, GLASS_HIGH + 1, -1, 0, post)
  // (Cells are only laid inside the room's box, which ends at the pavement: the tree stands past it.)
  const b = room.box, past = 60
  return roomCells({ fit, box: [b[0] - past, b[1], b[2] - past, b[3] + past, fit.floorYCells + TREE.high + 1, b[5] + past] }, parts)
}

/* ── The glass ────────────────────────────────────────────────────────────────────────────────────────────────────── */

/** The sheets of the front (cells across the room, high end exclusive), the one the gold car leaves through second. */
export const panes = (room: Showroom): readonly (readonly [number, number])[] => {
  const f = shopFront(room)
  return [[2, f.walk[0] - 1], [f.pane[0] - 1, f.pane[1] + 1], [f.pane[1] + 2, Math.round(room.fit.widthM * M) - 2]]
}
/** The slowest a car goes through a sheet (cells a second, 1.5 m/s: slower, it only leans on it), and how long before it touches the sheet goes (seconds: the cells have to be out of the physics' world by then). */
export const PANE_SPEED = 15, PANE_LEAD_S = 0.12

/**
 * The sheets a car is about to go through, from either side: where its middle is and moves (cells, cells a second),
 * which way its front points and half its length and width. The page shatters an entire pane of toughened glass.
 * The core alone can punch a car-sized hole through it and leave part of the sheet standing (sf-showroom.mjs).
 */
export function panesMet(room: Showroom, at: readonly number[], v: readonly number[], front: readonly number[], half: readonly [length: number, width: number]): number[] {
  const { nx, nz } = room.fit, [lx, lz] = toRoom(room.fit, at[0], at[2]), y = room.fit.floorYCells
  if (at[1] < y - 10 || at[1] > y + GLASS_HIGH + 10) return []
  const into = -(v[0] * nx + v[2] * nz)
  if (Math.abs(into) < PANE_SPEED || Math.sign(into) === Math.sign(lz)) return []
  const long = Math.abs(front[0] * nx + front[2] * nz), side = Math.sqrt(Math.max(0, 1 - long * long))
  const deep = long * half[0] + side * half[1], wide = side * half[0] + long * half[1]
  // How far its leading edge still is from the sheet (below nothing: it is in it).
  if (Math.abs(lz) - deep > Math.abs(into) * PANE_LEAD_S + 1) return []
  return panes(room).flatMap(([a, b], i) => (lx + wide > a && lx - wide < b ? [i] : []))
}
/** The cells of those sheets, gone. */
export const shatterEdit = (room: Showroom, which: readonly number[]): Edit =>
  roomCells(room, which.flatMap((i) => { const [a, b] = panes(room)[i]; return [a, b, 1, GLASS_HIGH + 1, -1, 0, 0] }))
/** Those sheets again, and nothing else of the room: what the player did to it stays. */
export const mendEdit = (room: Showroom, which: readonly number[]): Edit =>
  roomCells(room, which.flatMap((i) => { const [a, b] = panes(room)[i]; return [a, b, 1, GLASS_HIGH + 1, -1, 0, PANE] }))
/** Places over a sheet for its shards to fly from (cells). */
export function shardsOf(room: Showroom, pane: number): readonly (readonly [number, number, number])[] {
  const [a, b] = panes(room)[pane], out: [number, number, number][] = []
  for (let lx = a + 4; lx < b; lx += 8) for (let up = 5; up < GLASS_HIGH; up += 9) { const [x, z] = toWorld(room.fit, lx, 0); out.push([x, room.fit.floorYCells + up, z]) }
  return out
}

/** The alarm: over the way in, just under the front's lintel, where its sound comes from and its red light turns (cells). */
export function alarmAt(room: Showroom): readonly [number, number, number] {
  const { walk, high } = shopFront(room), [x, z] = toWorld(room.fit, (walk[0] + walk[1]) / 2, 6)
  return [x, room.fit.floorYCells + high, z]
}

/** The lights over the cars (cells): under the ceiling, before and behind each car's middle. */
export function showroomLights(room: Showroom): readonly (readonly [number, number, number])[] {
  const y = room.fit.floorYCells + Math.round(room.fit.heightM * M) - 5
  return (['gold', 'left', 'right'] as const).flatMap((spot) => {
    const s = spotOf(room, spot)
    return [-16, 16].map((d) => { const [x, z] = toWorld(room.fit, s.lx, s.lz + d); return [x, y, z] as const })
  })
}
