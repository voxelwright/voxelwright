import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { matchRoutes, Miniflare, parseRoutes } from 'miniflare'
import { AUDIO_WORKER_ROUTES, DEV_WORLD_ORIGIN, EDGE_ROUTES, WORLD_ORIGIN } from './public-routes.mjs'
import studioWorker from './studio-worker.mjs'
import world from './world-worker.mjs'
import { finishHtml } from './finish-page.mjs'
import { studioStyle } from './finish-style.mjs'
import { capFamily, hardwareWorkspace, renderSwatches, scopePaths, studioShortcut } from './finish-controls.mjs'
import * as hardwareTheme from '../engine/kit/src/core/hardware-theme.js'
import { latLon, place } from '../engine/page/bay.ts'
import { parseMap } from '../engine/page/nav-data.ts'
import { parseSave, SAVE_KEY } from '../engine/page/save.ts'
import { checkBuild, hubStyle, isStudioTag, landingHtml, mountHubControls, mountHubMap, studioCsp, studioHeaders, studioMapLocation, tagOf, writeSite } from './studio.mjs'

const { applyHardwareBuild, HARDWARE_OPTIONS, HARDWARE_PRESETS, loadHardwareBuild } = hardwareTheme

const sha = (c) => c.repeat(40).slice(0, 40)
const raw = (commit, branch, builtAt, extra = {}) => ({ commit, branch, subject: `work on ${branch}`, date: '2026-12-05T08:00:00Z', carName: 'Richter K3', car: 'car/suv.json', builtAt, ...extra })

test('a tag names a full commit by its first 12 hex', () => {
  assert.equal(tagOf(sha('a1')), 'studio-a1a1a1a1a1a1')
  assert.throws(() => tagOf('a1a1a1'), /not a full commit/)
  assert.throws(() => tagOf(`${sha('a1').slice(0, 39)}G`), /not a full commit/)
  assert.ok(isStudioTag('studio-0123456789ab'))
  for (const t of ['studio-0123', 'v2026.12.05.1', 'sf-data-0123456789ab', 'studio-0123456789AB']) assert.equal(isStudioTag(t), false, t)
})

