#!/usr/bin/env node
// @ts-nocheck
// Adds named clips to a shipped `.chr` pack without re-packing anything already in it (#1812). Packing a whole Studio
// master again decimates the mesh anew and drops whatever the export does not hold, so a new clip goes in by graft:
// the mesh, skin, materials, images, nodes and every earlier clip's channels stay byte-identical, which the step
// checks on its own output before it replaces the file.
//
// The source is a `.glb` of the same rig with the new clips fitted to it (a Just Add Z export), or a `.chr` packed
// from one. It is refused when its skeleton differs from the pack's, when a clip name is taken, or when a canonical
// alias would move to another clip.
//
// Usage:
//   node engine/sf/character-graft.ts <source.glb|source.chr> --clip "Name" [--clip "Name"] [--into pack.chr] [--ground]
//
// `--ground` is for a clip that starts in a stand: it moves the clip's hips up or down by one amount for the whole
// clip, so the lowest point of the pack's shoes meets the floor in the clip's first frame. A fitted take can arrive
// a centimetre or two off it, and the player would rise by that much each time the clip started from the idle.

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { CHR_STATIC_FLOATS, parseCharacterAuto, parseCharacterPack, resolveClipAliases, writeCharacterPack } from '../page/character-format.ts'
import { SHIPPED_CHARACTERS_DIR, writeManifestSerialized } from './character-pack.ts'

/** How far a source skeleton may differ from the pack's: rest transforms in source units (1 unit is about 1 m) and
 * radians, matrix elements, and where the normalised bind joints land in cells (10 cm), which covers the small change
 * in measured height between the full mesh and the decimated one. */
export const GRAFT_TOLERANCE = { translation: 1e-4, rotation: 1e-3, scale: 1e-4, matrix: 1e-4, bindCells: 0.02 }

// ── Column-major 4x4 matrices ──

function localMatrix({ translation: t, rotation: q, scale: s }: import('../page/character-format.ts').CharacterNode | { translation: number[]; rotation: number[]; scale: number[]; parent: number }) {
  const l = Math.hypot(...q) || 1
  const [x, y, z, w] = q.map((v) => v / l)
  return [
    (1 - 2 * (y * y + z * z)) * s[0], 2 * (x * y + w * z) * s[0], 2 * (x * z - w * y) * s[0], 0,
    2 * (x * y - w * z) * s[1], (1 - 2 * (x * x + z * z)) * s[1], 2 * (y * z + w * x) * s[1], 0,
    2 * (x * z + w * y) * s[2], 2 * (y * z - w * x) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ]
}

const multiply = (a, b: number[] | unknown[]) => a.map((_, i: number) => {
  const c = Math.floor(i / 4), r = i % 4
  return a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]
})

/** Bind-pose world matrix of a node (identity for -1). */
function bindWorld(nodes: readonly import('../page/character-format.ts').CharacterNode[] | { translation: number[]; rotation: number[]; scale: number[]; parent: number; }[], i: number) {
  let m = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  for (let k = i; k >= 0; k = nodes[k].parent) m = multiply(localMatrix(nodes[k]), m)
  return m
}

// ── Skeleton ──

/** Node indices of the skin's joints and everything below them. The wrappers above are compared as one frame. */
function skeletonNodes(asset: import('../page/character-format.ts').CharacterAsset) {
  const joints = new Set(asset.jointNodes)
  const inside: number[] = []
  for (let i = 0; i < asset.nodes.length; i++) {
    for (let k = i; k >= 0; k = asset.nodes[k].parent) {
      if (joints.has(k)) { inside.push(i); break }
    }
  }
  return inside
}

function byUniqueName(asset: import('../page/character-format.ts').CharacterAsset, indices: number[], label: string) {
  const map = new Map<string, number>()
  for (const i of indices) {
    const { name } = asset.nodes[i]
    if (map.has(name)) throw new Error(`${label}: two skeleton nodes are called "${name}"`)
    map.set(name, i)
  }
  return map
}

