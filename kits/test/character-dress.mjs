// #2498. The player's new body (engine/sf/characters/player-one.chr) and the pack format it needs:
//   - its 34 rig joints are style-c's own: names, parents, rest pose, inverse binds, scale and clips, so every clip fits
//   - it holds what it was made to hold: whole hands, a surface name on every vertex, lighter levels, few enough bytes
//   - older packs are read and written byte for byte as before; compact ones come back within what the eye can see
//   - a joint that follows another stands still at rest, and bends as its source bends
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { CHR_STATIC_FLOATS, SLOTS, SURFACES, parseCharacterPack, surfaceId, writeCharacterPack } from '../../engine/page/character-format.ts'
import { SURFACE_LOOKS } from '../../engine/page/character-materials.ts'
import { followerRig, poseFollowers } from '../../engine/page/character-followers.ts'
import { SELF_LIT_FLOATS, SELF_LIT_LIMBS } from '../../engine/page/character-renderer.ts'
import { limbFormOf, writeLimbs } from '../characters/character-limbs.ts'
import { lighterMesh, neededImages } from '../characters/characters.ts'
import { reclip } from '../../engine/sf/character-dress.mjs'

const DIR = new URL('../../engine/sf/characters/', import.meta.url).pathname
let passed = 0
const ok = (msg) => { passed++; console.log(`  ok  ${msg}`) }
const bytes = (name) => new Uint8Array(readFileSync(join(DIR, name)))
const load = (name) => parseCharacterPack(bytes(name).buffer)
const rig = load('style-c.chr'), body = load('player-one.chr')
const jointName = (a, j) => a.nodes[a.jointNodes[j]].name

// ── The rig ──
{
  assert.equal(rig.jointNodes.length, 34)
  for (let j = 0; j < 34; j++) {
    const a = rig.nodes[rig.jointNodes[j]], b = body.nodes[body.jointNodes[j]]
    assert.deepEqual(b, a, `joint ${j} ("${a.name}") has the rig's name, parent and rest pose`)
    assert.deepEqual(body.inverseBindMatrices.subarray(j * 16, j * 16 + 16), rig.inverseBindMatrices.subarray(j * 16, j * 16 + 16), `"${a.name}" has the rig's inverse bind`)
  }
  assert.deepEqual(body.nodes.slice(0, rig.nodes.length), rig.nodes, 'every node of the rig is there, in its place')
  for (const key of ['rootNorm', 'bindMeshMatrix', 'bones', 'bounds', 'clipAliases']) assert.deepEqual(body[key], rig[key], `${key} is the rig's`)
  ok('player-one stands on style-c\'s 34 joints: same names, parents, rest pose, inverse binds and size')
  const again = 'run: node engine/sf/character-dress.mjs --reclip engine/sf/characters/player-one.chr --rig engine/sf/characters/style-c.chr'
  assert.deepEqual(body.clips.map((c) => c.name), rig.clips.map((c) => c.name), `player-one has style-c's clips (${again})`)
  for (const [i, c] of rig.clips.entries()) assert.deepEqual(body.clips[i], c, `clip "${c.name}" is style-c's of today (${again})`)
  ok(`and plays its ${rig.clips.length} clips, key for key`)
}

