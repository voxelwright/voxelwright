// Live 3D CarPlay in-car infotainment check (#571):
// Verifies CarPlay profile detection, exact cabin.mjs placement math and UV orientation (right-side up, unmirrored,
// driver-facing normal), live WebGPU minimap canvas blitting, radio + GPS banner rendering, automatic `#minimap`
// HUD handoff in first-person seat view (hidden while docked, restored in chase cam & fullscreen M map), pixel-level
// WebGPU rendering inside the dashboard bezel for saloon and SUV, and zero page/WebGPU errors.
//
//   node ../kits/test/carplay.mjs [--out dir] [--shelf dir]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { computeCarPlayScreenLocal, detectCarPlayProfile, transformCarPlayScreenWorld } from '../../engine/page/carplay.ts'
import { DRIVE_CAM_MODES } from '../vehicles/drive-cam.ts'
import { car } from '../../engine/page/living.ts'
import { arg, here, IGPU, shotBuffer, start, still } from '../../engine/test/kit.mjs'
import { mirrorPage } from '../../engine/test/lib/mirror.mjs'

const out = arg('out', '') && resolve(arg('out', ''))
if (out) mkdirSync(out, { recursive: true })

const unrun = (palette, runs, n) => {
  const bytes = Buffer.from(runs, 'base64'), cells = new Int32Array(n)
  let at = 0, i = 0
  const leb = () => { let v = 0, shift = 1, b; do { b = bytes[i++]; v += (b & 127) * shift; shift *= 128 } while (b & 128); return v }
  while (i < bytes.length) { const count = leb(), kind = palette[leb()]; cells.fill(kind, at, at + count); at += count }
  if (at !== n) throw new Error('runs that do not fill their cells')
  return cells
}
const unpackCells = (r, size) => [...unrun(r.palette, r.runs, size[0] * size[1] * size[2])]

const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const len = (v) => Math.hypot(v[0], v[1], v[2])
const approx = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps

// Load real kept saloon & SUV from shelf when present on this machine.
const keptCars = []
const made = mkdtempSync(join(tmpdir(), 'engine-carplay-'))
const shelf = arg('shelf', join(homedir(), '.village/engine/kept-cars/shelf'))
try {
  const fleet = spawnSync(process.execPath, [join(here, 'sf/cars.mjs'), made, '--shelf', shelf], { encoding: 'utf8' })
  if (fleet.status !== 0) throw new Error(`sf/cars.mjs: ${fleet.stderr}`)
  const idx = JSON.parse(readFileSync(join(made, 'index.json'), 'utf8'))
  for (const id of ['saloon', 'suv']) {
    const entry = idx.cars.find((c) => c.id === id)
    if (!entry) continue
    const m = JSON.parse(readFileSync(join(made, entry.path), 'utf8'))
    keptCars.push({
      id,
      name: m.name,
      size: m.size,
      cells: unpackCells(m.body, m.size),
      motor: m.motor,
      controls: 'drive',
      seats: m.seats,
      eye: m.eye,
      fine: m.looks.filter((l) => l.per >= 4).map((l) => ({ size: l.size, per: l.per, low: l.low, cells: unpackCells(l, l.size) })),
    })
  }
} finally {
  rmSync(made, { recursive: true, force: true })
}

