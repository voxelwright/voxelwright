// The raw FFI layouts, locked (#653 follow-up). core/src/abi_check.rs writes down the size and field offsets of every
// struct the core and the page share (RoomSignature and PathSignature as `write_to` lays them out; Deform, BvhTlasNode,
// BvhInstance and ClusterLight as their WGSL declares them) and exports the table. This reads it back from the built
// wasm and holds every number against the page's own: the TypeScript byte and float constants, and the WGSL struct text
// the shaders are compiled from (a layout computed from the text with WGSL's alignment rules). Exact equality, no
// tolerance: a field added on one side without the other fails here.
//   node test/ffi-abi.mjs      (after npm run core)
import { readFile } from 'node:fs/promises'
import { RUN, RUN_FLOATS } from '../page/shop-joinery.ts'
import { ROOM_FLOATS, PATH_FLOATS } from '../page/sound/acoustics.ts'
import {
  CRASH_IMPACT_FLOATS, CRASH_IMPACT_LANES, CRASH_RIG_GROUP_IN, CRASH_RIG_GROUPS, CRASH_RIG_IN_FLOATS,
  CRASH_RIG_OUT_FLOATS, CRASH_WHEEL_FLOATS, CRASH_WHEEL_LANES,
} from '../page/crash-field.ts'
import { BVH_TLAS_NODE_BYTES, BVH_INSTANCE_BYTES, BVH_PARAMS_BYTES, VOXEL_BVH_WGSL } from '../page/voxel-bvh.ts'
import { CLUSTER_LIGHT_BYTES, CLUSTER_LIGHTS_WGSL } from '../page/lights-cluster.ts'
import { RESTIR_LIGHT_BYTES, RESTIR_STRUCTS_WGSL } from '../page/restir.ts'
import { LIVING_DAMAGE_LANES, LIVING_DAMAGE_WORDS } from '../page/vehicle-damage.ts'
import { HERO_SHADER } from '../page/hero-mesh.ts'
import { POSE_PACKED_WORDS, POSE_RECORD_WORDS, POSE_TAG, POSE_WIRE_BYTES } from '../page/ragdoll-bridge.ts'
import { SKIN_CLIP_TAG } from '../page/told.ts'
import { DISPLAY_CUT } from '../page/wasm.ts'
import { generateCoreAbiDts, scanRustExports } from '../core/gen-abi.mjs'

const here = new URL('..', import.meta.url).pathname
let failures = 0, checked = 0
const eq = (what, got, want) => {
  checked++
  if (got !== want) { failures++; console.error(`FAIL ${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`) }
}

const { instance } = await WebAssembly.instantiate(await readFile(here + 'page/core.wasm'), {})
const core = instance.exports
if (typeof core.abi_layout_json_ptr !== 'function') { console.error('FAIL page/core.wasm has no abi_layout_json_ptr: npm run core'); process.exit(1) }
// Call first, read the buffer after (it moves when the memory grows).
const len = core.abi_layout_json_len(), ptr = core.abi_layout_json_ptr()
const abiJson = JSON.parse(new TextDecoder().decode(new Uint8Array(core.memory.buffer, ptr, len)))
const table = abiJson.structs
const streams = abiJson.streams ?? {}
const S = (name) => { if (!table[name]) { failures++; console.error(`FAIL the wasm table has no ${name}`); return { size: -1, floats: -1, offsets: {} } } return table[name] }
const T = (name) => { if (!streams[name]) { failures++; console.error(`FAIL the wasm table has no stream ${name}`); return { tag: -1, least: -1, stride: -1, offsets: {} } } return streams[name] }

// ── Single-source Rust -> TypeScript ABI check (#1499): core-abi.d.ts must match Rust sources and core.wasm exports ──
{
  const expectedDts = generateCoreAbiDts()
  const actualDts = await readFile(here + 'page/core-abi.d.ts', 'utf8')
  eq('page/core-abi.d.ts matches engine/core/src/** (run: node engine/core/gen-abi.mjs)', actualDts === expectedDts, true)
  const rustExports = scanRustExports()
  const rustByName = new Map(rustExports.map((e) => [e.name, e]))
  const wasmFnNames = Object.entries(core)
    .filter(([, v]) => typeof v === 'function')
    .map(([k]) => k)
    .sort()
  eq('core.wasm exported function count matches core-abi.d.ts', wasmFnNames.length, rustExports.length)
  for (const name of wasmFnNames) {
    const spec = rustByName.get(name)
    eq(`core.wasm export ${name} present in core-abi.d.ts`, Boolean(spec), true)
    if (spec) eq(`core.wasm export ${name} arity`, core[name].length, spec.params.length)
  }
  for (const exp of rustExports) {
    eq(`core-abi.d.ts export ${exp.name} present in core.wasm`, typeof core[exp.name], 'function')
  }
}

