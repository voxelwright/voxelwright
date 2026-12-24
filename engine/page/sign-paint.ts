// The words of the city's signs, painted off the page's thread (#958). Laying out words costs the browser its font
// fallback for every character it has not met: on an AMD APU under Linux a sign's first `measureText` of Latin took
// 5 ms, of CJK and emoji 42 ms, and a night chase had a 71 ms frame of which 40 ms was one banner's `measureText`; a
// person's first plate with Chinese and emoji took 53 ms. Drawing a picture is no cheaper: a rooftop logo sharpened
// as the eye came near spent 19.7 ms of a frame in one `drawImage`. So a sign's words, a storefront sign, a person's
// name and speech plate and a logo are painted by `sign-words.ts`, a worker of its own with its own canvas (no Wasm:
// one more instance would cost a phone its memory), and come back as a picture the page uploads when it comes. These
// painters (and logos.ts `sign`) are the only copy of how each is drawn: the worker runs them, and the page runs
// `paintGround` alone, for a screen's ground while its words are coming. They use the system's fonts, which a worker
// has as the page does; none of them is a web font.
import type { AdArt } from './ad-paint.ts'
import type { SignSpec, SignStyle } from './storefront-signs.ts'
import type { Style } from './screens.ts'

/** A storefront sign's slot as it is painted (the atlas's slot may be smaller: the pen is scaled to it). */
export const SLOT_W = 512
export const SLOT_H = 128

/** What a sign's words are painted with: its ground, a second ground for a wash, and its letters. */
export type WordsStyle = Pick<Style, 'ground' | 'ground2' | 'ink'>
/** What a storefront sign's picture is made of. */
export type SignFace = Pick<SignSpec, 'title' | 'subtitle' | 'category' | 'kind' | 'cabinet' | 'style'>
/**
 * What a picture shows: words on their ground (a screen's), a storefront sign, a person's name and words over their
 * head (`paintPlate`), a logo (logos.ts `sign`: the mark by its key in `MARKS`, `legs` rows of roof frame under it,
 * and `seen`, the pixels it is seen at), or a billboard's ad: its real picture from the site (`photo`, an address), or
 * set in type (ad-paint.ts) where there is none or it does not come.
 */
export type SignWork =
  | { words: { text: string; style: WordsStyle; aspect: number } }
  | { sign: SignFace }
  | { plate: { name: string; says: string; colour?: string } }
  | { logo: { mark: string; legs: number; seen?: readonly [number, number] } }
  | { ad: AdArt; photo?: string }
/** A picture to paint, `w` x `h` pixels. */
export type SignJob = SignWork & { w: number; h: number }
export type SignAsk = SignJob & { id: number }
/** A picture painted, and for a plate how wide and tall the plate is within it (`fit`). */
export type SignReply = { id: number; bitmap: ImageBitmap; fit?: readonly [number, number] } | { id: number; error: string }
/** A person's plate as it came: its picture, and how wide and tall the plate is in it (centred at its foot). */
export interface Plate { bitmap: ImageBitmap; wide: number; tall: number }

/** Paints pictures of signs and hands them back; a picture that could not be painted rejects, said on the console. */
export interface SignPainter {
  paint(job: SignJob): Promise<ImageBitmap>
  /** A person's plate, with its size within the picture (measured in the worker). */
  plate(job: { w: number; h: number; plate: { name: string; says: string; colour?: string } }): Promise<Plate>
}

let shared: SignPainter | null = null
/** The page's one painter, shared by every screen, storefront sign, plate and logo; its worker starts with the first job. */
export function signPainter(): SignPainter {
  return shared ??= workerPainter(() => new Worker(new URL('./sign-words.ts', import.meta.url), { type: 'module' }))
}

/**
 * A painter over a worker that `start` makes when it is first needed. A worker that fails (it did not load, or died)
 * is said once on the console and every job it held, and every later one, is refused: each sign keeps what it showed,
 * or its ground. One job the worker could not paint is said and refused alone.
 */
