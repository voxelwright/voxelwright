// The player's own body carries an explicit rain-cover flag (#1666), so its clothes stay dry under an awning with
// character GI off, as a sheltered pedestrian's do. Drives the real producer (person.ts) over a synthetic world:
// a roof in, `sheltered` out; open sky, leaves or water overhead, not sheltered; and a bounded number of lookups.
// And the falling rain itself (#3038): the shipped WGSL of the streaks, run on the CPU.
//
//   node test/rain-cover.mjs
import { COVER_REACH, coveredOverhead, rainCover } from '../page/rain-cover.ts'
import { person } from '../page/person.ts'
import { DISPLAY, HEAD } from '../page/glow/tonemap.ts'

let failed = 0
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }

// 1. The column rule (local-lights.ts `covered`): brick 3 m up shelters, leaves and water do not, nothing past 8 m.
const at = (m, y0) => (x, y) => (y === y0 ? m : 0)
check(coveredOverhead(at(8, 130), 0, 100, 0), 'brick 3 m over the head shelters')
check(coveredOverhead(at(8 | (5 << 8), 130), 0, 100, 0), 'a painted kind is read by its material (low 4 bits)')
check(!coveredOverhead(at(13, 130), 0, 100, 0), 'leaves overhead do not count')
check(!coveredOverhead(at(5, 130), 0, 100, 0), 'water overhead does not count')
check(!coveredOverhead(at(8, 100 + COVER_REACH + 1), 0, 100, 0), 'nothing past 8 m counts')
check(!coveredOverhead(() => 0, 0, 100, 0), 'open sky is open')

// 2. Throttled: a body standing still asks the column once, not every frame.
{
  const probe = rainCover(at(8, 130))
  for (let i = 0; i < 300; i++) probe.at([0.5, 80, 0.5], i * 1)
  check(probe.lookups <= 50, `standing still for 300 frames asks ${probe.lookups} cells (one column, at most ${COVER_REACH})`)
  const open = rainCover(() => 0)
  for (let i = 0; i < 60; i++) open.at([i * 0.3, 80, 0], i * 16)
  check(open.lookups <= COVER_REACH * 60 && open.lookups / 60 <= COVER_REACH, `walking 60 frames under open sky: ${open.lookups} lookups, at most ${COVER_REACH} a probe`)
}

// 3. The producer: person.ts sets `sheltered` on the player's own Person from the world it is given.
{
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = {
    createElement: () => ({ id: '', hidden: true, style: {}, append() {}, remove() {}, setAttribute() {}, classList: { add() {}, remove() {}, toggle() {} } }),
    head: { append() {} }, body: { append() {} }, documentElement: { classList: { contains: () => false }, dataset: {} },
  }
  // An awning slab over x < 1000 cells, 2.5 m over the pavement at y = 0; leaves over 1500 <= x < 2000; open beyond.
  let lookups = 0
  const kind = (x, y) => {
    lookups++
    if (y < 0) return 6
    if (y >= 40 && y <= 42) return x < 1000 ? 8 : x >= 1500 && x < 2000 ? 13 : 0
    return 0
  }
  const folk = { from: [] }
  const me = person({
    // (The eye starts under the awning: from 5 m it came down through the slab, and a body whose eye has no room is not drawn.)
    pose: { x: 70, y: 3.4, z: 407, yaw: 0, pitch: 0 }, own: true, send() {}, wake() {}, kind,
    input: { held: () => false, stick: [0, 0], turn: () => [0, 0], always: () => () => {}, push: () => () => {} },
    folk, view: 'behind',
  })
  me.walk(true)
  const shownAt = (x) => {
    me.heard({ figure: 1, bodies: 1, steps: 2 }, { figures: [{ id: 1, com: [2, 9, 2] }], moves: [{ id: 1, pos: [x, 18, 4070] }], live: [{ id: 1, frame: [0, 0, 0, 1], feet: 1, aloft: false }] })
    me.frame(1 / 60)
    return folk.from[0]({}, 1)[0]
  }
  const under = shownAt(700)
  check(under?.own === true && under.sheltered === true, `the player under the awning is sheltered (feet y ${under?.at?.[1]?.toFixed(1)}, sheltered ${under?.sheltered})`)
  const open = shownAt(2600)
  check(open?.sheltered === false, `the player in the open street is exposed (sheltered ${open?.sheltered})`)
  const leafy = shownAt(1700)
  check(leafy?.sheltered === false, `the player under a tree's leaves is exposed, as SF's screen rain has it (sheltered ${leafy?.sheltered})`)
  const back = shownAt(400)
  check(back?.sheltered === true, `stepping back under cover shelters again (sheltered ${back?.sheltered})`)
}

