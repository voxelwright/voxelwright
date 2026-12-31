// The far model's draws, kept from frame to frame (page/far.ts `FarDraws`, #974). On a ROG Ally the loop that chose
// them cost about 1.1 ms of the page's thread a frame, testing every held section and run whether or not the eye moved.
// This holds the kept list to what that loop drew: over a fixed listing and a path of eyes (standing, turning, moving
// across a detail level's edge, a face's plane, the reach and the view's edge, with neon lights, and bands arriving and
// being let go), the calls issued are the old loop's, at every step, with adjacent runs of a section as one draw; and a
// standing eye issues its draws without testing a section. Nothing here is timed; `--bench` prints ms a frame.
//
//   node test/far-draws.mjs            the check
//   node test/far-draws.mjs --bench    the old loop and the kept list, ms a frame, standing and moving
import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { packFaces } from '../sf/far/codec.ts'

// A page with one standalone landmark. Load its realm before importing the renderer.
const landmark = { id: 42, tile: [0, -3], lo: [100, 0, -12500], hi: [500, 1500, -12100], file: 'standalone', bytes: 300 }
globalThis.document = { getElementById: id => id === 'realm' ? { textContent: JSON.stringify({ bay: { far: [landmark] } }) } : null }
const { LOCAL } = await import('../page/local.ts')
delete globalThis.document
globalThis.location = new URL('https://example.invalid/?farcull=0&farfaces=100000')
const { FarDraws, farCutReach, touchesChanged, far } = await import('../page/far.ts')

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

// ── A fixed listing: a grid of tiles, each with two bands and a landing cut on some, of sections with runs ──
let seed = 974
const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const SIZE = 2000, GRID = 14, C = 2, LODS = [1.2, 0.6, 0.3]
const buffer = (label) => ({ label })
const band = (t, k, n) => {
  const sections = []
  let face = 0
  for (let i = 0; i < n; i++) {
    const x = t.x * SIZE + rand() * (SIZE - 300), z = t.z * SIZE + rand() * (SIZE - 300), w = 40 + rand() * 250, d = 40 + rand() * 250, y = rand() * 40, h = 30 + rand() * 900
    const a = rand() * Math.PI * 2
    const runs = []
    for (let way = 0; way < 6; way++) {
      const count = 1 + Math.floor(rand() * 400)
      runs.push({ way, start: face, count, lods: LODS.map((_, li) => Math.floor(count / (2 << li))) })
      face += count
    }
    sections.push({ s: { layer: rand() < 0.05 ? 'hero' : 'walls', c0: [Math.cos(a), 0, Math.sin(a)], c2: [-Math.sin(a), 0, Math.cos(a)], runs, lo: [x, y, z], hi: [x + w, y + h, z + d] }, slot: slots++ })
  }
  for (const { s } of sections) for (let a = 0; a < 3; a++) { t.lo[a] = Math.min(t.lo[a], s.lo[a]); t.hi[a] = Math.max(t.hi[a], s.hi[a]) }
  return { buffer: buffer(`${t.key}/${k}`), sections }
}
let slots = 0
const tiles = []
for (let x = -GRID / 2; x < GRID / 2; x++) for (let z = -GRID / 2; z < GRID / 2; z++) {
  const t = { key: `${x}_${z}`, x, z, lo: [x * SIZE, 0, z * SIZE], hi: [(x + 1) * SIZE, 1, (z + 1) * SIZE], anyHeld: true, lastSeen: 0, lastD: 0, full: true, listed: [true, true, (x + z) % 5 === 0], held: [null, null, null] }
  t.held[0] = band(t, 0, 4 + Math.floor(rand() * 6))
  if (rand() < 0.6) t.held[1] = band(t, 1, 3 + Math.floor(rand() * 5))
  if (t.listed[C]) t.held[C] = band(t, C, 3)
  tiles.push(t)
}

// ── The view: the same planes `setPlanes` makes ──
const planes = new Float64Array(12)
const viewOf = (yaw, pitch, tanHalf, aspect) => {
  const forward = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)]
  const right = [Math.cos(yaw), 0, Math.sin(yaw)]
  const up = [right[1] * forward[2] - right[2] * forward[1], right[2] * forward[0] - right[0] * forward[2], right[0] * forward[1] - right[1] * forward[0]]
  const tx = tanHalf * aspect * 1.05, ty = tanHalf * 1.05
  for (let a = 0; a < 3; a++) {
    planes[a] = forward[a] * tx - right[a]; planes[3 + a] = forward[a] * tx + right[a]
    planes[6 + a] = forward[a] * ty - up[a]; planes[9 + a] = forward[a] * ty + up[a]
  }
}
const inView = (ex, ey, ez, lo, hi) => {
  const l0 = lo[0] - ex, l1 = lo[1] - ey, l2 = lo[2] - ez
  const h0 = hi[0] - ex, h1 = hi[1] - ey, h2 = hi[2] - ez
  for (let k = 0; k < 12; k += 3) {
    const nx = planes[k], ny = planes[k + 1], nz = planes[k + 2]
    if (nx * (nx > 0 ? h0 : l0) + ny * (ny > 0 ? h1 : l1) + nz * (nz > 0 ? h2 : l2) < 0) return false
  }
  return true
}
const away = (ex, ey, ez, lo, hi) => {
  const dx = ex < lo[0] ? lo[0] - ex : ex > hi[0] ? ex - hi[0] : 0
  const dy = ey < lo[1] ? lo[1] - ey : ey > hi[1] ? ey - hi[1] : 0
  const dz = ez < lo[2] ? lo[2] - ez : ez > hi[2] ? ez - hi[2] : 0
  return Math.hypot(dx, dy, dz)
}
const facing = (way, s, ex, ey, ez) => {
  if (way === 1) return ey > s.lo[1]
  const axis = way < 4 ? s.c0 : s.c2
  const sign = way & 1 ? 1 : -1
  const sx = sign * axis[0], sy = sign * axis[1], sz = sign * axis[2]
  return sx * (ex - (sx > 0 ? s.lo[0] : s.hi[0]))
    + sy * (ey - (sy > 0 ? s.lo[1] : s.hi[1]))
    + sz * (ez - (sz > 0 ? s.lo[2] : s.hi[2])) > 0
}

