// The black between the last block of the escape and the last block before Mack's (#2063). The controls are held while it is up.
const FADE_MS = 220

/** `hold` takes the controls and returns the way to give them back. */
export function introCover(hold: () => () => void): (on: boolean) => Promise<void> {
  const veil = document.createElement('div')
  veil.id = 'intro-cut'
  veil.setAttribute('aria-hidden', 'true')
  veil.style.cssText = `position:fixed;inset:0;z-index:100;background:#000;opacity:0;pointer-events:none;transition:opacity ${FADE_MS}ms ease`
  let release: (() => void) | null = null
  return async (on) => {
    if (on) {
      release ??= hold()
      document.body.append(veil)
      void veil.offsetWidth // The fade starts from clear, not from the frame it is added in.
    } else {
      release?.()
      release = null
    }
    veil.style.opacity = on ? '1' : '0'
    await new Promise((done) => setTimeout(done, FADE_MS))
    if (!on && !release) veil.remove()
  }
}
