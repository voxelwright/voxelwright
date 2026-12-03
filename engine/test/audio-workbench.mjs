// Audio Workbench & `voxelwright-audio` MCP verification:
// 1) Core AudioLibraryService: catalog hydration, config editing, mocked fal.ai & Lyria regeneration
//    into staged drafts, waveform analysis, variation-slot replacement, local file import, HTTP URL import,
//    draft commit/discard, and FM radio station & playlist CRUD (add/update/delete station, add/reorder/remove tracks).
// 2) HTTP Server + Streamable HTTP MCP (`POST /mcp`) + Range audio serving + cross-origin rejection.
// 3) Standalone stdio MCP process (`engine/sound/workbench/mcp.mjs`) end-to-end JSON-RPC 2.0 test.
// 4) Real Chrome UI verification of the Audio Workbench web app on the Voxelmorphism kit (mode keys, search,
//    kit parts in the inspector, no part or canvas build-up across 20 cue switches, waveform canvas,
//    station creation, MCP modal, zero console/page errors).
//
//   node test/audio-workbench.mjs [--node-only]

import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { AudioLibraryService, analyzeAudioFile } from '../sound/workbench/library.mjs'
import { readOverlay, withRecordings } from '../sound/packs/overlay.mjs'
import { AUDIO_MCP_TOOLS } from '../sound/workbench/mcp.mjs'
import { createAudioWorkbenchServer } from '../sound/workbench/server.mjs'
import * as ears from './ears.mjs'
import { chrome, has } from './kit.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const engineRoot = dirname(here)
const nodeOnly = has('node-only')
const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const work = mkdtempSync(join(tmpdir(), 'vw-audio-workbench-'))

function makeMp3(outPath, freqHz, durSec = 1.2) {
  const sr = 44100
  const n = Math.round(sr * durSec)
  const l = new Float32Array(n)
  const r = new Float32Array(n)
  const w = (2 * Math.PI * freqHz) / sr
  for (let i = 0; i < n; i++) {
    const s = Math.sin(w * i) * 0.65
    l[i] = s
    r[i] = s
  }
  const tmpWav = `${outPath}.wav`
  ears.wav(tmpWav, l, r, sr)
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', tmpWav, '-c:a', 'libmp3lame', '-b:a', '96k', outPath], { stdio: 'pipe' })
  rmSync(tmpWav, { force: true })
  return readFileSync(outPath)
}

let mediaServer = null
let wbServer = null