// ── The loop as `pass` ran it on main before #974, word for word but for the names it reads ──
let oracleTests = 0
const levels = new Map()
const oracle = (out, blockBind, blockStride, v) => {
  const { ex, ey, ez, cutReach, inv10Focal, exact, furthCells, changed, neonBoxes, neonCount } = v
  const hitsNeon = (lo, hi) => {
    for (let i = 0; i < neonCount; i++) {
      const o = i * 6
      if (hi[0] >= neonBoxes[o] && lo[0] <= neonBoxes[o + 3] && hi[1] >= neonBoxes[o + 1] && lo[1] <= neonBoxes[o + 4] && hi[2] >= neonBoxes[o + 2] && lo[2] <= neonBoxes[o + 5]) return true
    }
    return false
  }
  const neon = []
  let faces = 0, sections = 0, drawn = 0
  for (let ti = 0; ti < tiles.length; ti++) {
    const t = tiles[ti]
    if (!t.anyHeld || t.lastSeen <= 0 || t.lastD > furthCells || changed.has(t.key)) continue
    const fdx = Math.max(Math.abs(t.lo[0] - ex), Math.abs(t.hi[0] - ex))
    const fdy = Math.max(Math.abs(t.lo[1] - ey), Math.abs(t.hi[1] - ey))
    const fdz = Math.max(Math.abs(t.lo[2] - ez), Math.abs(t.hi[2] - ez))
    if (Math.hypot(fdx, fdy, fdz) < cutReach) continue
    const cut = t.held[C]
    if (exact && !t.listed[C]) continue
    drawn++
    const tileNeon = neonCount > 0 && hitsNeon(t.lo, t.hi)
    const useCut = (!t.full || exact) && cut && cut !== 'coming'
    const kFrom = useCut ? C : 0
    const kTo = useCut ? C + 1 : C
    for (let bk = kFrom; bk < kTo; bk++) {
      const h = t.held[bk]
      if (!h || h === 'coming') continue
      let vbufBound = false
      const secs = h.sections
      for (let si = 0; si < secs.length; si++) {
        const { s, slot } = secs[si]
        oracleTests++
        const sfx = Math.max(Math.abs(s.lo[0] - ex), Math.abs(s.hi[0] - ex))
        const sfy = Math.max(Math.abs(s.lo[1] - ey), Math.abs(s.hi[1] - ey))
        const sfz = Math.max(Math.abs(s.lo[2] - ez), Math.abs(s.hi[2] - ez))
        if (Math.hypot(sfx, sfy, sfz) < cutReach) continue
        if (!inView(ex, ey, ez, s.lo, s.hi)) continue
        const ds = away(ex, ey, ez, s.lo, s.hi)
        const least = ds * inv10Focal
        let k = -1
        if (s.layer !== 'hero') {
          for (let li = 0; li < LODS.length; li++) if (LODS[li] <= least) { k = li; break }
        }
        levels.set(k, (levels.get(k) ?? 0) + 1)
        const secNeon = tileNeon && hitsNeon(s.lo, s.hi)
        let bound = false
        const runs = s.runs
        for (let ri = 0; ri < runs.length; ri++) {
          const run = runs[ri]
          if (!facing(run.way, s, ex, ey, ez)) continue
          const count = k < 0 ? run.count : run.lods[k]
          if (!count) continue
          if (!vbufBound) { out.setVertexBuffer(0, h.buffer); vbufBound = true }
          if (!bound) { out.setBindGroup(1, blockBind, [slot * blockStride]); bound = true }
          out.draw(4, count, 0, run.start)
          if (secNeon) neon.push([h.buffer, slot, run.start, count])
          faces += count
        }
        if (bound) sections++
      }
    }
  }
  if (neon.length) {
    out.setPipeline('neon')
    let lastBuf = null, lastSlot = -1
    for (const [buf, slot, start, count] of neon) {
      if (buf !== lastBuf) { out.setVertexBuffer(0, buf); lastBuf = buf }
      if (slot !== lastSlot) { out.setBindGroup(1, blockBind, [slot * blockStride]); lastSlot = slot }
      out.draw(4, count, 0, start)
    }
  }
  return { faces, sections, drawn }
}

/** A pass that writes down its calls; `merged()` joins draws that follow on (same band, section, next faces). */
const recorder = () => {
  const calls = []
  return {
    calls,
    setVertexBuffer: (_, b) => calls.push(['vb', b.label]),
    setBindGroup: (_, g, offsets, start = 0, length = offsets.length) => calls.push(['bg', g, Array.from(offsets).slice(start, start + length).join(',')]),
    draw: (v, n, fv, fi) => calls.push(['draw', v, n, fv, fi]),
    setPipeline: (p) => calls.push(['pipe', p]),
    merged() {
      const out = []
      for (const c of calls) {
        const last = out[out.length - 1]
        if (c[0] === 'draw' && last?.[0] === 'draw' && last[4] + last[2] === c[4]) { last[2] += c[2]; continue }
        out.push([...c])
      }
      return out.map((c) => c.join(' '))
    },
  }
}
const nullPass = { setVertexBuffer() {}, setBindGroup() {}, draw() {}, setPipeline() {} }

