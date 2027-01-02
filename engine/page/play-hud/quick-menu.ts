import { actions, formatKeyCode } from "../actions.ts"
import { getActiveAppHsm, type KeyEventLike } from "../../runtime/app-hsm.ts"
import type { Hands } from "../hands.ts"
import type { Offer } from "../link.ts"
import { getGlobalEngine, type HudOptions } from "./context.ts"
import type { QuickMenuActions } from "./weapons.ts"
import { passiveMode, passiveTag } from "../passive.ts"
import { clockHour } from "../weather.ts"

export const formatQuickHour = (h: number | null | undefined): string => {
  if (h === null || h === undefined || !Number.isFinite(h)) return '--:--'
  const mins = Math.round((((h % 24) + 24) % 24) * 60) % 1440
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`
}

/** Quick world actions, sandbox offers and their modal input and focus lifetime. */
export function quickMenu(
  o: Pick<HudOptions, 'ui' | 'hands' | 'quickActions' | 'engaged' | 'input'>,
  coarse: MediaQueryList,
  wheelOpen: () => boolean,
) {
  const root = o.ui.root, html = document.documentElement
  let quickActions: QuickMenuActions = o.quickActions ? { ...o.quickActions } : {}
  let quickOpen = false
  let quickPrevFocus: HTMLElement | null = null
  let leaveQuick: (() => void) | null = null
  let leaveQuickModal: (() => void) | null = null
  let quickHold: { hands: Hands; offer: Offer; timer?: ReturnType<typeof setTimeout>; unbindPointer?: () => void } | null = null
  let lastQuickOffersSig = ''
  let lastQuickWorldSig = ''

  const resolveHands = (): Hands | null => o.hands ?? getGlobalEngine()?.hands ?? null

  const quickEl = document.createElement('section')
  quickEl.className = 'vx-deck quick-menu'
  quickEl.setAttribute('role', 'dialog')
  quickEl.setAttribute('aria-modal', 'true')
  quickEl.setAttribute('aria-label', 'Quick menu')
  quickEl.hidden = true
  quickEl.innerHTML =
    '<div class="qm-plate">' +
      '<div class="qm-hdr">' +
        '<div class="qm-title"><strong>Quick Menu</strong><span class="qm-bind-pill"></span></div>' +
        '<button class="vx-hw-key qm-close" type="button" aria-label="Close quick menu" title="Close (Esc)">&times;</button>' +
      '</div>' +
      '<div class="qm-body">' +
        '<div class="qm-sec">' +
          '<div class="qm-sec-hdr"><span>Sandbox &amp; Rules</span><span class="qm-count"></span></div>' +
          '<div class="qm-offers"></div>' +
        '</div>' +
        '<div class="qm-sec">' +
          '<div class="qm-sec-hdr"><span>World &amp; Vehicle</span><output class="qm-clock" aria-live="off"></output></div>' +
          '<div class="qm-world-grid">' +
            '<button class="vx-hw-key qm-btn qm-summon" type="button"><span class="qm-btn-main"><span class="qm-lbl">Summon car</span></span><span class="qm-tag qm-summon-kbd"></span></button>' +
            '<button class="vx-hw-key qm-btn qm-repair" type="button" hidden><span class="qm-btn-main"><span class="qm-lbl">Repair car</span></span><span class="qm-tag qm-repair-kbd"></span></button>' +
            '<button class="vx-hw-key qm-btn qm-rain" type="button" aria-pressed="false"><span class="qm-btn-main"><span class="qm-lbl">Rain</span></span><span class="qm-tag qm-rain-state">Off</span></button>' +
            '<button class="vx-hw-key qm-btn qm-passive" type="button" aria-pressed="false" title="Players can\'t hurt you, and you can\'t hurt them" hidden><span class="qm-btn-main"><span class="qm-lbl">Passive</span></span><span class="qm-tag qm-passive-state">Off</span></button>' +
            '<div class="qm-row-2">' +
              '<button class="vx-hw-key qm-btn qm-hour-back" type="button"><span class="qm-btn-main"><span class="qm-lbl">Time -30m</span></span></button>' +
              '<button class="vx-hw-key qm-btn qm-hour-fwd" type="button"><span class="qm-btn-main"><span class="qm-lbl">Time +30m</span></span></button>' +
            '</div>' +
            '<div class="qm-row-2">' +
              '<button class="vx-hw-key qm-btn qm-phone" type="button"><span class="qm-btn-main"><span class="qm-lbl">Phone</span></span><span class="qm-tag qm-phone-kbd"></span></button>' +
              '<button class="vx-hw-key qm-btn qm-settings" type="button"><span class="qm-btn-main"><span class="qm-lbl">Settings</span></span><span class="qm-tag qm-settings-kbd"></span></button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="qm-foot"><span class="qm-hint"></span></div>' +
    '</div>'
  root.append(quickEl)

  const qmBindPill = quickEl.querySelector<HTMLElement>('.qm-bind-pill')!
  const qmCloseBtn = quickEl.querySelector<HTMLButtonElement>('.qm-close')!
  const qmCount = quickEl.querySelector<HTMLElement>('.qm-count')!
  const qmOffersHost = quickEl.querySelector<HTMLElement>('.qm-offers')!
  const qmClockOut = quickEl.querySelector<HTMLOutputElement>('.qm-clock')!
  const qmSummonBtn = quickEl.querySelector<HTMLButtonElement>('.qm-summon')!
  const qmSummonKbd = quickEl.querySelector<HTMLElement>('.qm-summon-kbd')!
  const qmRepairBtn = quickEl.querySelector<HTMLButtonElement>('.qm-repair')!
  const qmRepairKbd = quickEl.querySelector<HTMLElement>('.qm-repair-kbd')!
  const qmRainBtn = quickEl.querySelector<HTMLButtonElement>('.qm-rain')!
  const qmRainState = quickEl.querySelector<HTMLElement>('.qm-rain-state')!
  const qmPassiveBtn = quickEl.querySelector<HTMLButtonElement>('.qm-passive')!
  const qmPassiveState = quickEl.querySelector<HTMLElement>('.qm-passive-state')!
  const qmHourBackBtn = quickEl.querySelector<HTMLButtonElement>('.qm-hour-back')!
  const qmHourFwdBtn = quickEl.querySelector<HTMLButtonElement>('.qm-hour-fwd')!
  const qmPhoneBtn = quickEl.querySelector<HTMLButtonElement>('.qm-phone')!
  const qmPhoneKbd = quickEl.querySelector<HTMLElement>('.qm-phone-kbd')!
  const qmSettingsBtn = quickEl.querySelector<HTMLButtonElement>('.qm-settings')!
  const qmSettingsKbd = quickEl.querySelector<HTMLElement>('.qm-settings-kbd')!
  const qmHint = quickEl.querySelector<HTMLElement>('.qm-hint')!

  const QUICK_FOCUSABLE = 'button:not(:disabled), [tabindex]:not([tabindex="-1"])'
  const quickFocusables = (): HTMLElement[] =>
    [...quickEl.querySelectorAll<HTMLElement>(QUICK_FOCUSABLE)].filter((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)

  const endQuickHold = () => {
    if (!quickHold) return
    const heldOffer = quickHold
    quickHold = null
    if (heldOffer.timer !== undefined) clearTimeout(heldOffer.timer)
    heldOffer.unbindPointer?.()
    for (const el of qmOffersHost.querySelectorAll<HTMLElement>('.qm-offer[aria-pressed="true"]')) {
      el.removeAttribute('aria-pressed')
    }
    heldOffer.hands.do(heldOffer.offer, 'up')
  }

  const offerGlyph = (offer: Offer & { code?: string }): string => {
    const dyn = actions.dynamicCodeOf(`offer:${offer.rule}/${offer.id}`)
    const code = dyn || offer.code || ''
    return code ? formatKeyCode(code) : '—'
  }

  const renderQuickOffers = (force = false) => {
    const h = resolveHands()
    const offered = h?.offered ?? []
    const sig = offered.map((of) => `${of.rule}/${of.id}\0${of.word}\0${of.hold ? 1 : 0}\0${offerGlyph(of)}`).join('\n')
    if (!force && sig === lastQuickOffersSig) return
    lastQuickOffersSig = sig
    qmCount.textContent = offered.length ? String(offered.length) : '0'

    const activeEl = document.activeElement
    const focusedOffer = activeEl instanceof HTMLElement && qmOffersHost.contains(activeEl)
      ? activeEl.dataset.qmOffer ?? null
      : null

    if (!offered.length) {
      const empty = document.createElement('p')
      empty.className = 'qm-empty'
      empty.textContent = 'No active rule offers right now.'
      qmOffersHost.replaceChildren(empty)
      if (focusedOffer) {
        const items = quickFocusables()
        ;(items.find((el) => el !== qmCloseBtn) ?? items[0])?.focus()
      }
      return
    }

    const buttons = offered.map((offer) => {
      const id = `${offer.rule}/${offer.id}`
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'vx-hw-key qm-btn qm-offer'
      b.dataset.qmOffer = id
      const main = document.createElement('span')
      main.className = 'qm-btn-main'
      const kbd = document.createElement('kbd')
      kbd.className = 'qm-kbd'
      kbd.textContent = offerGlyph(offer)
      const lbl = document.createElement('span')
      lbl.className = 'qm-lbl'
      lbl.textContent = offer.word
      main.append(kbd, lbl)
      const tag = document.createElement('span')
      tag.className = 'qm-tag'
      tag.textContent = offer.hold ? 'Hold' : 'Tap'
      b.append(main, tag)
      if (offer.hold) {
        if (quickHold?.offer.rule === offer.rule && quickHold?.offer.id === offer.id) {
          b.setAttribute('aria-pressed', 'true')
        }
        b.addEventListener('pointerdown', (e) => {
          if (e.button !== 0 && e.pointerType === 'mouse') return
          e.preventDefault()
          try { b.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
          endQuickHold()
          const cur = resolveHands()
          if (!cur) return
          const pointerId = e.pointerId
          const onWinPointerEnd = (ev: PointerEvent) => {
            if (ev.pointerId !== pointerId) return
            if (quickHold?.offer === offer && quickHold.timer === undefined) endQuickHold()
          }
          addEventListener('pointerup', onWinPointerEnd, true)
          addEventListener('pointercancel', onWinPointerEnd, true)
          const unbindPointer = () => {
            removeEventListener('pointerup', onWinPointerEnd, true)
            removeEventListener('pointercancel', onWinPointerEnd, true)
          }
          quickHold = { hands: cur, offer, unbindPointer }
          b.setAttribute('aria-pressed', 'true')
          cur.do(offer, 'down')
        })
        for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
          b.addEventListener(ev, () => {
            if (ev === 'lostpointercapture' && !b.isConnected) return
            b.removeAttribute('aria-pressed')
            if (quickHold?.offer === offer && quickHold.timer === undefined) endQuickHold()
          })
        }
        // Keyboard / gamepad A (`detail === 0`) tap route for held offers so nothing sticks down.
        b.addEventListener('click', (e) => {
          if (e.detail !== 0) return
          const cur = resolveHands()
          if (!cur) return
          endQuickHold()
          cur.do(offer, 'down')
          b.setAttribute('aria-pressed', 'true')
          const hold: NonNullable<typeof quickHold> = { hands: cur, offer }
          hold.timer = setTimeout(() => {
            if (quickHold === hold) endQuickHold()
          }, 160)
          quickHold = hold
        })
      } else {
        b.addEventListener('click', () => {
          resolveHands()?.do(offer)
        })
      }
      return b
    })
    qmOffersHost.replaceChildren(...buttons)
    if (focusedOffer) {
      const restoreBtn = buttons.find((b) => b.dataset.qmOffer === focusedOffer) ?? buttons[0]
      restoreBtn?.focus()
    }
  }

  const syncQuickWorld = (force = false) => {
    const dev = o.input.device === 'pad' ? 'pad' : coarse.matches ? 'touch' : 'keyboard'
    const eng = getGlobalEngine()
    const sky = eng?.realmControls?.sky
    const raining = sky?.weather === 'rain', shared = sky?.shared === true
    const clockText = formatQuickHour(sky && clockHour(sky.hour))
    const bindPill = actions.glyph('quickMenu', dev)
    const summonGlyph = actions.glyph('grab', 'keyboard')
    const canSummon = quickActions.canSummonCar ? quickActions.canSummonCar() : true
    const canRepair = Boolean(quickActions.repairCar && (quickActions.canRepairCar ? quickActions.canRepairCar() : true))
    const repairGlyph = actions.glyph('vehicleAction', dev)
    const phoneGlyph = actions.glyph('phone', dev)
    const settingsGlyph = actions.glyph('settings', dev)
    const hintText = dev === 'pad'
      ? 'D-pad Navigate · A Select · B Close'
      : dev === 'touch'
        ? 'Tap action · × Close'
        : '↑↓ Navigate · ↵ Select · Esc Close'
    const sig = `${dev}|${raining ? 1 : 0}|${clockText}|${bindPill}|${summonGlyph}|${canSummon ? 1 : 0}|${canRepair ? 1 : 0}|${repairGlyph}|${phoneGlyph}|${settingsGlyph}|${hintText}|${shared ? 1 : 0}`
    // (Its seconds count down while the menu is open.)
    const passive = passiveMode()
    qmPassiveBtn.hidden = !passive
    if (passive) {
      const tag = passiveTag(passive), chosen = String(passive.state === 'on' || passive.state === 'waiting')
      if (qmPassiveState.textContent !== tag) qmPassiveState.textContent = tag
      if (qmPassiveBtn.getAttribute('aria-pressed') !== chosen) qmPassiveBtn.setAttribute('aria-pressed', chosen)
    }
    if (!force && sig === lastQuickWorldSig) return
    lastQuickWorldSig = sig
    qmBindPill.textContent = bindPill
    qmSummonBtn.hidden = !canSummon
    qmSummonBtn.disabled = !canSummon
    qmSummonKbd.textContent = summonGlyph
    qmRepairBtn.hidden = !canRepair
    qmRepairBtn.disabled = !canRepair
    qmRepairKbd.textContent = repairGlyph
    qmRainBtn.setAttribute('aria-pressed', String(raining))
    qmRainState.textContent = raining ? 'On' : 'Off'
    qmClockOut.value = clockText
    qmPhoneKbd.textContent = phoneGlyph
    qmSettingsKbd.textContent = settingsGlyph
    // (A shared city's sky is everyone's.)
    for (const b of [qmRainBtn, qmHourBackBtn, qmHourFwdBtn]) b.disabled = shared
    qmHint.textContent = shared ? 'The server sets the time and weather here' : hintText
  }

  const syncQuickMenu = (force = false) => {
    renderQuickOffers(force)
    syncQuickWorld(force)
  }

  const hasOtherQuickModal = () =>
    html.classList.contains('phone-open') ||
    [...document.querySelectorAll('dialog[open], [aria-modal="true"], [popover]:popover-open, #ask.open')]
      .some((el) => el !== quickEl && !el.closest('[hidden]'))

  const setQuickMenu = (on: boolean) => {
    if (on === quickOpen) return
    if (on) {
      if (!o.engaged()) return
      if (wheelOpen() || root.classList.contains('open') || hasOtherQuickModal()) return
      const hsm = getActiveAppHsm()
      hsm.releasePointerLock('quick-menu')
      quickPrevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      quickOpen = true
      quickEl.hidden = false
      quickEl.dataset.padMenu = ''
      html.classList.add('quick-menu-open')
      leaveQuickModal ??= hsm.pushModal({
        id: 'quick-menu',
        kind: 'quick-menu',
        priority: 10,
        pausesSim: false,
        releasesPointerLock: false,
        blocksSettingsEscape: true,
        captureKeys: true,
        onKeyDown: (ev) => handleQuickMenuKeyDown(ev),
        onEscape: () => { setQuickMenu(false); return true },
      })
      leaveQuick = o.input.push({
        name: 'quick-menu',
        solid: true,
        still: true,
        text: true,
        cancel: () => setQuickMenu(false),
      })
      syncQuickMenu(true)
      const items = quickFocusables()
      const first = items.find((el) => el !== qmCloseBtn) ?? items[0]
      first?.focus({ focusVisible: true } as FocusOptions)
      return
    }
    endQuickHold()
    quickOpen = false
    quickEl.hidden = true
    delete quickEl.dataset.padMenu
    html.classList.remove('quick-menu-open')
    leaveQuickModal?.()
    leaveQuickModal = null
    leaveQuick?.()
    leaveQuick = null
    const restore = quickPrevFocus
    quickPrevFocus = null
    if (restore && restore.isConnected && restore.getClientRects().length > 0 && !quickEl.contains(restore)) {
      restore.focus()
    } else if (document.activeElement instanceof HTMLElement && quickEl.contains(document.activeElement)) {
      document.activeElement.blur()
    }
  }

  qmCloseBtn.addEventListener('click', () => setQuickMenu(false))
  qmSummonBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.summonCar) quickActions.summonCar()
    else getGlobalEngine()?.summonCar?.()
  })
  qmRepairBtn.addEventListener('click', () => {
    setQuickMenu(false)
    quickActions.repairCar?.()
  })
  qmRainBtn.addEventListener('click', () => {
    if (quickActions.toggleRain) quickActions.toggleRain()
    else {
      const sky = getGlobalEngine()?.realmControls?.sky
      if (sky) sky.set(sky.weather === 'rain' ? 'clear' : 'rain')
    }
    syncQuickWorld(true)
  })
  qmPassiveBtn.addEventListener('click', () => {
    const passive = passiveMode()
    passive?.set(passive.state === 'off' || passive.state === 'ending')
    syncQuickWorld(true)
  })
  const stepQuickHour = (delta: number) => {
    if (quickActions.stepHour) quickActions.stepHour(delta)
    else {
      const sky = getGlobalEngine()?.realmControls?.sky
      if (sky) sky.glide(clockHour(sky.hour) + delta)
    }
    syncQuickWorld(true)
  }
  qmHourBackBtn.addEventListener('click', () => stepQuickHour(-0.5))
  qmHourFwdBtn.addEventListener('click', () => stepQuickHour(0.5))
  qmPhoneBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.openPhone) quickActions.openPhone()
    else getGlobalEngine()?.phone?.toggle?.()
  })
  qmSettingsBtn.addEventListener('click', () => {
    setQuickMenu(false)
    if (quickActions.openSettings) quickActions.openSettings()
    else getGlobalEngine()?.realmControls?.fold?.(false)
  })

  // Capture-phase keyboard handling while Quick Menu is open, routed via AppHsm (#1493):
  // prevents Escape from falling through to Settings and ArrowUp from leaking through to Phone.
  const handleQuickMenuKeyDown = (e: KeyEventLike): boolean => {
    if (!quickOpen) return false
    if (e.code === 'Escape' || e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      setQuickMenu(false)
      return true
    }
    if (!e.repeat && !e.altKey && !e.ctrlKey && !e.metaKey && e.code !== undefined && actions.matches('quickMenu', e.code)) {
      e.preventDefault()
      e.stopImmediatePropagation()
      setQuickMenu(false)
      return true
    }
    if (e.code === 'Tab' || e.code === 'ArrowDown' || e.code === 'ArrowUp') {
      const items = quickFocusables()
      if (!items.length) return false
      e.preventDefault()
      e.stopImmediatePropagation()
      const cur = document.activeElement instanceof HTMLElement ? items.indexOf(document.activeElement) : -1
      const stepBy = (e.code === 'ArrowUp' || (e.code === 'Tab' && e.shiftKey)) ? -1 : 1
      const nextIdx = cur < 0 ? (stepBy < 0 ? items.length - 1 : 0) : (cur + stepBy + items.length) % items.length
      items[nextIdx]?.focus({ focusVisible: true } as FocusOptions)
      return true
    }
    return false
  }

  addEventListener('pointerdown', (e) => {
    if (!quickOpen) return
    if (e.target instanceof Node && quickEl.contains(e.target)) return
    setQuickMenu(false)
  }, true)

  const onQuickMenuKey = (e: KeyboardEvent) => {
    if (!o.engaged() || e.altKey || e.ctrlKey || e.metaKey) return false
    if (e.repeat) return quickOpen
    if (quickOpen) {
      setQuickMenu(false)
      return true
    }
    if (wheelOpen() || root.classList.contains('open') || hasOtherQuickModal()) return false
    setQuickMenu(true)
    return quickOpen
  }
  let boundQuickCode = ''
  let unbindQuickKey: (() => void) | null = null
  const syncQuickKeyBinding = () => {
    const next = actions.codeOf('quickMenu')
    if (next === boundQuickCode) return
    unbindQuickKey?.()
    unbindQuickKey = null
    boundQuickCode = next
    if (next) unbindQuickKey = o.input.always(next, onQuickMenuKey) ?? null
  }
  syncQuickKeyBinding()

  return {
    get open() { return quickOpen },
    set: setQuickMenu,
    setActions(next: QuickMenuActions) { quickActions = { ...next } },
    bindingsChanged() {
      syncQuickKeyBinding()
      if (quickOpen) syncQuickMenu(true)
    },
    frame(blocked: boolean) {
      if (quickOpen && blocked) setQuickMenu(false)
      if (quickOpen) syncQuickMenu()
    },
  }
}
