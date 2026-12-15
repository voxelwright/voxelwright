import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { withPublicLaunch } from './world-launch.mjs'

const entry = '/assets/main.js'
const preload = `<link rel="modulepreload" href="${entry}"><link rel="preload" href="/core.wasm" as="fetch">`
const html = withPublicLaunch(`<html><head>${preload}</head><body><script type="module" src="${entry}"></script></body></html>`)
const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1]

function launchModule(entry) {
  const html = withPublicLaunch(`<html><head></head><body><script type="module" src="${entry}"></script></body></html>`)
  const module = /<script type="module">([\s\S]*?)<\/script>/.exec(html)[1]
  return new Function('document', 'window', 'navigator', 'sessionStorage', 'location', `return ${module}`)
}

function boot({ userAgent = 'Mozilla/5.0 (X11; Linux x86_64)', gpu = { requestAdapter() {} }, clipboard, modules = true } = {}) {
  const root = new Map()
  const events = new Map()
  const request = []
  const address = { focus() {}, select() { this.selected = true } }
  const status = { textContent: '' }
  const copy = new EventTarget()
  const retry = new EventTarget()
  const heading = { focus() { this.focused = true } }
  const elements = { input: address, '[role="status"]': status, '.copy': copy, '.retry': retry }
  const head = { insertAdjacentHTML(_position, text) { request.push(text) } }
  const document = {
    head,
    documentElement: { getAttribute: (key) => root.get(key), setAttribute: (key, value) => root.set(key, value) },
    createElement: () => Object.assign(new EventTarget(), modules ? { noModule: false } : {}),
    addEventListener: (name, callback) => events.set(name, callback),
    getElementById: (id) => id === 'public-fallback-title' ? heading : { querySelector: (s) => elements[s] },
  }
  let failed = 0
  let reloaded = 0
  const href = 'https://voxels.world/?hour=17'
  const location = { href, reload() { reloaded++ } }
  const window = { villageLoading: { fail() { failed++ } } }
  vm.runInNewContext(script, { document, navigator: { userAgent, gpu, clipboard }, location })
  events.get('DOMContentLoaded')()
  return { mode: () => root.get('data-launch'), request, address, status, copy, retry, heading, failed: () => failed, reloaded: () => reloaded, href, document, window }
}

test('known social webviews show guidance even when navigator.gpu exists', () => {
  for (const userAgent of ['Twitter for iOS', 'X/10.50', 'RedditApp/1.0', 'Discord/1.0', 'Instagram 123', 'Mozilla/5.0 (Android; wv)']) {
    const page = boot({ userAgent })
    assert.equal(page.mode(), 'webview', userAgent)
    assert.deepEqual(page.request, [], userAgent)
  }
})

test('a browser without WebGPU or module scripts gets the static recovery screen', () => {
  for (const options of [{ gpu: null }, { gpu: {} }, { modules: false }]) {
    const page = boot(options)
    assert.equal(page.mode(), 'browser')
    assert.deepEqual(page.request, [])
  }
  assert.match(html, /<noscript><p>Turn on JavaScript/)
  assert.doesNotMatch(html, /<script type="module" src=|<link rel="preload"/)
})

test('supported browsers preload and import the game', async () => {
  const page = boot()
  assert.deepEqual(page.request, [preload])
  await launchModule('data:text/javascript,export%20const%20ready%20%3D%20true')(page.document, page.window)
  assert.equal(page.mode(), 'ready')
})

test('module fetch, parse, link and evaluation failures each give a focused retry', async () => {
  const url = (js) => `data:text/javascript,${encodeURIComponent(js)}`
  const cases = [
    new URL('./missing-public-launch-fixture.mjs', import.meta.url).href,
    url('export const ='),
    url(`import {missing} from "${url('export const present = 1')}"`),
    url('throw new Error("boot failed")'),
  ]
  for (const entry of cases) {
    const page = boot()
    await launchModule(entry)(page.document, page.window)
    assert.equal(page.mode(), 'load-error')
    assert.equal(page.failed(), 1)
    assert.equal(page.heading.focused, true)
    page.retry.dispatchEvent(new Event('click'))
    assert.equal(page.reloaded(), 1)
  }

  const unsupported = boot({ gpu: null })
  await launchModule(cases[0])(unsupported.document, unsupported.window)
  assert.equal(unsupported.mode(), 'browser')
  assert.equal(unsupported.failed(), 0)
})

test('copy link preserves the address and offers manual selection if clipboard access fails', async () => {
  let copied
  const page = boot({ gpu: null, clipboard: { async writeText(text) { copied = text } } })
  page.copy.dispatchEvent(new Event('click'))
  await Promise.resolve()
  assert.equal(copied, page.href)
  assert.equal(page.status.textContent, 'Link copied.')

  const denied = boot({ gpu: null, clipboard: { async writeText() { throw new Error('Not allowed') } } })
  denied.copy.dispatchEvent(new Event('click'))
  await Promise.resolve()
  assert.equal(denied.address.value, denied.href)
  assert.equal(denied.address.selected, true)
  assert.match(denied.status.textContent, /selected address/)
})

test('transient TypeError module load failure reloads once via sessionStorage guard, then shows load-error', async () => {
  const entry = `data:text/javascript,${encodeURIComponent('throw new TypeError("Failed to fetch dynamically imported module")')}`
  const store = new Map()
  const sessionStorage = {
    getItem: (k) => store.has(k) ? store.get(k) : null,
    setItem: (k, v) => store.set(k, String(v)),
  }
  let reloads = 0
  const location = { reload() { reloads++ } }
  const navigator = { onLine: true }

  const first = boot()
  await launchModule(entry)(first.document, first.window, navigator, sessionStorage, location)
  assert.equal(reloads, 1, 'first transient TypeError reloads automatically')
  assert.equal(first.mode(), 'ready', 'does not flash load-error before reload')
  assert.equal(first.failed(), 0)

  const second = boot()
  await launchModule(entry)(second.document, second.window, navigator, sessionStorage, location)
  assert.equal(reloads, 1, 'second failure within 30s does not loop')
  assert.equal(second.mode(), 'load-error')
  assert.equal(second.failed(), 1)
  assert.equal(second.heading.focused, true)
})
