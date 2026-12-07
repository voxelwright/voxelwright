// A neon blade sign (#429, boards.ts `neon`): the way into the realm as an old picture palace says it is open. A tall
// enamel blade with its words stacked down it in neon letters, a jewel at its point, and over its top a big arched
// arrow lined with running bulbs, its own word along its arch and its head pointing down into the blade. Drawn here
// with the 2D canvas, as a picture the realm shows lit of itself (screens.ts), so that it keeps its tubes, bulbs and
// ornament from the park a kilometre off, where cells could not.
//
// Its letters are tubes bent to a skeleton, as a sign-maker bends glass: each stroke of a letter is a channel on the
// enamel, a tube round its edge, and a tube down its middle. The blade's tubes round its letters and its edges burn
// cyan, and the tubes down its letters' middles red when they are lit; their glass is dark when they are not. The
// arrow is red enamel in a cyan tube, its bulbs gold and its word a warm white.
//
// The blade's chase (`chase`) is the Castro Theatre's, on Castro Street: the letters' edges alone, then the whole
// word red twice, then red letter by letter from the top, held, and back to the edges alone. The arrow's word lights a
// letter at a time and blinks, and its bulbs run along it to its head, two lit in three. Hovered, focused or asked
// (`hot`) every letter burns and the bulbs run faster.

type Pen = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

/** A letter's skeleton: how wide its strokes' middles span (em, a capital's skeleton is 1 tall) and each stroke as a line of points. */
interface Glyph { w: number; strokes: number[][] }

/** Points round an ellipse from `a0` to `a1` degrees (0 right, 90 down), the end points included. */
const arc = (cx: number, cy: number, rx: number, ry: number, a0: number, a1: number): number[] => {
  const n = Math.max(4, Math.ceil(Math.abs(a1 - a0) / 12)), out: number[] = []
  for (let i = 0; i <= n; i++) { const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180; out.push(cx + rx * Math.cos(a), cy + ry * Math.sin(a)) }
  return out
}
const R = 0.27
/** The bowl of a P, R or B: from the stem at `top` out round to the stem at `bottom`. */
const bowl = (top: number, bottom: number, reach: number) => { const r = (bottom - top) / 2; return [0, top, reach - r, top, ...arc(reach - r, top + r, r, r, -90, 90), reach - r, bottom, 0, bottom] }
/** An O as a sign's tube is bent: straight sides and round ends. */
const ring = (w: number) => [...arc(w / 2, R, w / 2, R, 180, 360), ...arc(w / 2, 1 - R, w / 2, R, 0, 180), 0, R]

