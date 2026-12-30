#!/usr/bin/env node
// @ts-nocheck
// Puts a new body on a rig that already has clips (#2498).
//
//   node engine/sf/character-dress.ts <body.glb> --rig engine/sf/characters/style-c.chr --name player-one [--tex 2048] [--ship | --out-dir <dir>]
//   node engine/sf/character-dress.ts --reclip engine/sf/characters/player-one.chr --rig engine/sf/characters/style-c.chr
//
// `character-pack.ts` turns one scanned, painted mesh into a 16,000-triangle pack: it welds, decimates to a budget and
// brings its own skeleton. A body modelled for the game needs none of that and must not have it. Here the GLB is a
// skinned model standing in the rig's own rest pose, with the rig's joints by name:
//
//   - The skeleton, its rest pose, its inverse binds, its size and every clip are the rig pack's, copied as they are, so
//     whatever plays on the rig plays on the new body.
//   - Joints only the GLB has (a finger the rig lacks) are added after the rig's. One whose node says
//     `extras: { follows: "<rig joint>", gain }` takes that joint's turn at run time (character-followers.ts).
//   - Triangles, normals and tangents are kept as authored: the normal maps were made for exactly that mesh.
//   - A material's name says what the surface is (`jacket:nylon`); it becomes a byte per vertex, and materials that
//     share their images become one draw.
//   - Two lighter levels are cut from the same vertices. Hair cards are dropped whole, not simplified.
//   - Images are written as WebP. `--tex 1024` makes the phone's set from the same GLB.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MeshoptSimplifier } from 'meshoptimizer'
import { CHR_STATIC_FLOATS, SLOTS, SURFACES, parseCharacterPack, surfaceId, writeCharacterPack, type CharacterAsset } from '../page/character-format.ts'
import { bakeCharacterAo } from './character-ao.ts'
import { LOCAL_CHARACTERS_DIR, SHIPPED_CHARACTERS_DIR, slugifyCharacterName, writeManifestSerialized } from './character-pack.ts'

/** Triangles of the lighter levels, and the share of each that hair may take. */
export const LEVEL_TRIS = [25_000, 8_000]
const HAIR_SHARE = 0.18
/** More triangles than this in one piece of hair make it a shell; of the hair's share it takes this much. */
const SHELL_TRIS = 200, SHELL_SHARE = 0.8
/** How far a rig joint may sit from the GLB's joint of the same name, in metres. */
const JOINT_SLACK_M = 0.001

// ── Matrices: column-major 4x4 ──

const mul = (a: number[] | Float64Array<ArrayBuffer>, b: Float32Array<ArrayBuffer> | number[] | Float64Array<ArrayBuffer>) => {
  const o = new Float64Array(16)
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]
  return o
}
const compose = (t, q, s: number[] | readonly [number, number, number]) => {
  const [x, y, z, w] = q
  return Float64Array.from([
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + z * w) * s[0], 2 * (x * z - y * w) * s[0], 0,
    2 * (x * y - z * w) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + x * w) * s[1], 0,
    2 * (x * z + y * w) * s[2], 2 * (y * z - x * w) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ])
}
/** The inverse of any affine matrix. */
const invert = (m) => {
  const [a, b, c, , d, e, f, , g, h, i, , x, y, z] = m
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g, det = a * A + b * B + c * C
  if (Math.abs(det) < 1e-30) throw new Error('a matrix of the skeleton cannot be inverted')
  const n = [A, c * h - b * i, b * f - c * e, 0, B, a * i - c * g, c * d - a * f, 0, C, b * g - a * h, a * e - b * d, 0].map((v, k) => (k % 4 === 3 ? 0 : v / det))
  return Float64Array.from([...n, -(n[0] * x + n[4] * y + n[8] * z), -(n[1] * x + n[5] * y + n[9] * z), -(n[2] * x + n[6] * y + n[10] * z), 1])
}
/** Position, turn and size of a matrix without shear. */
const decompose = (m: Float64Array<ArrayBuffer>) => {
  const s = [0, 1, 2].map((c) => Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]))
  const r = (row: number, col: number) => m[col * 4 + row] / s[col]
  const t = r(0, 0) + r(1, 1) + r(2, 2)
  let q: number[]
  if (t > 0) { const k = Math.sqrt(t + 1) * 2; q = [(r(2, 1) - r(1, 2)) / k, (r(0, 2) - r(2, 0)) / k, (r(1, 0) - r(0, 1)) / k, k / 4] }
  else {
    const i = r(0, 0) > r(1, 1) && r(0, 0) > r(2, 2) ? 0 : r(1, 1) > r(2, 2) ? 1 : 2, j = (i + 1) % 3, l = (i + 2) % 3
    const k = Math.sqrt(1 + r(i, i) - r(j, j) - r(l, l)) * 2
    q = [0, 0, 0, (r(l, j) - r(j, l)) / k]; q[i] = k / 4; q[j] = (r(i, j) + r(j, i)) / k; q[l] = (r(i, l) + r(l, i)) / k
  }
  const n = Math.hypot(...q)
  return { translation: [m[12], m[13], m[14]], rotation: q.map((v) => v / n), scale: s }
}
const point = (m: Float64Array<ArrayBuffer>, x: number, y: number | undefined, z: number | undefined) => [m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]]

