// Unit + live WebGPU browser verification for watching any YouTube video on the San Francisco skyscrapers
// (engine/page/youtube-skyline.ts, eggs.ts, far.ts, march-shade.ts, glow.ts).
//
//   node engine/test/youtube-skyline.mjs [--no-build] [--unit-only] [--shots <dir>]
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { chromium } from 'playwright'
import { arg, CHROME, has, here } from './kit.mjs'
import { plain } from '../player/serve.mjs'
import { parseYouTubeLink, parseYouTubeTime } from '../page/youtube-skyline.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

// ── 1. Unit tests for URL & timestamp parsing ──
console.log('Unit tests: parseYouTubeTime & parseYouTubeLink')
check(parseYouTubeTime('90') === 90, 'plain seconds t=90')
check(parseYouTubeTime('45s') === 45, 'seconds suffix t=45s')
check(parseYouTubeTime('1m30s') === 90, 'minutes + seconds t=1m30s')
check(parseYouTubeTime('1h2m3s') === 3723, 'hours + minutes + seconds t=1h2m3s')
check(parseYouTubeTime('bad') === 0 && parseYouTubeTime(null) === 0, 'invalid/null time returns 0')

const watch = parseYouTubeLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m23s')
check(watch?.kind === 'video' && watch.id === 'dQw4w9WgXcQ' && watch.startSeconds === 83 && !watch.shorts, 'standard watch URL with timestamp')

const shortUrl = parseYouTubeLink('https://youtu.be/FtutLA63Cp8?t=42')
check(shortUrl?.kind === 'video' && shortUrl.id === 'FtutLA63Cp8' && shortUrl.startSeconds === 42, 'youtu.be short URL with timestamp')

const shorts = parseYouTubeLink('https://www.youtube.com/shorts/abcdefghijk')
check(shorts?.kind === 'video' && shorts.id === 'abcdefghijk' && shorts.shorts === true, 'YouTube Shorts URL sets shorts=true')

const live = parseYouTubeLink('https://www.youtube.com/live/4xDzrJKXOOY')
check(live?.kind === 'video' && live.id === '4xDzrJKXOOY', 'YouTube Live URL')

const embed = parseYouTubeLink('https://www.youtube-nocookie.com/embed/5yx6BWlEVcY?start=15')
check(embed?.kind === 'video' && embed.id === '5yx6BWlEVcY' && embed.startSeconds === 15, 'youtube-nocookie embed URL with start param')

const music = parseYouTubeLink('https://music.youtube.com/watch?v=rUxyKA_-grg')
check(music?.kind === 'video' && music.id === 'rUxyKA_-grg', 'music.youtube.com watch URL')

const bareHost = parseYouTubeLink('youtube.com/watch?v=dQw4w9WgXcQ')
check(bareHost?.kind === 'video' && bareHost.id === 'dQw4w9WgXcQ', 'schemeless youtube.com URL')

const playlist = parseYouTubeLink('https://www.youtube.com/playlist?list=PL1234567890abcdef')
check(playlist?.kind === 'playlist' && playlist.id === 'PL1234567890abcdef', 'YouTube playlist URL')

check(parseYouTubeLink('dQw4w9WgXcQ') === null, 'bare 11-char ID rejected when allowBareId is false')
const bareId = parseYouTubeLink('dQw4w9WgXcQ', { allowBareId: true })
check(bareId?.kind === 'video' && bareId.id === 'dQw4w9WgXcQ', 'bare 11-char ID accepted when allowBareId is true')

check(parseYouTubeLink('https://example.com/watch?v=dQw4w9WgXcQ') === null, 'non-YouTube host rejected')
check(parseYouTubeLink('javascript:alert(1)') === null, 'javascript: scheme rejected')
check(parseYouTubeLink('https://www.youtube.com/watch?v=short') === null, 'short video ID rejected')
check(parseYouTubeLink('bad apple') === null, 'plain egg phrase rejected')

if (has('unit-only')) {
  if (failures.length) process.exit(1)
  console.log('Unit tests passed.')
  process.exit(0)
}