/** What differs between the source's skeleton and the pack's; empty when the source's clips will play on the pack. */
export function skeletonProblems(pack: import('../page/character-format.ts').CharacterAsset, source: import('../page/character-format.ts').CharacterAsset, tol = GRAFT_TOLERANCE) {
  const out: string[] = []
  if (pack.jointNodes.length !== source.jointNodes.length) return [`joint count: pack ${pack.jointNodes.length}, source ${source.jointNodes.length}`]
  for (let j = 0; j < pack.jointNodes.length; j++) {
    const a = pack.nodes[pack.jointNodes[j]].name, b = source.nodes[source.jointNodes[j]].name
    if (a !== b) out.push(`joint ${j}: pack "${a}", source "${b}"`)
  }
  if (out.length) return out
  const mine = byUniqueName(pack, skeletonNodes(pack), 'pack'), theirs = byUniqueName(source, skeletonNodes(source), 'source')
  for (const name of theirs.keys()) if (!mine.has(name)) out.push(`node "${name}" is only in the source`)
  const far = (a: Iterable<unknown> | ArrayLike<unknown>, b: number[] | Float32Array<ArrayBuffer> | readonly [number, number, number]) => Math.max(...Array.from(a, (v, k) => Math.abs(v - b[k])))
  for (const [name, i] of mine) {
    const k = theirs.get(name)
    if (k === undefined) { out.push(`node "${name}" is missing from the source`); continue }
    const a = pack.nodes[i], b = source.nodes[k]
    const above = (asset: import('../page/character-format.ts').CharacterAsset, at: import('../page/character-format.ts').CharacterNode) => (at.parent >= 0 ? asset.nodes[at.parent].name : '')
    if (mine.has(above(pack, a)) || theirs.has(above(source, b))) {
      if (above(pack, a) !== above(source, b)) out.push(`node "${name}" parent: pack "${above(pack, a)}", source "${above(source, b)}"`)
    } else if (far(bindWorld(pack.nodes, a.parent), bindWorld(source.nodes, b.parent)) > tol.matrix) {
      // A round trip may add or rename scene wrappers above the hips; together they must still put them in one place.
      out.push(`the frame above "${name}" differs by ${far(bindWorld(pack.nodes, a.parent), bindWorld(source.nodes, b.parent)).toFixed(5)}`)
    }
    if (far(a.translation, b.translation) > tol.translation) out.push(`node "${name}" rest translation differs by ${far(a.translation, b.translation).toFixed(5)}`)
    const dot = Math.abs(a.rotation.reduce((sum, v, n) => sum + v * b.rotation[n], 0))
    const angle = 2 * Math.acos(Math.min(1, dot))
    if (angle > tol.rotation) out.push(`node "${name}" rest rotation differs by ${angle.toFixed(4)} rad`)
    if (far(a.scale, b.scale) > tol.scale) out.push(`node "${name}" rest scale differs by ${far(a.scale, b.scale).toFixed(5)}`)
  }
  if (out.length) return out
  for (let j = 0; j < pack.jointNodes.length; j++) {
    const name = pack.nodes[pack.jointNodes[j]].name
    const bind = far(pack.inverseBindMatrices.subarray(j * 16, j * 16 + 16), source.inverseBindMatrices.subarray(j * 16, j * 16 + 16))
    if (bind > tol.matrix) out.push(`joint "${name}" bind matrix differs by ${bind.toFixed(5)}`)
    const cells = (asset: import('../page/character-format.ts').CharacterAsset) => multiply(Array.from(asset.rootNorm), bindWorld(asset.nodes, asset.jointNodes[j])).slice(12, 15)
    const moved = far(cells(pack), cells(source))
    if (moved > tol.bindCells) out.push(`joint "${name}" is normalised ${moved.toFixed(3)} cells away from the pack's`)
  }
  return out
}

// ── Graft ──

function checkChannel(clip: import('../page/character-format.ts').CharacterClip, ch: import('../page/character-format.ts').CharacterChannel) {
  const where = `clip "${clip.name}" ${ch.path} channel`
  const comps = ch.path === 'rotation' ? 4 : 3
  const keys = ch.times.length * (ch.interpolation === 'CUBICSPLINE' ? 3 : 1)
  if (!ch.times.length || ch.values.length !== keys * comps) throw new Error(`${where}: ${ch.values.length} values for ${ch.times.length} keys`)
  if (!ch.times.every((t, i) => Number.isFinite(t) && (i === 0 || t > ch.times[i - 1]))) throw new Error(`${where}: key times do not increase`)
  if (!ch.values.every(Number.isFinite)) throw new Error(`${where}: a value is not finite`)
}

