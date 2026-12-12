// Exercise the production shader against controlled HDR light. Read back the
// target texture itself so a CSS fallback cannot make a broken pass look lit.
import { start } from '../engine/test/kit.mjs'

const { page, url, check, finish } = await start()
const p = await page()
try {
  await p.route(url + '/optics', route => route.fulfill({ contentType: 'text/html', body: '<title>Hardware optics</title>' }))
  await p.goto(url + '/optics')
  const result = await p.evaluate(async () => {
    const { createHwUiRenderer } = await import('/page/hw-ui/gpu.ts')
    const { HW_FLAG } = await import('/page/hw-ui/primitives.ts')
    const { HARDWARE_PRESETS } = await import('/kit/src/core/hardware-theme.js')
    const adapter = await navigator.gpu.requestAdapter()
    const device = await adapter.requestDevice()
    const size = [256, 128]
    const renderer = await createHwUiRenderer(device, { format: 'rgba8unorm' })
    const hdr = device.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const out = device.createTexture({ size, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const read = device.createBuffer({ size: 256 * 128 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const scene = { color: hdr.createView(), size }
    const view = out.createView()
    const plate = { kind: 'panel', x: 48, y: 12, w: 160, h: 104, radius: 6 }
    const groove = { kind: 'grooveLed', x: 102, y: 46, w: 5, h: 36, radius: 2 }
    const build = HARDWARE_PRESETS['atomic-jade'].build
    async function draw(side, led, power = true, parts = [plate, { ...groove, led }], preset = build) {
      // Half floats. A strip outside the case reflects off the nearest rim.
      const light = new Uint16Array(256 * 128 * 4)
      for (let i = 0; i < light.length; i += 4) {
        const x = (i / 4) % 256
        const lit = side === 'left' ? x < 48 : x >= 208
        light[i] = light[i + 1] = light[i + 2] = lit ? 0x4400 : 0x2800 // 4 and 1/32
        light[i + 3] = 0x3c00
      }
      device.queue.writeTexture({ texture: hdr }, light, { bytesPerRow: 2048 }, size)
      renderer.setTheme({ ...preset, lightingMode: power ? 'steady' : 'off' })
      renderer.setPrimitives(parts)
      const cmd = device.createCommandEncoder()
      renderer.encode(cmd, scene, view, size, { time: 0, exposure: 1, scale: 1, clear: true })
      cmd.copyTextureToBuffer({ texture: out }, { buffer: read, bytesPerRow: 1024 }, size)
      device.queue.submit([cmd.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(read.getMappedRange()).slice()
      read.unmap()
      const sum = (x, w, y0 = 50, height = 28) => {
        let total = 0
        for (let y = y0; y < y0 + height; y++) for (let u = x; u < x + w; u++) {
          const i = (y * 256 + u) * 4
          total += data[i] + data[i + 1] + data[i + 2]
        }
        return total
      }
      const slots = Array.from({ length: 8 }, (_, i) => {
        const angle = i * Math.PI / 4
        return sum(Math.round(127 + 55.96 * Math.sin(angle)), 2, Math.round(63 - 55.96 * Math.cos(angle)), 2)
      })
      return {
        lip: sum(116, 24, 12, 1), shoulder: sum(116, 24, 13, 1),
        upper: sum(116, 24, 28, 5), lower: sum(116, 24, 96, 5),
        left: sum(48, 4), right: sum(204, 4), lens: sum(103, 3), wall: sum(108, 2), far: sum(128, 4),
        belowWing: sum(50, 8, 90, 8), lowerPanel: sum(120, 8, 90, 8),
        contact: data[(116 * 256 + 128) * 4 + 3], shadow: data[(125 * 256 + 128) * 4 + 3],
        rollerEdge: sum(125, 6, 14, 8), rollerMiddle: sum(125, 6, 60, 8),
        carriageEdge: sum(38, 1, 63, 2), carriage: sum(51, 8, 59, 10),
        fill: sum(53, 2, 63, 2), gap: sum(61, 2, 63, 2),
        lever: sum(65, 2, 63, 6), bezel: sum(54, 1, 62, 4),
        joint: sum(127, 2, 18, 9), flange: sum(134, 2, 18, 9),
        slots, hub: sum(124, 8, 60, 8), guided: sum(65, 4), south: sum(124, 8, 90, 2), corner: data[3],
        foot: sum(116, 24, 83, 2), face: sum(154, 24, 55, 18), outside: sum(53, 2, 50, 25),
      }
    }
    try {
      const wheel = { kind: 'panel', flags: HW_FLAG.wheel, x: 68, y: 4, w: 120, h: 120 }
      const purple = HARDWARE_PRESETS['atomic-purple'].build
      const rest = await draw('left', 0, true, [wheel], purple)
      const sweeps = []
      for (let i = 1; i <= 8; i++) sweeps.push(await draw('left', 0, true, [{ ...wheel, value: i / 8 }], purple))
      const key = { kind: 'keycap', x: 56, y: 36, w: 144, h: 56, radius: 7,
        flags: HW_FLAG.emitter | HW_FLAG.upright, value: 0.08, emitterY: 0.5 }
      const left = await draw('left', 0)
      const right = await draw('right', 0)
      const on = await draw('left', 1)
      const off = await draw('left', 1, false)
      const fader = { kind: 'fader', x: 48, y: 58, w: 168, h: 12, led: 1 }
      const lever = { kind: 'metalToggle', x: 51, y: 47, w: 34, h: 34, value: 0 }
      const metals = []
      for (const name of ['obsidian-walnut', 'glossy-white-ceramic', 'carbon-low-pro']) {
        const preset = HARDWARE_PRESETS[name].build
        metals.push([await draw('left', 0, true, [plate], preset), await draw('right', 0, true, [plate], preset)])
      }
      const pedal = { kind: 'touchGlass', x: 98, y: 12, w: 60, h: 104, chamfer: 14, color: [0.028, 0.78, 0.19] }
      const graphite = HARDWARE_PRESETS['obsidian-walnut'].build
      const tab = { ...key, flags: key.flags | HW_FLAG.low }
      return { left, right, on, off, rest, sweeps, metals,
        tab: await draw('left', 0, false, [tab], graphite),
        selected: await draw('left', 0, false, [{ ...tab, flags: tab.flags | HW_FLAG.active }], graphite),
        tall: await draw('left', 0, false, [key], graphite),
        pedal: await draw('left', 0, true, [pedal]),
        pressed: await draw('left', 0, true, [{ ...pedal, press: 1 }]),
        deck: await draw('left', 0, true, [{ ...plate, flags: HW_FLAG.wings | HW_FLAG.flush }]),
        roller: await draw('left', 0, false, [{ kind: 'roller', x: 112, y: 12, w: 32, h: 104 }]),
        low: await draw('left', 1, true, [{ ...fader, value: 0 }]),
        high: await draw('left', 1, true, [{ ...fader, value: 1 }]),
        leverNear: await draw('left', 0, true, [lever]),
        leverFar: await draw('right', 0, true, [lever]),
        leverOn: await draw('right', 0, true, [{ ...lever, value: 1 }]),
        housing: await draw('left', 0, false, [{ ...plate, flags: HW_FLAG.rails, x: -192, w: 640, h: 350 }]),
        darkKey: await draw('left', 0, true, [plate, key]),
        litKey: await draw('left', 0, true, [plate, { ...key, led: 1 }]),
        latchedKey: await draw('left', 0, false, [plate, { ...key, flags: key.flags | HW_FLAG.active }]),
        unlatchedKey: await draw('left', 0, false, [plate, key]),
        accent: await draw('left', 0, true, [{ ...key, flags: HW_FLAG.primary }]),
        accentOff: await draw('left', 0, false, [{ ...key, flags: HW_FLAG.primary }]),
      }
    } finally { renderer.destroy(); hdr.destroy(); out.destroy(); read.destroy(); device.destroy() }
  })
  const { left, right, on, off, rest, sweeps, litKey, darkKey } = result
  check(result.pedal.lip > 1.5 * result.pedal.shoulder && result.pedal.lower > result.pedal.upper
    && result.pressed.upper > result.pedal.lower, 'the pedal has a fine polished lip, light at the heel and a brighter face under pressure')
  check(result.roller.rollerMiddle > result.roller.rollerEdge * 2, 'the metal barrel sits inside dark recesses at its ends')
  check(result.deck.left > 0 && result.deck.lowerPanel > 0 && !result.deck.belowWing,
    'the tuner has side wings around the switches and a narrow central readout')
  // A shadow contributes alpha outside the slot. Only metal returns light there.
  check(!result.low.carriageEdge && result.low.carriage > 0 && result.high.fill > 2 * result.high.gap,
    'the fader stops inside the track and leaves dark breaks in its illuminated strip')
  check(result.metals.every(([near, far]) => near.left > far.left && far.right > near.right),
    'opaque graphite, ceramic and carbon bezels pick up the nearest scene light')
  check(result.leverNear.lever > result.leverFar.lever && result.leverNear.bezel === result.leverFar.bezel &&
    result.leverOn.bezel > result.leverNear.bezel, 'moving light reflects in the metal lever while the dark bezel stays off until switched on')
  check(result.housing.flange > result.housing.joint,
    'the return from the clear top flange breaks at its moulded joint even with the LEDs off')
  check(left.contact >= left.shadow && left.shadow > 0, 'the shadow starts at the case and fades without a bright gap')
  check(sweeps.every((frame, i) => frame.slots.every((v, j) => i === j ? v > rest.slots[j] : v === rest.slots[j])),
    'each of the eight selected bays lights just its own groove')
  check(rest.slots.every(v => v > 0) && rest.hub > 0 && sweeps.every(frame => frame.hub === rest.hub && !frame.corner),
    'dark wheel grooves persist and the recessed hub and transparent corners stay independent of selection')
  check(litKey.guided > darkKey.guided && litKey.south === darkKey.south,
    'the left guide lights the nearby resin without spilling along the bottom wall')
  // The two unpowered faces in the desktop drawing read at 51 and 66
  // in sRGB. The raised control casts a longer shadow at its foot.
  check(result.selected.face > 1.2 * result.tab.face && result.tab.foot > result.tall.foot,
    'the selected graphite tab is brighter without power and its shoulder clears the tall key skirt')
  check(result.latchedKey.face > result.unlatchedKey.face,
    'the selected frosted key has a lighter face away from the lamp even with lighting disabled')
  check(result.accent.outside > 0 && result.accentOff.outside === 0,
    'the primary resin key returns light around its socket only while the lamps have power')
  check(left.left > right.left && right.right > left.right, 'each rim brightens as the HDR light moves alongside it')
  check(left.lens > 0 && on.lens > left.lens && off.lens === left.lens, 'the unlit fitting stays visible and cutting power extinguishes its emitter')
  check(on.wall > left.wall && on.far === left.far, 'the groove lights its immediate wall without washing out the plate')
} catch (e) { check(false, e.message) }
finally { await p.context().close(); await finish('studio-optics') }