// ── WGSL struct layouts, from the text (storage/uniform rules for the types these shaders use) ──
const SCALAR = { f32: [4, 4], u32: [4, 4], i32: [4, 4] }
const typeLayout = (t) => {
  t = t.trim()
  if (SCALAR[t]) return SCALAR[t]
  let m = /^vec([234])(f|u|i)$/.exec(t) ?? /^vec([234])<(f32|u32|i32)>$/.exec(t)
  if (m) { const n = +m[1]; return [n === 3 ? 12 : n * 4, n === 2 ? 8 : 16] }
  m = /^array<(.+),\s*(\d+)>$/.exec(t)
  if (m) { const [size, align] = typeLayout(m[1]); const stride = Math.ceil(size / align) * align; return [stride * +m[2], align] }
  throw new Error(`ffi-abi: WGSL type ${t} is not one this check lays out`)
}
const wgslStruct = (source, name) => {
  const m = new RegExp(`struct\\s+${name}\\s*\\{([^}]*)\\}`).exec(source)
  if (!m) throw new Error(`ffi-abi: struct ${name} not found in the WGSL text`)
  const body = m[1].replace(/\/\/[^\n]*/g, '')
  let at = 0, maxAlign = 1
  const offsets = {}
  for (const field of body.split(/,(?![^<]*>)/).map((f) => f.trim()).filter(Boolean)) {
    const [fname, ftype] = field.split(/:(.*)/s)
    const [size, align] = typeLayout(ftype)
    at = Math.ceil(at / align) * align
    offsets[fname.trim()] = at
    at += size
    maxAlign = Math.max(maxAlign, align)
  }
  return { size: Math.ceil(at / maxAlign) * maxAlign, offsets }
}
const snake = (s) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)

// ── What the solver tells (bodies/mod.rs): each kind of record has a number of its own, and the page's are the same. Two
// branches each took 17 (#1449, #1454), and they merged without a conflict: a fallen lamp would have been a cut in a shop.
{
  const rust = await readFile(here + 'core/src/bodies/mod.rs', 'utf8'), told = await readFile(here + 'page/told.ts', 'utf8')
  const from = rust.indexOf('/// What the solver tells whoever draws'), to = rust.indexOf('pub const SKIN_CUT_MASK_ONLY', from)
  const tags = [...rust.slice(from, to).matchAll(/^pub const (\w+): u32 = (\d+);/gm)].map((m) => [m[1], +m[2]])
  eq('kinds of record found in bodies/mod.rs (at least 16)', from > 0 && to > from && tags.length >= 16, true)
  for (const [name, n] of tags) eq(`record ${n}`, tags.filter((t) => t[1] === n).map((t) => t[0]).join(' and '), name)
  const page = { POSE: POSE_TAG, SKIN_CLIP: SKIN_CLIP_TAG, DISPLAY_CUT }
  for (const m of /^const (EDIT = 1, .*)$/m.exec(told)?.[1].matchAll(/(\w+) = (\d+)/g) ?? []) page[m[1]] = +m[2]
  for (const name of ['EDIT', 'EDIT_BOXES', 'DISPLAY_CUT', 'FELLED', 'SKIN_CLIP']) eq(`the page reads ${name}`, page[name], Object.fromEntries(tags)[name])
  eq("the page's kinds of record are all different", new Set(Object.values(page)).size, Object.keys(page).length)

  // ── Binary stream layouts (`MOVES`/`BORN`/`LIVE`/`EDIT`/`FLOW`/`POSE` & peers, #1499) ──
  const leastLine = /^const LEAST: Record<number, number> = \{([^}]+)\}/m.exec(told)?.[1] ?? ''
  const strideLine = /^const STRIDE: Record<number, number> = \{([^}]+)\}/m.exec(told)?.[1] ?? ''
  const resolveVal = (v) => {
    const s = v.trim()
    if (s === 'POSE_RECORD_WORDS') return POSE_RECORD_WORDS
    if (s === 'SKIN_CLIP_HEADER') return 17
    return Number(s)
  }
  const pageLeast = Object.fromEntries([...leastLine.matchAll(/\[(\w+)\]:\s*([^,}]+)/g)].map((m) => [m[1], resolveVal(m[2])]))
  const pageStride = Object.fromEntries([...strideLine.matchAll(/\[(\w+)\]:\s*([^,}]+)/g)].map((m) => [m[1], resolveVal(m[2])]))
  for (const name of ['EDIT', 'EDIT_BOXES', 'DISPLAY_CUT', 'BORN', 'GONE', 'DUST', 'MOVES', 'BROKE', 'FIRE', 'FLOW', 'BURST', 'STRUCK', 'LIVE', 'FIGURE', 'POSE', 'SKIN_CLIP', 'FELLED']) {
    const st = T(name)
    eq(`stream ${name} tag matches page/told.ts`, st.tag, page[name])
    eq(`stream ${name} least words matches page/told.ts LEAST`, st.least, pageLeast[name])
    eq(`stream ${name} stride words matches page/told.ts STRIDE`, st.stride, pageStride[name] ?? 0)
  }
  // Lock POSE wire constants against page/ragdoll-bridge.ts
  const pose = T('POSE')
  eq('POSE tag vs POSE_TAG', pose.tag, POSE_TAG)
  eq('POSE wire_bytes vs POSE_WIRE_BYTES', pose.wire_bytes, POSE_WIRE_BYTES)
  eq('POSE packed_words vs POSE_PACKED_WORDS', pose.packed_words, POSE_PACKED_WORDS)
  eq('POSE stride vs POSE_RECORD_WORDS', pose.stride, POSE_RECORD_WORDS)
  // Lock FLOW 9-word header offsets against page/water.ts
  const flow = T('FLOW')
  const waterTs = await readFile(here + 'page/water.ts', 'utf8')
  eq('FLOW header word count', flow.header, 9)
  eq('FLOW header offsets match water.ts', waterTs.includes('low = [i32[0], i32[1]]; col = words[2]; base = i32[4]') && waterTs.includes('box = [words[5], words[6], words[7], words[8]]'), true)
}

