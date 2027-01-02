// The raw FFI layouts, locked (#653 follow-up). core/src/abi_check.rs writes down the size and field offsets of every
// struct the core and the page share (RoomSignature and PathSignature as `write_to` lays them out; Deform, BvhTlasNode,
// BvhInstance and ClusterLight as their WGSL declares them) and exports the table. This reads it back from the built
// wasm and holds every number against the page's own: the TypeScript byte and float constants, and the WGSL struct text
// the shaders are compiled from (a layout computed from the text with WGSL's alignment rules). Exact equality, no
// tolerance: a field added on one side without the other fails here.
//   node test/ffi-abi.mjs      (after npm run core)
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { BLAST_I32_MAX_RADIUS, blastCrumbles, blastGives } from '../page/paged-predict.ts'
import { RUN, RUN_FLOATS } from '../page/shop-joinery.ts'
import { UPPER_WINDOW_LANES, UPPER_WINDOW_WORDS } from '../page/upper-window.ts'
import { ROOM_FLOATS, PATH_FLOATS } from '../page/sound/acoustics.ts'
import {
  CRASH_IMPACT_FLOATS, CRASH_IMPACT_LANES, CRASH_RIG_GROUP_IN, CRASH_RIG_GROUPS, CRASH_RIG_IN_FLOATS,
  CRASH_RIG_OUT_FLOATS, CRASH_WHEEL_FLOATS, CRASH_WHEEL_LANES,
} from '../page/crash-field.ts'
import { BVH_TLAS_NODE_BYTES, BVH_INSTANCE_BYTES, BVH_PARAMS_BYTES, VOXEL_BVH_WGSL } from '../page/voxel-bvh.ts'
import { CLUSTER_LIGHT_BYTES, CLUSTER_LIGHTS_WGSL } from '../page/lights-cluster.ts'
import { RESTIR_LIGHT_BYTES, RESTIR_STRUCTS_WGSL } from '../page/restir.ts'
import { LIVING_DAMAGE_LANES, LIVING_DAMAGE_WORDS } from '../page/vehicle-damage.ts'
import { POSE_PACKED_WORDS, POSE_RECORD_WORDS, POSE_TAG, POSE_WIRE_BYTES, RAGDOLL_MODE } from '../page/ragdoll-bridge.ts'
import { PASSING, SKIN_CLIP_TAG, read as readTold } from '../page/told.ts'
import { createWheels, readWheels, WHEELS_WORDS } from '../page/living/tyres.ts'
import { DISPLAY_CUT } from '../page/wasm.ts'
import { STEP_STATS_FIELDS } from '../page/step-stats.ts'
import { ANOMALY_CAUSES, ANOMALY_EVENTS, ANOMALY_RECORD_FIELDS, ANOMALY_RECORD_WORDS, readAnomalies } from '../page/anomalies.ts'
import { fineCoreStatus, useFineCore } from '../page/fine-core.ts'
import { generateCoreAbiDts, scanRustExports } from '../core/gen-abi.ts'

const here = new URL('..', import.meta.url).pathname
let failures = 0, checked = 0
const eq = (what, got, want) => {
  checked++
  if (got !== want) { failures++; console.error(`FAIL ${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`) }
}

