// The radio picker of page/radio-ui.ts under real events in headless Chrome (#384, #387), with no GPU, no sound and a
// stand-in radio that notifies as the real one does (on every track, position and volume change):
//   - a playlist link typed into the picker stays, with the focus and caret, across notifies, and goes once played;
//   - Spotify's and Apple's link fields keep their own drafts;
//   - a preview's iframe is gone when the picker is put away, by Escape (cancel) or by its close key;
//   - on a landscape phone with the keyboard up, the field being typed in stays in what the keyboard leaves.
// No request leaves the local server (the preview iframe's outside address is refused).
//
//   node test/radio-ui.mjs [--shots dir]
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { arg, serve } from './kit.mjs'

const shots = arg('shots', '')
if (shots) mkdirSync(shots, { recursive: true })
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HARNESS = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style>html, body { margin: 0; height: 100%; background: #20262e; }</style></head>
<body>
<script type="module">
  import { createRadioPicker } from '/page/radio-ui.ts'
  import { STATIONS } from '/page/sound/radio.ts'
  const snap = (id, name, status) => ({ id, name, accent: '#888', status, configured: true, playlists: [], activePlaylistId: null, track: null, playing: false })
  let state = {
    station: STATIONS[1], lastStation: null, stations: STATIONS, index: 1, driving: true, active: true, playing: true,
    provider: 'fm', playlist: null, track: null, positionSec: 0, volume: 0.6, ducking: 0, whooshes: 0, lastWhoosh: null,
    providers: { youtube: snap('youtube', 'YouTube Music', 'ready'), spotify: snap('spotify', 'Spotify', 'idle'), apple: snap('apple', 'Apple Music', 'idle') },
    enabled: { youtube: true, spotify: true, apple: true },
  }
  const subs = new Set()
  const log = window.__log = { selected: [] }
  const radio = {
    get state() { return state },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn) },
    onOpenPicker() {},
    // As the real YouTube provider does: saving notifies at once, before the playlist is played.
    getProvider() { return { addSavedPlaylist: (url, name) => { window.__notify(); return { id: 'yt-saved', provider: 'youtube', name: name || 'Saved', subtitle: '', uri: url, accent: '#f03', curated: false } } } },
    // Played, a playlist may notify later or not at all (the real radio returns early with its sound off).
    selectPlaylist(item) { log.selected.push(item.uri); return Promise.resolve(true) },
    tune() {}, togglePlay: async () => {}, nextTrack: async () => true, prevTrack: async () => true, setVolume() {},
  }
  // What the real radio does on every tick of a playing track: a new state, and every subscriber told.
  window.__notify = (patch = {}) => { state = { ...state, positionSec: state.positionSec + 1, ...patch }; for (const fn of subs) fn(state) }
  window.__connect = (id) => { state = { ...state, providers: { ...state.providers, [id]: { ...state.providers[id], status: 'connected' } } }; window.__notify() }
  const input = { push: () => () => {} }
  window.__picker = createRadioPicker({ radio, input })
  window.__ready = true
