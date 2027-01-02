// Every check with one command (#144): the core's tests, the types, and each check of the real
// page in the installed Chrome, the phone-shaped flight among them. The page checks share one
// server and one browser and run two at a time, so the times they print are not for quoting:
// `node test/bench.mjs` measures. `--changed` runs only the checks that cover what the branch changed against
// origin/main, uncommitted files too (test/changed.mjs says which and why; `--list` only says): for iterating. Run
// everything once on the head you report.
//
//   node test/all.mjs [--only falls,blast] [--changed [--base <ref>]] [--list [--verbose]] [--no-draw] [--ci] [--jobs 2] [--timeout 600]
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspectCore } from '../perf/dist-guard.mjs'
import { arg, CHROME, chromeLaunchEnv, coreRerunPassed, coreTimingFailures, has, hasEveryTurn, here, killProcessTree, launchChromeServer, parseOnly, performanceCpuList, serve, turn } from './kit.mjs'
import { OUTSIDE_RUNNERS, pick, suiteSteps } from './changed.mjs'

const CORE_INPUTS = [
  'core/src',
  'core/Cargo.toml',
  'core/Cargo.lock',
  'core/.cargo/config.toml',
  'core/brotli/src',
  'core/brotli/Cargo.toml',
  'core/brotli/Cargo.lock',
  'core/engine-sound/src',
  'core/engine-sound/Cargo.toml',
  'core/engine-sound/Cargo.lock',
  'core/build.ts',
  'page/core-meta.ts',
]

function anyNewer(path, cutoffMs) {
  if (!existsSync(path)) return false
  const st = statSync(path)
  if (st.mtimeMs > cutoffMs) return true
  if (!st.isDirectory()) return false
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name === 'target') continue
    if (anyNewer(join(path, entry.name), cutoffMs)) return true
  }
  return false
}

/**
 * True only when `page/core.wasm` (alongside brotli and engine-sound) is an up-to-date full release build
 * (exporting `abi_layout_json_ptr`, not a slim `--browser` core), so `all.mjs` does not silently downgrade
 * a fresh `--release` core to `fast-wasm` (and wipe `core.symbols.json`).
 */
export function canReuseReleaseCore(engineDir) {
  const coreWasm = join(engineDir, 'page', 'core.wasm')
  const brotliWasm = join(engineDir, 'page', 'brotli.wasm')
  const soundWasm = join(engineDir, 'page', 'engine-sound.wasm')
  if (!existsSync(coreWasm) || !existsSync(brotliWasm) || !existsSync(soundWasm)) return false
  if (!inspectCore(coreWasm).release) return false
  try {
    const mod = new WebAssembly.Module(readFileSync(coreWasm))
    if (!WebAssembly.Module.exports(mod).some((e) => e.name === 'abi_layout_json_ptr')) return false
  } catch {
    return false
  }
  const cutoff = Math.min(statSync(coreWasm).mtimeMs, statSync(brotliWasm).mtimeMs, statSync(soundWasm).mtimeMs)
  for (const rel of CORE_INPUTS) {
    if (anyNewer(join(engineDir, rel), cutoff)) return false
  }
  return true
}