/** World matrices of nodes with a parent index each, in any order. */
function worlds(count: number, parentOf, localOf: (i: string | number) => Float64Array<ArrayBuffer>) {
  const out = new Array(count)
  const at = (i: number) => (out[i] ??= parentOf(i) >= 0 ? mul(at(parentOf(i)), localOf(i)) : localOf(i))
  for (let i = 0; i < count; i++) at(i)
  return out
}

// ── The GLB, as far as this needs it ──

const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }
const TYPED = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }

export function readGlb(bytes: NonSharedBuffer) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.length < 20 || b.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB')
  const jsonLength = b.readUInt32LE(12)
  const json = JSON.parse(b.subarray(20, 20 + jsonLength).toString('utf8'))
  const bin = b.subarray(28 + jsonLength)
  const view = (i: string | number) => { const v = json.bufferViews[i]; return bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength) }
  const accessor = (i: string | number) => {
    const a = json.accessors[i], T = TYPED[a.componentType], v = json.bufferViews[a.bufferView]
    if (!T || a.sparse || v.byteStride) throw new Error(`accessor ${i} is sparse, interleaved or of an unknown type; export plain arrays`)
    const n = a.count * WIDTH[a.type], from = a.byteOffset ?? 0
    return new T(Uint8Array.from(view(a.bufferView).subarray(from, from + n * T.BYTES_PER_ELEMENT)).buffer)
  }
  return { json, view, accessor }
}

/**
 * The turn, even scale and move that take the GLB's joints onto the rig's. Built from three far-apart joints, then every
 * shared joint must land on its partner: a body modelled to another skeleton is refused, not bent into place.
 */
function fitToRig(shared) {
  const frame = (key: string) => {
    const [o, a, b] = ['mixamorigHips', 'mixamorigLeftHand', 'mixamorigRightFoot'].map((n) => {
      const j = shared.find((s: { name: string }) => s.name === n)
      if (!j) throw new Error(`the body has no joint "${n}"`)
      return j[key]
    })
    const sub = (p: number[], q: { [x: string]: number }) => p.map((v: number, i: string | number) => v - q[i]), cross = (p: number[], q: number[]) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]]
    const u = sub(a, o), n = cross(u, sub(b, o)), lu = Math.hypot(...u), ln = Math.hypot(...n)
    const U = u.map((v: number) => v / lu), N = n.map((v) => v / ln), V = cross(N, U)
    return { m: Float64Array.from([...U.map((v: number) => v * lu), 0, ...V.map((v) => v * lu), 0, ...N.map((v) => v * lu), 0, ...o, 1]), size: lu }
  }
  const body = frame('body'), rig = frame('rig')
  const fit = mul(rig.m, invert(body.m)), scale = rig.size / body.size
  let worst = { d: 0, name: '' }
  for (const s of shared) {
    const p = point(fit, ...s.body), d = Math.hypot(p[0] - s.rig[0], p[1] - s.rig[1], p[2] - s.rig[2]) / scale
    if (d > worst.d) worst = { d, name: s.name }
  }
  if (worst.d > JOINT_SLACK_M) throw new Error(`the body does not stand on this rig: "${worst.name}" is ${(worst.d * 1000).toFixed(1)} mm from the rig's joint`)
  return { fit, scale, worst }
}

// ── Lighter levels ──