export function workerPainter(start: () => Worker): SignPainter {
  let worker: Worker | null = null, broken: string | null = null, seq = 0
  type Painted = { bitmap: ImageBitmap; fit?: readonly [number, number] }
  const jobs = new Map<number, { resolve: (p: Painted) => void; reject: (e: Error) => void }>()
  const fail = (why: string) => {
    if (broken !== null) return
    broken = why
    console.warn(`signs: the worker that paints their words failed (${why}); each sign keeps its ground`)
    for (const job of jobs.values()) job.reject(new Error(why))
    jobs.clear()
    worker?.terminate()
    worker = null
  }
  const begin = (): Worker | null => {
    let w: Worker
    try { w = start() } catch (err) { fail(String((err as Error)?.message ?? err)); return null }
    w.onmessage = (e: MessageEvent<SignReply>) => {
      const m = e.data, job = jobs.get(m.id)
      if (!job) { if ('bitmap' in m) m.bitmap.close(); return }
      jobs.delete(m.id)
      if ('bitmap' in m) job.resolve(m)
      else { console.warn(`signs: a sign's words were not painted (${m.error}); it keeps its ground`); job.reject(new Error(m.error)) }
    }
    w.onerror = (e: ErrorEvent) => { e.preventDefault?.(); fail(e.message || 'it did not start') }
    w.onmessageerror = () => fail('a reply could not be read')
    return w
  }
  const ask = (job: SignJob): Promise<Painted> => {
    if (broken === null && !worker) worker = begin()
    if (broken !== null || !worker) return Promise.reject(new Error(broken ?? 'no worker'))
    const w = worker
    return new Promise<Painted>((resolve, reject) => {
      const id = ++seq
      jobs.set(id, { resolve, reject })
      w.postMessage({ ...job, id } satisfies SignAsk)
    })
  }
  return {
    paint: (job) => ask(job).then((p) => p.bitmap),
    plate: (job) => ask(job).then(({ bitmap, fit }) => ({ bitmap, wide: fit?.[0] ?? 0, tall: fit?.[1] ?? 0 })),
  }
}

/** A screen's ground: its colour, or a wash from it to its second, left to right. */
export function paintGround(pen: OffscreenCanvasRenderingContext2D, w: number, h: number, style: WordsStyle) {
  pen.fillStyle = style.ground
  if (style.ground2) { const wash = pen.createLinearGradient(0, 0, w, h); wash.addColorStop(0, style.ground); wash.addColorStop(1, style.ground2); pen.fillStyle = wash }
  pen.fillRect(0, 0, w, h)
}

/**
 * Words on a screen's ground, at most four lines, the biggest letters that fit, every line the same. `aspect` is the
 * width over height the face is shown at (0: its picture's own), so a stretched banner's letters are not.
 */
export function paintWords(pen: OffscreenCanvasRenderingContext2D, w: number, h: number, text: string, style: WordsStyle, aspect: number) {
  paintGround(pen, w, h, style)
  const stretch = aspect > 0 ? aspect / (w / h) : 1
  const vWide = w * stretch
  const lines = text.split('\n').slice(0, 4), room = [vWide * 0.92, h * 0.84]
  let size = room[1] / lines.length
  pen.font = `800 ${size}px "Helvetica Neue", Arial, sans-serif`
  const widest = Math.max(1, ...lines.map((l) => pen.measureText(l).width))
  size *= Math.min(1, room[0] / widest)
  pen.save()
  if (stretch !== 1) pen.scale(1 / stretch, 1)
  pen.font = `800 ${size}px "Helvetica Neue", Arial, sans-serif`
  pen.fillStyle = style.ink; pen.textAlign = 'center'; pen.textBaseline = 'middle'
  lines.forEach((l, i) => pen.fillText(l, vWide / 2, h / 2 + (i - (lines.length - 1) / 2) * size * 1.05))
  pen.restore()
}

const PLATE_NAME = '600 30px -apple-system, system-ui, sans-serif'
/**
 * A person's name and words over their head, on a picture `w` x `h` (people.ts's slot of its sheet): a dark plate
 * with pale letters, centred at the picture's foot, the words in at most two lines cut with an ellipsis where they
 * are longer (measured in the font they are drawn in). Returns how wide and tall the plate is.
 */