// ── The Rust structs the core writes: the wire layout against ROOM_FLOATS / PATH_FLOATS ──
const room = S('RoomSignature'), path = S('PathSignature')
eq('RoomSignature floats vs ROOM_FLOATS', room.floats, ROOM_FLOATS)
eq('RoomSignature size vs ROOM_FLOATS * 4', room.size, ROOM_FLOATS * 4)
const roomOrder = ['enclosure', 'mean_free_path_m', 'rt60_s', 'hf_damping', 'wet_gain', 'er_gain', 'avg_absorption', 'slap_echo']
roomOrder.forEach((f, i) => eq(`RoomSignature.${f} offset (documented lane [${i}])`, room.offsets[f], i * 4))
eq('RoomSignature.taps offset (lane [8])', room.offsets.taps, 8 * 4)
eq('RoomSignature tap stride (3 floats)', room.offsets.tap_stride, 12)
eq('RoomSignature tap lanes delay_s, gain, pan', [room.offsets.tap_delay_s, room.offsets.tap_gain, room.offsets.tap_pan].join(), '0,4,8')
eq('RoomSignature taps fill the buffer', room.offsets.taps + room.offsets.tap_count * room.offsets.tap_stride, ROOM_FLOATS * 4)
eq('PathSignature floats vs PATH_FLOATS', path.floats, PATH_FLOATS)
eq('PathSignature size vs PATH_FLOATS * 4', path.size, PATH_FLOATS * 4)
;['transmission', 'occlusion', 'diffraction', 'cutoff_hz', 'direct_transmission', 'apparent_dir'].forEach((f, i) => eq(`PathSignature.${f} offset (documented lane [${i}])`, path.offsets[f], i * 4))
eq('PathSignature apparent_dir ends the buffer (3 floats)', path.offsets.apparent_dir + 12, PATH_FLOATS * 4)

// ── The crash field's impact and wheel records (#584): the core's readers against the lanes crash-field.ts writes ──
const impact = S('CrashImpact')
eq('CrashImpact floats vs CRASH_IMPACT_FLOATS', impact.floats, CRASH_IMPACT_FLOATS)
eq('CrashImpact size vs CRASH_IMPACT_FLOATS * 4', impact.size, CRASH_IMPACT_FLOATS * 4)
for (const [field, lane] of Object.entries(CRASH_IMPACT_LANES)) eq(`CrashImpact.${field} offset vs CRASH_IMPACT_LANES`, impact.offsets[snake(field)], lane * 4)
const wheel = S('CrashWheel')
eq('CrashWheel floats vs CRASH_WHEEL_FLOATS', wheel.floats, CRASH_WHEEL_FLOATS)
eq('CrashWheel size vs CRASH_WHEEL_FLOATS * 4', wheel.size, CRASH_WHEEL_FLOATS * 4)
for (const [field, lane] of Object.entries(CRASH_WHEEL_LANES)) eq(`CrashWheel.${field} offset vs CRASH_WHEEL_LANES`, wheel.offsets[snake(field)], lane * 4)