// ── A frame: the planner's part (what `pass` sets on the tiles before the loop), then the loop ──
const neonBoxes = new Float64Array(12)
const view = { ex: 0, ey: 0, ez: 0, planes, cutReach: 0, inv10Focal: 0, exact: false, furthCells: 160_000, changed: new Set(), neonBoxes, neonCount: 0 }
const setFrame = (e) => {
  viewOf(e.yaw, e.pitch ?? -0.05, e.tanHalf ?? 0.45, 16 / 9)
  Object.assign(view, { ex: e.x, ey: e.y, ez: e.z, cutReach: e.reach ?? 3000, inv10Focal: 0.75 / (10 * (e.tall ?? 720) / (2 * (e.tanHalf ?? 0.45))), exact: !!e.exact, neonCount: e.neon ? 2 : 0 })
  if (e.neon) neonBoxes.set([e.x - 4000, 0, e.z - 9000, e.x + 2000, 600, e.z - 2000, e.x + 3000, 0, e.z + 1000, e.x + 6000, 900, e.z + 5000])
  for (const t of tiles) {
    const d = away(e.x, e.y, e.z, t.lo, t.hi)
    t.lastSeen = d < view.furthCells && inView(e.x, e.y, e.z, t.lo, t.hi) ? 1 : 0
    t.lastD = d
  }
}

const draws = new FarDraws(LODS, C)
const BIND = 'blocks', STRIDE = 256
const compare = (e, what) => {
  setFrame(e)
  const a = recorder(), b = recorder()
  const want = oracle(a, BIND, STRIDE, view)
  draws.issue(b, BIND, STRIDE, tiles, view)
  if (draws.neonDraws) { b.setPipeline('neon'); draws.issueNeon(b, BIND, STRIDE) }
  const am = a.merged(), bm = b.calls.map((c) => c.join(' '))
  let same = am.length === bm.length && am.every((c, i) => c === bm[i])
  same &&= want.faces === draws.faces && want.sections === draws.sections && want.drawn === draws.drawn
  if (!same) {
    const at = am.findIndex((c, i) => c !== bm[i])
    console.log(`    ${what}: old ${want.faces} faces ${want.sections} sections ${want.drawn} tiles, kept ${draws.faces}/${draws.sections}/${draws.drawn}; first difference at call ${at}: ${am[at]} | ${bm[at]}`)
  }
  return { same, oldDraws: a.calls.filter((c) => c[0] === 'draw').length, draws: b.calls.filter((c) => c[0] === 'draw').length, faces: want.faces }
}

if (process.argv.includes('--bench')) {
  const bench = (name, path, run) => {
    for (let i = 0; i < 200; i++) { setFrame(path(i)); run() }
    const frames = 2000
    let ms = 0
    for (let i = 0; i < frames; i++) { setFrame(path(i)); const t0 = performance.now(); run(); ms += performance.now() - t0 }
    console.log(`  ${name.padEnd(28)} ${(ms / frames).toFixed(4)} ms a frame`)
  }
  const standing = () => ({ x: 300, y: 30, z: 6000, yaw: 0 })
  const chase = (i) => ({ x: 300 + Math.sin(i * 0.01) * 900, y: 30, z: 6000 - (i % 1200) * 5, yaw: Math.sin(i * 0.013) * 0.6 })
  setFrame(standing(0))
  const r = recorder(); oracle(r, BIND, STRIDE, view)
  console.log(`  listing: ${tiles.length} tiles, ${slots} sections; standing: ${r.calls.filter((c) => c[0] === 'draw').length} draws`)
  bench('old loop, standing', standing, () => oracle(nullPass, BIND, STRIDE, view))
  bench('kept list, standing', standing, () => draws.issue(nullPass, BIND, STRIDE, tiles, view))
  bench('old loop, moving (chase)', chase, () => oracle(nullPass, BIND, STRIDE, view))
  bench('kept list, moving (chase)', chase, () => draws.issue(nullPass, BIND, STRIDE, tiles, view))
  process.exit(0)
}

// ── The path ──
console.log('far-draws: the kept list against the loop it replaces')
const path = []
const start = { x: 300, y: 30, z: 6000, yaw: 0 }
for (let i = 0; i < 3; i++) path.push({ ...start, what: 'standing' })
for (let i = 1; i <= 12; i++) path.push({ ...start, yaw: i * 0.07, what: 'turning on the spot (frustum edge)' })
for (let i = 1; i <= 40; i++) path.push({ ...start, z: start.z - i * 37, yaw: 0.84 - i * 0.02, what: 'driving and turning (reach, detail, faces)' })
for (let i = 1; i <= 10; i++) path.push({ ...start, z: start.z - 1480, y: 30 + i * 60, what: 'rising through roofs (facing up)' })
for (let i = 1; i <= 8; i++) path.push({ ...start, z: start.z - 1480 - i * 50, neon: true, what: 'neon lights' })
for (let i = 1; i <= 4; i++) path.push({ ...start, tall: 720 + i * 90, what: 'picture size (detail levels)' })
for (let i = 1; i <= 4; i++) path.push({ ...start, exact: true, reach: 1000, what: 'at the landing (cut, reach)' })
let mismatches = 0, steps = 0, oldDraws = 0, newDraws = 0, faces = 0
for (const e of path) {
  const r = compare(e, e.what)
  steps++; if (!r.same) mismatches++
  oldDraws += r.oldDraws; newDraws += r.draws; faces += r.faces
}
check(mismatches === 0, `the kept list issues the old loop's calls at all ${steps} steps (standing, turning, driving across the reach, detail levels and faces' planes, neon, picture size, the landing): ${mismatches} differ`)
check([-1, 0, 1, 2].every((k) => levels.get(k) > 0), `the path draws sections at every detail level (full: ${levels.get(-1)}, then ${[0, 1, 2].map((k) => levels.get(k) ?? 0).join(', ')})`)
check(faces > 0 && newDraws < oldDraws, `adjacent runs of a section are one draw: ${newDraws} draws for the old ${oldDraws}, the same ${faces} faces`)

