import { FINISH, NICO, nicoSays } from '../north-beach-course.ts'
import {
  SF_SPECIALIST_SKINS,
  sfRoleForInteriorNpc,
  sfSpecialistForVenueWorker,
  type SfSpecialistSkin,
} from '../../../../../engine/page/sf-resident-roster.ts'
import type { StorePlaceMeta } from '../../../../../engine/page/interior-blueprint.ts'
import type { View } from '../../../../../engine/page/march.ts'
import { NAMED } from '../../../../../engine/page/moves.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { HangoutSpot } from './types.ts'
import type { createShopScan } from './shops.ts'
import type { DeliverySession } from './session.ts'
import { M } from './sidewalk.ts'

function hashStr(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return h >>> 0
}

/** Enriches a walk-in interior NPC person with its contextual specialist skin or resident flag. */
export function enrichWalkInPerson(
  wp: Person,
  seedRoles: ReadonlyMap<number, { sfSpecialist?: SfSpecialistSkin; sfResident?: true }>,
  nearbyStores: readonly Pick<StorePlaceMeta, 'x' | 'z' | 'category'>[],
): Person {
  if (wp.sfSpecialist || wp.sfResident) return wp
  const bySeed = seedRoles.get(wp.seed)
  if (bySeed) return { ...wp, ...bySeed }
  const wear = wp.look?.wear
  if (wp.look?.carry === 'phone' || wear?.some((w) => w.startsWith('helmet'))) {
    return { ...wp, sfSpecialist: SF_SPECIALIST_SKINS.courier }
  }
  if (wear?.some((w) => w.startsWith('apron'))) {
    const wxM = wp.at[0] / M, wzM = wp.at[2] / M
    let best: Pick<StorePlaceMeta, 'x' | 'z' | 'category'> | null = null
    let bestD2 = 40 * 40
    for (let i = 0; i < nearbyStores.length; i++) {
      const st = nearbyStores[i]
      const dx = st.x - wxM, dz = st.z - wzM
      const d2 = dx * dx + dz * dz
      if (d2 < bestD2) { bestD2 = d2; best = st }
    }
    return { ...wp, sfSpecialist: sfSpecialistForVenueWorker(best?.category ?? 'restaurant') }
  }
  return { ...wp, sfResident: true }
}

