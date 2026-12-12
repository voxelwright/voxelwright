/** Headless verification for Quick Radio Head-Unit Tuner (`#1383`):
 *  hardware deck visual rules, 7 Finish & Fittings presets, PC tap/hold/wheel/pointer-lock,
 *  Gamepad D-pad Left tap/double-tap/hold + Right Stick + touchpad swipe,
 *  and Mobile upper-sky non-overlapping layout (`844x390` & `390x844`). */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { here, serve } from './kit.mjs'

let passed = 0
let failed = 0
function check(cond, msg) {
  if (cond) {
    passed++
    console.log(`  ok  ${msg}`)
  } else {
    failed++
    console.error(`  FAIL ${msg}`)
  }
}

const server = await serve()
const browser = await chromium.launch({ headless: true })

const DESKTOP_HARNESS = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Quick Radio Tuner Test</title><link rel="stylesheet" href="/kit/voxelmorphism.css"></head>
<body style="margin:0;background:#10151d;">
  <canvas id="c" width="1280" height="720" style="display:block;width:100vw;height:100vh"></canvas>
  <div id="over" style="position:fixed;inset:0;pointer-events:none;z-index:6;">
    <div data-panel="radio-toast" style="position:fixed;right:14px;bottom:92px;display:inline-flex;">104.7 · BAY DRIVE FM</div>
  </div>
  <div id="garage-goal" style="position:fixed;z-index:7;left:50%;top:14px;transform:translateX(-50%);padding:7px 16px;pointer-events:auto;"><b>DELIVER THE K3</b></div>
  <div data-panel="radio-trigger" style="display:none"><button class="rt-trig" type="button">Radio</button></div>
  <div id="pad-menu" data-pad-menu hidden><button id="pad-menu-ok" type="button">OK</button></div>
  <script type="module">
    import { createQuickRadioTuner } from '/page/radio-tuner.ts'
    import { input } from '/page/input.ts'
    import { actions } from '/page/actions.ts'
    import { STATIONS } from '/page/sound/radio.ts'
    import { CURATED_PLAYLISTS } from '/page/sound/radio-providers.ts'
    import { HARDWARE_PRESETS, HARDWARE_BUILD_KEY, saveHardwareBuild } from '/kit/src/core/hardware-theme.js'

    const stationsWithCustom = [
      ...STATIONS,
      { id: 'ai-test', name: 'Sunset Custom', freq: '101.5', mood: 'baydrive', accent: '#35d0ba', subtitle: 'Curated by Google AI Lyria 3 · Fog Drift' },
    ]
    const makeRadio = () => {
      const listeners = new Set()
      let state = {
        cityNews: [],
        djCue: null,
        station: stationsWithCustom[0],
        lastStation: stationsWithCustom[1],
        stations: stationsWithCustom,
        index: 0,
        driving: true,
        active: false,
        playing: false,
        provider: 'fm',
        playlist: null,
        track: null,
        positionSec: 0,
        volume: 0.75,
        ducking: 0,
        whooshes: 0,
        lastWhoosh: null,
        providers: {
          youtube: { id: 'youtube', name: 'YouTube', accent: '#ff4f24', status: 'ready', configured: true, playlists: CURATED_PLAYLISTS.youtube, activePlaylistId: null, track: null, playing: false },
          spotify: { id: 'spotify', name: 'Spotify', accent: '#1db954', status: 'disconnected', configured: false, playlists: [], activePlaylistId: null, track: null, playing: false },
          apple: { id: 'apple', name: 'Apple Music', accent: '#fa243c', status: 'disconnected', configured: false, playlists: [], activePlaylistId: null, track: null, playing: false },
        },
        enabled: { youtube: true, spotify: false, apple: false },
      }
      const emit = () => { for (const fn of listeners) fn(state) }
      return {
        get state() { return state },
        subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
        tune(id) {
          const st = stationsWithCustom.find((s) => s.id === id) || stationsWithCustom[1]
          const isOff = st.id === 'off'
          state = {
            ...state,
            provider: 'fm',
            playlist: null,
            track: isOff ? null : { title: st.id === 'ai-test' ? 'Neon Drift (Google Flow Music)' : 'Midnight Cruise', artist: st.id === 'ai-test' ? 'Google AI (Lyria 3)' : 'Twin Peaks Trio' },
            station: st,
            lastStation: isOff ? state.lastStation : st,
            active: !isOff,
            playing: !isOff,
          }
          emit()
          return st
        },
        async selectPlaylist(pl) {
          if (pl.provider === 'fm') {
            this.tune(pl.id)
            return true
          }
          state = {
            ...state,
            provider: pl.provider,
            playlist: pl,
            track: { title: pl.name + ' Live Mix', artist: 'Bay Radio' },
            active: true,
            playing: true,
          }
          emit()
          return true
        },
        async togglePlay() {
          state = { ...state, playing: !state.playing, active: state.station.id !== 'off' || state.provider !== 'fm' }
          emit()
        },
        async nextTrack() {
          state = { ...state, track: { title: 'Next Stream Track', artist: 'Streamer' } }
          emit()
          return true
        },
        async prevTrack() {
          state = { ...state, track: { title: 'Prev Stream Track', artist: 'Streamer' } }
          emit()
          return true
        },
        cycle() { return state.station },
        setVolume() {},
        setDriving(d) { state = { ...state, driving: d }; emit() },
      }
    }

    let mockPads = [null]
    let mockUseCount = 0
    let mockMenuTakesLeft = false
    const canvas = document.getElementById('c')
    let mockLockedEl = null
    let lockRequests = 0
    let lockExits = 0
    Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => mockLockedEl })
    canvas.requestPointerLock = () => {
      lockRequests++
      mockLockedEl = canvas
      document.dispatchEvent(new Event('pointerlockchange'))
      return Promise.resolve()
    }
    document.exitPointerLock = () => {
      lockExits++
      if (mockLockedEl) {
        mockLockedEl = null
        document.dispatchEvent(new Event('pointerlockchange'))
      }
    }
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => mockPads,
    })

    let driving = true
    let pickerOpened = 0
    let pickerTab = null
    const radio = makeRadio()

    const controls = input(canvas, {
      use: () => { mockUseCount++ },
      nav: () => mockMenuTakesLeft,
    })
    controls.push({ name: 'base', key: () => false })
    let popText = null

    const tuner = createQuickRadioTuner({
      input: controls,
      getRadio: () => radio,
      openFullPicker: (tab) => { pickerOpened++; pickerTab = tab ?? null },
      isDriving: () => driving,
      getPointerLockTarget: () => canvas,
    })
    controls.setRadio?.(tuner.gamepadHooks())
    radio.subscribe((st) => tuner.syncState(st))

    controls.push({
      name: 'test-driver',
      solid: false,
      keepHeld: true,
      key: (code, e) => tuner.handleKeyDown(code, e),
    })

    window.__T = {
      tuner, radio, controls, actions, CURATED_PLAYLISTS, HARDWARE_PRESETS, HARDWARE_BUILD_KEY, saveHardwareBuild,
      canvas,
      setDriving: (v) => { driving = v; tuner.refreshLegends() },
      getPicker: () => ({ pickerOpened, pickerTab }),
      getLocks: () => ({ lockRequests, lockExits, locked: !!mockLockedEl }),
      setPointerLocked: (on) => { mockLockedEl = on ? canvas : null },
      getUseCount: () => mockUseCount,
      setMenuTakesLeft: (v) => {
        mockMenuTakesLeft = v
        document.getElementById('pad-menu').hidden = !v
      },
      setTextMode: (on) => {
        if (on && !popText) popText = controls.push({ name: 'text-guard', solid: true, text: true })
        else if (!on && popText) { popText(); popText = null }
      },
      connectPad: () => {
        const gp = { index: 0, connected: true, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })), touches: [] }
        mockPads = [gp]
        const ev = new Event('gamepadconnected')
        Object.defineProperty(ev, 'gamepad', { value: gp })
        window.dispatchEvent(ev)
        return gp
      },
      setPadState: (patch) => {
        const gp = mockPads[0]
        if (!gp) return
        if (patch.axes) gp.axes = patch.axes
        if (patch.buttons) {
          for (let i = 0; i < 17; i++) {
            const p = !!patch.buttons[i]
            gp.buttons[i] = { pressed: p, value: p ? 1 : 0 }
          }
        }
        if ('touches' in patch) gp.touches = patch.touches
      },
      pollPad: (dt = 0.016) => {
        controls.poll?.(dt)
        return controls.turn()
      },
    }
    window.__READY = true
  </script>
