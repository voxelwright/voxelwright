// Which body a player wears, picked by its portrait (#2447): the card where they type their name (lobbies.ts) and
// Settings (realm-ui/comfort.ts) hold one each, over player-look.ts, which has the answer. A press changes it there and
// then; whoever draws the player follows (`onSkin`). The keys are the console's own (`key`): this is the picture on its
// glass, the name, and what steps them.
//
// It is one stop for Tab: the glass has the focus and the arrows (Home and End too) step it, as a dial would. The two
// keys are for a pointer, a finger and a pad. The portraits are kits/characters/face-portraits.mjs's, and none is fetched before a
// chooser is seen: then the one worn, and after it the one on either side, so that a step shows at once.
import { mySkin, onSkin, setSkin, SKINS } from './player-look.ts'

// (The module runs from /page/ in development and from /assets/ when bundled.)
export const faceUrl = (slug: string): string => new URL(`../page/faces/${slug}.webp`, import.meta.url).href

/** The one `by` places on from `slug`, round the ends. */
export const stepped = (slug: string, by: number): string => {
  const at = SKINS.findIndex((s) => s.slug === slug), n = SKINS.length
  return SKINS[(((at < 0 ? 0 : at) + by) % n + n) % n].slug
}
/** What a key does with the glass in focus, or null: a step, or an end of the list. */
export const faceKey = (key: string, slug: string): string | null => {
  switch (key) {
    case 'ArrowRight': case 'ArrowDown': return stepped(slug, 1)
    case 'ArrowLeft': case 'ArrowUp': return stepped(slug, -1)
    case 'Home': return SKINS[0].slug
    case 'End': return SKINS[SKINS.length - 1].slug
    default: return null
  }
}

/** `key`: a key of the console the chooser stands in, by the arrow on its cap, its class and what it is called. `says`: a class more for its name. */
export const faceMarkup = (key: (words: string, cls: string, label: string) => string, says = ''): string =>
  `<div class="face" role="group" aria-label="Character"><div class="face-glass vx-craft-display" role="spinbutton" tabindex="0" aria-label="Character" aria-valuemin="1" aria-valuemax="${SKINS.length}"><img alt="" decoding="async" loading="lazy" draggable="false" hidden></div><p class="face-says ${says}" aria-hidden="true"><b></b><span></span></p>${key('←', 'face-prev', 'Previous character')}${key('→', 'face-next', 'Next character')}</div>`

/** Gives the chooser in `root` its picture, its name and its steps. */
export function bindFace(root: ParentNode): { enable(on: boolean): void; stop(): void } {
  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!
  const box = $('.face'), glass = $('.face-glass'), img = $<HTMLImageElement>('.face-glass img'), name = $('.face-says b'), of = $('.face-says span')
  const keys = [$<HTMLButtonElement>('.face-prev'), $<HTMLButtonElement>('.face-next')]
  for (const k of keys) k.tabIndex = -1
  let on = true
  const draw = () => {
    const slug = mySkin(), at = SKINS.findIndex((s) => s.slug === slug)
    glass.setAttribute('aria-valuenow', String(at + 1))
    glass.setAttribute('aria-valuetext', SKINS[at].name)
    name.textContent = SKINS[at].name
    of.textContent = `${at + 1} of ${SKINS.length}`
    img.hidden = false
    img.src = faceUrl(slug)
  }
  // Its neighbours, once it is there (a lazy picture nobody sees is not): a step is then a picture this browser has.
  img.addEventListener('load', () => { for (const by of [1, -1]) new Image().src = faceUrl(stepped(mySkin(), by)) })
  // One that does not come leaves the glass dark and its name beside it, not the browser's broken picture.
  img.addEventListener('error', () => { img.hidden = true })
  const step = (to: string) => { if (on) setSkin(to) }
  keys[0].addEventListener('click', () => step(stepped(mySkin(), -1)))
  keys[1].addEventListener('click', () => step(stepped(mySkin(), 1)))
  box.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const to = faceKey(e.key, mySkin())
    if (to === null) return
    e.preventDefault(); e.stopPropagation()
    step(to)
  })
  draw()
  const stop = onSkin(draw)
  return {
    stop,
    enable(next) {
      on = next
      for (const k of keys) k.disabled = !next
      glass.setAttribute('aria-disabled', String(!next))
      glass.tabIndex = next ? 0 : -1
    },
  }
}
