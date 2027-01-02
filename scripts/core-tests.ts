#!/usr/bin/env node
// Runs one shard of engine/core's unit tests, as CI's engine-core matrix does:
//   node scripts/core-tests.ts --shard 2/8
// Every test runs twice: as it is, and with every origin shifted (PROBE_SHIFT=37,-23, #350). Each
// (test, pass) pair goes to exactly one shard. Every shard lists the tests from the compiled binary and
// works out the same split. The wall-clock tests in CORE_TIMING_TESTS run alone afterwards, one at a time.
// Build first with `cargo test --locked --lib --no-run` in engine/core, using the same profile settings.
import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { CORE_TIMING_TESTS } from '../engine/test/kit.mjs'

export const SHIFT = '37,-23'

// Seconds each test of a second or more took alone on four cores (December 4, 2026, --report-time with
// --test-threads=1 under taskset -c 0-3). Only the balance between shards depends on these; a test not named
// here counts as DEFAULT_WEIGHT.
export const WEIGHTS: Record<string, number> = {
  'bodies::tests::cleaving::cleave_cuts_through_a_filled_building_on_a_tablet': 21.9,
  'bodies::tests::sculpture::nor_does_it_on_a_phone': 19.2,
  'bodies::tests::sculpture::nothing_of_a_monument_wider_than_the_support_box_hangs_once_its_legs_are_gone': 15,
  'bodies::tests::sculpture::a_monument_that_lost_the_end_of_an_arm_stands': 10,
  'bodies::tests::sculpture::nothing_hangs_where_a_monument_blown_to_bits_burns_on': 15,
  'bodies::tests::resting::a_masonry_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands': 19.8,
  'bodies::tests::resting::a_wood_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands': 16.2,
  'support::tests::one_charge_brings_down_nothing_it_did_not_reach': 10.5,
  'support::tests::the_untouched_city_is_at_rest': 9.9,
  'tests::any_numbers_are_edits_that_do_no_harm': 7.6,
  'bodies::tests::cleaving::cleave_skyscraper_cascades_smoothly': 6.8,
  'support::tests::what_grows_by_the_sea_is_at_rest': 6.6,
  'support::tests::open_country_is_at_rest': 5.7,
  'support::tests::what_grows_on_the_reefs_is_at_rest': 4.9,
  'bodies::tests::resting::a_sector_asked_for_after_thousands_is_read': 4.8,
  'bodies::tests::cleaving::cleave_cuts_through_what_it_was_drawn_across': 4.2,
  'bodies::tests::streaming::sf_like_bay_barrage_profile_and_worst_step': 3,
  'bodies::tests::cleaving::cleave_cuts_through_a_filled_building_on_a_desktop': 2.9,
  'bay::tests::bay_diagonal_edge_cleared_by_center_run': 2.2,
  'bodies::living::tests::light_throttle_moves_from_standstill_and_more_throttle_never_goes_less_far': 1.4,
  'support::tests::what_grows_on_the_sea_floor_is_at_rest': 1.2,
  'bodies::tests::resting::what_the_solver_keeps_is_the_world': 1.2,
  'bodies::tests::clocks::cleave_gather_runs_on_wall_clock_under_slow_motion': 1.1,
  'tests::phone_ground_edits_prunes_distant_runs_and_preserves_balls_and_nearby': 1.1,
  'bodies::tests::streaming::release_latency_follows_world_time_at_low_frame_rates_and_bounds_queue': 1,

}
export const DEFAULT_WEIGHT = 0.1
// Tests that return immediately under PROBE_SHIFT (engine/core/src/bodies/tests/resting.rs): their shifted
// runs take ~0 s, so do not charge their unshifted weight against a shard.
export const SHIFTED_SKIP = new Set([
  'bodies::tests::resting::a_masonry_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands',
  'bodies::tests::resting::a_wood_house_with_its_walls_charged_comes_down_and_the_one_two_doors_off_stands',
])

/** Test names from `<binary> --list --format terse` output ("name: test" lines). */
export function parseList(out: string): string[] {
  const names: string[] = []
  for (const line of out.split('\n')) {
    const m = /^(\S+): test$/.exec(line.trim())
    if (m) names.push(m[1])
  }
  return names
}

/** One test in one pass: as it is, or with every origin shifted. */
export interface Unit { name: string; shifted: boolean }

/**
 * Splits every (test, pass) pair over `count` shards: heaviest first, each to the lightest shard so
 * far, ties to the lower shard. Same names in, same split out, whatever order the names came in.
 * Returns one array per shard of { name, shifted }.
 */
