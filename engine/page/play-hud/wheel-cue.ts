// Names the tool wheel's key beside the tool in hand until the wheel has been opened once (#2969).
// The key was said only in the strip's title and to a reader, which nobody sees while the picture holds the mouse.
import { actions } from '../actions.ts'
import { KEY_LINE_AWAY, keyLineShown } from '../hud-enter.ts'
import { PAD } from '../input.ts'
import { save } from '../save.ts'

/** Once the player has opened the wheel, its key is not named again. */
const OPENED_PREF = 'vw.openedToolWheel.v1'
/** How often the other prompts are looked for (ms). Their boxes are asked for, so not every frame. */
const LOOK_MS = 250
/** What it waits for: every other prompt, notice and mission line, and the stars of a chase. */
const PROMPTS = [
  '#realm .cue.on', '#cues > *', '#notices > *', '#choice', '#ai-line', '#hood-toast.on', '#entry-title.on', '#recovery-prompt', '#recovery-wasted', '#knocked-out',
  '.vw-social-prompt', '.vx-event-banner', '.time-stop-pill', '.police-hud .ph-wanted', '[data-panel="offers"]', '[data-panel="wand-take"]',
  '[data-panel="phone-toast"].show', '[data-panel="radio-toast"].show',
].join(', ')
const SEEN = { opacityProperty: true, visibilityProperty: true }

const prompted = () => {
  for (const el of document.querySelectorAll<HTMLElement>(PROMPTS)) if (el.checkVisibility(SEEN) && el.offsetWidth > 1 && el.textContent?.trim()) return true
  return false
}

/** The line stands left of the strip of the tool held (which clips what is in it), and only while that is seen. */
export function wheelCue(root: HTMLElement, held: HTMLElement) {
  let opened = false, line: HTMLElement | null = null, lookedAt = -Infinity, waits = true, says = '', wide = 0, shownTool = -2
  try { opened = save.prefs.getItem(OPENED_PREF) === '1' } catch { /* asked as if new */ }
  const make = () => {
    const el = document.createElement('p')
    el.className = 'wheel-cue'
    el.hidden = true
    el.setAttribute('aria-hidden', 'true')   // (the strip's own label says it to a reader)
    el.append(document.createElement('span'), document.createElement('kbd'), document.createElement('span'))
    el.lastElementChild!.textContent = 'Tools'
    // (In the style sheet, not in `frame`: a menu that pauses play stops the frames too.)
    const style = document.createElement('style')
    style.textContent = `html:is(.holstered, ${KEY_LINE_AWAY}) .wheel-cue { display: none !important; }`
    document.head.append(style)
    root.append(el)
    return el
  }
  return {
    /** Every frame in play. `free`: on foot, by mouse and keys or a pad. `tool`: the one in hand, or less than 0. */
    frame(now: number, free: boolean, tool: number, pad: boolean) {
      if (opened) return
      // (The key lines are asked about every frame, so that there are never two.)
      if (free && tool >= 0 && !keyLineShown()) {
        // (Another tool has another name, and a strip of another width.)
        if (now - lookedAt >= LOOK_MS || tool !== shownTool) { lookedAt = now; shownTool = tool; wide = held.offsetWidth; waits = !held.checkVisibility(SEEN) || prompted() }
      } else { waits = true; lookedAt = -Infinity }
      if (waits) { if (line && !line.hidden) line.hidden = true; return }
      line ??= make()
      // (A pad's LB opens the wheel as it goes down, so there is nothing to hold.)
      const key = pad ? PAD.lb : actions.glyph('toolWheel', 'keyboard'), text = `${pad} ${key}`
      if (says !== text) { says = text; line.firstElementChild!.textContent = pad ? '' : 'Hold'; line.children[1].textContent = key }
      const width = `${wide}px`
      if (line.style.getPropertyValue('--held-w') !== width) line.style.setProperty('--held-w', width)
      if (line.hidden) line.hidden = false
    },
    /** The wheel has opened, by whatever: the player knows it now. */
    opened() {
      if (opened) return
      opened = true
      line?.remove()
      try { save.prefs.setItem(OPENED_PREF, '1') } catch { /* not kept: named again next visit */ }
    },
  }
}
