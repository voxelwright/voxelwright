// Sensitivity and opt-in shooter and driving settings shared with the play HUD.
import { clampMouseSensitivity, clampZoomSensitivity, DEFAULT_MOUSE_SENSITIVITY, DEFAULT_ZOOM_SENSITIVITY } from "../input.ts"
import {
  loadExperimentalDriverCam, loadExperimentalTools, loadShooterPrefs, saveExperimentalDriverCam,
  saveExperimentalTools, saveShooterPrefs, type ShooterPrefs,
} from "../hud-shell.ts"
import { syncSliderVisual, type RealmPage } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function initialAim() {
  return {
    shooterPrefs: loadShooterPrefs(),
    experimentalTools: loadExperimentalTools(),
    experimentalDriverCam: loadExperimentalDriverCam(),
  }
}

export function bindAim(
  { $ }: Pick<RealmDom, '$'>,
  page: Pick<RealmPage, 'controls' | 'onShooterPrefs' | 'onExperimentalTools' | 'onExperimentalDriverCam'>,
  initial: ReturnType<typeof initialAim>,
) {
  let { shooterPrefs, experimentalTools, experimentalDriverCam } = initial
  // ── Mouse sensitivity, zoom ratio & opt-in hitmarkers (CONTROLS tab) ──
  const sensRange = $<HTMLInputElement>('input.sens-range')
  const sensNum = $<HTMLInputElement>('input.sens-num')
  const zoomSensRange = $<HTMLInputElement>('input.zoom-sens-range')
  const zoomSensNum = $<HTMLInputElement>('input.zoom-sens-num')
  const accHitmarkers = $<HTMLInputElement>('input.acc-hitmarkers')
  const accExperimentalTools = $<HTMLInputElement>('input.acc-experimental-tools')
  const accExperimentalDriverCam = $<HTMLInputElement>('input.acc-experimental-driver-cam')
  syncSliderVisual(sensRange)
  syncSliderVisual(zoomSensRange)

  const applySensitivity = (raw: number, syncNum: boolean) => {
    const clamped = clampMouseSensitivity(raw)
    page.controls.sensitivity = clamped
    sensRange.value = String(Math.max(0.1, Math.min(8, clamped)))
    syncSliderVisual(sensRange)
    if (syncNum) sensNum.value = String(clamped)
  }
  const applyZoomSensitivity = (raw: number, syncNum: boolean) => {
    const clamped = clampZoomSensitivity(raw)
    page.controls.zoomSensitivity = clamped
    zoomSensRange.value = String(Math.max(0.2, Math.min(2.5, clamped)))
    syncSliderVisual(zoomSensRange)
    if (syncNum) zoomSensNum.value = String(clamped)
  }
  sensRange.addEventListener('input', () => applySensitivity(Number(sensRange.value), true))
  sensNum.addEventListener('input', () => {
    const n = Number(sensNum.value)
    if (Number.isFinite(n) && n > 0) applySensitivity(n, false)
  })
  sensNum.addEventListener('change', () => {
    const n = Number(sensNum.value)
    applySensitivity(Number.isFinite(n) && n > 0 ? n : (page.controls.sensitivity ?? DEFAULT_MOUSE_SENSITIVITY), true)
  })
  zoomSensRange.addEventListener('input', () => applyZoomSensitivity(Number(zoomSensRange.value), true))
  zoomSensNum.addEventListener('input', () => {
    const n = Number(zoomSensNum.value)
    if (Number.isFinite(n) && n > 0) applyZoomSensitivity(n, false)
  })
  zoomSensNum.addEventListener('change', () => {
    const n = Number(zoomSensNum.value)
    applyZoomSensitivity(Number.isFinite(n) && n > 0 ? n : (page.controls.zoomSensitivity ?? DEFAULT_ZOOM_SENSITIVITY), true)
  })
  accHitmarkers.addEventListener('change', () => {
    shooterPrefs = { combatHitmarkers: accHitmarkers.checked }
    saveShooterPrefs(shooterPrefs)
    page.onShooterPrefs?.(shooterPrefs)
  })
  accExperimentalTools.addEventListener('change', () => {
    experimentalTools = accExperimentalTools.checked
    saveExperimentalTools(experimentalTools)
    page.onExperimentalTools?.(experimentalTools)
  })
  accExperimentalDriverCam.addEventListener('change', () => {
    experimentalDriverCam = accExperimentalDriverCam.checked
    saveExperimentalDriverCam(experimentalDriverCam)
    page.onExperimentalDriverCam?.(experimentalDriverCam)
  })
  return {
    get shooterPrefs() { return shooterPrefs },
    syncShooterPrefs(next: ShooterPrefs) {
      shooterPrefs = { combatHitmarkers: Boolean(next.combatHitmarkers) }
      accHitmarkers.checked = shooterPrefs.combatHitmarkers
    },
    get experimentalTools() { return experimentalTools },
    syncExperimentalTools(enabled: boolean) {
      experimentalTools = Boolean(enabled)
      accExperimentalTools.checked = experimentalTools
    },
    get experimentalDriverCam() { return experimentalDriverCam },
    syncExperimentalDriverCam(enabled: boolean) {
      experimentalDriverCam = Boolean(enabled)
      accExperimentalDriverCam.checked = experimentalDriverCam
    },
  }
}
