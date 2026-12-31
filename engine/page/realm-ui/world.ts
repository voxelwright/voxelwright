// World and sky inputs, including the hour fader that follows the sky between drags.
import { clockFace } from "../hw-ui/clock.ts"
import { OWN_HOUR, type Skies, UNSET, type Weather } from "../weather.ts"
import type { modes, Mode } from "../modes.ts"
import type { WindowEffect } from "../eggs-pictures.ts"
import { saveLookTheme, type LookThemeId } from "../looks.ts"
import { clock, syncSliderVisual, type RealmPage } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function bindWorld(
  { root, $ }: RealmDom, page: Pick<RealmPage, 'onLookTheme' | 'windowEffect'>,
  sky: Skies, mode: ReturnType<typeof modes> | null,
) {
  const hourIn = $<HTMLInputElement>('#esc-pane-world input[type=range]')
  const hourOut = $<HTMLOutputElement>('#esc-pane-world output')
  const weathers = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-weather]')]
  const modeKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-mode]')]
  const lookKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-look]')]
  const windowFx = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-window-fx]')]

  let dragging = false
  hourIn.addEventListener('pointerdown', () => { dragging = true })
  addEventListener('pointerup', () => { dragging = false })
  hourIn.addEventListener('input', () => {
    mode?.release()
    sky.glide(Number(hourIn.value))
    syncSliderVisual(hourIn)
  })
  for (const w of weathers) w.addEventListener('change', () => { if (w.checked) { mode?.release(); sky.set(w.value as Weather) } })
  for (const m of modeKeys) m.addEventListener('change', () => { if (m.checked) mode?.choose(m.value as Mode) })
  for (const lk of lookKeys) {
    lk.addEventListener('change', () => {
      if (!lk.checked) return
      const id = lk.value as LookThemeId
      saveLookTheme(id)
      page.onLookTheme?.(id)
    })
  }
  for (const fx of windowFx) fx.addEventListener('change', () => { if (fx.checked) page.windowEffect?.set(fx.value as WindowEffect) })

  let shownHour = NaN, shownWeather = '', shownWindowFx = '', shownMode: Mode | null | undefined
  const skyNote = $<HTMLElement>('#esc-pane-world .sky-shared')
  let shownShared = false
  function syncSky() {
    // In a shared city the sky is everyone's: the controls still say what it is, and set nothing.
    if (sky.shared !== shownShared) {
      shownShared = sky.shared
      skyNote.hidden = !shownShared
      for (const el of [hourIn, ...weathers, ...modeKeys]) el.disabled = shownShared
    }
    if (mode && mode.showing !== shownMode) { shownMode = mode.showing; for (const m of modeKeys) m.checked = m.value === shownMode }
    const h = sky.hour ?? (mode ? OWN_HOUR : UNSET)
    if (!dragging && h !== shownHour && !(h === 0 && hourIn.value === '24')) {
      hourIn.value = String(h)
      shownHour = h
      syncSliderVisual(hourIn)
    }
    const said = clock(Number(hourIn.value))
    if (hourOut.value !== said || hourOut.dataset.time !== said) {
      hourOut.value = said
      hourOut.dataset.time = said
      hourOut.style.setProperty('--clock-digits', clockFace(said))
    }
    if (sky.weather !== shownWeather) { shownWeather = sky.weather; for (const w of weathers) w.checked = w.value === sky.weather }
  }
  function syncWindowFx() {
    const fx = page.windowEffect?.get() ?? ''
    if (fx !== shownWindowFx) { shownWindowFx = fx; for (const el of windowFx) el.checked = el.value === fx }
  }
  return { syncSky, syncWindowFx }
}
