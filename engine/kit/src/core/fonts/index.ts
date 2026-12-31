// Lettering in voxels: glyph sets, and the layout that turns a string into voxels.
//
// A glyph set is drawn in cells. One cell is `scale` voxels on a side. A set knows its own
// vertical measures (cap height, x-height, descent), its spacing in whole cells, and how tightly
// two glyphs may sit (kerning in whole cells, worked out from the shapes and then corrected by hand).
//
// Glyph source: blocks separated by a blank line. The first line of a block is the character,
// optionally followed by the row it starts on (0 is the cap line; lowercase without an ascender
// starts lower, an accent starts above 0 with a negative number). '#' is a cell.

const INF = 99;

/** A glyph as it is drawn: '#' is a cell. */
export interface GlyphShape {
  ch: string;
  /** The row it starts on; 0 is the cap line. */
  y: number;
  w: number;
  rows: string[];
}
/** A glyph of a font, measured by makeFont. */
export interface Glyph extends GlyphShape {
  /** Empty cells before its first and after its last one, for each row a profile covers. INF for a row without any. */
  left: number[];
  right: number[];
  /** [column, row] of every cell. */
  cells: [number, number][];
  top: number;
  bottom: number;
}

/** What a font is made from: see makeFont. */
export interface FontSource {
  id: string;
  /** What a person calls it. */
  name?: string;
  cap: number;
  /** Its glyphs, as text for parse() or already parsed. */
  src?: string;
  glyphs?: Record<string, GlyphShape>;
  xHeight?: number;
  descent?: number;
  gap?: number;
  space?: number;
  lineGap?: number;
  upper?: boolean;
  maxKern?: number;
  /** Cells that kerning always leaves between two shapes. */
  kernKeep?: number;
  kern?: Record<string, number>;
  /** How deep its strokes are at a scale, in voxels. Left out: as deep as the scale. */
  depth?: (scale: number) => number;
  alias?: Record<string, string>;
}

/** A glyph set, ready to be set in. */
export interface Font extends Required<Omit<FontSource, 'name' | 'src' | 'glyphs' | 'alias' | 'kernKeep' | 'depth'>>, Pick<FontSource, 'name' | 'kernKeep' | 'depth'> {
  /** By character. One that it does not have is not there. */
  glyphs: Record<string, Glyph>;
  /** The kerning worked out so far, by pair. */
  pairs: Map<string, number>;
  /** Its own kerning, in place of what the shapes give. */
  kernPair?: (a: string, b: string) => number;
}

/** [x, y] of a voxel. */
export type Dot = [number, number];

export function parse(src: string): Record<string, GlyphShape> {
  const glyphs: Record<string, GlyphShape> = {};
  for (const block of src.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n').map((l: string) => l.trimEnd()).filter((l) => l.length);
    if (!lines.length) continue;
    const m = lines[0].match(/^(space|\S)(?:\s+(-?\d+))?$/u);
    if (!m) throw new Error('bad glyph header: ' + lines[0]);
    const ch = m[1] === 'space' ? ' ' : m[1];
    const rows = lines.slice(1);
    const w = Math.max(...rows.map((r) => r.length));
    glyphs[ch] = { ch, y: Number(m[2] || 0), w, rows: rows.map((r: string) => r.padEnd(w, '.')) };
  }
  return glyphs;
}

/**
 * A font. cap: rows from the cap line to the baseline. descent: rows below the baseline that
 * letters may use. gap: cells between two glyphs. space: cells in a word space (the gaps on each
 * side come on top). lineGap: cells between the baseline of one line and the cap line of the next.
 * upper: the set has capitals only, so text is set in capitals. maxKern: the most two glyphs may
 * be drawn together, in cells. kern: pairs corrected by hand, e.g. { LT: -2 }. alias: letters that
 * share a glyph, e.g. { 'А': 'A' }.
 */
export function makeFont(o: FontSource): Font {
  // Shapes until the loop below has measured them. One or the other is always given.
  const glyphs = (typeof o.src === 'string' ? parse(o.src) : o.glyphs) as Record<string, Glyph>;
  const font = { gap: 1, space: 2, lineGap: 3, descent: 0, xHeight: o.cap, upper: false, maxKern: 1, kern: {}, ...o, glyphs } as Font & Pick<FontSource, 'src' | 'alias'>; // `pairs` comes last
  delete font.src;
  // alias: letters that are the same shape as a glyph already drawn (Cyrillic А is Latin A)
  for (const [ch, as] of Object.entries(o.alias || {})) if (glyphs[as] && !glyphs[ch]) glyphs[ch] = { ...glyphs[as], ch };
  delete font.alias;
  const lo = -3, hi = font.cap + font.descent + 1; // rows a profile covers
  for (const g of Object.values(glyphs)) {
    g.left = []; g.right = []; g.cells = [];
    for (let r = lo; r < hi; r++) {
      const row = g.rows[r - g.y] || '';
      const a = row.indexOf('#'), b = row.lastIndexOf('#');
      g.left.push(a < 0 ? INF : a);
      g.right.push(b < 0 ? INF : g.w - 1 - b);
    }
    for (let r = 0; r < g.rows.length; r++) for (let c = 0; c < g.w; c++) if (g.rows[r][c] === '#') g.cells.push([c, r + g.y]);
    g.top = g.y; g.bottom = g.y + g.rows.length;
  }
  font.pairs = new Map();
  return font;
}

const DIGIT = /[0-9]/;

