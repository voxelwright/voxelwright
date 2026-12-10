// DoorSmash Smartphone App UI mounted inside the extensible PhoneOS (`phone.ts`).
// Five crisp tabs inside the handheld screen:
//   1. Orders  — Incoming dispatch offers (with distance, pay, upfront vs post tip, hazard tags) & Active stacked orders
//   2. Route   — Apple Maps / Google Maps–style reorderable multi-stop GPS + supermarket checklist + Hangouts
//   3. Cargo   — Death Stranding–style interactive spatial cargo grid (Move, Rotate, Seal Lid, Eat Food 🍔!)
//   4. Chat    — Live customer messages with quick replies, custom text, ignore, and send 🖕!
//   5. Upgrades — Buy delivery-specific cargo/mount & lighting upgrades for any player vehicle + summon free Delivery Scooter or open Valet!
import { itemDims, type CargoItem } from './delivery-cargo.ts'
import type { DeliveryController, ShiftFocus } from './delivery.ts'
import {
  cargoGridSizeFor,
  DELIVERY_LIGHTING,
  DELIVERY_SCOOTER_ID,
  getVehicleDef,
  listUpgradableVehicles,
  PRACTICAL_UPGRADES,
} from './delivery-vehicles.ts'
import { formatDistance } from './gps.ts'
import type { PhoneApp } from './phone.ts'

type TabId = 'orders' | 'route' | 'cargo' | 'chat' | 'upgrades'