/** Sends a link through the lit windows' last square, as a person would. */
const watchLink = async (page, link) => {
  await page.click('#first .egg-count')
  await page.click('#egg-windows button[data-last]')
  await page.fill('#egg-windows .yt-input', link)
  await page.click('#egg-windows .yt-go')
}

/** A deterministic YT.Player that paints a vivid magenta/cyan pattern behind the canvas, so the window cutout is
 *  verified by pixels on the real skyscrapers. */
const mockPlayer = () => {
  globalThis.__vwYouTubePlayerFactory = (cfg) => {
    cfg.host.replaceChildren()
    const panel = document.createElement('div')
    panel.id = 'mock-yt-frame'
    // Vibrant vivid magenta-to-cyan split so it's unmistakable through skyscraper windows vs night sky.
    panel.style.cssText = 'width:100%;height:100%;background:linear-gradient(135deg,#ff00d4 0%,#ff00d4 48%,#00f0ff 52%,#00f0ff 100%);display:grid;place-items:center;color:#fff;font:800 56px/1 system-ui;letter-spacing:0.06em;text-shadow:0 4px 16px rgba(0,0,0,0.45);'
    panel.textContent = 'LIVE YOUTUBE'
    cfg.host.append(panel)
    let currentTime = cfg.source.startSeconds || 0
    let paused = false
    let muted = false
    const player = {
      loadVideoById() {},
      loadPlaylist() {},
      playVideo() { paused = false; cfg.onStateChange(1) },
      pauseVideo() { paused = true; cfg.onStateChange(2) },
      stopVideo() { paused = true },
      seekTo(sec) { currentTime = sec },
      mute() { muted = true },
      unMute() { muted = false },
      isMuted() { return muted },
      getCurrentTime() { if (!paused) currentTime += 0.25; return currentTime },
      getDuration() { return 213 },
      getPlayerState() { return paused ? 2 : 1 },
      getVideoData() { return { video_id: cfg.source.id, title: 'San Francisco Skyline Test Clip', author: 'Voxelwright Test' } },
      destroy() { cfg.host.replaceChildren() },
    }
    setTimeout(() => { cfg.onReady(); cfg.onStateChange(1) }, 50)
    return player
  }
}

// ── 2. Live WebGPU browser E2E test on the San Francisco main page ──
if (!has('no-build') || !existsSync(join(here, 'dist-sf/sf/index.html'))) {
  console.log('Building dist-sf...')
  const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--no-packs', '--quality', '1'], { cwd: here, encoding: 'utf8' })
  if (built.status !== 0) {
    console.error(built.stdout + built.stderr)
    process.exit(1)
  }
}