/** How far glyph b may move toward glyph a, in cells (zero or negative). */
export function kern(font: Font, a: string, b: string): number {
  const k = a + b;
  if (k in font.kern) return font.kern[k];
  let v = font.pairs.get(k);
  if (v !== undefined) return v;
  if (font.kernPair) {
    v = font.kernPair(a, b);
    font.pairs.set(k, v);
    return v;
  }
  const A = font.glyphs[a], B = font.glyphs[b];
  v = 0;
  if (A && B && a !== ' ' && b !== ' ' && !(DIGIT.test(a) && DIGIT.test(b)) && font.maxKern > 0) {
    // the closest the two shapes come, looking one row up and down so corners count too
    let free = INF;
    for (let r = 0; r < A.right.length; r++) {
      if (A.right[r] === INF) continue;
      for (let q = Math.max(0, r - 1); q <= Math.min(B.left.length - 1, r + 1); q++) if (B.left[q] !== INF) free = Math.min(free, A.right[r] + B.left[q]);
    }
    if (free === INF) free = font.maxKern; // nothing faces anything: a quote before a low letter
    v = -Math.max(0, Math.min(font.maxKern, free - (font.kernKeep ?? 0)));
  }
  font.pairs.set(k, v);
  return v;
}

const chars = (font: Font, text: string) => [...(font.upper ? String(text).toUpperCase() : String(text))];
const glyphOf = (font: Font, ch: string) => font.glyphs[ch] ?? font.glyphs[ch.toUpperCase()] ?? font.glyphs['?'];

/** Width of a string, in cells. */
export function measure(font: Font, text: string): number {
  let x = 0, prev: string | null = null;
  for (const ch of chars(font, text)) {
    // a space is a width, not a glyph: it is never kerned, and nothing is kerned across it
    if (ch === ' ') { if (prev !== null) x += font.gap; x += font.space; prev = ' '; continue; }
    const g = glyphOf(font, ch);
    if (prev !== null) x += font.gap + kern(font, prev, g.ch);
    x += g.w;
    prev = g.ch;
  }
  return x;
}

/** A string laid out, in cells. */
export interface Line { glyphs: { g: Glyph; x: number }[]; width: number; top: number; bottom: number }

/**
 * Lay a string out. Returns { glyphs: [{ g, x }], width, top, bottom } in cells; top is negative
 * when something rises above the cap line, bottom exceeds cap when something descends.
 */
export function layout(font: Font, text: string): Line {
  const out: Line['glyphs'] = [];
  let x = 0, prev: string | null = null, top = 0, bottom = font.cap;
  for (const ch of chars(font, text)) {
    if (ch === ' ') { if (prev !== null) x += font.gap; x += font.space; prev = ' '; continue; }
    const g = glyphOf(font, ch);
    if (prev !== null) x += font.gap + kern(font, prev, g.ch);
    out.push({ g, x }); top = Math.min(top, g.top); bottom = Math.max(bottom, g.bottom);
    x += g.w;
    prev = g.ch;
  }
  return { glyphs: out, width: x, top, bottom };
}

// ---- drawing a glyph at a scale

const cache = new WeakMap<GlyphShape, Map<number, Dot[]>>();

/**
 * The voxels of one glyph at `scale` voxels per cell, as [[x, y], ...] from the glyph's own origin
 * (its left edge, the cap line). With refine, the glyph is redrawn for the scale rather than
 * enlarged: where two cells touch only at a corner, the notch on each side is stepped in, so a
 * diagonal becomes a staircase of single voxels and a round corner steps once per voxel.
 */
export function voxels(g: GlyphShape, scale: number, refine = true): Dot[] {
  let byScale = cache.get(g);
  if (!byScale) cache.set(g, (byScale = new Map()));
  const key = scale * 2 + (refine ? 1 : 0);
  let v = byScale.get(key);
  if (v) return v;
  v = [];
  const h = g.rows.length, w = g.w;
  const ink = (c: number, r: number) => r >= 0 && r < h && c >= 0 && c < w && g.rows[r][c] === '#';
  for (let r = -1; r <= h; r++) for (let c = -1; c <= w; c++) {
    if (ink(c, r)) {
      for (let j = 0; j < scale; j++) for (let i = 0; i < scale; i++) v.push([c * scale + i, (r + g.y) * scale + j]);
      continue;
    }
    if (!refine || scale < 2) continue;
    // an empty cell: for each of its four corners, are the two cells beside that corner inked
    // while the cell diagonally across it is empty? Then they meet only at a point: step it in.
    for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      if (!ink(c + dx, r) || !ink(c, r + dy) || ink(c + dx, r + dy)) continue;
      // do not weld a joint that is already solid on the far side of either arm
      for (let j = 0; j < scale - 1; j++) for (let i = 0; i < scale - 1 - j; i++) {
        const sx = dx < 0 ? i : scale - 1 - i, sy = dy < 0 ? j : scale - 1 - j;
        v.push([c * scale + sx, (r + g.y) * scale + sy]);
      }
    }
  }
  // a cell can be stepped from two corners at once; keep each voxel once
  const seen = new Set<number>();
  v = v.filter(([x, y]) => { const k = x * 4096 + y; if (seen.has(k)) return false; seen.add(k); return true; });
  byScale.set(key, v);
  return v;
}

/** All voxels of a laid-out line, at a scale: [[x, y], ...] with y = 0 on the cap line. */
export function raster(font: Font, text: string, scale = 1, refine = true): { cells: Dot[]; width: number; top: number; bottom: number } {
  const l = layout(font, text);
  const out: Dot[] = [];
  for (const { g, x } of l.glyphs) for (const [vx, vy] of voxels(g, scale, refine)) out.push([x * scale + vx, vy]);
  return { cells: out, width: l.width * scale, top: l.top * scale, bottom: l.bottom * scale };
}

// ---- the registry

/** Every glyph set by id. One that nobody registered is not there. */
export const FONTS: Record<string, Font> = {};
export function registerFont(font: Font): Font { FONTS[font.id] = font; return font; }
