// A billboard's advertisement, set in type and drawn (#2450): its words as big as they fit, its colours, a line under
// them, the company's name, and one simple picture (`motif`) made of shapes. The sign worker (sign-words.ts) runs it
// on a canvas of its own; the page never does. The city's billboards show their real pictures (features/ad-boards.ts);
// this is what stands for one where a build has none or it does not come, and what a vacant board says. It carries no
// company's artwork: an ad is a few lines of data (games/voxels-world/places/sf/ad-boards/ads.ts).
//
// In `text`, `*words*` are in the second colour, `~words~` struck out, `[words]` on a label of the second colour and
// `{words}` in outline. A line break is kept; a line too long for the biggest letters is broken where they fit.

export type AdFont = 'sans' | 'black' | 'light' | 'serif' | 'mono' | 'hand'
export const MOTIFS = [
  // Behind the words.
  'dots', 'waves', 'grid', 'glow', 'rings', 'ruler', 'clouds', 'scene', 'frame', 'circuit', 'burst', 'edge', 'streaks', 'stars', 'dotwave',
  // Beside them: the words keep to the rest of the board.
  'sphere', 'panel', 'bars', 'chevron', 'blob', 'emoji', 'shapes', 'keys', 'bubble', 'cursors', 'card', 'apps', 'barbell', 'star', 'squares', 'ribbon',
] as const
export type Motif = (typeof MOTIFS)[number]
const BESIDE: ReadonlySet<Motif> = new Set(MOTIFS.slice(MOTIFS.indexOf('sphere')))

export interface AdArt {
  readonly text: string
  /** A smaller line under the words. */
  readonly small?: string
  /** One colour, or a wash of two from the upper left. */
  readonly ground: readonly string[]
  readonly ink: string
  /** The second colour: what `*`, `~` and `[ ]` are drawn in (the ink where not said). */
  readonly hi?: string
  readonly font?: AdFont
  /** The company's name, in its corner; `byGround` puts it on a label. */
  readonly by?: string
  readonly byInk?: string
  readonly byGround?: string
  readonly motif?: Motif
  readonly motifInk?: readonly string[]
  readonly emoji?: string
  /** A panel of lamps, lit of itself, where the others are vinyl under lamps. */
  readonly led?: boolean
}

type Pen = OffscreenCanvasRenderingContext2D
const FACE: Record<AdFont, string> = {
  sans: '800 100px "Helvetica Neue", Arial, sans-serif',
  black: '900 100px "Arial Black", "Helvetica Neue", Arial, sans-serif',
  light: '300 100px "Helvetica Neue", Arial, sans-serif',
  serif: '500 100px Georgia, "Times New Roman", serif',
  mono: '700 100px ui-monospace, Menlo, Consolas, "DejaVu Sans Mono", monospace',
  hand: '600 100px "Segoe Print", "Bradley Hand", "Comic Sans MS", cursive',
}
const at = (face: string, px: number) => face.replace('100px', `${px}px`)

type Look = '' | '*' | '~' | '[' | '{'
interface Word { text: string; look: Look }
/** The words of each line as written, with how each is drawn. */
export function wordsOf(text: string): Word[][] {
  let look: Look = ''
  return text.split('\n').map((line) => {
    const out: Word[] = []
    let word = ''
    const push = () => { if (word) out.push({ text: word, look }); word = '' }
    for (const ch of line) {
      if (ch === '*' || ch === '~') { push(); look = look === ch ? '' : ch }
      else if (ch === '[' || ch === '{') { push(); look = ch }
      else if (ch === ']' || ch === '}') { push(); look = '' }
      else if (ch === ' ') push()
      else word += ch
    }
    push()
    return out
  }).filter((l) => l.length)
}

/** Relative luminance of `#rrggbb`, 0 to 1. */
export function lumaOf(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16)
  return (0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
}