// A standing eye: the list is issued again, no section tested.
setFrame(start)
draws.issue(nullPass, BIND, STRIDE, tiles, view)
const rebuilt = draws.rebuilds, tested = draws.sectionTests
let same = true
for (let i = 0; i < 30; i++) { const r = compare(start, 'standing'); same &&= r.same }
check(draws.rebuilds === rebuilt && draws.sectionTests === tested && same, `a standing eye over 30 frames: ${draws.rebuilds - rebuilt} rebuilds, ${draws.sectionTests - tested} section tests, the same calls`)
// (What the old loop did standing: every section tested every frame. If this fails the check above proves nothing.)
const before = oracleTests
for (let i = 0; i < 30; i++) oracle(nullPass, BIND, STRIDE, view)
check(oracleTests - before > 30 * 100, `(the old loop, standing, tested ${oracleTests - before} sections in those 30 frames)`)

// A band let go, one arriving: the list follows at once, and holds no buffer it was given before.
const t = tiles.find((x) => x.lastSeen > 0 && x.held[1] && !x.listed[C])
const gone = t.held[1]
t.held[1] = null
check(compare(start, 'a band let go').same && !draws.bufs.includes(gone.buffer), 'a band let go: drawn no more the next frame, its buffer not kept')
t.held[1] = band(t, 1, 5)
check(compare(start, 'a band arriving').same, 'a band arriving: drawn the next frame')
t.held[1] = 'coming'
check(compare(start, 'a band coming').same, "a band coming (not yet held): not drawn")
const before2 = draws.rebuilds
view.changed.add(t.key)
check(compare(start, 'a tile changed').same && draws.rebuilds > before2, 'a tile the world was changed in: left to the cells the next frame')
view.changed.clear()
check(compare(start, 'after').same, 'and drawn again once forgotten')

// A landmark's own tile (#2325) spans several and is none of them. Past eight boxes of edits a tile is the cells' whole, and
// what was blown off a bridge there came back in its far faces. Its sections that reach the tile are the cells' now, as far
// as cells show a landmark; further off nothing else has them, and they stay.
{
  const ownDraws = new FarDraws(LODS, C)
  const section = (z, slot) => ({ s: { layer: 'hero', c0: [1, 0, 0], c2: [0, 0, 1], runs: [{ way: 1, start: slot * 10, count: 10, lods: [10, 10, 10] }], lo: [100, 0, z], hi: [200, 20, z + 1900] }, slot })
  // A bridge 6 tiles long ahead of the eye, a section in each.
  const bridge = { key: 'own-1', own: true, lo: [100, 0, -12_000], hi: [200, 20, -100], anyHeld: true, lastSeen: 1, lastD: 0, full: true, owned: false, listed: [true, false, false], held: [{ buffer: buffer('own'), sections: [1, 2, 3, 4, 5, 6].map((k) => section(-k * SIZE + 50, k)) }, null, null] }
  setFrame({ x: 150, y: 400, z: 2000, yaw: 0, reach: 1000 })
  const ownView = { ...view, changed: new Set(), changedTurn: 0, tileSize: SIZE, landmarkReach: 9000 }
  const drawn = () => { const r = recorder(); ownDraws.issue(r, BIND, STRIDE, [bridge], ownView); return r.calls.filter((c) => c[0] === 'draw').flatMap((c) => Array.from({ length: c[2] / 10 }, (_, i) => c[4] / 10 + i)).join() }
  const whole = drawn()
  for (const k of [2, 6]) ownView.changed.add(`0_${-k}`)
  ownView.changedTurn++
  const holed = drawn(), rebuilt = ownDraws.rebuilds
  drawn()
  check(whole === '1,2,3,4,5,6' && holed === '1,3,4,5,6' && ownDraws.rebuilds === rebuilt, `a landmark's own faces in a tile that was changed are the cells' near by (${whole} -> ${holed}), and past the last cells that show one they stay`)
  ownView.changed.clear(); ownView.changedTurn++
  check(drawn() === whole, 'and drawn again once forgotten')
  check(touchesChanged(new Set(['-1_0']), SIZE, -1, 0, 5, 5) && !touchesChanged(new Set(['-1_0', '0_1', '1_0']), SIZE, 0, 0, SIZE, SIZE), 'a box that ends at a tile is not in it')
}