// ── The body ──
{
  const names = body.jointNodes.length
  for (const side of ['Left', 'Right']) for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky']) for (const n of [1, 2, 3]) {
    const j = [...body.jointNodes].findIndex((_, k) => jointName(body, k) === `mixamorig${side}Hand${finger}${n}`)
    assert.ok(j >= 0, `${side} ${finger} ${n} is a joint`)
  }
  const moved = new Uint32Array(names)
  for (let i = 0; i < body.skinWeights.length; i += 4) {
    let sum = 0
    for (let k = 0; k < 4; k++) { const w = body.skinWeights[i + k]; sum += w; if (w > 0) moved[body.skinJoints[i + k]]++ }
    assert.equal(sum, 65535, `vertex ${i / 4}: its weights sum to one`)
  }
  for (const f of body.followers) assert.ok(moved[f.joint] > 0, `"${jointName(body, f.joint)}" moves some skin`)
  ok(`ten whole fingers: ${names} joints, ${body.followers.length} of them following the rig's, each with skin of its own`)

  const seen = new Set(body.materialIds.subarray(0, body.vertexCount))
  assert.ok(!seen.has(0), 'every vertex says what it is made of')
  const have = new Set([...seen].map((id) => SURFACES[id]))
  for (const s of ['skin', 'eye', 'cornea', 'lash', 'hair', 'nylon', 'cotton', 'rib', 'cargo', 'leather']) assert.ok(have.has(s), `the body has ${s}`)
  // A name without a row of its own would be lit as bare plaster, and nothing would say so.
  assert.deepEqual(Object.keys(SURFACE_LOOKS).sort(), SURFACES.slice(1).sort(), 'every surface a pack can name has a look, and no look is without a name')
  for (const m of body.materials) for (const k of ['baseColorImage', 'normalImage', 'metallicRoughnessImage', 'occlusionImage']) assert.ok(m[k] >= 0, `${m.name} has a ${k}`)
  // The renderer reads these fields off every material without asking; a pack without one parses, and then cannot be uploaded.
  const shape = (v) => (Array.isArray(v) ? `${v.length} numbers` : typeof v)
  for (const m of body.materials) for (const [k, v] of Object.entries(rig.materials[0])) assert.equal(shape(m[k]), shape(v), `${m.name} has the renderer's "${k}"`)
  ok(`${have.size} surfaces told apart by vertex, ${body.materials.length} draws, colour, normal and occlusion/roughness/metal maps on each`)

  assert.ok(body.triangleCount >= 60_000 && body.triangleCount <= 90_000, `${body.triangleCount} triangles near (60,000 to 90,000)`)
  const [mid, far] = body.levels.map((l) => l.triangleCount)
  assert.ok(mid > 18_000 && mid <= 27_000 && far > 5_000 && far <= 9_000, `levels of ${mid} and ${far} triangles (about 25,000 and 8,000)`)
  const size = statSync(join(DIR, 'player-one.chr')).size
  assert.ok(size < 12e6, `${size} bytes, under 12 MB`)
  ok(`${body.triangleCount} / ${mid} / ${far} triangles in ${(size / 1e6).toFixed(1)} MB`)

  // What a phone draws near: the second level as a mesh of its own, the same triangles over fewer vertices.
  const light = lighterMesh(body), from = body.levels[0].indices
  assert.equal(light.triangleCount, mid); assert.equal(light.levels.length, body.levels.length - 1); assert.deepEqual(light.levels.map((l) => l.triangleCount), [far])
  for (let i = 0; i < from.length; i++) {
    const a = from[i], b = light.indices[i]
    for (let k = 0; k < CHR_STATIC_FLOATS; k++) if (light.staticVertices[b * CHR_STATIC_FLOATS + k] !== body.staticVertices[a * CHR_STATIC_FLOATS + k]) assert.fail(`corner ${i} moved`)
    for (let k = 0; k < 4; k++) if (light.skinJoints[b * 4 + k] !== body.skinJoints[a * 4 + k] || light.skinWeights[b * 4 + k] !== body.skinWeights[a * 4 + k]) assert.fail(`corner ${i} hangs on other joints`)
    if (light.materialIds[b] !== body.materialIds[a] || light.ao[b] !== body.ao[a]) assert.fail(`corner ${i} is made of something else`)
  }
  assert.ok(light.vertexCount < body.vertexCount * 0.5, `${light.vertexCount} of ${body.vertexCount} vertices are left`)
  assert.equal(lighterMesh(rig), rig, 'a pack with no levels stays as it is')
  // Its parts have a run for each level that is left, and it can be written and read as a pack.
  assert.deepEqual(light.slots.map((s) => s.spans), body.slots.map((s) => s.spans.slice(1)), 'each part keeps the runs of the levels that are left')
  assert.deepEqual(parseCharacterPack(writeCharacterPack(light).buffer).slots, light.slots)
  ok(`a phone draws ${mid} triangles over ${light.vertexCount} vertices, each corner as it was`)

  // On a phone a part worn under another takes half-size maps, but not where it shares them, in either order.
  const pictures = [0, 1, 2].map(() => ({ bytes: new Uint8Array(1) })), use = (a, b) => ({ baseColorImage: a, normalImage: b, metallicRoughnessImage: -1 })
  const under = (materials, tee) => [...neededImages({ images: pictures, materials, slots: [{ slot: 'under', materialIndex: tee }, { slot: 'top', materialIndex: 1 - tee }] })].map(([key, i]) => `${key} ${i.under ? 'half' : 'whole'}`).sort()
  assert.deepEqual(under([use(0, 1), use(0, 2)], 0), ['l:1 half', 'l:2 whole', 's:0 whole'])
  assert.deepEqual(under([use(0, 2), use(0, 1)], 1), ['l:1 half', 'l:2 whole', 's:0 whole'])
  assert.deepEqual([...neededImages(body).values()].filter((i) => i.under).length, 3, 'the tee is the one worn under')
  ok('a map shared by a tee and a jacket is as large as the jacket needs it, whichever comes first')
}