export function paintPlate(pen: OffscreenCanvasRenderingContext2D, w: number, h: number, name: string, says: string, colour?: string): [number, number] {
  pen.clearRect(0, 0, w, h)
  pen.textBaseline = 'middle'; pen.textAlign = 'center'
  const sayFont = name ? '500 30px -apple-system, system-ui, sans-serif' : '600 28px -apple-system, system-ui, sans-serif'
  pen.font = sayFont
  const lines: string[] = []
  for (const word of says.split(/\s+/).filter(Boolean)) {
    const last = lines.length - 1
    if (last >= 0 && pen.measureText(`${lines[last]} ${word}`).width <= w - 48) lines[last] += ` ${word}`
    else if (lines.length < 2) lines.push(word)
    else { lines[1] = `${lines[1].replace(/.{0,2}$/, '')}…`; break }
  }
  for (let i = 0; i < lines.length; i++) while (lines[i].length > 4 && pen.measureText(lines[i]).width > w - 48) lines[i] = `${lines[i].slice(0, -3)}…`
  pen.font = PLATE_NAME
  const nameWide = name ? pen.measureText(name).width : 0
  pen.font = sayFont
  const wide = Math.min(w, Math.ceil(Math.max(nameWide, ...lines.map((l) => pen.measureText(l).width)) + 40))
  const tall = name ? 44 + lines.length * 38 : Math.max(46, 18 + lines.length * 36)
  const left = (w - wide) / 2, top = h - tall
  // A dark plate with pale letters: a white one came out of the last pass as a lamp, and glowed at night.
  const shouted = !name && says.includes('!')
  pen.fillStyle = lines.length ? 'rgba(14, 18, 24, 0.88)' : 'rgba(14, 18, 24, 0.62)'
  pen.beginPath(); pen.roundRect(left, top, wide, tall, 14); pen.fill()
  if (name) {
    pen.fillStyle = colour ?? (lines.length ? '#9aa6b4' : '#d9dee5')
    pen.font = PLATE_NAME
    pen.fillText(name, w / 2, top + 23)
    pen.fillStyle = '#d9dee5'
    pen.font = sayFont
    lines.forEach((l, i) => pen.fillText(l, w / 2, top + 60 + i * 38))
  } else {
    pen.fillStyle = shouted ? '#f6d27a' : '#e5edf5'
    pen.font = sayFont
    lines.forEach((l, i) => pen.fillText(l, w / 2, top + 27 + i * 36))
  }
  return [wide, tall]
}

function fontFamily(kind: SignStyle['font']): string {
  switch (kind) {
    case 'serif':
      return 'Georgia, "Times New Roman", serif'
    case 'retro':
      return '"Trebuchet MS", "Arial Black", "Helvetica Neue", sans-serif'
    case 'bold':
      return '"Helvetica Neue", Arial, sans-serif'
    default:
      return 'system-ui, -apple-system, "Helvetica Neue", sans-serif'
  }
}