export function split(names: readonly string[], count: number, weights = WEIGHTS, shiftedSkip: ReadonlySet<string> = SHIFTED_SKIP): Unit[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a positive integer, not ${count}`)
  const weight = (name: string, shifted: boolean) => (shifted && shiftedSkip.has(name) ? DEFAULT_WEIGHT : weights[name] ?? DEFAULT_WEIGHT)
  const units = [...new Set(names)].sort().flatMap((name) => [false, true].map((shifted) => ({ name, shifted, w: weight(name, shifted) })))
  units.sort((a, b) => b.w - a.w || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || Number(a.shifted) - Number(b.shifted))
  const shards = Array.from({ length: count }, (): { load: number; units: Unit[] } => ({ load: 0, units: [] }))
  for (const u of units) {
    let best = 0
    for (let i = 1; i < count; i++) if (shards[i].load < shards[best].load) best = i
    shards[best].load += u.w
    shards[best].units.push({ name: u.name, shifted: u.shifted })
  }
  return shards.map((s) => s.units)
}

/** What libtest says of a run: whether it was ok, and how many tests went each way. */
export interface TestCounts { ok: boolean; passed: number; failed: number; ignored: number; measured: number; filtered: number }

/** The one `test result:` line of a libtest run, as numbers, or null when there is not exactly one. */
export function parseResult(out: string): TestCounts | null {
  const all = [...out.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;/gm)]
  if (all.length !== 1) return null
  const [, status, passed, failed, ignored, measured, filtered] = all[0]
  return { ok: status === 'ok', passed: +passed, failed: +failed, ignored: +ignored, measured: +measured, filtered: +filtered }
}

/** Whether a run of `expected` named tests ran every one of them and none failed. */
export function runProblem(result: TestCounts | null, expected: number): string | null {
  if (!result) return 'no single "test result:" line'
  if (!result.ok || result.failed) return `${result.failed} failed`
  if (result.passed + result.ignored !== expected) return `${result.passed} passed and ${result.ignored} ignored, but ${expected} were asked for`
  return null
}

/** What is read of a line that cargo prints with --message-format=json. */
interface CargoSaid { reason: string; profile?: { test: boolean }; executable?: string | null }

function testBinary(core: string): string {
  const out = execFileSync('cargo', ['test', '--locked', '--lib', '--no-run', '--message-format=json'], { cwd: core, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20 })
  const exes = out.split('\n').filter(Boolean).map((l): CargoSaid => JSON.parse(l)).filter((m) => m.reason === 'compiler-artifact' && m.profile?.test && m.executable).map((m) => m.executable!)
  if (exes.length !== 1) throw new Error(`expected one lib test binary, found ${exes.length}`)
  return exes[0]
}

function run(bin: string, core: string, names: readonly string[], { shifted, alone }: { shifted: boolean; alone: boolean }) {
  const label = `${shifted ? 'shifted' : 'as is'}${alone ? ', timing, one at a time' : ''}`
  if (!names.length) return null
  const args = ['--exact', ...(alone ? ['--test-threads=1'] : []), ...names]
  const env = { ...process.env }
  if (shifted) env.PROBE_SHIFT = SHIFT
  else delete env.PROBE_SHIFT
  const began = Date.now()
  console.log(`\n== ${names.length} tests (${label})`)
  const r = spawnSync(bin, args, { cwd: core, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 << 20 })
  process.stdout.write(r.stdout)
  process.stderr.write(r.stderr)
  const problem = r.error ? String(r.error) : r.status !== 0 ? `exit ${r.status ?? r.signal}; ${runProblem(parseResult(r.stdout), names.length) ?? 'see above'}` : runProblem(parseResult(r.stdout), names.length)
  console.log(`== ${label}: ${problem ?? 'ok'} in ${((Date.now() - began) / 1000).toFixed(1)} s`)
  return problem && `${label}: ${problem}`
}

function main() {
  const { values } = parseArgs({ options: { shard: { type: 'string', default: '1/1' }, list: { type: 'boolean', default: false }, bin: { type: 'string' } } })
  const m = /^(\d+)\/(\d+)$/.exec(values.shard)
  if (!m || +m[1] < 1 || +m[1] > +m[2]) throw new Error(`--shard wants i/n with 1 <= i <= n, not ${values.shard}`)
  const [index, count] = [+m[1], +m[2]]
  const core = join(dirname(fileURLToPath(import.meta.url)), '..', 'engine', 'core')
  const bin = values.bin ? resolve(values.bin) : testBinary(core)
  const names = parseList(execFileSync(bin, ['--list', '--format', 'terse'], { cwd: core, encoding: 'utf8' }))
  if (names.length === 0) throw new Error('the test binary listed no tests')
  const mine = split(names, count)[index - 1]
  console.log(`shard ${index}/${count}: ${mine.length} of ${names.length * 2} runs (${names.length} tests, as is and shifted)`)
  if (values.list) {
    for (const u of mine) console.log(`${u.shifted ? 'shifted' : 'as is  '} ${u.name}`)
    return
  }
  const problems: (string | null)[] = []
  for (const shifted of [false, true]) {
    const these = mine.filter((u) => u.shifted === shifted).map((u) => u.name)
    problems.push(run(bin, core, these.filter((n) => !CORE_TIMING_TESTS.has(n)), { shifted, alone: false }))
    problems.push(run(bin, core, these.filter((n) => CORE_TIMING_TESTS.has(n)), { shifted, alone: true }))
  }
  const failed = problems.filter(Boolean)
  if (failed.length) {
    console.error(`\nshard ${index}/${count} FAILED:\n  ${failed.join('\n  ')}`)
    process.exit(1)
  }
  console.log(`\nshard ${index}/${count}: all ${mine.length} runs passed or were ignored`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