// ── Standing a clip on the floor ──

/** The most a clip may be moved to meet the floor, in cells (10 cm). A take further off than this is wrong some other way. */
export const GROUND_LIMIT_CELLS = 0.5

/** A node's world matrix in the pack's own space: cells, Y up, the floor at 0. */
const inCells = (pack: import('../page/character-format.ts').CharacterAsset, nodes: { translation: number[]; rotation: number[]; scale: number[]; parent: number; }[] | readonly import('../page/character-format.ts').CharacterNode[], i: number) => multiply(Array.from(pack.rootNorm), bindWorld(nodes, i))

/** Height of the lowest point of the pack's shoes over the floor in the clip's first frame, in cells. */
export function firstFrameSole(pack: import('../page/character-format.ts').CharacterAsset, clip) {
  const pose = pack.nodes.map((n) => ({ translation: [...n.translation], rotation: [...n.rotation], scale: [...n.scale], parent: n.parent }))
  for (const ch of clip.channels) {
    const comps = ch.path === 'rotation' ? 4 : 3, from = ch.interpolation === 'CUBICSPLINE' ? comps : 0
    pose[ch.node][ch.path] = Array.from(ch.values.slice(from, from + comps))
  }
  // The same measure as the soles check in kits/test/character-motion.mjs (#1078): the vertices the foot and toe joints mostly move.
  const feet = new Set<number>()
  pack.jointNodes.forEach((node, j) => { if (/foot|toe/i.test(pack.nodes[node].name)) feet.add(j) })
  if (feet.size < 2) throw new Error('the pack has no foot joints to stand a clip on')
  const palette = new Map()
  const joint = (j: number) => {
    if (!palette.has(j)) palette.set(j, multiply(inCells(pack, pose, pack.jointNodes[j]), Array.from(pack.inverseBindMatrices.subarray(j * 16, j * 16 + 16))))
    return palette.get(j)
  }
  let sole = Infinity
  const V = pack.staticVertices
  for (let v = 0; v < pack.vertexCount; v++) {
    let onFoot = 0
    for (let i = 0; i < 4; i++) if (feet.has(pack.skinJoints[v * 4 + i])) onFoot += pack.skinWeights[v * 4 + i] / 65535
    if (onFoot <= 0.5) continue
    const o = v * CHR_STATIC_FLOATS, x = V[o], y = V[o + 1], z = V[o + 2]
    let wy = 0
    for (let i = 0; i < 4; i++) {
      const w = pack.skinWeights[v * 4 + i] / 65535
      if (!w) continue
      const m = joint(pack.skinJoints[v * 4 + i])
      wy += w * (m[1] * x + m[5] * y + m[9] * z + m[13])
    }
    if (wy < sole) sole = wy
  }
  if (!Number.isFinite(sole)) throw new Error('no vertex of the pack is mostly moved by its feet')
  return sole
}

