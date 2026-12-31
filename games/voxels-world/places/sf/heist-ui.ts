// The boss of Marconi on the player's phone (#2359, heist.ts): a thread in BayOS Messages with what they said and the
// answers the player has now. Lines are added, never drawn again, so a press or a focused key is not lost to a new one.
// Strictly erasable TypeScript.
import type { PhoneApp } from '../../../../engine/page/phone.ts'
import { BOSS, type Answer, type Heist } from './heist.ts'

const KEYS: Readonly<Record<Answer, string>> = { accept: 'I’m in', decline: 'Not now', quit: 'Call it off' }

export interface BossMessages {
  readonly app: PhoneApp
  /** Something changed: shown if the thread is open, on the badge if not. */
  sync(): void
}

/** The thread. `answer` returns why it could not be done, in words, or ''. */
export function bossMessages(job: Pick<Heist, 'lines' | 'answers'>, answer: (a: Answer) => string): BossMessages {
  let unread = 0, seen = 0, open = false
  let draw: (() => void) | null = null
  const read = () => { seen = job.lines.length; unread = 0 }
  return {
    sync() {
      if (open) read()
      else unread = Math.max(0, job.lines.length - seen)
      if (job.lines.length < seen) seen = unread = 0
      draw?.()
    },
    app: {
      id: 'messages', name: 'Messages', order: 60, accent: '#1e9e57',
      iconSvg: '<svg viewBox="0 0 32 32" aria-hidden="true"><path fill="currentColor" d="M16 5a13 10.5 0 0 0-8.5 18.5L6 28l6.2-2.5A13 10.5 0 1 0 16 5"/></svg>',
      badge: () => unread ? 1 : null,
      mount(root, ctx) {
        root.innerHTML = `<style>
          .boss-chat { display:flex; flex:1; min-height:0; flex-direction:column; gap:10px; padding:10px 14px; color:var(--ph-ink); background:var(--ph-bg); font:500 14px/1.4 -apple-system,system-ui,sans-serif }
          .boss-chat header { display:flex; align-items:center; gap:9px; font-size:16px; font-weight:700 }
          .boss-chat header i { display:grid; place-items:center; width:34px; height:34px; border-radius:50%; color:#241a02; background:linear-gradient(#f0cf73,#b98a22); font:800 16px/1 system-ui }
          .boss-chat header small { display:block; font-size:12px; font-weight:500; opacity:.75 }
          .boss-chat ol { flex:1; min-height:0; margin:0; padding:0; list-style:none; display:flex; flex-direction:column; gap:6px; overflow-y:auto; overscroll-behavior:contain; touch-action:pan-y }
          .boss-chat li { max-width:88%; padding:9px 12px; border-radius:17px; text-wrap:pretty; background:var(--ph-surface,#26282d) }
          .boss-chat li.boss { align-self:flex-start; border-bottom-left-radius:4px }
          .boss-chat li.you { align-self:flex-end; border-bottom-right-radius:4px; color:#05260f; background:#47de8b }
          .boss-chat output { font-size:12.5px; font-weight:600 }
          .boss-chat output:empty { display:none }
          .boss-chat footer { display:flex; gap:8px }
          .boss-chat button { flex:1; min-height:44px; border:0; border-radius:14px; color:#f4f1ec; background:#34373e; font:700 14px/1.2 system-ui; cursor:pointer }
          .boss-chat button[data-answer="accept"] { color:#05260f; background:#47de8b }
          .boss-chat [hidden] { display:none }
          .mobile-drive-dock .boss-chat { padding:3px 8px; gap:4px; font-size:12px; line-height:1.3 }
          .mobile-drive-dock .boss-chat header { display:none }
        </style><section class="boss-chat" aria-label="Messages from ${BOSS.name}">
          <header><i aria-hidden="true">${BOSS.firm[0]}</i><span>${BOSS.name}<small>${BOSS.role}</small></span></header>
          <ol role="log" tabindex="0" aria-label="Messages"></ol>
          <output role="status"></output>
          <footer>${(['accept', 'decline', 'quit'] as const).map((a) => `<button type="button" data-answer="${a}">${KEYS[a]}</button>`).join('')}</footer>
        </section>`
        const list = root.querySelector('ol')!, said = root.querySelector('output')!
        const keys = [...root.querySelectorAll<HTMLButtonElement>('button[data-answer]')]
        let shown: readonly { text: string }[] = []
        const update = () => {
          const lines = job.lines
          // (Lines only join at the end; a thread that lost its start is a new one.)
          const same = shown.length <= lines.length && shown.every((l, i) => l === lines[i])
          if (!same) list.replaceChildren()
          for (const line of same ? lines.slice(shown.length) : lines) {
            const li = root.ownerDocument.createElement('li')
            li.className = line.from
            li.textContent = line.text
            list.append(li)
          }
          if (!same || shown.length !== lines.length) list.scrollTop = list.scrollHeight
          shown = lines
          const had = keys.some((key) => key === root.ownerDocument.activeElement)
          for (const key of keys) key.hidden = !job.answers.includes(key.dataset.answer as Answer)
          // A key that went away under the player's focus hands it to the one that took its place.
          if (had && keys.every((key) => key.hidden || key !== root.ownerDocument.activeElement)) (keys.find((key) => !key.hidden) ?? list).focus()
          ctx.setBadge(unread ? 1 : null)
        }
        for (const key of keys) key.onclick = () => { ctx.sfx('tap'); said.textContent = answer(key.dataset.answer as Answer); update() }
        draw = update
        return {
          onShow() { open = true; read(); said.textContent = ''; update() },
          onHide() { open = false },
          destroy() { draw = null; open = false },
        }
      },
    },
  }
}
