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
//   node test/ai-audio.mjs [--node-only] [--local-packs]

import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CEILING, SET } from '../page/sound/dsp.ts'
import { patch } from '../page/sound/patch.ts'
import { cueOf, makeCeilingCurve } from '../page/sound/ai.ts'
import { ENVIRONMENT_SFX, environmentSound } from '../page/sound/environment.ts'
import { WORLD_PACK_BEDS, WORLD_PACK_SFX } from '../sound/packs/world-cues.mjs'
import { publishAudioImports } from '../sound/bank-write.mjs'
import { findWorldHits, publishWorldBank, scanWorldHits, sustainWorldTone } from '../sound/packs/build-world.mjs'
import { preflightRecordedOverlay } from '../sound/packs/overlay.mjs'
import { copyGameAudioBank, verifyGameAudioBank } from '../sound/packs/game-bank.mjs'
import { BREAK, HIT, WORLD } from '../page/sound/kinds.ts'
import { COMBAT_PATCHES } from '../page/sound/combat.ts'
import { RADIO_PATCHES } from '../page/sound/radio.ts'
import { MOODS, RADIO_MOODS } from '../page/sound/music/compose.ts'
import { powertrainOf } from '../page/living.ts'
import { CANOPY, person } from '../page/person.ts'
import { PHONE_ORDER_PING_A, CASH_CHIME, DOOR_BELL } from '../page/delivery-sound.ts'
import {
  ALL_CATALOG_ITEMS,
  ALL_FAL_ITEMS,
  BED_ITEMS,
  FAL_SFX_ITEMS,
  MUSIC_ITEMS,
  PACK_SFX_CUES,
  PACK_SFX_ITEMS,
  RADIO_ITEMS,
  SFX_SOURCES,
  estimateCostUsd,
} from '../sound/ai-catalog.mjs'
import {
  MAX_ONSET_MS,
  MAX_PEAK_LINEAR,
  encodeAndVerifyMp3,
  extractPackCues,
  inspectDecodedAudio,
  trimAndNormalizePcm,
} from '../sound/packs/extract.mjs'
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
import * as ears from './ears.mjs'
import { CHROME, has, launchChrome, serve } from './kit.mjs'

