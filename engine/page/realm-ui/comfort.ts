// Apply the saved HUD finish and accessibility settings before the console mounts.
import { applyHudEnclosure, applyUiAccess, loadUiAccess, saveUiAccess, type ColorVisionMode, type SpeedOpticsLevel, type UiAccessPrefs } from "../hud-shell.ts"
import { save } from "../save.ts"
import { UI_FINISH_PREF, isUiFinish, loadSavedFinish, syncSliderVisual, type UiFinish } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function initialComfort(html: HTMLElement) {
  const currentFinish: UiFinish = loadSavedFinish()
  html.dataset.vxFinish = currentFinish
  // The seven Finish & Fittings enclosures dress the HUD's housings where a build was saved (#1378).
  applyHudEnclosure(html)
  const uiAccess: UiAccessPrefs = loadUiAccess()
  applyUiAccess(uiAccess, html)
  return { currentFinish, uiAccess }
}

export function bindComfort(
  { root, $ }: RealmDom, html: HTMLElement, prefs: ReturnType<typeof initialComfort>, syncKitSound: () => void,
) {
  // ── Live Hardware UI Finish switcher & Comfort accessibility prefs (COMFORT tab) ──
  const finishChips = [...root.querySelectorAll<HTMLButtonElement>('.fin-chip')]
  const applyFinish = (fin: UiFinish) => {
    prefs.currentFinish = fin
    html.dataset.vxFinish = fin
    for (const chip of finishChips) chip.setAttribute('aria-pressed', String(chip.dataset.finish === fin))
    try { save.prefs.setItem(UI_FINISH_PREF, fin) } catch { /* private mode */ }
  }
  for (const chip of finishChips) {
    chip.addEventListener('click', () => {
      const f = chip.dataset.finish
      if (isUiFinish(f)) applyFinish(f)
    })
  }

  const scaleIn = $<HTMLInputElement>('input.ui-scale')
  const scaleOut = $<HTMLOutputElement>('output.ui-scale-out')
  const visionKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-vision]')]
  const accCaptions = $<HTMLInputElement>('input.acc-captions')
  const accMotion = $<HTMLInputElement>('input.acc-motion')
  const accSolid = $<HTMLInputElement>('input.acc-solid')
  const accSfx = $<HTMLInputElement>('input.acc-sfx')
  const accFrame = $<HTMLInputElement>('input.acc-frame')
  syncSliderVisual(scaleIn)

  const updateAccess = (patch: Partial<UiAccessPrefs>) => {
    prefs.uiAccess = { ...prefs.uiAccess, ...patch }
    applyUiAccess(prefs.uiAccess, html)
    saveUiAccess(prefs.uiAccess)
    if (patch.clickSfx !== undefined) syncKitSound()
  }
  scaleIn.addEventListener('input', () => {
    const pct = Number(scaleIn.value)
    scaleOut.value = `${pct}%`
    syncSliderVisual(scaleIn)
    updateAccess({ scale: pct / 100 })
  })
  for (const el of visionKeys) {
    el.addEventListener('change', () => {
      if (el.checked) updateAccess({ vision: el.value as ColorVisionMode })
    })
  }
  const chromaticKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-chromatic]')]
  for (const el of chromaticKeys) {
    el.addEventListener('change', () => {
      if (el.checked) updateAccess({ speedChromatic: el.value as SpeedOpticsLevel })
    })
  }
  accCaptions.addEventListener('change', () => updateAccess({ captions: accCaptions.checked }))
  accMotion.addEventListener('change', () => updateAccess({ reducedMotion: accMotion.checked }))
  accSolid.addEventListener('change', () => updateAccess({ reducedTransparency: accSolid.checked }))
  accSfx.addEventListener('change', () => updateAccess({ clickSfx: accSfx.checked }))
  accFrame.addEventListener('change', () => updateAccess({ frame16x9: accFrame.checked }))
}