// 4. The falling rain (#3038). The old streaks fell down the same columns for ever, two fifths of the picture never saw a
// drop, and they were one flat white over sky, tree and lamp alike.
{
  const rain = rainShader()
  const row = (at) => Array.from({ length: 240 }, (_, i) => rain({ ...at, uv: [(i + 0.5) / 960 + 0.3, at.y ?? 0.5] }))
  const light = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  const total = (rows) => rows.flat().reduce((s, c) => s + light(c), 0)

  const crossed = new Set()
  for (let i = 0; i < 400; i++) row({ time: 20 + i * 0.173 }).forEach((c, x) => { if (light(c) > 2 / 255) crossed.add(x) })
  check(crossed.size >= 0.95 * 240, `in 69 s of rain a drop crosses ${(crossed.size / 2.4).toFixed(0)}% of a row of the picture (at least 95%)`)

  const some = (at) => [0.1, 0.3, 0.5, 0.7, 0.9].map((y, i) => row({ y, time: 300 + i, ...at }))
  const open = some({}), dark = some({ behind: [0.02, 0.02, 0.02] }), bright = some({ behind: [1, 1, 1] }), lamp = some({ glow: [0.6, 0.4, 0.15] })
  check(total(bright) < 0.6 * total(dark), `a streak shows less before a bright sky than before a dark tree (${(total(bright) / total(dark)).toFixed(2)} of it, at most 0.6)`)
  const warmth = (rows) => rows.flat().reduce((s, c) => s + c[0], 0) / rows.flat().reduce((s, c) => s + c[2], 0)
  check(total(lamp) > 1.2 * total(open) && warmth(lamp) > 1.1 * warmth(open), `a lamp's glow lights the drops in it (${(total(lamp) / total(open)).toFixed(2)} times the light) and warms them (red to blue ${warmth(open).toFixed(2)} to ${warmth(lamp).toFixed(2)})`)

  const wet = open.flat().filter((c) => light(c) > 4 / 255).length / open.flat().length
  check(wet > 0.05 && wet < 0.3, `a downpour covers ${(wet * 100).toFixed(1)}% of the picture (5 to 30%: plain to see, the street still legible)`)
  // Scope and shelter use the render depth. At half resolution, the same resolved picture
  // still gets exactly the same streaks. A scope bends the view, including its cover test.
  const half = some({ depthScale: 0.5, scope: true })
  check(half.every((line, i) => line.every((c, j) => c.every((v, k) => v === open[i][j][k]))), 'a reduced depth buffer keeps the resolved drop widths and brightness')
  let depthX = -1
  rain({ uv: [0.95, 0.1], scope: true, cover: true, depth: ([x]) => { depthX = x; return 0 } })
  check(depthX === 1779, `the eyepiece brings the shelter sample in by 45 px (x=${depthX})`)
  const edge = rain({ uv: [1, 1], spreadEdge: true })
  check(Math.abs(edge[0] - (360 - 0.5) / 480) < 1e-6 && Math.abs(edge[1] - (171 - 0.5) / 270) < 1e-6,
    'after shrinking bloom to 360 by 171 the last sample lands on the last active texel')
  check(total(some({ strength: 0.1 })) < 0.3 * total(open), 'lighter rain is fainter')
  check(total(some({ on: false })) === 0 && total(some({ strength: 0 })) === 0, 'a dry picture gets nothing')
  check(total(some({ cover: true, depth: () => 1 / 60 })) === 0, 'from under a roof, no rain before what is 6 m off')
  const far = total(some({ cover: true, depth: () => 1 / 900 }))
  check(far > 0 && far < 0.5 * total(open), `from under a roof, lighter rain ${(far / total(open)).toFixed(2)} as strong in the street beyond`)
  check(total(some({ cover: true, depth: ([, y]) => 0.0035 - y * 3e-6 })) === 0, 'no rain on the underside of a deck')
}