/** Whole cards, the largest first, up to a budget: a card thinned by a simplifier is a torn card. */
function fewerCards(indices: Uint32Array<ArrayBuffer>, pos: Float32Array<ArrayBuffer>, mesh, budgetTris: number) {
  const root = new Map<number | undefined, number | undefined>()
  const find = (i: number | undefined) => { let r = i; while ((root.get(r) ?? r) !== r) r = root.get(r); root.set(i, r); return r }
  // Joined by place, not by number: a cut in the picture's layout is not an end of the lock.
  const at = new Map<string, number>(), spot = (i: number) => { const k = `${pos[i * 3]},${pos[i * 3 + 1]},${pos[i * 3 + 2]}`; if (!at.has(k)) at.set(k, i); return at.get(k) }
  for (let i = 0; i < indices.length; i += 3) { const a = find(spot(indices[i])); for (const k of [1, 2]) root.set(find(spot(indices[i + k])), a) }
  const cards = new Map()
  for (let i = 0; i < indices.length; i += 3) {
    const r = find(spot(indices[i])), [a, b, c] = [0, 1, 2].map((k) => indices[i + k] * 3)
    const card = cards.get(r) ?? { tris: [], area: 0, first: i }
    const u = [0, 1, 2].map((k) => pos[b + k] - pos[a + k]), v = [0, 1, 2].map((k) => pos[c + k] - pos[a + k])
    card.area += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
    card.tris.push(i); cards.set(r, card)
  }
  // A shell of clumps is one large piece, and is simplified like any other surface; locks go whole, the smallest first.
  const shell = [...cards.values()].filter((c) => c.tris.length > SHELL_TRIS), share = shell.length ? SHELL_SHARE : 0
  const whole = (list) => Uint32Array.from(list.flatMap((c: { tris: number[] }) => c.tris.flatMap((i: number) => [indices[i], indices[i + 1], indices[i + 2]])))
  const solid = share ? lighter(whole(shell), mesh, budgetTris * share) : new Uint32Array(0)
  for (const c of shell) cards.delete(find(spot(indices[c.first])))
  const kept = []
  let left = budgetTris - solid.length / 3
  for (const card of [...cards.values()].sort((a, b) => b.area - a.area || a.first - b.first)) {
    if (card.tris.length > left) continue
    left -= card.tris.length; kept.push(card)
  }
  kept.sort((a, b) => a.first - b.first)
  return Uint32Array.from([...solid, ...whole(kept)])
}

function lighter(indices: Uint32Array<ArrayBuffer>, mesh, budgetTris: number) {
  if (indices.length / 3 <= budgetTris) return indices
  const { staticVertices: s, vertexCount: n } = mesh
  const pos = new Float32Array(n * 3), attr = new Float32Array(n * 5)
  for (let i = 0; i < n; i++) {
    const o = i * CHR_STATIC_FLOATS
    pos.set(s.subarray(o, o + 3), i * 3); attr.set(s.subarray(o + 3, o + 6), i * 5); attr.set(s.subarray(o + 10, o + 12), i * 5 + 3)
  }
  const target = Math.floor(budgetTris) * 3
  let out = indices
  // Tight first; then across the cuts between a garment's panels, which reach the same count at a fiftieth of the error.
  for (const [error, flags] of [[0.02, []], [0.1, ['Permissive']], [0.3, ['Permissive', 'Prune']]]) {
    ;[out] = MeshoptSimplifier.simplifyWithAttributes(indices, pos, 3, attr, 5, [0.35, 0.35, 0.35, 0.8, 0.8], null, target, error, flags)
    if (out.length <= target * 1.08) break
  }
  if (!out.length) throw new Error(`a piece of ${indices.length / 3} triangles simplifies away to nothing at a budget of ${Math.floor(budgetTris)}`)
  return Uint32Array.from(out)
}

// ── Images ──

function encodeImage(bytes: Buffer<ArrayBuffer>, side: number, kind: string, scratch: string, i) {
  const inPath = join(scratch, `in_${i}.png`), outPath = join(scratch, `out_${i}.webp`)
  writeFileSync(inPath, bytes)
  const quality = kind === 'normal' ? '91' : kind === 'orm' ? '82' : '90'
  const args = [inPath, '-strip', '-resize', `${side}x${side}>`, '-define', 'webp:use-sharp-yuv=true', '-define', 'webp:method=6', '-define', 'webp:alpha-quality=90', '-quality', quality, outPath]
  const res = spawnSync('magick', args, { encoding: 'utf8' })
  if (res.status !== 0) throw new Error(`ImageMagick could not write image ${i}: ${res.stderr || res.error?.message || 'magick is not installed'}`)
  return Uint8Array.from(readFileSync(outPath))
}

