// In-game Settings Console (`Esc`) & realm controls runtime (#1500).
import { clockFace } from "../hw-ui/clock.ts"
import { ensureStylesheet } from "../css-link.ts"
import { getActiveAppHsm, type KeyEventLike } from "../../runtime/app-hsm.ts"
import { OWN_HOUR, skies, UNSET, WEATHERS, type Weather } from "../weather.ts"
import { modes, MODES, type Mode } from "../modes.ts"
import { bindUseButton, clampMouseSensitivity, clampZoomSensitivity, DEFAULT_MOUSE_SENSITIVITY, DEFAULT_ZOOM_SENSITIVITY } from "../input.ts"
import type { UpscaleMode, UpscalePreset } from "../taa.ts"
import type { WindowEffect } from "../eggs-pictures.ts"
import { LIMIT_MAX, LIMIT_MIN, SETUPS, clampLimit, qualitySpecFor, type CarReflectionQuality, type FpsLimit, type GraphicsSetup, type QualityFeatures, type QualityTier } from "../perf-mode.ts"
import { LOOK_THEME_IDS, loadSavedLookTheme, saveLookTheme, type LookThemeId } from "../looks.ts"
import { legends } from "../typeface.ts"
import { loaderChoice } from "../loaders/choice.ts"
import { actions, formatKeyCode, type ActionGroup, type ActionId } from "../actions.ts"
import { bindApertureScrollbar, bindBankCues, bindDrivingHudPrefs, bindHardwareBuild, craftHeaderMarkup, createTabRail, drivingHudMarkup, faderFraction, faderMarkup, faderMarks, FINISH_ROUTE, finishTilesMarkup, isStudioShortcut, KBD_HINTS_MARKUP, limitFieldCh, navigateSettings, onSettingsNavigator, pctText, savedEnclosure, SETTINGS_CRAFT_CSS, SETTINGS_TABS, SLIDE_TOGGLE, STUDIO_ROUTE, studioReachable, tabKeyMarkup, UI_SCALE_MARKS, UI_SCALE_MAX, UI_SCALE_MIN, type SettingsTabId } from "../settings-console.ts"
import { bindOffline, offlineMarkup } from "../offline-ui.ts"
import { applyHudEnclosure, applyUiAccess, hudZoom, loadExperimentalDriverCam, loadExperimentalTools, loadShooterPrefs, loadShowSpeedo, loadSpeedUnit, loadUiAccess, motionBlurLevelOf, motionBlurStrengthFor, saveExperimentalDriverCam, saveExperimentalTools, saveShooterPrefs, saveUiAccess, type ColorVisionMode, type ShooterPrefs, type SpeedOpticsLevel, type UiAccessPrefs } from "../hud-shell.ts"
import { save } from "../save.ts"
import { loadAudioPrefs, saveAudioPrefs, sanitizeAudioPrefs, type AudioPrefs, type AudioPrefsPatch } from "../sound/audio-prefs.ts"
import { cue as kitCue, sound as kitSound, volume as soundVolume } from "../../kit/src/core/sound.js"
import {
  FOCUSABLE_SEL, HOLD_RESET_MS, LIMIT_KEYS, LIMIT_PLACEHOLDER, SETUP_NAMES, SETUP_TITLES, TABS,
  ACTION_GROUPS, GROUP_LABELS, UI_FINISHES, UI_FINISH_PREF, VISION_OPTIONS, clock, isReducedMotion, isUiFinish, limitKeyOf, limitOfKey, loadSavedFinish, realmCaptureActions, realmGraphicsMarkup, realmLookOptions, realmPostFx, ENGINE_SOUND_NAMES, ENGINE_SOUND_TITLES, FINISH_LABELS, MANUAL_PRESETS, MODE_NAMES, MODE_TITLES, NAMES, UPSCALE_NAMES, UPSCALE_TITLES, WINDOW_FX_NAMES, WINDOW_FX_TITLES, syncSliderVisual,
  type BooleanQualityFeatureKey, type EngineSound, type KitApi, type RealmLookOptions, type RealmPage, type TabId, type UiFinish,
} from "./options.ts"