const GLYPHS: Record<string, Glyph> = {
  A: { w: 0.6, strokes: [[0, 1, 0.22, 0, 0.38, 0, 0.6, 1], [0.08, 0.64, 0.52, 0.64]] },
  B: { w: 0.56, strokes: [[0, 0, 0, 1], bowl(0, 0.48, 0.5), bowl(0.48, 1, 0.56)] },
  C: { w: 0.56, strokes: [[...arc(0.28, R, 0.28, R, -12, -180), ...arc(0.28, 1 - R, 0.28, R, 180, 12)]] },
  D: { w: 0.56, strokes: [[0, 0, 0, 1, 0.24, 1, ...arc(0.24, 1 - 0.32, 0.32, 0.32, 90, 0), ...arc(0.24, 0.32, 0.32, 0.32, 0, -90), 0, 0]] },
  E: { w: 0.5, strokes: [[0.5, 0, 0, 0, 0, 1, 0.5, 1], [0, 0.5, 0.4, 0.5]] },
  F: { w: 0.5, strokes: [[0.5, 0, 0, 0, 0, 1], [0, 0.5, 0.4, 0.5]] },
  G: { w: 0.56, strokes: [[...arc(0.28, R, 0.28, R, -12, -180), ...arc(0.28, 1 - R, 0.28, R, 180, 0), 0.56, 0.55, 0.32, 0.55]] },
  H: { w: 0.56, strokes: [[0, 0, 0, 1], [0.56, 0, 0.56, 1], [0, 0.5, 0.56, 0.5]] },
  I: { w: 0, strokes: [[0, 0, 0, 1]] },
  J: { w: 0.5, strokes: [[0.5, 0, 0.5, 1 - 0.25, ...arc(0.25, 1 - 0.25, 0.25, 0.25, 0, 180), 0, 0.62]] },
  K: { w: 0.56, strokes: [[0, 0, 0, 1], [0.56, 0, 0, 0.62], [0.2, 0.44, 0.56, 1]] },
  L: { w: 0.48, strokes: [[0, 0, 0, 1, 0.48, 1]] },
  M: { w: 0.72, strokes: [[0, 1, 0, 0, 0.36, 0.62, 0.72, 0, 0.72, 1]] },
  N: { w: 0.56, strokes: [[0, 1, 0, 0, 0.56, 1, 0.56, 0]] },
  O: { w: 0.56, strokes: [ring(0.56)] },
  P: { w: 0.56, strokes: [[0, 1, 0, 0], bowl(0, 0.54, 0.56)] },
  Q: { w: 0.56, strokes: [ring(0.56), [0.34, 0.74, 0.62, 1.06]] },
  R: { w: 0.56, strokes: [[0, 1, 0, 0], bowl(0, 0.52, 0.56), [0.24, 0.52, 0.56, 1]] },
  S: { w: 0.54, strokes: [[...arc(0.27, 0.25, 0.27, 0.25, -14, -270), ...arc(0.27, 0.75, 0.27, 0.25, -90, 166)]] },
  T: { w: 0.56, strokes: [[0, 0, 0.56, 0], [0.28, 0, 0.28, 1]] },
  U: { w: 0.56, strokes: [[0, 0, 0, 1 - R, ...arc(0.28, 1 - R, 0.28, R, 180, 0), 0.56, 0]] },
  V: { w: 0.6, strokes: [[0, 0, 0.3, 1, 0.6, 0]] },
  W: { w: 0.76, strokes: [[0, 0, 0.18, 1, 0.38, 0.36, 0.58, 1, 0.76, 0]] },
  X: { w: 0.56, strokes: [[0, 0, 0.56, 1], [0.56, 0, 0, 1]] },
  Y: { w: 0.6, strokes: [[0, 0, 0.3, 0.52, 0.6, 0], [0.3, 0.52, 0.3, 1]] },
  Z: { w: 0.54, strokes: [[0, 0, 0.54, 0, 0, 1, 0.54, 1]] },
  '!': { w: 0, strokes: [[0, 0, 0, 0.66], [0, 1, 0, 1]] },
  '·': { w: 0, strokes: [[0, 0.5, 0, 0.5]] },
}
/** What a neon sign can say: capitals it has a skeleton for, anything else a space. */
export const neonText = (text: string) => [...text.toUpperCase()].map((c) => (c in GLYPHS ? c : ' ')).join('')

/** A sign: the word along its arrow (none: no arrow), and the words stacked down its blade. */
export interface Blade { arrow: string; word: string }
/** What a sign's text says: with two lines, its first the arrow's and its second the blade's; with one, the blade's alone. */
export const bladeOf = (text: string): Blade => {
  const lines = text.split('\n').map((l) => neonText(l.trim()).replace(/ +/g, ' ').trim()), [arrow, word] = lines.length > 1 ? lines : ['', lines[0]]
  return { arrow: arrow.replace(/ /g, '').slice(0, 6), word: word.slice(0, 12) || 'PLAY' }
}

// Its parts, in widths of the blade (B), from the middle of the blade's top: a letter's cell down the blade and a
// space's, the blade's ends past its letters, its point; the cap on its top; the arrow's arch (the radius of its
// middle and how wide its band is), its head (how long and how wide for the band), and where its tail starts (degrees,
// 0 right and 90 down). Its head's tip rests on the cap.
const CELL = 0.92, SPACE_CELL = 0.38, END = 0.2, POINT = 0.72
/** How wide the blade is (B is a letter's measure: the blade is wider, for wider, bolder letters), the cap on its top
 * (a half round as wide as it), and how far its steel brackets reach out from its back edge to the wall it hangs on. */
