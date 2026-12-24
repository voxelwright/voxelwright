// Audio Workbench & `voxelwright-audio` MCP verification:
// 1) Core AudioLibraryService: catalog hydration, config editing, mocked fal.ai & Lyria regeneration
//    into staged drafts, waveform analysis, variation-slot replacement, local file import, HTTP URL import,
//    draft commit/discard, and FM radio station & playlist CRUD (add/update/delete station, add/reorder/remove tracks).
// 2) HTTP Server + Streamable HTTP MCP (`POST /mcp`) + Range audio serving + cross-origin rejection.
// 3) Standalone stdio MCP process (`engine/sound/workbench/mcp.mjs`) end-to-end JSON-RPC 2.0 test.
// 4) Real Chrome UI verification of the Audio Workbench web app on the Voxelmorphism kit & #1351
//    hardware craft runtime (mode keys, search, aperture fader scrollbar, 7 modular themes,
//    kit & craft parts in the inspector, no part or canvas build-up across 20 cue switches,
//    waveform canvas, station creation, MCP modal, zero console/page errors).
//
//   node test/audio-workbench.mjs [--node-only]

import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { AudioLibraryService } from '../sound/workbench/library.mjs'
import { AUDIO_MCP_TOOLS } from '../sound/workbench/mcp.mjs'
import { createAudioWorkbenchServer } from '../sound/workbench/server.mjs'
import { BED_ITEMS, FAL_SFX_ITEMS, MUSIC_ITEMS } from '../sound/ai-catalog.mjs'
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
    check(sfxCount === FAL_SFX_ITEMS.length && bedCount === BED_ITEMS.length && musicCount === MUSIC_ITEMS.length && stations.length === 3, `catalog hydrated (${sfxCount} SFX, ${bedCount} beds, ${musicCount} place music, ${stations.length} built-in FM stations)`)

    // Update prompt & config without API call.
    const updated = lib.updateConfig('sfx/world_car_horn', { prompt: 'Deep vintage brass San Francisco horn blast', durationSec: 1.1 })
    check(updated.prompt === 'Deep vintage brass San Francisco horn blast' && updated.durationSec === 1.1 && existsSync(catalogPath), 'updateConfig persists edited prompt and settings to catalog.json')

    // Regenerate into a staged draft (does not touch live outDir yet).
    const reg = await lib.regenerate('sfx/world_car_horn', { falKey: 'mock-fal', save: false })
    check(!reg.saved && reg.draft?.draftId && reg.item.drafts.length === 1 && !existsSync(join(outDir, 'sfx/world_car_horn_0.mp3')), 'regenerate(save=false) creates staged preview draft without mutating saved pack')
    check(Array.isArray(reg.draft.fileDetails?.[0]?.peaks) && reg.draft.fileDetails[0].peaks.length === 80, 'waveform analysis computes 80-bar amplitude envelope and peak/RMS metrics')

    // Commit draft to live pack.
    const saved = lib.saveDraft(reg.draft.draftId)
    check(saved.saved && existsSync(join(outDir, 'sfx/world_car_horn_0.mp3')) && saved.item.drafts.length === 0, 'saveDraft commits MP3 to live pack, updates manifest.json, and clears staging')

    // Single-variation replacement on a multi-variation SFX cue.
    const v0 = await lib.regenerate('sfx/hit_brick', { falKey: 'mock-fal', variations: 2, save: true })
    check(v0.item.files.length === 2, 'multi-variation SFX regeneration produces 2 variation files')
    const oldVariant = 'sfx/hit_brick_1-aabbccddeeff0011.mp3'
    writeFileSync(join(outDir, oldVariant), readFileSync(join(outDir, 'sfx/hit_brick_1.mp3')))
    const brickManifest = lib.loadFullManifest()
    brickManifest.sfx.hit_brick.files[1] = oldVariant
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(brickManifest))
    const v1 = lib.importBuffer('sfx/hit_brick', { bytes: mp3B, filename: 'custom_brick.mp3', variationIndex: 1, save: true })
    check(v1.item.files.length === 2 && v1.item.files[0] === 'sfx/hit_brick_0.mp3' &&
      v1.item.files[1] === 'sfx/hit_brick_1.mp3' && !existsSync(join(outDir, oldVariant)),
    'variationIndex upload replaces the hashed clip at slot #1 and keeps slot #0')
    // A sustained cue keeps its hold loop while the clip that has it (slot #0) survives an edit.
    const unlooped = lib.loadFullManifest()
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({ ...unlooped, sfx: { ...unlooped.sfx, hit_brick: { ...unlooped.sfx.hit_brick, loop: [0.1, 0.3] } } }))
    lib.importBuffer('sfx/hit_brick', { bytes: mp3B, variationIndex: 1, save: true })
    const keptLoop = lib.loadFullManifest().sfx.hit_brick.loop
    lib.importBuffer('sfx/hit_brick', { bytes: mp3B, variationIndex: 0, save: true })
    check(keptLoop?.join() === '0.1,0.3' && lib.loadFullManifest().sfx.hit_brick.loop === undefined,
      'hold loop points survive an edit to another variation and go when their clip is replaced')
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(unlooped))
    const beforeSparse = lib.loadFullManifest()
    const retained = 'sfx/hit_brick_1.mp3', replaced = 'sfx/hit_brick_2.mp3'
    const retainedBytes = readFileSync(join(outDir, retained))
    writeFileSync(join(outDir, replaced), mp3A)
    const sparse = { ...beforeSparse, sfx: { ...beforeSparse.sfx,
      hit_brick: { ...beforeSparse.sfx.hit_brick, files: [retained, replaced] } } }
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(sparse))
    const v2 = lib.importBuffer('sfx/hit_brick', { bytes: mp3B, variationIndex: 1, save: true })
    check(v2.item.files[0] === retained && v2.item.files[1] !== retained &&
      retainedBytes.equals(readFileSync(join(outDir, retained))), 'a sparse slot replacement leaves the other variation intact')
    writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(beforeSparse))
    const replacement = lib.importBuffer('sfx/hit_brick', { bytes: mp3B, filename: 'replacement.mp3', save: false })
    const oldBrick = readFileSync(join(outDir, 'sfx/hit_brick_0.mp3'))
    const lock = join(outDir, '.manifest-write-lock')
    mkdirSync(lock)
    let refused = false
    try { lib.saveDraft(replacement.draft.draftId) }
    catch (error) { refused = error.message.includes('Audio bank is being published') }
    finally { rmSync(lock, { recursive: true }) }
    check(refused && v1.item.files.every((file) => existsSync(join(outDir, file))) &&
      oldBrick.equals(readFileSync(join(outDir, 'sfx/hit_brick_0.mp3'))), 'a contended draft save leaves the live clips intact')
    lib.discardDraft(replacement.draft.draftId)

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
    check(/HTML|direct audio|yt-dlp failed to extract audio/i.test(htmlErr), 'importFromUrl rejects non-audio HTML pages with clear guidance')

    // FM Radio Station & Playlist CRUD.
    const createdSt = lib.addRadioStation({ id: 'mission_lofi', name: 'Mission Lo-Fi', freq: '101.5', accent: '#7c6cff', subtitle: 'Late Night SF Beats', bpm: 92 })
    check(createdSt.id === 'mission_lofi' && createdSt.freq === '101.5' && !createdSt.builtin, 'addRadioStation creates custom FM station with slug and metadata')

    const t1 = await lib.addRadioTrack('mission_lofi', { sourceType: 'generate', title: 'Valencia Fog', prompt: 'Warm lo-fi hip hop', apiKey: 'mock-gemini', save: true })
    const t2 = await lib.addRadioTrack('mission_lofi', { sourceType: 'url', title: 'Dolores Sunset', url: `${mediaUrl}/track.mp3`, save: true })
    const t3 = await lib.addRadioTrack('mission_lofi', { sourceType: 'existing', sourceId: 'music/town', title: 'Town Remix', save: true })
    check(t1.saved && t2.saved && t3.saved && t3.station.tracks.length === 3, 'addRadioTrack supports AI generation, URL import, and copying existing library tracks')

    const firstTrack = t3.station.tracks.find((track) => track.id === t1.trackId)
    const radioDraft = lib.importBuffer(`radio/mission_lofi/${t1.trackId}`, { bytes: mp3B, save: false }).draft
    const oldTrack = readFileSync(join(outDir, firstTrack.file))
    mkdirSync(lock)
    refused = false
    try { lib.saveDraft(radioDraft.draftId) }
    catch (error) { refused = error.message.includes('Audio bank is being published') }
    finally { rmSync(lock, { recursive: true }) }
    check(refused && oldTrack.equals(readFileSync(join(outDir, firstTrack.file))), 'a contended radio draft leaves its current audio bytes intact')
    lib.discardDraft(radioDraft.draftId)

    const reordered = lib.reorderRadioTracks('mission_lofi', [t3.trackId, t1.trackId, t2.trackId])
    check(reordered.tracks[0].id === t3.trackId && reordered.tracks[2].id === t2.trackId, 'reorderRadioTracks persists new playlist order')

    const manifestAfter = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'))
    check(
      Array.isArray(manifestAfter.stations) &&
        manifestAfter.stations.some((s) => s.id === 'mission_lofi' && s.tracks.length === 3) &&
        manifestAfter.radio.mission_lofi?.tracks?.length === 3,
      'manifest.json stays backwards-compatible and carries stations[] + multi-track radio entries for in-car radio',
    )

    mkdirSync(lock)
    const refusedDeletes = [
      () => lib.removeRadioTrack('mission_lofi', t2.trackId, { deleteFile: true }),
      () => lib.deleteRadioStation('mission_lofi', { deleteFiles: true }),
    ].map((remove) => {
      try { remove(); return false }
      catch (error) { return error.message.includes('Audio bank is being published') }
    })
    rmSync(lock, { recursive: true })
    check(refusedDeletes.every(Boolean) && t3.station.tracks.every((track) => existsSync(join(outDir, track.file))),
      'contended radio track and station deletions leave their audio readable')

    const removed = lib.removeRadioTrack('mission_lofi', t2.trackId, { deleteFile: true })
    check(removed.station.tracks.length === 2, 'removeRadioTrack removes track from station playlist')

    let builtinBlocked = false
    try { lib.deleteRadioStation('baydrive') } catch { builtinBlocked = true }
    check(builtinBlocked, 'deleteRadioStation protects built-in stations unless force=true')

    const delCustom = lib.deleteRadioStation('mission_lofi', { deleteFiles: true })
    check(delCustom.deleted && !lib.listRadioStations().some((s) => s.id === 'mission_lofi'), 'deleteRadioStation removes custom station cleanly')
  }

  console.log('2. Audio Workbench HTTP Server + Streamable HTTP MCP (`POST /mcp`)')
  wbServer = await createAudioWorkbenchServer({
    port: 0,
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

    const tsRes = await fetch(`${wbServer.url}/api/status`, {
      headers: { Host: 'macbook.tail000000.ts.net:10150', Origin: 'https://macbook.tail000000.ts.net:10150' },
    })
    check(tsRes.status === 200, 'tailscale serve (*.ts.net) Host + Origin is accepted for phone access')

    // The Voxelmorphism kit and its renderer come from the same origin, so a phone on the tailnet loads them too.
    const tsHeaders = { Host: 'macbook.tail000000.ts.net:10150', Origin: 'https://macbook.tail000000.ts.net:10150' }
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
    check(r2.result?.structuredContent?.counts?.sfx === FAL_SFX_ITEMS.length, 'stdio MCP audio_status reports library counts')
    check(r3.result?.structuredContent?.items?.some((i) => i.id === 'sfx/world_car_horn'), 'stdio MCP audio_list filters SFX cues by query')
    check(Boolean(draftId) && r5.result?.structuredContent?.saved === true && existsSync(join(outDir, 'sfx/radio_click_0.mp3')), 'stdio MCP audio_import_file + audio_save_draft commits audio end-to-end')
  }

  console.log('3b. Audio-03 Hardware Craft Headless UI, CSS, DOM & Pure Helper Verification')
  {
    const publicDir = join(engineRoot, 'sound', 'workbench', 'public')
    const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
    const css = readFileSync(join(publicDir, 'styles.css'), 'utf8')
    const js = readFileSync(join(publicDir, 'app.js'), 'utf8')
    const guideSound = readFileSync(join(dirname(engineRoot), 'guide', 'sound.md'), 'utf8')
    const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '')
    const cleanCss = stripComments(css)

    // 1) Audio-03 branding & zero stale AW-02 / AW-03
    const stalePattern = /AW[-–]0[23]|aw0[23]/i
    check(
      html.includes('Audio Studio') &&
        html.includes('VOXELWRIGHT · Audio-03') &&
        guideSound.includes('Audio-03') &&
        js.includes("'audio03'") &&
        !stalePattern.test(html) &&
        !stalePattern.test(css) &&
        !stalePattern.test(js) &&
        !stalePattern.test(guideSound),
      'Audio-03 branding present across HTML, CSS, JS, and guide/sound.md with zero stale AW-02/AW-03 references',
    )

    // 2) #1351 modular hardware surface, 7 presets, 4 theme dots removed, Finish & Fittings link + base-path-safe paths
    const presetIds = ['obsidian-walnut', 'prism-poly', 'bay-mist-horizon', 'carbon-low-pro', 'glossy-white-ceramic', 'atomic-jade', 'atomic-purple']
    check(
      html.includes('data-vx-surface="hardware"') &&
        html.includes('vx-craft-mat desk-mat') &&
        html.includes('class="app vx-craft-deck audio03-chassis"') &&
        html.includes('vx-bolt tl') &&
        html.includes('cheek-screw left') &&
        html.includes('brand-led') &&
        html.includes('vx-craft-tabs mode-bank') &&
        html.includes('data-caps="field"') &&
        html.includes('--vx-craft-tab-count: 4') &&
        html.includes('provider-pill') &&
        presetIds.every((id) => html.includes(id)),
      'index.html wires Audio-03 hardware surface, 7 #1351 presets, desk mat, corner bolts, cheek screws, emerald equalizer LED, 4-tab mechanical bank with Ridgeline field inlay, and provider pill',
    )
    check(
      !html.includes('finish-bank') &&
        !css.includes('finish-bank') &&
        !js.includes('finish-bank') &&
        html.includes('id="btn-finish"') &&
        html.includes('Finish &amp; Fittings') &&
        html.includes('./kit/voxelmorphism.css') &&
        html.includes('./styles.css') &&
        html.includes('./app.js') &&
        js.includes("resolveFinishUrl") &&
        js.includes("'../finish'") &&
        js.includes("'https://voxels.world/studio/finish'") &&
        html.includes('href="https://voxels.world/studio/finish"') &&
        !(html + js).includes('studio.voxels.world'),
      '4 quick-switch theme dots removed; Finish & Fittings keycap and base-path-safe ./ + ../finish links present',
    )
    check(
      js.includes('applyHardwareBuild') &&
        js.includes('HARDWARE_BUILD_KEY') &&
        js.includes('HARDWARE_PRESETS') &&
        js.includes('mountStereoVu') &&
        js.includes('bindHardwareRange') &&
        css.includes('[data-vx-enclosure="glazed-ceramic"]') &&
        /:root\[data-vx-enclosure="glazed-ceramic"\]\s*\{[^}]*--lit-legend:\s*#211f19/.test(cleanCss) &&
        !/vx-select/.test(cleanCss + js) &&
        js.includes("class: 'vx-craft-picker'") &&
        !/\.vx-craft-led\s*\{[^}]*background/.test(cleanCss) &&
        !/\btransition(?:-property)?\s*:[^;{}]*(?<![-\w])all(?![-\w])/i.test(cleanCss) &&
        !/#ff4fa0/i.test(css + js) &&
        !/#6ef7e6|#4ee6d4|110 247 230|92 242 224/i.test(cleanCss + js),
      'styles.css and app.js inherit #1351 9-axis runtime, leave the dropdowns and the lamps to the kit, zero transition:all, and zero legacy pink/cyan',
    )

    // 3) Aperture + milled vertical fader scrollbar, discrete circular pinhole VU, 4 Monitor Trim encoders, VOL roller, slotted scrub fader, 3D <kbd>
    check(
      html.includes('vx-scroll vx-craft-aperture') &&
        html.includes('id="cue-scroll-bar" data-vx-fader') &&
        html.includes('id="cue-scroll-view"') &&
        html.includes('id="pb-seek-wrap"') &&
        html.includes('vx-craft-fader-thumb') &&
        html.includes('id="pb-seek-segments"') &&
        html.includes('id="pb-loop"') &&
        html.includes('vx-craft-roller') &&
        html.includes('id="pb-vol-wrap"') &&
        html.includes('vx-craft-kbd') &&
        /etched: 'R'/.test(js) && !/'vx-craft-kbd'[^)]*\}, 'R'\)/.test(js) &&
        js.includes('vx-craft-row') &&
        js.includes('vx-craft-led') &&
        js.includes('row-play-socket') &&
        js.includes('row-mini-wave') &&
        js.includes("pb.volWrap?.addEventListener('wheel'") &&
        /@media\s*\(pointer:\s*coarse\)\s*,\s*\(hover:\s*none\)\s*,\s*\(max-width:\s*760px\)\s*,\s*\(max-height:\s*520px\)\s*and\s*\(orientation:\s*landscape\)\s*and\s*\(max-width:\s*960px\)\s*\{[\s\S]*?:root\[data-vx-surface="hardware"\]\s+kbd\.vx-craft-kbd[\s\S]*?display:\s*none/.test(cleanCss),
      'cue aperture with milled fader scrollbar, unlit/lit LED grooves, play sockets, discrete VU, VOL roller with wheel, slotted scrub fader, the shortcut etched on Regenerate itself, and touch/mobile hidden 3D <kbd> present',
    )

    // 4) Desktop bottom transport clearance & >=16px mobile inputs
    const workspaceRule = /\.workspace\s*\{([^}]*)\}/.exec(cleanCss)?.[1] ?? ''
    const detailRule = /\.detail\s*\{([^}]*)\}/.exec(cleanCss)?.[1] ?? ''
    const detailPad = /(?:^|;)\s*padding\s*:\s*([^;]+)/i.exec(detailRule)?.[1].trim().split(/\s+(?![^(]*\))/) ?? []
    const detailPadBottom = parseFloat((detailPad.length >= 3 ? detailPad[2] : detailPad[0]) ?? '0')
    const detailScrollPad = /scroll-padding-bottom\s*:\s*(\d+)px/i.exec(detailRule)
    const inputRule = /input:not\([^)]+\),\s*textarea\s*\{([^}]*)\}/.exec(cleanCss)?.[1] ?? ''
    check(
      /min-height:\s*0/.test(workspaceRule) &&
        /overflow:\s*hidden/.test(workspaceRule) &&
        detailPadBottom >= 24 &&
        Number(detailScrollPad?.[1] ?? 0) >= 24 &&
        /font-size:\s*16px\s*!important/.test(inputRule),
      'desktop .workspace/.detail enforce bottom clearance above docked transport and unconditional 16px text/search inputs',
    )

    // 5) 390px mobile portrait header & safe-area cheek layout rules
    const mobileBlock = /@media\s*\(max-width:\s*560px\)\s*\{([\s\S]*?)\n\}/.exec(cleanCss)?.[1] ?? ''
    const mobileStatusRule = /\.status-strip\s*\{([^}]*)\}/.exec(mobileBlock)?.[1] ?? ''
    const mobileTransportRule = /\.transport\s*\{([^}]*)\}/.exec(mobileBlock)?.[1] ?? ''
    check(
      /\.app\.vx-craft-deck\.audio03-chassis\s*\{[^}]*padding:\s*4px\s+min\(7px/.test(mobileBlock) &&
        /flex-wrap:\s*nowrap/.test(mobileStatusRule) &&
        /\.finish-short\s*\{\s*display:\s*inline/.test(mobileBlock) &&
        /grid-template-areas:\s*"play readout loop vol"\s*"play seek loop vol"/.test(mobileTransportRule),
      '390px mobile portrait CSS declares safe-area-constrained cheeks, a one-line header and compact docked transport with VOL roller',
    )

    // 5b) <= 950px / landscape phone header wrap & clean mobile list/detail rules
    const wrapBlock = /@media\s*\(max-width:\s*950px\)\s*,\s*\(max-height:\s*520px\)\s*and\s*\(orientation:\s*landscape\)\s*and\s*\(max-width:\s*960px\)\s*\{([\s\S]*?)\n\}/.exec(cleanCss)?.[1] ?? ''
    const mobilePaneBlock = /@media\s*\(max-width:\s*900px\)\s*,\s*\(max-height:\s*520px\)\s*and\s*\(orientation:\s*landscape\)\s*and\s*\(max-width:\s*960px\)\s*\{([\s\S]*?)\n\}/.exec(cleanCss)?.[1] ?? ''
    const landscapeBlock = /@media\s*\(max-height:\s*520px\)\s*and\s*\(orientation:\s*landscape\)\s*and\s*\(min-width:\s*640px\)\s*\{([\s\S]*?)\n\}/.exec(cleanCss)?.[1] ?? ''
    check(
      /\.mode-well\s*\{[^}]*order:\s*2;\s*flex:\s*1\s+0\s+100%/.test(wrapBlock) &&
        /\.mode-bank\s+\.vx-craft-cap\s*\{[^}]*min-width:\s*0/.test(cleanCss) &&
        /\.workspace\s*\{\s*grid-template-columns:\s*minmax\(0,\s*1fr\)/.test(mobilePaneBlock) &&
        /\.vx-craft-key\.mobile-back\s*\{\s*display:\s*inline-grid/.test(mobilePaneBlock) &&
        /\.sidebar-head:has\(\.search-row\)/.test(landscapeBlock) &&
        !/grid-template-columns:\s*minmax\(224px/.test(landscapeBlock),
      '<= 950px / landscape phone CSS wraps .mode-well cleanly, prevents .vx-craft-cap overflow, and uses clean mobile list/detail layout',
    )

    check(
      /async function loadLibrary[\s\S]*?miniPeakCache\.clear\(\)[\s\S]*?renderSidebar\(\)/.test(js),
      'a library reload drops cached row waveforms before the list is drawn again',
    )

    // 6) Pure helper unit tests (extracted directly from app.js)
    const startMarker = '// ── Audio-03 pure helpers'
    const endMarker = '// ── End Audio-03 pure helpers ──'
    const helperSrc = js.slice(js.indexOf(startMarker), js.indexOf(endMarker))
    const helpers = runInNewContext(
      `${helperSrc}\n;({ AUDIO03_BRAND, VU_FLOOR, VU_CEIL, VU_SEGMENTS, VU_SCALE_TICKS, vuLitCount, vuBandZone, miniWaveBars, checkMobileHeaderBudget, resolveFinishUrl, navigateTop })`,
    )
    const budget = helpers.checkMobileHeaderBudget()
    const barsFromPeaks = helpers.miniWaveBars('sfx/hit_brick', 'sfx', 0.52, [0.1, 0.8, 0.4, 0.2], 8)
    const barsFallback = helpers.miniWaveBars('sfx/hit_brick', 'sfx', 0.52, null, 24)
    check(
      helpers.AUDIO03_BRAND.model === 'Audio-03' &&
        helpers.AUDIO03_BRAND.subtitle === 'VOXELWRIGHT · Audio-03' &&
        helpers.VU_FLOOR === -24 &&
        helpers.VU_CEIL === 0 &&
        helpers.VU_SEGMENTS === 13 &&
        helpers.VU_SCALE_TICKS[0] === -24 &&
        helpers.VU_SCALE_TICKS[12] === 0 &&
        helpers.vuLitCount(-Infinity) === 0 &&
        helpers.vuLitCount(-25) === 0 &&
        helpers.vuLitCount(-24) === 1 &&
        helpers.vuLitCount(0) === 13 &&
        helpers.vuBandZone(0) === 'emerald' &&
        helpers.vuBandZone(8) === 'amber' &&
        helpers.vuBandZone(11) === 'vermilion' &&
        barsFromPeaks.length === 8 &&
        barsFallback.length === 24 &&
        helpers.resolveFinishUrl('/audio/') === '../finish' &&
        helpers.resolveFinishUrl('/') === 'https://voxels.world/studio/finish' &&
        budget.fits &&
        budget.remaining >= 10,
      `Audio-03 pure helpers verify -24..0 dBFS VU mapping, semantic zones, mini waveforms, Finish URL routing, and 390px header budget (${budget.used}/${budget.innerWidth}px)`,
    )

    const baseSrc = /const workbenchBase = .*\nconst workbenchPath = .*\n/.exec(js)?.[0] ?? ''
    const mounts = [
      ['https://voxels.world/studio/audio/', '/studio/audio/api/status', '/studio/finish'],
      ['https://voxels.world/studio/audio', null, '/studio/finish'],
      ['https://host.example/audio/', '/audio/api/status', '/finish'],
      ['https://host.example/audio', null, '/finish'],
      // A doubled slash must not turn the API route into another origin's address.
      ['https://host.example//elsewhere.example/', '/elsewhere.example/api/status', '/studio/finish'],
    ]
    const misrouted = mounts.filter(([href, api, finish]) => {
      const at = new URL(href)
      const to = new URL(helpers.resolveFinishUrl(at.pathname), at)
      const finishAt = to.pathname
      // (A bare mount has no API case: the page's own ./ assets need the trailing slash.)
      const apiAt = api && runInNewContext(`${baseSrc}\n;workbenchPath('/api/status')`, { URL, location: at })
      return finishAt !== finish || apiAt !== api
    })
    check(misrouted.length === 0, `Finish and API routes resolve under /studio/audio/ and /audio/${misrouted.length ? ` (wrong: ${misrouted.map(([href]) => href).join(', ')})` : ''}`)

    // 6b) Auth sign-in/out must break out of the `/studio/audio` app-shell iframe so
    //     Cloudflare Access and `/auth/*` (`frame-ancestors 'none'`) never hit a framed refusal.
    const framedCalls = []
    const framedWin = {
      location: { assign: (u) => framedCalls.push(['self', u]) },
      top: { location: { assign: (u) => framedCalls.push(['top', u]) } },
    }
    const standaloneCalls = []
    const standaloneWin = { location: { assign: (u) => standaloneCalls.push(['self', u]) } }
    standaloneWin.top = standaloneWin
    const crossOriginCalls = []
    const crossOriginWin = {
      location: { assign: (u) => crossOriginCalls.push(['self', u]) },
      top: { get location() { throw new Error('SecurityError') } },
    }
    const framedTarget = helpers.navigateTop('/studio/audio/auth/login', framedWin)
    const standaloneTarget = helpers.navigateTop('/studio/audio/auth/login', standaloneWin)
    const crossOriginTarget = helpers.navigateTop('/studio/audio/auth/logout', crossOriginWin)
    check(
      framedTarget === 'top' &&
        framedCalls.length === 1 &&
        framedCalls[0][0] === 'top' &&
        framedCalls[0][1] === '/studio/audio/auth/login' &&
        standaloneTarget === 'self' &&
        standaloneCalls.length === 1 &&
        standaloneCalls[0][0] === 'self' &&
        crossOriginTarget === 'self' &&
        crossOriginCalls.length === 1 &&
        crossOriginCalls[0][1] === '/studio/audio/auth/logout' &&
        /\$?\('#btn-auth-login'\)\?\.addEventListener\('click'[\s\S]*?navigateTop\(/.test(js) &&
        /\$?\('#btn-auth-logout'\)\?\.addEventListener\('click'[\s\S]*?navigateTop\(/.test(js),
      'Auth login/logout break out to window.top when framed and fall back cleanly when standalone or cross-origin',
    )

    // 7) Headless DOM canvas lifecycle regression check (reproduces 41->38 tooltip canvas loss when
    //    async renderer adoption finishes before switchTab() re-runs updateTopBar()).
    const probeScript = join(work, 'dom-canvas-lifecycle.mjs')
    const probeAppCopy = join(work, 'app-probe.mjs')
    const kitIndexUrl = pathToFileURL(join(engineRoot, 'kit', 'src', 'index.js')).href
    writeFileSync(probeAppCopy, js.replace("'/kit/src/index.js'", JSON.stringify(kitIndexUrl)))
    writeFileSync(
      probeScript,
      `
import { readFileSync } from 'node:fs'
const splitTop = (s, sep) => {
  const out = []; let d = 0, q = '', st = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) { if (c === q) q = ''; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '(' || c === '[') d++
    else if (c === ')' || c === ']') d--
    else if (d === 0 && c === sep) { out.push(s.slice(st, i)); st = i + 1 }
  }
  out.push(s.slice(st)); return out
}
const matchSimple = (el, sel) => {
  sel = sel.trim()
  if (sel === '*') return true
  if (sel === ':scope') return false
  const negs = []; let base = ''
  for (let i = 0; i < sel.length; i++) {
    if (sel.startsWith(':not(', i)) {
      let d = 0, j = i + 4
      for (; j < sel.length; j++) { if (sel[j] === '(') d++; else if (sel[j] === ')' && --d === 0) break }
      negs.push(sel.slice(i + 5, j)); i = j
    } else base += sel[i]
  }
  if (base.includes(':disabled')) { if (!el.disabled) return false; base = base.replace(/:disabled/g, '') }
  if (base.includes(':checked')) { if (!el.checked) return false; base = base.replace(/:checked/g, '') }
  if (/:(?:focus|popover-open|open)/.test(base)) return false
  const tm = base.match(/^[a-zA-Z0-9-]+/)
  if (tm) { if (el.tagName !== tm[0].toUpperCase()) return false; base = base.slice(tm[0].length) }
  for (const m of base.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false
  base = base.replace(/#[a-zA-Z0-9_-]+/g, '')
  for (const m of base.matchAll(/\\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false
  base = base.replace(/\\.[a-zA-Z0-9_-]+/g, '')
  for (const m of base.matchAll(/\\[([^=\\]~]+)(~?="([^"]*)")?\\]/g)) {
    const k = m[1], v = m[3]
    if (v === undefined) { if (!el.hasAttribute(k)) return false }
    else if (m[2].startsWith('~=')) { if (!(el.getAttribute(k) || '').split(/\\s+/).includes(v)) return false }
    else if (el.getAttribute(k) !== v) return false
  }
  return negs.every((n) => !matchSelector(el, n))
}
const matchSelector = (el, sel, scope = null) => {
  if (!el || el.nodeType !== 1) return false
  for (const part of splitTop(sel, ',')) {
    const p = part.trim(); if (!p) continue
    const toks = []; let cur = '', d = 0, q = ''
    for (let i = 0; i < p.length; i++) {
      const c = p[i]
      if (q) { cur += c; if (c === q) q = ''; continue }
      if (c === '"' || c === "'") { cur += c; q = c; continue }
      if (c === '(' || c === '[') { cur += c; d++; continue }
      if (c === ')' || c === ']') { cur += c; d--; continue }
      if (d === 0 && (c === '>' || /\\s/.test(c))) {
        if (cur) { toks.push(cur); cur = '' }
        if (c === '>') { if (toks.at(-1) === ' ') toks.pop(); toks.push('>') }
        else if (toks.at(-1) !== '>' && toks.at(-1) !== ' ') toks.push(' ')
      } else cur += c
    }
    if (cur) toks.push(cur)
    while (toks[0] === ' ') toks.shift()
    while (toks.at(-1) === ' ') toks.pop()
    const at = (node, i) => {
      if (!node || i < 0) return false
      if (toks[i] === ':scope') return node === scope && i === 0
      if (!matchSimple(node, toks[i])) return false
      if (i === 0) return true
      if (toks[i - 1] === '>') return i >= 2 && node.parentNode ? at(node.parentNode, i - 2) : false
      if (toks[i - 1] === ' ' && i >= 2) { for (let p = node.parentNode; p; p = p.parentNode) if (at(p, i - 2)) return true }
      return false
    }
    if (at(el, toks.length - 1)) return true
  }
  return false
}
class ET {
  constructor() { this._l = new Map() }
  addEventListener(t, fn, o) { (this._l.get(t) ?? this._l.set(t, []).get(t)).push({ fn, o }) }
  removeEventListener(t, fn) { if (this._l.has(t)) this._l.set(t, this._l.get(t).filter((x) => x.fn !== fn)) }
  dispatchEvent(ev) {
    ev.target ??= this
    for (let c = this; c; c = ev.bubbles ? c.parentNode : null) {
      ev.currentTarget = c
      for (const { fn, o } of [...(c._l.get(ev.type) || [])]) { fn.call(c, ev); if (o?.once) c.removeEventListener(ev.type, fn) }
    }
    return !ev.defaultPrevented
  }
}
class NB extends ET {
  constructor(nt, tag = '') { super(); this.nodeType = nt; this.tagName = tag.toUpperCase(); this.childNodes = []; this.parentNode = null; this.ownerDocument = null }
  getRootNode() { let p = this; while (p.parentNode) p = p.parentNode; return p }
  get isConnected() { let p = this; while (p.parentNode) p = p.parentNode; return p === doc || p === doc.documentElement }
  remove() { if (this.parentNode) { const i = this.parentNode.childNodes.indexOf(this); if (i >= 0) this.parentNode.childNodes.splice(i, 1); this.parentNode = null } }
}
class TN extends NB { constructor(t) { super(3); this._t = String(t) } get textContent() { return this._t } set textContent(v) { this._t = String(v) } }
class El extends NB {
  constructor(tag) {
    super(1, tag); this._a = new Map(); this._c = new Set()
    this.classList = {
      add: (...xs) => { xs.forEach((x) => this._c.add(x)); this._a.set('class', [...this._c].join(' ')) },
      remove: (...xs) => { xs.forEach((x) => this._c.delete(x)); this._a.set('class', [...this._c].join(' ')) },
      toggle: (x, f) => { const on = f === undefined ? !this._c.has(x) : Boolean(f); if (on) this._c.add(x); else this._c.delete(x); this._a.set('class', [...this._c].join(' ')); return on },
      contains: (x) => this._c.has(x),
    }
    this.style = { _m: new Map(), setProperty: (k, v) => this.style._m.set(k, String(v)), getPropertyValue: (k) => this.style._m.get(k) || '', removeProperty: (k) => this.style._m.delete(k) }
    this.dataset = new Proxy({}, {
      get: (_, k) => this.getAttribute('data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())) ?? undefined,
      set: (_, k, v) => { this.setAttribute('data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase()), v); return true },
      deleteProperty: (_, k) => { this.removeAttribute('data-' + String(k).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())); return true },
    })
    this.scrollTop = 0; this.scrollHeight = 100; this.clientHeight = 100
    this.offsetWidth = 80; this.offsetHeight = 32; this.offsetTop = 0; this.offsetLeft = 0
    this.checked = false; this.disabled = false; this.value = ''; this.min = '0'; this.max = '100'; this.open = false
  }
  get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1) }
  get firstChild() { return this.childNodes[0] ?? null }
  get previousElementSibling() { const ch = this.parentNode?.children || []; const i = ch.indexOf(this); return i > 0 ? ch[i - 1] : null }
  get className() { return this.getAttribute('class') || '' }
  set className(v) { this.setAttribute('class', v) }
  get id() { return this.getAttribute('id') || '' }
  set id(v) { this.setAttribute('id', v) }
  get name() { return this.getAttribute('name') || '' }
  set name(v) { this.setAttribute('name', v) }
  get hidden() { return this.hasAttribute('hidden') }
  set hidden(v) { if (v) this.setAttribute('hidden', ''); else this.removeAttribute('hidden') }
  get valueAsNumber() { const n = Number(this.value); return Number.isFinite(n) ? n : NaN }
  get textContent() { return this.childNodes.map((c) => c.textContent).join('') }
  set textContent(v) { this.replaceChildren(v === '' ? [] : new TN(v)) }
  setAttribute(k, v) {
    this._a.set(k, String(v))
    if (k === 'class') this._c = new Set(String(v || '').trim().split(/\\s+/).filter(Boolean))
    if (k === 'disabled') this.disabled = true
    if (k === 'checked') this.checked = true
    if (k === 'open') this.open = true
    if (k === 'value') this.value = String(v)
    if (k === 'min') this.min = String(v)
    if (k === 'max') this.max = String(v)
  }
  getAttribute(k) { return this._a.has(k) ? this._a.get(k) : null }
  hasAttribute(k) { return this._a.has(k) }
  removeAttribute(k) { this._a.delete(k); if (k === 'disabled') this.disabled = false; if (k === 'checked') this.checked = false; if (k === 'open') this.open = false }
  toggleAttribute(k, force) { const on = force === undefined ? !this.hasAttribute(k) : Boolean(force); if (on) this.setAttribute(k, ''); else this.removeAttribute(k); return on }
  append(...ns) { for (const n of ns.flat()) { if (n == null) continue; const node = typeof n === 'string' ? new TN(n) : n; node.remove(); node.parentNode = this; node.ownerDocument = this.ownerDocument; this.childNodes.push(node) } }
  prepend(...ns) { for (const n of [...ns].reverse()) { if (n == null) continue; const node = typeof n === 'string' ? new TN(n) : n; node.remove(); node.parentNode = this; node.ownerDocument = this.ownerDocument; this.childNodes.unshift(node) } }
  replaceChildren(...ns) { for (const c of [...this.childNodes]) c.parentNode = null; this.childNodes = []; this.append(...ns) }
  replaceWith(n) { if (!this.parentNode) return; const i = this.parentNode.childNodes.indexOf(this); if (i >= 0) { n.remove(); n.parentNode = this.parentNode; n.ownerDocument = this.ownerDocument; this.parentNode.childNodes[i] = n; this.parentNode = null } }
  contains(o) { for (let p = o; p; p = p.parentNode) if (p === this) return true; return false }
  matches(s) { return matchSelector(this, s) }
  closest(s) { for (let c = this; c?.nodeType === 1; c = c.parentNode) if (c.matches(s)) return c; return null }
  querySelectorAll(s) { const out = []; const w = (n) => { for (const c of n.children) { if (matchSelector(c, s, this)) out.push(c); w(c) } }; w(this); return out }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null }
  getBoundingClientRect() { return { left: 0, top: 0, right: 80, bottom: 32, width: 80, height: 32, x: 0, y: 0 } }
  getContext() { return { clearRect() {}, fillRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} } }
  click() {
    if (this.tagName === 'LABEL') {
      const inp = this.querySelector('input')
      if (inp?.getAttribute('type') === 'radio') {
        for (const r of doc.querySelectorAll('input[name="' + inp.name + '"]')) r.checked = false
        inp.checked = true; inp.dispatchEvent({ type: 'change', bubbles: true, target: inp })
      }
    }
    this.dispatchEvent({ type: 'click', bubbles: true, target: this, preventDefault() {} })
  }
  showModal() { this.setAttribute('open', '') }
  close() { this.removeAttribute('open') }
  focus() {}
  scrollIntoView() {}
  scrollBy() {}
  setPointerCapture() {}
}
const htmlStr = readFileSync(${JSON.stringify(join(publicDir, 'index.html'))}, 'utf8')
const rootHtml = new El('html'); rootHtml.setAttribute('data-vx-look', 'slim'); rootHtml.setAttribute('data-vx-surface', 'hardware')
const body = new El('body'); rootHtml.append(body)
const stack = [body]; const selfClose = new Set(['input', 'meta', 'link', 'br', 'hr'])
for (const m of htmlStr.slice(htmlStr.indexOf('<body>') + 6, htmlStr.indexOf('<script type="module"')).matchAll(/<\\/?([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g)) {
  if (m[3] !== undefined) { if (m[3].trim()) stack.at(-1).append(new TN(m[3])); continue }
  const tag = m[1].toLowerCase()
  if (m[0].startsWith('</')) { while (stack.length > 1 && stack.at(-1).tagName !== tag.toUpperCase()) stack.pop(); if (stack.length > 1) stack.pop() }
  else { const el = new El(tag); for (const am of m[2].matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) el.setAttribute(am[1], am[2] ?? ''); stack.at(-1).append(el); if (!selfClose.has(tag) && !m[2].endsWith('/')) stack.push(el) }
}
const doc = Object.assign(new ET(), {
  nodeType: 9, documentElement: rootHtml, body, hidden: false,
  createElement: (t) => { const e = new El(t); e.ownerDocument = doc; return e },
  createElementNS: (_, t) => { const e = new El(t); e.ownerDocument = doc; return e },
  createTextNode: (t) => { const n = new TN(t); n.ownerDocument = doc; return n },
  createRange: () => ({ selectNodeContents() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) }),
  getElementById: (id) => rootHtml.querySelector('#' + id),
  querySelector: (s) => rootHtml.querySelector(s),
  querySelectorAll: (s) => rootHtml.querySelectorAll(s),
})
const setD = (n) => { n.ownerDocument = doc; for (const c of n.childNodes) setD(c) }; setD(rootHtml)
Object.assign(globalThis, {
  document: doc, window: globalThis, addEventListener: () => {}, removeEventListener: () => {},
  innerWidth: 1440, innerHeight: 900, devicePixelRatio: 1,
  location: { href: 'http://127.0.0.1:5750/', origin: 'http://127.0.0.1:5750', search: '' },
  history: { state: null, replaceState() {} }, localStorage: { getItem: () => null, setItem() {} },
  CSS: { escape: (s) => s }, Node: NB,
  CustomEvent: class { constructor(t, i = {}) { this.type = t; this.bubbles = !!i.bubbles; this.detail = i.detail } },
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: class { observe() {} disconnect() {} },
  matchMedia: () => ({ matches: false, addEventListener() {} }),
  getComputedStyle: (el) => ({ getPropertyValue: (k) => k === '--vx-look' ? (el.style.getPropertyValue('--vx-look') || rootHtml.style.getPropertyValue('--vx-look') || 'slim') : k === '--vx' ? '3px' : '', direction: 'ltr', position: 'static', display: 'block' }),
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  Audio: class { constructor() { this.addEventListener = () => {}; this.pause = () => {}; this.duration = 0; this.currentTime = 0 } },
  EventSource: class { constructor() { this.onmessage = null; globalThis.__lastEventSource = this } }, AudioContext: undefined,
})
const items = [
  { id: 'sfx/hit_brick', cue: 'hit_brick', kind: 'sfx', title: 'Hit Brick', category: 'impact', provider: 'fal', model: 'fal-ai/elevenlabs/sound-effects/v3', prompt: 'brick', files: ['sfx/hit_brick_0.mp3', 'sfx/hit_brick_1.mp3'], exists: true, duration: 0.5, drafts: [], draftCount: 0, variations: 2 },
  { id: 'sfx/hit_concrete', cue: 'hit_concrete', kind: 'sfx', title: 'Hit Concrete', category: 'impact', provider: 'fal', model: 'fal-ai/elevenlabs/sound-effects/v3', prompt: 'concrete', files: [], exists: false, duration: 0, drafts: [], draftCount: 0, variations: 2 },
  { id: 'sfx/hit_rock', cue: 'hit_rock', kind: 'sfx', title: 'Hit Rock', category: 'impact', provider: 'fal', model: 'fal-ai/elevenlabs/sound-effects/v3', prompt: 'rock', files: [], exists: false, duration: 0, drafts: [], draftCount: 0, variations: 1 },
  { id: 'bed/city', cue: 'city', kind: 'bed', title: 'City', category: 'ambient', provider: 'fal', model: 'fal-ai/elevenlabs/sound-effects/v3', prompt: 'city', files: [], exists: false, duration: 0, drafts: [], draftCount: 0, variations: 1 },
  { id: 'music/town', cue: 'town', kind: 'music', title: 'Town', category: 'place', provider: 'gemini', model: 'lyria-3-clip-preview', prompt: 'town', files: ['music/town.mp3'], exists: true, duration: 4, drafts: [], draftCount: 0, variations: 1, bpm: 116 },
]
const stations = [{ id: 'baydrive', name: 'Bay Drive', freq: '98.5', accent: '#ff4f24', builtin: true, bpm: 110, totalDuration: 0, tracks: [] }]
let libState = { falKeyPresent: false, geminiKeyPresent: false, drafts: 0 }
globalThis.fetch = async (url) => {
  const { pathname, search } = new URL(url, location.href)
  const u = pathname + search
  if (u === '/api/library') return { ok: true, json: async () => ({ status: { counts: { total: items.length, sfx: 3, beds: 1, music: 1, radioStations: 1, drafts: libState.drafts }, providers: { falKeyPresent: libState.falKeyPresent, geminiKeyPresent: libState.geminiKeyPresent }, tools: {} }, items, stations, drafts: [] }) }
  if (u.startsWith('/api/item?id=')) {
    const it = items.find((x) => x.id === decodeURIComponent(u.split('=')[1]))
    return { ok: true, json: async () => ({ ...it, fileDetails: it.files.map((f, i) => ({ index: i, file: f, url: '/audio/' + f, peaks: [0.5, 0.5], duration: 1 })), drafts: [] }) }
  }
  throw new Error('unexpected fetch ' + u)
}
const kit = await import(${JSON.stringify(kitIndexUrl)})
kit.use(new Promise((r) => setTimeout(() => r({ ownsCanvas: false, draw: () => true }), 25)))
await import(${JSON.stringify(pathToFileURL(probeAppCopy).href)})
await new Promise((r) => setTimeout(r, 50))
const canvases = () => doc.querySelectorAll('canvas:not(dialog canvas)').length
doc.querySelectorAll('.item-row')[2].click(); await new Promise((r) => setTimeout(r, 30))
const cv0 = canvases()
for (const t of ['upload', 'url', 'ai']) { doc.querySelector('.sub-tab[data-value="' + t + '"]').click(); await new Promise((r) => setTimeout(r, 10)) }
for (const kind of ['bed', 'music']) { doc.querySelector('.mode-tab[data-tab="' + kind + '"]').click(); await new Promise((r) => setTimeout(r, 20)); doc.querySelectorAll('.item-row')[0].click(); await new Promise((r) => setTimeout(r, 20)) }
doc.querySelector('.mode-tab[data-tab="radio"]').click(); await new Promise((r) => setTimeout(r, 20))
doc.querySelector('#btn-new-station').click()
doc.querySelectorAll('.station-card')[0].click()
for (const t of ['generate', 'upload', 'url', 'existing']) { doc.querySelector('.sub-tab[data-value="' + t + '"]').click(); await new Promise((r) => setTimeout(r, 10)) }
doc.querySelector('#btn-mcp-info').click(); doc.querySelector('#mcp-close').click()
doc.querySelector('.mode-tab[data-tab="sfx"]').click()
doc.querySelectorAll('.item-row')[2].click(); await new Promise((r) => setTimeout(r, 30))
doc.querySelector('.sub-tab[data-value="ai"]').click(); await new Promise((r) => setTimeout(r, 30))
const cv1 = canvases()
const tipCanvasOk = ['tip-fal', 'tip-gemini', 'tip-drafts', 'tip-mcp'].every((id) => doc.getElementById(id).querySelector('canvas.vx-canvas') !== null)
const tipNodes = ['tip-fal', 'tip-gemini', 'tip-drafts'].map((id) => doc.getElementById(id).querySelector('canvas.vx-canvas'))
libState = { falKeyPresent: true, geminiKeyPresent: true, drafts: 1 }
globalThis.__lastEventSource?.onmessage?.({ data: JSON.stringify({ type: 'radio-updated', action: 'test' }) })
await new Promise((r) => setTimeout(r, 30))
const tipFlipOk = ['tip-fal', 'tip-gemini', 'tip-drafts'].every((id, i) => tipNodes[i]?.isConnected && doc.getElementById(id).querySelector('canvas.vx-canvas') === tipNodes[i])
const tipTexts = ['tip-fal', 'tip-gemini', 'tip-drafts'].map((id) => doc.getElementById(id).textContent)
const themeOk = Object.values(kit.HARDWARE_PRESETS).every((p) => {
  const applied = kit.applyHardwareBuild(rootHtml, p.build)
  return applied && rootHtml.getAttribute('data-vx-enclosure') === p.build.enclosure && rootHtml.getAttribute('data-vx-keycap-material') === p.build.keycapMaterial
})
const modeTabs = doc.querySelectorAll('.mode-bank .mode-tab')
const modeLedsOk = modeTabs.length === 4 && modeTabs.every((t) => t.querySelector('.vx-craft-led') !== null)
const rows = doc.querySelectorAll('#item-list .item-row')
const rowLedsOk = rows.length === 3 && rows.every((r) => r.querySelector('.vx-craft-led') !== null) && rows.filter((r) => r.hasAttribute('aria-current')).length === 1
const vuRows = doc.querySelectorAll('#detail .vx-craft-vu-row')
const vuZonesOk = vuRows.length === 2 && vuRows.every((r) => r.querySelectorAll('.vx-craft-led[data-vx-zone]').length === 13)
const apertureOk = doc.getElementById('cue-aperture')?.hasAttribute('data-vx-on') && doc.getElementById('cue-scroll-bar')?.hasAttribute('data-vx-fader')
const subTabsOk = doc.querySelectorAll('#detail .sub-tab').length === 3 && doc.querySelectorAll('#detail .sub-tab .vx-craft-led').length === 3
const transportOk = doc.querySelector('#pb-loop .vx-craft-led') !== null && doc.querySelector('#pb-vol-wrap .vx-craft-cylinder') !== null && doc.querySelectorAll('#pb-seek-segments .vx-craft-led').length === 12
const monitorDialsOk = doc.querySelectorAll('#detail .monitor-rack .vx-craft-dial').length === 4
// A mounted dial must still be bound: turning its range has to move the knob.
const dialHousing = doc.querySelector('#detail .monitor-rack .vx-craft-dial')
const dialInput = dialHousing.querySelector('input')
const knobBefore = dialHousing.style.getPropertyValue('--vx-craft-position')
dialInput.value = dialInput.value === dialInput.max ? dialInput.min : dialInput.max
dialInput.dispatchEvent({ type: 'input', bubbles: true, target: dialInput })
const dialBound = dialHousing.style.getPropertyValue('--vx-craft-position') !== knobBefore
// Right Arrow on the first saved variation picks the second.
doc.querySelectorAll('.item-row')[0].click(); await new Promise((r) => setTimeout(r, 30))
const bank = () => doc.querySelector('#detail [aria-label="Saved variation"]')
const first = bank().querySelectorAll('[role="radio"]')[0]
first.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, target: first, preventDefault() {}, stopPropagation() {} })
await new Promise((r) => setTimeout(r, 10))
const arrowPicks = bank().querySelectorAll('[role="radio"]').map((r) => r.getAttribute('aria-checked') + '/' + r.getAttribute('tabindex')).join() === 'false/-1,true/0'
// A cue row and a station row open the inspector from the keyboard, and focus follows into it.
let focused = null
let focusOwner = Object.getPrototypeOf(doc.body)
while (!Object.hasOwn(focusOwner, 'focus')) focusOwner = Object.getPrototypeOf(focusOwner)
focusOwner.focus = function () { focused = this }
const opensByKey = async (rowSelector) => {
  doc.getElementById('workspace').classList.remove('mobile-detail')
  focused = null
  const row = doc.querySelectorAll(rowSelector)[1] ?? doc.querySelectorAll(rowSelector)[0]
  if (row.getAttribute('tabindex') !== '0') return false
  row.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, target: row, preventDefault() {}, stopPropagation() {} })
  await new Promise((r) => setTimeout(r, 30))
  return doc.getElementById('workspace').classList.contains('mobile-detail') && Boolean(focused?.classList.contains('mobile-back'))
}
const cueOpensByKey = await opensByKey('#item-list .item-row')
doc.querySelector('.mode-tab[data-tab="radio"]').click(); await new Promise((r) => setTimeout(r, 20))
const stationOpensByKey = await opensByKey('.station-card')
console.log(JSON.stringify({ cueOpensByKey, stationOpensByKey, cv0, cv1, tipCanvasOk, tipFlipOk, tipTexts, themeOk, modeLedsOk, rowLedsOk, vuZonesOk, apertureOk, subTabsOk, transportOk, monitorDialsOk, dialBound, arrowPicks }))
`,
    )
    const probeOut = JSON.parse(execFileSync(process.execPath, [probeScript], { encoding: 'utf8' }).trim())
    check(probeOut.dialBound, 'a mounted monitor dial stays bound: turning its range moves the knob')
    check(probeOut.arrowPicks, 'arrow keys pick through a radio bank, with one tab stop')
    check(probeOut.cueOpensByKey && probeOut.stationOpensByKey, 'Enter on a cue or station row opens its inspector and moves focus there')
    check(
      !/querySelector(All)?\(`[^`]*aria-label="\$\{(?!CSS\.escape)/.test(js),
      'a label put into a selector is escaped (a station name may hold a quote)',
    )
    check(
      probeOut.cv0 > 0 &&
        probeOut.cv1 === probeOut.cv0 &&
        probeOut.tipCanvasOk &&
        probeOut.tipFlipOk &&
        probeOut.tipTexts.join('|') === 'fal.ai ready|Lyria 3 ready|Open the first unsaved draft' &&
        probeOut.themeOk &&
        probeOut.modeLedsOk &&
        probeOut.rowLedsOk &&
        probeOut.vuZonesOk &&
        probeOut.apertureOk &&
        probeOut.subTabsOk &&
        probeOut.transportOk &&
        probeOut.monitorDialsOk,
      `headless DOM tour keeps canvases level (${probeOut.cv0}→${probeOut.cv1}), preserves .vx-tooltip canvases, and verifies 7 themes + Audio-03 craft controls`,
    )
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
      check(sfxRows === FAL_SFX_ITEMS.length, `SFX tab renders all ${sfxRows} cues in sidebar`)

      // Search & open a cue inspector.
      await page.fill('.search-input', 'horn')
      await page.waitForTimeout(100)
      const filteredRows = await page.locator('.item-row').count()
      check(filteredRows >= 1 && filteredRows < 10, `search filter narrows list cleanly (${filteredRows} match)`)
      await page.locator('.item-row').first().click()
      await page.waitForSelector('.inspector-head[data-item-id="sfx/world_car_horn"]', { timeout: 5000 })
      const promptText = await page.inputValue('#f-prompt')
      check(promptText.includes('San Francisco horn'), 'inspector loads persisted prompt and generation settings')

      const kitLoaded = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--vx').trim() !== ''
        && document.documentElement.getAttribute('data-vx-surface') === 'hardware'
        && document.querySelectorAll('#detail .vx-craft-dial input[type=range], #detail .vx-craft-range input[type=range], #detail .vx-craft-toggle input[role=switch], #detail .vx-craft-tabs[role=tablist], #detail .vx-craft-vu').length >= 9)
      check(kitLoaded, 'inspector is built from Voxelmorphism #1351 hardware craft parts (dials, faders, switches, latching key banks, Stereo VU)')

      // Switching cues rebuilds the detail pane; its kit parts must be given back, not piled up.
      await page.fill('.search-input', '')
      const partsAfter = async () => {
        await page.waitForTimeout(150)
        return page.evaluate(async () => {
          const { getStage } = await import('/kit/src/index.js')
          return { canvases: document.querySelectorAll('canvas').length, lives: getStage()?.lives.size ?? 0 }
        })
      }
      const rows = page.locator('.item-row')
      await rows.nth(0).click()
      const before = await partsAfter()
      for (let i = 1; i <= 20; i++) {
        await rows.nth(i % 6).click()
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

      // Layout on the owner's three screens (#276): no sideways scroll anywhere, no key, cap or field past
      // its pane or overlapping header controls, and clean mobile list/detail on narrow & landscape phones.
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
        const searchIn = document.querySelector('#sidebar .search-input')
        if (searchIn && searchIn.offsetParent !== null && searchIn.clientWidth < 120) {
          bad.push(`#sidebar search input crushed to ${Math.round(searchIn.clientWidth)}px`)
        }
        for (const rowTitle of document.querySelectorAll('#sidebar .item-row .row-title')) {
          if (rowTitle.offsetParent !== null && rowTitle.clientWidth < 100) {
            bad.push(`#sidebar cue title "${rowTitle.textContent.trim()}" crushed to ${Math.round(rowTitle.clientWidth)}px`)
            break
          }
        }
        for (const part of document.querySelectorAll('.vx-craft-tabs, .vx-tabs, .vx-toggle-group, .vx-craft-picker')) {
          if (part.offsetParent === null) continue
          const r = part.getBoundingClientRect()
          const host = (part.closest('#detail, #sidebar, .deck, .transport, dialog') ?? de).getBoundingClientRect()
          if (r.right > host.right + 1 || r.left < host.left - 1) bad.push(`${part.className} outside its pane`)
          const capRects = []
          for (const k of part.querySelectorAll(':scope > [role=tab], :scope > [role=radio], :scope > label')) {
            const kr = k.getBoundingClientRect()
            if (kr.right > r.right + 1 || kr.left < r.left - 1) bad.push(`key "${k.textContent.trim()}" clipped`)
            const cap = k.querySelector('.vx-craft-cap')
            if (cap && cap.offsetParent !== null) {
              const cr = cap.getBoundingClientRect()
              if (cr.right > kr.right + 1 || cr.left < kr.left - 1) bad.push(`cap "${k.textContent.trim()}" overflows key (${Math.round(cr.width)}>${Math.round(kr.width)})`)
              if (cr.right > r.right + 1 || cr.left < r.left - 1) bad.push(`cap "${k.textContent.trim()}" overflows tab bank`)
              capRects.push({ label: k.textContent.trim(), rect: cr })
            }
          }
          for (let i = 1; i < capRects.length; i++) {
            const a = capRects[i - 1], b = capRects[i]
            const yOverlap = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)
            if (yOverlap > 2 && a.rect.right > b.rect.left + 1) {
              bad.push(`caps "${a.label}" and "${b.label}" overlap by ${Math.round(a.rect.right - b.rect.left)}px`)
            }
          }
        }
        const deck = document.getElementById('deck')
        if (deck && deck.offsetParent !== null) {
          const dr = deck.getBoundingClientRect()
          const headerBoxes = [...deck.querySelectorAll('.brand, .mode-well, .status-strip')].filter((n) => n.offsetParent !== null)
          for (let i = 0; i < headerBoxes.length; i++) {
            const ar = headerBoxes[i].getBoundingClientRect()
            if (ar.right > dr.right + 1 || ar.left < dr.left - 1) bad.push(`header "${headerBoxes[i].className}" outside .deck`)
            for (let j = i + 1; j < headerBoxes.length; j++) {
              const br = headerBoxes[j].getBoundingClientRect()
              const yOverlap = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top)
              const xOverlap = Math.min(ar.right, br.right) - Math.max(ar.left, br.left)
              if (yOverlap > 2 && xOverlap > 1) {
                bad.push(`header "${headerBoxes[i].className}" overlaps "${headerBoxes[j].className}" by ${Math.round(xOverlap)}px`)
              }
            }
          }
          const pill = deck.querySelector('.provider-pill')
          if (pill && pill.offsetParent !== null) {
            const pr = pill.getBoundingClientRect()
            for (const cap of deck.querySelectorAll('.mode-tab .vx-craft-cap')) {
              if (cap.offsetParent === null) continue
              const cr = cap.getBoundingClientRect()
              const yOverlap = Math.min(cr.bottom, pr.bottom) - Math.max(cr.top, pr.top)
              const xOverlap = Math.min(cr.right, pr.right) - Math.max(cr.left, pr.left)
              if (yOverlap > 2 && xOverlap > 1) bad.push(`mode cap "${cap.textContent.trim()}" overlaps provider pill by ${Math.round(xOverlap)}px`)
            }
          }
        }
        if ((innerWidth === 390 && innerHeight === 844) || (innerWidth === 844 && innerHeight === 390)) {
          for (const kbd of document.querySelectorAll('kbd.vx-craft-kbd')) {
            if (kbd.offsetParent !== null) {
              bad.push(`kbd.vx-craft-kbd "${kbd.textContent.trim()}" visible on ${innerWidth}x${innerHeight}`)
              break
            }
          }
        }
        if (innerWidth === 1440 && innerHeight === 900) {
          for (const backBtn of document.querySelectorAll('.mobile-back')) {
            if (backBtn.offsetParent !== null) {
              bad.push(`.mobile-back "${backBtn.textContent.trim()}" visible on desktop ${innerWidth}x${innerHeight}`)
              break
            }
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
        const listView = await look('Effects list')
        await p.locator('.item-row').nth(2).click()
        const effects = await look('Effects AI prompt')
        const cv0 = await canvases()
        for (const t of ['upload', 'url', 'ai']) { await p.click(`.sub-tab[data-value="${t}"]`); await look(`Effects ${t}`) }
        await back()
        for (const kind of ['bed', 'music']) {
          await p.click(`.mode-tab[data-tab="${kind}"]`)
          await p.locator('.item-row').first().click()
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
        await p.locator('.item-row').nth(2).click()
        await p.click('.sub-tab[data-value="ai"]')
        await p.waitForTimeout(250)
        const cv1 = await canvases()
        check(faults.length === 0, `${screen} ${width}×${height}: no sideways scroll or clipped tabs, caps, selects, key banks or panes across Effects, Beds, Music, Radio and MCP (${faults.slice(0, 4).join('; ') || 'clean'})`)
        if (screen === 'iPhone landscape') {
          check(listView.list >= 160 && effects.detail >= 220, `iPhone landscape uses clean mobile list/detail (${Math.round(listView.list)} px list, ${Math.round(effects.detail)} px detail)`)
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
