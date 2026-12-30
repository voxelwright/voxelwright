// Exercise the production shader against controlled HDR light. Read back the
// target texture itself so a CSS fallback cannot make a broken pass look lit.
import { start } from '../../engine/test/kit.mjs'
import type { HwPrimitive } from '../../engine/page/hw-ui/primitives.ts'
import type { HwBuild } from '../../engine/page/hw-ui/theme.ts'
import type { PageKit } from './studio-render.ts'

/** The light summed over patches of one drawing of the pass, and what else is measured on it. */
type Reading = Record<
  'width' | 'height' | 'lip' | 'shoulder' | 'upper' | 'lower' | 'left' | 'right' | 'lens' | 'wall' | 'far' |
  'jointLight' | 'nextRim' | 'innerBevel' | 'nextFace' | 'farRim' | 'bottomReturn' | 'topReturn' | 'sideReturn' |
  'capLip' | 'capUndercut' | 'capDish' | 'belowWing' | 'lowerPanel' | 'contact' | 'shadow' | 'rollerEdge' | 'rollerMiddle' |
  'carriageEdge' | 'carriage' | 'fill' | 'gap' | 'lever' | 'bezel' | 'joint' | 'flange' | 'pinsTop' | 'chip' | 'pinsBottom' |
  'hub' | 'guided' | 'south' | 'corner' | 'foot' | 'face' | 'outsideBottom' | 'outsideTop' | 'outsideSide', number
> & Record<'lensProfile' | 'capDishRgb' | 'brassRgb' | 'ribs' | 'bus' | 'spaces' | 'slots' | 'outsideBottomRows' | 'housedBottomRows', number[]>

