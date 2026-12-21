import { FARE } from '../north-beach.ts'
import { FINISH } from '../north-beach-course.ts'
import { snapToRoad } from '../../../../../engine/page/gps.ts'
import { isSupermarketCategory, type StorePlaceMeta } from '../../../../../engine/page/interior-blueprint.ts'
import type { RawShop } from '../../../src/neighborhood.ts'
import { hasStoreInterior, rawShopToMeta } from '../../../../../engine/page/storefront-layout.ts'
import type { CustomerPersonality, RestaurantPersonality, DeliveryOrder, ShiftFocus } from './types.ts'
import { DELAY_EXCUSES, buildMenuSpecs } from './menu.ts'
import { findSidewalkDropoff } from './sidewalk.ts'
import { fallbackStoresNear } from './shops.ts'
import type { DeliverySession } from './session.ts'

const MAX_OFFERS = 4

const CUSTOMER_NAMES = [
  'Maya K.', 'Devon R.', 'Chloe T.', 'Brandon S.', 'Priya N.', 'Kyle M.', 'Sofia G.',
  'Marcus L.', 'Tiffany W.', 'Raj P.', 'Elena V.', 'Trevor B.', 'Hana C.', 'Liam D.',
]

const OBNOXIOUS_FOLLOWUPS = [
  'WAIT!! Ask them for 14 packets of spicy mayo and NO ice in my drink!!',
  'Do NOT ring the bell my dog has a podcast. Knock twice then whisper "DoorSmash".',
  'Actually deliver to the side alley gate code #4921, NOT the front door!!',
  'Why did your dot stop moving for 4 seconds?! Is my food getting cold??',
  'Can you swing by the corner store and grab me oat milk? I\'ll totally tip in the app',
  'Leave it on the third step from the left, NOT the doormat, thankssss',
]

const CHILL_FOLLOWUPS = [
  'No rush at all! Front porch is fine, appreciate you 🙏',
  'Gate is unlocked, thanks so much for delivering in SF traffic!',
  'Heads up parking is tight on my block, feel free to double park 👍',
]