const nodeOnly = has('node-only')
const localPacks = has('local-packs')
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
  let preflightFailed = false
  if (localPacks) {
    console.log('0. Preflight check for local Sonniss/Nox recording overlay (Node)')
    const preflight = preflightRecordedOverlay()
    check(preflight.ok, preflight.message)
    preflightFailed = !preflight.ok
  }
  if (!preflightFailed) {
  console.log('1. Catalog, cue registry, and ceiling curve (Node)')
  {
    const musicCues = new Set(MUSIC_ITEMS.map((m) => m.cue))
    const radioCues = new Set(RADIO_ITEMS.map((r) => r.cue))
    check(Object.keys(MOODS).every((m) => musicCues.has(m)), `all ${Object.keys(MOODS).length} place MOODS have Lyria catalog entries`)
    check(Object.keys(RADIO_MOODS).every((r) => radioCues.has(r)), `all ${Object.keys(RADIO_MOODS).length} car radio stations have Lyria catalog entries`)
    check(
      ['rain', 'wind', 'fire', 'surf', 'engine', 'engine_high', 'turbo', 'ev_hum', 'ev_motor',
        'waymo_avas', 'scooter_motor', 'scooter_roll', 'police_wail', 'police_yelp'].every((cue) =>
        BED_ITEMS.some((b) => b.cue === cue),
      ) && new Set(BED_ITEMS.map((item) => item.cue)).size === BED_ITEMS.length,
      `all required environmental and vehicle beds are defined with unique cue IDs (${BED_ITEMS.length} catalog entries)`,
    )
    check(FAL_SFX_ITEMS.every((item) => item.prompt && item.durationSec > 0 && item.variations > 0) &&
      new Set(FAL_SFX_ITEMS.map((item) => item.cue)).size === FAL_SFX_ITEMS.length,
    `all ${FAL_SFX_ITEMS.length} per-cue fal.ai SFX items have unique IDs and a complete recipe`)
    const REQUIRED_PACK_CUES = [
      'npc_hit_male', 'npc_hit_female', 'npc_pain_male', 'npc_pain_female', 'police_shots_fired',
      'headshot_dink', 'impact_steel', 'impact_concrete', 'impact_brick', 'impact_wood',
      'impact_glass', 'impact_water', 'impact_flesh',
      'weapon_reload', 'weapon_dryfire', 'weapon_bolt', 'weapon_boom',
    ]
    const packCueSet = new Set(PACK_SFX_CUES.map((c) => c.cue))
    check(
      REQUIRED_PACK_CUES.every((c) => packCueSet.has(c)) &&
        PACK_SFX_ITEMS.length === PACK_SFX_CUES.length &&
        PACK_SFX_ITEMS.every((i) => i.provider === 'pack' && i.pack && i.license && i.attribution) &&
        estimateCostUsd(PACK_SFX_ITEMS) === 0,
      `all ${REQUIRED_PACK_CUES.length} Sonniss/Nox pack combat cues registered in ai-catalog.mjs with pack attribution ($0.00 API cost)`,
    )
    check(
      powertrainOf({ name: 'sports coupe' }) === 'combustion' &&
        powertrainOf({ name: 'Jäger T-Pose' }) === 'electric' &&
        powertrainOf({ name: 'PayMo Robotaxi' }) === 'electric' &&
        powertrainOf({ name: 'Pious Hybrid' }) === 'electric' &&
        powertrainOf({ name: 'VoltZip E-Scooter' }) === 'scooter' &&
        powertrainOf({ name: 'Custom Vehicle', powertrain: 'electric' }) === 'electric',
      'powertrainOf distinguishes combustion cars, electric cars/robotaxis, and electric scooters',
    )

    const sfxCues = new Set(SFX_SOURCES.flatMap((s) => s.slices.map((sl) => sl.cue)))
    for (const item of [...FAL_SFX_ITEMS, ...PACK_SFX_ITEMS]) sfxCues.add(item.cue)
    for (const cue of Object.keys(WORLD_PACK_SFX)) sfxCues.add(cue)
    const taggedPatches = [
      ...Object.values(ENVIRONMENT_SFX),
      ...Object.values(HIT),
      ...Object.values(BREAK),
      ...Object.values(WORLD),
      ...Object.values(COMBAT_PATCHES),
      ...Object.values(RADIO_PATCHES),
      PHONE_ORDER_PING_A,
      CASH_CHIME,
      DOOR_BELL,
    ]
    const untagged = taggedPatches.filter((p) => !cueOf(p))
    // These two procedural layers are intentionally held rather than played as one-shot sample cues.
    const heldOnly = new Set(['combat_saber_hum_harmonic', 'world_police_siren'])
    const unmapped = taggedPatches.map(cueOf).filter((c) => c && !sfxCues.has(c) && !heldOnly.has(c))
    const invalidPatch = taggedPatches.find((p) => !('patch' in patch(JSON.parse(JSON.stringify(p)))))
    check(untagged.length === 0, `all ${taggedPatches.length} built-in SFX patches have registered AI cue IDs`)
    check(unmapped.length === 0, `every sampled SFX cue is catalogued (${sfxCues.size} cues, missing: ${unmapped.join(', ') || 'none'})`)
    check(!invalidPatch, 'WeakMap cue registration never mutates Patch objects (strict patch() schema preserved)')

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
    const recordedDir = join(work, 'existing-recording')
    mkdirSync(recordedDir)
    const existing = { ...gen.manifest, beds: { rain: { ...gen.manifest.beds.rain, source: 'nox', packTakes: ['0749e5b6'] } } }
    writeFileSync(join(recordedDir, 'manifest.json'), JSON.stringify(existing))
    const kept = await generateCatalog({ items: [BED_ITEMS[0]], outDir: recordedDir, rawDir, force: true })
    check(kept.fetched === 0 && kept.processed === 0 && kept.manifest.beds.rain.source === 'nox',
      'generator preserves a recorded bed even with an empty provider cache')

    const raceDir = join(work, 'racing-imports')
    const overrides = join(work, 'new-imports')
    mkdirSync(join(overrides, 'beds'), { recursive: true })
    writeFileSync(join(overrides, 'beds/rain.mp3'), readFileSync(rainWav))
    writeFileSync(join(overrides, 'baydrive.mp3'), readFileSync(radioWav))
    let importedRain
    const race = await generateCatalog({
      items: [BED_ITEMS[0]], outDir: raceDir, rawDir, force: true, falKey: 'mock-fal-key',
      fetchImpl: async () => {
        importLocalAudio(overrides, raceDir)
        importedRain = readFileSync(join(raceDir, 'beds/rain.mp3'))
        return new Response(JSON.stringify({ audio: { url: `data:audio/mpeg;base64,${readFileSync(musicWav).toString('base64')}` } }))
      },
    })
    check(race.fetched === 1 && race.processed === 0 && race.manifest.beds.rain.source === 'flow-music' &&
      race.manifest.radio.baydrive.source === 'flow-music' && importedRain.equals(readFileSync(join(raceDir, 'beds/rain.mp3'))),
    'an import during provider wait keeps both the replaced recording bytes and unrelated imported cues')
    writeFileSync(join(raceDir, 'manifest.json'), '{ invalid JSON')
    const recovered = await generateCatalog({ items: [BED_ITEMS[0]], outDir: raceDir, rawDir })
    check(recovered.fetched === 0 && recovered.processed === 1 &&
      JSON.parse(readFileSync(join(raceDir, 'manifest.json'), 'utf8')).beds.rain.file === 'beds/rain.mp3',
    'generation can replace a corrupt manifest with a valid bank')

    // Flow Music export import matches filenames cleanly and merges into manifest.
    check(matchImportFile('baydrive.mp3')?.type === 'radio' && matchImportFile('music/town.wav')?.type === 'music' && matchImportFile('hit_brick_1.mp3')?.type === 'sfx', 'Flow Music file matcher recognizes music, radio, bed, and SFX naming conventions')
    writeFileSync(join(importDir, 'baydrive.mp3'), readFileSync(radioWav))
    const imp = importLocalAudio(importDir, packDir)
    check(imp.imported === 1 && imp.manifest.radio.baydrive?.source === 'flow-music', 'Flow Music --import processes exported tracks and merges into manifest.json')
    const radioBefore = readFileSync(join(packDir, imp.manifest.radio.baydrive.file))
    const bankBefore = readFileSync(join(packDir, 'manifest.json'))
    writeFileSync(join(importDir, 'baydrive.mp3'), readFileSync(musicWav))
    const importLock = join(packDir, '.manifest-write-lock')
    mkdirSync(importLock)
    let importRefused = false
    try { importLocalAudio(importDir, packDir) }
    catch (error) { importRefused = error.message.includes('Audio bank is being published') }
    finally { rmSync(importLock, { recursive: true }) }
    check(importRefused && radioBefore.equals(readFileSync(join(packDir, imp.manifest.radio.baydrive.file))) &&
      bankBefore.equals(readFileSync(join(packDir, 'manifest.json'))), 'a contended import leaves the published audio and manifest unchanged')
    imp.manifest.radio.baydrive.tracks = [
      { ...imp.manifest.radio.baydrive, id: 'first' },
      { ...imp.manifest.music.town, id: 'second' },
    ]
    writeFileSync(join(packDir, 'manifest.json'), JSON.stringify(imp.manifest))
    const townDur = probeDuration(join(packDir, imp.manifest.music.town.file))
    const brickDur = probeDuration(join(packDir, imp.manifest.sfx.hit_brick.files[0]))
    check(townDur > 2 && brickDur > 0.15 && brickDur < 0.6, `processed MP3 durations valid (music/town ${townDur.toFixed(2)}s, sfx/hit_brick ${brickDur.toFixed(2)}s)`)

    // Pack trimmer strips 80 ms leading silence (<5 ms onset) and clamps peak <= -1 dBFS.
    const sr = 44100
    const leadSamples = Math.round(0.08 * sr)
    const totalSamples = Math.round(0.45 * sr)
    const testPcm = new Float32Array(totalSamples * 2)
    for (let f = leadSamples; f < totalSamples; f++) {
      const env = Math.exp(-(f - leadSamples) / (sr * 0.08))
      const v = Math.sin((2 * Math.PI * 660 * (f - leadSamples)) / sr) * env * 1.4
      testPcm[f * 2] = v
      testPcm[f * 2 + 1] = v
    }
    const trimmed = trimAndNormalizePcm(testPcm, { targetRmsDb: -16, minDurSec: 0.14, maxDurSec: 0.4 })
    const packTestMp3 = join(work, 'pack-trim-test.mp3')
    const trimMetrics = encodeAndVerifyMp3(trimmed, packTestMp3)
    check(
      trimMetrics.onsetMs < MAX_ONSET_MS && trimMetrics.peak <= MAX_PEAK_LINEAR && trimMetrics.nonFinite === 0,
      `pack trimmer strips 80 ms lead silence (onset ${trimMetrics.onsetMs.toFixed(2)} ms < 5 ms, peak ${trimMetrics.peakDb.toFixed(2)} dB <= -1 dBFS)`,
    )

    // Committed pack catalog & extracted manifest/MP3 assets pass full verification.
    const engineDir = dirname(dirname(fileURLToPath(import.meta.url)))
    const packCatalog = JSON.parse(readFileSync(join(engineDir, 'sound', 'packs', 'catalog.json'), 'utf8'))
    check(
      packCatalog.packs?.nox?.wavCount === 1644 && packCatalog.packs?.sonniss?.wavCount === 347,
      `committed pack metadata inventory matches downloads (nox=${packCatalog.packs?.nox?.wavCount}, sonniss=${packCatalog.packs?.sonniss?.wavCount})`,
    )
    const verifyRes = extractPackCues({ verifyOnly: true })
    const maxOnset = Math.max(...verifyRes.results.map((r) => r.onsetMs))
    const maxPeak = Math.max(...verifyRes.results.map((r) => r.peak))
    check(
      verifyRes.verified >= 55 && maxOnset < MAX_ONSET_MS && maxPeak <= MAX_PEAK_LINEAR,
      `all ${verifyRes.verified} committed pack MP3s in manifest.json exist, onset < 5 ms (max ${maxOnset.toFixed(2)} ms), peak <= -1 dBFS (max ${maxPeak.toFixed(3)})`,
    )
  }

  console.log('4. Recorded world cue selection and processing')
  {
    // A tone that only repeats every 4400 samples, in a take that ends right where the search stops: the crossfade
    // after that long repeat must not read past the end.
    const short = Float32Array.from({ length: Math.round(0.205 * 44100) * 2 }, (_, i) => [7, 11, 13].reduce((sum, k) => sum + 0.1 * Math.sin(2 * Math.PI * k * (i >> 1) / 4400), 0))
    const held = sustainWorldTone(short, { from: 0.085, to: 0.205, seconds: 1.2, fade: 0.024 })
    check(held.pcm.every(Number.isFinite), 'sustaining a take that barely covers its crossfade makes no broken samples')
  }
  {
    const pcm = new Float32Array(44100 * 2 * 4)
    for (const at of [0.3, 1.3, 2.7]) pcm.fill(0.18, Math.round(at * 88200), Math.round((at + 0.05) * 88200))
    const windows = findWorldHits(pcm, { count: 3, duration: 0.25, gap: 0.4 }).sort((a, b) => a - b)
    check(windows.length === 3 && windows.every((at, i) => Math.abs(at - [0.3, 1.3, 2.7][i]) < 0.05),
      'long take extractor finds three distinct, separated hits near their attack')
    const longTake = join(work, 'long-transients.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      "aevalsrc='0.6*sin(2*PI*440*t)*(between(t,1,1.05)+between(t,201,201.05))':s=8000:d=203", longTake])
    const longHits = (await scanWorldHits(longTake, { count: 2, duration: 0.2, gap: 0.4 })).sort((a, b) => a - b)
    check(longHits.length === 2 && Math.abs(longHits[0] - 1) < 0.06 && Math.abs(longHits[1] - 201) < 0.06,
      'the streaming scanner finds late hits after decoding more than 64 MiB of PCM')
    const sounds = []
    let material = 10, riding = false, under = false, hour = 12, afoot = true, crowdCount = 0, pierList = [], ambience
    const env = environmentSound({
      play: (p) => sounds.push(cueOf(p)),
      ai: { setAmbience: (levels) => { ambience = { ...levels } }, hasSample: () => true },
    }, {
      riding: () => riding, under: () => under, afoot: () => afoot, kind: (_x, y) => y === -1 ? material : 0,
      rain: () => 0, top: () => material, paving: () => 0, hour: () => hour, falls: () => [],
      crowd: () => crowdCount, piers: () => pierList,
    })
    const at = [0, 0, 0]
    env.feet({ kind: 'step', at, speed: 15 })
    env.feet({ kind: 'land', at: [0, 2.1, 0], speed: 35 })
    env.feet({ kind: 'land', at, speed: 35 })
    material = 12
    env.feet({ kind: 'land', at, speed: 35 })
    riding = true
    env.feet({ kind: 'step', at, speed: 35 })
    riding = false
    env.pass([4, 1, 9], 35)
    env.pass([4, 1, 9], 35)
    env.laugh(at)
    env.frame(at, 2.0, under, false, 1, 2)
    env.pass([4, 1, 9], 28, 'tram')
    env.frame(at, 2.0, under, false, 1, 2)
    env.pass([4, 1, 9], 45, 'train')
    env.frame(at, 2.0, under, false, 1, 2)
    env.pass([4, 1, 9], 38, 'truck')
    env.bark([12, 0, 0])
    material = 3
    crowdCount = 16
    pierList = [[200, 0, 0]]
    env.frame(at, 0.5, under, false, 1, 2)
    const day = { ...ambience }
    crowdCount = 4
    env.frame(at, 0.5, under, false, 1, 2)
    const sparse = { ...ambience }
    crowdCount = 0
    env.frame(at, 0.5, under, false, 1, 2)
    const emptyHill = { ...ambience }
    hour = 2
    pierList = []
    env.frame(at, 0.5, under, false, 1, 2)
    const night = ambience
    under = true
    env.frame(at, 0.05, under, false, 1, 2)
    env.frame(at, 0.1, under, false, 1, 2)
    env.frame(at, 0.5, under, false, 1, 2)
    check(sounds.join(',') === 'world_step_wood,world_land_wood,world_land_wood,world_land_metal,world_pass,world_npc_laugh,world_pass_tram,world_pass_train,world_pass_truck,world_dog_bark,world_splash',
      'wood landings, transit/truck pass-bys, dog barks, and environment cues stay intact')
    check(WORLD_PACK_BEDS.amb_city_night.take.crc !== '1b641eb7',
      'night city ambient bed uses a calm distant urban wash rather than nightlife walla/laughter')
    check(day.amb_park > 0 && day.amb_playground > 0 && sparse.amb_crowd === 0 && emptyHill.amb_playground === 0 && day.amb_crowd > 0 && day.amb_boat > 0 && day.amb_night === 0 && night.amb_night > 0 && night.amb_park === 0 && night.amb_playground === 0 && Object.values(ambience).every((v) => v === 0),
      'daytime park, playground, crowd, and pier boat crossfade cleanly and stay silent on sparse streets, empty hills, and underwater')

    const originalMatchMedia = globalThis.matchMedia
    globalThis.matchMedia = () => ({ matches: false })
    try {
      const landings = []
      const walker = person({
        send() {}, wake() {}, own: false, kind: () => 0,
        input: { push: () => () => {}, turn: () => [0, 0], stick: [0, 0], held: () => false },
        pose: { x: 0, y: 20, z: 0, yaw: 0, pitch: 0 }, folk: { from: [] }, seed: 1,
        onFoot: (event) => { if (event.kind === 'land') landings.push(event.speed) },
      })
      const report = (y, feet, aloft = false) => {
        walker.heard({ figure: 1, bodies: 1, steppedSeconds: 0.1, steps: 12 }, {
          figures: [{ id: 1, com: [2, 7, 1.5] }],
          moves: [{ id: 1, pos: [0, y, 0] }],
          live: [{ id: 1, frame: [0, 0, 0, 1], feet, aloft }],
        })
        walker.frame(0.1)
      }
      walker.walk(true)
      report(200, 2)
      report(180, 0)
      report(160, 0)
      walker.canopy = true
      const opened = walker.canopy
      for (let y = 156; y >= 116; y -= 4) report(y, 0, true)
      report(112, 2)
      check(opened && landings.length === 1 && landings[0] <= CANOPY.sink + 1,
        `the canopy landing uses its descent speed after a fast fall (${landings.join(', ')} cells/s)`)

    } finally {
      if (originalMatchMedia) globalThis.matchMedia = originalMatchMedia
      else delete globalThis.matchMedia
    }

    const bundled = join(work, 'published-nox')
    const overlay = join(work, 'published-sonniss')
    const row = (files) => ({
      cue: 'test', kind: 'sfx', entry: { files },
      clips: files.map((rel) => ({ rel, path: join(packDir, 'beds/rain.mp3') })),
    })
    publishWorldBank(bundled, [row(['sfx/test_0.mp3', 'sfx/test_1.mp3'])])
    publishWorldBank(bundled, [row(['sfx/test_0.mp3'])])
    const stamp = statSync(join(bundled, 'manifest.json')).mtimeMs
    const old = 'recorded/sfx/test-0000000000000001.mp3'
    const current = 'recorded/sfx/test-0000000000000002.mp3'
    publishWorldBank(bundled, [])
    publishWorldBank(overlay, [row([old])], { local: true })
    publishWorldBank(overlay, [row([current])], { local: true })
    check(!existsSync(join(bundled, 'sfx/test_1.mp3')) && !existsSync(join(overlay, old)) &&
      existsSync(join(overlay, current)) && statSync(join(bundled, 'manifest.json')).mtimeMs === stamp,
    'rebuilt banks prune superseded takes and an overlay-only batch leaves the bundled manifest alone')

    const manifestFile = join(bundled, 'manifest.json')
    const verifiedTake = 'sfx/test_0-f7601aebbb682a2c.mp3'
    const next = row([verifiedTake])
    next.entry.packTakes = ['74d674cd']
    publishWorldBank(bundled, [next, { ...row(['sfx/generated.mp3']), cue: 'generated' }])

    publishWorldBank(bundled, [{ cue: 'rain', kind: 'beds', entry: { file: 'beds/test_rain.mp3', packTakes: ['a4d142ac'] },
      clips: [{ rel: 'beds/test_rain.mp3', path: join(packDir, 'beds/rain.mp3') }] }])
    const imported = { version: 1, music: {}, radio: {}, beds: { rain: { file: 'beds/rain.mp3' } },
      sfx: { test: { files: ['sfx/test_1.mp3'] } } }
    publishAudioImports(bundled, imported)
    const importedBank = JSON.parse(readFileSync(manifestFile, 'utf8'))
    check(importedBank.sfx.test.files.includes(verifiedTake) && importedBank.sfx.test.files.includes('sfx/test_1.mp3') &&
      importedBank.sfx.generated?.files.length === 1 && importedBank.beds.rain.file === 'beds/rain.mp3',
    'audio import preserves current variations and unrelated cues while replacing an explicitly imported bed')

    const partial = join(work, 'partial-overlay')
    const partialGame = join(work, 'partial-game')
    const thunder = 'recorded/sfx/thunder-0000000000000011.mp3'
    publishWorldBank(partial, [{ ...row([thunder]), cue: 'world_thunder' }], { local: true })
    copyGameAudioBank(bundled, partialGame, { overlay: partial })
    const partialBank = JSON.parse(readFileSync(join(partialGame, 'manifest.json'), 'utf8'))
    let productionRejected = false
    try { verifyGameAudioBank(partialGame) }
    catch (error) { productionRejected = error.message.includes('Sonniss recording') }
    check(partialBank.recordedBank?.clips[thunder] && productionRejected,
      'a local build can audition a single recording while production requires the full overlay')

    const missingPreflight = preflightRecordedOverlay(join(work, 'absent-overlay'))
    const partialPreflight = preflightRecordedOverlay(partial)
    check(
      !missingPreflight.ok && missingPreflight.status === 'missing-root' && /missing local recording overlay root/i.test(missingPreflight.message),
      'overlay preflight reports a missing overlay root distinctly with its resolved path',
    )
    check(
      !partialPreflight.ok &&
        partialPreflight.status === 'partial' &&
        partialPreflight.missingCues.includes('hit_concrete') &&
        !partialPreflight.missingCues.includes('world_thunder') &&
        partialPreflight.message.includes('hit_concrete'),
      'overlay preflight reports a partial overlay and names missing required cues explicitly (hit_concrete)',
    )

    const command = fileURLToPath(new URL('../sound/packs/build-world.mjs', import.meta.url))
    const verified = execFileSync(process.execPath, [command, '--verify', ...(localPacks ? ['--local'] : [])], { encoding: 'utf8' }).trim()
    check(verified.startsWith('ok:'), verified)
  }

  if (!nodeOnly) {
    console.log('5. Real Chrome Web Audio playback, spatial delay, underwater muffle & ceiling')
    const gameDir = join(work, 'game-audio')
    if (localPacks) {
      copyGameAudioBank(fileURLToPath(new URL('../page/sound/ai/', import.meta.url)), gameDir)
      verifyGameAudioBank(gameDir)
      check(!existsSync(join(gameDir, 'recorded')), 'the game packages new Sonniss clips without loose files')
    }
    let recordingRequests = 0
    let woodRequests = 0
    const packServer = createServer((req, res) => {
      const rel = (req.url || '/').replace(/^\/+/, '').split('?')[0]
      const full = rel.startsWith('game/') ? join(gameDir, rel.slice(5)) : join(packDir, rel)
      if (!existsSync(full)) { res.writeHead(404); res.end('missing'); return }
      if (rel.startsWith('game/world-recordings-') && ++recordingRequests === 1) {
        res.writeHead(503).end('retry')
        return
      }
      if (rel.startsWith('game/sfx/world_step_wood_') && ++woodRequests === 1) {
        res.writeHead(503).end('retry')
        return
      }
      const type = rel.endsWith('.json') ? 'application/json' : rel.endsWith('.bin') ? 'application/octet-stream' : 'audio/mpeg'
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

    const appServer = await serve('/dev/null', localPacks ? ['--recorded-sound'] : [])
    let browser
    try {
      // The lab runs Web Audio and DOM only. Keep this check independent of the rendering queue.
      browser = await launchChrome({ ...CHROME, args: ['--disable-gpu'] })
      const page = await (await browser.newContext({ viewport: { width: 800, height: 600 } })).newPage()
      page.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
      await page.goto(`${appServer.url}/page/sound/lab.html`)
      await page.mouse.click(200, 200)

      // Mount a dedicated Sound instance pointed at our temporary AI pack manifest and tap `voice.out`.
      const setup = await page.evaluate(async (mUrl) => {
        const [{ sound, SET, BUS }, { HIT }, { conductor }] = await Promise.all([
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
        globalThis.__aiTest = { v, SET, BUS, HIT, music, parts, sr: v.context.sampleRate }
        return { ok, stats: v.ai.stats }
      }, manifestUrl)

      check(setup.ok && setup.stats.tracksAvailable === 2 && setup.stats.bedsAvailable === 1 && setup.stats.sfxAvailable >= 7, `browser loaded AI manifest (${setup.stats.tracksAvailable} tracks, ${setup.stats.bedsAvailable} bed, ${setup.stats.sfxAvailable} SFX, ${setup.stats.decodedBuffers} decoded)`)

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
      const tRain = await page.evaluate(async () => {
        const { v, SET } = globalThis.__aiTest
        const until = Date.now() + 3000
        while (!v.ai.hasBed('rain') && Date.now() < until) await new Promise((done) => setTimeout(done, 30))
        await v.context.suspend()
        v.set(SET.rain, 1)
        v.flush()
        await v.context.resume()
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
      check(rainHz > 840 && rainHz < 920 && ears.rms(rainMuffled.l) < ears.rms(rainDry.l) * 0.45, `AI rain set while suspended starts on resume at ${rainHz.toFixed(0)} Hz and underwater muffle attenuates it by ${ears.db(ears.rms(rainMuffled.l) / Math.max(1e-6, ears.rms(rainDry.l))).toFixed(1)} dB`)

      // The realm's actual bundled MP3 bank, reached through the normal hearing API.
      const recorded = await page.evaluate(async ({ gameManifest, missingManifest }) => {
        const [{ sound }, { hearing }, { HIT, BREAK }, { ENVIRONMENT_SFX }] = await Promise.all([
          import('/page/sound/sound.ts'), import('/page/sound/world.ts'), import('/page/sound/kinds.ts'), import('/page/sound/environment.ts'),
        ])
        const voice = await sound({ aiMode: 'ai', aiManifestUrl: gameManifest ?? undefined })
        await voice.context.resume()
        await voice.ai.ready
        const offline = await sound({ aiMode: 'ai', aiManifestUrl: missingManifest })
        await offline.context.resume()
        await offline.ai.ready
        const legacyImpact = offline.play(HIT.concrete)
        await offline.context.close()
        const coldIsQuiet = !voice.play(ENVIRONMENT_SFX.pass, { sampleOnly: true })
        let hour = 12, top = 3, rain = 0, crowdN = 0, pierAt = []
        const realm = hearing(voice, {
          ground: () => 0, top: () => top, kind: (_x, y) => y === -1 ? 10 : 0, paving: () => 0,
          under: () => false, afoot: () => true, rain: () => rain, hour: () => hour, making: () => false,
          flames: () => new Float32Array(), bodies: () => 0,
          crowd: () => crowdN, piers: () => pierAt,
        }, { music: false })
        const near = [0, 20, 0], foot = [0, 0, 0]
        realm.frame(near, 0, 0.5)
        const noxVehicleCues = [
          'world_step_wood', 'world_land_wood',
          'world_car_handbrake', 'world_car_stop', 'world_car_window',
          'world_car_seatbelt', 'world_car_trunk', 'world_car_wiper',
        ]
        const until = Date.now() + 8000
        while (Date.now() < until && !(voice.ai.stats.activeBeds.includes('amb_park') && noxVehicleCues.every((c) => voice.ai.hasSample(c)))) {
          await new Promise((r) => setTimeout(r, 50))
        }
        const before = voice.ai.stats.sfxPlayed
        realm.environment.feet({ kind: 'step', at: foot, speed: 15 })
        realm.environment.feet({ kind: 'land', at: foot, speed: 45 })
        for (const ev of ['handbrake', 'stop', 'window', 'seatbelt', 'trunk', 'wiper']) {
          realm.carEvent(ev, 0.75, 'combustion')
        }
        voice.flush()
        const played = voice.ai.stats.sfxPlayed - before
        const park = voice.ai.stats.activeBeds.includes('amb_park')
        hour = 2
        realm.frame(near, 0, 0.5)
        const nightDeadline = Date.now() + 8000
        while (Date.now() < nightDeadline && !voice.ai.stats.activeBeds.includes('amb_night')) {
          await new Promise((done) => setTimeout(done, 50))
        }
        const night = voice.ai.stats.activeBeds.includes('amb_night')
        let shipped = null
        if (gameManifest) {
          hour = 12
          top = 6
          crowdN = 16
          pierAt = [[100, 20, 0]]
          realm.drive({ rpm: 0.5, load: 0.6, tone: 0.3, slip: 0.85, roll: 0.4, rough: 0.9, kind: 'combustion', car: 'test' })
          realm.frame(near, 0, 0.5)
          const until = Date.now() + 5000
          const cues = ['world_pass', 'world_pass_tram', 'world_pass_train', 'world_pass_truck', 'world_dog_bark', 'world_thunder', 'hit_concrete', 'hit_steel', 'break_glass']
          const beds = ['amb_city', 'amb_crowd', 'amb_boat', 'tire_gravel']
          while (Date.now() < until && !(beds.every((b) => voice.ai.stats.activeBeds.includes(b)) && cues.every((cue) => voice.ai.hasSample(cue)))) {
            await new Promise((r) => setTimeout(r, 50))
            realm.frame(near, 0, 0.05)
          }
          const before = voice.ai.stats.sfxPlayed
          realm.environment.pass([40, 10, 60], 38, 'car')
          realm.frame(near, 0, 2.0)
          realm.environment.pass([40, 10, 60], 26, 'tram')
          realm.frame(near, 0, 2.0)
          realm.environment.pass([40, 10, 60], 45, 'train')
          realm.frame(near, 0, 2.0)
          realm.environment.pass([40, 10, 60], 38, 'truck')
          realm.environment.bark([15, 20, 15])
          const afterPass = voice.ai.stats.sfxPlayed
          rain = 0.9
          for (let i = 0; i < 125 && voice.ai.stats.sfxPlayed === afterPass; i++) realm.frame(near, 0, 0.5)
          const afterThunder = voice.ai.stats.sfxPlayed
          top = 3
          rain = 0
          realm.frame(near, 0, 0.5)
          const playDeadline = Date.now() + 4000
          while (Date.now() < playDeadline && !voice.ai.stats.activeBeds.includes('amb_playground')) {
            await new Promise((r) => setTimeout(r, 50))
          }
          shipped = {
            city: voice.ai.stats.activeBeds.includes('amb_city'),
            crowd: voice.ai.stats.activeBeds.includes('amb_crowd'),
            boat: voice.ai.stats.activeBeds.includes('amb_boat'),
            playground: voice.ai.stats.activeBeds.includes('amb_playground'),
            gravel: voice.ai.stats.activeBeds.includes('tire_gravel'),
            pass: afterPass === before + 5,
            thunder: afterThunder === afterPass + 1,
            materials: [HIT.concrete, HIT.steel, BREAK.glass].every((patch) => voice.play(patch)),
          }
          realm.drive(null)
          crowdN = 0
          pierAt = []
          top = 6
          hour = 2
          realm.frame(near, 0, 0.5)
          const cityNightDeadline = Date.now() + 4000
          while (Date.now() < cityNightDeadline && !voice.ai.stats.activeBeds.includes('amb_city_night')) {
            await new Promise((r) => setTimeout(r, 50))
          }
          shipped.cityNight = voice.ai.stats.activeBeds.includes('amb_city_night')
        }
        voice.ai.mode = 'synth'
        const noStandIn = !voice.play(ENVIRONMENT_SFX.stepWood, { sampleOnly: true })
        await new Promise((r) => setTimeout(r, 3100))
        const cleared = !voice.ai.stats.activeBeds.some((name) => name.startsWith('amb_'))
        await voice.context.close()
        return { played, park, night, coldIsQuiet, noStandIn, cleared, shipped, legacyImpact }
      }, { gameManifest: localPacks ? `http://127.0.0.1:${packPort}/game/manifest.json` : null, missingManifest: `http://127.0.0.1:${packPort}/missing.json` })
      check(recorded.legacyImpact, 'legacy impacts still play if the sample manifest is unavailable')
      if (localPacks) {
        check(recordingRequests === 2 && recorded.shipped && Object.values(recorded.shipped).every(Boolean),
          `the packaged game recovers from an initial fetch failure and plays all Sonniss cues and beds (${JSON.stringify(recorded.shipped)})`)
        check(woodRequests >= 2 && recorded.played === 8, `wood step, landing, and 6 Nox vehicle foley cues play in Chrome (${recorded.played}/8)`)
      }
      check(recorded.played === 8 && recorded.park && recorded.night && recorded.coldIsQuiet && recorded.noStandIn && recorded.cleared,
        `wood step, landing, and Nox vehicle foley play in Chrome (${recorded.played}/8), park/night beds start (${recorded.park}/${recorded.night}), a cold clip stays quiet and fading beds clear (${recorded.coldIsQuiet}/${recorded.cleared})`)

      // The bundled car horn, held through the real hearing API for longer than its clip: it must loop without a gap
      // and stop when let go.
      const horn = await page.evaluate(async () => {
        const [{ sound }, { hearing }] = await Promise.all([import('/page/sound/sound.ts'), import('/page/sound/world.ts')])
        const voice = await sound({ aiMode: 'ai' })
        await voice.context.resume()
        await voice.ai.ready
        await voice.context.audioWorklet.addModule('/page/sound/tap.ts')
        const tap = new AudioWorkletNode(voice.context, 'village-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] })
        voice.out.connect(tap)
        const parts = []
        tap.port.onmessage = (e) => parts.push(e.data)
        const ears = hearing(voice, { ground: () => 0, paving: () => 0, rain: () => 0, under: () => false, flames: () => new Float32Array(), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0 }, { music: false })
        const until = Date.now() + 5000
        while (Date.now() < until && !voice.ai.hasSample('world_car_horn')) await new Promise((r) => setTimeout(r, 40))
        const before = voice.ai.stats.sfxPlayed
        const from = voice.context.currentTime
        ears.horn(true)
        await new Promise((r) => setTimeout(r, 3200))
        const let_go = voice.context.currentTime
        ears.horn(false)
        await new Promise((r) => setTimeout(r, 800))
        const sr = voice.context.sampleRate
        // RMS of each 20 ms between two times.
        const blocks = (a, b) => {
          const out = []
          for (let t = a; t + 0.02 <= b; t += 0.02) {
            const i0 = Math.round(t * sr), i1 = Math.round((t + 0.02) * sr)
            let sum = 0
            for (const p of parts) for (let i = Math.max(0, i0 - p.from); i < p.l.length && p.from + i < i1; i++) sum += p.l[i] ** 2
            out.push(Math.sqrt(sum / (i1 - i0)))
          }
          return out
        }
        const held = blocks(from + 0.2, let_go - 0.05), after = blocks(let_go + 0.4, let_go + 0.6)
        const played = voice.ai.stats.sfxPlayed - before
        // Traffic's honks, through real sample playback: one, then two when annoyed.
        const honks = voice.ai.stats.sfxPlayed
        ears.trafficHorn([0, 0, -40], false)
        const single = voice.ai.stats.sfxPlayed - honks
        ears.trafficHorn([0, 0, -40], true)
        const annoyed = voice.ai.stats.sfxPlayed - honks - single
        await new Promise((r) => setTimeout(r, 900))
        // The synth pair this replaces, held the same way, for loudness.
        voice.ai.mode = 'synth'
        const synthFrom = voice.context.currentTime
        ears.horn(true)
        voice.flush() // synth notes wait for a frame
        await new Promise((r) => setTimeout(r, 1200))
        const synthTo = voice.context.currentTime
        ears.horn(false)
        await new Promise((r) => setTimeout(r, 200))
        const rms = (xs) => Math.sqrt(xs.reduce((sum, x) => sum + x * x, 0) / xs.length)
        const synth = rms(blocks(synthFrom + 0.3, synthTo - 0.05))
        await voice.context.close()
        const sorted = [...held].sort((a, b) => a - b)
        return { played, single, annoyed, synth, level: rms(held), seconds: let_go - from, min: sorted[0], mid: sorted[sorted.length >> 1], max: sorted.at(-1), after: Math.max(...after) }
      })
      // 1 dB is about the smallest change in a steady tone's level that a listener notices.
      check(horn.played === 1 && horn.mid > 0.02 && horn.min > horn.mid * 0.89 && horn.max < horn.mid * 1.12 && horn.after < horn.mid * 0.05,
        `the recorded horn holds steady for ${horn.seconds.toFixed(1)} s (20 ms blocks ${horn.min.toFixed(3)}–${horn.max.toFixed(3)}, middle ${horn.mid.toFixed(3)}) and stops when let go (${horn.after.toFixed(4)})`)
      const against = 20 * Math.log10(horn.level / horn.synth)
      check(horn.single === 1 && horn.annoyed === 2, `traffic honks play the recording once, or twice when annoyed (${horn.single}/${horn.annoyed})`)
      check(Math.abs(against) < 3, `the recorded horn is about as loud as the synth horn it replaces (${against.toFixed(1)} dB)`)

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