test('the studio policy permits its packaged assets and revalidates the latest showroom', () => {
  const csp = studioCsp()
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'(;|$)/)
  // The workbench fetches its detail atlas as a data: URL; 'self' alone left the podium on "Failed to fetch".
  assert.match(csp, /connect-src 'self' data: blob:(;|$)/)
  assert.doesNotMatch(csp, /connect-src[^;]*(https?:|\*)/)
  assert.match(csp, /worker-src 'self' blob:/)
  assert.doesNotMatch(csp, /unsafe-eval'[^;]*unsafe-inline|script-src[^;]*unsafe-inline/)
  const headers = studioHeaders()
  assert.match(headers, /^\/studio\/\*\n(  .+\n)*  Content-Security-Policy: /m)
  assert.match(headers, /^\/studio\/podium\/\*\n  Cache-Control: no-cache$/m)
})

test('VWS-01 has a playable hero, three recessed tool bays and five canonical destinations', () => {
  const html = landingHtml('./kit/test.css')
  assert.match(html, /<h1>Studio<\/h1>/)
  assert.match(html, /src="\.\/hub\/wordmark\.png" alt="voxels\.world"/)
  assert.match(html, /Open world sandbox in San Francisco with cars, guns, and fully destructible environment/)
  assert.match(html, /data-map[\s\S]+data-map-lite[\s\S]+data-map-gpu[\s\S]+data-beacon[\s\S]+data-coordinates/)
  assert.equal((html.match(/<article /g) || []).length, 3)
  assert.equal((html.match(/class="vws-window"/g) || []).length, 3)
  const links = [...html.matchAll(/data-shortcut="(.)" href="([^"]+)"[^>]*>\s*<kbd aria-hidden="true">(.)<\/kbd>/g)]
  assert.deepEqual(links.map(([, key, href, legend]) => [key, href, legend]), [
    ['p', '/', 'P'], ['1', '/studio/podium', '1'], ['2', '/studio/audio', '2'], ['3', '/studio/finish', '3'], ['4', '/studio/ui-kit', '4'],
  ])
  const bays = [
    ['Car Podium', 'Open the podium', 'Open podium'],
    ['Audio Studio', 'Open the audio studio', 'Open audio'],
    ['Finish &amp; Fittings', 'Customize hardware', 'UI Kit'],
  ]
  for (const [i, contents] of bays.entries()) {
    const article = html.split('<article ')[i + 1].split('</article>')[0]
    for (const word of contents) assert.ok(article.includes(word), word)
  }
  assert.match(html, /class="vws-cavity">(?:(?!<\/div>)[\s\S])*href="\/studio\/finish"(?:(?!<\/div>)[\s\S])*href="\/studio\/ui-kit"/)
  assert.equal((html.match(/data-vx-kind="main"/g) || []).length, 1)
  assert.match(html, /data-vx-kind="main">[\s\S]*?<span>Start<\/span>/)
  assert.match(html, /data-gpu aria-pressed="false" disabled>[\s\S]*?WebGPU<\/button>/)
  assert.match(html, /data-audio aria-pressed="false" disabled>[\s\S]*?Audio<\/button>/)
  assert.match(html, /type="range"[^>]*data-light[^>]*aria-label="Light brightness"/)
  assert.match(html, /alt="Red Richter K3 under studio lights"/)
  assert.match(html, /class="audio-wave"/)
  assert.match(html, /Signal Desk/)
  assert.equal([...html.matchAll(/data-sample=/g)].length, 4)
  assert.match(html, /Walnut[\s\S]+Atomic Purple[\s\S]+Ceramic[\s\S]+Carbon/)
  assert.match(html, /class="vws-bezel"><span>VWS-01<\/span>/)
  assert.doesNotMatch(html, /<footer|A part of|EARLY BUILD|PLAYABLE|OPEN WORLD ·|CP-01|AW-02|FF-03|VW-00|\d+ CUES|HARDWARE KIT/)
})

test('hardware shortcuts follow each rendered destination and respect native controls', () => {
  const html = landingHtml('./kit/test.css')
  const bays = new Map([...html.matchAll(/data-shortcut="(.)" href="([^"]+)"/g)].map(([, key, href]) => [key, href]))
  const calls = []
  const handlers = { bays, navigate: href => calls.push(href), turn: step => calls.push(step), scan: () => calls.push('scan') }
  const press = (key, overrides = {}) => studioShortcut({ key, target: {}, preventDefault() {}, ...overrides }, handlers)
  for (const key of ['p', '1', '2', '3', '4']) press(key)
  press('2', { ctrlKey: true })
  press('1', { target: { isContentEditable: true } })
  press('3', { target: { closest: () => true } })
  press('4', { repeat: true })
  press('p', { isComposing: true })
  assert.deepEqual(calls, ['/', '/studio/podium', '/studio/audio', '/studio/finish', '/studio/ui-kit'])
  bays.clear()
  for (const key of ['ArrowLeft', 'ArrowRight', ' ']) press(key)
  press(' ', { target: { closest: selector => selector === 'button, a' } })
  assert.deepEqual(calls.slice(5), [-1, 1, 'scan'])
})

class HubElement extends EventTarget {
  attributes = new Map()
  dataset = {}
  style = { setProperty() {} }
  setAttribute(name, value) { this.attributes.set(name, value) }
  getAttribute(name) { return this.attributes.get(name) ?? null }
  hasAttribute(name) { return this.attributes.has(name) }
  removeAttribute(name) { this.attributes.delete(name) }
  toggleAttribute(name, on) { if (on) this.setAttribute(name, ''); else this.removeAttribute(name) }
  dispatch(type, props) { return this.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), props)) }
}

function hubFixture(selectors) {
  const elements = new Map(selectors.map(selector => [selector, new HubElement()]))
  const doc = new HubElement(), win = new HubElement(), stored = new Map()
  doc.querySelector = selector => elements.get(selector)
  doc.documentElement = new HubElement()
  doc.body = new HubElement()
  win.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) }
  return { doc, win, stored, find: doc.querySelector }
}

test('the Hub applies all seven stored finishes and keeps the Light dial in sync across tabs', () => {
  const { doc, win, find } = hubFixture(['[data-gpu]', '[data-audio]', '[data-light]'])
  doc.body.setAttribute('data-vx-surface', 'hardware')
  doc.body.closest = () => null
  doc.querySelectorAll = () => [{ dataset: { shortcut: 'p' }, href: '/', addEventListener() {} }]
  win.navigator = {}
  const hardware = {
    ...hardwareTheme, loadHardwareBuild: () => loadHardwareBuild(win.localStorage),
    saveHardwareBuild: build => hardwareTheme.saveHardwareBuild(build, win.localStorage),
    bindHardwareRange: () => ({ sync() {} }),
  }
  mountHubControls(doc, win, { hardware, kit: { release() {} }, shortcut: studioShortcut, onRenderer() {} })
  const light = find('[data-light]')
  for (const { build } of Object.values(HARDWARE_PRESETS)) {
    hardware.saveHardwareBuild(build)
    win.dispatch('storage', { key: hardware.HARDWARE_BUILD_KEY })
    assert.equal(doc.body.getAttribute('data-vx-enclosure'), build.enclosure)
    assert.equal(light.getAttribute('aria-valuetext'), `${Math.round(build.lightingBrightness * 100)}%`)
  }
  light.valueAsNumber = 31
  light.dispatch('input')
  assert.equal(hardware.loadHardwareBuild().lightingBrightness, .31)
  assert.equal(light.getAttribute('aria-valuetext'), '31%')
  assert.equal(find('[data-gpu]').disabled, true)
  assert.equal(find('[data-gpu]').getAttribute('aria-pressed'), 'false')
})

