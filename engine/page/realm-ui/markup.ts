// Build the six Settings panes, footer and play controls in one DOM pass.
import { WEATHERS } from "../weather.ts"
import { MODES } from "../modes.ts"
import { clampMouseSensitivity, clampZoomSensitivity, DEFAULT_MOUSE_SENSITIVITY, DEFAULT_ZOOM_SENSITIVITY } from "../input.ts"
import { loadSavedLookTheme } from "../looks.ts"
import {
  craftHeaderMarkup, drivingHudMarkup, faderMarkup, faderMarks, finishTilesMarkup, KBD_HINTS_MARKUP,
  pctText, savedEnclosure, SLIDE_TOGGLE, tabKeyMarkup, UI_SCALE_MARKS, UI_SCALE_MAX, UI_SCALE_MIN,
} from "../settings-console.ts"
import { faceMarkup } from "../face-chooser.ts"
import { offlineMarkup } from "../offline-ui.ts"
import { EXPERIMENTAL_ATTR, EXPERIMENTAL_ENTRY, loadShowSpeedo, loadSpeedUnit, motionBlurLevelOf, type ShooterPrefs, type UiAccessPrefs } from "../hud-shell.ts"
import type { AudioPrefs } from "../sound/audio-prefs.ts"
import {
  TABS, VISION_OPTIONS, clock, realmCaptureActions, realmGraphicsMarkup, realmLookOptions, realmPostFx,
  ENGINE_SOUND_NAMES, ENGINE_SOUND_TITLES, MANUAL_PRESETS, MODE_NAMES, MODE_TITLES, NAMES,
  UPSCALE_NAMES, UPSCALE_TITLES, WINDOW_FX_NAMES, WINDOW_FX_TITLES, type RealmPage,
} from "./options.ts"

interface InitialSettings {
  uiAccess: UiAccessPrefs
  shooterPrefs: ShooterPrefs
  experimentalTools: boolean
  experimentalDriverCam: boolean
  experimentalSettings: boolean
  initAudio: AudioPrefs
}

