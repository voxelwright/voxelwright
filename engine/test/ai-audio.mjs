// Google AI (Lyria 3 / Flow Music) audio pipeline & Web Audio playback verification:
// 1) Node checks: catalog & patch cue registration (without mutating strict Patch data),
//    Gemini Interactions API response extraction & error handling (Free Tier 429 fail-fast,
//    Api-Revision fallback, transient 503 retry), real ffmpeg seamless loop crossfading,
//    onset detection & SFX slicing, Flow Music --import matching, and ceiling curve bounds.
// 2) Browser check (Chrome): mounts a real local test AI manifest with distinct-frequency MP3
//    assets (music/town 523 Hz, beds/rain 880 Hz, sfx/hit_brick 1046 Hz), taps `voice.out` via
//    `tap.ts`, and proves Google AI audio replaces synth music, beds, and SFX with speed-of-sound
//    delay, underwater muffle, live A/B mode switch to synth, and strict -1 dBFS ceiling compliance.
//
//   node test/ai-audio.mjs [--node-only]

import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CEILING, SET } from '../page/sound/dsp.ts'
import { patch } from '../page/sound/patch.ts'
import { cueOf, makeCeilingCurve } from '../page/sound/ai.ts'
import { BREAK, HIT, UI, WORLD } from '../page/sound/kinds.ts'
import { COMBAT_PATCHES } from '../page/sound/combat.ts'
import { RADIO_PATCHES } from '../page/sound/radio.ts'
import { MOODS, RADIO_MOODS } from '../page/sound/music/compose.ts'
import { powertrainOf } from '../page/living.ts'
import { PHONE_ORDER_PING_A, CASH_CHIME, DOOR_BELL } from '../page/delivery-sound.ts'
import {
  ALL_CATALOG_ITEMS,
  ALL_FAL_ITEMS,
  BED_ITEMS,
  FAL_SFX_ITEMS,
  MUSIC_ITEMS,
  RADIO_ITEMS,
  SFX_SOURCES,
  estimateCostUsd,
} from '../sound/ai-catalog.mjs'
import {
  extractAudioFromInteraction,
  findOnsetWindows,
  generateCatalog,
  generateFalSfx,
  generateLyriaClip,
  importLocalAudio,
  matchImportFile,
  probeDuration,
} from '../sound/generate-ai-audio.mjs'
import { NEW_BED_CUES, NEW_SFX_CUES } from '../sound/packs/cues.mjs'
import * as ears from './ears.mjs'
import { CHROME, has, launchChrome, serve } from './kit.mjs'

const nodeOnly = has('node-only')
const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const work = mkdtempSync(join(tmpdir(), 'vw-ai-audio-'))

function makeToneFile(outPath, freqHz, durSec, { pulsed = false } = {}) {
  const sr = 44100
  const n = Math.round(sr * durSec)
  const l = new Float32Array(n)
  const r = new Float32Array(n)
  const w = (2 * Math.PI * freqHz) / sr
  for (let i = 0; i < n; i++) {
    const t = i / sr
    const env = pulsed
      ? ((t >= 0.4 && t <= 0.62) || (t >= 1.4 && t <= 1.62) || (t >= 2.4 && t <= 2.62) ? 0.85 : 0)
      : 0.7
    const s = Math.sin(w * i) * env
    l[i] = s
    r[i] = s
  }
  const tmpWav = `${outPath}.wav`
  ears.wav(tmpWav, l, r, sr)
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', tmpWav, '-c:a', 'libmp3lame', '-b:a', '96k', outPath], { stdio: 'pipe' })
}

