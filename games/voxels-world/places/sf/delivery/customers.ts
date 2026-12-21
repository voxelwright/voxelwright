import type { DeliveryOrder } from './types.ts'
import { saveProfile } from './profile.ts'
import type { DeliverySession } from './session.ts'

export function createCustomers(session: DeliverySession) {
  const { opts, cargo, notifyDriver, syncPlayMs, emit, sfx } = session

  const replyToOrder = (orderId: string, text: string): boolean => {
    const order = session.activeOrders.find((o) => o.id === orderId)
    const clean = text.trim()
    if (!order || !clean) return false
    const now = syncPlayMs()
    order.chat.push({ id: `d-${now}`, from: 'driver', text: clean, atMs: now })
    order.unreadChat = 0
    order.repliedCount++
    sfx('tap')
    // Trigger quick customer acknowledgement
    const ack = order.customerTrait === 'obnoxious'
      ? 'Okay well HURRY UP pls'
      : order.customerTrait === 'generous'
      ? 'You\'re the best! Adding extra tip after 🙌'
      : 'Awesome, thanks!'
    order.chat.push({ id: `c-${now + 1}`, from: 'customer', text: ack, atMs: now + 500 })
    emit()
    return true
  }

  const sendMiddleFinger = (orderId: string): boolean => {
    const order = session.activeOrders.find((o) => o.id === orderId)
    if (!order) return false
    const now = syncPlayMs()
    order.middleFingerSent = true
    order.unreadChat = 0
    session.profile.middleFingersSent++
    saveProfile(session.profile)
    order.chat.push({ id: `mf-${now}`, from: 'driver', text: '🖕', atMs: now })
    order.chat.push({
      id: `mf-r-${now}`,
      from: 'customer',
      text: order.customerTrait === 'obnoxious'
        ? 'EXCUSE ME?!?! I AM SCREENCAPPING THIS FOR DOORSMASH SUPPORT!! 0 TIP!!'
        : 'Bro seriously?! What did I even do?? 😭',
      atMs: now + 200,
    })
    sfx('finger')
    opts.hud.notice(`Sent 🖕 to ${order.customerName} — tip nuked!`, 3200)
    emit()
    return true
  }

  const eatCargoItem = (itemId: string): boolean => {
    const item = cargo.getItem(itemId)
    if (!item) return false
    if (!cargo.eatItem(itemId)) return false
    const order = session.activeOrders.find((o) => o.id === item.orderId)
    session.profile.eatenCount++
    saveProfile(session.profile)
    sfx('eat')
    if (order) {
      order.ateCustomerFood = true
      const now = syncPlayMs()
      order.chat.push({
        id: `eat-${now}`,
        from: 'customer',
        text: item.eaten >= 1
          ? `WAIT DID YOU JUST EAT MY ENTIRE ${item.name.toUpperCase()}?!`
          : `Uh why does the bag weight alert say you're snacking on my ${item.name}?!`,
        atMs: now,
      })
      order.unreadChat++
      notifyDriver({
        appId: 'doorsmash',
        title: `${order.customerName} is furious!`,
        body: `You ate their ${item.name}! Send 🖕 or deliver the crumbs?`,
        accent: '#f59e0b',
      })
    }
    opts.hud.notice(`Munched ${item.name}! 😋`, 2400)
    emit()
    return true
  }

  const updateChat = (ord: DeliveryOrder, now: number) => {
    let changed = false
    const clk = session.orderClocks.get(ord.id)
    if (ord.status === 'in_transit' && !ord.followUpSent && clk && session.now() - clk.pickedUpPlayMs > 7500) {
      ord.followUpSent = true
      ord.followUpAskedAt = now
      clk.followUpAskedPlayMs = session.now()
      ord.chat.push({ id: `fu-${now}`, from: 'customer', text: ord.followUpText, atMs: now })
      ord.unreadChat++
      notifyDriver({
        appId: 'doorsmash',
        title: `Message from ${ord.customerName}`,
        body: ord.followUpText,
        accent: ord.customerTrait === 'obnoxious' ? '#f59e0b' : '#38bdf8',
        sound: 'chat',
      })
      changed = true
    }
    if (ord.followUpSent && !ord.ignoredFollowUp && ord.repliedCount === 0 && clk && session.now() - clk.followUpAskedPlayMs > 22_000) {
      ord.ignoredFollowUp = true
      if (ord.customerTrait === 'obnoxious' || ord.customerTrait === 'hangry') {
        ord.chat.push({ id: `ign-${now}`, from: 'customer', text: 'HELLO??? Are you ignoring me?!', atMs: now })
        ord.unreadChat++
        changed = true
      }
    }
    return changed
  }

  return { replyToOrder, sendMiddleFinger, eatCargoItem, updateChat }
}
