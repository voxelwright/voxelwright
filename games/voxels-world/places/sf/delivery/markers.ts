import { faces as facesOf } from '../../../../../engine/page/fine.ts'
import { LIGHT_EXTRA, type LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Piece } from '../../../../../engine/page/pieces.ts'
import type { Born } from '../../../../../engine/page/told.ts'
import type { DeliveryOrder, HangoutSpot } from './types.ts'
import type { DeliveryPlayer, DeliverySession } from './session.ts'
import { M } from './sidewalk.ts'

/** Tiny 3D parked delivery scooter prop for hangout spots & restaurant driver lines. */
let cachedPropScooter: Born | null = null
let cachedBeacon: Born | null = null

function parkedScooterBorn(): Born {
  if (cachedPropScooter) return cachedPropScooter
  const W = 16, H = 13, D = 8
  const cells = new Uint16Array(W * H * D)
  const set = (x: number, y: number, z: number, v: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H && z >= 0 && z < D) cells[x + W * (z + D * y)] = v
  }
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, v: number) => {
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) set(x, y, z, v)
  }
  const body = 12 | ((16 + 0 * 10 + 4) << 8)
  const dark = 14 | (14 << 8)
  const boxRed = 9 | ((16 + 0 * 10 + 4) << 8)
  const lamp = 15 | (1 << 8)
  // Two small wheels + low deck + slanted steering stem + handlebar basket
  box(2, 5, 0, 3, 3, 5, dark)
  box(11, 14, 0, 3, 3, 5, dark)
  box(3, 13, 1, 3, 2, 6, dark)
  box(4, 12, 3, 4, 2, 6, body)
  box(11, 13, 3, 11, 3, 5, body)
  box(11, 13, 10, 12, 1, 7, dark)
  box(13, 14, 9, 11, 3, 5, lamp)
  box(12, 16, 7, 10, 2, 6, boxRed)
  let filled = 0
  for (let i = 0; i < cells.length; i++) if (cells[i]) filled++
  cachedPropScooter = { id: 0, cells: filled, size: [W, H, D], com: [W / 2, 0, D / 2], low: [0, 0, 0], faces: facesOf(cells, [W, H, D]) }
  return cachedPropScooter
}

function dropoffBeaconBorn(): Born {
  if (cachedBeacon) return cachedBeacon
  const W = 6, H = 36, D = 6
  const cells = new Uint16Array(W * H * D)
  const emerald = 15 | ((16 + 9 * 10 + 3) << 8)
  for (let y = 0; y < H; y++) {
    for (let z = 2; z < 4; z++) for (let x = 2; x < 4; x++) cells[x + W * (z + D * y)] = emerald
  }
  for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) cells[x + W * (z + D * 0)] = emerald
  let filled = 0
  for (let i = 0; i < cells.length; i++) if (cells[i]) filled++
  cachedBeacon = { id: 0, cells: filled, size: [W, H, D], com: [W / 2, 0, D / 2], low: [0, 0, 0], faces: facesOf(cells, [W, H, D]) }
  return cachedBeacon
}

export function createMarkers(session: DeliverySession, hangouts: readonly HangoutSpot[]) {
  const { opts } = session
  const beaconPieces = new Map<string, Piece>()
  const hangoutPieces = new Map<string, Piece[]>()
  const activeDropIds = new Set<string>()

  const removeBeacon = (orderId: string) => {
    const b = beaconPieces.get(orderId)
    if (b) { b.destroy(); beaconPieces.delete(orderId) }
  }

  const moveBeacon = (ord: DeliveryOrder) => {
    const existingBeacon = beaconPieces.get(ord.id)
    if (!existingBeacon) return
    const { x, z } = ord.dropoff
    const gy = opts.land.ground_at(Math.round(x * M), Math.round(z * M))
    existingBeacon.pos = [x * M, gy, z * M]
  }

  const updateMarkers = (p: DeliveryPlayer) => {
    if (session.activeOrders.length || beaconPieces.size) {
      activeDropIds.clear()
      for (const ord of session.activeOrders) {
        if (ord.status !== 'in_transit') continue
        activeDropIds.add(ord.id)
        if (!beaconPieces.has(ord.id)) {
          const pc = opts.pieces.add(dropoffBeaconBorn(), true)
          const gy = opts.land.ground_at(Math.round(ord.dropoff.x * M), Math.round(ord.dropoff.z * M))
          pc.pos = [ord.dropoff.x * M, gy, ord.dropoff.z * M]
          pc.rot = [0, 0, 0, 1]
          pc.cell = 1
          beaconPieces.set(ord.id, pc)
        }
      }
      for (const [id, pc] of beaconPieces) {
        if (!activeDropIds.has(id)) { pc.destroy(); beaconPieces.delete(id) }
      }
    }

    // Stream parked courier scooters at nearby hangout spots
    for (const h of hangouts) {
      const dist = Math.hypot(h.x - p.x, h.z - p.z)
      if (dist < 130 && !hangoutPieces.has(h.id)) {
        const list: Piece[] = []
        for (let i = 0; i < 2; i++) {
          const mx = h.x + (i === 0 ? -2.2 : 2.4)
          const mz = h.z + (i === 0 ? 1.8 : -1.5)
          const gy = opts.land.ground_at(Math.round(mx * M), Math.round(mz * M))
          const pc = opts.pieces.add(parkedScooterBorn(), true)
          pc.pos = [mx * M, gy, mz * M]
          const yaw = (h.seed % 6) * 0.5 + i * 0.9
          pc.rot = [0, Math.sin(yaw * 0.5), 0, Math.cos(yaw * 0.5)]
          pc.cell = 0.5
          list.push(pc)
        }
        hangoutPieces.set(h.id, list)
      } else if (dist > 175 && hangoutPieces.has(h.id)) {
        for (const pc of hangoutPieces.get(h.id)!) pc.destroy()
        hangoutPieces.delete(h.id)
      }
    }
  }

  const beaconLights = (sink: LocalLightSink) => {
    // Soft emerald light pools at active customer drop-off beacons
    for (const pc of beaconPieces.values()) {
      sink.addPoint(pc.pos[0], pc.pos[1] + 18, pc.pos[2], 0.25, 1.85, 0.95, 55, 22, 0.8, 86, LIGHT_EXTRA)
    }
  }

  return { removeBeacon, moveBeacon, updateMarkers, beaconLights }
}