const { city, check, failures, finish } = await start()
try {
  // ── 1. Pure Math & Geometry Unit Checks (saloon + SUV placement, winding, UV orientation) ──
  const cabinParts = [
    { per: 4, low: [0, -1, 0], size: [188, 60, 84] },
    { per: 8, low: [6.875, 0.5, 2.125], size: [236, 103, 133] },
  ]
  check(detectCarPlayProfile({ name: 'grey saloon', controls: 'drive', size: [47, 14, 21], eye: [25.025, 9.8, 6.375] }, cabinParts) === 'saloon', 'detectCarPlayProfile identifies grey saloon as saloon')
  check(detectCarPlayProfile({ name: 'Marconi 3', controls: 'drive', size: [47, 14, 21], eye: [25.025, 9.8, 6.375] }, cabinParts) === 'saloon', 'detectCarPlayProfile identifies Marconi 3 as saloon')
  check(detectCarPlayProfile({ name: 'grey SUV', controls: 'drive', size: [47, 16, 22], eye: [25.025, 10.994, 6.461] }, cabinParts) === 'suv', 'detectCarPlayProfile identifies grey SUV as suv')
  check(detectCarPlayProfile({ name: 'Richter K3', controls: 'drive', size: [47, 16, 22], eye: [25.025, 10.994, 6.461] }, cabinParts) === 'suv', 'detectCarPlayProfile identifies Richter K3 as suv')
  check(detectCarPlayProfile({ name: 'Adler V8 GT', controls: 'drive', size: [46, 13, 21], eye: [20.9, 9.7, 6.2], hero: {} }, cabinParts) === 'suv', 'detectCarPlayProfile routes low hero Adler V8 GT to centred suv layout')
  check(detectCarPlayProfile({ name: 'Marconi Polygon', controls: 'drive', size: [57, 19, 24], eye: [32, 13, 7], hero: {} }, cabinParts) === 'suv', 'detectCarPlayProfile routes hero Marconi Polygon to suv despite marconi name')
  check(detectCarPlayProfile({ name: 'car', controls: 'drive', size: [42, 10, 18], eye: [19, 10, 5.5] }, [cabinParts[0]]) === null, 'detectCarPlayProfile skips vehicles without 1.25 cm cabin interior')
  check(detectCarPlayProfile({ name: 'grey saloon', controls: 'fly', size: [47, 14, 21] }, cabinParts) === null, 'detectCarPlayProfile skips non-drive control schemes')

  for (const [profile, eye, outSpec, expW, expH, expLeanDeg, expPix] of [
    ['saloon', [25.025, 9.8, 6.375], { low: [0, -1, 0], size: [188, 60, 84], per: 4 }, 0.352, 0.202, 12, [1024, 600]],
    ['suv', [25.025, 10.994, 6.461], { low: [0, -2, 0], size: [188, 71, 87], per: 4 }, 0.276, 0.136, 14, [1024, 480]],
  ]) {
    const spec = computeCarPlayScreenLocal(profile, { eye, outside: outSpec, front: 0 })
    const rawN = cross(spec.hu, spec.hv)
    const unitN = rawN.map((v) => v / len(rawN))
    const toScreen = [spec.center[0] - eye[0], spec.center[1] - eye[1], spec.center[2] - eye[2]]
    const leanRad = (expLeanDeg * Math.PI) / 180
    check(approx(spec.widthM, expW) && approx(spec.heightM, expH), `${profile}: inner display dimensions match cabin bezel (${spec.widthM.toFixed(3)} x ${spec.heightM.toFixed(3)} m)`)
    check(spec.pixels[0] === expPix[0] && spec.pixels[1] === expPix[1], `${profile}: texture pixels ${spec.pixels.join('x')}`)
    check(spec.hu[2] > 0 && Math.abs(spec.hu[0]) < 1e-6 && Math.abs(spec.hu[1]) < 1e-6, `${profile}: +hu points right (+z) from driver seat so display is unmirrored`)
    check(spec.hv[1] > 0 && spec.hv[0] > 0 && approx(Math.atan2(spec.hv[0], spec.hv[1]), leanRad, 1e-4), `${profile}: +hv points up and leans back ${expLeanDeg} deg so display is right-side up`)
    check(dot(unitN, toScreen) < 0 && approx(unitN[0], -Math.cos(leanRad), 1e-4) && approx(unitN[1], Math.sin(leanRad), 1e-4), `${profile}: cross(hu, hv) faces the driver (dot=${dot(unitN, toScreen).toFixed(2)} < 0) so screens.ts evaluates front=1`)

    // World transform under 90-degree yaw rotation preserves orthogonality and lengths with zero drift.
    const q90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
    const wAt = [0, 0, 0], wHu = [0, 0, 0], wHv = [0, 0, 0]
    transformCarPlayScreenWorld(spec, { pos: [1000, 20, 4000], rot: q90, low: outSpec.low }, wAt, wHu, wHv)
    check(approx(len(wHu), len(spec.hu), 1e-4) && approx(len(wHv), len(spec.hv), 1e-4) && approx(dot(wHu, wHv), 0, 1e-4), `${profile}: world quaternion transform preserves screen size and orthogonality`)
  }

  // ── 2. Real WebGPU Browser Verification (Saloon & SUV in Seat View + Chase View + Fullscreen Map) ──
  if (!keptCars.length) {
    console.log(`  left out: real WebGPU saloon/SUV cockpit checks (shelf ${shelf} not on this machine)`)
  } else {
    const page = await city('fire=0&sound=1&radio=baydrive&music=0&people=0&scale=1&hour=11&seat=1', {
      size: [1280, 720],
      dpr: 1,
      beforeGoto: (p) => (!IGPU ? mirrorPage(p.context()) : undefined),
    })
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message || String(e)))
    await still(page)
    await page.evaluate(() => { const off = globalThis.engine.off; off.add('puffs'); off.add('crumbs') })

    // Wait for minimap map data + carplay controller initialization.
    await page.waitForFunction(() => Boolean(globalThis.engine?.map?.ready && globalThis.engine?.carplay !== null), null, { timeout: 20_000 })
    const tap = async (code) => { await page.keyboard.down(code); await page.waitForTimeout(60); await page.keyboard.up(code); await page.waitForTimeout(220) }

    const mountCar = async (c) => {
      await page.evaluate(async (c) => {
        const e = globalThis.engine
        for (const t of [...e.alive.things]) e.alive.vanish(t)
        const x = 760, z = 4074, ground = Math.round(e.ground(x / 10, z / 10) * 10)
        await e.alive.spawn({
          ...c,
          cells: Int32Array.from(c.cells),
          low: [Math.round(x - c.size[0] / 2), ground + 4, Math.round(z - c.size[2] / 2)],
          fine: c.fine.map((f) => ({ ...f, cells: Uint16Array.from(f.cells) })),
        })
      }, c)
      await page.waitForFunction(() => {
        const e = globalThis.engine, t = e.alive.things.find((t) => t.alive)
        return t && e.alive.where(t) && e.bodies === 0 && e.alive.look(t).parts.length >= 2
      }, null, { timeout: 30_000 })
      await page.evaluate(() => {
        const e = globalThis.engine
        e.alive.mount(e.alive.things.find((t) => t.alive))
      })
      await page.waitForTimeout(350)
      await still(page)
    }

    const inspect = () => page.evaluate(() => {
      const e = globalThis.engine
      const mm = document.querySelector('#minimap')
      const cs = mm ? getComputedStyle(mm) : null
      const mmVisible = Boolean(mm && !mm.hidden && mm.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      return {
        inside: Boolean(e.alive.inside),
        cam: e.alive.telemetry?.cam ?? null,
        carplay: e.carplay,
        mapReady: Boolean(e.map?.ready),
        mapOpen: Boolean(e.map?.open),
        mapDocked: Boolean(e.map?.carPlayDocked),
        mapCanvasW: e.map?.canvas?.width ?? 0,
        mapCanvasH: e.map?.canvas?.height ?? 0,
        mmVisible,
        mmOpacity: cs ? parseFloat(cs.opacity) : -1,
        mmVisibility: cs?.visibility ?? '',
        hasDestination: Boolean(e.map?.destination),
      }
    })

    // Measure pixel difference in the dashboard screen region (CarPlay ON vs OFF) to prove it renders visibly in WebGPU.
    const measureScreenDiff = async (shotPath) => {
      await still(page)
      // Suspend temporal/drifting passes (TAA Halton jitter, GI, ReSTIR, volumetric clouds, ambient air,
      // wind sway, people, distant street traffic) only across the A/B toggle so sky and street motion
      // across the clear windshield don't shift between frames (#621).
      await page.evaluate(async () => {
        const off = globalThis.engine.off
        off.add('taa'); off.add('gi'); off.add('restir'); off.add('volClouds'); off.add('ambientAir'); off.add('wind'); off.add('people'); off.add('streetCars')
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      await page.waitForTimeout(80)
      const withCp = await shotBuffer(page, { requireCanvas: true })
      if (shotPath) writeFileSync(shotPath, withCp)
      await page.evaluate(async () => {
        globalThis.engine.off.add('carplay')
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      await page.waitForTimeout(120)
      const withoutCp = await shotBuffer(page, { requireCanvas: true })
      await page.evaluate(async () => {
        const off = globalThis.engine.off
        off.delete('carplay'); off.delete('taa'); off.delete('gi'); off.delete('restir'); off.delete('volClouds'); off.delete('ambientAir'); off.delete('wind'); off.delete('people'); off.delete('streetCars')
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })
      return page.evaluate(async ([aB64, bB64]) => {
        const load = async (b64) => createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob())
        const [imgA, imgB] = await Promise.all([load(aB64), load(bB64)])
        const w = 320, h = 180
        const ca = new OffscreenCanvas(w, h).getContext('2d')
        const cb = new OffscreenCanvas(w, h).getContext('2d')
        ca.drawImage(imgA, 0, 0, w, h)
        cb.drawImage(imgB, 0, 0, w, h)
        const da = ca.getImageData(0, 0, w, h).data
        const db = cb.getImageData(0, 0, w, h).data
        // Measure strictly inside the cockpit dashboard zone (x: 0.50..0.96, y: 0.40..0.78) to exclude the top-left FPS text & clouds,
        // and also verify the driver's forward windshield sightline (x: 0.38..0.62, y: 0.28..0.42) stays completely clear!
        let changed = 0, sumDiff = 0, minX = w, maxX = 0, minY = h, maxY = 0
        let windshieldChanged = 0, wsMinX = w, wsMaxX = 0, wsMinY = h, wsMaxY = 0
        for (let y = 0; y < h; y++) {
          const ny = y / h
          for (let x = 0; x < w; x++) {
            const nx = x / w
            const i = (y * w + x) * 4
            const d = (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3
            if (d <= 12) continue
            if (nx >= 0.50 && nx <= 0.96 && ny >= 0.40 && ny <= 0.78) {
              changed++
              sumDiff += d
              if (x < minX) minX = x
              if (x > maxX) maxX = x
              if (y < minY) minY = y
              if (y > maxY) maxY = y
            } else if (nx >= 0.38 && nx <= 0.62 && ny >= 0.28 && ny <= 0.42) {
              windshieldChanged++
              if (x < wsMinX) wsMinX = x
              if (x > wsMaxX) wsMaxX = x
              if (y < wsMinY) wsMinY = y
              if (y > wsMaxY) wsMaxY = y
            }
          }
        }
        return {
          changed,
          windshieldChanged,
          meanDiff: changed ? Math.round((sumDiff / changed) * 10) / 10 : 0,
          box: changed ? [+(minX / w).toFixed(2), +(minY / h).toFixed(2), +(maxX / w).toFixed(2), +(maxY / h).toFixed(2)] : null,
          wsBox: windshieldChanged ? [+(wsMinX / w).toFixed(2), +(wsMinY / h).toFixed(2), +(wsMaxX / w).toFixed(2), +(wsMaxY / h).toFixed(2)] : null,
        }
      }, [withCp.toString('base64'), withoutCp.toString('base64')])
    }

    for (const c of keptCars) {
      await mountCar(c)
      // Set an active GPS route so CarPlay renders both the live minimap route AND the green turn-by-turn banner.
      await page.evaluate(() => {
        const e = globalThis.engine
        const w = e.alive.where(e.alive.riding)
        if (w) e.map.setDestination(w.at[0] / 10 + 260, w.at[2] / 10 - 180, 'Ferry Building')
      })
      await page.waitForTimeout(250)

      // 2a. Chase view: #minimap visible in bottom-left, not docked.
      const chase = await inspect()
      check(!chase.inside && !chase.mapDocked && chase.mmVisible, `${c.id}: chase view keeps #minimap visible in bottom-left (docked=${chase.mapDocked}, mmVisible=${chase.mmVisible})`)
      check(chase.carplay?.active && chase.carplay?.profile === c.id, `${c.id}: CarPlay activates for ${c.name} (profile=${chase.carplay?.profile})`)

      // 2b. Enter driver's seat (V): #minimap hides automatically while its canvas keeps rendering live for CarPlay!
      await tap('KeyV')
      await page.waitForTimeout(450)
      const seat = await inspect()
      check(seat.inside && seat.cam === 'seat', `${c.id}: V enters first-person seat view (cam=${seat.cam})`)
      check(seat.carplay?.visible && seat.carplay?.docked && seat.mapDocked, `${c.id}: seat view enables CarPlay and docks #minimap`)
      check(!seat.mmVisible && seat.mmOpacity === 0, `${c.id}: bottom-left #minimap is hidden while docked in seat view (opacity=${seat.mmOpacity}, vis=${seat.mmVisibility})`)
      check(seat.mapCanvasW > 100 && seat.mapCanvasH > 60 && seat.carplay?.mapBlitted && seat.carplay?.paints > 0, `${c.id}: live minimap canvas (${seat.mapCanvasW}x${seat.mapCanvasH}) blits onto CarPlay (blitted=${seat.carplay?.mapBlitted}, paints=${seat.carplay?.paints})`)

      // Cycle radio station (N) and confirm CarPlay repaints cleanly.
      const paintsBefore = seat.carplay?.paints ?? 0
      await tap('KeyN')
      await page.waitForTimeout(200)
      const afterTune = await inspect()
      check((afterTune.carplay?.paints ?? 0) > paintsBefore, `${c.id}: CarPlay repaints live on radio/animation updates (${paintsBefore} -> ${afterTune.carplay?.paints})`)

      // Slightly turn head ~18 deg right so the full center console CarPlay display is centered for inspection, then verify WebGPU pixels!
      if (out) {
        // Capture straight-ahead driver's seat view first (real driving framing).
        const straightBuf = await shotBuffer(page, { requireCanvas: true })
        writeFileSync(join(out, `${c.id}-seat-straight.png`), straightBuf)
      }
      const diff = await measureScreenDiff(out ? join(out, `${c.id}-seat-carplay.png`) : '')
      check(diff.changed >= 200 && diff.meanDiff >= 25 && diff.box !== null && diff.windshieldChanged <= 12, `${c.id}: CarPlay renders visibly inside the right-center dashboard bezel in WebGPU with clear windshield (changed=${diff.changed} px, meanDiff=${diff.meanDiff}, box=${JSON.stringify(diff.box)}, windshieldChanged=${diff.windshieldChanged}${diff.wsBox ? `, wsBox=${JSON.stringify(diff.wsBox)}` : ''})`)

      // 2c. Fullscreen map (M) from seat view undocks cleanly, then closing M re-docks in seat view.
      await tap('KeyM')
      await page.waitForTimeout(300)
      const fullMap = await inspect()
      check(fullMap.mapOpen && !fullMap.mapDocked && !fullMap.carplay?.visible, `${c.id}: pressing M opens fullscreen map cleanly (open=${fullMap.mapOpen}, docked=${fullMap.mapDocked})`)
      await tap('KeyM')
      await page.waitForTimeout(300)
      const backSeat = await inspect()
      check(!backSeat.mapOpen && backSeat.mapDocked && backSeat.carplay?.visible && !backSeat.mmVisible, `${c.id}: closing M restores CarPlay docking in seat view`)

      // 2d. Exit seat view back to chase cam (V): #minimap immediately restored in bottom-left corner!
      await tap('KeyV')
      await page.waitForTimeout(350)
      const restored = await inspect()
      check(!restored.inside && !restored.mapDocked && restored.mmVisible, `${c.id}: exiting seat view restores bottom-left #minimap immediately (docked=${restored.mapDocked}, mmVisible=${restored.mmVisible})`)
    }

    // 2e. Exit vehicle (F): CarPlay turns off cleanly.
    await tap('KeyF')
    await page.waitForTimeout(350)
    const onFoot = await inspect()
    check(!onFoot.carplay?.active && !onFoot.carplay?.visible && !onFoot.mapDocked, `exiting car hides CarPlay and keeps #minimap undocked`)
    check(pageErrors.length === 0, `zero page/WebGPU errors (${pageErrors.join('; ') || 'none'})`)

    await page.evaluate(() => { const e = globalThis.engine; for (const t of [...e.alive.things]) e.alive.vanish(t) })
    await page.close()
  }

  // ── 3. Default-off behind-the-wheel camera & CarPlay gating ──
  {
    const page = await city('fire=0&sound=1&radio=baydrive&music=0&people=0&scale=1&hour=11', { size: [1280, 720], dpr: 1 })
    const gErrors = []
    page.on('pageerror', (e) => gErrors.push(e.message || String(e)))
    await still(page)
    await page.waitForFunction(() => Boolean(globalThis.engine?.map?.ready), null, { timeout: 20_000 })
    const tap = async (code) => { await page.keyboard.down(code); await page.waitForTimeout(60); await page.keyboard.up(code); await page.waitForTimeout(220) }

    const testCar = keptCars[0] ?? (() => {
      const c = car([0, 0, 0])
      return {
        id: 'car',
        name: c.name,
        size: c.size,
        cells: [...c.cells],
        motor: c.motor,
        controls: 'drive',
        seats: c.seats,
        eye: c.eye,
        fine: c.fine.map((f) => ({ size: f.size, per: f.per, low: f.low, cells: [...f.cells] })),
      }
    })()

    const spawnAndMount = async () => {
      await page.evaluate(async (c) => {
        const e = globalThis.engine
        for (const t of [...e.alive.things]) e.alive.vanish(t)
        const x = 760, z = 4074, ground = Math.round(e.ground(x / 10, z / 10) * 10)
        await e.alive.spawn({
          ...c,
          cells: Int32Array.from(c.cells),
          low: [Math.round(x - c.size[0] / 2), ground + 4, Math.round(z - c.size[2] / 2)],
          fine: c.fine.map((f) => ({ ...f, cells: Uint16Array.from(f.cells) })),
        })
      }, testCar)
      await page.waitForFunction((wantParts) => {
        const e = globalThis.engine, t = e.alive.things.find((t) => t.alive)
        return t && e.alive.where(t) && e.bodies === 0 && e.alive.look(t).parts.length >= wantParts
      }, keptCars.length ? 2 : 1, { timeout: 30_000 })
      await page.evaluate(() => { const e = globalThis.engine; e.alive.mount(e.alive.things.find((t) => t.alive)) })
      await page.waitForTimeout(350)
    }

    await page.evaluate(() => { try { globalThis.engine.save.prefs.removeItem('vw.experimentalDriverCam.v1') } catch {} })
    await spawnAndMount()

    const defState = await page.evaluate(() => ({
      seatEnabled: globalThis.engine.alive.seatEnabled,
      inside: globalThis.engine.alive.inside,
      cam: globalThis.engine.alive.telemetry?.cam ?? null,
      carplay: globalThis.engine.carplay,
      docked: Boolean(globalThis.engine.map?.carPlayDocked),
    }))
    check(!defState.seatEnabled && !defState.inside && defState.carplay === null && !defState.docked,
      `default boot keeps behind-the-wheel camera off and CarPlay disabled (${JSON.stringify(defState)})`)

    await tap('KeyV')
    const afterVOff = await page.evaluate(() => ({ inside: globalThis.engine.alive.inside, cam: globalThis.engine.alive.telemetry?.cam ?? null }))
    const cycleCams = []
    for (let i = 0; i < DRIVE_CAM_MODES.length; i++) {
      await tap('KeyC')
      cycleCams.push(await page.evaluate(() => ({ inside: globalThis.engine.alive.inside, cam: globalThis.engine.alive.telemetry?.cam ?? null })))
    }
    check(!afterVOff.inside && afterVOff.cam !== 'seat' && cycleCams.every((s) => !s.inside && s.cam !== 'seat'),
      `V and C skip seat camera while behind-the-wheel toggle is off (${cycleCams.map((s) => s.cam).join(', ')})`)

    // Persist the Experimental behind-the-wheel camera preference and reload -> seat camera & CarPlay activate
    await page.evaluate(() => {
      globalThis.engine.save.prefs.setItem('vw.experimentalDriverCam.v1', 'true')
      globalThis.engine.save.flush()
    })
    await page.reload()
    await page.waitForFunction(() => Boolean(globalThis.engine), null, { timeout: 90_000 })
    await still(page)
    await page.waitForFunction(() => Boolean(globalThis.engine?.map?.ready && globalThis.engine?.carplay !== null), null, { timeout: 20_000 })
    await spawnAndMount()
    await tap('KeyV')
    await page.waitForTimeout(450)

    const enabledState = await page.evaluate(() => ({
      seatEnabled: globalThis.engine.alive.seatEnabled,
      inside: globalThis.engine.alive.inside,
      cam: globalThis.engine.alive.telemetry?.cam ?? null,
      carplay: globalThis.engine.carplay,
      docked: Boolean(globalThis.engine.map?.carPlayDocked),
    }))
    const cpOk = keptCars.length
      ? Boolean(enabledState.carplay?.active && enabledState.carplay?.visible && enabledState.carplay?.docked && enabledState.docked)
      : enabledState.carplay !== null
    check(enabledState.seatEnabled && enabledState.inside && enabledState.cam === 'seat' && cpOk,
      `saved experimental driver camera pref enables seat view and CarPlay (${JSON.stringify({ seatEnabled: enabledState.seatEnabled, inside: enabledState.inside, cam: enabledState.cam, carplayActive: enabledState.carplay?.active, carplayVisible: enabledState.carplay?.visible, docked: enabledState.docked })})`)

    // Portrait orientation never enters seat view even when behind-the-wheel camera is enabled
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(250)
    const portraitWhileEnabled = await page.evaluate(() => ({
      seatEnabled: globalThis.engine.alive.seatEnabled,
      inside: globalThis.engine.alive.inside,
      cam: globalThis.engine.alive.telemetry?.cam ?? null,
    }))
    await tap('KeyV')
    const portraitAfterV = await page.evaluate(() => ({ inside: globalThis.engine.alive.inside }))
    check(portraitWhileEnabled.seatEnabled && !portraitWhileEnabled.inside && portraitWhileEnabled.cam !== 'seat' && !portraitAfterV.inside,
      `portrait orientation exits seat view and blocks V even when toggle is on (${JSON.stringify({ ...portraitWhileEnabled, afterV: portraitAfterV.inside })})`)
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.waitForTimeout(200)
    await tap('KeyV')
    await page.waitForTimeout(300)
    check(await page.evaluate(() => globalThis.engine.alive.inside), 'restoring landscape re-enables V into seat view')

    // Disable behind-the-wheel camera live while seated -> exits seat and disables CarPlay immediately
    await page.evaluate(() => { globalThis.engine.alive.setSeat(false) })
    await page.waitForTimeout(300)

    const disabledAgain = await page.evaluate(() => ({
      seatEnabled: globalThis.engine.alive.seatEnabled,
      inside: globalThis.engine.alive.inside,
      cam: globalThis.engine.alive.telemetry?.cam ?? null,
      carplay: globalThis.engine.carplay,
      docked: Boolean(globalThis.engine.map?.carPlayDocked),
    }))
    check(!disabledAgain.seatEnabled && !disabledAgain.inside && disabledAgain.cam !== 'seat' &&
      !disabledAgain.carplay?.active && !disabledAgain.carplay?.visible && !disabledAgain.carplay?.docked && !disabledAgain.docked,
      `disabling behind-the-wheel camera exits seat view and disables CarPlay (${JSON.stringify({ seatEnabled: disabledAgain.seatEnabled, inside: disabledAgain.inside, cam: disabledAgain.cam, carplayActive: disabledAgain.carplay?.active, carplayVisible: disabledAgain.carplay?.visible, docked: disabledAgain.docked })})`)

    await tap('KeyV')
    check(!(await page.evaluate(() => globalThis.engine.alive.inside)), 'V stays blocked after disabling behind-the-wheel camera')
    check(gErrors.length === 0, `zero page/WebGPU errors in default-off toggle flow (${gErrors.join('; ') || 'none'})`)

    await page.evaluate(() => {
      const e = globalThis.engine
      try { e.save.prefs.removeItem('vw.experimentalDriverCam.v1'); e.save.flush() } catch {}
      for (const t of [...e.alive.things]) e.alive.vanish(t)
    })
    await page.close()
  }
} catch (e) {
  failures.push(`the check broke: ${e.stack ?? e}`)
}
await finish('carplay')