try {
  console.log('1. Catalog, cue registry, and ceiling curve (Node)')
  {
    const musicCues = new Set(MUSIC_ITEMS.map((m) => m.cue))
    const radioCues = new Set(RADIO_ITEMS.map((r) => r.cue))
    check(Object.keys(MOODS).every((m) => musicCues.has(m)), `all ${Object.keys(MOODS).length} place MOODS have Lyria catalog entries`)
    check(Object.keys(RADIO_MOODS).every((r) => radioCues.has(r)), `all ${Object.keys(RADIO_MOODS).length} car radio stations have Lyria catalog entries`)
    check(
      BED_ITEMS.length === 16 &&
        ['engine_high', 'turbo', 'ev_hum', 'ev_motor', 'waymo_avas', 'scooter_motor', 'scooter_roll'].every((cue) =>
          BED_ITEMS.some((b) => b.cue === cue),
        ),
      `all 16 continuous ambient/vehicle beds (combustion, EV, Waymo AVAS, e-scooter) are defined in catalog`,
    )
    check(FAL_SFX_ITEMS.length === 101, `all ${FAL_SFX_ITEMS.length} bespoke per-cue fal.ai ElevenLabs SFX items are defined`)
    check(
      powertrainOf({ name: 'sports coupe' }) === 'combustion' &&
        powertrainOf({ name: 'PayMo Ojai' }) === 'electric' &&
        powertrainOf({ name: 'Pious Hybrid' }) === 'electric' &&
        powertrainOf({ name: 'VoltZip E-Scooter' }) === 'scooter' &&
        powertrainOf({ name: 'Custom Vehicle', powertrain: 'electric' }) === 'electric',
      'powertrainOf distinguishes combustion cars, electric cars/Waymo, and electric scooters',
    )

    // A cue counts as catalogued in ai-catalog.mjs (generated) or in the recorded packs' list (sound/packs/cues.mjs, #648).
    const sfxCues = new Set([...SFX_SOURCES.flatMap((s) => s.slices.map((sl) => sl.cue)), ...NEW_SFX_CUES])
    const taggedPatches = [
      ...Object.values(HIT),
      ...Object.values(BREAK),
      ...Object.values(WORLD),
      ...Object.values(UI),
      ...Object.values(COMBAT_PATCHES),
      ...Object.values(RADIO_PATCHES),
      PHONE_ORDER_PING_A,
      CASH_CHIME,
      DOOR_BELL,
    ]
    const untagged = taggedPatches.filter((p) => !cueOf(p))
    const unmapped = taggedPatches.filter((p) => { const c = cueOf(p); return c && !sfxCues.has(c) && c !== 'combat_saber_hum_harmonic' })
    const invalidPatch = taggedPatches.find((p) => !('patch' in patch(JSON.parse(JSON.stringify(p)))))
    check(untagged.length === 0, `all ${taggedPatches.length} built-in SFX patches have registered AI cue IDs`)
    check(unmapped.length === 0, `every registered SFX cue exists in the sound catalogs (${sfxCues.size} cues across ${SFX_SOURCES.length} source packs)`)
    check(!invalidPatch, 'WeakMap cue registration never mutates Patch objects (strict patch() schema preserved)')
    // Every recorded-pack cue has a synthesised stand-in tagged with it, so a cue the pack lacks still sounds (#648).
    const tagged = new Set(taggedPatches.map((p) => cueOf(p)))
    const orphaned = NEW_SFX_CUES.filter((c) => !tagged.has(c))
    check(orphaned.length === 0, `each of the ${NEW_SFX_CUES.length} recorded-pack cues has a synth fallback patch tagged with it${orphaned.length ? ` (missing: ${orphaned.join(', ')})` : ''}`)
    const ambSource = readFileSync(new URL('../page/sound/ai.ts', import.meta.url), 'utf8')
    const unmixed = NEW_BED_CUES.filter((bed) => !ambSource.includes(`${bed}: { set: AMB.`))
    check(unmixed.length === 0, `each of the ${NEW_BED_CUES.length} ambience beds is mixed in ai.ts from an AMB level${unmixed.length ? ` (missing: ${unmixed.join(', ')})` : ''}`)

    const est = estimateCostUsd(ALL_CATALOG_ITEMS)
    const falEst = estimateCostUsd(ALL_FAL_ITEMS)
    check(est > 0 && est < 5 && falEst > 0 && falEst < 2, `cost estimates are transparent and bounded (Lyria $${est.toFixed(2)}, fal.ai SFX $${falEst.toFixed(2)} for ${ALL_FAL_ITEMS.length} items)`)

    const curve = makeCeilingCurve()
    const mid = (curve.length - 1) / 2
    const maxAbs = curve.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
    check(curve[mid] === 0 && Math.abs(curve[Math.round(mid * 1.5)] - 0.5) < 1e-3 && maxAbs <= CEILING + 1e-6, `master ceiling curve is zero-centered, linear below knee, and strictly <= ${CEILING} (max ${maxAbs.toFixed(4)})`)
  }

  console.log('2. Gemini Interactions API parsing, retries & Free Tier fail-fast (Node)')
  {
    const sampleB64 = Buffer.alloc(512, 0x42).toString('base64')
    const shapes = [
      { output_audio: { data: sampleB64, mime_type: 'audio/mp3' } },
      { outputs: [{ type: 'audio', mime_type: 'audio/mp3', data: sampleB64 }] },
      { steps: [{ role: 'model', content: [{ type: 'text', text: 'meta' }, { type: 'audio', mime_type: 'audio/mp3', data: sampleB64 }] }] },
      { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/mp3', data: sampleB64 } }] } }] },
    ]
    check(shapes.every((s) => extractAudioFromInteraction(s)?.bytes.length === 512), 'extractAudioFromInteraction handles all 4 Gemini response shapes')

    // Free-tier HTTP 429 must fail fast on attempt 1 without sleeping/retrying.
    let calls429 = 0
    let caught429 = ''
    try {
      await generateLyriaClip({
        apiKey: 'test-key',
        model: 'lyria-3-clip-preview',
        prompt: 'test',
        fetchImpl: async () => {
          calls429++
          return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded (limit: 0 requests per day on Free Tier)' } }), { status: 429 })
        },
      })
    } catch (e) {
      caught429 = e.message
    }
    check(calls429 === 1 && /Paid Tier/i.test(caught429), 'HTTP 429 Free Tier limit:0 fails fast on first attempt with clear Paid Tier guidance')

    // Api-Revision rejection falls back immediately without Api-Revision header.
    let revCalls = 0
    const revGot = await generateLyriaClip({
      apiKey: 'test-key',
      model: 'lyria-3-clip-preview',
      prompt: 'test',
      fetchImpl: async (_url, init) => {
        revCalls++
        if (init.headers['Api-Revision']) {
          return new Response('invalid Api-Revision header', { status: 400 })
        }
        return new Response(JSON.stringify({ output_audio: { data: sampleB64, mime_type: 'audio/mp3' } }), { status: 200 })
      },
    })
    check(revCalls === 2 && revGot.bytes.length === 512, 'generateLyriaClip retries once without Api-Revision if that header is rejected')

    // fal.ai ElevenLabs SFX v3 call verifies Authorization: Key, X-Fal-Store-IO: 0, `text` payload, and audio download.
    let falSeenHeaders = null
    let falSeenBody = null
    const falGot = await generateFalSfx({
      falKey: 'test-fal-key',
      prompt: 'Solid car door thump',
      durationSec: 0.6,
      loop: false,
      promptInfluence: 0.65,
      fetchImpl: async (url, init) => {
        if (String(url).includes('fal.run')) {
          falSeenHeaders = init.headers
          falSeenBody = JSON.parse(init.body)
          return new Response(JSON.stringify({ audio: { url: 'https://v3.fal.media/test.mp3' } }), { status: 200 })
        }
        return new Response(Buffer.alloc(512, 0x33), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
      },
    })
    check(
      falSeenHeaders?.Authorization === 'Key test-fal-key' &&
      falSeenHeaders?.['X-Fal-Store-IO'] === '0' &&
      falSeenBody?.text === 'Solid car door thump' &&
      falSeenBody?.duration_seconds === 0.6 &&
      falGot.bytes.length === 512,
      'generateFalSfx sends Key auth, X-Fal-Store-IO: 0, text/duration_seconds payload and downloads audio.url',
    )
  }

  console.log('3. Real ffmpeg loop crossfade, onset slicing, and Flow Music import (Node)')
  const packDir = join(work, 'pack')
  const rawDir = join(work, 'raw')
  const importDir = join(work, 'flow-exports')
  mkdirSync(importDir, { recursive: true })
  {
    const musicWav = join(work, 'src-town.mp3')
    const radioWav = join(work, 'src-baydrive.mp3')
    const rainWav = join(work, 'src-rain.mp3')
    const sfxWav = join(work, 'src-sfx.mp3')
    makeToneFile(musicWav, 523.25, 5.0)
    makeToneFile(radioWav, 440.0, 5.0)
    makeToneFile(rainWav, 880.0, 5.0)
    makeToneFile(sfxWav, 1046.5, 3.2, { pulsed: true })

    const onsets = findOnsetWindows(sfxWav, 3, 0.35)
    check(onsets.length === 3 && onsets[0] < 0.6 && onsets[1] > 1.0 && onsets[2] > 2.0, `onset detector found all 3 transient bursts (${onsets.map((t) => `${t.toFixed(2)}s`).join(', ')})`)

    // Run generateCatalog end-to-end with mocked Gemini + fal.ai fetches returning real MP3 bytes.
    const mockMap = new Map([
      [MUSIC_ITEMS[0].prompt, readFileSync(musicWav).toString('base64')],
      [BED_ITEMS[0].prompt, readFileSync(rainWav)],
      [SFX_SOURCES[0].prompt, readFileSync(sfxWav).toString('base64')],
    ])
    const gen = await generateCatalog({
      items: [MUSIC_ITEMS[0], BED_ITEMS[0], SFX_SOURCES[0]],
      outDir: packDir,
      rawDir,
      apiKey: 'mock-key',
      falKey: 'mock-fal-key',
      fetchImpl: async (url, init) => {
        if (String(url).includes('fal.run')) {
          const body = JSON.parse(init.body)
          return new Response(JSON.stringify({ audio: { url: `data:audio/mpeg;base64,${mockMap.get(body.text).toString('base64')}` } }), { status: 200 })
        }
        const body = JSON.parse(init.body)
        const b64 = mockMap.get(body.input)
        return new Response(JSON.stringify({ outputs: [{ type: 'audio', mime_type: 'audio/mp3', data: b64 }] }), { status: 200 })
      },
    })
    check(gen.fetched === 3 && existsSync(join(packDir, 'manifest.json')), 'generateCatalog fetched, loop-processed, sliced, and wrote manifest.json')

    // Re-running uses raw cache (0 API calls).
    const cachedRun = await generateCatalog({
      items: [MUSIC_ITEMS[0]],
      outDir: packDir,
      rawDir,
      apiKey: null,
      dryRun: true,
    })
    check(cachedRun.estimatedUsd === 0, 'resumable raw cache skips already-generated items ($0.00 on re-run)')

    // Flow Music export import matches filenames cleanly and merges into manifest.
    check(matchImportFile('baydrive.mp3')?.type === 'radio' && matchImportFile('music/town.wav')?.type === 'music' && matchImportFile('hit_brick_1.mp3')?.type === 'sfx', 'Flow Music file matcher recognizes music, radio, bed, and SFX naming conventions')
    writeFileSync(join(importDir, 'baydrive.mp3'), readFileSync(radioWav))
    const imp = importLocalAudio(importDir, packDir)
    check(imp.imported === 1 && imp.manifest.radio.baydrive?.source === 'flow-music', 'Flow Music --import processes exported tracks and merges into manifest.json')
    imp.manifest.radio.baydrive.tracks = [
      { ...imp.manifest.radio.baydrive, id: 'first' },
      { ...imp.manifest.music.town, id: 'second' },
    ]
    // A place's ambience bed (#648) at its own pitch (660 Hz), loaded only once it is wanted.
    const parkWav = join(work, 'src-park.mp3')
    makeToneFile(parkWav, 660.0, 5.0)
    writeFileSync(join(packDir, 'beds', 'amb_park.mp3'), readFileSync(parkWav))
    imp.manifest.beds.amb_park = { ...imp.manifest.beds.rain, file: 'beds/amb_park.mp3' }
    writeFileSync(join(packDir, 'manifest.json'), JSON.stringify(imp.manifest))
    const townDur = probeDuration(join(packDir, imp.manifest.music.town.file))
    const brickDur = probeDuration(join(packDir, imp.manifest.sfx.hit_brick.files[0]))
    check(townDur > 2 && brickDur > 0.15 && brickDur < 0.6, `processed MP3 durations valid (music/town ${townDur.toFixed(2)}s, sfx/hit_brick ${brickDur.toFixed(2)}s)`)
  }

  if (!nodeOnly) {
    console.log('4. Real Chrome Web Audio playback, spatial delay, underwater muffle & ceiling')
    const packServer = createServer((req, res) => {
      const rel = (req.url || '/').replace(/^\/+/, '').split('?')[0]
      const full = join(packDir, rel)
      if (!existsSync(full)) { res.writeHead(404); res.end('missing'); return }
      const type = rel.endsWith('.json') ? 'application/json' : 'audio/mpeg'
      res.writeHead(200, {
        'Content-Type': type,
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      })
      res.end(readFileSync(full))
    })
    await new Promise((r) => packServer.listen(0, '127.0.0.1', r))
    const packPort = packServer.address().port
    const manifestUrl = `http://127.0.0.1:${packPort}/manifest.json`

    const appServer = await serve('/dev/null')
    let browser
    try {
      browser = await launchChrome({ ...CHROME, args: [...CHROME.args, '--disable-gpu'] })
      const page = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage()
      page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
      await page.goto(`${appServer.url}/page/sound/lab.html`)
      await page.mouse.click(200, 200)

      const coldBeds = await page.evaluate(async (url) => {
        const { createAiAudio } = await import('/page/sound/ai.ts')
        const { AMB, SET } = await import('/page/sound/dsp.ts')
        const context = new AudioContext()
        await context.suspend()
        const ai = createAiAudio(context, { manifestUrl: url })
        await ai.ready
        ai.set(AMB.park, 1)
        ai.set(SET.cover, 0)
        await new Promise((resolve) => setTimeout(resolve, 200))
        const { decodedBuffers, activeBeds } = ai.stats
        await context.close()
        return { decodedBuffers, activeBeds }
      }, manifestUrl)
      check(coldBeds.decodedBuffers === 0 && coldBeds.activeBeds.length === 0, 'a suspended context fetches no bed audio before playback is unlocked')

      // Mount a dedicated Sound instance pointed at our temporary AI pack manifest and tap `voice.out`.
      const setup = await page.evaluate(async (mUrl) => {
        const [{ sound, SET, AMB, BUS }, { HIT }, { conductor }] = await Promise.all([
          import('/page/sound/sound.ts'),
          import('/page/sound/kinds.ts'),
          import('/page/sound/music/conductor.ts'),
        ])
        const v = await sound({ aiManifestUrl: mUrl, aiMode: 'ai' })
        await v.context.resume()
        const ok = await v.ai.ready
        // Wait for warmup buffers (rain bed + hit_brick) to finish decoding.
        v.ai.warmup(['hit_brick'])
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && v.ai.stats.decodedBuffers < 2) {
          await new Promise((r) => setTimeout(r, 40))
        }
        await v.context.audioWorklet.addModule('/page/sound/tap.ts')
        const tap = new AudioWorkletNode(v.context, 'village-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] })
        v.out.connect(tap)
        const parts = []
        tap.port.onmessage = (e) => parts.push(e.data)
        const music = conductor(v)
        globalThis.__aiTest = { v, SET, AMB, BUS, HIT, music, parts, sr: v.context.sampleRate }
        return { ok, stats: v.ai.stats }
      }, manifestUrl)

      check(setup.ok && setup.stats.tracksAvailable === 2 && setup.stats.bedsAvailable === 2 && setup.stats.sfxAvailable >= 7, `browser loaded AI manifest (${setup.stats.tracksAvailable} tracks, ${setup.stats.bedsAvailable} beds, ${setup.stats.sfxAvailable} SFX, ${setup.stats.decodedBuffers} decoded)`)

      const take = async (from, to) => {
        const got = await page.evaluate(([aSec, bSec]) => {
          const { parts, sr } = globalThis.__aiTest
          const a = Math.round(aSec * sr), b = Math.round(bSec * sr)
          const l = new Float32Array(b - a), r = new Float32Array(b - a)
          for (const p of parts) {
            for (let i = Math.max(0, a - p.from); i < p.l.length && p.from + i < b; i++) {
              l[p.from + i - a] = p.l[i]
              r[p.from + i - a] = p.r[i]
            }
          }
          const enc = (x) => { const u = new Uint8Array(x.buffer); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s) }
          return { l: enc(l), r: enc(r), sr }
        }, [from, to])
        const dec = (s) => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.length / 4) }
        return { l: dec(got.l), r: dec(got.r), sr: got.sr }
      }

      // A) One-shot AI SFX replacement (1046.5 Hz tone replaces 390 Hz brick patch) + speed-of-sound delay.
      const tSfx = await page.evaluate(() => {
        const { v, HIT } = globalThis.__aiTest
        v.listen([0, 0, 0], 0)
        const t = v.context.currentTime
        v.play(HIT.brick, { at: [0, 0, -10], force: 0.9, size: 1, reach: 10, travels: false })
        return { t, played: v.ai.stats.sfxPlayed }
      })
      await page.waitForTimeout(450)
      const sfxAudio = await take(tSfx.t, tSfx.t + 0.35)
      const sfxPeakHz = ears.peaks(sfxAudio.l, sfxAudio.sr, 0, 8192, 1)[0]?.hz ?? 0
      check(tSfx.played >= 1 && sfxPeakHz > 920 && sfxPeakHz < 1200, `AI SFX replaced synthesized brick hit (peak at ${sfxPeakHz.toFixed(0)} Hz ~ 1046 Hz, sfxPlayed=${tSfx.played})`)

      // B) Spatial speed-of-sound delay at 170 m (~0.50 s late).
      const tFar = await page.evaluate(() => {
        const { v, HIT } = globalThis.__aiTest
        const t = v.context.currentTime
        v.play(HIT.brick, { at: [0, 0, -1700], force: 1, size: 1, reach: 100, travels: true })
        return t
      })
      await page.waitForTimeout(1000)
      const farAudio = await take(tFar, tFar + 0.9)
      const arrived = ears.onset(farAudio.l, farAudio.sr, 0.006)
      check(Math.abs(arrived - 170 / 343) < 0.06, `distant AI SFX respects speed-of-sound delay (arrived at ${arrived.toFixed(2)}s vs ${(170 / 343).toFixed(2)}s)`)

      // C) Ambient AI bed (rain @ 880 Hz) + underwater lowpass muffle (SET.muffle = 350 Hz attenuates 880 Hz).
      const tRain = await page.evaluate(() => {
        const { v, SET } = globalThis.__aiTest
        v.set(SET.rain, 1)
        v.flush()
        return v.context.currentTime
      })
      await page.waitForTimeout(500)
      const rainDry = await take(tRain + 0.15, tRain + 0.45)
      const rainHz = ears.peaks(rainDry.l, rainDry.sr, 0, 8192, 1)[0]?.hz ?? 0
      const tUnder = await page.evaluate(() => {
        const { v, SET } = globalThis.__aiTest
        v.set(SET.muffle, 350)
        v.flush()
        return v.context.currentTime
      })
      await page.waitForTimeout(450)
      const rainMuffled = await take(tUnder + 0.15, tUnder + 0.45)
      await page.evaluate(() => {
        const { v, SET } = globalThis.__aiTest
        v.set(SET.rain, 0)
        v.set(SET.muffle, 20000)
        v.flush()
      })
      check(rainHz > 840 && rainHz < 920 && ears.rms(rainMuffled.l) < ears.rms(rainDry.l) * 0.45, `AI rain bed plays at ${rainHz.toFixed(0)} Hz and underwater muffle attenuates it by ${ears.db(ears.rms(rainMuffled.l) / Math.max(1e-6, ears.rms(rainDry.l))).toFixed(1)} dB`)

      // C2) A place's ambience bed (#648): silent and not decoded until its level rises, then heard at its own pitch;
      // a bed the pack does not have stays silent and throws nothing; set to nothing it is stopped and gives its buffer back.
      const ambBefore = await page.evaluate(() => globalThis.__aiTest.v.ai.stats.activeBeds)
      const tAmb = await page.evaluate(async () => {
        const { v, AMB } = globalThis.__aiTest
        v.set(AMB.city, 1)
        v.set(AMB.park, 1)
        v.flush()
        const deadline = Date.now() + 5000
        while (Date.now() < deadline && !v.ai.stats.activeBeds.includes('amb_park')) { await new Promise((r) => setTimeout(r, 50)); v.set(AMB.park, 1) }
        return v.context.currentTime
      })
      await page.waitForTimeout(3200)
      const amb = await take(tAmb + 2.6, tAmb + 3.0)
      const ambHz = ears.peaks(amb.l, amb.sr, 0, 8192, 1)[0]?.hz ?? 0
      const ambStopped = await page.evaluate(async () => {
        const { v, AMB } = globalThis.__aiTest
        v.set(AMB.park, 0); v.set(AMB.city, 0)
        await new Promise((r) => setTimeout(r, 6600))
        v.set(AMB.park, 0)
        return v.ai.stats.activeBeds
      })
      check(!ambBefore.includes('amb_park') && ambHz > 620 && ambHz < 700 && ears.rms(amb.l) > 0.01 && !ambStopped.includes('amb_park') && !ambStopped.includes('amb_city'), `the park's ambience bed is decoded only once wanted, plays at ${ambHz.toFixed(0)} Hz (rms ${ears.db(ears.rms(amb.l)).toFixed(1)} dB), a bed the pack lacks stays silent, and silent for 6 s it is stopped (active after: ${ambStopped.join(', ') || 'none'})`)

      // D) Conductor music replacement (town @ 523.25 Hz) + strict -1 dBFS ceiling under overload + synth fallback.
      const tMusic = await page.evaluate(async () => {
        const { v, music } = globalThis.__aiTest
        music.want('town', true)
        music.tick()
        // Wait briefly for MP3 decode + fade in.
        await new Promise((r) => setTimeout(r, 450))
        return { t: v.context.currentTime, mood: music.state.mood, source: music.state.source }
      })
      await page.waitForTimeout(350)
      const soloMusic = await take(tMusic.t, tMusic.t + 0.3)
      const musicPeakHz = ears.peaks(soloMusic.l, soloMusic.sr, 0, 8192, 1)[0]?.hz ?? 0
      check(tMusic.mood === 'town' && tMusic.source === 'ai' && musicPeakHz > 490 && musicPeakHz < 560, `conductor plays Google AI music/town (source=${tMusic.source}, tone ${musicPeakHz.toFixed(0)} Hz ~ 523 Hz)`)

      const tSlam = await page.evaluate(() => {
        const { v, HIT } = globalThis.__aiTest
        const t = v.context.currentTime
        // Slam 12 simultaneous loud AI hits on top of music to stress-test the shared master ceiling.
        for (let i = 0; i < 12; i++) v.play(HIT.brick, { gain: 1.2, force: 1, size: 1, after: 0.05 })
        return t
      })
      await page.waitForTimeout(450)
      const slamAudio = await take(tSlam, tSlam + 0.4)
      const musicPeak = Math.max(ears.peak(slamAudio.l), ears.peak(slamAudio.r))
      check(musicPeak > 0.1 && musicPeak <= CEILING + 0.002, `combined AI music + 12 simultaneous hits stays strictly under -1 dBFS ceiling (peak ${ears.db(musicPeak).toFixed(2)} dB)`)

      await page.evaluate(() => globalThis.__aiTest.v.ai.playTrack('radio', 'baydrive'))
      for (const [skip, index, id] of [[false, 0, 'first'], [true, 1, 'second'], [true, 0, 'first']]) {
        if (skip) await page.evaluate(() => globalThis.__aiTest.v.ai.stepStationTrack('baydrive'))
        await page.waitForFunction((i) => {
          const pos = globalThis.__aiTest.v.ai.getTrackPosition('baydrive')
          return pos?.trackIndex === i && pos.offsetSec > 0.05
        }, index, { timeout: 5000 })
        const selected = await page.evaluate(() => globalThis.__aiTest.v.ai.currentRadioTrack('baydrive')?.id)
        check(selected === id, `playing track and selected track agree after tuning or skipping to ${id}`)
        if (selected !== id) break
      }

      const switched = await page.evaluate(() => {
        const { v, music } = globalThis.__aiTest
        v.ai.mode = 'synth'
        music.tick()
        return { mode: v.ai.mode, activeTracks: v.ai.stats.activeTracks.length, source: music.state.source }
      })
      check(switched.mode === 'synth' && switched.activeTracks === 0 && switched.source === 'synth', 'live toggle to synth mode cleanly stops AI tracks and falls back to procedural conductor')

      await page.close()
    } finally {
      if (browser) await browser.close()
      appServer.stop()
      packServer.close()
    }
  }
} catch (e) {
  check(false, `unexpected error: ${e.stack ?? e}`)
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`FAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('ai-audio: ok')