/** The clip with its hips moved by one amount, so its first frame stands with the soles on the floor. */
export function groundClip(pack: import('../page/character-format.ts').CharacterAsset, clip) {
  const hips = pack.bones.hips
  const at = clip.channels.findIndex((ch: { node: number; path: string }) => ch.node === hips && ch.path === 'translation')
  if (at < 0) throw new Error(`clip "${clip.name}" does not move the hips, so it cannot be stood on the floor`)
  const sole = firstFrameSole(pack, clip)
  if (Math.abs(sole) > GROUND_LIMIT_CELLS) throw new Error(`clip "${clip.name}" starts with its soles ${(sole * 10).toFixed(1)} cm off the floor, more than --ground moves (${GROUND_LIMIT_CELLS * 10} cm)`)
  // The world's up, as the hips' parent sees it: the hips' own translation is in that frame.
  const p = inCells(pack, pack.nodes, pack.nodes[hips].parent)
  const det = p[0] * (p[5] * p[10] - p[9] * p[6]) - p[4] * (p[1] * p[10] - p[9] * p[2]) + p[8] * (p[1] * p[6] - p[5] * p[2])
  const up = [(p[8] * p[6] - p[4] * p[10]) / det, (p[0] * p[10] - p[8] * p[2]) / det, (p[4] * p[2] - p[0] * p[6]) / det] // the middle column of the inverse
  const ch = clip.channels[at], triple = ch.interpolation === 'CUBICSPLINE'
  const values = Float32Array.from(ch.values)
  for (let k = 0; k < ch.times.length; k++) {
    const o = triple ? k * 9 + 3 : k * 3 // a spline key holds its tangents on either side of the value: they are slopes and stay
    for (let c = 0; c < 3; c++) values[o + c] -= sole * up[c]
  }
  return { clip: { ...clip, channels: clip.channels.map((c, i) => (i === at ? { ...ch, values } : c)) }, movedCells: -sole }
}

/** The pack with the named clips of `source` appended. Throws rather than change anything the pack already holds. */
export function graftClips(pack: import('../page/character-format.ts').CharacterAsset, source: import('../page/character-format.ts').CharacterAsset, names: string[], { ground = false }: { ground?: boolean } = {}) {
  if (!names.length) throw new Error('name at least one clip to take (--clip "Name")')
  const problems = skeletonProblems(pack, source)
  if (problems.length) throw new Error(`the source skeleton does not match the pack's:\n  ${problems.join('\n  ')}`)
  const at = byUniqueName(pack, skeletonNodes(pack), 'pack')
  const taken = new Set(pack.clips.map((c) => c.name.trim().toLowerCase()))
  const moved: number[] = []
  const added = names.map((name) => {
    if (taken.has(name.trim().toLowerCase())) throw new Error(`a clip called "${name}" is already in the pack`)
    taken.add(name.trim().toLowerCase())
    const found = source.clips.filter((c) => c.name === name)
    if (found.length !== 1) throw new Error(`the source holds ${found.length} clips called "${name}"; it has: ${source.clips.map((c) => c.name).join(', ')}`)
    const clip = found[0]
    if (!(clip.duration > 0) || !clip.channels.length) throw new Error(`clip "${name}" is empty`)
    const channels = clip.channels.map((ch) => {
      checkChannel(clip, ch)
      const node = source.nodes[ch.node]?.name
      if (!at.has(node)) throw new Error(`clip "${name}" moves "${node}", which is not in the pack's skeleton`)
      return { ...ch, node: at.get(node) }
    })
    const fitted = { name: clip.name, duration: clip.duration, channels }
    if (!ground) return fitted
    const stood = groundClip(pack, fitted)
    moved.push(stood.movedCells)
    return stood.clip
  })
  const clips = [...pack.clips, ...added]
  const before = resolveClipAliases(pack.clips), after = resolveClipAliases(clips)
  const lost = Object.keys(before).filter((key) => after[key] !== before[key])
  if (lost.length) {
    throw new Error(`existing aliases would move: ${lost.map((k) => `${k} from "${clips[before[k]].name}" to "${clips[after[k]]?.name}"`).join(', ')}`)
  }
  return { asset: { ...pack, clips, clipAliases: after }, added, moved, newSlots: Object.keys(after).filter((key) => !(key in before)) }
}

/** The header and section bytes of a `CHR1` file as written, without decoding any of it. */
function rawPack(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const length = view.getUint32(4, true)
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + length)))
  const data = 8 + ((length + 3) & ~3)
  const section = (key: string) => bytes.subarray(data + header.sections[key].offset, data + header.sections[key].offset + header.sections[key].byteLength)
  return { header, section }
}

