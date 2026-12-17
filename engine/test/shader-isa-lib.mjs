// What the Intel driver says about a compiled shader, read and compared (#1880). Pure functions, no GPU and no
// browser: `test/shader-isa-parse.mjs` runs them on real driver lines in CI, and `test/shader-isa.mjs` feeds them
// what Chromium's GPU process prints on a host with the Mesa Intel (ANV) driver.
//
// Why: an Intel shader's cost is in what the compiler made of it, not in what the source says. The ray to the sun
// compiled into `marchShade` was 44% of its instructions (#1914), and `marchVis` once spilled registers and went
// from 11.8 ms to 49.5 ms. A runtime switch that skips dead code still leaves it compiled in, so frame timing missed
// both. The driver's own statistics (`INTEL_DEBUG=fs,cs`) show them the moment they are compiled.

/**
 * One line per compiled variant is what the driver prints after `Native code for ... <stage> shader`:
 * `SIMD16 shader: 1234 instructions. 3 loops. 5678 cycles. 12:34 spills:fills, 56 sends, scheduled with ...`
 * (older Mesa wrote `instrs`). `SIMD32 shader failed to compile` and its kin say a width was given up.
 */
const NATIVE = /^Native code for (?:\S+ )*?(fragment|compute|vertex|geometry|tess\w*|mesh|task|ray\S*) shader/
const STATS = /^SIMD(\d+) shader: (\d+) instr(?:uction)?s?\. (\d+) loops?\. (\d+) cycles?\. (\d+):(\d+) spills:fills(?:, (\d+) sends?)?/
const GAVE_UP = /^(?:SIMD(\d+) shader failed to compile|Failed to compile SIMD(\d+))/i

/** Lines worth keeping from a browser's stderr, which is otherwise megabytes of assembly. One regular expression, so the shell wrapper and Node agree. */
export const KEEP_LINE = '^(Native code for |SIMD[0-9]+ shader[: ])|SIMD[0-9]+ shader failed to compile|Failed to compile SIMD'

/**
 * Parses what the driver printed into blocks, in order. A block is one compiled stage: its `stage`, and a `simd`
 * map from width to `{ instructions, loops, cycles, spills, fills, sends }`; `failed` lists the widths the compiler
 * gave up (a SIMD32 that spilled too much is dropped, and the game then runs the narrower one).
 * @param {string} text
 * @returns {{ stage: string, simd: Record<number, { instructions: number, loops: number, cycles: number, spills: number, fills: number, sends: number }>, failed: number[], hash: string | null }[]}
 */
export function parseIsa(text) {
  const blocks = []
  let block = null
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    const head = NATIVE.exec(line)
    if (head) {
      // The driver prints one header a width, with the same source hash: they are one shader.
      const hash = /src_hash (0x[0-9a-f]+)/.exec(line)?.[1] ?? null
      const same = hash && block && block.hash === hash && block.stage === head[1]
      if (!same) { block = { stage: head[1], simd: {}, failed: [], hash }; blocks.push(block) }
      continue
    }
    if (!block) continue
    const s = STATS.exec(line)
    if (s) {
      // A second line for the same width within one block is a recompile at the same size: keep the later.
      block.simd[Number(s[1])] = { instructions: Number(s[2]), loops: Number(s[3]), cycles: Number(s[4]), spills: Number(s[5]), fills: Number(s[6]), sends: Number(s[7] ?? 0) }
      continue
    }
    const g = GAVE_UP.exec(line)
    if (g) block.failed.push(Number(g[1] ?? g[2]))
  }
  return blocks
}

/**
 * The blocks of one stage as one variant record. A shader compiled alone yields one block of its stage; a group that
 * compiles several (`taa`'s seven entry points) is summed per width, so the record does not depend on their order.
 * @param {ReturnType<typeof parseIsa>} blocks
 * @param {string} stage
 */
export function summarise(blocks, stage) {
  // A header with no statistics under it is a compile the driver did not finish telling: it counts as nothing.
  const mine = blocks.filter((b) => b.stage === stage && Object.keys(b.simd).length)
  const simd = {}
  for (const b of mine) {
    for (const [w, v] of Object.entries(b.simd)) {
      const t = (simd[w] ??= { instructions: 0, loops: 0, cycles: 0, spills: 0, fills: 0, sends: 0 })
      for (const k of Object.keys(t)) t[k] += v[k]
    }
  }
  const failed = [...new Set(mine.flatMap((b) => b.failed))].sort((a, b) => a - b)
  return { stage, shaders: mine.length, simd, ...(failed.length ? { failed } : {}) }
}