const STYLE = /* css */ `
.ds-app {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: #17181c;
  color: #f2ece1;
  font-family: -apple-system, BlinkMacSystemFont, "IBM Plex Sans", system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
  color-scheme: dark;
}
.ds-hdr {
  flex: none;
  padding: 7px 10px 9px;
  background: #17181c;
  border-bottom: 1px solid #393533;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ds-brand { display: flex; flex-direction: column; }
.ds-title { font: 700 16px/1 -apple-system, system-ui, sans-serif; letter-spacing: -0.02em; }
.ds-sub { font: 550 10.5px/1.2 -apple-system, system-ui, sans-serif; opacity: 0.86; margin-top: 2px; }
.ds-stats {
  display: flex;
  align-items: center;
  gap: 6px;
  font: 700 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
}
.ds-pill {
  padding: 3px 7px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.28);
  white-space: nowrap;
}
.ds-pill.cash { color: #5eead4; }
.ds-pill.star { color: #f2d0a6; }

.ds-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  mask-image: linear-gradient(#000 calc(100% - 6px), transparent);
  padding: 8px 9px 13px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ds-card {
  flex: none;
  padding: 9px;
  border-radius: 10px;
  background: #212329;
  border: 1px solid rgba(255, 255, 255, 0.09);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ds-card.offer { border-color: #684637; }
.ds-card.market { border-color: #375650; }
.ds-card.receipt { border-color: rgba(94, 234, 212, 0.52); background: linear-gradient(180deg, rgba(94, 234, 212, 0.14), rgba(255, 255, 255, 0.04)); }
.ds-card.warn { border-color: rgba(224, 181, 135, 0.55); background: rgba(224, 181, 135, 0.12); }

.ds-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.ds-name { font: 700 12.5px/1.2 -apple-system, system-ui, sans-serif; }
.ds-meta { font: 500 11px/1.25 -apple-system, system-ui, sans-serif; color: #c3b9ad; }
.ds-pay { font: 800 14px/1 -apple-system, system-ui, sans-serif; color: #5eead4; }
.ds-tags { display: flex; flex-wrap: wrap; gap: 4px; }
.ds-tag {
  padding: 3px 6px;
  border-radius: 4px;
  font: 700 9.5px/1.2 -apple-system, system-ui, sans-serif;
  background: #312e2d;
  color: #e9ded3;
}
.ds-tag.hot { background: rgba(212, 114, 69, 0.25); color: #f1b38e; }
.ds-tag.liq { background: rgba(94, 234, 212, 0.25); color: #9cded5; }
.ds-tag.bad { background: rgba(239, 68, 68, 0.28); color: #fca5a5; }
.ds-tag.good { background: rgba(94, 234, 212, 0.25); color: #5eead4; }

.ds-btns { display: flex; gap: 6px; flex-wrap: wrap; }
.ds-btn {
  flex: 1;
  min-width: 60px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.09);
  color: #f2ece1;
  font: 700 11px/1.1 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  touch-action: manipulation;
  text-align: center;
}
.ds-btn:disabled { opacity: 0.4; cursor: default; }
.ds-btn.primary { background: #f2ece1; border-color: #f2ece1; color: #241c18; }
.ds-btn.green { background: #25423e; border-color: #43756b; color: #9cebdd; }
.ds-btn.amber { background: #49362b; border-color: #785640; color: #f1c4a6; }
@media (hover: hover) and (pointer: fine) {
  .ds-btn:hover:not(:disabled) { border-color: #b9afa4; }
  .ds-btn.primary:hover:not(:disabled) { background: #e8d5c2; }
}
.ds-btn.danger { background: rgba(220, 38, 38, 0.3); border-color: rgba(248, 113, 113, 0.55); color: #fecaca; }
.ds-btn.sm { flex: none; padding: 5px 8px; font-size: 10.5px; min-width: 0; }

/* Cargo Bay Grid */
.ds-grid-wrap {
  display: grid;
  gap: 5px;
  padding: 8px;
  border-radius: 12px;
  background: #18171b;
  border: 1.5px solid rgba(255, 255, 255, 0.12);
}
.ds-cell {
  min-height: 46px;
  border-radius: 8px;
  border: 1px dashed rgba(255, 255, 255, 0.15);
  background: rgba(255, 255, 255, 0.03);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  color: #b9afa4;
  cursor: pointer;
  padding: 3px;
  text-align: center;
}
.ds-cell.thermal { border-color: rgba(212, 114, 69, 0.5); background: rgba(212, 114, 69, 0.09); color: #f1b38e; }
.ds-cell.liquid { border-color: rgba(94, 234, 212, 0.5); background: rgba(94, 234, 212, 0.09); color: #9cded5; }
.ds-cell.occ {
  border-style: solid;
  border-color: rgba(94, 234, 212, 0.55);
  background: rgba(94, 234, 212, 0.18);
  color: #f2ece1;
}
.ds-cell.sel { box-shadow: 0 0 0 2px #f2d0a6; }
.ds-cell.hazard { border-color: #ef4444; background: rgba(239, 68, 68, 0.24); }
.ds-bar {
  width: 100%;
  height: 4px;
  border-radius: 99px;
  background: rgba(255, 255, 255, 0.14);
  overflow: hidden;
  margin-top: 3px;
}
.ds-bar > i { display: block; height: 100%; background: #5eead4; }
.ds-bar.low > i { background: #ef4444; }

/* Chat Bubbles */
.ds-msgs { display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.ds-msg {
  max-width: 86%;
  overflow-wrap: anywhere;
  user-select: text;
  -webkit-user-select: text;
  padding: 7px 10px;
  border-radius: 12px;
  font: 500 11.5px/1.3 -apple-system, system-ui, sans-serif;
}
.ds-msg.customer { align-self: flex-start; background: rgba(255, 255, 255, 0.11); color: #f2ece1; border-bottom-left-radius: 4px; }
.ds-msg.driver { align-self: flex-end; background: #53382e; color: #f2ece1; border-bottom-right-radius: 4px; }
.ds-msg.system { align-self: center; background: transparent; color: #b9afa4; font-size: 10.5px; text-align: center; }
/* The reply line sits under the list, outside what render() rebuilds, so a typed reply, its focus and caret
   (and an IME composition) live through every update (#384). */
.ds-chat-form {
  flex: none;
  display: flex;
  gap: 5px;
  padding: 7px 10px;
  background: #17181c;
  border-top: 1px solid rgba(255, 255, 255, 0.08);
}
.ds-chat-form[hidden] { display: none; }
.ds-chat-input {
  flex: 1;
  min-width: 0;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.35);
  color: #f2ece1;
  font: 500 16px/1.2 -apple-system, system-ui, sans-serif;
  user-select: text;
  -webkit-user-select: text;
}

/* Vehicle selector inside Upgrades tab */
.ds-select {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(0, 0, 0, 0.35);
  color: #f2ece1;
  font: 600 12px/1.2 -apple-system, system-ui, sans-serif;
  cursor: pointer;
}
.ds-select option { background: #191d22; color: #f2ece1; }

/* Bottom Tab Bar */
.ds-tabs {
  flex: none;
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  background: #17181c;
  border-top: 1px solid rgba(255, 255, 255, 0.09);
  padding: 4px 4px 5px;
  gap: 2px;
}
.ds-tab {
  position: relative;
  border: 0;
  background: transparent;
  color: #c3b9ad;
  font: 700 9.5px/1.15 -apple-system, system-ui, sans-serif;
  padding: 5px 2px;
  border-radius: 8px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}
.ds-tab.on { color: #eea583; background: rgba(212, 114, 69, 0.12); }
.ds-tab-ic { display: grid; place-items: center; }
.ds-tab-dot {
  position: absolute;
  top: 2px;
  right: 6px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #d47245;
}

/* Shift Status Bar & Sign-Up Card */
.ds-shift-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 11px;
  background: rgba(94, 234, 212, 0.14);
  border: 1px solid rgba(94, 234, 212, 0.45);
}
.ds-shift-live {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font: 700 11px/1.15 -apple-system, system-ui, sans-serif;
  color: #96ebd9;
}
.ds-live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #5eead4;
  flex: none;
}
.ds-shift-card {
  padding: 12px;
  border-radius: 14px;
  background: linear-gradient(155deg, #302521, #212329);
  border: 1px solid rgba(212, 114, 69, 0.42);
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.ds-focus-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 5px;
}
.ds-focus-btn {
  padding: 6px 4px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.06);
  color: #e1d5c8;
  font: 700 10px/1.15 -apple-system, system-ui, sans-serif;
  cursor: pointer;
  text-align: center;
}
.ds-focus-btn.on {
  background: rgba(212, 114, 69, 0.24);
  border-color: #eea583;
  color: #f2ece1;
}

.ds-app :is(button, input, textarea):focus-visible { outline: 2px solid #5eead4; outline-offset: -2px; }
.ds-app :is(input, textarea) { font-size: 16px; }
.keyboard-up .ds-app:has(.ds-chat-input:focus) .ds-tabs { display: none; }
.ds-tag::before { content: '◆ ' / ''; }
.ds-tag.hot::before { content: '▲ ' / ''; }
.ds-tag.liq::before { content: '◈ ' / ''; }
.ds-tag.bad::before { content: '! ' / ''; }
.ds-tag.good::before { content: '✓ ' / ''; }

@media (prefers-contrast: more) {
  .ds-app :is(.ds-hdr, .ds-card, .ds-btn, .ds-chat-input, .ds-tabs) { border-color: #b9afa4; }
  .ds-app :is(.ds-meta, .ds-sub, .ds-tab) { color: #f2ece1; }
}
@media (prefers-reduced-transparency: reduce) {
  .ds-scroll { mask-image: none; }
}
html[data-vx-solid="1"] .ds-scroll { mask-image: none; }

/* Compact dashboard car-mount scaling when open on mobile while driving */
[data-panel="phone"].mobile-drive-dock .ds-hdr { padding: 4px 8px 3px; }
[data-panel="phone"].mobile-drive-dock .ds-title { font-size: 11.5px; }
[data-panel="phone"].mobile-drive-dock .ds-sub { display: none; }
[data-panel="phone"].mobile-drive-dock .ds-scroll { padding: 5px 6px; gap: 5px; }
[data-panel="phone"].mobile-drive-dock .ds-shift-bar { padding: 4px 7px; border-radius: 9px; }
[data-panel="phone"].mobile-drive-dock .ds-card,
[data-panel="phone"].mobile-drive-dock .ds-shift-card { padding: 6px 7px; border-radius: 10px; gap: 4px; }
[data-panel="phone"].mobile-drive-dock .ds-btn { padding: 4px 6px; font-size: 10px; }
[data-panel="phone"].mobile-drive-dock .ds-tabs { padding: 2px 3px 2px; }
[data-panel="phone"].mobile-drive-dock .ds-tab { padding: 2.5px 1px; font-size: 8.5px; gap: 1px; }
[data-panel="phone"].mobile-drive-dock .ds-tab-ic svg { width: 12px; height: 12px; }
/* Docked on a touch phone while driving: no typing, and the line would leave the 211 px dock no room for the
   thread. The quick replies stay; a draft waits in the hidden line for the phone to come off the dock. */
[data-panel="phone"].mobile-drive-dock .ds-chat-form { display: none; }

/* Touch: every key is a 44 px target, docked or not, and the reply text is 16 px so iOS does not zoom (#387). */
@media (pointer: coarse) {
  .ds-btn,
  [data-panel="phone"].mobile-drive-dock .ds-btn { min-height: 44px; box-sizing: border-box; }
  .ds-btn.sm { min-width: 44px; }
  .ds-chat-input, .ds-select { font-size: 16px; min-height: 44px; box-sizing: border-box; }
}
`