/** Throws unless `after` is `before` with `count` clips appended: every earlier header field and byte the same. */
export function assertOnlyAppended(before: Uint8Array<ArrayBuffer>, after: Uint8Array<ArrayBuffer>, count: number) {
  const a = rawPack(before), b = rawPack(after)
  const { clips: was, sections: had, ...rest } = a.header
  const { clips: now, sections: has, ...restNow } = b.header
  if (!isDeepStrictEqual(rest, restNow)) throw new Error('graft changed the pack header outside its clips')
  if (now.length !== was.length + count || !isDeepStrictEqual(now.slice(0, was.length), was)) throw new Error('graft changed an existing clip')
  for (const key of Object.keys(had)) {
    if (!isDeepStrictEqual(has[key], had[key]) || Buffer.compare(a.section(key), b.section(key)) !== 0) throw new Error(`graft changed section "${key}"`)
  }
  const fresh = now.slice(was.length).flatMap((c) => c.channels.flatMap((ch) => [ch.timesSection, ch.valuesSection]))
  if (!isDeepStrictEqual(Object.keys(has).filter((key) => !(key in had)), fresh)) throw new Error('graft added sections no new clip uses')
}

const read = (path: string) => {
  const file = readFileSync(path)
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
}

/** Grafts `names` from `sourcePath` into the pack at `packPath` and brings its folder's manifest entry up to date. */
export async function graftCharacterClips({ packPath, sourcePath, names, ground = false }: { packPath: string; sourcePath: string; names: string[]; ground?: boolean }) {
  const beforeBytes = new Uint8Array(read(packPath))
  const pack = parseCharacterPack(beforeBytes.buffer)
  const source = parseCharacterAuto(read(sourcePath), { name: pack.name, source: basename(sourcePath) })
  const { asset, added, moved, newSlots } = graftClips(pack, source, names, { ground })
  const bytes = writeCharacterPack(asset)
  assertOnlyAppended(beforeBytes, bytes, added.length)
  const tmp = `${packPath}.tmp.${process.pid}`
  writeFileSync(tmp, bytes)
  renameSync(tmp, packPath)

  let manifest = null
  try { manifest = JSON.parse(readFileSync(join(dirname(packPath), 'manifest.json'), 'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw e }
  const entry = manifest?.characters?.find((c: { file: string }) => c.file === basename(packPath))
  if (entry) {
    await writeManifestSerialized(dirname(packPath), {
      ...entry,
      clips: asset.clips.map((c) => c.name),
      clipAliases: asset.clipAliases,
      bytes: bytes.byteLength,
      updatedAt: new Date().toISOString(),
    })
  }
  return { added, moved, newSlots, bytesBefore: beforeBytes.byteLength, bytesAfter: bytes.byteLength, clips: asset.clips.length, manifest: Boolean(entry) }
}

async function main() {
  const argv = process.argv.slice(2)
  const names: string[] = []
  let sourcePath: string, packPath = join(SHIPPED_CHARACTERS_DIR, 'style-c.chr'), ground = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--clip' && argv[i + 1]) names.push(argv[++i])
    else if (argv[i] === '--into' && argv[i + 1]) packPath = resolve(argv[++i])
    else if (argv[i] === '--ground') ground = true
    else if (!argv[i].startsWith('-') && !sourcePath) sourcePath = resolve(argv[i])
    else throw new Error(`unknown argument "${argv[i]}"`)
  }
  if (!sourcePath) throw new Error('usage: node engine/sf/character-graft.ts <source.glb|source.chr> --clip "Name" [--into pack.chr] [--ground]')
  const res = await graftCharacterClips({ packPath, sourcePath, names, ground })
  console.log([
    `Added ${res.added.map((c) => `"${c.name}" (${c.duration.toFixed(2)} s)`).join(', ')} to ${packPath}`,
    `  clips: ${res.clips}; ${res.bytesBefore} -> ${res.bytesAfter} bytes; everything already in the pack is byte-identical`,
    ...res.moved.map((cells, i) => `  "${res.added[i].name}" moved ${Math.abs(cells * 10).toFixed(1)} cm ${cells < 0 ? 'down' : 'up'} to stand on the floor`),
    `  manifest entry ${res.manifest ? 'updated' : 'not found, left alone'}`,
    ...(res.newSlots.length ? [`  these names also fill gameplay slots the pack had empty: ${res.newSlots.join(', ')}`] : []),
  ].join('\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1) })
}
