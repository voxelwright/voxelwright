// The SF realm's towers as a picture has them (#450): where Salesforce Tower, the Transamerica Pyramid and the
// towers under the logos are on the page, and what of each box is lit window by night or the Matrix's rain. For the
// checks that a landmark is lit, and takes part in what the city's windows show, as the towers round it do
// (test/sf-boards.mjs, test/sf-eggs.mjs): the owner saw Salesforce Tower dark and out of the Matrix twice.
import { inflateSync } from 'node:zlib'

/**
 * In a page: each tower's box on the picture (client px) and the boxes of what is not tower there (the signs, the
 * banner's cloth). The landmarks' from their own numbers (march.beacons, heroes.rs `night`): Salesforce Tower's
 * shaft from 190 m up to its crown's foot (lower, other towers stand before it) and its crown; the Pyramid's body
 * from 120 m up to its spire's foot and its spire, the middle 10 m and 5 m of them. A logo's tower is the 60 px
 * under its sign's foot.
 */
export const TOWERS = () => {
  const e = globalThis.engine, rect = document.querySelector('canvas').getBoundingClientRect(), v = e.view()
  const on = (c) => { const d = [c[0] - v.eye[0], c[1] - v.eye[1], c[2] - v.eye[2]], far = d[0] * v.forward[0] + d[1] * v.forward[1] + d[2] * v.forward[2]; return { x: (((d[0] * v.right[0] + d[1] * v.right[1] + d[2] * v.right[2]) / (v.tanHalf * (rect.width / rect.height) * far) + 1) / 2) * rect.width, y: ((1 - (d[0] * v.up[0] + d[1] * v.up[1] + d[2] * v.up[2]) / (v.tanHalf * far)) / 2) * rect.height, far } }
  const box = (at, y0, y1, half) => { const lo = on([at[0], at[1] + y0 * 10, at[2]]), hi = on([at[0], at[1] + y1 * 10, at[2]]), w = ((half * 10) / lo.far / v.tanHalf / 2) * rect.height; return { x0: Math.round(lo.x - w), x1: Math.round(lo.x + w), y0: Math.round(hi.y), y1: Math.round(lo.y) } }
  const landmarks = {}, ordinary = {}, signs = []
  for (const b of e.march.beacons) {
    if (!(b.night[7] > 0)) continue
    // (The one whose lit part has rings is the crown's screen: Salesforce Tower. The other's lit part runs to a point: the Pyramid.)
    if (b.night[8] > 0) { landmarks.salesforce = box(b.at, 190, b.night[0] - 4, b.night[2] * 0.8); landmarks["salesforce's crown"] = box(b.at, b.night[0] + 3, b.night[1] - 4, b.night[3] * 0.9) }
    else { landmarks.pyramid = box(b.at, 120, b.night[0] - 6, 5); landmarks["pyramid's spire"] = box(b.at, b.night[0] + 4, b.night[1] - 8, 2.5) }
  }
  for (const r of e.boards.records) {
    const w = e.boards.where(r.id)
    if (!w) continue
    // Exclude each solid part of a multi-part neon sign separately so its clear corner does not mask a tower behind it.
    const boxes = w.parts?.length ? w.parts : [{ x0: w.x - w.wide / 2, y0: w.y - w.high / 2, x1: w.x + w.wide / 2, y1: w.y + w.high / 2 }]
    for (const p of boxes) signs.push({ x0: p.x0 - 4, x1: p.x1 + 4, y0: p.y0 - 4, y1: p.y1 + 10 })
    if (r.type === 'logo' && w.x > 0 && w.x < rect.width) ordinary[`${r.id}'s tower`] = { x0: Math.round(w.x - w.wide * 0.4), x1: Math.round(w.x + w.wide * 0.4), y0: Math.round(w.y + w.high / 2 + 10), y1: Math.round(w.y + w.high / 2 + 70) }
  }
  for (const p of e.boards.planes ?? (e.boards.plane ? [e.boards.plane] : [])) {
    const cloth = p.box
    if (cloth) signs.push({ x0: cloth.x0 - 6, x1: cloth.x1 + 6, y0: cloth.y0 - 6, y1: cloth.y1 + 6 })
  }
  return { landmarks, ordinary, signs }
}

/** Pure-Node 8-bit non-interlaced PNG decoder returning `{ w, h, data }` RGBA bytes without browser CDP round-trips. */
export function decodePng(png) {
  const buf = Buffer.isBuffer(png) ? png : Buffer.from(png)
  if (buf.length < 24 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('not a PNG')
  let off = 8, w = 0, h = 0, bitDepth = 0, colorType = 0, interlace = 0
  const idat = []
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off)
    if (off + 12 + len > buf.length) throw new Error('truncated PNG chunk')
    const type = buf.subarray(off + 4, off + 8).toString('ascii')
    const chunk = buf.subarray(off + 8, off + 8 + len)
    if (type === 'IHDR') {
      if (len < 13) throw new Error('truncated PNG IHDR')
      w = chunk.readUInt32BE(0); h = chunk.readUInt32BE(4)
      bitDepth = chunk[8]; colorType = chunk[9]; interlace = chunk[12]
    } else if (type === 'IDAT') idat.push(chunk)
    else if (type === 'IEND') break
    off += 12 + len
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0
  if (!w || !h || bitDepth !== 8 || !bpp || interlace !== 0) throw new Error(`unsupported PNG ${w}x${h} depth=${bitDepth} colorType=${colorType} interlace=${interlace}`)
  const stride = w * bpp, raw = inflateSync(Buffer.concat(idat))
  if (raw.length < h * (stride + 1)) throw new Error(`truncated PNG data (${raw.length} < ${h * (stride + 1)})`)
  const data = new Uint8Array(w * h * 4)
  const prev = new Uint8Array(stride), cur = new Uint8Array(stride)
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], rowOff = y * (stride + 1) + 1
    for (let i = 0; i < stride; i++) {
      const x = raw[rowOff + i], a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      if (f === 0) cur[i] = x
      else if (f === 1) cur[i] = (x + a) & 255
      else if (f === 2) cur[i] = (x + b) & 255
      else if (f === 3) cur[i] = (x + ((a + b) >> 1)) & 255
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        cur[i] = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      } else throw new Error(`unknown PNG filter ${f}`)
    }
    prev.set(cur)
    for (let x = 0; x < w; x++) {
      const s = x * bpp, d = (y * w + x) * 4
      if (bpp >= 3) { data[d] = cur[s]; data[d + 1] = cur[s + 1]; data[d + 2] = cur[s + 2]; data[d + 3] = bpp === 4 ? cur[s + 3] : 255 }
      else { data[d] = data[d + 1] = data[d + 2] = cur[s]; data[d + 3] = bpp === 2 ? cur[s + 1] : 255 }
    }
  }
  return { w, h, data }
}