// ── The crash field's rig (#584 stage 2): the core's counts against crash-field.ts and the hero shader's array ──
const rig = S('CrashRig')
eq('CrashRig floats vs CRASH_RIG_OUT_FLOATS', rig.floats, CRASH_RIG_OUT_FLOATS)
eq('CrashRig input floats vs CRASH_RIG_IN_FLOATS', rig.in_floats, CRASH_RIG_IN_FLOATS)
eq('CrashRig groups vs CRASH_RIG_GROUPS', rig.groups, CRASH_RIG_GROUPS)
eq('CrashRig group input floats vs CRASH_RIG_GROUP_IN', rig.group_in, CRASH_RIG_GROUP_IN)
const rigWgsl = /\brig:\s*array<vec4f,\s*(\d+)>/.exec(HERO_SHADER)
eq('hero shader rig array floats vs CrashRig', rigWgsl ? +rigWgsl[1] * 4 : -1, rig.floats)
// The shader reads the hood at vec4 16..17, the seams at 18, the fender feather at 19 and the half extents from 20.
eq('CrashRig hood lane (rig[16])', rig.offsets.hood, 16 * 16)
eq('CrashRig seam lane (rig[18])', rig.offsets.seam, 18 * 16)
eq('CrashRig fender feather lane (rig[19])', rig.offsets.fender, 19 * 16)
eq('CrashRig half extent lane (rig[20])', rig.offsets.half, 20 * 16)

// ── The durable vehicle damage snapshot (#1151): core living_damage_get/set against vehicle-damage.ts ──
const dmg = S('LivingDamage')
eq('LivingDamage words vs LIVING_DAMAGE_WORDS', dmg.floats, LIVING_DAMAGE_WORDS)
eq('LivingDamage size vs LIVING_DAMAGE_WORDS * 4', dmg.size, LIVING_DAMAGE_WORDS * 4)
for (const [field, lane] of Object.entries(LIVING_DAMAGE_LANES)) eq(`LivingDamage.${field} offset vs LIVING_DAMAGE_LANES`, dmg.offsets[snake(field)], lane * 4)

// ── The GPU structs: Rust mirror, TypeScript constant and WGSL text must all agree ──
const gpu = [
  ['BvhTlasNode', BVH_TLAS_NODE_BYTES, 'BVH_TLAS_NODE_BYTES', wgslStruct(VOXEL_BVH_WGSL, 'TlasNode')],
  ['BvhInstance', BVH_INSTANCE_BYTES, 'BVH_INSTANCE_BYTES', wgslStruct(VOXEL_BVH_WGSL, 'BvhInstance')],
  ['ClusterLight', CLUSTER_LIGHT_BYTES, 'CLUSTER_LIGHT_BYTES', wgslStruct(CLUSTER_LIGHTS_WGSL, 'ClusterLight')],
]
for (const [name, bytes, constant, wgsl] of gpu) {
  const rust = S(name)
  eq(`${name} size vs ${constant}`, rust.size, bytes)
  eq(`${name} floats vs ${constant} / 4`, rust.floats, bytes / 4)
  eq(`${name} WGSL struct size vs ${constant}`, wgsl.size, bytes)
  const rustFields = Object.keys(rust.offsets).join()
  eq(`${name} fields: WGSL names vs Rust`, Object.keys(wgsl.offsets).map(snake).join(), rustFields)
  for (const [field, off] of Object.entries(wgsl.offsets)) eq(`${name}.${field} offset: Rust vs WGSL`, rust.offsets[snake(field)], off)
}
// restir.ts reads the same 64-byte records through its own copy of the struct.
eq('RESTIR_LIGHT_BYTES vs CLUSTER_LIGHT_BYTES', RESTIR_LIGHT_BYTES, CLUSTER_LIGHT_BYTES)
const restir = wgslStruct(RESTIR_STRUCTS_WGSL, 'ClusterLight'), cluster = wgslStruct(CLUSTER_LIGHTS_WGSL, 'ClusterLight')
eq('restir ClusterLight WGSL size vs lights-cluster', restir.size, cluster.size)
eq('restir ClusterLight WGSL offsets vs lights-cluster', JSON.stringify(restir.offsets), JSON.stringify(cluster.offsets))
// Constants with no Rust mirror still have to match the text they are uploaded as.
eq('BvhParams WGSL size vs BVH_PARAMS_BYTES', wgslStruct(VOXEL_BVH_WGSL, 'BvhParams').size, BVH_PARAMS_BYTES)

const shop = S('StreetFace')
eq('StreetFace stride', shop.floats, RUN_FLOATS)
for (const [field, lane] of Object.entries(RUN)) eq('StreetFace.' + field, shop.offsets[field], lane * 4)
if (failures) { console.error(`ffi-abi: ${failures} of ${checked} checks failed`); process.exit(1) }
console.log(`ffi-abi: ${checked} of ${checked} layout/ABI checks match (${Object.keys(table).length} structs, ${Object.keys(streams).length} streams in the wasm table)`)