// ── The pack ──

/** Reads a body and a rig and returns the finished asset (no files written). */
export async function dressRig({ glb, rig, name, source = `${name}.glb`, texSize = 2048, levelTris = LEVEL_TRIS }: { glb: NonSharedBuffer; rig: import('../page/character-format.ts').CharacterAsset; name: string; source?: string; texSize?: number; levelTris?: number[] }) {
  await MeshoptSimplifier.ready
  const { json, view, accessor } = readGlb(glb)
  const skin = json.skins?.[0]
  if (!skin) throw new Error('the body has no skin')
  const parent = new Int32Array(json.nodes.length).fill(-1)
  json.nodes.forEach((n, i: number) => { for (const c of n.children ?? []) parent[c] = i })
  const bodyWorld = worlds(json.nodes.length, (i: string | number) => parent[i], (i: string | number) => { const n = json.nodes[i]; return n.matrix ? Float64Array.from(n.matrix) : compose(n.translation ?? [0, 0, 0], n.rotation ?? [0, 0, 0, 1], n.scale ?? [1, 1, 1]) })
  const rigWorld = worlds(rig.nodes.length, (i: string | number) => rig.nodes[i].parent, (i: string | number) => compose(rig.nodes[i].translation, rig.nodes[i].rotation, rig.nodes[i].scale))
  const rigJoint = new Map(Array.from(rig.jointNodes, (node, j) => [rig.nodes[node].name, j]))
  const jointName = skin.joints.map((i: string | number) => json.nodes[i].name)
  const missing = [...rigJoint.keys()].filter((n) => !jointName.includes(n))
  if (missing.length) throw new Error(`the body lacks ${missing.length} of the rig's joints: ${missing.join(', ')}`)
  const shared = skin.joints.flatMap((node: string | number, k: string | number) => (rigJoint.has(jointName[k]) ? [{ name: jointName[k], body: [...bodyWorld[node].subarray(12, 15)], rig: [...rigWorld[rig.jointNodes[rigJoint.get(jointName[k])]].subarray(12, 15)] }] : []))
  const { fit, worst } = fitToRig(shared)

  // The rig's joints keep their numbers; new ones come after, parents first.
  const nodes = rig.nodes.map((n) => ({ ...n })), jointNodes = [...rig.jointNodes], evalOrder = [...rig.evalOrder], ibm = [...rig.inverseBindMatrices], follows = []
  // Mesh space of the rig pack: what its inverse binds expect a vertex to be in.
  const meshToWorld = mul(rigWorld[rig.jointNodes[0]], rig.inverseBindMatrices.subarray(0, 16))
  const toMesh = mul(invert(meshToWorld), fit)
  const jointOf = skin.joints.map((_, k: string | number) => rigJoint.get(jointName[k]) ?? -1)
  const worldOf = new Map(Array.from(rig.jointNodes, (node, j) => [j, rigWorld[node]]))
  const add = (k: string | number) => {
    if (jointOf[k] >= 0) return jointOf[k]
    const node = skin.joints[k], up = skin.joints.indexOf(parent[node])
    if (up < 0) throw new Error(`"${jointName[k]}" does not hang on a joint of the skin`)
    const over = add(up), world = mul(fit, bodyWorld[node]), j = jointNodes.length
    nodes.push({ name: jointName[k], parent: jointNodes[over], ...decompose(mul(invert(worldOf.get(over)), world)) })
    evalOrder.push(nodes.length - 1); jointNodes.push(nodes.length - 1); worldOf.set(j, world)
    ibm.push(...mul(invert(world), meshToWorld)); jointOf[k] = j
    const { follows: of, gain = 1 } = json.nodes[node].extras ?? {}
    if (of) follows.push({ joint: j, of, gain })
    return j
  }
  skin.joints.forEach((_, k: string | number) => add(k))
  const followers = follows.map(({ joint, of, gain }) => {
    if (!rigJoint.has(of)) throw new Error(`"${nodes[jointNodes[joint]].name}" follows "${of}", which the rig does not have`)
    return { joint, source: rigJoint.get(of), gain }
  })

  // One draw per set of images; within it the surfaces are told apart by a byte per vertex.
  const texImage = (t: { index: string | number }) => (t ? json.textures[t.index].extensions?.EXT_texture_webp?.source ?? json.textures[t.index].source : -1)
  const materials = [], drawOf = new Map<string, number>(), groups = [], surfaceSpans = []
  const prims = json.meshes.flatMap((m) => m.primitives)
  for (const p of prims) {
    const m = json.materials[p.material], pbr = m.pbrMetallicRoughness ?? {}
    const made = {
      baseColorFactor: pbr.baseColorFactor ?? [1, 1, 1, 1], metallicFactor: pbr.metallicFactor ?? 1, roughnessFactor: pbr.roughnessFactor ?? 1, emissiveFactor: m.emissiveFactor ?? [0, 0, 0],
      baseColorImage: texImage(pbr.baseColorTexture), normalImage: texImage(m.normalTexture), metallicRoughnessImage: texImage(pbr.metallicRoughnessTexture), emissiveImage: texImage(m.emissiveTexture),
      alphaMode: m.alphaMode ?? 'OPAQUE', alphaCutoff: m.alphaCutoff ?? 0.5, doubleSided: Boolean(m.doubleSided),
      ...(m.occlusionTexture ? { occlusionImage: texImage(m.occlusionTexture) } : {}),
    }
    const key = JSON.stringify(made)
    if (!drawOf.has(key)) { drawOf.set(key, materials.length); materials.push({ name: m.name.split(':')[0], ...made }); groups.push([]) }
    const surface = surfaceId(m.name)
    if (!surface) throw new Error(`material "${m.name}" names no surface; end it with one of: ${SURFACES.slice(1).join(', ')}`)
    const slot = p.extras?.slot, part = p.extras?.part ?? slot
    if (slot && !SLOTS.includes(slot)) throw new Error(`a primitive fills "${slot}"; the slots are ${SLOTS.join(', ')}`)
    groups[drawOf.get(key)].push({ p, surface, slot, part })
  }
  const vertexArrays = { s: [], j: [], w: [] as number[], m: [] }, index: number[] = [], primitives: { firstIndex: number; indexCount: number; materialIndex: number }[] = []
  let vertexCount = 0, reach = 0
  const turn = (m: Float64Array<ArrayBuffer>, x: number, y: number, z: number) => { const v = [m[0] * x + m[4] * y + m[8] * z, m[1] * x + m[5] * y + m[9] * z, m[2] * x + m[6] * y + m[10] * z], l = Math.hypot(...v) || 1; return v.map((k) => k / l) }
  groups.forEach((group, materialIndex) => {
    const firstIndex = reach
    for (const { p, surface, slot, part } of group) {
      const get = (k: string) => { if (p.attributes[k] === undefined) throw new Error(`a "${SURFACES[surface]}" mesh has no ${k}`); return accessor(p.attributes[k]) }
      const P = get('POSITION'), N = get('NORMAL'), T = get('TANGENT'), U = get('TEXCOORD_0'), Jn = get('JOINTS_0'), Wt = get('WEIGHTS_0'), I = accessor(p.indices)
      // Several surfaces may index one vertex buffer: only what this one uses is taken.
      const take = new Int32Array(P.length / 3).fill(-1)
      for (const i of I) {
        if (take[i] < 0) {
          take[i] = vertexCount++
          const a = i * 3, b = i * 4
          vertexArrays.s.push(...point(toMesh, P[a], P[a + 1], P[a + 2]), ...turn(toMesh, N[a], N[a + 1], N[a + 2]), ...turn(toMesh, T[b], T[b + 1], T[b + 2]), T[b + 3] < 0 ? -1 : 1, U[i * 2], U[i * 2 + 1])
          const w = [0, 1, 2, 3].map((k) => Wt[b + k]), sum = w[0] + w[1] + w[2] + w[3]
          if (!(sum > 0.5)) throw new Error(`a "${SURFACES[surface]}" vertex hangs on no joint`)
          vertexArrays.j.push(...[0, 1, 2, 3].map((k) => (w[k] > 0 ? jointOf[Jn[b + k]] : 0)))
          vertexArrays.w.push(...w.map((v) => Math.round((v / sum) * 65535)))
          vertexArrays.m.push(surface)
        }
        index.push(take[i])
      }
      surfaceSpans.push({ materialIndex, surface, slot, part, firstIndex: reach, indexCount: I.length, spans: [[reach, I.length]] })
      reach += I.length
    }
    primitives.push({ firstIndex, indexCount: reach - firstIndex, materialIndex })
  })
  const mesh = {
    staticVertices: Float32Array.from(vertexArrays.s), skinJoints: Uint16Array.from(vertexArrays.j), skinWeights: Uint16Array.from(vertexArrays.w),
    materialIds: Uint8Array.from(vertexArrays.m), indices: Uint32Array.from(index), vertexCount, triangleCount: index.length / 3,
  }
  const pos = new Float32Array(vertexCount * 3)
  for (let i = 0; i < vertexCount; i++) pos.set(mesh.staticVertices.subarray(i * CHR_STATIC_FLOATS, i * CHR_STATIC_FLOATS + 3), i * 3)
  const HAIR = SURFACES.indexOf('hair'), LASH = SURFACES.indexOf('lash')
  // The face, eyes and hands are looked at first and are smallest, so they keep twice their share.
  const worth = (s: string | number) => (['skin', 'eye', 'cornea'].includes(SURFACES[s]) ? 2 : 1)
  const levels = levelTris.map((budget, level) => {
    const cards = budget * HAIR_SHARE, rest = budget - cards
    const solid = surfaceSpans.filter((s) => s.surface !== HAIR && s.surface !== LASH), total = solid.reduce((n, s) => n + s.indexCount * worth(s.surface), 0)
    const out: number[] = [], prim: { firstIndex: number; indexCount: number; materialIndex: number }[] = []
    let at = 0
    materials.forEach((_, materialIndex) => {
      const firstIndex = at
      for (const s of surfaceSpans.filter((x) => x.materialIndex === materialIndex)) {
        if (s.surface === LASH) { s.spans.push([at, 0]); continue } // a lash is under a pixel wide by here
        const own = mesh.indices.subarray(s.firstIndex, s.firstIndex + s.indexCount)
        const kept = s.surface === HAIR ? fewerCards(own, pos, mesh, cards) : lighter(own, mesh, (rest * s.indexCount * worth(s.surface)) / total)
        for (const i of kept) out.push(i)
        s.spans.push([at, kept.length])
        at += kept.length
      }
      if (at > firstIndex) prim.push({ firstIndex, indexCount: at - firstIndex, materialIndex })
    })
    if (at / 3 > budget * 1.15) throw new Error(`level ${level + 1} came out at ${at / 3} triangles, over its ${budget}`)
    return { indices: Uint32Array.from(out), primitives: prim, triangleCount: at / 3 }
  })

  // Every part's triangles lie together, in each level: one run a part and a draw.
  const slots = []
  for (const s of surfaceSpans) {
    if (!s.slot) continue
    const last = slots.at(-1)
    const joins = last && last.part === s.part && last.materialIndex === s.materialIndex && last.spans.every(([first, count], i: string | number) => first + count === s.spans[i][0])
    if (joins) last.spans.forEach((x, i: string | number) => { x[1] += s.spans[i][1] })
    else slots.push({ slot: s.slot, part: s.part, materialIndex: s.materialIndex, spans: s.spans.map((x) => [...x]) })
  }

  // The animator knows the shared street rig by its first material's name (character-anim.ts `fitFreeArms`): without it
  // the walk and idle keep the shoulders of the take, 12% too narrow for this rig.
  if (rig.materials[0]) materials[0].name = rig.materials[0].name

  const kinds = new Map()
  for (const m of materials) { kinds.set(m.baseColorImage, 'base'); kinds.set(m.normalImage, 'normal'); kinds.set(m.metallicRoughnessImage, 'orm') }
  const scratch = mkdtempSync(join(tmpdir(), 'vw-dress-'))
  let images
  try { images = (json.images ?? []).map((img: { bufferView: string | number }, i) => ({ mimeType: 'image/webp', bytes: encodeImage(view(img.bufferView), texSize, kinds.get(i) ?? 'base', scratch, i) })) } finally { rmSync(scratch, { recursive: true, force: true }) }

  const asset = {
    ...rig, name, source, ...mesh, primitives, materials, images, levels, compact: true,
    nodes, jointNodes, evalOrder: Int32Array.from(evalOrder), inverseBindMatrices: Float32Array.from(ibm),
    ...(followers.length ? { followers } : {}), ...(slots.length ? { slots } : {}), ao: undefined,
  }
  return { asset: bakeOnce(asset), worst }
}

