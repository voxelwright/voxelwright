import type { PhoneApp } from '../../../../../engine/page/phone.ts'

export const FROM_MACK = "Sent you this app, this is on us — so you don't get stuck anywhere, consider this company benefits. Tap to install. Don't ask how my guy delivers it that fast. Just stay off the bridges till I ping you."

/** A real BayOS inbox item. Stowing the phone keeps it waiting, including on the narrow driving dock. */
export function mackMessage(install?: () => boolean | 'visit'): PhoneApp {
  let pending = !!install
  return {
    id: 'messages', name: 'Messages', order: 60, accent: '#1e9e57',
    iconSvg: '<svg viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M16 5a13 10.5 0 0 0-8.5 18.5L6 28l6.2-2.5A13 10.5 0 1 0 16 5"/></svg>',
    badge: () => pending ? 1 : null,
    mount(root, ctx) {
      root.innerHTML = `<style>
        .mack-chat { display:flex; flex:1; min-height:0; flex-direction:column; color:var(--ph-ink); background:var(--ph-bg); padding:10px 14px; gap:12px; font:500 14px/1.4 -apple-system,system-ui,sans-serif }
        .mack-chat header { display:flex; align-items:center; gap:9px; font-size:17px; font-weight:700 }
        .mack-chat header i { display:grid; place-items:center; width:34px; height:34px; border-radius:50%; color:white; background:linear-gradient(#548694,#254556); font:700 17px/1 system-ui }
        .mack-chat article { flex:1; min-height:0; overflow-y:auto; overscroll-behavior:contain; touch-action:pan-y }
        .mack-chat p { margin:0 10% 0 0; background:var(--ph-surface,#e4e5e8); border-radius:18px 18px 18px 3px; padding:12px; white-space:normal; text-wrap:pretty }
        .mack-chat button { flex:none; min-height:44px; border:0; border-radius:14px; background:var(--ph-accent,#ff4f24); color:#161619; font:750 14px/1.2 system-ui; cursor:pointer }
        .mack-chat output { color:var(--ph-ink); font-weight:650 }
        .mack-chat [hidden] { display:none }
        .mobile-drive-dock .mack-chat { padding:3px 8px; gap:4px; font-size:12px; line-height:1.32 }
        .mobile-drive-dock .mack-chat header { font-size:13px }
        .mobile-drive-dock .mack-chat header i { display:none }
        .mobile-drive-dock .mack-chat p { padding:4px 8px; margin:0; border-radius:8px }
        .mobile-drive-dock .mack-chat output { font-size:11px }
      </style><section class="mack-chat" aria-label="Message from Mack">
        <header><i aria-hidden="true">M</i>Mack</header>
        <article tabindex="0"><p>${FROM_MACK}</p></article>
        <button type="button">Install Valet app</button>
        <output role="status" hidden>Valet installed — Summon your ride anywhere</output>
      </section>`
      const installKey = root.querySelector('button')!, status = root.querySelector('output')!
      const update = () => {
        installKey.hidden = !pending
        status.hidden = pending
        ctx.setBadge(pending ? 1 : null)
      }
      installKey.onclick = () => {
        if (!pending) return
        const result = install?.()
        if (!result) return
        if (result === 'visit') status.textContent = 'Valet installed for this visit. Couldn’t save progress.'
        pending = false
        ctx.sfx('order')
        update()
      }
      return { onShow: update }
    },
  }
}