/** Lines of `widths` (each paragraph's words) broken to `room`, or null where one word is wider than it. */
export function broken(widths: readonly (readonly number[])[], space: number, room: number): number[][] | null {
  const lines: number[][] = []
  for (const para of widths) {
    let line: number[] = [], wide = 0
    for (let i = 0; i < para.length; i++) {
      if (para[i] > room) return null
      if (line.length && wide + space + para[i] > room) { lines.push(line); line = []; wide = 0 }
      wide += (line.length ? space : 0) + para[i]
      line.push(i)
    }
    lines.push(line)
  }
  return lines
}

const LEAD = 1.12

/** Draws `art` on the whole of a picture `w` x `h` pixels. */
export function paintAd(pen: Pen, w: number, h: number, art: AdArt) {
  const tall = h > w, beside = art.motif && BESIDE.has(art.motif)
  const wash = pen.createLinearGradient(0, 0, w, h)
  art.ground.forEach((c, i) => wash.addColorStop(art.ground.length > 1 ? i / (art.ground.length - 1) : 0, c))
  pen.fillStyle = wash
  pen.fillRect(0, 0, w, h)
  if (art.motif) {
    pen.save()
    // A picture beside the words has the right of a wide board and the foot of a tall one.
    const box = !beside ? [0, 0, w, h] as const : tall ? [0, h * 0.56, w, h * 0.32] as const : [w * 0.71, 0, w * 0.29, h] as const
    pen.beginPath(); pen.rect(box[0], box[1], box[2], box[3]); pen.clip()
    drawMotif(pen, art, box)
    pen.restore()
  }
  const pad = Math.min(w, h) * 0.09
  const byHigh = art.by ? (tall ? h * 0.055 : h * 0.115) : 0
  const wide = (beside && !tall ? w * 0.7 : w) - pad * 2
  const smallHigh = art.small ? (tall ? h * 0.038 : h * 0.09) : 0
  const foot = h - pad - (byHigh ? byHigh * 1.45 : 0)
  const low = beside && tall ? h * 0.54 : foot
  const centre = !beside && !tall
  const words = wordsOf(art.text)
  pen.textBaseline = 'alphabetic'
  if (words.length) {
    const face = FACE[art.font ?? 'sans'], room = low - pad - (smallHigh ? smallHigh * 1.5 : 0)
    pen.font = face
    const space = pen.measureText(' ').width, widths = words.map((l) => l.map((word) => pen.measureText(word.text).width))
    let px = 4, best: number[][] = widths.map((l) => l.map((_, i) => i)), high = Math.min(room, h * 0.62)
    for (let i = 0, lo = 4; i < 16; i++) {
      const mid = (lo + high) / 2, lines = broken(widths, space, (wide * 100) / mid)
      if (lines && lines.length * mid * LEAD <= room) { lo = px = mid; best = lines } else high = mid
    }
    pen.font = at(face, px)
    const scale = px / 100, hi = art.hi ?? art.ink
    const block = best.length * px * LEAD + (smallHigh ? smallHigh * 1.5 : 0)
    let y = pad + Math.max(0, (low - pad - block) / 2) + px * 0.92, para = 0, seen = 0
    for (const line of best) {
      while (seen >= words[para].length) { para++; seen = 0 }
      const mine = line.map((i) => ({ ...words[para][i], wide: widths[para][i] * scale }))
      seen += line.length
      const total = mine.reduce((s, m) => s + m.wide, 0) + (mine.length - 1) * space * scale
      let x = centre || tall ? pad + (wide - total) / 2 : pad
      mine.forEach((m, i) => {
        const next = mine[i + 1], join = next?.look === m.look && m.look !== '' && m.look !== '*' ? space * scale : 0
        if (m.look === '[') {
          pen.fillStyle = hi
          pen.fillRect(x - px * 0.1, y - px * 0.86, m.wide + px * 0.2 + join, px * 1.08)
          pen.fillStyle = lumaOf(hi) > 0.5 ? '#0b0b0d' : '#ffffff'
          pen.fillText(m.text, x, y)
        } else if (m.look === '{') {
          pen.strokeStyle = art.ink; pen.lineWidth = Math.max(1, px * 0.022); pen.lineJoin = 'round'
          pen.strokeText(m.text, x, y)
        } else {
          pen.fillStyle = m.look === '*' ? hi : art.ink
          pen.fillText(m.text, x, y)
          if (m.look === '~') { pen.fillStyle = hi === art.ink ? '#e5261b' : hi; pen.fillRect(x - px * 0.04, y - px * 0.36, m.wide + px * 0.08 + join, Math.max(1, px * 0.1)) }
        }
        x += m.wide + space * scale
      })
      y += px * LEAD
    }
    if (art.small) {
      pen.fillStyle = art.ink
      pen.globalAlpha = 0.82
      line(pen, art.small, centre || tall ? w / 2 : pad, y - px * 0.92 + smallHigh * 1.25, smallHigh, centre || tall ? w - pad * 2 : wide, centre || tall ? 'center' : 'left')
      pen.globalAlpha = 1
    }
  }
  if (art.by) {
    // The name alone is the ad where it says nothing else.
    const px = words.length ? byHigh : tall ? h * 0.1 : h * 0.3
    pen.font = `800 ${px}px "Helvetica Neue", Arial, sans-serif`
    const wideBy = Math.min(pen.measureText(art.by).width, w - pad * 2)
    const x = !words.length || tall ? (w - wideBy) / 2 : beside ? pad : w - pad - wideBy, y = words.length ? h - pad * 0.95 : h / 2 + px * 0.36
    if (art.byGround) { pen.fillStyle = art.byGround; pen.fillRect(x - px * 0.4, y - px * 1.05, wideBy + px * 0.8, px * 1.42) }
    pen.fillStyle = art.byInk ?? (art.byGround ? '#0b0b0d' : art.ink)
    pen.textAlign = 'left'
    pen.fillText(art.by, x, y, wideBy)
  }
}

