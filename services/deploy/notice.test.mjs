// The early-alpha notice goes on every page once, before </body> (#450), clears mobile thumb keys and safe areas,
// and hides automatically once active gameplay starts while remaining visible on landing/title/blog pages (#16).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import vm from 'node:vm'
import { NOTICE_TAG, withNotice } from './notice.ts'

const ALPHA_JS = stripTypeScriptTypes(readFileSync(new URL('./alpha.ts', import.meta.url), 'utf8'))

/** Minimal DOM harness to run deploy/alpha.ts deterministically without a browser. */
function runAlpha({ classes = [], dataset = {}, elements = [], overflowY = 'hidden', storage = {} } = {}) {
  const observers = []
  const listeners = new Map()
  const emit = (target, type, ev = {}) => { for (const fn of target._listeners.get(type) ?? []) fn(ev) }
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      hidden: false,
      offsetHeight: 72,
      isConnected: false,
      textContent: '',
      style: {},
      dataset: {},
      children: [],
      _attrs: new Map(),
      _listeners: new Map(),
      _classes: new Set(),
      setAttribute(k, v) { this._attrs.set(k, String(v)) },
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, [])
        this._listeners.get(type).push(fn)
      },
      append(...nodes) {
        for (const n of nodes) {
          this.children.push(n)
          n.isConnected = true
          if (n.id) byId.set(n.id, n)
        }
        notify(this)
      },
      remove() {
        this.isConnected = false
        if (this.id && byId.get(this.id) === this) byId.delete(this.id)
      },
      querySelector(sel) { return sel === 'button' ? this._btn : null },
    }
    el.classList = {
      contains: (c) => el._classes.has(c),
      add: (...cs) => { for (const c of cs) el._classes.add(c); notify(el) },
      remove: (...cs) => { for (const c of cs) el._classes.delete(c); notify(el) },
    }
    Object.defineProperty(el, 'innerHTML', {
      set(v) { el._html = v; el._btn = makeEl('button') },
      get() { return el._html ?? '' },
    })
    return el
  }
  const byId = new Map()
  const notify = (target) => {
    for (const o of observers) if (o.target === target) o.cb()
  }
  const html = makeEl('html')
  for (const c of classes) html._classes.add(c)
  Object.assign(html.dataset, dataset)
  const head = makeEl('head')
  const body = makeEl('body')
  for (const id of elements) {
    const e = makeEl('div')
    e.id = id
    body.append(e)
  }
  const store = new Map(Object.entries(storage))
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
  }
  const document = {
    documentElement: html,
    head,
    body,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => byId.get(id) ?? null,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
  }
  class MutationObserver {
    constructor(cb) { this.cb = cb; this.target = null }
    observe(target) { this.target = target; observers.push(this) }
  }
  const ctx = vm.createContext({
    document,
    localStorage,
    MutationObserver,
    performance: { now: () => 0 },
    setTimeout,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    getComputedStyle: (el) => el === html
      ? { getPropertyValue: (p) => (p === '--vx' ? '4px' : '') }
      : { overflowY },
  })
  vm.runInContext(ALPHA_JS, ctx)
  return {
    html,
    head,
    body,
    store,
    notice: () => byId.get('alpha-notice') ?? null,
    style: () => head.children.find((c) => c.tagName === 'STYLE')?.textContent ?? '',
    clickClose: () => emit(byId.get('alpha-notice')._btn, 'click'),
    addEl: (id) => { const e = makeEl('div'); e.id = id; body.append(e); return e },
    markFailed: () => { html.dataset.failed = ''; notify(html) },
  }
}

test('the notice goes once, just before the last </body>', () => {
  const page = '<html><body><p>a</p></body></html>'
  const once = withNotice(page)
  assert.equal(once, `<html><body><p>a</p>${NOTICE_TAG}\n</body></html>`)
  assert.equal(withNotice(once), once)
})

test('a page with no </body> is refused', () => {
  assert.throws(() => withNotice('<html><p>a</p></html>'), /no <\/body>/)
})

test('alpha.ts CSS clears mobile thumb keys, settings gear and safe-area insets on phone screens', () => {
  const { style } = runAlpha({ classes: ['first'], dataset: { hud: 'wheel' }, elements: ['realm', 'first'] })
  const css = style()
  assert.match(css, /@media \(pointer: coarse\), \(max-width: 640px\)/)
  assert.match(css, /env\(safe-area-inset-top, 0px\)/)
  assert.match(css, /env\(safe-area-inset-bottom, 0px\)/)
  assert.match(css, /env\(safe-area-inset-left, 0px\)/)
  assert.match(css, /env\(safe-area-inset-right, 0px\)/)
  assert.match(css, /inset-block-end:\s*auto/)
  assert.match(css, /inset-inline-end:\s*calc\(max\(14px,\s*env\(safe-area-inset-right, 0px\) \+ 14px\) \+ 56px\)/)
  assert.match(css, /html:not\(\.first\)\[data-hud\] #alpha-notice/)
  assert.match(css, /html:is\(\.entry-going, \.map-open, \.map-dive, \.riding\) #alpha-notice/)
  assert.match(css, /body:has\(#realm \.sky:not\(\[hidden\]\), #first-credits:popover-open\) #alpha-notice/)
})

test('alpha.ts shows on the realm landing view and hides automatically once active gameplay starts', () => {
  const env = runAlpha({ classes: ['first'], dataset: { hud: 'wheel' }, elements: ['realm', 'first', 'over'] })
  assert.ok(env.notice(), 'notice mounts on the landing view')
  assert.equal(env.notice().hidden, false, 'notice is visible on the landing/first view')

  // Opening the 3D map picker hides it before entering play.
  env.html.classList.add('map-open')
  assert.equal(env.notice().hidden, true, 'notice hides while map picker is open')
  env.html.classList.remove('map-open')
  assert.equal(env.notice().hidden, false, 'notice returns if picker is cancelled back to first view')

  // Active gameplay starts (firstView.engage removes .first).
  env.html.classList.remove('first')
  assert.equal(env.notice().hidden, true, 'notice automatically hides once active gameplay starts')

  // Returning to the first view restores it unless dismissed.
  env.html.classList.add('first')
  assert.equal(env.notice().hidden, false, 'notice returns on landing view if never dismissed')
})

test('alpha.ts stays hidden on direct gameplay entry (?first=0) and stays visible on blog/404 pages', () => {
  const direct = runAlpha({ classes: [], dataset: { hud: 'wheel' }, elements: ['realm'] })
  assert.ok(direct.notice())
  assert.equal(direct.notice().hidden, true, 'direct gameplay starts with the notice hidden')

  const blog = runAlpha({ classes: [], dataset: {}, elements: [], overflowY: 'auto' })
  assert.ok(blog.notice(), 'blog page mounts the notice')
  assert.equal(blog.notice().hidden, false, 'blog page keeps the notice visible')
  assert.equal(blog.body.style.paddingBlockEnd, '104px', 'blog page reserves footer room for the notice')

  blog.clickClose()
  assert.equal(blog.notice().hidden, true, 'dismissing hides the notice')
  assert.equal(blog.store.get('zahynailo-alpha-notice'), 'dismissed-1')
  assert.equal(blog.body.style.paddingBlockEnd, '')
})

test('alpha.ts leaves on WebGPU failure screen (data-failed)', () => {
  const env = runAlpha({ classes: ['first'], dataset: { hud: 'wheel' }, elements: ['realm'] })
  assert.ok(env.notice()?.isConnected)
  env.markFailed()
  assert.equal(env.notice(), null, 'notice removes itself when data-failed is set')
})