const { page, url, check, finish }: PageKit = await start()
const p = await page()
try {
  await p.route(url + '/optics', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Hardware optics</title>' }))
  await p.goto(url + '/optics')
  const result = await p.evaluate(async () => {
    // The check's server gives these addresses: the types are those of the files it serves there.
    const { createHwUiRenderer } = await import('/page/hw-ui/gpu.ts' as string) as typeof import('../../engine/page/hw-ui/gpu.ts')
    const { HW_FLAG, wheelPrimitive } = await import('/page/hw-ui/primitives.ts' as string) as typeof import('../../engine/page/hw-ui/primitives.ts')
    const { HARDWARE_PRESETS } = await import('/kit/src/core/hardware-theme.js' as string) as typeof import('../../engine/kit/src/core/hardware-theme.js')
    const adapter = await navigator.gpu.requestAdapter()
    const device = await adapter!.requestDevice() // without an adapter there is no check to run
    const size: [number, number] = [256, 128]
    const renderer = await createHwUiRenderer(device, { format: 'rgba8unorm' })
    const hdr = device.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const out = device.createTexture({ size, format: 'rgba8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.STORAGE_BINDING })
    const read = device.createBuffer({ size: 256 * 128 * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const scene = { color: hdr.createView(), size }
    const view = out.createView()
    const plate: HwPrimitive = { kind: 'panel', x: 48, y: 12, w: 160, h: 104, radius: 6 }
    const groove: HwPrimitive = { kind: 'grooveLed', x: 102, y: 46, w: 5, h: 36, radius: 2 }
    const build = HARDWARE_PRESETS['atomic-jade'].build
    // With `readPixels` the drawing itself comes back, and without it what is measured on it.
    async function draw(side: string, led: number, power: boolean, parts: HwPrimitive[], preset: HwBuild, scale: number, readPixels: true): Promise<Uint8Array>
    async function draw(side: string, led: number, power?: boolean, parts?: HwPrimitive[], preset?: HwBuild, scale?: number): Promise<Reading>
    async function draw(side: string, led: number, power = true, parts: HwPrimitive[] = [plate, { ...groove, led }], preset: HwBuild = build, scale = 1, readPixels = false): Promise<Uint8Array | Reading> {
      // Half floats. A strip outside the case reflects off the nearest rim.
      const light = new Uint16Array(256 * 128 * 4)
      for (let i = 0; i < light.length; i += 4) {
        const x = (i / 4) % 256
        const lit = side === 'bars' ? x % 4 < 2 : side === 'inverse' ? x % 4 >= 2 :
          side === 'left' ? x < 48 : x >= 208
        light[i] = light[i + 1] = light[i + 2] = lit ? 0x4400 : 0x2800 // 4 and 1/32
        light[i + 3] = 0x3c00
      }
      device.queue.writeTexture({ texture: hdr }, light, { bytesPerRow: 2048 }, size)
      renderer.setTheme({ ...preset, lightingMode: power ? 'steady' : 'off' })
      renderer.setPrimitives(parts)
      const cmd = device.createCommandEncoder()
      const storage = renderer.canRetain() && parts.some(p => p.kind === 'panel')
      if (parts[0].kind === 'wheel') {
        // The wheel has a pass of its own, over whatever is there: over nothing, here.
        cmd.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store' }] }).end()
        renderer.encodeWheel(cmd, parts[0], scene, view, size, { time: 0, exposure: 1, scale })
      } else renderer.encode(cmd, scene, view, size, { time: 0, exposure: 1, scale, clear: true, storage })
      cmd.copyTextureToBuffer({ texture: out }, { buffer: read, bytesPerRow: 1024 }, size)
      device.queue.submit([cmd.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(read.getMappedRange()).slice()
      read.unmap()
      if (readPixels) return data
      const sum = (x: number, w: number, y0 = 50, height = 28) => {
        let total = 0
        for (let y = y0; y < y0 + height; y++) for (let u = x; u < x + w; u++) {
          const i = (y * 256 + u) * 4
          total += data[i] + data[i + 1] + data[i + 2]
        }
        return total
      }
      const rgbAvg = (x: number, w: number, y0: number, height: number) => {
        let r = 0, g = 0, b = 0, n = 0
        for (let y = y0; y < y0 + height; y++) for (let u = x; u < x + w; u++) {
          const i = (y * 256 + u) * 4
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n++
        }
        return [r / n, g / n, b / n]
      }
      const slots = Array.from({ length: 8 }, (_, i) => {
        const angle = i * Math.PI / 4
        return sum(Math.round(127 + 55.96 * Math.sin(angle)), 2, Math.round(63 - 55.96 * Math.cos(angle)), 2)
      })
      // Cut through the centre of the orange cap at the scale of the
      // 2000 × 1125 drawing. The dark gasket falls below red code 188.
      const orange = (x: number, y: number) => Number(data[(y * 256 + x) * 4] > 188)
      let width = 0, height = 0
      for (let x = 56; x < 181; x++) width += orange(x, 63)
      for (let y = 31; y < 96; y++) height += orange(118, y)
      return {
        width, height,
        lip: sum(116, 24, 12, 1), shoulder: sum(116, 24, 13, 1),
        upper: sum(116, 24, 28, 5), lower: sum(116, 24, 96, 5),
        left: sum(48, 4), right: sum(204, 4), lens: sum(103, 3), wall: sum(108, 2), far: sum(128, 4),
        lensProfile: [101, 105, 106, 107, 110].map(x => sum(x, 1)),
        // Along the guide, across the joint, then over the unpowered key.
        jointLight: sum(63, 10, 61, 5), nextRim: sum(63, 10, 71, 4),
        innerBevel: sum(63, 10, 76, 3),
        nextFace: sum(63, 10, 84, 6), farRim: sum(156, 10, 71, 4),
        // Primary key (x=56, y=36, w=144, h=56): bottom-centre amber glow vs dark top/side gaskets.
        bottomReturn: sum(116, 24, 94, 5),
        topReturn: sum(116, 24, 29, 5),
        sideReturn: sum(45, 5, 58, 12),
        capLip: sum(140, 28, 39, 2),
        capUndercut: sum(140, 28, 41, 2),
        capDish: sum(140, 28, 56, 14),
        capDishRgb: rgbAvg(152, 24, 56, 16),
        brassRgb: rgbAvg(60, 5, 24, 5),
        belowWing: sum(50, 8, 90, 8), lowerPanel: sum(120, 8, 90, 8),
        contact: data[(116 * 256 + 128) * 4 + 3], shadow: data[(125 * 256 + 128) * 4 + 3],
        rollerEdge: sum(125, 6, 14, 8), rollerMiddle: sum(125, 6, 60, 8),
        carriageEdge: sum(38, 1, 63, 2), carriage: sum(51, 8, 59, 10),
        fill: sum(53, 2, 63, 2), gap: sum(61, 2, 63, 2),
        lever: sum(65, 2, 63, 6), bezel: sum(58, 1, 62, 4),
        joint: sum(127, 2, 18, 9), flange: sum(134, 2, 18, 9),
        ribs: [22, 8, 237, 251].map(x => sum(x, 2, 21, 2)),
        // The IC at the right of the upper connector row has soldered
        // pins above and below its dark body. Keep both rows visible.
        pinsTop: sum(165, 29, 37, 4), chip: sum(165, 29, 56, 4), pinsBottom: sum(165, 29, 75, 4),
        // Sample three parallel tracks and the solder mask between them
        // at 1:1 on a wide console. The upper bank peels away to a via.
        bus: [62, 68, 74].map(y => sum(75, 98, y - 1, 2)),
        spaces: [65, 71, 77].map(y => sum(75, 98, y - 1, 2)),
        slots, hub: sum(124, 8, 60, 8), guided: sum(65, 4), south: sum(124, 8, 90, 2), corner: data[3],
        foot: sum(116, 24, 83, 2), face: sum(154, 24, 55, 18),
        outsideBottom: sum(116, 24, 93, 3),
        outsideBottomRows: [92, 93, 94, 95, 96].map(y => sum(116, 24, y, 1)),
        housedBottomRows: [93, 95, 97, 99, 101].map(y => sum(104, 48, y, 1)),
        outsideTop: sum(116, 24, 32, 3),
        outsideSide: sum(52, 3, 52, 24),
      }
    }
    try {
      const wheel = (lit: number) => wheelPrimitive(68, 4, 120, { lit, held: -1, empty: 0 }, [1, 0.08, 0.02])
      const purple = HARDWARE_PRESETS['atomic-purple'].build
      const rest = await draw('left', 0, true, [wheel(-1)], purple)
      const sweeps: Reading[] = []
      for (let i = 0; i < 8; i++) sweeps.push(await draw('left', 0, true, [wheel(i)], purple))
      const key: HwPrimitive & { flags: number } = { kind: 'keycap', x: 56, y: 36, w: 144, h: 56, radius: 7,
        flags: HW_FLAG.emitter | HW_FLAG.upright, value: 0.08, emitterY: 0.5 }
      const left = await draw('left', 0)
      const right = await draw('right', 0)
      const on = await draw('left', 1)
      const off = await draw('left', 1, false)
      const fader: HwPrimitive = { kind: 'fader', x: 48, y: 58, w: 168, h: 12, led: 1 }
      const lever: HwPrimitive = { kind: 'metalToggle', x: 51, y: 47, w: 34, h: 34, value: 0 }
      const metals: [near: Reading, far: Reading][] = []
      for (const name of ['obsidian-walnut', 'glossy-white-ceramic', 'carbon-low-pro'] as const) {
        const preset = HARDWARE_PRESETS[name].build
        metals.push([await draw('left', 0, true, [plate], preset), await draw('right', 0, true, [plate], preset)])
      }
      const pedal: HwPrimitive = { kind: 'touchGlass', x: 98, y: 12, w: 60, h: 104, chamfer: 14, color: [0.028, 0.78, 0.19] }
      const graphite = HARDWARE_PRESETS['obsidian-walnut'].build
      const tab: HwPrimitive & { flags: number } = { ...key, flags: key.flags | HW_FLAG.low }
      const inset: HwPrimitive[] = [{ ...plate, x: 8, w: 240 }, { ...key, flags: HW_FLAG.primary }]
      const pair: HwPrimitive[] = [{ ...tab, y: 4, led: 1 }, { ...tab, y: 68, led: 0 }]
      const housing: HwPrimitive = { ...plate, flags: HW_FLAG.rails, w: 1200, h: 600, x: -738, y: -204 }
      const resume: HwPrimitive = { kind: 'keycap', x: 56, y: 31, w: 125, h: 65, radius: 7 * 20 / 13, flags: HW_FLAG.primary }
      // Compare real pixels after partial damage against a complete bake
      // of the identical assembly, including the halo outside the socket.
      const switchAt = (x: number, led: number) => draw('left', led, true, [plate, { ...key, w: 42, x, led }], build, 1, true)
      const original = await switchAt(60, 0)
      const moved = await switchAt(94, 1)
      const restored = await switchAt(60, 0)
      await draw('left', 0, false, [plate])
      const cold = await switchAt(94, 1)
      const equal = (a: Uint8Array, b: Uint8Array) => a.every((v, i) => v === b[i])
      const clean = equal(moved, cold) && equal(original, restored) && !equal(original, moved)
      // Reuse the output that held the large panel. The two corner
      // plates leave its centre outside both live-light regions.
      const corners = await draw('left', 0, true, [
        { ...plate, x: 4, y: 80, w: 48, h: 40 },
        { ...plate, x: 204, y: 8, w: 48, h: 40 },
      ], build, 1, true)
      const pixel = (x: number, y: number) => (256 * y + x) * 4
      const cleared = cold[pixel(128, 64) + 3] > 0 &&
        corners[pixel(24, 96) + 3] > 0 && corners[pixel(224, 24) + 3] > 0 &&
        corners.subarray(pixel(96, 64), pixel(160, 64)).every((v) => v === 0)
      // Two phase-inverted, two-pixel stripes have identical diffuse
      // energy. Only the polished rim should resolve their sharp edges.
      const bars = await draw('bars', 0, false, [plate], build, 1, true)
      const inverse = await draw('inverse', 0, false, [plate], build, 1, true)
      const difference = (x: number, w: number) => {
        let total = 0
        for (let y = 40; y < 80; y++) for (let i = (y * 256 + x) * 4; i < (y * 256 + x + w) * 4; i++) {
          total += Math.abs(bars[i] - inverse[i])
        }
        return total
      }
      const frost = difference(80, 96) === 0 && difference(48, 6) > 0
      return { frost, clean, cleared, left, right, on, off, rest, sweeps, metals,
        resume: await draw('left', 0, true, [resume], build, 20 / 13),
        pushed: await draw('left', 0, true, [{ ...resume, press: 1 }], build, 20 / 13),
        braces: await draw('left', 0, false, [{ ...plate, flags: HW_FLAG.rails, x: -72, w: 400, h: 280 }]),
        // The last column of the lens is only partially covered after HUD scaling.
        slot: await draw('left', 1, true, [plate, { ...groove, x: 96.625, w: 10, led: 1 }]),
        bank: await draw('left', 1, true, [plate, ...pair]),
        unpowered: await draw('left', 1, false, [plate, ...pair]),
        reverse: await draw('left', 1, true, [plate, pair[1], pair[0]]),
        clipped: await draw('left', 1, true, [plate, { ...pair[0], clip: [0, 0, 256, 64] }, pair[1]]),
        solid: await draw('left', 1, true, [plate, ...pair], graphite),
        solidOff: await draw('left', 1, false, [plate, ...pair], graphite),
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
        wide: await draw('left', 0, false, [housing]),
        topTab: await draw('left', 0, false, [{ ...housing, y: -88 }, tab]),
        bottomTab: await draw('left', 0, false, [{ ...housing, y: -397 }, tab]),
        frosted: await draw('left', 0, false, [housing, { kind: 'cavity', flags: HW_FLAG.flush, x: 10, y: 6, w: 226, h: 114 }]),
        board: await draw('left', 0, false, [{ ...plate, flags: HW_FLAG.rails, x: -192, w: 640, h: 480 }]),
        darkKey: await draw('left', 0, true, [plate, key]),
        litKey: await draw('left', 0, true, [plate, { ...key, led: 1 }]),
        latchedKey: await draw('left', 0, false, [plate, { ...key, flags: key.flags | HW_FLAG.active }]),
        unlatchedKey: await draw('left', 0, false, [plate, key]),
        housed: await draw('left', 0, true, inset),
        housedOff: await draw('left', 0, false, inset),
        accent: await draw('left', 0, true, [{ ...key, flags: HW_FLAG.primary }]),
        accentOff: await draw('left', 0, false, [{ ...key, flags: HW_FLAG.primary }]),
      }
    } finally { renderer.destroy(); hdr.destroy(); out.destroy(); read.destroy(); device.destroy() }
  })
  const { left, right, on, off, rest, sweeps, litKey, darkKey } = result
  check(result.frost, 'frosted resin rejects sharp background stripes while its polished rim reflects them')
  check(result.clean, 'a moved, illuminated and restored key matches a fresh render in every channel')
  check(result.cleared, 'both corner plates draw and the reused overlay clears the previous panel between them')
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
  const [leftRib, leftLip, rightRib, rightLip] = result.braces.ribs
  check(leftRib < leftLip * 0.85 && rightRib < rightLip * 0.85,
    'the offset braces interrupt both ends of the inner lip (' + result.braces.ribs + ')')
  // A pressed cap slides down behind the lower lip of its bore, as the stylesheet's does: it loses height, not width.
  const { resume, pushed } = result
  check(Math.abs(resume.width - 115) <= 1 && Math.abs(resume.height - 54) <= 1 &&
    pushed.width <= resume.width && pushed.height <= resume.height - 2,
    'the orange cap fits its well and recedes on press (' + [resume.width, resume.height, pushed.width, pushed.height] + ')')
  const { bus, spaces } = result.wide
  check(bus.every((track, i) => track > spaces[i] * 1.04),
    'parallel copper tracks are individually visible through the wide console (' + [bus, spaces] + ')')
  // Move the case, keeping the same unlit key, incident light and pixels.
  check(result.topTab.face > 1.12 * result.bottomTab.face,
    'the sky reflection falls off down the bank of unlit keys (' + [result.topTab.face, result.bottomTab.face] + ')')
  check(bus.every((value, i) => {
    const through = result.frosted.bus[i] - result.frosted.spaces[i]
    return through > 0 && through < 0.6 * (value - spaces[i])
  }), 'a frosted socket softens the underlying tracks without hiding them')
  const { pinsTop, chip, pinsBottom } = result.board
  check(Math.min(pinsTop, pinsBottom) > chip * 1.1,
    'both rows of pins show through the unlit cover above the dark connector (' + [pinsTop, chip, pinsBottom] + ')')
  check(left.contact >= left.shadow && left.shadow > 0, 'the shadow starts at the case and fades without a bright gap')
  check(sweeps.every((frame, i) => frame.slots.every((v, j) => i === j ? v > rest.slots[j] : v === rest.slots[j])),
    'each of the eight selected bays lights just its own groove')
  check(rest.slots.every((v) => v > 0) && rest.hub > 0 && sweeps.every((frame) => frame.hub === rest.hub && !frame.corner),
    'dark wheel grooves persist and the recessed hub and transparent corners stay independent of selection')
  check(litKey.guided > darkKey.guided && litKey.south === darkKey.south,
    'the left guide lights the nearby resin without spilling along the bottom wall')
  // The two unpowered faces in the desktop drawing read at 51 and 66
  // in sRGB. The raised control casts a longer shadow at its foot.
  check(result.selected.face > 1.2 * result.tab.face && result.tab.foot > result.tall.foot,
    'the selected graphite tab is brighter without power and its shoulder clears the tall key skirt')
  check(result.latchedKey.face > result.unlatchedKey.face,
    'the selected frosted key has a lighter face away from the lamp even with lighting disabled')
  const [b0, b1, b2, b3, b4] = result.accent.outsideBottomRows
  check(result.accent.outsideBottom > 0 && result.accentOff.outsideBottom === 0
    && result.accent.outsideTop === 0 && result.accent.outsideSide === 0
    && b0 >= b1 && b1 >= b2 && b2 >= b3 && b3 < b0 * 0.3 && b4 === 0,
    'the primary resin key glows through its bottom-centre edge, fades smoothly before the quad boundary, and keeps top/side gaskets dark (' + [result.accent.outsideBottom, result.accent.outsideTop, result.accent.outsideSide, b0, b1, b2, b3, b4] + ')')
  check(darkKey.capLip / 56 > darkKey.capDish / 392 * 1.15 && darkKey.capLip > darkKey.capUndercut,
    'translucent jade keycaps resolve a narrow bright specular lip, machined undercut and darker dish (' + [Math.round(darkKey.capLip / 56), Math.round(darkKey.capUndercut / 56), Math.round(darkKey.capDish / 392)] + ')')
  check(darkKey.capDishRgb[1] > darkKey.capDishRgb[0] * 1.45 && litKey.capDishRgb[1] > litKey.capDishRgb[0] * 1.35,
    'frosted jade stays saturated green-teal away from the lamp on both unlit and lit keys (' + [darkKey.capDishRgb.map(Math.round), litKey.capDishRgb.map(Math.round)] + ')')
  check(left.brassRgb[0] > left.brassRgb[2] * 1.4 && left.brassRgb[0] > left.brassRgb[1] && left.brassRgb[0] > 75,
    'retained brass fasteners stay warm gold-brass (' + left.brassRgb.map(Math.round) + ')')
  check(left.left > right.left && right.right > left.right, 'each rim brightens as the HDR light moves alongside it')
  check(left.lens > 0 && on.lens > left.lens && off.lens === left.lens, 'the unlit fitting stays visible and cutting power extinguishes its emitter')
  check(on.wall > left.wall && on.far === left.far, 'the groove lights its immediate wall without washing out the plate')
  const [centre, lens, seam, spill, falloff] = result.slot.lensProfile
  check(centre > lens && lens >= seam && seam >= spill && spill > falloff,
    'the powered diffuser fades into the lit wall without a dark seam (' + result.slot.lensProfile + ')')
  const { bank, unpowered, reverse, clipped, solid, solidOff } = result
  const joint = (bank.jointLight - unpowered.jointLight) / 50
  const rim = (bank.nextRim - unpowered.nextRim) / 40
  const inner = (bank.innerBevel - unpowered.innerBevel) / 30
  const face = (bank.nextFace - unpowered.nextFace) / 60
  check(joint > 0 && rim > joint && rim > face && rim > 12 && face >= 0 && bank.farRim === unpowered.farRim,
    'light crosses the clear joint and concentrates on the facing rim of the next key (' + [joint, rim, face] + ')')
  check(inner > 6 && inner < rim && inner > 3 * face,
    'a weaker reflection continues along the inner bevel before fading on the face (' + inner + ')')
  check(reverse.nextRim === bank.nextRim && clipped.nextRim === unpowered.nextRim && solid.nextRim === solidOff.nextRim,
    'transmitted light respects clips and opaque switches regardless of key order')
  const botDelta = result.housed.bottomReturn - result.housedOff.bottomReturn
  const topDelta = result.housed.topReturn - result.housedOff.topReturn
  const sideDelta = result.housed.sideReturn - result.housedOff.sideReturn
  const housedRows = result.housed.housedBottomRows.map((v, i) => v - result.housedOff.housedBottomRows[i])
  check(botDelta > 3000 && topDelta < botDelta * 0.10 && sideDelta < botDelta * 0.05
    && housedRows.every((v, i) => v > 0 && (i === 0 || v <= housedRows[i - 1]))
    && result.accent.bottomReturn > result.accentOff.bottomReturn
    && result.accent.topReturn === result.accentOff.topReturn && result.accent.sideReturn === result.accentOff.sideReturn,
    'the primary key casts smooth bottom-centre amber glow without an even outer halo on top or sides (' + [botDelta, topDelta, sideDelta, ...housedRows] + ')')
} catch (e) { check(false, (e as Error).message) } // what Playwright and check throw
finally { await p.context().close(); await finish('studio-optics') }