// Early-Z opaque split (#1181): distant full-tile non-dissolving sections outside edits route to issueOpaque,
// while boundary, dissolving, non-full, and edited sections stay on issue (and total faces remain identical).
{
  const splitDraws = new FarDraws(LODS, C)
  setFrame(start)
  for (const t of tiles) {
    for (let bk = 0; bk < 3; bk++) {
      const h = t.held[bk]
      if (h && h !== 'coming') h.born = 0
    }
  }
  const refRec = recorder()
  const want = oracle(refRec, BIND, STRIDE, view)
  const boundaryRec = recorder(), opaqueRec = recorder()
  const opaqueView = { ...view, opaqueReach: view.cutReach * 1.15, nowSec: 5.0, edits: [] }
  splitDraws.issue(boundaryRec, BIND, STRIDE, tiles, opaqueView)
  splitDraws.issueOpaque(opaqueRec, BIND, STRIDE)
  const countFaces = (r) => r.calls.reduce((sum, c) => sum + (c[0] === 'draw' ? c[2] : 0), 0)
  const bFaces = countFaces(boundaryRec), oFaces = countFaces(opaqueRec)
  check(oFaces > 0 && bFaces > 0 && oFaces + bFaces === want.faces && splitDraws.faces === want.faces,
    `opaque Early-Z split partitions distant full-tile sections (${oFaces} opaque + ${bFaces} boundary = ${want.faces} faces)`)

  // A freshly arrived band (born 0.1s ago, dissolving for 0.36s) stays on boundary until dissolve completes, then auto-rebuilds into opaque.
  const dissolvingTile = tiles.find((x) => x.lastSeen > 0 && x.full && x.lastD > opaqueView.opaqueReach + SIZE && x.held[0] && x.held[0] !== 'coming')
  check(Boolean(dissolvingTile), 'fixture has a distant visible full tile for dissolve test')
  if (dissolvingTile) {
    const orig = dissolvingTile.held[0]
    dissolvingTile.held[0] = { ...orig, born: 4.9 }
    const b1 = recorder(), o1 = recorder()
    splitDraws.issue(b1, BIND, STRIDE, tiles, { ...opaqueView, nowSec: 5.0 })
    splitDraws.issueOpaque(o1, BIND, STRIDE)
    const o1Faces = countFaces(o1)
    const beforeRebuilds = splitDraws.rebuilds
    const b2 = recorder(), o2 = recorder()
    splitDraws.issue(b2, BIND, STRIDE, tiles, { ...opaqueView, nowSec: 5.5 })
    splitDraws.issueOpaque(o2, BIND, STRIDE)
    const o2Faces = countFaces(o2)
    check(splitDraws.rebuilds > beforeRebuilds && o2Faces > o1Faces && countFaces(b2) + o2Faces === want.faces,
      `dissolving band stays on boundary during fade (${o1Faces} opaque) and promotes automatically once faded (${o2Faces} opaque)`)
    dissolvingTile.held[0] = orig
  }

  // An edit box overlapping a distant section keeps that section on boundary (never opaque).
  const editedTile = tiles.find((x) => x.lastSeen > 0 && x.full && x.lastD > opaqueView.opaqueReach + SIZE && x.held[0] && x.held[0] !== 'coming')
  check(Boolean(editedTile), 'fixture has a distant visible full tile for edit/ownership tests')
  if (editedTile) {
    const oBase = recorder()
    splitDraws.issue(recorder(), BIND, STRIDE, tiles, { ...opaqueView, nowSec: 6.0, editBoxes: new Float64Array(0), editCount: 0 })
    splitDraws.issueOpaque(oBase, BIND, STRIDE)
    const bEdit = recorder(), oEdit = recorder()
    const editBoxes = new Float64Array([...editedTile.lo, ...editedTile.hi])
    splitDraws.issue(bEdit, BIND, STRIDE, tiles, { ...opaqueView, nowSec: 6.0, editBoxes, editCount: 1 })
    splitDraws.issueOpaque(oEdit, BIND, STRIDE)
    check(countFaces(oEdit) < countFaces(oBase) && countFaces(bEdit) + countFaces(oEdit) === want.faces,
      `edited section drops out of opaque list (${countFaces(oBase)} -> ${countFaces(oEdit)}) while preserving total faces`)

    // A non-grounded tile (owned === false, e.g. landmark-only tile over marched sea/hills) stays on boundary, never opaque.
    editedTile.owned = false
    const bUnowned = recorder(), oUnowned = recorder()
    splitDraws.issue(bUnowned, BIND, STRIDE, tiles, { ...opaqueView, nowSec: 6.0, editBoxes: new Float64Array(0), editCount: 0 })
    splitDraws.issueOpaque(oUnowned, BIND, STRIDE)
    check(countFaces(oUnowned) < countFaces(oBase) && countFaces(bUnowned) + countFaces(oUnowned) === want.faces,
      `non-grounded tile (owned=false) stays on boundary (${countFaces(oBase)} -> ${countFaces(oUnowned)}) while preserving total faces`)
    editedTile.owned = true
  }
}

