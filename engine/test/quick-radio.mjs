// The quick radio tuner's controls (#1383), headless: tap, hold and double tap on keys, pad and touch; what a release
// commits; what calls it off; and that the pad keeps driving while the deck is up.
//
//   node test/quick-radio.mjs
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const core = await import('../page/quick-radio-core.ts').catch((e) => ({ missing: e }))
const { gamepad } = await import('../page/gamepad.ts')

if (core.missing) {
  check(false, `page/quick-radio-core.ts loads (${core.missing.code ?? core.missing.message})`)
} else {
  const { quickRadioCore, HOLD_MS, DOUBLE_MS } = core
  const STATIONS = [
    { id: 'off', name: 'Radio Off', freq: '', mood: null, accent: '#999' },
    { id: 'baydrive', name: 'Bay Drive FM', freq: '104.7', mood: 'baydrive', accent: '#f4a' },
    { id: 'twinpeaks', name: 'Twin Peaks Chill', freq: '91.3', mood: 'twinpeaks', accent: '#fa3' },
    { id: 'fillmore', name: 'Fillmore Funk', freq: '98.5', mood: 'fillmore', accent: '#3db' },
  ]
  const YT = [
    { id: 'yt-a', provider: 'youtube', name: 'Night', subtitle: 'a', uri: 'yt:video:a', accent: '#f4a' },
    { id: 'yt-b', provider: 'youtube', name: 'Coast', subtitle: 'b', uri: 'yt:video:b', accent: '#fa3' },
  ]
  function rig({ on = true, youtube = true, ready = true } = {}) {
    let t = 0
    const timers = new Set()
    const calls = []
    const s = { provider: 'fm', station: STATIONS[1], playlist: null, active: on }
    const radio = {
      get state() {
        return {
          provider: s.provider, station: s.station, lastStation: s.station, stations: STATIONS, active: s.active, playlist: s.playlist, track: null,
          enabled: { youtube }, providers: { youtube: { playlists: [] } },
        }
      },
      tune(id) { calls.push(`tune:${id}`); s.provider = 'fm'; s.station = STATIONS.find((x) => x.id === id); s.playlist = null; s.active = true },
      async selectPlaylist(p) { calls.push(`playlist:${p.id}`); s.provider = 'youtube'; s.playlist = p; s.active = true; return true },
      async togglePlay() { calls.push('power'); s.active = !s.active },
      cycle(step) { calls.push(`cycle:${step}`) },
    }
    const views = []
    let context = 'drive'
    let woken = null
    const q = quickRadioCore({
      radio: () => (ready ? radio : null),
      wake: () => new Promise((res) => { woken = () => { ready = true; res(radio) } }),
      youtube: () => YT,
      context: () => context,
      later: (fn, ms) => { const timer = { fn, at: t + ms }; timers.add(timer); return () => timers.delete(timer) },
      show: (v) => views.push(v),
    })
    const wait = (ms) => {
      t += ms
      for (const timer of [...timers].sort((a, b) => a.at - b.at)) if (timer.at <= t && timers.delete(timer)) timer.fn()
    }
    return { q, calls, wait, views, get view() { return views.at(-1) ?? null }, setContext: (c) => { context = c }, wake: async () => { woken?.(); await Promise.resolve(); await Promise.resolve() } }
  }
  const hold = (r, via = 'key') => { r.q.press(via); r.wait(HOLD_MS + 1) }

  for (const context of ['drive', 'foot']) {
    const r = rig(); r.setContext(context)
    r.q.press('key'); r.wait(HOLD_MS - 20); r.q.release('key')
    check(r.calls.join() === 'power' && r.views.length === 0, `${context}: a key tap toggles power and shows no deck (${r.calls})`)
  }
  {
    const r = rig()
    hold(r)
    check(r.view?.index === 0 && r.view.entries.length === 3 && r.view.source === 'fm' && r.calls.length === 0, 'a hold opens the deck on the playing station, from the real catalog (no "off" tile), and changes nothing')
    r.q.release('key')
    check(r.view === null && r.calls.length === 0, `release with nothing picked closes and leaves the radio alone (${r.calls})`)
  }
  {
    const r = rig({ on: false })
    hold(r); r.q.release('key')
    check(r.calls.length === 0, 'looking at the deck with the radio off does not turn it on')
  }
  {
    const r = rig()
    r.q.press('key'); r.q.press('key'); r.wait(HOLD_MS + 1); r.q.press('key')
    r.q.step(1)
    check(r.view?.index === 1 && r.calls.length === 0, 'key repeat is one press; scrubbing only moves the highlight')
    r.q.release('key')
    check(r.calls.join() === 'tune:twinpeaks' && r.view === null, `release locks the highlighted station (${r.calls})`)
  }
  {
    const r = rig()
    hold(r); r.q.step(-1); r.q.release('key')
    check(r.calls.join() === 'tune:fillmore', `scrubbing wraps (${r.calls})`)
  }
  {
    const r = rig()
    hold(r); r.q.select(2)
    check(r.calls.join() === 'tune:fillmore' && r.view !== null, 'a clicked tile tunes at once, deck still up')
    r.q.release('key')
    check(r.calls.join() === 'tune:fillmore', 'and the release does not tune it twice')
  }
  {
    const r = rig()
    hold(r); r.q.step(1); r.q.power(); r.q.release('key')
    check(r.calls.join() === 'power', `power off in the deck is not undone by the release (${r.calls})`)
  }
  {
    const r = rig()
    hold(r); r.q.source('youtube')
    check(r.view?.source === 'youtube' && r.view.entries.map((e) => e.id).join() === 'yt-a,yt-b', 'YOUTUBE shows the real playlist catalog')
    r.q.step(1); r.q.release('key')
    check(r.calls.join() === 'playlist:yt-b', `release on YouTube selects that playlist (${r.calls})`)
  }
  {
    const r = rig({ youtube: false })
    hold(r); r.q.source('youtube')
    check(r.view?.source === 'fm' && r.view.youtube === false, 'YouTube switched off in this build: the source stays FM')
  }
  {
    const r = rig()
    r.q.step(1); r.q.step(-1); r.q.step(-1)
    check(r.calls.join() === 'tune:twinpeaks,tune:baydrive,tune:fillmore' && r.views.length === 0, `, and . step stations with the deck closed (${r.calls})`)
  }
  // ── Cancellation ──
  {
    const r = rig()
    hold(r); r.q.step(1); r.q.cancel(); r.q.release('key')
    check(r.view === null && r.calls.length === 0, 'cancel (blur, Escape, disconnect) closes without committing; the late key-up does nothing')
  }
  {
    const r = rig()
    r.q.press('key'); r.q.cancel(); r.wait(1000); r.q.release('key')
    check(r.views.length === 0 && r.calls.length === 0, 'cancel before the hold: no deck, no toggle')
  }
  for (const to of ['foot', null]) {
    const r = rig()
    hold(r); r.q.step(1); r.setContext(to); r.q.check(); r.q.release('key')
    check(r.view === null && r.calls.length === 0, `${to ? 'leaving the car' : 'a menu coming over play'} mid-hold cancels`)
  }
  {
    const r = rig()
    r.q.press('key'); r.setContext('foot'); r.wait(HOLD_MS + 1); r.q.release('key')
    check(r.views.length === 0 && r.calls.length === 0, 'the context changing before the hold fires opens nothing')
  }
  {
    const r = rig(); r.setContext(null)
    check(r.q.press('key') === false && r.calls.length === 0, 'with a menu up the press is not taken')
  }
  {
    const r = rig()
    r.q.press('key'); r.q.release('pad')
    check(r.calls.length === 0, 'another device cannot release this press')
  }
  // ── Pad: tap, double tap, hold ──
  {
    const r = rig()
    r.q.press('pad'); r.q.release('pad')
    check(r.calls.length === 0, 'pad tap waits for a possible second tap')
    r.wait(DOUBLE_MS + 1)
    check(r.calls.join() === 'power', `one pad tap toggles power (${r.calls})`)
  }
  {
    const r = rig()
    r.q.press('pad'); r.q.release('pad'); r.wait(100); r.q.press('pad'); r.q.release('pad'); r.wait(1000)
    check(r.calls.join() === 'tune:twinpeaks', `pad double tap steps one station and never toggles power (${r.calls})`)
  }
  {
    const r = rig()
    r.q.press('pad'); r.q.release('pad'); r.wait(100); hold(r, 'pad')
    check(r.view !== null && r.calls.length === 0, 'tap then hold opens the deck; the first tap is dropped')
  }
  {
    const r = rig()
    hold(r, 'pad'); r.q.step(1, true); r.q.step(1, true); r.q.step(1, true)
    check(r.view?.focus === 'power', 'the pad highlight reaches ⏻ RADIO past the last station')
    r.q.confirm(); r.q.release('pad')
    check(r.calls.join() === 'power', `confirm on ⏻ powers off, release adds nothing (${r.calls})`)
  }
  {
    const r = rig()
    hold(r, 'pad'); r.q.step(1, true); r.q.confirm()
    check(r.calls.join() === 'tune:twinpeaks', 'confirm tunes the highlighted station')
  }
  // ── Sound not started yet ──
  {
    const r = rig({ ready: false })
    r.q.press('key'); r.q.release('key'); await r.wake()
    check(r.calls.join() === 'power', 'a tap before sound has started wakes it, then toggles')
  }
}