// ── The parts ──
{
  // What he wears can be told apart in the pack: every slot filled, and every triangle of every level in exactly one part.
  assert.deepEqual([...new Set(body.slots.map((s) => s.slot))].sort(), [...SLOTS].sort(), 'every slot is filled')
  const lists = [body, ...body.levels]
  for (const [level, l] of lists.entries()) {
    const spans = body.slots.map((s) => ({ ...s, at: s.spans[level][0], n: s.spans[level][1] })).filter((s) => s.n).sort((a, b) => a.at - b.at)
    let at = 0
    for (const s of spans) {
      assert.equal(s.at, at, `level ${level}: "${s.part}" starts where the part before it ends`)
      assert.equal(s.n % 3, 0, `level ${level}: "${s.part}" is whole triangles`)
      const draw = l.primitives.find((p) => p.materialIndex === s.materialIndex)
      assert.ok(draw && s.at >= draw.firstIndex && s.at + s.n <= draw.firstIndex + draw.indexCount, `level ${level}: "${s.part}" lies inside the draw of its own maps`)
      at += s.n
    }
    assert.equal(at, l.indices.length, `level ${level}: no triangle is left without a part`)
    // A coat may be gone at a distance only where nobody can see it: every slot is still worn in the lightest level.
    assert.deepEqual([...new Set(spans.map((s) => s.slot))].sort(), [...SLOTS].sort(), `level ${level} still wears everything`)
  }
  // A garment has maps of its own, so another can take its place; only skin lies on one sheet.
  const drawsOf = (slot) => new Set(body.slots.filter((s) => s.slot === slot).map((s) => s.materialIndex))
  for (const slot of ['hair', 'under', 'top', 'bottom', 'shoes']) for (const m of drawsOf(slot)) {
    assert.deepEqual([...new Set(body.slots.filter((s) => s.materialIndex === m).map((s) => s.slot))], [slot], `the maps of "${slot}" are its own`)
  }
  // And two garments share no vertex: taking one off cannot tear the other.
  const owner = new Int16Array(body.vertexCount).fill(-1)
  body.slots.forEach((s, k) => { for (let i = s.spans[0][0]; i < s.spans[0][0] + s.spans[0][1]; i++) { const v = body.indices[i]; assert.ok(owner[v] < 0 || owner[v] === k, `"${s.part}" shares a vertex with "${body.slots[owner[v]]?.part}"`); owner[v] = k } })
  // A tee shows at the neck of a jacket. Where the two scans ran through each other at the hem, white scraps of it stuck out.
  let lowest = Infinity
  const height = (v) => body.staticVertices[v * CHR_STATIC_FLOATS + 1]
  let foot = Infinity, crown = -Infinity
  for (let v = 0; v < body.vertexCount; v++) { foot = Math.min(foot, height(v)); crown = Math.max(crown, height(v)) }
  for (const s of body.slots.filter((x) => x.slot === 'under')) for (let i = s.spans[0][0]; i < s.spans[0][0] + s.spans[0][1]; i++) lowest = Math.min(lowest, (height(body.indices[i]) - foot) / (crown - foot))
  assert.ok(lowest > 0.6, `the tee reaches down to ${lowest.toFixed(2)} of his height: only its neck is seen under a closed jacket (0.6 or more)`)
  const spoilt = (change) => () => parseCharacterPack(writeCharacterPack({ ...body, slots: [{ ...body.slots[0], ...change }, ...body.slots.slice(1)] }).buffer)
  assert.throws(spoilt({ slot: 'cape' }), /which is no slot/)
  assert.throws(spoilt({ spans: body.slots[0].spans.slice(1) }), /in every level/)
  assert.throws(spoilt({ spans: [[0, body.indices.length + 3], ...body.slots[0].spans.slice(1)] }), /runs past level 0/)
  const [from, count] = body.slots[0].spans[0], first = (run) => ({ spans: [run, ...body.slots[0].spans.slice(1)] }), last = body.slots.findLast((s) => s.materialIndex !== body.slots[0].materialIndex)
  assert.throws(spoilt(first([from + 1, count - 3])), /inside a triangle at level 0/)
  assert.throws(spoilt(first([from, count - 1.5])), /inside a triangle at level 0/)
  assert.throws(spoilt(first(last.spans[0])), /not drawn with its material/)
  assert.throws(spoilt({ materialIndex: 99 }), /not drawn with its material 99|no material/)
  const twin = body.slots.find((s, i) => i && s.materialIndex === body.slots[0].materialIndex)
  assert.throws(spoilt(first(twin.spans[0])), /share triangles at level 0/)
  ok(`${body.slots.length} parts in ${SLOTS.length} slots (${body.slots.map((s) => s.part).join(', ')}): each its own triangles in every level, each garment its own maps and vertices`)
}