// Cross-fade inner band culling (#1657): a tile and section wholly inside 455–470 m (4550–4700 cells) at 500 m reach
// must NOT be culled by CPU `cutReach` (which previously subtracted only 250 cells instead of the shader's 500-cell band).
{
  const bandDraws = new FarDraws(LODS, C)
  const bandSec = {
    s: {
      layer: 'walls',
      c0: [1, 0, 0],
      c2: [0, 0, 1],
      runs: [{ way: 1, start: 0, count: 42, lods: [42, 42, 42] }],
      lo: [4550, 0, -50],
      hi: [4700, 100, 50],
    },
    slot: 0,
  }
  const bandTile = {
    key: 'band-455-470',
    anyHeld: true,
    lastSeen: 1,
    lastD: 4625,
    full: true,
    owned: true,
    lo: [4550, 0, -50],
    hi: [4700, 100, 50],
    listed: [true, false, false],
    held: [{ buffer: buffer('band'), sections: [bandSec], born: 0 }, null, null],
  }
  const bandPlanes = new Float64Array([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0])
  const baseBandView = {
    ex: 0, ey: 50, ez: 0, planes: bandPlanes, inv10Focal: 0.0005,
    exact: false, furthCells: 160_000, changed: new Set(), neonBoxes: new Float64Array(0), neonCount: 0,
  }
  // The same section straddles the eye and the handover. Only its ordinary
  // faces take the Min cutoff. Changing preset at rest must rebuild the list.
  const near = { ...bandSec.s, lo: [0, 0, -50], runs: [{ way: 1, start: 0, count: 42, lods: [3, 8, 25] }] }
  const tower = { ...near, layer: 'hero', runs: [{ ...near.runs[0], start: 42 }] }
  const mixed = [{ ...bandTile, lo: near.lo, held: [{ buffer: buffer('mixed'), sections: [{ s: near, slot: 0 }, { s: tower, slot: 1 }] }, null, null] }]
  const lod = new FarDraws([4, 2, 1], C)
  const faces = minFaceMetres => {
    lod.prepare(mixed, { ...baseBandView, cutReach: farCutReach(5000), minFaceMetres })
    return lod.faces
  }
  check(faces(0) === 84 && faces(4) === 45 && faces(0) === 84, 'Min drops fine faces inside the handover without thinning landmarks or reusing the list after a preset switch')
  const cut500 = farCutReach(5000)
  const rec = recorder()
  bandDraws.issue(rec, BIND, STRIDE, [bandTile], { ...baseBandView, cutReach: cut500 })
  const drawnFaces = rec.calls.reduce((sum, c) => sum + (c[0] === 'draw' ? c[2] : 0), 0)
  const recOld = recorder()
  bandDraws.issue(recOld, BIND, STRIDE, [bandTile], { ...baseBandView, cutReach: 5000 - 250 })
  const oldFaces = recOld.calls.reduce((sum, c) => sum + (c[0] === 'draw' ? c[2] : 0), 0)
  check(cut500 === 4500 && drawnFaces === 42 && oldFaces === 0,
    `farCutReach(5000)=${cut500} keeps a 455–470 m cross-fade section (${drawnFaces} faces; old 4750 culled it to ${oldFaces})`)
}