// ── The pad's wiring: D-pad left is the radio's, rewind moved to RB, and driving goes on under the deck ──
{
  const said = []
  let open = false
  const target = new EventTarget()
  let pads = []
  const keys = []
  const gp = gamepad({
    target, getGamepads: () => pads, reducedMotion: () => false, isMounted: () => true, key: (c) => keys.push(c),
    radio: {
      down: () => said.push('down'), up: () => said.push('up'), cancel: () => said.push('cancel'), open: () => open,
      confirm: () => said.push('confirm'), step: (d) => said.push(`step:${d}`), source: (d) => said.push(`source:${d}`), swipe: (d) => said.push(`swipe:${d}`),
    },
  })
  const pad = ({ buttons = {}, axes = [0, 0, 0, 0], touches } = {}) => ({
    index: 0, connected: true, mapping: 'standard', axes, touches,
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: !!buttons[i], value: buttons[i] ? 1 : 0 })),
  })
  const poll = (spec) => { pads = [pad(spec)]; return gp.poll(0.016) }
  const connect = new Event('gamepadconnected'); connect.gamepad = pad()
  target.dispatchEvent(connect)
  poll()
  poll({ buttons: { 14: true } }); poll({ buttons: { 14: true } }); poll()
  check(said.join() === 'down,up' && !keys.includes('KeyT'), `D-pad left goes down and up to the radio, not to rewind (${said}; keys ${keys})`)
  poll({ buttons: { 5: true } })
  check(keys.includes('KeyT') && gp.held('KeyT') && !keys.includes('KeyC'), `RB presses and holds rewind (${keys})`)
  poll()

  said.length = 0; keys.length = 0; open = true
  poll({ buttons: { 14: true } })
  poll({ buttons: { 14: true, 0: true, 7: true }, axes: [0.9, 0, 0, 0] })
  check(said.includes('confirm') && gp.driveAxes.handbrake === 0, `deck up: A confirms and does not pull the handbrake (${said})`)
  check(gp.driveAxes.go > 0.9 && gp.driveAxes.turn > 0, `deck up: throttle and steering still drive (go ${gp.driveAxes.go}, turn ${gp.driveAxes.turn.toFixed(2)})`)
  poll({ buttons: { 14: true } })
  said.length = 0
  poll({ buttons: { 14: true, 2: true } })
  check(said.join() === 'confirm' && !keys.includes('KeyQ'), `deck up: X confirms too (${said}; keys ${keys})`)
  said.length = 0
  const look = poll({ buttons: { 14: true }, axes: [0, 0, 1, 0] })
  poll({ buttons: { 14: true }, axes: [0, 0, 1, 0] })
  check(said.join() === 'step:1' && look[0] === 0, `deck up: a right-stick flick steps once and does not turn the camera (${said})`)
  poll({ buttons: { 14: true } }); said.length = 0
  poll({ buttons: { 14: true }, axes: [0, 0, 0, 1] })
  check(said.join() === 'source:1', `deck up: right stick down picks the next source (${said})`)
  open = false; poll()

  said.length = 0
  const touch = (y) => [{ touchId: 1, position: [0, y] }]
  poll({ touches: touch(0.7) }); poll({ touches: touch(-0.4) }); poll({ touches: [] })
  poll({ touches: touch(-0.6) }); poll({ touches: touch(0.6) }); poll({ touches: [] })
  poll({ touches: touch(0) }); poll({ touches: touch(0.1) }); poll({ touches: [] })
  check(said.join() === 'swipe:1,swipe:-1', `touchpad swipe up is next, down is previous, a tap is neither (${said})`)

  said.length = 0
  poll({ buttons: { 14: true } })
  const gone = new Event('gamepaddisconnected'); gone.gamepad = pads[0]; pads = []
  target.dispatchEvent(gone)
  check(said.join() === 'down,cancel', `a pad unplugged mid-hold cancels (${said})`)
  gp.dispose()
}

if (failures.length) { console.error(`\nquick-radio: ${failures.length} failed`); process.exit(1) }
console.log('\nquick-radio: all passed')
