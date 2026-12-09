// Regression checks for #414 effects (reset/leave clear, glowing car scrape/crash sparks,
// rate-limited & comfort-aware blast ink + C19 rewind preservation, decaying grass shockwave).
//
//   node engine/test/effects-reset-flash.mjs
//   RESET_FLASH_FRAMES=before|after node engine/test/effects-reset-flash.mjs
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { realmShot, serve, start, still } from './kit.mjs'

const tStart = performance.now()
const tag = process.env.RESET_FLASH_FRAMES ?? null
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'out', 'reset-flash')
if (tag) mkdirSync(outDir, { recursive: true })

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// WebGPU probe injected before page boot so we observe the real GPU buffers/uniforms
// and presented swapchain luminance on both old and new code without relying on new getters:
//   - adds COPY_SRC to `crumb instances` so we can read GPU particle life/flags back
//   - records `glow fx` uniform writes (ink at float 72, white at 73, blaze at 74, shock.power at 79)
//   - records `grass-u` uniform writes (shockR at float 26, shockStr at float 27)
//   - copies 8 horizontal strips (64 px wide each) from the presented swapchain texture during flash checks
const PROBE_INIT = () => {
  const probe = {
    crumbBuf: null,
    glowFxBuf: null,
    grassUBuf: null,
    swapTex: null,
    swapFormat: 'bgra8unorm',
    device: null,
    frame: 0,
    recordingFx: false,
    fxWrites: [],
    lastFx: { t: 0, frame: -1, ink: 0, white: 0, blaze: 0, shockPower: 0 },
    lastGrass: { t: 0, frame: -1, shockR: 0, shockStr: 0 },
    grassWrites: 0,
    samplingLum: false,
    lumBufs: [],
    lumLastFrame: -1,
  }
  globalThis.__efProbe = probe

  const bump = () => { probe.frame++; requestAnimationFrame(bump) }
  requestAnimationFrame(bump)

  if (typeof GPUCanvasContext !== 'undefined') {
    const isMainCanvas = (ctx) => {
      const main = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      return !!main && ctx.canvas === main
    }
    const origConfig = GPUCanvasContext.prototype.configure
    GPUCanvasContext.prototype.configure = function (cfg) {
      if (isMainCanvas(this)) {
        probe.swapFormat = cfg?.format ?? 'bgra8unorm'
        if (cfg?.device) probe.device = cfg.device
        return origConfig.call(this, { ...cfg, usage: (cfg.usage ?? GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC })
      }
      return origConfig.call(this, cfg)
    }
    const origGetTex = GPUCanvasContext.prototype.getCurrentTexture
    GPUCanvasContext.prototype.getCurrentTexture = function () {
      const tex = origGetTex.call(this)
      if (isMainCanvas(this)) probe.swapTex = tex
      return tex
    }
  }
  if (typeof GPUCommandEncoder !== 'undefined') {
    const origFinish = GPUCommandEncoder.prototype.finish
    GPUCommandEncoder.prototype.finish = function (desc) {
      if (!this.label && probe.samplingLum && probe.swapTex && probe.device && probe.frame !== probe.lumLastFrame && probe.lumBufs.length < 180) {
        const tex = probe.swapTex
        probe.swapTex = null
        const w = tex.width, h = tex.height
        if (w >= 64 && h >= 16) {
          probe.lumLastFrame = probe.frame
          const rows = 8, stripW = 64, bpr = 256
          const buf = probe.device.createBuffer({ size: bpr * rows, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
          const x0 = Math.max(0, (w - stripW) >> 1)
          for (let r = 0; r < rows; r++) {
            const y = Math.min(h - 1, Math.floor(((r + 0.5) * h) / rows))
            this.copyTextureToBuffer(
              { texture: tex, origin: { x: x0, y, z: 0 } },
              { buffer: buf, offset: r * bpr, bytesPerRow: bpr },
              { width: stripW, height: 1, depthOrArrayLayers: 1 },
            )
          }
          probe.lumBufs.push({ t: performance.now(), frame: probe.frame, buf, rows, stripW, bpr, bgra: probe.swapFormat.startsWith('bgra') })
        }
      }
      return origFinish.call(this, desc)
    }
  }
  if (typeof GPUDevice !== 'undefined') {
    const origCreate = GPUDevice.prototype.createBuffer
    GPUDevice.prototype.createBuffer = function (desc) {
      let d = desc
      if (d && d.label === 'crumb instances') {
        d = { ...d, usage: d.usage | GPUBufferUsage.COPY_SRC }
      }
      const buf = origCreate.call(this, d)
      if (d?.label === 'crumb instances') probe.crumbBuf = buf
      else if (d?.label === 'glow fx') probe.glowFxBuf = buf
      else if (d?.label === 'grass-u') probe.grassUBuf = buf
      return buf
    }
  }
  if (typeof GPUQueue !== 'undefined') {
    const origWrite = GPUQueue.prototype.writeBuffer
    GPUQueue.prototype.writeBuffer = function (buf, bufferOffset, data, dataOffset, size) {
      if (buf && (buf === probe.glowFxBuf || buf === probe.grassUBuf) && data) {
        const ab = ArrayBuffer.isView(data) ? data.buffer : data
        const byteOff = (ArrayBuffer.isView(data) ? data.byteOffset : 0) + (dataOffset ?? 0) * (ArrayBuffer.isView(data) ? data.BYTES_PER_ELEMENT : 1)
        const f32 = new Float32Array(ab, byteOff, Math.floor((ab.byteLength - byteOff) / 4))
        if (buf === probe.glowFxBuf && f32.length >= 80) {
          const rec = {
            t: performance.now(),
            frame: probe.frame,
            ink: f32[72],
            white: f32[73],
            blaze: f32[74],
            shockPower: f32[79],
          }
          probe.lastFx = rec
          if (probe.recordingFx) probe.fxWrites.push(rec)
        } else if (buf === probe.grassUBuf && f32.length >= 28) {
          probe.lastGrass = { t: performance.now(), frame: probe.frame, shockR: f32[26], shockStr: f32[27] }
          probe.grassWrites++
        }
      }
      return origWrite.call(this, buf, bufferOffset, data, dataOffset, size)
    }
  }
}

/** Reads GPU `crumb instances` buffer and counts live / emissive / streak particles. */
async function readGpuCrumbs(page) {
  return page.evaluate(async () => {
    const buf = globalThis.__efProbe?.crumbBuf
    const device = globalThis.engine?.gpu?.device
    if (!buf || !device) return { hasBuf: false, live: -1, emissive: -1, streak: -1 }
    await device.queue.onSubmittedWorkDone()
    const read = device.createBuffer({ size: buf.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const enc = device.createCommandEncoder()
    enc.copyBufferToBuffer(buf, 0, read, 0, buf.size)
    device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const copy = read.getMappedRange().slice(0)
    read.unmap()
    read.destroy()
    const f = new Float32Array(copy)
    const u = new Uint32Array(copy)
    let live = 0, emissive = 0, streak = 0
    for (let i = 0; i < f.length; i += 16) {
      if (f[i + 11] > 0 && f[i + 3] > 0) {
        live++
        const flags = u[i + 15]
        if (flags & 1) emissive++
        if (flags & 4) streak++
      }
    }
    return { hasBuf: true, live, emissive, streak }
  })
}

const { url, page: openPage, check, finish } = await start()

async function openProbedCity(baseUrl, query, { size = [1280, 720], dpr = 1 } = {}) {
  const p = await openPage({ size, dpr })
  await p.addInitScript(PROBE_INIT)
  await p.goto(`${baseUrl}/city?fly=0&${query}`)
  await p.waitForFunction(() => globalThis.engine?.spells, null, { timeout: 90_000 })
  await p.evaluate(() => globalThis.engine.spells)
  await still(p)
  return p
}

try {
  // Pure-Node unit check for glow.ts ink gate (cross-source cooldown + C19 blaze max)
  {
    const glowMod = await import('../page/glow.ts')
    if (typeof glowMod.createInkGate !== 'function' || typeof glowMod.blastCanInk !== 'function') {
      check(false, 'item 3 unit: glow.ts exports createInkGate & blastCanInk (missing on old code)')
    } else {
      const { blastCanInk, createInkGate, postFx } = glowMod
      const gate = createInkGate()
      const fx = postFx()
      fx.ink = 1
      gate.gateRewind(fx, 10.0, false)
      const rewindAllowed = fx.ink === 1
      const blastBlockedSoon = !gate.allow(10.2, false)
      const blastAllowedLater = gate.allow(10.55, false)
      fx.ink = -1
      fx.blaze = 0.85
      gate.applyBlast(fx, { at: [0, 0, -50], radius: 16, t: 0.2, ink: true }, false)
      const preservedInk = fx.ink === -1
      const preservedBlaze = Math.abs(fx.blaze - 0.85) < 1e-6
      const freshFx = postFx()
      gate.applyBlast(freshFx, { at: [0, 0, -50], radius: 16, t: 0.01, ink: true }, false)
      const noBlastFlash = freshFx.ink === 0 && freshFx.blaze === 0 && freshFx.shock.power > 0
      const v = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
      const canNear = blastCanInk([0, 20, -200], 16, v, 16 / 9)
      const skipBehind = !blastCanInk([0, 20, 200], 16, v, 16 / 9)
      const skipFar = !blastCanInk([0, 20, -1500], 16, v, 16 / 9)
      check(
        rewindAllowed && blastBlockedSoon && blastAllowedLater && preservedInk && preservedBlaze && noBlastFlash && canNear && skipBehind && skipFar,
        `item 3 unit: shared ink gate & no blast flash (rewind=${rewindAllowed}, soonBlocked=${blastBlockedSoon}, laterOk=${blastAllowedLater}, keepInk=${preservedInk}, keepBlaze=${preservedBlaze}, noBlastFlash=${noBlastFlash}, near=${canNear}, skipBehind=${skipBehind}, skipFar=${skipFar})`,
      )
    }
  }

  const scale = tag ? '1' : '0.5'
  const p = await openProbedCity(url, `scale=${scale}&people=0&cars=0&avbd=0&sound=0`)

  const waitFrames = (pg, n = 3) => pg.evaluate((count) => new Promise((resolve) => {
    let left = count
    const step = () => { if (--left <= 0) resolve(); else requestAnimationFrame(step) }
    requestAnimationFrame(step)
  }), n)

  // ════════════════════════════════════════════════════════════════════════
  // Item 1a: Reset clears puffs, billows, smoke grid, crumbs, grass, lastBlast
  // ════════════════════════════════════════════════════════════════════════
  {
    const before = await p.evaluate(async () => {
      const e = globalThis.engine
      const v = e.view()
      const ahead = [
        Math.round(v.eye[0] + v.forward[0] * 140),
        Math.round(v.eye[1] + v.forward[1] * 140),
        Math.round(v.eye[2] + v.forward[2] * 140),
      ]
      const gy = Math.round(e.ground(ahead[0] / 10, ahead[2] / 10) * 10)
      ahead[1] = gy + 12

      // Strike a large blast (radius 20 -> spawns 70-110s dust, billows, smokeGrid, grass shock/scorch, lastBlast)
      // plus long-lived debris crumbs (15 s).
      e.strike(ahead, 20, true)
      e.debris.burst(ahead, 4, 140, [0.7, 0.55, 0.45], 1.1, 15, 0.4)
      if (e.grass) {
        const ox = e.grass.stats.patchOriginTx * 5, oz = e.grass.stats.patchOriginTz * 5
        for (let z = oz; z < oz + 640; z += 10) {
          let found = false
          for (let x = ox; x < ox + 640; x += 10) {
            if ((e.top(x, z) & 15) === 3) {
              e.grass.scorch([x, gy, z], 30, 1)
              e.grass.flatten([x, gy, z], 30, 1)
              found = true
              break
            }
          }
          if (found) break
        }
      }
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
      return {
        ahead,
        smokeLive: e.smoke.live,
        billowBlasts: e.billows.stats.activeBlasts,
        gridActive: e.smoke.smokeGrid?.activeCount ?? 0,
        debrisLive: e.debris.live,
        scorched: e.grass?.stats?.scorchedTexels ?? 0,
        grassShockStr: globalThis.__efProbe.lastGrass.shockStr,
        fxShockPower: globalThis.__efProbe.lastFx.shockPower,
      }
    })
    const gpuCrumbsBefore = await readGpuCrumbs(p)

    // Fire one fresh blast right before reset() and record every `glow fx` write from reset start onward.
    await p.evaluate(async (ahead) => {
      const e = globalThis.engine
      e.strike(ahead, 20, false)
      const probe = globalThis.__efProbe
      probe.fxWrites = []
      probe.recordingFx = true
      probe.lastFx = { t: 0, frame: -1, ink: 0, white: 0, blaze: 0, shockPower: 0 }
      probe.lastGrass = { t: 0, frame: -1, shockR: 0, shockStr: 0 }
      await e.reset()
      probe.recordingFx = false
    }, before.ahead)
    await waitFrames(p, 3)

    if (tag) {
      const path = join(outDir, `after-reset-${tag}.png`)
      await realmShot(p, path)
      console.log(`  frame ${path}`)
    }

    const after = await p.evaluate(() => {
      const e = globalThis.engine
      const writes = globalThis.__efProbe.fxWrites
      return {
        smokeLive: e.smoke.live,
        billowBlasts: e.billows.stats.activeBlasts,
        gridActive: e.smoke.smokeGrid?.activeCount ?? 0,
        debrisLive: e.debris.live,
        scorched: e.grass?.stats?.scorchedTexels ?? 0,
        grassShockStr: e.grass?.stats?.shockStrength ?? globalThis.__efProbe.lastGrass.shockStr,
        grassUniformShockStr: globalThis.__efProbe.lastGrass.shockStr,
        maxFxShockDuringReset: writes.reduce((m, w) => Math.max(m, w.shockPower), 0),
        maxFxBlazeDuringReset: writes.reduce((m, w) => Math.max(m, w.blaze), 0),
        maxFxInkDuringReset: writes.reduce((m, w) => Math.max(m, Math.abs(w.ink)), 0),
      }
    })
    const gpuCrumbsAfter = await readGpuCrumbs(p)

    // Spawn 1 probe crumb after reset and step 2 frames to verify old GPU slots were wiped (not resurrected).
    await p.evaluate(async () => {
      const e = globalThis.engine
      const v = e.view()
      e.debris.burst([v.eye[0] + v.forward[0] * 40, v.eye[1], v.eye[2] + v.forward[2] * 40], 0.5, 1, [1, 1, 1], 0.5, 5, 0.1)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })
    const gpuCrumbsProbe = await readGpuCrumbs(p)

    check(
      before.smokeLive > 0 && before.billowBlasts > 0 && gpuCrumbsBefore.live > 50,
      `item 1a setup: blast populated effects (smoke=${before.smokeLive}, billows=${before.billowBlasts}, grid=${before.gridActive}, gpuCrumbs=${gpuCrumbsBefore.live}, scorched=${before.scorched}, shockStr=${before.grassShockStr.toFixed(2)}, fxShock=${before.fxShockPower.toFixed(2)})`,
    )
    check(
      after.smokeLive === 0 && after.billowBlasts === 0 && after.gridActive === 0,
      `item 1a reset clears smoke/billows/grid (smoke=${after.smokeLive}, billows=${after.billowBlasts}, grid=${after.gridActive})`,
    )
    check(
      after.debrisLive === 0 && gpuCrumbsAfter.live === 0 && gpuCrumbsProbe.live <= 1,
      `item 1a reset clears debris & wipes GPU crumb slots (debrisLive=${after.debrisLive}, gpuAfter=${gpuCrumbsAfter.live}, gpuAfter1Probe=${gpuCrumbsProbe.live})`,
    )
    check(
      after.grassShockStr === 0 && after.grassUniformShockStr === 0 && after.scorched === 0,
      `item 1a reset clears grass shock & scorch marks (shockStr=${after.grassShockStr.toFixed(2)}, uniformShock=${after.grassUniformShockStr.toFixed(2)}, scorched=${after.scorched})`,
    )
    check(
      after.maxFxShockDuringReset === 0 && after.maxFxBlazeDuringReset === 0 && after.maxFxInkDuringReset === 0,
      `item 1a reset clears lastBlast immediately (shockPower=${after.maxFxShockDuringReset.toFixed(3)}, blaze=${after.maxFxBlazeDuringReset.toFixed(3)}, ink=${after.maxFxInkDuringReset})`,
    )
  }

  // ════════════════════════════════════════════════════════════════════════
  // Item 2: Car scrape sparks are emissive HDR (glowing streaks at night)
  // ════════════════════════════════════════════════════════════════════════
  {
    await p.evaluate(async () => {
      const e = globalThis.engine
      e.hour = 23
      e.debris.clear?.()
      e.smoke.clear?.()
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))

      const cx0 = Math.round(e.pose.x * 10), cz0 = Math.round(e.pose.z * 10)
      let spot = null
      for (let rad = 0; rad <= 500 && !spot; rad += 8) {
        for (let dz = -rad; dz <= rad && !spot; dz += 8) {
          for (let dx = -rad; dx <= rad && !spot; dx += 8) {
            const x = cx0 + dx, z = cz0 + dz
            if ((e.top(x, z) & 15) !== 6) continue
            const gy = Math.round(e.ground(x / 10, z / 10) * 10)
            for (const nz of [-1, 1]) {
              let wallDist = -1
              for (let d = 14; d <= 48; d += 2) {
                if (
                  e.kind(x, gy + 12, z + nz * d) > 0 &&
                  e.kind(x + 20, gy + 12, z + nz * d) > 0 &&
                  e.kind(x - 20, gy + 12, z + nz * d) > 0
                ) {
                  wallDist = d
                  break
                }
              }
              if (wallDist < 16) continue
              const cz = z + nz * (wallDist - 12)
              let clear = true
              for (let ox = -24; ox <= 24 && clear; ox += 8) {
                for (let oz = -10; oz <= 10 && clear; oz += 5) {
                  if (e.kind(x + ox, gy + 8, cz + oz) > 0 || e.kind(x + ox, gy + 16, cz + oz) > 0) clear = false
                }
              }
              if (!clear) continue
              spot = { x, gy, cz, nz, wallZ: z + nz * wallDist }
              break
            }
          }
        }
      }
      if (!spot) {
        const gy = Math.round(e.ground(cx0 / 10, cz0 / 10) * 10)
        spot = { x: cx0, gy, cz: cz0, nz: -1, wallZ: cz0 - 14 }
      }

      const carObj = await e.alive.spawn(e.car([Math.round(spot.x - 21), spot.gy + 4, Math.round(spot.cz - 9)]))
      for (let i = 0; i < 16; i++) await new Promise((r) => requestAnimationFrame(r))
      const w = e.alive.where(carObj)
      const at = w ? w.at : [spot.x, spot.gy + 10, spot.cz]

      const outZ = -spot.nz
      const camX = (at[0] - 46) / 10
      const camY = (at[1] + 9) / 10
      const camZ = (at[2] + outZ * 32) / 10
      const contact = [at[0] + 6, at[1] + 1, at[2] + spot.nz * 9]
      const targetX = (at[0] + 4) / 10
      const targetY = (at[1] + 1) / 10
      const targetZ = (at[2] + spot.nz * 5) / 10
      const lookDx = targetX - camX
      const lookDy = targetY - camY
      const lookDz = targetZ - camZ
      e.pose.x = camX
      e.pose.y = camY
      e.pose.z = camZ
      e.pose.yaw = Math.atan2(lookDx, -lookDz)
      e.pose.pitch = Math.atan2(lookDy, Math.hypot(lookDx, lookDz))
      e.taa.reset()
      for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r))

      globalThis.__scrapeCar = carObj
      globalThis.__scrapeContact = contact
      globalThis.__scrapeNormal = [0, 0, outZ]
      e.alive.hit(carObj, contact, [0, 0, outZ], 95)
      // Step 1 frame so crumbs uploads pending spawns to the GPU buffer, then freeze world clock so short-lived sparks don't expire during readback.
      await new Promise((r) => requestAnimationFrame(r))
      e.tempo.rate = 0
      await new Promise((r) => requestAnimationFrame(r))
    })

    const gpuSparks = await readGpuCrumbs(p)
    await p.evaluate(() => { globalThis.engine.tempo.rate = 1 })
    check(
      gpuSparks.live > 0 && gpuSparks.emissive > 0,
      `item 2 car scrape/crash emits emissive GPU sparks (live=${gpuSparks.live}, emissive=${gpuSparks.emissive}, streak=${gpuSparks.streak})`,
    )

    if (tag) {
      // Trigger 3 consecutive scrape hits along the flank, then let the brief smoke.glint (0.22 s) fade while sparks still fly.
      await p.evaluate(async () => {
        const e = globalThis.engine
        const carObj = globalThis.__scrapeCar
        const c = globalThis.__scrapeContact
        const n = globalThis.__scrapeNormal
        e.debris.clear?.()
        e.smoke.clear?.()
        for (let k = 0; k < 3; k++) {
          e.alive.hit(carObj, [c[0] - k * 4, c[1], c[2]], n, 110)
          await new Promise((r) => requestAnimationFrame(r))
        }
        // Wait ~0.23 s of world time so smoke.glint (0.22 s) clears and the sparks stand out cleanly against the dark wall.
        const c0 = e.billows.clock
        const dl = performance.now() + 2000
        while (performance.now() < dl && e.billows.clock < c0 + 0.23) {
          await new Promise((r) => requestAnimationFrame(r))
        }
        e.tempo.rate = 0
        await new Promise((r) => requestAnimationFrame(r))
      })
      const path = join(outDir, `scrape-${tag}.png`)
      await realmShot(p, path)
      await p.evaluate(() => { globalThis.engine.tempo.rate = 1 })
      console.log(`  frame ${path}`)
    }

    await p.evaluate(async () => {
      const e = globalThis.engine
      if (globalThis.__scrapeCar) e.alive.vanish(globalThis.__scrapeCar)
      e.hour = 11
      await e.reset()
    })
    await waitFrames(p, 3)
  }

  // ════════════════════════════════════════════════════════════════════════
  // Item 3: Blast ink rate-limited (<= 1 per 0.5 s), off-screen/far skipped,
  //         reduced-motion falls back to blaze, C19 preserves rewind ink
  // ════════════════════════════════════════════════════════════════════════
  {
    await p.evaluate(async () => {
      const e = globalThis.engine
      e.scale = 0.35
      e.gi.enabled = false
      e.restir.enabled = false
      const v = e.view()
      e.strike([Math.round(v.eye[0] + v.forward[0] * 120), Math.round(v.eye[1]), Math.round(v.eye[2] + v.forward[2] * 120)], 12, false)
      await new Promise((r) => setTimeout(r, 850))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    })

    // Helper inside page: read captured swapchain luminance buffers into WCAG relative luminance array.
    const readSwapLums = () => p.evaluate(async () => {
      const probe = globalThis.__efProbe
      const device = probe.device
      const bufs = probe.lumBufs.splice(0)
      if (!device || !bufs.length) return []
      await device.queue.onSubmittedWorkDone()
      const lin = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
      const out = []
      for (const item of bufs) {
        await item.buf.mapAsync(GPUMapMode.READ)
        const bytes = new Uint8Array(item.buf.getMappedRange())
        let sum = 0, count = 0
        for (let r = 0; r < item.rows; r++) {
          const base = r * item.bpr
          for (let x = 0; x < item.stripW; x++) {
            const o = base + x * 4
            const cr = (item.bgra ? bytes[o + 2] : bytes[o]) / 255
            const cg = bytes[o + 1] / 255
            const cb = (item.bgra ? bytes[o] : bytes[o + 2]) / 255
            sum += 0.2126 * lin(cr) + 0.7152 * lin(cg) + 0.0722 * lin(cb)
            count++
          }
        }
        item.buf.unmap()
        item.buf.destroy()
        out.push({ t: item.t, frame: item.frame, lum: sum / Math.max(1, count) })
      }
      return out
    })

    // 3a. Fire 6 blasts in 1 second right in front of the camera; count ink events, ink frames, and canvas luminance flips.
    const barrageRaw = await p.evaluate(async () => {
      const e = globalThis.engine
      const probe = globalThis.__efProbe
      probe.fxWrites = []
      for (const item of probe.lumBufs.splice(0)) item.buf.destroy()
      probe.lumLastFrame = -1
      probe.recordingFx = true
      probe.samplingLum = true

      const v = e.view()
      const at = [Math.round(v.eye[0] + v.forward[0] * 120), Math.round(v.eye[1]), Math.round(v.eye[2] + v.forward[2] * 120)]

      const t0 = performance.now()
      for (let i = 0; i < 6; i++) {
        e.strike([at[0] + (i - 2.5) * 8, at[1], at[2]], 14, false)
        if (i < 5) {
          const waitMs = Math.max(0, (i + 1) * 165 - (performance.now() - t0))
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs))
        }
      }
      const rem = Math.max(90, 1000 - (performance.now() - t0))
      await new Promise((r) => setTimeout(r, rem))
      probe.recordingFx = false
      probe.samplingLum = false

      const byFrame = new Map()
      for (const w of probe.fxWrites) byFrame.set(w.frame, w)
      const seq = [...byFrame.entries()].sort((a, b) => a[0] - b[0]).map(([, w]) => w)
      let inkFrames = 0, prevInk = 0, lastFrameNum = -10
      const eventTimes = []
      for (const w of seq) {
        if (w.frame > lastFrameNum + 1) prevInk = 0
        if (w.ink !== 0) {
          inkFrames++
          if (prevInk === 0 || (prevInk < 0 && w.ink > 0)) eventTimes.push(w.t)
        }
        prevInk = w.ink
        lastFrameNum = w.frame
      }
      let maxEventsIn1s = 0, minGapMs = Infinity
      for (let i = 0; i < eventTimes.length; i++) {
        let n = 0
        for (let j = i; j < eventTimes.length && eventTimes[j] - eventTimes[i] < 1000; j++) n++
        if (n > maxEventsIn1s) maxEventsIn1s = n
        if (i > 0) minGapMs = Math.min(minGapMs, eventTimes[i] - eventTimes[i - 1])
      }
      const maxBlaze = probe.fxWrites.reduce((m, w) => Math.max(m, w.blaze), 0)
      const maxShockPower = probe.fxWrites.reduce((m, w) => Math.max(m, w.shockPower), 0)
      return { elapsedMs: Math.round(performance.now() - t0), inkEvents: eventTimes.length, maxEventsIn1s, minGapMs, inkFrames, maxBlaze, maxShockPower }
    })
    const barrageLums = await readSwapLums()
    let maxLumFlip = 0, lastDir = 0
    const flashTimes = []
    for (let i = 1; i < barrageLums.length; i++) {
      const delta = barrageLums[i].lum - barrageLums[i - 1].lum
      const absD = Math.abs(delta)
      if (absD > maxLumFlip) maxLumFlip = absD
      if (absD >= 0.10 && Math.min(barrageLums[i].lum, barrageLums[i - 1].lum) < 0.80) {
        const dir = delta > 0 ? 1 : -1
        if (lastDir !== 0 && dir !== lastDir) { flashTimes.push(barrageLums[i].t); lastDir = 0 }
        else lastDir = dir
      }
    }
    let maxFlashesIn1s = 0
    for (let i = 0; i < flashTimes.length; i++) {
      let n = 0
      for (let j = i; j < flashTimes.length && flashTimes[j] - flashTimes[i] < 1000; j++) n++
      if (n > maxFlashesIn1s) maxFlashesIn1s = n
    }
    check(
      barrageRaw.inkFrames === 0 && barrageRaw.maxBlaze === 0 && barrageRaw.maxShockPower > 0 && maxFlashesIn1s === 0 && barrageLums.length >= 6,
      `item 3a 6 blasts in 1 s have no full-screen flash while shockwave still runs (inkFrames=${barrageRaw.inkFrames}, maxBlaze=${barrageRaw.maxBlaze.toFixed(3)}, maxShock=${barrageRaw.maxShockPower.toFixed(3)}, maxLumFlip=${maxLumFlip.toFixed(3)}, wcagFlashesIn1s=${maxFlashesIn1s} over ${barrageRaw.elapsedMs}ms/${barrageLums.length}f)`,
    )

    // 3b. Off-screen (behind camera) and far (> 120 m) blasts skip ink.
    await wait(650)
    const offAndFar = await p.evaluate(async () => {
      const e = globalThis.engine
      const probe = globalThis.__efProbe
      const v = e.view()
      probe.fxWrites = []
      probe.recordingFx = true
      e.strike([Math.round(v.eye[0] - v.forward[0] * 120), Math.round(v.eye[1]), Math.round(v.eye[2] - v.forward[2] * 120)], 16, false)
      await new Promise((r) => setTimeout(r, 150))
      const behindInkFrames = probe.fxWrites.filter((w) => w.ink !== 0).length
      probe.recordingFx = false

      await new Promise((r) => setTimeout(r, 600))
      probe.fxWrites = []
      probe.recordingFx = true
      e.strike([Math.round(v.eye[0] + v.forward[0] * 1800), Math.round(v.eye[1]), Math.round(v.eye[2] + v.forward[2] * 1800)], 16, false)
      await new Promise((r) => setTimeout(r, 150))
      const farInkFrames = probe.fxWrites.filter((w) => w.ink !== 0).length
      probe.recordingFx = false
      return { behindInkFrames, farInkFrames }
    })
    check(
      offAndFar.behindInkFrames === 0 && offAndFar.farInkFrames === 0,
      `item 3b off-screen & far blasts skip ink (behindInkFrames=${offAndFar.behindInkFrames}, farInkFrames=${offAndFar.farInkFrames})`,
    )

    // 3c. prefers-reduced-motion: reduce skips ink and falls back to blaze.
    await p.emulateMedia({ reducedMotion: 'reduce' })
    await wait(650)
    const reducedRaw = await p.evaluate(async () => {
      const e = globalThis.engine
      const probe = globalThis.__efProbe
      probe.fxWrites = []
      for (const item of probe.lumBufs.splice(0)) item.buf.destroy()
      probe.lumLastFrame = -1
      probe.recordingFx = true
      probe.samplingLum = true
      const v = e.view()
      e.strike([Math.round(v.eye[0] + v.forward[0] * 120), Math.round(v.eye[1]), Math.round(v.eye[2] + v.forward[2] * 120)], 16, false)
      await new Promise((r) => setTimeout(r, 250))
      probe.recordingFx = false
      probe.samplingLum = false

      const inkFrames = probe.fxWrites.filter((w) => w.ink !== 0).length
      const maxBlaze = probe.fxWrites.reduce((m, w) => Math.max(m, w.blaze), 0)
      return { inkFrames, maxBlaze, matched: matchMedia('(prefers-reduced-motion: reduce)').matches }
    })
    const reducedLums = await readSwapLums()
    let reducedMaxFlip = 0
    for (let i = 1; i < reducedLums.length; i++) {
      reducedMaxFlip = Math.max(reducedMaxFlip, Math.abs(reducedLums[i].lum - reducedLums[i - 1].lum))
    }
    await p.emulateMedia({ reducedMotion: 'no-preference' })
    check(
      reducedRaw.matched && reducedRaw.inkFrames === 0 && reducedRaw.maxBlaze === 0 && reducedMaxFlip < 0.25,
      `item 3c prefers-reduced-motion has no full-screen ink or blaze flash (matched=${reducedRaw.matched}, inkFrames=${reducedRaw.inkFrames}, maxBlaze=${reducedRaw.maxBlaze.toFixed(2)}, maxLumFlip=${reducedMaxFlip.toFixed(3)})`,
    )

    // 3d (C19). Active lastBlast (past its own ink beat) does not overwrite rewind's ink.
    await wait(750)
    await p.evaluate(async () => {
      const e = globalThis.engine
      const v = e.view()
      e.strike([Math.round(v.eye[0] - v.forward[0] * 120), Math.round(v.eye[1]), Math.round(v.eye[2] - v.forward[2] * 120)], 16, false)
      await new Promise((r) => setTimeout(r, 120))
      globalThis.__efProbe.fxWrites = []
      globalThis.__efProbe.recordingFx = true
    })
    await p.keyboard.down('KeyT')
    await wait(120)
    await p.keyboard.up('KeyT')
    await wait(160)
    const c19 = await p.evaluate(() => {
      globalThis.__efProbe.recordingFx = false
      const writes = globalThis.__efProbe.fxWrites
      return {
        rewindState: globalThis.engine.rewind?.state,
        rewindInkFrames: writes.filter((w) => w.ink !== 0).length,
        writes: writes.length,
      }
    })
    await p.keyboard.down('KeyT')
    await wait(120)
    await p.keyboard.up('KeyT')
    await p.waitForFunction(() => globalThis.engine.rewind?.state === 'live', null, { timeout: 3000 }).catch(() => {})
    check(
      c19.rewindInkFrames > 0,
      `item 3d (C19) active lastBlast does not overwrite rewind ink (rewindState=${c19.rewindState}, rewindInkFrames=${c19.rewindInkFrames}, fxWrites=${c19.writes})`,
    )
  }

  // ════════════════════════════════════════════════════════════════════════
  // Item 4: Grass shockwave expands (~300 cells/s) and decays (~1 s) on world clock
  // ════════════════════════════════════════════════════════════════════════
  {
    const grassRes = await p.evaluate(async () => {
      const e = globalThis.engine
      if (!e.grass) return { hasGrass: false }
      if (e.grass.stats.grassTexels === 0) {
        const cx = Math.round(e.pose.x * 10), cz = Math.round(e.pose.z * 10)
        outer: for (let r = 0; r <= 2000; r += 40) {
          for (let dz = -r; dz <= r; dz += 40) {
            for (let dx = -r; dx <= r; dx += 40) {
              if ((e.top(cx + dx, cz + dz) & 15) === 3) {
                e.pose.x = (cx + dx) / 10
                e.pose.z = (cz + dz) / 10
                e.pose.y = e.ground(e.pose.x, e.pose.z) + 4
                break outer
              }
            }
          }
        }
        for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r))
      }
      const texels = e.grass.stats.grassTexels
      const at = [e.pose.x * 10, e.pose.y * 10, e.pose.z * 10]

      // 1. Frozen world (tempo.rate = 0): shock must hold constant.
      e.tempo.rate = 0
      e.grass.setShock(at, 48, 1.5)
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r))
      const frozen0 = { ...globalThis.__efProbe.lastGrass }
      await new Promise((r) => setTimeout(r, 350))
      for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r))
      const frozen1 = { ...globalThis.__efProbe.lastGrass }

      // 2. Live world (tempo.rate = 1): shock expands at ~300 cells/s and decays over ~1 s.
      e.tempo.rate = 1
      const c0 = e.billows.clock
      const midDeadline = performance.now() + 5000
      while (performance.now() < midDeadline && e.billows.clock < c0 + 0.35) {
        await new Promise((r) => requestAnimationFrame(r))
      }
      const mid = { ...globalThis.__efProbe.lastGrass, dtWorld: e.billows.clock - c0 }

      const endDeadline = performance.now() + 10_000
      while (performance.now() < endDeadline && e.billows.clock < c0 + 2.0) {
        await new Promise((r) => requestAnimationFrame(r))
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const end = { ...globalThis.__efProbe.lastGrass, dtWorld: e.billows.clock - c0 }

      return { hasGrass: true, texels, frozen0, frozen1, mid, end }
    })
    check(
      grassRes.hasGrass && grassRes.texels > 0 && Math.abs(grassRes.frozen1.shockStr - 1.5) < 0.01 && Math.abs(grassRes.frozen1.shockR - 48) < 1,
      `item 4a frozen world holds grass shock (texels=${grassRes.texels}, R=${grassRes.frozen0.shockR.toFixed(1)}->${grassRes.frozen1.shockR.toFixed(1)}, str=${grassRes.frozen0.shockStr.toFixed(2)}->${grassRes.frozen1.shockStr.toFixed(2)})`,
    )
    check(
      grassRes.hasGrass && grassRes.mid.shockR > 48 + 50 && grassRes.mid.shockStr < 1.2,
      `item 4b live world expands & decays grass shock (at +${grassRes.mid.dtWorld.toFixed(2)}s: R=${grassRes.mid.shockR.toFixed(1)}, str=${grassRes.mid.shockStr.toFixed(3)})`,
    )
    check(
      grassRes.hasGrass && grassRes.end.shockStr < 0.05,
      `item 4c grass shock decays to ~0 by 2 s (at +${grassRes.end.dtWorld.toFixed(2)}s: R=${grassRes.end.shockR.toFixed(1)}, str=${grassRes.end.shockStr.toFixed(4)})`,
    )
  }

  await p.close()

  // ════════════════════════════════════════════════════════════════════════
  // Item 1b: Realm switch (`leave`) clears effects too
  // ════════════════════════════════════════════════════════════════════════
  const realmDir = join(tmpdir(), `engine-reset-flash-${process.pid}`)
  rmSync(realmDir, { recursive: true, force: true })
  mkdirSync(realmDir, { recursive: true })
  const realmSrv = await serve('/dev/null', ['--world', join(realmDir, 'home.log'), '--realms', join(realmDir, 'realms')])
  try {
    const post = async (path, body) => {
      for (;;) {
        const r = await fetch(realmSrv.url + path, { method: 'POST', body: JSON.stringify(body) })
        if (r.status === 429) { await wait(300); continue }
        return r
      }
    }
    const created = await post('/realms', { by: 'check', id: 'yard', name: 'Quiet yard', arrive: { at: [700, 4060] } })
    check(created.status < 300, `item 1b setup: created second realm (status=${created.status})`)

    const rp = await openProbedCity(realmSrv.url, 'shared=1&scale=0.35&gi=0&restir=0&people=0&cars=0&avbd=0&sound=0')
    await rp.waitForFunction(() => globalThis.engine?.realms, null, { timeout: 60_000 })
    const startPose = await rp.evaluate(() => ({ ...globalThis.engine.pose }))

    const rBefore = await rp.evaluate(async () => {
      const e = globalThis.engine
      const v = e.view()
      const at = [Math.round(v.eye[0] + v.forward[0] * 120), Math.round(v.eye[1]), Math.round(v.eye[2] + v.forward[2] * 120)]
      e.strike(at, 18, true)
      e.debris.burst(at, 3, 100, [0.7, 0.5, 0.4], 1.0, 15, 0.4)
      const dl = performance.now() + 5000
      while (performance.now() < dl && (e.smoke.live === 0 || e.billows.stats.activeBlasts === 0)) {
        await new Promise((r) => requestAnimationFrame(r))
      }
      return {
        smokeLive: e.smoke.live,
        billowBlasts: e.billows.stats.activeBlasts,
        debrisLive: e.debris.live,
      }
    })
    await rp.evaluate(async (pose) => {
      await globalThis.engine.realms.step('yard', pose)
      globalThis.__efProbe.lastFx = { t: 0, frame: -1, ink: 0, white: 0, blaze: 0, shockPower: 0 }
      globalThis.__efProbe.lastGrass = { t: 0, frame: -1, shockR: 0, shockStr: 0 }
    }, startPose)
    await waitFrames(rp, 4)

    const rAfter = await rp.evaluate(() => {
      const e = globalThis.engine
      return {
        here: e.realms.here,
        smokeLive: e.smoke.live,
        billowBlasts: e.billows.stats.activeBlasts,
        gridActive: e.smoke.smokeGrid?.activeCount ?? 0,
        debrisLive: e.debris.live,
        grassShockStr: e.grass?.stats?.shockStrength ?? globalThis.__efProbe.lastGrass.shockStr,
        fxShockPower: globalThis.__efProbe.lastFx.shockPower,
        fxBlaze: globalThis.__efProbe.lastFx.blaze,
      }
    })
    const rGpuAfter = await readGpuCrumbs(rp)
    await rp.close()
    check(
      rBefore.smokeLive > 0 && rBefore.billowBlasts > 0 && rBefore.debrisLive > 0 &&
      rAfter.here === 'yard' && rAfter.smokeLive === 0 && rAfter.billowBlasts === 0 && rAfter.gridActive === 0 &&
      rAfter.debrisLive === 0 && rGpuAfter.live === 0 && rAfter.grassShockStr === 0 && rAfter.fxShockPower === 0 && rAfter.fxBlaze === 0,
      `item 1b realm leave clears all effects (before smoke=${rBefore.smokeLive}/billows=${rBefore.billowBlasts}/debris=${rBefore.debrisLive}; after here=${rAfter.here}, smoke=${rAfter.smokeLive}, billows=${rAfter.billowBlasts}, grid=${rAfter.gridActive}, debris=${rAfter.debrisLive}, gpuCrumbs=${rGpuAfter.live}, grassShock=${rAfter.grassShockStr.toFixed(2)}, fxShock=${rAfter.fxShockPower.toFixed(2)})`,
    )
  } finally {
    realmSrv.stop()
    rmSync(realmDir, { recursive: true, force: true })
  }

  console.log(`  elapsed: ${((performance.now() - tStart) / 1000).toFixed(1)} s`)
} catch (e) {
  check(false, `effects-reset-flash threw: ${e.stack ?? e}`)
}
await finish('effects-reset-flash')
