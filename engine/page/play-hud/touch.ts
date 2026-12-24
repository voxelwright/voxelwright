import { RADIO_WAVE } from "../radio-tuner.ts"
import { AIM_SVG, CHUTE_SVG, COVER_SVG, DOWN_SVG, DRIVE_ICONS, FLY_SVG, GEAR_SVG, JUMP_SVG, RELOAD_SVG, SHOOT_SVG, WALK_SVG, type Box, type Kit } from "./weapons.ts"
import { meets, type hudPlacement } from "./layout.ts"
import type { HudOptions } from "./context.ts"

export function thumbStick(
  o: Pick<HudOptions, 'ui' | 'input'>,
  kitDo: (fn: (k: Kit) => void) => void,
  place: ReturnType<typeof hudPlacement>,
) {
  const root = o.ui.root, html = document.documentElement
  // ── The stick that comes under the thumb (hollow stepped octagonal voxel gimbal + concave cap) ──
  const float = document.createElement('div')
  float.className = 'vx-recess float'
  float.setAttribute('aria-hidden', 'true')
  float.innerHTML =
    '<svg class="gimbal-ring" viewBox="0 0 100 100" aria-hidden="true">' +
      '<polygon class="gr-outer" points="31,6 69,6 94,31 94,69 69,94 31,94 6,69 6,31"/>' +
      '<polygon class="gr-bevel" points="31,6 69,6 94,31 94,69 69,94 31,94 6,69 6,31"/>' +
      '<rect class="gr-pip" x="48" y="3.5" width="4" height="5" rx="1"/>' +
      '<rect class="gr-pip" x="48" y="91.5" width="4" height="5" rx="1"/>' +
      '<rect class="gr-pip" x="3.5" y="48" width="5" height="4" rx="1"/>' +
      '<rect class="gr-pip" x="91.5" y="48" width="5" height="4" rx="1"/>' +
    '</svg>' +
    '<span class="vx-button cap" data-vx-stick-cap tabindex="-1"></span>'
  root.append(float)
  const cap = float.querySelector<HTMLElement>('.cap')!
  kitDo((k) => k.adopt(float))
  let stickOver = false, floatShown = false
  return (all: Box[]) => {
    // The stick, where the thumb is; not drawn at all where that is over the body (the thumb is the mark then, and the body is seen).
    const th = o.input.thumb, r = 56
    html.classList.toggle('thumb-down', !!th)
    const well = (m: number): Box | null => th && { left: th.from[0] - r - m, top: th.from[1] - r - m, right: th.from[0] + r + m, bottom: th.from[1] + r + m }
    const near = (m: number) => { const w = well(m); return !!w && all.some((p) => meets(w, p)) }
    stickOver = !!th && (stickOver ? near(16) : near(0))
    const over = stickOver
    const stickNow = !!th && !over
    float.classList.toggle('on', stickNow)
    if (stickNow && !floatShown && o.ui.kit) {
      o.ui.kit.refresh?.(float)
      o.ui.kit.refresh?.(cap)
    }
    floatShown = stickNow
    if (stickNow && th) {
      place(float, th.from[0], th.from[1])
      let dx = th.at[0] - th.from[0], dy = th.at[1] - th.from[1]
      const far = Math.hypot(dx, dy)
      if (far > 32) { dx *= 32 / far; dy *= 32 / far }
      // (A slide steers across only, drive-touch.ts: its cap does not go up or down.)
      place(cap, dx, html.classList.contains('steer-slide') ? 0 : dy)
    }
  }
}