const shots = arg('shots', join(here, '.shots/youtube-skyline'))
mkdirSync(shots, { recursive: true })
const site = await plain(join(here, 'dist-sf'), '127.0.0.1')
const browser = await chromium.launch({ ...CHROME })

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) errors.push(`console.error: ${m.text()}`)
  })

  await page.addInitScript(mockPlayer)

  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto(`${site.url}/sf/index.html`)
  await page.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && globalThis.engine.eggs, null, { timeout: 180_000 })
  await page.waitForFunction(() => document.querySelector('#first .egg-count')?.checkVisibility(), null, { timeout: 30_000 })
  await page.waitForTimeout(800)

  check(await page.evaluate(() => !document.querySelector('.yt-watch, #yt-cast')), 'no YouTube key of its own on the main page')
  await page.screenshot({ path: join(shots, '01-main-page.png') })

  // The lit windows' grid: the YouTube egg is its last square, new until chosen
  await page.click('#first .egg-count')
  await page.waitForTimeout(400)
  const square = () => page.evaluate(() => {
    const all = [...document.querySelectorAll('#egg-windows .egg-windows button')], last = all.at(-1)
    return {
      last: last?.hasAttribute('data-last') ?? false,
      state: last?.querySelector('i')?.dataset.state,
      squares: all.length,
      count: document.querySelector('#first .egg-count')?.textContent,
      field: !!document.querySelector('#yt-form')?.checkVisibility(),
    }
  })
  const fresh = await square()
  check(fresh.last && fresh.state === 'new' && !fresh.field && fresh.count === `0/${fresh.squares}`,
    `the grid's last square is new, counted, with no field yet (${JSON.stringify(fresh)})`)
  await page.screenshot({ path: join(shots, '02-grid-open.png') })

  await page.click('#egg-windows button[data-last]')
  await page.waitForTimeout(300)
  const chosen = await square()
  const field = await page.evaluate(() => {
    const pop = document.querySelector('#egg-windows'), input = pop.querySelector('.yt-input')
    const r = input.getBoundingClientRect(), g = pop.querySelector('.egg-windows').getBoundingClientRect()
    return { open: pop.matches(':popover-open'), focused: document.activeElement === input, below: r.top >= g.bottom, inView: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, popovers: document.querySelectorAll(':popover-open').length }
  })
  check(chosen.field && chosen.state === 'seen' && chosen.count === `1/${chosen.squares}` && field.open && field.focused && field.below && field.inView && field.popovers === 1,
    `choosing it opens a focused field under the grid, in the same card (${JSON.stringify({ chosen, field })})`)

  // A link pasted from the clipboard lands in the field (the ask bar's page-wide paste once took it)
  const paste = async (target, text) => {
    await target.evaluate((t) => navigator.clipboard.writeText(t), text)
    await target.keyboard.press('ControlOrMeta+V')
    await target.waitForTimeout(150)
    return target.inputValue('#egg-windows .yt-input')
  }
  const shared = 'https://youtu.be/rzLIUgnKY40?is=sSBh6SVFbO0WR_SU'
  const pasted = await paste(page, shared)
  check(pasted === shared, `a pasted link appears in the field (${JSON.stringify(pasted)})`)
  await page.screenshot({ path: join(shots, '02b-field-pasted.png') })

  // Invalid URL shows inline error and keeps the card open
  await page.fill('#egg-windows .yt-input', 'not a youtube link')
  await page.click('#egg-windows .yt-go')
  await page.waitForTimeout(150)
  const errText = await page.evaluate(() => {
    const pop = document.querySelector('#egg-windows')
    const err = pop?.querySelector('.yt-err')
    return { open: !!pop?.matches(':popover-open'), errVisible: !!err && !err.hidden, text: err?.textContent ?? '' }
  })
  check(errText.open && errText.errVisible && errText.text.length > 0, `invalid URL shows error inline (${JSON.stringify(errText)})`)

  // Submit a valid YouTube link
  await page.fill('#egg-windows .yt-input', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=20s')
  await page.click('#egg-windows .yt-go')
  check(await page.evaluate(() => !document.querySelector('#egg-windows').matches(':popover-open')), 'a link sent closes the card')

  // Wait for screen.up to reach 1 and sky to settle into night
  await page.waitForFunction(() => globalThis.engine.eggs.state.running === 'youtube' && globalThis.engine.march.screen.up >= 0.99, null, { timeout: 20_000 })
  await page.waitForFunction(() => !globalThis.engine.realmControls.sky.moving, null, { timeout: 30_000 }).catch(() => null)
  await page.waitForTimeout(800)

  const activeInfo = await page.evaluate(() => {
    const st = globalThis.engine.eggs.state
    const host = document.querySelector('#yt-skyline')
    const hr = host?.getBoundingClientRect()
    const pr = document.querySelector('.egg-player')?.getBoundingClientRect()
    const sr = globalThis.engine.eggs.screen
    const title = document.querySelector('.egg-player .title')?.textContent
    const href = document.querySelector('.egg-player .title')?.getAttribute('href')
    return {
      st,
      sky: globalThis.engine.march.screen.sky,
      hostVisible: !!host && !host.hidden,
      hostRect: hr ? [Math.round(hr.left), Math.round(hr.top), Math.round(hr.width), Math.round(hr.height)] : null,
      playerRect: pr ? [Math.round(pr.left), Math.round(pr.top), Math.round(pr.right), Math.round(pr.bottom)] : null,
      screenRect: sr ? [Math.round(sr.left), Math.round(sr.top), Math.round(sr.right), Math.round(sr.bottom)] : null,
      title,
      href,
    }
  })
  check(activeInfo.st.running === 'youtube' && activeInfo.st.portal === true && activeInfo.st.playing === true && activeInfo.sky === true,
    `YouTube skyline active with sky drones (${JSON.stringify({ st: activeInfo.st, sky: activeInfo.sky })})`)
  check(activeInfo.hostVisible && activeInfo.hostRect && activeInfo.hostRect[2] >= 200 && activeInfo.hostRect[3] >= 200,
    `#yt-skyline visible & meets ToS >= 200x200 (${JSON.stringify(activeInfo.hostRect)})`)
  check(activeInfo.title === 'San Francisco Skyline Test Clip' && activeInfo.href === 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    `player bar shows YouTube title & link (${activeInfo.title} -> ${activeInfo.href})`)

  // Full-page screenshot (composites DOM #yt-skyline behind premultiplied WebGPU canvas!)
  const shotPath = join(shots, '03-youtube-on-skyscrapers.png')
  const pngBuf = await page.screenshot({ path: shotPath })

  // Pixel-level proof: decode screenshot and check that:
  // 1) Skyscraper windows display strong magenta/cyan portal pixels
  // 2) Open sky gaps INSIDE videoRect display discrete glowing circular drone LED dots (not empty sky, not a solid box)
  // 3) Pure open night sky strictly ABOVE videoRect stays opaque without leaking the iframe
  const pixelProof = await page.evaluate(async (b64) => {
    const img = new Image()
    img.src = `data:image/png;base64,${b64}`
    await img.decode()
    const c = new OffscreenCanvas(img.width, img.height)
    const ctx = c.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const d = ctx.getImageData(0, 0, img.width, img.height).data
    const isPortalColor = (r, g, b) =>
      // Magenta (#ff00d4) or Cyan (#00f0ff) shining through skyscraper windows or drone dots
      (r > 130 && b > 105 && g < 105) || (g > 130 && b > 140 && r < 105)
    let skyAbovePortalPx = 0
    let skyAboveTotal = 0
    // Top strip strictly above videoRect (y = 1%..7%, x = 10%..60%): pure open night sky above drones
    for (let y = Math.floor(img.height * 0.01); y < Math.floor(img.height * 0.07); y++) {
      for (let x = Math.floor(img.width * 0.10); x < Math.floor(img.width * 0.60); x++) {
        const i = (y * img.width + x) * 4
        skyAboveTotal++
        if (isPortalColor(d[i], d[i + 1], d[i + 2])) skyAbovePortalPx++
      }
    }
    let droneSkyPx = 0
    let droneSkyTotal = 0
    // Open sky gap inside videoRect between Transamerica Pyramid and Salesforce Tower (y = 14%..26%, x = 32%..48%)
    for (let y = Math.floor(img.height * 0.14); y < Math.floor(img.height * 0.26); y++) {
      for (let x = Math.floor(img.width * 0.32); x < Math.floor(img.width * 0.48); x++) {
        const i = (y * img.width + x) * 4
        droneSkyTotal++
        if (isPortalColor(d[i], d[i + 1], d[i + 2])) droneSkyPx++
      }
    }
    let bldgPortalPx = 0
    let bldgTotal = 0
    // Downtown skyscraper band (y = 32%..75%, x = 15%..85%)
    for (let y = Math.floor(img.height * 0.32); y < Math.floor(img.height * 0.75); y++) {
      for (let x = Math.floor(img.width * 0.15); x < Math.floor(img.width * 0.85); x++) {
        const i = (y * img.width + x) * 4
        bldgTotal++
        if (isPortalColor(d[i], d[i + 1], d[i + 2])) bldgPortalPx++
      }
    }
    return {
      skyAbovePortalPct: Number(((skyAbovePortalPx / Math.max(1, skyAboveTotal)) * 100).toFixed(2)),
      droneSkyPct: Number(((droneSkyPx / Math.max(1, droneSkyTotal)) * 100).toFixed(2)),
      droneSkyPx,
      bldgPortalPct: Number(((bldgPortalPx / Math.max(1, bldgTotal)) * 100).toFixed(2)),
      bldgPortalPx,
    }
  }, pngBuf.toString('base64'))
  check(pixelProof.bldgPortalPx > 3000 && pixelProof.bldgPortalPct > 1.0,
    `skyscraper windows display YouTube video through WebGPU alpha cutout (${JSON.stringify(pixelProof)})`)
  check(pixelProof.droneSkyPx > 400 && pixelProof.droneSkyPct > 3.0 && pixelProof.droneSkyPct < 75.0,
    `open sky gaps inside videoRect display discrete glowing YouTube drone dots (${JSON.stringify(pixelProof)})`)
  check(pixelProof.skyAbovePortalPct < 0.2,
    `open night sky above videoRect stays opaque without leaking YouTube iframe (${JSON.stringify(pixelProof)})`)

  // Test Pause, Mute, and Stop controls
  await page.click('.egg-player .pause')
  await page.waitForTimeout(200)
  check(await page.evaluate(() => globalThis.engine.eggs.state.paused === true), 'Pause key pauses YouTube video')

  await page.click('.egg-player .mute')
  await page.waitForTimeout(200)
  check(await page.evaluate(() => globalThis.engine.eggs.state.muted === true), 'Mute key mutes YouTube video')

  // The player's key for another link: the same card, its field open
  await page.click('.egg-player .next')
  await page.waitForTimeout(300)
  const again = await page.evaluate(() => ({ open: document.querySelector('#egg-windows').matches(':popover-open'), focused: document.activeElement?.matches('#egg-windows .yt-input') ?? false, recents: document.querySelectorAll('#egg-windows .yt-recent-btn').length }))
  check(again.open && again.focused && again.recents > 0, `the player's change-link key opens the field with the recents (${JSON.stringify(again)})`)
  await page.screenshot({ path: join(shots, '03b-change-link.png') })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  check(await page.evaluate(() => !document.querySelector('#egg-windows').matches(':popover-open') && globalThis.engine.eggs.state.running === 'youtube'), 'Escape closes the card and leaves the video playing')

  await page.click('.egg-player .stop')
  await page.waitForFunction(() => globalThis.engine.eggs.state.running === null && globalThis.engine.march.screen.up === 0 && globalThis.engine.march.screen.portal === false && globalThis.engine.march.screen.sky === false, null, { timeout: 15_000 })
  await page.waitForTimeout(300)
  const afterStop = await page.evaluate(() => ({
    hostHidden: document.querySelector('#yt-skyline')?.hidden ?? true,
    playerHidden: document.querySelector('.egg-player')?.hidden ?? true,
  }))
  check(afterStop.hostHidden && afterStop.playerHidden, `Stop cleanly tears down iframe & hides player (${JSON.stringify(afterStop)})`)
  await page.screenshot({ path: join(shots, '04-after-stop.png') })

  // Test pasting a YouTube link directly into `/` ("Say something to the city")
  await page.keyboard.press('/')
  await page.waitForTimeout(150)
  await page.keyboard.type('https://youtu.be/FtutLA63Cp8', { delay: 10 })
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => globalThis.engine.eggs.state.running === 'youtube' && globalThis.engine.eggs.state.youtube?.id === 'FtutLA63Cp8', null, { timeout: 10_000 })
  check(true, 'pasting a YouTube link into / starts skyscraper playback')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => globalThis.engine.eggs.state.running === null && globalThis.engine.march.screen.up === 0, null, { timeout: 10_000 })
  check(true, 'Escape stops YouTube skyscraper playback')

  check(errors.length === 0, `zero page/console errors (${errors.join('; ') || 'none'})`)

  await context.close()

  // Portrait phone (390x844): the same square, field and paste by touch
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
  await phoneCtx.grantPermissions(['clipboard-read', 'clipboard-write'])
  const phone = await phoneCtx.newPage()
  await phone.addInitScript(mockPlayer)
  const phoneErrors = []
  phone.on('pageerror', (e) => phoneErrors.push(`pageerror: ${e.message}`))
  phone.on('console', (m) => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) phoneErrors.push(m.text()) })
  await phone.goto(`${site.url}/sf/index.html`)
  await phone.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && document.querySelector('#first .egg-count')?.checkVisibility(), null, { timeout: 180_000 })
  await phone.waitForTimeout(500)
  await phone.tap('#first .egg-count')
  await phone.waitForTimeout(400)
  await phone.tap('#egg-windows button[data-last]')
  await phone.waitForTimeout(400)
  const phonePasted = await paste(phone, shared)
  const phoneLayout = await phone.evaluate(() => {
    const r = (q) => { const b = document.querySelector(q).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)] }
    const card = r('#egg-windows'), input = r('#egg-windows .yt-input'), go = r('#egg-windows .yt-go')
    const inside = (b) => b[0] >= 0 && b[1] >= 0 && b[2] <= innerWidth && b[3] <= innerHeight
    return { card, input, go, inView: inside(card) && inside(input) && inside(go) }
  })
  check(phonePasted === shared && phoneLayout.inView, `portrait phone: the pasted link is in the field, all in view (${JSON.stringify({ phonePasted, phoneLayout })})`)
  await phone.screenshot({ path: join(shots, '05-phone-field.png') })
  await phone.tap('#egg-windows .yt-go')
  await phone.waitForFunction(() => globalThis.engine.eggs.state.youtube?.id === 'rzLIUgnKY40', null, { timeout: 20_000 })
  check(true, 'portrait phone: Watch starts the shared link')
  check(phoneErrors.length === 0, `portrait phone: zero errors (${phoneErrors.join('; ') || 'none'})`)
  await phoneCtx.close()

  // ── 3. On-demand native egg transcoder (Ambilight + Skyline Equalizer + native drones + automatic IFrame fallback) ──
  const eggWork = mkdtempSync(join(tmpdir(), 'vw-yt-egg-e2e-'))
  const eggStub = join(eggWork, 'yt-dlp')
  writeFileSync(
    eggStub,
    `#!/usr/bin/env python3
import json, subprocess, sys
args = sys.argv[1:]
if "--version" in args:
    print("2026.11.23-e2e")
    sys.exit(0)
vid = args[-1].split("v=")[-1]
if vid == "LIVE1234567":
    print("[download] Video does not pass filter (!is_live & duration <= 900), skipping ..")
    sys.exit(0)
out_tpl = args[args.index("-o") + 1]
mp4 = out_tpl.replace("%(ext)s", "mp4")
info = out_tpl.replace("%(ext)s", "info.json")
# Bright magenta/cyan split video + strong multi-band chord so both Ambilight and Skyline Equalizer light up clearly.
subprocess.run([
    "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "color=c=#ff00cc:s=128x144:d=10:r=24",
    "-f", "lavfi", "-i", "color=c=#00e8ff:s=128x144:d=10:r=24",
    "-f", "lavfi", "-i", "aevalsrc=0.35*sin(2*PI*140*t)+0.35*sin(2*PI*440*t)+0.3*sin(2*PI*1200*t):d=10:s=44100:c=stereo",
    "-filter_complex", "[0:v][1:v]hstack=inputs=2[v]",
    "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "64k", "-shortest", mp4
], check=True)
with open(info, "w", encoding="utf-8") as f:
    json.dump({"id": vid, "title": "On-Demand Skyline Native Egg", "duration": 10.0}, f)
`,
  )
  chmodSync(eggStub, 0o755)
  const eggPort = 18895 + Math.floor(Math.random() * 400)
  const eggBase = `http://127.0.0.1:${eggPort}`
  const eggServer = spawn('python3', [join(here, '../services/deploy/yt-egg-server/server.py')], {
    env: {
      ...process.env,
      YT_EGG_HOST: '127.0.0.1',
      YT_EGG_PORT: String(eggPort),
      YT_EGG_CACHE_DIR: join(eggWork, 'cache'),
      YT_EGG_YTDLP: eggStub,
    },
    stdio: 'ignore',
  })
  try {
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(`${eggBase}/health`)).ok) break } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 100))
    }

    // 3a. Desktop native egg + fallback
    const nativeCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
    const nativePage = await nativeCtx.newPage()
    const nativeErrors = []
    nativePage.on('pageerror', (e) => nativeErrors.push(`pageerror: ${e.message}`))
    nativePage.on('console', (m) => {
      if (m.type() === 'error' && !/404 \(Not Found\)|422 \(Unprocessable/.test(m.text())) nativeErrors.push(`console.error: ${m.text()}`)
    })
    await nativePage.addInitScript(() => {
      globalThis.__vwYouTubePlayerFactory = (cfg) => {
        cfg.host.replaceChildren()
        const panel = document.createElement('div')
        panel.style.cssText = 'width:100%;height:100%;background:#ff00d4;'
        cfg.host.append(panel)
        setTimeout(() => { cfg.onReady(); cfg.onStateChange(1) }, 40)
        return {
          loadVideoById() {}, loadPlaylist() {}, playVideo() {}, pauseVideo() {}, seekTo() {},
          mute() {}, unMute() {}, isMuted: () => false, getCurrentTime: () => 1, getDuration: () => 0,
          getPlayerState: () => 1, getVideoData: () => ({ video_id: cfg.source.id, title: 'Live Fallback Stream' }),
          destroy() { cfg.host.replaceChildren() },
        }
      }
    })
    await nativePage.goto(`${site.url}/sf/index.html?yt_egg=${encodeURIComponent(eggBase)}`)
    await nativePage.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && document.querySelector('#first .egg-count')?.checkVisibility(), null, { timeout: 180_000 })
    await watchLink(nativePage, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    await nativePage.waitForFunction(
      () => globalThis.engine.eggs.state.running === 'youtube' && globalThis.engine.eggs.state.youtube?.mode === 'egg' && globalThis.engine.eggs.state.playing && globalThis.engine.march.screen.up >= 0.99,
      null,
      { timeout: 30_000 },
    )
    await nativePage.waitForTimeout(1800)
    const nativeInfo = await nativePage.evaluate(() => ({
      st: globalThis.engine.eggs.state,
      sky: globalThis.engine.march.screen.sky,
      portal: globalThis.engine.march.screen.portal,
      title: document.querySelector('.egg-player .title')?.textContent?.trim(),
      fxInputs: [...document.querySelectorAll('input[name="realm-window-fx"]')].map((el) => el.value),
    }))
    check(nativeInfo.st.youtube?.mode === 'egg' && nativeInfo.portal === false && nativeInfo.sky === true && nativeInfo.title === 'On-Demand Skyline Native Egg',
      `native YouTube egg runs through videoPicture + native drones (${JSON.stringify({ mode: nativeInfo.st.youtube?.mode, portal: nativeInfo.portal, sky: nativeInfo.sky, title: nativeInfo.title })})`)
    check(nativeInfo.fxInputs.includes('ambilight') && nativeInfo.fxInputs.includes('equalizer'),
      `Settings exposes Ambilight & Equalizer controls for YouTube eggs (${JSON.stringify(nativeInfo.fxInputs)})`)
    await nativePage.screenshot({ path: join(shots, '06-native-egg-desktop.png') })

    // Verify automatic fallback to IFrame portal when transcoder returns 422 (livestream / too long)
    await nativePage.evaluate(() => globalThis.engine.eggs.watchYouTube('https://www.youtube.com/watch?v=LIVE1234567'))
    await nativePage.waitForFunction(
      () => globalThis.engine.eggs.state.running === 'youtube' && globalThis.engine.eggs.state.youtube?.mode === 'iframe' && globalThis.engine.march.screen.portal === true && globalThis.engine.march.screen.sky === true,
      null,
      { timeout: 20_000 },
    )
    check(true, 'livestream / 422 from transcoder automatically falls back to IFrame portal + portal drones')
    check(nativeErrors.length === 0, `native egg + fallback desktop: zero errors (${nativeErrors.join('; ') || 'none'})`)
    await nativeCtx.close()

    // 3b. Portrait phone native egg: verify BOTH Ambilight AND live Web Audio Skyline Equalizer on lower skyline!
    const phoneEggCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const phoneEgg = await phoneEggCtx.newPage()
    const phoneEggErrors = []
    phoneEgg.on('pageerror', (e) => phoneEggErrors.push(`pageerror: ${e.message}`))
    phoneEgg.on('console', (m) => { if (m.type() === 'error' && !/404 \(Not Found\)/.test(m.text())) phoneEggErrors.push(m.text()) })
    await phoneEgg.goto(`${site.url}/sf/index.html?yt_egg=${encodeURIComponent(eggBase)}`)
    await phoneEgg.waitForFunction(() => globalThis.engine?.seen?.whole > 0 && document.querySelector('#first .egg-count')?.checkVisibility(), null, { timeout: 180_000 })
    await watchLink(phoneEgg, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    await phoneEgg.waitForFunction(
      () => globalThis.engine.eggs.state.youtube?.mode === 'egg' && globalThis.engine.eggs.state.playing && globalThis.engine.march.screen.up >= 0.99,
      null,
      { timeout: 30_000 },
    )
    await phoneEgg.waitForTimeout(1600)
    const ambiShot = await phoneEgg.screenshot({ path: join(shots, '07-phone-ambilight.png') })
    await phoneEgg.evaluate(() => {
      globalThis.engine.windowEffect = 'equalizer'
      globalThis.engine.eggs.wakeAudio()
    })
    await phoneEgg.waitForTimeout(1400)
    const eqShot = await phoneEgg.screenshot({ path: join(shots, '08-phone-equalizer.png') })
    const fxDiff = await phoneEgg.evaluate(async ([b1, b2]) => {
      const load = async (b64) => {
        const img = new Image()
        img.src = `data:image/png;base64,${b64}`
        await img.decode()
        const c = new OffscreenCanvas(img.width, img.height)
        const ctx = c.getContext('2d')
        ctx.drawImage(img, 0, 0)
        return ctx.getImageData(0, 0, img.width, img.height)
      }
      const a = await load(b1)
      const e = await load(b2)
      let lowerChromaAmbi = 0, lowerChromaEq = 0, diffPx = 0
      // Lower skyline below BAND_TALL (y = 74%..92%, x = 10%..90%)
      for (let y = Math.floor(a.height * 0.74); y < Math.floor(a.height * 0.92); y++) {
        for (let x = Math.floor(a.width * 0.10); x < Math.floor(a.width * 0.90); x++) {
          const i = (y * a.width + x) * 4
          const ca = Math.max(a.data[i], a.data[i + 1], a.data[i + 2]) - Math.min(a.data[i], a.data[i + 1], a.data[i + 2])
          const ce = Math.max(e.data[i], e.data[i + 1], e.data[i + 2]) - Math.min(e.data[i], e.data[i + 1], e.data[i + 2])
          if (ca > 45) lowerChromaAmbi++
          if (ce > 45) lowerChromaEq++
          if (Math.abs(a.data[i] - e.data[i]) + Math.abs(a.data[i + 1] - e.data[i + 1]) + Math.abs(a.data[i + 2] - e.data[i + 2]) > 35) diffPx++
        }
      }
      return { lowerChromaAmbi, lowerChromaEq, diffPx, sound: globalThis.engine.eggs.state.sound, fx: globalThis.engine.windowEffect }
    }, [ambiShot.toString('base64'), eqShot.toString('base64')])
    check(fxDiff.lowerChromaAmbi > 400 && fxDiff.lowerChromaEq > 300 && fxDiff.diffPx > 500,
      `portrait phone: Ambilight and live Skyline Equalizer both render on lower skyline (${JSON.stringify(fxDiff)})`)
    check(phoneEggErrors.length === 0, `portrait phone native egg: zero errors (${phoneEggErrors.join('; ') || 'none'})`)
    await phoneEggCtx.close()
  } finally {
    eggServer.kill('SIGTERM')
    rmSync(eggWork, { recursive: true, force: true })
  }
} finally {
  await browser.close()
  site.stop()
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n- ${failures.join('\n- ')}`)
  process.exit(1)
}
console.log(`\nAll YouTube skyscraper checks passed! Screenshots in ${shots}`)
