import assert from 'node:assert/strict'
import test from 'node:test'
import vm from 'node:vm'
import { withPublicLaunch } from './world-launch.mjs'

const entry = '/assets/main.js'
const preload = `<link rel="modulepreload" href="${entry}"><link rel="preload" href="/core.wasm" as="fetch">`
const html = withPublicLaunch(`<html><head>${preload}</head><body><script type="module" src="${entry}"></script></body></html>`)
const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1]

function boot({ userAgent = 'Mozilla/5.0 (X11; Linux x86_64)', gpu = { requestAdapter() {} }, clipboard, modules = true } = {}) {
  const root = new Map()
  const events = new Map()
  const request = []
  const address = { focus() {}, select() { this.selected = true } }
  const status = { textContent: '' }
  const copy = new EventTarget()
  const retry = new EventTarget()
  const heading = { focus() { this.focused = true } }
  const elements = { input: address, '[role="status"]': status, '.copy': copy, '.retry': retry, h2: heading }
  const head = { insertAdjacentHTML(_position, text) { request.push(text) } }
  const document = {
    head,
    documentElement: { setAttribute: (key, value) => root.set(key, value) },
    createElement: () => Object.assign(new EventTarget(), modules ? { noModule: false } : {}),
    addEventListener: (name, callback) => events.set(name, callback),
    getElementById: () => ({ querySelector: (s) => elements[s] }),
    body: { appendChild(element) { request.push(element) } },
  }
  let failed = 0
  let reloaded = 0
  const href = 'https://voxels.world/?hour=17'
  const location = { href, reload() { reloaded++ } }
  vm.runInNewContext(script, { document, navigator: { userAgent, gpu, clipboard }, location, window: { villageLoading: { fail() { failed++ } } } })
  events.get('DOMContentLoaded')()
  return { mode: () => root.get('data-launch'), request, address, status, copy, retry, heading, failed: () => failed, reloaded: () => reloaded, href }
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

test('supported browsers preload and start the game, with reload when a module request fails', () => {
  const page = boot()
  assert.equal(page.mode(), 'ready')
  assert.equal(page.request.length, 2)
  const [links, module] = page.request
  assert.equal(links, preload)
  assert.equal(module.type, 'module')
  assert.equal(module.src, entry)
  module.dispatchEvent(new Event('error'))
  assert.equal(page.mode(), 'load-error')
  assert.equal(page.failed(), 1)
  assert.equal(page.heading.focused, true)
  page.retry.dispatchEvent(new Event('click'))
  assert.equal(page.reloaded(), 1)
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