export function mountRealm(page: RealmPage, initial: InitialSettings) {
  const { uiAccess, shooterPrefs, experimentalTools, experimentalDriverCam, experimentalSettings, initAudio } = initial
  const initSens = clampMouseSensitivity(page.controls.sensitivity ?? DEFAULT_MOUSE_SENSITIVITY)
  const initZoomSens = clampZoomSensitivity(page.controls.zoomSensitivity ?? DEFAULT_ZOOM_SENSITIVITY)
  const initSensSlider = Math.max(0.1, Math.min(8, initSens))
  const initZoomSlider = Math.max(0.2, Math.min(2.5, initZoomSens))

  const root = document.createElement('div')
  root.id = 'realm'
  root.toggleAttribute(EXPERIMENTAL_ATTR, experimentalSettings)
  const gfx = realmGraphicsMarkup(page.graphics?.presets ?? [])
  const captures = realmCaptureActions(page)
  const postFxList = realmPostFx(page)
  const savedLook = loadSavedLookTheme()
  const lookOpts = realmLookOptions(savedLook)
  const scalePct = Math.round(uiAccess.scale * 100)
  const enclosure = savedEnclosure()

  root.innerHTML = /* html */ `
    <button class="vx-button fold" type="button" aria-expanded="false" aria-controls="realm-sky" aria-label="Weather, time of day and graphics" title="Weather, time of day and graphics" data-vx-icon="gear" data-vx-icon-only></button>
    <div class="esc-backdrop" aria-hidden="true" hidden></div>
    <section class="vx-deck sky" id="realm-sky" data-vx-hw="panel" data-vx-rails role="dialog" aria-modal="false" aria-label="Settings console">
      <i class="vx-screw tl" aria-hidden="true"></i>
      <i class="vx-screw tr" aria-hidden="true"></i>
      <i class="vx-screw bl" aria-hidden="true"></i>
      <i class="vx-screw br" aria-hidden="true"></i>
      <div class="vx-plate esc-plate" data-vx-hw="none">
        ${craftHeaderMarkup(enclosure)}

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
            <div class="esc-pane part world" id="esc-pane-world" role="tabpanel" aria-labelledby="esc-tab-world" data-title="World &amp; sky">
              <p class="esc-sub-note sky-shared" hidden>The server sets the time and weather here.</p>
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
            <div class="esc-pane part gfx" id="esc-pane-graphics" role="tabpanel" aria-labelledby="esc-tab-graphics" data-title="Graphics" hidden>
              ${page.graphics ? `
                ${page.graphics.resolution ? `<div class="esc-field gfx-setup">
                  <header class="sub g"><h3>Preset</h3><output class="setup-auto" aria-live="polite"></output></header>
                  <div class="gfx-setup-row">
                    ${gfx.setups}
                    <button class="vx-button auto-detect" type="button" title="Detect the best graphics tier for this GPU and display">Auto-detect</button>
                  </div>
                </div>` : ''}
                <div class="esc-field custom" ${page.graphics.resolution ? 'hidden' : ''}>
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
              ${postFxList.length ? '<div class="esc-field esc-postfx" role="group" aria-label="Post-processing"><div class="esc-field-hdr"><h3>Post-processing</h3></div></div>' : ''}
            </div>

            <!-- 3. SCREEN -->
            <div class="esc-pane part screen" id="esc-pane-screen" role="tabpanel" aria-labelledby="esc-tab-screen" data-title="Screen" hidden>
              ${page.fov ? `<div class="esc-field esc-half fov-amount" title="Field of view: how much of the world the camera shows, top to bottom. Wider windows show it no wider than a comfortable angle.">
                <header class="sub"><h3>Field of view</h3><output class="vx-oled vermilion fov-out" aria-live="off">${page.fov.get()}°</output></header>
                ${faderMarkup(`<input class="fov" type="range" min="${page.fov.min}" max="${page.fov.max}" step="1" value="${page.fov.get()}" aria-label="Field of view in degrees">`)}
              </div>` : ''}
              ${page.graphics && (page.graphics.resolution || page.graphics.upscaler || page.graphics.motionBlur) ? `
                ${page.graphics.resolution ? `<div class="esc-field esc-half res-dynamic">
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
                ${page.graphics.upscaler ? `<div class="esc-field esc-half res-upscale">
                  <header class="sub"><h3>Upscaling</h3></header>
                  <div class="vx-toggle-group upscale-modes" role="radiogroup" aria-label="Upscaling">
                    ${page.graphics.upscaler.modes.map((m) => `<label title="${UPSCALE_TITLES[m]}"><input type="radio" name="realm-upscale" value="${m}">${UPSCALE_NAMES[m]}</label>`).join('')}
                  </div>
                </div>
                <div class="esc-field esc-half res-sharpness">
                  <header class="sub"><h3>Sharpness</h3><output class="vx-oled vermilion sharp" aria-live="off"></output></header>
                  ${faderMarkup('<input class="sharp" type="range" min="0" max="100" step="5" aria-label="Upscaling sharpness">')}
                </div>` : ''}
                ${page.graphics.motionBlur ? `<div class="esc-field esc-half blur-amount" title="Motion blur: smear what moves fast across a frame, as a camera's shutter does. 100% is the film shutter for the frame rate; 0 is off">
                  <header class="sub"><h3>Motion blur</h3><output class="vx-oled vermilion blur" aria-live="off"></output></header>
                  ${faderMarkup('<input class="blur" type="range" min="0" max="100" step="5" aria-label="Motion blur strength, percent of the film shutter">')}
                </div>` : ''}
              ` : '<p class="esc-sub-note">Screen controls are not available in this view.</p>'}
              ${drivingHudMarkup(loadSpeedUnit(), loadShowSpeedo())}
              ${page.graphics?.resolution ? `<div class="esc-field fps-limit">
                <header class="sub g"><h3>FPS limit</h3><output class="fps-here" aria-live="off"></output></header>
                ${gfx.limit}
              </div>` : ''}
            </div>

            <!-- 4. CONTROLS -->
            <div class="esc-pane" id="esc-pane-controls" role="tabpanel" aria-labelledby="esc-tab-controls" data-title="Controls" hidden>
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
                  <span class="esc-toggle-copy"><strong>Experimental settings</strong><small>Show Servers, Depth of field and Back to the view in this menu</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-settings"${experimentalSettings ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Experimental weapons &amp; tools</strong><small>Add a second page to the weapon wheel: saber, Cleave, spells, wand and charges</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-tools"${experimentalTools ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Behind-the-wheel camera</strong><small>Allow first-person driver’s seat view and CarPlay in landscape (off by default)</small></span>
                  <input type="checkbox" role="switch" class="acc-experimental-driver-cam"${experimentalDriverCam ? ' checked' : ''}>
                  ${SLIDE_TOGGLE}
                </label>
              </div>
              <div class="esc-field bindings">
                <div class="bind-head">
                  <h2>Key bindings</h2>
                  <button class="vx-hw-key esc-reset-keys" type="button" title="Restore all default key bindings">Reset all keys</button>
                </div>
                <output class="bind-status" aria-live="polite"></output>
                <div class="bind-list"></div>
              </div>
              ${page.driveControls ? `<div class="esc-field controls-row">
                <div class="esc-field-hdr"><h3>Touch driving</h3></div>
                <button class="vx-button controls" type="button" aria-haspopup="dialog" title="How a car steers and drives by touch">Touch driving controls…</button>
              </div>` : ''}
            </div>

            <!-- 5. COMFORT -->
            <div class="esc-pane" id="esc-pane-comfort" role="tabpanel" aria-labelledby="esc-tab-comfort" data-title="Comfort" hidden>
              ${page.character ? `<div class="esc-field esc-face">
                <div class="esc-field-hdr"><h2>Character</h2></div>
                ${faceMarkup((words, cls, label) => `<button class="vx-button ${cls}" type="button" aria-label="${label}">${words}</button>`, 'vx-craft-display')}
              </div>` : ''}
              <div class="esc-field comfort-switches esc-passive" hidden>
                <label class="vx-toggle">
                  <span class="esc-toggle-copy"><strong>Passive mode</strong><small>Players can't hurt you or the car you drive, and you can't hurt them</small></span>
                  <input type="checkbox" role="switch" class="passive-on">
                  ${SLIDE_TOGGLE}
                </label>
              </div>
              <div class="esc-field esc-finish">
                <div class="esc-field-hdr">
                  <h2>Hardware finish</h2>
                  <button class="vx-hw-key esc-fittings" type="button" data-esc-nav="fittings" title="Keycaps, lighting and metal one by one, in the Studio">Fittings…</button>
                </div>
                ${finishTilesMarkup(enclosure)}
                <p class="esc-sub-note">Dresses the HUD, the wheels, every menu and the Studio.</p>
              </div>

              <div class="esc-field esc-half">
                <div class="esc-field-hdr">
                  <h2>UI scale</h2>
                  <output class="vx-oled vermilion ui-scale-out" aria-live="off">${scalePct}%</output>
                </div>
                ${faderMarkup(`<input class="ui-scale" type="range" min="${UI_SCALE_MIN}" max="${UI_SCALE_MAX}" step="5" value="${scalePct}" aria-label="UI scale percentage">`, faderMarks(UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_MARKS, pctText))}
              </div>

              <div class="esc-field esc-half">
                <div class="esc-field-hdr"><h2>Color vision assist</h2></div>
                <div class="vx-toggle-group vision-bank" role="radiogroup" aria-label="Color vision assist">
                  ${VISION_OPTIONS.map((v) => `<label title="${v.label}"><input type="radio" name="realm-vision" value="${v.id}"${v.id === uiAccess.vision ? ' checked' : ''}>${v.shortLabel}</label>`).join('')}
                </div>
              </div>

              ${page.graphics?.motionBlur ? `<div class="esc-field esc-half">
                <div class="esc-field-hdr"><h2>Motion blur</h2></div>
                <div class="vx-toggle-group blur-comfort-bank" role="radiogroup" aria-label="Motion blur comfort level">
                  ${(['off', 'low', 'high'] as const).map((lvl) => `<label title="Motion blur: ${lvl}"><input type="radio" name="realm-blur-comfort" value="${lvl}"${lvl === motionBlurLevelOf(page.graphics?.motionBlur?.get() ?? 0) ? ' checked' : ''}>${lvl === 'off' ? 'Off' : lvl === 'low' ? 'Low' : 'High'}</label>`).join('')}
                </div>
              </div>` : ''}
              <div class="esc-field esc-half">
                <div class="esc-field-hdr"><h2>Boost color fringe</h2></div>
                <div class="vx-toggle-group chromatic-bank" role="radiogroup" aria-label="Boost peripheral chromatic fringe">
                  ${(['off', 'low', 'high'] as const).map((lvl) => `<label title="Boost peripheral chromatic fringe: ${lvl}"><input type="radio" name="realm-chromatic" value="${lvl}"${lvl === uiAccess.speedChromatic ? ' checked' : ''}>${lvl === 'off' ? 'Off' : lvl === 'low' ? 'Low' : 'High'}</label>`).join('')}
                </div>
              </div>

              <div class="esc-field comfort-switches">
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
            <div class="esc-pane" id="esc-pane-system" role="tabpanel" aria-labelledby="esc-tab-system" data-title="Audio &amp; system" hidden>
              <div class="esc-field audio-levels" role="group" aria-label="Audio volume and mute">
                <div class="esc-field-hdr"><h2>Audio &amp; Volume</h2></div>
                <div class="comfort-switches">
                  <label class="vx-toggle">
                    <span class="esc-toggle-copy"><strong>Mute audio</strong><small>Silence engine, SFX, music and streaming radio</small></span>
                    <input type="checkbox" role="switch" class="audio-mute"${initAudio.muted ? ' checked' : ''}>
                    ${SLIDE_TOGGLE}
                  </label>
                </div>
                <div class="audio-faders">
                  <div class="audio-fader">
                    <div class="esc-field-hdr audio-sub">
                      <h3>Master volume</h3>
                      <output class="vx-oled vermilion audio-master-out" aria-live="off">${initAudio.muted ? 'Muted' : `${Math.round(initAudio.master * 100)}%`}</output>
                    </div>
                    ${faderMarkup(`<input class="audio-master" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.master * 100)}" aria-label="Master volume percentage">`)}
                  </div>
                  <div class="audio-fader">
                    <div class="esc-field-hdr audio-sub">
                      <h3>Effects (SFX)</h3>
                      <output class="vx-oled vermilion audio-sfx-out" aria-live="off">${Math.round(initAudio.sfx * 100)}%</output>
                    </div>
                    ${faderMarkup(`<input class="audio-sfx" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.sfx * 100)}" aria-label="Effects volume percentage">`)}
                  </div>
                  <div class="audio-fader">
                    <div class="esc-field-hdr audio-sub">
                      <h3>Music &amp; radio</h3>
                      <output class="vx-oled vermilion audio-music-out" aria-live="off">${Math.round(initAudio.music * 100)}%</output>
                    </div>
                    ${faderMarkup(`<input class="audio-music" type="range" min="0" max="100" step="1" value="${Math.round(initAudio.music * 100)}" aria-label="Music and radio volume percentage">`)}
                  </div>
                </div>
              </div>

              ${page.engineSound ? `<div class="esc-field esc-half engine-snd">
                <header class="sub"><h3>Engine sound</h3></header>
                <div class="vx-toggle-group engine-sound" role="radiogroup" aria-label="Engine sound">
                  ${page.engineSound.modes.map((m) => `<label title="${ENGINE_SOUND_TITLES[m]}"><input type="radio" name="realm-engine-sound" value="${m}">${ENGINE_SOUND_NAMES[m]}</label>`).join('')}
                </div>
              </div>` : ''}

              ${page.radio || page.ai || page.servers || page.invite || page.say || page.report || page.blog || page.install ? `<div class="esc-field">
                <div class="esc-field-hdr"><h2>Connections &amp; tools</h2></div>
                <div class="sys-grid">
                  ${page.radio ? '<button class="vx-button radio" type="button" aria-haspopup="dialog" title="Radio &amp; connected music playlists (N to tune, Shift+N for picker)">Radio…</button>' : ''}
                  ${page.ai ? '<button class="vx-button ai" type="button" aria-haspopup="dialog" title="Connect your own AI to make new things">Your AI…</button>' : ''}
                  ${page.servers ? '<button class="vx-button esc-servers ' + EXPERIMENTAL_ENTRY + '" type="button" aria-haspopup="dialog" title="Other players’ servers: join one, or host your own">Servers…</button>' : ''}
                  ${page.invite ? '<button class="vx-button esc-servers" type="button" aria-haspopup="dialog" title="The server you are in (F7)">Invite friends…</button>' : ''}
                  ${page.say ? '<button class="vx-button say" type="button" aria-keyshortcuts="Enter" title="Say something to the city (Enter)">Say…</button>' : ''}
                  ${page.report ? '<button class="vx-button report" type="button" aria-haspopup="dialog" title="Report a bug or something that looks off (F8)">Report bug…</button>' : ''}
                  ${page.blog ? `<a class="vx-button blog" href="${page.blog}" target="_blank" rel="noopener" title="How the game is made (opens in a new tab)">Blog</a>` : ''}
                  ${page.install ? '<button class="vx-button install" type="button" hidden title="Install Voxels.World for fullscreen and offline play">Install app</button>' : ''}
                </div>
              </div>` : ''}

              ${page.offline ? offlineMarkup(page.offline.name, page.offline.iosTab) : ''}

              ${page.saved ? `<div class="esc-field esc-half part saved" role="group" aria-label="Saved game">
                <div class="esc-field-hdr"><h2>Saved place &amp; car</h2></div>
                <div class="saved-keys">
                  <button class="vx-button forget" type="button" title="Forget where you were and the car you last drove">Reset saved place &amp; car</button>
                  <button class="vx-button replay" type="button" title="Play the intro from the start">Play the intro</button>
                </div>
                <output class="saved-said" aria-live="polite"></output>
              </div>` : ''}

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
      label.className = effect.experimental ? `vx-toggle ${EXPERIMENTAL_ENTRY}` : 'vx-toggle'
      const copy = document.createElement('span')
      copy.className = 'esc-toggle-copy'
      const title = document.createElement('strong')
      title.textContent = effect.label
      copy.append(title)
      const toggle = document.createElement('input')
      toggle.type = 'checkbox'
      toggle.setAttribute('role', 'switch')
      toggle.checked = effect.checked
      toggle.dataset.effect = effect.id
      toggle.disabled = effect.disabled
      toggle.addEventListener('change', () => effect.change?.(toggle.checked))
      label.append(copy, toggle)
      label.insertAdjacentHTML('beforeend', SLIDE_TOGGLE)
      postFxHost.append(label)
    }
  }

  document.body.append(root)
  // The page's own bar of tools, its round button and its plain reset are this one's now.
  // (`hidden` as well as the style: minimap.ts's :has() reads `hidden`, never the style attribute, #974.)
  for (const id of ['tools', 'boom']) { const old = document.getElementById(id); if (old) { old.style.display = 'none'; old.hidden = true } }

  const $ = <T extends Element>(s: string) => root.querySelector<T>(s)!
  const panel = $<HTMLElement>('#realm-sky')
  for (const key of panel.querySelectorAll('.esc-pane .vx-button')) key.setAttribute('data-vx-hw', 'keycap')
  // A physical groove needs a measured box even when its emitter is dark.
  for (const label of panel.querySelectorAll('.vx-toggle-group > label')) {
    label.setAttribute('data-vx-hw', 'keycap')
    const led = document.createElement('i')
    led.className = 'esc-option-led'
    led.setAttribute('data-vx-hw', 'groove-led')
    led.setAttribute('aria-hidden', 'true')
    label.append(led)
  }
  return { root, panel, $ }
}

export type RealmDom = ReturnType<typeof mountRealm>
