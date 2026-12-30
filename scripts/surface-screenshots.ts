#!/usr/bin/env node
// Capture Voxelwright Game + Studio surfaces across desktop, mobile-portrait, and mobile-landscape,
// build a filterable HTML gallery, and optionally compress (WebP Q92) + zip under 50 MB.
import { spawn, execFileSync } from 'node:child_process'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { Browser, Page } from 'playwright'
import type { PageEngine } from './typescript/page-globals.ts'

/** The screens a picture is taken on. */
type Viewport = 'desktop' | 'mobile-portrait' | 'mobile-landscape'

/** One saved picture: which half of the pack and which screen it belongs to, where it lies, and its size. */
interface SavedShot {
  group: string
  vp: string
  file: string
  /** Its path from the folder of pictures. */
  rel: string
  w: number
  h: number
  bytes: number
  fullPath: string
}

/** Where the Studio surfaces are served; null where the build or its assets are missing. */
interface StudioUrls {
  sfStudioUrl: string | null
  wbUrl: string | null
  podiumUrl: string | null
  audioUrl: string | null
  /** What the page needs after the `#` to reach the bridge. */
  studioHash: string
}

/** The police with the call this file makes and the page does not have: the page's own is `clear`. */
type PoliceAsked = NonNullable<PageEngine['police']> & { clearWanted?(): void }

/** The page's race, as far as this file uses it: `PageEngine` does not describe it. */
type RaceAsked = { leave?(): void } | null | undefined

/** A request of the Studio over its socket, as far as the stand-in answers it. Only the Studio's own bridge calls it. */
interface StudioRequest { _tag: string; id: string; tag: string; payload?: { threadId?: string } }

const here = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(here, '../../../..')
const ENGINE = join(REPO, 'engine')