// ── The rods ──
{
  // Which pixels are his own is told from thirteen rods laid along his limbs: all of him lies in them, and nobody beside him.
  const form = limbFormOf(body), world = new Float64Array(body.nodes.length * 16), one = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  for (let j = 0; j < body.jointNodes.length; j++) { // at rest: each joint where its inverse bind says
    const m = body.inverseBindMatrices.subarray(j * 16, j * 16 + 16), o = body.jointNodes[j] * 16, s2 = m[0] ** 2 + m[1] ** 2 + m[2] ** 2
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) world[o + c * 4 + r] = m[r * 4 + c] / s2
    for (let r = 0; r < 3; r++) world[o + 12 + r] = -(world[o + r] * m[12] + world[o + 4 + r] * m[13] + world[o + 8 + r] * m[14])
  }
  const rods = new Float32Array(SELF_LIT_FLOATS), v = body.staticVertices
  writeLimbs(form, world, one, 0, [0, 0, 0], rods, 0)
  /** How far a point lies outside him. */
  const outside = (x, y, z) => {
    let off = Infinity
    for (let i = 0; i < SELF_LIT_LIMBS; i++) {
      const o = 4 + i * 8, a = rods.subarray(o, o + 4), d = [0, 1, 2].map((k) => rods[o + 4 + k] - a[k]), p = [x - a[0], y - a[1], z - a[2]]
      const t = Math.max(0, Math.min(1, (p[0] * d[0] + p[1] * d[1] + p[2] * d[2]) / Math.max(d[0] ** 2 + d[1] ** 2 + d[2] ** 2, 1e-12)))
      off = Math.min(off, Math.hypot(p[0] - d[0] * t, p[1] - d[1] * t, p[2] - d[2] * t) - a[3])
    }
    return off
  }
  let lo = Infinity, hi = -Infinity, out = -Infinity
  for (let i = 0; i < body.vertexCount; i++) { const o = i * CHR_STATIC_FLOATS; lo = Math.min(lo, v[o + 1]); hi = Math.max(hi, v[o + 1]); out = Math.max(out, outside(v[o], v[o + 1], v[o + 2])) }
  const metre = (hi - lo) / 1.8, thick = Array.from({ length: SELF_LIT_LIMBS }, (_, i) => rods[4 + i * 8 + 3] / metre)
  // (The pass leaves the first centimetre round a rod alone as well.)
  assert.ok(out < 0.01 * metre, `all of him lies in his rods (${(out / metre * 1000).toFixed(1)} mm out at most, under 10)`)
  const [trunk, , , ...limbs] = thick
  assert.ok(trunk < 0.27 && Math.max(...limbs) < 0.17, `no rod is thicker than a trunk in a jacket or a leg in loose trousers: ${thick.map((t) => t.toFixed(2)).join(', ')} m`)
  // Four tenths of a metre before and behind his chest is a wall or somebody else, and so is a hand's breadth over his head. (He faces along x.)
  for (const x of [-0.45, 0.4]) assert.ok(outside(x * metre, lo + 1.3 * metre, 0) > 0.1 * metre, `${x} m from his chest is not him`)
  assert.ok(outside(0, hi + 0.15 * metre, 0) > 0.05 * metre, 'nor is the air over his head')
  assert.ok(limbFormOf(rig), 'the shared rig has them as well')
  ok(`thirteen rods hold all of him, ${Math.min(...thick).toFixed(2)} to ${Math.max(...thick).toFixed(2)} m thick, and nothing four tenths of a metre off`)
}