</body>
</html>`

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  await ctx.route('**/*', (route) => (route.request().url().startsWith(server.url) ? route.continue() : route.abort()))
  await ctx.route(/\/kit\/voxelmorphism\.css$/, (route) =>
    route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: readFileSync(join(here, 'kit', 'voxelmorphism.css')) }),
  )
  await ctx.route('**/__tuner-desktop__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: DESKTOP_HARNESS }))
  const page = await ctx.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => { pageErrors.push(String(e)); console.error('PAGEERROR:', e) })
  await page.goto(`${server.url}/__tuner-desktop__`)
  await page.waitForFunction(() => window.__READY === true && [...document.styleSheets].some((s) => s.href?.endsWith('voxelmorphism.css')), null, { timeout: 10000 })

  // 1. Tap Q toggles radio power ON -> OFF without opening deck or picker
  await page.keyboard.down('KeyQ')
  await page.waitForTimeout(45)
  await page.keyboard.up('KeyQ')
  await page.waitForTimeout(40)
  const tap1 = await page.evaluate(() => ({
    playing: window.__T.radio.state.playing,
    station: window.__T.radio.state.station.id,
    open: window.__T.tuner.isOpen(),
    picker: window.__T.getPicker().pickerOpened,
  }))
  check(tap1.playing && tap1.station === 'baydrive' && !tap1.open && tap1.picker === 0, 'Desktop tap Q turns radio ON cleanly without modal/deck')

  await page.keyboard.down('KeyQ')
  await page.waitForTimeout(45)
  await page.keyboard.up('KeyQ')
  await page.waitForTimeout(40)
  const tap2 = await page.evaluate(() => ({
    playing: window.__T.radio.state.playing,
    open: window.__T.tuner.isOpen(),
  }))
  check(!tap2.playing && !tap2.open, 'Second desktop tap Q toggles radio OFF')

  // Shift+Q opens full BayOS Phone Radio
  await page.keyboard.press('Shift+KeyQ')
  check((await page.evaluate(() => window.__T.getPicker().pickerOpened)) === 1, 'Shift+Q opens full BayOS Radio picker')

  // 2. Closed-deck , / . steps stations cleanly
  await page.keyboard.press('Period')
  await page.waitForTimeout(30)
  const dotSt = await page.evaluate(() => window.__T.radio.state.station.id)
  check(dotSt === 'fillmore', 'Closed deck "." steps Bay Drive -> Fillmore Funk (98.5)')
  await page.keyboard.press('Comma')
  await page.waitForTimeout(30)
  const commaSt = await page.evaluate(() => window.__T.radio.state.station.id)
  check(commaSt === 'baydrive', 'Closed deck "," steps Fillmore Funk -> Bay Drive FM (104.7)')

  // 3. Hold Q opens hardware deck without dropping held KeyW, exits pointer lock & restores on release, wheel steps station
  await page.evaluate(() => {
    window.__T.setPointerLocked(true)
    window.__T.controls.hold('KeyW', true)
  })
  await page.keyboard.down('KeyQ')
  await page.waitForTimeout(260)
  const holdOpenSnap = await page.evaluate(() => {
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    const bg = getComputedStyle(deck).backgroundColor
    const m = bg.match(/rgba?\(([^)]+)\)/)
    const parts = m ? m[1].split(',').map((s) => Number(s.trim())) : []
    const alpha = parts.length >= 4 ? parts[3] : 1
    const tiles = Array.from(deck.querySelectorAll('[data-rt-tile]')).map((el) => ({
      id: el.getAttribute('data-rt-id'),
      center: el.classList.contains('is-center'),
    }))
    const pwrBtn = deck.querySelector('[data-rt-power]')
    const pwrLedBg = getComputedStyle(deck.querySelector('.rt-power-led')).backgroundColor
    const fmLedBg = getComputedStyle(deck.querySelector('[data-rt-source="fm"] .rt-led-dot')).backgroundColor
    const ytLedBg = getComputedStyle(deck.querySelector('[data-rt-source="youtube"] .rt-led-dot')).backgroundColor
    const kbdTexts = {
      power: deck.querySelector('[data-rt-kbd="power"]')?.textContent?.trim(),
      prev: deck.querySelector('[data-rt-kbd="prev"]')?.textContent?.trim(),
      next: deck.querySelector('[data-rt-kbd="next"]')?.textContent?.trim(),
      fm: deck.querySelector('[data-rt-kbd="fm"]')?.textContent?.trim(),
      youtube: deck.querySelector('[data-rt-kbd="youtube"]')?.textContent?.trim(),
    }
    return {
      isOpen: window.__T.tuner.isOpen(),
      keyWHeld: window.__T.controls.held('KeyW'),
      locks: window.__T.getLocks(),
      hasSurface: deck.getAttribute('data-vx-surface') === 'hardware',
      alpha,
      screwCount: deck.querySelectorAll('.vx-screw, [data-screw]').length,
      tiles,
      pwrLabel: pwrBtn.querySelector('.rt-power-label')?.textContent?.trim(),
      pwrGlyph: pwrBtn.querySelector('.rt-power-glyph')?.textContent?.trim(),
      pwrOn: pwrBtn.classList.contains('is-on'),
      pwrLedBg,
      fmActive: deck.querySelector('[data-rt-source="fm"]').classList.contains('is-active'),
      ytActive: deck.querySelector('[data-rt-source="youtube"]').classList.contains('is-active'),
      fmLedBg,
      ytLedBg,
      kbdTexts,
      toastDisplayWhileOpen: getComputedStyle(document.querySelector('[data-panel="radio-toast"]')).display,
      hitOverGoal: !document.querySelector('#garage-goal').checkVisibility()
        && deck.contains(document.elementFromPoint(640, 100)),
      rect: deck.getBoundingClientRect().toJSON(),
      covers: [...deck.querySelectorAll('.rt-tile')].every(el => {
        const art = el.querySelector('svg').getBoundingClientRect()
        const name = el.querySelector('.rt-tile-name')
        return Math.abs(art.width - art.height) < 1 && name.scrollHeight <= name.clientHeight + 1 && name.scrollWidth <= name.clientWidth
      }),
      oledTitle: deck.querySelector('[data-rt-oled-title]')?.textContent?.trim(),
      oledSub: deck.querySelector('[data-rt-oled-sub]')?.textContent?.trim(),
    }
  })

  check(holdOpenSnap.isOpen && holdOpenSnap.keyWHeld, 'Hold Q opens deck without dropping KeyW movement')
  check(holdOpenSnap.toastDisplayWhileOpen === 'none', 'Opening deck suppresses [data-panel="radio-toast"]')
  check(holdOpenSnap.hitOverGoal, 'Tuner takes the centre and hides the competing delivery prompt')
  const { width, height, top } = holdOpenSnap.rect
  check(Math.abs(width - 598) < 2 && Math.abs(top - 48) < 2 && Math.abs(height - 239) < 4 && holdOpenSnap.covers,
    'The 1280×720 tuner matches the desktop silhouette with three complete square sleeves')
  check(holdOpenSnap.locks.lockExits === 1 && !holdOpenSnap.locks.locked, 'Hold Q unlocks pointer without closing deck via cancel()')
  check(holdOpenSnap.hasSurface && holdOpenSnap.alpha > 0.65 && holdOpenSnap.alpha < 0.96, `Smoked polycarbonate translucency preserved (alpha=${holdOpenSnap.alpha.toFixed(2)})`)
  check(holdOpenSnap.screwCount === 0, 'Zero corner screws rendered on deck')
  check(holdOpenSnap.tiles.length === 3 && holdOpenSnap.tiles[0].id === 'twinpeaks' && holdOpenSnap.tiles[1].id === 'baydrive' && holdOpenSnap.tiles[1].center && holdOpenSnap.tiles[2].id === 'fillmore', 'Station carousel matches [91.3, 104.7 (center), 98.5] ordering')
  check(holdOpenSnap.pwrGlyph === '⏻' && holdOpenSnap.pwrLabel === 'RADIO' && holdOpenSnap.pwrOn && holdOpenSnap.pwrLedBg === 'rgb(46, 229, 120)', `Static ⏻ RADIO keycap lit Signal Emerald #2EE578 (${holdOpenSnap.pwrLedBg})`)
  check(holdOpenSnap.fmActive && !holdOpenSnap.ytActive && holdOpenSnap.fmLedBg !== holdOpenSnap.ytLedBg, 'Left source bank uses active lit circular LED lens vs dark unlit lens')
  check(holdOpenSnap.kbdTexts.power === 'Q' && holdOpenSnap.kbdTexts.prev === ',' && holdOpenSnap.kbdTexts.next === '.' && holdOpenSnap.kbdTexts.fm === '↑' && holdOpenSnap.kbdTexts.youtube === '↓', `Desktop dual-legends match bindings (${JSON.stringify(holdOpenSnap.kbdTexts)})`)

  // Scroll wheel down while holding Q highlights Fillmore, releasing Q commits & closes + restores pointer lock
  await page.mouse.move(640, 100)
  await page.mouse.wheel(0, 120)
  await page.waitForTimeout(40)
  await page.keyboard.up('KeyQ')
  await page.waitForTimeout(50)
  const holdReleaseSnap = await page.evaluate(() => ({
    open: window.__T.tuner.isOpen(),
    station: window.__T.radio.state.station.id,
    locks: window.__T.getLocks(),
  }))
  check(!holdReleaseSnap.open && holdReleaseSnap.station === 'fillmore', 'Wheel down + release Q commits 98.5 Fillmore Funk and closes deck')
  check(holdReleaseSnap.locks.lockRequests === 1 && holdReleaseSnap.locks.locked, 'Releasing Q restores canvas pointer lock')

  // 4. On-foot N legend, power toggle, manual click YOUTUBE + custom station AI-credit scrub + Finish & Fittings 7 themes
  await page.evaluate(() => window.__T.setDriving(false))
  await page.keyboard.down('KeyN')
  await page.waitForTimeout(260)
  const footSnap = await page.evaluate(() => {
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    return {
      isOpen: window.__T.tuner.isOpen(),
      powerLegend: deck.querySelector('[data-rt-kbd="power"]')?.textContent?.trim(),
    }
  })
  check(footSnap.isOpen && footSnap.powerLegend === 'N', 'On-foot hold N switches ⏻ RADIO dual-legend to N')
  check(await page.locator('[data-rt-oled-sub]').textContent() === 'MIDNIGHT CRUISE · TWIN PEAKS TRIO',
    'an individual FM song keeps its title and artist')

  await page.locator('[data-rt-source="youtube"]').click()
  await page.waitForTimeout(50)
  const ytSnap = await page.evaluate(() => {
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    return {
      provider: window.__T.radio.state.provider,
      playlistId: window.__T.radio.state.playlist?.id,
      oledTitle: deck.querySelector('[data-rt-oled-title]')?.textContent?.trim(),
    }
  })
  check(ytSnap.provider === 'youtube' && ytSnap.playlistId === 'yt-sf-night-synth', `Clicking YOUTUBE selects real YouTube playlist (${ytSnap.playlistId})`)

  await page.locator('[data-rt-source="fm"]').click()
  await page.waitForTimeout(40)
  await page.evaluate(() => window.__T.radio.tune('ai-test'))
  await page.waitForTimeout(40)
  const aiClean = await page.evaluate(() => {
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    const t = `${deck.querySelector('[data-rt-oled-title]')?.textContent} ${deck.querySelector('[data-rt-oled-sub]')?.textContent}`.toLowerCase()
    return { text: t, leaked: /lyria|google\s*ai|google\s*flow/i.test(t) }
  })
  check(!aiClean.leaked, `OLED readout scrubs AI generator attribution (${aiClean.text})`)

  await page.locator('[data-rt-power]').click()
  await page.waitForTimeout(40)
  const offSnap = await page.evaluate(() => {
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    return {
      playing: window.__T.radio.state.playing,
      pwrOn: deck.querySelector('[data-rt-power]').classList.contains('is-on'),
      pwrLedBg: getComputedStyle(deck.querySelector('.rt-power-led')).backgroundColor,
      label: deck.querySelector('.rt-power-label')?.textContent?.trim(),
    }
  })
  check(!offSnap.playing && !offSnap.pwrOn && offSnap.pwrLedBg !== 'rgb(46, 229, 120)' && offSnap.label === 'RADIO', `Power OFF darkens milled groove (${offSnap.pwrLedBg}) while label stays static RADIO`)

  const themeResults = await page.evaluate(() => {
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    const presets = Object.entries(window.__T.HARDWARE_PRESETS)
    const luma = (cssColor) => {
      const srgb = cssColor.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/)
      if (srgb) {
        const [, r, g, b] = srgb.map(Number)
        return ((r * 299 + g * 587 + b * 114) * 255) / 1000
      }
      const m = cssColor.match(/rgba?\(([^)]+)\)/)
      if (!m) return 0
      const [r, g, b] = m[1].split(',').map((s) => Number(s.trim()))
      return (r * 299 + g * 587 + b * 114) / 1000
    }
    return presets.map(([id, rawPreset]) => {
      const choices = rawPreset?.build ?? rawPreset?.choices ?? rawPreset
      window.__T.saveHardwareBuild(choices)
      window.dispatchEvent(new Event('vw:hw-build'))
      const cs = getComputedStyle(deck)
      const tileName = deck.querySelector('.rt-tile-name')
      const tileFreq = deck.querySelector('.rt-tile-freq')
      const attrs = Array.from(deck.attributes).filter((a) => a.name.startsWith('data-vx-')).map((a) => `${a.name}=${a.value}`).sort().join('|')
      return {
        id,
        attrs,
        ledVar: cs.getPropertyValue('--vx-craft-led').trim(),
        caseVar: cs.getPropertyValue('--vx-craft-case').trim(),
        lightVar: cs.getPropertyValue('--vx-craft-light').trim(),
        nameLuma: tileName ? luma(getComputedStyle(tileName).color) : 0,
        freqLuma: tileFreq ? luma(getComputedStyle(tileFreq).color) : 0,
        sheets: document.styleSheets.length,
      }
    })
  })
  check(themeResults.length === 7 && new Set(themeResults.map((t) => t.attrs)).size >= 6 && themeResults.every((t) => t.caseVar.length > 0 && t.lightVar.length > 0), `All 7 Finish & Fittings presets inherit live (${themeResults.length} presets, unique=${new Set(themeResults.map((t) => t.attrs)).size}, sample=${JSON.stringify(themeResults[1])})`)
  const ceramicTheme = themeResults.find((t) => t.id === 'glossy-white-ceramic')
  check(!!ceramicTheme && ceramicTheme.nameLuma >= 180 && ceramicTheme.freqLuma >= 145, `Glossy White Ceramic renders light high-contrast tile title/freq over dark cards (nameLuma=${ceramicTheme?.nameLuma?.toFixed(0)}, freqLuma=${ceramicTheme?.freqLuma?.toFixed(0)})`)

  await page.keyboard.up('KeyN')
  await page.waitForTimeout(40)

  // Regression check: binding a hidden mobile octagon at 1280x720 must NEVER force .is-mobile mode
  const hiddenCompactSnap = await page.evaluate(() => {
    const trig = document.querySelector('[data-panel="radio-trigger"] .rt-trig')
    const binding = window.__T.tuner.bindOctagon(trig, { compact: true })
    window.__T.tuner.open('manual')
    const deck = document.querySelector('[data-panel="radio-tuner"]')
    const kbdVisible = Array.from(deck.querySelectorAll('.rt-kbd')).every((el) => {
      const r = el.getBoundingClientRect()
      return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0
    })
    const ytLbl = deck.querySelector('[data-rt-yt-lbl]')?.textContent?.trim()
    const isMobile = deck.classList.contains('is-mobile')
    window.__T.tuner.close({ commit: false })
    binding.dispose()
    return { isMobile, kbdVisible, ytLbl }
  })
  check(!hiddenCompactSnap.isMobile && hiddenCompactSnap.kbdVisible && hiddenCompactSnap.ytLbl === 'YOUTUBE', `Desktop 1280x720 with hidden bindOctagon(..., { compact: true }) keeps .is-mobile=false, visible .rt-kbd legends, and YOUTUBE label (${JSON.stringify(hiddenCompactSnap)})`)

  // 5. Gamepad tests: D-pad Left tap, double-tap, hold + Right Stick steer + X/A confirm + touchpad swipe + menu/text gate
  await page.evaluate(() => {
    window.__T.radio.tune('baydrive')
    window.__T.connectPad()
  })

  await page.evaluate(() => {
    window.__T.setPadState({ buttons: { 14: true } })
    window.__T.pollPad(0.016)
    window.__T.setPadState({ buttons: {} })
    window.__T.pollPad(0.016)
  })
  await page.waitForTimeout(380)
  check(!(await page.evaluate(() => window.__T.radio.state.playing)), 'Gamepad tap D-pad Left toggles radio OFF')

  await page.evaluate(() => {
    window.__T.setPadState({ buttons: { 14: true } })
    window.__T.pollPad(0.016)
    window.__T.setPadState({ buttons: {} })
    window.__T.pollPad(0.05)
    window.__T.setPadState({ buttons: { 14: true } })
    window.__T.pollPad(0.016)
    window.__T.setPadState({ buttons: {} })
    window.__T.pollPad(0.016)
  })
  await page.waitForTimeout(30)
  const padDbl = await page.evaluate(() => ({ playing: window.__T.radio.state.playing, station: window.__T.radio.state.station.id }))
  check(padDbl.playing && padDbl.station === 'fillmore', `Gamepad double-tap D-pad Left cycles next station (${padDbl.station})`)

  const useBefore = await page.evaluate(() => window.__T.getUseCount())
  const padHold = await page.evaluate(() => {
    window.__T.setPadState({ buttons: { 14: true }, axes: [0, 0, 0, 0] })
    for (let i = 0; i < 16; i++) window.__T.pollPad(0.02)
    const openWhileHeld = window.__T.tuner.isOpen()
    window.__T.setPadState({ buttons: { 14: true }, axes: [0, 0, 0.95, 0] })
    const turn = window.__T.pollPad(0.1)
    for (let i = 0; i < 4; i++) window.__T.pollPad(0.1)
    window.__T.setPadState({ buttons: { 14: true, 2: true }, axes: [0, 0, 0, 0] })
    window.__T.pollPad(0.016)
    const afterX = window.__T.radio.state.station.id
    window.__T.setPadState({ buttons: { 14: true }, axes: [0, 0, 0, 0.95] })
    window.__T.pollPad(0.05)
    const powerFocused = !!document.querySelector('[data-rt-power]')?.classList.contains('is-pad-focus')
    window.__T.setPadState({ buttons: { 14: true, 0: true }, axes: [0, 0, 0, 0] })
    window.__T.pollPad(0.016)
    const playingAfterA = window.__T.radio.state.playing
    window.__T.setPadState({ buttons: {} })
    window.__T.pollPad(0.016)
    return { openWhileHeld, turnZero: turn[0] === 0 && turn[1] === 0, afterX, powerFocused, playingAfterA, openAfterRelease: window.__T.tuner.isOpen(), useAfter: window.__T.getUseCount() }
  })
  check(padHold.openWhileHeld && padHold.turnZero && !padHold.openAfterRelease, 'Gamepad hold D-pad Left opens deck, suppresses Right Stick camera orbit, closes on release')
  check(padHold.powerFocused && !padHold.playingAfterA && padHold.useAfter === useBefore, 'Right Stick Down focuses ⏻ RADIO and A/X confirms cleanly without leaking to input.use()')

  const swipeSnap = await page.evaluate(() => {
    window.__T.radio.tune('baydrive')
    window.__T.setPadState({ buttons: {}, touches: [{ touchId: 1, position: [0.5, 0.7] }] })
    window.__T.pollPad(0.016)
    window.__T.setPadState({ buttons: {}, touches: [{ touchId: 1, position: [0.5, 0.3] }] })
    window.__T.pollPad(0.016)
    const afterUp = window.__T.radio.state.station.id
    window.__T.setPadState({ buttons: {}, touches: [{ touchId: 1, position: [0.5, 0.72] }] })
    window.__T.pollPad(0.016)
    const afterDown = window.__T.radio.state.station.id
    window.__T.setPadState({ buttons: {}, touches: undefined })
    window.__T.pollPad(0.016)
    return { afterUp, afterDown }
  })
  check(swipeSnap.afterUp === 'fillmore' && swipeSnap.afterDown === 'baydrive', `Gamepad touchpad swipe up/down cycles stations (${swipeSnap.afterUp} -> ${swipeSnap.afterDown})`)

  const suppressedSnap = await page.evaluate(() => {
    const before = window.__T.radio.state.playing
    window.__T.setMenuTakesLeft(true)
    window.__T.setPadState({ buttons: { 14: true } })
    window.__T.pollPad(0.016)
    window.__T.setPadState({ buttons: {} })
    window.__T.pollPad(0.016)
    window.__T.setMenuTakesLeft(false)
    const afterMenu = window.__T.radio.state.playing
    window.__T.setTextMode(true)
    window.__T.setPadState({ buttons: { 14: true } })
    window.__T.pollPad(0.016)
    window.__T.setPadState({ buttons: {} })
    window.__T.pollPad(0.016)
    window.__T.setTextMode(false)
    const afterText = window.__T.radio.state.playing
    return { before, afterMenu, afterText }
  })
  check(suppressedSnap.afterMenu === suppressedSnap.before && suppressedSnap.afterText === suppressedSnap.before, 'Gamepad D-pad Left radio tuner yields cleanly when menu or text mode consumes input')

  // The pad's X sends the radio key with no release: it must not start the hold timer and leave the deck stuck open.
  // Driving, where Q is the radio key (the cases above leave the harness on foot).
  await page.evaluate(() => { window.__T.setDriving(true); window.__T.controls.tap('KeyQ') })
  await page.waitForTimeout(320)
  const keydownOnly = await page.evaluate(() => window.__T.tuner.isOpen())
  check(!keydownOnly, 'A radio press with no key release (pad X) does not open the hold deck')

  check(pageErrors.length === 0, `Desktop/Gamepad suite had zero uncaught page errors (${pageErrors.length})`)
  await ctx.close()

  // 6. Mobile Touch viewports: 844x390 landscape (62) & 390x844 portrait (63)
  for (const vp of [
    { name: 'mobile-landscape', width: 844, height: 390 },
    { name: 'mobile-portrait', width: 390, height: 844 },
  ]) {
    const mobileHtml = `<!doctype html>
<html>
<head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>
  html,body { margin:0; padding:0; width:100%; height:100%; overflow:hidden; background:#121a26; }
  #minimap { position:fixed; left:14px; top:14px; width:${vp.width > vp.height ? 110 : 104}px; height:${vp.width > vp.height ? 66 : 64}px; background:#222; }
  ${vp.width > vp.height
    ? '[data-panel="drive-hud"] { position:fixed; left:132px; top:14px; width:112px; height:62px; background:#222; }'
    : '[data-panel="drive-hud"] { position:fixed; right:14px; top:14px; width:102px; height:64px; background:#222; } #where { position:fixed; left:14px; top:84px; width:96px; height:18px; }'}
  .drive-util { position:fixed; ${vp.width > vp.height ? 'top:14px; right:124px;' : 'top:86px; right:14px;'} display:flex; gap:8px; }
  .drive-util .vx-button { width:44px; height:44px; border-radius:9px; background:#212c34; border:1px solid #456; color:#eee; display:inline-flex; align-items:center; justify-content:center; }
  ${vp.width > vp.height ? '.drive-util [data-act="repair"] { position:fixed; top:66px; right:14px; }' : ''}
  [data-panel="phone-trigger"] { position:fixed; top:14px; right:64px; width:44px; height:44px; }
  #realm .fold { position:fixed; top:14px; right:14px; width:44px; height:44px; background:#222; }
  .dt-cluster { position:fixed; left:12px; right:12px; bottom:12px; height:112px; pointer-events:none; }
  .car-focus { position:fixed; left:50%; top:56%; transform:translate(-50%,-50%); width:140px; height:96px; pointer-events:none; }
</style></head>
<body>
  <div id="over">
    <div id="minimap"></div>
    ${vp.width <= vp.height ? '<div id="where">Lower Nob Hill</div>' : ''}
    <div data-panel="drive-hud"></div>
    <div id="realm"><div class="fold" aria-label="Gear"></div></div>
    <div data-panel="phone-trigger"></div>
    <div class="drive-util">
      <button type="button" class="vx-button" data-act="horn">H</button>
      <button type="button" class="vx-button" data-act="radio" data-radio-waveform="1"><span class="rt-wave"><i></i><i></i><i></i></span><span class="rt-oct-lbl">Radio</span></button>
      <button type="button" class="vx-button" data-act="cam">C</button>
      <button type="button" class="vx-button" data-act="leave">E</button>
      ${vp.width > vp.height ? '<button type="button" class="vx-button" data-act="repair">R</button>' : ''}
    </div>
    <div class="dt-cluster"></div>
    <div class="car-focus"></div>
  </div>
  <script type="module">
    import { createQuickRadioTuner } from '/page/radio-tuner.ts'
    import { STATIONS } from '/page/sound/radio.ts'
    let playing = false
    let station = STATIONS[0]
    const listeners = new Set()
    const radio = {
      get state() {
        const track = { title: station.name + ' Theme', artist: station.name + ' · ' + station.freq + ' FM' }
        return { station, lastStation: STATIONS[1], stations: STATIONS, playing, active: station.id !== 'off', provider: 'fm', playlist: null, track, providers: { youtube: { playlists: [] } } }
      },
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
      tune(id) { station = STATIONS.find((s) => s.id === id) || STATIONS[1]; playing = station.id !== 'off'; listeners.forEach((f) => f(this.state)); return station },
      async selectPlaylist(p) { this.tune(p.id); return true },
      async togglePlay() { playing = !playing; listeners.forEach((f) => f(this.state)) },
      async nextTrack() { return true },
      async prevTrack() { return true },
    }
    const tuner = createQuickRadioTuner({
      getRadio: () => radio,
      openFullPicker: () => {},
      isDriving: () => true,
    })
    const btn = document.querySelector('[data-act="radio"]')
    tuner.bindOctagon(btn, { compact: true })
    radio.subscribe((st) => tuner.syncState(st))
    window.__M = { tuner, radio, btn }
  </script>
</body>
</html>`
    const mCtx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: true, isMobile: true })
    await mCtx.route('**/*', (route) => (route.request().url().startsWith(server.url) ? route.continue() : route.abort()))
    await mCtx.route('**/__tuner-mobile__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: mobileHtml }))
    const mPage = await mCtx.newPage()
    mPage.on('pageerror', (e) => console.error(`PAGEERROR (${vp.name}):`, e))
    await mPage.goto(`${server.url}/__tuner-mobile__`)
    await mPage.waitForFunction(() => !!window.__M, null, { timeout: 10000 })

    const btnBox = await mPage.locator('[data-act="radio"]').boundingBox()
    check(btnBox && btnBox.width >= 44 && btnBox.height >= 44, `${vp.name}: Radio octagon hit target >= 44x44 (${Math.round(btnBox?.width ?? 0)}x${Math.round(btnBox?.height ?? 0)})`)

    const cx = btnBox.x + btnBox.width / 2
    const cy = btnBox.y + btnBox.height / 2
    await mPage.touchscreen.tap(cx, cy)
    await mPage.waitForTimeout(50)
    const mTap = await mPage.evaluate(() => ({
      playing: window.__M.radio.state.playing,
      onClass: window.__M.btn.classList.contains('is-radio-on'),
      open: window.__M.tuner.isOpen(),
    }))
    check(mTap.playing && mTap.onClass && !mTap.open, `${vp.name}: tap Radio waveform toggles power ON and activates live waveform animation`)

    await mPage.dispatchEvent('[data-act="radio"]', 'pointerdown', { pointerId: 7, pointerType: 'touch', clientX: cx, clientY: cy, button: 0 })
    await mPage.waitForTimeout(260)
    await mPage.dispatchEvent('[data-act="radio"]', 'pointerup', { pointerId: 7, pointerType: 'touch', clientX: cx, clientY: cy, button: 0 })
    await mPage.waitForTimeout(60)

    const mLayout = await mPage.evaluate(() => {
      const deck = document.querySelector('[data-panel="radio-tuner"]')
      const rect = deck.getBoundingClientRect()
      const overlaps = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      const obstacles = Array.from(document.querySelectorAll('#minimap, [data-panel="drive-hud"], #where, .drive-util, .drive-util .vx-button, [data-panel="phone-trigger"], #realm .fold, .dt-cluster, .car-focus'))
        .map((el) => ({ cls: el.getAttribute('data-act') || el.className || el.id || el.getAttribute('data-panel'), r: el.getBoundingClientRect() }))
      const hits = obstacles.filter((o) => overlaps(rect, o.r)).map((o) => o.cls)
      const ytText = deck.querySelector('[data-rt-yt-lbl]')?.textContent?.trim()
      const kbdVisible = Array.from(deck.querySelectorAll('.rt-kbd')).some((k) => getComputedStyle(k).display !== 'none')
      // Probe actual hit testing, including transparent extensions and clipping by the deck.
      const targets = [...deck.querySelectorAll('[data-rt-source], [data-rt-power], [data-rt-scrubber]')]
      const reachable = targets.every(el => {
        const hit = getComputedStyle(el, '::after'), box = el.getBoundingClientRect()
        const x = box.left + el.clientLeft + parseFloat(hit.left), y = box.top + el.clientTop + parseFloat(hit.top)
        if (!Number.isFinite(x + y) || parseFloat(hit.width) < 44 || parseFloat(hit.height) < 44) return false
        return [0.5, 22, 43.5].every(dx => [0.5, 22, 43.5].every(dy => el.contains(document.elementFromPoint(x + dx, y + dy))))
      })
      const leds = {
        fm: getComputedStyle(deck.querySelector('[data-rt-source="fm"] .rt-led-dot')).backgroundColor,
        yt: getComputedStyle(deck.querySelector('[data-rt-source="youtube"] .rt-led-dot')).backgroundColor,
      }
      return {
        open: window.__M.tuner.isOpen(),
        heldGlow: window.__M.btn.classList.contains('is-radio-held'),
        inBounds: rect.left >= 0 && rect.right <= window.innerWidth + 1 && rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
        hits,
        subtitle: deck.querySelector('[data-rt-oled-sub]').textContent,
        ticks: deck.querySelector('.rt-ticks').getBoundingClientRect().height,
        reachable: targets.length === 4 && reachable,
        compact: rect.width <= 225 && rect.height <= 115 && [...deck.querySelectorAll('.rt-step-btn')].every(key => !key.offsetWidth)
          && [...deck.querySelectorAll('.rt-tile-name')].every(name => name.scrollWidth <= name.clientWidth && name.scrollHeight <= name.clientHeight + 1),
        ytText,
        kbdVisible,
        leds,
        rect: { l: Math.round(rect.left), t: Math.round(rect.top), r: Math.round(rect.right), b: Math.round(rect.bottom), w: Math.round(rect.width), h: Math.round(rect.height) },
      }
    })
    check(mLayout.open && mLayout.heldGlow, `${vp.name}: hold lights Radio octagon Vermilion & opens upper sky deck`)
    check(mLayout.compact, vp.name + ': touch deck fits all three sleeves with no desktop stepper bank')
    check(mLayout.reachable, vp.name + ': each source, power and scrubber has a distinct 44px touch target')
    check(mLayout.ticks >= 2, vp.name + ': minor frequency ticks are visible between major divisions')
    check(mLayout.subtitle === 'SF NIGHT SYNTH · OUTRUN', vp.name + ': station themes show the format without repeating the name and frequency (' + mLayout.subtitle + ')')
    check(mLayout.inBounds && mLayout.hits.length === 0 && mLayout.rect.h >= 80, `${vp.name}: deck (${mLayout.rect.w}x${mLayout.rect.h} at ${mLayout.rect.l},${mLayout.rect.t}) has zero overlap with HUD/car/pads & readable height (hits=${JSON.stringify(mLayout.hits)})`)
    check(mLayout.ytText === 'YT' && !mLayout.kbdVisible && mLayout.leds.fm !== mLayout.leds.yt, `${vp.name}: compact YT label, PC legends omitted, recessed LED dots kept distinct`)

    await mCtx.close()
  }
} finally {
  await browser.close()
  server.stop()
}

console.log(`\nradio-tuner: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