/** A PNG's pixels: { w, h, data }. */
export const pixelsIn = (_page, png) => decodePng(png)

/**
 * The towers' part of the page as its own pixels have it: one picture of the box that holds every tower (the whole
 * page at three pixels to one is more than a page takes back in one answer), with the towers' and the signs' boxes
 * moved to that picture's corner. `towers` is what TOWERS answered.
 */
export const framed = async (page, towers) => {
  const all = Object.values({ ...towers.landmarks, ...towers.ordinary }), size = page.viewportSize()
  const clip = { x: Math.max(0, Math.min(...all.map((b) => b.x0)) - 2), y: Math.max(0, Math.min(...all.map((b) => b.y0)) - 2) }
  clip.width = Math.min(size.width, Math.max(...all.map((b) => b.x1)) + 2) - clip.x; clip.height = Math.min(size.height, Math.max(...all.map((b) => b.y1)) + 2) - clip.y
  const move = (b) => ({ x0: b.x0 - clip.x, x1: b.x1 - clip.x, y0: b.y0 - clip.y, y1: b.y1 - clip.y })
  return { picture: await pixelsIn(page, await page.screenshot({ clip })), boxes: Object.fromEntries(Object.entries({ ...towers.landmarks, ...towers.ordinary }).map(([k, b]) => [k, move(b)])), signs: towers.signs.map(move) }
}

/** Each pixel of a box of a picture that is under no sign: `scale` is the picture's pixels to one of the box's. */
const each = (picture, box, signs, scale, see) => {
  const rows = picture.data.length / 4 / picture.w
  let n = 0
  for (let y = Math.max(0, Math.round(box.y0 * scale)); y < Math.min(rows, box.y1 * scale); y++) for (let x = Math.max(0, Math.round(box.x0 * scale)); x < Math.min(picture.w, box.x1 * scale); x++) {
    if (signs.some((s) => x >= s.x0 * scale && x < s.x1 * scale && y >= s.y0 * scale && y < s.y1 * scale)) continue
    const i = (y * picture.w + x) * 4
    n++
    see(picture.data[i], picture.data[i + 1], picture.data[i + 2])
  }
  return n
}
const round = (v, to = 1) => Math.round(v * 10 ** to) / 10 ** to
/**
 * A tower by night: how much of its box is lit window, percent (a pixel brighter than 90 of 255, whatever its hue: a
 * floor of cold tubes is lit too), and how warm that light is, red over blue (a lamp's is 1.6 and more, a tube's
 * under 1, the night sky's 0.4).
 */
export const lit = (picture, box, signs = [], scale = 1) => {
  let count = 0, red = 0, blue = 0
  const n = each(picture, box, signs, scale, (r, g, b) => { if ((r + g + b) / 3 > 90) { count++; red += r; blue += b } })
  return { litPct: round((count / Math.max(1, n)) * 100), warmth: round(red / Math.max(1, blue), 2) }
}
/** A tower in the Matrix: how much of its box is the rain's green, percent (green 25 or more over red and blue, and 50 or more of 255). */
export const rain = (picture, box, signs = [], scale = 1) => {
  let count = 0
  const n = each(picture, box, signs, scale, (r, g, b) => { if (g - (r + b) / 2 >= 25 && g >= 50) count++ })
  return round((count / Math.max(1, n)) * 100, 2)
}
/**
 * A tower in the Matrix, over time: how far its green moves from one picture to the next, of 255 a pixel. The rain's
 * columns stand where they are on the page and only their heads fall, so how much of one picture is rain is the
 * luck of which columns cross a tower; what falls on it moves, and a tower that shows none of it is still.
 */
export const moved = (before, after, box, signs = [], scale = 1) => {
  const rows = Math.min(before.data.length, after.data.length) / 4 / before.w
  let n = 0, sum = 0
  for (let y = Math.max(0, Math.round(box.y0 * scale)); y < Math.min(rows, box.y1 * scale); y++) for (let x = Math.max(0, Math.round(box.x0 * scale)); x < Math.min(before.w, box.x1 * scale); x++) {
    if (signs.some((s) => x >= s.x0 * scale && x < s.x1 * scale && y >= s.y0 * scale && y < s.y1 * scale)) continue
    const i = (y * before.w + x) * 4 + 1
    n++; sum += Math.abs(before.data[i] - after.data[i])
  }
  return round(sum / Math.max(1, n), 2)
}