test('WebGPU and Audio buttons control the renderer and sound, including Lite startup and adapter failure', async () => {
  const { doc, win, stored, find } = hubFixture(['[data-gpu]', '[data-audio]', '[data-light]'])
  doc.querySelectorAll = () => [{ dataset: { shortcut: 'p' }, href: '/', addEventListener() {} }]
  win.navigator = { gpu: {} }
  win.AudioContext = class {}
  stored.set('vw.studioLite', '1')
  const hardware = { ...hardwareTheme, bindHardwareRange: () => ({ sync() {} }) }
  let on = false, opens = 0
  const kit = { sound(enable) { if (enable !== undefined) on = enable; return on }, cue() {},
    adopt: () => ({}), release() {}, async use() {} }
  const active = [], native = {}
  const gpu = find('[data-gpu]'), audio = find('[data-audio]')
  function mount(renderer) { return mountHubControls(doc, win, { hardware, kit, renderer, shortcut: studioShortcut, onRenderer: r => active.push(r) }) }
  await mount(async () => { opens++; return native })
  assert.equal(opens, 0)
  assert.equal(gpu.disabled, false)
  gpu.dispatch('click')
  await Promise.resolve(); await Promise.resolve()
  assert.deepEqual(active, [native])
  assert.equal(gpu.getAttribute('aria-pressed'), 'true')
  assert.equal(doc.documentElement.hasAttribute('data-vx-plain'), false)
  gpu.dispatch('click')
  assert.deepEqual(active, [native, null])
  assert.equal(doc.documentElement.hasAttribute('data-vx-plain'), true)
  assert.equal(gpu.getAttribute('aria-pressed'), 'false')
  assert.equal(stored.get('vw.studioLite'), '1')
  gpu.dispatch('click')
  assert.equal(opens, 1)
  assert.equal(gpu.getAttribute('aria-pressed'), 'true')
  doc.dispatch('vx-plain')
  assert.equal(gpu.disabled, true)
  assert.equal(gpu.getAttribute('aria-pressed'), 'false')
  assert.equal(audio.getAttribute('aria-pressed'), 'true')
  audio.dispatch('click')
  assert.equal(audio.getAttribute('aria-pressed'), 'false')
  assert.equal(stored.get('vw.studioMuted'), '1')
  audio.dispatch('click')
  assert.equal(on, true)
  assert.equal(audio.getAttribute('aria-pressed'), 'true')
  await mount(async () => null)
  assert.equal(gpu.disabled, true)
  assert.equal(gpu.getAttribute('aria-pressed'), 'false')
})

function mapFixture() {
  const hood = JSON.stringify([{ kind: 'hood', name: 'Russian Hill', ...place(37.801, -122.419) }])
  const bytes = Buffer.alloc(88 + Math.ceil(Buffer.byteLength(hood) / 4) * 4)
  const values = [0x3150414d, 1, 412000, 600000, 170000, 180000, 2, 2, 2, 1]
  values.forEach((value, i) => bytes.writeUInt32LE(value, i * 4))
  bytes.writeUInt32LE(Buffer.byteLength(hood), 60)
  bytes.set([1, 0, 0, 0, 1, 0, 0, 0], 64)
  const endpointsAndEdge = [32768, 24576, 40960, 28672, 0, 1, 65535]
  endpointsAndEdge.forEach((value, i) => bytes.writeUInt16LE(value, 72 + i * 2))
  bytes.write(hood, 88)
  return new Uint8Array(bytes).buffer
}

const sfPose = { ...place(37.801, -122.419), y: 100, yaw: 0, realm: 'sf', release: null }
const savedPlace = value => JSON.stringify({ v: 1, records: { place: { at: 1, value } } })
const locationOf = (map, raw) => studioMapLocation(map, raw, { parseSave, latLon, place })