/** Instruction growth tolerated before the check fails: a compiler rounding, not a feature. */
export const TOLERANCE = { instructions: 0.05, slack: 16, floor: 0.25 }

/**
 * Compares a fresh record with its baseline. Spills and fills may not rise at all (the first spill is the cliff, and
 * a bigger one is worse); instructions may grow by `TOLERANCE`; a width the baseline had and the driver now
 * gave up, or a different number of shaders, fails too. Returns what is wrong, one sentence each; empty is a pass.
 * Shrinking is never an error; it is reported by `improvements` so a deliberate win gets recorded.
 * @param {ReturnType<typeof summarise>} base
 * @param {ReturnType<typeof summarise>} now
 * @param {{ instructions: number, slack: number, floor: number }} [tol]
 */
export function compareIsa(base, now, tol = TOLERANCE) {
  const problems = []
  if (!now.shaders) return ['no shader of the stage was compiled: the driver printed nothing, or the variant did not build']
  if (now.stage !== base.stage) problems.push(`the stage is ${now.stage}, the baseline's is ${base.stage}`)
  if (now.shaders !== base.shaders) problems.push(`${now.shaders} ${now.stage} shaders compiled, the baseline has ${base.shaders}`)
  for (const [w, b] of Object.entries(base.simd)) {
    const n = now.simd[w]
    if (!n) { problems.push(`SIMD${w} is gone (the baseline compiled it${now.failed?.includes(Number(w)) ? '; the compiler gave it up' : ''})`); continue }
    if (n.spills > b.spills) problems.push(`SIMD${w} spills ${b.spills} -> ${n.spills}`)
    if (n.fills > b.fills) problems.push(`SIMD${w} fills ${b.fills} -> ${n.fills}`)
    const limit = Math.max(b.instructions * (1 + tol.instructions), b.instructions + tol.slack)
    // Far fewer instructions than the baseline is not a win to wave through: it is what reading another shader looks like
    // (Chromium's own small compositor shaders sit in the same log). A real win of this size is recorded on purpose.
    if (n.instructions < b.instructions * tol.floor) problems.push(`SIMD${w} instructions ${b.instructions} -> ${n.instructions}: under ${(tol.floor * 100).toFixed(0)}% of the baseline, so likely another shader was read (if it is a real win, run --record)`)
    if (n.instructions > limit) problems.push(`SIMD${w} instructions ${b.instructions} -> ${n.instructions} (+${((n.instructions / b.instructions - 1) * 100).toFixed(1)}%, limit +${(tol.instructions * 100).toFixed(0)}%)`)
  }
  // A width the baseline never had: the compiler now keeps one it used to give up. It may not spill more than the shader did.
  const most = (k) => Math.max(...Object.values(base.simd).map((v) => v[k]), 0)
  for (const [w, n] of Object.entries(now.simd)) {
    if (base.simd[w]) continue
    if (n.spills > most('spills') || n.fills > most('fills')) problems.push(`SIMD${w} is new and spills ${n.spills}:${n.fills}, more than the baseline's widths (${most('spills')}:${most('fills')})`)
  }
  return problems
}

/** What got smaller: a baseline worth refreshing so the win cannot be lost later. */
export function improvements(base, now, tol = TOLERANCE) {
  const out = []
  for (const [w, b] of Object.entries(base.simd)) {
    const n = now.simd[w]
    if (!n) continue
    if (n.spills < b.spills || n.fills < b.fills) out.push(`SIMD${w} spills:fills ${b.spills}:${b.fills} -> ${n.spills}:${n.fills}`)
    if (n.instructions < b.instructions * (1 - tol.instructions)) out.push(`SIMD${w} instructions ${b.instructions} -> ${n.instructions}`)
  }
  return out
}

/**
 * Whether the adapter is an Intel GPU on Linux, where the only Vulkan driver is Mesa's ANV and the only one
 * whose statistics this reads. Anything else is skipped, not failed. (Chromium reports an empty description and
 * device for it, so the vendor is what there is.)
 */
export function isIntelMesa(info, platform = process.platform) {
  return platform === 'linux' && String(info?.vendor ?? '').toLowerCase() === 'intel'
}