</script></body></html>`

const server = await serve()
const browser = await chromium.launch({ headless: true })
const errors = []
const open = async (options) => {
  const ctx = await browser.newContext(options)
  await ctx.route('**/*', (route) => (route.request().url().startsWith(server.url) ? route.continue() : route.abort()))
  await ctx.route('**/__radio-harness__*', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  const p = await ctx.newPage()
  p.on('pageerror', (e) => errors.push(String(e)))
  await p.goto(`${server.url}/__radio-harness__`)
  await p.waitForFunction(() => window.__ready === true)
  return p
}
const field = (p, id) => p.evaluate((i) => {
  const el = document.getElementById(i)
  return el ? { value: el.value, focused: document.activeElement === el, caret: [el.selectionStart, el.selectionEnd] } : null
}, id)
const iframes = (p) => p.evaluate(() => document.querySelectorAll('#radio-picker iframe').length)

try {
  const p = await open({ viewport: { width: 1280, height: 720 } })

  // ── A YouTube link typed into Your Playlists stays across notifies, with the focus and the caret (#384) ──
  await p.evaluate(() => window.__picker.open('youtube'))
  await p.click('#radio-picker .rp-tab[data-tab="yours"]')
  const link = 'https://music.youtube.com/playlist?list=PLsynthetic0000000000000001'
  await p.click('#rp-yt-playlist')
  await p.keyboard.type(link)
  await p.keyboard.press('ArrowLeft'); await p.keyboard.press('ArrowLeft'); await p.keyboard.press('ArrowLeft')
  for (let i = 0; i < 3; i++) await p.evaluate(() => window.__notify())
  let f = await field(p, 'rp-yt-playlist')
  check(f?.value === link, `a typed YouTube link stays across three notifies ("${f?.value}")`)
  check(!!f?.focused && f.caret[0] === link.length - 3 && f.caret[1] === link.length - 3, `and keeps the focus and the caret (${f?.focused}, ${f?.caret})`)
  await p.keyboard.type('X')
  f = await field(p, 'rp-yt-playlist')
  check(f?.value === `${link.slice(0, -3)}X${link.slice(-3)}`, `typing after a notify goes where the caret was ("${f?.value.slice(-6)}")`)
  await p.click('#rp-yt-name')
  await p.keyboard.type('Late drive')
  await p.evaluate(() => window.__notify())
  f = await field(p, 'rp-yt-name')
  check(f?.value === 'Late drive', `the playlist name stays too ("${f?.value}")`)
  // Played, the fields empty and a notify does not bring the sent link back.
  await p.click('#rp-yt-playlist')
  await p.keyboard.press('ControlOrMeta+A'); await p.keyboard.type(link)
  await p.keyboard.press('Enter')
  const atOnce = [await field(p, 'rp-yt-playlist'), await field(p, 'rp-yt-name')]
  check(atOnce[0]?.value === '' && atOnce[1]?.value === '', `played, the fields are empty at once, before any later notify ("${atOnce[0]?.value}", "${atOnce[1]?.value}")`)
  await p.evaluate(() => window.__notify())
  const after = [await field(p, 'rp-yt-playlist'), await field(p, 'rp-yt-name')]
  const sent = await p.evaluate(() => window.__log.selected.length)
  check(sent === 1 && after[0]?.value === '' && after[1]?.value === '', `played, the link and name are gone and stay gone (sent ${sent}, "${after[0]?.value}", "${after[1]?.value}")`)

  // ── Spotify's and Apple's link fields keep their own drafts ──
  await p.evaluate(() => { window.__connect('spotify'); window.__connect('apple') })
  await p.click('#radio-picker .rp-prov[data-provider="spotify"]')
  await p.click('#radio-picker .rp-tab[data-tab="yours"]')
  await p.click('#rp-custom-playlist')
  await p.keyboard.type('spotify:playlist:synthetic')
  await p.evaluate(() => window.__notify())
  const spot = await field(p, 'rp-custom-playlist')
  await p.click('#radio-picker .rp-prov[data-provider="apple"]')
  await p.click('#radio-picker .rp-tab[data-tab="yours"]')
  const apple = await field(p, 'rp-custom-playlist')
  await p.click('#radio-picker .rp-prov[data-provider="spotify"]')
  await p.click('#radio-picker .rp-tab[data-tab="yours"]')
  const back = await field(p, 'rp-custom-playlist')
  check(spot?.value === 'spotify:playlist:synthetic' && apple?.value === '' && back?.value === 'spotify:playlist:synthetic', `Spotify's link stays across a notify ("${spot?.value}"), Apple's field is its own ("${apple?.value}"), and Spotify's is there on coming back ("${back?.value}")`)
  // Played, Spotify's link goes too, and a notify or a trip to another tab does not bring it back.
  await p.fill('#rp-custom-playlist', 'spotify:playlist:37i9dQZF1DXsynthetic01')
  await p.press('#rp-custom-playlist', 'Enter')
  const spotNow = await field(p, 'rp-custom-playlist')
  await p.evaluate(() => window.__notify())
  await p.click('#radio-picker .rp-prov[data-provider="apple"]')
  await p.click('#radio-picker .rp-prov[data-provider="spotify"]')
  await p.click('#radio-picker .rp-tab[data-tab="yours"]')
  const spotLater = await field(p, 'rp-custom-playlist')
  const spotSent = await p.evaluate(() => window.__log.selected.at(-1))
  check(/spotify:playlist:/.test(spotSent ?? '') && spotNow?.value === '' && spotLater?.value === '', `played, Spotify's link is gone at once and stays gone (sent ${spotSent}, "${spotNow?.value}", "${spotLater?.value}")`)
  await p.evaluate(() => window.__picker.close())
  await p.close()

  // ── A preview stops when the picker goes: its iframe is unmounted by Escape and by the close key (#384) ──
  const q = await open({ viewport: { width: 1280, height: 720 } })
  const preview = async () => {
    await q.evaluate(() => window.__picker.open('spotify'))
    await q.click('#radio-picker .rp-tab[data-tab="curated"]')
    await q.click('#radio-picker .rp-preview-btn >> nth=0')
    return iframes(q)
  }
  let shown = await preview()
  await q.keyboard.press('Escape')
  await q.waitForTimeout(50)
  const byEscape = await q.evaluate(() => ({ open: document.getElementById('radio-picker').open, frames: document.querySelectorAll('iframe').length }))
  check(shown === 1 && !byEscape.open && byEscape.frames === 0, `a preview playing (${shown} iframe) is unmounted when Escape puts the picker away (open ${byEscape.open}, ${byEscape.frames} iframes left)`)
  await q.evaluate(() => window.__picker.open('spotify'))
  const reopened = await iframes(q)
  check(reopened === 0, `opened again, the preview does not come back by itself (${reopened} iframes)`)
  await q.evaluate(() => window.__picker.close())
  shown = await preview()
  await q.click('#radio-picker .rp-close')
  const byKey = await q.evaluate(() => document.querySelectorAll('iframe').length)
  check(shown === 1 && byKey === 0, `put away by its close key, too (${byKey} iframes left)`)
  shown = await preview()
  await q.evaluate(() => document.getElementById('radio-picker').close())
  await q.waitForTimeout(50)
  const byDom = await q.evaluate(() => document.querySelectorAll('iframe').length)
  check(shown === 1 && byDom === 0, `and closed by anything else (${byDom} iframes left)`)
  await q.close()

  // ── A landscape phone with the keyboard up: the field stays in what the keyboard leaves (#387) ──
  const phone = await open({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true })
  await phone.evaluate(() => window.__picker.open('youtube'))
  await phone.click('#radio-picker .rp-tab[data-tab="yours"]')
  await phone.click('#rp-yt-playlist')
  await phone.keyboard.type('https://music.youtube.com/playlist?list=PLsynthetic0000000000000002')
  // The keyboard takes the lower half: the visual viewport shrinks and says so, the layout viewport does not.
  const seen = 180
  const fit = await phone.evaluate(async (h) => {
    Object.defineProperty(visualViewport, 'height', { value: h, configurable: true })
    visualViewport.dispatchEvent(new Event('resize'))
    window.__notify()
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    const d = document.getElementById('radio-picker').getBoundingClientRect()
    const i = document.getElementById('rp-yt-playlist').getBoundingClientRect()
    return { top: Math.round(d.top), bottom: Math.round(d.bottom), inTop: Math.round(i.top), inBottom: Math.round(i.bottom), focused: document.activeElement?.id, head: Math.round(document.querySelector('#radio-picker .rp-head').getBoundingClientRect().top - d.top) }
  }, seen)
  if (shots) await phone.screenshot({ path: join(shots, 'radio-landscape-keyboard.png') })
  check(fit.top >= 0 && fit.bottom <= seen && fit.head >= 0, `with ${seen} px left above the keyboard, the picker sits in it (${fit.top}–${fit.bottom} px, its head ${fit.head} px from its top)`)
  check(fit.focused === 'rp-yt-playlist' && fit.inTop >= 0 && fit.inBottom <= seen, `and the field being typed in is in view and keeps the focus (${fit.inTop}–${fit.inBottom} px, ${fit.focused})`)
  await phone.close()

  check(errors.length === 0, `no page errors (${errors.join('; ')})`)
} finally {
  await browser.close()
  server.stop()
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('radio-ui: ok')