const BLADE = 1.3, CAP = BLADE / 2, BRACKET = 0.32
/** How much wider than tall the blade's letters are drawn than their skeletons, and how bold. */
const STRETCH = 1.3, BOLD = 0.3
const ARCH = 1.34, BAND = 1.12, HEAD = 0.9, HEAD_WIDE = 1.6, TAIL = 168
/** The middle of the arrow's arch: its head ends straight over the blade's middle. */
const archMiddle = (): [number, number] => [-ARCH, -CAP - HEAD - 0.04]
/** How long the blade is, its top to where its point begins. */
const bladeLong = (b: Blade) => 2 * END + [...b.word].reduce((n, c) => n + (c === ' ' ? SPACE_CELL : CELL), 0)
/** How far the sign reaches left of the blade's middle, right of it, above its top and below it. */
const measure = (b: Blade) => {
  const [, ay] = archMiddle(), outer = ARCH + BAND / 2
  return b.arrow
    ? { left: ARCH + outer, right: Math.max(BLADE / 2 + 0.04 + BRACKET, (HEAD_WIDE * BAND) / 2 + 0.03), top: -(ay - outer) + 0.02, bottom: bladeLong(b) + POINT }
    : { left: BLADE / 2 + 0.2, right: BLADE / 2 + 0.04 + BRACKET, top: CAP + 0.05, bottom: bladeLong(b) + POINT }
}
/** How wide a sign's picture is for how tall it is. */
export const bladeWide = (b: Blade) => { const m = measure(b); return (m.left + m.right) / (m.top + m.bottom) }
/**
 * The parts of its picture that are the sign (the rest is clear), each [u0, v0, u1, v1]: across from its left edge and up
 * from its point, as shares of the picture. A click on the clear rest of it is on whatever is behind.
 */
export const bladeParts = (b: Blade): [number, number, number, number][] => {
  const m = measure(b), W = m.left + m.right, H = m.top + m.bottom, blade: [number, number, number, number] = [(m.left - BLADE / 2 - 0.05) / W, 0, (m.left + BLADE / 2 + 0.05) / W, (m.bottom + CAP) / H]
  return b.arrow ? [blade, [0, (m.bottom + CAP + 0.04) / H, 1, 1]] : [blade]
}
/** How tall a letter down its blade is, as a share of the whole sign's height. */
export const bladeCap = (b: Blade) => { const m = measure(b); return (0.62 * (1 + BOLD)) / (m.top + m.bottom) }
/** Where across its picture the blade's middle is, from its left edge (0) to its right (1): its point is there. */
export const bladeAt = (b: Blade) => { const m = measure(b); return m.left / (m.left + m.right) }
/**
 * Where the blade's glowing tubes and arrow sit in shares of the sign's height (`high`), measured up from its point,
 * plus the arrow's horizontal offset from the blade's middle along `right` (negative: to the arrow's side).
 */
export const bladeLightSpan = (b: Blade): { y0: number; y1: number; arrow: [number, number] | null } => {
  const m = measure(b), H = m.top + m.bottom, [ax, ay] = archMiddle()
  // Blade tubes run from just above the point (y = bottom - POINT) up to the cap's top (y = -CAP).
  const y0 = (POINT + END * 0.5) / H
  const y1 = (m.bottom + CAP * 0.85) / H
  // Arrow arch + running bulbs sit centred above and slightly to the left (-right) of the blade cap.
  const arrow: [number, number] | null = b.arrow ? [(ax * 0.45) / H, (m.bottom - ay + ARCH * 0.30) / H] : null
  return { y0, y1, arrow }
}

/** A neon blade sign's wall-wash emitter in world cells (#429, matches `march.ts` `NeonLight`). */
export interface BladeLight {
  from: [number, number, number]
  span: number
  range: number
  dHalf: number
  cyan: [number, number, number]
  red: [number, number, number]
  mask: number
  letters: number
  top: [number, number, number]
  topPower: number
}

/** Linear RGB radiance of the sign's tubes on nearby facades at full night (`night = 1`), before distance attenuation. */
const WASH_CYAN: readonly [number, number, number] = [0.04 * 12.0, 0.86 * 12.0, 1.0 * 12.0]
const WASH_RED: readonly [number, number, number] = [1.0 * 9.5, 0.03 * 9.5, 0.015 * 9.5]
const WASH_TOP = 5.0

/**
 * Builds the wall-wash light emitter for a neon sign from its world box (`middle`, `right`, `wide`, `high` in 10 cm
 * cells) and current lighting state (`lit`). Returns null when off (`lit.night <= 0`).
 */
