// startRealm and loadRealm never run in Node: their text is put into the realm's page. This module is checked with
// Node's globals, so what they use of the browser is named here. CARD below holds each element they ask for.
interface LaunchElement {
  value: string
  textContent: string
  focus(): void
  select(): void
  addEventListener(type: 'click', listener: () => void): void
  querySelector(selector: string): LaunchElement
}
declare const document: {
  documentElement: { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void }
  head: { insertAdjacentHTML(position: 'beforeend', html: string): void }
  createElement(tag: 'script'): object
  addEventListener(type: 'DOMContentLoaded', listener: () => void): void
  getElementById(id: string): LaunchElement
}
declare const navigator: { userAgent: string; onLine?: boolean; gpu?: { requestAdapter?: unknown }; clipboard: { writeText(text: string): Promise<void> } }
declare const location: { href: string; reload(): void }
declare const window: { villageLoading?: { fail(): void } }

// Run as a classic inline script so even browsers that cannot load the game can read the card.
function startRealm(preloads: string) {
  var root = document.documentElement
  var inApp = /\b(?:Twitter(?:Android)?|XApp|X\/\d|Reddit(?:App)?|Discord(?:App)?|Instagram|FBAN|FBAV)|;\s*wv\)/i.test(navigator.userAgent)
  var gpu = navigator.gpu
  var supported = !inApp && gpu && typeof gpu.requestAdapter === 'function' && 'noModule' in document.createElement('script')
  root.setAttribute('data-launch', supported ? 'ready' : inApp ? 'webview' : 'browser')
  if (supported) document.head.insertAdjacentHTML('beforeend', preloads)

  document.addEventListener('DOMContentLoaded', function () {
    var card = document.getElementById('public-fallback')
    var address = card.querySelector('input')
    var copy = card.querySelector('.copy')
    var status = card.querySelector('[role="status"]')
    address.value = location.href
    copy.addEventListener('click', function () {
      function manual() {
        address.focus()
        address.select()
        status.textContent = 'Copy the selected address and paste it into your browser.'
      }
      try {
        navigator.clipboard.writeText(address.value).then(function () {
          status.textContent = 'Link copied.'
        }, manual)
      } catch (_) { manual() }
    })
    card.querySelector('.retry').addEventListener('click', function () { location.reload() })
  })
}

// Dynamic import rejects for network, parse, linkage and evaluation failures.
// A transient 5xx on one chunk during a cold-edge burst poisons that chunk's entry in the page's
// ES module map, so one automatic reload (guarded by sessionStorage) heals first visits before
// showing the fallback card. What it reads from sessionStorage is taken for what it stored there itself, or nothing.
async function loadRealm(entry: string) {
  const root = document.documentElement
  if (root.getAttribute('data-launch') !== 'ready') return
  try {
    await import(entry)
  } catch (err) {
    try { console.error('loadRealm failed:', err) } catch {}
    if (err instanceof TypeError && (typeof navigator === 'undefined' || navigator.onLine !== false) && typeof sessionStorage !== 'undefined' && typeof location !== 'undefined') {
      try {
        const key = 'vw:load-retry'
        const prev: { entry: string; at: number } | null = JSON.parse(sessionStorage.getItem(key) || 'null')
        const now = Date.now()
        if (!prev || prev.entry !== entry || !(now - prev.at < 30000)) {
          sessionStorage.setItem(key, JSON.stringify({ entry, at: now }))
          location.reload()
          return
        }
      } catch {}
    }
    window.villageLoading?.fail()
    root.setAttribute('data-launch', 'load-error')
    document.getElementById('public-fallback-title').focus()
  }
}

const LOGO = '<img class="world-logo" src="/logo.png" width="869" height="136" alt="voxels.world">'
const CARD = `<main id="public-fallback" class="vw-fail" aria-labelledby="public-fallback-title">
  ${LOGO}
  <h2 id="public-fallback-title" tabindex="-1">Explore San Francisco</h2>
  <p data-launch-copy="webview">Open this page in your browser to play. In the app menu, choose “Open in browser” or copy the link below.</p>
  <p data-launch-copy="browser">This game needs WebGPU. Try an up-to-date Safari, Chrome or Edge. In an app, choose “Open in browser” from its menu.</p>
  <p data-launch-copy="load-error">The game files didn’t load. Check your connection and try again.</p>
  <noscript><p>Turn on JavaScript in your browser to play.</p></noscript>
  <label class="address">Game link <input type="url" readonly value="https://voxels.world/"></label>
  <div class="keys"><button class="main copy" type="button">Copy link</button><button class="main retry" type="button">Try again</button></div>
  <p role="status"></p>
</main>`

const STYLE = `<style>
html[data-launch="ready"] #public-fallback, #public-fallback [data-launch-copy], #public-fallback .copy, #public-fallback .retry,
html:not([data-launch="ready"]) body > :not(#public-fallback) { display: none !important; }
html[data-launch="webview"] #public-fallback [data-launch-copy="webview"],
html[data-launch="browser"] #public-fallback [data-launch-copy="browser"],
html[data-launch="load-error"] #public-fallback [data-launch-copy="load-error"] { display: block !important; }
html[data-launch="webview"] #public-fallback .copy, html[data-launch="browser"] #public-fallback .copy,
html[data-launch="load-error"] #public-fallback .retry { display: inline-block !important; }
html[data-launch="load-error"] #public-fallback .address, #public-fallback [role="status"]:empty,
html:not([data-launch]) #public-fallback .address, html:not([data-launch]) #public-fallback .keys { display: none; }
#public-fallback { background: #141922; max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); }
.world-logo { display: block; width: 232px; max-width: 100%; height: auto; }
#public-fallback h2 { font: 650 21px/1.3 system-ui, sans-serif; letter-spacing: normal; text-transform: none; }
#public-fallback h2:focus { outline: none; }
#public-fallback .keys button { flex: 1 1 100%; }
#public-fallback label { display: grid; gap: 4px; font-size: 14px; color: #cfd6df; }
#public-fallback input { box-sizing: border-box; width: 100%; min-height: 44px; padding: 8px; border: 1px solid #576475; border-radius: 6px; color: #e8ecf1; background: #10141a; font: inherit; user-select: text; -webkit-user-select: text; }
#public-fallback input:focus-visible { outline: 2px solid #8cc4ff; outline-offset: 2px; }
#public-fallback input::selection { background: #355a7d; color: #f1f6fc; }
</style>`

/** Gate the public realm before the parser requests engine/loader assets, leaving static guidance for browsers without JS. */
export function withPublicLaunch(html: string): string {
  const main = /<script type="module" src="([^"]+)"><\/script>/.exec(html)
  if (!main) throw new Error('public launch: realm page has no module entry')
  const preloads: string[] = []
  const entry = JSON.stringify(main[1]).replace(/</g, '\\u003c')
  const module = `<script type="module">(${loadRealm.toString()})(${entry})</script>`
  const page = html.replace(main[0], () => `${CARD}\n${module}`)
    .replace(/<div class="card"><h1>[^<]+<\/h1>/, `<div class="card"><h1>${LOGO}</h1>`)
    .replace(/<link rel="(?:modulepreload|preload)" [^>]+>/g, (link) => { preloads.push(link); return '' })
  const script = `(${startRealm.toString()})(${JSON.stringify(preloads.join('')).replace(/</g, '\\u003c')})`
  return page.replace('</head>', () => `${STYLE}\n<script>${script}</script>\n</head>`)
}