// #3114. Run the actual planner, uploads and draws against a tiny FAR1 listing. Only the
// network, clock and GPU are doubles. The old hero has a different id, so it must match by bounds.
{
  const tile = (layer, id, count, box = landmark, ...extra) => {
    const boxes = [box, ...extra]
    const words = new Uint32Array(count * 5 * boxes.length)
    for (let i = 4; i < words.length; i += 5) words[i] = id
    const sections = boxes.map(({ lo, hi, way = 5 }, i) => ({
      layer, start: i * count, count, lo, hi, pos: lo, cell: 1, c0: [1, 0, 0], c2: [0, 0, 1],
      runs: [{ way, start: i * count, count, lods: [count] }],
    }))
    return packFaces({ grouped: true, sections }, new Uint8Array(words.buffer), false)
  }
  const files = { city: tile('hero', 7, 3), detail: tile('hero-coated', 42, 4), cut: tile('hero', 7, 5), standalone: tile('hero-coated', 42, 6) }
  const rec = path => ({ path, bytes: files[path].length })
  const landing = { eye: [0, 0, 0], yaw: 0, pitch: 0, heights: [720], tiles: { '0_-3': rec('cut') } }
  const listing = { size: 5000, bands: [4, 0], lods: [1], tiles: { '0_-3': [rec('city'), rec('detail')] }, landing }
  const pending = new Map(), requests = []
  let now = 10_000, opened, delivered
  mock.method(performance, 'now', () => now)
  const prepare = mock.method(FarDraws.prototype, 'prepare')
  const fetch = globalThis.fetch
  globalThis.fetch = async url => {
    const name = new URL(url).pathname.split('/').at(-1)
    if (name.endsWith('.br')) return new Response(null, { status: 404 })
    requests.push(name)
    const response = Promise.withResolvers()
    pending.set(name, response)
    return response.promise
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const deliver = async (...names) => {
    now += 15 // The next draw samples these uploads at age 1 ms.
    delivered = now
    for (const name of names) {
      assert.ok(pending.has(name), `expected ${name}, requested ${requests}`)
      pending.get(name).resolve(new Response(files[name]))
      pending.delete(name)
    }
    await flush()
  }
  Object.assign(globalThis, { requestAnimationFrame: queueMicrotask, GPUShaderStage: {}, GPUBufferUsage: {}, GPUTextureUsage: {}, GPUColorWrite: {} })
  const noop = () => {}, resource = () => ({ destroy: noop })
  const device = {
    limits: { minUniformBufferOffsetAlignment: STRIDE },
    queue: { writeBuffer(buffer, offset, data, start = 0, count = data.length - start) {
      const bytes = data.BYTES_PER_ELEMENT
      buffer.bytes.set(new Uint8Array(data.buffer, data.byteOffset + start * bytes, count * bytes), offset)
    } },
    createBindGroupLayout: resource, createPipelineLayout: resource, createBindGroup: desc => desc,
    createBuffer: ({ size }) => ({ bytes: new Uint8Array(size), destroy: noop }),
    createSampler: resource, createTexture: () => ({ createView: resource, destroy: noop }),
    createShaderModule: () => ({ getCompilationInfo: () => ({ messages: [] }) }), createRenderPipelineAsync: async desc => desc,
  }
  // Issued faces can all be discarded by the depth pass. Read B.born at the actual
  // dynamic offset, and light.w from the bound view, before the equal-depth pass.
  const depthDraws = []
  const encoder = { beginRenderPass() {
    let entry, faces, clock, sections, offset
    return {
      setViewport: noop, setScissorRect: noop, end: noop,
      setPipeline(p) { entry = p.fragment.entryPoint },
      setVertexBuffer(_, buffer) { faces = buffer },
      setBindGroup(i, group, offsets) {
        const buffer = group.entries[0].resource.buffer
        if (i === 0 && buffer) clock = new DataView(buffer.bytes.buffer).getFloat32(31 * 4, true)
        if (i === 1) { sections = new DataView(buffer.bytes.buffer); offset = offsets[0] }
      },
      draw() {
        if (entry === 'fsBoundaryDepth') depthDraws.push({ faces, offset, clock, born: sections.getFloat32(offset + 44, true) })
      },
    }
  } }
  const open = (city = listing) => {
    opened = now
    return far(device, 'rgba8unorm', { screen: {}, sun: { s: [0, 1, 0] }, farCover: noop }, '/city/', city)
  }
  let scene = await open()
  const draw = (y = 0, yaw = 0) => {
    now++
    depthDraws.length = 0
    scene.draw(encoder, { size: [1280, 720], depth: {} },
      { eye: [0, y, 0], forward: [Math.sin(yaw), 0, -Math.cos(yaw)], right: [Math.cos(yaw), 0, Math.sin(yaw)], up: [0, 1, 0], tanHalf: 0.25 })
    return scene.stats.faces
  }
  const checkBirth = (key, fade, what) => {
    const [tiles] = prepare.mock.calls.at(-1).arguments
    const held = tiles.find(t => t.key === key).held[0]
    const bound = depthDraws.filter(d => d.faces === held.buffer)
    assert.deepEqual(bound.map(d => d.offset), held.sections.map(s => s.slot * STRIDE))
    assert.ok(bound.length && bound.every(d => d.clock === Math.fround((now - opened) / 1000)))
    const expected = fade ? Math.fround((delivered - opened) / 1000) : 0
    check(Math.fround(held.born) === expected && bound.every(d => d.born === expected),
      `${what} (held ${held.born}, bound ${bound.map(d => d.born.toFixed(3))}, expected ${expected.toFixed(3)})`)
  }
  draw()
  assert.deepEqual(requests, ['cut'])
  await deliver('cut')
  scene.shown()
  assert.equal(draw(), 5, scene.stats.error)
  assert.deepEqual(requests, ['cut'], 'the first picture needs only the cut')
  scene.left()
  const leave = async () => {
    draw(300) // 30 m outside the landing, dropping its cut
    await flush()
    await deliver('city', 'detail')
  }
  await leave()
  await deliver('standalone')
  assert.equal(draw(300), 6, scene.stats.error)
  checkBirth('own-42', true, 'outside the landing the standalone still fades in after the cut was dropped')
  assert.equal(scene.held().length, 3)
  const warm = draw()
  assert.ok(scene.whole)
  assert.equal(warm, 6, 'warm exact return with complete regular bands must draw the standalone landmark')
  assert.equal(draw(), 6, 'stationary reuse keeps the replacement')
  assert.equal(requests.length, 4, 'no extra cut or band fetch on a complete return')

  scene.cutAlone = true
  check(draw() === 0, 'cutAlone excludes the resident replacement with a fixed camera and unchanged bands')
  scene.cutAlone = false
  check(draw() === 6, 'restoring eligibility invalidates the cached draw list at the same eye')

  scene.releaseHeld()
  await leave()
  assert.equal(draw(), 0, 'both sources absent while the replacement loads')
  assert.equal(scene.whole, false, 'stripped bands cannot complete the view on their own')
  await deliver('standalone')
  assert.equal(draw(), 6)
  assert.ok(scene.whole)

  const partialReturn = async () => {
    scene.releaseHeld()
    draw(300)
    await flush()
    await deliver('city', 'standalone')
    assert.equal(draw(), 6, 'the pending cut leaves the resident replacement visible')
    assert.equal(draw(), 6)
    assert.deepEqual([...pending.keys()].sort(), ['cut', 'detail'])
  }
  await partialReturn()
  await deliver('cut')
  assert.equal(draw(), 5, 'the loaded cut takes over, exactly once')
  assert.ok(scene.whole)
  check(draw(12) === 6 && draw(0, 0.1) === 6, 'moving or turning off the exact view uses the full replacement while detail loads')
  await deliver('detail')
  assert.equal(draw(), 5, 'exact view keeps the cut when detail arrives')
  assert.equal(draw(12), 6, 'non-exact view with full detail drops the cut')
  assert.equal(draw(), 6, 'exact re-entry after cut removal')

  scene.releaseHeld()
  draw(300)
  await flush()
  await deliver('city')
  draw()
  // The exact cut kept only a neighbour. Its omitted landmark was occluded in the
  // baked view, even though a regular band of this same tile would show it.
  const originalCut = files.cut
  const neighbour = { lo: [800, 0, -12500], hi: [900, 500, -12100] }
  files.cut = tile('hero', 8, 2, neighbour)
  await deliver('cut', 'detail')
  assert.equal(draw(), 2)
  check(scene.whole, 'an exact cut is complete without waiting for an intentionally omitted landmark')
  await deliver('standalone')
  check(draw() === 2, 'a late standalone cannot add an occluded landmark to the exact cut')
  files.cut = originalCut

  await partialReturn()
  pending.get('cut').reject(new Error('test cut failure'))
  pending.delete('cut')
  await deliver('detail')
  assert.equal(scene.stats.failed, 1)
  assert.equal(draw(), 6, 'a failed cut leaves the resident replacement visible')
  assert.ok(scene.whole)
  assert.equal(pending.size, 0, 'no retry while both bands and the replacement are resident')
  scene.destroy()

  // If the first cut fails, the regular bands reveal that a standalone replacement
  // is needed. It must still be requested before the visitor leaves the landing.
  scene = await open()
  draw()
  pending.get('cut').reject(new Error('first cut failed'))
  pending.delete('cut')
  await flush()
  scene.shown()
  draw()
  await deliver('city', 'detail')
  assert.equal(draw(), 0)
  assert.equal(scene.whole, false)
  await flush()
  await deliver('standalone')
  assert.equal(draw(), 6)
  assert.ok(scene.whole)
  scene.destroy()

  // After leaving once the planner can prefetch regular bands. Even when those
  // bands are stripped, the held exact cut needs no extra standalone fetch.
  const originalCity = files.city
  files.city = tile('hero', 7, 3, landmark, neighbour)
  files.cut = tile('hero', 7, 5, landmark, neighbour)
  scene = await open()
  draw()
  await deliver('cut')
  scene.left()
  draw()
  await deliver('city', 'detail')
  check(draw() === 10 && scene.whole && !pending.has('standalone'), 'an exact cut needs no standalone fetch after leaving')
  check(draw(12) === 8 && !scene.whole, 'complete city bands draw their neighbour and retain only the cut landmark until replaced')
  checkBirth('0_-3', true, 'ordinary city faces still fade in alongside the cut')
  check(draw() === 10 && scene.whole, 'returning while the model loads restores the whole exact cut')
  await deliver('standalone')
  check(draw(12) === 9 && scene.held().length === 3, 'the full model releases the last cut faces')
  checkBirth('own-42', false, 'city first, the standalone replaces the retained landmark without fading')
  scene.destroy()

  scene = await open()
  draw()
  await deliver('cut')
  scene.shown()
  assert.equal(draw(0, 0.1), 10)
  await deliver('city')
  assert.equal(draw(0, 0.1), 10)
  await deliver('standalone')
  assert.equal(draw(0, 0.1), 11, 'the cut still supplies the neighbour while detail is pending')
  checkBirth('own-42', false, 'standalone first, turning off the landing replaces the cut landmark without fading')
  await deliver('detail')
  assert.equal(draw(0, 0.1), 9)
  scene.destroy()
  files.city = originalCity

  // A detail band larger than the entire face budget will never arrive. The cut
  // stays resident after a turn, but it only shows part of the landmark.
  const costly = { ...listing, tiles: { '0_-3': [rec('city'), { ...rec('detail'), bytes: 1_000_000 }] } }
  scene = await open(costly)
  draw()
  await deliver('cut')
  scene.shown()
  assert.equal(draw(0, 0.1), 10, 'keep cut faces until a standalone is drawable')
  await deliver('city')
  assert.equal(draw(0, 0.1), 10)
  await deliver('standalone')
  check(draw(0, 0.1) === 11 && scene.whole && !pending.size, 'over budget, the full model replaces only its own cut sections')
  assert.equal(draw(), 10, 'the exact cut still owns its tile')
  scene.destroy()

  // A resident model with no facing runs cannot replace the cut.
  files.cut = originalCut
  files.standalone = tile('hero-coated', 42, 6, { ...landmark, way: 4 })
  scene = await open(costly)
  draw()
  await deliver('cut')
  scene.shown()
  draw(12)
  await deliver('city', 'standalone')
  check(draw(12) === 5, 'a culled replacement leaves the cut drawable')
  scene.destroy()

  // A landmark crosses two city tiles. Its west half has a complete stripped
  // band, its east half a cut. A third tile has a different model and no cut.
  const west = { lo: [-300, 0, -12500], hi: [-100, 1500, -12100] }
  const other = { ...landmark, id: 43, file: 'other', tile: [0, -4], lo: [100, 0, -16500], hi: [500, 1500, -16100] }
  LOCAL.bay.far = [{ ...landmark, lo: west.lo }, other]
  files.west = tile('hero', 42, 3, west)
  files.westCut = tile('hero', 42, 2, west)
  files.standalone = tile('hero-coated', 42, 6, west, landmark)
  files.unlisted = tile('hero', 43, 3, other)
  files.other = tile('hero', 43, 17, other)
  scene = await open({ ...listing,
    tiles: { ...listing.tiles, '-1_-3': [rec('west'), null], '0_-4': [rec('unlisted'), null] },
    landing: { ...landing, tiles: { ...landing.tiles, '-1_-3': rec('westCut') } },
  })
  scene.left()
  draw(300)
  await deliver('city', 'west', 'unlisted', 'standalone', 'other')
  assert.equal(draw(300), 29, 'both standalones are resident and in view')
  check(draw() === 12, 'the exact return excludes the unrelated resident model in a tile without a cut')
  await deliver('cut')
  check(draw() === 12, 'a partial cut cannot hide the stripped half of a split landmark or double its other half')
  check(draw(12) === 29, 'a non-exact turn keeps both ends and the unrelated model exactly once')
  await deliver('detail')
  assert.equal(pending.size, 0, 'no redundant west cut request')
  scene.destroy()

  // Only the west tile has a cut. The model's listed centre is in the east.
  scene = await open({ ...listing, tiles: { '-1_-3': [rec('west'), null] },
    landing: { ...landing, tiles: { '-1_-3': rec('westCut') } } })
  draw()
  await deliver('westCut')
  scene.shown()
  assert.equal(draw(12), 2)
  await deliver('standalone', 'other')
  assert.equal(draw(12), 29)
  checkBirth('own-42', false, 'both sections of a split landmark replace its west cut without fading')
  checkBirth('own-43', true, 'a different standalone uploaded alongside that cut still fades in')
  await deliver('west')
  scene.destroy()
  mock.restoreAll()
  globalThis.fetch = fetch
  check(pending.size === 0, 'warm landmark return, missing source, pending, loaded, unrelated and failed cuts, non-exact handoff')
}

console.log(failures.length ? `far-draws: ${failures.length} failed` : 'far-draws: ok')
process.exit(failures.length ? 1 : 0)