export function realmControls(page: RealmPage) {
  const sky = skies(page.march, page.hour, page.setHour, page.east)
  const mode = page.modes ? modes({ ...page.modes, sky, hour: page.hour, setHour: page.setHour }) : null
  const style = document.createElement('style')
  ensureStylesheet(new URL('./realm-ui.css', import.meta.url).href, 'realm-ui')
  style.textContent = SETTINGS_CRAFT_CSS
  const sheet = document.createElement('link')
  sheet.rel = 'stylesheet'
  sheet.href = new URL('../../kit/voxelmorphism.css', import.meta.url).href
  document.head.append(sheet, style)
  legends()
  const html = document.documentElement
  html.dataset.vxLook = 'lit'
  const plainOnly = new URLSearchParams(location.search).get('kit') === 'plain'
  if (plainOnly) html.setAttribute('data-vx-plain', '')

  // Apply persisted hardware finish & accessibility preferences on mount.
  let currentFinish: UiFinish = loadSavedFinish()
  html.dataset.vxFinish = currentFinish
  // The seven Finish & Fittings enclosures dress the HUD's housings where a build was saved (#1378).
  applyHudEnclosure(html)
  let uiAccess: UiAccessPrefs = loadUiAccess()
  applyUiAccess(uiAccess, html)
  let shooterPrefs: ShooterPrefs = loadShooterPrefs()
  let experimentalTools = loadExperimentalTools()
  let experimentalDriverCam = loadExperimentalDriverCam()
  let fallbackAudio: AudioPrefs = page.audio ? page.audio.get() : loadAudioPrefs()
  const audioApi = page.audio ?? {
    get: () => fallbackAudio,
    set: (patch: AudioPrefsPatch) => {
      fallbackAudio = saveAudioPrefs(sanitizeAudioPrefs({ ...fallbackAudio, ...patch }, fallbackAudio))
      return fallbackAudio
    },
  }
  const initAudio = audioApi.get()
  const initSens = clampMouseSensitivity(page.controls.sensitivity ?? DEFAULT_MOUSE_SENSITIVITY)
  const initZoomSens = clampZoomSensitivity(page.controls.zoomSensitivity ?? DEFAULT_ZOOM_SENSITIVITY)
  const initSensSlider = Math.max(0.1, Math.min(8, initSens))
  const initZoomSlider = Math.max(0.2, Math.min(2.5, initZoomSens))

  const root = document.createElement('div')
  root.id = 'realm'
  const gfx = realmGraphicsMarkup(page.graphics?.presets ?? [])
  const captures = realmCaptureActions(page)
  const postFxList = realmPostFx(page)
  const savedLook = loadSavedLookTheme()
  const lookOpts = realmLookOptions(savedLook)
  const scalePct = Math.round(uiAccess.scale * 100)

  root.innerHTML = /* html */ `
    ${page.servers ? '<button class="vx-button lobbies" type="button" aria-haspopup="dialog" title="Other players’ servers: join one, or host your own">Servers</button>' : ''}
    <button class="vx-button fold" type="button" aria-expanded="false" aria-controls="realm-sky" aria-label="Weather, time of day and graphics" title="Weather, time of day and graphics" data-vx-icon="gear" data-vx-icon-only></button>
    <div class="esc-backdrop" aria-hidden="true" hidden></div>
    <section class="vx-deck sky" id="realm-sky" data-vx-hw="panel" data-vx-rails role="dialog" aria-modal="false" aria-label="Settings console">
      <i class="vx-screw tl" aria-hidden="true"></i>
      <i class="vx-screw tr" aria-hidden="true"></i>
      <i class="vx-screw bl" aria-hidden="true"></i>
      <i class="vx-screw br" aria-hidden="true"></i>
      <div class="vx-plate esc-plate" data-vx-hw="none">
        ${craftHeaderMarkup(savedEnclosure())}

        <div class="esc-applying" role="status" aria-live="polite" hidden>
          <i class="esc-applying-led" aria-hidden="true"></i>
          <span class="esc-applying-text">Applying settings, please wait…</span>
        </div>

        <div class="esc-body">
          <div class="esc-rail" data-vx-hw="cavity" data-vx-mounted role="tablist" aria-label="Settings categories" aria-orientation="vertical">
            ${TABS.map((t, idx) => tabKeyMarkup(t, idx === 0)).join('')}
          </div>

          <div class="vx-craft-aperture esc-aperture" data-vx-hw="none">
          <div class="esc-panes vx-fade-y">
            <!-- 1. WORLD & SKY -->
            <div class="esc-pane part world" id="esc-pane-world" role="tabpanel" aria-labelledby="esc-tab-world">
              ${page.modes ? `<div class="esc-field">
                <div class="esc-field-hdr"><h2>Sky mode</h2></div>
                <div class="vx-toggle-group modes" role="radiogroup" aria-label="Sky">
                  ${MODES.map((m) => `<label title="${MODE_TITLES[m]}"><input type="radio" name="realm-mode" value="${m}">${MODE_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              <div class="esc-field esc-tod">
                <div class="esc-field-hdr"><h2>Time of day</h2></div>
                <div class="esc-fader-row">
                  <div class="esc-fader-col">
                    ${faderMarkup('<input type="range" min="0" max="24" step="0.25" aria-label="Time of day">', faderMarks(0, 24, [0, 6, 12, 18, 24], clock))}
                  </div>
                  <output class="vx-oled esc-tod-oled" aria-live="off">12:00</output>
                </div>
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Weather</h2></div>
                <div class="vx-toggle-group weather" role="radiogroup" aria-label="Weather">
                  ${WEATHERS.map((w) => `<label><input type="radio" name="realm-weather" value="${w}">${NAMES[w]}</label>`).join('')}
                </div>
              </div>

              <div class="esc-field esc-look">
                <div class="esc-field-hdr"><h2>Look theme</h2></div>
                <div class="vx-toggle-group themes" role="radiogroup" aria-label="Look theme">
                  ${lookOpts.map((opt) => `<label><input type="radio" name="realm-look" value="${opt.id}"${opt.checked ? ' checked' : ''}>${opt.label}</label>`).join('')}
                </div>
              </div>

              ${page.windowEffect ? `<div class="esc-field win-fx">
                <header class="sub g"><h3>Window glow</h3></header>
                <div class="vx-toggle-group window-fx" role="radiogroup" aria-label="Window glow">
                  ${page.windowEffect.modes.map((m) => `<label title="${WINDOW_FX_TITLES[m]}"><input type="radio" name="realm-window-fx" value="${m}">${WINDOW_FX_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              ${captures.length ? `<div class="esc-field">
                <div class="esc-field-hdr"><h3>Capture</h3></div>
                <div class="capture-row"></div>
              </div>` : ''}
            </div>

            <!-- 2. GRAPHICS -->
            <div class="esc-pane part gfx" id="esc-pane-graphics" role="tabpanel" aria-labelledby="esc-tab-graphics" hidden>
              ${page.graphics ? `
                ${page.graphics.resolution ? `<div class="gfx-setup">
                  <header class="sub g"><h3>Preset</h3><output class="setup-auto" aria-live="polite"></output></header>
                  ${gfx.setups}
                  <button class="vx-button auto-detect" type="button" title="Detect the best graphics tier for this GPU and display">Auto-detect</button>
                </div>` : ''}
                <div class="custom" ${page.graphics.resolution ? 'hidden' : ''}>
                  ${page.graphics.resolution ? `<div class="gfx-level">
                    <header class="sub g"><h3>Graphics features</h3></header>
                    ${gfx.toggles}
                    ${gfx.carRefl}
                  </div>` : `<div class="gfx-level">
                    <header class="sub g"><h3>Graphics quality</h3></header>
                    ${gfx.levels}
                  </div>`}
                </div>
              ` : '<p class="esc-sub-note">Graphics controls are not available in this view.</p>'}
              ${postFxList.length ? '<div class="esc-postfx" role="group" aria-label="Post-processing"></div>' : ''}
            </div>

            <!-- 3. SCREEN -->
            <div class="esc-pane part screen" id="esc-pane-screen" role="tabpanel" aria-labelledby="esc-tab-screen" hidden>
              ${page.fov ? `<div class="fov-amount" title="Field of view: how much of the world the camera shows, top to bottom. Wider windows show it no wider than a comfortable angle.">
                <header class="sub"><h3>Field of view</h3><output class="vx-oled vermilion fov-out" aria-live="off">${page.fov.get()}°</output></header>
                ${faderMarkup(`<input class="fov" type="range" min="${page.fov.min}" max="${page.fov.max}" step="1" value="${page.fov.get()}" aria-label="Field of view in degrees">`)}
              </div>` : ''}
              ${page.graphics && (page.graphics.resolution || page.graphics.upscaler || page.graphics.motionBlur) ? `
                ${page.graphics.resolution ? `<div class="res-dynamic">
                  <label class="vx-toggle res-auto" title="Draws fewer pixels when a view gets demanding, so the game stays smooth. With a low limit it steps in only when the frame rate slips.">
                    <span class="r-title">Dynamic resolution</span>
                    <input type="checkbox" role="switch" class="res-auto">
                    ${SLIDE_TOGGLE}
                  </label>
                  <div class="res-manual" hidden>
                    ${page.graphics.upscaler ? `<div class="vx-toggle-group res-presets" role="radiogroup" aria-label="Upscaling quality preset">
                      ${page.graphics.upscaler.presets.filter((p) => MANUAL_PRESETS.includes(p.id)).map((p) => `<label title="${p.label}"><input type="radio" name="realm-up-preset" value="${p.id}">${p.shortLabel}</label>`).join('')}
                    </div>` : ''}
                    <header class="sub"><h3>Resolution</h3><output class="vx-oled vermilion res" aria-live="off"></output></header>
                    ${faderMarkup('<input class="res" type="range" min="30" max="100" step="1" aria-label="Resolution, percent of the screen\'s pixels">', faderMarks(30, 100, [30, 50, 75, 100], pctText))}
                  </div>
                </div>` : ''}
                ${page.graphics.upscaler ? `<div class="res-upscale">
                  <header class="sub"><h3>Upscaling</h3></header>
                  <div class="vx-toggle-group upscale-modes" role="radiogroup" aria-label="Upscaling">
                    ${page.graphics.upscaler.modes.map((m) => `<label title="${UPSCALE_TITLES[m]}"><input type="radio" name="realm-upscale" value="${m}">${UPSCALE_NAMES[m]}</label>`).join('')}
                  </div>
                </div>
                <div class="res-sharpness">
                  <header class="sub"><h3>Sharpness</h3><output class="vx-oled vermilion sharp" aria-live="off"></output></header>
                  ${faderMarkup('<input class="sharp" type="range" min="0" max="100" step="5" aria-label="Upscaling sharpness">')}
                </div>` : ''}
                ${page.graphics.motionBlur ? `<div class="blur-amount" title="Motion blur: smear what moves fast across a frame, as a camera's shutter does. 100% is the film shutter for the frame rate; 0 is off">
                  <header class="sub"><h3>Motion blur</h3><output class="vx-oled vermilion blur" aria-live="off"></output></header>
                  ${faderMarkup('<input class="blur" type="range" min="0" max="100" step="5" aria-label="Motion blur strength, percent of the film shutter">')}
                </div>` : ''}
                ${page.graphics.resolution ? `<div class="fps-limit">
                  <header class="sub g"><h3>FPS limit</h3><output class="fps-here" aria-live="off"></output></header>
                  ${gfx.limit}
                </div>` : ''}
              ` : '<p class="esc-sub-note">Screen controls are not available in this view.</p>'}
              ${drivingHudMarkup(loadSpeedUnit(), loadShowSpeedo())}
            </div>

            <!-- 4. CONTROLS -->
            <div class="esc-pane" id="esc-pane-controls" role="tabpanel" aria-labelledby="esc-tab-controls" hidden>
              <div class="esc-field mouse-aim">
                <div class="esc-field-hdr"><h2>Mouse &amp; Aim</h2></div>
                <div class="aim-row">
                  <label class="aim-lbl" for="sens-num"><span>Sensitivity<small>m_yaw 0.022°</small></span></label>
                  <div class="aim-ctl">
                    ${faderMarkup(`<input class="sens-range" type="range" min="0.1" max="8" step="0.05" value="${initSensSlider}" aria-label="Mouse sensitivity">`)}
                    <input id="sens-num" class="sens-num esc-num" type="number" inputmode="decimal" min="0.05" max="20" step="any" value="${initSens}" aria-label="Mouse sensitivity value">
                  </div>
                </div>
                <div class="aim-row">
                  <label class="aim-lbl" for="zoom-sens-num"><span>Zoom ratio<small>Scoped FOV scale</small></span></label>
                  <div class="aim-ctl">
                    ${faderMarkup(`<input class="zoom-sens-range" type="range" min="0.2" max="2.5" step="0.05" value="${initZoomSlider}" aria-label="Zoom sensitivity ratio">`)}
                    <input id="zoom-sens-num" class="zoom-sens-num esc-num" type="number" inputmode="decimal" min="0.1" max="5" step="any" value="${initZoomSens}" aria-label="Zoom sensitivity ratio value">
                  </div>
                </div>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Hitmarkers (opt-in)</strong><small>Flash brief tick on confirmed hits (off by default)</small></span>
                  <input type="checkbox" role="switch" class="acc-hitmarkers"${shooterPrefs.combatHitmarkers ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
              <div class="esc-field esc-experimental">
                <div class="esc-field-hdr"><h2>Experimental</h2></div>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Experimental weapons &amp; tools</strong><small>Show Tennis, Grapple, Wand, and Torch in the weapon wheel</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-tools"${experimentalTools ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Behind-the-wheel camera</strong><small>Allow first-person driver’s seat view and CarPlay in landscape (off by default)</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-driver-cam"${experimentalDriverCam ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
              <div class="bind-head">
                <h2>Key bindings</h2>
                <button class="vx-hw-key esc-reset-keys" type="button" title="Restore all default key bindings">Reset all keys</button>
              </div>
              <output class="bind-status" aria-live="polite"></output>
              <div class="bind-list"></div>
              ${page.driveControls ? `<div class="esc-field controls-row">
                <div class="esc-field-hdr"><h3>Touch driving</h3></div>
                <button class="vx-button controls" type="button" aria-haspopup="dialog" title="How a car steers and drives by touch">Touch driving controls…</button>
              </div>` : ''}
            </div>

            <!-- 5. COMFORT -->
            <div class="esc-pane" id="esc-pane-comfort" role="tabpanel" aria-labelledby="esc-tab-comfort" hidden>
              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Hardware finish</h2></div>
                ${finishTilesMarkup(currentFinish, FINISH_LABELS)}
                <p class="esc-sub-note">The play HUD's finish. This console wears your Finish &amp; Fittings build: its badge, top left, opens it.</p>
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr">
                  <h2>UI scale</h2>
                  <output class="vx-oled vermilion ui-scale-out" aria-live="off">${scalePct}%</output>
                </div>
                ${faderMarkup(`<input class="ui-scale" type="range" min="${UI_SCALE_MIN}" max="${UI_SCALE_MAX}" step="5" value="${scalePct}" aria-label="UI scale percentage">`, faderMarks(UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_MARKS, pctText))}
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Color vision assist</h2></div>
                <div class="vx-toggle-group vision-bank" role="radiogroup" aria-label="Color vision assist">
                  ${VISION_OPTIONS.map((v) => `<label title="${v.label}"><input type="radio" name="realm-vision" value="${v.id}"${v.id === uiAccess.vision ? ' checked' : ''}>${v.shortLabel}</label>`).join('')}
                </div>
              </div>

              <div class="esc-field">
                <div class="esc-field-hdr"><h2>Speed optics comfort</h2></div>
                ${page.graphics?.motionBlur ? `<div class="esc-field-hdr"><h3>Motion blur</h3></div>
                <div class="vx-toggle-group blur-comfort-bank" role="radiogroup" aria-label="Motion blur comfort level">
                  ${(['off', 'low', 'high'] as const).map((lvl) => `<label title="Motion blur: ${lvl}"><input type="radio" name="realm-blur-comfort" value="${lvl}"${lvl === motionBlurLevelOf(page.graphics?.motionBlur?.get() ?? 0) ? ' checked' : ''}>${lvl === 'off' ? 'Off' : lvl === 'low' ? 'Low' : 'High'}</label>`).join('')}
                </div>` : ''}
                <div class="esc-field-hdr"><h3>Boost chromatic fringe</h3></div>
                <div class="vx-toggle-group chromatic-bank" role="radiogroup" aria-label="Boost peripheral chromatic fringe">
                  ${(['off', 'low', 'high'] as const).map((lvl) => `<label title="Boost peripheral chromatic fringe: ${lvl}"><input type="radio" name="realm-chromatic" value="${lvl}"${lvl === uiAccess.speedChromatic ? ' checked' : ''}>${lvl === 'off' ? 'Off' : lvl === 'low' ? 'Low' : 'High'}</label>`).join('')}
                </div>
              </div>

              <div class="comfort-switches">
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Captions</strong><small>Show dialogue and audio cue captions</small></span>
                  <input type="checkbox" role="switch" class="acc-captions"${uiAccess.captions ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Reduced motion</strong><small>Remove springs &amp; transitions; keep 1:1 drag</small></span>
                  <input type="checkbox" role="switch" class="acc-motion"${uiAccess.reducedMotion ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Solid panels (reduce transparency)</strong><small>Opaque hardware frames without backdrop blur</small></span>
                  <input type="checkbox" role="switch" class="acc-solid"${uiAccess.reducedTransparency ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Switch click SFX</strong><small>Tactile mechanical click on key presses</small></span>
                  <input type="checkbox" role="switch" class="acc-sfx"${uiAccess.clickSfx ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle acc-frame-row">
                  <span class="esc-toggle-copy"><strong>16:9 HUD</strong><small>On a wider screen, keep the map and keys near the middle</small></span>
                  <input type="checkbox" role="switch" class="acc-frame"${uiAccess.frame16x9 ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
            </div>

            <!-- 6. AUDIO & SYSTEM -->
            <div class="esc-pane" id="esc-pane-system" role="tabpanel" aria-labelledby="esc-tab-system" hidden>
              <div class="esc-field audio-levels" role="group" aria-label="Audio volume and mute">
                <div class="esc-field-hdr"><h2>Audio &amp; Volume</h2></div>
                <div class="comfort-switches">
                  <label class="vx-toggle">
                    <span class="esc-toggle-copy"><strong>Mute audio</strong><small>Silence engine, SFX, music and streaming radio</small></span>
                    <input type="checkbox" role="switch" class="audio-mute"${initAudio.muted ? ' checked' : ''}>
                    ${SLIDE_TOGGLE}
                  </label>
                </div>
                <div class="esc-field-hdr audio-sub">
                  <h3>Master volume</h3>
                  <output class="vx-oled vermilion audio-master-out" aria-live="off">${initAudio.muted ? 'Muted' : `${Math.round(initAudio.master * 100)}%`}</output>
                </div>
                ${faderMarkup(`<input class="audio-master" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.master * 100)}" aria-label="Master volume percentage">`)}
                <div class="esc-field-hdr audio-sub">
                  <h3>Effects (SFX)</h3>
                  <output class="vx-oled vermilion audio-sfx-out" aria-live="off">${Math.round(initAudio.sfx * 100)}%</output>
                </div>
                ${faderMarkup(`<input class="audio-sfx" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.sfx * 100)}" aria-label="Effects volume percentage">`)}
                <div class="esc-field-hdr audio-sub">
                  <h3>Music &amp; radio</h3>
                  <output class="vx-oled vermilion audio-music-out" aria-live="off">${Math.round(initAudio.music * 100)}%</output>
                </div>
                ${faderMarkup(`<input class="audio-music" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.music * 100)}" aria-label="Music and radio volume percentage">`)}
              </div>

              ${page.engineSound ? `<div class="esc-field engine-snd">
                <header class="sub"><h3>Engine sound</h3></header>
                <div class="vx-toggle-group engine-sound" role="radiogroup" aria-label="Engine sound">
                  ${page.engineSound.modes.map((m) => `<label title="${ENGINE_SOUND_TITLES[m]}"><input type="radio" name="realm-engine-sound" value="${m}">${ENGINE_SOUND_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              ${page.radio || page.ai || page.servers || page.say || page.report || page.install ? `<div class="esc-field">
                <div class="esc-field-hdr"><h2>Connections &amp; tools</h2></div>
                <div class="sys-grid">
                  ${page.radio ? '<button class="vx-button radio" type="button" aria-haspopup="dialog" title="Radio &amp; connected music playlists (N to tune, Shift+N for picker)">Radio…</button>' : ''}
                  ${page.ai ? '<button class="vx-button ai" type="button" aria-haspopup="dialog" title="Connect your own AI to make new things">Your AI…</button>' : ''}
                  ${page.servers ? '<button class="vx-button esc-servers" type="button" aria-haspopup="dialog" title="Other players’ servers: join one, or host your own">Servers…</button>' : ''}
                  ${page.say ? '<button class="vx-button say" type="button" aria-keyshortcuts="Enter" title="Say something to the city (Enter)">Say…</button>' : ''}
                  ${page.report ? '<button class="vx-button report" type="button" aria-haspopup="dialog" title="Report a bug or something that looks off (F8)">Report bug…</button>' : ''}
                  ${page.install ? '<button class="vx-button install" type="button" hidden title="Install Voxelwright for fullscreen and offline play">Install app</button>' : ''}
                </div>
              </div>` : ''}

              ${page.offline ? offlineMarkup(page.offline.name, page.offline.iosTab) : ''}

              ${page.saved ? `<div class="esc-field part saved" role="group" aria-label="Saved game">
                <div class="esc-field-hdr"><h2>Saved place &amp; car</h2></div>
                <div class="saved-keys">
                  <button class="vx-button forget" type="button" title="Forget where you were and the car you last drove">Reset saved place &amp; car</button>
                  <button class="vx-button replay" type="button" title="Play the intro from the start">Play the intro</button>
                </div>
                <output class="saved-said" aria-live="polite"></output>
              </div>` : ''}

              <div class="sys-loader-slot"></div>

            </div>
          </div>
          <div class="esc-scrollbar" aria-hidden="true"><span class="esc-scroll-thumb"></span></div>
          </div>
        </div>

        <div class="esc-foot">
          ${KBD_HINTS_MARKUP}
          <div class="part acts" role="group" aria-label="Actions">
            <!-- The first ".sky .foot": entry.ts and explore.ts prepend "Back to the view" here, ahead of Report a bug. -->
            <div class="foot">
              ${page.report ? '<button class="vx-hw-key esc-util report" type="button" aria-haspopup="dialog" title="Report a bug or something that looks off (F8)">Report a bug</button>' : ''}
              <button class="vx-hw-key esc-util sky-credits-link" type="button" popovertarget="first-credits" title="Whose data this place is made from">Credits</button>
              ${page.recovery ? '<button class="vx-hw-key esc-util esc-unstuck" type="button" hidden title="Free yourself when stuck">Unstuck</button>' : ''}
              <button class="vx-hw-key vx-hold esc-hold reset" type="button" data-vx-kind="danger" title="Hold to put the world back as it was (Backspace)"><span class="reset-lbl">Hold to reset world</span><span class="esc-hold-bar" aria-hidden="true"><span class="vx-hold-fill"></span></span></button>
              <button class="vx-hw-key esc-resume" type="button" data-vx-kind="main" aria-keyshortcuts="Escape" title="Resume play (Esc)">Resume</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <div class="vx-toggle-group tools" role="radiogroup" aria-label="Tool">
      ${page.tools.map((t, i) => `<label><input type="radio" name="realm-tool" value="${i}"><span class="n">${i + 1}</span>${t}</label>`).join('')}
    </div>
    <div class="thumbs">
      <div class="vx-recess stick" aria-hidden="true"><span class="vx-button cap" tabindex="-1"></span></div>
      <div class="act" data-play-key>
        <div class="fly">
          <button class="vx-button up" type="button" aria-label="Fly up">Up</button>
          <button class="vx-button down" type="button" aria-label="Fly down" hidden>Down</button>
        </div>
        <button class="vx-button use" type="button" data-vx-kind="main" aria-label="Use the tool">Use</button>
        <button class="vx-button shoot" type="button" data-vx-kind="main" aria-label="Shoot" hidden>Shoot</button>
        <button class="vx-button reload" type="button" aria-label="Reload" hidden>Reload</button>
        <button class="vx-button aim" type="button" aria-label="Aim" aria-pressed="false" hidden>Aim</button>
      </div>
    </div>`

  // Mount Capture actions in WORLD & SKY
  const captureRow = root.querySelector<HTMLElement>('.capture-row')
  if (captureRow) {
    for (const action of captures) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'vx-button'
      button.setAttribute('data-vx-hw', 'keycap')
      button.textContent = action.label
      button.addEventListener('click', () => action.run?.())
      captureRow.append(button)
    }
  }

  // Mount Post-FX toggles in GRAPHICS
  const postFxHost = root.querySelector<HTMLElement>('.esc-postfx')
  if (postFxHost) {
    for (const effect of postFxList) {
      const label = document.createElement('label')
      label.className = 'vx-toggle'
      const copy = document.createElement('span')
      copy.className = 'esc-toggle-copy'
      const title = document.createElement('strong')
      title.textContent = effect.label
      copy.append(title)
      const toggle = document.createElement('input')
      toggle.type = 'checkbox'
      toggle.setAttribute('role', 'switch')
      toggle.checked = effect.checked
      toggle.disabled = effect.disabled
      toggle.addEventListener('change', () => effect.change?.(toggle.checked))
      label.append(copy, toggle)
      label.insertAdjacentHTML('beforeend', SLIDE_TOGGLE)
      postFxHost.append(label)
    }
  }

  // Mount Loading sequence picker in AUDIO & SYSTEM (comes after GRAPHICS .custom in DOM order)
  root.querySelector('.sys-loader-slot')?.append(loaderChoice())

  document.body.append(root)
  // The page's own bar of tools, its round button and its plain reset are this one's now.
  // (`hidden` as well as the style: minimap.ts's :has() reads `hidden`, never the style attribute, #974.)
  for (const id of ['tools', 'boom']) { const old = document.getElementById(id); if (old) { old.style.display = 'none'; old.hidden = true } }

  const $ = <T extends Element>(s: string) => root.querySelector<T>(s)!
  const panel = $<HTMLElement>('#realm-sky')
  // A physical groove needs a measured box even when its emitter is dark.
  for (const label of panel.querySelectorAll('.vx-toggle-group > label')) {
    label.setAttribute('data-vx-hw', 'keycap')
    const led = document.createElement('i')
    led.className = 'esc-option-led'
    led.setAttribute('data-vx-hw', 'groove-led')
    led.setAttribute('aria-hidden', 'true')
    label.append(led)
  }
  const backdrop = $<HTMLElement>('.esc-backdrop')
  const fold = $<HTMLButtonElement>('.fold')
  const panesScroll = $<HTMLElement>('.esc-panes')
  const tabBtns = [...root.querySelectorAll<HTMLButtonElement>('.esc-tab')]
  const tabPanes = new Map<TabId, HTMLElement>(TABS.map((t) => [t.id, $<HTMLElement>(`#esc-pane-${t.id}`)]))
  // ── Hardware craft (#1372, settings-console.ts): the player's Finish & Fittings build, the Studio and badge keys, the phone aperture ──
  const craft = bindHardwareBuild({ root: panel, win: window, doc: document })
  const aperture = bindApertureScrollbar({ scroller: panesScroll, track: $<HTMLElement>('.esc-scrollbar'), thumb: $<HTMLElement>('.esc-scroll-thumb'), zoom: () => hudZoom(panel) })
  if (typeof ResizeObserver === 'function') {
    const watchSize = new ResizeObserver(() => aperture.sync())
    watchSize.observe(panesScroll)
    for (const pane of tabPanes.values()) watchSize.observe(pane)
  }
  const studioKey = $<HTMLButtonElement>('.esc-studio'), badgeKey = $<HTMLButtonElement>('.esc-badge')
  studioKey.addEventListener('click', () => { if (studioReachable()) navigateSettings(STUDIO_ROUTE) })
  badgeKey.addEventListener('click', () => { if (studioReachable()) navigateSettings(FINISH_ROUTE) })
  // No page serves /studio yet: the Studio key, S and the badge's link wait for #1367's hook (or ?studio), as ref 47's console.
  const syncStudio = () => {
    const on = studioReachable()
    panel.dataset.escStudio = on ? 'on' : 'off'
    studioKey.hidden = !on
    badgeKey.disabled = !on
    craft.sync()
  }
  syncStudio()
  onSettingsNavigator(syncStudio)
  const hourIn = $<HTMLInputElement>('#esc-pane-world input[type=range]')
  const hourOut = $<HTMLOutputElement>('#esc-pane-world output')
  const weathers = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-weather]')]
  const modeKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-mode]')]
  const lookKeys = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-look]')]
  const tools = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-tool]')]
  const graphics = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-graphics]')]
  const windowFx = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-window-fx]')]
  const engineSounds = [...root.querySelectorAll<HTMLInputElement>('input[name=realm-engine-sound]')]
  const audioMuteIn = $<HTMLInputElement>('input.audio-mute')
  const audioMasterIn = $<HTMLInputElement>('input.audio-master')
  const audioMasterOut = $<HTMLOutputElement>('output.audio-master-out')
  const audioSfxIn = $<HTMLInputElement>('input.audio-sfx')
  const audioSfxOut = $<HTMLOutputElement>('output.audio-sfx-out')
  const audioMusicIn = $<HTMLInputElement>('input.audio-music')
  const audioMusicOut = $<HTMLOutputElement>('output.audio-music-out')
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
  const stick = $<HTMLElement>('.stick'), cap = $<HTMLElement>('.stick .cap')
  const coarse = matchMedia('(pointer: coarse)')
  let isCoarse = coarse.matches
  coarse.addEventListener?.('change', () => { isCoarse = coarse.matches })
  const narrowMedia = matchMedia('(max-width: 640px)')
  const tabRail = $<HTMLElement>('.esc-rail')
  const syncRailOrientation = () => tabRail.setAttribute('aria-orientation', narrowMedia.matches ? 'horizontal' : 'vertical')
  syncRailOrientation()
  narrowMedia.addEventListener('change', syncRailOrientation)

  // Settings and realm controls stay on machined CSS without booting the legacy kit WebGPU stage (#1490).
  const kit: KitApi | null = null

  // ── 6-tab rail (settings-console.ts): one tab selected, and it is the focused one, however the focus moved ──
  panel.dataset.activeTab = 'world'
  const rail = createTabRail<TabId>({
    host: tabRail,
    tabs: tabBtns,
    panes: tabPanes,
    order: TABS.map((t) => t.id),
    initial: 'world',
    enterPane: (id) => {
      const first = [...tabPanes.get(id)?.querySelectorAll<HTMLElement>(FOCUSABLE_SEL) ?? []].find((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)
      first?.focus({ focusVisible: true } as FocusOptions)
    },
    onChange: (id) => {
      cancelListening()
      panel.dataset.activeTab = id
      panesScroll.scrollTop = 0
      aperture.sync()
    },
  })
  const selectTab = (id: TabId, focusTab = false) => rail.select(id, focusTab)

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

  // ── Key Rebinding table (CONTROLS tab, wired to actions.ts) ──
  const bindList = $<HTMLElement>('.bind-list')
  const bindStatus = $<HTMLOutputElement>('.bind-status')
  const resetAllKeysBtn = $<HTMLButtonElement>('.esc-reset-keys')
  type ListenTarget = { readonly kind: 'static'; readonly id: ActionId } | { readonly kind: 'dynamic'; readonly id: string }
  let listeningId: ListenTarget | null = null
  const capButtons = new Map<ActionId, HTMLButtonElement>()
  const rowResetButtons = new Map<ActionId, HTMLButtonElement>()
  const dynCapButtons = new Map<string, HTMLButtonElement>()
  const dynRowResetButtons = new Map<string, HTMLButtonElement>()
  let lastDynSig = ''

  const setBindStatus = (msg: string, err = false) => {
    bindStatus.value = msg
    if (err) bindStatus.dataset.err = '1'
    else delete bindStatus.dataset.err
  }

  const dynSection = document.createElement('div')
  dynSection.className = 'bind-group bind-dynamic'
  dynSection.hidden = true
  const dynHdr = document.createElement('div')
  dynHdr.className = 'bind-group-title'
  dynHdr.textContent = 'Sandbox & Rules'
  const dynRows = document.createElement('div')
  dynSection.append(dynHdr, dynRows)

  const makeBindRow = (opts: {
    id: string
    label: string
    defaultCode: string
    rebindable: boolean
    currentGlyph: string
    isDefault: boolean
    isListening: () => boolean
    onToggleListen: () => void
    onReset: () => void
    capStore: { set(btn: HTMLButtonElement): void }
    rstStore: { set(btn: HTMLButtonElement): void }
  }) => {
    const row = document.createElement('div')
    row.className = 'bind-row'
    const lbl = document.createElement('span')
    lbl.className = 'bind-lbl'
    lbl.textContent = opts.label
    const actWrap = document.createElement('div')
    actWrap.className = 'bind-acts'

    const capBtn = document.createElement('button')
    capBtn.type = 'button'
    capBtn.className = 'vx-hw-key bind-cap'
    capBtn.dataset.actionId = opts.id
    capBtn.textContent = opts.isListening() ? 'Press key…' : opts.currentGlyph
    if (!opts.rebindable) {
      capBtn.disabled = true
      capBtn.title = `${opts.label} stays fixed`
    } else {
      capBtn.title = `Click to rebind ${opts.label}`
      capBtn.addEventListener('click', opts.onToggleListen)
    }
    opts.capStore.set(capBtn)
    actWrap.append(capBtn)

    if (opts.rebindable) {
      const rstBtn = document.createElement('button')
      rstBtn.type = 'button'
      rstBtn.className = 'vx-hw-key bind-row-reset'
      rstBtn.dataset.actionId = opts.id
      rstBtn.textContent = '↺'
      rstBtn.title = `Reset ${opts.label} to ${formatKeyCode(opts.defaultCode)}`
      rstBtn.setAttribute('aria-label', `Reset ${opts.label} to default`)
      rstBtn.hidden = opts.isDefault
      rstBtn.addEventListener('click', opts.onReset)
      opts.rstStore.set(rstBtn)
      actWrap.append(rstBtn)
    }

    row.append(lbl, actWrap)
    return row
  }

  const rebuildDynamicRows = () => {
    const specs = actions.dynamicList()
    const sig = specs.map((s) => `${s.id}\0${s.label}\0${s.defaultCode}\0${s.rebindable}`).join('\n')
    if (sig === lastDynSig) return
    lastDynSig = sig
    if (listeningId?.kind === 'dynamic' && !specs.some((s) => s.id === listeningId?.id)) {
      cancelListening('')
      setBindStatus('')
    }
    const activeEl = document.activeElement
    const focusedActionId = activeEl instanceof HTMLElement && dynRows.contains(activeEl)
      ? activeEl.dataset.actionId ?? null
      : null
    const focusedReset = Boolean(activeEl instanceof HTMLElement && activeEl.classList.contains('bind-row-reset'))
    dynCapButtons.clear()
    dynRowResetButtons.clear()
    dynSection.hidden = specs.length === 0
    if (!specs.length) {
      dynRows.replaceChildren()
      return
    }
    const nodes = specs.map((spec) => makeBindRow({
      id: spec.id,
      label: spec.label,
      defaultCode: spec.defaultCode,
      rebindable: spec.rebindable,
      currentGlyph: formatKeyCode(actions.dynamicCodeOf(spec.id)),
      isDefault: actions.dynamicCodeOf(spec.id) === spec.defaultCode,
      isListening: () => listeningId?.kind === 'dynamic' && listeningId.id === spec.id,
      onToggleListen: () => {
        if (listeningId?.kind === 'dynamic' && listeningId.id === spec.id) {
          cancelListening('Rebind canceled')
          return
        }
        startListening({ kind: 'dynamic', id: spec.id }, spec.label)
      },
      onReset: () => {
        cancelListening()
        actions.resetDynamic(spec.id)
        setBindStatus(`Reset ${spec.label} to ${formatKeyCode(spec.defaultCode)}`)
      },
      capStore: { set: (btn) => dynCapButtons.set(spec.id, btn) },
      rstStore: { set: (btn) => dynRowResetButtons.set(spec.id, btn) },
    }))
    dynRows.replaceChildren(...nodes)
    if (focusedActionId) {
      const target = focusedReset ? dynRowResetButtons.get(focusedActionId) : dynCapButtons.get(focusedActionId)
      target?.focus()
    }
  }

  const syncBindingsUi = () => {
    rebuildDynamicRows()
    const hasAnyOverride =
      Object.keys(actions.overrides()).length > 0 ||
      Object.keys(actions.dynamicOverrides()).length > 0
    resetAllKeysBtn.disabled = !hasAnyOverride
    for (const spec of actions.list()) {
      const capBtn = capButtons.get(spec.id)
      const rstBtn = rowResetButtons.get(spec.id)
      if (capBtn) {
        const isListening = listeningId?.kind === 'static' && listeningId.id === spec.id
        capBtn.classList.toggle('is-on', isListening)
        capBtn.setAttribute('aria-pressed', String(isListening))
        capBtn.textContent = isListening ? 'Press key…' : actions.glyph(spec.id, 'keyboard')
      }
      if (rstBtn) {
        rstBtn.hidden = actions.codeOf(spec.id) === spec.defaultCode
      }
    }
    for (const spec of actions.dynamicList()) {
      const capBtn = dynCapButtons.get(spec.id)
      const rstBtn = dynRowResetButtons.get(spec.id)
      if (capBtn) {
        const isListening = listeningId?.kind === 'dynamic' && listeningId.id === spec.id
        capBtn.classList.toggle('is-on', isListening)
        capBtn.setAttribute('aria-pressed', String(isListening))
        capBtn.textContent = isListening ? 'Press key…' : formatKeyCode(actions.dynamicCodeOf(spec.id))
      }
      if (rstBtn) {
        rstBtn.hidden = actions.dynamicCodeOf(spec.id) === spec.defaultCode
      }
    }
  }

  let leaveRebindModal: (() => void) | null = null

  const startListening = (next: { kind: 'static'; id: ActionId } | { kind: 'dynamic'; id: string }, label: string) => {
    listeningId = next
    leaveRebindModal ??= getActiveAppHsm().pushModal({
      id: 'settings-rebind',
      kind: 'settings-rebind',
      priority: 30,
      pausesSim: false,
      releasesPointerLock: false,
      blocksSettingsEscape: true,
      captureKeys: true,
      onKeyDown: (ev) => handleRebindKeyDown(ev),
    })
    syncBindingsUi()
    setBindStatus(`Press a key for ${label} · Esc to cancel`)
  }

  const cancelListening = (say = '') => {
    leaveRebindModal?.()
    leaveRebindModal = null
    if (listeningId === null) return
    const prevBtn = listeningId.kind === 'static'
      ? capButtons.get(listeningId.id)
      : dynCapButtons.get(listeningId.id)
    listeningId = null
    syncBindingsUi()
    if (say) setBindStatus(say)
    if (prevBtn && !panel.hidden && rail.active === 'controls') prevBtn.focus()
  }

  for (const group of ACTION_GROUPS) {
    const specs = actions.list().filter((s) => s.group === group)
    if (!specs.length) continue
    const wrap = document.createElement('div')
    wrap.className = 'bind-group'
    const hdr = document.createElement('div')
    hdr.className = 'bind-group-title'
    hdr.textContent = GROUP_LABELS[group]
    wrap.append(hdr)
    for (const spec of specs) {
      wrap.append(makeBindRow({
        id: spec.id,
        label: spec.label,
        defaultCode: spec.defaultCode,
        rebindable: spec.rebindable,
        currentGlyph: actions.glyph(spec.id, 'keyboard'),
        isDefault: actions.codeOf(spec.id) === spec.defaultCode,
        isListening: () => listeningId?.kind === 'static' && listeningId.id === spec.id,
        onToggleListen: () => {
          if (listeningId?.kind === 'static' && listeningId.id === spec.id) {
            cancelListening('Rebind canceled')
            return
          }
          startListening({ kind: 'static', id: spec.id }, spec.label)
        },
        onReset: () => {
          cancelListening()
          actions.reset(spec.id)
          setBindStatus(`Reset ${spec.label} to ${formatKeyCode(spec.defaultCode)}`)
        },
        capStore: { set: (btn) => capButtons.set(spec.id, btn) },
        rstStore: { set: (btn) => rowResetButtons.set(spec.id, btn) },
      }))
    }
    bindList.append(wrap)
  }
  bindList.append(dynSection)

  resetAllKeysBtn.addEventListener('click', () => {
    cancelListening()
    actions.reset()
    actions.resetDynamic()
    setBindStatus('All key bindings restored to defaults')
  })
  actions.onChange(syncBindingsUi)
  syncBindingsUi()

  // Capture-phase keydown for live key rebinding routed via AppHsm (#1493): Esc cancels listening WITHOUT closing Settings.
  const handleRebindKeyDown = (ev: KeyEventLike): boolean => {
    const e = ev as unknown as KeyboardEvent
    if (listeningId === null || panel.hidden) return false
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    if (e.code === 'Escape' || e.key === 'Escape') {
      cancelListening('Rebind canceled')
      return true
    }
    const target = listeningId
    if (target.kind === 'static') {
      const resRebind = actions.rebind(target.id, e.code)
      if (resRebind.ok) {
        const targetSpec = actions.spec(target.id)
        const capBtn = capButtons.get(target.id)
        listeningId = null
        leaveRebindModal?.()
        leaveRebindModal = null
        syncBindingsUi()
        if (resRebind.swappedWith) {
          const swappedSpec = actions.spec(resRebind.swappedWith)
          setBindStatus(`Bound ${targetSpec.label} to ${formatKeyCode(e.code)} · swapped with ${swappedSpec.label}`)
        } else {
          setBindStatus(`Bound ${targetSpec.label} to ${formatKeyCode(e.code)}`)
        }
        capBtn?.focus()
      } else {
        setBindStatus(resRebind.reason ?? 'That key cannot be bound', true)
      }
      return true
    }
    const dynSpecs = actions.dynamicList()
    const targetSpec = dynSpecs.find((s) => s.id === target.id)
    const resRebind = actions.rebindDynamic(target.id, e.code)
    if (resRebind.ok) {
      const capBtn = dynCapButtons.get(target.id)
      listeningId = null
      leaveRebindModal?.()
      leaveRebindModal = null
      syncBindingsUi()
      if (resRebind.swappedWith) {
        const swappedSpec = dynSpecs.find((s) => s.id === resRebind.swappedWith)
        setBindStatus(`Bound ${targetSpec?.label ?? target.id} to ${formatKeyCode(e.code)} · swapped with ${swappedSpec?.label ?? resRebind.swappedWith}`)
      } else {
        setBindStatus(`Bound ${targetSpec?.label ?? target.id} to ${formatKeyCode(e.code)}`)
      }
      capBtn?.focus()
    } else {
      setBindStatus(resRebind.reason ?? 'That key cannot be bound', true)
    }
    return true
  }
  addEventListener('blur', () => { if (listeningId !== null) cancelListening() })

  // ── Live Hardware UI Finish switcher & Comfort accessibility prefs (COMFORT tab) ──
  const finishChips = [...root.querySelectorAll<HTMLButtonElement>('.fin-chip')]
  const applyFinish = (fin: UiFinish) => {
    currentFinish = fin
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

  const syncKitSound = (a: AudioPrefs = audioApi.get()) => {
    if (plainOnly) return
    kitSound(uiAccess.clickSfx && !a.muted)
    soundVolume(a.muted ? 0 : a.master * a.sfx)
  }
  const syncAudioControls = (a: AudioPrefs) => {
    audioMuteIn.checked = a.muted
    const mPct = Math.round(a.master * 100)
    const sPct = Math.round(a.sfx * 100)
    const muPct = Math.round(a.music * 100)
    if (audioMasterIn.value !== String(mPct)) audioMasterIn.value = String(mPct)
    if (audioSfxIn.value !== String(sPct)) audioSfxIn.value = String(sPct)
    if (audioMusicIn.value !== String(muPct)) audioMusicIn.value = String(muPct)
    audioMasterOut.value = a.muted ? 'Muted' : `${mPct}%`
    audioSfxOut.value = `${sPct}%`
    audioMusicOut.value = `${muPct}%`
    syncSliderVisual(audioMasterIn)
    syncSliderVisual(audioSfxIn)
    syncSliderVisual(audioMusicIn)
    syncKitSound(a)
  }
  syncAudioControls(initAudio)
  audioApi.subscribe?.(syncAudioControls)
  audioMuteIn.addEventListener('change', () => syncAudioControls(audioApi.set({ muted: audioMuteIn.checked })))
  audioMasterIn.addEventListener('input', () => syncAudioControls(audioApi.set({ master: Number(audioMasterIn.value) / 100 })))
  audioSfxIn.addEventListener('input', () => syncAudioControls(audioApi.set({ sfx: Number(audioSfxIn.value) / 100 })))
  audioMusicIn.addEventListener('input', () => syncAudioControls(audioApi.set({ music: Number(audioMusicIn.value) / 100 })))

  const updateAccess = (patch: Partial<UiAccessPrefs>) => {
    uiAccess = { ...uiAccess, ...patch }
    applyUiAccess(uiAccess, html)
    saveUiAccess(uiAccess)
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
  accCaptions.addEventListener('change', () => updateAccess({ captions: accCaptions.checked }))
  accMotion.addEventListener('change', () => updateAccess({ reducedMotion: accMotion.checked }))
  accSolid.addEventListener('change', () => updateAccess({ reducedTransparency: accSolid.checked }))
  accSfx.addEventListener('change', () => updateAccess({ clickSfx: accSfx.checked }))
  accFrame.addEventListener('change', () => updateAccess({ frame16x9: accFrame.checked }))

  // ── Offline play (SYSTEM tab, #1623): keep the Place on this device ──
  if (page.offline) bindOffline(root, page.offline)

  // ── Driving HUD (SCREEN tab): speed units and the speedometer, saved by hud-shell.ts and live through HUD_PREFS_EVENT ──
  bindDrivingHudPrefs({
    units: [...root.querySelectorAll<HTMLInputElement>('input[name=realm-speed-unit]')],
    show: $<HTMLInputElement>('input.hud-show-speedo'),
    events: window,
  })

  // ── Hold-to-confirm Reset world (linear clip-path 850ms, 200ms cancel snap-back, Space/Enter keyboard hold) ──
  const bindHoldReset = (btn: HTMLButtonElement) => {
    const lbl = btn.querySelector<HTMLElement>('.reset-lbl')
    let holdTimer: ReturnType<typeof setTimeout> | null = null
    let doneTimer: ReturnType<typeof setTimeout> | null = null
    let activeHold = false

    const cancelHold = () => {
      if (holdTimer !== null) { clearTimeout(holdTimer); holdTimer = null }
      if (!activeHold) return
      activeHold = false
      delete btn.dataset.holding
      if (lbl) lbl.textContent = 'Hold to reset world'
    }
    const startHold = () => {
      if (activeHold) return
      if (doneTimer !== null) { clearTimeout(doneTimer); doneTimer = null }
      activeHold = true
      const ms = isReducedMotion() ? 50 : HOLD_RESET_MS
      btn.style.setProperty('--vx-hold-ms', `${ms}ms`)
      btn.dataset.holding = 'true'
      if (lbl) lbl.textContent = 'Holding…'
      holdTimer = setTimeout(() => {
        holdTimer = null
        activeHold = false
        delete btn.dataset.holding
        if (lbl) lbl.textContent = 'World reset ✓'
        void page.reset()
        doneTimer = setTimeout(() => {
          doneTimer = null
          if (lbl) lbl.textContent = 'Hold to reset world'
        }, 1200)
      }, ms)
    }

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      e.preventDefault()
      startHold()
    })
    for (const ev of ['pointerup', 'pointerleave', 'pointercancel', 'lostpointercapture'] as const) {
      btn.addEventListener(ev, cancelHold)
    }
    btn.addEventListener('keydown', (e) => {
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
        e.preventDefault()
        startHold()
      }
    })
    btn.addEventListener('keyup', (e) => {
      if (e.key === ' ' || e.key === 'Enter') cancelHold()
    })
    btn.addEventListener('blur', cancelHold)
    addEventListener('blur', cancelHold)
  }
  for (const btn of root.querySelectorAll<HTMLButtonElement>('.vx-hold.reset')) {
    bindHoldReset(btn)
  }

  // ── World, Look, Graphics, Saved, and System control wiring ──
  // Release focus after pointer interaction on non-input controls so world movement keys work right away on landing view.
  addEventListener('pointerup', () => setTimeout(() => {
    if (listeningId !== null) return
    const a = document.activeElement
    if (a instanceof HTMLElement && root.contains(a) && !a.matches('input[type=text], input[type=number], textarea, .bind-cap')) a.blur()
  }))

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
  for (const t of tools) t.addEventListener('change', () => { if (t.checked) page.pickTool(Number(t.value)) })

  if (page.saved) {
    const saved = page.saved, said = $<HTMLOutputElement>('.saved-said')
    $<HTMLButtonElement>('.saved .forget').addEventListener('click', () => { saved.forget(); said.value = 'Forgotten. Nothing more is saved until your next visit.' })
    $<HTMLButtonElement>('.saved .replay').addEventListener('click', () => { said.value = 'Starting the intro…'; saved.playIntro() })
  }

  const closeAndRun = (fn?: () => void) => {
    if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
    fn?.()
  }
  root.querySelector('button.lobbies')?.addEventListener('click', () => { if (coarse.matches) folded(true); page.servers?.() })
  root.querySelector('button.esc-servers')?.addEventListener('click', () => closeAndRun(page.servers))
  root.querySelector('button.ai')?.addEventListener('click', () => closeAndRun(page.ai))
  root.querySelector('button.radio')?.addEventListener('click', () => closeAndRun(page.radio))
  const reportBtns = [...root.querySelectorAll<HTMLButtonElement>('button.report')]
  let reportBusy = false
  reportBtns.forEach((btn) => btn.addEventListener('click', () => {
    if (reportBusy || !page.report) return
    reportBusy = true
    for (const b of reportBtns) b.disabled = true
    showApplying(true, 'Opening bug reporter…')
    Promise.resolve()
      .then(() => page.report?.())
      .then((ok) => {
        if (ok === false) {
          showApplying(true, 'Could not load the bug reporter — check your connection and try again.')
          applyingFallbackTimer = setTimeout(() => showApplying(false), 5000)
          return
        }
        showApplying(false)
        if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
      }, () => {
        showApplying(true, 'Could not load the bug reporter — check your connection and try again.')
        applyingFallbackTimer = setTimeout(() => showApplying(false), 5000)
      })
      .finally(() => {
        reportBusy = false
        for (const b of reportBtns) b.disabled = false
      })
  }))
  root.querySelector('button.controls')?.addEventListener('click', () => closeAndRun(page.driveControls))
  const installBtn = root.querySelector<HTMLButtonElement>('button.install')
  if (installBtn && page.install) {
    const syncInstall = () => {
      const show = !!page.install?.available()
      if (installBtn.hidden !== !show) {
        installBtn.hidden = !show
      }
    }
    syncInstall()
    page.install.subscribe(syncInstall)
    installBtn.addEventListener('click', () => closeAndRun(() => void page.install?.prompt()))
  }

  const applyingBar = $<HTMLElement>('.esc-applying')
  const applyingText = $<HTMLElement>('.esc-applying-text')
  let applyingFallbackTimer: ReturnType<typeof setTimeout> | undefined
  const showApplying = (on: boolean, text = 'Applying settings, please wait…') => {
    if (applyingFallbackTimer !== undefined) { clearTimeout(applyingFallbackTimer); applyingFallbackTimer = undefined }
    applyingText.textContent = text
    applyingBar.hidden = !on
    if (on) panel.setAttribute('aria-busy', 'true')
    else panel.removeAttribute('aria-busy')
  }
  const hasApplyingFeed = typeof page.graphics?.onApplying === 'function'
  if (hasApplyingFeed) {
    if (page.graphics?.applying) showApplying(true)
    page.graphics!.onApplying!((busy) => showApplying(busy))
  }
  const runApplying = (fn: () => void, text?: string) => {
    showApplying(true, text)
    fn()
    if (hasApplyingFeed) {
      if (!page.graphics?.applying) showApplying(false)
    } else {
      // Standalone harnesses without a GPU pipeline warmup clear on the next paint.
      applyingFallbackTimer = setTimeout(() => showApplying(false), 0)
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (applyingFallbackTimer !== undefined) clearTimeout(applyingFallbackTimer)
          applyingFallbackTimer = setTimeout(() => showApplying(false), 0)
        })
      }
    }
  }
  for (const g of graphics) g.addEventListener('change', () => { if (g.checked) runApplying(() => page.graphics?.set(g.value)) })
  for (const fx of windowFx) fx.addEventListener('change', () => { if (fx.checked) page.windowEffect?.set(fx.value as WindowEffect) })
  for (const es of engineSounds) es.addEventListener('change', () => { if (es.checked) page.engineSound?.set(es.value as EngineSound) })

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
    const carReflNow = r.effective?.carReflections
      ?? r.features?.carReflections
      ?? (r.base ? qualitySpecFor(r.base, isCoarse).carReflections : '')
    const featKey = r.features ? `${Number(r.features.shadows)}${Number(r.features.mirrors)}${Number(r.features.volumetrics)}${Number(r.features.gi)}${Number(r.features.fastShade)},${carReflNow}` : ''
    const key = `${at},${r.auto},${r.setup},${r.autoDetected ?? ''},${featKey},${limitKey},${r.limit.fps},${r.limit.from ?? ''},${r.fixed},${u?.preset ?? ''}`
    if (key !== shownRes) {
      const toggled = resManual.hidden !== r.auto
      shownRes = key
      for (const el of setupKeys) el.checked = el.value === r.setup
      if (setupAutoOut) setupAutoOut.value = r.autoDetected && r.setup !== 'custom' ? `Auto (${SETUP_NAMES[r.setup]})` : ''
      if (r.features) {
        for (const el of featureToggles) {
          const k = el.dataset.feature as BooleanQualityFeatureKey | undefined
          if (k) el.checked = r.features[k]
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
      if (rail.active !== 'graphics') selectTab('graphics')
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
        if (rail.active !== 'graphics') selectTab('graphics')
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

  root.querySelector('.say')?.addEventListener('click', () => {
    if (coarse.matches || root.classList.contains('folds') || !panel.hidden) folded(true)
    page.say?.()
  })

  // ── Cached panel sync state (declared before initial `folded()` call so desktop open never hits TDZ, #2120) ──
  let shownHour = NaN, shownTool = -1, shownWeather = '', shownGraphics = '', shownWindowFx = '', shownEngineSound = '', shownBlur: number | null = null, shownMode: Mode | null | undefined, night: boolean | null = null
  let stickFx = NaN, stickFy = NaN, stickDx = NaN, stickDy = NaN, stickOn: boolean | null = null
  function syncPanelControls() {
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
    const g = page.graphics?.get() ?? ''
    if (g !== shownGraphics) { shownGraphics = g; for (const el of graphics) el.checked = el.value === g }
    const fx = page.windowEffect?.get() ?? ''
    if (fx !== shownWindowFx) { shownWindowFx = fx; for (const el of windowFx) el.checked = el.value === fx }
    const es = page.engineSound?.get() ?? ''
    if (es !== shownEngineSound) { shownEngineSound = es; for (const el of engineSounds) el.checked = el.value === es }
    const bl = page.graphics?.motionBlur?.get() ?? null
    if (blurIn && bl !== null && bl !== shownBlur) { shownBlur = bl; showBlur(bl) }
    syncRes()
  }

  // ── Open / Close with critically damped single entrance, focus trap & focus restore ──
  let previousFocus: HTMLElement | null = null
  let leaveSettings: (() => void) | null = null
  let leaveSettingsModal: (() => void) | null = null
  const unstuck = root.querySelector<HTMLButtonElement>('.esc-unstuck')
  const folded = (on: boolean) => {
    const wasOpen = !panel.hidden
    if (on) {
      cancelListening()
      delete panel.dataset.padMenu
      panel.classList.remove('esc-entering')
      backdrop.classList.remove('esc-entering')
    } else if (!wasOpen) {
      const active = document.activeElement
      if (active instanceof HTMLElement && !panel.contains(active)) previousFocus = active
    }
    panel.hidden = on
    panel.scrollTop = 0
    panesScroll.scrollTop = 0
    backdrop.hidden = on
    fold.setAttribute('aria-expanded', String(!on))
    root.classList.toggle('open', !on)
    const isOpen = !panel.hidden
    if (isOpen) syncPanelControls()
    if (unstuck) unstuck.hidden = !isOpen || !page.recovery?.available()
    const hsm = getActiveAppHsm()
    if (isOpen) {
      leaveSettingsModal ??= hsm.pushModal({
        id: 'settings',
        kind: 'settings',
        priority: 5,
        pausesSim: !html.classList.contains('first'),
        releasesPointerLock: true,
        blocksSettingsEscape: true,
        captureKeys: false,
        onKeyDown: (ev) => handleSettingsOpenKeyDown(ev),
        onEscape: () => {
          if (listeningId !== null) return true
          if (document.querySelector('#first-credits:popover-open')) return false
          putAway()
          return true
        },
      })
    } else {
      leaveSettingsModal?.()
      leaveSettingsModal = null
    }
    if (isOpen && !html.classList.contains('first')) {
      leaveSettings ??= page.controls.push({ name: 'settings', solid: true, text: true, still: true })
    } else if (!isOpen) {
      leaveSettings?.()
      leaveSettings = null
    }
    if (!wasOpen && isOpen && !isReducedMotion()) {
      panel.classList.add('esc-entering')
      backdrop.classList.add('esc-entering')
      void panel.offsetWidth
      panel.classList.remove('esc-entering')
      backdrop.classList.remove('esc-entering')
    }
    if (wasOpen !== isOpen) page.onSettings?.(isOpen)
    if (!wasOpen && isOpen) {
      craft.sync()
      aperture.sync()
    }
  }

  const focusablesInPanel = (): HTMLElement[] =>
    [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)].filter((el) => !el.closest('[hidden]') && el.getClientRects().length > 0)

  const firstControl = () => focusablesInPanel()[0] ?? null
  const opened = () => {
    folded(false)
    const activeBtn = tabBtns.find((b) => b.dataset.tab === rail.active) ?? firstControl()
    activeBtn?.focus({ focusVisible: true } as FocusOptions)
  }
  const putAway = () => {
    const restore = previousFocus
    previousFocus = null
    folded(true)
    if (restore && restore.isConnected && restore.getClientRects().length > 0) restore.focus()
    else if (fold.getClientRects().length > 0) fold.focus()
  }

  fold.addEventListener('click', (e) => { if (!panel.hidden) putAway(); else if (e.detail === 0) opened(); else folded(false) })
  $<HTMLButtonElement>('.esc-close').addEventListener('click', () => putAway())
  $<HTMLButtonElement>('.esc-resume').addEventListener('click', () => putAway())
  unstuck?.addEventListener('click', () => { if (page.recovery?.unstuck()) putAway() })
  backdrop.addEventListener('click', () => putAway())

  // Escape opens the console on desktop when nothing else took it, and closes it when open (unless listening for a key rebind or a top-layer popover is open); Tab traps focus.
  // All Escape & pointer-unlock arbitration lives in AppHsm (#1493), with zero wall-clock debounce hacks.
  const MODAL_ESCAPE_MODES = [
    'car-entry', 'recovery', 'choosing', 'wheel', 'map', 'radio-tuner', 'quick-menu',
    'lost', 'typing', 'saying', 'boards', 'studio', 'garage', 'auto-store',
    'landing', 'first', 'playing', 'race-menu', 'lobbies', 'feedback', 'connect', 'radio-picker',
  ] as const
  const hasExternalSettingsEscapeBlock = (): boolean => {
    if (!panel.hidden) return true
    if (html.hasAttribute('data-vx-studio-active')) return true
    if (document.querySelector('dialog[open], [popover]:popover-open, [data-panel="radio-tuner"]:not([hidden])')) return true
    if (html.classList.contains('phone-open') || html.classList.contains('map-open') || html.classList.contains('choosing') || html.classList.contains('quick-menu-open')) return true
    for (const name of MODAL_ESCAPE_MODES) if (page.controls.live(name)) return true
    return false
  }
  const handleSettingsOpenKeyDown = (ev: KeyEventLike): boolean => {
    if (panel.hidden || listeningId !== null) return false
    const e = ev as unknown as KeyboardEvent
    // S opens the Studio while Settings is open, unless the key is going into a text field (#1372).
    if (isStudioShortcut(e, document.activeElement as HTMLElement | null) && studioReachable() && !document.querySelector('dialog[open], [popover]:popover-open')) {
      e.preventDefault()
      e.stopPropagation()
      navigateSettings(STUDIO_ROUTE)
      return true
    }
    if (e.key === 'Escape' || e.code === 'Escape') {
      if (document.querySelector('#first-credits:popover-open')) return false
      e.preventDefault()
      e.stopPropagation()
      putAway()
      return true
    }
    if (e.key === 'Tab') {
      const items = focusablesInPanel()
      if (!items.length) return false
      const first = items[0], last = items[items.length - 1]
      const cur = document.activeElement as HTMLElement | null
      if (e.shiftKey) {
        if (!cur || !panel.contains(cur) || cur === first) {
          e.preventDefault()
          last.focus()
          return true
        }
      } else {
        if (!cur || !panel.contains(cur) || cur === last) {
          e.preventDefault()
          first.focus()
          return true
        }
      }
    }
    return false
  }
  const realmHsm = getActiveAppHsm()
  realmHsm.setExternalSettingsEscapeBlock(hasExternalSettingsEscapeBlock)
  realmHsm.setSettingsEscapeHandler((source, ev) => {
    if (source === 'keydown') {
      const e = ev as unknown as KeyboardEvent | undefined
      if (!e || e.repeat || e.defaultPrevented || coarse.matches || !e.isTrusted) return false
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) return false
      opened()
      return true
    }
    const active = document.activeElement
    if (active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) return false
    if (active instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'range', 'submit', 'reset'].includes(active.type)) return false
    opened()
    return true
  })

  // Gamepad Menu opens as pad-steered menu, and closes again.
  page.controls.always('PadMenu', () => {
    if (!panel.hidden && 'padMenu' in panel.dataset) { putAway(); return true }
    panel.dataset.padMenu = ''
    opened()
    return true
  })

  folded(coarse.matches)

  // Tools bar orientation & touch controls
  const lay = () => { $<HTMLElement>('.tools').dataset.vxWay = coarse.matches ? 'down' : ''; if (!coarse.matches) delete $<HTMLElement>('.tools').dataset.vxWay }
  lay()
  coarse.addEventListener('change', () => { lay(); folded(coarse.matches || root.classList.contains('folds')) })

  const holding = (el: HTMLElement, actionId: ActionId) => {
    const pointers = new Set<number>()
    let heldCode: string | null = null
    const on = (e: PointerEvent) => {
      e.preventDefault()
      e.stopPropagation()
      try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
      pointers.add(e.pointerId)
      if (heldCode === null) {
        heldCode = actions.codeOf(actionId)
        page.controls.hold(heldCode, true)
      }
    }
    const off = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return
      if (pointers.size === 0 && heldCode !== null) {
        const code = heldCode
        heldCode = null
        page.controls.hold(code, false)
      }
    }
    const clear = () => {
      if (pointers.size || heldCode !== null) {
        pointers.clear()
        if (heldCode !== null) {
          const code = heldCode
          heldCode = null
          page.controls.hold(code, false)
        }
      }
    }
    el.addEventListener('pointerdown', on)
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) el.addEventListener(t, off)
    addEventListener('blur', clear)
  }
  const bindTap = (el: HTMLElement, fn: () => void) => {
    let skipClickUntil = 0
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      e.preventDefault()
      e.stopPropagation()
      skipClickUntil = performance.now() + 450
      fn()
    })
    el.addEventListener('click', (e) => {
      if (performance.now() < skipClickUntil) {
        skipClickUntil = 0
        e.preventDefault()
        return
      }
      fn()
    })
  }
  holding($('.up'), 'jump')
  holding($('.down'), 'crouch')
  bindUseButton($<HTMLButtonElement>('.use'), page.controls)
  bindUseButton($<HTMLButtonElement>('.shoot'), page.controls)
  bindTap($('.reload'), () => page.controls.tap?.(actions.codeOf('reload')))
  bindTap($('.aim'), () => page.controls.secondary?.())

  // Every frame: advance sky and sync visible controls from authoritative page state (#2120: skip hidden Settings DOM sync).
  syncPanelControls()
  page.watch((gap) => {
    // Keep the Settings console mutually exclusive with Phone OS without stealing focus from Phone.
    if (!panel.hidden && html.classList.contains('phone-open')) {
      previousFocus = null
      folded(true)
    }
    sky.step(gap / 1000)
    mode?.step(gap / 1000)
    if (!panel.hidden) syncPanelControls()
    // The tool radio bank lives outside the Settings panel (context/quiet HUD modes), so keep it synced while Settings is closed.
    const t = page.tool()
    if (t !== shownTool) { shownTool = t; tools.forEach((el, i) => { el.checked = i === t }) }
    const h = sky.hour ?? (mode ? OWN_HOUR : UNSET)
    const dark = mode?.showing === 'sf' ? page.march.day < 0.5 : h < 6.5 || h >= 18.5
    if (dark !== night) { night = dark; html.dataset.theme = dark ? 'dark' : 'light' }
    if (isCoarse) {
      const th = page.controls.thumb
      const fx = th ? th.from[0] : innerHeight > innerWidth ? 72 : 88
      const fy = th ? th.from[1] : innerHeight > innerWidth ? innerHeight - 252 : innerHeight - 170
      let dx = th ? th.at[0] - th.from[0] : 0, dy = th ? th.at[1] - th.from[1] : 0
      const far = Math.hypot(dx, dy)
      if (far > 38) { dx *= 38 / far; dy *= 38 / far }
      const rdx = Math.round(dx), rdy = Math.round(dy), on = !!th
      if (fx !== stickFx || fy !== stickFy || rdx !== stickDx || rdy !== stickDy || on !== stickOn) {
        stickFx = fx; stickFy = fy; stickDx = rdx; stickDy = rdy; stickOn = on
        stick.style.transform = `translate(${fx}px, ${fy}px)`
        cap.style.transform = `translate(${rdx}px, ${rdy}px)`
        stick.classList.toggle('on', on)
      }
    }
  })

  // The Settings console and HUD chrome stay machined CSS (#1372, #1490): wire the lightweight switch-click audio
  // directly from `kit/src/core/sound.js` without booting the legacy kit WebGPU voxel stage.
  if (!plainOnly) {
    bindBankCues(panel, (name, opts) => kitCue(name, opts))
    syncKitSound()
  }
  return {
    sky, root, get kit() { return kit },
    /** Whether the Settings panel is currently visible. */
    get settingsOpen() { return !panel.hidden },
    /** Current opt-in shooter preferences (`combatHitmarkers`). */
    get shooterPrefs() { return shooterPrefs },
    /** Syncs shooter preferences in the Settings UI when toggled externally. */
    syncShooterPrefs(next: ShooterPrefs) {
      shooterPrefs = { combatHitmarkers: Boolean(next.combatHitmarkers) }
      accHitmarkers.checked = shooterPrefs.combatHitmarkers
    },
    /** Whether the opt-in Experimental weapon wheel slot is enabled. */
    get experimentalTools() { return experimentalTools },
    /** Syncs the Experimental tools preference in the Settings UI when toggled externally. */
    syncExperimentalTools(enabled: boolean) {
      experimentalTools = Boolean(enabled)
      accExperimentalTools.checked = experimentalTools
    },
    /** Whether the opt-in Experimental behind-the-wheel camera is enabled. */
    get experimentalDriverCam() { return experimentalDriverCam },
    /** Syncs the Experimental behind-the-wheel camera preference in the Settings UI when toggled externally. */
    syncExperimentalDriverCam(enabled: boolean) {
      experimentalDriverCam = Boolean(enabled)
      accExperimentalDriverCam.checked = experimentalDriverCam
    },
    /** Current Master / SFX / Music volume & Mute state (#1085). */
    get audioPrefs() { return audioApi.get() },
    /** Light, Dark or San Francisco now (modes.ts), where the realm has them. */
    modes: mode,
    /** Folds the console behind its gear key, on a wide page too, or opens it. */
    fold(on: boolean) { root.classList.add('folds'); folded(on) },
    /** The console as it is unasked: behind its key on a phone, open elsewhere. */
    rest() { root.classList.remove('folds'); folded(coarse.matches) },
  }
}

