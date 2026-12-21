import type { DeliveryReceipt } from './types.ts'
import { saveProfile } from './profile.ts'
import type { Route } from './route.ts'
import type { DeliverySession } from './session.ts'

export function createPayout(session: DeliverySession, route: Route, removeBeacon: (id: string) => void) {
  const { opts, cargo, orderClocks, syncPlayMs, moneyWallet, notifyDriver, emit, sfx, trunkSound } = session
  let lastReceipt: DeliveryReceipt | null = null

  const deliverOrder = (orderId: string): DeliveryReceipt | null => {
    const idx = session.activeOrders.findIndex((o) => o.id === orderId)
    if (idx < 0) return null
    const order = session.activeOrders[idx]
    if (order.status !== 'in_transit') return null
    const featured = session.northBeach?.orderId === order.id ? session.northBeach : null
    if (featured) {
      if (!featured.atDoor() || cargo.itemsForOrder(order.id).length !== order.itemSpecs.length) return null
      order.stylePoints += featured.tip
    }
    session.activeOrders.splice(idx, 1)
    route.removeStopsForOrder(order.id)
    removeBeacon(order.id)

    const items = cargo.removeOrder(order.id)
    const avgIntegrity = items.length ? items.reduce((s, i) => s + i.integrity, 0) / items.length : 100
    const avgTemp = items.length ? items.reduce((s, i) => s + i.temp, 0) / items.length : 100
    const anyVertical = items.some((i) => i.verticalRuined)
    const anyContam = items.some((i) => i.contaminated)
    const anyEaten = order.ateCustomerFood || items.some((i) => i.eaten > 0)

    const now = syncPlayMs()
    const clk = orderClocks.get(order.id)
    const secEarly = clk && clk.deadlinePlayMs > 0
      ? (clk.deadlinePlayMs - session.now()) / 1000
      : (order.deadlineAt - now) / 1000
    orderClocks.delete(order.id)
    const timeBonus = secEarly > 0 ? Math.round(Math.min(5.5, secEarly * 0.08) * 100) / 100 : 0
    const conditionScore = Math.max(0, Math.min(100, avgIntegrity * 0.78 + avgTemp * 0.22 - (anyVertical ? 30 : 0) - (anyContam ? 22 : 0) - (anyEaten ? 65 : 0)))
    const conditionBonus = conditionScore >= 85 ? Math.round(((conditionScore - 70) / 30) * 3.5 * 100) / 100 : 0
    const responsivenessBonus = order.repliedCount > 0 && !order.middleFingerSent ? 1.75 : 0
    const styleBonus = Math.round((order.stylePoints / 60) * 100) / 100

    let score = Math.round(
      conditionScore * 0.55
      + (secEarly >= 0 ? 25 : Math.max(0, 25 + secEarly * 0.4))
      + (order.repliedCount > 0 ? 12 : order.ignoredFollowUp && order.customerTrait === 'obnoxious' ? 2 : 8)
      + Math.min(15, order.stylePoints / 25)
    )
    if (order.middleFingerSent) score = Math.min(score, 8)
    if (anyEaten) score = Math.min(score, 12)
    score = Math.max(0, Math.min(100, score))

    // Tips: upfront tip stays (unless middle finger/eaten triggers chargeback!), post-delivery tip scales with score + driver rating!
    let tip = order.upfrontTip
    if (order.tipMode === 'after' || order.tipMode === 'both') {
      const ratingMult = 0.65 + (session.profile.stars / 5) * 0.65
      const traitMult = order.customerTrait === 'generous' ? 1.65 : order.customerTrait === 'obnoxious' ? 0.55 : 1.0
      const postTip = score >= 55 ? ((score - 40) / 60) * 7.5 * ratingMult * traitMult : 0
      tip += Math.round(postTip * 100) / 100
    }
    if (order.middleFingerSent || anyEaten) tip = 0
    tip = Math.round(tip * 100) / 100

    const totalPay = Math.round((order.basePay + timeBonus + conditionBonus + responsivenessBonus + styleBonus + tip) * 100) / 100
    const starsEarned = order.middleFingerSent || anyEaten
      ? 1.0
      : Math.max(1.0, Math.min(5.0, Math.round((1.5 + (score / 100) * 3.5) * 10) / 10))
    const likesEarned = order.middleFingerSent || anyEaten
      ? 0
      : Math.max(5, Math.round(score * 0.45 + (order.stylePoints > 0 ? 15 : 0) + (conditionScore >= 92 ? 12 : 0)))

    const flags: string[] = []
    if (anyEaten) flags.push('Driver ate customer food!')
    if (order.middleFingerSent) flags.push('Sent 🖕 in chat')
    if (anyVertical) flags.push('Vertical pizza (-score)')
    if (anyContam) flags.push('Soup spill soaked cargo')
    if (order.doubleParkedPickup || order.doubleParkedDropoff) flags.push('Double-park style bonus')
    if (secEarly > 15) flags.push('Fast delivery bonus')

    const review = order.middleFingerSent
      ? '"Driver flipped me off in the app?! Uninstalling immediately!!"'
      : anyEaten
      ? '"Half my food was MISSING and there were crumbs on the bag!!"'
      : anyVertical
      ? '"Why is my pizza folded into a calzone at the bottom of the box?!"'
      : anyContam
      ? '"Everything is soaked in ramen broth 😭"'
      : score >= 88
      ? `"Lightning fast & piping hot! +${likesEarned} 👍"`
      : score >= 68
      ? '"Solid SF delivery, thanks!"'
      : '"Took a while and a bit banged up."'

    const receipt: DeliveryReceipt = {
      orderId: order.id,
      storeName: order.store.name,
      customerName: order.customerName,
      basePay: order.basePay,
      timeBonus,
      conditionBonus,
      responsivenessBonus,
      styleBonus,
      tip,
      totalPay,
      starsEarned,
      likesEarned,
      score,
      review,
      flags,
      atMs: now,
    }

    order.status = 'delivered'
    if (featured) {
      const soup = items.some(i => i.isLiquid && i.integrity < 85)
      const damaged = items.some(i => !i.isLiquid && i.integrity < 85)
      featured.finish(anyEaten || order.middleFingerSent ? 'missing' : anyContam || soup ? 'soup' :
        anyVertical || damaged ? 'pizza' : secEarly < 0 || avgTemp < 70 ? 'late' : 'perfect', receipt)
    }
    session.profile.cash = moneyWallet.credit(totalPay)
    session.profile.stars = Math.round(((session.profile.stars * session.profile.ratingCount + starsEarned) / (session.profile.ratingCount + 1)) * 100) / 100
    session.profile.ratingCount++
    session.profile.likes += likesEarned
    session.profile.completed++
    if (session.shift.active) {
      session.shift = {
        ...session.shift,
        completed: session.shift.completed + 1,
        earnings: Math.round((session.shift.earnings + totalPay) * 100) / 100,
        likes: session.shift.likes + likesEarned,
      }
    }
    session.profile.recentReceipts = [receipt, ...session.profile.recentReceipts].slice(0, 12)
    lastReceipt = receipt
    saveProfile(session.profile)

    sfx(likesEarned > 0 ? 'likes' : 'finger')
    if (totalPay > 0) sfx('cash')
    trunkSound()
    notifyDriver({
      appId: 'doorsmash',
      title: `Delivered! +$${totalPay.toFixed(2)} · ${starsEarned.toFixed(1)}★`,
      body: likesEarned > 0 ? `+${likesEarned} 👍 Likes from ${order.customerName}! ${review}` : review,
      accent: likesEarned > 0 ? '#10b981' : '#ef4444',
    })
    emit()
    return receipt
  }

  return { deliverOrder, get lastReceipt() { return lastReceipt } }
}
