// The hardware finish and the accessibility settings: applied before the console mounts, then wired to its Comfort pane.
import { takeFinish } from "../../kit/src/core/hardware-theme.js"
import { applyHudEnclosure, applyUiAccess, loadUiAccess, saveUiAccess, type ColorVisionMode, type SpeedOpticsLevel, type UiAccessPrefs } from "../hud-shell.ts"
import { bindFace } from "../face-chooser.ts"
import { onPassive, passiveMode, passiveTag } from "../passive.ts"
import { wearFinish } from "../settings-console.ts"
import { syncSliderVisual } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function initialComfort(html: HTMLElement) {
  // A finish picked on the blog or the front page comes on the link here (#2436): kept first, for all that reads it below.
  takeFinish()
  // The seven Finish & Fittings enclosures dress the HUD where a build was saved (#1378), and it follows the next one picked.
  applyHudEnclosure(html)
  const uiAccess: UiAccessPrefs = loadUiAccess()
  applyUiAccess(uiAccess, html)
  return { uiAccess }
}

export function bindComfort(
  { root, $ }: RealmDom, html: HTMLElement, prefs: ReturnType<typeof initialComfort>, syncKitSound: () => void,
) {
  // ── Hardware finish: one build for the HUD, the wheels, every menu and the Studio (panel.ts keeps the pressed tile live) ──
  for (const tile of root.querySelectorAll<HTMLButtonElement>('.fin-chip')) {
    tile.addEventListener('click', () => { wearFinish(tile.dataset.finish ?? '') })
  }

  // ── The body the player wears (#2447) ──
  if (root.querySelector('.face')) bindFace(root)

  // ── Passive mode, in a shared city (#2447) ──
  const passiveRow = root.querySelector<HTMLElement>('.esc-passive'), passiveOn = passiveRow?.querySelector<HTMLInputElement>('input')
  if (passiveRow && passiveOn) {
    const says = passiveRow.querySelector('small')!, plain = says.textContent
    const sync = () => {
      const s = passiveMode()
      passiveRow.hidden = !s
      if (!s) return
      passiveOn.checked = s.state === 'on' || s.state === 'waiting'
      says.textContent = s.state === 'waiting' ? `You were just in a fight. ${passiveTag(s)}` : s.state === 'ending' ? `Ends soon: ${passiveTag(s)}` : plain
    }
    passiveOn.addEventListener('change', () => { passiveMode()?.set(passiveOn.checked); sync() })
    onPassive(sync)
    sync()
  }

  // ── Comfort accessibility prefs ──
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