try {
  const mp3A = makeMp3(join(work, 'toneA.mp3'), 440, 1.0)
  const mp3B = makeMp3(join(work, 'toneB.mp3'), 660, 1.2)
  const mp3Music = makeMp3(join(work, 'music.mp3'), 523.25, 4.0)

  // Local HTTP server for URL import tests (direct MP3 + HTML rejection check).
  mediaServer = createServer((req, res) => {
    if (req.url === '/track.mp3') {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' })
      res.end(mp3Music)
    } else if (req.url === '/page.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<html><body>not direct audio</body></html>')
    } else {
      res.writeHead(404)
      res.end('nope')
    }
  })
  await new Promise((r) => mediaServer.listen(0, '127.0.0.1', r))
  const mediaUrl = `http://127.0.0.1:${mediaServer.address().port}`

  const mockFetch = async (url, init) => {
    const u = String(url)
    if (u.includes('fal.run')) {
      return new Response(
        JSON.stringify({ audio: { url: `data:audio/mpeg;base64,${mp3A.toString('base64')}` } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({ outputs: [{ type: 'audio', mime_type: 'audio/mp3', data: mp3Music.toString('base64') }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return fetch(url, init)
  }

  console.log('1. Core AudioLibraryService: catalog, regeneration drafts, upload, URL import & radio CRUD')
  const outDir = join(work, 'ai-pack')
  const catalogPath = join(work, 'catalog.json')
  const stagingDir = join(work, 'staging')
  mkdirSync(outDir, { recursive: true })

  const lib = new AudioLibraryService({ outDir, catalogPath, stagingDir, fetchImpl: mockFetch })
  {
    const all = lib.listItems()
    const sfxCount = all.filter((i) => i.kind === 'sfx').length
    const bedCount = all.filter((i) => i.kind === 'bed').length
    const musicCount = all.filter((i) => i.kind === 'music').length
    const stations = lib.listRadioStations()
    check(sfxCount === 101 && bedCount === 16 && musicCount === 7 && stations.length === 3, `catalog hydrated (${sfxCount} SFX, ${bedCount} beds, ${musicCount} place music, ${stations.length} built-in FM stations)`)

    // Update prompt & config without API call.
    const updated = lib.updateConfig('sfx/world_car_horn', { prompt: 'Deep vintage brass San Francisco horn blast', durationSec: 1.1 })
    check(updated.prompt === 'Deep vintage brass San Francisco horn blast' && updated.durationSec === 1.1 && existsSync(catalogPath), 'updateConfig persists edited prompt and settings to catalog.json')

    // Regenerate into a staged draft (does not touch live outDir yet).
    const reg = await lib.regenerate('sfx/world_car_horn', { falKey: 'mock-fal', save: false })
    check(!reg.saved && reg.draft?.draftId && reg.item.drafts.length === 1 && !existsSync(join(outDir, 'sfx/world_car_horn_0.mp3')), 'regenerate(save=false) creates staged preview draft without mutating saved pack')
    check(Array.isArray(reg.draft.fileDetails?.[0]?.peaks) && reg.draft.fileDetails[0].peaks.length === 80, 'waveform analysis computes 80-bar amplitude envelope and peak/RMS metrics')
    const bell = join(work, 'bright-bell.mp3')
    makeMp3(bell, 7500, 0.8)
    const meter = analyzeAudioFile(bell)
    check(meter.peakDb > -8 && meter.rmsDb > -12 && meter.peaks.filter(p => p > 0.3).length > 65,
      'the scope and level meters include high-frequency content such as a scooter bell')

    // Commit draft to live pack.
    const saved = lib.saveDraft(reg.draft.draftId)
    check(saved.saved && existsSync(join(outDir, 'sfx/world_car_horn_0.mp3')) && saved.item.drafts.length === 0, 'saveDraft commits MP3 to live pack, updates manifest.json, and clears staging')

    // Single-variation replacement on a multi-variation SFX cue.
    const v0 = await lib.regenerate('sfx/hit_brick', { falKey: 'mock-fal', variations: 2, save: true })
    check(v0.item.files.length === 2, 'multi-variation SFX regeneration produces 2 variation files')
    const v1 = lib.importBuffer('sfx/hit_brick', { bytes: mp3B, filename: 'custom_brick.mp3', variationIndex: 1, save: true })
    check(v1.item.files.length === 2 && v1.item.files.includes('sfx/hit_brick_0.mp3') && v1.item.files.includes('sfx/hit_brick_1.mp3'), 'variationIndex upload replaces only slot #1 while preserving slot #0')

    // Discard draft path.
    const discDraft = lib.importLocalFile('music/town', join(work, 'music.mp3'), { save: false })
    check(!discDraft.saved && lib.loadDrafts().length === 1, 'importLocalFile stages draft for auditioning')
    lib.discardDraft(discDraft.draft.draftId)
    check(lib.loadDrafts().length === 0 && !existsSync(join(outDir, 'music/town.mp3')), 'discardDraft cleans up staging without touching saved pack')

    // Import from direct HTTP URL + verify HTML rejection.
    const urlRes = await lib.importFromUrl('music/town', `${mediaUrl}/track.mp3`, { save: true })
    check(urlRes.saved && existsSync(join(outDir, 'music/town.mp3')) && urlRes.item.sourceUrl === `${mediaUrl}/track.mp3`, 'importFromUrl downloads, processes with ffmpeg, and saves direct audio link')
    let htmlErr = ''
    try { await lib.importFromUrl('music/coast', `${mediaUrl}/page.html`) } catch (e) { htmlErr = e.message }
    check(/HTML|direct audio/i.test(htmlErr), 'importFromUrl rejects non-audio HTML pages with clear guidance')

    // FM Radio Station & Playlist CRUD.
    const createdSt = lib.addRadioStation({ id: 'mission_lofi', name: 'Mission Lo-Fi', freq: '101.5', accent: '#7c6cff', subtitle: 'Late Night SF Beats', bpm: 92 })
    check(createdSt.id === 'mission_lofi' && createdSt.freq === '101.5' && !createdSt.builtin, 'addRadioStation creates custom FM station with slug and metadata')

    const t1 = await lib.addRadioTrack('mission_lofi', { sourceType: 'generate', title: 'Valencia Fog', prompt: 'Warm lo-fi hip hop', apiKey: 'mock-gemini', save: true })
    const t2 = await lib.addRadioTrack('mission_lofi', { sourceType: 'url', title: 'Dolores Sunset', url: `${mediaUrl}/track.mp3`, save: true })
    const t3 = await lib.addRadioTrack('mission_lofi', { sourceType: 'existing', sourceId: 'music/town', title: 'Town Remix', save: true })
    check(t1.saved && t2.saved && t3.saved && t3.station.tracks.length === 3, 'addRadioTrack supports AI generation, URL import, and copying existing library tracks')

    const reordered = lib.reorderRadioTracks('mission_lofi', [t3.trackId, t1.trackId, t2.trackId])
    check(reordered.tracks[0].id === t3.trackId && reordered.tracks[2].id === t2.trackId, 'reorderRadioTracks persists new playlist order')

    const manifestAfter = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'))
    check(
      Array.isArray(manifestAfter.stations) &&
        manifestAfter.stations.some((s) => s.id === 'mission_lofi' && s.tracks.length === 3) &&
        manifestAfter.radio.mission_lofi?.tracks?.length === 3,
      'manifest.json stays backwards-compatible and carries stations[] + multi-track radio entries for in-car radio',
    )

    const removed = lib.removeRadioTrack('mission_lofi', t2.trackId, { deleteFile: true })
    check(removed.station.tracks.length === 2, 'removeRadioTrack removes track from station playlist')

    let builtinBlocked = false
    try { lib.deleteRadioStation('baydrive') } catch { builtinBlocked = true }
    check(builtinBlocked, 'deleteRadioStation protects built-in stations unless force=true')

    const delCustom = lib.deleteRadioStation('mission_lofi', { deleteFiles: true })
    check(delCustom.deleted && !lib.listRadioStations().some((s) => s.id === 'mission_lofi'), 'deleteRadioStation removes custom station cleanly')
  }

  // The Effects and Beds tabs show installed assignments. Give the UI real files for a few
  // different activities, including an active cue outside the generator's template catalog.
  const bank = lib.loadFullManifest()
  const recordingId = 'nox:fixture/Wood.wav'
  for (const cue of ['hit_wood','world_step','world_step_wood','world_land','combat_tennis_net']) {
    bank.sfx[cue] = {files:bank.sfx.hit_brick.files, duration:1, source:'nox', from:[recordingId]}
  }
  bank.beds.rain = {file:'music/town.mp3', duration:4, loop:true, source:'nox', from:[recordingId]}
  lib.saveFullManifest(bank)

  console.log('2. Audio Workbench HTTP Server + Streamable HTTP MCP (`POST /mcp`)')
  wbServer = await createAudioWorkbenchServer({
    port: 0,
    packRoot: join(work, 'sources'),
    outDir,
    catalogPath,
    stagingDir,
    writeRuntimeState: false,
    fetchImpl: mockFetch,
  })
  {
    const homeRes = await fetch(`${wbServer.url}/`)
    const homeHtml = await homeRes.text()
    check(homeRes.status === 200 && homeHtml.includes('Audio Workbench'), 'GET / serves Audio Workbench HTML')

    const evilRes = await fetch(`${wbServer.url}/api/status`, { headers: { Origin: 'https://evil.example' } })
    check(evilRes.status === 403, 'cross-origin request is rejected with HTTP 403')

    const recordings = await fetch(wbServer.url + '/api/packs/catalog').then(r => r.json())
    const source = recordings.find(e => e.pack === 'nox' && e.dur >= 1)
    const fixture = join(work, 'sources', source.pack, source.id.slice(source.pack.length + 1))
    mkdirSync(dirname(fixture), { recursive: true })
    execFileSync('ffmpeg', ['-v','error','-i',join(work,'toneA.mp3'),fixture])
    const wav = await fetch(wbServer.url + '/api/packs/source?' + new URLSearchParams({id: source.id}), {headers: {Range:'bytes=0-7'}})
    check(wav.status === 206 && (await wav.arrayBuffer()).byteLength === 8, 'catalog recording streams with byte ranges from the configured pack root')
    const allCues = () => fetch(wbServer.url + '/api/packs/cues').then(r => r.json())
    const original = (await allCues()).find(c => c.id === 'sfx/world_car_horn')
    const edit = (action, body) => fetch(wbServer.url + '/api/packs/' + action, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)})
    const selection = {id:original.id,revision:original.revision,source:source.id,start:0.1,duration:0.5}
    const preview = await edit('preview',selection)
    check(preview.ok && preview.headers.get('content-type') === 'audio/mpeg' && (await preview.arrayBuffer()).byteLength > 500 &&
      (await allCues()).find(c => c.id === original.id).revision === original.revision, 'preview renders the selected cut without changing game playback')
    const assigned = await edit('assign',selection).then(r => r.json())
    const effective = withRecordings(lib.loadFullManifest(), readOverlay(join(work,'.recorded-sound')))
    check(assigned.edited && effective.sfx.world_car_horn.files[0] === assigned.files[0] && effective.sfx.world_car_horn.from[0] === source.id,
      'assign changes the manifest the local game resolves and records source provenance')
    check((await edit('assign',selection)).status === 409, 'stale tab cannot overwrite a newer assignment')
    check((await edit('assign',{...selection,revision:assigned.revision,start:source.dur})).status === 400, 'out-of-range cut is rejected')
    const restored = await edit('restore',{id:original.id,revision:assigned.revision}).then(r => r.json())
    check(!restored.edited && restored.revision === original.revision, 'restore recovers the original game variations')

    const tsRes = await fetch(`${wbServer.url}/api/status`, {
      headers: { Host: 'mac.tail20c5e9.ts.net:10150', Origin: 'https://mac.tail20c5e9.ts.net:10150' },
    })
    check(tsRes.status === 200, 'tailscale serve (*.ts.net) Host + Origin is accepted for phone access')

    // The Voxelmorphism kit and its renderer come from the same origin, so a phone on the tailnet loads them too.
    const tsHeaders = { Host: 'mac.tail20c5e9.ts.net:10150', Origin: 'https://mac.tail20c5e9.ts.net:10150' }
    const kitAssets = [
      ['/kit/voxelmorphism.css', 'text/css'],
      ['/kit/src/index.js', 'text/javascript'],
      ['/blocks/renderer.ts', 'text/javascript'],
      ['/probe/gpu.ts', 'text/javascript'],
      ['/kit/fonts/vox-text/vox-text-700-normal.woff2', 'font/woff2'],
    ]
    const kitResults = await Promise.all(kitAssets.map(async ([path, type]) => {
      const r = await fetch(`${wbServer.url}${path}`, { headers: tsHeaders })
      const body = await r.text()
      return r.status === 200 && String(r.headers.get('content-type')).startsWith(type) && (!path.endsWith('.ts') || !/:\s*(string|number|boolean)\b[,)=]/.test(body))
    }))
    check(kitResults.every(Boolean), 'kit CSS, modules, fonts and type-stripped renderer .ts are served same-origin on loopback and *.ts.net')
    const fenced = await Promise.all(['/kit/../package.json', '/kit/.hidden', '/blocks/../sound/workbench/server.mjs', '/kit/node_modules/x.js', '/kit/README.md']
      .map((p) => fetch(`${wbServer.url}${p}`).then((r) => r.status)))
    check(fenced.every((s) => s === 403 || s === 404), `kit routes serve nothing outside kit/, blocks/ and probe/ (${fenced.join(', ')})`)

    const audioRange = await fetch(`${wbServer.url}/audio/music/town.mp3`, { headers: { Range: 'bytes=0-1023' } })
    check(audioRange.status === 206 && (await audioRange.arrayBuffer()).byteLength === 1024, 'GET /audio/* supports HTTP 206 Range streaming for waveform scrubbing')

    const rpc = async (method, params = {}, id = 1) => {
      const r = await fetch(`${wbServer.url}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-workbench-secret': wbServer.secret },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      return r.json()
    }

    const init = await rpc('initialize', { protocolVersion: '2025-03-26' }, 1)
    const list = await rpc('tools/list', {}, 2)
    check(init.result?.serverInfo?.name === 'voxelwright-audio' && list.result?.tools?.length === AUDIO_MCP_TOOLS.length, `HTTP MCP initialize + tools/list exposes all ${AUDIO_MCP_TOOLS.length} tools`)

    const stAdd = await rpc('tools/call', {
      name: 'audio_radio_station_add',
      arguments: { name: 'Sunset Surf FM', freq: '94.9', accent: '#38bdf8', subtitle: 'Ocean Beach Vibes' },
    }, 3)
    const stData = stAdd.result?.structuredContent
    check(!stAdd.result?.isError && stData?.station?.id === 'sunset_surf_fm', 'HTTP MCP audio_radio_station_add creates station')

    const trAdd = await rpc('tools/call', {
      name: 'audio_radio_track_add',
      arguments: { stationId: 'sunset_surf_fm', sourceType: 'url', title: 'Cliff House Breeze', url: `${mediaUrl}/track.mp3` },
    }, 4)
    check(!trAdd.result?.isError && trAdd.result?.structuredContent?.station?.tracks?.length === 1, 'HTTP MCP audio_radio_track_add imports URL track into station')
  }

  console.log('3. Standalone Stdio MCP Process (`engine/sound/workbench/mcp.mjs`)')
  {
    const child = spawn(
      process.execPath,
      [join(engineRoot, 'sound', 'workbench', 'mcp.mjs'), '--direct', '--out', outDir, '--catalog', catalogPath, '--staging', stagingDir],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const rl = createInterface({ input: child.stdout })
    const replies = new Map()
    const waiters = new Map()
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (waiters.has(msg.id)) {
        const res = waiters.get(msg.id)
        waiters.delete(msg.id)
        res(msg)
      } else {
        replies.set(msg.id, msg)
      }
    })
    const ask = (msg) =>
      new Promise((resolveReply, rejectReply) => {
        const timer = setTimeout(() => rejectReply(new Error(`stdio MCP timeout on id=${msg.id}`)), 15_000)
        waiters.set(msg.id, (ans) => { clearTimeout(timer); resolveReply(ans) })
        child.stdin.write(JSON.stringify(msg) + '\n')
      })

    const r1 = await ask({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    const r2 = await ask({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'audio_status', arguments: {} } })
    const r3 = await ask({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'audio_list', arguments: { kind: 'sfx', query: 'horn' } } })
    const r4 = await ask({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'audio_import_file', arguments: { id: 'sfx/radio_click', filePath: join(work, 'toneB.mp3'), save: false } },
    })
    const draftId = r4.result?.structuredContent?.draft?.draftId
    const r5 = await ask({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'audio_save_draft', arguments: { draftId } },
    })
    child.stdin.end()
    await new Promise((r) => child.once('exit', r))

    check(r1.result?.serverInfo?.name === 'voxelwright-audio', 'stdio MCP initializes cleanly')
    check(r2.result?.structuredContent?.counts?.sfx === 101, 'stdio MCP audio_status reports library counts')
    check(r3.result?.structuredContent?.items?.some((i) => i.id === 'sfx/world_car_horn'), 'stdio MCP audio_list filters SFX cues by query')
    check(Boolean(draftId) && r5.result?.structuredContent?.saved === true && existsSync(join(outDir, 'sfx/radio_click_0.mp3')), 'stdio MCP audio_import_file + audio_save_draft commits audio end-to-end')
  }

  if (!nodeOnly) {
    console.log('4. Chrome UI End-to-End Check (Audio Workbench Web App)')
    const browser = await chrome()
    try {
      const page = await browser.newPage({ viewport: { width: 1360, height: 860 } })
      const pageErrors = []
      page.on('pageerror', (e) => pageErrors.push(e.message))
      page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()) })

      await page.goto(wbServer.url, { waitUntil: 'networkidle' })
      await page.waitForSelector('.item-row', { timeout: 10_000 })
      const sfxRows = await page.locator('.item-row').count()
      const active = await fetch(wbServer.url + '/api/packs/cues').then(r => r.json())
      check(sfxRows === active.filter(c => c.id.startsWith('sfx/')).length && await page.locator('.cue-group').count() >= 3,
        'Effects lists the active manifest grouped by gameplay activity')
      check((await page.locator('[data-id="sfx/world_step_wood"] .row-tags').textContent()).includes('Nox'), 'pack source takes precedence over the generation provider')
      await page.waitForSelector('.cm-result')
      check((await page.locator('.cm-result').first().innerText()).includes('Footsteps'), 'a footstep opens with relevant recording suggestions')
      await page.goto(wbServer.url + '/?view=cue-map&cue=sfx%2Fcombat_tennis_net')
      await page.waitForSelector('.cm-result')
      check((await page.locator('.cm-result').first().innerText()).match(/cloth|pats/i) && await page.locator('.mode-bank').count() === 1,
        'old cue links open the same Effects inspector with semantic foley alternatives')

      // Search & open a cue inspector.
      await page.fill('.search-input', 'horn')
      await page.waitForTimeout(100)
      const filteredRows = await page.locator('.item-row').count()
      check(filteredRows >= 1 && filteredRows < 10, `search filter narrows list cleanly (${filteredRows} match)`)
      await page.locator('.item-row').first().click()
      await page.waitForSelector('.inspector-head[data-item-id="sfx/world_car_horn"]', { timeout: 5000 })
      await page.click('.sub-tab[data-value="ai"]')
      const promptText = await page.inputValue('#f-prompt')
      check(promptText.includes('San Francisco horn'), 'inspector loads persisted prompt and generation settings')

      const kitLoaded = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--vx').trim() !== ''
        && document.querySelectorAll('#detail .vx-rotary input[type=range], #detail .vx-slider input[type=range], #detail .vx-toggle input[role=switch], #detail .vx-toggle-group[role=radiogroup]').length >= 6)
      check(kitLoaded, 'inspector is built from Voxelmorphism parts (dials, faders, switches, latching key banks)')

      // Switching cues rebuilds the detail pane; its kit parts must be given back, not piled up.
      await page.fill('.search-input', '')
      const partsAfter = async () => {
        await page.waitForTimeout(150)
        return page.evaluate(async () => {
          const { getStage } = await import('/kit/src/index.js')
          return { canvases: document.querySelectorAll('canvas').length, lives: getStage()?.lives.size ?? 0 }
        })
      }
      await page.fill('.search-input','sfx/')
      const rows = page.locator('.item-row:visible')
      await rows.nth(0).click()
      const before = await partsAfter()
      for (let i = 1; i <= 20; i++) {
        await rows.nth(i % await rows.count()).click()
        await page.waitForTimeout(60)
      }
      await rows.nth(0).click()
      const after = await partsAfter()
      check(after.canvases === before.canvases && after.lives === before.lives, `kit parts and canvases stay level over 20 cue switches (${before.canvases}→${after.canvases} canvases, ${before.lives}→${after.lives} live parts)`)

      // Open MCP modal and verify tools documentation renders.
      await page.click('#btn-mcp-info')
      const modalOpen = await page.locator('#mcp-dialog[open]').count()
      check(modalOpen === 1, 'MCP Ready button opens MCP integration guide dialog')
      await page.click('#mcp-close')

      // Switch to Radio Stations tab and verify custom station created via MCP is visible.
      await page.click('.mode-tab[data-tab="radio"]')
      await page.waitForSelector('.station-card', { timeout: 5000 })
      const stationCount = await page.locator('.station-card').count()
      check(stationCount === 4, `Radio Stations tab displays all ${stationCount} stations (3 built-in + 1 MCP custom)`)
      check(pageErrors.length === 0, `zero browser console/page errors (${pageErrors.join('; ') || 'none'})`)
      await page.close()

      // Layout on the owner's three screens (#276): no sideways scroll anywhere, no key or field past
      // its pane, and a phone on its side shows the library beside the detail, not half a row.
      const layoutProbe = () => {
        const bad = []
        const de = document.documentElement
        if (de.scrollWidth > innerWidth) bad.push(`page scrolls sideways (${de.scrollWidth}>${innerWidth})`)
        for (const id of ['detail', 'sidebar']) {
          const pane = document.getElementById(id)
          if (!pane || pane.offsetParent === null) continue
          const edge = pane.getBoundingClientRect().left + pane.clientLeft + pane.clientWidth
          // a part's canvas glows past its box; a pane that lets that scroll sideways is what a thumb finds
          for (const sc of [pane, ...pane.querySelectorAll('*')]) {
            const ox = getComputedStyle(sc).overflowX
            if ((ox === 'auto' || ox === 'scroll') && sc.scrollWidth > sc.clientWidth) { bad.push(`${sc.id || sc.className} scrolls sideways (${sc.scrollWidth}>${sc.clientWidth})`); break }
          }
          for (const d of pane.querySelectorAll('*')) {
            if (d.closest('.vx-canvas') || d.offsetParent === null) continue
            const r = d.getBoundingClientRect()
            if (r.width && r.right > edge + 1) { bad.push(`#${id} ${d.tagName.toLowerCase()}.${d.className} ${Math.round(r.right - edge)}px past its edge`); break }
          }
        }
        for (const part of document.querySelectorAll('.vx-tabs, .vx-toggle-group, .vx-select')) {
          if (part.offsetParent === null) continue
          const r = part.getBoundingClientRect()
          const host = (part.closest('#detail, #sidebar, .deck, .transport, dialog') ?? de).getBoundingClientRect()
          if (r.right > host.right + 1 || r.left < host.left - 1) bad.push(`${part.className} outside its pane`)
          for (const k of part.querySelectorAll(':scope > [role=tab], :scope > label')) {
            if (k.getBoundingClientRect().right > r.right + 1) bad.push(`key "${k.textContent.trim()}" clipped`)
          }
          // the seat's indicator lens lies three voxels above its foot: a legend's descenders stay clear of it
          if (part.matches('.vx-tabs[data-vx-live]')) for (const t of part.querySelectorAll(':scope > [role=tab]')) {
            const vx = parseFloat(getComputedStyle(part).getPropertyValue('--vx')) || 3
            const label = t.querySelector('.vx-label') ?? t
            const gap = t.getBoundingClientRect().bottom - 3 * vx - label.getBoundingClientRect().bottom
            if (gap < 1) { bad.push(`tab "${t.textContent.trim()}" legend touches its indicator (${gap.toFixed(1)} px)`); break }
          }
        }
        const h = (id) => { const e = document.getElementById(id); return e && e.offsetParent !== null ? e.getBoundingClientRect().height : 0 }
        return { bad, list: h('sidebar-body'), detail: h('detail') }
      }
      const screens = { desktop: [1440, 900], 'iPhone portrait': [390, 844], 'iPhone landscape': [844, 390] }
      for (const [screen, [width, height]] of Object.entries(screens)) {
        const phone = screen !== 'desktop'
        const p = await browser.newPage({ viewport: { width, height }, isMobile: phone, hasTouch: phone })
        const errs = []
        p.on('pageerror', (e) => errs.push(e.message))
        p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()) })
        await p.goto(wbServer.url, { waitUntil: 'networkidle' })
        await p.waitForSelector('.item-row')
        const faults = []
        const look = async (view) => {
          await p.waitForTimeout(250)
          const r = await p.evaluate(layoutProbe)
          faults.push(...r.bad.map((b) => `${view}: ${b}`))
          return r
        }
        const back = async () => { const b = p.locator('.mobile-back:visible'); if (await b.count()) await b.first().click() }
        // the MCP dialog builds its code recesses once and keeps them for the next opening
        const canvases = () => p.evaluate(() => document.querySelectorAll('canvas:not(dialog canvas)').length)
        await look('Effects list')
        await p.locator('.item-row:visible').first().click()
        const effects = await look('Effects recordings')
        await p.click('.sub-tab[data-value="ai"]')
        const cv0 = await canvases()
        for (const t of ['upload', 'url', 'ai']) { await p.click(`.sub-tab[data-value="${t}"]`); await look(`Effects ${t}`) }
        await back()
        for (const kind of ['bed', 'music']) {
          await p.click(`.mode-tab[data-tab="${kind}"]`)
          await p.locator('.item-row:visible').first().click()
          await look(kind)
          await back()
        }
        await p.click('.mode-tab[data-tab="radio"]')
        await p.waitForSelector('.station-card')
        await p.click('#btn-new-station'); await look('Radio new station')
        await p.locator('.station-card').first().click()
        for (const t of ['generate', 'upload', 'url', 'existing']) { await p.click(`.sub-tab[data-value="${t}"]`); await look(`Radio add ${t}`) }
        await p.click('#btn-mcp-info'); await look('MCP'); await p.click('#mcp-close')
        await back()
        await p.click('.mode-tab[data-tab="sfx"]')
        await p.fill('.search-input','sfx/world_step')
        await p.locator('.item-row:visible').first().click()
        await p.click('.sub-tab[data-value="ai"]')
        await p.waitForTimeout(250)
        const cv1 = await canvases()
        check(faults.length === 0, `${screen} ${width}×${height}: no sideways scroll or clipped tabs, selects, key banks or panes across Effects, Beds, Music, Radio and MCP (${faults.slice(0, 4).join('; ') || 'clean'})`)
        if (screen === 'iPhone landscape') {
          check(effects.list >= 160 && effects.detail >= 240, `iPhone landscape shows library and detail side by side (${Math.round(effects.list)} px of list, ${Math.round(effects.detail)} px of detail)`)
        }
        check(cv1 === cv0 && errs.length === 0, `${screen}: canvases level on the same Effects cue before and after the tour (${cv0}→${cv1}), zero console/page errors (${errs.join('; ') || 'none'})`)
        await p.close()
      }
    } finally {
      await browser.close()
    }
  }
} finally {
  if (wbServer) await wbServer.close().catch(() => {})
  if (mediaServer) await new Promise((r) => mediaServer.close(r))
  rmSync(work, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`\naudio-workbench: ${failures.length} failure(s):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('audio-workbench: ok')
