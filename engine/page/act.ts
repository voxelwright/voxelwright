// What a figure is doing, as it crosses the wire (#2447; what each part means: figure-told.ts), and the one check of
// it: the server's, of what a page says (rules/figure.mjs), and every page's own, of what a server passes on.
export interface Act { w?: string; a?: [number, number]; n?: [number, number, number]; f?: number }

const TOOL = /^[a-zA-Z0-9]{1,16}$/
/** A new object of only what is in order, or null where that is nothing. */
export function actTold(v: unknown): Act | null {
  if (!v || typeof v !== 'object') return null
  const { w, a, n, f } = v as Record<string, unknown>, act: Act = {}
  if (typeof w === 'string' && TOOL.test(w)) {
    act.w = w
    if (Array.isArray(a) && a.length === 2 && a.every((x) => Number.isFinite(x) && Math.abs(x) < 1000)) act.a = [Number(Math.max(-1.571, Math.min(1.571, a[0])).toFixed(3)), Number((a[1] % (2 * Math.PI)).toFixed(3))]
    if (Array.isArray(n) && n.length === 3 && n.every((x) => Number.isInteger(x) && x >= 0 && x < 2 ** 31)) act.n = [n[0], n[1], n[2]]
  }
  if (Number.isInteger(f) && (f as number) > 0 && (f as number) < 2 ** 16) act.f = f as number
  return act.w || act.f ? act : null
}