/** The occlusion is baked from the vertices as a reader gets them back, so baking a written pack again gives the same bytes. */
function bakeOnce(asset: CharacterAsset) {
  const read = parseCharacterPack(writeCharacterPack(asset).buffer)
  return { ...read, ao: bakeCharacterAo(read) }
}

/** The same body with the rig pack's clips of today. */
export function reclip(body: import('../page/character-format.ts').CharacterAsset, rig: import('../page/character-format.ts').CharacterAsset) {
  for (const [i, n] of rig.nodes.entries()) if (body.nodes[i]?.name !== n.name) throw new Error(`node ${i} is "${body.nodes[i]?.name}", the rig's is "${n.name}"`)
  return { ...body, clips: rig.clips, clipAliases: rig.clipAliases }
}

export function manifestEntry(asset: CharacterAsset, bytes: number) {
  return {
    name: asset.name, file: `${asset.name}.chr`, url: `/characters/${asset.name}.chr`, source: asset.source, vertices: asset.vertexCount, triangles: asset.triangleCount,
    levels: (asset.levels ?? []).map((l) => l.triangleCount), joints: asset.jointNodes.length, clips: asset.clips.map((c) => c.name), clipAliases: asset.clipAliases,
    heightM: +(asset.bounds.heightCells / 10).toFixed(2), bytes, updatedAt: new Date().toISOString(),
  }
}