const { instance } = await WebAssembly.instantiate(await readFile(here + 'page/core.wasm'), {})
const core = instance.exports
if (typeof core.abi_layout_json_ptr !== 'function') { console.error('FAIL page/core.wasm has no abi_layout_json_ptr: npm run core'); process.exit(1) }
for (let m = 0; m < 16; m++) {
  const packed = core.abi_blast_rule(m)
  eq(`material ${m} gives`, blastGives(m), packed & 255)
  eq(`material ${m} crumbles`, blastCrumbles(m), packed >> 8)
}
eq('blast radius bound', BLAST_I32_MAX_RADIUS, core.abi_blast_rule(16))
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
  eq('page/core-abi.d.ts matches engine/core/src/** (run: node engine/core/gen-abi.ts)', actualDts === expectedDts, true)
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

  // Regression guard: critical browser exports must never accidentally move under `offline-tools` or `test-ffi`.
  const browserExports = rustExports.filter((e) => e.feature === 'browser')
  const browserSet = new Set(browserExports.map((e) => e.name))
  for (const required of [
    'make_sector', 'bodies_advance', 'bay_load', 'bay_street_face_count',
    'world_set_origin', 'world_origin_axis', 'world_source_kind', 'world_source_caps',
    'paged_open', 'paged_apply_bmd2', 'paged_install', 'paged_encode', 'paged_advance', 'paged_flush', 'paged_stamp_rubble',
    'bodies_sbv_sync', 'bodies_sbv_ptr', 'bodies_sbv_count', 'bodies_sbv_pos_f64_ptr', 'bodies_sbv_budget',
    'bodies_set_sbv_rubble_batched', 'bodies_breakaway_register', 'bodies_domino_crush_count',
    'bodies_region_register', 'bodies_region_detach', 'bodies_region_queue_detach',
    'bodies_rubble_stamp_drain', 'bodies_rubble_stamp_ptr', 'bodies_rubble_stamp_batch_id',
    'bodies_rubble_stamp_ack', 'bodies_rubble_stamp_serials', 'bodies_structural_brick_check',
    'world_landmark_load', 'world_landmark_drop', 'world_landmark_count',
    'world_tunnel_load', 'world_tunnel_count', 'world_rules_load',
    'fine_faces', 'fine_faces_smooth', 'fine_coarser',
    'living_spawn', 'living_drive', 'living_smash', 'living_rupture', 'living_smashed', 'living_footless', 'living_puncture_tire', 'living_puncture_tire_at', 'nav_find_path', 'acoustics_probe_room',
    'bodies_step_stats', 'bodies_sector_builds',
    'bodies_anomalies_enable', 'bodies_anomalies_count', 'bodies_anomalies_dropped', 'bodies_anomalies_ptr', 'bodies_anomalies_clear',
    'fittings', 'fittings_drawn', 'fittings_told', 'fittings_text', 'fittings_text_len',
    'bay_trees', 'bay_trees_told', 'bay_tree_well', 'tree_trunks_drawn',
  ]) {
    eq(`required browser export ${required} is unconditional (CoreBrowserExports)`, browserSet.has(required), true)
  }
  eq('sports_step is absent from core.wasm exports (sports feature removed)', !rustByName.has('sports_step') && !browserSet.has('sports_step'), true)

  // Verify `useFineCore` succeeds against a browser-only export view (catches fine_* gating regressions).
  const browserView = { memory: core.memory }
  for (const exp of browserExports) browserView[exp.name] = core[exp.name]
  useFineCore(browserView)
  eq('useFineCore accepts CoreBrowserExports subset', fineCoreStatus().mode, 'wasm')
  eq('useFineCore error on CoreBrowserExports subset', fineCoreStatus().error, null)

  // If a slim `--browser` (`--no-default-features`) wasm binary is provided via `--browser-wasm <path>`
  // or already built under `engine/core/target/browser/`, verify its exact export surface 1:1.
  const bArgIdx = process.argv.indexOf('--browser-wasm')
  const browserWasmCandidates = bArgIdx !== -1 && process.argv[bArgIdx + 1]
    ? [resolve(process.cwd(), process.argv[bArgIdx + 1])]
    : [
        here + 'core/target/browser/wasm32-unknown-unknown/fast-wasm/village_core.wasm',
        here + 'core/target/browser/wasm32-unknown-unknown/release/village_core.wasm',
      ]
  // (The one built last: a fast build of the day before is not what the tree makes now.)
  const browserWasmPath = browserWasmCandidates.filter((p) => existsSync(p)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (bArgIdx !== -1 && !browserWasmPath) {
    failures++
    console.error(`FAIL --browser-wasm file not found: ${browserWasmCandidates[0]}`)
  } else if (browserWasmPath) {
    const failuresBefore = failures
    const { instance: bInst } = await WebAssembly.instantiate(await readFile(browserWasmPath), {})
    const bCore = bInst.exports
    const bWasmFns = Object.entries(bCore).filter(([, v]) => typeof v === 'function').map(([k]) => k).sort()
    eq('slim browser wasm exported function count matches CoreBrowserExports', bWasmFns.length, browserExports.length)
    for (const name of bWasmFns) {
      const spec = rustByName.get(name)
      eq(`slim browser wasm export ${name} classified as browser`, spec?.feature, 'browser')
      if (spec) eq(`slim browser wasm export ${name} arity`, bCore[name].length, spec.params.length)
    }
    for (const exp of browserExports) {
      eq(`CoreBrowserExports.${exp.name} present in slim browser wasm`, typeof bCore[exp.name], 'function')
    }
    useFineCore(bCore)
    eq('useFineCore accepts compiled slim browser wasm', fineCoreStatus().mode, 'wasm')
    if (failures > failuresBefore) {
      console.error(`The slim browser wasm checked was ${browserWasmPath}`)
      // Nobody named this file: an earlier --browser build left it, and building page/core.wasm does not renew it.
      if (bArgIdx === -1) {
        if (statSync(browserWasmPath).mtimeMs < statSync(here + 'page/core.wasm').mtimeMs) {
          console.error('It is older than page/core.wasm, so it is likely left from before a rebase or an edit of core/.')
        }
        // --no-cache: a kept build is copied to --out and leaves target/ as it was. --out: the default is page/core.wasm.
        console.error('Delete it, or build it again from the repository root: node engine/core/build.ts --release --browser --no-cache --out engine/core/target/browser/core.wasm')
      }
    }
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
  // A shared world's server logs a record for good, or sends it on and forgets it. What goes on must not be logged: WHEELS
  // was, for every car driven (#2017). A new kind of record is put in one of the two here.
  const LOGGED = ['EDIT', 'BORN', 'GONE', 'DUST', 'BROKE', 'BURST', 'FIGURE', 'TOOK', 'POSE', 'EDIT_BOXES', 'SKIN_CLIP', 'DISPLAY_CUT', 'FELLED', 'PLOUGH', 'EDIT_SKIP']
  const passing = ['MOVES', 'FIRE', 'FLOW', 'STRUCK', 'LIVE', 'WHEELS', 'SCRAPE', 'DRAWN']
  eq('every kind of record is logged or passing', tags.map(([name]) => name).filter((n) => LOGGED.includes(n) === passing.includes(n)).join(), '')
  eq('PASSING is what the server does not log', tags.filter(([, n]) => PASSING.has(n)).map(([name]) => name).sort().join(), [...passing].sort().join())
  const page = { POSE: POSE_TAG, SKIN_CLIP: SKIN_CLIP_TAG, DISPLAY_CUT }
  for (const [, line] of told.matchAll(/^(?:export )?const ((?:EDIT|BORN) = .*)$/gm)) for (const m of line.matchAll(/(\w+) = (\d+)/g)) page[m[1]] = +m[2]
  for (const name of ['EDIT', 'EDIT_BOXES', 'DISPLAY_CUT', 'FELLED', 'PLOUGH', 'EDIT_SKIP', 'SKIN_CLIP']) eq(`the page reads ${name}`, page[name], Object.fromEntries(tags)[name])
  eq("the page's kinds of record are all different", new Set(Object.values(page)).size, Object.keys(page).length)

  // ── Binary stream layouts (`MOVES`/`BORN`/`LIVE`/`EDIT`/`FLOW`/`POSE` & peers, #1499) ──
  const skinClipHeaderMatch = /\bSKIN_CLIP_HEADER\s*=\s*(\d+)/.exec(told)
  const skinClipHeader = skinClipHeaderMatch ? Number(skinClipHeaderMatch[1]) : NaN
  eq('SKIN_CLIP_HEADER parsed from page/told.ts', Number.isInteger(skinClipHeader) && skinClipHeader > 0, true)
  const leastLine = /^const LEAST: Record<number, number> = \{([^}]+)\}/m.exec(told)?.[1] ?? ''
  const strideLine = /^const STRIDE: Record<number, number> = \{([^}]+)\}/m.exec(told)?.[1] ?? ''
  const resolveVal = (v) => {
    const s = v.trim()
    if (s === 'POSE_RECORD_WORDS') return POSE_RECORD_WORDS
    if (s === 'SKIN_CLIP_HEADER') return skinClipHeader
    return Number(s)
  }
  const pageLeast = Object.fromEntries([...leastLine.matchAll(/\[(\w+)\]:\s*([^,}]+)/g)].map((m) => [m[1], resolveVal(m[2])]))
  const pageStride = Object.fromEntries([...strideLine.matchAll(/\[(\w+)\]:\s*([^,}]+)/g)].map((m) => [m[1], resolveVal(m[2])]))
  for (const name of ['EDIT', 'EDIT_BOXES', 'DISPLAY_CUT', 'BORN', 'GONE', 'DUST', 'MOVES', 'BROKE', 'FIRE', 'FLOW', 'BURST', 'STRUCK', 'LIVE', 'FIGURE', 'POSE', 'SKIN_CLIP', 'FELLED', 'WHEELS', 'SCRAPE', 'DRAWN']) {
    const st = T(name)
    eq(`stream ${name} tag matches page/told.ts`, st.tag, page[name])
    eq(`stream ${name} least words matches page/told.ts LEAST`, st.least, pageLeast[name])
    eq(`stream ${name} stride words matches page/told.ts STRIDE`, st.stride, pageStride[name] ?? 0)
  }
  // The generated union of tags names every record the page reads, and no other.
  const union = /export type ToldStreamTag =((?:\n\s*\|[^\n]*)+)/.exec(await readFile(here + 'page/core-abi.d.ts', 'utf8'))?.[1] ?? ''
  const named = Object.fromEntries([...union.matchAll(/\|\s*(\d+)\s*\/\/\s*(\w+)/g)].map((m) => [m[2], Number(m[1])]))
  const read_ = Object.keys(pageLeast)
  eq('ToldStreamTag names every record told.ts reads', read_.filter((n) => named[n] !== page[n]).join(), '')
  eq('ToldStreamTag names no record told.ts does not read', Object.keys(named).filter((n) => !read_.includes(n)).join(), '')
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

  // ── End-to-end Rust encoder -> TypeScript `told.ts` decoder sentinel stream verification (#1499) ──
  // Calls real Rust encoders (`Bodies::abi_stream_probe`) and decodes through `page/told.ts` `read()`,
  // so any word-offset or record-length drift on either side fails immediately.
  eq('core.wasm exports abi_stream_probe_ptr/len', typeof core.abi_stream_probe_ptr === 'function' && typeof core.abi_stream_probe_len === 'function', true)
  const probeLen = core.abi_stream_probe_len()
  const probePtr = core.abi_stream_probe_ptr()
  const probeWords = new Uint32Array(core.memory.buffer, probePtr, probeLen).slice()
  const decoded = readTold(probeWords)

  // 1-3. EDIT, EDIT_BOXES, DISPLAY_CUT
  eq('probe edits count (EDIT + EDIT_BOXES + DISPLAY_CUT)', decoded.edits.length, 3)
  eq('probe EDIT box', JSON.stringify(decoded.edits[0]?.box), JSON.stringify([-12, 34, -56, -7, 35, -55]))
  eq('probe EDIT runs', JSON.stringify([...(decoded.edits[0]?.runs ?? [])]), JSON.stringify([-12, -7, 34, -56, 0x0123]))
  eq('probe EDIT boxes flag', decoded.edits[0]?.boxes, undefined)
  eq('probe EDIT_BOXES box', JSON.stringify(decoded.edits[1]?.box), JSON.stringify([10, 20, 30, 14, 25, 36]))
  eq('probe EDIT_BOXES runs', JSON.stringify([...(decoded.edits[1]?.runs ?? [])]), JSON.stringify([10, 14, 20, 25, 30, 36, 0x0456]))
  eq('probe EDIT_BOXES boxes flag', decoded.edits[1]?.boxes, true)
  eq('probe EDIT_BOXES displayCut flag', decoded.edits[1]?.displayCut, undefined)
  eq('probe DISPLAY_CUT box', JSON.stringify(decoded.edits[2]?.box), JSON.stringify([2, 4, 6, 5, 9, 12]))
  eq('probe DISPLAY_CUT runs', JSON.stringify([...(decoded.edits[2]?.runs ?? [])]), JSON.stringify([2, 5, 4, 9, 6, 12, 0]))
  eq('probe DISPLAY_CUT boxes flag', decoded.edits[2]?.boxes, true)
  eq('probe DISPLAY_CUT displayCut flag', decoded.edits[2]?.displayCut, true)

  // 4. FIGURE
  eq('probe figures count', decoded.figures.length, 1)
  eq('probe FIGURE id', decoded.figures[0]?.id, 1)
  eq('probe FIGURE size', JSON.stringify(decoded.figures[0]?.size), JSON.stringify([2, 3, 4]))
  eq('probe FIGURE com', JSON.stringify(decoded.figures[0]?.com.map((v) => Math.round(v * 1000) / 1000)), JSON.stringify([1, 1.5, 2]))

  // 5. BORN (carved vehicle with 5 solid cells in 2x2x3)
  eq('probe born count', decoded.born.length, 1)
  eq('probe BORN id', decoded.born[0]?.id, 2)
  eq('probe BORN cells', decoded.born[0]?.cells, 5)
  eq('probe BORN carved bit', decoded.born[0]?.carved, true)
  eq('probe BORN size', JSON.stringify(decoded.born[0]?.size), JSON.stringify([2, 2, 3]))
  eq('probe BORN low', JSON.stringify(decoded.born[0]?.low), JSON.stringify([12, 22, 32]))
  eq('probe BORN faces non-empty even word pairs', (decoded.born[0]?.faces.length ?? 0) > 0 && (decoded.born[0]?.faces.length ?? 1) % 2 === 0, true)

  // 6. SKIN_CLIP (header + packed occupancy mask)
  eq('probe skinClips count', decoded.skinClips.length, 1)
  eq('probe SKIN_CLIP childId', decoded.skinClips[0]?.childId, 2)
  eq('probe SKIN_CLIP parentId', decoded.skinClips[0]?.parentId, 77)
  eq('probe SKIN_CLIP off', JSON.stringify(decoded.skinClips[0]?.off), JSON.stringify([2, 2, 2]))
  eq('probe SKIN_CLIP size', JSON.stringify(decoded.skinClips[0]?.size), JSON.stringify([2, 2, 3]))
  eq('probe SKIN_CLIP cutKind', decoded.skinClips[0]?.cutKind, 1)
  eq('probe SKIN_CLIP params', JSON.stringify(decoded.skinClips[0]?.params), JSON.stringify([1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.5, 8.5]))
  // Bit indices x + 2*(z + 3*y) for (0,0,0)=0, (1,0,0)=1, (0,1,0)=6, (1,1,1)=9, (0,0,2)=4 => (1<<0)|(1<<1)|(1<<4)|(1<<6)|(1<<9) = 595
  eq('probe SKIN_CLIP mask words', JSON.stringify([...(decoded.skinClips[0]?.mask ?? [])]), JSON.stringify([595]))

  // 7. STRUCK
  eq('probe struck count', decoded.struck.length, 1)
  eq('probe STRUCK a/b', `${decoded.struck[0]?.a}/${decoded.struck[0]?.b}`, '2/1')
  eq('probe STRUCK at', JSON.stringify(decoded.struck[0]?.at), JSON.stringify([40.5, 50.25, -60.75]))
  eq('probe STRUCK speed/push', `${decoded.struck[0]?.speed}/${decoded.struck[0]?.push}`, '42.5/123.25')
  eq('probe STRUCK kinds/flags', `${decoded.struck[0]?.kindA}/${decoded.struck[0]?.kindB}/${decoded.struck[0]?.flags}`, `${0x11}/${0x22}/13`)
  {
    // Someone else's server may still send the ten words of before (#2017): what follows them in the answer is read too.
    const f = new Float32Array([40.5, 50.25, -60.75, 42.5, 123.25]), old = new Uint32Array([10, 10, 2, 1, ...new Uint32Array(f.buffer), 0x11, 0x22, 13, 6, 1, 77])
    const { struck, broke } = readTold(old)
    eq('a ten-word STRUCK', JSON.stringify([struck.length, struck[0]?.flags, struck[0]?.took, struck[0]?.way, broke]), JSON.stringify([1, 13, [42.5, 42.5], [0, 0, 0], [77]]))
    eq('an eleven-word STRUCK', readTold(new Uint32Array([10, 11, ...new Uint32Array(11)])).struck.length, 0)
  }
  eq('probe STRUCK took/way', JSON.stringify([decoded.struck[0]?.took, decoded.struck[0]?.way]), JSON.stringify([[31.5, 7.25], [-0.5, 0.25, 0.75]]))

  // 8. MOVES (both figure id=1 and car id=2)
  eq('probe moves count', decoded.moves.length, 2)
  eq('probe MOVES[0] id', decoded.moves[0]?.id, 1)
  eq('probe MOVES[0] pos', JSON.stringify(decoded.moves[0]?.pos), JSON.stringify([101.25, 201.5, 302.75]))
  eq('probe MOVES[0] rot', JSON.stringify(decoded.moves[0]?.rot), JSON.stringify([0, 0, 0, 1]))
  eq('probe MOVES[1] id', decoded.moves[1]?.id, 2)
  eq('probe MOVES[1] pos', JSON.stringify(decoded.moves[1]?.pos), JSON.stringify([14.5, 23.25, 35.75]))

  // 9. LIVE (walker id=1 + rolling vehicle id=2)
  eq('probe live count', decoded.live.length, 2)
  const liveWalker = decoded.live[0]
  eq('probe LIVE walker id/speed/feet/touches', `${liveWalker?.id}/${liveWalker?.speed}/${liveWalker?.feet}/${liveWalker?.touches}`, '1/5/2/3')
  eq('probe LIVE walker go/turn/rise/aloft', `${liveWalker?.go}/${liveWalker?.turn}/${liveWalker?.rise}/${liveWalker?.aloft}`, '0.75/-0.25/0.5/true')
  eq('probe LIVE walker horizontalSpeed', liveWalker?.horizontalSpeed, undefined)
  eq('probe LIVE walker frame', JSON.stringify(liveWalker?.frame?.map((v) => Math.round(v * 1000) / 1000)), JSON.stringify([0, 0.6, 0, 0.8]))
  const liveCar = decoded.live[1]
  eq('probe LIVE car id/speed/feet/touches', `${liveCar?.id}/${liveCar?.speed}/${liveCar?.feet}/${liveCar?.touches}`, '2/12/4/7')
  eq('probe LIVE car horizontalSpeed/roadPulse', `${liveCar?.horizontalSpeed}/${liveCar?.roadPulse}`, '20/1')
  eq('probe LIVE car go/turn/rise', `${liveCar?.go}/${liveCar?.turn}/${liveCar?.rise}`, '0.5/-0.5/0.25')
  eq('probe LIVE car flags (boosting/launching/needsRepair/wrecked)', `${liveCar?.boosting}/${liveCar?.launching}/${liveCar?.needsRepair}/${liveCar?.wrecked}`, 'true/true/true/true')
  eq('probe LIVE car boost/burnout/detachedWheels/wear', `${Math.round((liveCar?.boost ?? 0) * 255)}/${Math.round((liveCar?.burnout ?? 0) * 255)}/${liveCar?.detachedWheels}/${Math.round((liveCar?.wear ?? 0) * 15)}`, '153/102/5/9')
  eq('probe LIVE car frame (steer_rad)', JSON.stringify(liveCar?.frame), JSON.stringify([0.375, 0, 0, 1]))

  // WHEELS (the rolling vehicle id=2, its first wheel; the walker tells none), through the page's own reader
  eq('probe wheels count', decoded.wheels.length, 1)
  eq('probe WHEELS id', decoded.wheels[0]?.id, 2)
  eq('WHEELS stride vs WHEELS_WORDS', T('WHEELS').stride, WHEELS_WORDS)
  const tyres = createWheels()
  if (decoded.wheels[0]) readWheels(decoded.wheels[0].words, tyres)
  const near = (name, got, want) => eq(`probe WHEELS ${name}`, Math.abs(got - want) < 0.02, true)
  eq('probe WHEELS feet/on/down/abs/gone/surface', `${tyres.feet}/${tyres.on}/${tyres.down[0]}/${tyres.abs[0]}/${tyres.gone[0]}/${tyres.surface[0]}`, `1/${liveCar?.feet}/1/1/1/0`)
  near('slip ratio', tyres.ratio[0], -1)
  near('slip angle', tyres.angle[0], 0.5)
  near('slip over the best', tyres.over[0], 4)
  near('slide', tyres.slide[0], 120)
  near('rim speed', tyres.rim[0], -100)
  near('load', tyres.load[0], 2)
  near('landing', tyres.land[0], 33)
  near('spring', tyres.press[0], 0.6)
  near('traction control', tyres.cut[0], 0.6)
  eq('probe WHEELS of wheels it has not got', `${tyres.down[1]}/${tyres.load[1]}/${tyres.slide[1]}`, '0/0/0')

  // SCRAPE (the same car's body along a wall)
  eq('probe SCRAPE', JSON.stringify(decoded.scrapes), JSON.stringify([{ id: 2, at: [12.5, 34.25, -56.75], slid: 150, drag: 45, kind: 0x33 }]))

  // 10. POSE (active ragdoll via `pack_pose_words` -> `unpackPoseWords`)
  eq('probe poses count', decoded.poses.length, 1)
  eq('probe POSE id', decoded.poses[0]?.id, 1)
  eq('probe POSE bone count', decoded.poses[0]?.bones.length, 13)
  eq('probe POSE missingLimbs', decoded.poses[0]?.missingLimbs, (1 << 4) | (1 << 11))
  eq('probe POSE mode', decoded.poses[0]?.mode, RAGDOLL_MODE.HitReaction)
  eq('probe POSE pelvisPos finite near spawn x/z', Math.abs((decoded.poses[0]?.pelvisPos[0] ?? 0) - 12.5) < 1 && Math.abs((decoded.poses[0]?.pelvisPos[2] ?? 0) - -56.5) < 1, true)

  // 11. FLOW (real `Water::tell` decoded using `water.ts` header offsets)
  eq('probe FLOW present', decoded.water !== null, true)
  if (decoded.water) {
    const wi32 = new Int32Array(decoded.water.buffer, decoded.water.byteOffset, decoded.water.length)
    const wCol = decoded.water[2], wN = decoded.water[3], wBase = wi32[4]
    const bx = decoded.water[5], bz = decoded.water[6], bw = decoded.water[7], bh = decoded.water[8]
    eq('probe FLOW header col/N/boxW/boxH', `${wCol}/${wN}/${bw}/${bh}`, '2/384/1/1')
    eq('probe FLOW payload length === 9 + bw * bh', decoded.water.length, 9 + bw * bh)
    eq('probe FLOW cell word non-zero', decoded.water[9] > 0, true)
    eq('probe FLOW world X covers pour X=80', wi32[0] + bx * wCol <= 80 && 80 < wi32[0] + (bx + bw) * wCol, true)
    eq('probe FLOW world Z covers pour Z=-40', wi32[1] + bz * wCol <= -40 && -40 < wi32[1] + (bz + bh) * wCol, true)
    eq('probe FLOW decoded surface height finite above base', Number.isFinite(wBase + (decoded.water[9] & 0x3ffff) / 8), true)
  }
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