export function createOffers(session: DeliverySession) {
  const { opts, rand, syncPlayMs, orderClocks, notifyDriver, emit } = session
  let offers: DeliveryOrder[] = []
  let orderSeq = 1
  let offerSpawnTimer = 2.0

  const pickStoreNear = (px: number, pz: number, wantSupermarket?: boolean, wantPizza?: boolean): StorePlaceMeta => {
    const payload = opts.places()
    if (payload?.shops.length) {
      const candidates: { shop: RawShop; d: number }[] = []
      for (const s of payload.shops) {
        if (!hasStoreInterior(s.c)) continue
        if (wantSupermarket === true && !isSupermarketCategory(s.c)) continue
        if (wantSupermarket === false && isSupermarketCategory(s.c)) continue
        if (wantPizza && s.c !== 'pizza') continue
        const d = Math.hypot(s.x - px, s.z - pz)
        if (d >= 45 && d <= 1150) candidates.push({ shop: s, d })
      }
      if (candidates.length) {
        candidates.sort((a, b) => a.d - b.d)
        let filtered = candidates
        if (wantPizza) {
          const foodNamed = candidates.filter(({ shop }) => {
            const label = shop.fn || shop.n
            return Boolean(shop.br) || /\b(pizza|pizzeria|slice|pie|trattoria|napoletana|pizzetta|domino'?s|dominoes|pasta|italian|kitchen|bistro|cafe|deli|grill|house|bar|bakery|market|boys?|brothers|bros|corner|express|oven)\b/i.test(label)
          })
          if (foodNamed.length) filtered = foodNamed
        }
        const pool = filtered.slice(0, Math.min(28, filtered.length))
        const picked = pool[Math.floor(rand() * pool.length)]
        return rawShopToMeta(picked.shop, payload)
      }
    }
    const fb = fallbackStoresNear(opts, px, pz)
    if (wantSupermarket) return fb[1]
    if (wantPizza) return fb[0]
    return fb[Math.floor(rand() * fb.length)]
  }

  const pickDropoffFrom = (sx: number, sz: number): DeliveryOrder['dropoff'] => {
    // 1. Prefer real building storefronts / entrances from SF places.json (stepped 1.4 m onto their front sidewalk!)
    const payload = opts.places()
    if (payload?.shops.length && rand() < 0.62) {
      const candidates: RawShop[] = []
      for (const s of payload.shops) {
        const d = Math.hypot(s.x - sx, s.z - sz)
        if (d >= 190 && d <= 760) candidates.push(s)
      }
      if (candidates.length) {
        const picked = candidates[Math.floor(rand() * candidates.length)]
        const rawNx = picked.nx ?? 0
        const rawNz = picked.nz ?? 0
        const nLen = Math.hypot(rawNx, rawNz)
        const nx = nLen > 1e-6 ? rawNx / nLen : 1
        const nz = nLen > 1e-6 ? rawNz / nLen : 0
        let tx = picked.x + nx * 1.45
        let tz = picked.z + nz * 1.45
        let curbVerified = false
        const verified = findSidewalkDropoff(opts.land, tx, tz, nx, nz)
        if (verified) {
          tx = verified.x
          tz = verified.z
          curbVerified = true
        }
        const formatStreetName = (raw: string): string => {
          const s = raw.trim()
          if (!s || s !== s.toUpperCase() || !/[A-Z]{3}/.test(s)) return s
          return s.split(/\s+/).map((w) => {
            if (/^(?:SF|US|NW|NE|SW|SE)$/.test(w)) return w
            if (/^\d+(?:ST|ND|RD|TH)$/.test(w)) return w.toLowerCase()
            return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
          }).join(' ')
        }
        const streetName = formatStreetName(picked.a || (opts.map()?.data ? snapToRoad(opts.map()!.data!, tx, tz, 80)?.street : '') || 'Columbus Ave')
        const address = /^\d/.test(streetName) ? streetName : `${100 + Math.floor(rand() * 2600)} ${streetName}`
        return {
          x: Math.round(tx * 10) / 10,
          z: Math.round(tz * 10) / 10,
          address,
          seed: Math.floor(rand() * 100_000),
          roadNx: nx,
          roadNz: nz,
          curbVerified,
        }
      }
    }

    // 2. Road-graph dropoff: snap to nearest street, then step OFF the road centerline onto the sidewalk!
    const angle = rand() * Math.PI * 2
    const dist = 210 + rand() * 580
    let tx = sx + Math.cos(angle) * dist
    let tz = sz + Math.sin(angle) * dist
    let address = `${100 + Math.floor(rand() * 2400)} Bay St`
    let roadNx = Math.cos(angle + Math.PI * 0.5)
    let roadNz = Math.sin(angle + Math.PI * 0.5)
    const mapData = opts.map()?.data
    if (mapData) {
      const snap = snapToRoad(mapData, tx, tz, 420)
      if (snap) {
        const ea = mapData.edgeA[snap.edge], eb = mapData.edgeB[snap.edge]
        const dx = mapData.nodes[eb * 2] - mapData.nodes[ea * 2]
        const dz = mapData.nodes[eb * 2 + 1] - mapData.nodes[ea * 2 + 1]
        const elen = Math.hypot(dx, dz) || 1
        const sign = rand() > 0.5 ? 1 : -1
        roadNx = (-dz / elen) * sign
        roadNz = (dx / elen) * sign
        const cls = (mapData.edgeFlags[snap.edge] >> 2) & 3
        // Offset laterally past the asphalt lanes onto the sidewalk (residential ~6 m, collector ~7.2 m, arterial ~8.8 m)
        const curbOffset = cls === 0 ? 6.0 : cls === 1 ? 7.2 : 8.8
        tx = snap.x + roadNx * curbOffset
        tz = snap.z + roadNz * curbOffset
        const streetRaw = snap.street || 'Columbus Ave'
        const prettyStreet = streetRaw === streetRaw.toUpperCase() && /[A-Z]{3}/.test(streetRaw)
          ? streetRaw.trim().split(/\s+/).map((w) => (/^(?:SF|US|NW|NE|SW|SE)$/.test(w) ? w : /^\d+(?:ST|ND|RD|TH)$/.test(w) ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ')
          : streetRaw
        address = `${100 + Math.floor(rand() * 2800)} ${prettyStreet}`
      }
    }
    let curbVerified = false
    const verified = findSidewalkDropoff(opts.land, tx, tz, roadNx, roadNz)
    if (verified) {
      tx = verified.x
      tz = verified.z
      curbVerified = true
    }
    return {
      x: Math.round(tx * 10) / 10,
      z: Math.round(tz * 10) / 10,
      address,
      seed: Math.floor(rand() * 100_000),
      roadNx,
      roadNz,
      curbVerified,
    }
  }

  const generateOffer = (gOpts?: { supermarket?: boolean; obnoxious?: boolean; pizza?: boolean; soup?: boolean },
    run?: { shop: StorePlaceMeta; greeting: string }): DeliveryOrder => {
    const p = opts.player()
    const wantMarket = gOpts?.supermarket ?? (gOpts?.pizza ? false : rand() < 0.24)
    const store = run?.shop ?? pickStoreNear(p.x, p.z, wantMarket, gOpts?.pizza)
    const dropoff = run ? { ...FINISH, curbVerified: true } : pickDropoffFrom(store.x, store.z)
    const distToStore = Math.hypot(store.x - p.x, store.z - p.z)
    const distTrip = Math.hypot(dropoff.x - store.x, dropoff.z - store.z)
    const totalDist = Math.round(distToStore + distTrip)
    const { items, shoppingList } = buildMenuSpecs(store.category, rand, gOpts)

    const traits: CustomerPersonality[] = ['chill', 'generous', 'obnoxious', 'picky', 'hangry', 'techbro']
    const customerTrait: CustomerPersonality = gOpts?.obnoxious ? 'obnoxious' : traits[Math.floor(rand() * traits.length)]
    const rRoll = rand()
    const restaurantTrait: RestaurantPersonality =
      gOpts?.obnoxious ? 'obnoxious' : (isSupermarketCategory(store.category) ? 'fast' : rRoll < 0.34 ? 'obnoxious' : rRoll < 0.65 ? 'busy' : 'fast')

    const tipMode: DeliveryOrder['tipMode'] =
      customerTrait === 'generous' ? 'both'
      : customerTrait === 'obnoxious' ? 'after'
      : rand() < 0.45 ? 'upfront' : 'after'
    const basePay = Math.round((4.5 + (totalDist / 1000) * 5.2 + (shoppingList.length ? 4.5 : 0)) * 100) / 100
    const upfrontTip = tipMode === 'upfront' || tipMode === 'both'
      ? Math.round((2 + rand() * (customerTrait === 'generous' ? 9 : 4.5)) * 100) / 100
      : 0

    const id = `ord-${orderSeq++}`
    const code = `#DS-${100 + ((orderSeq * 37) % 899)}`
    const customerName = CUSTOMER_NAMES[Math.floor(rand() * CUSTOMER_NAMES.length)]
    const delaySeconds = restaurantTrait === 'obnoxious' ? 14 : restaurantTrait === 'busy' ? 6 : 0
    const followUpText = (customerTrait === 'obnoxious' || customerTrait === 'picky' || customerTrait === 'hangry')
      ? OBNOXIOUS_FOLLOWUPS[Math.floor(rand() * OBNOXIOUS_FOLLOWUPS.length)]
      : CHILL_FOLLOWUPS[Math.floor(rand() * CHILL_FOLLOWUPS.length)]

    const simNow = syncPlayMs()
    const etaSeconds = Math.max(75, Math.round(totalDist / 7.2 + (shoppingList.length ? 45 : 22) + delaySeconds))

    const order: DeliveryOrder = {
      id,
      code,
      status: 'offered',
      isSupermarket: shoppingList.length > 0,
      store,
      restaurantTrait,
      delaySeconds,
      delayRemaining: delaySeconds,
      delayExtensions: 0,
      delayReason: DELAY_EXCUSES[Math.floor(rand() * DELAY_EXCUSES.length)],
      customerName,
      customerTrait,
      dropoff,
      itemSpecs: items,
      shoppingList,
      distanceM: totalDist,
      basePay,
      upfrontTip,
      tipMode,
      etaSeconds,
      acceptedAt: 0,
      pickedUpAt: 0,
      deadlineAt: 0,
      offerExpiresAt: simNow + 55_000,
      chat: [],
      unreadChat: 0,
      followUpSent: false,
      followUpText,
      followUpAskedAt: 0,
      repliedCount: 0,
      ignoredFollowUp: false,
      middleFingerSent: false,
      ateCustomerFood: false,
      doubleParkedPickup: false,
      doubleParkedDropoff: false,
      stylePoints: 0,
      styleNotes: [],
    }
    if (run) {
      // A regular with a standing order. No remote offer, random wait, or
      // global shift. The normal pickup and receipt paths own the transaction.
      order.code = '#NB'
      order.basePay = FARE
      order.tipMode = 'after'
      order.upfrontTip = order.delayRemaining = order.delaySeconds = 0
      order.etaSeconds = 90
      order.customerName = 'June'
      order.customerTrait = 'generous'
      order.restaurantTrait = 'fast'
      order.followUpText = run.greeting
      order.followUpSent = true
      order.chat.push({ id: 'june-' + id, from: 'customer', text: run.greeting, atMs: simNow })
      offers.push(order)
      return order
    }
    orderClocks.set(id, session.newOrderClock(session.now() + 55_000))
    const prevOffers = [order, ...offers]
    offers = prevOffers.slice(0, MAX_OFFERS)
    for (let i = MAX_OFFERS; i < prevOffers.length; i++) orderClocks.delete(prevOffers[i].id)
    notifyDriver({
      appId: 'doorsmash',
      title: `New ${order.isSupermarket ? 'Shop & Deliver' : 'Order'} · $${(order.basePay + order.upfrontTip).toFixed(2)}${order.upfrontTip > 0 ? ` (+$${order.upfrontTip.toFixed(0)}\u00A0tip)` : ''}`,
      body: `${order.store.name} → ${order.dropoff.address}`,
      accent: order.isSupermarket ? '#38bdf8' : '#ff4d3d',
      sound: 'order',
    })
    emit()
    return order
  }

  const offerForFocus = (focus: ShiftFocus) =>
    generateOffer(focus === 'supermarkets' ? { supermarket: true } : focus === 'restaurants' ? { supermarket: false } : undefined)

  const takeOffer = (orderId: string) => {
    const idx = offers.findIndex(o => o.id === orderId)
    return idx < 0 ? undefined : offers.splice(idx, 1)[0]
  }

  const declineOffer = (orderId: string) => {
    offers = offers.filter((o) => o.id !== orderId)
    orderClocks.delete(orderId)
    emit()
  }

  const clearOffers = () => {
    for (const o of offers) orderClocks.delete(o.id)
    offers = []
  }

  const step = (simDt: number) => {
    if (session.shift.active) {
      const keptOffers: DeliveryOrder[] = []
      for (const o of offers) {
        const clk = orderClocks.get(o.id)
        if ((clk?.offerExpiresPlayMs ?? 0) > session.now()) keptOffers.push(o)
        else orderClocks.delete(o.id)
      }
      offers = keptOffers
      offerSpawnTimer -= simDt
      if (offerSpawnTimer <= 0 && offers.length < 3) {
        offerForFocus(session.shift.focus)
        offerSpawnTimer = 14 + rand() * 12
      }
    } else if (offers.length) clearOffers()
  }

  return {
    get offers() { return offers },
    generateOffer, offerForFocus, takeOffer, declineOffer, clearOffers, step,
    startShift() { offerSpawnTimer = 6.0 },
  }
}