const { values } = parseArgs({
  allowNegative: true,
  options: {
    out: { type: 'string', default: '/tmp/vw-surface-pack' },
    only: { type: 'string', default: 'all' },
    viewports: { type: 'string', default: 'desktop,mobile-portrait,mobile-landscape' },
    'sf-dist': { type: 'string', default: '/tmp/sf-qa-cur' },
    'podium-dist': { type: 'string', default: '/tmp/vw-podium-qa' },
    'player-dist': { type: 'string', default: '/tmp/vw-player-qa' },
    'wb-dir': { type: 'string', default: join(homedir(), '.village/engine/workbench/assets') },
    compress: { type: 'boolean', default: true },
    zip: { type: 'boolean', default: true },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (values.help) {
  console.log(`Usage: node capture-pack.mjs [options]
  --out <dir>          Output directory outside git (default: /tmp/vw-surface-pack)
  --only <scope>       all | game | studio (default: all)
  --viewports <list>   Comma-separated: desktop,mobile-portrait,mobile-landscape
  --sf-dist <dir>      Built SF dist directory (default: /tmp/sf-qa-cur)
  --podium-dist <dir>  Built Podium dist directory (default: /tmp/vw-podium-qa)
  --player-dist <dir>  Built Player/Landing dist directory (default: /tmp/vw-player-qa)
  --wb-dir <dir>       Workbench car bakes directory with suv.json
  --no-compress        Keep lossless PNGs only (skip WebP Q92 conversion)
  --no-zip             Skip building the .zip archive`)
  process.exit(0)
}

if (!['all', 'game', 'studio'].includes(values.only)) {
  console.error(`Invalid --only=${values.only}; use all, game, or studio`)
  process.exit(2)
}

const VALID_VPS: Viewport[] = ['desktop', 'mobile-portrait', 'mobile-landscape']
// The next line ends the run for any other name.
const SELECTED_VPS = values.viewports.split(',').map((s) => s.trim()).filter(Boolean) as Viewport[]
if (!SELECTED_VPS.length || SELECTED_VPS.some((v) => !VALID_VPS.includes(v))) {
  console.error(`Invalid --viewports=${values.viewports}; choose from ${VALID_VPS.join(', ')}`)
  process.exit(2)
}

const OUT_BASE = resolve(values.out)
const PNG_DIR = join(OUT_BASE, 'screenshots')
const WEBP_DIR = join(OUT_BASE, 'screenshots-compressed')
const DIST_SF = resolve(values['sf-dist'])
const PODIUM_DIR = resolve(values['podium-dist'])
const PLAYER_DIR = resolve(values['player-dist'])
const WB_DIR = resolve(values['wb-dir'])

const hasSf = existsSync(join(DIST_SF, 'sf/index.html'))
const hasPlayer = existsSync(join(PLAYER_DIR, 'landing/site/index.html'))
const hasWb = existsSync(join(WB_DIR, 'suv.json'))
const hasPodium = existsSync(join(PODIUM_DIR, 'index.html'))
const needsFullViewport = SELECTED_VPS.some((v) => v !== 'mobile-landscape')

if ((values.only === 'game' || values.only === 'all') && !hasSf) {
  console.error(`Missing built SF bundle at ${join(DIST_SF, 'sf/index.html')}. Run: node engine/sf/build.ts --fast --no-bundle --out ${DIST_SF}`)
  process.exit(1)
}
if ((values.only === 'game' || values.only === 'all') && !hasPlayer && needsFullViewport) {
  console.warn(`Optional surface omitted: Landing bundle not found at ${PLAYER_DIR} (run engine/player/build.ts to include landing shots)`)
}
if (values.only === 'studio' || values.only === 'all') {
  if (!hasSf && needsFullViewport) console.warn(`Optional Studio surface omitted: SF bundle not found at ${DIST_SF}`)
  if (!hasWb) console.warn(`Optional Studio surface omitted: Workbench asset suv.json not found in ${WB_DIR}`)
  if (!hasPodium) console.warn(`Optional Studio surface omitted: Podium bundle not found at ${PODIUM_DIR}`)
}

const { overlay }: typeof import('../engine/test/sf-overlay.mjs') = await import(join(ENGINE, 'test/sf-overlay.mjs'))
const { launchChrome, quiet, serve, shotBuffer }: typeof import('../engine/test/kit.mjs') = await import(join(ENGINE, 'test/kit.mjs'))
const { plain }: typeof import('../engine/player/serve.ts') = await import(join(ENGINE, 'player/serve.ts'))
const { createStudioBridge }: typeof import('../engine/studio/bridge.ts') = await import(join(ENGINE, 'studio/bridge.ts'))
const { studioModuleHandler, STUDIO_MODULE_PREFIX }: typeof import('../engine/studio/game-hub.ts') = await import(join(ENGINE, 'studio/game-hub.ts'))
const { acceptWebSocket }: typeof import('../engine/studio/ws-server.ts') = await import(join(ENGINE, 'studio/ws-server.ts'))
const { createAudioWorkbenchServer }: typeof import('../engine/sound/workbench/server.mjs') = await import(join(ENGINE, 'sound/workbench/server.mjs'))

/** A screen's folder, the browser context that stands for it, and the part its notch and home bar leave free. */
interface Screen {
  dir: Viewport
  context: { viewport: { width: number; height: number }; deviceScaleFactor?: number; isMobile?: boolean; hasTouch?: boolean }
  safe: { top: number; bottom: number; left: number; right: number }
  touch: boolean
}

const SIZES: Record<Viewport, Screen> = {
  desktop: {
    dir: 'desktop',
    context: { viewport: { width: 1280, height: 720 } },
    safe: { top: 0, bottom: 0, left: 0, right: 0 },
    touch: false,
  },
  'mobile-portrait': {
    dir: 'mobile-portrait',
    context: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
    safe: { top: 59, bottom: 34, left: 0, right: 0 },
    touch: true,
  },
  'mobile-landscape': {
    dir: 'mobile-landscape',
    context: { viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
    safe: { top: 0, bottom: 21, left: 59, right: 59 },
    touch: true,
  },
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const savedManifest: SavedShot[] = []
const failed: string[] = []

const freePort = () =>
  new Promise<number>((resolvePort, rejectPort) => {
    const s = createNetServer()
    s.once('error', rejectPort)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo
      s.close(() => resolvePort(port))
    })
  })

async function openContext(browser: Browser, sizeKey: Viewport) {
  const spec = SIZES[sizeKey]
  const ctx = await browser.newContext(spec.context)
  const page = await ctx.newPage()
  if (spec.touch) {
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: spec.safe })
  }
  return { ctx, page, spec }
}

function failShot(group: string, sizeKey: Viewport, name: string, message: string) {
  failed.push(`${group}/${sizeKey}/${name}: ${message}`)
  console.log(`  FAIL ${group}/${sizeKey}/${name}: ${message}`)
}

async function saveShot(page: Page, group: string, sizeKey: Viewport, name: string, opts: { raw?: boolean; requireCanvas?: boolean } = {}) {
  const vpDir = SIZES[sizeKey].dir
  const dir = join(PNG_DIR, group, vpDir)
  mkdirSync(dir, { recursive: true })
  const file = `${name}.png`
  const fullPath = join(dir, file)
  try {
    const buf = opts.raw
      ? await page.screenshot()
      : await shotBuffer(page, { requireCanvas: opts.requireCanvas ?? true })
    writeFileSync(fullPath, buf)
    const w = buf.readUInt32BE(16)
    const h = buf.readUInt32BE(20)
    savedManifest.push({ group, vp: vpDir, file, rel: `${group}/${vpDir}/${file}`, w, h, bytes: buf.length, fullPath })
    console.log(`  shot ${group}/${sizeKey}/${file}`)
    return true
  } catch (err) {
    failShot(group, sizeKey, name, (err as Error).message)
    return false
  }
}

async function domClick(page: Page, selector: string) {
  const ok = await page.evaluate((sel) => {
    document.exitPointerLock?.()
    const el = document.querySelector<HTMLElement>(sel)
    if (!el) return false
    el.click()
    return true
  }, selector)
  if (!ok) throw new Error(`Missing selector: ${selector}`)
  await sleep(250)
}

async function runGameFlow(browser: Browser, sfUrl: string, sizeKey: Viewport) {
  console.log(`\n=== Game Surfaces: ${sizeKey} ===`)
  const touch = SIZES[sizeKey].touch
  const landscape = sizeKey === 'mobile-landscape'
  const { ctx, page } = await openContext(browser, sizeKey)
  try {
    await page.goto(`${sfUrl}/sf/index.html`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    if (!landscape) {
      await page.waitForSelector('#loading .card', { timeout: 10_000 }).catch(() => {})
      await sleep(350)
      await saveShot(page, 'game', sizeKey, '01-loading-fog', { raw: true, requireCanvas: false })
    }

    await page.waitForFunction(
      () => Boolean(globalThis.engine?.explore && globalThis.engine?.playHud && globalThis.engine?.phone && globalThis.engine?.world),
      null,
      { timeout: 90_000 },
    )
    await page.waitForFunction(() => document.querySelector('#loading') === null || document.querySelector('#loading')?.classList.contains('done'), null, { timeout: 60_000 }).catch(() => {})
    await sleep(1000)
    await saveShot(page, 'game', sizeKey, '02-first-view')

    if (!landscape) {
      await domClick(page, '#realm .fold')
      await sleep(250)
      await domClick(page, '#realm .sky-credits-link')
      await sleep(300)
      await saveShot(page, 'game', sizeKey, '04-credits-popover')
      await page.evaluate(() => {
        document.querySelector<HTMLElement>('#first-credits')?.hidePopover?.()
        document.querySelector<HTMLElement>('#realm .esc-close')?.click()
      })
      await sleep(250)
    }

    await page.evaluate(() => globalThis.engine.explore!.go())
    await page.waitForFunction(() => globalThis.engine.explore!.state === 'in', null, { timeout: 60_000 })
    await sleep(1200)
    await saveShot(page, 'game', sizeKey, '05-hud-foot')

    // Radial tool wheel
    if (touch) await domClick(page, '#realm .toolkey, [data-panel="tool-key"] button, #realm .act .tool')
    else await page.keyboard.down('Tab')
    await sleep(350)
    await saveShot(page, 'game', sizeKey, '06-radial-wheel')
    if (touch) {
      await page.evaluate(() => document.querySelector<HTMLElement>('.radial.on .slot.mine')?.click?.())
      await page.keyboard.press('Escape').catch(() => {})
    } else {
      await page.keyboard.up('Tab')
    }
    await sleep(300)

    if (!landscape) {
      await domClick(page, '#ask-row')
      await sleep(300)
      await saveShot(page, 'game', sizeKey, '07-make-bar-open')
      await domClick(page, '#ask-close')
      await sleep(250)

      // 08. Default firearm + Shooter HUD
      await saveShot(page, 'game', sizeKey, '08-shooter-hud')

      // 09. True AWP 2.2x scope (do not save on timeout)
      try {
        await page.evaluate(() => globalThis.engine.pickTool?.(4))
        await page.waitForFunction(() => globalThis.engine.tool === 'AWP' && globalThis.engine.shooter?.telemetry?.hasScope, null, { timeout: 5000 })
        await sleep(350)
        if (touch) {
          const pt = await page.evaluate(() => {
            const r = document.querySelector('#realm .act .aim')?.getBoundingClientRect()
            return r ? [r.left + r.width / 2, r.top + r.height / 2] : null
          })
          if (!pt) throw new Error('missing #realm .act .aim button')
          await page.touchscreen.tap(pt[0], pt[1])
        } else {
          await page.mouse.click(640, 360)
          await page.waitForFunction(() => Boolean(document.pointerLockElement), null, { timeout: 3000 })
          await sleep(150)
          await page.mouse.click(640, 360, { button: 'right' })
        }
        await page.waitForFunction(() => document.documentElement.classList.contains('scoped'), null, { timeout: 3000 })
        await sleep(350)
        await saveShot(page, 'game', sizeKey, '09-awp-scope')
      } catch (err) {
        failShot('game', sizeKey, '09-awp-scope', (err as Error).message)
      } finally {
        if (touch) {
          const pt = await page.evaluate(() => {
            const r = document.querySelector('#realm .act .aim')?.getBoundingClientRect()
            return r ? [r.left + r.width / 2, r.top + r.height / 2] : null
          })
          for (let i = 0; i < 2 && pt; i++) {
            const scoped = await page.evaluate(() => document.documentElement.classList.contains('scoped'))
            if (!scoped) break
            await page.touchscreen.tap(pt[0], pt[1])
            await sleep(150)
          }
        } else {
          await page.evaluate(() => document.exitPointerLock?.())
          await page.keyboard.press('Escape').catch(() => {})
        }
        await page.evaluate(() => globalThis.engine.pickTool?.(0))
        await sleep(250)
      }

      // 10. Police wanted HUD
      await page.evaluate(() => globalThis.engine.police?.setWanted?.(3))
      await sleep(450)
      await saveShot(page, 'game', sizeKey, '10-police-wanted-hud')
      await page.evaluate(() => (globalThis.engine.police as PoliceAsked | null)?.clearWanted?.())
      await sleep(250)

      // 11-16. All 6 Settings tabs
      await domClick(page, '#realm .fold')
      await sleep(350)
      for (const [idx, tab] of ['world', 'graphics', 'screen', 'controls', 'comfort', 'system'].entries()) {
        await domClick(page, `#esc-tab-${tab}`)
        await sleep(250)
        await saveShot(page, 'game', sizeKey, `${11 + idx}-settings-${tab}`)
      }
      await domClick(page, '#realm .esc-close')
      await sleep(250)

      // 17. World Map
      await page.evaluate(() => globalThis.engine.map?.toggle?.(true))
      await sleep(1600)
      await saveShot(page, 'game', sizeKey, '17-world-map')
      await page.evaluate(() => globalThis.engine.map?.toggle?.(false))
      await sleep(250)

      // 18-23. Phone OS + apps
      await page.evaluate(() => {
        const d = globalThis.engine.delivery
        if (d) {
          d.startShift?.()
          const offer = d.generateOffer?.()
          if (offer?.id) d.acceptOffer?.(offer.id)
          d.generateOffer?.()
        }
        globalThis.engine.police?.setWanted?.(2)
        globalThis.engine.phone?.openPhone?.()
      })
      await sleep(400)
      await saveShot(page, 'game', sizeKey, '18-phone-home')
      await page.evaluate(() => globalThis.engine.phone?.openApp?.('doorsmash'))
      await sleep(350)
      await saveShot(page, 'game', sizeKey, '19-phone-doorsmash-orders')
      await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.ds-app button, .ds-tabs button')].find((b) => /cargo/i.test(b.textContent ?? ''))?.click())
      await sleep(300)
      await saveShot(page, 'game', sizeKey, '20-phone-doorsmash-cargo')
      await page.evaluate(() => globalThis.engine.phone?.openApp?.('garage'))
      await sleep(350)
      await saveShot(page, 'game', sizeKey, '21-phone-garage')
      await page.evaluate(() => globalThis.engine.phone?.openApp?.('fixer'))
      await sleep(350)
      await saveShot(page, 'game', sizeKey, '22-phone-fixer')
      await page.evaluate(() => globalThis.engine.phone?.openApp?.('radio'))
      await sleep(350)
      await saveShot(page, 'game', sizeKey, '23-phone-radio')
      await page.evaluate(() => {
        globalThis.engine.phone?.closePhone?.()
        ;(globalThis.engine.police as PoliceAsked | null)?.clearWanted?.()
      })
      await sleep(250)

      // 24. Standalone Radio Picker (click inner button, wait for open dialog)
      try {
        await domClick(page, '[data-panel="radio-trigger"] button')
        await page.waitForSelector('#radio-picker[open]', { timeout: 5000 })
        await sleep(350)
        await saveShot(page, 'game', sizeKey, '24-radio-picker')
      } catch (err) {
        failShot('game', sizeKey, '24-radio-picker', (err as Error).message)
      } finally {
        await page.evaluate(() => {
          document.querySelector<HTMLElement>('#radio-picker .rp-close, #radio-picker button[aria-label*="Close"]')?.click?.()
          document.querySelector<HTMLDialogElement>('#radio-picker')?.close?.()
          globalThis.engine.phone?.closePhone?.()
        })
        await sleep(250)
      }

      // 25. Report Bug dialog (F8)
      await page.keyboard.press('F8')
      await sleep(400)
      await saveShot(page, 'game', sizeKey, '25-feedback-report')
      await page.evaluate(() => document.querySelector<HTMLDialogElement>('dialog[open]')?.close?.())
      await sleep(200)

      // 26. Connect AI dialog
      try {
        await domClick(page, '#realm .fold')
        await domClick(page, '#esc-tab-system')
        await domClick(page, '#realm-sky button.ai')
        await page.waitForSelector('#connect[open]', { timeout: 5000 })
        await sleep(350)
        await saveShot(page, 'game', sizeKey, '26-connect-ai')
      } catch (err) {
        failShot('game', sizeKey, '26-connect-ai', (err as Error).message)
      } finally {
        await page.evaluate(() => {
          document.querySelector<HTMLDialogElement>('#connect')?.close?.()
          document.querySelector<HTMLElement>('#realm .esc-close')?.click?.()
        })
        await sleep(200)
      }

      // 27. Pre-Race menu & 35. Live Racing HUD (gate both on required state)
      try {
        await page.keyboard.press('F6')
        await page.waitForSelector('dialog.race-menu[open]', { timeout: 8000 })
        await sleep(450)
        await saveShot(page, 'game', sizeKey, '27-racing-menu')
        await domClick(page, 'dialog.race-menu button[data-vx-kind="main"]')
        await page.waitForFunction(() => document.documentElement.classList.contains('racing'), null, { timeout: 25_000 })
        await sleep(4500)
        await saveShot(page, 'game', sizeKey, '35-racing-live-hud')
      } catch (err) {
        failShot('game', sizeKey, 'racing-hud', (err as Error).message)
      } finally {
        await page.evaluate(() => {
          (globalThis.engine.race as RaceAsked)?.leave?.()
          document.querySelector<HTMLDialogElement>('dialog[open]')?.close?.()
        })
        await sleep(400)
      }

      // 28. Flying mode HUD
      if (touch) {
        const pt = await page.evaluate(() => {
          const r = document.querySelector('#realm .act .walks')?.getBoundingClientRect()
          return r ? [r.left + r.width / 2, r.top + r.height / 2] : null
        })
        if (pt) await page.touchscreen.tap(pt[0], pt[1])
        await sleep(300)
        await page.evaluate(() => {
          const up = document.querySelector('#realm .act .up')
          if (!up) return
          const r = up.getBoundingClientRect()
          const t = new Touch({ identifier: 1, target: up, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })
          up.dispatchEvent(new TouchEvent('touchstart', { touches: [t], targetTouches: [t], changedTouches: [t], bubbles: true }))
        })
        await sleep(800)
        await page.evaluate(() => {
          const up = document.querySelector('#realm .act .up')
          if (!up) return
          const r = up.getBoundingClientRect()
          const t = new Touch({ identifier: 1, target: up, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 })
          up.dispatchEvent(new TouchEvent('touchend', { touches: [], targetTouches: [], changedTouches: [t], bubbles: true }))
        })
      } else {
        await page.keyboard.press('KeyB')
        await page.keyboard.down('Space')
        await sleep(850)
        await page.keyboard.up('Space')
      }
      await sleep(250)
      await saveShot(page, 'game', sizeKey, '28-hud-flying')
      if (!touch) await page.keyboard.press('KeyB')
      await sleep(300)
    }

    // 29. Driving HUD
    await page.evaluate(async () => {
      // @ts-expect-error The page has no colour of that name (`carColors` in engine/page/summon.ts); the car comes with none.
      const car = await globalThis.engine.carSummon?.summon?.({ model: 'suv', color: 'Black' })
      if (car) globalThis.engine.alive?.mount?.(car)
    })
    await sleep(1000)
    await saveShot(page, 'game', sizeKey, '29-hud-driving')

    if (touch) {
      await page.evaluate(() => globalThis.engine.phone?.openPhone?.())
      await sleep(400)
      await saveShot(page, 'game', sizeKey, '30-phone-driving-docked')
      await page.evaluate(() => globalThis.engine.phone?.closePhone?.())
      await sleep(250)

      await domClick(page, '#realm .fold')
      await domClick(page, '#esc-tab-controls')
      await domClick(page, '#realm-sky button.controls')
      await sleep(350)
      await saveShot(page, 'game', sizeKey, '31-touch-driving-controls-sheet')
      await page.evaluate(() => {
        const wheelOpt = [...document.querySelectorAll<HTMLElement>('#drive-controls label, #drive-controls button')].find((el) => /wheel/i.test(el.textContent ?? ''))
        wheelOpt?.click()
        const doneBtn = [...document.querySelectorAll<HTMLElement>('#drive-controls button')].find((b) => /done/i.test(b.textContent ?? ''))
        doneBtn?.click()
      })
      await sleep(450)
      await saveShot(page, 'game', sizeKey, '32-hud-driving-wheel')
    }
  } finally {
    await ctx.close()
    await sleep(600)
  }
}

async function runGarageBay(browser: Browser, sfUrl: string, sizeKey: Viewport) {
  console.log(`\n=== Garage Bay (${sizeKey}) ===`)
  const { ctx, page } = await openContext(browser, sizeKey)
  try {
    await page.goto(`${sfUrl}/sf/index.html?delivery=1`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.waitForFunction(() => Boolean(globalThis.engine?.alive?.riding && globalThis.engine?.garages), null, { timeout: 90_000 })
    await page.waitForFunction(() => document.querySelector('#loading') === null || document.querySelector('#loading')?.classList.contains('done'), null, { timeout: 60_000 }).catch(() => {})
    await sleep(900)
    await saveShot(page, 'game', sizeKey, '33-garage-goal-banner')

    const ROUTE = [[51284.5, 69845], [51284.5, 69792], [51285.5, 69783], [51288.5, 69777], [51292, 69774.8], [51299, 69774.4]]
    await page.evaluate(async (route) => {
      const e = globalThis.engine, car = e.alive.riding
      let i = 0
      const t0 = performance.now()
      return new Promise<boolean>((done) => {
        const id = setInterval(() => {
          const w = car && e.alive.where(car)
          const card = document.querySelector<HTMLElement>('#garage-card')
          if (!w || (card && !card.hidden) || performance.now() - t0 > 35_000) {
            clearInterval(id)
            done(Boolean(card && !card.hidden))
            return
          }
          const x = w.at[0] / 10, z = w.at[2] / 10
          while (i < route.length - 1 && Math.hypot(route[i][0] - x, route[i][1] - z) < 3) i++
          const [tx, tz] = route[i]
          let d = Math.atan2(tx - x, -(tz - z)) - Math.atan2(w.front[0], -w.front[2])
          while (d > Math.PI) d -= 2 * Math.PI
          while (d < -Math.PI) d += 2 * Math.PI
          const kmh = e.alive.telemetry?.kmh ?? 0, want = i >= route.length - 2 ? 7 : i >= 3 ? 10 : 22
          e.alive.drive(car, kmh < want ? 0.55 : kmh > want + 3 ? -0.6 : 0, Math.max(-1, Math.min(1, d * 2.2)), 0)
        }, 40)
      })
    }, ROUTE)
    await page.waitForFunction(() => {
      const c = document.querySelector<HTMLElement>('#garage-card')
      return c && !c.hidden && c.dataset.phase === 'paint'
    }, null, { timeout: 25_000 })
    await sleep(500)
    await saveShot(page, 'game', sizeKey, '34-garage-bay-respray')
  } catch (err) {
    failShot('game', sizeKey, '34-garage-bay-respray', (err as Error).message)
  } finally {
    await ctx.close()
    await sleep(600)
  }
}

async function runLanding(browser: Browser, playerUrl: string, sizeKey: Viewport) {
  console.log(`\n=== Landing Scene (${sizeKey}) ===`)
  const { ctx, page } = await openContext(browser, sizeKey)
  try {
    await page.goto(`${playerUrl}/landing/site/index.html`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await sleep(2000)
    await saveShot(page, 'game', sizeKey, '36-landing-corner', { raw: true, requireCanvas: false })
    await page.evaluate(() => document.querySelector<HTMLElement>('#street')?.click())
    await sleep(3000)
    await saveShot(page, 'game', sizeKey, '36b-landing-street-corner', { raw: true, requireCanvas: false })
  } finally {
    await ctx.close()
    await sleep(500)
  }
}

function createSyntheticT3Server() {
  const nowIso = new Date().toISOString()
  const mockState = {
    projects: [{ id: 'proj_vw', title: 'Voxelwright', workspaceRoot: REPO }],
    threads: [
      {
        id: 'thr_demo_1',
        projectId: 'proj_vw',
        title: 'Fix Embarcadero streetlamp glow',
        status: 'running',
        branch: 'feature/streetlamp-glow',
        worktreePath: REPO,
        updatedAt: nowIso,
        pinned: true,
        pendingApprovalCount: 1,
        messages: [
          { id: 'm1', role: 'user', text: 'Inspect the streetlamp glow intensity near Embarcadero & Market at dusk.', createdAt: nowIso },
          { id: 'm2', role: 'assistant', text: 'Checked local point light falloff in engine/page/local-lights.ts and shader exposure in march-shade.ts. Ready to run typecheck.', createdAt: nowIso },
        ],
        pendingApprovals: [{ requestId: 'appr_1', toolName: 'run_command', summary: 'npm --prefix engine run typecheck' }],
      },
      {
        id: 'thr_demo_2',
        projectId: 'proj_vw',
        title: 'Tune Richter K3 clearcoat fresnel',
        status: 'completed',
        branch: 'feature/k3-clearcoat',
        worktreePath: REPO,
        updatedAt: nowIso,
        unread: true,
        messages: [{ id: 'm3', role: 'user', text: 'Adjust clearcoat grazing reflection on the Richter K3 under studio rig.', createdAt: nowIso }],
      },
    ],
    prs: [
      { number: 1283, title: 'Combat orbit/aim parity & weapon strafe stability', state: 'open', headRefName: 'feature/1269-combat-aim', headSha: 'b34aaed' },
      { number: 1289, title: 'Style C 2C.3 follow-up: Bay water chop & hillside folds', state: 'open', headRefName: 'feature/1159-bay-water', headSha: '22a5ad7' },
    ],
    issues: [
      { key: '#1269', number: 1269, title: 'Combat orbit/aim parity & weapon scoping', body: 'Align third-person shoulder offset and scoped crosshair.' },
      { key: '#1159', number: 1159, title: 'Style C Bay water chop & horizon paling', body: 'Cross-rotated normal chop and distant hill tone.' },
    ],
  }
  const srv = createServer((req, res) => {
    const u = new URL(req.url ?? '/', `http://${req.headers.host}`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (u.pathname === '/.well-known/t3/environment' || u.pathname === '/api/environment/descriptor') {
      return res.end(JSON.stringify({ environmentId: 'env_studio_mock', label: 'Local T3 Workspace', serverVersion: '1.0.0', capabilities: { voice: true, preview: true, devices: true, workflows: true } }))
    }
    if (u.pathname === '/oauth/token') return res.end(JSON.stringify({ access_token: 'mock_tok', token_type: 'DPoP', expires_in: 3600, scope: 'orchestration:read orchestration:operate' }))
    if (u.pathname === '/api/auth/websocket-ticket/rpc') return res.end(JSON.stringify({ ticket: 'mock_ws_ticket' }))
    if (u.pathname === '/api/orchestration/shell') return res.end(JSON.stringify({ projects: mockState.projects, threads: mockState.threads }))
    if (u.pathname.startsWith('/api/orchestration/threads/')) {
      const tid = decodeURIComponent(u.pathname.split('/').pop() ?? '')
      const th = mockState.threads.find((t) => t.id === tid) ?? mockState.threads[0]
      return res.end(JSON.stringify({ thread: th, messages: th.messages, pendingApprovals: th.pendingApprovals ?? [] }))
    }
    res.end(JSON.stringify({ ok: true }))
  })
  srv.on('upgrade', (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head)
    if (!ws) return
    ws.on('message', (raw) => {
      const msg: StudioRequest = JSON.parse(String(raw))
      if (msg._tag === 'Ping') { ws.sendJson({ _tag: 'Pong' }); return }
      if (msg._tag !== 'Request') return
      const { id, tag, payload } = msg
      const ok = (value: unknown) => ws.send(JSON.stringify({ _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value } }))
      if (tag === 'orchestration.getShellSnapshot') return ok({ projects: mockState.projects, threads: mockState.threads })
      if (tag === 'orchestration.subscribeShell') return ws.sendJson({ _tag: 'Chunk', requestId: id, values: [{ snapshot: { projects: mockState.projects, threads: mockState.threads } }] })
      if (tag === 'orchestration.getThreadSnapshot') {
        const th = mockState.threads.find((t) => t.id === payload?.threadId) ?? mockState.threads[0]
        return ok({ thread: th, messages: th.messages, pendingApprovals: th.pendingApprovals ?? [] })
      }
      if (tag === 'orchestration.subscribeThread') {
        const th = mockState.threads.find((t) => t.id === payload?.threadId) ?? mockState.threads[0]
        return ws.sendJson({ _tag: 'Chunk', requestId: id, values: [{ thread: th, messages: th.messages, pendingApprovals: th.pendingApprovals ?? [] }] })
      }
      if (tag === 'pullRequests.list') return ok({ pullRequests: mockState.prs })
      if (tag === 'issues.list') return ok({ issues: mockState.issues })
      if (tag === 'scheduledTasks.list') return ok({ tasks: [{ id: 'cron_nightly', title: 'Nightly SF HUD & Visual Gate', cronExpression: '0 3 * * *' }] })
      if (tag === 'server.getUsageSummary') return ok({ sessions: 3, threadsActive: 2, gpuTurnsToday: 14 })
      if (tag === 'preview.list') return ok({ tabs: [{ id: 'tab_sf', title: 'Voxelwright SF', url: 'http://127.0.0.1:5740/sf/index.html' }] })
      if (tag === 'device.list') return ok({ devices: [{ id: 'dev_iphone16', name: 'iPhone 16 Pro (Simulator)', state: 'booted', viewport: '390x844' }] })
      return ok({ ok: true })
    })
  })
  return srv
}

async function runStudioFlow(browser: Browser, urls: StudioUrls) {
  for (const sizeKey of SELECTED_VPS) {
    const landscape = sizeKey === 'mobile-landscape'
    if (!landscape && urls.sfStudioUrl) {
      console.log(`\n=== In-Game T3 Studio (${sizeKey}) ===`)
      const { ctx, page } = await openContext(browser, sizeKey)
      try {
        await page.goto(`${urls.sfStudioUrl}/sf/index.html`, { waitUntil: 'domcontentloaded' })
        await page.waitForFunction(() => Boolean(globalThis.engine?.studio?.bridge?.connected), null, { timeout: 90_000 })
        await page.waitForFunction(() => document.querySelector('#loading') === null || document.querySelector('#loading')?.classList.contains('done'), null, { timeout: 60_000 }).catch(() => {})
        await page.evaluate(() => globalThis.engine.explore!.go())
        await page.waitForFunction(() => globalThis.engine.explore!.state === 'in', null, { timeout: 60_000 })
        await sleep(900)
        await saveShot(page, 'studio', sizeKey, '01-studio-collapsed')

        await page.keyboard.press('F2')
        await page.waitForSelector('[data-panel="studio"] .st-shell', { timeout: 8000 })
        await page.waitForSelector('[data-panel="studio"] .st-thread-row', { timeout: 8000 })
        await sleep(300)
        await saveShot(page, 'studio', sizeKey, '02-studio-threads-list')

        await page.click('[data-panel="studio"] .st-thread-row')
        await page.waitForSelector('[data-panel="studio"] .st-timeline .st-msg', { timeout: 8000 })
        await sleep(250)
        await saveShot(page, 'studio', sizeKey, '03-studio-thread-detail')

        await page.click('[data-panel="studio"] button[title*="Bug in View"]')
        await page.waitForSelector('[data-panel="studio-bug"] .sb-card', { timeout: 8000 })
        await sleep(350)
        await page.fill('[data-panel="studio-bug"] textarea', 'Streetlamp bloom halo near Embarcadero intersection')
        await saveShot(page, 'studio', sizeKey, '04-studio-f9-bug')

        await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-panel="studio-bug"] button')].find((b) => /composer/i.test(b.textContent ?? ''))?.click())
        await page.waitForSelector('[data-panel="studio"] .st-shell', { timeout: 5000 })
        await sleep(300)
        await saveShot(page, 'studio', sizeKey, '04b-studio-new-task-composer')

        if (!(await page.evaluate(() => globalThis.engine.studio!.open))) await page.keyboard.press('F2')
        await page.click('[data-panel="studio"] .st-tab[data-tab="review"]')
        await sleep(250)
        await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] button')].find((b) => b.textContent?.includes('Capture Before'))?.click())
        await sleep(400)
        await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] button')].find((b) => b.textContent?.includes('Capture After'))?.click())
        await sleep(400)
        await saveShot(page, 'studio', sizeKey, '05-studio-review-verify')

        await page.click('[data-panel="studio"] .st-tab[data-tab="prs"]')
        await page.evaluate(() => {
          for (const lbl of ['Load Pull Requests', 'Load Issues']) [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] button')].find((b) => b.textContent?.includes(lbl))?.click()
        })
        await sleep(400)
        await saveShot(page, 'studio', sizeKey, '06-studio-prs')

        await page.click('[data-panel="studio"] .st-tab[data-tab="tools"]')
        await sleep(250)
        await saveShot(page, 'studio', sizeKey, '07-studio-tools')

        await page.click('[data-panel="studio"] .st-tab[data-tab="lab"]')
        await sleep(250)
        for (const [label, shotName, pickFn] of [
          ['Voxel Pick', '08-studio-lab-voxel', async () => { await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] button')].find((b) => b.textContent?.includes('Pick Crosshair'))?.click()); await sleep(450) }],
          ['Render Lab', '09-studio-lab-render', null],
          ['City & Tiles', '10-studio-lab-city', null],
          ['Characters', '11-studio-lab-characters', null],
          ['Sound Lab', '12-studio-lab-sound', null],
          ['Workshop', '13-studio-lab-workshop', null],
        ] satisfies [label: string, shotName: string, pickFn: (() => Promise<void>) | null][]) {
          await page.evaluate((lbl: string) => [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] .st-pill')].find((b) => b.textContent?.includes(lbl))?.click(), label)
          await sleep(250)
          if (pickFn) await pickFn()
          await saveShot(page, 'studio', sizeKey, shotName)
        }

        await page.click('[data-panel="studio"] .st-tab[data-tab="ops"]')
        await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] button')].find((b) => b.textContent?.includes('Load Schedules'))?.click())
        await sleep(300)
        await saveShot(page, 'studio', sizeKey, '14-studio-envs-ops')

        if (sizeKey === 'desktop') {
          await page.click('[data-panel="studio"] .st-tab[data-tab="lab"]')
          await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-panel="studio"] .st-pill')].find((b) => b.textContent?.includes('Render Lab'))?.click())
          await sleep(250)
          await page.click('[data-panel="studio"] button[title*="Cycle Dock Layout"]')
          await sleep(250)
          await saveShot(page, 'studio', sizeKey, '15-studio-layout-wide')
          await page.click('[data-panel="studio"] button[title*="Cycle Dock Layout"]')
          await sleep(250)
          await saveShot(page, 'studio', sizeKey, '16-studio-layout-bottom')
        }
      } finally {
        await ctx.close()
        await sleep(500)
      }
    }

    if (urls.wbUrl) {
      console.log(`\n=== Asset Workbench (${sizeKey}) ===`)
      const { ctx, page } = await openContext(browser, sizeKey)
      try {
        const wbUrl = `${urls.wbUrl}/city?stage=workbench&studio=1&asset=${encodeURIComponent('/workbench/asset/suv.json')}#${urls.studioHash}`
        await page.goto(wbUrl, { waitUntil: 'domcontentloaded' })
        await page.waitForFunction(() => Boolean(globalThis.engine?.workbench && globalThis.engine?.studio), null, { timeout: 60_000 })
        await sleep(2200)
        await saveShot(page, 'studio', sizeKey, '17-workbench-studio-podium')
        if (sizeKey === 'desktop') {
          await page.evaluate(() => globalThis.engine.workbench!.setDebugView('normal'))
          await sleep(500)
          await saveShot(page, 'studio', sizeKey, '18-workbench-shader-normal')
        }
      } finally {
        await ctx.close()
      }
    }

    if (urls.podiumUrl) {
      console.log(`\n=== Hosted Car Podium (${sizeKey}) ===`)
      const { ctx, page } = await openContext(browser, sizeKey)
      try {
        await page.goto(`${urls.podiumUrl}/index.html`, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('#podium-gear', { state: 'attached', timeout: 60_000 })
        await page.waitForFunction(() => { const l = document.querySelector('#podium-load'); return !l || l.classList.contains('done') }, null, { timeout: 60_000 }).catch(() => {})
        await sleep(1400)
        await saveShot(page, 'studio', sizeKey, '19-car-podium-hero')
        await page.evaluate(() => document.querySelector<HTMLElement>('#podium-gear')?.click())
        await page.waitForSelector('#podium-panel:not([hidden])', { timeout: 10_000 })
        await sleep(450)
        await saveShot(page, 'studio', sizeKey, '20-car-podium-panel')
      } catch (err) {
        failShot('studio', sizeKey, '20-car-podium-panel', (err as Error).message)
      } finally {
        await ctx.close()
      }
    }

    if (!landscape && urls.audioUrl) {
      console.log(`\n=== Audio Studio AW-02 (${sizeKey}) ===`)
      const { ctx, page } = await openContext(browser, sizeKey)
      try {
        await page.goto(urls.audioUrl, { waitUntil: 'domcontentloaded' })
        await page.waitForSelector('#sidebar-body .cue-row, #sidebar-body button', { timeout: 20_000 }).catch(() => {})
        await sleep(1000)
        await saveShot(page, 'studio', sizeKey, '21-audio-studio-sfx', { raw: true, requireCanvas: false })
        await page.evaluate(() => document.querySelector<HTMLElement>('[data-tab="radio"]')?.click())
        await sleep(600)
        await saveShot(page, 'studio', sizeKey, '22-audio-studio-radio', { raw: true, requireCanvas: false })
      } finally {
        await ctx.close()
      }
    }
  }
}

function buildGallery(rootDir: string, manifestEntries: SavedShot[], ext: string, partialCount: number) {
  const items = manifestEntries.map((m) => {
    const file = ext === 'webp' ? m.file.replace(/\.png$/, '.webp') : m.file
    const rel = `${m.group}/${m.vp}/${file}`
    const full = join(rootDir, rel)
    const bytes = statSync(full).size
    const label = m.file.replace(/^\d+[a-z]?-/i, '').replace(/\.png$/, '').replace(/-/g, ' ')
    return { group: m.group, vp: m.vp, file, rel, label, w: m.w, h: m.h, kb: Math.round(bytes / 1024) }
  })
  const statusTag = partialCount > 0 ? ` — PARTIAL (${partialCount} failed)` : ''
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Voxelwright — Surface Pack (${items.length} captures${statusTag})</title>
<style>:root{color-scheme:dark;--bg:#0c1017;--card:#151c27;--border:#263142;--text:#e7eef8;--muted:#8ea0b8}*{box-sizing:border-box}
body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,sans-serif}
header{max-width:1520px;margin:0 auto 20px;display:flex;flex-wrap:wrap;gap:12px 24px;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:16px}
.controls{max-width:1520px;margin:0 auto 20px;display:flex;flex-wrap:wrap;gap:8px}
button.filter{background:var(--card);color:var(--text);border:1px solid var(--border);border-radius:6px;padding:6px 12px;cursor:pointer;font:inherit}
button.filter.active{background:#1d4ed8;border-color:#60a5fa;color:#fff}
.grid{max-width:1520px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:16px}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;overflow:hidden;display:flex;flex-direction:column}
.card[hidden]{display:none}
.thumb{background:#070a0f;aspect-ratio:16/9;display:flex;align-items:center;justify-content:center;cursor:zoom-in}
.card[data-vp="mobile-portrait"] .thumb{aspect-ratio:3/4}
.thumb img{max-width:100%;max-height:100%;object-fit:contain;display:block}
.info{padding:10px 12px}.title{font-weight:600;text-transform:capitalize;font-size:13px}
.sub{font-size:11.5px;color:var(--muted);display:flex;justify-content:space-between}
#lb{position:fixed;inset:0;background:rgba(4,7,12,.94);display:none;align-items:center;justify-content:center;flex-direction:column;padding:24px}
#lb.open{display:flex}#lb img{max-width:96vw;max-height:86vh;object-fit:contain}#lb .cap{margin-top:10px;font-size:13px}</style></head>
<body><header><div><h1>Voxelwright Surface Pack${statusTag}</h1><div style="color:var(--muted)">Desktop 1280&times;720 &middot; Mobile Portrait 390&times;844 @3x &middot; Mobile Landscape 844&times;390 @3x</div></div><div id="cnt">${items.length} captures (${ext.toUpperCase()})</div></header>
<div class="controls"><button class="filter active" data-g="all" data-v="all">All (${items.length})</button><button class="filter" data-g="game" data-v="all">Game (${items.filter((i) => i.group === 'game').length})</button><button class="filter" data-g="studio" data-v="all">Studio (${items.filter((i) => i.group === 'studio').length})</button><button class="filter" data-g="all" data-v="desktop">Desktop</button><button class="filter" data-g="all" data-v="mobile-portrait">Mobile Portrait</button><button class="filter" data-g="all" data-v="mobile-landscape">Mobile Landscape</button></div>
<main class="grid">${items.map((i) => `<article class="card" data-g="${i.group}" data-vp="${i.vp}"><div class="thumb" data-src="${i.rel}" data-cap="${i.rel} (${i.w}x${i.h})"><img loading="lazy" src="${i.rel}" alt="${i.rel}"></div><div class="info"><div class="title">${i.label}</div><div class="sub"><span>${i.group} / ${i.vp}</span><span>${i.w}&times;${i.h} &middot; ${i.kb} KB</span></div></div></article>`).join('')}</main>
<div id="lb"><img alt=""><div class="cap"></div></div>
<script>const cs=[...document.querySelectorAll('.card')],bs=[...document.querySelectorAll('.filter')],cnt=document.getElementById('cnt');bs.forEach(b=>b.onclick=()=>{bs.forEach(x=>x.classList.remove('active'));b.classList.add('active');let n=0;cs.forEach(c=>{const ok=(b.dataset.g==='all'||c.dataset.g===b.dataset.g)&&(b.dataset.v==='all'||c.dataset.vp===b.dataset.v);c.hidden=!ok;if(ok)n++});cnt.textContent=n+' captures'});const lb=document.getElementById('lb');document.querySelectorAll('.thumb').forEach(t=>t.onclick=()=>{lb.querySelector('img').src=t.dataset.src;lb.querySelector('.cap').textContent=t.dataset.cap;lb.classList.add('open')});lb.onclick=()=>lb.classList.remove('open');addEventListener('keydown',e=>{if(e.key==='Escape')lb.classList.remove('open')});</script></body></html>`
  writeFileSync(join(rootDir, 'index.html'), html)
}

// Start each run with fresh staging directories so prior captures never leak into the new pack.
rmSync(PNG_DIR, { recursive: true, force: true })
rmSync(WEBP_DIR, { recursive: true, force: true })
mkdirSync(PNG_DIR, { recursive: true })

const workDir = mkdtempSync(join(tmpdir(), 'vw-pack-work-'))
const cleanup: (() => unknown)[] = []
const back = await quiet()
let browser: Browser | null = null

try {
  browser = await launchChrome() as Browser
  if (values.only === 'all' || values.only === 'game') {
    const sfSite = await overlay(DIST_SF, ENGINE)
    cleanup.push(() => sfSite.stop())
    for (const vp of SELECTED_VPS) await runGameFlow(browser, sfSite.url, vp)
    for (const vp of SELECTED_VPS.filter((v) => v !== 'mobile-landscape')) await runGarageBay(browser, sfSite.url, vp)
  }
  if ((values.only === 'all' || values.only === 'game') && hasPlayer) {
    const landingVps = SELECTED_VPS.filter((v) => v !== 'mobile-landscape')
    if (landingVps.length) {
      const playerSite = await plain(PLAYER_DIR, '127.0.0.1', 0)
      cleanup.push(() => playerSite.stop())
      for (const vp of landingVps) await runLanding(browser, playerSite.url, vp)
    }
  }
  if (values.only === 'all' || values.only === 'studio') {
    const mockT3 = createSyntheticT3Server()
    await new Promise<void>((r) => mockT3.listen(0, '127.0.0.1', r))
    cleanup.push(() => mockT3.close())

    const bridge = await createStudioBridge({ port: 0, studioDir: join(workDir, 'studio-state'), capturesDir: join(workDir, 'captures'), writeRuntimeState: false, autoConnectT3: false })
    cleanup.push(() => bridge.close())

    const pairRes = await fetch(`${bridge.url}/studio/api/t3/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Studio-Secret': bridge.secret },
      body: JSON.stringify({ pairingUrl: `http://127.0.0.1:${(mockT3.address() as AddressInfo).port}/pair#token=studio_shot` }),
    })
    if (!pairRes.ok) throw new Error(`Synthetic T3 Studio pairing failed: HTTP ${pairRes.status}`)

    const studioHash = `studio=${encodeURIComponent(bridge.url)}&secret=${encodeURIComponent(bridge.secret)}`
    let sfStudioUrl: string | null = null
    if (needsFullViewport && hasSf) {
      const s = await overlay(DIST_SF, ENGINE, { extraHandler: studioModuleHandler(ENGINE), injectStudio: { prefix: STUDIO_MODULE_PREFIX, hash: studioHash } })
      cleanup.push(() => s.stop())
      sfStudioUrl = s.url
    }

    let wbUrl: string | null = null
    if (hasWb) {
      const wbAssetDir = join(workDir, 'wb-assets')
      cpSync(WB_DIR, wbAssetDir, { recursive: true })
      // Use --workbench (never --studio) so no child bridge overwrites or removes bridge-runtime.json.
      const devSrv = await serve('/dev/null', ['--workbench', '--workbench-dir', wbAssetDir])
      cleanup.push(() => devSrv.stop())
      wbUrl = devSrv.url
    }

    let podiumUrl: string | null = null
    if (hasPodium) {
      const podSrv = await plain(PODIUM_DIR, '127.0.0.1', 0)
      cleanup.push(() => podSrv.stop())
      podiumUrl = podSrv.url
    }

    let audioUrl: string | null = null
    if (needsFullViewport) {
      const audioSrv = await createAudioWorkbenchServer({ port: 0, mode: 'local', writeRuntimeState: false })
      cleanup.push(() => audioSrv.close())
      audioUrl = audioSrv.url
    }

    await runStudioFlow(browser, { sfStudioUrl, wbUrl, podiumUrl, audioUrl, studioHash })
  }
} finally {
  if (browser) await browser.close().catch(() => {})
  back!() // null only for a wait that was given `within`
  for (const fn of cleanup.reverse()) await Promise.resolve().then(() => fn()).catch(() => {})
  rmSync(workDir, { recursive: true, force: true })
}