// ── The crash field's rig (#584 stage 2): the core's counts against crash-field.ts ──
const rig = S('CrashRig')
eq('CrashRig floats vs CRASH_RIG_OUT_FLOATS', rig.floats, CRASH_RIG_OUT_FLOATS)
eq('CrashRig input floats vs CRASH_RIG_IN_FLOATS', rig.in_floats, CRASH_RIG_IN_FLOATS)
eq('CrashRig groups vs CRASH_RIG_GROUPS', rig.groups, CRASH_RIG_GROUPS)
eq('CrashRig group input floats vs CRASH_RIG_GROUP_IN', rig.group_in, CRASH_RIG_GROUP_IN)
// The rig keeps the hood at vec4 16..17, the seams at 18, the fender feather at 19 and the half extents from 20.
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

// Paged worker packets, the actual GPU records, and the two bulk staging lists.
for (const [type, fields] of [
  ['Bmd2Header', ['magic', 'version', 'world_rev', 'acked_intent_id', 'sectors']],
  ['BrickRecord', ['occ_lo', 'occ_hi', 'attr_ref', 'meta', 'mip_attr', 'side_faces']],
  ['Key', ['x', 'y', 'z', 'level']],
  ['Publication', ['key', null, null, null, 'root', 'high', 'words']],
  ['Upload', ['dst', 'src', 'words']],
  ['DynamicSbvDesc', [
    'body_id', 'region_handle', 'pool_root', 'flags_lod',
    'pos_x', 'pos_y', 'pos_z', 'voxel_scale',
    'quat_x', 'quat_y', 'quat_z', 'quat_w',
    'local_origin_x', 'local_origin_y', 'local_origin_z', 'extents_packed',
  ]],
  ['FittingWire', [
    'id', 'meta', 'x32', 'y32', 'z32', 'yaw_mirror',
    'width_height', 'out_mass', 'kinds01', 'kind2_pad',
    'text_offset', 'text_len', 'anchor01', 'anchor23', 'seed', 'reserved',
  ]],
  ['TreeWire', [
    'tree_id', 'meta', 'x32', 'y32', 'z32',
    'rx32', 'ry32', 'rz32', 'yaw', 'seed', 'kinds', 'veil_y',
  ]],
]) {
  const layout = S(type)
  eq(type + ' bytes', layout.size, fields.length * 4)
  fields.forEach((name, i) => { if (name) eq(type + '.' + name, layout.offsets[name], i * 4) })
}