function drawBadge(pen: OffscreenCanvasRenderingContext2D, category: string, x: number, y: number, r: number, color: string) {
  pen.save()
  pen.translate(x, y)
  pen.fillStyle = color
  pen.strokeStyle = color
  pen.lineWidth = Math.max(2, r * 0.14)
  pen.lineCap = 'round'
  pen.lineJoin = 'round'
  switch (category) {
    case 'pizza': {
      pen.beginPath()
      pen.moveTo(0, -r * 0.85)
      pen.lineTo(r * 0.78, r * 0.72)
      pen.quadraticCurveTo(0, r * 0.96, -r * 0.78, r * 0.72)
      pen.closePath()
      pen.stroke()
      pen.beginPath()
      pen.arc(0, r * 0.1, r * 0.16, 0, Math.PI * 2)
      pen.arc(-r * 0.25, r * 0.45, r * 0.13, 0, Math.PI * 2)
      pen.arc(r * 0.25, r * 0.42, r * 0.13, 0, Math.PI * 2)
      pen.fill()
      break
    }
    case 'burger': {
      pen.beginPath()
      pen.arc(0, -r * 0.12, r * 0.72, Math.PI, 0)
      pen.fill()
      pen.fillRect(-r * 0.76, r * 0.04, r * 1.52, r * 0.24)
      pen.fillRect(-r * 0.70, r * 0.42, r * 1.40, r * 0.28)
      break
    }
    case 'coffee': {
      pen.strokeRect(-r * 0.56, -r * 0.2, r * 0.95, r * 0.85)
      pen.beginPath()
      pen.arc(r * 0.40, r * 0.2, r * 0.26, -Math.PI * 0.5, Math.PI * 0.5)
      pen.stroke()
      pen.beginPath()
      pen.moveTo(-r * 0.22, -r * 0.42)
      pen.lineTo(-r * 0.22, -r * 0.78)
      pen.moveTo(r * 0.12, -r * 0.42)
      pen.lineTo(r * 0.12, -r * 0.78)
      pen.stroke()
      break
    }
    case 'ice_cream': {
      pen.beginPath()
      pen.arc(0, -r * 0.26, r * 0.48, 0, Math.PI * 2)
      pen.fill()
      pen.beginPath()
      pen.moveTo(-r * 0.42, -r * 0.04)
      pen.lineTo(r * 0.42, -r * 0.04)
      pen.lineTo(0, r * 0.88)
      pen.closePath()
      pen.stroke()
      break
    }
    case 'books': {
      pen.beginPath()
      pen.moveTo(0, -r * 0.45)
      pen.quadraticCurveTo(-r * 0.45, -r * 0.72, -r * 0.8, -r * 0.45)
      pen.lineTo(-r * 0.8, r * 0.55)
      pen.quadraticCurveTo(-r * 0.45, r * 0.28, 0, r * 0.55)
      pen.quadraticCurveTo(r * 0.45, r * 0.28, r * 0.8, r * 0.55)
      pen.lineTo(r * 0.8, -r * 0.45)
      pen.quadraticCurveTo(r * 0.45, -r * 0.72, 0, -r * 0.45)
      pen.stroke()
      pen.beginPath()
      pen.moveTo(0, -r * 0.45)
      pen.lineTo(0, r * 0.55)
      pen.stroke()
      break
    }
    case 'florist': {
      for (let a = 0; a < 5; a++) {
        const ang = (a * Math.PI * 2) / 5
        pen.beginPath()
        pen.arc(Math.cos(ang) * r * 0.36, Math.sin(ang) * r * 0.36 - r * 0.1, r * 0.28, 0, Math.PI * 2)
        pen.fill()
      }
      pen.beginPath()
      pen.moveTo(0, r * 0.25)
      pen.lineTo(0, r * 0.85)
      pen.stroke()
      break
    }
    case 'supermarket':
    case 'grocery':
    case 'corner_store':
    case 'market': {
      // Leaf / market star emblem
      pen.beginPath()
      pen.ellipse(0, 0, r * 0.65, r * 0.38, -0.55, 0, Math.PI * 2)
      pen.fill()
      pen.beginPath()
      pen.moveTo(-r * 0.55, r * 0.55)
      pen.lineTo(r * 0.42, -r * 0.42)
      pen.stroke()
      break
    }
    case 'urgent_care': {
      // Crisp medical cross emblem inside a subtle ring
      pen.beginPath()
      pen.arc(0, 0, r * 0.84, 0, Math.PI * 2)
      pen.stroke()
      const arm = r * 0.54
      const thick = r * 0.28
      pen.fillRect(-thick * 0.5, -arm, thick, arm * 2)
      pen.fillRect(-arm, -thick * 0.5, arm * 2, thick)
      break
    }
    case 'plaza': {
      // Stylized redwood / civic tree emblem
      pen.beginPath()
      pen.moveTo(0, -r * 0.85)
      pen.lineTo(r * 0.62, r * 0.28)
      pen.lineTo(-r * 0.62, r * 0.28)
      pen.closePath()
      pen.fill()
      pen.fillRect(-r * 0.14, r * 0.25, r * 0.28, r * 0.58)
      break
    }
    default: {
      pen.beginPath()
      pen.moveTo(0, -r * 0.7)
      pen.lineTo(r * 0.6, 0)
      pen.lineTo(0, r * 0.7)
      pen.lineTo(-r * 0.6, 0)
      pen.closePath()
      pen.stroke()
      break
    }
  }
  pen.restore()
}

