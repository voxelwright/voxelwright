// Headless DOM & CSS hardware craft regression gate for the Bug Report Console (F8, #1380).
// Verifies desktop (58), mobile portrait kbd (59), mobile landscape kbd (60), always-present unlit milled LED
// grooves, full 7-theme Finish & Fittings inheritance (vw.hwBuild, #1351), and data-vx-modal-open="1".
//
//   node --test engine/test/feedback-craft.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { HARDWARE_BUILD_KEY, HARDWARE_PRESETS } from '../kit/src/core/hardware-theme.js'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
const feedbackSource = read('../page/feedback.ts')
const styleBlock = (/const STYLE = \/\* css \*\/ `([\s\S]*?)`\n/.exec(feedbackSource)?.[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
const kitCraftCss = read('../kit/css/hardware-craft.css').replace(/\/\*[\s\S]*?\*\//g, '')

function makeDomEnv() {
  const listeners = new Map()
  const storageMap = new Map()
  const localStorage = {
    getItem: (k) => storageMap.get(k) ?? null,
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
    clear: () => storageMap.clear(),
  }

  class ClassList {
    #set = new Set()
    add(...names) { for (const n of names) if (n) this.#set.add(n) }
    remove(...names) { for (const n of names) this.#set.delete(n) }
    toggle(name, force) {
      if (force === undefined) {
        if (this.#set.has(name)) { this.#set.delete(name); return false }
        this.#set.add(name); return true
      }
      if (force) this.#set.add(name)
      else this.#set.delete(name)
      return Boolean(force)
    }
    contains(name) { return this.#set.has(name) }
    get value() { return [...this.#set].join(' ') }
    set value(v) { this.#set = new Set(String(v).split(/\s+/).filter(Boolean)) }
  }

  let activeEl = null
  const datasetProxy = (el) => new Proxy({}, {
    get(_, prop) {
      const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
      return el.getAttribute(attr) ?? undefined
    },
    set(_, prop, val) {
      const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
      el.setAttribute(attr, String(val))
      return true
    },
    deleteProperty(_, prop) {
      const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())
      el.removeAttribute(attr)
      return true
    },
  })

  class El extends EventTarget {
    tagName
    children = []
    attributes = new Map()
    props = new Map()
    classList = new ClassList()
    parentElement = null
    hidden = false
    disabled = false
    inert = false
    tabIndex = 0
    type = ''
    value = ''
    placeholder = ''
    maxLength = 0
    alt = ''
    src = ''
    naturalWidth = 960
    naturalHeight = 540
    #text = ''
    #html = ''
    style = {
      setProperty: (k, v) => this.props.set(k, String(v)),
      getPropertyValue: (k) => this.props.get(k) ?? '',
    }
    constructor(tag) {
      super()
      this.tagName = tag.toUpperCase()
      this.dataset = datasetProxy(this)
    }
    get isConnected() {
      let cur = this
      while (cur.parentElement) cur = cur.parentElement
      return cur === doc.documentElement || cur === doc.head || cur === doc.body
    }
    get className() { return this.classList.value }
    set className(v) { this.classList.value = v }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent).join('')
      return this.#text
    }
    set textContent(v) {
      this.#text = String(v ?? '')
      this.children = []
    }
    get innerHTML() { return this.#html }
    set innerHTML(v) { this.#html = String(v ?? ''); this.children = [] }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          const t = new El('#text')
          t.#text = n
          t.parentElement = this
          this.children.push(t)
        } else if (n) {
          n.parentElement = this
          this.children.push(n)
        }
      }
    }
    replaceChildren(...nodes) { this.children = []; this.append(...nodes) }
    setAttribute(k, v) { this.attributes.set(k, String(v)) }
    getAttribute(k) { return this.attributes.get(k) ?? null }
    removeAttribute(k) { this.attributes.delete(k) }
    hasAttribute(k) { return this.attributes.has(k) }
    contains(target) {
      if (target === this) return true
      return this.children.some((c) => c.contains?.(target))
    }
    closest(sel) {
      const match = /^\[([\w-]+)="([^"]+)"\]$/.exec(sel)
      if (!match) return null
      return this.getAttribute(match[1]) === match[2] ? this : this.parentElement?.closest(sel) ?? null
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null }
    querySelectorAll(sel) {
      const out = []
      const walk = (node) => {
        for (const c of node.children) {
          if (matches(c, sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
    focus() { activeEl = this }
    blur() { if (activeEl === this) activeEl = null }
    click() { this.dispatchEvent(new Event('click', { bubbles: true })) }
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 225, right: 400, bottom: 225 } }
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()] }
  }

  function matchSimple(el, simple) {
    if (!el || el.tagName === '#TEXT') return false
    const tokens = simple.match(/(\.[\w-]+|\[[^\]]+\]|[a-zA-Z0-9_-]+)/g) ?? []
    if (!tokens.length) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) {
        if (!el.classList.contains(tok.slice(1))) return false
      } else if (tok.startsWith('[')) {
        const m = /^\[([\w-]+)(?:\$?="([^"]*)")?\]$/.exec(tok)
        if (!m) return false
        if (tok.includes('$=')) {
          if (!String(el.getAttribute(m[1]) ?? el[m[1]] ?? '').endsWith(m[2])) return false
        } else if (m[2] === undefined ? !el.hasAttribute(m[1]) : el.getAttribute(m[1]) !== m[2]) {
          return false
        }
      } else if (el.tagName !== tok.toUpperCase()) {
        return false
      }
    }
    return true
  }

  function matches(el, sel) {
    if (!el || el.tagName === '#TEXT') return false
    for (const part of sel.split(',').map((s) => s.trim())) {
      const chain = part.split(/\s+/).filter(Boolean)
      if (!chain.length || !matchSimple(el, chain[chain.length - 1])) continue
      let cur = el.parentElement
      let ok = true
      for (let i = chain.length - 2; i >= 0; i--) {
        while (cur && !matchSimple(cur, chain[i])) cur = cur.parentElement
        if (!cur) { ok = false; break }
        cur = cur.parentElement
      }
      if (ok) return true
    }
    return false
  }

  const doc = new EventTarget()
  doc.documentElement = new El('html')
  doc.head = new El('head')
  doc.body = new El('body')
  doc.documentElement.append(doc.head, doc.body)
  doc.createElement = (tag) => new El(tag)
  doc.querySelector = (sel) => doc.documentElement.querySelector(sel)
  doc.querySelectorAll = (sel) => doc.documentElement.querySelectorAll(sel)
  Object.defineProperty(doc, 'activeElement', { get: () => activeEl, configurable: true })

  const state = {
    coarse: false,
    landscape: false,
    innerWidth: 1280,
    innerHeight: 720,
  }
  const vv = Object.assign(new EventTarget(), { width: 1280, height: 720, offsetTop: 0, offsetLeft: 0, scale: 1 })
  const matchMedia = (q) => ({
    get matches() {
      if (q.includes('pointer: coarse') && q.includes('orientation: landscape')) return state.coarse && state.landscape
      if (q.includes('pointer: coarse')) return state.coarse
      return false
    },
  })
  const win = Object.assign(new EventTarget(), {
    visualViewport: vv,
    localStorage,
    matchMedia,
    get innerWidth() { return state.innerWidth },
    get innerHeight() { return state.innerHeight },
  })
  const addWinListener = (t, fn) => {
    win.addEventListener(t, fn)
    listeners.set(fn, t)
  }
  const removeWinListener = (t, fn) => win.removeEventListener(t, fn)

  return { El, doc, win, vv, state, localStorage, matchMedia, addWinListener, removeWinListener }
}

test('CSS removes legacy slate/blue chrome and preserves 16px note well & modal HUD isolation', () => {
  assert.doesNotMatch(styleBlock, /#3b82f6|ring-blue|slate-|#ff4fa0|transition\s*:\s*all/i)
  assert.match(styleBlock, /html\[data-vx-modal-open="1"\][^\{]*#minimap[\s\S]*?opacity:\s*0\s*!important;\s*visibility:\s*hidden\s*!important;/s)
  assert.match(styleBlock, /textarea\.fb-text\s*\{[^}]*font-size:\s*16px;/s)
  assert.match(styleBlock, /textarea\.fb-text:focus\s*\{[^}]*border-color:\s*var\(--_verm\)/s)
  assert.match(styleBlock, /\[data-panel="feedback"\]:where\(\[data-vx-enclosure="smoke-poly"\],\s*\[data-vx-enclosure="jade-poly"\],\s*\[data-vx-enclosure="purple-poly"\]\)\s+\.fb-card\s*\{[^}]*background:\s*linear-gradient\([^;]*var\(--vx-craft-resin-lo\)\);[^}]*backdrop-filter:\s*blur\(/s)
})

test('CSS covers desktop (58), mobile portrait kbd (59), and mobile landscape kbd (60) hardware rules', () => {
  // Desktop: close key hidden on desktop, slimmed category switches with bottom milled LED groove, Esc/Enter keycaps
  assert.match(styleBlock, /\.fb-close\.vx-craft-key\s*\{[^}]*display:\s*none;/s)
  assert.match(styleBlock, /\.fb-cats\s+\.vx-craft-key\s*\{[^}]*min-block-size:\s*35px;/s)
  assert.match(styleBlock, /\.vx-craft-led\s*\{[^}]*background:\s*linear-gradient\(#0c0d11/s)
  assert.match(styleBlock, /\.vx-craft-key\[aria-pressed="true"\]\s*>\s*\.vx-craft-led::after\s*\{[^}]*opacity:\s*var\(--vx-craft-power/s)
  // Mobile portrait kbd (59): 56px thumbnail bar, 3-col category row with vertical milled LED slits
  assert.match(styleBlock, /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*portrait\)\s*\{[\s\S]*?\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-shot-wrap\s*\{[^}]*height:\s*56px;/s)
  assert.match(styleBlock, /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*portrait\)\s*\{[\s\S]*?\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-cats\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/s)
  assert.match(styleBlock, /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*portrait\)\s*\{[\s\S]*?\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-cats\s+\.vx-craft-led\s*\{[^}]*inline-size:\s*3px;/s)
  const portraitBlock = /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*portrait\)\s*\{([\s\S]*?)@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*landscape\)/s.exec(styleBlock)?.[1] ?? ''
  assert.match(portraitBlock, /\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-groove\.g2\s*\{[^}]*display:\s*none;/s)
  assert.match(portraitBlock, /\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-status\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*order:\s*1;/s)
  assert.match(portraitBlock, /\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-meta\s*\{[^}]*grid-column:\s*1;/s)
  assert.match(portraitBlock, /\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-row\s*\{[^}]*grid-column:\s*2;/s)
  // Mobile landscape kbd (60): 2-row hardware toolbar anchored to visualViewport with dark PBT switches + sole SEND keycap
  assert.match(styleBlock, /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*landscape\)\s*\{[\s\S]*?\[data-panel="feedback"\]\[data-vx-kbd="1"\]\s+\.fb-cats\s+\.vx-craft-key\s*\{[^}]*text-transform:\s*uppercase;/s)
  assert.doesNotMatch(
    /@media\s*\(pointer:\s*coarse\)\s*and\s*\(orientation:\s*landscape\)\s*\{([\s\S]*)$/.exec(styleBlock)?.[1] ?? '',
    /\.fb-cats button\.on\s*\{[^}]*--_verm-hi/,
    'landscape category switches must stay dark PBT so SEND stays the sole Vermilion primary keycap',
  )
  // Kit stylesheet includes hardware-craft rules
  assert.ok(kitCraftCss.includes('.vx-craft-deck') && kitCraftCss.includes('.vx-craft-plate') && kitCraftCss.includes('.vx-craft-led'))
})

test('live feedbackUi builds hardware craft DOM, inherits all 7 Finish & Fittings presets, and drives desktop + mobile kbd states', async () => {
  const env = makeDomEnv()
  const globals = {
    window: env.win,
    document: env.doc,
    HTMLElement: env.El,
    localStorage: env.localStorage,
    matchMedia: env.matchMedia,
    addEventListener: env.addWinListener,
    removeEventListener: env.removeWinListener,
    get innerWidth() { return env.state.innerWidth },
    get innerHeight() { return env.state.innerHeight },
  }
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, desc] of Object.entries(Object.getOwnPropertyDescriptors(globals))) {
    Object.defineProperty(globalThis, k, { ...desc, configurable: true })
  }

  try {
    const { feedbackUi } = await import('../page/feedback.ts')
    const over = env.doc.createElement('div')
    over.id = 'over'
    const minimap = env.doc.createElement('div')
    minimap.id = 'minimap'
    env.doc.body.append(minimap, over)

    const trace = {
      sessionId: 's-craft',
      keyframes: Array.from({ length: 150 }, (_, i) => ({ pose: [52121.3, 29.6, 66337.3 + i * 0.01], mode: 'foot' })),
      anomalies: [],
    }
    const hud = {
      panel: (name) => {
        const d = env.doc.createElement('div')
        d.dataset.panel = name
        over.append(d)
        return d
      },
      notice: () => {},
      line: { take: () => {} },
    }
    const input = { device: 'keys', push: () => () => {}, always: () => () => {} }
    const recorder = {
      feedbackEndpoint: '/api/feedback',
      snapshotSync: () => trace,
      captureCanvas: async () => 'data:image/png;base64,iVBORw0KGgo=',
      pickAt: async () => ({ geo: { tile: '0/208_265', latLon: [37.799172, -122.408384], street: 'Columbus Ave' } }),
      submitFeedback: async () => ({ sent: true, id: 'fb-1' }),
      report: async () => ({ sent: true, id: 'fb-1', payload: trace }),
    }

    const ui = feedbackUi({ hud, input, recorder })
    const panel = env.doc.querySelector('[data-panel="feedback"]')
    assert.ok(panel, 'feedback panel mounted')
    assert.equal(panel.getAttribute('data-vx-surface'), 'hardware')
    assert.ok(env.doc.querySelector('link[href$="voxelmorphism.css"]'), 'voxelmorphism.css stylesheet linked')

    const card = panel.querySelector('.fb-card')
    const plate = panel.querySelector('.fb-plate')
    assert.ok(card.classList.contains('vx-craft-deck'))
    assert.ok(plate.classList.contains('vx-craft-plate'))
    assert.equal(panel.querySelectorAll('.fb-bolt').length, 0, 'clean enclosure has no corner bolt clutter')
    assert.equal(panel.querySelectorAll('.fb-groove').length, 2, 'two milled horizontal divider grooves')

    // All 7 Finish & Fittings presets propagate live via vw.hwBuild and storage event
    await ui.open()
    assert.equal(env.doc.documentElement.dataset.vxModalOpen, '1')
    assert.equal(minimap.closest('[inert]') ?? minimap.parentElement?.inert ? true : minimap.inert, true)

    for (const [id, { build }] of Object.entries(HARDWARE_PRESETS)) {
      env.localStorage.setItem(HARDWARE_BUILD_KEY, JSON.stringify(build))
      env.win.dispatchEvent(Object.assign(new Event('storage'), { key: HARDWARE_BUILD_KEY }))
      assert.equal(panel.getAttribute('data-vx-enclosure'), build.enclosure, `${id} enclosure`)
      assert.equal(panel.getAttribute('data-vx-keycap-material'), build.keycapMaterial, `${id} keycapMaterial`)
      assert.equal(panel.getAttribute('data-vx-lighting-mode'), build.lightingMode, `${id} lightingMode`)
      assert.equal(panel.getAttribute('data-vx-hardware-finish'), build.hardwareFinish, `${id} hardwareFinish`)
      assert.equal(panel.style.getPropertyValue('--vx-craft-led'), build.lightingColor, `${id} led color`)
      assert.equal(panel.style.getPropertyValue('--vx-craft-brightness'), String(build.lightingBrightness), `${id} brightness`)
    }

    // Header + always-present unlit LED grooves on category switches + Esc/Enter keycaps
    assert.equal(panel.querySelector('h2').textContent, 'Report what looks off')
    assert.match(panel.querySelector('.fb-hint-full').textContent, /^F8 · CANVAS \+ 30s CAPTURED$/)
    assert.equal(panel.querySelector('.fb-hint-kbd').textContent, '30s')
    assert.equal(panel.querySelector('.fb-hint-land').textContent, '30s CAPTURED')

    const catButtons = panel.querySelectorAll('.fb-cats button')
    assert.equal(catButtons.length, 3)
    assert.deepEqual(
      catButtons.map((b) => b.textContent),
      ['This spot looks wrong', 'Bug / glitch', 'Request a place / feature'],
    )
    for (const b of catButtons) {
      assert.ok(b.classList.contains('vx-craft-key'))
      assert.equal(b.getAttribute('aria-pressed'), 'false')
      assert.ok(b.querySelector('.vx-craft-cap .vx-craft-legend .fb-cat-txt'))
      assert.ok(b.querySelector('.vx-craft-led'), 'always-present unlit LED groove')
    }
    catButtons[0].click()
    assert.equal(catButtons[0].getAttribute('aria-pressed'), 'true')
    assert.equal(catButtons[1].getAttribute('aria-pressed'), 'false')
    assert.ok(catButtons[1].querySelector('.vx-craft-led'), 'inactive switch retains dark unlit LED groove')

    const cancelBtn = panel.querySelector('.fb-cancel')
    const sendBtn = panel.querySelector('button.go')
    assert.ok(cancelBtn.classList.contains('vx-craft-key'))
    assert.equal(cancelBtn.querySelector('.fb-esc').textContent, 'Esc')
    assert.equal(cancelBtn.querySelector('.vx-craft-legend').textContent, 'Cancel')
    assert.equal(sendBtn.dataset.vxKind, 'main')
    assert.equal(sendBtn.querySelector('.fb-enter').textContent, 'Enter')
    assert.equal(sendBtn.querySelector('.vx-craft-legend').textContent, 'Send report')

    catButtons[2].click()
    assert.equal(sendBtn.querySelector('.vx-craft-legend').textContent, 'Send request')
    assert.ok(sendBtn.querySelector('.vx-craft-cap'), 'updating send label preserves cap DOM')

    // Mobile Portrait keyboard-open (59)
    env.state.coarse = true
    env.state.landscape = false
    env.state.innerWidth = 390
    env.state.innerHeight = 750
    env.vv.width = 390
    env.vv.height = 380
    env.vv.offsetTop = 24
    panel.querySelector('textarea.fb-text').focus()
    env.vv.dispatchEvent(new Event('resize'))
    assert.equal(env.doc.documentElement.dataset.vxKbd, '1')
    assert.equal(panel.dataset.vxKbd, '1')
    assert.equal(panel.style.getPropertyValue('--fb-top'), '24px')
    assert.equal(panel.style.getPropertyValue('--fb-height'), '380px')
    assert.equal(panel.querySelector('.fb-meta-short').textContent, 'COLUMBUS AVE · 150f')
    assert.equal(sendBtn.querySelector('.vx-craft-legend').textContent, 'Send request')

    // Mobile Landscape keyboard-open (60)
    env.state.landscape = true
    env.state.innerWidth = 844
    env.state.innerHeight = 335
    env.vv.width = 844
    env.vv.height = 85
    env.vv.offsetTop = 0
    env.vv.dispatchEvent(new Event('resize'))
    assert.equal(env.doc.documentElement.dataset.vxKbd, '1')
    assert.equal(sendBtn.querySelector('.vx-craft-legend').textContent, 'SEND')
    assert.ok(sendBtn.querySelector('.vx-craft-cap'), 'landscape SEND keeps sculpted primary cap')

    // Close cleans up modal & keyboard state
    ui.close()
    assert.equal(ui.isOpen, false)
    assert.equal(env.doc.documentElement.dataset.vxModalOpen, undefined)
    assert.equal(env.doc.documentElement.dataset.vxKbd, undefined)
    assert.equal(minimap.inert, false)
  } finally {
    for (const [k, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
  }
})

test('owner-only Address now toggle retries capabilities after error, surfaces honest urgent notices, and warns on downgrade (#2556)', async () => {
  const env = makeDomEnv()
  const fetchCalls = []
  let failFirstCap = true
  let capResponse = { ok: true, owner: true, urgentWebhook: true }
  const fakeFetch = async (url) => {
    fetchCalls.push(String(url))
    if (failFirstCap) {
      failFirstCap = false
      throw new Error('offline')
    }
    return { ok: true, json: async () => capResponse }
  }
  const globals = {
    window: env.win,
    document: env.doc,
    HTMLElement: env.El,
    localStorage: env.localStorage,
    matchMedia: env.matchMedia,
    fetch: fakeFetch,
    addEventListener: env.addWinListener,
    removeEventListener: env.removeWinListener,
    get innerWidth() { return env.state.innerWidth },
    get innerHeight() { return env.state.innerHeight },
  }
  const previous = new Map(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  for (const [k, desc] of Object.entries(Object.getOwnPropertyDescriptors(globals))) {
    Object.defineProperty(globalThis, k, { ...desc, configurable: true })
  }

  try {
    const { feedbackUi } = await import('../page/feedback.ts')
    const over = env.doc.createElement('div')
    over.id = 'over'
    env.doc.body.append(over)

    const notices = []
    const submitted = []
    let serverHonorsUrgent = true
    const trace = {
      sessionId: 's-urgent',
      keyframes: [{ pose: [52121.3, 29.6, 66337.3], mode: 'foot' }],
      anomalies: [],
    }
    const hud = {
      panel: (name) => {
        const d = env.doc.createElement('div')
        d.dataset.panel = name
        over.append(d)
        return d
      },
      notice: (msg) => notices.push(msg),
      line: { take: () => {} },
    }
    const input = { device: 'keys', push: () => () => {}, always: () => () => {} }
    const recorder = {
      feedbackEndpoint: '/api/feedback',
      snapshotSync: () => trace,
      captureCanvas: async () => 'data:image/png;base64,iVBORw0KGgo=',
      pickAt: async () => ({ geo: { tile: '0/208_265', latLon: [37.799, -122.408], street: 'Columbus Ave' } }),
      submitFeedback: async (payload) => {
        submitted.push(payload)
        return { sent: true, id: `fb-urgent-${submitted.length}`, urgent: serverHonorsUrgent && Boolean(payload.feedback.urgent) }
      },
      report: async () => ({ sent: true, id: 'fb-urgent-1', payload: trace }),
    }

    const ui = feedbackUi({ hud, input, recorder })
    const panel = env.doc.querySelector('[data-panel="feedback"]')
    const urgentBtn = panel.querySelector('.fb-urgent')
    assert.ok(urgentBtn, 'urgent toggle exists')
    assert.equal(urgentBtn.hidden, true, 'hidden before open (zero requests before F8)')
    assert.equal(fetchCalls.length, 0, 'no capabilities request during boot')

    // First open hits transient network error -> toggle stays hidden, next open retries (L2)
    await ui.open('first try')
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(fetchCalls.length, 1)
    assert.equal(urgentBtn.hidden, true)
    ui.close()

    // Second open retries capabilities -> succeeds -> toggle unhides
    await ui.open('crash repro')
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(fetchCalls.length, 2)
    assert.equal(urgentBtn.hidden, false, 'owner with webhook sees Address now toggle')
    assert.equal(urgentBtn.getAttribute('aria-pressed'), 'false')

    urgentBtn.click()
    assert.equal(urgentBtn.getAttribute('aria-pressed'), 'true')
    panel.querySelector('button.go').click()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].feedback.urgent, true)
    assert.match(notices[0], /Urgent triage requested/)

    // Reopening caches successful capabilities and resets urgent toggle; expired session warns clearly (L1)
    serverHonorsUrgent = false
    await ui.open('expired session report')
    assert.equal(fetchCalls.length, 2, 'successful capabilities cached for session')
    assert.equal(urgentBtn.getAttribute('aria-pressed'), 'false')
    urgentBtn.click()
    panel.querySelector('button.go').click()
    await new Promise((r) => setTimeout(r, 10))
    assert.match(notices[1], /urgent skipped/i)
    ui.close()
  } finally {
    for (const [k, desc] of previous) {
      if (desc) Object.defineProperty(globalThis, k, desc)
      else delete globalThis[k]
    }
  }
})