export function neonEmitter(
  sh: { middle: readonly [number, number, number]; right: readonly [number, number, number]; wide: number; high: number },
  b: Blade,
  lit: Pick<Lit, 'fill' | 'arrow' | 'night' | 'hot'>,
): BladeLight | null {
  if (lit.night <= 0 || sh.high <= 0) return null
  const sp = bladeLightSpan(b), u = bladeAt(b)
  const bx = sh.middle[0] + sh.right[0] * (u - 0.5) * sh.wide
  const bz = sh.middle[2] + sh.right[2] * (u - 0.5) * sh.wide
  const yPoint = sh.middle[1] - sh.high / 2
  const boost = lit.night * (1 + 0.15 * Math.max(0, Math.min(1, lit.hot)))
  const n = Math.min(31, lit.fill.length)
  let mask = 0
  for (let i = 0; i < n; i++) if (lit.fill[i] > 0.5) mask |= 1 << i
  const arrowOn = lit.arrow.length ? lit.arrow.reduce((s, v) => s + (v > 0.5 ? 1 : 0), 0) / lit.arrow.length : 0
  const top: [number, number, number] = sp.arrow
    ? [bx + sh.right[0] * sp.arrow[0] * sh.high, yPoint + sp.arrow[1] * sh.high, bz + sh.right[2] * sp.arrow[0] * sh.high]
    : [bx, yPoint + sp.y1 * sh.high, bz]
  return {
    from: [bx, yPoint + sp.y0 * sh.high, bz],
    span: (sp.y1 - sp.y0) * sh.high,
    range: sh.high * 0.45,
    dHalf: sh.high * 0.06,
    cyan: [WASH_CYAN[0] * boost, WASH_CYAN[1] * boost, WASH_CYAN[2] * boost],
    red: [WASH_RED[0] * boost, WASH_RED[1] * boost, WASH_RED[2] * boost],
    mask: mask >>> 0,
    letters: n,
    top,
    topPower: sp.arrow ? WASH_TOP * boost * (0.55 + 0.45 * arrowOn) : 0,
  }
}

/** Each letter down the blade: where its cell's top and bottom are, in widths of the blade down from the blade's top. */
const bladeCells = (b: Blade) => {
  const out: { c: string; y0: number; y1: number }[] = []
  let y = END
  for (const c of b.word) { if (c === ' ') { y += SPACE_CELL; continue } out.push({ c, y0: y, y1: y + CELL }); y += CELL }
  return out
}
/** The arrow's word: each letter, the radius its middle is on, its angle round the arch's middle and how far round it reaches either side (radians). */
const ARROW_EM = 0.5, ARROW_MID = ARCH - 0.05
const arrowLetters = (b: Blade) => {
  const em = ARROW_EM, gap = 0.3 * em, letters = [...b.arrow].filter((c) => GLYPHS[c])
  const wide = letters.reduce((s, c) => s + GLYPHS[c].w * em + gap + 0.27 * em, 0) - gap
  let s = -wide / 2
  return letters.map((c) => { const span = GLYPHS[c].w * em + 0.27 * em, a = rad((TAIL + 360) / 2 + 4) + (s + span / 2) / ARROW_MID; s += span + gap; return { c, a, half: (span / 2 + gap / 2) / ARROW_MID } })
}

/** How it is lit now: each of the blade's letters' red and each of the arrow's letters' light (0 to 1), where the bulbs' run is, how far it is night (0 to 1) and how far it is hovered or asked (0 to 1). */
export interface Lit { fill: number[]; arrow: number[]; bulbs: number; night: number; hot: number }

/** One round of the blade's chase, and of the arrow's word, seconds. */
export const ROUND = 8.4, ARROW_ROUND = 3.6
/**
 * The chase at a time (seconds): what each letter's light is and where the bulbs' run is. Quantised to its steps,
 * so that a picture is painted again only when one of them changes (`key`).
 */