/**
 * A tall cabinet's face (cabinet-signs.ts), painted upright and laid on its side in its slot, its top at the slot's
 * left: a tube round it, the trade's word stacked at its head (or the trade's emblem), a checked band, and the shop's
 * name read down the rest, on two lines where that lets its letters be bigger.
 */
function paintCabinet(pen: OffscreenCanvasRenderingContext2D, spec: SignFace, trade: string) {
  const W = SLOT_H, H = SLOT_W
  const { bg, ink, accent, trim } = spec.style
  pen.save()
  pen.translate(0, W)
  pen.rotate(-Math.PI / 2)
  pen.fillStyle = trim
  pen.fillRect(0, 0, W, H)
  pen.fillStyle = bg
  pen.fillRect(5, 5, W - 10, H - 10)
  pen.strokeStyle = accent
  pen.lineWidth = 4
  pen.beginPath(); pen.roundRect(12, 12, W - 24, H - 24, 12); pen.stroke()

  pen.textAlign = 'center'
  pen.textBaseline = 'middle'
  pen.fillStyle = ink
  const glyphs = [...trade]
  let y = 24
  if (glyphs.length) {
    pen.font = '800 84px "PingFang TC", "Noto Sans CJK TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif'
    for (const g of glyphs) { pen.fillText(g, W / 2, y + 45, 88); y += 88 }
  } else {
    drawBadge(pen, spec.category, W / 2, y + 48, 36, ink)
    y += 94
  }
  y += 6
  pen.fillStyle = accent
  for (let i = 0; i < 14; i++) pen.fillRect(22 + (i % 7) * 12, y + (i >= 7 ? 8 : 0), i % 2 ? 0 : 12, 8)
  y += 26

  const long = H - 24 - y, wide = W - 48
  const words = spec.title.toUpperCase().split(/\s+/).filter(Boolean)
  const size = (lines: string[]) => {
    pen.font = '800 60px "Helvetica Neue", Arial, sans-serif'
    return Math.min(60, (60 * long) / Math.max(1, ...lines.map((l) => pen.measureText(l).width)), wide / (lines.length * 1.02))
  }
  let lines = [words.join(' ')], best = size(lines)
  for (let cut = 1; cut < words.length; cut++) {
    const two = [words.slice(0, cut).join(' '), words.slice(cut).join(' ')], s = size(two)
    if (s > best) { lines = two; best = s }
  }
  pen.translate(W / 2, y + long / 2)
  pen.rotate(Math.PI / 2)
  pen.font = `800 ${best}px "Helvetica Neue", Arial, sans-serif`
  pen.fillStyle = ink
  lines.forEach((l, i) => pen.fillText(l, 0, (i - (lines.length - 1) / 2) * best * 1.04, long))
  pen.restore()
}