if (failed) { console.log(`\n${failed} failed`); process.exit(1) }
console.log('\nrain-cover: all passed')

/** The shipped `rainStreak`, as a function of what the composite gives it: enough of WGSL, in f32, to run these few functions. */
function rainShader() {
  const text = (HEAD + DISPLAY).replace(/\/\/[^\n]*/g, '')
  const names = [...text.matchAll(/\bfn (rain\w+|luma|lensUv|lensRadius|bloomUv)\(/g)].map((m) => m[1])
  const f = Math.fround, each = (g) => (...v) => {
    const n = Math.max(...v.map((a) => Array.isArray(a) ? a.length : 0))
    return n ? Array.from({ length: n }, (_, i) => g(...v.map((a) => Array.isArray(a) ? a[i] : a))) : g(...v)
  }
  // An i32 or f32 is a number, a u32 a BigInt that wraps.
  const op = Object.fromEntries(Object.entries({
    '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b, '/': (a, b) => a / b, '^': (a, b) => a ^ b, '>>': (a, b) => a >> b,
  }).map(([k, g]) => [k, each((a, b) => typeof a === 'bigint' ? BigInt.asUintN(32, g(a, b)) : f(g(a, b)))]))
  const clamp1 = (x, lo, hi) => Math.min(Math.max(x, lo), hi)
  const vec = (n) => (...v) => { const all = v.flat(); return all.length === 1 ? Array(n).fill(all[0]) : all }
  const lib = {
    floor: each(Math.floor), fract: each((x) => f(x - Math.floor(x))), abs: each(Math.abs), sin: each((x) => f(Math.sin(x))),
    min: each(Math.min), max: each(Math.max), clamp: each(clamp1), mix: each((a, b, t) => f(a * (1 - t) + b * t)),
    step: each((e, x) => x >= e ? 1 : 0), select: each((no, yes, c) => c ? yes : no),
    smoothstep: each((a, b, x) => { const t = clamp1((x - a) / (b - a), 0, 1); return f(t * t * (3 - 2 * t)) }),
    dot: (a, b) => f(a.reduce((s, x, i) => s + x * b[i], 0)), length: (a) => f(Math.hypot(...a)),
    vec2f: vec(2), vec3f: vec(3), vec2i: (...v) => vec(2)(...v).map(Math.trunc),
    f32: (x) => f(Number(x)), i32: (x) => Math.trunc(Number(x)), u32: (x) => BigInt.asUintN(32, BigInt(x)),
    textureLoad: (t, at) => f(t(at)), textureDimensions: (t) => t,
    op, get: (v, k) => { if (!Array.isArray(v)) return v[k]; const at = [...k].map((c) => v['xyzw'.includes(c) ? 'xyzw'.indexOf(c) : 'rgba'.indexOf(c)]); return at.length > 1 ? at : at[0] },
  }
  const order = [['||'], ['&&'], ['<', '>', '<=', '>=', '==', '!='], ['^'], ['>>'], ['+', '-'], ['*', '/']]
  const translate = (name) => {
    const from = text.indexOf(`fn ${name}(`), body = text.indexOf('{', from)
    const args = [...text.slice(text.indexOf('(', from), body).split('->')[0].matchAll(/(\w+)\s*:/g)].map((m) => m[1])
    let depth = 0, end = body
    do { depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0; end++ } while (depth)
    const tok = text.slice(body, end).match(/0x[\da-f]+u|\d+\.?\d*(?:e-?\d+)?u?|\w+|\+\+|[-+*/<>=!]=|&&|\|\||>>|\S/g)
    let i = 0
    const take = (t) => { if (tok[i] !== t) throw new Error(`${name}: ${t} expected, not ${tok.slice(i, i + 5).join(' ')}`); i++ }
    const list = (close) => { const out = []; while (tok[i] !== close) { out.push(expr()); if (tok[i] === ',') i++ } i++; return out }
    const unary = () => {
      if (tok[i] === '-') { i++; return `op['-'](0, ${unary()})` }
      if (tok[i] === '!') { i++; return `!${unary()}` }
      let e = tok[i++]
      if (e === '(') { e = `(${expr()})`; take(')') } else if (/^(0x[\da-f]+|\d+)u$/.test(e)) e = `${e.slice(0, -1)}n`
      for (;;) {
        if (tok[i] === '(') { i++; e = `${e}(${list(')').join(', ')})` } else if (tok[i] === '.') { e = `get(${e}, '${tok[i + 1]}')`; i += 2 } else return e
      }
    }
    const expr = (level = 0) => {
      if (level === order.length) return unary()
      let e = expr(level + 1)
      while (order[level].includes(tok[i])) { const o = tok[i++], r = expr(level + 1); e = op[o] ? `op['${o}'](${e}, ${r})` : `(${e} ${o} ${r})` }
      return e
    }
    const simple = () => {
      if (tok[i] === 'let' || tok[i] === 'var') { i++; const n = tok[i++]; if (tok[i] === ':') i += 2; take('='); return `let ${n} = ${expr()}` }
      const n = tok[i++], o = tok[i++]
      return o === '++' ? `${n}++` : o === '=' ? `${n} = ${expr()}` : `${n} = op['${o[0]}'](${n}, ${expr()})`
    }
    const block = () => { take('{'); let out = '{'; while (tok[i] !== '}') out += statement(); i++; return out + '}' }
    const statement = () => {
      if (tok[i] === 'if') { i++; const c = unary(); let out = `if (${c}) ${block()}`; if (tok[i] === 'else') { i++; out += `else ${tok[i] === 'if' ? statement() : block()}` } return out }
      if (tok[i] === 'for') { i += 2; const a = simple(); take(';'); const c = expr(); take(';'); const b = simple(); take(')'); return `for (${a}; ${c}; ${b}) ${block()}` }
      const out = tok[i] === 'return' ? (i++, `return ${expr()}`) : simple()
      take(';')
      return out + ';'
    }
    return `function ${name}(${args.join(', ')}) ${block()}`
  }
  const keys = Object.keys(lib)
  const make = new Function(...keys, `let u, RAIN, SCOPE, spread, scopeDepth;
    ${names.map(translate).join('\n')}
    return (given) => {
      ({ u, RAIN, SCOPE, spread, scopeDepth } = given)
      if (given.spreadEdge) return bloomUv(given.uv)
      return rainStreak(given.uv, given.behind, given.glow)
    }`)(...keys.map((k) => lib[k]))
  const W = 1920, H = 1080
  return ({ uv, time = 300, strength = 0.4, on = true, cover = false, depthScale = 1, scope = false, spreadEdge = false, depth = () => 0, behind = [0.15, 0.15, 0.15], glow = [0, 0, 0] }) => make({
    uv, RAIN: on, SCOPE: scope, spreadEdge, behind, glow: glow.map(v => f(v * 0.38)), spread: [480, 270], scopeDepth: depth,
    u: { rain: [f(W / H), f(time), f(strength), cover ? 1 : 0], srcStep: [W * depthScale, H * depthScale, 1 / W, 1 / H], uvMax: [1, 1], uvClamp: [1 - 0.5 / W, 1 - 0.5 / H], spreadMax: [360 / 480, 171 / 270] },
  })
}