eq('fittings empty query returns 0', core.fittings(552000, 665000, 64), 0)
eq('fittings_text_len empty query returns 0', core.fittings_text_len(), 0)
eq('fittings negative size returns 0', core.fittings(0, 0, -100), 0)
core.fittings_drawn(1)
core.fittings_drawn(0)
eq('fittings_drawn toggle leaves empty query intact', core.fittings(552000, 665000, 64), 0)
core.tree_trunks_drawn(1)
core.tree_trunks_drawn(0)
eq('bay_trees empty query returns 0', core.bay_trees(552000, 665000, 64), 0)
eq('an unloaded curb has no tree well yet', core.bay_tree_well(552000, 665000, 0, 64), 0n)
eq('bay_trees zero size returns 0', core.bay_trees(552000, 665000, 0), 0)
eq('bay_trees negative size returns 0', core.bay_trees(0, 0, -100), 0)

const shop = S('StreetFace')
eq('StreetFace stride', shop.floats, RUN_FLOATS)
for (const [field, lane] of Object.entries(RUN)) eq('StreetFace.' + field, shop.offsets[field], lane * 4)

const upperWin = S('UpperWindowInfo')
eq('UpperWindowInfo size', upperWin.size, UPPER_WINDOW_WORDS * 4)
eq('UpperWindowInfo stride', upperWin.floats, UPPER_WINDOW_WORDS)
for (const [field, lane] of Object.entries(UPPER_WINDOW_LANES)) eq('UpperWindowInfo.' + field, upperWin.offsets[field], lane * 4)
// ── The step's stage counts: `StepStats` against the names the mover reads them by (#1924) ──
{
  const camel = (name) => name.replace(/_(\w)/g, (_, c) => c.toUpperCase())
  const layout = S('StepStats')
  eq('StepStats bytes', layout.size, STEP_STATS_FIELDS.length * 4)
  eq('StepStats fields', Object.keys(layout.offsets).map(camel).join(), STEP_STATS_FIELDS.join())
  Object.entries(layout.offsets).forEach(([name, at]) => eq('StepStats.' + name, at, STEP_STATS_FIELDS.indexOf(camel(name)) * 4))
}
// ── The ring of causes: `AnomalyRecord` and its numbers against the names the page reads them by (#2883) ──
{
  const camel = (name) => name.replace(/_(\w)/g, (_, c) => c.toUpperCase())
  const layout = S('AnomalyRecord')
  eq('AnomalyRecord bytes', layout.size, ANOMALY_RECORD_WORDS * 4)
  eq('AnomalyRecord fields', Object.keys(layout.offsets).map(camel).join(), ANOMALY_RECORD_FIELDS.join())
  Object.entries(layout.offsets).forEach(([name, at]) => eq('AnomalyRecord.' + name, at, ANOMALY_RECORD_FIELDS.indexOf(camel(name)) * 4))
  const lanes = new WebAssembly.Memory({ initial: 1 })
  new Uint32Array(lanes.buffer, 8, 12).set([...Array(12).keys()])
  eq('readAnomalies lanes', JSON.stringify(readAnomalies(lanes, 8, 2)), JSON.stringify([0, 6].map(at => Object.fromEntries(ANOMALY_RECORD_FIELDS.map((name, k) => [name, at + k])))))
  const rust = await readFile(here + 'core/src/bodies/anomalies.rs', 'utf8')
  const constants = (prefix) => [...rust.matchAll(new RegExp(`^pub const ${prefix}_(\\w+): u32 = (\\d+);`, 'gm'))].map(m => `${m[1]}=${m[2]}`).join()
  const named = (table) => Object.entries(table).map(([name, n]) => `${name}=${n}`).join()
  eq('EVENT_* constants', constants('EVENT'), named(ANOMALY_EVENTS))
  eq('CAUSE_* constants', constants('CAUSE'), named(ANOMALY_CAUSES))

  // And through the real exports: off it tells nothing, on it tells a blast, and it empties.
  const read = () => readAnomalies(core.memory, core.bodies_anomalies_ptr(), core.bodies_anomalies_count())
  const blast = () => core.bodies_blast(700, 2400, 4070, 12, -1, 0)
  blast()
  eq('the ring is off until asked for', core.bodies_anomalies_count(), 0)
  eq('an empty ring has no address', core.bodies_anomalies_ptr(), 0)
  core.world_forget()
  core.bodies_anomalies_enable(1)
  blast()
  const told = read()
  eq('a blast on an idle queue tells that it reopened', told.some(r => r.eventKind === ANOMALY_EVENTS.SUPPORT_REOPENED && r.causeTag === ANOMALY_CAUSES.BLAST && r.boxCells > 0), true)
  eq('nothing was dropped', core.bodies_anomalies_dropped(), 0)
  core.bodies_anomalies_clear()
  eq('cleared', read().length, 0)
  core.bodies_anomalies_enable(0)
  core.world_forget()
}

if (failures) { console.error(`ffi-abi: ${failures} of ${checked} checks failed`); process.exit(1) }
console.log(`ffi-abi: ${checked} of ${checked} layout/ABI checks match (${Object.keys(table).length} structs, ${Object.keys(streams).length} streams in the wasm table)`)
