// A first visit gets the same graphics tier every time on one machine (#943).
//
// Boots the San Francisco page N times as a first visit (a fresh Chrome and storage, no `webdriver` flag, so the boot
// GPU probe runs as it does for a player) and prints the tier the page detected and what the probe read each time.
// With `--beside M` it then boots M more with a second page drawing beside each one (the city at its arrival, or with
// `--drive` driven in, as another check or tab would). Fails when the tiers differ.
//
//   node test/tier-repeat.mjs --dist <built SF folder> [--boots 8] [--beside 4] [--profile desktop|desktop-ultrawide]
//                             [--drive] [--code <engine folder>] [--json file] [--headed] [--wait seconds]
//
// Takes a turn on the GPU and then every turn (kit.mjs `quiet`), as the play gate does, so that no other lane's run
// draws beside a boot except the second page this script opens itself.
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, CHROME, has, here, holders, launchChrome, quiet, turn } from './kit.mjs'

const PROFILES = {
  'desktop-ultrawide': { viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
}
const profileName = arg('profile', 'desktop')
const alone = Number(arg('boots', '8')), beside = has('beside') ? Number(arg('beside', '4')) : 0
if (!PROFILES[profileName]) { console.error(`--profile is one of ${Object.keys(PROFILES).join(', ')}`); process.exit(1) }

const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`FAILED: nothing was booted\n  ${join(dist, 'sf', 'index.html')} is missing: pass --dist <built SF folder>`); process.exit(3) }
const { overlay } = await import('./sf-overlay.mjs')
const site = await overlay(dist, resolve(arg('code', here)))
const address = `${site.url}/sf/index.html`

const giveBack = await turn()
const giveQuiet = await quiet({ within: Number(arg('wait', '600')) * 1000 })
const peers = () => holders().filter((h) => h.pid !== process.pid).map((h) => `pid ${h.pid} (${h.what})`)
const peersAtStart = peers()

const arrived = () => document.documentElement?.dataset?.failed === '1' || Boolean(globalThis.engine?.graphics?.resolution?.detected)
/** One first visit: what the page detected, and what its probe read. */
async function boot(context, label) {
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 160)))
  const said = []
  page.on('console', (m) => { if (said.length < 12 && /probe|GPU|lost|error|warn/i.test(m.text())) said.push(m.text().slice(0, 140)) })
  page.on('crash', () => errors.push('the page crashed'))
  await page.goto(address)
  try {
    await page.waitForFunction(arrived, null, { timeout: 240_000 })
  } catch (e) {
    const state = await page.evaluate(() => ({ text: document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 200), engine: Boolean(globalThis.engine), probe: Boolean(globalThis.__vwProbe), boot: Boolean(globalThis.__vwBoot) })).catch((err) => String(err).slice(0, 200))
    throw new Error(`${label}: no tier in 240 s (${JSON.stringify(state)}; page errors: ${errors.join(' | ') || 'none'}; console: ${said.join(' | ') || 'none'})`)
  }
  const got = await page.evaluate(() => {
    const e = globalThis.engine, r = e?.graphics?.resolution ?? {}, p = globalThis.__vwProbe ?? null, boot = globalThis.__vwBoot ?? null
    const round = (xs) => (xs ?? []).map((x) => Math.round(x * 100) / 100)
    return {
      failed: document.documentElement.dataset.failed === '1',
      detected: r.detected ?? null, preset: e?.graphics?.preset ?? null, probed: e?.graphics?.autoDetect?.probed ?? null,
      rates: e?.graphics?.autoDetect?.rates ?? null,
      cached: (() => { try { return localStorage.getItem('village.autodetect') } catch { return null } })(),
      probe: p && { wallMs: p.wallMs, rawMarch: p.rawMarchMpMs, rawBw: p.rawBwMpMs, march: round(p.marchSamples), bw: round(p.bwSamples), marchWarm: round(p.marchWarm), bwWarm: round(p.bwWarm), marchReps: p.marchReps, bwReps: p.bwReps, fenceMs: p.fenceMs, noisy: p.noisy ?? null, attempts: p.attempts ?? null, spread: p.spread },
      boot,
      window: [innerWidth, innerHeight], dpr: devicePixelRatio, refreshHz: r.refreshHz ?? null, targetFps: r.target ?? null, canvas: (() => { const c = document.querySelector('canvas'); return c ? [c.width, c.height] : null })(),
    }
  })
  return { label, page, errors, ...got }
}

