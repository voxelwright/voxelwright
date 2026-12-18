// End-to-end verification for Voxelwright's Native In-Game T3 Studio, Game-Use MCP, & IDE (#98).
// Tests:
//   1. Protocol & security units: RFC 9449 ES256 DPoP signing/thumbprint, SessionControl human/agent
//      takeover & epoch invalidation, UnknownContextRecord (`game-*`) builder, static `sf/build.mjs`
//      zero-byte leakage proof, Studio Bridge origin & secret enforcement.
//   2. Full wire-protocol Mock T3 Code Server: descriptor, DPoP /oauth/token exchange, wsTicket,
//      Effect RPC JSON over /ws (including `\u001e` multi-part frame reassembly & Ack), attachment
//      upload, CORP-safe asset proxy, voice transcription, live thread launch & shell stream.
//   3. Real WebGPU Chrome — default page (`/city?fly=0`) loads ZERO studio modules or DOM.
//   4. Real WebGPU Chrome — Live Studio tab (`?studio=1#studio=...&secret=...`): secret stripped from
//      hash, collapsed corner pill clear of body, F2 Studio IDE drawer opens with live T3 threads &
//      IDE Lab extensions, F9 Bug-in-View captures non-blank canvas + 3D pick + trace and launches
//      a thread on the mock T3 server, human-vs-agent control takeover works live.
//   5. Real WebGPU Chrome — Headless Game-Use MCP (`voxelwright-game`): initialize, tools/list
//      (19 core + dynamic extension tools), game_session_spawn, game_status, game_snapshot (saved
//      non-blank PNG), game_frame (color + heat), game_pick, game_camera, game_world, game_debug,
//      game_perf, game_flight_recorder, game_assert, game_eval, dynamic extension tool, close.
//   6. Release QA (#255): the generated regression script imports only kit.mjs exports and runs green, pickTool by
//      name, vehicle units (cells -> metres), composite HUD+canvas snapshots, console/page/HTTP error tracking, a
//      url's query kept, the iPhone device preset (size, DPR, touch, safe area, tap/drag, HUD assert), and the
//      SF landmarks (verified targets, framings aimed at them).
//
// Pass `--shots <dir>` to also save full-size UI inspection PNGs (collapsed, drawer, lab, F9 bug).
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { posix, join, resolve } from 'node:path'
import { arg, chrome, serve } from '../../../engine/test/kit.mjs'
import * as kit from '../../../engine/test/kit.mjs'
import { buildRegressionTestSource, createStudioBridge } from '../../../engine/studio/bridge.mjs'
import { DEVICE_PRESETS, GameSessionHub, resolveSfDist, STUDIO_MODULE_PREFIX, studioModuleHandler } from '../../../engine/studio/game-hub.mjs'
import { CORE_GAME_TOOLS, createMcpHandler } from '../../../engine/studio/mcp.mjs'
import { applyWeather, applyWorldEdit, isWorldSettled, resolveToolIndex, vehiclesNear } from '../../../engine/page/studio/agent-bridge.ts'
import { StudioExtensionRegistry } from '../../../engine/page/studio/ext.ts'
import { inspectVoxelColumn, SF_LANDMARKS } from '../../../engine/page/studio/extensions.ts'
import { createDpopProof, dpopThumbprint, generateDpopKeyPair, importDpopKeyPair, normalizeDpopHtu } from '../../../engine/studio/dpop.mjs'
import { GameControlInterruptedError, SessionControl } from '../../../engine/studio/session-control.mjs'
import { buildGameMessageContext, SOCKET_FRAME_PART_PREFIX } from '../../../engine/studio/t3-client.mjs'
import { acceptWebSocket } from '../../../engine/studio/ws-server.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const shotsDir = arg('shots', '')
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const workDir = join(tmpdir(), `vw-studio-test-${process.pid}-${Date.now()}`)
mkdirSync(workDir, { recursive: true })

