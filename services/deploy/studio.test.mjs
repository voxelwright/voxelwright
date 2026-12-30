import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { matchRoutes, Miniflare, parseRoutes } from 'miniflare'
import { AUDIO_WORKER_ROUTES, DEV_WORLD_ORIGIN, EDGE_ROUTES, WORLD_ORIGIN } from './public-routes.ts'
import studioWorker from './studio-worker.ts'
import legacyWorker from './legacy-worker.ts'
import { UI_KIT_PATH, uiKitHtml } from './ui-kit-page.ts'
import { matchesComponent, mountWorkbench } from './ui-kit-controls.ts'
import { mountStudioNavigation } from './studio-navigation.ts'
import world from './world-worker.ts'
import { finishHtml } from './finish-page.ts'
import { studioStyle } from './finish-style.ts'
import { capFamily, hardwareWorkspace, renderSwatches, scopePaths, studioShortcut } from './finish-controls.ts'
import * as hardwareTheme from '../../engine/kit/src/core/hardware-theme.js'
import { hardwareCss } from '../../engine/kit/tools/css.mjs'
import { latLon, place } from '../../engine/runtime/utm.ts'
import { cssColorToLinear } from '../../engine/page/hw-ui/dom.ts'
import { parseMap } from '../../engine/page/nav-data.ts'
import { hexToPaint, PAINT_FAMILIES } from '../../engine/page/paint.ts'
import { parseSave, SAVE_KEY } from '../../engine/page/save.ts'
import { checkBuild, hubStyle, isStudioTag, landingHtml, mountHubControls, mountHubMap, studioCsp, studioHeaders, studioMapLocation, tagOf, writeSite } from './studio.ts'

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
  assert.equal((html.match(/class="vws-window vx-craft-window"/g) || []).length, 3)
  const links = [...html.matchAll(/data-shortcut="(.)" href="([^"]+)"[^>]*>\s*<span class="vx-craft-cap"><span class="vx-craft-corner" aria-hidden="true">(.)<\/span>/g)]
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
  assert.match(html, /alt="Red Adler V8 GT under studio lights"/)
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

test('changes to the map projection trigger deploy checks', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/check.yml', import.meta.url), 'utf8')
  const filter = workflow.match(/emit deploy "\$\(match '([^']+)'/)
  assert.ok(filter, 'missing deploy job path filter')
  assert.match('engine/runtime/utm.ts', new RegExp(filter[1]))
})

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
  // The UI Kit can mount its map while the mobile preview hides it.
  viewport.clientWidth = viewport.clientHeight = 0
  let next, resize
  win.ResizeObserver = class { constructor(fn) { resize = fn } observe() {} }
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
  assert.equal(paints.length, 0)
  viewport.clientWidth = 360; viewport.clientHeight = 150
  resize()
  next()
  assert.ok(Number.isFinite(paints[0].cx) && Number.isFinite(paints[0].cz))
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

test('leaving the Hub releases map buffers and detaches the hardware restore callback', async () => {
  const { doc, win, find } = hubFixture(['[data-map]', '[data-beacon]', '[data-coordinates]', '[data-map-status]', '[data-map-lite]', '[data-map-gpu]'])
  const viewport = find('[data-map]')
  viewport.clientWidth = 360; viewport.clientHeight = 150
  let disconnected = 0, destroyed = 0, canceled = 0
  win.ResizeObserver = class { observe() {} disconnect() { disconnected++ } }
  win.requestAnimationFrame = () => 1
  win.cancelAnimationFrame = () => { canceled++ }
  win.fetch = async () => new Response(mapFixture())
  win.navigator = { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } }
  const native = { stage: { device: { lost: new Promise(() => {}) } }, onrestore() {} }
  const previous = native.onrestore
  const abort = new AbortController()
  const mounted = mountHubMap(doc, win, {
    mapUrl: '/map.bin', parseMap, saveKey: SAVE_KEY, locationOf, paintLite: () => () => {},
    signal: abort.signal,
    MapGpu: class { setMap() {} async warm() {} destroy() { destroyed++ } },
  })
  await mounted.ready
  mounted.setRenderer(native)
  assert.notEqual(native.onrestore, previous)
  abort.abort()
  assert.deepEqual([disconnected, destroyed, canceled], [1, 1, 1])
  assert.equal(native.onrestore, previous)
})

