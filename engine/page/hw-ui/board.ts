// The wide case has one horizontal board. Compact and upright housings
// use the modular board defined by pcb() in the material shader.
export const BOARD_ASPECT = 1.5

// Material coverage for the wide clear housing. One board per renderer,
// in board coordinates. R is copper, G solder, B the connector plastic,
// black the IC bodies. The shader supplies the finish, light and parallax.
export function consoleBoard(device: GPUDevice): GPUTexture | undefined {
  if (typeof OffscreenCanvas === 'undefined') return
  const width = 2400, height = 1200
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const copper = '#ff0000', solder = '#00ff00', plastic = '#0000ff'
  ctx.scale(2, 2)
  ctx.lineWidth = 1.25
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.strokeStyle = copper
  const track = (...points: number[]) => {
    ctx.globalAlpha = 0.56
    ctx.beginPath()
    ctx.moveTo(points[0], points[1])
    for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1])
    ctx.stroke()
  }
  const via = (x: number, y: number, ...to: number[]) => {
    track(x, y, ...to)
    ctx.globalAlpha = 0.62
    ctx.beginPath()
    ctx.arc(x, y, 2.3, 0, Math.PI * 2)
    ctx.stroke()
  }
  // A pair of signal lines from the upper connector and a fan to the right header.
  via(511, 116, 511, 50)
  track(511, 116, 579, 184, 579, 243)
  track(529, 49, 529, 104, 619, 194)
  for (let i = 0; i < 4; i++) {
    const y = 110 + 6 * i, x = 765 + 20 * i
    via(x, y - 13, x - 13, y, 661 + 3 * i, y, 604 + 3 * i, y + 57)
  }
  track(946, 151, 946, 109, 954, 101, 1025, 101, 1040, 86, 1040, 44)
  // Main bus. The outer lanes separate into individual solder pads.
  for (const [x, y, start] of [[801, 233, 244], [845, 231, 250], [907, 224, 256], [973, 234, 262]]) {
    via(x, y, x + y - start, start, 650, start)
  }
  for (let i = 0; i < 3; i++) {
    const y = 266 + i * 6, x = 1004 + i * 6
    track(650, y, x, y, x + 36, y - 36, x + 36, 54)
  }
  track(650, 284, 916, 284, 974, 342, 974, 488, 995, 509)
  track(650, 290, 886, 290, 905, 309, 905, 444)
  via(884, 308, 872, 296, 650, 296)
  via(801, 308, 795, 302, 650, 302)
  // Return beneath the switch bank and the edge connectors.
  via(352, 390, 352, 332, 384, 300, 211, 300)
  track(258, 101, 319, 101, 366, 148, 366, 238, 417, 289, 209, 289)
  track(386, 378, 444, 320, 498, 320, 562, 256)
  for (let i = 0; i < 5; i++) {
    const x = 414 + i * 6, y = 541 + i * 5
    track(x, 345, x, y - 21, x - 21, y, 355, y)
    track(574 + 6 * i, 376, 574 + 6 * i, 422 + i * 6, 540, 456 + i * 12, 164, 456 + i * 12)
  }
  const component = (x: number, y: number, w: number, h: number, pins: number, tint = 0) => {
    ctx.fillStyle = 'rgb(0,0,' + tint + ')'
    ctx.globalAlpha = 0.82
    ctx.fillRect(x - w / 2, y - h / 2, w, h)
    // Package chamfer and pin-one mark are separate from the solder.
    if (pins) {
      ctx.globalAlpha = 0.36
      ctx.fillStyle = plastic
      ctx.fillRect(x - w / 2, y - h / 2, w, 1)
      ctx.fillRect(x - w / 2, y - h / 2, 1, h)
      ctx.beginPath()
      ctx.arc(x - w / 2 + 5, y - h / 2 + 5, 1.5, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.fillStyle = solder
    for (let i = 0; i < pins; i++) {
      const px = x + (i - (pins - 1) / 2) * 5.5
      ctx.globalAlpha = 0.86
      ctx.fillRect(px - 1.3, y - h / 2 - 7, 2.6, 7)
      ctx.globalAlpha = 0.82
      ctx.fillRect(px - 1.3, y + h / 2, 2.6, 7)
    }
  }
  // Upper header connector sits deeper behind the frosted upper lid flange.
  ctx.save()
  ctx.filter = 'blur(2.6px)'
  component(511, 49, 76, 26, 0, 195)
  for (let i = 0; i < 7; i++) {
    ctx.globalAlpha = 0.72
    ctx.fillStyle = solder
    ctx.beginPath()
    ctx.arc(489 + i * 7.2, 57, 2.1, 0, Math.PI * 2)
    ctx.fill()
  }
  ctx.restore()
  component(844, 54, 60, 20, 9, 145)
  component(1046, 57, 38, 27, 6, 58)
  component(606, 278, 109, 101, 13, 12)
  component(840, 121, 41, 40, 6, 27)
  component(837, 329, 47, 39, 5, 21)
  component(1013, 324, 30, 31, 4, 16)
  component(994, 501, 48, 28, 5, 14)
  component(282, 503, 42, 30, 4, 21)
  // Pair of small gull-wing DIP/SOIC packages with side leads above the right OLED readout.
  ctx.save()
  ctx.filter = 'blur(0.7px)'
  for (const cy of [126, 168]) {
    ctx.fillStyle = 'rgb(0,0,150)'
    ctx.globalAlpha = 0.76
    ctx.fillRect(1088, cy - 11, 20, 22)
    ctx.fillStyle = solder
    ctx.globalAlpha = 0.80
    for (let i = 0; i < 4; i++) {
      const py = cy - 8 + i * 5
      ctx.fillRect(1082, py, 6, 2.2)
      ctx.fillRect(1108, py, 5, 2.2)
    }
  }
  ctx.restore()
  // Dense secondary traces and vias feeding the right readout and top bus.
  for (let i = 0; i < 4; i++) {
    const x = 1072 - i * 6
    via(x, 126 + i * 5, x, 195 + i * 4, 1042 - i * 4, 225 + i * 4)
  }
  for (let i = 0; i < 3; i++) {
    via(724 + i * 14, 152 + i * 6, 724 + i * 14, 198 + i * 6, 686 + i * 8, 236 + i * 6)
  }
  // Small passives have a broader, out-of-focus reflection at the back.
  ctx.filter = 'blur(1.1px)'
  ctx.shadowBlur = 3
  for (const [x, y, r] of [[325, 40, 6], [403, 50, 5], [935, 41, 6], [1030, 511, 6], [72, 67, 4],
    [169, 66, 5], [1120, 526, 4], [1107, 471, 8], [1142, 117, 4], [81, 526, 4], [744, 46, 3]]) {
    ctx.fillStyle = ctx.shadowColor = r > 6 ? solder : '#ff5900'
    ctx.globalAlpha = r > 6 ? 0.24 : 0.74
    ctx.beginPath()
    ctx.arc(x, y, r, 0, 2 * Math.PI)
    ctx.fill()
  }
  for (const [x, y, count] of [[164, 77, 11], [209, 69, 6], [167, 86, 2], [266, 74, 1], [334, 165, 1], [1080, 301, 2], [1040, 45, 2], [703, 47, 1], [756, 43, 2], [860, 87, 3],
    [593, 107, 1], [1144, 280, 1], [1088, 307, 2], [391, 556, 4]]) {
    for (let i = 0; i < count; i++) {
      ctx.globalAlpha = 0.28
      ctx.fillStyle = ctx.shadowColor = i % 3 ? plastic : solder
      const py = y + 5 * Math.sin(i * 2 + x)
      ctx.fillRect(x + i * 11, py, 6, 11)
      ctx.fillStyle = solder
      ctx.fillRect(x + i * 11, py - 2, 6, 2)
      ctx.fillRect(x + i * 11, py + 11, 6, 2)
    }
  }
  const texture = device.createTexture({
    label: 'hw-ui-board', size: [width, height], mipLevelCount: 2, format: 'rgba8unorm',
    usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
  })
  device.queue.copyExternalImageToTexture({ source: canvas }, { texture, mipLevel: 0, premultipliedAlpha: true }, [width, height])
  const halfW = width >> 1, halfH = height >> 1
  const mip1 = new OffscreenCanvas(halfW, halfH)
  const mctx = mip1.getContext('2d')
  if (mctx) {
    mctx.imageSmoothingEnabled = true
    mctx.imageSmoothingQuality = 'high'
    mctx.drawImage(canvas, 0, 0, halfW, halfH)
    device.queue.copyExternalImageToTexture({ source: mip1 }, { texture, mipLevel: 1, premultipliedAlpha: true }, [halfW, halfH])
  }
  return texture
}