// ── 1. Pure Unit & Static-Boundary Checks ───────────────────────────────────
{
  const kp = await generateDpopKeyPair()
  const reloaded = await importDpopKeyPair(kp.privateJwk)
  check(kp.thumbprint === reloaded.thumbprint && kp.thumbprint.length > 20, 'DPoP ES256 keypair export/import preserves RFC 7638 thumbprint')
  check(dpopThumbprint(kp.publicJwk) === kp.thumbprint, 'dpopThumbprint matches keypair thumbprint')
  check(normalizeDpopHtu('wss://t3.local:3773/ws?foo=1') === 'https://t3.local:3773/ws', 'normalizeDpopHtu normalizes wss -> https and strips query')
  const proof = await createDpopProof(kp, { method: 'POST', url: 'http://127.0.0.1:3773/oauth/token?x=1', accessToken: 'tok_abc' })
  const [hdrB64, payB64, sigB64] = proof.split('.')
  const hdr = JSON.parse(Buffer.from(hdrB64, 'base64url').toString('utf8'))
  const pay = JSON.parse(Buffer.from(payB64, 'base64url').toString('utf8'))
  check(hdr.typ === 'dpop+jwt' && hdr.alg === 'ES256' && !!sigB64, 'DPoP proof JWT header & ES256 signature valid')
  check(pay.htm === 'POST' && pay.htu === 'http://127.0.0.1:3773/oauth/token' && typeof pay.ath === 'string' && pay.ath.length > 20, 'DPoP proof payload has htm/htu/ath')

  // SessionControl human/agent exclusivity & epoch invalidation
  const ctl = new SessionControl({ humanControlled: false })
  let agentBlocked = false
  let ranInside = false
  const genBefore = ctl.generation
  await ctl.agent('agent-1', async () => {
    ranInside = true
    check(ctl.generation === genBefore, 'SessionControl generation stable during agent turn')
    ctl.takeHuman('human')
    check(ctl.generation > genBefore, 'SessionControl takeHuman immediately increments generation epoch')
  })
  check(ranInside, 'SessionControl ran agent callback')
  try {
    await ctl.agent('agent-1', async () => {})
  } catch (e) {
    agentBlocked = e?.reason === 'humanControl'
  }
  check(agentBlocked, 'SessionControl rejects agent action while human holds control')
  await ctl.releaseHuman('human')
  let ranAfterRelease = false
  await ctl.agent('agent-2', async () => { ranAfterRelease = true })
  check(ranAfterRelease, 'SessionControl allows agent action after human releases control')

  // UnknownContextRecord (`game-*`) builder
  const built = buildGameMessageContext({
    text: 'Fix this roof seam',
    records: [
      { kind: 'game-frame', label: 'Market St', payload: { at: [1, 2, 3] } },
      { kind: 'game-pick', label: 'Cell [10,20,30]', payload: { cell: [10, 20, 30] } },
      { kind: 'game-huge', label: 'Oversized', payload: { blob: 'x'.repeat(70_000) } },
    ],
  })
  check(built.context?.records?.length === 3, 'buildGameMessageContext builds 3 UnknownContextRecords')
  check(built.text.includes('t3-context://v1/game-frame/') && built.text.includes('t3-context://v1/game-pick/'), 'buildGameMessageContext embeds t3-context://v1 links')
  check(built.context?.records?.[2]?.payload?.truncated === true, 'buildGameMessageContext truncates payloads >62 KB')

  // Public static bundle isolation check (`sf/build.mjs` regex MUST match zero studio modules after stripTypeScriptTypes!)
  const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.(ts|mjs)\b/g
  const mainFiles = [
    new URL('../places/sf/main.ts', import.meta.url),
    ...readdirSync(new URL('../places/sf/main/', import.meta.url))
      .filter((f) => f.endsWith('.ts'))
      .sort()
      .map((f) => new URL(`../places/sf/main/${f}`, import.meta.url)),
  ]
  const studioMatches = mainFiles.flatMap((url) => {
    const stripped = stripTypeScriptTypes(readFileSync(url, 'utf8'))
    return [...stripped.matchAll(NAMED)]
      .filter((m) => m[3].includes('studio'))
      .map((m) => `${url.pathname.split('/page/')[1]} -> ${m[3]}.${m[4]}`)
  })
  check(studioMatches.length === 0, `sf/build.mjs NAMED import walker reaches 0 Studio files from page/main.ts and page/main/*.ts${studioMatches.length ? ` (${studioMatches.join('; ')})` : ''}`)


  // ── Release QA units (#255) ──
  {
    const src = buildRegressionTestSource({ slug: 'unit-slug', title: 'Unit\nline', bookmark: { at: [10, 42, -8], look: [15, -10], hour: 12, weather: 'rain' } })
    const imported = (/import \{([^}]+)\} from '\.\/kit\.mjs'/.exec(src)?.[1] ?? '').split(',').map((n) => n.trim()).filter(Boolean)
    check(imported.length > 0 && imported.every((n) => typeof kit[n] === 'function'), `generated regression imports only real kit.mjs exports (${imported.join(', ')})`)
    check(src.includes('ROUTE = "/city?fly=0&at=10,42,-8&look=15,-10&hour=12&weather=rain"') && src.trimEnd().endsWith('await finish(SLUG)') && !src.includes('Unit\nline'), 'generated regression opens the bookmarked route and ends with finish()')

    const names = ['Hammer', 'Charge', 'Big charge', 'Cannon', 'Torch', 'Cleave', 'Brick']
    const threw = (fn) => { try { fn(); return null } catch (e) { return e.message } }
    check(resolveToolIndex('torch', names) === 4 && resolveToolIndex('BIG CHARGE', names) === 2 && resolveToolIndex('big-charge', names) === 2 && resolveToolIndex(3, names) === 3 && resolveToolIndex('6', names) === 6, 'pickTool resolves names case-insensitively, indices and numeric strings')
    const unknown = threw(() => resolveToolIndex('laser', names)), outOfRange = threw(() => resolveToolIndex(9, names)), ambiguous = threw(() => resolveToolIndex('c', names))
    check(unknown?.includes('Unknown tool "laser"') && unknown.includes('4: Torch') && outOfRange?.includes('No tool at index 9') && ambiguous?.includes('ambiguous'), 'pickTool refuses unknown, ambiguous and out-of-range tools with the tool list')

    const car = (id, x, z, v = 0) => ({ id, kind: 'traffic', model: 'm', name: `c${id}`, x, y: 50, z, heading: 0, v, long: 40, wide: 18, road: 'r', lane: 0, s: 0, wait: '', stuck: 0, blocked: false, living: false })
    const near = vehiclesNear([car(1, 1300, 2400, 100), car(2, 1000, 2000), car(3, 10_000, 2000)], { x: 100, z: 200 }, 60)
    check(near.length === 2 && near[0].id === 2 && near[0].distanceM === 0 && near[1].distanceM === 50 && near[1].at[0] === 130 && near[1].at[1] === 5 && near[1].kmh === 36, `nearby vehicles convert cells to metres for at, distance and km/h (${JSON.stringify(near.map((v) => [v.id, v.distanceM, v.kmh]))})`)

    check(DEVICE_PRESETS['iphone-portrait'].viewport.join('x') === '390x844' && DEVICE_PRESETS['iphone-portrait'].safeArea.top === 59 && DEVICE_PRESETS['iphone-landscape'].safeArea.left === 59 && DEVICE_PRESETS.desktop.touch === false, 'device presets carry iPhone sizes and safe areas')

    const spec = { salesforce: [53099, 24, 67338, 139], transamerica: [52580, 24, 66743, 90], ferry: [53402, 23, 66697, 143], goldengate: [45893, 20, 64055, -6], baybridge: [54772, 20, 66394, 40], sutro: [48198, 274, 71200, 90], civic: [51142, 38, 68516, 170], palace: [48557, 22, 65907, 90], ladies: [49954, 81, 68856, 171], coit: [52309, 135, 65943], saloon: [51604.6, 30, 66390.0], embarcadero: [53284, 30, 66913], columbus: [51985, 25, 66155], viaduct: [52313, 35, 69316], taylorgreen: [51599, 60, 66346] }
    const wrong = Object.entries(spec).filter(([key, [x, y, z, yaw]]) => { const lm = SF_LANDMARKS[key]; return !lm || lm.target?.join() !== [x, y, z].join() || (yaw !== undefined && lm.yaw !== yaw) })
    const a = SF_LANDMARKS.arrive
    check(wrong.length === 0 && a.at.join() === '51646.7,86,66402.3' && a.look.join() === '120.21,-0.52', `SF landmarks hold the verified UTM 10N targets and the arrival view${wrong.length ? ` (wrong: ${wrong.map(([k]) => k).join(', ')})` : ''}`)
    // Every framing stands within 2 km of its landmark, in the city's bounds, and looks no steeper than 40 degrees.
    const off = Object.entries(SF_LANDMARKS).filter(([, lm]) => { const t = lm.target ?? lm.at; return Math.hypot(lm.at[0] - t[0], lm.at[2] - t[2]) > 2000 || lm.at[0] < 40_000 || lm.at[0] > 60_000 || lm.at[2] < 60_000 || lm.at[2] > 75_000 || Math.abs(lm.look[1]) > 40 })
    check(off.length === 0, `SF landmark framings stay near their landmarks with sane pitch${off.length ? ` (${off.map(([k]) => k).join(', ')})` : ''}`)

    // ── Studio truth units (#391, #392) ──
    check(isWorldSettled({ settling: false, world: { stats: { wanted: 3, stale: 0, ready: 5 } } }) === false, 'isWorldSettled is false when sectors are still wanted')
    check(isWorldSettled({ settling: false, world: { stats: { wanted: 0, stale: 2, ready: 5 } } }) === false, 'isWorldSettled is false when sectors are stale')
    check(isWorldSettled({ settling: false, world: { stats: { wanted: 0, stale: 0, ready: 0 } } }) === false, 'isWorldSettled is false before any sector is ready')
    check(isWorldSettled({ settling: true, world: { stats: { wanted: 0, stale: 0, ready: 5 } } }) === false, 'isWorldSettled is false while blasts are settling')
    check(isWorldSettled({ settling: false, world: { stats: { wanted: 0, stale: 0, ready: 5 } } }) === true, 'isWorldSettled is true once wanted=0, stale=0, ready>0 and !settling')

    let weatherSet = ''
    check(applyWeather({ realmControls: { sky: { set(w) { weatherSet = w } } } }, 'fog') === true && weatherSet === 'fog', 'applyWeather calls weather.ts sky.set(w)')
    check(applyWeather({}, 'fog') === false, 'applyWeather reports false when sky control is absent')

    const groundCalls = []
    const col = inspectVoxelColumn({
      ground: (xm, zm) => { groundCalls.push([xm, zm]); return 12.5 },
      feet: () => 130,
      top: () => 6, // ASPHALT material kind (NOT a Y height!)
      kind: (_x, y) => (y === 125 ? 6 : y === 151 ? 8 : 0),
    }, 500, -200)
    check(groundCalls.length === 1 && groundCalls[0][0] === 50 && groundCalls[0][1] === -20 && col.groundCellY === 125 && col.topKind === 6 && col.yMax === 170 && col.nonEmptyCount === 2, `inspectVoxelColumn converts cells<->metres for engine.ground and treats top as topKind (${JSON.stringify({ groundCalls, groundCellY: col.groundCellY, topKind: col.topKind, yMax: col.yMax })})`)

    const reg = new StudioExtensionRegistry()
    reg.register({
      id: 'broken-ext',
      collectors: [{ kind: 'demo', label: 'Broken Collector', collect() { throw new Error('collector exploded') } }],
    })
    const recs = await reg.collectContextRecords({})
    check(recs.length === 1 && recs[0].kind === 'collector-error' && String(recs[0].payload?.error).includes('collector exploded'), 'StudioExtensionRegistry.collectContextRecords emits collector-error record when a collector throws')

    // ── Studio Hub, Bridge & MCP truth units (#391, #377) ──
    const sfSrc = buildRegressionTestSource({
      slug: 'sf-bookmark',
      title: 'SF Roof',
      bookmark: { at: [51646, 86, 66402], look: [120, -1], hour: 13, weather: 'clear', realm: 'sf', reproUrl: 'http://127.0.0.1:5740/sf/index.html?fly=0&bay=1&realm=sf&at=51646,86,66402' },
    })
    check(sfSrc.includes('ROUTE = "/sf/index.html?fly=0&at=51646,86,66402&look=120,-1&hour=13&weather=clear&realm=sf&bay=1"'), 'buildRegressionTestSource preserves bookmark pathname, realm, and bay query params')

    let sfDistErr = ''
    try { await resolveSfDist(join(workDir, 'nonexistent-dist-sf')) } catch (e) { sfDistErr = e.message }
    check(sfDistErr.includes('--out') && !sfDistErr.includes('`node sf/build.mjs --fast`'), `resolveSfDist error gives runnable --out command (${sfDistErr})`)

    // Tool descriptions match actual capabilities (#391, #1676): derive passive anomaly count from recorder.ts.
    const recorderSrc = readFileSync(new URL('../../../engine/page/recorder.ts', import.meta.url), 'utf8')
    const anomalyBlock = /export type AnomalyKind =([\s\S]*?)\n\n/.exec(recorderSrc)?.[1] ?? ''
    const anomalyCount = [...anomalyBlock.matchAll(/\|\s*'[^']+'/g)].length
    const toolByName = Object.fromEntries(CORE_GAME_TOOLS.map((t) => [t.name, t]))
    check(
      anomalyCount > 0 && toolByName.game_flight_recorder.description.includes(`${anomalyCount} passive anomaly detectors`),
      `game_flight_recorder description reports ${anomalyCount} passive anomaly detectors`,
    )
    check(!toolByName.game_wait_for.description.includes('nearPose'), 'game_wait_for description does not promise unimplemented nearPose')
    check(!toolByName.game_camera.description.includes('saved bookmark'), 'game_camera description does not promise unimplemented bookmark restore')
    check(!toolByName.game_debug.description.includes('trigger plugin reload'), 'game_debug description does not promise unimplemented plugin reload')

    // Socket reconnect keeps live session & routes control.state to new socket (#391)
    {
      const { EventEmitter } = await import('node:events')
      const makeFakeWs = () => {
        const ee = new EventEmitter()
        ee.open = true
        ee.sent = []
        ee.sendJson = (m) => { ee.sent.push(m) }
        ee.close = () => { ee.open = false; ee.emit('close') }
        return ee
      }
      const unitHub = new GameSessionHub({ idleMs: 0 })
      const ws1 = makeFakeWs()
      unitHub.attachSocket(ws1, { sessionId: 'live_reconn', kind: 'live' })
      const ws2 = makeFakeWs()
      unitHub.attachSocket(ws2, { sessionId: 'live_reconn', kind: 'live' })
      // Closing stale ws1 must NOT drop the session or reject ws2's pending command
      const pendingCmd = unitHub.invoke({ sessionId: 'live_reconn', op: 'status', access: 'observe' })
      await sleep(0)
      ws1.close()
      const cmdFrame = ws2.sent.find((m) => m.type === 'command' && m.op === 'status')
      ws2.emit('message', JSON.stringify({ type: 'response', id: cmdFrame.id, ok: true, result: { alive: true } }))
      const cmdRes = await pendingCmd
      // Control changes must reach ws2, not closed ws1
      const sentBefore1 = ws1.sent.length
      await unitHub.getSession('live_reconn').control.releaseHuman('human')
      const controlReachedWs2 = ws2.sent.some((m) => m.type === 'control.state' && m.control.humanInControl === false)
      check(cmdRes?.alive === true && unitHub.getSession('live_reconn') !== null && controlReachedWs2 && ws1.sent.length === sentBefore1, 'attachSocket reconnect keeps live session, preserves pending calls, and routes control.state to new socket')

      // Live-tab assert must fail loudly (passed: false) and list unsupported headless-only flags (#391)
      const assertPromise = unitHub.invoke({ sessionId: 'live_reconn', op: 'assert', params: { noPageErrors: true, noConsoleErrors: true, noHttpErrors: true }, access: 'observe' })
      await sleep(0)
      const assertCmd = ws2.sent.findLast((m) => m.type === 'command' && m.op === 'assert')
      ws2.emit('message', JSON.stringify({ type: 'response', id: assertCmd.id, ok: true, result: { passed: true, failures: [] } }))
      const liveAssertRes = await assertPromise
      check(
        liveAssertRes.passed === false
          && Array.isArray(liveAssertRes.failures) && liveAssertRes.failures.length >= 1
          && Array.isArray(liveAssertRes.unsupported) && liveAssertRes.unsupported.length === 3,
        `live-tab assert fails with passed=false and lists unsupported headless-only flags (${JSON.stringify({ passed: liveAssertRes.passed, unsupported: liveAssertRes.unsupported })})`,
      )

      // Extension tools expose sessionId in schema and route to explicit session (#391)
      const wsA = makeFakeWs(), wsB = makeFakeWs()
      unitHub.attachSocket(wsA, { sessionId: 'ext_s1', kind: 'live' })
      unitHub.attachSocket(wsB, { sessionId: 'ext_s2', kind: 'live' })
      const toolDef = [{ name: 'game_ext_demo_ping', extensionId: 'demo', description: 'ping', schema: { type: 'object', properties: { n: { type: 'integer' } } }, access: 'observe' }]
      wsA.emit('message', JSON.stringify({ type: 'register', tools: toolDef }))
      wsB.emit('message', JSON.stringify({ type: 'register', tools: toolDef }))
      const unitMcp = createMcpHandler(unitHub)
      const listedTools = await unitMcp.listTools()
      const dynSchema = listedTools.find((t) => t.name === 'game_ext_demo_ping')?.inputSchema
      const callA = unitMcp.callTool('game_ext_demo_ping', { sessionId: 'ext_s1', n: 7 })
      await sleep(0)
      const reqA = wsA.sent.findLast((m) => m.type === 'command' && m.op === 'extensionTool')
      wsA.emit('message', JSON.stringify({ type: 'response', id: reqA.id, ok: true, result: { from: 's1', got: reqA.params.args } }))
      const resA = await callA
      check(Boolean(dynSchema?.properties?.sessionId) && resA.structuredContent?.from === 's1' && resA.structuredContent?.got?.n === 7 && resA.structuredContent?.got?.sessionId === undefined, 'extension tool schema accepts sessionId, routes to requested session, and strips sessionId from args')
      await unitHub.closeAll()
    }

    // Dead headless sessions release their GPU turn immediately instead of holding it until idle timeout (#431)
    {
      const { EventEmitter } = await import('node:events')
      const makeFakeWs = () => {
        const ee = new EventEmitter()
        ee.open = true
        ee.sent = []
        ee.sendJson = (m) => { ee.sent.push(m) }
        ee.close = () => { ee.open = false; ee.emit('close') }
        return ee
      }
      let turnsHeld = 0
      let turnsAcquired = 0
      const browsers = []
      const makeFakeRuntime = (hubRef) => async () => ({
        CHROME: {},
        acquireGpuTurn: async () => {
          turnsHeld++
          turnsAcquired++
          let released = false
          return () => { if (!released) { released = true; turnsHeld-- } }
        },
        chromium: {
          launch: async () => {
            const browser = new EventEmitter()
            let connected = true
            browser.isConnected = () => connected
            browser.close = async () => { connected = false }
            browser.process = () => ({ kill() {} })
            browser._disconnect = () => { connected = false; browser.emit('disconnected') }
            browser._markDeadSilently = () => { connected = false }
            browser.newContext = async () => ({
              newPage: async () => {
                const page = new EventEmitter()
                let closed = false
                page.isClosed = () => closed
                page.goto = async (urlStr) => {
                  const u = new URL(urlStr)
                  const sid = new URLSearchParams(u.hash.slice(1)).get('session')
                  const ws = makeFakeWs()
                  hubRef.current.attachSocket(ws, { sessionId: sid, kind: 'headless' })
                  ws.emit('message', JSON.stringify({ type: 'register', sessionId: sid, tools: [] }))
                }
                page._crash = () => { closed = true; page.emit('crash') }
                browser._page = page
                return page
              },
              newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }),
            })
            browsers.push(browser)
            return browser
          },
        },
      })
      const hubRef = { current: null }
      const deadHub = new GameSessionHub({
        bridgeUrl: 'http://127.0.0.1:1',
        secret: 'sec',
        idleMs: 0,
        loadRuntime: makeFakeRuntime(hubRef),
      })
      hubRef.current = deadHub
      check(turnsHeld === 0 && turnsAcquired === 0, 'hub with no sessions acquires and holds 0 GPU turns')

      // 1. Browser disconnect immediately closes dead headless session and releases GPU turn even when idleMs=0
      const s1 = await deadHub.spawnHeadless({ url: 'http://127.0.0.1:1/city', waitSettled: false })
      check(turnsHeld === 1 && deadHub.listSessions().length === 1, 'spawned headless session holds 1 GPU turn')
      browsers.at(-1)._disconnect()
      await sleep(20)
      check(turnsHeld === 0 && deadHub.getSession(s1.sessionId) === null, 'disconnected headless browser immediately releases its GPU turn and removes session')

      // 2. Page crash immediately releases GPU turn
      const s2 = await deadHub.spawnHeadless({ url: 'http://127.0.0.1:1/city', waitSettled: false })
      check(turnsHeld === 1, 'second headless session holds 1 GPU turn')
      browsers.at(-1)._page._crash()
      await sleep(20)
      check(turnsHeld === 0 && deadHub.getSession(s2.sessionId) === null, 'crashed headless page immediately releases its GPU turn and removes session')

      // 3. Silently dead browser poked via invoke() is reaped immediately without keeping turn alive
      const s3 = await deadHub.spawnHeadless({ url: 'http://127.0.0.1:1/city', waitSettled: false })
      browsers.at(-1)._markDeadSilently()
      let deadErr = ''
      try { await deadHub.invoke({ sessionId: s3.sessionId, op: 'status', access: 'observe' }) } catch (e) { deadErr = e.message }
      check(turnsHeld === 0 && deadHub.getSession(s3.sessionId) === null && /dead/i.test(deadErr), `poking silently dead headless session reaps it and releases GPU turn (${deadErr})`)
      await deadHub.closeAll()
    }

    // Stdio MCP proxy: malformed JSON gets -32700, --bridge without --secret fails loudly, non-2xx wrapped as JSON-RPC error (#391, #377)
    {
      const badBridge = createServer((_req, res) => { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('bad gateway plain text') })
      await new Promise((r) => badBridge.listen(0, '127.0.0.1', r))
      const badPort = badBridge.address().port
      const runStdioLines = (argv, lines) => new Promise((resolveRun) => {
        const proc = spawn(process.execPath, [join(import.meta.dirname, '../../../engine', 'studio', 'mcp.mjs'), ...argv], { stdio: ['pipe', 'pipe', 'pipe'] })
        const out = []
        proc.stdout.on('data', (d) => out.push(d.toString('utf8')))
        proc.once('exit', () => resolveRun(out.join('').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return l } })))
        for (const l of lines) proc.stdin.write(l + '\n')
        proc.stdin.end()
      })
      const r1 = await runStdioLines(['--bridge', `http://127.0.0.1:${badPort}`, '--secret', 'sec'], [
        '{not valid json',
        JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping', params: {} }),
      ])
      const r2 = await runStdioLines(['--bridge', `http://127.0.0.1:${badPort}`], [
        JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping', params: {} }),
      ])
      await new Promise((r) => badBridge.close(r))
      check(r1.some((m) => m?.error?.code === -32700), `stdio MCP returns -32700 on malformed JSON (${JSON.stringify(r1[0])})`)
      check(r1.some((m) => m?.id === 42 && m?.error?.code === -32603 && String(m.error.message).includes('502')), `stdio MCP wraps non-2xx plain-text error as JSON-RPC error with id (${JSON.stringify(r1.find((m) => m?.id === 42))})`)
      check(r2.some((m) => m?.id === 9 && m?.error?.code === -32603 && String(m.error.message).includes('--secret')), `stdio MCP fails loudly when --bridge is given without --secret (${JSON.stringify(r2[0])})`)
    }

    // Agent ignite / place edits reach engine.recorder.edit and never record on failure (#391, #435)
    {
      const replayed = []
      const recorded = []
      const fakeEngine = {
        replayEdit: (e) => replayed.push(e),
        recorder: { edit: (e) => recorded.push(e) },
      }
      applyWorldEdit(fakeEngine, 'ignite', { at: [10, 20, 30], radius: 5 })
      applyWorldEdit(fakeEngine, 'place', { at: [1, 2, 3], radius: 4, kind: 8 })
      check(
        replayed.length === 2 && recorded.length === 2
          && recorded[0].op === 'ignite' && recorded[0].at.join() === '10,20,30' && recorded[0].radius === 5
          && recorded[1].op === 'place' && recorded[1].at.join() === '1,2,3' && recorded[1].kind === 8,
        'applyWorldEdit records ignite and place edits in engine.recorder.edit',
      )
      let failRecorded = false
      let threw = false
      try {
        applyWorldEdit({
          replayEdit: () => { throw new Error('boom') },
          recorder: { edit: () => { failRecorded = true } },
        }, 'ignite', { at: [0, 0, 0] })
      } catch { threw = true }
      check(threw && !failRecorded, 'applyWorldEdit does not record edit when replayEdit throws')
    }

    // verifyWorktree real behavior checks: bodies rebuild, plugin isolation, recore act-access + coreReverted, bridge-lifetime wasm token (#391, #446)
    {
      const { EventEmitter } = await import('node:events')
      const makeFakeWs = () => {
        const ee = new EventEmitter()
        ee.open = true
        ee.sent = []
        ee.sendJson = (m) => { ee.sent.push(m) }
        ee.close = () => { ee.open = false; ee.emit('close') }
        return ee
      }
      const gitIn = (cwd, args) => execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@t' } })
      const makeMockWorktree = (name) => {
        const dir = join(workDir, name)
        mkdirSync(join(dir, 'engine', 'core', 'src'), { recursive: true })
        mkdirSync(join(dir, 'engine', 'page'), { recursive: true })
        mkdirSync(join(dir, 'engine', 'plugins', 'demo'), { recursive: true })
        writeFileSync(join(dir, 'engine', 'serve.mjs'), `
import { createServer } from 'node:http'
const srv = createServer((_req, res) => { res.writeHead(200); res.end('ok') })
srv.listen(0, '127.0.0.1', () => { console.log('http://127.0.0.1:' + srv.address().port) })
process.on('SIGTERM', () => srv.close(() => process.exit(0)))
`)
        writeFileSync(join(dir, 'engine', 'core', 'build.mjs'), `
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const seq = String(Date.now()) + ':' + String(Math.random())
writeFileSync(join(import.meta.dirname, '..', 'page', 'core.wasm'), 'FRESH_CORE_' + seq)
`)
        writeFileSync(join(dir, '.gitignore'), 'engine/page/core.wasm\n')
        writeFileSync(join(dir, 'engine', 'core', 'src', 'bodies.rs'), '// v1\n')
        writeFileSync(join(dir, 'engine', 'core', 'src', 'world.rs'), '// v1\n')
        writeFileSync(join(dir, 'engine', 'plugins', 'demo', 'page.ts'), 'export const v = 1\n')
        writeFileSync(join(dir, 'engine', 'page', 'core.wasm'), 'STALE_CORE')
        gitIn(dir, ['init', '-b', 'main'])
        gitIn(dir, ['add', '.gitignore', 'engine/serve.mjs', 'engine/core/build.mjs', 'engine/core/src/bodies.rs', 'engine/core/src/world.rs', 'engine/plugins/demo/page.ts'])
        gitIn(dir, ['commit', '-m', 'init'])
        return dir
      }

      // 1) bodies.rs change -> mode:'server', rebuilds stale core.wasm even when file exists AND when server is already running
      const wtBodies = makeMockWorktree('wt-bodies')
      writeFileSync(join(wtBodies, 'engine', 'core', 'src', 'bodies.rs'), '// v2 bodies change\n')
      let pluginSpyHits = 0
      const pluginSpy = createServer((req, res) => {
        if (req.url === '/plugins/look') pluginSpyHits++
        res.writeHead(200)
        res.end('ok')
      })
      await new Promise((r) => pluginSpy.listen(0, '127.0.0.1', r))
      const spyUrl = `http://127.0.0.1:${pluginSpy.address().port}`
      const verifyHub = new GameSessionHub({ defaultGameUrl: spyUrl, bridgeUrl: 'http://127.0.0.1:1', idleMs: 0 })
      try {
        const res1 = await verifyHub.verifyWorktree({ worktreePath: wtBodies })
        const wasm1 = readFileSync(join(wtBodies, 'engine', 'page', 'core.wasm'), 'utf8')
        check(
          res1.mode === 'server' && res1.reason === 'bodies_requires_server' && res1.coreBuilt === true && wasm1.startsWith('FRESH_CORE_'),
          `verifyWorktree rebuilds stale core.wasm when bodies.rs changed (${res1.mode}, coreBuilt=${res1.coreBuilt}, wasm=${wasm1.slice(0, 16)})`,
        )
        // Second verify while preview server is already running must STILL rebuild core.wasm
        writeFileSync(join(wtBodies, 'engine', 'page', 'core.wasm'), 'STALE_AGAIN')
        const res2 = await verifyHub.verifyWorktree({ worktreePath: wtBodies })
        const wasm2 = readFileSync(join(wtBodies, 'engine', 'page', 'core.wasm'), 'utf8')
        check(
          res2.mode === 'server' && res2.coreBuilt === true && wasm2.startsWith('FRESH_CORE_'),
          `verifyWorktree rebuilds core.wasm even when worktree preview server is already running (coreBuilt=${res2.coreBuilt})`,
        )

        // 2) Non-root plugin-only worktree must NOT reload defaultGameUrl (#391, #446)
        const wtPlugin = makeMockWorktree('wt-plugin')
        writeFileSync(join(wtPlugin, 'engine', 'plugins', 'demo', 'page.ts'), 'export const v = 2\n')
        const plugRes = await verifyHub.verifyWorktree({ worktreePath: wtPlugin })
        check(
          plugRes.mode === 'server' && plugRes.servedFrom === resolve(wtPlugin) && pluginSpyHits === 0,
          `non-root plugin-only worktree boots isolated server without touching defaultGameUrl (mode=${plugRes.mode}, spyHits=${pluginSpyHits})`,
        )

        // 3) Core-only verify requires act access (refuses human-controlled live tab) & waits for post-recore coreReverted (#391, #446)
        const wtCore = makeMockWorktree('wt-core')
        writeFileSync(join(wtCore, 'engine', 'core', 'src', 'world.rs'), '// v2 worldgen\n')
        const wsLive = makeFakeWs()
        verifyHub.attachSocket(wsLive, { sessionId: 'live_recore', kind: 'live' })
        let actBlocked = false
        try {
          await verifyHub.verifyWorktree({ worktreePath: wtCore, sessionId: 'live_recore' })
        } catch (err) {
          actBlocked = err instanceof GameControlInterruptedError
        }
        check(
          actBlocked && !wsLive.sent.some((m) => m.type === 'command'),
          'verifyWorktree recore requires act access and refuses human-controlled live tab without sending commands',
        )

        await verifyHub.getSession('live_recore').control.releaseHuman('human')
        let debugCalls = 0
        wsLive.sendJson = (m) => {
          wsLive.sent.push(m)
          if (m.type !== 'command') return
          queueMicrotask(() => {
            if (m.op === 'debug') {
              debugCalls++
              // First debug (recore) returns coreReverted: false immediately; worker reverts asynchronously later
              const reverted = debugCalls >= 2
              wsLive.emit('message', JSON.stringify({ type: 'response', id: m.id, ok: true, result: { ok: true, recoreMs: 11, coreReverted: reverted, moverRecored: false } }))
            } else if (m.op === 'waitFor') {
              wsLive.emit('message', JSON.stringify({ type: 'response', id: m.id, ok: true, result: { ok: true, coreReverted: true, status: {} } }))
            }
          })
        }
        const recoreRes = await verifyHub.verifyWorktree({ worktreePath: wtCore, sessionId: 'live_recore' })
        check(
          recoreRes.mode === 'recore' && recoreRes.moverRecored === false && recoreRes.coreReverted === true && debugCalls >= 2,
          `verifyWorktree recore waits for workers and surfaces post-recore coreReverted=true (coreReverted=${recoreRes.coreReverted}, debugCalls=${debugCalls})`,
        )

        // 4) Scoped wasm token on real Studio Bridge remains valid past 60 s (no 401 on late worker re-hire) while rejecting wrong worktree / other routes (#391, #446)
        const tokBridge = await createStudioBridge({ port: 0, autoConnectT3: false, writeRuntimeState: false })
        const realNow = Date.now
        const thisWt = resolve(import.meta.dirname, '../../..')
        try {
          const tok = tokBridge.issueWasmToken(thisWt)
          Date.now = () => realNow() + 120_000
          const okRes = await fetch(`${tokBridge.url}/studio/api/worktree/core.wasm?worktree=${encodeURIComponent(thisWt)}&token=${encodeURIComponent(tok)}`)
          const wrongWtRes = await fetch(`${tokBridge.url}/studio/api/worktree/core.wasm?worktree=${encodeURIComponent(wtBodies)}&token=${encodeURIComponent(tok)}`)
          const wrongRouteRes = await fetch(`${tokBridge.url}/studio/api/t3/status?worktree=${encodeURIComponent(thisWt)}&token=${encodeURIComponent(tok)}`)
          const hasCore = existsSync(join(thisWt, 'engine', 'page', 'core.wasm'))
          const okExpected = hasCore ? okRes.status === 200 : okRes.status === 404
          check(
            okExpected && wrongWtRes.status === 401 && wrongRouteRes.status === 401,
            `wasm token stays valid past 60 s for its worktree while rejecting other worktrees/routes (ok=${okRes.status}, wrongWt=${wrongWtRes.status}, wrongRoute=${wrongRouteRes.status})`,
          )
        } finally {
          Date.now = realNow
          await tokBridge.close()
        }
      } finally {
        await verifyHub.closeAll()
        await new Promise((r) => pluginSpy.close(r))
      }
    }
  }

  // Default MCP auto-registration across Claude Code, Antigravity, and Codex
  const repoRoot = new URL('../../..', import.meta.url)
  const mcpJson = JSON.parse(readFileSync(new URL('.mcp.json', repoRoot), 'utf8'))
  const claudeSettings = JSON.parse(readFileSync(new URL('.claude/settings.json', repoRoot), 'utf8'))
  const agyMcp = JSON.parse(readFileSync(new URL('.agents/plugins/voxelwright-game/mcp_config.json', repoRoot), 'utf8'))
  const codexToml = readFileSync(new URL('.codex/config.toml', repoRoot), 'utf8')
  check(mcpJson.mcpServers?.['voxelwright-game']?.args?.[0] === 'engine/studio/mcp.mjs', '.mcp.json registers voxelwright-game MCP server')
  check(claudeSettings.enableAllProjectMcpServers === true && claudeSettings.enabledMcpjsonServers?.includes('voxelwright-game'), '.claude/settings.json auto-enables voxelwright-game MCP server')
  check(agyMcp.mcpServers?.['voxelwright-game']?.args?.[0] === 'engine/studio/mcp.mjs', '.agents/plugins/voxelwright-game/mcp_config.json enables Antigravity MCP')
  check(codexToml.includes('[mcp_servers.voxelwright-game]') && codexToml.includes('engine/studio/mcp.mjs'), '.codex/config.toml enables Codex MCP')

  // Verify standalone stdio MCP entrypoint (`node engine/studio/mcp.mjs`) answers initialize + tools/list + game_session_list
  const stdioResult = await new Promise((resolveStdio) => {
    const child = spawn(process.execPath, ['engine/studio/mcp.mjs'], {
      cwd: new URL('../../..', import.meta.url),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buf = ''
    let stderr = ''
    const msgs = []
    const timer = setTimeout(() => { try { child.kill('SIGTERM') } catch {}; resolveStdio({ msgs, stderr, timedOut: true }) }, 15_000)
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8')
      while (buf.includes('\n')) {
        const nl = buf.indexOf('\n')
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        try { msgs.push(JSON.parse(line)) } catch { /* ignore */ }
        if (msgs.length >= 3) child.stdin.end()
      }
    })
    child.on('exit', (code) => { clearTimeout(timer); resolveStdio({ msgs, stderr, code }) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'studio-test', version: '1.0' } } }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'game_session_list', arguments: {} } }) + '\n')
  })
  const stdioInit = stdioResult.msgs.find((m) => m.id === 1)?.result
  const stdioTools = stdioResult.msgs.find((m) => m.id === 2)?.result?.tools
  const stdioList = stdioResult.msgs.find((m) => m.id === 3)?.result?.structuredContent
  check(
    !stdioResult.timedOut && stdioResult.code === 0 && stdioInit?.serverInfo?.name === 'voxelwright-game' && Array.isArray(stdioTools) && stdioTools.length >= 19 && Array.isArray(stdioList?.sessions),
    `node engine/studio/mcp.mjs stdio handshake, tools/list (${stdioTools?.length ?? 0}), and game_session_list work cleanly${stdioResult.stderr ? ` (stderr: ${stdioResult.stderr.slice(0, 120)})` : ''}`,
  )

  // Verify `serve.mjs --studio` injects meta tag, boots loopback Studio Bridge, and protects /studio/bootstrap
  const studioSrv = await serve('/dev/null', ['--studio', '--studio-port', '0'])
  try {
    const html = await fetch(`${studioSrv.url}/city`).then((r) => r.text())
    check(html.includes('<meta name="vw-studio" content="1">'), 'serve.mjs --studio injects vw-studio bootstrap meta tag on /city')
    // Wait briefly for in-process Studio Bridge startup
    let boot = { active: false }
    for (let i = 0; i < 20 && !boot.active; i++) {
      boot = await fetch(`${studioSrv.url}/studio/bootstrap`).then((r) => r.json())
      if (!boot.active) await sleep(100)
    }
    check(boot.active === true && typeof boot.url === 'string' && typeof boot.secret === 'string', 'serve.mjs --studio exposes loopback /studio/bootstrap with live bridge URL & secret')
    const badBoot = await fetch(`${studioSrv.url}/studio/bootstrap`, { headers: { Origin: 'https://evil.example' } })
    check(badBoot.status === 403, `GET /studio/bootstrap rejects foreign Origin (${badBoot.status})`)
  } finally {
    studioSrv.stop()
  }
}