test('the map selects a validated same-realm save in bounds and falls back to North Beach', () => {
  const map = parseMap(mapFixture())
  const fallback = locationOf(map, null)
  assert.equal(fallback.label, '37.800° N · 122.410° W · North Beach')
  assert.deepEqual(locationOf(map, savedPlace(sfPose)), { x: sfPose.x / 10, z: sfPose.z / 10, label: '37.801° N · 122.419° W · Russian Hill' })
  for (const bad of ['{}', 'broken', savedPlace({ ...sfPose, realm: 'town' }), savedPlace({ ...sfPose, x: 0 }),
    JSON.stringify({ v: 1, records: { place: { at: 1, gone: true, value: sfPose } } })]) {
    assert.deepEqual(locationOf(map, bad), fallback)
  }
})

test('the hero draws the real map format in Lite, supports pan and zoom, and updates the beacon when the save changes', async () => {
  const { doc, win, stored, find } = hubFixture(['[data-map]', '[data-beacon]', '[data-coordinates]', '[data-map-status]', '[data-map-lite]', '[data-map-gpu]'])
  const viewport = find('[data-map]'), paints = []
  viewport.clientWidth = 360; viewport.clientHeight = 150
  win.ResizeObserver = class { observe() {} }
  let next
  win.requestAnimationFrame = fn => { next = fn; return 1 }
  win.fetch = async url => {
    assert.equal(url, '/bay/map.bin?featured=1&police=1')
    return new Response(mapFixture())
  }
  const mount = () => mountHubMap(doc, win, { mapUrl: '/bay/map.bin?featured=1&police=1', parseMap, saveKey: SAVE_KEY, locationOf,
    paintLite: (_, map) => {
      assert.equal(map.nEdges, 1)
      return (_canvas, w, h, cam) => paints.push({ w, h, ...cam })
    },
  })
  await mount().ready
  next()
  assert.equal(viewport.tabIndex, 0)
  assert.equal(find('[data-beacon]').hidden, false)
  assert.equal(find('[data-map-gpu]').hidden, true)
  assert.match(find('[data-coordinates]').textContent, /North Beach/)
  assert.equal(viewport.dispatch('keydown', { key: 'ArrowRight' }), false)
  next()
  assert.ok(paints[1].cx > paints[0].cx)
  viewport.dispatch('keydown', { key: '+' })
  next()
  assert.ok(paints[2].span < paints[1].span)
  viewport.dispatch('keydown', { key: 'Home' })
  next()
  assert.deepEqual(paints[3], paints[0])
  stored.set(SAVE_KEY, savedPlace(sfPose))
  win.dispatch('storage', { key: SAVE_KEY })
  next()
  assert.equal(paints[4].playerX, sfPose.x / 10)
  assert.match(find('[data-coordinates]').textContent, /Russian Hill/)
  win.fetch = async () => new Response('missing', { status: 404 })
  await mount().ready
  assert.equal(find('[data-map-status]').textContent, 'San Francisco map unavailable.')
})