const rows = []
const say = (r) => {
  const p = r.probe
  console.log(`${r.label}: ${r.detected} (boot decided ${r.boot?.tier ?? '-'})${r.probed ? '' : ' (not probed)'} ${r.window?.join('x')}@${r.dpr} canvas ${r.canvas?.join('x')} ${r.refreshHz}Hz boot display ${r.boot ? `${r.boot.display.cssWidth}x${r.boot.display.cssHeight}@${r.boot.display.dpr}` : '-'} [${r.boot?.breakdown?.join(', ')}]  rates ${r.rates ? `march ${r.rates.marchMpMs.toFixed(2)} bw ${r.rates.bwMpMs.toFixed(2)}` : '-'}${p ? `  raw ${p.rawMarch.toFixed(2)}/${p.rawBw.toFixed(2)} ms/MP  march warm [${p.marchWarm.join(' ')}] [${p.march.join(' ')}] x${p.marchReps}  bw warm [${p.bwWarm.join(' ')}] [${p.bw.join(' ')}] x${p.bwReps}  fence ${p.fenceMs} ms  ${p.wallMs} ms  spread ${p.spread}${p.noisy ? ' NOISY' : ''} rounds ${p.attempts}` : ''}`)
}
let code = 1
try {
  const launch = () => launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled'] })
  for (let i = 1; i <= alone; i++) {
    const browser = await launch()
    try {
      const context = await browser.newContext({ ...PROFILES[profileName], bypassCSP: true })
      const r = await boot(context, `alone ${i}/${alone}`)
      rows.push({ ...r, page: undefined, beside: false }); say(r)
    } finally { await browser.close().catch(() => {}) }
  }
  for (let i = 1; i <= beside; i++) {
    const browser = await launch()
    try {
      // The other page first: the city, driven in and drawing, as another check or tab does.
      const other = await (await browser.newContext({ ...PROFILES[profileName], bypassCSP: true })).newPage()
      await other.goto(address)
      await other.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine.explore), null, { timeout: 180_000 })
      console.log('  (the other page is up and drawing)')
      if (has('drive')) {
        await other.evaluate(() => void globalThis.engine.explore.go())
        await other.waitForFunction(() => globalThis.engine.explore.state === 'in', null, { timeout: 90_000 })
        console.log('  (the other page is driving in the city)')
      }
      const r = await boot(await browser.newContext({ ...PROFILES[profileName], bypassCSP: true }), `beside ${i}/${beside}`)
      rows.push({ ...r, page: undefined, beside: true }); say(r)
    } finally { await browser.close().catch(() => {}) }
  }
  // The tier the boot decided and the one the page holds a moment later (a re-evaluation can move it): both must repeat.
  const tiers = (list) => [...new Set(list.flatMap((r) => [r.detected, r.boot?.tier ?? r.detected]))]
  const aloneTiers = tiers(rows.filter((r) => !r.beside)), besideTiers = tiers(rows.filter((r) => r.beside)), allTiers = tiers(rows)
  const peersNow = peers().filter((p) => !peersAtStart.includes(p))
  const bad = rows.filter((r) => r.failed || !r.detected || r.errors?.length)
  console.log(`tier-repeat: ${profileName}: alone ${aloneTiers.join(',') || '-'} (${alone} boots), beside ${besideTiers.join(',') || '-'} (${beside} boots)${peersNow.length ? `; other turns held meanwhile: ${peersNow.join(', ')}` : ''}`)
  if (arg('json', '')) writeFileSync(resolve(arg('json', '')), JSON.stringify({ profile: profileName, rows }, null, 2))
  if (bad.length) console.log(`FAILED: ${bad.length} boot(s) did not report a tier: ${bad.map((r) => r.label).join(', ')}`)
  else if (allTiers.length > 1) console.log(`FAILED: one machine detected ${allTiers.join(' and ')} as a first visit (alone: ${aloneTiers.join(',')}; beside: ${besideTiers.join(',') || '-'})`)
  else { console.log(`ok: ${rows.length} first-visit boots, all detected ${allTiers[0]}`); code = 0 }
} catch (e) {
  console.log(`FAILED: ${e?.message ?? e}`)
} finally {
  site.stop?.()
  giveQuiet?.(); giveBack()
}
process.exit(code)