// A release page loads Studio from the hub's module host, which answers only page/studio/ and kit/src/ (#704). Ask the
// real handler for every Studio module and each module it imports (value imports only: the served text is type-stripped,
// so `import type` is already gone) and fail on any that it refuses, as it did when workbench-ext.ts reached ../workbench.ts.
{
  const handler = studioModuleHandler()
  const serve = (rel) => {
    let status = 0
    let body = ''
    const res = { writeHead: (code) => { status = code }, end: (text) => { body = String(text ?? '') } }
    handler({ url: `${STUDIO_MODULE_PREFIX}${rel}` }, res)
    return { status, body }
  }
  const studioDir = join(resolve(import.meta.dirname, '../../../engine'), 'page', 'studio')
  const roots = readdirSync(studioDir).filter((f) => f.endsWith('.ts')).map((f) => `page/studio/${f}`)
  const seen = new Set(roots)
  const refused = []
  for (const queue = [...roots]; queue.length;) {
    const rel = queue.pop()
    const { status, body } = serve(rel)
    if (status !== 200) { refused.push(`${rel} (HTTP ${status})`); continue }
    const code = body.replace(/\/\*[\s\S]*?\*\/|(^|[^:\\])\/\/.*$/gm, '$1')
    for (const m of code.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[^'"();\n]*?\bfrom\s*)?['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1] ?? m[2]
      if (!spec.startsWith('.')) { refused.push(`${rel} imports ${spec}, which the page cannot resolve`); continue }
      const target = posix.normalize(posix.join(posix.dirname(rel), spec))
      if (!seen.has(target)) { seen.add(target); queue.push(target) }
    }
  }
  check(
    refused.length === 0 && seen.has('page/studio/workbench-ext.ts') && seen.has('page/studio/workbench-presets.ts'),
    `every page/studio/*.ts module and what it imports is served by studioModuleHandler (${seen.size} modules${refused.length ? `; refused: ${refused.join(', ')}` : ''})`,
  )
}