test('FF-03 exposes all seven presets, nine build controls and SD-01 fittings', () => {
  const html = finishHtml('../kit/test.css')
  assert.match(html, /FF-03/)
  assert.match(html, /SIGNAL DESK · SD-01/)
  assert.match(html, /FIELD SCOPE \/ 01/)
  const presets = [...html.matchAll(/data-preset="([^"]+)" aria-pressed="false">([^<]+)/g)]
  assert.deepEqual(presets.map(m => m[2]), ['Obsidian', 'Prism Poly', 'Atomic Purple', 'Atomic Jade', 'Bay Mist', 'Ceramic', 'Carbon'])
  assert.deepEqual(presets.map(m => m[1]).sort(), Object.keys(HARDWARE_PRESETS).sort())
  const choices = field => [...html.matchAll(new RegExp(`data-field="${field}" value="([^"]+)"`, 'g'))].map(m => m[1])
  assert.deepEqual(choices('enclosure').sort(), [...HARDWARE_OPTIONS.enclosure].sort())
  assert.doesNotMatch(html, /Reserved enclosure socket|class="empty socket"/)
  assert.equal(choices('keycapMaterial').length, 4)
  assert.deepEqual(choices('lightingMode'), HARDWARE_OPTIONS.lightingMode)
  assert.equal(new Set(choices('lightingColor')).size, 7)
  assert.deepEqual(choices('deskMat').sort(), [...HARDWARE_OPTIONS.deskMat].sort())
  for (const material of HARDWARE_OPTIONS.keycapMaterial) assert.ok(choices('keycapMaterial').includes(capFamily(material)))
  const metal = html.match(/<label>HARDWARE FINISH<select id="hardware-finish">([\s\S]+?)<\/select><\/label>/)
  assert.ok(metal)
  assert.deepEqual([...metal[1].matchAll(/<option value="([^"]+)"/g)].map(m => m[1]), HARDWARE_OPTIONS.hardwareFinish)
  const sound = html.match(/<label>SWITCH SOUND<select id="switch-sound">([\s\S]+?)<\/select><\/label>/)
  assert.ok(sound)
  const sounds = [...sound[1].matchAll(/<option value="[^"]+">([^<]+)/g)].map(m => m[1])
  assert.deepEqual(sounds, ['Tactile Brown', 'Linear Red', 'Clicky Blue', 'Silent Thock'])
  assert.equal([...html.matchAll(/data-light\b/g)].length, 2)
  assert.equal([...html.matchAll(/data-lamp="/g)].length, 4)
  assert.match(html, /id="contour" type="range"/)
  assert.match(html, /id="match" type="checkbox" role="switch"/)
  assert.match(html, /Audition switch sound/)
  assert.match(html, /Apply to workspace/)
})

for (const [id, { build }] of Object.entries(HARDWARE_PRESETS)) {
  test(`FF-03 ${id} presses its exact light orb and effective desk mat swatch`, () => {
    const attributes = new Map([['data-vx-surface', 'hardware']])
    const root = {
      getAttribute: name => attributes.get(name),
      setAttribute: (name, value) => attributes.set(name, value),
      closest: () => null,
      style: { setProperty() {} },
    }
    applyHardwareBuild(root, build)
    const markup = finishHtml('../kit/test.css')
    const fields = [...markup.matchAll(/data-field="(lightingColor|deskMat)" value="([^"]+)"/g)].map(([, field, value]) => ({
      dataset: { field }, value,
      setAttribute(name, value) { if (name === 'aria-pressed') this.pressed = value === 'true' },
    }))
    renderSwatches(fields, build, root.getAttribute('data-vx-mat'))
    for (const [field, expected] of Object.entries({ lightingColor: build.lightingColor, deskMat: id === 'atomic-jade' ? 'forest-weave' : build.deskMat })) {
      assert.deepEqual(fields.filter(button => button.dataset.field === field && button.pressed).map(button => button.value), [expected])
    }
  })
}

test('the Hub has three desktop bays, a two-column portrait Bento and clearance for the bezel', () => {
  assert.match(hubStyle, /\.vws-bays \{[^}]*repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(hubStyle, /\.vws-cavity \{[^}]*grid-auto-columns: minmax\(0, 1fr\); grid-auto-flow: column/)
  assert.match(hubStyle, /\.vws-key \{[^}]*min-block-size: 44px/)
  assert.match(hubStyle, /\.vws-key kbd \{ display: none/)
  assert.match(hubStyle, /@media \(hover: hover\) and \(pointer: fine\) and \(min-width: 601px\) \{ \.vws-key kbd \{ display: block/)
  const landscape = hubStyle.split('@media (max-width: 900px) and (orientation: landscape)')[1].split('@media (max-width: 600px)')[0]
  assert.match(landscape, /\.vws-coordinates\[data-left\] \{ inset: 5px 5px auto auto !important/)
  const portrait = hubStyle.split('@media (max-width: 600px)')[1]
  assert.match(portrait, /\.vws-bays \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(portrait, /\.vws-finish \{ grid-column: 1 \/ -1/)
  assert.match(portrait, /\.vws-bezel \{ padding-bottom: 18px/)
  assert.match(portrait, /\.vws-hero-controls \{ position: static; grid-template-columns: minmax\(0, 1fr\)/)
  assert.match(portrait, /data-vx-enclosure="glazed-ceramic"\] \.vws-world img \{[^}]*background: #242629/)
  assert.match(portrait, /\.vws-samples span \+ span \{ display: block/)
  assert.match(hubStyle, /\.vws-podium img \{[^}]*object-fit: contain/)
  assert.match(hubStyle, /\.vws-signal \{[^}]*grid-template-rows: auto minmax\(0, 1fr\) auto auto/)
  assert.match(hubStyle, /@media \(prefers-reduced-motion: reduce\) \{ \.vws-beacon::before \{ animation: none/)
})

test('Finish & Fittings keeps safe areas, keyboard hints and touch-sized selects', () => {
  for (const inset of ['top', 'right', 'bottom', 'left']) assert.ok(studioStyle.includes(`env(safe-area-inset-${inset}`))
  assert.match(studioStyle, /\.builder \{[^}]*minmax\(0, 62fr\) minmax\(0, 38fr\)/)
  assert.match(studioStyle, /\.sockets \{[^}]*repeat\(4, minmax\(0, 1fr\)\)/)
  assert.match(studioStyle, /\.presets \{[^}]*flex-wrap: wrap/)
  assert.match(studioStyle, /\.hints, \.open kbd.vx-craft-kbd \{ display: none;/)
  assert.match(studioStyle, /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.hints \{ display: block;/)
  const mobile = studioStyle.split('@media (max-width: 760px)')[1]
  assert.match(mobile, /\.stage \{ position: sticky; top: 0;/)
  assert.match(mobile, /@media \(max-height: 520px\)[^{]*\{\s*\.stage \{ position: static;/)
  assert.match(studioStyle, /\.apply-bar select \{[^}]*min-block-size: 44px/)
  assert.match(studioStyle, /\.lenses, \.mats \{[^}]*repeat\(auto-fit, minmax\(/)
})

test('preview and apply round-trip nine choices and preserve edits from another same-origin surface', () => {
  const data = new Map()
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) }
  const stage = hardwareWorkspace(storage)
  stage.edit(HARDWARE_PRESETS['atomic-purple'].build)
  stage.edit({ syncMatToEnclosure: false, deskMat: 'forest-weave', hardwareFinish: 'satin-brass', switchSound: 'silent-thock' })
  assert.equal(data.size, 0)
  assert.equal(stage.apply(), true)
  assert.equal(Object.keys(JSON.parse(data.get('vw.hwBuild'))).length, 9)
  const hub = hardwareWorkspace(storage)
  assert.deepEqual(hub.build, stage.build)
  stage.edit({ enclosure: 'forged-carbon' })
  hub.edit({ lightingBrightness: .37 })
  hub.apply()
  assert.equal(stage.refresh().lightingBrightness, .37)
  assert.equal(stage.build.enclosure, 'forged-carbon')
  assert.equal(stage.apply(), true)
  assert.deepEqual(loadHardwareBuild(storage), { ...HARDWARE_PRESETS['atomic-purple'].build, enclosure: 'forged-carbon',
    syncMatToEnclosure: false, deskMat: 'forest-weave', hardwareFinish: 'satin-brass', lightingBrightness: .37, switchSound: 'silent-thock' })
})

test('blocked storage leaves the live preview usable and cannot report a successful Apply', () => {
  const blocked = hardwareWorkspace({ getItem() { throw Error() }, setItem() { throw Error() } })
  blocked.edit({ lightingBrightness: .22 })
  assert.equal(blocked.apply(), false)
  assert.equal(blocked.build.lightingBrightness, .22)
})

test('the lamp, contour and scan each change the sampled field scope', () => {
  const initial = scopePaths(0, 46, 0)
  assert.equal(initial.length, 7)
  for (const args of [[1, 46, 0], [0, 60, 0], [0, 46, 1]]) {
    const changed = scopePaths(...args)
    assert.notDeepEqual(changed, initial)
    assert.ok(changed.every(path => path.startsWith('M0,') && !path.includes('NaN')))
  }
})

/** A build folder as engine/podium/build.mjs writes it, small. */
const fakeBuild = (dir, commit, extra = {}) => {
  mkdirSync(join(dir, 'kit'), { recursive: true })
  mkdirSync(join(dir, 'car'), { recursive: true })
  writeFileSync(join(dir, 'kit', 'voxelmorphism-12345678.css'), ':root{}')
  writeFileSync(join(dir, 'car', 'suv.json'), '{}')
  writeFileSync(join(dir, 'links.js'), 'const links = `<a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a>`')
  writeFileSync(join(dir, 'index.html'), `<script type="application/json" id="podium">${JSON.stringify({ commit })}</script>`)
  writeFileSync(join(dir, 'build.json'), JSON.stringify(raw(commit, 'main', '2026-12-05T00:00:00Z', extra)))
}

test('a build is served only when it is plain files and its page carries its own commit', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-test-'))
  try {
    const ok = join(root, 'ok')
    fakeBuild(ok, sha('a1'))
    assert.equal(checkBuild(ok, sha('a1')).commit, sha('a1'))
    assert.throws(() => checkBuild(ok, sha('b2')), /filed as/)
    const linked = join(root, 'linked')
    fakeBuild(linked, sha('a1'))
    symlinkSync('/etc/passwd', join(linked, 'car', 'x.hms'))
    assert.throws(() => checkBuild(linked, sha('a1')), /not a plain file/)
    const wrongPage = join(root, 'wrong')
    fakeBuild(wrongPage, sha('a1'))
    writeFileSync(join(wrongPage, 'index.html'), `<script type="application/json" id="podium">${JSON.stringify({ commit: sha('c3') })}</script>`)
    assert.throws(() => checkBuild(wrongPage, sha('a1')), /podium record/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('the assembled site serves the hub, latest showroom, hardware route and Audio Studio', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-test-'))
  let mf
  try {
    const one = join(root, 'one'), two = join(root, 'two'), old = join(root, 'old')
    fakeBuild(one, sha('a1'))
    fakeBuild(two, sha('b2'), { cars: [{ car: 'car/suv.json' }, { car: 'car/2/coupe.json' }] })
    fakeBuild(old, sha('c3'))
    const out = join(root, 'site')
    const studio = join(out, 'studio')
    const made = await writeSite(out, [
      { dir: one, commit: sha('a1'), time: 2 },
      { dir: two, commit: sha('b2'), time: 3 },
      { dir: old, commit: sha('c3'), time: 1 },
    ], { includeWaveforms: false })
    for (const name of ['icon-192.png', 'icon-512.png']) assert.ok(readFileSync(join(studio, 'icons', name)).length > 0)
    assert.equal(made.commit, sha('b2'))
    assert.equal(JSON.parse(readFileSync(join(studio, 'index.json'))).latest, sha('b2'))
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/studio\/b\/b2b2b2b2b2b2\/\* \/studio\/podium\/:splat 200$/m)
    assert.equal(JSON.parse(readFileSync(join(studio, 'podium', 'build.json'))).commit, sha('b2'))
    assert.throws(() => readFileSync(join(studio, 'b', 'a1a1a1a1a1a1', 'car', 'suv.json')), /ENOENT/)
    const html = readFileSync(join(studio, 'index.html'), 'utf8')
    assert.match(html, /href="\.\/kit\/voxelmorphism-12345678\.css"/)
    assert.match(html, /VWS-01/)
    assert.match(html, /src="\.\/richter-k3\.webp"/)
    const preview = readFileSync(join(studio, 'richter-k3.webp'))
    assert.equal(preview.toString('ascii', 8, 12), 'WEBP')
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/studio\/b\/:commit\/ \/studio\/podium\/ 302$/m)
    assert.match(readFileSync(join(out, '_headers'), 'utf8'), /Content-Security-Policy/)
    assert.throws(() => readFileSync(join(studio, 'landing.js')), /ENOENT/)

    const here = dirname(fileURLToPath(import.meta.url))
    const config = (await import('./cloudflare.config.ts')).default
    const { worker } = config({ mode: 'studio' })
    const { worker: staging } = config({ mode: 'studio-dev' })
    assert.deepEqual(EDGE_ROUTES.studio, ['voxels.world/studio*'])
    assert.deepEqual(EDGE_ROUTES['studio-dev'], ['dev.voxels.world/studio*'])
    assert.equal(worker.domains, undefined)
    assert.notEqual(worker.name, staging.name)
    assert.deepEqual(worker.assets.runWorkerFirst, ['/studio', ...AUDIO_WORKER_ROUTES])
    const mainModule = worker.entrypoint.slice(2)
    const modules = Object.fromEntries([mainModule, 'audio-worker.mjs', 'access.mjs', 'public-routes.mjs'].map((name) =>
      [name, { type: 'esm', contents: readFileSync(join(here, name), 'utf8') }],
    ))
    mf = new Miniflare({
      enableDevRegistry: false,
      cf: false,
      workers: [{ config: {
        name: worker.name,
        manifest: { mainModule, modules },
        compatibilityDate: worker.compatibilityDate,
        env: worker.env,
        assets: { ...worker.assets, directory: out, hasUserWorker: true },
      } }],
    })
    const routes = parseRoutes(new Map([
      [worker.name, EDGE_ROUTES.studio],
      [staging.name, EDGE_ROUTES['studio-dev']],
    ]))
    const get = (path, init, origin = WORLD_ORIGIN) => {
      const url = new URL(path, origin)
      if (matchRoutes(routes, url)) return mf.dispatchFetch(url.href, { redirect: 'manual', ...init })
      return world.fetch(new Request(url, init), { ASSETS: {
        fetch: () => url.pathname === '/' ? new Response('San Francisco') : new Response(null, { status: 404 }),
      } })
    }
    for (const origin of [WORLD_ORIGIN, DEV_WORLD_ORIGIN]) {
      assert.equal(await (await get('/', {}, origin)).text(), 'San Francisco')
      assert.match(await (await get('/studio/', {}, origin)).text(), /<h1>Studio<\/h1>/)
      assert.equal((await get('/studio/audio/api/auth/me', {}, origin)).status, 200)
    }
    for (const file of ['index.html', 'releases', 'bay', 'page']) {
      assert.throws(() => readFileSync(join(out, file)), /ENOENT/)
    }
    for (const path of ['/studio', '/studio/podium', '/studio/audio', '/studio/finish']) {
      const moved = await get(`${path}?from=studio%20hub`)
      assert.equal(moved.status, 307, path)
      assert.equal(moved.headers.get('Location'), `${path}/?from=studio%20hub`)
    }
    for (const [path, heading] of [['/studio/', '<h1>Studio</h1>'], ['/studio/podium/', 'id="podium"'], ['/studio/finish/', 'Finish &amp; Fittings']]) {
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.ok((await res.text()).includes(heading), path)
      assert.equal(res.headers.get('Content-Security-Policy'), studioCsp(), path)
    }
    assert.equal((await get('/studio/b/b2b2b2b2b2b2/build.json')).status, 200)
    const podiumBundle = await get('/studio/podium/links.js')
    assert.ok((await podiumBundle.text()).includes('href="/studio/">Studio</a><a href="/studio/audio/">'))

    for (const path of ['/studio/customize', '/studio/customize/']) {
      const response = await get(path)
      assert.equal(response.status, 301)
      assert.equal(new URL(response.headers.get('Location'), WORLD_ORIGIN).pathname, '/studio/finish/')
    }
    for (const [asset, contentType] of [['hardware.js', /javascript/], ['hardware.css', /css/]]) {
      const response = await get('/studio/' + asset)
      assert.equal(response.status, 200)
      assert.match(response.headers.get('Content-Type'), contentType)
      assert.ok((await response.text()).length > 100)
    }
    for (const [asset, contentType] of [['deck.js', /javascript/], ['deck.css', /css/], ['wordmark.png', /image\/png/], ['audio/press.wav', /audio\//], ['audio/release.wav', /audio\//]]) {
      const response = await get(`/studio/hub/${asset}`)
      assert.equal(response.status, 200, asset)
      assert.match(response.headers.get('Content-Type'), contentType)
      assert.equal(response.headers.get('Cache-Control'), 'no-cache')
      assert.ok((await response.arrayBuffer()).byteLength > 100)
    }
    const hub = readFileSync(join(studio, 'hub/deck.js'), 'utf8')
    assert.match(hub, /\/bay\/map\.bin\?featured=1&police=1/)
    assert.match(hub, /map-terrain/)
    assert.match(hub, /voxelwright\.save/)
    assert.deepEqual(readFileSync(join(studio, 'hub/wordmark.png')), readFileSync(new URL('./logo-world.png', import.meta.url)))

    const audioPage = await get('/studio/audio/')
    assert.equal(audioPage.status, 200)
    const csp = audioPage.headers.get('Content-Security-Policy')
    assert.match(csp, /frame-ancestors 'none'/)
    assert.doesNotMatch(csp, /wasm-unsafe-eval|, default-src/)
    const audioHtml = await audioPage.text()
    assert.match(audioHtml, /Audio-03/)
    const assets = [...audioHtml.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)].map(([, url]) => url)
    assert.equal(assets.length, 3)
    for (const specifier of assets) {
      const path = new URL(specifier, WORLD_ORIGIN + '/studio/audio/').pathname
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.match(res.headers.get('Cache-Control'), /immutable/)
    }

    const library = await get('/studio/audio/api/library?kind=sfx')
    assert.equal(library.status, 200)
    assert.equal(library.headers.get('X-VW-Audio-Origin'), null, 'bundled fallback is not a VPS health check')
    const { items } = await library.json()
    assert.ok(items.length)
    const previewPath = `/studio/audio/audio/${items.find((item) => item.files.length).files[0]}`
    const clip = await get(previewPath)
    assert.equal(clip.status, 200)
    assert.match(clip.headers.get('Content-Type'), /^audio\//)
    assert.ok((await clip.arrayBuffer()).byteLength > 0)
    for (const [method, path, expected] of [
      ['GET', '/studio/audio/auth/login', 401],
      ['GET', '/studio/audio/api/auth/me', 200],
      ['GET', '/studio/audio/api/drafts', 401],
      ['GET', '/studio/audio/staging/draft.mp3', 401],
      ['POST', '/studio/audio/mcp', 401],
      ['GET', '/api/library', 404],
      ['POST', '/mcp', 404],
    ]) {
      const res = await get(path, { method, headers: { 'Sec-Fetch-Mode': 'navigate' } })
      assert.equal(res.status, expected, `${method} ${path}`)
    }
  } finally {
    await mf?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the Studio route wildcard delegates unrelated prefixes to the game origin', async (t) => {
  const request = new Request('https://voxels.world/studio-news?from=game')
  const origin = t.mock.method(globalThis, 'fetch', async () => new Response('Game origin'))
  assert.equal(await (await studioWorker.fetch(request)).text(), 'Game origin')
  assert.deepEqual(origin.mock.calls[0].arguments, [request])
})
