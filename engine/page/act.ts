// What a figure is doing, as it crosses the wire (#2447; what each part means: figure-told.ts), and the one check of
// it: the server's, of what a page says (rules/figure.mjs), and every page's own, of what a server passes on.
/** Two of the flags `f` (figure-told.ts `IS`) that the world's process reads too: on the ground, and down for good, till the hospital (rules/hits.mjs). */
export const DOWN = 16, OUT = 512
export interface Act { w?: string; a?: [number, number]; n?: [number, number, number]; f?: number; /** On their way through a car's door (car-told.ts): the car, the seat (0 to 3), its side (1 right), out (1) or in, and tenths of a second since they set out. */ c?: [string, number, number, number, number]; /** Going up or over something (traverse.ts, #2498): which of `TOLD_TAKES`, and hundredths of a second into it. */ m?: [number, number] }

const TOOL = /^[a-zA-Z0-9]{1,16}$/, THING = /^[\w/.:-]{1,64}$/
/** A new object of only what is in order, or null where that is nothing. */
export function actTold(v: unknown): Act | null {
  if (!v || typeof v !== 'object') return null
  const { w, a, n, f, c, m } = v as Record<string, unknown>, act: Act = {}
  if (typeof w === 'string' && TOOL.test(w)) {
    act.w = w
    if (Array.isArray(a) && a.length === 2 && a.every((x) => Number.isFinite(x) && Math.abs(x) < 1000)) act.a = [Number(Math.max(-1.571, Math.min(1.571, a[0])).toFixed(3)), Number((a[1] % (2 * Math.PI)).toFixed(3))]
    if (Array.isArray(n) && n.length === 3 && n.every((x) => Number.isInteger(x) && x >= 0 && x < 2 ** 31)) act.n = [n[0], n[1], n[2]]
  }
  if (Number.isInteger(f) && (f as number) > 0 && (f as number) < 2 ** 16) act.f = f as number
  if (Array.isArray(c) && c.length === 5 && typeof c[0] === 'string' && THING.test(c[0]) && [3, 1, 1, 200].every((most, i) => Number.isInteger(c[i + 1]) && c[i + 1] >= 0 && c[i + 1] <= most)) act.c = [c[0], c[1], c[2], c[3], c[4]]
  if (Array.isArray(m) && m.length === 2 && [63, 6000].every((most, i) => Number.isInteger(m[i]) && m[i] >= 0 && m[i] <= most)) act.m = [m[0], m[1]]
  return act.w || act.f || act.c || act.m ? act : null
}
