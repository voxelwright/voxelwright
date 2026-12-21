import { actions } from "../actions.ts"
import { DRIVE_ICONS, type Kit } from "./weapons.ts"
import type { touchKeys } from "./touch.ts"
import type { HudOptions } from "./context.ts"

/** Queue early adoptions until the kit is live and budget work on newly mounted keys. */
export function hudKit(o: Pick<HudOptions, 'ui'>, coarse: MediaQueryList) {
  const root = o.ui.root, html = document.documentElement
  // ── Kit adoption (the slim look holds in the first view and in play: what the kit built before this sheet came is built again) ──
  const pendingKit: ((k: Kit) => void)[] = []
  const kitDo = (fn: (k: Kit) => void) => { if (o.ui.kit) fn(o.ui.kit); else pendingKit.push(fn) }
  const flushKit = () => {
    const k = o.ui.kit
    if (!k || !pendingKit.length) return
    while (pendingKit.length) pendingKit.shift()!(k)
  }
  const adoptOne = (el: HTMLElement | null) => {
    if (!el) return
    kitDo((k) => { if (!el.hasAttribute('data-vx-live')) k.adopt(el) })
  }
  const refreshAll = (k: Kit) => {
    for (const el of document.querySelectorAll<HTMLElement>('#realm [data-vx-live], #first [data-vx-live]')) if (el.offsetWidth && el.offsetHeight) k.refresh?.(el)
    // (By touch the riding keys and the phone and radio keys are lenses, #1333: not voxel keys.)
    const keys = coarse.matches ? ['#lobby-tag', '[data-panel="wand-take"] button'] : ['#lobby-tag', '#ask-row .ask-voxel', '[data-panel="wand-take"] button', '[data-panel="living"] .vx-button', '[data-panel="summon"] .vx-button', '[data-panel="phone-trigger"] .vx-button', '[data-panel="radio-trigger"] .vx-button']
    for (const sel of keys) {
      for (const el of document.querySelectorAll<HTMLElement>(sel)) {
        if (!el.hasAttribute('data-vx-live')) k.adopt(el)
        else if (el.offsetWidth && el.offsetHeight) k.refresh?.(el)
      }
    }
  }

  // ── The wand's key (non-wheel modes) ──
  let wandKey: HTMLButtonElement | null = null
  const wandKeyed = () => {
    const el = wandKey ?? document.querySelector<HTMLButtonElement>('[data-panel="wand-take"] button')
    if (!el) return
    if (!wandKey) {
      wandKey = el
      el.classList.add('vx-button')
      el.querySelector('i')?.replaceWith(Object.assign(document.createElement('kbd'), { className: 'vx-kbd', textContent: actions.glyph('wand', 'keyboard') }))
      adoptOne(el)
    }
    // (Live collections, not queries: this runs every frame, and the kit may build the key's cap again.)
    const kbd = el.getElementsByClassName('vx-kbd')[0] as HTMLElement | undefined
    const wandGlyph = actions.glyph('wand', 'keyboard')
    if (kbd) {
      const lbl = (kbd.getElementsByClassName('vx-label')[0] as HTMLElement | undefined) ?? kbd
      if (lbl.textContent !== wandGlyph) { lbl.textContent = wandGlyph; o.ui.kit?.refresh?.(kbd) }
    }
    const on = String(el.classList.contains('on'))
    if (el.getAttribute('aria-pressed') !== on) el.setAttribute('aria-pressed', on)
  }

  let looked = false, askWasOpen = false, lastTouch = coarse.matches
  let lastKitScan = -Infinity, lastElProbe = -Infinity, wasRiding = false, wasDriving = false, wasShooter = false, wasReloadVis = false, kitPending = false
  let askEl: HTMLElement | null = null
  let reloadEl: HTMLElement | null = null
  let askVoxelEl: HTMLElement | null = null
  let driveEl: HTMLElement | null = null, wasDriveVis = false

  const firstLook = () => {
    if (o.ui.kit && !looked) {
      looked = true
      refreshAll(o.ui.kit)
    }
  }

  const frame = (now: number, touch: boolean, decorateAction: ReturnType<typeof touchKeys>['decorateAction']) => {
    if (wandKey) wandKeyed()
    // Ensure Ask collapsed trigger voxel backing & dynamically mounted riding keys are adopted into slim.
    // Scan immediately on state transitions or while a batched vehicle mount is draining; otherwise poll at ~0.7 Hz
    // so steady-state traversal avoids frequent querySelectorAll + offsetWidth layout reads.
    if (o.ui.kit) {
      const riding = html.classList.contains('riding')
      const driving = riding && html.classList.contains('driving')
      const shooterActive = html.classList.contains('shooter-hud')
      const modeChanged = riding !== wasRiding || driving !== wasDriving || shooterActive !== wasShooter || touch !== lastTouch
      const probeMissing = modeChanged || now - lastElProbe >= 400
      if (probeMissing) {
        lastElProbe = now
        if (!askEl || !askEl.isConnected) askEl = document.getElementById('ask')
        if (!reloadEl || !reloadEl.isConnected) reloadEl = root.querySelector<HTMLElement>('.act .reload')
        if (!driveEl || !driveEl.isConnected) driveEl = root.querySelector<HTMLElement>('.act .drive')
      }
      const askOpen = !!askEl?.classList.contains('open')
      const reloadVis = Boolean(reloadEl && reloadEl.isConnected && !reloadEl.hidden)
      const driveVis = Boolean(driveEl && driveEl.isConnected && !driveEl.hidden)
      const stateChanged = askOpen !== askWasOpen || modeChanged || reloadVis !== wasReloadVis || driveVis !== wasDriveVis
      if (stateChanged || kitPending || now - lastKitScan >= 1500) {
        lastKitScan = now
        kitPending = false
        if (!wandKey) wandKeyed()
        if (!askVoxelEl || !askVoxelEl.isConnected) askVoxelEl = document.querySelector<HTMLElement>('#ask-row .ask-voxel')
        const askVoxel = askVoxelEl
        if (askVoxel && !askOpen) {
          const needAdopt = !askVoxel.hasAttribute('data-vx-live')
          const needRefresh = !needAdopt && (askWasOpen || lastTouch !== touch)
          if ((needAdopt || needRefresh) && askVoxel.offsetWidth && askVoxel.offsetHeight) {
            if (needAdopt) o.ui.kit.adopt(askVoxel)
            else o.ui.kit.refresh?.(askVoxel)
          }
        }
        askWasOpen = askOpen
        wasRiding = riding
        wasDriving = driving
        wasShooter = shooterActive
        wasReloadVis = reloadVis
        wasDriveVis = driveVis
        // The phone & radio keys beside Settings, slim voxel keys as the gear is (#255): made after the kit's first
        // look round, and shown and put away by display, so each is taken up whenever it is seen and not yet drawn.
        if (!touch) for (const el of document.querySelectorAll<HTMLElement>('[data-panel="phone-trigger"] .vx-button:not([data-vx-live]), [data-panel="radio-trigger"] .vx-button:not([data-vx-live])')) if (el.offsetWidth && el.offsetHeight) o.ui.kit.adopt(el)
        if (riding) {
          const els = document.querySelectorAll<HTMLElement>('[data-panel="living"] :is(.vx-button, .vx-recess)')
          // Pass 1: icon decoration (DOM writes only) before reading layout to avoid 12x style/layout thrashing on mount (#255).
          if (driving && touch) {
            for (const el of els) {
              const act = el.dataset.act ?? ''
              if (DRIVE_ICONS[act]) decorateAction(el, DRIVE_ICONS[act], el.textContent?.trim() || act)
            }
          }
          // Pass 2: budget kit.adopt() to 2 buttons per frame so mounting a vehicle on mobile never stalls the main thread.
          const toAdopt: HTMLElement[] = []
          for (const el of els) {
            // (Driving by touch the keys are lenses, #1333: only the wheel's recess is the kit's.)
            if (driving && touch && el.classList.contains('vx-button')) continue
            if (!el.hasAttribute('data-vx-live') && el.offsetWidth && el.offsetHeight) {
              toAdopt.push(el)
              if (toAdopt.length >= 2) { kitPending = true; break }
            }
          }
          for (const el of toAdopt) o.ui.kit.adopt(el)
        } else if (!touch) {
          for (const el of document.querySelectorAll<HTMLElement>('[data-panel="summon"] .vx-button:not([data-vx-live]), #realm .act .vx-button:not([data-vx-live])')) {
            if (el.offsetWidth && el.offsetHeight) o.ui.kit.adopt(el)
          }
        }
        if (lastTouch !== touch) {
          lastTouch = touch
          refreshAll(o.ui.kit)
        }
      }
    } else if (!wandKey && now - lastKitScan >= 1500) {
      lastKitScan = now
      wandKeyed()
    }
  }

  return { kitDo, flushKit, adoptOne, firstLook, frame, wandKeyed }
}