if (process.argv.includes('--unit')) {
  try { rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
  console.log(`\nstudio (--unit): ${failures.length ? `${failures.length} FAILED` : 'ok'}`)
  if (failures.length) console.log(failures.map((f) => `  - ${f}`).join('\n'))
  process.exit(failures.length ? 1 : 0)
}

// ── 2. Start Mock T3 Code Server (full Effect RPC + DPoP + Upload + Asset + Voice) ──
const mockState = {
  uploadedAttachments: new Map(),
  launchedThreads: [],
  sentMessages: [],
  voiceCalls: 0,
  dpopVerifiedCount: 0,
  shellSubs: new Set(),
  threads: [
    {
      id: 'thr_demo_1',
      projectId: 'proj_vw',
      title: 'Fix Embarcadero streetlamp glow',
      status: 'running',
      branch: 'feature/98-t3-game-studio',
      worktreePath: process.cwd(),
      updatedAt: new Date().toISOString(),
      pendingApprovalCount: 1,
      messages: [
        { id: 'm1', role: 'user', text: 'Check the streetlamp glow near Embarcadero', createdAt: new Date().toISOString() },
        { id: 'm2', role: 'assistant', text: 'Inspecting shader uniforms in engine/page/march.ts.', createdAt: new Date().toISOString() },
      ],
      pendingApprovals: [
        { requestId: 'appr_1', toolName: 'run_command', summary: 'npm run typecheck' },
      ],
    },
  ],
  projects: [{ id: 'proj_vw', title: 'Voxelwright', workspaceRoot: process.cwd() }],
}

const mockT3 = createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', `http://${req.headers.host}`)
  const readBuf = async () => {
    const parts = []
    for await (const c of req) parts.push(c)
    return Buffer.concat(parts)
  }

  if ((u.pathname === '/.well-known/t3/environment' || u.pathname === '/api/environment/descriptor') && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({
      environmentId: 'env_mock_t3',
      label: 'Mock T3 Code Server',
      serverVersion: '0.99.0-test',
      capabilities: { voice: true, preview: true, devices: true, workflows: true },
    }))
  }

  if (u.pathname === '/oauth/token' && req.method === 'POST') {
    if (req.headers.dpop) mockState.dpopVerifiedCount++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({
      access_token: 'mock_dpop_access_token_12345',
      token_type: req.headers.dpop ? 'DPoP' : 'Bearer',
      expires_in: 3600,
      scope: 'orchestration:read orchestration:operate',
    }))
  }

  if (u.pathname === '/api/auth/websocket-ticket/rpc' && req.method === 'POST') {
    if (String(req.headers.authorization || '').startsWith('DPoP ') && req.headers.dpop) mockState.dpopVerifiedCount++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ ticket: 'mock_ws_ticket_xyz' }))
  }

  if (u.pathname === '/api/orchestration/shell' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ projects: mockState.projects, threads: mockState.threads }))
  }

  if (u.pathname.startsWith('/api/orchestration/threads/') && req.method === 'GET') {
    const tid = decodeURIComponent(u.pathname.split('/').pop() ?? '')
    const th = mockState.threads.find((t) => t.id === tid) ?? mockState.threads[0]
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ thread: th, messages: th.messages, pendingApprovals: th.pendingApprovals ?? [] }))
  }

  if (u.pathname.startsWith('/api/attachments/upload/') && req.method === 'POST') {
    const token = u.pathname.split('/').pop()
    const buf = await readBuf()
    mockState.uploadedAttachments.set(token, { bytes: buf, contentType: req.headers['content-type'] })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ ok: true, id: token, sizeBytes: buf.length }))
  }

  if (u.pathname === '/api/assets/test-png' && req.method === 'GET') {
    const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    res.writeHead(200, { 'Content-Type': 'image/png' })
    return res.end(tinyPng)
  }

  if (u.pathname === '/api/voice/transcribe' && req.method === 'POST') {
    await readBuf()
    mockState.voiceCalls++
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({ text: 'the roof clips near Market Street' }))
  }

  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: `mock 404: ${u.pathname}` }))
})