const lineIcon = (path: string, size = 15) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`

const DOORSMASH_ICON = lineIcon('<path d="M4 11h16l1 6H3Zm5 0V7h6v4M5 17v2m14-2v2M7 14h1m8 0h1"/>', 23)

export function createDoorSmashApp(ctrl: DeliveryController): PhoneApp {
  return {
    id: 'doorsmash',
    name: 'DoorSmash',
    subtitle: 'SF Food & Market Delivery',
    accent: '#d47245',
    iconSvg: DOORSMASH_ICON,
    order: 1,
    badge: () => {
      const unread = ctrl.activeOrders.reduce((n, o) => n + o.unreadChat, 0)
      const offerCount = ctrl.onShift ? ctrl.offers.length : 0
      const count = unread + offerCount
      return count > 0 ? count : null
    },
    mount(container, ctx) {
      if (typeof document !== 'undefined' && !document.getElementById('vw-doorsmash-style')) {
        const st = document.createElement('style')
        st.id = 'vw-doorsmash-style'
        st.textContent = STYLE
        document.head.append(st)
      }

      let tab: TabId = 'orders'
      let renderedTab: TabId | null = null
      let selectedItemId: string | null = null
      let selectedChatOrderId: string | null = null
      let selectedUpgradeVehicleId: string | null = null
      let selectedFocus: ShiftFocus = ctrl.shift.focus ?? 'citywide'
      let shopNotice = ''

      const root = document.createElement('div')
      root.className = 'ds-app'
      root.innerHTML = `
        <div class="ds-hdr">
          <div class="ds-brand">
            <div class="ds-title">DoorSmash</div>
            <div class="ds-sub"></div>
          </div>
          <div class="ds-stats">
            <span class="ds-pill star"></span>
            <span class="ds-pill cash"></span>
          </div>
        </div>
        <div class="ds-scroll"></div>
        <div class="ds-tabs">
          <button type="button" class="ds-tab on" data-tab="orders"><span class="ds-tab-ic">${lineIcon('<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M9 9h6m-6 4h6m-6 4h3"/>')}</span><span>Orders</span></button>
          <button type="button" class="ds-tab" data-tab="route"><span class="ds-tab-ic">${lineIcon('<path d="m3 6 6-2 6 2 6-2v14l-6 2-6-2-6 2ZM9 4v14m6-12v14"/>')}</span><span>GPS</span></button>
          <button type="button" class="ds-tab" data-tab="cargo"><span class="ds-tab-ic">${lineIcon('<path d="m3 8 9-4 9 4v9l-9 4-9-4Zm0 0 9 4 9-4m-9 4v9"/>')}</span><span>Cargo</span></button>
          <button type="button" class="ds-tab" data-tab="chat"><span class="ds-tab-ic">${lineIcon('<path d="M4 5h16v11h-9l-5 3v-3H4Zm4 5h8m-8 3h5"/>')}</span><span>Chat</span></button>
          <button type="button" class="ds-tab" data-tab="upgrades"><span class="ds-tab-ic">${lineIcon('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2-2 2.3-2.3Z"/>')}</span><span>Upgrades</span></button>
        </div>
      `
      container.append(root)

      const subEl = root.querySelector<HTMLElement>('.ds-sub')!
      const starEl = root.querySelector<HTMLElement>('.ds-pill.star')!
      const cashEl = root.querySelector<HTMLElement>('.ds-pill.cash')!
      const scrollEl = root.querySelector<HTMLElement>('.ds-scroll')!
      const tabBtns = [...root.querySelectorAll<HTMLButtonElement>('.ds-tab')]

      // The chat reply line lives outside `.ds-scroll`, which render() rebuilds on every update: rebuilding a
      // focused input blurs it and drops what was typed (#384). Drafts are kept per order.
      const composer = document.createElement('form')
      composer.className = 'ds-chat-form'
      composer.hidden = true
      composer.innerHTML = `
        <input class="ds-chat-input" type="text" placeholder="Reply to customer" maxlength="120" aria-label="Reply to customer">
        <button type="submit" class="ds-btn sm primary">Send</button>
      `
      root.insertBefore(composer, root.querySelector('.ds-tabs'))
      const composerInput = composer.querySelector<HTMLInputElement>('.ds-chat-input')!
      const drafts = new Map<string, string>()
      let composerOrderId: string | null = null
      let msgsKeep: { orderId: string; top: number; atBottom: boolean } | null = null
      composerInput.addEventListener('input', () => {
        if (composerOrderId) drafts.set(composerOrderId, composerInput.value)
      })
      composer.addEventListener('submit', (e) => {
        e.preventDefault()
        // The thread is read now, not when the line was drawn: the order may have gone since.
        const id = composerOrderId
        const text = composerInput.value.trim()
        if (!id || !text || !ctrl.activeOrders.some((o) => o.id === id)) return
        composerInput.value = ''
        drafts.delete(id)
        ctrl.replyToOrder(id, text)
      })

      for (const b of tabBtns) {
        b.addEventListener('click', () => {
          tab = (b.dataset.tab as TabId) ?? 'orders'
          ctx.sfx('tap')
          render()
        })
      }

      const formatDur = (secs: number) => {
        const m = Math.floor(secs / 60)
        const s = Math.floor(secs % 60)
        return `${m}:${String(s).padStart(2, '0')}`
      }

      // Track shift, summary, and receipt timestamps on the controller's play clock so UI freezes when play is paused.
      let shiftStartPlayMs: number | null = ctrl.onShift
        ? ctrl.playNowMs - Math.max(0, performance.now() - ctrl.shift.startedAt)
        : null
      let seenShiftSummary = ctrl.lastShiftSummary
      let seenShiftSummaryPlayMs = ctrl.lastShiftSummary
        ? ctrl.playNowMs - Math.max(0, performance.now() - ctrl.lastShiftSummary.endedAt)
        : ctrl.playNowMs
      let seenReceipt = ctrl.lastReceipt
      let seenReceiptPlayMs = ctrl.lastReceipt
        ? ctrl.playNowMs - Math.max(0, performance.now() - ctrl.lastReceipt.atMs)
        : ctrl.playNowMs

      const syncPlayClocks = () => {
        const nowPlayMs = ctrl.playNowMs
        if (!ctrl.onShift) {
          shiftStartPlayMs = null
        } else if (shiftStartPlayMs === null || nowPlayMs < shiftStartPlayMs) {
          shiftStartPlayMs = nowPlayMs
        }
        if (ctrl.lastShiftSummary !== seenShiftSummary) {
          seenShiftSummary = ctrl.lastShiftSummary
          seenShiftSummaryPlayMs = nowPlayMs
        } else if (seenShiftSummary && nowPlayMs < seenShiftSummaryPlayMs) {
          seenShiftSummaryPlayMs = nowPlayMs
        }
        if (ctrl.lastReceipt !== seenReceipt) {
          seenReceipt = ctrl.lastReceipt
          seenReceiptPlayMs = nowPlayMs
        } else if (seenReceipt && nowPlayMs < seenReceiptPlayMs) {
          seenReceiptPlayMs = nowPlayMs
        }
      }

      const shiftElapsedSeconds = () => {
        syncPlayClocks()
        if (!ctrl.onShift || shiftStartPlayMs === null) return 0
        return Math.max(0, Math.round((ctrl.playNowMs - shiftStartPlayMs) / 1000))
      }

      const renderOrdersTab = () => {
        // 0. Shift status bar (when ON shift) OR Sign-Up card (when OFF shift)
        if (ctrl.onShift) {
          const sh = ctrl.shift
          const elapsedS = shiftElapsedSeconds()
          const bar = document.createElement('div')
          bar.className = 'ds-shift-bar'
          bar.innerHTML = `
            <div class="ds-shift-live">
              <span class="ds-live-dot"></span>
              <span class="ds-shift-meta"></span>
            </div>
            <button type="button" class="ds-btn sm danger ds-signoff">Sign Off</button>
          `
          bar.querySelector('.ds-shift-meta')!.textContent = `ON SHIFT · ${formatDur(elapsedS)} · $${sh.earnings.toFixed(2)} (${sh.completed})`
          bar.querySelector('.ds-signoff')!.addEventListener('click', () => {
            ctrl.endShift()
            render()
          })
          scrollEl.append(bar)
        } else {
          if (ctrl.lastShiftSummary && ctrl.playNowMs - seenShiftSummaryPlayMs < 120_000) {
            const sum = ctrl.lastShiftSummary
            const sc = document.createElement('div')
            sc.className = 'ds-card receipt'
            sc.innerHTML = `
              <div class="ds-row"><span class="ds-name">Shift Signed Off</span><span class="ds-pay">$${sum.earnings.toFixed(2)}</span></div>
              <div class="ds-meta">${sum.completed} deliver${sum.completed === 1 ? 'y' : 'ies'} · +${sum.likes} Likes · ${formatDur(sum.durationS)} on shift</div>
            `
            scrollEl.append(sc)
          }
          const card = document.createElement('div')
          card.className = 'ds-shift-card'
          card.innerHTML = `
            <div class="ds-row">
              <span class="ds-name">Ready to Deliver?</span>
              <span class="ds-tag">OFF SHIFT</span>
            </div>
            <div class="ds-meta">Sign up for a San Francisco shift to receive live delivery offers and notifications.</div>
            <div class="ds-focus-row">
              <button type="button" class="ds-focus-btn ${selectedFocus === 'citywide' ? 'on' : ''}" data-focus="citywide">Citywide</button>
              <button type="button" class="ds-focus-btn ${selectedFocus === 'restaurants' ? 'on' : ''}" data-focus="restaurants">Food</button>
              <button type="button" class="ds-focus-btn ${selectedFocus === 'supermarkets' ? 'on' : ''}" data-focus="supermarkets">Markets</button>
            </div>
            <button type="button" class="ds-btn primary ds-start-shift">Sign Up &amp; Start Shift</button>
          `
          for (const fb of card.querySelectorAll<HTMLButtonElement>('.ds-focus-btn')) {
            fb.addEventListener('click', () => {
              selectedFocus = (fb.dataset.focus as ShiftFocus) ?? 'citywide'
              ctx.sfx('tap')
              render()
            })
          }
          card.querySelector('.ds-start-shift')!.addEventListener('click', () => {
            ctrl.startShift({ focus: selectedFocus })
            render()
          })
          scrollEl.append(card)
        }

        // Show latest delivery receipt summary if just finished
        if (ctrl.lastReceipt && ctrl.playNowMs - seenReceiptPlayMs < 45_000) {
          const r = ctrl.lastReceipt
          const card = document.createElement('div')
          card.className = 'ds-card receipt'
          card.innerHTML = `
            <div class="ds-row"><span class="ds-name">Delivered · ${r.storeName}</span><span class="ds-pay">+$${r.totalPay.toFixed(2)}</span></div>
            <div class="ds-meta">Base $${r.basePay.toFixed(2)} · Time +$${r.timeBonus.toFixed(2)} · Cond +$${r.conditionBonus.toFixed(2)} · Style +$${r.styleBonus.toFixed(2)} · Tip +$${r.tip.toFixed(2)}</div>
            <div class="ds-row"><span class="ds-tag good">${r.starsEarned.toFixed(1)}★ · Score ${r.score}/100</span><span class="ds-tag liq">+${r.likesEarned} Likes</span></div>
            <div class="ds-meta">${r.review}</div>
          `
          scrollEl.append(card)
        }

        // Active stacked deliveries
        if (ctrl.activeOrders.length) {
          const h = document.createElement('div')
          h.className = 'ds-meta'
          h.textContent = `ACTIVE STACK (${ctrl.activeOrders.length}/4)`
          scrollEl.append(h)

          for (const ord of ctrl.activeOrders) {
            const remS = Math.max(0, Math.round(ctrl.orderRemainingSeconds(ord.id)))
            const card = document.createElement('div')
            card.className = `ds-card ${ord.isSupermarket ? 'market' : ''}`
            const statusText =
              ord.status === 'in_transit' ? 'In transit → Drop-off'
              : ord.status === 'waiting_delay' ? `Delayed (${Math.ceil(ord.delayRemaining)}s)`
              : ord.isSupermarket ? `Shop ${ord.shoppingList.filter((i) => i.collected).length}/${ord.shoppingList.length} aisles`
              : 'Head to Pickup'
            card.innerHTML = `
              <div class="ds-row"><span class="ds-name"></span><span class="ds-tag ${ord.status === 'in_transit' ? 'good' : 'hot'}">${statusText}</span></div>
              <div class="ds-meta"></div>
              <div class="ds-tags"></div>
              <div class="ds-btns"></div>
            `
            card.querySelector('.ds-name')!.textContent = `${ord.store.name} (${ord.code})`
            card.querySelector('.ds-meta')!.textContent = `→ ${ord.customerName} · ${ord.dropoff.address} · ${remS}s left`
            const tags = card.querySelector('.ds-tags')!
            if (ord.restaurantTrait === 'obnoxious' && ord.status !== 'in_transit') tags.innerHTML += `<span class="ds-tag bad">Slow Kitchen</span>`
            if (ord.doubleParkedPickup || ord.doubleParkedDropoff) tags.innerHTML += `<span class="ds-tag good">Double-parked</span>`
            if (ord.unreadChat > 0) tags.innerHTML += `<span class="ds-tag hot">${ord.unreadChat} new msg</span>`

            const btns = card.querySelector('.ds-btns')!
            if (ord.status !== 'in_transit') {
              const enterBtn = document.createElement('button')
              enterBtn.type = 'button'
              enterBtn.className = 'ds-btn primary'
              enterBtn.dataset.focusKey = `enter:${ord.id}`
              enterBtn.textContent = ord.isSupermarket ? 'Enter Store' : 'Enter / Pickup'
              enterBtn.addEventListener('click', () => {
                ctrl.enterStore(ord.store)
                render()
              })
              btns.append(enterBtn)
            } else {
              const cargoBtn = document.createElement('button')
              cargoBtn.type = 'button'
              cargoBtn.className = 'ds-btn amber'
              cargoBtn.dataset.focusKey = `cargo:${ord.id}`
              cargoBtn.textContent = 'Cargo / Eat'
              cargoBtn.addEventListener('click', () => { tab = 'cargo'; render() })
              btns.append(cargoBtn)
            }
            const chatBtn = document.createElement('button')
            chatBtn.type = 'button'
            chatBtn.className = 'ds-btn'
            chatBtn.dataset.focusKey = `chat:${ord.id}`
            chatBtn.textContent = `Chat${ord.unreadChat ? ` (${ord.unreadChat})` : ''}`
            chatBtn.addEventListener('click', () => { selectedChatOrderId = ord.id; tab = 'chat'; render() })
            btns.append(chatBtn)

            const cancelBtn = document.createElement('button')
            cancelBtn.type = 'button'
            cancelBtn.className = 'ds-btn sm danger'
            cancelBtn.dataset.focusKey = `cancel:${ord.id}`
            cancelBtn.textContent = '✕'
            cancelBtn.title = 'Unassign / Cancel order'
            cancelBtn.setAttribute('aria-label', 'Cancel order')
            cancelBtn.addEventListener('click', () => ctrl.cancelOrder(ord.id))
            btns.append(cancelBtn)
            scrollEl.append(card)
          }
        }

        // Incoming offers (only active & shown while signed into a shift!)
        if (!ctrl.onShift) return

        const oh = document.createElement('div')
        oh.className = 'ds-row'
        oh.innerHTML = `<span class="ds-meta">INCOMING OFFERS (${ctrl.offers.length})</span>`
        const findBtn = document.createElement('button')
        findBtn.type = 'button'
        findBtn.className = 'ds-btn sm'
        findBtn.textContent = '+ Ping Orders'
        findBtn.addEventListener('click', () => {
          const f = ctrl.shift.focus
          ctrl.generateOffer(f === 'supermarkets' ? { supermarket: true } : f === 'restaurants' ? { supermarket: false } : undefined)
        })
        oh.append(findBtn)
        scrollEl.append(oh)

        if (!ctrl.offers.length) {
          const empty = document.createElement('div')
          empty.className = 'ds-card'
          empty.innerHTML = `<div class="ds-meta">Scanning nearby SF restaurants & supermarkets… Tap "+ Ping Orders" or visit a Driver Hangout for surge pings.</div>`
          scrollEl.append(empty)
        }

        for (const off of ctrl.offers) {
          const card = document.createElement('div')
          card.className = `ds-card ${off.isSupermarket ? 'market' : 'offer'}`
          const shownPay = off.basePay + off.upfrontTip
          card.innerHTML = `
            <div class="ds-row">
              <span class="ds-name"></span>
              <span class="ds-pay">$${shownPay.toFixed(2)}</span>
            </div>
            <div class="ds-meta"></div>
            <div class="ds-tags"></div>
            <div class="ds-btns">
              <button type="button" class="ds-btn primary ds-acc">Accept</button>
              <button type="button" class="ds-btn sm ds-dec">Decline</button>
            </div>
          `
          card.querySelector('.ds-name')!.textContent = `${off.isSupermarket ? 'Market · ' : ''}${off.store.name}`
          const tipTxt = off.upfrontTip > 0 ? `incl. $${off.upfrontTip.toFixed(2)} upfront tip` : 'customer tips after'
          card.querySelector('.ds-meta')!.textContent = `${formatDistance(off.distanceM)} · ${off.etaSeconds}s ETA · ${tipTxt} · → ${off.dropoff.address}`
          const tags = card.querySelector('.ds-tags')!
          for (const sp of off.itemSpecs) {
            const cls = sp.kind === 'pizza' ? 'hot' : sp.isLiquid ? 'liq' : ''
            const note = sp.kind === 'pizza' ? ' · FLAT' : sp.isLiquid ? ' · SEAL' : sp.fragile ? ' · FRAGILE' : ''
            tags.innerHTML += `<span class="ds-tag ${cls}">${sp.name}${note}</span>`
          }
          if (off.isSupermarket) tags.innerHTML += `<span class="ds-tag liq">${off.shoppingList.length} Aisle Items</span>`
          if (off.restaurantTrait === 'obnoxious') tags.innerHTML += `<span class="ds-tag bad">Busy / Slow Prep</span>`
          if (off.customerTrait === 'obnoxious') tags.innerHTML += `<span class="ds-tag bad">Picky Customer</span>`
          if (off.customerTrait === 'generous') tags.innerHTML += `<span class="ds-tag good">High Tipper</span>`

          const accept = card.querySelector<HTMLButtonElement>('.ds-acc')!
          const decline = card.querySelector<HTMLButtonElement>('.ds-dec')!
          accept.dataset.focusKey = `accept:${off.id}`
          decline.dataset.focusKey = `decline:${off.id}`
          accept.addEventListener('click', () => ctrl.acceptOffer(off.id))
          decline.addEventListener('click', () => ctrl.declineOffer(off.id))
          scrollEl.append(card)
        }
      }

      const renderRouteTab = () => {
        // Multi-stop GPS reorderer (Apple Maps / Google Maps style)
        const card = document.createElement('div')
        card.className = 'ds-card'
        card.innerHTML = `<div class="ds-row"><span class="ds-name">Multi-Stop GPS (${ctrl.routeStops.length})</span><span class="ds-meta">Reorder ↑↓</span></div>`
        if (!ctrl.routeStops.length) {
          card.innerHTML += `<div class="ds-meta">Accept one or more orders to build your multi-stop SF route. Reorder stops anytime like Apple Maps / Google Maps.</div>`
        } else {
          ctrl.routeStops.forEach((st, idx) => {
            const row = document.createElement('div')
            row.className = 'ds-row'
            row.style.cssText = 'padding:6px 7px;border-radius:9px;background:rgba(255,255,255,0.05);'
            row.innerHTML = `
              <span style="width:19px;height:19px;border-radius:50%;background:#45332b;color:#f2ece1;font:800 10.5px/19px system-ui;text-align:center;flex:none;">${idx + 1}</span>
              <div style="flex:1;min-width:0;">
                <div class="ds-name" style="font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
                <div class="ds-meta" style="font-size:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;"></div>
              </div>
              <div style="display:flex;gap:3px;flex:none;">
                <button type="button" class="ds-btn sm r-up" aria-label="Move stop up" ${idx === 0 ? 'disabled' : ''}>↑</button>
                <button type="button" class="ds-btn sm r-dn" aria-label="Move stop down" ${idx === ctrl.routeStops.length - 1 ? 'disabled' : ''}>↓</button>
              </div>
            `
            row.querySelector('.ds-name')!.textContent = st.name
            row.querySelector('.ds-meta')!.textContent = st.subtitle ?? ''
            const up = row.querySelector<HTMLButtonElement>('.r-up')!
            const down = row.querySelector<HTMLButtonElement>('.r-dn')!
            const stopKey = st.id
            up.dataset.focusKey = `up:${stopKey}`
            down.dataset.focusKey = `down:${stopKey}`
            up.addEventListener('click', () => ctrl.reorderStop(idx, idx - 1))
            down.addEventListener('click', () => ctrl.reorderStop(idx, idx + 1))
            card.append(row)
          })
        }
        scrollEl.append(card)

        // Active Supermarket Shopping Checklists
        for (const ord of ctrl.activeOrders) {
          if (!ord.isSupermarket || ord.status === 'in_transit') continue
          const sc = document.createElement('div')
          sc.className = 'ds-card market'
          sc.innerHTML = `<div class="ds-row"><span class="ds-name">${ord.store.name} checklist</span><span class="ds-tag liq">${ord.shoppingList.filter((i) => i.collected).length}/${ord.shoppingList.length}</span></div>`
          for (const it of ord.shoppingList) {
            const r = document.createElement('div')
            r.className = 'ds-row'
            r.innerHTML = `<span class="ds-meta" style="${it.collected ? 'text-decoration:line-through;opacity:0.55;' : 'color:#f2ece1;'}">A${it.aisleNumber} (${it.aisleName}): ${it.name}${it.price ? ` ($${it.price})` : ''}</span><span class="ds-tag ${it.collected ? 'good' : ''}">${it.collected ? '✓ Bought' : 'Need'}</span>`
            sc.append(r)
          }
          scrollEl.append(sc)
        }

        // Delivery Driver Hangout Spots
        const hc = document.createElement('div')
        hc.className = 'ds-card'
        hc.innerHTML = `<div class="ds-row"><span class="ds-name">Courier Hangouts</span><span class="ds-tag liq">Likes + Surge</span></div>`
        for (const h of ctrl.hangouts.slice(0, 4)) {
          const r = document.createElement('div')
          r.className = 'ds-row'
          r.style.cssText = 'padding:5px 0;border-top:1px solid rgba(255,255,255,0.06);'
          // No route key: the controller has no way to route to a hangout yet, and a "GPS" key that did nothing
          // lied (#387). The tip it used to toast is shown in the row instead.
          r.innerHTML = `<div style="min-width:0;flex:1;"><div class="ds-name" style="font-size:11px;"></div><div class="ds-meta" style="font-size:10px;"></div><div class="ds-meta ds-hang-tip" style="font-size:10px;color:#fde68a;"></div></div>`
          r.querySelector('.ds-name')!.textContent = h.name
          r.querySelector('.ds-meta')!.textContent = `${h.neighborhood} · ${h.driverCount} drivers waiting`
          r.querySelector('.ds-hang-tip')!.textContent = h.hotTip
          hc.append(r)
        }
        scrollEl.append(hc)
      }

      const renderCargoTab = () => {
        const snap = ctrl.cargo.snapshot()
        const vDef = getVehicleDef(ctrl.profile.activeVehicle)

        if (snap.warnings.length) {
          const wc = document.createElement('div')
          wc.className = 'ds-card warn'
          wc.innerHTML = `<div class="ds-name">⚠️ Cargo Warning</div>${snap.warnings.map((w) => `<div class="ds-meta" style="color:#fef3c7;">• ${w}</div>`).join('')}`
          scrollEl.append(wc)
        }

        const hdr = document.createElement('div')
        hdr.className = 'ds-row'
        hdr.innerHTML = `<span class="ds-name">${vDef.name} Cargo (${snap.cols}×${snap.rows})</span><span class="ds-meta">Top=Light · Bottom=Heavy</span>`
        scrollEl.append(hdr)

        // Spatial 2D Cargo Bay Grid (Death Stranding style!)
        const grid = document.createElement('div')
        grid.className = 'ds-grid-wrap'
        grid.style.gridTemplateColumns = `repeat(${snap.cols}, 1fr)`

        const itemAt = (cx: number, cy: number): CargoItem | null => {
          for (const it of snap.items) {
            if (it.x === null || it.y === null) continue
            const [w, h] = itemDims(it)
            if (cx >= it.x && cx < it.x + w && cy >= it.y && cy < it.y + h) return it
          }
          return null
        }

        for (let y = 0; y < snap.rows; y++) {
          for (let x = 0; x < snap.cols; x++) {
            const role = snap.slots[y * snap.cols + x]
            const occ = itemAt(x, y)
            const cell = document.createElement('button')
            cell.type = 'button'
            cell.dataset.focusKey = `cell:${x}:${y}`
            cell.className = `ds-cell ${role === 'thermal' ? 'thermal' : role === 'liquid' ? 'liquid' : ''} ${occ ? 'occ' : ''} ${occ?.id === selectedItemId ? 'sel' : ''} ${occ?.hazard ? 'hazard' : ''}`
            if (occ) {
              const intPct = Math.round(occ.integrity)
              cell.innerHTML = `
                <div style="font-size:15px;line-height:1;">${occ.emoji}${occ.rotated ? '↕' : ''}</div>
                <div style="font:700 9.5px/1.1 system-ui;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${occ.name.split(' ')[0]}</div>
                <div class="ds-bar ${intPct < 55 ? 'low' : ''}"><i style="width:${intPct}%"></i></div>
              `
              cell.addEventListener('click', () => {
                selectedItemId = selectedItemId === occ.id ? null : occ.id
                ctx.sfx('tap')
                render()
              })
            } else {
              cell.textContent = role === 'thermal' ? '🔥 Pizza' : role === 'liquid' ? '🥤 Mount' : 'Empty'
              cell.addEventListener('click', () => {
                if (selectedItemId) {
                  ctrl.moveCargoItem(selectedItemId, x, y)
                  render()
                }
              })
            }
            grid.append(cell)
          }
        }
        scrollEl.append(grid)

        // Loose unpacked items if over-stacked
        const loose = snap.items.filter((i) => i.x === null)
        if (loose.length) {
          const lc = document.createElement('div')
          lc.className = 'ds-card warn'
          lc.innerHTML = `<div class="ds-name">Loose Items (${loose.length}) — tap item then tap empty slot</div>`
          const row = document.createElement('div')
          row.className = 'ds-btns'
          for (const it of loose) {
            const b = document.createElement('button')
            b.type = 'button'
            b.className = `ds-btn sm ${selectedItemId === it.id ? 'amber' : ''}`
            b.textContent = `${it.emoji} ${it.name}`
            b.addEventListener('click', () => { selectedItemId = it.id; render() })
            row.append(b)
          }
          lc.append(row)
          scrollEl.append(lc)
        }

        // Inspector & Actions for Selected Cargo Item (Seal Lid, Rotate Flat/Vertical, Eat Customer's Food!)
        const sel = snap.items.find((i) => i.id === selectedItemId) ?? snap.items[0] ?? null
        if (sel) {
          selectedItemId = sel.id
          const ic = document.createElement('div')
          ic.className = 'ds-card'
          const [w, h] = itemDims(sel)
          ic.innerHTML = `
            <div class="ds-row">
              <span class="ds-name">${sel.emoji} ${sel.name}</span>
              <span class="ds-tag ${sel.integrity < 60 ? 'bad' : 'good'}">${Math.round(sel.integrity)}% · ${w}×${h}</span>
            </div>
            <div class="ds-meta">${sel.hazard ?? (sel.hot ? `Hot (${Math.round(sel.temp)}%)` : sel.cold ? `Chilled (${Math.round(sel.temp)}%)` : 'Packed safely')} · Weight ${sel.weight}</div>
            <div class="ds-btns"></div>
          `
          const btns = ic.querySelector('.ds-btns')!
          if (sel.isLiquid && !sel.sealed) {
            const sb = document.createElement('button')
            sb.type = 'button'
            sb.className = 'ds-btn green'
            sb.textContent = '🔒 Seal Lid'
            sb.addEventListener('click', () => ctrl.sealCargoItem(sel.id))
            btns.append(sb)
          }
          const rb = document.createElement('button')
          rb.type = 'button'
          rb.className = 'ds-btn'
          rb.textContent = sel.rotated ? '↺ Lay Flat' : '↻ Rotate 90°'
          rb.addEventListener('click', () => ctrl.rotateCargoItem(sel.id))
          btns.append(rb)

          const eb = document.createElement('button')
          eb.type = 'button'
          eb.className = 'ds-btn danger'
          eb.textContent = sel.eaten >= 1 ? 'Eaten 😋' : sel.eaten > 0 ? '🍔 Finish It' : '🍔 Eat Food'
          eb.disabled = sel.eaten >= 1
          eb.addEventListener('click', () => ctrl.eatCargoItem(sel.id))
          btns.append(eb)
          scrollEl.append(ic)
        } else {
          const em = document.createElement('div')
          em.className = 'ds-card'
          em.innerHTML = `<div class="ds-meta">Cargo bay empty. Pick up food or groceries to pack them Death Stranding style — keep pizzas flat, seal soups, and put heavy bags on the bottom!</div>`
          scrollEl.append(em)
        }
      }

      const renderChatTab = () => {
        if (!ctrl.activeOrders.length) {
          scrollEl.innerHTML = `<div class="ds-card"><div class="ds-meta">No active customers yet. Accept an order to chat with customers (or ignore them, or send 🖕).</div></div>`
          return
        }
        // Order thread pills
        if (ctrl.activeOrders.length > 1) {
          const bar = document.createElement('div')
          bar.className = 'ds-btns'
          for (const o of ctrl.activeOrders) {
            const b = document.createElement('button')
            b.type = 'button'
            b.className = `ds-btn sm ${o.id === selectedChatOrderId ? 'primary' : ''}`
            b.dataset.focusKey = `thread:${o.id}`
            b.textContent = `${o.customerName}${o.unreadChat ? ` (${o.unreadChat})` : ''}`
            b.addEventListener('click', () => { selectedChatOrderId = o.id; render() })
            bar.append(b)
          }
          scrollEl.append(bar)
        }
        const ord = ctrl.activeOrders.find((o) => o.id === selectedChatOrderId) ?? ctrl.activeOrders[0]
        selectedChatOrderId = ord.id
        ord.unreadChat = 0

        const card = document.createElement('div')
        card.className = 'ds-card'
        card.innerHTML = `
          <div class="ds-row">
            <span class="ds-name">${ord.customerName} (${ord.code})</span>
            <span class="ds-tag ${ord.customerTrait === 'obnoxious' ? 'bad' : 'good'}">${ord.customerTrait}</span>
          </div>
          <div class="ds-msgs"></div>
          <div class="ds-btns">
            <button type="button" class="ds-btn sm q-omw">On my way!</button>
            <button type="button" class="ds-btn sm q-got">Got it 👍</button>
            <button type="button" class="ds-btn sm danger q-mf" title="Send middle finger" aria-label="Send middle finger">🖕</button>
          </div>
        `
        const msgs = card.querySelector<HTMLElement>('.ds-msgs')!
        for (const m of ord.chat) {
          const b = document.createElement('div')
          b.className = `ds-msg ${m.from}`
          b.textContent = m.text
          msgs.append(b)
        }
        card.querySelector('.q-omw')!.addEventListener('click', () => ctrl.replyToOrder(ord.id, 'On my way now!'))
        card.querySelector('.q-got')!.addEventListener('click', () => ctrl.replyToOrder(ord.id, 'Got it, will do 👍'))
        card.querySelector('.q-mf')!.addEventListener('click', () => ctrl.sendMiddleFinger(ord.id))
        scrollEl.append(card)

        // The reply line is the same element every render; only its draft changes, and only with the thread.
        if (composerOrderId !== ord.id) {
          composerOrderId = ord.id
          composerInput.value = drafts.get(ord.id) ?? ''
        }
        // Keep the reader's place in the thread; a new thread, or one read to the bottom, shows the newest.
        if (msgsKeep && msgsKeep.orderId === ord.id && !msgsKeep.atBottom) msgs.scrollTop = msgsKeep.top
        else msgs.scrollTop = msgs.scrollHeight
      }

      const renderUpgradesTab = () => {
        const p = ctrl.profile
        const activeId = ctrl.mountedVehicleId ?? ctrl.activeVehicleId ?? DELIVERY_SCOOTER_ID
        const targetId = selectedUpgradeVehicleId ?? activeId
        const vehicles = listUpgradableVehicles([targetId, ctrl.mountedVehicleId, ctrl.activeVehicleId])
        const targetDef = getVehicleDef(targetId)
        const curUp = ctrl.upgradesFor(targetId)
        const [gridCols, gridRows] = cargoGridSizeFor(targetId, curUp)

        // Driver Score, unified balance hint, and quick Valet / Free Scooter summon actions
        const profCard = document.createElement('div')
        profCard.className = 'ds-card'
        profCard.innerHTML = `
          <div class="ds-row">
            <span class="ds-name">${ctrl.rank}</span>
            <span class="ds-tag liq">👍 ${p.likes} Likes</span>
          </div>
          <div class="ds-meta">★ ${p.stars.toFixed(2)} rating · ${p.completed} deliveries · ${p.doubleParks} double-parks · ${p.eatenCount} stolen bites</div>
          ${shopNotice ? `<div class="ds-tag good">${shopNotice}</div>` : ''}
          <div class="ds-btns"></div>
        `
        const actionRow = profCard.querySelector('.ds-btns')!
        const spawnBtn = document.createElement('button')
        spawnBtn.type = 'button'
        spawnBtn.className = 'ds-btn primary'
        spawnBtn.dataset.focusKey = 'summon:scooter'
        const ridingNow = ctrl.mountedVehicleId !== null
        spawnBtn.disabled = ridingNow
        spawnBtn.textContent = ridingNow ? 'Summon on foot' : 'Summon Scooter (Free)'
        spawnBtn.addEventListener('click', () => {
          if (ctrl.mountedVehicleId !== null) return
          selectedUpgradeVehicleId = DELIVERY_SCOOTER_ID
          shopNotice = ''
          void ctrl.spawnActiveVehicle().then((thing) => {
            shopNotice = thing ? 'Delivery Scooter parked nearby.' : 'Could not summon Delivery Scooter right here.'
            render()
          }, () => {
            shopNotice = 'Could not summon Delivery Scooter. Try again.'
            render()
          })
        })
        const valetBtn = document.createElement('button')
        valetBtn.type = 'button'
        valetBtn.className = 'ds-btn'
        valetBtn.dataset.focusKey = 'open:valet'
        valetBtn.textContent = 'Open Valet'
        valetBtn.addEventListener('click', () => {
          ctx.sfx('tap')
          ctx.openApp('garage')
        })
        actionRow.append(spawnBtn, valetBtn)
        scrollEl.append(profCard)

        // Vehicle selector: buy delivery-specific upgrades for any of the player's vehicles!
        const vhCard = document.createElement('div')
        vhCard.className = 'ds-card'
        const statusLabel = ctrl.mountedVehicleId === targetId
          ? 'DRIVING NOW'
          : targetDef.freeInValet
            ? 'FREE IN VALET'
            : 'VALET FLEET'
        vhCard.innerHTML = `
          <div class="ds-row">
            <span class="ds-name">Vehicle Delivery Kit</span>
            <span class="ds-tag ${ctrl.mountedVehicleId === targetId || targetDef.freeInValet ? 'good' : ''}">${statusLabel}</span>
          </div>
          <select class="ds-select" aria-label="Vehicle to upgrade"></select>
          <div class="ds-meta">${targetDef.tagline} · ${gridCols}×${gridRows} cargo bay</div>
        `
        const sel = vhCard.querySelector<HTMLSelectElement>('select')!
        sel.dataset.focusKey = 'upgrade:vehicle-select'
        for (const v of vehicles) {
          const opt = document.createElement('option')
          opt.value = v.id
          const suffix = ctrl.mountedVehicleId === v.id ? ' (Driving)' : v.freeInValet ? ' (Free)' : ''
          opt.textContent = `${v.name}${suffix}`
          sel.append(opt)
        }
        sel.value = targetId
        sel.addEventListener('change', () => {
          selectedUpgradeVehicleId = sel.value
          shopNotice = ctrl.selectVehicle(sel.value).message
          render()
        })
        scrollEl.append(vhCard)

        // Practical Delivery Upgrades for the selected vehicle
        const uh = document.createElement('div')
        uh.className = 'ds-meta'
        uh.textContent = `DELIVERY UPGRADES · ${targetDef.name.toUpperCase()}`
        scrollEl.append(uh)
        for (const key of Object.keys(PRACTICAL_UPGRADES) as (keyof typeof PRACTICAL_UPGRADES)[]) {
          const spec = PRACTICAL_UPGRADES[key]
          const lvl = curUp[key]
          const maxed = lvl >= spec.max
          const cost = maxed ? 0 : spec.costs[lvl]
          const uc = document.createElement('div')
          uc.className = 'ds-card'
          uc.innerHTML = `
            <div class="ds-row"><span class="ds-name">${spec.name}</span><span class="ds-tag ${maxed ? 'good' : 'hot'}">Lv.${lvl}/${spec.max}</span></div>
            <div class="ds-meta">${spec.desc}</div>
          `
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'ds-btn amber'
          btn.dataset.focusKey = `upgrade:${key}`
          btn.textContent = maxed ? 'Maxed Out ✓' : `Install Lv.${lvl + 1} ($${cost})`
          btn.disabled = maxed || p.cash < cost
          btn.addEventListener('click', () => {
            const res = ctrl.buyUpgrade(key, targetId)
            shopNotice = res.message
            render()
          })
          uc.append(btn)
          scrollEl.append(uc)
        }

        // Delivery Lighting Kits (live WebGPU roof beacon & underglow on any vehicle!)
        const vis = document.createElement('div')
        vis.className = 'ds-card'
        vis.innerHTML = `<div class="ds-name">Delivery Lighting Kit</div><div class="ds-meta">Active on ${targetDef.name} during shifts & deliveries</div>`
        const ltRow = document.createElement('div')
        ltRow.className = 'ds-btns'
        ltRow.style.marginTop = '4px'
        for (const lt of DELIVERY_LIGHTING) {
          const installed = curUp.lighting === lt.id
          const b = document.createElement('button')
          b.type = 'button'
          b.className = `ds-btn sm ${installed ? 'green' : ''}`
          b.dataset.focusKey = `lighting:${lt.id}`
          b.textContent = `${lt.name}${lt.cost && !installed ? ` $${lt.cost}` : ''}`
          b.disabled = !installed && p.cash < lt.cost
          b.addEventListener('click', () => { shopNotice = ctrl.buyLighting(lt.id, targetId).message; render() })
          ltRow.append(b)
        }
        vis.append(ltRow)
        scrollEl.append(vis)
      }

      const render = () => {
        syncPlayClocks()
        const p = ctrl.profile
        subEl.textContent = ctrl.rank
        starEl.textContent = `★ ${p.stars.toFixed(2)}`
        cashEl.textContent = `$${p.cash.toFixed(0)}`

        const unread = ctrl.activeOrders.reduce((n, o) => n + o.unreadChat, 0)
        const offerCount = ctrl.onShift ? ctrl.offers.length : 0
        const warnings = ctrl.cargo.snapshot().warnings.length
        for (const b of tabBtns) {
          const t = b.dataset.tab as TabId
          b.classList.toggle('on', t === tab)
          b.querySelector('.ds-tab-dot')?.remove()
          if ((t === 'chat' && unread > 0) || (t === 'cargo' && warnings > 0) || (t === 'orders' && offerCount > 0)) {
            const dot = document.createElement('span')
            dot.className = 'ds-tab-dot'
            b.append(dot)
          }
        }
        ctx.setBadge(unread + offerCount || null)

        // What the rebuild below would lose: where each list was scrolled.
        const sameTab = renderedTab === tab
        const scrollTop = scrollEl.scrollTop
        const active = document.activeElement
        const controlKey = (el: HTMLElement) =>
          el.dataset.focusKey ?? el.dataset.focus ?? el.textContent?.trim()
        const wasInScroll = typeof HTMLElement !== 'undefined' && active instanceof HTMLElement && scrollEl.contains(active)
        const isFocusableControl = (el: unknown): el is HTMLButtonElement | HTMLSelectElement =>
          (typeof HTMLButtonElement !== 'undefined' && el instanceof HTMLButtonElement)
          || (typeof HTMLSelectElement !== 'undefined' && el instanceof HTMLSelectElement)
        const focusKey = sameTab && isFocusableControl(active) && wasInScroll
          ? controlKey(active) : null
        const oldMsgs = scrollEl.querySelector<HTMLElement>('.ds-msgs')
        msgsKeep = oldMsgs && composerOrderId && renderedTab === 'chat'
          ? { orderId: composerOrderId, top: oldMsgs.scrollTop, atBottom: oldMsgs.scrollHeight - oldMsgs.clientHeight - oldMsgs.scrollTop <= 2 }
          : null
        for (const id of drafts.keys()) if (!ctrl.activeOrders.some((o) => o.id === id)) drafts.delete(id)

        scrollEl.replaceChildren()
        if (tab === 'orders') renderOrdersTab()
        else if (tab === 'route') renderRouteTab()
        else if (tab === 'cargo') renderCargoTab()
        else if (tab === 'chat') renderChatTab()
        else renderUpgradesTab()
        composer.hidden = !(tab === 'chat' && ctrl.activeOrders.length)
        if (wasInScroll) {
          const enabled = [...scrollEl.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('button:not(:disabled), select:not(:disabled)')]
          const restore = focusKey ? enabled.find((b) => controlKey(b) === focusKey) : undefined
          const next = restore ?? (sameTab ? tabBtns.find((b) => b.dataset.tab === tab) : enabled[0] ?? tabBtns.find((b) => b.dataset.tab === tab))
          next?.focus({ preventScroll: true })
        }
        scrollEl.scrollTop = sameTab ? scrollTop : 0
        renderedTab = tab
      }

      const unsub = ctrl.subscribe(render)
      render()

      let tickAcc = 0
      return {
        onShow() { render() },
        onTick(dt) {
          if (tab === 'orders' && ctrl.onShift) {
            tickAcc += dt
            if (tickAcc >= 1) {
              tickAcc = 0
              const el = scrollEl.querySelector<HTMLElement>('.ds-shift-meta')
              if (el) {
                const sh = ctrl.shift
                const elapsedS = shiftElapsedSeconds()
                el.textContent = `ON SHIFT · ${formatDur(elapsedS)} · $${sh.earnings.toFixed(2)} (${sh.completed})`
              }
            }
          }
        },
        destroy() {
          unsub()
          root.remove()
        },
      }
    },
  }
}
