import type { GpsStop } from '../../../../../engine/page/gps.ts'
import type { WalkInManager } from '../../../../../engine/page/walkin-interiors.ts'
import type { DeliveryOrder } from './types.ts'
import type { DeliveryPlayer, DeliverySession } from './session.ts'
import { findSidewalkDropoff } from './sidewalk.ts'

export function createRoute(session: DeliverySession) {
  const { opts, emit, sfx } = session
  let routeStops: GpsStop[] = []
  const withdrawnPickups = new Map<string, GpsStop>()

  const syncGpsFromStops = () => {
    const m = opts.map()
    if (!m) return
    if (!routeStops.length) {
      m.clearWaypoints()
      return
    }
    m.setWaypoints(routeStops, {
      onReorder: (next) => {
        routeStops = next.map((s) => ({ ...s }))
        emit()
      },
    })
  }

  const rebuildStopsForOrder = (order: DeliveryOrder) => {
    // Append pickup/shop stop then dropoff stop at the tail so user's existing stop order stays intact!
    const door = opts.walkIn?.shopWindows ? opts.walkIn.placementFor(order.store.id) : undefined
    const pickStop: GpsStop = {
      id: `stop:pick:${order.id}`,
      x: door?.doorX ?? order.store.x,
      z: door?.doorZ ?? order.store.z,
      name: `${order.isSupermarket ? 'Shop' : 'Pickup'}: ${order.store.name}`,
      subtitle: order.store.address || (order.isSupermarket ? 'Supermarket Checklist' : 'Restaurant Counter'),
      kind: order.isSupermarket ? 'shop' : 'pickup',
      orderId: order.id,
      accent: order.isSupermarket ? '#38bdf8' : '#ff4d3d',
    }
    const dropStop: GpsStop = {
      id: `stop:drop:${order.id}`,
      x: order.dropoff.x,
      z: order.dropoff.z,
      name: `Deliver: ${order.customerName}`,
      subtitle: order.dropoff.address,
      kind: 'dropoff',
      orderId: order.id,
      accent: '#10b981',
    }
    if (opts.walkIn?.isDoorRejected(order.store.id) || opts.walkIn?.isResurveying(order.store.id)) withdrawnPickups.set(order.id, pickStop)
    else routeStops.push(pickStop)
    routeStops.push(dropStop)
    syncGpsFromStops()
  }

  const removeStopsForOrder = (orderId: string, kind?: 'pickup' | 'dropoff') => {
    if (kind !== 'dropoff') withdrawnPickups.delete(orderId)
    routeStops = routeStops.filter((s) => {
      if (s.orderId !== orderId) return true
      if (!kind) return false
      if (kind === 'pickup') return s.kind !== 'pickup' && s.kind !== 'shop'
      return s.kind !== 'dropoff'
    })
    syncGpsFromStops()
  }

  const reorderStop = (fromIndex: number, toIndex: number): boolean => {
    if (fromIndex < 0 || fromIndex >= routeStops.length || toIndex < 0 || toIndex >= routeStops.length || fromIndex === toIndex) return false
    const next = [...routeStops]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    routeStops = next
    syncGpsFromStops()
    sfx('tap')
    emit()
    return true
  }

  // Recheck the curb when the terrain streams in. A small correction moves
  // the beacon too, but only larger changes need a GPS reroute.
  const verifyDropoff = (order: DeliveryOrder, p: DeliveryPlayer, moveBeacon: (order: DeliveryOrder) => void) => {
    const drop = order.dropoff
    if (drop.curbVerified || !(Math.hypot(drop.x - p.x, drop.z - p.z) < 165)) return false
    const verified = findSidewalkDropoff(opts.land, drop.x, drop.z, drop.roadNx ?? 1, drop.roadNz ?? 0)
    if (!verified) return false
    const movedM = Math.hypot(verified.x - drop.x, verified.z - drop.z)
    drop.x = verified.x
    drop.z = verified.z
    drop.curbVerified = true
    moveBeacon(order)
    let moved = false
    if (movedM > 1.5) {
      for (const stop of routeStops) {
        if (stop.orderId !== order.id || stop.kind !== 'dropoff') continue
        stop.x = verified.x
        stop.z = verified.z
        moved = true
      }
    }
    return moved
  }

  const updateDoors = (walkIn: WalkInManager) => {
    let changed = false
    let pickupMoved = false
    // A new Studio survey can restore a previously rejected entrance.
    // Rejoin the order before its own dropoff, respecting other stops.
    for (const [id, stop] of withdrawnPickups) {
      const order = session.activeOrders.find(o => o.id === id)
      if (!order || order.status === 'in_transit') { withdrawnPickups.delete(id); continue }
      if (walkIn.isDoorRejected(order.store.id)) continue
      if (!walkIn.placementFor(order.store.id)) continue
      const drop = routeStops.findIndex(s => s.orderId === id && s.kind === 'dropoff')
      routeStops.splice(drop < 0 ? routeStops.length : drop, 0, stop)
      withdrawnPickups.delete(id)
      pickupMoved = changed = true
    }
    for (let i = routeStops.length - 1; i >= 0; i--) {
      const stop = routeStops[i]
      if (stop.kind !== 'pickup' && stop.kind !== 'shop') continue
      const order = session.activeOrders.find(o => o.id === stop.orderId)
      if (!order) continue
      const store = order.store
      // A rejected residential pin is different from an as-yet unmeasured
      // shop. Keep the order card and dropoff, but withdraw this waypoint.
      if (walkIn.isDoorRejected(store.id)) {
        withdrawnPickups.set(order.id, stop)
        routeStops.splice(i, 1)
        pickupMoved = changed = true
        continue
      }
      const door = walkIn.placementFor(store.id)
      // During a Studio reload keep the last waypoint until the new doorway is measured.
      if (!door) continue
      const x = door.doorX, z = door.doorZ
      if (stop.x !== x || stop.z !== z) {
        stop.x = x
        stop.z = z
        pickupMoved = true
      }
    }
    if (pickupMoved) syncGpsFromStops()
    return changed
  }

  const reset = () => {
    routeStops = []
    withdrawnPickups.clear()
  }

  return {
    get stops() { return routeStops },
    rebuildStopsForOrder, removeStopsForOrder, reorderStop, syncGpsFromStops, verifyDropoff, updateDoors, reset,
  }
}

export type Route = ReturnType<typeof createRoute>