if (savedManifest.length) buildGallery(PNG_DIR, savedManifest, 'png', failed.length)
const statusLabel = failed.length ? `PARTIAL (${failed.length} failed)` : 'COMPLETE (0 failed)'
console.log(`\nStatus: ${statusLabel} — saved ${savedManifest.length} PNGs under ${PNG_DIR}`)
for (const f of failed) console.log('  FAIL:', f)

if (values.compress && savedManifest.length) {
  console.log('\n=== Compressing current-run PNGs to WebP Q92 ===')
  mkdirSync(WEBP_DIR, { recursive: true })
  const manifestJson = JSON.stringify(savedManifest.map((m) => ({ src: m.fullPath, rel: m.rel.replace(/\.png$/, '.webp') })))
  execFileSync('python3', ['-c', `
import json, subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
dst = Path(${JSON.stringify(WEBP_DIR)})
jobs = []
for row in json.loads(${JSON.stringify(manifestJson)}):
  df = dst / row['rel']
  df.parent.mkdir(parents=True, exist_ok=True)
  jobs.append((row['src'], str(df)))
with ThreadPoolExecutor(max_workers=min(8, ${Math.max(1, cpus().length)})) as ex:
  list(ex.map(lambda j: subprocess.run(['magick', j[0], '-strip', '-quality', '92', '-define', 'webp:method=6', '-define', 'webp:use-sharp-yuv=1', j[1]], check=True), jobs))
print('WebP count:', len(jobs))
`], { stdio: 'inherit' })
  buildGallery(WEBP_DIR, savedManifest, 'webp', failed.length)
  if (values.zip) {
    const zipName = failed.length ? 'voxelwright-ui-surfaces-partial-compressed.zip' : 'voxelwright-ui-surfaces-compressed.zip'
    const zipPath = join(OUT_BASE, zipName)
    const zipFiles = JSON.stringify(['index.html', ...savedManifest.map((m) => m.rel.replace(/\.png$/, '.webp'))])
    execFileSync('python3', ['-c', `
import json, zipfile
from pathlib import Path
src, out = Path(${JSON.stringify(WEBP_DIR)}), Path(${JSON.stringify(zipPath)})
with zipfile.ZipFile(out, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:
  for rel in sorted(json.loads(${JSON.stringify(zipFiles)})):
    z.write(src / rel, f"voxelwright-ui-surfaces/{rel}")
print('ZIP:', out, out.stat().st_size, 'bytes')
`], { stdio: 'inherit' })
    execFileSync('unzip', ['-tq', zipPath], { stdio: 'inherit' })
    const MAX_ZIP_BYTES = 50 * 1024 * 1024
    const zipBytes = statSync(zipPath).size
    if (zipBytes > MAX_ZIP_BYTES) {
      console.error(`Archive exceeds 50 MiB cap (${zipBytes} > ${MAX_ZIP_BYTES} bytes): ${zipPath}`)
      process.exitCode = 1
    }
  }
}

if (failed.length > 0) process.exitCode = 1