export function chase(t: number, b: Blade, hot = 0, still = false): Omit<Lit, 'night' | 'hot'> & { key: string } {
  const n = [...b.word].filter((c) => c !== ' ').length, m = b.arrow.length
  const bulbs = still ? 0 : Math.floor(t * (hot > 0.5 ? 10 : 6)) % 3
  let fill: number[], arrow: number[]
  const u = ((t % ROUND) + ROUND) % ROUND, v = ((t % ARROW_ROUND) + ARROW_ROUND) % ARROW_ROUND
  if (still || hot > 0.5) { fill = Array(n).fill(1); arrow = Array(m).fill(1) }
  else {
    // The blade: edges alone; the words red, out, red, out; letter by letter from the top; held; out.
    if (u < 1.2) fill = Array(n).fill(0)
    else if (u < 2.4) fill = Array(n).fill(Math.floor((u - 1.2) / 0.3) % 2 ? 0 : 1)
    else if (u < 2.8) fill = Array(n).fill(0)
    else if (u < 2.8 + 0.32 * n) fill = Array.from({ length: n }, (_, i) => (u >= 2.8 + 0.32 * i ? 1 : 0))
    else if (u < ROUND - 0.8) fill = Array(n).fill(1)
    else fill = Array(n).fill(0)
    // The arrow's word: a letter at a time, held, out and on twice, held.
    if (v < 0.35 * m) arrow = Array.from({ length: m }, (_, i) => (v >= 0.35 * i ? 1 : 0))
    else if (v < 0.35 * m + 0.6) arrow = Array(m).fill(1)
    else if (v < 0.35 * m + 1.4) arrow = Array(m).fill(Math.floor((v - 0.35 * m - 0.6) / 0.2) % 2 ? 1 : 0)
    else arrow = Array(m).fill(1)
  }
  return { fill, arrow, bulbs, key: `${fill.join('')}${arrow.join('')}${bulbs}` }
}

// Its colours. The enamel by day and by night (lit only by its own tubes), the tubes burning and their glass unlit.
const CYAN = '#3ff2ff', CYAN_CORE = '#e8ffff'
const RED = '#ff2346', RED_CORE = '#ffd9df'
const WARM = '#fff1c9', GOLD = '#ffc54d', GOLD_GLASS = '#6b5531'
const mix = (a: string, b: string, t: number) => {
  const p = (s: string) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16))
  const x = p(a), y = p(b)
  return `#${x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('')}`
}
const rad = (deg: number) => (deg * Math.PI) / 180

/**
 * Paints the sign over the whole of a picture `w` by `h` (clear round it), lit as `lit` says: its blade's middle
 * `bladeAt` across it, its arrow over it to the left.
 */
