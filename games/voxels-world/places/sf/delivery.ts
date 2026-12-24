// DoorSmash shifts, order lifecycle and frame sequencing for San Francisco.
import { createNorthBeach } from './north-beach.ts'
import { STARTING_MONEY } from '../../../../engine/page/money.ts'
import type { LocalLightSink } from '../../../../engine/page/lights.ts'
import type { ShiftFocus, ShiftSummary, DeliveryEngineOptions, DeliveryController } from './delivery/types.ts'
import { defaultProfile, saveProfile, driverRankFor } from './delivery/profile.ts'
import { createShopScan } from './delivery/shops.ts'
import { createOffers } from './delivery/offers.ts'
import { createRoute } from './delivery/route.ts'
import { createPickup } from './delivery/pickup.ts'
import { createPayout } from './delivery/payout.ts'
import { createCustomers } from './delivery/customers.ts'
import { createHangouts } from './delivery/hangouts.ts'
import { createVehicles } from './delivery/vehicles.ts'
import { createImpacts } from './delivery/impacts.ts'
import { createMarkers } from './delivery/markers.ts'
import { createFolk } from './delivery/folk.ts'
import { createCues } from './delivery/cues.ts'
import { type DeliveryPlayer, createSession } from './delivery/session.ts'

export { hasStoreInterior, rawShopToMeta } from '../../../../engine/page/storefront-layout.ts'
export type * from './delivery/types.ts'
export { buildShopSpatialGrid, type ShopGridEntry, type ShopSpatialGrid } from './delivery/shops.ts'
export { driverRankFor } from './delivery/profile.ts'
export { enrichWalkInPerson } from './delivery/folk.ts'
export { findSidewalkDropoff, isSidewalkGround } from './delivery/sidewalk.ts'

const MAX_ACTIVE_ORDERS = 4