/** A storefront sign as its slot of the atlas shows it, at `SLOT_W` x `SLOT_H` (scale the pen to the slot first). */
export function paintSign(pen: OffscreenCanvasRenderingContext2D, spec: SignFace) {
  const W = SLOT_W, H = SLOT_H
  pen.clearRect(0, 0, W, H)
  const { bg, ink, accent, trim, font } = spec.style
  const fam = fontFamily(font)

  if (spec.cabinet) { paintCabinet(pen, spec, spec.cabinet.trade); return }
  if (spec.kind === 'blade') {
    // Compact rounded plaque with bold border for perpendicular projecting blade signs
    const pad = 10
    const rad = 20
    pen.beginPath()
    pen.roundRect(pad, pad, W - pad * 2, H - pad * 2, rad)
    pen.fillStyle = bg
    pen.fill()
    pen.lineWidth = 8
    pen.strokeStyle = trim
    pen.stroke()

    pen.beginPath()
    pen.roundRect(pad + 10, pad + 10, W - (pad + 10) * 2, H - (pad + 10) * 2, rad - 6)
    pen.lineWidth = 2.5
    pen.strokeStyle = accent
    pen.stroke()

    drawBadge(pen, spec.category, 66, H * 0.5, 26, accent)

    const text = spec.title.toUpperCase()
    const words = text.split(/\s+/).filter(Boolean)
    const lines = words.length >= 2 && text.length > 10
      ? [words.slice(0, Math.ceil(words.length / 2)).join(' '), words.slice(Math.ceil(words.length / 2)).join(' ')]
      : [text]
    const leftX = 112, availW = W - leftX - 32
    let size = lines.length > 1 ? 36 : 48
    const weight = font === 'serif' ? '700' : '800'
    pen.font = `${weight} ${size}px ${fam}`
    const widest = Math.max(1, ...lines.map((l) => pen.measureText(l).width))
    size = Math.max(12, Math.min(size, size * (availW / widest)))
    pen.font = `${weight} ${size}px ${fam}`
    pen.fillStyle = ink
    pen.textAlign = 'center'
    pen.textBaseline = 'middle'
    const cx = leftX + availW * 0.5
    lines.forEach((l, i) => {
      pen.fillText(l, cx, H * 0.5 + (i - (lines.length - 1) / 2) * size * 1.06, availW)
    })
    return
  }

  // Fascia signboard or Civic Plaza archway header plaque
  pen.fillStyle = trim
  pen.fillRect(0, 0, W, H)

  // Subtle architectural recessed signboard face
  pen.fillStyle = bg
  pen.fillRect(6, 6, W - 12, H - 12)

  // Fine inner pinstripe frame
  pen.strokeStyle = accent
  pen.lineWidth = spec.kind === 'plaza' ? 3.5 : 2.5
  pen.strokeRect(13, 13, W - 26, H - 26)

  // Decorative corner accents for plazas & classic serif/retro fascia
  if (spec.kind === 'plaza' || font === 'serif' || font === 'retro') {
    pen.fillStyle = accent
    for (const [cx, cy] of [[18, 18], [W - 18, 18], [18, H - 18], [W - 18, H - 18]]) {
      pen.beginPath()
      pen.arc(cx, cy, 3.5, 0, Math.PI * 2)
      pen.fill()
    }
  }

  const hasBadge = spec.kind === 'plaza' || ['pizza', 'burger', 'coffee', 'ice_cream', 'books', 'florist', 'supermarket', 'grocery', 'corner_store', 'market', 'urgent_care'].includes(spec.category)
  if (hasBadge) {
    drawBadge(pen, spec.kind === 'plaza' ? 'plaza' : spec.category, 56, H * 0.5, 24, accent)
    if (spec.kind === 'plaza') drawBadge(pen, 'plaza', W - 56, H * 0.5, 24, accent)
  }

  const padL = hasBadge ? 96 : 30
  const padR = spec.kind === 'plaza' ? 96 : 30
  const availW = W - padL - padR
  const cx = padL + availW * 0.5
  const title = spec.title.toUpperCase()
  const sub = (spec.subtitle ?? '').trim().toUpperCase()
  const weight = font === 'serif' ? '700' : '800'
  let size = sub ? 44 : 56
  pen.font = `${weight} ${size}px ${fam}`
  const measured = Math.max(1, pen.measureText(title).width)
  size = Math.max(14, Math.min(size, size * (availW / measured)))
  pen.font = `${weight} ${size}px ${fam}`
  pen.fillStyle = ink
  pen.textAlign = 'center'
  pen.textBaseline = 'middle'
  pen.fillText(title, cx, sub ? H * 0.42 : H * 0.52, availW)

  if (sub) {
    let subSize = 18
    pen.font = `700 ${subSize}px system-ui, -apple-system, sans-serif`
    const sw = Math.max(1, pen.measureText(sub).width)
    subSize = Math.max(11, Math.min(subSize, subSize * ((availW * 0.92) / sw)))
    pen.font = `700 ${subSize}px system-ui, -apple-system, sans-serif`
    pen.fillStyle = accent
    pen.fillText(sub, cx, H * 0.76, availW * 0.92)
  }
}