export function createFolk(session: DeliverySession, hangouts: readonly HangoutSpot[], shops: ReturnType<typeof createShopScan>) {
  const { opts } = session
  const folkBuf: Person[] = []
  let walkInRoleKey = ''
  const walkInSeedRoles = new Map<number, { sfSpecialist?: SfSpecialistSkin; sfResident?: true }>()
  const syncWalkInRoles = () => {
    if (!opts.walkIn) return
    const readyPlaces: StorePlaceMeta[] = []
    const seenIds = new Set<string>()
    const consider = (pl: StorePlaceMeta | null | undefined) => {
      if (!pl || seenIds.has(pl.id) || !opts.walkIn!.isWalkInReady(pl.id)) return
      seenIds.add(pl.id)
      readyPlaces.push(pl)
    }
    consider(opts.walkIn.currentPlace)
    for (const c of shops.candidates) consider(c)
    for (const ord of session.activeOrders) consider(ord.store)
    readyPlaces.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const nextKey = `${opts.walkIn.builds}:${readyPlaces.map((pl) => pl.id).join('|')}`
    if (nextKey === walkInRoleKey) return
    walkInRoleKey = nextKey
    walkInSeedRoles.clear()
    for (const pl of readyPlaces) {
      const bp = opts.walkIn.blueprintFor(pl.id)
      if (!bp) continue
      for (const npc of bp.npcs) {
        walkInSeedRoles.set(npc.seed, sfRoleForInteriorNpc(npc, bp.category, bp.archetype))
      }
    }
  }

  return (view: View, seconds: number): readonly Person[] => {
    folkBuf.length = 0
    if (!opts.engaged()) return folkBuf
    if (opts.walkIn) {
      const walkPeople = opts.walkIn.folk(view, seconds)
      if (walkPeople.length) {
        syncWalkInRoles()
        for (const wp of walkPeople) folkBuf.push(enrichWalkInPerson(wp, walkInSeedRoles, shops.candidates))
      }
    }
    const eyeXM = view.eye[0] / M, eyeZM = view.eye[2] / M

    // Nico waits on the pavement by the breakable line. June stays at
    // the curb for the handoff instead of disappearing at the stop.
    const toNico = Math.hypot(NICO.x - eyeXM, NICO.z - eyeZM)
    if (session.northBeach?.bySquare && toNico < 90) {
      const { x, z } = NICO
      folkBuf.push({
        at: [x * M, opts.land.feet_at(Math.round(x * M), Math.round(z * M)), z * M],
        yaw: Math.atan2(eyeXM - x, z - eyeZM), seed: 14551, time: seconds,
        sfSpecialist: SF_SPECIALIST_SKINS.courier, name: 'Nico',
        says: nicoSays(toNico, !!session.northBeach.history.jump),
        move: { move: NAMED.wave, t: seconds * 0.72 }, moveName: 'wave',
      })
    }
    if (session.northBeach?.atCurb && Math.hypot(FINISH.x - eyeXM, FINISH.z - eyeZM) < 95) {
      const { x, z, seed } = FINISH
      folkBuf.push({
        at: [x * M, opts.land.feet_at(Math.round(x * M), Math.round(z * M)), z * M],
        yaw: Math.atan2(eyeXM - x, z - eyeZM), seed, time: seconds, sfResident: true,
        // Her spoken reaction is already on the receipt. Keep the same
        // single-line plate as on approach throughout the handoff.
        name: 'June',
        move: { move: NAMED.wave, t: seconds * 0.7 }, moveName: 'wave',
      })
    }

    // 1. Clusters of NPC delivery guys at SF Hangout Spots (thermal backpacks + helmets + phones!)
    for (const h of hangouts) {
      if (Math.hypot(h.x - eyeXM, h.z - eyeZM) > 125) continue
      for (let i = 0; i < h.driverCount; i++) {
        const ang = (i / h.driverCount) * Math.PI * 2 + 0.4
        const px = h.x + Math.cos(ang) * 2.1
        const pz = h.z + Math.sin(ang) * 2.1
        const gy = opts.land.ground_at(Math.round(px * M), Math.round(pz * M))
        if (!Number.isFinite(gy) || gy <= -25) continue
        const packCol = i % 3 === 0 ? '#e63946' : i % 3 === 1 ? '#f59e0b' : '#2ec4b6'
        folkBuf.push({
          at: [px * M, gy, pz * M],
          yaw: Math.atan2(h.x - px, -(h.z - pz)),
          seed: h.seed + i * 37,
          sfSpecialist: SF_SPECIALIST_SKINS.courier,
          time: seconds + i * 1.7,
          reading: i % 2 === 0 ? 0.9 : 0,
          glance: Math.sin(seconds * 0.6 + i) * 0.35,
          name: i === 0 ? 'DoorSmash Crew' : undefined,
          says: i === 0 && Math.hypot(h.x - eyeXM, h.z - eyeZM) < 16 ? '👍 Keep on keeping on!' : undefined,
          look: {
            coat: '#1e293b',
            wear: ['jacket', i % 2 === 0 ? 'helmet #111827' : 'cap #e63946', 'vest #eab308'],
            carry: i % 2 === 0 ? 'phone' : undefined,
            extra: [{ on: 'chest', at: [0, 2.7, 2.25], size: [3.6, 4.4, 2.4], colour: packCol, shiny: true }],
          },
        })
      }
    }

    // 2. Lines of waiting NPC delivery guys outside active pickup restaurants + waiting customers at dropoffs!
    for (const ord of session.activeOrders) {
      if (ord.status !== 'in_transit' && Math.hypot(ord.store.x - eyeXM, ord.store.z - eyeZM) < 110) {
        const lineCount = ord.restaurantTrait === 'obnoxious' ? 4 : 2
        for (let i = 0; i < lineCount; i++) {
          const px = ord.store.x + 1.8 + i * 1.15
          const pz = ord.store.z + 1.4
          const gy = opts.land.ground_at(Math.round(px * M), Math.round(pz * M))
          if (!Number.isFinite(gy) || gy <= -25) continue
          folkBuf.push({
            at: [px * M, gy, pz * M],
            yaw: -Math.PI * 0.5,
            seed: hashStr(ord.id) + i * 29,
            sfSpecialist: SF_SPECIALIST_SKINS.courier,
            time: seconds + i,
            reading: 0.92,
            says: i === 0 && ord.restaurantTrait === 'obnoxious' ? 'Still waiting on this kitchen...' : undefined,
            look: {
              coat: '#262c38',
              wear: ['jacket', 'helmet #1f2937'],
              carry: 'phone',
              extra: [{ on: 'chest', at: [0, 2.7, 2.25], size: [3.6, 4.4, 2.4], colour: i % 2 ? '#f59e0b' : '#e63946', shiny: true }],
            },
          })
        }
      }
      if (ord.status === 'in_transit' && Math.hypot(ord.dropoff.x - eyeXM, ord.dropoff.z - eyeZM) < 110) {
        const cx = Math.round(ord.dropoff.x * M), cz = Math.round(ord.dropoff.z * M)
        const g = opts.land.ground_at(cx, cz)
        if (!Number.isFinite(g) || g <= -25) continue
        const f = opts.land.feet_at(cx, cz)
        const gy = f - g > 20 ? g : Math.max(g, f)
        folkBuf.push({
          at: [ord.dropoff.x * M, gy, ord.dropoff.z * M],
          yaw: Math.atan2(eyeXM - ord.dropoff.x, -(eyeZM - ord.dropoff.z)),
          seed: ord.dropoff.seed,
          sfResident: true,
          time: seconds,
          move: { move: NAMED.wave, t: seconds * 0.7 },
          moveName: 'wave',
          name: ord.customerName,
          says: session.northBeach?.orderId === ord.id ? undefined : ord.middleFingerSent ? '😡 YOU BETTER NOT!' : ord.ateCustomerFood ? '😡 WHERE IS MY FOOD?!' : 'Over here!',
        })
      }
    }
    return folkBuf
  }
}