export function createDeliveryEngine(opts: DeliveryEngineOptions): DeliveryController {
  const session = createSession(opts)
  const { cargo, upgradesFor, moneyWallet, emit, sfx, syncPlayMs, orderClocks, orderRemainingSeconds, listeners } = session
  const shops = createShopScan(opts)
  const route = createRoute(session)
  const dispatch = createOffers(session)
  const { generateOffer, declineOffer } = dispatch
  const couriers = createHangouts(session)
  const { hangouts, interactHangout } = couriers
  const markers = createMarkers(session, hangouts)
  const vehicles = createVehicles(session)
  const { vehicleIdOf, selectVehicle, buyLighting, buyUpgrade, spawnActiveVehicle, checkParkingStyle } = vehicles
  const impacts = createImpacts(session)
  const { collectOrder, collectShoppingItem, updateDelay, updateInterior } = createPickup(session, route)
  const payout = createPayout(session, route, markers.removeBeacon)
  const { deliverOrder } = payout
  const { replyToOrder, sendMiddleFinger, eatCargoItem, updateChat } = createCustomers(session)
  const folk = createFolk(session, hangouts, shops)
  let shiftStartedPlayMs = 0
  let lastShiftSummary: ShiftSummary | null = null

  const syncWallClocks = (wallNow: number) => {
    if (session.shift.active) session.shift.startedAt = wallNow - Math.max(0, session.now() - shiftStartedPlayMs)
    for (const o of dispatch.offers) {
      const clk = orderClocks.get(o.id)
      if (clk) o.offerExpiresAt = wallNow + Math.max(0, clk.offerExpiresPlayMs - session.now())
    }
    for (const o of session.activeOrders) {
      const clk = orderClocks.get(o.id)
      if (clk && clk.deadlinePlayMs > 0) o.deadlineAt = wallNow + Math.max(0, clk.deadlinePlayMs - session.now())
    }
  }

  const startShift = (sOpts?: { focus?: ShiftFocus }): boolean => {
    if (northBeach?.active) return false
    const focus = sOpts?.focus ?? session.shift.focus ?? 'citywide'
    if (session.shift.active) {
      if (session.shift.focus !== focus) { session.shift = { ...session.shift, focus }; emit() }
      return true
    }
    const closed = opts.closedBecause?.()
    if (closed) { opts.hud.notice(closed, 3000); return false }
    const startNow = syncPlayMs()
    shiftStartedPlayMs = startNow
    couriers.clearShift()
    session.shift = {
      active: true,
      focus,
      startedAt: startNow,
      endedAt: 0,
      completed: 0,
      earnings: 0,
      likes: 0,
    }
    lastShiftSummary = null
    if (!session.profile.signedUp) {
      session.profile.signedUp = true
      saveProfile(session.profile)
    }
    dispatch.startShift()
    sfx('tap')
    opts.hud.notice('DoorSmash shift started — now receiving offers!', 3000)
    dispatch.offerForFocus(focus)
    emit()
    return true
  }

  const endShift = (): ShiftSummary | null => {
    if (!session.shift.active) return null
    const now = syncPlayMs()
    const summary: ShiftSummary = {
      focus: session.shift.focus,
      durationS: Math.max(1, Math.round((session.now() - shiftStartedPlayMs) / 1000)),
      completed: session.shift.completed,
      earnings: Math.round(session.shift.earnings * 100) / 100,
      likes: session.shift.likes,
      endedAt: now,
    }
    session.shift = { ...session.shift, active: false, endedAt: now }
    lastShiftSummary = summary
    dispatch.clearOffers()
    couriers.clearShift()
    opts.phone.dismissNotification?.()
    if (session.activeOrders.length === 0) {
      route.reset()
      route.syncGpsFromStops()
    }
    sfx('tap')
    opts.hud.notice('Signed off DoorSmash shift — notifications silenced', 2800)
    emit()
    return summary
  }

  const acceptOffer = (orderId: string): boolean => {
    if (session.activeOrders.length >= MAX_ACTIVE_ORDERS) return false
    const order = dispatch.takeOffer(orderId)
    if (!order) return false
    const now = syncPlayMs()
    order.status = order.isSupermarket ? 'shopping' : 'accepted'
    order.acceptedAt = now
    order.deadlineAt = now + order.etaSeconds * 1000
    const clk = orderClocks.get(order.id) ?? session.newOrderClock(now)
    clk.acceptedPlayMs = now
    clk.deadlinePlayMs = order.deadlineAt
    orderClocks.set(order.id, clk)
    order.chat.push({
      id: `msg-${now}-0`,
      from: 'system',
      text: `Accepted ${order.code} at ${order.store.name}. ${order.isSupermarket ? `Shop ${order.shoppingList.length} aisle items.` : 'Head to pickup counter.'}`,
      atMs: now,
    })
    session.activeOrders.push(order)
    route.rebuildStopsForOrder(order)
    sfx('tap')
    emit()
    return true
  }

  const cancelOrder = (orderId: string) => {
    const idx = session.activeOrders.findIndex((o) => o.id === orderId)
    if (idx < 0) return
    const [ord] = session.activeOrders.splice(idx, 1)
    if (northBeach?.orderId === orderId) northBeach.stop(false)
    ord.status = 'cancelled'
    orderClocks.delete(orderId)
    cargo.removeOrder(orderId)
    route.removeStopsForOrder(orderId)
    markers.removeBeacon(orderId)
    opts.hud.notice(`Cancelled ${ord.store.name} order`, 2600)
    emit()
  }

  const northBeach = opts.northBeach ? createNorthBeach(opts, opts.northBeach, {
    available: () => !session.shift.active && !session.activeOrders.length,
    signedUp: () => session.profile.signedUp,
    arrived: impacts.arrived,
    pickup(shop, greeting) {
      vehicles.syncMountedVehicle()
      const order = generateOffer({ pizza: true, soup: true }, { shop, greeting })
      if (!acceptOffer(order.id)) { declineOffer(order.id); return null }
      if (!collectOrder(order.id)) { cancelOrder(order.id); return null }
      return order
    },
    cancel: cancelOrder,
    deliver: deliverOrder,
    changed: emit,
  }) : null
  session.northBeach = northBeach
  const cues = createCues(session, hangouts, deliverOrder, interactHangout)

  const updateOrders = (p: DeliveryPlayer, simDt: number, now: number) => {
    let changed = false
    let stopsMoved = false
    for (const ord of session.activeOrders) {
      if (route.verifyDropoff(ord, p, markers.moveBeacon)) stopsMoved = true
      if (updateDelay(ord, p, simDt)) changed = true
      if (updateChat(ord, now)) changed = true
    }
    syncWallClocks(now)
    if (stopsMoved) route.syncGpsFromStops()
    return changed
  }

  const frame = (dt: number, _seconds: number) => {
    if (!opts.engaged()) { cues.clearWorldCue(); return }
    couriers.ensureLocalHangout()
    const { stepDt, simDt, now } = session.advance(dt)
    const p = opts.player()
    const places = shops.scan(p)

    dispatch.step(simDt)
    // Each step must run, even if an earlier step already requested an update.
    const ordersChanged = updateOrders(p, simDt, now)
    const mount = vehicles.updateMount()
    const cargoChanged = impacts.step(stepDt, mount.ridingNow, mount.mountedThisFrame)
    northBeach?.frame(stepDt)
    markers.updateMarkers(p)
    const interiorChanged = updateInterior(dt, p, places)
    cues.updateCues(p, mount.ridingNow)
    if (ordersChanged || mount.changed || cargoChanged || interiorChanged) emit()
  }

  const lights = (sink: LocalLightSink, seconds: number) => {
    opts.walkIn?.lights(sink)
    vehicles.vehicleLights(sink, seconds)
    markers.beaconLights(sink)
  }

  opts.phone.setStatusChip(`$${session.profile.cash.toFixed(0)}`)

  return {
    northBeach,
    get profile() { return session.profile },
    get rank() { return driverRankFor(session.profile.likes, session.profile.completed) },
    get onShift() { return session.shift.active },
    get shift() { return session.shift },
    get lastShiftSummary() { return lastShiftSummary },
    get offers() { return dispatch.offers },
    get activeOrders() { return session.activeOrders },
    get routeStops() { return route.stops },
    cargo,
    get hangouts() { return hangouts },
    phone: opts.phone,
    get activeVehicleThing() { return vehicles.activeVehicleThing },
    get activeVehicleId() { return session.profile.activeVehicle },
    get mountedVehicleId() { return vehicleIdOf(opts.alive.riding) },
    upgradesFor,
    get doubleParked() { return vehicles.doubleParked },
    get lastReceipt() { return payout.lastReceipt },
    get playNowMs() { return syncPlayMs() },
    orderRemainingSeconds,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    startShift,
    endShift,
    generateOffer,
    acceptOffer,
    declineOffer,
    cancelOrder,
    reorderStop: route.reorderStop,
    collectOrder,
    collectShoppingItem,
    deliverOrder,
    replyToOrder,
    sendMiddleFinger,
    eatCargoItem,
    sealCargoItem(id) {
      const ok = cargo.sealItem(id)
      if (ok) { sfx('seal'); emit() }
      return ok
    },
    rotateCargoItem(id) {
      const ok = cargo.rotateItem(id)
      if (ok) { sfx('tap'); emit() }
      return ok
    },
    moveCargoItem(id, x, y) {
      const ok = cargo.moveItem(id, x, y)
      if (ok) { sfx('tap'); emit() }
      return ok
    },
    selectVehicle,
    buyLighting,
    buyUpgrade,
    spawnActiveVehicle,
    checkParkingStyle,
    interactHangout,
    frame,
    lights,
    folk,
    resetProgress() {
      northBeach?.reset(true)
      moneyWallet.reset(STARTING_MONEY)
      session.profile = defaultProfile(moneyWallet.balance)
      saveProfile(session.profile)
      session.shift = { active: false, focus: 'citywide', startedAt: 0, endedAt: 0, completed: 0, earnings: 0, likes: 0 }
      lastShiftSummary = null
      dispatch.clearOffers()
      session.activeOrders = []
      route.reset()
      cargo.items = []
      cargo.configure(session.profile.activeVehicle, upgradesFor(session.profile.activeVehicle))
      orderClocks.clear()
      couriers.reset()
      impacts.reset()
      route.syncGpsFromStops()
      opts.phone.dismissNotification?.()
      emit()
    },
    destroy() {
      northBeach?.destroy()
      session.unsubWallet()
      cues.destroy()
      impacts.destroy()
    },
  }
}