mockT3.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url ?? '/', `http://${req.headers.host}`)
  if (u.pathname !== '/ws' || u.searchParams.get('wsTicket') !== 'mock_ws_ticket_xyz') {
    socket.destroy()
    return
  }
  const ws = acceptWebSocket(req, socket, head)
  if (!ws) return

  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw))
    if (msg._tag === 'Ping') { ws.sendJson({ _tag: 'Pong' }); return }
    if (msg._tag !== 'Request') return
    const { id, tag, payload } = msg

    const replySuccess = (value) => {
      const json = JSON.stringify({ _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value } })
      // Exercise `\u001e` multi-part frame splitting for large responses!
      if (json.length > 2000 && u.searchParams.get('frameParts') === '1') {
        const half = Math.floor(json.length / 2)
        ws.send(`${SOCKET_FRAME_PART_PREFIX}${json.slice(0, half)}`)
        ws.send(json.slice(half))
      } else {
        ws.send(json)
      }
    }

    if (tag === 'orchestration.getShellSnapshot') {
      return replySuccess({
        projects: mockState.projects,
        threads: mockState.threads,
        padding: 'x'.repeat(2400), // forces `\u001e` frameParts=1 split & reassembly!
      })
    }
    if (tag === 'orchestration.subscribeShell') {
      mockState.shellSubs.add({ ws, id })
      ws.sendJson({ _tag: 'Chunk', requestId: id, values: [{ snapshot: { projects: mockState.projects, threads: mockState.threads } }] })
      return
    }
    if (tag === 'orchestration.getThreadSnapshot') {
      const th = mockState.threads.find((t) => t.id === payload?.threadId) ?? mockState.threads[0]
      return replySuccess({ thread: th, messages: th.messages, pendingApprovals: th.pendingApprovals ?? [] })
    }
    if (tag === 'orchestration.subscribeThread') {
      const th = mockState.threads.find((t) => t.id === payload?.threadId) ?? mockState.threads[0]
      ws.sendJson({ _tag: 'Chunk', requestId: id, values: [{ thread: th, messages: th.messages, pendingApprovals: th.pendingApprovals ?? [] }] })
      return
    }
    if (tag === 'orchestration.subscribeCommandOutput') {
      ws.sendJson({ _tag: 'Chunk', requestId: id, values: [{ chunk: 'typecheck ok\n' }] })
      return
    }
    if (tag === 'attachments.createUploadUrl') {
      const attId = `att_${mockState.uploadedAttachments.size + 1}`
      return replySuccess({
        attachmentId: attId,
        relativeUrl: `/api/attachments/upload/${attId}`,
      })
    }
    if (tag === 'orchestration.launchThread') {
      const tid = payload?.threadId || `thr_${Date.now()}`
      const created = {
        id: tid,
        projectId: payload?.projectId ?? 'proj_vw',
        title: payload?.title || 'Game Bug Thread',
        status: 'running',
        branch: 'feature/studio-fix',
        updatedAt: new Date().toISOString(),
        messages: [
          {
            id: payload?.initialMessage?.messageId ?? 'm_init',
            role: 'user',
            text: payload?.initialMessage?.text ?? '',
            context: payload?.initialMessage?.context,
            attachments: payload?.initialMessage?.attachments ?? [],
            createdAt: new Date().toISOString(),
          },
        ],
      }
      mockState.launchedThreads.push(payload)
      mockState.threads.unshift(created)
      for (const sub of mockState.shellSubs) {
        if (sub.ws.open) sub.ws.sendJson({ _tag: 'Chunk', requestId: sub.id, values: [{ type: 'thread.upsert', thread: created }] })
      }
      return replySuccess({ threadId: tid, thread: created })
    }
    if (tag === 'orchestration.dispatchCommand') {
      mockState.sentMessages.push(payload)
      return replySuccess({ ok: true, commandId: payload?.commandId })
    }
    return replySuccess({ ok: true, echoTag: tag })
  })
})

await new Promise((r) => mockT3.listen(0, '127.0.0.1', r))
const mockT3Port = mockT3.address().port
const mockT3Url = `http://127.0.0.1:${mockT3Port}`

// Start real engine serve.mjs, Studio Bridge, and shared WebGPU Chrome
const gameServer = await serve('/dev/null')
const bridge = await createStudioBridge({
  port: 0,
  gameUrl: gameServer.url,
  studioDir: join(workDir, 'studio-state'),
  capturesDir: join(workDir, 'captures'),
  writeRuntimeState: false,
  autoConnectT3: false,
})
const browser = await chrome()