export function paintBlade(pen: Pen, w: number, h: number, b: Blade, lit: Lit): void {
  pen.clearRect(0, 0, w, h)
  const m = measure(b), B = Math.min(h / (m.top + m.bottom), w / (m.left + m.right)), night = lit.night
  // Its own frame: B a unit, the blade's middle at x 0 and its top at y 0.
  const X = (x: number) => m.left * B + x * B, Y = (y: number) => m.top * B + y * B
  // A tube's width: bold enough to read as glowing glass from a kilometre away at scale 0.75.
  const tube = Math.max(1.85, B * 0.055)
  const enamel = mix('#efe4c6', '#1c2a33', night), rim = mix('#3a3e45', '#141618', night), red = mix('#c81e32', '#64101c', night), steel = mix('#4a5059', '#1b1e23', night)
  const glowing = night > 0.15 && B > 18
  const line = (p: number[]) => { pen.beginPath(); pen.moveTo(p[0], p[1]); for (let i = 2; i < p.length; i += 2) pen.lineTo(p[i], p[i + 1]); if (p.length === 2) pen.lineTo(p[0] + 0.01, p[1]); pen.stroke() }
  const fill = (p: number[], color: string) => { pen.fillStyle = color; pen.beginPath(); pen.moveTo(p[0], p[1]); for (let i = 2; i < p.length; i += 2) pen.lineTo(p[i], p[i + 1]); pen.closePath(); pen.fill() }
  /** A stroked line of points as a tube: its colour, a hot core when it burns, and a glow on the enamel by night. */
  // (Its glow is laid only over what is already there: the picture is cut where it is less than half there
  // (screens.ts), and a glow out in the air would be a hard ring of colour. The halo in the air is the bloom's.)
  const neon = (pts: number[][], width: number, color: string, core: string | null, burn: number) => {
    pen.save()
    pen.lineCap = 'round'; pen.lineJoin = 'round'
    pen.strokeStyle = color; pen.lineWidth = width
    if (glowing && burn > 0) { pen.save(); pen.globalCompositeOperation = 'source-atop'; pen.shadowColor = color; pen.shadowBlur = width * 3.2 * burn * night; for (const p of pts) line(p); pen.restore() }
    for (const p of pts) line(p)
    if (core && burn > 0 && width >= 2.4) { pen.strokeStyle = core; pen.lineWidth = width * 0.36; pen.globalAlpha = burn; for (const p of pts) line(p) }
    pen.restore()
  }
  /** A bulb or a ball: a disc, with its glow on what is under it. */
  const bulb = (x: number, y: number, r: number, color: string, on: boolean) => {
    pen.save()
    pen.fillStyle = color
    if (glowing && on) { pen.save(); pen.globalCompositeOperation = 'source-atop'; pen.shadowColor = color; pen.shadowBlur = r * 3 * night; pen.beginPath(); pen.arc(x, y, r, 0, Math.PI * 2); pen.fill(); pen.restore() }
    pen.beginPath(); pen.arc(x, y, r, 0, Math.PI * 2); pen.fill()
    pen.restore()
  }
  /** A letter's skeleton as points of the picture: `em` tall, its middle at (x, y) in the sign's frame, turned `turn` radians. */
  const glyph = (c: string, x: number, y: number, em: number, turn = 0, wide = 1) => {
    const g = GLYPHS[c], cos = Math.cos(turn), sin = Math.sin(turn)
    return g ? g.strokes.map((s) => s.flatMap((_, k) => {
      if (k % 2) return []
      const u = (s[k] - g.w / 2) * em * wide, v = (s[k + 1] - 0.5) * em
      return [X(x + u * cos - v * sin), Y(y + u * sin + v * cos)]
    })) : []
  }
  /** A channel letter: a dark channel, a tube round its edge, its face, and a tube down its middle that burns `f`. */
  const letter = (pts: number[][], em: number, edge: string, edgeCore: string, face: string, coreGlass: string, coreLit: string, coreHot: string, f: number, bold = 0.27) => {
    const stroke = bold * em * B
    neon(pts, stroke + 2.2 * tube, rim, null, 0)
    neon(pts, stroke + tube, edge, edgeCore, 0.75 + 0.25 * night)
    neon(pts, stroke - tube * 0.5, face, null, 0)
    neon(pts, tube + Math.max(0, stroke * 0.42 - tube) * f, mix(coreGlass, coreLit, f), coreHot, f)
  }
  const burn = 0.85 + 0.15 * night
  const half = BLADE / 2, top = 0, long = bladeLong(b), tip = long + POINT

  // ── The blade: a cap on its top, enamel in a dark rim, two cyan tubes round its edge, its letters stacked down it ──
  const outline = (inset: number) => {
    const p: number[] = []
    for (let i = 0; i <= 16; i++) { const a = rad(180 + (i / 16) * 180); p.push(X(Math.cos(a) * (half - inset)), Y(top + Math.sin(a) * (CAP - inset))) }
    p.push(X(half - inset), Y(long - inset * 0.4), X(0), Y(tip - inset * 2.2), X(-half + inset), Y(long - inset * 0.4), X(-half + inset), Y(top))
    return p
  }
  // Its steel: a plate on the wall at the picture's edge, arms out to the blade's back with a knee brace under each;
  // the arrow stayed to the blade's cap. (The record seats the picture's edge on the wall. The steel is two pixels or
  // more however far off: thinner, it was not seen from the park.)
  {
    const wall = m.right - 0.05, [ax, ay] = archMiddle(), bar = Math.max(2.2, 0.09 * B)
    const beam = (x0: number, y0: number, x1: number, y1: number, width = bar) => { pen.save(); pen.lineCap = 'butt'; pen.strokeStyle = steel; pen.lineWidth = width; pen.beginPath(); pen.moveTo(X(x0), Y(y0)); pen.lineTo(X(x1), Y(y1)); pen.stroke(); pen.restore() }
    beam(wall, -CAP * 0.4, wall, long - 0.25, bar * 1.5)
    for (const y of [0.55, long * 0.5, long - 0.55]) { beam(half - 0.02, y, wall, y); beam(wall, y + 0.5, half - 0.02, y + 0.04, bar * 0.8) }
    if (b.arrow) {
      const a = rad(318), r = ARCH - BAND / 2 + 0.06
      beam(ax + Math.cos(a) * r, ay + Math.sin(a) * r, -half * 0.55, -CAP * 0.75, bar * 0.8)
    }
  }
  // Its cabinet's side, seen past the face's left edge (it is a box a metre or two deep, hung across the corner).
  { const side = outline(-0.03).map((v, i) => (i % 2 ? v + 0.05 * B : v - 0.13 * B)); fill(side, mix('#23262b', '#0e1013', night)) }
  fill(outline(-0.03), rim)
  fill(outline(0.035), enamel)
  // By night the enamel takes the colour of its cyan tubes (and round each lit letter, of its red: the letter's own glow).
  if (night > 0) {
    pen.save(); pen.globalCompositeOperation = 'source-atop'; pen.globalAlpha = 0.22 * night
    pen.fillStyle = '#1fd8ff'; pen.fillRect(X(-half), Y(-CAP), B, (tip + CAP) * B)
    pen.restore()
  }
  // A fan in the cap: gold rays from its middle.
  {
    const rays: number[][] = []
    for (let i = 0; i < 7; i++) { const a = rad(180 + ((i + 0.5) / 7) * 180); rays.push([X(Math.cos(a) * 0.1), Y(Math.sin(a) * 0.1), X(Math.cos(a) * 0.3), Y(Math.sin(a) * 0.3)]) }
    neon(rays, tube * 0.8, GOLD, WARM, burn)
  }
  neon([outline(0.09), outline(0.17)], tube, CYAN, CYAN_CORE, burn)
  bladeCells(b).forEach(({ c, y0, y1 }, k) => {
    const em = 0.62, f = Math.max(0, Math.min(1, lit.fill[k] ?? 0))
    // By day the channel's face is red enamel. By night, unlit, it is the pale glow its cyan edge throws into it; lit, its tubes fill it red.
    letter(glyph(c, 0, top + (y0 + y1) / 2, em, 0, STRETCH), em, CYAN, CYAN_CORE, mix(mix('#8f1828', '#d6f3f8', night), mix('#e61b3a', RED, night), f), mix('#5c101c', '#a9dbe4', night), RED, RED_CORE, f, BOLD)
  })
  // The point: a red jewel in a cyan setting, a gold bulb at its tip.
  {
    const jy = tip - POINT * 0.55, jr = 0.17
    const jewel = [X(0), Y(jy - jr), X(jr * 0.8), Y(jy), X(0), Y(jy + jr), X(-jr * 0.8), Y(jy), X(0), Y(jy - jr)]
    fill(jewel, mix('#c81632', '#ff2346', night * 0.6))
    neon([jewel], tube, CYAN, CYAN_CORE, burn)
    bulb(X(0), Y(tip - 0.06), 0.06 * B, mix(GOLD_GLASS, GOLD, burn), true)
  }

  // ── The arrow: a band of red enamel arched over to the left, its head down on the blade's cap; a cyan tube round it,
  // a run of gold bulbs along its outer edge and its head, its word along its arch ──
  if (b.arrow) {
    const [ax, ay] = archMiddle(), steps = 40
    const along = (r: number) => { const p: number[] = []; for (let i = 0; i <= steps; i++) { const a = rad(TAIL + ((360 - TAIL) * i) / steps); p.push(X(ax + Math.cos(a) * r), Y(ay + Math.sin(a) * r)) } return p }
    const headHalf = (HEAD_WIDE * BAND) / 2
    // Its shape, round: the outer edge from the tail to the head, the head, the inner edge back, the tail's end.
    const shape = (inset: number) => {
      const outer = along(ARCH + BAND / 2 - inset), edge = along(ARCH - BAND / 2 + inset), inner: number[] = []
      for (let i = edge.length - 2; i >= 0; i -= 2) inner.push(edge[i], edge[i + 1])
      const k = inset * 1.9
      return [...outer, X(headHalf - k), Y(ay), X(0), Y(ay + HEAD - k * 1.1), X(-headHalf + k), Y(ay), ...inner]
    }
    fill(shape(-0.04), rim)
    fill(shape(0.035), red)
    neon([[...shape(0.1), ...shape(0.1).slice(0, 2)]], tube, CYAN, CYAN_CORE, burn)
    // The bulbs: along the outer edge from the tail and down the head's two sides, running towards the head.
    const ring: [number, number][] = [], r0 = ARCH + BAND / 2 - 0.15, pitch = 0.2
    const turn = rad(360 - TAIL), count = Math.max(6, Math.round((r0 * turn) / pitch))
    for (let i = 0; i <= count; i++) { const a = rad(TAIL) + (turn * i) / count; ring.push([X(ax + Math.cos(a) * r0), Y(ay + Math.sin(a) * r0)]) }
    const headSide = (side: number) => { const from = [side * (headHalf - 0.24), ay + 0.1], to = [0, ay + HEAD - 0.34], n = 4; for (let i = 0; i <= n; i++) ring.push([X(from[0] + ((to[0] - from[0]) * i) / n), Y(from[1] + ((to[1] - from[1]) * i) / n)]) }
    headSide(1)
    const r = Math.max(0.8, 0.05 * B)
    ring.forEach(([x, y], k) => { const on = (k - lit.bulbs + 300) % 3 !== 0; bulb(x, y, r, on ? mix(GOLD, WARM, 0.5) : GOLD_GLASS, on) })
    // Its word along the arch's middle, each letter stood up from it, the word in the middle of the arch.
    arrowLetters(b).forEach(({ c, a }, i) => {
      const em = ARROW_EM, mid = ARROW_MID, f = Math.max(0, Math.min(1, lit.arrow[i] ?? 0))
      letter(glyph(c, ax + Math.cos(a) * mid, ay + Math.sin(a) * mid, em, a + Math.PI / 2), em, mix('#d8a54a', GOLD, f * burn), WARM, mix(mix('#f3e3bd', '#c9a66a', night), WARM, f), mix('#a0845a', GOLD_GLASS, night), '#ffffff', '#ffffff', f)
    })
  }
}

