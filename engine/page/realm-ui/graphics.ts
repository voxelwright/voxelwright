// Graphics and Screen settings. Both the Screen slider and Comfort keys edit motion blur.
import type { UpscaleMode, UpscalePreset } from "../taa.ts"
import { clampLimit, featureWorks, qualitySpecFor, type CarReflectionQuality, type GraphicsSetup } from "../perf-mode.ts"
import { bindDrivingHudPrefs, type TabRail } from "../settings-console.ts"
import { motionBlurLevelOf, motionBlurStrengthFor, type SpeedOpticsLevel } from "../hud-shell.ts"
import { SETUP_NAMES, limitKeyOf, limitOfKey, syncSliderVisual, type BooleanQualityFeatureKey, type RealmPage, type TabId } from "./options.ts"
import type { RealmDom } from "./markup.ts"

export function bindGraphics(
  { root, $ }: RealmDom, page: Pick<RealmPage, 'graphics' | 'fov'>,
  rail: TabRail<TabId>, coarsePointer: () => boolean,
  runApplying: (fn: () => void, text?: string) => void,
) {
  // ── Driving HUD (SCREEN tab): speed units and the speedometer, saved by hud-shell.ts and live through HUD_PREFS_EVENT ──
  bindDrivingHudPrefs({
    units: [...root.querySelectorAll<HTMLInputElement>('input[name=realm-speed-unit]')],
    show: $<HTMLInputElement>('input.hud-show-speedo'),
    events: window,
  })

  const graphics = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-graphics]')]
  const fovIn = root.querySelector<HTMLInputElement>('input.fov'), fovOut = root.querySelector<HTMLOutputElement>('output.fov-out')
  fovIn?.addEventListener('input', () => {
    const v = page.fov?.set(Number(fovIn.value))
    if (fovOut && v !== undefined) fovOut.value = `${v}°`
  })
  const blurIn = root.querySelector<HTMLInputElement>('input.blur'), blurOut = root.querySelector<HTMLOutputElement>('output.blur')
  const sharpIn = root.querySelector<HTMLInputElement>('input.sharp'), sharpOut = root.querySelector<HTMLOutputElement>('output.sharp')
  const res = page.graphics?.resolution, up = page.graphics?.upscaler
  const resAuto = root.querySelector<HTMLInputElement>('input.res-auto')
  const resManual = root.querySelector<HTMLElement>('.res-manual')
  const resIn = root.querySelector<HTMLInputElement>('input.res'), resOut = root.querySelector<HTMLOutputElement>('output.res')
  const setupKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-setup]')]
  const autoDetectBtn = root.querySelector<HTMLButtonElement>('button.auto-detect')
  const setupAutoOut = root.querySelector<HTMLOutputElement>('output.setup-auto')
  const featureToggles = [...root.querySelectorAll<HTMLInputElement>('input.gfx-feature')]
  const carReflKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-car-refl]')]
  const limitKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-limit]')]
  const limitIn = root.querySelector<HTMLInputElement>('input.limit-fps')
  const customBox = root.querySelector<HTMLElement>('.part.gfx .custom')
  const upscaleModes = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-upscale]')]
  const upPresets = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-up-preset]')]
  for (const g of graphics) g.addEventListener('change', () => { if (g.checked) runApplying(() => page.graphics?.set(g.value)) })

  const blurComfortKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-blur-comfort]')]
  for (const el of blurComfortKeys) {
    el.addEventListener('change', () => {
      if (!el.checked) return
      const v = motionBlurStrengthFor(el.value as SpeedOpticsLevel)
      page.graphics?.motionBlur?.set(v)
      showBlur(v)
      syncRes()
    })
  }

  const showBlur = (strength: number) => {
    const at = String(Math.round(strength * 100))
    if (blurIn && !blurIn.matches(':active') && blurIn.value !== at) blurIn.value = at
    if (blurOut) blurOut.value = at === '0' ? 'Off' : `${at}%`
    syncSliderVisual(blurIn)
    const lvl = motionBlurLevelOf(strength)
    for (const el of blurComfortKeys) el.checked = el.value === lvl
  }
  blurIn?.addEventListener('input', () => {
    const v = Number(blurIn.value) / 100
    page.graphics?.motionBlur?.set(v)
    showBlur(v)
    syncRes()
  })

  const showSharp = (sharpness: number) => {
    const at = String(Math.round(sharpness * 100))
    if (sharpIn && !sharpIn.matches(':active') && sharpIn.value !== at) sharpIn.value = at
    if (sharpOut) sharpOut.value = `${at}%`
    syncSliderVisual(sharpIn)
  }
  sharpIn?.addEventListener('input', () => {
    const v = Number(sharpIn.value) / 100
    up?.setSharpness(v)
    showSharp(v)
    syncRes()
  })

  // Dynamic resolution On/Off, Screen controls & Custom graphics sync
  let sizing = false, shownRes = '', shownUp = '', shownFps = '', shownCustom: boolean | null = null
  const fpsOut = root.querySelector<HTMLOutputElement>('output.fps-here')
  const syncRes = () => {
    if (!res || !resAuto || !resManual || !resIn || !resOut) return
    const r = res.get(), at = String(Math.round(r.scale * 100)), u = up?.get()
    const custom = r.setup === 'custom'
    const here = r.lockedFps ? `${Math.round(r.lockedFps)} fps on this display` : ''
    if (fpsOut && here !== shownFps) { shownFps = here; fpsOut.value = here }
    const limitKey = limitKeyOf(r.limit)
    const isCoarse = coarsePointer()
    const carReflNow = r.effective?.carReflections
      ?? r.features?.carReflections
      ?? (r.base ? qualitySpecFor(r.base, isCoarse).carReflections : '')
    const featKey = r.features ? `${Number(r.features.shadows)}${Number(r.features.mirrors)}${Number(r.features.volumetrics)}${Number(r.features.gi)}${Number(r.features.fastShade)},${carReflNow}` : ''
    const key = `${at},${r.auto},${r.setup},${r.base ?? ''},${r.autoDetected ?? ''},${featKey},${limitKey},${r.limit.fps},${r.limit.from ?? ''},${r.fixed},${u?.preset ?? ''}`
    if (key !== shownRes) {
      shownRes = key
      for (const el of setupKeys) el.checked = el.value === r.setup
      if (setupAutoOut) setupAutoOut.value = r.autoDetected && r.setup !== 'custom' ? `Auto (${SETUP_NAMES[r.setup]})` : ''
      if (r.features) {
        for (const el of featureToggles) {
          const k = el.dataset.feature as BooleanQualityFeatureKey | undefined
          if (!k) continue
          const works = !r.base || featureWorks(k, r.base, r.features, isCoarse)
          el.checked = works && r.features[k]
          el.disabled = !works
          const note = el.closest('label')?.querySelector<HTMLElement>('.gfx-note')
          if (note) { note.hidden = works; note.textContent = works ? '' : r.features.fastShade ? 'Off in Fast mode' : 'Not on phones' }
        }
      }
      const mirrorsOff = r.features?.mirrors === false
      const forcedOff = !mirrorsOff && r.effective?.carReflections === 'off' && r.features?.carReflections !== undefined && r.features.carReflections !== 'off'
      for (const el of carReflKeys) {
        const phoneBlocked = isCoarse && el.value === 'ultra'
        el.checked = el.value === (mirrorsOff || forcedOff ? 'off' : carReflNow)
        el.disabled = ((mirrorsOff || forcedOff) && el.value !== 'off') || phoneBlocked
      }
      for (const el of limitKeys) el.checked = el.value === limitKey
      if (limitIn && document.activeElement !== limitIn) limitIn.value = !limitKey && !r.limit.from && r.limit.fps ? String(r.limit.fps) : ''
      resAuto.checked = r.auto
      resManual.hidden = r.auto
      if (!sizing) resIn.value = at
      resOut.value = `${at}%`
      syncSliderVisual(resIn)
      for (const el of upPresets) el.checked = u?.preset === el.value
      for (const el of [resAuto, resIn, ...upPresets]) el.disabled = r.fixed
    }
    // Quality tiers show no more than the preset; Custom opens Graphics features toggles.
    if (custom !== shownCustom) {
      shownCustom = custom
      if (customBox) customBox.hidden = !custom
    }
    if (u) {
      const uKey = `${u.mode},${u.available},${Math.round(u.sharpness * 100)}`
      if (uKey !== shownUp) {
        shownUp = uKey
        for (const el of upscaleModes) {
          el.checked = el.value === u.mode
          el.disabled = !u.available && el.value !== 'off'
        }
        showSharp(u.sharpness)
      }
    }
  }
  resIn?.addEventListener('pointerdown', () => { sizing = true })
  addEventListener('pointerup', () => { sizing = false })
  resAuto?.addEventListener('change', () => { res?.set({ auto: resAuto.checked }); syncRes() })
  resIn?.addEventListener('input', () => { res?.set({ scale: Number(resIn.value) / 100 }); syncRes() })
  for (const el of setupKeys) {
    el.addEventListener('change', () => {
      if (!el.checked) return
      if (rail.active !== 'graphics') rail.select('graphics')
      const next = el.value as GraphicsSetup
      if (next === 'custom') {
        res?.set({ setup: next })
        syncRes()
      } else {
        runApplying(() => {
          res?.set({ setup: next })
          syncRes()
        })
      }
    })
    // Clicking the already-checked tier when Auto is active locks that tier manually (`change` only fires on radio change);
    // so does clicking the tier a chosen one was lowered to this session (#941): it becomes the choice kept.
    el.addEventListener('click', () => {
      const cur = res?.get()
      if (el.checked && (cur?.autoDetected || (cur?.chosen && cur.chosen !== el.value)) && cur.setup === el.value) {
        if (rail.active !== 'graphics') rail.select('graphics')
        res?.set({ setup: el.value as GraphicsSetup })
        syncRes()
      }
    })
  }
  autoDetectBtn?.addEventListener('click', () => {
    if (autoDetectBtn.disabled) return
    runApplying(() => {
      res?.set({ autoDetect: true })
      syncRes()
    })
    const runProbe = page.graphics?.autoDetect?.run
    if (!runProbe) return
    autoDetectBtn.disabled = true
    autoDetectBtn.setAttribute('aria-busy', 'true')
    autoDetectBtn.textContent = 'Testing…'
    void Promise.resolve(runProbe()).finally(() => {
      autoDetectBtn.disabled = false
      autoDetectBtn.removeAttribute('aria-busy')
      autoDetectBtn.textContent = 'Auto-detect'
      syncRes()
    })
  })
  for (const el of featureToggles) {
    el.addEventListener('change', () => {
      const k = el.dataset.feature as BooleanQualityFeatureKey | undefined
      if (k) runApplying(() => { res?.set({ features: { [k]: el.checked } }); syncRes() })
    })
  }
  for (const el of carReflKeys) {
    el.addEventListener('change', () => {
      if (el.checked) runApplying(() => {
        res?.set({ features: { carReflections: el.value as CarReflectionQuality } })
        shownRes = ''
        syncRes()
      })
    })
  }
  for (const el of limitKeys) el.addEventListener('change', () => { if (el.checked) { res?.set({ limit: limitOfKey(el.value) }); syncRes() } })
  limitIn?.addEventListener('change', () => {
    const fps = clampLimit(limitIn.value)
    if (fps !== null) res?.set({ limit: { fps } })
    limitIn.value = ''
    shownRes = ''
    syncRes()
  })
  for (const el of upscaleModes) el.addEventListener('change', () => { if (el.checked) runApplying(() => { up?.setMode(el.value as UpscaleMode); syncRes() }) })
  for (const el of upPresets) el.addEventListener('change', () => { if (el.checked) { up?.setPreset(el.value as UpscalePreset); syncRes() } })

  let shownGraphics = '', shownBlur: number | null = null
  function syncPreset() {
    const g = page.graphics?.get() ?? ''
    if (g !== shownGraphics) { shownGraphics = g; for (const el of graphics) el.checked = el.value === g }
  }
  function syncScreen() {
    const bl = page.graphics?.motionBlur?.get() ?? null
    if (blurIn && bl !== null && bl !== shownBlur) { shownBlur = bl; showBlur(bl) }
    syncRes()
  }
  return { syncPreset, syncScreen }
}