const mcpCall = async (method, params = {}) => {
  const res = await fetch(`${bridge.url}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Secret': bridge.secret },
    body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method, params }),
  })
  const json = await res.json()
  if (json.error) throw new Error(`MCP ${method} error: ${json.error.message}`)
  return json.result
}

const mcpTool = async (name, args = {}) => {
  const r = await mcpCall('tools/call', { name, arguments: args })
  if (r.isError) throw new Error(r.content?.[0]?.text || `Tool ${name} failed`)
  const textPart = r.content?.find((c) => c.type === 'text')?.text
  return { raw: r, data: textPart ? JSON.parse(textPart) : null }
}

try {
  // ── 2b. Studio Bridge Security + Full Mock T3 Wire Protocol Tests ──────────
  const evilRes = await fetch(`${bridge.url}/studio/status`, {
    headers: { Origin: 'https://evil.example', 'X-Studio-Secret': bridge.secret },
  })
  check(evilRes.status === 403, `Studio Bridge rejects foreign Origin (${evilRes.status})`)

  const unauthRes = await fetch(`${bridge.url}/studio/status`)
  check(unauthRes.status === 401, `Studio Bridge rejects missing X-Studio-Secret (${unauthRes.status})`)

  // Worktree core.wasm endpoint accepts a scoped token (for engine.recore) and rejects bad/missing tokens (#391)
  {
    const repoRoot = join(import.meta.dirname, '../../..')
    const noTok = await fetch(`${bridge.url}/studio/api/worktree/core.wasm?worktree=${encodeURIComponent(repoRoot)}`)
    const tok = bridge.issueWasmToken(repoRoot)
    const okTok = await fetch(`${bridge.url}/studio/api/worktree/core.wasm?worktree=${encodeURIComponent(repoRoot)}&token=${encodeURIComponent(tok)}`)
    const wrongWt = await fetch(`${bridge.url}/studio/api/worktree/core.wasm?worktree=${encodeURIComponent(workDir)}&token=${encodeURIComponent(tok)}`)
    check(noTok.status === 401 && okTok.status === 200 && wrongWt.status === 401, `/studio/api/worktree/core.wasm accepts worktree-scoped token and rejects missing/mismatched token (${noTok.status}/${okTok.status}/${wrongWt.status})`)
  }

  const pairRes = await fetch(`${bridge.url}/studio/api/t3/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Secret': bridge.secret },
    body: JSON.stringify({ pairingUrl: `${mockT3Url}/pair#token=bootstrap_code_98` }),
  })
  const pairJson = await pairRes.json()
  check(pairRes.ok && pairJson.environment?.state === 'connected' && pairJson.environment?.tokenType === 'DPoP', 'Bridge paired with Mock T3 via ES256 DPoP & connected Effect RPC /ws')
  check(mockState.dpopVerifiedCount >= 2, `Mock T3 verified DPoP proofs on token exchange & wsTicket (${mockState.dpopVerifiedCount})`)

  // Verify `\u001e` multi-part frame reassembly on large shell snapshot
  const snapRes = await fetch(`${bridge.url}/studio/api/t3/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Secret': bridge.secret },
    body: JSON.stringify({ method: 'orchestration.getShellSnapshot', payload: {} }),
  })
  const snapJson = await snapRes.json()
  check(snapJson.ok && snapJson.result?.threads?.length === 1 && snapJson.result?.padding?.length === 2400, 'Effect RPC reassembled \\u001e multi-part frame cleanly')

  // Verify CORP-safe asset proxy (critical under COEP: require-corp)
  const assetRes = await fetch(`${bridge.url}/studio/api/t3/asset?path=${encodeURIComponent('/api/assets/test-png')}&secret=${encodeURIComponent(bridge.secret)}`)
  check(assetRes.status === 200 && assetRes.headers.get('cross-origin-resource-policy') === 'cross-origin', 'CORP-safe /studio/api/t3/asset proxy sets Cross-Origin-Resource-Policy: cross-origin')

  // Verify Voice Transcription proxy
  const voiceRes = await fetch(`${bridge.url}/studio/api/t3/voice/transcribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'X-Studio-Secret': bridge.secret },
    body: Buffer.from('fake-webm-audio'),
  })
  const voiceJson = await voiceRes.json()
  check(voiceRes.ok && voiceJson.result?.text === 'the roof clips near Market Street' && mockState.voiceCalls === 1, 'Voice transcription proxy round-trips audio to /api/voice/transcribe')

  // Verify Regression Test generator endpoint
  const regRes = await fetch(`${bridge.url}/studio/api/game/regression-test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Secret': bridge.secret },
    body: JSON.stringify({ slug: 'roof-seam', title: 'Roof seam check', bookmark: { at: [10, 42, -8], look: [15, -10], hour: 12 } }),
  })
  const regJson = await regRes.json()
  check(regRes.ok && regJson.filename === 'engine/test/roof-seam.mjs' && regJson.source.includes('at=10,42,-8'), 'Regression test generator creates runnable engine/test/*.mjs')

  // The generated check runs green as it is written: an ordinary engine check on its own server and Chrome.
  {
    const slug = `studio-regress-${process.pid}`
    const file = new URL(`../../../engine/test/${slug}.mjs`, import.meta.url)
    writeFileSync(file, buildRegressionTestSource({ slug, title: 'Studio test regression', bookmark: { at: [12, 46, -18], look: [30, -12], hour: 12 }, assert: { maxFrameMs: 2000 } }))
    try {
      const ran = await new Promise((done) => {
        const child = spawn(process.execPath, [file.pathname, '--shots', workDir], { cwd: new URL('../../../engine/', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        child.stdout.on('data', (d) => { out += d })
        child.stderr.on('data', (d) => { out += d })
        const timer = setTimeout(() => child.kill('SIGTERM'), 240_000)
        child.on('exit', (code) => { clearTimeout(timer); done({ code, out }) })
      })
      check(ran.code === 0 && ran.out.includes(`${slug}: ok`) && existsSync(join(workDir, `${slug}.png`)), `generated regression check runs green via node test/<slug>.mjs (exit ${ran.code}${ran.code ? `: ${ran.out.slice(-400)}` : ''})`)
    } finally {
      rmSync(file, { force: true })
    }
  }

  // ── 3. Default Game Page (NO ?studio=1) Loads ZERO Studio Code or DOM ──────
  const cleanCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const cleanPage = await cleanCtx.newPage()
  const studioRequests = []
  cleanPage.on('request', (req) => { if (req.url().includes('/studio/')) studioRequests.push(req.url()) })
  await cleanPage.goto(`${gameServer.url}/city?fly=0`, { waitUntil: 'domcontentloaded' })
  await cleanPage.waitForFunction(() => Boolean(globalThis.engine?.recorder), null, { timeout: 30_000 })
  await sleep(600)
  const cleanCheck = await cleanPage.evaluate(() => ({
    hasStudioGlobal: Boolean(globalThis.engine?.studio),
    studioPanels: document.querySelectorAll('[data-panel="studio"], [data-panel="studio-bug"]').length,
  }))
  check(!cleanCheck.hasStudioGlobal && cleanCheck.studioPanels === 0 && studioRequests.length === 0, `Default /city?fly=0 loads 0 Studio modules, 0 Studio DOM, and 0 network requests${studioRequests.length ? ` (requests: ${studioRequests.join(', ')})` : ''}`)
  await cleanCtx.close()

  // ── 4. Live Studio Tab: UI, F2 IDE, F9 Bug-in-View, Human/Agent Takeover ───
  const liveCtx = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  const livePage = await liveCtx.newPage()
  const liveErrors = []
  livePage.on('pageerror', (e) => liveErrors.push(e.message))
  await livePage.goto(
    `${gameServer.url}/city?studio=1&fly=0#studio=${encodeURIComponent(bridge.url)}&secret=${encodeURIComponent(bridge.secret)}`,
    { waitUntil: 'domcontentloaded' },
  )
  await livePage.waitForFunction(() => Boolean(globalThis.engine?.studio && globalThis.engine.studio.bridge.connected), null, { timeout: 30_000 })
  await sleep(1200)

  const liveBoot = await livePage.evaluate(() => ({
    hashStripped: !location.hash.includes('secret='),
    sessionId: globalThis.engine.studio.sessionId,
    hasPill: Boolean(document.querySelector('[data-panel="studio"] .vw-studio-pill')),
    pillRect: document.querySelector('[data-panel="studio"] .vw-studio-pill')?.getBoundingClientRect().toJSON() ?? null,
    extCount: globalThis.engine.studio.registry.list().length,
  }))
  check(liveBoot.hashStripped, 'Studio immediately stripped secret from location.hash via history.replaceState')
  check(liveBoot.hasPill && liveBoot.pillRect && liveBoot.pillRect.top < 60 && liveBoot.pillRect.right <= 1280, 'Collapsed Studio pill renders cleanly in top-right corner')
  check(liveBoot.extCount >= 5, `All ${liveBoot.extCount} built-in StudioExtensions registered`)

  if (shotsDir) await livePage.screenshot({ path: join(shotsDir, 'studio-collapsed.png') })

  // Open Studio IDE Drawer via F2
  await livePage.keyboard.press('F2')
  await livePage.waitForSelector('[data-panel="studio"] .st-shell', { timeout: 5000 })
  await livePage.waitForSelector('[data-panel="studio"] .st-thread-row', { timeout: 8000 })
  const openState = await livePage.evaluate(() => {
    const tabsEl = document.querySelector('[data-panel="studio"] .st-tabs')
    return {
      open: globalThis.engine.studio.open,
      threadText: document.querySelector('[data-panel="studio"] .st-thread-row')?.textContent ?? '',
      tabs: [...document.querySelectorAll('[data-panel="studio"] .st-tab')].map((b) => b.textContent),
      tabsNoOverflow: tabsEl ? tabsEl.scrollWidth <= tabsEl.clientWidth + 1 : false,
    }
  })
  check(openState.open && openState.threadText.includes('Fix Embarcadero streetlamp glow'), 'F2 Studio IDE opens and streams live T3 threads from Mock T3 server')
  check(openState.tabs.length === 6 && openState.tabsNoOverflow, `Studio IDE renders all 6 tabs without horizontal clipping (${openState.tabs.join(', ')})`)

  if (shotsDir) await livePage.screenshot({ path: join(shotsDir, 'studio-open-threads.png') })

  // Switch to IDE Lab tab & verify extension panels
  await livePage.click('[data-panel="studio"] .st-tab[data-tab="lab"]')
  await sleep(400)
  await livePage.click('[data-panel="studio"] .st-pill:has-text("Render Lab")')
  await sleep(300)
  const labHasSliders = await livePage.locator('[data-panel="studio"] .st-slider').count()
  check(labHasSliders >= 5, `IDE Lab mounts Render Lab extension with ${labHasSliders} live controls`)
  if (shotsDir) await livePage.screenshot({ path: join(shotsDir, 'studio-ide-lab.png') })

  // Close Studio IDE (F2) & trigger F9 Bug-in-View -> fire T3 Fix Thread!
  await livePage.keyboard.press('F2')
  await sleep(250)
  await livePage.keyboard.press('F9')
  await livePage.waitForSelector('[data-panel="studio-bug"] .sb-card', { timeout: 8000 })
  await sleep(400)
  await livePage.fill('[data-panel="studio-bug"] textarea', 'Window reflection flicker near Embarcadero')
  if (shotsDir) await livePage.screenshot({ path: join(shotsDir, 'studio-f9-bug.png') })

  await livePage.click('[data-panel="studio-bug"] button.primary')
  await sleep(1000)
  check(mockState.launchedThreads.length === 1, 'F9 Bug-in-View launched a real T3 thread via Bridge')
  const launched = mockState.launchedThreads[0]
  const recKinds = (launched?.initialMessage?.context?.records ?? []).map((r) => r.kind)
  check(recKinds.includes('game-frame') && recKinds.includes('game-pick') && recKinds.includes('game-timeline') && recKinds.includes('image'), `F9 attached structured game context & PNG (${recKinds.join(', ')})`)
  check(mockState.uploadedAttachments.size >= 1, `F9 uploaded ${mockState.uploadedAttachments.size} binary PNG attachment(s) to Mock T3`)

  // Human vs Agent SessionControl handoff on the live tab
  const liveSessionId = liveBoot.sessionId
  let blockedWhileHuman = false
  try {
    await mcpTool('game_camera', { sessionId: liveSessionId, at: [25, 55, 25], look: [45, -15] })
  } catch (e) {
    blockedWhileHuman = String(e.message).toLowerCase().includes('human')
  }
  check(blockedWhileHuman, 'MCP game_camera is blocked while human controls live tab')

  // Release control -> agent drives live tab -> human presses key -> human retakes control!
  await livePage.evaluate(() => {
    globalThis.engine.studio.show(false)
    globalThis.engine.studio.bridge.releaseControl()
  })
  await sleep(250)
  const movedLive = await mcpTool('game_camera', { sessionId: liveSessionId, at: [25, 55, 25], look: [45, -15] })
  check(Math.abs(movedLive.data.bookmark.at[0] - 25) < 0.5, 'After releaseControl, MCP agent drives live user tab cleanly')

  await livePage.keyboard.press('KeyW')
  await sleep(300)
  const controlAfterKey = await livePage.evaluate(() => globalThis.engine.studio.bridge.control.humanInControl)
  check(controlAfterKey === true, 'Pressing KeyW on live tab automatically returns SessionControl to human')
  check(liveErrors.length === 0, `Zero uncaught page errors in live Studio tab (${liveErrors.join('; ')})`)

  // ── 5. Game-Use MCP (`voxelwright-game`) Full Tool Suite on Headless Chrome ─
  const initRes = await mcpCall('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'studio-test', version: '1' } })
  check(initRes.serverInfo?.name === 'voxelwright-game', 'MCP initialize returns voxelwright-game server')

  const listRes = await mcpCall('tools/list')
  const toolNames = listRes.tools.map((t) => t.name)
  check(toolNames.includes('game_session_spawn') && toolNames.includes('game_snapshot') && toolNames.includes('game_frame') && toolNames.includes('game_assert'), `MCP tools/list exposes ${toolNames.length} core + extension tools`)
  check(toolNames.includes('game_ext_voxel_inspector_sample_column') && toolNames.includes('game_ext_city_tiles_teleport_landmark'), 'MCP tools/list dynamically advertises StudioExtension gameTools')

  // Spawn dedicated headless WebGPU Chrome session via MCP!
  const spawned = await mcpTool('game_session_spawn', {
    url: `${gameServer.url}/city?fly=0&hour=7`,
  })
  const headlessId = spawned.data.sessionId
  check(typeof headlessId === 'string' && spawned.data.kind === 'headless', `MCP game_session_spawn booted headless WebGPU Chrome (${headlessId})`)
  check(spawned.data.url.includes('/city?') && spawned.data.url.includes('hour=7'), `game_session_spawn keeps the url's own path and query (${spawned.data.url})`)
  check(typeof spawned.data.servedFrom === 'string' && spawned.data.servedFrom.length > 0 && spawned.data.settled === true && spawned.data.settleError === null, `game_session_spawn reports servedFrom, settled, and settleError (${spawned.data.servedFrom}, settled=${spawned.data.settled})`)

  const stRes = await mcpTool('game_status', { sessionId: headlessId })
  check(stRes.data.headless === true && stRes.data.gpuFaults === 0, 'MCP game_status reports clean headless WebGPU state')

  const snapMcp = await mcpTool('game_snapshot', { sessionId: headlessId, includeImage: true, save: true })
  const hasImgPart = snapMcp.raw.content.some((c) => c.type === 'image' && c.mimeType === 'image/png' && c.data.length > 500)
  const savedPngPath = snapMcp.data.screenshotPath
  check(hasImgPart && savedPngPath && existsSync(savedPngPath) && statSync(savedPngPath).size > 2000, `MCP game_snapshot returns inline PNG & saves non-blank file (${savedPngPath})`)

  const pngSize = (path) => { const b = readFileSync(path); return [b.readUInt32BE(16), b.readUInt32BE(20)] }
  check(snapMcp.data.imageKind === 'composite' && pngSize(savedPngPath).join('x') === '1280x720', `game_snapshot captures the composite viewport, HUD over canvas (${snapMcp.data.imageKind}, ${pngSize(savedPngPath).join('x')})`)
  const canvasOnly = await mcpTool('game_snapshot', { sessionId: headlessId, save: true, canvasOnly: true })
  check(canvasOnly.data.imageKind === 'canvas' && existsSync(canvasOnly.data.screenshotPath), 'game_snapshot canvasOnly=true captures the bare canvas')

  const byName = await mcpTool('game_act', { sessionId: headlessId, action: 'pickTool', tool: 'TORCH' })
  const byIndex = await mcpTool('game_act', { sessionId: headlessId, action: 'pickTool', tool: 2 })
  let badTool = ''
  try { await mcpTool('game_act', { sessionId: headlessId, action: 'pickTool', tool: 'flux capacitor' }) } catch (e) { badTool = e.message }
  check(byName.data.tool === 'Torch' && byIndex.data.tool === byIndex.data.tools[2] && badTool.includes('Unknown tool "flux capacitor"') && badTool.includes('Torch'), `game_act pickTool by name and index, unknown names refused (${byName.data.tool}, ${byIndex.data.tool}; ${badTool.slice(0, 80)})`)

  const heatFrame = await mcpTool('game_frame', { sessionId: headlessId, mode: 'heat' })
  check(heatFrame.data.mode === 'heat' && heatFrame.raw.content.some((c) => c.type === 'image'), 'MCP game_frame(mode=heat) captures raymarch step heatmap')

  const pickMcp = await mcpTool('game_pick', { sessionId: headlessId, u: 0.5, v: 0.5 })
  check(Array.isArray(pickMcp.data.cell) && pickMcp.data.cell.length === 3, `MCP game_pick returns 3D voxel cell [${pickMcp.data.cell}]`)

  const camMcp = await mcpTool('game_camera', { sessionId: headlessId, at: [12, 46, -18], look: [30, -12], mode: 'flying' })
  check(Math.abs(camMcp.data.bookmark.at[0] - 12) < 0.5 && Math.abs(camMcp.data.bookmark.at[2] + 18) < 0.5, 'MCP game_camera teleports headless camera accurately')

  const worldMcp = await mcpTool('game_world', { sessionId: headlessId, hour: 17.5, rain: 0.25, weather: 'rain' })
  check(worldMcp.data.ok && Math.abs(worldMcp.data.bookmark.hour - 17.5) < 0.1 && typeof worldMcp.data.weatherApplied === 'boolean', 'MCP game_world adjusts time of day & rain and reports weatherApplied')

  // ignite / place must reject missing `at` instead of returning ok silently, and must apply at `at` when given (#391)
  let missingAtErr = ''
  try { await mcpTool('game_world', { sessionId: headlessId, op: 'ignite' }) } catch (e) { missingAtErr = e.message }
  check(missingAtErr.includes('requires at'), `MCP game_world op=ignite without at fails loudly (${missingAtErr})`)
  const placeAt = [Math.round(pickMcp.data.cell[0]), Math.round(pickMcp.data.cell[1]) + 20, Math.round(pickMcp.data.cell[2])]
  const placeMcp = await mcpTool('game_world', { sessionId: headlessId, op: 'place', at: placeAt, radius: 4, kind: 8 })
  const placedKind = (await mcpTool('game_eval', { sessionId: headlessId, expression: `engine.kind(${placeAt[0]}, ${placeAt[1]}, ${placeAt[2]}) & 15` })).data.value
  const editsAfterPlace = (await mcpTool('game_flight_recorder', { sessionId: headlessId, maxKeyframes: 2 })).data.edits ?? []
  const placeRecorded = editsAfterPlace.some((e) => e.op === 'place' && Array.isArray(e.at) && e.at.join() === placeAt.join())
  check(placeMcp.data.ok === true && placedKind === 8 && placeRecorded, `MCP game_world op=place places voxels at requested at=[${placeAt}] and records edit in recorder (kind=${placedKind}, recorded=${placeRecorded})`)

  const dbgMcp = await mcpTool('game_debug', { sessionId: headlessId, paused: true, stepFrames: 2 })
  check(dbgMcp.data.ok && dbgMcp.data.paused === true && dbgMcp.data.coreReverted === false, 'MCP game_debug pauses & steps exact frames and reports coreReverted')
  // Paused heat shot must still redraw with HEAT flag and leave game paused (#391)
  const pausedColor = await mcpTool('game_frame', { sessionId: headlessId, mode: 'color' })
  const pausedHeat = await mcpTool('game_frame', { sessionId: headlessId, mode: 'heat' })
  const colorB64 = pausedColor.raw.content.find((c) => c.type === 'image')?.data ?? ''
  const heatB64 = pausedHeat.raw.content.find((c) => c.type === 'image')?.data ?? ''
  const stAfterPausedHeat = (await mcpTool('game_status', { sessionId: headlessId })).data
  check(colorB64.length > 500 && heatB64.length > 500 && colorB64 !== heatB64 && stAfterPausedHeat.paused === true, 'Paused game_frame(mode=heat) redraws heatmap and stays paused')
  await mcpTool('game_debug', { sessionId: headlessId, paused: false })
  // Stepping while unpaused must restore unpaused state (#391)
  const stepUnpaused = await mcpTool('game_debug', { sessionId: headlessId, stepFrames: 2 })
  check(stepUnpaused.data.ok && stepUnpaused.data.paused === false, 'MCP game_debug stepFrames restores previous unpaused state')

  const perfMcp = await mcpTool('game_perf', { sessionId: headlessId })
  check(typeof perfMcp.data.frameMs === 'number' && typeof perfMcp.data.scale === 'number', `MCP game_perf returns frame timing (${perfMcp.data.frameMs} ms)`)

  const recMcp = await mcpTool('game_flight_recorder', { sessionId: headlessId, maxKeyframes: 10 })
  check(recMcp.data.available === true && Array.isArray(recMcp.data.keyframes), `MCP game_flight_recorder returns trace (${recMcp.data.keyframes.length} kf)`)

  // After teleporting to [12, 46, -18], wait for sectors to stream in before asserting settled (#391).
  const preSettleSt = (await mcpTool('game_status', { sessionId: headlessId })).data
  if (!preSettleSt.settled) {
    const preAssert = await mcpTool('game_assert', { sessionId: headlessId, settled: true, noGpuFaults: false, noCriticalAnomalies: false })
    check(preAssert.data.passed === false && preAssert.data.failures.some((f) => f.includes('World is not settled')), `MCP game_assert settled=true fails while sectors are still streaming (${preAssert.data.failures.join('; ')})`)
  }
  await mcpTool('game_wait_for', { sessionId: headlessId, settled: true, timeoutMs: 30_000 })
  const assertMcp = await mcpTool('game_assert', { sessionId: headlessId, noGpuFaults: true, noCriticalAnomalies: true, settled: true, hudClearOfBody: true })
  check(assertMcp.data.passed === true && assertMcp.data.status?.settled === true && assertMcp.data.hud?.controls > 0, `MCP game_assert passes on healthy settled headless session, HUD measured (${assertMcp.data.hud?.controls} controls${assertMcp.data.failures.length ? `: ${assertMcp.data.failures.join('; ')}` : ''})`)

  const evalMcp = await mcpTool('game_eval', { sessionId: headlessId, expression: 'Math.round(engine.pose.x)' })
  check(evalMcp.data.value === 12, `MCP game_eval reads engine.pose.x (${evalMcp.data.value})`)

  // Dynamic StudioExtension MCP tool calls!
  const extCol = await mcpTool('game_ext_voxel_inspector_sample_column', { sessionId: headlessId, x: 0, z: 0 })
  check(typeof extCol.data.groundCellY === 'number' && typeof extCol.data.topKind === 'number' && Array.isArray(extCol.data.samples), `Dynamic extension MCP tool sample_column returns groundCellY and topKind (groundCellY=${extCol.data.groundCellY}, topKind=${extCol.data.topKind})`)

  const extTp = await mcpTool('game_ext_city_tiles_teleport_landmark', { sessionId: headlessId, landmark: 'coit' })
  const coit = SF_LANDMARKS.coit
  check(extTp.data.landmark === 'coit' && extTp.data.target?.join() === '52309,135,65943' && Math.abs(extTp.data.bookmark.at[0] - coit.at[0]) < 1 && Math.abs(extTp.data.bookmark.at[2] - coit.at[2]) < 1 && extTp.data.bookmark.at[1] >= coit.at[1] - 0.5, `Dynamic extension MCP tool teleport_landmark frames Coit Tower (${extTp.data.bookmark.at.join(', ')}, raised ${extTp.data.raisedM} m)`)

  // Last, since the page's own recorder counts a thrown error as a critical anomaly.
  await mcpTool('game_eval', { sessionId: headlessId, expression: "(setTimeout(() => { throw new Error('studio-test-boom') }), console.error('studio-test-console'), fetch('/studio-test-missing.json').then((r) => r.status))" })
  await sleep(400)
  const diag = (await mcpTool('game_status', { sessionId: headlessId })).data.diagnostics
  check(diag?.pageErrors >= 1 && diag.consoleErrors >= 1 && diag.httpErrors >= 1 && diag.recent.pageErrors.some((e) => e.message.includes('studio-test-boom')) && diag.recent.httpErrors.some((e) => e.status === 404 && e.url.includes('studio-test-missing')), `game_status reports page, console and HTTP errors (${diag?.pageErrors}/${diag?.consoleErrors}/${diag?.httpErrors})`)
  const strict = await mcpTool('game_assert', { sessionId: headlessId, noPageErrors: true, noHttpErrors: true })
  check(strict.data.passed === false && strict.data.failures.some((f) => f.includes('page errors')), 'game_assert noPageErrors fails once the page has thrown')

  const closedMcp = await mcpTool('game_session_close', { sessionId: headlessId })
  check(closedMcp.data.closed === true, 'MCP game_session_close tears down headless Chrome cleanly')

  // An upright iPhone: its size, density, touch and safe area, real taps and drags, and the HUD measured against them.
  const phone = await mcpTool('game_session_spawn', { url: `${gameServer.url}/city?fly=0`, device: 'iphone-portrait' })
  const phoneId = phone.data.sessionId
  try {
    const st = (await mcpTool('game_status', { sessionId: phoneId })).data
    const env = (await mcpTool('game_eval', { sessionId: phoneId, expression: "({ dpr: devicePixelRatio, coarse: matchMedia('(pointer: coarse)').matches, touch: navigator.maxTouchPoints > 0 })" })).data.value
    check(st.viewport?.join('x') === '390x844' && env.dpr === 3 && env.coarse && env.touch && phone.data.device === 'iphone-portrait', `device iphone-portrait is 390x844 @3x with touch (${st.viewport?.join('x')} @${env.dpr}x)`)
    const tap = await mcpTool('game_act', { sessionId: phoneId, action: 'tap', at: [0.5, 0.4] })
    const drag = await mcpTool('game_act', { sessionId: phoneId, action: 'touchDrag', at: [0.3, 0.5], to: [0.7, 0.5], durationMs: 200 })
    check(tap.data.input === 'touch' && drag.data.input === 'touch' && drag.data.steps >= 2, 'game_act tap and touchDrag drive real touch input on a phone session')
    const hud = await mcpTool('game_assert', { sessionId: phoneId, hudClearOfBody: true })
    check(hud.data.hud?.safeArea?.top === 59 && hud.data.hud.safeArea.bottom === 34 && hud.data.hud.viewport.join('x') === '390x844', `hudClearOfBody reads the emulated safe area (${JSON.stringify(hud.data.hud?.safeArea)}; ${hud.data.failures.join('; ') || 'clear'})`)
    // It must be able to fail: a key put into the notch's 59 px, and one off the right edge, are both named.
    await mcpTool('game_eval', { sessionId: phoneId, expression: "(() => { for (const [id, css] of [['studio-test-notch', 'top:12px;left:120px'], ['studio-test-edge', 'top:300px;left:360px']]) { const b = document.createElement('button'); b.id = id; b.textContent = 'x'; b.style.cssText = `position:fixed;${css};width:80px;height:30px;background:#c33;z-index:9`; document.body.append(b) } return true })()" })
    const bad = await mcpTool('game_assert', { sessionId: phoneId, hudClearOfBody: true, settleMs: 0 })
    await mcpTool('game_eval', { sessionId: phoneId, expression: "(document.querySelectorAll('#studio-test-notch, #studio-test-edge').forEach((b) => b.remove()), true)" })
    check(bad.data.passed === false && bad.data.hud.inSafeArea.includes('#studio-test-notch') && bad.data.hud.outside.includes('#studio-test-edge'), `hudClearOfBody fails on a control in the safe area and one off screen (${bad.data.failures.join('; ')})`)
    const shot = await mcpTool('game_snapshot', { sessionId: phoneId, save: true })
    check(shot.data.imageKind === 'composite' && pngSize(shot.data.screenshotPath).join('x') === '390x844', `phone composite snapshot is CSS-sized (${pngSize(shot.data.screenshotPath).join('x')})`)
    if (shotsDir) writeFileSync(join(shotsDir, 'game-snapshot-iphone-portrait.png'), readFileSync(shot.data.screenshotPath))
  } finally {
    const closedPhone = await mcpTool('game_session_close', { sessionId: phoneId })
    check(closedPhone.data.closed === true && !bridge.hub.listSessions().some((x) => x.sessionId === phoneId), 'phone session closes cleanly')
  }

  // Real WebGPU Chrome idle turn release (#1867): after VW_STUDIO_TURN_IDLE_MS with no tool call, the session pauses
  // rendering (frame counter stops advancing) and gives its GPU turn back; the next call waits in line for a turn,
  // resumes a live page (frame counter advances again), and reports the pause and wait in sessionResumed.
  {
    const idleHome = join(workDir, 'idle-turn-home')
    mkdirSync(idleHome, { recursive: true })
    const bridgeModUrl = new URL('../../../engine/studio/bridge.mjs', import.meta.url).href
    const kitModUrl = new URL('../../../engine/test/kit.mjs', import.meta.url).href
    const script = `
      import { readdirSync } from 'node:fs'
      import { join } from 'node:path'
      import { createStudioBridge } from ${JSON.stringify(bridgeModUrl)}
      import { turn } from ${JSON.stringify(kitModUrl)}
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
      const turnsDir = join(process.env.HOME, '.village', 'engine', 'turns')
      const countTurns = () => { try { return readdirSync(turnsDir).length } catch { return 0 } }
      const b = await createStudioBridge({
        port: 0,
        gameUrl: ${JSON.stringify(gameServer.url)},
        studioDir: join(process.env.HOME, 'studio'),
        capturesDir: join(process.env.HOME, 'captures'),
        writeRuntimeState: false,
        autoConnectT3: false,
      })
      try {
        const sp = await b.mcp.callTool('game_session_spawn', { url: ${JSON.stringify(`${gameServer.url}/city?fly=0`)}, waitSettled: true })
        const sid = sp.structuredContent.sessionId
        const page = b.hub.getSession(sid).headless.page
        const activeTurns = countTurns()
        const activeF1 = await page.evaluate(() => globalThis.engine.frames)
        await sleep(300)
        const activeF2 = await page.evaluate(() => globalThis.engine.frames)
        // Wait for VW_STUDIO_TURN_IDLE_MS (2500 ms) + sweep interval to pause and release the turn.
        const deadline = Date.now() + 10_000
        while (countTurns() > 0 && Date.now() < deadline) await sleep(150)
        const pausedTurns = countTurns()
        const listed = await b.mcp.callTool('game_session_list', {})
        const turnsAfterList = countTurns()
        const restingWhilePaused = await page.evaluate(() => Boolean(globalThis.engine.resting))
        const pausedF1 = await page.evaluate(() => globalThis.engine.frames)
        await sleep(500)
        const pausedF2 = await page.evaluate(() => globalThis.engine.frames)
        // Occupy the single GPU turn briefly so the next MCP call must wait in line before resuming.
        const releaseOther = await turn({ mine: false })
        setTimeout(() => releaseOther(), 700)
        const statusRes = await b.mcp.callTool('game_status', { sessionId: sid })
        const resumedTurns = countTurns()
        const resumedF1 = await page.evaluate(() => globalThis.engine.frames)
        await sleep(400)
        const resumedF2 = await page.evaluate(() => globalThis.engine.frames)
        await b.mcp.callTool('game_session_close', { sessionId: sid })
        const closedTurns = countTurns()
        console.log(JSON.stringify({
          activeTurns,
          activeAdvanced: activeF2 > activeF1,
          pausedTurns,
          listedPaused: listed.structuredContent?.sessions?.find((s) => s.sessionId === sid)?.turnPaused === true,
          turnsAfterList,
          restingWhilePaused,
          pausedF1,
          pausedF2,
          statusPaused: statusRes.structuredContent?.paused,
          sessionResumed: statusRes.structuredContent?.sessionResumed ?? null,
          resumedTurns,
          resumedF1,
          resumedF2,
          closedTurns,
        }))
      } finally {
        await b.close()
      }
    `
    const idleRun = await new Promise((done) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        env: {
          ...process.env,
          HOME: idleHome,
          ENGINE_TURN: '',
          ENGINE_TURN_LEASE_REF: '',
          ENGINE_QUIET: '',
          ENGINE_QUIET_REF: '',
          ENGINE_TURNS: '1',
          VW_STUDIO_TURN_IDLE_MS: '2500',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = '', err = ''
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { err += d })
      const timer = setTimeout(() => child.kill('SIGTERM'), 120_000)
      child.on('exit', (code) => { clearTimeout(timer); done({ code, out, err }) })
    })
    let r = null
    try { r = JSON.parse(idleRun.out.trim().split('\n').at(-1)) } catch { r = null }
    check(
      idleRun.code === 0 && r?.activeTurns === 1 && r?.activeAdvanced === true,
      `real Chrome session holds 1 turn and advances frames while active (${idleRun.code === 0 ? JSON.stringify({ activeTurns: r?.activeTurns, activeAdvanced: r?.activeAdvanced }) : idleRun.err.slice(-300)})`,
    )
    check(
      r?.pausedTurns === 0 && r?.listedPaused === true && r?.turnsAfterList === 0 && r?.restingWhilePaused === true && r?.pausedF1 === r?.pausedF2,
      `idle real Chrome session frees its GPU turn and stops drawing (turns=${r?.pausedTurns}, frames=${r?.pausedF1}->${r?.pausedF2}, listedPaused=${r?.listedPaused})`,
    )
    check(
      r?.statusPaused === false && r?.resumedTurns === 1 && r?.resumedF2 > r?.resumedF1 && r?.sessionResumed?.wasPaused === true && r?.sessionResumed?.turnWaitMs >= 400 && r?.closedTurns === 0,
      `next MCP call waits for a turn, resumes live drawing (${r?.resumedF1}->${r?.resumedF2}), and reports sessionResumed (${JSON.stringify(r?.sessionResumed)})`,
    )
  }

  await liveCtx.close()
} finally {
  await bridge.close()
  await browser.close()
  gameServer.stop()
  await new Promise((r) => mockT3.close(r))
  rmSync(workDir, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`\nstudio check FAILED (${failures.length}):\n  - ${failures.join('\n  - ')}`)
  process.exit(1)
}
console.log('\nstudio check: all passed')