/** Paint the touch keys as they appear, including driving keys mounted after the HUD. */
export function touchKeys(root: HTMLElement, coarse: MediaQueryList) {
  const html = document.documentElement
  let isCoarse = coarse.matches
  let lensDirty = true
  coarse.addEventListener?.('change', () => {
    isCoarse = coarse.matches
    lensDirty = true
  })
  let touchDecorated = false
  // ── Sleek SVG icon decoration for touch action keys (.use, .up, .down, .walks) ──
  const styledKeys = new WeakSet<HTMLElement>()
  const decorateAction = (el: HTMLElement | null, svg: string, fallback: string) => {
    // (The quick tuner's radio key keeps the markup living.ts gave it: its waveform shows the radio's state, #1383.)
    if (!el || styledKeys.has(el) || el.hasAttribute('data-radio-waveform')) return
    styledKeys.add(el)
    const host = el.querySelector<HTMLElement>(':scope > .vx-label') ?? el
    const label = host.textContent?.trim() || fallback
    const canvas = el.querySelector(':scope > .vx-canvas'), lens = el.querySelector(':scope > .hud-lens')
    host.innerHTML = `${svg}<span class="hud-lbl"></span>`
    host.querySelector('.hud-lbl')!.textContent = label
    if (canvas && host === el) el.prepend(canvas)
    if (lens && host === el) el.prepend(lens)
  }

  // ── Touch lenses (#1333) ──
  // Each touch key gets its octagonal lens as its first child (the CSS above paints it), the gear its picture and Radio
  // its waveform. By touch these keys are not taken up by the voxel kit: the lens is their face. (drive-touch.ts builds
  // its keys with their lens; a key that loses it, as when its picture is put in, gets it back on the next pass.)
  const LENS_KEYS = '#realm .act :is(.use, .shoot, .reload, .aim, .cover, .up, .down, .walks, .toolkey, .drive), #realm .fold, [data-panel="phone-trigger"] .vx-button, [data-panel="radio-trigger"]:not(.podium-radio) .vx-button, [data-panel="emote-trigger"] .vx-button, html.driving [data-panel="living"] .vx-button'
  // (The kit's wrapLabel, where it does take a key up, moves its lens and gear into .vx-label: they are looked for among
  // all descendants, or each pass puts another beside the one inside.)
  const lensUp = () => {
    for (const el of document.querySelectorAll<HTMLElement>(LENS_KEYS)) {
      if (el.classList.contains('fold')) {
        const [gear, ...extra] = el.querySelectorAll('.ic-gear')
        for (const x of extra) x.remove()
        if (!gear) el.insertAdjacentHTML('beforeend', GEAR_SVG)
      }
      if (el.classList.contains('rt-trig') && !el.querySelector('.rt-wave')) el.insertAdjacentHTML('beforeend', RADIO_WAVE)
      let [lens, ...extra] = el.querySelectorAll('.hud-lens')
      for (const x of extra) x.remove()
      if (!lens) {
        lens = document.createElement('span')
        lens.className = 'hud-lens'
        lens.setAttribute('aria-hidden', 'true')
      }
      if (!lens.hasAttribute('data-vx-gpu-ready')) {
        lens.setAttribute('data-vx-surface', 'hardware')
        lens.setAttribute('data-vx-hw', 'touch-glass')
        lens.setAttribute('data-vx-gpu-ready', '')
        if (el.classList.contains('shoot')) {
          lens.setAttribute('data-vx-kind', 'main')
          lens.setAttribute('data-vx-color', '#ff4726')
        }
      }
      if (el.firstElementChild !== lens) el.prepend(lens)
    }
  }
  // Landing has a settings key before the first on-foot frame.
  if (isCoarse) lensUp()
  let lensDriving = html.classList.contains('driving')
  const lensObs = typeof MutationObserver === 'function' && document.body
    ? new MutationObserver((records) => {
        for (const r of records) {
          if (r.addedNodes.length) { lensDirty = true; break }
        }
      })
    : null
  lensObs?.observe(document.body, { childList: true, subtree: true })
  // A key under a thumb is marked `.hud-down` while the thumb stays, so its lens sinks and blooms: the keys' own handlers
  // take the pointer (preventDefault on pointerdown), so :active never comes by touch, and the kit, which drew the press
  // before, no longer takes these keys up. Listened for in the capture phase, ahead of those handlers.
  const thumbKeys = new Map<number, HTMLElement>()
  const letGo = (id: number) => {
    const key = thumbKeys.get(id)
    if (!key) return
    thumbKeys.delete(id)
    if (![...thumbKeys.values()].includes(key)) key.classList.remove('hud-down')
  }
  if (typeof document === 'object') {
    document.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return
      const key = (e.target as Element | null)?.closest?.<HTMLElement>(LENS_KEYS)
      if (!key) return
      thumbKeys.set(e.pointerId, key)
      key.classList.add('hud-down')
    }, true)
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) document.addEventListener(type, (e) => letGo(e.pointerId), true)
    addEventListener('blur', () => { for (const id of [...thumbKeys.keys()]) letGo(id) })
  }

  const frame = (touch: boolean) => {
    // Decorate touch action buttons with crisp SVG icons once mounted.
    if (touch && !touchDecorated) {
      const useEl = root.querySelector<HTMLElement>('.act .use')
      const shootEl = root.querySelector<HTMLElement>('.act .shoot')
      const reloadEl = root.querySelector<HTMLElement>('.act .reload')
      const aimEl = root.querySelector<HTMLElement>('.act .aim')
      const coverEl = root.querySelector<HTMLElement>('.act .cover')
      const upEl = root.querySelector<HTMLElement>('.act .up')
      const walksEl = root.querySelector<HTMLElement>('.act .walks')
      const downEl = root.querySelector<HTMLElement>('.act .down')
      decorateAction(useEl, '<span class="ic"></span>', 'Use')
      decorateAction(shootEl, SHOOT_SVG, 'Shoot')
      decorateAction(reloadEl, RELOAD_SVG, 'Reload')
      decorateAction(aimEl, AIM_SVG, 'Aim')
      decorateAction(coverEl, COVER_SVG, 'Cover')
      decorateAction(upEl, JUMP_SVG + CHUTE_SVG, 'Jump')
      decorateAction(walksEl, FLY_SVG + WALK_SVG, 'Fly')
      decorateAction(downEl, DOWN_SVG, 'Down')
      if (useEl && shootEl && reloadEl && aimEl && coverEl && upEl && walksEl && downEl) {
        touchDecorated = true
        lensDirty = true
      }
    } else if (!touch) {
      touchDecorated = false
    }
    const nowDriving = html.classList.contains('driving')
    if (nowDriving !== lensDriving) {
      lensDriving = nowDriving
      lensDirty = true
    }
    if (touch && lensDirty) {
      lensDirty = false
      // (The driving keys' pictures first, without the kit too: a page with no kit still has them.)
      if (nowDriving) for (const el of document.querySelectorAll<HTMLElement>('[data-panel="living"] .vx-button')) { const act = el.dataset.act ?? ''; if (DRIVE_ICONS[act]) decorateAction(el, DRIVE_ICONS[act], el.textContent?.trim() || act) }
      lensUp()
      lensObs?.takeRecords()
    }
  }

  return { frame, decorateAction, get isCoarse() { return isCoarse } }
}