// ── The format ──
{
  let old = 0
  for (const f of readdirSync(DIR).filter((n) => n.endsWith('.chr')).sort()) {
    const b = bytes(f), a = parseCharacterPack(b.slice().buffer)
    if (a.compact) continue
    assert.ok(Buffer.from(writeCharacterPack(a)).equals(Buffer.from(b)), `${f}: read and written again, not a byte differs`)
    assert.ok(!a.materialIds && !a.levels && !a.followers && !a.slots, `${f}: nothing new is read into it`)
    old++
  }
  assert.ok(old >= 22, `${old} older packs`)
  ok(`${old} older packs come out of the reader and writer byte for byte`)

  // The rig's own mesh, written small.
  const small = parseCharacterPack(writeCharacterPack({ ...rig, compact: true }).buffer), n = rig.vertexCount
  const lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9]
  let far = 0, turn = 1
  for (let v = 0; v < n; v++) for (let k = 0; k < 3; k++) { const x = rig.staticVertices[v * CHR_STATIC_FLOATS + k]; lo[k] = Math.min(lo[k], x); hi[k] = Math.max(hi[k], x) }
  const tall = Math.max(...hi.map((h, k) => h - lo[k]))
  for (let v = 0; v < n; v++) {
    const o = v * CHR_STATIC_FLOATS, a = rig.staticVertices, b = small.staticVertices
    far = Math.max(far, Math.hypot(a[o] - b[o], a[o + 1] - b[o + 1], a[o + 2] - b[o + 2]) / tall)
    const l = Math.hypot(a[o + 3], a[o + 4], a[o + 5])
    turn = Math.min(turn, (a[o + 3] * b[o + 3] + a[o + 4] * b[o + 4] + a[o + 5] * b[o + 5]) / l)
    assert.equal(b[o + 9], a[o + 9] < 0 ? -1 : 1, 'the tangent keeps its side')
  }
  assert.ok(far * 1760 < 0.05, `a vertex moves ${(far * 1760).toFixed(3)} mm at most`)
  assert.ok(turn > Math.cos(0.001), 'a normal turns less than a milliradian')
  assert.deepEqual(small.indices, rig.indices)
  assert.deepEqual(small.clips, rig.clips, 'the clips are not touched')
  ok(`a compact pack puts every vertex within ${(far * 1760).toFixed(3)} mm of where it was, and leaves the clips alone`)
  assert.throws(() => parseCharacterPack(writeCharacterPack({ ...body, followers: [{ joint: 99, source: 0, gain: 1 }] }).buffer), /follower names a joint out of range/)
  assert.throws(() => parseCharacterPack(writeCharacterPack({ ...body, materialIds: new Uint8Array(4) }).buffer), /surface ids truncated/)
  // Each lighter mesh is one, and there are a few: a file cannot ask for its own mesh over and over.
  assert.throws(() => parseCharacterPack(writeCharacterPack({ ...body, levels: [{ ...body.levels[0], indices: new Uint32Array(body.indices.length + 3) }] }).buffer), /heavier than the mesh/)
  assert.throws(() => parseCharacterPack(writeCharacterPack({ ...body, levels: Array(5).fill(body.levels[1]) }).buffer), /5 lighter meshes/)
  {
    const pack = Buffer.from(bytes('player-one.chr')), from = pack.indexOf('"levels"'), names = [...pack.subarray(from, from + 4000).toString('latin1').matchAll(/"section":"([^"]+)"/g)].map((m) => m[1]).slice(0, 2)
    assert.equal(names[0].length, names[1].length)
    pack.write(names[0], pack.indexOf(`"section":"${names[1]}"`, from) + 11, 'latin1')
    assert.throws(() => parseCharacterPack(pack.buffer.slice(pack.byteOffset, pack.byteOffset + pack.length)), /another over again/)
  }
  // One that follows a joint which hangs from none is told before the body that is worn is taken off (characters.ts).
  const top = [...body.jointNodes].findIndex((n) => ![...body.jointNodes].includes(body.nodes[n].parent))
  assert.throws(() => followerRig({ ...body, followers: [{ joint: body.followers[0].joint, source: top, gain: 1 }] }), /its parent is not a joint/)
  assert.throws(() => reclip({ ...body, nodes: body.nodes.slice(1) }, rig), /the rig's is/)
  assert.deepEqual(['nylon', 'jacket:nylon', 'Nylon.001', 'plastic'].map(surfaceId), [4, 4, 4, 0])
  ok('a follower without a joint, short surface ids, a lighter mesh that is not and a foreign skeleton are refused; a material name gives its surface')
}

