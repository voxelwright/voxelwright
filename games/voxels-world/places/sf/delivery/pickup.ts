import type { CargoItem } from '../../../../../engine/page/delivery-cargo.ts'
import { actions } from '../../../../../engine/page/actions.ts'
import type { ActiveShoppingTask, StorePlaceMeta } from '../../../../../engine/page/interior-blueprint.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import type { DeliveryOrder } from './types.ts'
import { DELAY_EXCUSES } from './menu.ts'
import type { Route } from './route.ts'
import type { DeliveryPlayer, DeliverySession } from './session.ts'

export function createPickup(session: DeliverySession, route: Route) {
  const { opts, cargo, orderClocks, emit, notifyDriver, sfx, trunkSound } = session
  let walkInSyncedOrderId = ''

  /** The pickup order this store serves: the same door exactly, so a neighbour never takes another store's order (#583). */
  const orderForStore = (place: StorePlaceMeta): DeliveryOrder | undefined => session.activeOrders.find((o) =>
    (o.status === 'accepted' || o.status === 'shopping' || o.status === 'waiting_delay') && o.store.id === place.id)

  const collectShoppingItem = (orderId: string, itemId: string): boolean => {
    const order = session.activeOrders.find((o) => o.id === orderId)
    if (!order || !order.isSupermarket) return false
    const item = order.shoppingList.find((i) => i.id === itemId)
    if (!item || item.collected) return false
    item.collected = true
    const done = order.shoppingList.filter((i) => i.collected).length
    const total = order.shoppingList.length
    if (done === total) {
      notifyDriver({
        appId: 'doorsmash',
        title: `Cart Complete (${done}/${total})`,
        body: `Head to Checkout (${actions.glyph('interact', 'keyboard')}) or exit to load your vehicle!`,
        accent: '#10b981',
        durationMs: 3600,
      })
      sfx('cash')
    } else {
      notifyDriver({
        appId: 'doorsmash',
        title: `Auto-Bought (${done}/${total})`,
        body: `${item.name} added to cart`,
        accent: '#38bdf8',
        durationMs: 2200,
      })
      sfx('scan')
    }
    syncInteriorTask(order)
    emit()
    return true
  }

  const collectOrder = (orderId: string): boolean => {
    const order = session.activeOrders.find((o) => o.id === orderId)
    if (!order || order.status === 'in_transit') return false
    if (order.isSupermarket && order.shoppingList.some((i) => !i.collected)) {
      opts.hud.notice('Finish your aisle checklist first!', 2400)
      return false
    }
    if (order.delayRemaining > 0.2) {
      opts.hud.notice(`${order.store.name}: "${order.delayReason}" (${Math.ceil(order.delayRemaining)}s)`, 2800)
      return false
    }
    order.status = 'in_transit'
    order.pickedUpAt = (opts.clock ?? getActiveSimClock()).nowMs()
    const clk = orderClocks.get(order.id)
    if (clk) clk.pickedUpPlayMs = session.now()
    // Load physical CargoItems into the player's CargoBay (liquids start unsealed — player must seal them!)
    let idx = 0
    for (const sp of order.itemSpecs) {
      const ci: CargoItem = {
        id: `${order.id}-it-${idx++}`,
        orderId: order.id,
        orderLabel: order.code,
        name: sp.name,
        emoji: sp.emoji,
        kind: sp.kind,
        baseW: sp.baseW,
        baseH: sp.baseH,
        rotated: false,
        x: null,
        y: null,
        weight: sp.weight,
        fragile: sp.fragile,
        isLiquid: sp.isLiquid,
        sealed: !sp.isLiquid, // Liquids MUST be sealed by player or risk spilling!
        hot: sp.hot,
        cold: sp.cold,
        integrity: 100,
        temp: 100,
        eaten: 0,
        contaminated: false,
        verticalRuined: false,
        crushedBy: null,
        hazard: null,
      }
      cargo.addItem(ci, true)
    }
    route.removeStopsForOrder(order.id, 'pickup')
    const hasUnsealed = cargo.itemsForOrder(order.id).some((i) => i.isLiquid && !i.sealed)
    const hasLoose = cargo.itemsForOrder(order.id).some((i) => i.x === null)
    const warn = hasUnsealed ? 'Seal soup/drink lids in Cargo!' : hasLoose ? 'Cargo full — pack loose items!' : 'Follow GPS to drop-off'
    notifyDriver({
      appId: 'doorsmash',
      title: `Picked Up · ${order.store.name} (${order.code})`,
      body: warn,
      accent: hasUnsealed ? '#f59e0b' : '#10b981',
      durationMs: 3800,
    })
    sfx('cash')
    trunkSound()
    opts.walkIn?.setTask(null)
    emit()
    return true
  }

  const syncInteriorTask = (order: DeliveryOrder) => {
    const shoppingTask: ActiveShoppingTask | undefined = order.isSupermarket ? {
      orderId: order.id,
      items: order.shoppingList.map((i) => ({ ...i })),
      onCollect: (itemId) => collectShoppingItem(order.id, itemId),
    } : undefined
    const pickupOrder = {
      orderId: order.id,
      label: `${order.store.name} (${order.code})`,
      ready: order.delayRemaining <= 0 && (!order.isSupermarket || order.shoppingList.every((i) => i.collected)),
      delayReason: order.delayReason,
      delayRemainingS: order.delayRemaining,
      onPickup: () => {
        if (collectOrder(order.id)) {
          opts.phone.openPhone('doorsmash')
        }
      },
      onNudge: () => {
        if (order.restaurantTrait === 'obnoxious' && order.delayExtensions === 0) {
          order.delayExtensions = 1
          order.delayRemaining += 5
          order.delayReason = DELAY_EXCUSES[(order.delayExtensions + 2) % DELAY_EXCUSES.length]
          opts.hud.notice(`Staff: "${order.delayReason}" (+5s delay!)`, 3000)
        } else {
          order.delayRemaining = Math.max(0, order.delayRemaining - 2.5)
          opts.hud.notice(`Staff hurried up! ${Math.ceil(order.delayRemaining)}s left`, 2200)
        }
        syncInteriorTask(order)
        emit()
      },
    }
    opts.walkIn?.setTask({ placeId: order.store.id, pickupOrder, shopping: shoppingTask })
  }

  const updateDelay = (ord: DeliveryOrder, p: DeliveryPlayer, simDt: number) => {
    if (ord.status !== 'accepted' && ord.status !== 'waiting_delay') return false
    const nearStore = Math.hypot(ord.store.x - p.x, ord.store.z - p.z) < 28
    if (!nearStore || !(ord.delayRemaining > 0)) return false
    ord.delayRemaining = Math.max(0, ord.delayRemaining - simDt)
    const ready = ord.delayRemaining <= 0
    if (ready) {
      ord.status = 'accepted'
      opts.hud.notice(`${ord.store.name}: Order ${ord.code} is finally ready!`, 3200)
      sfx('order')
    }
    if (opts.walkIn?.currentPlace?.id === ord.store.id) syncInteriorTask(ord)
    return ready
  }

  const updateInterior = (dt: number, p: DeliveryPlayer, places: StorePlaceMeta[]) => {
    if (!opts.walkIn) return false
    // The nearest waiting pickup: an earlier order out of the streamer's reach must not hide a closer one.
    let priorityOrd: DeliveryOrder | undefined
    let priorityM = 56
    for (const o of session.activeOrders) {
      const d = Math.hypot(o.store.x - p.x, o.store.z - p.z)
      if (o.status !== 'in_transit' && d <= priorityM) { priorityOrd = o; priorityM = d }
    }
    opts.walkIn.frame(dt, p, places, priorityOrd?.store ?? null)
    const changed = route.updateDoors(opts.walkIn)
    const inPlace = opts.walkIn.currentPlace
    if (inPlace) {
      const match = orderForStore(inPlace)
      if (match && walkInSyncedOrderId !== match.id) {
        walkInSyncedOrderId = match.id
        syncInteriorTask(match)
      } else if (!match && walkInSyncedOrderId) {
        walkInSyncedOrderId = ''
        opts.walkIn.setTask(null)
      }
    } else if (walkInSyncedOrderId) {
      walkInSyncedOrderId = ''
    }
    return changed
  }

  return { collectOrder, collectShoppingItem, updateDelay, updateInterior }
}