test('FF-03 exposes all seven presets, nine build controls and SD-01 fittings', () => {
  const html = finishHtml('../kit/test.css')
  assert.match(html, /FF-03/)
  assert.match(html, /SIGNAL DESK · SD-01/)
  assert.match(html, /FIELD SCOPE \/ 01/)
  const presets = [...html.matchAll(/data-preset="([^"]+)" aria-pressed="false"><i data-sample="[^"]+"><\/i>([^<]+)/g)]
  assert.deepEqual(presets.map(m => m[2]), ['Obsidian', 'Prism Poly', 'Atomic Purple', 'Atomic Jade', 'Bay Mist', 'Ceramic', 'Carbon'])
  assert.deepEqual(presets.map(m => m[1]).sort(), Object.keys(HARDWARE_PRESETS).sort())
  const choices = field => [...html.matchAll(new RegExp(`data-field="${field}" value="([^"]+)"`, 'g'))].map(m => m[1])
  assert.deepEqual(choices('enclosure').sort(), [...HARDWARE_OPTIONS.enclosure].sort())
  assert.equal(choices('keycapMaterial').length, 4)
  assert.deepEqual(choices('lightingMode'), HARDWARE_OPTIONS.lightingMode)
  assert.equal(new Set(choices('lightingColor')).size, 7)
  assert.deepEqual(choices('deskMat').sort(), [...HARDWARE_OPTIONS.deskMat].sort())
  for (const material of HARDWARE_OPTIONS.keycapMaterial) assert.ok(choices('keycapMaterial').includes(capFamily(material)))
  const metal = html.match(/<label><span class="vx-craft-label">Hardware finish<\/span><span class="vx-craft-picker"><select id="hardware-finish" class="vx-craft-well">([\s\S]+?)<\/select><\/span><\/label>/)
  assert.ok(metal)
  assert.deepEqual([...metal[1].matchAll(/<option value="([^"]+)"/g)].map(m => m[1]), HARDWARE_OPTIONS.hardwareFinish)
  const sound = html.match(/<label><span class="vx-craft-label">Switch sound<\/span><span class="vx-craft-picker"><select id="switch-sound" class="vx-craft-well">([\s\S]+?)<\/select><\/span><\/label>/)
  assert.ok(sound)
  const sounds = [...sound[1].matchAll(/<option value="[^"]+">([^<]+)/g)].map(m => m[1])
  assert.deepEqual(sounds, ['Tactile Brown', 'Linear Red', 'Clicky Blue', 'Silent Thock'])
  assert.equal([...html.matchAll(/data-light\b/g)].length, 2)
  assert.equal([...html.matchAll(/data-lamp="/g)].length, 4)
  assert.match(html, /class="vx-craft-range"><input type="range"[^>]*id="contour"/)
  assert.match(html, /class="vx-craft-range"><input type="range"[^>]*data-light aria-label="Brightness"/)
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
  for (const [, height] of hubStyle.matchAll(/\.vws-key\S* \{[^}]*min-block-size: (?:max\()?(\d+)px/g)) assert.ok(+height >= 44, 'a key is a thumb tall')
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
  assert.match(studioStyle, /\.presets \{[^}]*flex-wrap: nowrap; overflow-x: auto; scroll-snap-type: x proximity/)
  assert.match(studioStyle, /\.dial-row kbd \{ display: none;/)
  assert.match(studioStyle, /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.dial-row kbd \{ display: block;/)
  const mobile = studioStyle.split('@media (max-width: 760px)')[1]
  assert.match(mobile, /\.stage \{ position: sticky; top: 0;/)
  assert.match(mobile, /@media \(max-height: 520px\)[^{]*\{\s*\.stage \{ position: static;/)
  assert.match(studioStyle, /\.apply-bar \.vx-craft-picker > select \{[^}]*min-block-size: 44px/)
  assert.match(studioStyle, /\.lenses, \.mats \{[^}]*repeat\(7, minmax\(/)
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
    // The deployed edge can prefer the old-bookmark redirect when the wildcard suffix is empty.
    const routesText = readFileSync(join(out, '_redirects'), 'utf8')
    assert.ok(routesText.split('/studio/b/:commit/ ')[0].includes('/studio/b/b2b2b2b2b2b2/ /studio/podium/ 200\n'))
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/studio\/b\/b2b2b2b2b2b2\/\* \/studio\/podium\/:splat 200$/m)
    assert.equal(JSON.parse(readFileSync(join(studio, 'podium', 'build.json'))).commit, sha('b2'))
    assert.throws(() => readFileSync(join(studio, 'b', 'a1a1a1a1a1a1', 'car', 'suv.json')), /ENOENT/)
    const html = readFileSync(join(studio, 'index.html'), 'utf8')
    const kit = /href="\.\/kit\/(voxelmorphism-[0-9a-f]{8}\.css)"/.exec(html)
    assert.ok(kit)
    assert.deepEqual(readFileSync(join(out, 'studio/kit', kit[1])), readFileSync(new URL('../../engine/kit/voxelmorphism.css', import.meta.url)))
    assert.match(html, /VWS-01/)
    assert.match(html, /src="\.\/adler-v8-gt\.webp"/)
    const preview = readFileSync(join(studio, 'adler-v8-gt.webp'))
    assert.deepEqual(preview, readFileSync(new URL('../../engine/page/valet/adler-Red.webp', import.meta.url)))
    assert.equal(preview.toString('ascii', 8, 12), 'WEBP')
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/studio\/b\/:commit\/ \/studio\/podium\/ 302$/m)
    assert.match(readFileSync(join(out, '_headers'), 'utf8'), /Content-Security-Policy/)
    assert.throws(() => readFileSync(join(studio, 'landing.js')), /ENOENT/)
    // Every script of the site is JavaScript: a TypeScript file copied as it is would stop its page (#2877).
    const { transform } = createRequire(import.meta.url)('esbuild')
    const scripts = readdirSync(studio, { recursive: true }).filter((f) => /\.m?js$/.test(f) && !f.startsWith('podium/'))
    assert.ok(scripts.includes('navigation.js') && scripts.includes('hardware.js'), scripts.join(', '))
    for (const f of scripts) await transform(readFileSync(join(studio, f), 'utf8'), { loader: 'js' }).catch((e) => assert.fail(`${f} is not JavaScript: ${e.message}`))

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
    const modules = Object.fromEntries([mainModule, 'audio-worker.ts', 'access.ts', 'public-routes.ts'].map((name) =>
      [name, { type: 'esm', contents: stripTypeScriptTypes(readFileSync(join(here, name), 'utf8')) }],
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
      const authMe = await get('/studio/audio/api/auth/me', {}, origin)
      assert.equal(authMe.status, 200)
      await authMe.arrayBuffer()
    }
    for (const file of ['index.html', 'releases', 'bay', 'page']) {
      assert.throws(() => readFileSync(join(out, file)), /ENOENT/)
    }
    for (const path of ['/studio', '/studio/podium', '/studio/audio', '/studio/finish']) {
      const moved = await get(`${path}?from=studio%20hub`)
      assert.equal(moved.status, 307, path)
      assert.equal(moved.headers.get('Location'), `${path}/?from=studio%20hub`)
      await moved.body?.cancel()
    }
    for (const [path, heading] of [['/studio/', '<h1>Studio</h1>'], ['/studio/podium/', 'id="podium"'], ['/studio/b/b2b2b2b2b2b2/', 'id="podium"'], ['/studio/finish/', 'Finish &amp; Fittings']]) {
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.ok((await res.text()).includes(heading), path)
      assert.equal(res.headers.get('Content-Security-Policy'), studioCsp(), path)
    }
    const buildJson = await get('/studio/b/b2b2b2b2b2b2/build.json')
    assert.equal(buildJson.status, 200)
    await buildJson.arrayBuffer()
    const podiumBundle = await get('/studio/podium/links.js')
    assert.ok((await podiumBundle.text()).includes('href="/studio/">Studio</a><a href="/studio/audio/">'))

    for (const path of ['/studio/customize', '/studio/customize/']) {
      const response = await get(path)
      assert.equal(response.status, 301)
      assert.equal(new URL(response.headers.get('Location'), WORLD_ORIGIN).pathname, '/studio/finish/')
      await response.body?.cancel()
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

    for (const origin of [WORLD_ORIGIN, DEV_WORLD_ORIGIN]) {
      const kit = await get(UI_KIT_PATH + '?from=hub', {}, origin)
      assert.equal(kit.status, 200)
      assert.equal(kit.headers.get('Content-Security-Policy'), studioCsp())
      assert.equal(kit.headers.get('Cache-Control'), 'no-cache')
      assert.match(await kit.text(), /data-studio-page="ui-kit"/)
    }
    for (const [path, type] of [
      ['/studio/navigation.js', /javascript/], [UI_KIT_PATH + '/workbench.js', /javascript/],
      [UI_KIT_PATH + '/workbench.css', /css/], [UI_KIT_PATH + '/sf.webp', /image\/webp/],
    ]) {
      const asset = await get(path)
      assert.equal(asset.status, 200, path)
      assert.match(asset.headers.get('Content-Type'), type)
      assert.equal(asset.headers.get('Cache-Control'), 'no-cache')
      assert.ok((await asset.arrayBuffer()).byteLength > 100)
    }
    const oldKit = legacyWorker.fetch(new Request('https://studio.voxels.world/ui-kit?from=old%20link'))
    assert.equal(oldKit.status, 301)
    assert.equal(oldKit.headers.get('Location'), WORLD_ORIGIN + UI_KIT_PATH + '?from=old%20link')

    const audioPage = await get('/studio/audio/')
    assert.equal(audioPage.status, 200)
    const csp = audioPage.headers.get('Content-Security-Policy')
    assert.match(csp, /frame-ancestors 'self'/)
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
      // Consume each asset so the local Worker can close its response streams on disposal.
      assert.ok((await res.arrayBuffer()).byteLength > 0, path)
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
      await res.body?.cancel()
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

test('the Studio worker normalizes /studio/ui-kit/ trailing slash to /studio/ui-kit', () => {
  const res = studioWorker.fetch(new Request('https://voxels.world/studio/ui-kit/?from=hub'))
  assert.equal(res.status, 307)
  assert.equal(res.headers.get('Location'), '/studio/ui-kit?from=hub')
})

test('the workbench publishes seven real themes, all grouped specimens and direct guide anchors', () => {
  const html = uiKitHtml('/studio/kit/voxelmorphism-12345678.css')
  const guide = readFileSync(new URL('../../guide/kit.md', import.meta.url), 'utf8')
  const anchors = new Set([...guide.matchAll(/^#{2,6} (.+)$/gm)]
    .map(([, name]) => name.toLowerCase().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-')))
  const cards = [...html.matchAll(/<article[^>]+data-card="([^"]+)"[^>]*>([\s\S]*?)<\/article>/g)]
  assert.deepEqual(cards.map(([, id]) => id), ['keycaps', 'tachometer', 'paint', 'faders', 'telemetry', 'touch', 'overlays'])
  for (const [, id, card] of cards) {
    const anchor = card.match(/href="https:\/\/voxelwright\.mintlify\.app\/kit#([\w-]+)"/)?.[1]
    assert.ok(anchors.has(anchor), `${id} has a direct guide anchor`)
    assert.match(card, /class="ui-tag /)
  }
  for (const id of Object.keys(HARDWARE_PRESETS)) assert.match(html, new RegExp(`<option value="${id}">`))
  assert.match(html, /Glossy White Ceramic/)
  assert.match(html, /Keycaps &amp; Hardware LEDs/)
  assert.match(html, /data-radio[^>]+aria-pressed="true"[\s\S]*?⏻ RADIO[\s\S]*?class="ui-radio-led/)
  assert.doesNotMatch(html, /PRODUCTION|HARDWARE ENGINE|FACTORY|Factory paint/)
  assert.deepEqual([...html.matchAll(/name="workbench-finish" value="\d+">([^<]+)/g)].map(([, name]) => name),
    ['Matte', 'Gloss', 'Metallic', 'Pearl', 'Satin', 'Brushed'])
  assert.equal([...html.matchAll(/<button[^>]*class="vx-craft-link" data-category-filter="/g)].length, 7)
  assert.equal([...html.matchAll(/<button[^>]*class="vx-craft-seg" data-view="/g)].length, 4)
  assert.equal([...html.matchAll(/<label class="vx-craft-toggle"><input data-[\w-]+ type="checkbox" role="switch"/g)].length, 4,
    'mobile mode, headlamps and both placements of the animation switch')
  const css = readFileSync(new URL('./ui-kit.css', import.meta.url), 'utf8')
  assert.match(css, /--ui-board: #F2EFEA/)
  assert.match(css, /--ui-glass: rgb\(31 42 48 \/ \.55\)/)
  assert.match(css, /aspect-ratio: 2 \/ 1/)
  assert.match(css, /prefers-reduced-transparency: reduce/)
  assert.match(finishHtml('/kit.css'), /href="\/studio\/ui-kit">UI Kit/)
})

test('every workbench swatch supplies its catalogue color even after CSS chrome is stripped', () => {
  const html = uiKitHtml('/kit.css')
  for (const family of PAINT_FAMILIES) {
    const grid = html.split(`data-paint-grid="${family.id}"`)[1].split('</div>')[0]
    const chips = [...grid.matchAll(/<label class="paint-swatch"([^>]+)><input[^>]+value="([^"]+)"/g)]
    assert.equal(chips.length, family.shades.length, family.id)
    for (const [i, [, attrs, value]] of chips.entries()) {
      const [name, hex] = family.shades[i]
      assert.equal(value, hex, name)
      assert.deepEqual(cssColorToLinear(/data-vx-color="([^"]+)"/.exec(attrs)?.[1]), hexToPaint(hex), name)
      assert.ok(attrs.includes(`style="--paint:${hex}"`), `${name} has its CSS fill`)
    }
  }
})

test('the workbench paint wells let WebGPU draw the chips and themed keycaps above them', () => {
  const html = uiKitHtml('/kit.css')
  for (const well of ['paint-family-row', 'paint-tray', 'finishes']) {
    assert.match(html, new RegExp(`<div class="${well}" data-vx-hw="cavity"`), well)
  }
  assert.equal([...html.matchAll(/<label data-vx-hw="keycap"><input type="radio" name="workbench-finish"/g)].length, 6)
})

test('WebGPU keeps the round CSS lamps and the opaque mobile navigation rail', () => {
  const html = uiKitHtml('/kit.css')
  const css = readFileSync(new URL('./ui-kit.css', import.meta.url), 'utf8')
  for (const page of [html, landingHtml('/kit.css')]) {
    const lamps = [...page.matchAll(/<button class="vx-craft-lamp"[^>]*>\s*<span class="vx-craft-dome" aria-hidden="true"><i><\/i><\/span>([^<]+)<\/button>/g)].map(([, label]) => label)
    assert.deepEqual(lamps, page === html ? ['WebGPU', 'Audio', 'Monitor'] : ['WebGPU', 'Audio'])
  }
  const [, navAttrs, nav] = /<nav class="ui-bottom vx-craft-plate"([^>]+)>([\s\S]+?)<\/nav>/.exec(html)
  assert.match(navAttrs, /data-vx-surface="hardware"/)
  assert.doesNotMatch(navAttrs, /data-vx-gpu-ready/)
  assert.deepEqual([...nav.matchAll(/class="vx-craft-seg"[^>]*>([^<]+)<\/button>/g)].map(([, label]) => label),
    ['Components', 'Tokens', 'Themes', 'Lab'])
  assert.match(css, /\.ui-kit \.ui-bottom\.vx-craft-plate \{[^}]*background-color: var\(--ui-board\)/)
  assert.match(css, /\.ui-kit \.ui-bottom \{[^}]*position: fixed;[^}]*z-index: 3/)
  for (const [, color] of css.matchAll(/--ui-board: (#[^;]+);/g)) assert.ok(cssColorToLinear(color))
})

test('mobile workbench headings clear the top-left screw even when they wrap', () => {
  const css = readFileSync(new URL('./ui-kit.css', import.meta.url), 'utf8')
  // The kit lays one screw in each corner of a plate: a tile as wide as the screw, set in by the inset.
  const plate = /--_tile: 0 0 \/ calc\(100% - (\d+)px\)[\s\S]*?inset: (\d+)px;/.exec(hardwareCss())
  assert.ok(plate, "the kit's top-left screw")
  const [, width, inset] = plate.map(Number)
  const mobile = css.slice(css.indexOf('@media (max-width: 720px)'))
  const padding = /\.ui-kit \.ui-card header \{ padding: (\d+)px \d+px \d+px (\d+)px;/.exec(mobile)
  assert.ok(padding, 'mobile header padding')
  const [, top, left] = padding.map(Number)
  assert.ok(left >= inset + width + 2, 'heading starts past the screw')
  assert.ok(top >= inset + 2, 'heading has room at the top')
})

const studioPages = { hub: landingHtml('/kit.css'), finish: finishHtml('/kit.css'), 'ui-kit': uiKitHtml('/kit.css') }

test('one cap an action: a Studio key shows its shortcut only etched in its corner', () => {
  for (const [page, html] of Object.entries(studioPages)) {
    const keys = [...html.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/g)]
    for (const [, , attrs, body] of keys) {
      const shortcut = /aria-keyshortcuts="([^"]+)"/.exec(attrs)?.[1]
      assert.doesNotMatch(body, /<kbd/, `${page}: a second cap inside ${attrs}`)
      const etched = [...body.matchAll(/<span class="vx-craft-corner" aria-hidden="true">([^<]+)<\/span>/g)].map(([, text]) => text)
      assert.deepEqual(etched, shortcut ? [{ Escape: 'Esc' }[shortcut] ?? shortcut] : [], `${page}: ${attrs}`)
    }
    assert.ok(keys.some(([, , attrs]) => attrs.includes('aria-keyshortcuts=')), `${page} has a key with a shortcut`)
    assert.doesNotMatch(html, /vx-craft-kbd/, `${page} draws no keycap that cannot be pressed`)
  }
  // The etching has a column of its own in the cap. Lifted out of the flow, a long one ran into the name.
  const corner = /\n  \.vx-craft-corner \{([^}]*)\}/.exec(hardwareCss())
  assert.ok(corner)
  assert.doesNotMatch(corner[1], /position|inset/)
})

test("the UI Kit's sheet places the shared parts and never paints one", () => {
  const css = readFileSync(new URL('./ui-kit.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const fitting = /\.vx-craft-(?!plate|module|bar)|\.ui-(?:key|radio-led|mode-dot|health|round|lens|bat|groove|screws)\b(?!-bank)/
  const paint = /^(?:background(?!-color)[\w-]*|background-color|box-shadow|filter|border(?:-color)?|text-shadow|--vx-(?:raised|seated|sunk|bore|face|lens|glow|light)[\w-]*|--vx-craft-(?:cap|led|light|metal|carriage)[\w-]*)$/
  let seen = 0
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    for (const [, name, value] of body.matchAll(/(?:^|;)\s*([\w-]+)\s*:\s*([^;]+)/g)) {
      const where = `${selector.trim()} { ${name}: ${value.trim()} }`
      // the tachometer is a picture of the game's own dial; everything else is lit by the kit
      if (name === 'box-shadow') assert.ok(value.trim() === 'none' || /\.dh-/.test(selector), where)
      if (!fitting.test(selector)) continue
      seen++
      if (name === '--vx-lamp') assert.match(value, /^var\(--vx-lamp-/, where)
      if (/\.ui-tools\.vx-craft-bar/.test(selector)) continue
      assert.doesNotMatch(name, paint, where)
    }
  }
  assert.ok(seen > 40, 'the sheet was read')
})

function workbenchFixture() {
  const singles = [
    'light', 'gpu', 'audio', 'search', 'workbench-gpu', 'workbench-view', 'empty', 'mobile-mode', 'headlamps', 'throttle', 'tach',
    'time', 'offset', 'roller', 'time-readout', 'radio', 'monitor', 'start', 'drive-out', 'open-menu', 'demo-menu', 'sweep',
  ].map(name => `[data-${name}]`).concat(['.ui-city', '.ui-header', '.ui-tools', '.ui-health', '[data-card="paint"]'])
  const { doc, win, stored, find } = hubFixture(singles)
  const batch = new Map()
  const nodes = (selector, values, data) => {
    const el = values.map(value => {
      const node = new HubElement()
      if (data) node.dataset[data] = value
      node.textContent = String(value)
      return node
    })
    batch.set(selector, el)
    return el
  }
  const cards = nodes('[data-card]', ['keys', 'gauges', 'paint', 'faders', 'gauges', 'touch', 'overlays'], 'category')
  for (const [i, card] of cards.entries()) card.dataset.keywords = ['radio', 'N₂O', 'gloss', 'clock', 'health', 'gas', 'menu'][i]
  const [all, keys] = nodes('[data-category-filter]', ['all', 'keys'], 'categoryFilter')
  const views = nodes('[data-view]', ['components', 'tokens', 'themes', 'lab'], 'view')
  const panels = nodes('[data-panel]', ['components', 'tokens', 'themes', 'lab'], 'panel')
  const themes = nodes('[data-ui-theme]', ['', ''])
  const roots = nodes('[data-vx-surface="hardware"]', [1, 2, 3])
  const [desktop, mobile] = nodes('[data-mode-lamp]', ['desktop', 'mobile'], 'modeLamp')
  const [animate, labAnimate] = nodes('[data-animate]', ['', ''])
  const [gas, brake, boost, , , drift] = nodes('[data-touch]', ['gas', 'brake', 'boost', 'left', 'right', 'drift'], 'touch')
  const stars = nodes('[data-star]', [1, 2, 3, 4, 5], 'star')
  const tach = nodes('tach', ['angle', 'charge', '3', '74'])
  for (const element of [...roots, doc.body]) {
    element.setAttribute('data-vx-surface', 'hardware')
    element.closest = () => null
  }
  find('[data-card="paint"]').querySelectorAll = () => []
  find('[data-card="paint"]').querySelector = () => null
  find('[data-tach]').querySelector = selector => tach[['.dh-needle', '.dh-n2o', '.dh-gear', '.dh-spd'].indexOf(selector)]
  find('.ui-health').children = nodes('segments', Array.from({ length: 10 }, (_, i) => i))
  doc.body.querySelector = find
  doc.body.querySelectorAll = selector => batch.get(selector) ?? []
  win.navigator = { gpu: {} }
  win.AudioContext = class {}
  win.matchMedia = query => Object.assign(new HubElement(), { matches: query.includes('max-width') })
  win.scrollTo = () => {}
  win.performance = { now: () => 1000 }
  let raf = null
  win.requestAnimationFrame = draw => { raf = draw; return 1 }
  win.cancelAnimationFrame = () => { raf = null }
  const draw = time => raf?.(time)
  const search = find('[data-search]')
  search.value = ''
  search.focus = () => { doc.activeElement = search }
  search.select = () => {}
  find('[data-time]').valueAsNumber = 810
  find('[data-offset]').valueAsNumber = 0
  find('[data-throttle]').valueAsNumber = 36
  for (const target of [gas, brake, boost, drift]) target.setPointerCapture = () => {}
  const controller = new AbortController()
  const ready = args => mountWorkbench(doc, win, { signal: controller.signal, mountMap() {}, bindRange: () => ({ sync() {}, dispose() {} }), ...args })
  return { doc, win, stored, find, ready, controller, draw, cards, all, keys, views, panels, roots, themes, desktop, mobile,
    animate, labAnimate, gas, brake, boost, drift, stars, tach }
}

test('theme, filters, preview mode, keyboard search and animation operate on the mounted workbench', () => {
  const f = workbenchFixture()
  const { win, find, draw, roots, themes, cards } = f
  win.navigator = {}
  f.ready()
  assert.equal(find('[data-gpu]').disabled, true)
  for (const [id, { build }] of Object.entries(HARDWARE_PRESETS)) {
    themes[0].value = id
    themes[0].dispatch('change')
    for (const root of roots) {
      assert.equal(root.getAttribute('data-vx-enclosure'), build.enclosure)
      assert.equal(root.getAttribute('data-vx-keycap-material'), build.keycapMaterial)
      assert.equal(root.getAttribute('data-vx-lighting-brightness'), String(build.lightingBrightness))
    }
    assert.equal(themes[1].value, id)
  }
  assert.equal(f.stored.has(hardwareTheme.HARDWARE_BUILD_KEY), false, 'workbench previews are local')
  assert.equal(f.mobile.getAttribute('data-vx-led'), 'on')
  assert.equal(f.desktop.getAttribute('data-vx-led'), 'off')
  find('[data-mobile-mode]').dispatch('click')
  assert.equal(f.doc.body.dataset.preview, 'desktop')
  assert.equal(f.mobile.getAttribute('data-vx-led'), 'off')
  f.keys.dispatch('click')
  assert.deepEqual(cards.filter(card => !card.hidden), [cards[0]])
  f.all.dispatch('click')
  f.views[1].dispatch('click')
  assert.equal(f.panels[1].hidden, false)
  assert.equal(f.panels[0].hidden, true)
  const menu = find('[data-workbench-view]')
  assert.equal(menu.value, 'tokens')
  menu.value = 'themes'
  menu.dispatch('change')
  assert.equal(f.panels[2].hidden, false)
  assert.equal(f.views[2].getAttribute('aria-pressed'), 'true')
  win.dispatch('keydown', { key: 'k', metaKey: true })
  const search = find('[data-search]')
  assert.equal(f.doc.activeElement, search)
  assert.equal(f.panels[0].hidden, false)
  search.value = 'n2o'
  search.dispatch('input')
  assert.deepEqual(cards.filter(card => !card.hidden), [cards[1]])
  search.value = 'nothing here'
  search.dispatch('input')
  assert.equal(find('[data-empty]').hidden, false)
  assert.ok(matchesComponent('   Curve · Health bars ', ' Bars HEALTH '))
  f.animate.dispatch('click')
  assert.equal(f.labAnimate.checked, true)
  draw(1750)
  assert.equal(f.doc.body.dataset.animationStep, '1')
  f.labAnimate.dispatch('click')
  assert.equal(f.animate.checked, false)
  assert.equal(f.doc.body.hasAttribute('data-animation-step'), false)
  assert.equal(f.stars[2].getAttribute('aria-pressed'), 'true')
  f.controller.abort()
})

test('the workbench routes touch presses, tachometers, radio LEDs, light and fader inputs to live specimens', () => {
  const f = workbenchFixture()
  f.win.navigator = {}
  f.ready()
  const { find, gas, drift, draw, stars, tach } = f
  const radio = find('[data-radio]')
  radio.setAttribute('aria-pressed', 'true')
  radio.dispatch('click')
  assert.equal(radio.getAttribute('aria-pressed'), 'false')
  const time = find('[data-time]')
  time.valueAsNumber = 420
  time.dispatch('input')
  assert.equal(find('[data-time-readout]').textContent, '07:00')
  find('[data-light]').valueAsNumber = 31
  find('[data-light]').dispatch('input')
  assert.equal(f.roots[0].getAttribute('data-vx-lighting-brightness'), '0.31')
  gas.dispatch('pointerdown', { button: 0, isPrimary: true, pointerId: 1 })
  assert.equal(find('.ui-city').dataset.activeTouch, 'gas')
  assert.equal(gas.getAttribute('data-vx-press'), '1')
  draw(1100)
  assert.ok(Number(tach[3].textContent) > 74)
  gas.dispatch('lostpointercapture')
  assert.equal(find('.ui-city').dataset.activeTouch, undefined)
  assert.equal(gas.getAttribute('data-vx-press'), '0')
  drift.dispatch('click')
  assert.equal(find('.ui-health').getAttribute('aria-valuenow'), '7')
  assert.equal(stars[3].getAttribute('aria-pressed'), 'true')
  f.controller.abort()
})

test('the WebGPU and Audio switches honor Lite startup, retry GPU loss and release resources on navigation', async () => {
  const f = workbenchFixture()
  f.stored.set('vw.studioLite', '1')
  let opens = 0, shuts = 0, builds = [], lose
  f.ready({ openGpu: async (_, onLoss) => {
    opens++
    lose = onLoss
    return { draw() {}, setTheme(build) { builds.push(build) }, destroy() { shuts++ } }
  } })
  const gpu = f.find('[data-gpu]'), audio = f.find('[data-audio]')
  assert.equal(opens, 0)
  gpu.dispatch('click')
  await Promise.resolve()
  assert.equal(opens, 1)
  assert.equal(gpu.getAttribute('aria-pressed'), 'true')
  assert.equal(f.doc.documentElement.hasAttribute('data-vx-plain'), false)
  f.themes[0].value = 'glossy-white-ceramic'
  f.themes[0].dispatch('change')
  assert.equal(builds.at(-1).enclosure, 'glazed-ceramic')
  gpu.dispatch('click')
  assert.equal(shuts, 1)
  assert.equal(gpu.getAttribute('aria-pressed'), 'false')
  assert.equal(f.stored.get('vw.studioLite'), '1')
  gpu.dispatch('click')
  await Promise.resolve()
  lose()
  assert.equal(shuts, 2)
  assert.equal(f.doc.documentElement.hasAttribute('data-vx-plain'), true)
  gpu.dispatch('click')
  await Promise.resolve()
  audio.dispatch('click')
  assert.equal(f.stored.get('vw.studioMuted'), '1')
  f.controller.abort()
  assert.equal(shuts, 3)
})

test('Studio navigation switches pages, goes back in the same document and falls back on a failed fetch', async () => {
  const doc = new HubElement(), win = new HubElement()
  const path = page => page === 'hub' ? '/studio/' : '/studio/' + page + (page === 'finish' ? '/' : '')
  const source = page => '/studio/' + page + '.js'
  const at = page => new URL(path(page), WORLD_ORIGIN)
  const events = [], metas = new Map()
  for (const page of ['hub', 'finish', 'ui-kit']) {
    const body = new HubElement()
    body.dataset.studioPage = page
    const element = new HubElement()
    element.setAttribute('content', source(page))
    const html = new HubElement()
    if (page !== 'finish') html.setAttribute('data-theme', 'dark')
    if (page === 'ui-kit') html.setAttribute('data-vx-plain', '')
    metas.set(page, { body, querySelector: () => element, querySelectorAll: () => [], title: page, documentElement: html })
  }
  Object.assign(doc, metas.get('hub'))
  const heading = new HubElement()
  heading.focus = () => { doc.activeElement = heading }
  for (const { body } of metas.values()) {
    body.replaceWith = replacement => { doc.body = replacement }
    body.querySelector = () => heading
  }
  doc.importNode = node => node
  win.location = {
    href: at('hub').href, pathname: path('hub'), origin: WORLD_ORIGIN, search: '',
    assign: href => events.push(['reload', href]),
  }
  const go = url => Object.assign(win.location, { href: url.href, pathname: url.pathname, search: url.search })
  win.history = { pushState: (_, __, url) => { go(url); events.push(['push', url.href]) } }
  win.scrollTo = () => {}
  win.DOMParser = class { parseFromString(page) { return metas.get(page) } }
  let reject = false
  win.fetch = async url => {
    events.push(['fetch', url.pathname])
    return { ok: !reject, text: async () => url.pathname.split('/').filter(Boolean).at(1) ?? 'hub' }
  }
  const mounts = new Map(), navigators = []
  mountStudioNavigation(doc, win, async entry => ({
    mount(_, __, { signal, navigate }) {
      mounts.set(entry, signal)
      navigators.push(navigate)
    },
  }))
  await Promise.resolve()
  assert.equal(mounts.has(source('hub')), true)
  await navigators[0](at('ui-kit'))
  assert.equal(doc.body.dataset.studioPage, 'ui-kit')
  assert.equal(doc.documentElement.hasAttribute('data-vx-plain'), true)
  assert.equal(mounts.get(source('hub')).aborted, true)
  assert.equal(doc.activeElement, heading)
  await navigators[0](at('finish'))
  assert.equal(mounts.get(source('ui-kit')).aborted, true)
  assert.equal(doc.title, 'finish')
  assert.equal(doc.documentElement.hasAttribute('data-theme'), false)
  go(at('ui-kit'))
  win.dispatch('popstate')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(doc.body.dataset.studioPage, 'ui-kit')
  assert.equal(mounts.get(source('finish')).aborted, true)
  assert.equal(events.filter(([type]) => type === 'push').length, 2, 'Back did not push another history item')
  reject = true
  await navigators[0](at('hub'))
  assert.deepEqual(events.at(-1), ['reload', at('hub').href])
})

test('Studio navigation keeps a shared relative stylesheet after pushState moves the URL', async () => {
  // A link's href property resolves against the current document URL, as in a browser.
  const win = { location: { href: `${WORLD_ORIGIN}/studio/`, pathname: '/studio/', origin: WORLD_ORIGIN, search: '' } }
  const sheet = (attr, base) => ({
    removed: false, dataset: {},
    getAttribute: () => attr,
    get href() { return new URL(attr, base ? base() : win.location.href).href },
    remove() { this.removed = true },
  })
  const kit = sheet('./kit/kit.css')
  const head = []
  const doc = {
    head: { append: link => head.push(link) },
    body: { replaceWith: next => { doc.body = next } },
    documentElement: { toggleAttribute() {}, hasAttribute: () => false, dataset: {} },
    querySelector: () => ({ getAttribute: () => '/studio/hub.js' }),
    querySelectorAll: () => [kit, ...head],
    createElement: () => { const link = { dataset: {}, media: '' }; queueMicrotask(() => link.onload?.()); return link },
    importNode: node => node,
    addEventListener() {},
  }
  const finishUrl = `${WORLD_ORIGIN}/studio/finish/`
  const next = {
    body: { dataset: { studioPage: 'finish' }, querySelector: () => null },
    title: 'finish', documentElement: { hasAttribute: () => false, dataset: {} },
    querySelector: () => ({ getAttribute: () => '/studio/finish.js' }),
    querySelectorAll: () => [sheet('../kit/kit.css', () => finishUrl)],
  }
  Object.assign(win, {
    addEventListener() {}, scrollTo() {},
    history: { pushState: (_, __, url) => Object.assign(win.location, { href: url.href, pathname: url.pathname }) },
    DOMParser: class { parseFromString() { return next } },
    fetch: async () => ({ ok: true, text: async () => '' }),
  })
  let navigate
  mountStudioNavigation(doc, win, async () => ({ mount(_, __, options) { navigate ??= options.navigate } }))
  await new Promise(resolve => setImmediate(resolve))
  await navigate(finishUrl)
  assert.equal(win.location.pathname, '/studio/finish/')
  assert.equal(kit.removed, false, 'the shared kit stylesheet was removed after the URL changed')
  assert.equal(head.length, 0, 'the shared kit stylesheet was fetched again')
})

test('Studio navigation reports a failed first mount, but not once another page has replaced it', async () => {
  const make = () => {
    const shown = [], listeners = {}
    const body = { dataset: { studioPage: 'hub' }, prepend: note => shown.push(note), replaceWith(next) { doc.body = next } }
    const doc = {
      head: { append() {} }, body,
      documentElement: { toggleAttribute() {}, hasAttribute: () => false, dataset: {} },
      querySelector: () => ({ getAttribute: () => '/studio/hub.js' }), querySelectorAll: () => [],
      createElement: () => ({ setAttribute() {}, append() {}, addEventListener() {} }),
      importNode: node => node, addEventListener() {},
    }
    const win = {
      location: { href: `${WORLD_ORIGIN}/studio/`, pathname: '/studio/', origin: WORLD_ORIGIN, search: '', reload() {}, assign() {} },
      addEventListener: (type, fn) => { listeners[type] = fn }, scrollTo() {},
      history: { pushState() {} },
      DOMParser: class { parseFromString() { return {
        body: { dataset: { studioPage: 'finish' }, querySelector: () => null, prepend: note => shown.push(note) },
        title: 'finish', documentElement: { hasAttribute: () => false, dataset: {} },
        querySelector: () => ({ getAttribute: () => '/studio/finish.js' }), querySelectorAll: () => [],
      } } },
      fetch: async () => ({ ok: true, text: async () => '' }),
    }
    return { doc, win, shown, listeners }
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const quiet = console.error
  console.error = () => {}
  try {
    const failed = make()
    mountStudioNavigation(failed.doc, failed.win, async () => { throw new Error('import failed') })
    await settle()
    assert.equal(failed.shown.length, 1, 'a failed first mount says so')

    const left = make()
    let rejectHub, finishMounted = false
    mountStudioNavigation(left.doc, left.win, entry => entry === '/studio/hub.js'
      ? new Promise((_, reject) => { rejectHub = reject })
      : Promise.resolve({ mount() { finishMounted = true } }))
    Object.assign(left.win.location, { href: `${WORLD_ORIGIN}/studio/finish/`, pathname: '/studio/finish/' })
    left.listeners.popstate()
    await settle()
    assert.equal(finishMounted, true)
    rejectHub(new Error('late import failure'))
    await settle()
    assert.equal(left.shown.length, 0, 'the Hub failure was reported on the Finish page')
  } finally { console.error = quiet }
})