// ── Followers ──
{
  const at = 32, n = body.jointNodes.length, follow = followerRig(body), rest = new Float32Array(at + n * 16)
  for (let j = 0; j < n; j++) for (let k = 0; k < 4; k++) rest[at + j * 16 + k * 5] = 1 // every joint at rest: nothing moves
  const palette = rest.slice()
  poseFollowers(follow, palette, at)
  assert.ok(palette.every((v, i) => Math.abs(v - rest[i]) < 1e-4), 'at rest a follower rests')
  assert.equal(followerRig(rig), null, 'a pack without followers costs nothing')

  // Bend the left index finger's first joint by 60 degrees about its own X, and see each other finger bend as far.
  const jointOf = new Map([...body.jointNodes].map((_, j) => [jointName(body, j), j]))
  const invert = (m) => { // of a turn, an even scale and a move
    const s2 = m[0] ** 2 + m[1] ** 2 + m[2] ** 2, o = new Float64Array(16)
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) o[c * 4 + r] = m[r * 4 + c] / s2
    for (let r = 0; r < 3; r++) o[12 + r] = -(o[r] * m[12] + o[4 + r] * m[13] + o[8 + r] * m[14])
    o[15] = 1
    return o
  }
  const mul = (a, b) => { const o = new Float64Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o }
  const c = Math.cos(Math.PI / 3), s = Math.sin(Math.PI / 3), bend = [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1]
  const index = jointOf.get('mixamorigLeftHandIndex1'), ibm = body.inverseBindMatrices.subarray(index * 16, index * 16 + 16)
  const turned = mul(mul(invert(ibm), bend), ibm)
  for (const part of ['Index1', 'Index2', 'Index3']) palette.set(turned, at + jointOf.get(`mixamorigLeftHand${part}`) * 16)
  poseFollowers(follow, palette, at)
  for (const finger of ['Middle', 'Ring', 'Pinky']) {
    const j = jointOf.get(`mixamorigLeftHand${finger}1`), m = palette.subarray(at + j * 16, at + j * 16 + 16)
    const angle = Math.acos((m[0] + m[5] + m[10] - 1) / 2) * 180 / Math.PI
    assert.ok(Math.abs(angle - 60) < 0.1, `the ${finger} finger bends with the index finger (${angle.toFixed(1)} of 60 degrees)`)
    // Its own knuckle stays where it is: it turns there, not about the index finger's.
    const k = invert(body.inverseBindMatrices.subarray(j * 16, j * 16 + 16)), p = [0, 1, 2].map((r) => m[r] * k[12] + m[4 + r] * k[13] + m[8 + r] * k[14] + m[12 + r])
    assert.ok(Math.hypot(p[0] - k[12], p[1] - k[13], p[2] - k[14]) < 1e-3, `the ${finger} finger turns about its own knuckle`)
    const other = jointOf.get(`mixamorigRightHand${finger}1`)
    assert.ok(Math.abs(palette[at + other * 16] - 1) < 1e-4, 'and the other hand is left alone')
  }
  ok('a follower rests at rest, bends as far as its source does, about its own knuckle, and leaves the other hand alone')
}

console.log(`character-dress: ${passed} checks passed`)