function line(pen: Pen, text: string, x: number, y: number, px: number, room: number, align: CanvasTextAlign) {
  pen.font = `600 ${px}px "Helvetica Neue", Arial, sans-serif`
  const wide = pen.measureText(text).width
  if (wide > room) pen.font = `600 ${(px * room) / wide}px "Helvetica Neue", Arial, sans-serif`
  pen.textAlign = align
  pen.fillText(text, x, y)
  pen.textAlign = 'left'
}

function drawMotif(pen: Pen, art: AdArt, [x, y, w, h]: readonly [number, number, number, number]) {
  const ink = art.motifInk ?? [art.hi ?? art.ink], c = (i: number) => ink[i % ink.length]
  const mx = x + w / 2, my = y + h / 2, r = Math.min(w, h) * 0.38
  // The same picture for the same ad on every page.
  let seed = 7
  for (const ch of art.text + (art.by ?? '')) seed = (Math.imul(seed, 31) + ch.codePointAt(0)!) >>> 0
  const rand = () => { seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0; return ((seed ^ (seed >>> 13)) >>> 0) / 4294967296 }
  const disc = (px: number, py: number, pr: number, fill: string | CanvasGradient) => { pen.fillStyle = fill; pen.beginPath(); pen.arc(px, py, Math.max(0.5, pr), 0, 7); pen.fill() }
  const glow = (px: number, py: number, pr: number, colour: string) => { const g = pen.createRadialGradient(px, py, 0, px, py, pr); g.addColorStop(0, colour); g.addColorStop(1, `${colour}00`); pen.fillStyle = g; pen.fillRect(x, y, w, h) }
  const slab = (px: number, py: number, pw: number, ph: number, pr: number, fill: string) => { pen.fillStyle = fill; pen.beginPath(); pen.roundRect(px, py, pw, ph, pr); pen.fill() }
  switch (art.motif) {
    case 'dots': { const step = h / 9; for (let j = 0; j < 9; j++) for (let i = 0; i * step < w; i++) disc((i + 0.5) * step, (j + 0.5) * step, step * 0.09 * (0.4 + Math.abs(i * step - w / 2) / w * 3), c(i + j)); break }
    case 'dotwave': { const step = h / 22; for (let i = 0; i * step < w; i++) for (let j = 0; j < 9; j++) { const u = i * step / w; disc(i * step, h * (0.94 - 0.28 * u * u - 0.12 * Math.sin(u * 9)) + j * step * 1.15, step * 0.24, c(0)) } break }
    case 'waves': for (let k = 0; k < 7; k++) { pen.strokeStyle = c(k); pen.globalAlpha = 0.5; pen.lineWidth = h * 0.035; pen.beginPath(); for (let i = 0; i <= 40; i++) pen.lineTo((i / 40) * w, h * (0.62 + k * 0.07 + 0.13 * Math.sin(i / 6 + k * 0.5))); pen.stroke() } pen.globalAlpha = 1; break
    case 'grid': { pen.strokeStyle = c(0); pen.lineWidth = Math.max(1, h * 0.007); const step = h / 6; pen.beginPath(); for (let i = 1; i * step < w; i++) { pen.moveTo(i * step, 0); pen.lineTo(i * step, h) } for (let j = 1; j < 6; j++) { pen.moveTo(0, j * step); pen.lineTo(w, j * step) } pen.stroke(); break }
    case 'glow': glow(w * 0.8, h * 1.1, h * 1.5, c(0)); break
    case 'rings': pen.strokeStyle = c(0); pen.lineWidth = h * 0.02; for (let k = 1; k < 9; k++) { pen.globalAlpha = 0.6 - k * 0.05; pen.beginPath(); pen.arc(w * 0.86, h * 0.5, k * h * 0.16, 0, 7); pen.stroke() } pen.globalAlpha = 1; break
    case 'ruler': pen.fillStyle = c(0); for (let i = 0; i < 80; i++) pen.fillRect((i / 80) * w, 0, Math.max(1, h * 0.012), h * (i % 10 === 0 ? 0.16 : i % 5 === 0 ? 0.11 : 0.06)); break
    // (Clear of the corner the maker's name is in.)
    case 'clouds': for (let k = 0; k < 16; k++) { const px = rand() * w * 0.8, py = h * (0.92 + rand() * 0.2); disc(px, py, h * (0.1 + rand() * 0.12), c(k)) } break
    case 'scene': {
      disc(w * 0.82, h * 0.42, h * 0.16, c(0))
      for (let k = 1; k < 3; k++) { pen.fillStyle = c(k); pen.beginPath(); pen.moveTo(0, h); for (let i = 0; i <= 30; i++) pen.lineTo((i / 30) * w, h * (0.52 + k * 0.14 - 0.1 * Math.sin(i / 4 + k * 2) - 0.05 * Math.sin(i * 0.9 + k))); pen.lineTo(w, h); pen.fill() }
      break
    }
    case 'frame': pen.strokeStyle = c(0); pen.lineWidth = Math.min(w, h) * 0.04; pen.strokeRect(pen.lineWidth, pen.lineWidth, w - pen.lineWidth * 2, h - pen.lineWidth * 2); break
    case 'circuit': pen.lineWidth = Math.max(1, h * 0.01); for (let k = 0; k < 26; k++) { let px = rand() * w, py = rand() * h; pen.strokeStyle = c(k); pen.globalAlpha = 0.7; pen.beginPath(); pen.moveTo(px, py); for (let s = 0; s < 4; s++) { if (s % 2) py += (rand() - 0.5) * h * 0.5; else px += (rand() - 0.5) * w * 0.2; pen.lineTo(px, py) } pen.stroke(); disc(px, py, h * 0.02, c(k)) } pen.globalAlpha = 1; break
    case 'burst': glow(w * 0.84, h * 0.4, h * 0.75, c(0)); pen.lineWidth = Math.max(1, h * 0.012); for (let k = 0; k < 40; k++) { const a = rand() * 6.283, l = h * (0.25 + rand() * 0.45); pen.strokeStyle = c(k); pen.beginPath(); pen.moveTo(w * 0.84 + Math.cos(a) * l * 0.3, h * 0.4 + Math.sin(a) * l * 0.3); pen.lineTo(w * 0.84 + Math.cos(a) * l, h * 0.4 + Math.sin(a) * l); pen.stroke() } break
    case 'edge': ink.forEach((colour, i) => { const g = pen.createLinearGradient((i / ink.length) * w, 0, ((i + 1) / ink.length) * w, 0); g.addColorStop(0, colour); g.addColorStop(1, c(i + 1)); pen.fillStyle = g; pen.fillRect((i / ink.length) * w - 1, h * 0.94, w / ink.length + 2, h * 0.06) }); break
    case 'streaks': for (let k = 0; k < 40; k++) { pen.globalAlpha = 0.15 + rand() * 0.4; pen.fillStyle = c(k); pen.fillRect(rand() * w, rand() * h, w * (0.05 + rand() * 0.2), Math.max(1, h * 0.012)) } pen.globalAlpha = 1; break
    case 'stars': for (let k = 0; k < 90; k++) disc(rand() * w, rand() * h, h * (0.004 + rand() * 0.008), c(k)); break
    case 'sphere': { const g = pen.createRadialGradient(mx - r * 0.4, my - r * 0.4, r * 0.1, mx, my, r); g.addColorStop(0, c(1)); g.addColorStop(1, c(0)); disc(mx, my, r, g); break }
    case 'panel': { const g = pen.createLinearGradient(x, y, x + w, y + h); g.addColorStop(0, c(0)); g.addColorStop(1, c(1)); pen.fillStyle = g; pen.fillRect(x, y, w, h); pen.globalAlpha = 0.18; for (let k = 0; k < 4; k++) disc(x + w * (0.2 + k * 0.25), y + h * (0.9 - k * 0.2), r * 0.9, '#ffffff'); pen.globalAlpha = 1; break }
    case 'bars': for (let k = 0; k < 7; k++) slab(x + w * 0.1 + (k * w * 0.8) / 7, y + h * (0.86 - 0.1 * ((k * 3) % 7) - 0.12), (w * 0.8) / 11, h * (0.1 * ((k * 3) % 7) + 0.12), 2, c(k)); break
    case 'chevron': for (let k = 0; k < 2; k++) { pen.strokeStyle = c(k); pen.lineWidth = r * 0.36; pen.beginPath(); pen.moveTo(mx - r * 0.9 + k * r * 0.8, my - r); pen.lineTo(mx + k * r * 0.8, my); pen.lineTo(mx - r * 0.9 + k * r * 0.8, my + r); pen.stroke() } break
    case 'blob': for (let k = 0; k < ink.length; k++) glow(mx + (k - 0.5) * r * 0.6, my + (k - 0.5) * r * 0.4, r * 1.1, c(k)); break
    case 'emoji': { const marks = art.emoji ?? '✨'; pen.font = `${r * 1.9}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`; pen.textAlign = 'center'; pen.textBaseline = 'middle'; pen.fillStyle = art.ink; pen.fillText(marks, mx, my, w * 0.94); pen.textAlign = 'left'; break }
    case 'shapes': [[-0.55, -0.55], [0.55, -0.55], [-0.55, 0.55], [0.55, 0.55]].forEach(([i, j], k) => k % 3 === 0 ? disc(mx + i * r, my + j * r, r * 0.5, c(k)) : slab(mx + i * r - r * 0.5, my + j * r - r * 0.5, r, r, k === 1 ? r * 0.2 : r * 0.5, c(k))); break
    case 'keys': pen.globalAlpha = 0.4; glow(mx, my, r * 2, c(0)); for (let j = 0; j < 3; j++) for (let i = 0; i < 4; i++) { const s = Math.min(w / 5, h / 4); pen.globalAlpha = 0.35 + 0.65 * rand(); slab(mx + (i - 2) * s * 1.12, my + (j - 1.5) * s * 1.12, s, s, s * 0.2, c(i + j)) } pen.globalAlpha = 1; break
    case 'bubble': slab(mx - r * 1.1, my - r * 0.75, r * 2.2, r * 1.3, r * 0.4, c(0)); pen.beginPath(); pen.moveTo(mx - r * 0.6, my + r * 0.4); pen.lineTo(mx - r * 0.8, my + r); pen.lineTo(mx, my + r * 0.4); pen.fill(); for (let k = -1; k < 2; k++) disc(mx + k * r * 0.5, my - r * 0.1, r * 0.13, art.ink); break
    case 'cursors': for (let k = 0; k < 5; k++) { const px = x + w * (0.12 + rand() * 0.7), py = y + h * (0.12 + k * 0.16), s = r * 0.34; pen.fillStyle = c(k); pen.beginPath(); pen.moveTo(px, py); pen.lineTo(px + s, py + s * 0.55); pen.lineTo(px + s * 0.45, py + s * 0.65); pen.lineTo(px + s * 0.2, py + s * 1.1); pen.fill() } break
    case 'card': slab(mx - r * 1.2, my - r * 0.95, r * 2.4, r * 1.9, r * 0.12, c(0)); for (let k = 0; k < 4; k++) { disc(mx - r * 0.95, my - r * 0.62 + k * r * 0.42, r * 0.09, c(1)); slab(mx - r * 0.75, my - r * 0.68 + k * r * 0.42, r * (1.7 - (k % 3) * 0.4), r * 0.12, 2, c(2)) } break
    case 'apps': for (let j = 0; j < 2; j++) for (let i = 0; i < 3; i++) { const s = Math.min(w / 4, h / 3); slab(mx + (i - 1.5) * s * 1.2 + s * 0.1, my + (j - 1) * s * 1.2 + s * 0.1, s, s, s * 0.24, c(j * 3 + i)) } break
    case 'barbell': pen.fillStyle = c(0); pen.fillRect(mx - r * 1.2, my - r * 0.06, r * 2.4, r * 0.12); for (const s of [-1, 1]) { slab(mx + s * r * 0.95 - r * 0.1, my - r * 0.75, r * 0.2, r * 1.5, 3, c(1)); slab(mx + s * r * 0.7 - r * 0.08, my - r * 0.5, r * 0.16, r, 3, c(0)) } break
    case 'star': pen.fillStyle = c(0); pen.beginPath(); for (let k = 0; k < 10; k++) { const a = -Math.PI / 2 + (k * Math.PI) / 5, d = k % 2 ? r * 0.42 : r; pen.lineTo(mx + Math.cos(a) * d, my + Math.sin(a) * d) } pen.fill(); break
    case 'squares': for (let k = 0; k < 14; k++) { const s = r * (0.2 + rand() * 0.4); pen.globalAlpha = 0.55 + rand() * 0.45; pen.fillStyle = c(k); pen.fillRect(x + rand() * (w - s), y + rand() * (h - s), s, s) } pen.globalAlpha = 1; break
    case 'ribbon': pen.lineWidth = r * 0.36; for (let k = 0; k < 2; k++) { pen.strokeStyle = c(k); pen.beginPath(); for (let i = 0; i <= 24; i++) pen.lineTo(x + (i / 24) * w, my + r * 0.7 * Math.sin(i / 4 + k * 3.14)); pen.stroke() } break
  }
}