/**
 * A sign's painter, for painting it again as its chase steps: what it costs is a few copies of pictures, not its
 * tubes and glows (which took 2 ms from the park and 6 ms close up, six times a second). For each step of the bulbs'
 * run it keeps the sign painted with every letter unlit and with every letter lit, made the first time they are
 * wanted for a size and a darkness; it lays the unlit one and copies each lit letter's cell (down the blade) or
 * wedge (round the arch) from the lit one.
 */
export function neonPainter(b: Blade): (pen: Pen, w: number, h: number, lit: Lit) => void {
  let made = ''
  let layers: (OffscreenCanvas | undefined)[] = []
  const cells = bladeCells(b), letters = arrowLetters(b), [ax, ay] = archMiddle()
  return (pen, w, h, lit) => {
    const at = `${w}x${h} ${lit.night}`
    if (at !== made) { made = at; layers = [] }
    const layer = (on: 0 | 1) => (layers[on * 3 + lit.bulbs] ??= (() => {
      const c = new OffscreenCanvas(w, h)
      paintBlade(c.getContext('2d', { willReadFrequently: true })!, w, h, b, { fill: cells.map(() => on), arrow: letters.map(() => on), bulbs: lit.bulbs, night: lit.night, hot: 0 })
      return c
    })())
    const m = measure(b), B = Math.min(h / (m.top + m.bottom), w / (m.left + m.right)), X = (x: number) => m.left * B + x * B, Y = (y: number) => m.top * B + y * B
    pen.clearRect(0, 0, w, h)
    pen.drawImage(layer(0), 0, 0)
    if (!lit.fill.some((f) => f > 0.5) && !lit.arrow.some((f) => f > 0.5)) return
    const on = layer(1)
    cells.forEach(({ y0, y1 }, k) => {
      if ((lit.fill[k] ?? 0) <= 0.5) return
      const x = Math.floor(X(-BLADE / 2)), y = Math.floor(Y(y0)), cw = Math.ceil(X(BLADE / 2)) - x, ch = Math.ceil(Y(y1)) - y
      pen.drawImage(on, x, y, cw, ch, x, y, cw, ch)
    })
    letters.forEach(({ a, half }, i) => {
      if ((lit.arrow[i] ?? 0) <= 0.5) return
      pen.save()
      pen.beginPath(); pen.arc(X(ax), Y(ay), (ARCH + BAND / 2 + 0.05) * B, a - half, a + half); pen.arc(X(ax), Y(ay), (ARCH - BAND / 2 - 0.05) * B, a + half, a - half, true); pen.closePath(); pen.clip()
      pen.drawImage(on, 0, 0)
      pen.restore()
    })
  }
}
