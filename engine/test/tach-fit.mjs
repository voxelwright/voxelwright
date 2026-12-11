// The desk tachometer's read-outs fit their bay (#1378), measured in a real browser with the page's own markup and CSS:
// the gear, the speed and the unit word ("188", "R", "KM/H") are drawn inside the stepped recess (tachometer.ts BAY),
// none overlaps another, and the bezel is 160 to 184 px across at 1920 x 1080. The node checks (driving-hud.mjs) hold
// the drawing's numbers; only a browser lays out the type, so only this sees a word that spills over the dial's edge.
// CPU Chromium, no GPU and no realm: a few seconds.
//   node test/tach-fit.mjs
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { serve } from './kit.mjs'

const indexHtml = readFileSync(join(import.meta.dirname, '..', 'page', 'index.html'), 'utf8')
const pageCss = [...indexHtml.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n')

const HARNESS = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/kit/voxelmorphism.css">
<style>${pageCss}</style>
<style>body { margin: 0; background: #556; } #rig { position: fixed; inset: 0; } #rig [data-panel="drive-hud"] { display: flex; }</style>
</head><body><div id="rig"><div data-panel="drive-hud"></div></div>
<script type="module">
  import { driveReadout } from '/page/living.ts'
  import { hudScaleFor } from '/page/hud-shell.ts'
  const panel = document.querySelector('[data-panel="drive-hud"]')
  // (The rig wears the zoom the page gives #over at this size: hud-scale.)
  document.getElementById('rig').style.zoom = String(hudScaleFor(innerWidth, innerHeight, 1, true))
  let unit = 'mph'
  const storage = { getItem: (k) => (k === 'vw.speedUnit' ? unit : null) }
  let ui = null
  window.__show = async (state) => {
    unit = state.unit
    ui = driveReadout(panel, { storage, events: null, still: () => true })
    ui.update(state.kmh, state.gear, state.rpm, false, 1, false, 0)
    await document.fonts.ready
    const bay = panel.querySelector('.tc-bay'), face = bay.ownerSVGElement
    const toSvg = face.getScreenCTM().inverse()
    const pt = face.createSVGPoint()
    const inBay = (x, y) => { pt.x = x; pt.y = y; const p = pt.matrixTransform(toSvg); return bay.isPointInFill(p) }
    const ctx = document.createElement('canvas').getContext('2d')
    // Each read-out's ink: the advance from a Range over its text, and the glyphs' own height from the canvas's measure
    // of the same font (the Range's box is the font's full ascent and descent, much taller than figures and capitals).
    const ink = (sel) => {
      const el = panel.querySelector(sel), cs = getComputedStyle(el)
      const range = document.createRange(); range.selectNodeContents(el)
      const r = range.getBoundingClientRect()
      const ls = parseFloat(cs.letterSpacing) || 0
      ctx.font = cs.font; ctx.letterSpacing = ls + 'px'
      const m = ctx.measureText(el.textContent)
      const k = r.height / (m.fontBoundingBoxAscent + m.fontBoundingBoxDescent)
      const base = r.top + m.fontBoundingBoxAscent * k
      return { text: el.textContent, left: Math.min(r.left, r.left - m.actualBoundingBoxLeft * k), right: Math.max(r.right - ls, r.left + m.actualBoundingBoxRight * k), top: base - m.actualBoundingBoxAscent * k, bottom: base + m.actualBoundingBoxDescent * k }
    }
    const boxes = ['.dh-gear', '.dh-spd', '.dh-unit'].map(ink)
    const out = []
    for (const b of boxes) {
      const pts = [[b.left, b.top], [b.right, b.top], [b.left, b.bottom], [b.right, b.bottom], [(b.left + b.right) / 2, b.top], [(b.left + b.right) / 2, b.bottom], [b.left, (b.top + b.bottom) / 2], [b.right, (b.top + b.bottom) / 2]]
      const outside = pts.filter(([x, y]) => !inBay(x, y))
      if (outside.length) out.push(b.text + ' leaves the bay at ' + outside.map(([x, y]) => { pt.x = x; pt.y = y; const p = pt.matrixTransform(toSvg); return '(' + p.x.toFixed(1) + ', ' + p.y.toFixed(1) + ')' }).join(' '))
    }
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) out.push(a.text + ' overlaps ' + b.text)
    }
    const faceBox = face.getBoundingClientRect()
    return { faults: out, faceCss: faceBox.width }
  }
  window.__ready = true
</script></body></html>`

const CASES = [
  { name: 'MPH, 0 in neutral', unit: 'mph', kmh: 0, gear: 0, rpm: 0.12 },
  { name: 'MPH, 88 in 4th', unit: 'mph', kmh: 141.6, gear: 4, rpm: 0.6 },
  { name: 'MPH, 188 in 6th', unit: 'mph', kmh: 302.6, gear: 6, rpm: 0.9 },
  { name: 'KM/H, 188 in 6th', unit: 'kmh', kmh: 188, gear: 6, rpm: 0.9 },
  { name: 'KM/H, 288 in 5th', unit: 'kmh', kmh: 288, gear: 5, rpm: 0.95 },
  { name: 'KM/H, 12 in reverse', unit: 'kmh', kmh: 12, gear: -1, rpm: 0.3 },
]

const server = await serve()
const browser = await chromium.launch({ headless: true })
let failed = 0
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  page.on('pageerror', (e) => { console.error('pageerror:', e); failed++ })
  await page.route('**/__tach-fit__', (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HARNESS }))
  await page.goto(`${server.url}/__tach-fit__`)
  await page.waitForFunction(() => window.__ready === true)
  const { R_BEZEL } = await import('../page/tachometer.ts')
  for (const c of CASES) {
    const res = await page.evaluate((c) => window.__show(c), c)
    if (res.faults.length) { failed++; console.log(`FAIL ${c.name}: ${res.faults.join('; ')}`) }
    else console.log(`ok   ${c.name}: gear, speed and unit inside the bay, apart`)
    if (c === CASES[0]) {
      const bezel = res.faceCss * (R_BEZEL / 100)
      if (bezel >= 160 && bezel <= 184) console.log(`ok   the bezel is ${bezel.toFixed(1)} px across at 1920 x 1080`)
      else { failed++; console.log(`FAIL the bezel is ${bezel.toFixed(1)} px across at 1920 x 1080, not 160 to 184`) }
    }
  }
} finally {
  await browser.close()
  server.stop()
}
console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