async function writePack(asset: CharacterAsset, dir: string) {
  const bytes = writeCharacterPack(asset), path = join(dir, `${asset.name}.chr`), tmp = `${path}.tmp.${process.pid}`
  mkdirSync(dir, { recursive: true }); writeFileSync(tmp, bytes); renameSync(tmp, path)
  await writeManifestSerialized(dir, manifestEntry(asset, bytes.byteLength))
  return { path, bytes: bytes.byteLength }
}

async function main() {
  const argv = process.argv.slice(2), opt = (flag: string, fallback?: string | number) => { const i = argv.indexOf(flag); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback }
  const pack = (path: string) => { const b = readFileSync(path); return parseCharacterPack(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)) }
  const rig = pack(resolve(opt('--rig', join(SHIPPED_CHARACTERS_DIR, 'style-c.chr')))), old = opt('--reclip')
  if (old) {
    const out = await writePack(reclip(pack(resolve(old)), rig), dirname(resolve(old)))
    return console.log(`${out.path}: ${rig.clips.length} clips from ${rig.name}, ${(out.bytes / 1e6).toFixed(2)} MB`)
  }
  const input = argv.find((a, i) => !a.startsWith('-') && !argv[i - 1]?.startsWith('--'))
  if (!input) throw new Error('usage: character-dress.ts <body.glb> --rig <rig.chr> --name <slug> [--tex 2048] [--ship | --out-dir <dir>]')
  const { asset, worst } = await dressRig({ glb: readFileSync(resolve(input)), rig, name: slugifyCharacterName(opt('--name', basename(input))), source: basename(input), texSize: Number(opt('--tex', 2048)) })
  const out = await writePack(asset, argv.includes('--ship') ? SHIPPED_CHARACTERS_DIR : resolve(opt('--out-dir', LOCAL_CHARACTERS_DIR)))
  console.log([
    `${out.path}: ${(out.bytes / 1e6).toFixed(2)} MB`,
    `  triangles ${[asset.triangleCount, ...asset.levels.map((l) => l.triangleCount)].join(' / ')}, ${asset.vertexCount} vertices, ${asset.materials.length} draws`,
    `  joints ${asset.jointNodes.length} (${asset.followers?.length ?? 0} follow another), worst rig joint ${(worst.d * 1000).toFixed(3)} mm off (${worst.name})`,
    `  images ${asset.images.map((i) => `${(i.bytes.byteLength / 1024).toFixed(0)}K`).join(' ')}`,
  ].join('\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1) })