/** [name, command, arguments, whether it draws, cwd?, opts?]. */
const ALL_CHECKS = [
  ['core', 'cargo', ['test', '--release', '--quiet'], false, `${here}core`, { noCore: true, ciSkip: 'covered by CI engine-core job' }],
  ['types', 'node', ['../scripts/typescript/check.ts'], false, here, { noCore: true, ciSkip: 'covered by CI engine-types job' }],
  ['runners', 'node', ['--test', 'test/runners.test.mjs'], false, here, { noCore: true }],
  // Perf Lab (#2862, #2883): CPU only. --unit leaves out the live SF, GPU timestamp and Vulkan device proofs.
  // Keep the static pass compiler-free and strictly gated against the committed warning count baseline.
  ['perf-shader-lint', 'node', ['perf/shader-lint.ts', '--all', '--baseline', 'perf/shader-lint-baseline.json', '--strict'], false, here, { noCore: true }],
  ['perf-shader-audit', 'node', ['perf/shader-audit.ts', '--pass', 'all', '--strict'], false, here, { noCore: true }],
  // Native sim-lab builds itself. The core check already runs the Rust unit tests.
  ['perf-sim-gate', 'node', ['perf/sim-gate.ts', '--skip-rust'], false, here, { noCore: true }],
  ['perf-ab', 'node', ['perf/ab.test.mjs'], false, here, { noCore: true }],
  ['perf-autopsy', 'node', ['perf/autopsy.test.mjs'], false, here, { noCore: true }],
  ['perf-tape', 'node', ['perf/tape.test.mjs'], false],
  ['perf-mcp', 'node', ['perf/mcp-perf.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-frame-unit', 'node', ['perf/frame-lab.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-mem-unit', 'node', ['perf/mem-ledger.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-liveness-unit', 'node', ['perf/spirv-liveness.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-isa-unit', 'node', ['perf/shader-isa.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-ceilings-unit', 'node', ['perf/ceilings.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-damage-unit', 'node', ['perf/damage-latency.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-audio-unit', 'node', ['perf/audio-track.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-readiness-unit', 'node', ['perf/readiness.test.mjs', '--unit'], false, here, { noCore: true }],
  ['perf-sim-lab-unit', 'node', ['perf/sim-lab.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-sim-gate-unit', 'node', ['perf/sim-gate.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-timeline-unit', 'node', ['perf/timeline.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-gpu-counters-unit', 'node', ['perf/gpu-counters.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-look-dev-unit', 'node', ['perf/look-dev.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-shader-audit-unit', 'node', ['perf/shader-audit.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-mobile-telemetry-unit', 'node', ['perf/mobile-telemetry.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-shader-lint-unit', 'node', ['perf/shader-lint.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-roofline-unit', 'node', ['perf/roofline.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-shader-qa-unit', 'node', ['perf/shader-qa.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-shader-hotswap-unit', 'node', ['perf/shader-hotswap.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-sass-analyze-unit', 'node', ['perf/sass-analyze.test.ts', '--unit'], false, here, { noCore: true }],
  ['perf-frame-debug-unit', 'node', ['perf/frame-debug.test.ts', '--unit'], false, here, { noCore: true }],
  ['phase6-restir-march', 'node', ['--test', '../games/voxels-world/test/unit/1875-phase6-restir-march.test.mjs'], false, here, { noCore: true }],
  ['far-jitter-handoff', 'node', ['--test', '../games/voxels-world/test/unit/far-jitter-handoff.test.mjs'], false, here, { noCore: true }],
  ['play-gate-crash', 'node', ['--test', '../games/voxels-world/test/unit/play-gate-crash.mjs'], false, here, { noCore: true }],
  ['brand-ui', 'node', ['../games/voxels-world/test/brand-ui.mjs'], false, here, { noCore: true }],
  ['sketchfab-fetch', 'node', ['--test', 'test/sketchfab-fetch.mjs'], false, here, { noCore: true }],
  ['main-structure', 'node', ['--test', '../games/voxels-world/test/main-structure.mjs'], false, here, { noCore: true }],
  ['film-lens', 'node', ['--test', '../games/voxels-world/test/film-lens.mjs'], false, here, { noCore: true }],
  ['fittings-mesh', 'node', ['--test', 'test/fittings-mesh.mjs'], false, here, { noCore: true }],
  ['fittings', 'node', ['--test', 'test/fittings.mjs'], false, here, { noCore: true }],
  ['fittings-look-unit', 'node', ['test/fittings-look.mjs', '--cpu'], false, here, { noCore: true }],
  ['fittings-look', 'node', ['test/fittings-look.mjs'], true, here, { noCore: true, ciSkip: 'requires the built SF release and WebGPU', byName: 'it compares architectural fittings on Clay St and needs the built SF release' }],
  ['lazy-passes', 'node', ['--test', '../games/voxels-world/test/lazy-passes.mjs'], false, here, { noCore: true }],
  ['hw-ui-owner', 'node', ['--test', '../games/voxels-world/test/hw-ui-owner.mjs'], false, here, { noCore: true }],
  ['highway-grades-options', 'node', ['--test', 'test/highway-grades-options.mjs'], false, here, { noCore: true }],
  ['street-mounds-options', 'node', ['--test', 'test/street-mounds-options.mjs'], false, here, { noCore: true }],
  ['street-tree-atlas', 'node', ['--test', 'test/street-tree-atlas.mjs'], false, here, { noCore: true }],
  ['street-tree-mesh', 'node', ['--test', 'test/street-tree-mesh.mjs'], false, here, { noCore: true }],
  ['street-trees', 'node', ['--test', 'test/street-trees.mjs'], false, here, { noCore: true }],
  ['street-tree-view', 'node', ['--test', 'test/street-tree-view.mjs'], false, here, { noCore: true }],
  ['street-tree-look-unit', 'node', ['test/street-tree-look.mjs', '--cpu'], false, here, { noCore: true }],
  ['street-tree-look', 'node', ['test/street-tree-look.mjs'], true, here, { noCore: true, ciSkip: 'requires the built SF release and WebGPU', byName: 'it compares faceted street-tree crowns on Clay St and needs the built SF release' }],
  ['tree-veil', 'node', ['--test', 'test/tree-veil.mjs'], false, here, { noCore: true }],
  ['dappled-leaf-shadow', 'node', ['--test', 'test/dappled-leaf-shadow.mjs'], false, here, { noCore: true }],
  ['acoustics', 'node', ['test/acoustics.mjs'], false],
  ['wasm-pillars-ffi', 'node', ['test/wasm-pillars-ffi.mjs'], false],
  ['ffi-abi', 'node', ['test/ffi-abi.mjs'], false],
  ['core-decoupling', 'node', ['test/core-decoupling.mjs'], false],
  ['place-rules-arc1', 'node', ['test/place-rules-arc1.mjs'], false],
  ['sf-live-rules', 'node', ['../games/voxels-world/test/sf-live-rules.mjs'], false],
  ['style-flag', 'node', ['test/style-flag.mjs'], false],
  ['buffer-qa', 'node', ['--test', 'test/buffer-qa.mjs'], false, here, { noCore: true }],
  ['fov', 'node', ['test/fov.mjs'], false, here, { noCore: true }],
  ['race-tuner', 'node', ['test/race-tuner.mjs'], false, here, { noCore: true }],
  ['racing-core', 'node', ['test/racing-core.mjs'], false, here, { noCore: true }],
  ['lane-grid', 'node', ['../kits/test/lane-grid.mjs'], false, here, { noCore: true }],
  ['solo-hurts', 'node', ['../kits/test/solo-hurts.mjs'], false],
  ['powered-strike', 'node', ['--test', '../kits/test/motion/powered-strike.test.ts', '../kits/test/motion/sustained-run.test.ts', '../games/voxels-world/test/powered-strike.test.ts', '../games/voxels-world/test/powered-line.test.ts', '../games/voxels-world/test/powered-cue.test.ts', '../games/voxels-world/test/impact-sound-switch.test.ts'], false],
  ['impact-dust', 'node', ['--test', '../games/voxels-world/test/impact-dust.test.ts'], false, here, { noCore: true }],
  ['under-shade', 'node', ['test/under-shade.mjs'], false, here, { noCore: true }],
  ['character-materials', 'node', ['--test', '../kits/test/character-materials.mjs'], false, here, { noCore: true }],
  ['contact-shadow-sun', 'node', ['test/contact-shadow-sun.mjs'], false, here, { noCore: true }],
  ['audit-course', 'node', ['test/audit-course.mjs'], false, here, { noCore: true }],
  ['intro-route', 'node', ['../games/voxels-world/test/intro-route.mjs'], false, here],
  ['free-roam', 'node', ['../games/voxels-world/test/free-roam.mjs'], false, here, { noCore: true }],
  ['fleet-car', 'node', ['../games/voxels-world/test/fleet-car.mjs'], false, here, { noCore: true }],
  ['north-beach', 'node', ['../games/voxels-world/test/north-beach.mjs'], false, here],
  ['act-zero', 'node', ['../games/voxels-world/test/act-zero.mjs'], false, here, { noCore: true }],
  ['mack', 'node', ['../games/voxels-world/test/mack.mjs'], false, here, { noCore: true }],
  ['bay-bridge-intro-stalls', 'node', ['../games/voxels-world/test/bay-bridge-intro-stalls.mjs'], false, here],
  ['cpu-steer-budget', 'node', ['../games/voxels-world/test/cpu-steer-budget.mjs'], false, here],
  ['intro-chase', 'node', ['../games/voxels-world/test/intro-chase.mjs'], false, here, { noCore: true }],
  ['intro-pacing', 'node', ['../games/voxels-world/test/intro-pacing.mjs'], false, here, { noCore: true }],
  ['intro-set-pieces', 'node', ['../games/voxels-world/test/intro-set-pieces.mjs'], false, here, { ciSkip: 'requires the built SF tiles' }],
  ['intro-hud-rules', 'node', ['../games/voxels-world/test/intro-hud-rules.mjs'], false, here, { noCore: true }],
  ['intro-director', 'node', ['../games/voxels-world/test/intro-director.mjs'], false, here, { noCore: true }],
  ['intro-sound', 'node', ['../games/voxels-world/test/intro-sound.mjs'], false, here, { noCore: true }],
  ['feature-registry', 'node', ['test/feature-registry.mjs'], false, here, { noCore: true }],
  ['res-governor', 'node', ['../games/voxels-world/test/res-governor.mjs'], false, here, { noCore: true }],
  ['governor-upscaler-gpu', 'node', ['test/governor-upscaler-gpu.mjs'], true],
  ['tsr-motion', 'node', ['test/tsr-motion.mjs'], true, here, { noCore: true }],
  ['auto-detect', 'node', ['test/auto-detect.mjs'], false, here, { noCore: true }],
  ['target-fit', 'node', ['test/target-fit.mjs'], false, here, { noCore: true }],
  ['gpu-probe', 'node', ['test/gpu-probe.mjs'], true, here, { noCore: true }],
  ['tex-compress', 'node', ['test/tex-compress.mjs'], true, here, { noCore: true }],
  ['mem-stream-p1', 'node', ['test/mem-stream-p1.mjs'], false, here, { noCore: true }],
  ['stream-r2', 'node', ['test/stream-r2.mjs'], false, here, { noCore: true }],
  ['world-ownership', 'node', ['test/world-ownership.mjs'], false, here, { noCore: true }],
  ['stream-r2-gpu', 'node', ['test/stream-r2-gpu.mjs'], true],
  ['stream-r3', 'node', ['test/stream-r3.mjs'], false, here, { noCore: true }],
  ['stream-r3-gpu', 'node', ['test/stream-r3-gpu.mjs'], true, here, { ciSkip: 'requires staged SF tiles and WebGPU' }],
  ['stream-r3-cache', 'node', ['test/stream-r3-cache.mjs'], true, here, { ciSkip: 'requires staged SF tiles' }],
  ['stream-r5', 'node', ['test/stream-r5.mjs'], false, here, { noCore: true }],
  ['graphics-setup', 'node', ['../games/voxels-world/test/graphics-setup.mjs'], false, here, { noCore: true }],
  ['quality-tier-matrix', 'node', ['../games/voxels-world/test/quality-tier-matrix.mjs'], false, here, { noCore: true }],
  ['gi-cascade-stride', 'node', ['--test', 'test/gi-cascade-stride.mjs'], false, here, { noCore: true }],
  ['light-budget', 'node', ['../games/voxels-world/test/light-budget.mjs'], false, here, { noCore: true }],
  ['frame-pace', 'node', ['test/frame-pace.mjs'], false, here, { noCore: true }],
  ['pipeline-chokepoint', 'node', ['test/pipeline-chokepoint.mjs'], false, here, { noCore: true }],
  ['pipeline-registry', 'node', ['--test', 'test/pipeline-registry.mjs'], false, here, { noCore: true }],
  ['first-use-warmup', 'node', ['--test', '../games/voxels-world/test/first-use-warmup.mjs'], false, here, { noCore: true }],
  ['stall-blame', 'node', ['--test', 'test/stall-blame.mjs'], false, here, { noCore: true }],
  ['play-verdict', 'node', ['test/play-verdict.mjs'], false, here, { noCore: true }],
  ['play-route', 'node', ['test/play-route.mjs'], false, here, { noCore: true }],
  ['cold-boot', 'node', ['--test', 'test/cold-boot.test.mjs'], false, here, { noCore: true }],
  ['scenario-setup-stall', 'node', ['--test', 'test/scenario-setup-stall.mjs'], false, here, { noCore: true }],
  ['play-trace', 'node', ['test/play-trace.mjs'], false, here, { noCore: true }],
  ['play-census', 'node', ['test/play-census.mjs'], false, here, { noCore: true }],
  // Action Slice 1 (#1924): the telemetry analyzer on made-up traces, and the played session it judges.
  ['blast-mover', 'node', ['test/blast-mover.mjs'], false, here, { noCore: true, ciSkip: 'requires a local SF release and quiet desktop', byName: 'requires release Wasm and local SF tiles' }],
  ['bay-columns', 'node', ['test/bay-columns.mjs'], false, here, { noCore: true, ciSkip: 'requires a local SF release and quiet desktop', byName: 'requires release Wasm and local SF tiles' }],
  ['bridge-road', 'node', ['../games/voxels-world/test/bridge-road.mjs'], false, here, { noCore: true, ciSkip: 'requires a local SF release and quiet desktop', byName: 'requires release Wasm and local SF tiles' }],
  ['playtest-action-slice-unit', 'node', ['test/playtest-action-slice-unit.mjs'], false, here, { noCore: true }],
  ['playtest-action-slice', 'node', ['test/playtest-action-slice.mjs'], true, here, { noCore: true, ciSkip: 'requires the built SF release and WebGPU', byName: 'it judges the game as played and needs the built SF release' }],
  // Gameplay Slice 2 (#1924): a night drive and a walk-in shop, its analyzer on made-up traces and the played session.
  ['playtest-slice2-unit', 'node', ['test/playtest-slice2-unit.mjs'], false, here, { noCore: true }],
  ['playtest-slice2', 'node', ['test/playtest-slice2.mjs'], true, here, { noCore: true, ciSkip: 'requires the built SF release and WebGPU', byName: 'it judges the game as played and needs the built SF release' }],
  ['metal-trace', 'node', ['test/metal-trace.mjs', '--self-check'], false, here, { noCore: true }],
  ['hero-heat', 'node', ['test/hero-heat.mjs'], false, here, { noCore: true }],
  ['overlay-pass', 'node', ['../games/voxels-world/test/overlay-pass.mjs'], false, here, { noCore: true }],
  ['render-graph', 'node', ['../games/voxels-world/test/render-graph.mjs'], false, here, { noCore: true }],
  ['render-pass-perf', 'node', ['../games/voxels-world/test/render-pass-perf.mjs'], false, here, { noCore: true }],
  ['device-lost-recovery', 'node', ['test/device-lost-recovery.mjs'], true],
  ['far-upload', 'node', ['test/far-upload.mjs'], false, here, { noCore: true }],
  ['stream-packs', 'node', ['test/stream-packs.mjs'], false, here, { noCore: true }],
  ['cold-drive', 'node', ['test/cold-drive.mjs'], false, here, { noCore: true, ciSkip: 'requires the built SF release' }],
  ['far-turn', 'node', ['test/far-turn.mjs'], false, here, { noCore: true }],
  ['far-delta', 'node', ['test/far-delta.mjs'], false],
  ['far-fetch', 'node', ['test/far-fetch.mjs'], false],
  ['stored', 'node', ['test/stored.mjs'], false, here],
  // zahynailo.dev's landing folder (#2288): its stylesheets, and its city's files as stored.ts reads them in a worker.
  ['landing-folder', 'node', ['test/landing-folder.mjs'], false, here, { noCore: true }],
  // Its still and its live view: one framing, one rule for the sky, and none of the game in its code.
  ['landing-home', 'node', ['../games/voxels-world/test/landing-home.mjs'], false],
  // The city's files hard-linked into the realm's build (#2423): no write to the output reaches an original.
  ['sf-release-files', 'node', ['test/sf-release-files.mjs'], false, here, { noCore: true }],
  // The light the street's lit shops and signs throw on the pavement and road (#2504, #2648).
  ['clay-tone', 'node', ['test/clay-tone.mjs'], false, here, { noCore: true }],
  ['shop-light', 'node', ['test/shop-light.mjs'], false, here, { noCore: true }],
  ['shop-light-frame', 'node', ['../games/voxels-world/test/shop-light-frame.mjs'], false, here, { noCore: true }],
  ['shopfront-light', 'node', ['test/shopfront-light.mjs'], false, here, { noCore: true }],
  ['sign-light', 'node', ['test/sign-light.mjs'], false, here, { noCore: true }],
  ['sign-light-frame', 'node', ['../games/voxels-world/test/sign-light-frame.mjs'], false, here, { noCore: true }],
  ['sign-words', 'node', ['test/sign-words.mjs'], false, here, { noCore: true }],
  ['far-draws', 'node', ['test/far-draws.mjs'], false, here, { noCore: true }],
  ['far-exclusion', 'node', ['test/far-exclusion.mjs'], false, here, { noCore: true }],
  ['far-cull', 'node', ['test/far-cull.mjs'], false, here, { noCore: true }],
  ['far-jitter', 'node', ['test/far-jitter.mjs'], true, here, { noCore: true }],
  ['far-hiz-pyramid', 'node', ['--test', 'test/far-hiz-pyramid.mjs'], false, here, { noCore: true }],
  ['play-hud', 'node', ['--test', 'test/play-hud.mjs'], false, here, { noCore: true }],
  ['look-on-arrival', 'node', ['--test', 'test/look-on-arrival.ts'], false, here, { noCore: true }],
  ['hud-style-reads', 'node', ['test/hud-style-reads.mjs'], false, here, { noCore: true }],
  ['w1-renderer-hardening', 'node', ['../games/voxels-world/test/w1-renderer-hardening.mjs'], false, here, { noCore: true }],
  ['minimap-glyphs', 'node', ['test/minimap-glyphs.mjs'], false, here, { noCore: true }],
  ['map-names', 'node', ['--test', 'test/map-names.ts'], false, here, { noCore: true }],
  ['clock-hour', 'node', ['--test', 'test/clock-hour.ts'], false, here, { noCore: true }],
  ['map-people', 'node', ['../games/voxels-world/test/map-people.mjs'], false, here, { noCore: true }],
  ['hud-mutations', 'node', ['test/hud-mutations.mjs'], false, here, { noCore: true }],
  ['driving-hud', 'node', ['test/driving-hud.mjs'], false, here, { noCore: true }],
  ['onfoot-radial-craft', 'node', ['test/onfoot-radial-craft.mjs'], false, here, { noCore: true }],
  ['nearest-roads', 'node', ['test/nearest-roads.mjs'], false, here, { noCore: true }],
  ['bus-route', 'node', ['test/bus-route.mjs'], false, here, { noCore: true }],
  ['vent-face', 'node', ['test/vent-face.mjs'], false, here, { noCore: true }],
  ['engine-fire-attach', 'node', ['../games/voxels-world/test/engine-fire-attach.mjs'], false, here, { noCore: true }],
  ['grass-refresh', 'node', ['test/grass-refresh.mjs'], false, here, { noCore: true }],
  ['stream-probe', 'node', ['test/stream-probe.mjs'], false, here, { noCore: true }],
  ['stream-at-speed', 'node', ['test/stream-at-speed.mjs'], false, here, { noCore: true }],
  ['stream-late-phone', 'node', ['test/stream-late-phone.mjs'], false, here, { noCore: true }],
  ['stream-reach', 'node', ['test/stream-reach.mjs'], false, here, { noCore: true }],
  ['stream-walk-hysteresis', 'node', ['--test', 'test/stream-walk-hysteresis.mjs'], false, here, { noCore: true }],
  ['traversal-stutter', 'node', ['--test', '../kits/test/traversal-stutter.mjs'], false, here, { noCore: true }],
  ['piece-refit-upload', 'node', ['../games/voxels-world/test/piece-refit-upload.mjs'], false, here, { noCore: true }],
  ['smoother-watchdog', 'node', ['../games/voxels-world/test/smoother-watchdog.mjs'], false, here, { noCore: true }],
  ['refit-look', 'node', ['test/refit-look.mjs'], false],
  ['pillars-ui', 'node', ['--test', 'test/pillars-ui.mjs'], false, here, { noCore: true }],
  ['world-pillars', 'node', ['--test', 'test/world-pillars.mjs'], false, here, { noCore: true }],
  ['realm-looks-ui', 'node', ['--test', 'test/realm-looks-ui.mjs'], false, here, { noCore: true }],
  ['wgsl-dawn-check', 'node', ['../games/voxels-world/test/wgsl-dawn-check.mjs'], true],
  ['shader-isa-parse', 'node', ['--test', 'test/shader-isa-parse.mjs'], false, here, { noCore: true }],
  // The Intel driver's own instruction, spill and fill counts for marchShade, marchVis and TAA (#1880). Skips itself, saying so, on any other GPU.
  ['shader-isa', 'node', ['test/shader-isa.mjs'], true, here, { noCore: true, ciSkip: 'needs an Intel GPU on Mesa (it skips itself elsewhere) and launches Chromium' }],
  ['shader-compiler', 'node', ['--test', 'test/shader-compiler.mjs'], false, here, { noCore: true }],
  ['shader-studio', 'node', ['--test', 'test/shader-studio.mjs'], false, here, { noCore: true }],
  ['shader-material', 'node', ['--test', 'test/shader-material.mjs'], false, here, { noCore: true }],
  ['shader-authoring', 'node', ['--test', 'test/shader-authoring.mjs'], false, here, { noCore: true }],
  ['shader-gpu-parity', 'node', ['test/shader-gpu-parity.mjs'], true, here, { noCore: true }],
  ['sun-walls', 'node', ['test/sun-walls.mjs'], true, here, { noCore: true }],
  ['shader-effect', 'node', ['test/shader-effect.mjs'], true, here, { noCore: true }],
  ['shader-weather', 'node', ['../scripts/shader-weather.ts'], true, here, { noCore: true }],
  ['shader-fragment', 'node', ['test/shader-fragment.mjs'], true, here, { noCore: true }],
  ['shader-trials', 'node', ['test/shader-trials.mjs'], true, here, { noCore: true }],
  ['brickmap-bmd2', 'node', ['--test', 'test/brickmap-bmd2.mjs'], false],
  ['paged-turns', 'node', ['--test', 'test/paged-turns.mjs'], false],
  ['paged-watchdog', 'node', ['--test', 'test/paged-watchdog.mjs'], false],
  ['building-damage', 'node', ['--test', 'test/building-damage.mjs'], false],
  ['trim-not-solid', 'node', ['--test', 'test/trim-not-solid.ts'], false],
  ['house-rooms', 'node', ['--test', '../games/voxels-world/test/house-rooms.mjs'], false],
  ['brickmap-phase4b', 'node', ['--test', 'test/brickmap-phase4b.mjs'], false],
  ['brickmap-paged', 'node', ['test/brickmap-paged.mjs'], true, here, { ciSkip: 'requires staged SF tiles and WebGPU' }],
  ['brickmap-predict', 'node', ['test/brickmap-predict.mjs'], true, here, { ciSkip: 'requires staged SF tiles and WebGPU' }],
  ['dynamic-sbv-abi', 'node', ['test/dynamic-sbv-abi.mjs'], false, here, { noCore: true }],
  ['sbv-draw-ahead', 'node', ['../games/voxels-world/test/sbv-draw-ahead.mjs'], false, here, { noCore: true }],
  ['dynamic-sbv-gpu', 'node', ['test/dynamic-sbv-gpu.mjs'], true, here, { noCore: true }],
  ['phase4c-gpu', 'node', ['test/phase4c-gpu.mjs'], true],
  ['phase5-surfaces-gpu', 'node', ['test/phase5-surfaces-gpu.mjs'], true],
  ['phase6-gi-rays-gpu', 'node', ['test/phase6-gi-rays-gpu.mjs'], true, here, { noCore: true }],
  ['reversed-z-depth', 'node', ['test/reversed-z-depth.mjs'], true],
  ['gpu-driven-culling', 'node', ['test/gpu-driven-culling.mjs'], true],
  ['visual-v1-core', 'node', ['test/visual-v1-core.mjs'], true, here, { noCore: true }],
  ['car-reflections', 'node', ['test/car-reflections.mjs'], true, here, { noCore: true }],
  ['person-reflections', 'node', ['test/person-reflections.ts'], true, here, { noCore: true }],
  ['combat-v4-optics', 'node', ['../kits/test/combat-v4-optics.mjs'], true, here, { noCore: true }],
  ['driving-v4-shaders', 'node', ['test/driving-v4-shaders.mjs'], true, here, { noCore: true }],
  ['temporal-velocity', 'node', ['test/temporal-velocity.mjs'], true, here, { noCore: true }],
  ['restir-reprojection', 'node', ['test/restir-reprojection.mjs'], true, here, { noCore: true }],
  ['fluids-debris-sculpt-v4', 'node', ['test/fluids-debris-sculpt-v4.mjs'], true, here, { noCore: true }],
  ['ground-trails', 'node', ['test/ground-trails.mjs'], true, here, { noCore: true }],
  ['brick-surface', 'node', ['test/brick-surface.mjs'], true, here, { noCore: true }],
  ['wind-living-world', 'node', ['test/wind-living-world.mjs'], true, here, { noCore: true }],
  ['road-runoff', 'node', ['../games/voxels-world/test/road-runoff.mjs'], true, here, { noCore: true }],
  ['upper-window-parallax', 'node', ['test/upper-window-parallax.mjs'], true],
  ['ambient-air', 'node', ['test/ambient-air.mjs'], true, here, { noCore: true }],
  ['catenary-wires', 'node', ['test/catenary-wires.mjs'], true],
  ['sf-overlay-modules', 'node', ['--test', 'test/sf-overlay-modules.mjs'], false, here, { noCore: true }],
  ['street-furniture', 'node', ['--test', '../games/voxels-world/test/street-furniture.mjs'], false, here, { noCore: true }],
  ['split-shade', 'node', ['test/split-shade.mjs'], true],
  ['postfx-themes', 'node', ['test/postfx-themes.mjs'], true],
  ['retrowave-road', 'node', ['test/retrowave-road.mjs'], true],
  ['pillars-renderer', 'node', ['test/pillars-renderer.mjs'], true],
  ['pillars-live', 'node', ['test/pillars-live.mjs'], true],
  ['almanac', 'node', ['--test', '../games/voxels-world/test/almanac.mjs'], false, here, { noCore: true }],
  ['whole', 'node', ['test/whole.mjs'], false],
  ['cleave-clock', 'node', ['../games/voxels-world/test/cleave-clock.mjs'], false],
  ['crash-opening', 'node', ['test/crash-opening.mjs'], false],
  ['rubble-ground', 'node', ['test/rubble-ground.mjs'], true],
  ['rubble-color', 'node', ['--test', 'test/rubble-color.mjs'], false, here, { noCore: true }],
  ['place', 'node', ['test/place.mjs'], false],
  ['placed', 'node', ['test/placed.mjs'], true],
  ['director', 'node', ['test/director.mjs'], false],
  ['world-art', 'node', ['test/world-art.mjs'], false],
  ['city', 'node', ['test/city.mjs'], true],
  ['blast', 'node', ['test/blast.mjs'], true],
  ['shadows', 'node', ['test/shadows.mjs'], true],
  ['glass', 'node', ['test/glass.mjs'], true],
  ['gi-demand', 'node', ['test/gi-demand.mjs'], true],
  ['falls', 'node', ['test/falls.mjs'], true],
  ['tools', 'node', ['test/tools.mjs'], true],
  ['chain', 'node', ['test/chain.mjs'], true],
  ['wand', 'node', ['test/wand.mjs'], true],
  ['spells', 'node', ['test/spells.mjs'], true],
  ['blast-latency', 'node', ['--test', '../games/voxels-world/test/blast-latency.mjs'], false, here, { noCore: true }],
  ['effects-clock', 'node', ['test/effects-clock.mjs'], true],
  ['froxel-seam', 'node', ['test/froxel-seam.mjs'], true],
  ['main-lighting', 'node', ['test/main-lighting.mjs'], true],
  ['golden-hour-skyline', 'node', ['test/golden-hour-skyline.mjs'], true],
  ['effects-reset-flash', 'node', ['test/effects-reset-flash.mjs'], true],
  ['effects-compositing', 'node', ['test/effects-compositing.mjs'], true],
  ['warm-sweep', 'node', ['test/warm-sweep.mjs'], true],
  ['keys', 'node', ['test/keys.mjs'], false],
  ['emotes', 'node', ['test/emotes.mjs'], false],
  ['ui-gates', 'node', ['../games/voxels-world/test/ui-gates.mjs'], false, here, { noCore: true }],
  ['bayos', 'node', ['../games/voxels-world/test/bayos.mjs'], false, here, { noCore: true }],
  ['hardware-craft', 'node', ['test/hardware-craft.mjs'], false, here, { noCore: true }],
  ['hardware-light', 'node', ['test/hardware-light.mjs'], false, here, { noCore: true }],
  ['hw-ui-gpu', 'node', ['test/hw-ui-gpu.mjs'], false, here, { noCore: true }],
  ['hw-ui-budget', 'node', ['test/hw-ui-budget.mjs'], true, here, { noCore: true }],
  ['wheel-glass', 'node', ['test/wheel-glass.mjs'], true, here, { noCore: true }],
  ['hud-glass', 'node', ['test/hud-glass.mjs'], true, here, { noCore: true }],
  ['podium-craft', 'node', ['test/podium-craft.mjs'], false, here, { noCore: true }],
  ['garage-craft', 'node', ['../games/voxels-world/test/garage-craft.mjs'], false, here, { noCore: true }],
  ['settings-console', 'node', ['test/settings-console.mjs'], false, here, { noCore: true }],
  ['eggs-look', 'node', ['test/eggs-look.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['settings-craft', 'node', ['test/settings-craft.mjs'], false, here, { noCore: true }],
  ['app-shell', 'node', ['../games/voxels-world/test/app-shell.mjs'], false, here, { noCore: true }],
  ['runtime-hsm-clock', 'node', ['test/runtime-hsm-clock.mjs'], false, here, { noCore: true }],
  ['place-manifest', 'node', ['test/place-manifest.mjs'], false, here, { noCore: true }],
  ['create-engine', 'node', ['test/create-engine.mjs'], false, here, { noCore: true }],
  ['place-boot', 'node', ['../games/voxels-world/test/place-boot.mjs'], false, here, { noCore: true }],
  ['ambience-gate', 'node', ['../games/voxels-world/test/ambience-gate.mjs'], false, here, { noCore: true }],
  ['input-stack', 'node', ['../games/voxels-world/test/input-stack.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['hud-ui', 'node', ['test/hud-ui.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['map-card', 'node', ['test/map-card.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['shooter-hud-sens', 'node', ['test/shooter-hud-sens.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['graphics-preset-ui', 'node', ['test/graphics-preset-ui.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['face-settings', 'node', ['test/face-settings.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['finish-link', 'node', ['test/finish-link.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['radio-ui', 'node', ['test/radio-ui.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['radio-tuner', 'node', ['test/radio-tuner.mjs'], false, here, { noCore: true, ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['doorsmash-ui', 'node', ['../games/voxels-world/test/doorsmash-ui.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download; broken on main #431)' }],
  ['gamepad', 'node', ['test/gamepad.mjs'], false],
  ['drive-touch', 'node', ['test/drive-touch.mjs'], false],
  ['flip-back', 'node', ['test/flip-back.mjs'], false],
  ['flip-wiring', 'node', ['../kits/test/flip-wiring.mjs'], false],
  ['save', 'node', ['test/save.mjs'], false, here, { noCore: true }],
  ['save-page', 'node', ['test/save-page.mjs'], true],
  ['player-look', 'node', ['test/player-look.mjs'], false, here, { noCore: true }],
  ['face-chooser', 'node', ['test/face-chooser.mjs'], false, here, { noCore: true }],
  ['homecoming', 'node', ['test/homecoming.mjs'], false, here, { noCore: true }],
  ['behind-loader', 'node', ['../games/voxels-world/test/behind-loader.mjs'], false, here, { noCore: true }],
  ['garages', 'node', ['../games/voxels-world/test/garages.mjs'], false, here, { noCore: true }],
  ['flight-pads', 'node', ['../games/voxels-world/test/flight-pads.mjs'], false, here, { noCore: true }],
  ['flight-pilot', 'node', ['../games/voxels-world/test/flight-pilot.mjs'], false, here, { noCore: true }],
  ['roadwork-rig', 'node', ['../games/voxels-world/test/roadwork-rig.mjs'], false, here, { noCore: true }],
  ['saved-seat', 'node', ['../games/voxels-world/test/saved-seat.mjs'], false, here, { noCore: true }],
  ['auto-stores', 'node', ['../games/voxels-world/test/auto-stores.mjs'], false, here, { noCore: true }],
  ['auto-stores-card', 'node', ['../games/voxels-world/test/auto-stores-card.mjs'], false, here, { noCore: true, ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['heist', 'node', ['../games/voxels-world/test/heist.mjs'], false, here, { noCore: true }],
  ['police', 'node', ['../games/voxels-world/test/police.mjs'], false, here, { noCore: true }],
  ['combat-aim-rig', 'node', ['../games/voxels-world/test/combat-aim-rig.mjs'], false, here, { noCore: true }],
  ['combat-vehicle-hits', 'node', ['../games/voxels-world/test/combat-vehicle-hits.mjs'], false, here, { noCore: true }],
  ['player-recovery', 'node', ['--test', '../games/voxels-world/test/player-recovery.mjs'], false, here, { noCore: true }],
  ['police-hud', 'node', ['../games/voxels-world/test/police-hud.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['boot-honest-gate', 'node', ['../games/voxels-world/test/boot-honest-gate.mjs'], false, here, { noCore: true }],
  ['tach-fit', 'node', ['test/tach-fit.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['hud-thumb-keys', 'node', ['test/hud-thumb-keys.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['weapon-wheel', 'node', ['test/weapon-wheel.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['mobile-hud-craft', 'node', ['test/mobile-hud-craft.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['feedback-phone', 'node', ['test/feedback-phone.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['feedback-craft', 'node', ['--test', 'test/feedback-craft.mjs'], false, here, { noCore: true }],
  ['hud-popups', 'node', ['test/hud-popups.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['hud-scale', 'node', ['test/hud-scale.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['enter-vehicle', 'node', ['test/enter-vehicle.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['touch-multitouch', 'node', ['test/touch-multitouch.mjs'], false, here, { ciSkip: 'launches Playwright Chromium (CI skips browser download)' }],
  ['pwa', 'node', ['test/pwa.mjs'], false],
  ['left-page', 'node', ['../games/voxels-world/test/left-page.mjs'], false, here, { noCore: true }],
  ['build-skew', 'node', ['test/build-skew.mjs'], false],
  ['drive-cam', 'node', ['../kits/test/drive-cam.mjs'], false],
  ['getting-out', 'node', ['../kits/test/getting-out.mjs'], false],
  ['person-pace', 'node', ['test/person-pace.mjs'], false],
  ['person-slope', 'node', ['test/person-slope.ts'], false],
  ['stair-courses', 'node', ['test/stair-courses.ts'], false],
  ['run-round', 'node', ['test/run-round.mjs'], false],
  ['walk-stairs', 'node', ['--test', 'test/walk-stairs.mjs'], false],
  ['even-car', 'node', ['test/even-car.mjs'], false],
  // Over, up and across what stands in a body's way, on the built core (#2498).
  ['traverse', 'node', ['../kits/test/traverse.mjs'], false],
  ['breach-path', 'node', ['--test', '../kits/test/motion/breach-path.test.ts', '../kits/test/motion/breach-approach.test.ts'], false, here, { noCore: true }],
  ['swim', 'node', ['../games/voxels-world/test/swim.mjs'], false],
  ['traverse-streets', 'node', ['../kits/test/traverse-streets.mjs'], false],
  ['jetpack', 'node', ['test/jetpack.mjs'], false],
  ['jetpack-find', 'node', ['../games/voxels-world/test/jetpack-find.mjs'], false],
  ['noclip-command', 'node', ['../games/voxels-world/test/noclip-command.mjs'], false],
  ['person-camera', 'node', ['test/person-camera.mjs'], false],
  ['near-eye', 'node', ['../kits/test/near-eye.ts'], false],
  ['near-eye-page', 'node', ['../kits/test/near-eye-page.ts'], true],
  ['person-camera-course', 'node', ['../kits/test/person-camera-course.ts'], false],
  ['recoil-feel', 'node', ['test/recoil-feel.mjs'], false],
  ['drive-pace', 'node', ['../kits/test/drive-pace.mjs'], false],
  ['riding', 'node', ['../kits/test/riding.mjs'], false],
  ['fleet-handling', 'node', ['test/fleet-handling.mjs'], false],
  ['drive-lab', 'node', ['test/drive-lab.mjs'], false],
  ['drive-feedback', 'node', ['../kits/test/drive-feedback.mjs'], false],
  ['turns', 'node', ['test/turns.mjs'], false],
  ['hands', 'node', ['test/hands.mjs'], true],
  ['hold', 'node', ['test/hold.mjs'], true],
  ['back', 'node', ['test/back.mjs'], true],
  ['chase', 'node', ['test/chase.mjs'], false],
  ['conjure', 'node', ['test/conjure.mjs'], true],
  ['judged', 'node', ['test/judged.mjs'], false, here, { ciSkip: 'needs uv and Python ears environment' }],
  ['sounded', 'node', ['test/sounded.mjs'], true],
  ['drive-quiet', 'node', ['test/drive-quiet.mjs'], true],
  ['tuned', 'node', ['test/tuned.mjs'], true],
  ['inrealm', 'node', ['test/inrealm.mjs'], true],
  ['follows', 'node', ['test/follows.mjs'], true],
  ['aims', 'node', ['test/aims.mjs'], true],
  ['skips', 'node', ['test/skips.mjs'], true],
  ['hours', 'node', ['test/hours.mjs'], true],
  ['sea', 'node', ['test/sea.mjs'], true],
  ['stream-unmade-frame', 'node', ['test/stream-unmade-frame.mjs'], true],
  ['water', 'node', ['test/water.mjs'], true],
  ['space', 'node', ['test/space.mjs'], true],
  ['far', 'node', ['test/far.mjs'], true],
  ['city-glass', 'node', ['test/city-glass.mjs'], false],
  ['far-ground', 'node', ['test/far-ground.mjs'], false],
  ['far-houses', 'node', ['test/far-houses.mjs'], false],
  ['far-coarse', 'node', ['test/far-coarse.mjs'], false],
  // The whole generated city in a release: one house pack, near, far, in a server and on the landing (#2844).
  ['city-release', 'node', ['test/city-release.mjs'], false],
  ['release-restock', 'python3', ['-c', "import sys, unittest; sys.path.insert(0, 'bay'); unittest.main(None, argv=['', 'test_panel_gate.PanelPromotion'])"], false, here, { noCore: true }],
  ['far-trees', 'node', ['test/far-trees.mjs'], false],
  ['far-ground-own', 'node', ['test/far-ground-own.mjs'], false],
  ['shop-glass', 'node', ['test/shop-glass.mjs'], false, here, { noCore: true }],
  ['wall-trim', 'node', ['test/wall-trim.mjs'], false, here, { noCore: true }],
  ['far-wall-surface', 'node', ['test/far-wall-surface.mjs'], true, here, { noCore: true }],
  ['bridge-deck-surface', 'node', ['test/bridge-deck-surface.mjs'], true],
  ['ground-surface', 'node', ['test/ground-surface.mjs'], true],
  ['vis-later', 'node', ['test/vis-later.mjs'], true],
  ['far-own', 'node', ['test/far-own.mjs'], false, here, { noCore: true }],
  ['landmark-pack', 'node', ['test/landmark-pack.mjs'], false, here, { noCore: true }],
  ['span-deck', 'node', ['test/span-deck.mjs'], false],
  ['span-deck-gpu', 'node', ['test/span-deck.mjs', '--gpu'], true],
  ['span-light', 'node', ['test/span-light.mjs'], false],
  ['span-light-gpu', 'node', ['test/span-light.mjs', '--gpu'], true],
  ['span-fog', 'node', ['test/span-fog.mjs'], false],
  ['span-fog-gpu', 'node', ['test/span-fog.mjs', '--gpu'], true],
  ['far-bay-horizon', 'node', ['test/far-bay-horizon.mjs'], false, here, { noCore: true }],
  ['tile-sharing', 'node', ['test/tile-sharing.mjs'], false],
  ['landmark-audit', 'node', ['sf/landmark-audit.ts'], false],
  ['shared', 'node', ['test/shared.mjs'], true],
  ['people', 'node', ['test/people.mjs'], true],
  ['people-night', 'node', ['test/people-night.mjs'], true],
  ['label-smear-gpu', 'node', ['test/label-smear-gpu.ts'], true, here, { noCore: true }],
  ['character-skin', 'node', ['../kits/test/character-skin.mjs'], false, here, { noCore: true }],
  ['character-gi-probe', 'node', ['../kits/test/character-gi-probe.mjs'], false, here, { noCore: true }],
  ['character-donor', 'node', ['../kits/test/character-donor.mjs'], false, here, { noCore: true }],
  ['traversal-clips', 'node', ['../kits/test/traversal-clips.mjs'], false, here, { noCore: true }],
  ['motion-set', 'node', ['../kits/test/motion-set.mjs'], false, here, { noCore: true }],
  ['character-dress', 'node', ['../kits/test/character-dress.mjs'], false, here, { noCore: true }],
  ['rain-cover', 'node', ['test/rain-cover.mjs'], false, here, { noCore: true }],
  ['character-motion', 'node', ['../kits/test/character-motion.mjs'], false, here, { noCore: true }],
  ['character-moves', 'node', ['../kits/test/character-moves.mjs'], false],
  ['charged-jump', 'node', ['--test', '../kits/test/motion/charged-jump.test.ts'], false],
  ['weapon-clearance', 'node', ['../kits/test/weapon-clearance.mjs'], false],
  ['character-street', 'node', ['../kits/test/character-street.mjs'], false],
  ['character-turns', 'node', ['../kits/test/character-turns.mjs'], false],
  ['power-loadouts', 'node', ['--test', '../kits/test/motion/power-loadouts.test.ts'], false],
  ['window-entry', 'node', ['--test', '../kits/test/motion/window-entry.test.ts'], false],
  ['motion-lab', 'node', ['../kits/test/motion-lab.mjs'], false],
  ['motion-carry', 'node', ['--test', '../kits/test/motion/carry.test.ts', '../kits/test/motion/pistol-hold.test.ts', '../kits/test/motion/pistol-flash.test.ts'], false],
  ['landing-soles', 'node', ['../kits/test/landing-soles.ts'], false],
  ['shoe-contacts', 'node', ['../kits/test/shoe-contacts.ts'], false],
  ['character-graph', 'node', ['../kits/test/character-graph.mjs'], false, here, { noCore: true }],
  ['character-rise', 'node', ['../kits/test/character-rise.mjs'], false],
  ['character-fall', 'node', ['../kits/test/character-fall.mjs'], false],
  ['own-legs', 'node', ['../kits/test/own-legs.ts'], false],
  ['character-canopy', 'node', ['../kits/test/character-canopy.mjs'], false, here, { noCore: true }],
  ['car-entry-clips', 'node', ['../kits/test/car-entry-clips.mjs'], false, here, { noCore: true }],
  ['car-entry', 'node', ['../games/voxels-world/test/car-entry.mjs'], false, here, { noCore: true }],
  ['car-entry-pace', 'node', ['../games/voxels-world/test/car-entry-pace.mjs'], false, here, { noCore: true }],
  ['car-ways-in', 'node', ['../games/voxels-world/test/car-ways-in.mjs'], false, here, { noCore: true }],
  ['ragdoll-pedestrian', 'node', ['../kits/test/ragdoll-pedestrian.mjs'], false, here, { noCore: true }],
  ['roll-people', 'node', ['../games/voxels-world/test/roll-people.mjs'], false],
  ['car-bailout', 'node', ['../games/voxels-world/test/car-bailout.mjs'], false, here, { noCore: true }],
  ['folk-rise', 'node', ['../games/voxels-world/test/folk-rise.mjs'], false],
  ['folk-off-car', 'node', ['../games/voxels-world/test/folk-off-car.mjs'], false],
  ['floor-gone', 'node', ['../games/voxels-world/test/floor-gone.ts'], false],
  ['character-gpu', 'node', ['../kits/test/character-gpu.mjs'], true],
  ['character-shadow', 'node', ['test/character-shadow.mjs'], true],
  ['character-look', 'node', ['test/character-look.mjs'], true],
  ['living', 'node', ['test/living.mjs'], true],
  ['driven', 'node', ['test/driven.mjs'], true],
  ['seat-view', 'node', ['../kits/test/seat-view.mjs'], true],
  ['carplay', 'node', ['../kits/test/carplay.mjs'], true],
  ['deform', 'node', ['test/deform.mjs'], false],
  ['car-collision-entry', 'node', ['../kits/test/car-collision-entry.mjs'], true],
  ['vehicle-pedestrian', 'node', ['test/vehicle-pedestrian.mjs'], true],
  ['crash-stack', 'node', ['test/crash-stack.mjs'], true],
  ['sculpt-cars', 'node', ['test/sculpt-cars.mjs'], false],
  ['car-detail', 'node', ['test/car-detail.mjs'], false],
  ['car-cabin', 'node', ['test/car-cabin.mjs'], false],
  ['car-chassis', 'node', ['test/car-chassis.mjs'], false],
  ['skin-clip', 'node', ['../kits/test/skin-clip.mjs'], false],
  ['crash-glass', 'node', ['test/crash-glass.mjs'], false],
  ['look-arrival', 'node', ['../kits/test/look-arrival.mjs'], false],
  ['crash-burst', 'node', ['test/crash-burst.mjs'], false],
  ['crash-cpu', 'node', ['test/crash-cpu.mjs'], false],
  ['car-destruction', 'node', ['../kits/test/car-destruction.mjs'], false],
  ['sculpted-wreck', 'node', ['../kits/test/sculpted-wreck.mjs'], false],
  ['rocket-first-hit', 'node', ['../kits/test/rocket-first-hit.mjs'], false],
  ['vehicle-damage-snapshot', 'node', ['../kits/test/vehicle-damage-snapshot.mjs'], false],
  ['coarse-core', 'node', ['test/coarse-core.mjs'], false],
  ['mesh-car-wheels', 'node', ['test/mesh-car-wheels.mjs'], false],
  ['wheel-carve', 'node', ['../kits/test/wheel-carve.mjs'], false],
  ['brake-heat', 'node', ['test/brake-heat.mjs'], false],
  ['pop-in', 'node', ['test/pop-in.mjs'], false, here, { noCore: true }],
  ['wheel-spec', 'node', ['test/wheel-spec.mjs'], false],
  ['wheel-lod', 'node', ['--test', 'test/wheel-lod.mjs'], false, here, { noCore: true }],
  ['wheel-steer-shown', 'node', ['test/wheel-steer-shown.mjs'], false],
  ['wheel-pack', 'node', ['--test', 'test/wheel-pack.mjs'], false, here, { noCore: true }],
  ['wheel-materials', 'node', ['test/wheel-materials.mjs'], true],
  ['ship-cars', 'node', ['--test', 'test/ship-cars.mjs'], false, here, { noCore: true }],
  ['asphalt-look', 'node', ['--test', 'test/asphalt-look.mjs'], false, here, { noCore: true }],
  ['city-air', 'node', ['test/city-air.mjs']],
  ['storm-sky', 'node', ['test/storm-sky.mjs']],
  ['marks-bins', 'node', ['test/marks-bins.mjs'], false, here, { noCore: true }],
  ['volumetric-clouds-look', 'node', ['--test', 'test/volumetric-clouds-look.mjs'], false, here, { noCore: true }],
  ['style-c-polish', 'node', ['--test', 'test/style-c-polish.mjs'], false, here, { noCore: true }],
  ['style-c-anchors', 'node', ['test/style-c-anchors.mjs', '--self-check'], false, here, { noCore: true }],
  ['style-c-city', 'node', ['test/style-c-city.mjs'], false, here, { noCore: true }],
  ['style-c-walls', 'node', ['test/style-c-walls.mjs'], false],
  ['style-c-finish', 'node', ['test/style-c-finish.mjs'], false, here, { noCore: true, browser: true }],
  ['surface-class', 'node', ['--test', 'test/surface-class.mjs'], false, here, { noCore: true }],
  ['plaster-chrome', 'node', ['--test', 'test/plaster-chrome.mjs'], false, here, { noCore: true }],
  ['contrast-tuning', 'node', ['--test', 'test/contrast-tuning.mjs'], false, here, { noCore: true }],
  ['entrance-check', 'node', ['--test', 'test/entrance-check.mjs'], false, here, { noCore: true }],
  ['street-frame-unit', 'node', ['--test', 'sf/street-frame.test.ts'], false, here, { noCore: true }],
  ['road-marks', 'node', ['--test', 'sf/road-marks-test.ts'], false, here, { noCore: true }],
  ['kerbs', 'node', ['--test', 'test/kerbs.mjs'], false, here, { noCore: true }],
  ['cs-surface-gbuf', 'node', ['--test', 'test/cs-surface-gbuf.mjs'], false, here, { noCore: true }],
  ['march-vis-opt', 'node', ['--test', 'test/march-vis-opt.mjs'], false, here, { noCore: true }],
  ['box-edge-walk', 'node', ['test/box-edge-walk.mjs'], true, here, { noCore: true }],
  ['shared-upsample', 'node', ['--test', 'test/shared-upsample.mjs'], false, here, { noCore: true }],
  // The classes' rule and tile count without a GPU, and the count itself on Clay St (#2646).
  ['shade-class', 'node', ['test/shade-class-census.mjs', '--cpu'], false, here, { noCore: true }],
  ['shade-class-gates', 'node', ['--test', 'test/shade-class-gates.mjs'], false, here, { noCore: true }],
  ['shade-tile-lists', 'node', ['--test', 'test/shade-tile-lists.mjs'], false, here, { noCore: true }],
  ['shade-lamp-tiles', 'node', ['--test', 'test/shade-lamp-tiles.ts'], false, here, { noCore: true }],
  ['shade-class-pipelines', 'node', ['--test', 'test/shade-class-pipelines.mjs'], false, here, { noCore: true }],
  ['shade-class-parity', 'node', ['test/shade-class-parity.mjs'], false, here, { noCore: true }],
  ['shade-class-parity-gpu', 'node', ['test/shade-class-parity.mjs', '--gpu'], true, here],
  ['shade-class-census', 'node', ['test/shade-class-census.mjs'], true, here, { noCore: true, ciSkip: 'requires the built SF release and WebGPU', byName: 'it decides whether tiled class shading is built and needs the built SF release' }],
  ['reflected-people', 'node', ['--test', '../kits/test/reflected-people.ts'], false, here, { noCore: true }],
  ['car-reflections-opt', 'node', ['--test', 'test/car-reflections-opt.mjs'], false, here, { noCore: true }],
  ['half-depth-float', 'node', ['--test', 'test/half-depth-float.mjs'], false, here, { noCore: true }],
  ['env-probe', 'node', ['test/env-probe.mjs'], false],
  ['env-probe-calibration', 'node', ['test/env-probe-calibration.mjs'], false, here, { noCore: true }],
  ['workbench-tooling', 'node', ['test/workbench-tooling.mjs'], false],
  ['workbench-determinism', 'node', ['test/workbench-determinism.mjs'], false],
  ['gates-lights', 'node', ['test/gates-lights.mjs'], false],
  ['lamp-mirror', 'node', ['test/lamp-mirror.mjs'], false],
  ['workbench-daemon', 'node', ['test/workbench-daemon.mjs'], false],
  ['heavy-queue', 'node', ['test/heavy-queue.mjs'], false],
  ['oracle-diff', 'node', ['test/oracle-diff.mjs'], false],
  ['oracle-level-wheels', 'node', ['test/oracle-level-wheels.mjs'], false],
  ['source-fair', 'node', ['test/lib/source-fair.ts'], false],
  ['sculpt-refs', 'node', ['--test', 'factory/sculpt/test_refs.mjs'], false, here, { noCore: true }],
  ['sculpt-prompts', 'node', ['--test', 'factory/sculpt/test_prompts.mjs'], false, here, { noCore: true }],
  ['husk-car', 'node', ['test/husk-car.mjs'], false, here, { noCore: true }],
  ['sculpted-car-decode', 'node', ['test/sculpted-car-decode.mjs'], false, here, { noCore: true }],
  ['rear-panel-lamps', 'node', ['test/rear-panel-lamps.ts'], false, here, { noCore: true }],
  ['sliced-upload', 'node', ['test/sliced-upload.mjs'], false, here, { noCore: true }],
  ['car-read-ahead', 'node', ['test/car-read-ahead.mjs'], false, here, { noCore: true }],
  ['idle-worker', 'node', ['test/idle-worker.mjs'], false, here, { noCore: true }],
  ['sculpted-car-lod', 'node', ['test/sculpted-car-lod.mjs'], false, here, { noCore: true }],
  ['sculpted-car-layout', 'node', ['test/sculpted-car-layout.mjs'], false, here, { noCore: true }],
  ['vehicle-pbr-wheels', 'node', ['test/vehicle-pbr-wheels.mjs'], false, here, { noCore: true }],
  ['vehicle-refraction-pass', 'node', ['test/vehicle-refraction-pass.mjs'], false, here, { noCore: true }],
  ['license-plates', 'node', ['test/license-plates.mjs'], false, here, { noCore: true }],
  ['marconi-3', 'node', ['test/marconi-3.mjs'], false, here, { noCore: true }],
  ['vehicle-pbr-paint', 'node', ['test/vehicle-pbr-paint.mjs'], false, here, { noCore: true }],
  ['vehicle-damage-bridge', 'node', ['test/vehicle-damage-bridge.mjs'], false, here],
  ['vehicle-damage-bridge-gpu', 'node', ['test/vehicle-damage-bridge.mjs', '--gpu'], true, here],
  ['vehicle-damage-panels', 'node', ['test/vehicle-damage-panels.mjs'], false, here],
  ['crash-visible', 'node', ['test/crash-visible.mjs'], false, here],
  ['crumple-winding', 'node', ['test/crumple-winding.mjs'], false, here],
  ['vehicle-damage-wheels', 'node', ['test/vehicle-damage-wheels.mjs'], false, here, { noCore: true }],
  ['vehicle-damage-understructure', 'node', ['test/vehicle-damage-understructure.mjs'], false, here],
  ['vehicle-damage-crumple', 'node', ['test/vehicle-damage-crumple.mjs'], false, here, { noCore: true }],
  ['vehicle-damage-crumple-gpu', 'node', ['test/vehicle-damage-crumple.mjs', '--gpu'], true, here, { noCore: true }],
  ['vehicle-damage-glass', 'node', ['test/vehicle-damage-glass.mjs'], false, here, { noCore: true }],
  ['vehicle-damage-glass-gpu', 'node', ['test/vehicle-damage-glass.mjs', '--gpu'], true, here, { noCore: true }],
  ['vehicle-bullet-glass', 'node', ['../kits/test/vehicle-bullet-glass.mjs'], false, here, { noCore: true }],
  ['vehicle-bullet-glass-gpu', 'node', ['../kits/test/vehicle-bullet-glass.mjs', '--gpu'], true, here, { noCore: true }],
  ['vehicle-damage-tires', 'node', ['test/vehicle-damage-tires.mjs'], false, here],
  ['vehicle-pbr-lights', 'node', ['test/vehicle-pbr-lights.mjs'], false, here, { noCore: true }],
  ['vehicle-pbr-glass', 'node', ['test/vehicle-pbr-glass.mjs'], false, here, { noCore: true }],
  ['sculpted-car-damage-continuity', 'node', ['test/sculpted-car-damage-continuity.mjs'], false, here],
  ['sculpted-car-living-continuity', 'node', ['../kits/test/sculpted-car-living-continuity.mjs'], false, here],
  ['sculpted-car-integration', 'node', ['test/sculpted-car-integration.mjs'], false, here],
  ['sculpted-car-integration-gpu', 'node', ['test/sculpted-car-integration.mjs', '--gpu'], true, here],
  ['vehicle-pbr-interior', 'node', ['test/vehicle-pbr-interior.mjs'], false, here, { noCore: true }],
  ['vehicle-sky-cover-grime', 'node', ['test/vehicle-sky-cover-grime.mjs'], false, here, { noCore: true }],
  ['vehicle-sky-cover-grime-gpu', 'node', ['test/vehicle-sky-cover-grime.mjs', '--gpu'], true, here, { noCore: true }],
  ['patrol-car', 'node', ['../kits/test/patrol-car.mjs'], false, here, { noCore: true }],
  ['husk-residency', 'node', ['test/husk-residency.mjs'], false],
  ['phone-memory-bloat', 'node', ['test/phone-memory-bloat.mjs'], false],
  ['phone-refit-oom', 'node', ['../games/voxels-world/test/phone-refit-oom.ts'], false, here, { noCore: true }],
  ['zero-voxel-cars', 'node', ['../kits/test/zero-voxel-cars.mjs'], false],
  ['daylight-beams', 'node', ['--test', '../kits/test/daylight-beams.test.ts'], false, here, { noCore: true }],
  ['get-in', 'node', ['--test', '../games/voxels-world/test/get-in.test.ts'], false, here, { noCore: true }],
  ['parked-car-stays', 'node', ['--test', '../kits/test/parked-car-stays.test.ts'], false, here, { noCore: true }],
  ['street-car-detail', 'node', ['../kits/test/street-car-detail.mjs'], false, here, { noCore: true }],
  ['husk-materials', 'node', ['test/husk-materials.mjs'], true],
  ['normal-oct', 'node', ['test/normal-oct.mjs'], true],
  ['wheel-stance', 'node', ['test/wheel-stance.mjs'], false],
  ['source-gate', 'node', ['test/source-gate.mjs'], false],
  ['gates-oracle', 'node', ['test/gates-oracle.mjs'], false],
  ['ref-identity', 'node', ['test/ref-identity.mjs'], false],
  ['gates-geometry', 'node', ['test/gates-geometry.mjs'], false],
  ['gates-geometry-2', 'node', ['test/gates-geometry-2.mjs'], false],
  ['seated-rider', 'node', ['../kits/test/seated-rider.ts'], false],
  ['drives', 'node', ['test/drives.mjs'], true],
  ['person', 'node', ['test/person.mjs'], true],
  ['powers', 'node', ['test/powers.mjs'], true],
  ['blows', 'node', ['test/blows.mjs'], true],
  ['ghost', 'node', ['test/ghost.mjs'], false],
  ['shoves', 'node', ['test/shoves.mjs'], false],
  ['sees', 'node', ['test/sees.mjs'], false],
  ['brings', 'node', ['test/brings.mjs'], false],
  ['tough', 'node', ['test/tough.mjs'], false],
  ['course', 'node', ['test/course.mjs'], false],
  ['rules', 'node', ['test/rules.mjs'], true],
  ['realms', 'node', ['test/realms.mjs'], false],
  ['arrival', 'node', ['test/arrival.mjs'], false],
  ['door-address', 'node', ['test/door-address.mjs'], false],
  ['ping', 'node', ['test/ping.mjs'], false],
  ['stream-opening', 'node', ['--test', 'test/stream-opening.mjs'], false],
  ['newest-pose', 'node', ['--test', '--test-force-exit', '--experimental-test-module-mocks', 'test/newest-pose.mjs'], false],
  ['door-clock', 'node', ['--test', 'test/door-clock.mjs'], false, here, { noCore: true }],
  ['timed-people', 'node', ['--test', 'test/timed-people.mjs'], false],
  ['timed-cars', 'node', ['--test', 'test/timed-cars.mjs'], false, here, { noCore: true }],
  ['world-sky', 'node', ['test/world-sky.mjs'], false, here, { noCore: true }],
  ['sky-frame', 'node', ['--test', 'test/sky-frame.ts'], false, here, { noCore: true }],
  ['wire-compat', 'node', ['test/wire-compat.mjs'], false, here, { noCore: true }],
  ['phrase-links', 'node', ['test/phrase-links.mjs'], false],
  ['figure', 'node', ['test/figure.mjs'], false, here, { noCore: true }],
  ['together-mends', 'node', ['test/together-mends.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-blasts', 'node', ['test/together-blasts.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-hurt', 'node', ['test/together-hurt.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['shared-valet', 'node', ['test/shared-valet.mjs'], false],
  ['valet-hill', 'node', ['test/valet-hill.mjs'], false],
  ['together-valet', 'node', ['test/together-valet.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['honest-place', 'node', ['--test', '--test-force-exit', '--experimental-test-module-mocks', 'test/honest-place.mjs'], false],
  ['car-doors', 'node', ['test/car-doors.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and gets into three parked cars by both sides' }],
  ['together', 'node', ['test/together.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-figures', 'node', ['test/together-figures.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-chooser', 'node', ['test/together-chooser.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with a player' }],
  ['together-sky', 'node', ['test/together-sky.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players at a time' }],
  ['together-honest', 'node', ['test/together-honest.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['car-seats', 'node', ['--test', 'test/car-seats.mjs'], false, here, { noCore: true }],
  ['car-boarding', 'node', ['--test', '../kits/test/car-boarding.mjs'], false, here, { noCore: true }],
  ['passive', 'node', ['test/passive.mjs'], false],
  ['passive-mode', 'node', ['../games/voxels-world/test/passive-mode.mjs'], false, here, { noCore: true }],
  ['together-passive', 'node', ['test/together-passive.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-seats', 'node', ['test/together-seats.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with three players' }],
  ['together-unlocks', 'node', ['test/together-unlocks.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-map', 'node', ['test/together-map.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-evening', 'node', ['test/together-evening.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  ['together-doors', 'node', ['test/together-doors.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built', byName: 'it builds the SF game and the master, and runs a server with two players' }],
  // The whole way in, on a real master and server, is lobby-suite.mjs's (it builds the master).
  ['server-screens', 'node', ['test/server-screens.mjs', '--only', 'states'], false, here, { browser: true }],
  ['world-packs', 'node', ['test/world-packs.mjs'], false],
  ['follow-release', 'node', ['test/follow-release.mjs'], false],
  ['plugged', 'node', ['test/plugged.mjs'], true],
  ['plugins', 'node', ['test/plugins.mjs'], true],
  ['workshop', 'node', ['test/workshop.mjs'], true],
  ['telemetry', 'node', ['../games/voxels-world/test/telemetry.mjs'], true],
  ['feedback-queue', 'node', ['--test', 'test/feedback-queue.mjs'], false],
  ['recorder-probes', 'node', ['--test', 'test/recorder-probes.mjs'], false, here, { noCore: true }],
  ['scan-filter', 'node', ['test/scan-filter.mjs'], false],
  ['stuck-clock', 'node', ['test/stuck-clock.mjs'], false],
  ['sleep-watch', 'node', ['test/sleep-watch.mjs'], false],
  ['step-stats', 'node', ['test/step-stats.mjs'], false],
  ['mover-pace', 'node', ['test/mover-pace.mjs'], false],
  ['foot-late', 'node', ['test/foot-late.mjs'], false],
  ['city-demolition', 'node', ['test/city-demolition.mjs', '--made'], false],
  ['crash-blackbox', 'node', ['test/crash-blackbox.mjs'], true],
  ['feedback-capture', 'node', ['test/feedback-capture.mjs'], true],
  ['studio', 'node', ['../games/voxels-world/test/studio.mjs'], true],
  ['podium', 'node', ['test/podium.mjs'], false],
  ['worker-resilience', 'node', ['../kits/test/worker-resilience.mjs'], false],
  ['frame-worker-fixes', 'node', ['../games/voxels-world/test/frame-worker-fixes.mjs'], false],
  ['worker-recovery', 'node', ['test/worker-recovery.mjs'], false],
  ['rotorcraft-worker', 'node', ['test/rotorcraft-worker.mjs'], false],
  ['wrecker-worker', 'node', ['test/wrecker-worker.mjs'], false],
  ['frame-worker-page', 'node', ['test/frame-worker-page.mjs'], true],
  ['phone-budget-node', 'node', ['../kits/test/phone-budget-node.mjs'], false],
  ['phone-keyboard', 'node', ['test/phone-keyboard.mjs'], false, here, { browser: true }],
  ['phone-hint', 'node', ['test/phone-hint.ts'], false, here, { browser: true }],
  ['wheel-cue', 'node', ['test/wheel-cue.ts'], false, here, { browser: true }],
  ['wasted-keys', 'node', ['../games/voxels-world/test/wasted-keys.ts'], false, here, { browser: true }],
  ['phone-input-overlay', 'node', ['test/phone-input-overlay.mjs'], false, here, { browser: true }],
  ['page-zoom', 'node', ['test/page-zoom.mjs'], false, here, { browser: true }],
  ['tiers-streaming', 'node', ['test/tiers-streaming.mjs'], false],
  ['canvas-readback', 'node', ['test/canvas-readback.mjs'], false],
  ['night-racing-shade', 'node', ['test/night-racing-shade.mjs'], true],
  ['beam-pool', 'node', ['test/beam-pool.mjs'], true],
  ['crown-lamp', 'node', ['test/crown-lamp.mjs'], true],
  ['kerb-edge', 'node', ['test/kerb-edge.mjs'], true],
  ['wet-lamp', 'node', ['test/wet-lamp.mjs'], true],
  ['wet-sign', 'node', ['test/wet-sign.mjs'], true],
  ['wetness', 'node', ['--test', 'test/wetness.mjs'], false, here, { noCore: true }],
  ['under-shade-gpu', 'node', ['test/under-shade-gpu.mjs'], true],
  ['bits-near-gpu', 'node', ['test/bits-near-gpu.mjs'], true],
  ['trim-lamp-gpu', 'node', ['test/trim-lamp-gpu.mjs'], true],
  ['tyre-smoke-gpu', 'node', ['../kits/test/tyre-smoke-gpu.mjs'], true],
  ['hidden-lamps', 'node', ['test/hidden-lamps.mjs'], false],
  ['webkit-gpu-lifecycle', 'node', ['test/webkit-gpu-lifecycle.mjs'], false],
  ['ios-webkit-trackc-perf', 'node', ['test/ios-webkit-trackc-perf.mjs'], false, here, { noCore: true }],
  ['pool-and-reach-bounds', 'node', ['../games/voxels-world/test/pool-and-reach-bounds.mjs'], false],
  ['mover-memory-soak', 'node', ['test/mover-memory-soak.mjs'], false],
  ['wasm-core-memory-soak', 'node', ['test/wasm-core-memory-soak.mjs'], false],
  ['phone-streaming-lifecycle', 'node', ['--expose-gc', '../games/voxels-world/test/phone-streaming-lifecycle.mjs'], false],
  ['initial-character-preload', 'node', ['../games/voxels-world/test/initial-character-preload.ts'], false, here, { noCore: true }],
  ['phone-edits-persist', 'node', ['test/phone-edits-persist.mjs'], true],
  ['iphone-perf-fixes', 'node', ['../kits/test/iphone-perf-fixes.mjs'], false],
  ['hitch-fixes-node', 'node', ['../kits/test/hitch-fixes-node.mjs'], false],
  ['street-road-ask', 'node', ['../kits/test/street-road-ask.mjs'], false],
  ['street-soa', 'node', ['../kits/test/street-soa.mjs'], false, here, { noCore: true }],
  ['street-between-steps', 'node', ['../kits/test/street-between-steps.mjs']],
  ['brake-lamps', 'node', ['--test', '../kits/test/brake-lamps.test.ts']],
  ['feedback-anomalies', 'node', ['../kits/test/feedback-anomalies.mjs'], false],
  ['network-opt', 'node', ['test/network-opt.mjs'], false],
  ['page-anomaly-clusters-node', 'node', ['../kits/test/page-anomaly-clusters.mjs', '--node-only'], false],
  ['ragdoll-live', 'node', ['test/ragdoll-live.mjs', '--wasm'], false],
  ['combat-bone-panic', 'node', ['../kits/test/combat-bone-panic.mjs'], false],
  ['weapon-shots', 'node', ['../games/voxels-world/test/weapon-shots.mjs'], false],
  ['player-hits', 'node', ['../games/voxels-world/test/player-hits.mjs'], false],
  ['driver-hits', 'node', ['../games/voxels-world/test/driver-hits.mjs'], false],
  ['knocked-out', 'node', ['../games/voxels-world/test/knocked-out.mjs'], false],
  ['blast-reach', 'node', ['test/blast-reach.mjs'], false],
  ['server-security', 'node', ['test/server-security.mjs'], false],
  ['server-mends', 'node', ['test/server-mends.mjs'], false],
  ['fold-mends', 'node', ['test/fold-mends.mjs'], false],
  ['build-server-regressions', 'node', ['--test', 'test/build-server-regressions.mjs'], false],
  ['ai-statetree', 'node', ['test/ai-statetree.mjs'], false],
  ['eqs-perception', 'node', ['test/eqs-perception.mjs'], false],
  ['living-city-hybrid', 'node', ['test/living-city-hybrid.mjs'], false],
  ['nav-rvo', 'node', ['test/nav-rvo.mjs'], false],
  ['sf-residents', 'node', ['test/sf-residents.mjs'], false],
  ['walk-work', 'node', ['test/walk-work.mjs'], false],
  ['social-ui', 'node', ['test/social-ui.mjs'], false],
  ['witness-dispatch', 'node', ['test/witness-dispatch.mjs'], false],
  ['world-living-city', 'node', ['test/world-living-city.mjs'], false],
  ['cable-overlap', 'node', ['../kits/test/cable-overlap.mjs'], false],
  ['rail-corners', 'node', ['../kits/test/rail-corners.ts'], false],
  ['banner-fleet', 'node', ['test/banner-fleet.mjs'], false],
  ['boards-gate', 'node', ['test/boards-gate.mjs'], false],
  ['public-launch', 'node', ['../games/voxels-world/test/public-launch.mjs'], false, here, { noCore: true }],
  ['neon', 'node', ['test/neon.mjs'], false],
  ['entry-explore', 'node', ['--test', 'test/entry-explore.mjs'], false, here, { noCore: true }],
  ['taken', 'node', ['test/taken.mjs'], true],
  ['moves', 'node', ['test/moves.mjs'], true],
  ['step', 'node', ['test/step.mjs'], true],
  ['about', 'node', ['test/about.mjs'], false],
  ['host-env', 'node', ['../games/voxels-world/test/host-env.mjs'], false],
  ['blows-swap', 'node', ['test/blows-swap.mjs'], false],
  ['host-timing', 'node', ['test/host-timing.mjs'], false],
  ['apart', 'node', ['test/apart.mjs'], true],
  ['blocks', 'node', ['test/blocks.mjs'], true],
  ['upright', 'node', ['test/upright.mjs'], true],
  ['able', 'node', ['test/able.mjs'], false],
  ['mind', 'node', ['--expose-gc', 'test/mind.mjs'], true],
  ['portal', 'node', ['test/portal.mjs'], true],
  ['wheel', 'node', ['test/wheel.mjs'], true],
  ['make', 'node', ['test/make.mjs'], false],
  ['maker-qa', 'node', ['test/maker-qa.mjs'], false],
  ['build-tools', 'node', ['test/build-tools.mjs'], false],
  ['anchor-zones', 'node', ['test/anchor-zones.mjs'], false],
  ['world-fold', 'node', ['test/world-fold.mjs'], false],
  ['world-file', 'node', ['test/world-file.mjs'], false],
  ['fine', 'node', ['test/fine.mjs'], true],
  ['helper', 'node', ['test/helper.mjs'], true],
  ['kept', 'node', ['test/kept.mjs'], true],
  ['kept-car', 'node', ['test/kept-car.mjs'], true],
  ['smooth-cars', 'node', ['test/smooth-cars.mjs'], true],
  ['street', 'node', ['test/street.mjs'], true, here, { maxMs: 4500_000, timeoutSec: 4200 }],
  ['neighborhood', 'node', ['../games/voxels-world/test/neighborhood.mjs'], false],
  ['pavement-push', 'node', ['../games/voxels-world/test/pavement-push.mjs'], false],
  ['prop-breakage', 'node', ['../games/voxels-world/test/prop-breakage.mjs'], false],
  ['street-goods', 'node', ['../games/voxels-world/test/street-goods.mjs'], false],
  ['street-slices', 'node', ['../games/voxels-world/test/street-slices.mjs'], false],
  ['goods-breakage', 'node', ['../games/voxels-world/test/goods-breakage.mjs'], false],
  ['planter-breakage', 'node', ['../games/voxels-world/test/planter-breakage.mjs'], false],
  ['specialist-npcs', 'node', ['../games/voxels-world/test/specialist-npcs.mjs'], false, here, { noCore: true }],
  ['cabinet-signs', 'node', ['test/cabinet-signs.mjs'], false],
  ['storefront-slots', 'node', ['test/storefront-slots.mjs'], false],
  ['shop-props', 'node', ['test/shop-props.mjs'], false],
  ['shopfront-ends', 'node', ['test/shopfront-ends.mjs'], false],
  // On Chrome's software adapter: it takes no GPU turn.
  ['house-surface', 'node', ['test/house-surface.mjs'], false, here, { noCore: true, browser: true }],
  ['house-lamps', 'node', ['test/house-lamps.mjs'], false],
  ['placed-things', 'node', ['--test', 'test/placed-things.mjs'], false],
  ['sf-placed-things', 'node', ['--test', '../games/voxels-world/test/sf-placed-things.mjs'], false, here, { noCore: true }],
  ['building-inputs', 'node', ['--test', 'test/building-inputs.mjs'], false, here, { noCore: true }],
  ['snapshot-buildings', 'node', ['--test', 'test/snapshot-buildings.mjs'], false, here, { noCore: true }],
  ['bound-live-edits', 'node', ['--test', '../games/voxels-world/test/bound-live-edits.mjs'], false, here, { noCore: true }],
  // The bake's side of it: which columns and which towers may change (sf/far/test_*.py).
  ['far-bake', 'uv', ['run', '--quiet', '--no-project', '--python', '3.13', '--with', 'numpy', '--with', 'scipy', '--with', 'pyproj', '--with', 'shapely', '--with', 'pillow', '--with', 'opencv-python-headless', 'python', '-m', 'unittest', 'discover', '-s', 'sf/far'], false, here, { ciSkip: 'needs uv and a Python environment for the bake' }],
  // Every building of the city has a generated one, and its record is sound (bay/bake_city.py, bay/building_forms.py).
  ['generated-city', 'uv', ['run', '--quiet', '--no-project', '--python', '3.13', '--with', 'numpy', '--with', 'scipy', '--with', 'pyproj', '--with', 'shapely', '--with', 'pillow', '--with', 'opencv-python-headless', 'python', '-c',
    "import sys, unittest; sys.path.insert(0, 'bay'); unittest.main(None, argv=['', 'test_bake_city', 'test_building_forms'])"], false, here, { ciSkip: 'needs uv and a Python environment for the bake' }],
  ['landmark-lots', 'node', ['test/landmark-lots.mjs'], false],
  ['select-homes', 'node', ['--test', 'test/select-homes.mjs'], false],
  ['shop-front', 'node', ['test/shop-front.mjs'], false],
  ['shop-front-blast', 'node', ['test/shop-front-blast.mjs'], false],
  ['pickup-banner', 'node', ['test/pickup-banner.mjs'], false],
  ['crowd-wiring', 'node', ['../kits/test/crowd-wiring.mjs'], false],
  ['ped-stuck-sunk', 'node', ['../kits/test/ped-stuck-sunk.mjs'], false],
  ['ped-yield-car', 'node', ['../kits/test/ped-yield-car.mjs'], false],
  ['npc-avoid-physics', 'node', ['../kits/test/npc-avoid-physics.mjs'], false],
  ['traffic-ai', 'node', ['../games/voxels-world/test/traffic-ai.mjs'], false],
  ['parked-kerb', 'node', ['../kits/test/parked-kerb.mjs'], false, here, { noCore: true }],
  ['traffic-impact', 'node', ['../games/voxels-world/test/traffic-impact.mjs'], false],
  ['traffic-drivers', 'node', ['../kits/test/traffic-drivers.mjs'], false],
  ['drawn-cars', 'node', ['../kits/test/drawn-cars.mjs'], false],
  ['traffic-dead-end', 'node', ['../kits/test/traffic-dead-end.mjs'], false],
  ['traffic-standstill', 'node', ['../kits/test/traffic-standstill.mjs'], false],
  ['traffic-turning', 'node', ['../kits/test/traffic-turning.mjs'], false],
  ['traffic-ahead', 'node', ['../kits/test/traffic-ahead.mjs'], false],
  ['traffic-barrier', 'node', ['../kits/test/traffic-barrier.mjs'], false],
  ['traffic-crossing', 'node', ['../kits/test/traffic-crossing.mjs'], false],
  ['traffic-junctions', 'node', ['../kits/test/traffic-junctions.mjs'], false],
  ['junction-graph', 'node', ['test/junction-graph.mjs', '--pilot-if-missing'], false],
  ['racing-ai', 'node', ['test/racing-ai.mjs'], false],
  ['racing-abilities', 'node', ['test/racing-abilities.mjs'], false],
  ['racing-ui', 'node', ['test/racing-ui.mjs'], false],
  ['racing-feature', 'node', ['test/racing-feature.mjs'], false],
  ['racing-keys', 'node', ['--test', '../games/voxels-world/test/racing-keys.mjs'], false, here, { noCore: true }],
  ['racing-rivals', 'node', ['../kits/test/racing-rivals.mjs'], false],
  ['racing-traffic', 'node', ['../kits/test/racing-traffic.mjs'], false],
  ['race-pilot', 'node', ['test/race-pilot.mjs'], false],
  ['racing-line', 'node', ['test/racing-line.mjs'], false],
  ['street-macro', 'node', ['../kits/test/street-macro.mjs'], false],
  ['racing-breakers', 'node', ['test/racing-breakers.mjs'], false],
  ['sf-pursuit-breakers', 'node', ['--test', '../games/voxels-world/test/sf-pursuit-breakers.mjs'], false],
  ['ad-boards', 'node', ['--test', '../games/voxels-world/test/ad-boards.mjs'], false],
  ['map-search', 'node', ['../games/voxels-world/test/map-search.mjs'], false],
  ['made-cars', 'node', ['test/made-cars.mjs'], true],
  ['drawn', 'node', ['test/drawn.mjs'], true],
  ['drivable', 'node', ['test/drivable.mjs'], false, here, { ciSkip: 'takes ~2 min wall time (108 s locally)' }],
  ['keys-stay', 'node', ['test/keys-stay.mjs'], true],
  ['words', 'node', ['test/words.mjs'], false],
  ['models', 'node', ['test/models.mjs'], false],
  ['client-security', 'node', ['test/client-security.mjs'], false],
  ['said', 'node', ['test/said.mjs'], true],
  ['rulewrite', 'node', ['test/rulewrite.mjs'], false, here, { ciSkip: 'takes ~5 min wall time (multi-trial QuickJS worlds)' }],
  ['rule-check', 'node', ['--test', 'test/rule-check.mjs'], false, here, { noCore: true }],
  ['sound', 'node', ['test/sound.mjs'], false],
  ['sound-combat', 'node', ['../kits/test/sound-combat.mjs'], false],
  ['sound-audit', 'node', ['../games/voxels-world/test/sound-audit.mjs'], false, here, { noCore: true }],
  ['race-mix', 'node', ['ears/race-mix.ts'], false],
  ['ai-audio', 'node', ['test/ai-audio.mjs'], true],
  ['engine-live', 'node', ['test/engine-live.mjs'], false, here, { browser: true }],
  ['audio-workbench', 'node', ['test/audio-workbench.mjs'], true],
  ['smoke-grid', 'node', ['test/smoke-grid.mjs'], false],
  ['volumetric-bitmasks', 'node', ['test/volumetric-bitmasks.mjs'], true],
  ['autotile', 'node', ['test/autotile.mjs'], true],
  ['feature-cuts-compatibility', 'node', ['--test', '../games/voxels-world/test/feature-cuts/compatibility.test.mjs'], false],
  ['ragdoll-bridge', 'node', ['test/ragdoll-bridge.mjs'], false],
  ['delivery', 'node', ['../games/voxels-world/test/delivery.mjs'], true],
  ['music', 'node', ['test/music.mjs'], false],
  ['radio', 'node', ['test/radio.mjs'], true],
  ['radio-providers', 'node', ['test/radio-providers.mjs'], true],
  ['heard', 'node', ['test/heard.mjs'], true],
  ['played', 'node', ['test/played.mjs'], true],
  ['garage', 'node', ['../games/voxels-world/test/garage.mjs'], true],
  ['valet-pipeline', 'node', ['test/valet-pipeline.mjs'], false, here, { noCore: true }],
  ['valet-drive', 'node', ['test/valet-drive.mjs'], true, here, { ciSkip: 'draws San Francisco on a GPU and needs the pinned release built' }],
  ['valet-portraits', 'node', ['test/valet-portraits.mjs'], false, here, { noCore: true, ciSkip: 'decodes the portraits in Chromium, which the CI runner does not install' }],
  ['drive-smooth', 'node', ['test/drive-smooth.mjs'], true],
  ['flight', 'node', ['test/flight.mjs'], true],
  ['phone', 'node', ['test/flight.mjs', '--phone'], true],
  ['stunts-delivery-regressions', 'node', ['../games/voxels-world/test/stunts-delivery-regressions.mjs'], false, here, { noCore: true }],
  ['walkin-offframe', 'node', ['../games/voxels-world/test/walkin-offframe.mjs'], false, here, { noCore: true }],
  ['combat-spells-regressions', 'node', ['../kits/test/combat-spells-regressions.mjs'], false, here, { noCore: true }],
  ['combat-tools-headless', 'node', ['../kits/test/combat-tools.mjs', '--headless'], false],
  ['weapon-mesh-impacts', 'node', ['../kits/test/weapon-mesh-impacts.mjs'], false, here, { noCore: true }],
  ['weapon-roster-recoil', 'node', ['../kits/test/weapon-roster-recoil.mjs'], false],
  ['weapon-names', 'node', ['--test', '../games/voxels-world/test/weapon-names.mjs'], false, here, { noCore: true }],
  ['bullet-carve-decals', 'node', ['test/bullet-carve-decals.mjs'], false],
  ['decal-boxes', 'node', ['test/decal-boxes.mjs'], true, here, { noCore: true }],
  ['ray-hit-entities', 'node', ['../kits/test/ray-hit-entities.mjs'], false, here, { noCore: true }],
  ['reset-weapons-regressions', 'node', ['test/reset-weapons-regressions.mjs'], true],
  ['bay-wasm-camera', 'node', ['../games/voxels-world/test/bay-wasm-camera.mjs'], false, here, { noCore: true }],
  ['joints-fine-sectors', 'node', ['test/joints-fine-sectors.mjs'], false, here, { noCore: true }],
  ['wand-look', 'node', ['test/wand-look.mjs'], false, here, { noCore: true }],
  ['regrow-and-warm', 'node', ['../games/voxels-world/test/regrow-and-warm.mjs'], false, here],
  ['gi', 'node', ['test/gi.mjs'], true, here, { noCore: true }],
  ['gi-ground', 'node', ['test/gi-ground.mjs'], true],
  ['gi-mass', 'node', ['test/gi-mass.mjs'], true, here, { noCore: true }],
  ['gi-pane', 'node', ['test/gi-pane.mjs'], false, here, { noCore: true }],
  ['gi-stall', 'node', ['test/gi-stall.mjs'], true],
  ['effects-steam-skid', 'node', ['test/effects-steam-skid.mjs'], false, here, { noCore: true }],
  ['fog-water-rooms', 'node', ['test/fog-water-rooms.mjs'], true],
  ['rooms-gi', 'node', ['test/rooms-gi.mjs'], true],
  ['past-gi-light', 'node', ['test/past-gi-light.mjs'], true],
  ['blast-core', 'node', ['test/blast-core.mjs'], true],
  ['grass-sun-shadow', 'node', ['test/grass-sun-shadow.mjs'], true],
  ['anchor-patterns', 'node', ['test/anchor-patterns.mjs'], true],
]

async function main() {
const VALUE_FLAGS = new Set(['--only', '--base', '--jobs', '--cpu-jobs', '--timeout'])
const BOOL_FLAGS = new Set(['--changed', '--list', '--verbose', '--headed', '--no-draw', '--ci'])
const USAGE = `Usage: node test/all.mjs [--only falls,blast] [--changed [--base <ref>]] [--no-draw] [--ci] [--list [--verbose]] [--jobs 2] [--cpu-jobs 4] [--timeout 600] [--headed]

  --list --verbose       Show mode and any CI exclusion or separate Chromium launch.
  --no-draw --list       Exclude GPU checks. Some remaining checks launch Chromium.
  --ci --list            Exclude CI skips. This alone can include GPU checks.
  --no-draw --ci --list  Intersect both filters. Add --verbose to see browser warnings.

Modes are gpu for drawing checks, ci for non-drawing CI checks and no-draw for other non-drawing checks.`
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0) }
  const eq = a.indexOf('=')
  const flag = eq > 0 ? a.slice(0, eq) : a
  if (BOOL_FLAGS.has(a)) continue
  if (VALUE_FLAGS.has(flag)) {
    if (eq < 0 && process.argv[i + 1] !== undefined && !process.argv[i + 1].startsWith('--')) i++
    continue
  }
  console.error(`unknown option: ${a}\n${USAGE}`)
  process.exit(2)
}

if (has('verbose') && !has('list')) {
  console.error('--verbose requires --list')
  process.exit(2)
}

// Run under a process that holds every turn on the GPU (a wrapper's `quiet`), checks that draw go one at a time: two
// side by side would each take the GPU for its own.
const jobs = hasEveryTurn() ? 1 : Number(arg('jobs', '2'))
const timeoutRaw = has('timeout') ? arg('timeout', null) : null
const cliTimeoutSec = timeoutRaw === null ? null : Number(timeoutRaw)
if (has('timeout') && (!Number.isInteger(cliTimeoutSec) || cliTimeoutSec < 1)) {
  console.error('--timeout takes a whole number of seconds, 1 or more (e.g. --timeout 600)')
  process.exit(2)
}
const DEFAULT_TIMEOUT_SEC = 600
if (hasEveryTurn()) console.log('every turn on the GPU is held for this run: checks that draw go one at a time')
const t0 = Date.now()
let checks = [...ALL_CHECKS]
const only = parseOnly(checks.map((c) => c[0]), has('only'), arg('only', null))
if (only) checks = checks.filter((c) => only.includes(c[0]))

let elsewhere = []
if (has('changed')) {
  const scriptOf = ([name, , args]) => {
    const script = /^(?:\.\.\/(?:kits|games\/voxels-world)\/)?test\/([\w./-]+)\.(?:mjs|ts)$/
    const found = args.find((a) => script.test(a))
    return [name, found ? script.exec(found)[1] : name]
  }
  const picked = pick(checks.map(scriptOf), arg('base', 'origin/main'))
  elsewhere = picked.elsewhere
  // Each by the runner that has it. A name no runner has gets no command: `runners` refuses the script (#3004).
  const stepsOf = (runner) => suiteSteps(runner).filter((step) => step.some((n) => elsewhere.includes(n))).map(([name]) => name)
  if (stepsOf('sf-suite.mjs').length) console.log(`--changed: the SF realm's checks cover it too (npm --prefix engine run sf -- --changed)`)
  const lobby = stepsOf('lobby-suite.mjs')
  if (lobby.length) console.log(`--changed: the lobby's checks cover it too (npm --prefix engine run lobby -- --only ${lobby.join(',')})`)
  const standalone = elsewhere.flatMap((n) => {
    const entry = OUTSIDE_RUNNERS[`${n}.mjs`] ?? OUTSIDE_RUNNERS[`${n}.ts`], path = `${entry?.dir ?? 'engine/test'}/${n}`
    const ext = entry && ['ts', 'mjs'].find((x) => existsSync(join(here, '..', `${path}.${x}`)))
    return ext ? [`node ${path}.${ext}`] : []
  })
  if (standalone.length) console.log(`--changed: standalone checks outside all.mjs also cover it: ${standalone.join(', ')}`)
  checks = checks.filter((c) => picked.run.includes(c[0]))
}
// (A played session: a full or `--changed` run does not take the GPU for it.)
if (!only) {
  const held = checks.filter((c) => c[5]?.byName)
  if (held.length) console.error(`run by name (--only): ${held.map((c) => `${c[0]} (${c[5].byName})`).join('; ')}`)
  checks = checks.filter((c) => !c[5]?.byName)
}
if (has('no-draw')) {
  const excluded = checks.filter((c) => c[3]).map((c) => c[0])
  if (only && excluded.length) {
    console.error(`--only includes drawing check${excluded.length > 1 ? 's' : ''} excluded by --no-draw: ${excluded.join(', ')}`)
    process.exit(2)
  }
  if (has('changed') && excluded.length) {
    console.log(`--no-draw: skipped ${excluded.length} drawing check${excluded.length > 1 ? 's' : ''}: ${excluded.join(', ')}`)
  }
  checks = checks.filter((c) => !c[3])
}
if (has('ci')) {
  const excluded = checks.filter((c) => c[5]?.ciSkip).map((c) => `${c[0]} (${c[5].ciSkip})`)
  if (only && excluded.length) {
    console.error(`--only includes check${excluded.length > 1 ? 's' : ''} skipped in --ci: ${excluded.join('; ')}`)
    process.exit(2)
  }
  if (has('changed') && excluded.length) {
    console.log(`--ci: skipped ${excluded.length} check${excluded.length > 1 ? 's' : ''}: ${excluded.join('; ')}`)
  }
  checks = checks.filter((c) => !c[5]?.ciSkip)
}
if (has('list')) {
  if (has('verbose')) {
    const rows = checks.map(([name, , , draws, , opts]) =>
      [name, draws ? 'gpu' : opts?.ciSkip ? 'no-draw' : 'ci', opts?.browser ? 'launches Chromium' : opts?.ciSkip].filter(Boolean).join('\t'))
    console.log(rows.join('\n') || 'nothing')
  } else {
    console.log(`${has('changed') ? '' : `all ${checks.length}: `}${checks.map((c) => c[0]).join(', ') || 'nothing'}`)
  }
  process.exit(0)
}
if (!checks.length) {
  console.error('FAILED: nothing to run (0 checks selected; a run that ran nothing is not a pass). Use --list to inspect --changed or run checks by name with --only.')
  process.exit(1)
}

const nonDrawing = checks.filter((c) => !c[3]), drawing = checks.filter((c) => c[3])
// A CPU slot of the heavy queue (heavy.ts) counts no GPU memory and holds no GPU turn: what draws there stalls until it
// times out, and keeps the slot from everyone else meanwhile (#3004).
if (process.env.VW_HEAVY_CLASS === 'cpu' && drawing.length) {
  const names = drawing.slice(0, 8).map((c) => c[0]).join(', ') + (drawing.length > 8 ? `, +${drawing.length - 8} more` : '')
  console.error(`FAILED: ${drawing.length} drawing check${drawing.length > 1 ? 's' : ''} selected in a CPU slot (heavy.ts cpu), which holds no GPU turn: ${names}`)
  console.error('Pass --no-draw to run only the CPU checks, or run the drawing checks under: node engine/heavy.ts gpu -- <command>')
  process.exit(2)
}
const needsCore = checks.some((c) => !c[5]?.noCore)
if (needsCore) {
  if (canReuseReleaseCore(here)) {
    console.log('core: keeping up-to-date release page/core.wasm')
  } else {
    const built = spawnSync('npm', ['run', '-s', 'core'], { cwd: here, encoding: 'utf8' })
    if (built.status !== 0) { console.error(built.stdout + built.stderr); console.error('FAILED: the core did not build'); process.exit(1) }
  }
}
const chromeEnv = chromeLaunchEnv(process.env)
const activeChildren = new Set()
const stopChildren = () => {
  for (const c of activeChildren) killProcessTree(c, 'SIGKILL')
  chromeEnv.cleanup()
}
process.on('exit', stopChildren)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { console.error(`all.mjs: got ${sig}, stopping`); stopChildren(); process.exit(130) })
}

let server = null, browser = null, failed = 0, total = 0
const flaked = []
try {
  if (drawing.length) {
    server = await serve()
    browser = await launchChromeServer({ ...CHROME, env: chromeEnv.env })
  }
  const env = browser ? { ...chromeEnv.env, ENGINE_KIT: JSON.stringify({ url: server.url, ws: browser.wsEndpoint() }) } : chromeEnv.env

  const run = async ([name, command, args, draws, cwd = here, opts = {}]) => {
    // What draws waits its turn on the GPU with every other thread's checks (kit.mjs `turn`), and is told it has one. A
    // wait that gives up (it names who held the turns) fails this check, and the run goes on to close what it started.
    let back = () => {}, child = null, lostReason = null, timedOut = false
    const limitSec = cliTimeoutSec ?? opts.timeoutSec ?? DEFAULT_TIMEOUT_SEC
    const onLost = (reason) => {
      lostReason = reason
      console.log(`FAILED ${name.padEnd(8)} ${reason}`)
      killProcessTree(child, 'SIGTERM')
    }
    const turnOpts = opts.maxMs ? { maxMs: opts.maxMs } : {}
    try { if (draws) back = await turn({ mine: false, ...turnOpts, onLost }) } catch (e) { console.log(`FAILED ${name.padEnd(8)} ${e.message}`); return { ok: false, timedOut: false, out: '' } }
    return new Promise((resolve) => {
      const began = Date.now()
      child = spawn(command, args, { cwd, env: draws ? { ...env, ...(back.env ?? { ENGINE_TURN: '1' }) } : env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      activeChildren.add(child)
      let out = '', killTimer = null
      const timer = setTimeout(() => {
        timedOut = true
        lostReason = `timed out after ${limitSec} s (adjust with --timeout <seconds>)`
        killProcessTree(child, 'SIGTERM')
        killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 5000)
        killTimer.unref()
      }, limitSec * 1000)
      timer.unref()
      child.stdout.on('data', (d) => { out += d })
      child.stderr.on('data', (d) => { out += d })
      child.on('exit', (code) => {
        clearTimeout(timer)
        if (killTimer) clearTimeout(killTimer)
        activeChildren.delete(child)
        killProcessTree(child, 'SIGKILL')
        const ok = code === 0 && !lostReason && !timedOut
        console.log(`${ok ? 'ok    ' : 'FAILED'} ${name.padEnd(8)} ${((Date.now() - began) / 1000).toFixed(0)} s${timedOut ? ` (timed out after ${limitSec} s)` : ''}`)
        if (!ok) {
          if (lostReason) out += `\n${lostReason}\n`
          console.log(out.split('\n').slice(-40).map((l) => `    ${l}`).join('\n'))
          // All of what it said is kept: a check that fails beside the others and passes alone leaves nothing else to go on.
          const kept = join(tmpdir(), `engine-check-${name}-${Date.now()}.log`)
          writeFileSync(kept, out)
          console.log(`    all of it: ${kept}`)
        }
        back()
        resolve({ ok, timedOut, out })
      })
    })
  }
  // What does not draw runs in a bounded CPU pool beside what draws (spawning 50+ checks at once starves CPU-timed
  // checks like music, traffic-ai and local servers); what draws takes GPU turns, a few at a time.
  const cpuJobs = Math.max(2, Math.min(4, Number(arg('cpu-jobs', '4'))))
  let nextCpu = 0, next = 0
  const cpuLane = async () => { const mine = []; while (nextCpu < nonDrawing.length) { const i = nextCpu++; mine.push([i, await run(nonDrawing[i])]) } return mine }
  const lane = async () => { const mine = []; while (next < drawing.length) { const i = next++; mine.push([i, await run(drawing[i])]) } return mine }
  const [nonDrawResults, lanes] = await Promise.all([
    Promise.all(Array.from({ length: Math.min(cpuJobs, nonDrawing.length) }, cpuLane)).then((r) => r.flat().sort((a, b) => a[0] - b[0]).map((x) => x[1])),
    Promise.all(Array.from({ length: Math.min(jobs, drawing.length) }, lane)).then((r) => r.flat().sort((a, b) => a[0] - b[0]).map((x) => x[1])),
  ])
  // When `core` fails solely on wall-clock timing assertions in `--lib`, rerun only those timing tests once alone with
  // `--test-threads=1` (and pinned to P-cores on Linux hybrid CPUs), then run the skipped `--test '*'` and `--doc`
  // targets so an integration-test or doc-test failure can never hide behind a `--lib` timing flake (#431, #374).
  const coreIdx = nonDrawing.findIndex((c) => c[0] === 'core')
  if (coreIdx >= 0 && !nonDrawResults[coreIdx].ok && !nonDrawResults[coreIdx].timedOut) {
    const timingOnly = coreTimingFailures(nonDrawResults[coreIdx].out)
    if (timingOnly) {
      const coreCwd = nonDrawing[coreIdx][4] ?? here
      const coreOpts = nonDrawing[coreIdx][5] ?? {}
      const pcores = performanceCpuList()
      const rerunCmd = pcores ? 'taskset' : 'cargo'
      const rerunArgs = [
        ...(pcores ? ['-c', pcores, 'cargo'] : []),
        'test', '--release', '--lib', '--quiet', '--', '--test-threads=1', '--exact', ...timingOnly,
      ]
      console.log(`again, alone (timing, --test-threads=1${pcores ? `, P-cores ${pcores}` : ''}): core [${timingOnly.join(', ')}]`)
      const timingRetry = await run(['core-timing', rerunCmd, rerunArgs, false, coreCwd, coreOpts])
      if (timingRetry.ok && !coreRerunPassed(timingRetry.out, timingOnly.length)) {
        console.log(`FAILED core-timing: rerun exited 0 without passing all ${timingOnly.length} failed timing test(s)`)
      } else if (timingRetry.ok) {
        const testsDir = join(coreCwd, 'tests')
        const hasIntegration = existsSync(testsDir) && readdirSync(testsDir).some((f) => f.endsWith('.rs'))
        const intRes = hasIntegration ? await run(['core-int', 'cargo', ['test', '--release', '--quiet', '--test', '*'], false, coreCwd, coreOpts]) : { ok: true, timedOut: false, out: '' }
        const docRes = intRes.ok ? await run(['core-doc', 'cargo', ['test', '--release', '--quiet', '--doc'], false, coreCwd, coreOpts]) : { ok: false, timedOut: false, out: '' }
        if (intRes.ok && docRes.ok) {
          nonDrawResults[coreIdx] = { ok: true, timedOut: false, out: timingRetry.out }
          flaked.push('core')
        }
      }
    }
  }
  // A check that draws and failed beside others is run once more with the GPU to itself: some of them time things.
  for (const [i, res] of lanes.entries()) {
    if (res.ok || res.timedOut) continue
    console.log(`again, alone: ${drawing[i][0]}`)
    const retry = await run(drawing[i])
    lanes[i] = retry
    if (retry.ok) flaked.push(drawing[i][0])
  }
  const all = [...nonDrawResults, ...lanes]
  total = all.length
  failed = all.filter((r) => !r.ok).length
} finally {
  if (browser) await browser.close().catch(() => {})
  if (server) server.stop()
  chromeEnv.cleanup()
}
const flakeNote = flaked.length ? ` (${flaked.length} flaked beside others, passed alone: ${flaked.join(', ')})` : ''
console.log(`${failed ? `FAILED: ${failed} of ${total}` : `all ${total} ok`}${flakeNote} in ${((Date.now() - t0) / 1000).toFixed(0)} s`)
process.exit(failed ? 1 : 0)
}

if (import.meta.main) await main()
