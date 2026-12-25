// The camera, the plan and the adding up of `house_render_judge.mjs`, on the CPU (#2580). No browser.
//   node --test engine/bay/test_house_render_judge.mjs
// Two tests need what this machine may not have and say so when they skip: the private views, and Python with numpy.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { camera } from '../probe/gpu.ts'
import { cappedVerticalFovDeg } from '../page/fov.ts'
import { cameraProblem, drawView, drawnOff, engineCamera, facing, frontMiddle, options, privateFolder, projectCells, renderPlan, scorecard, scorecardMarkdown, sunReady } from './house_render_judge.mjs'

const JUDGE = fileURLToPath(new URL('./house_render_judge.mjs', import.meta.url))
const CLAY = join(homedir(), '.village/ws4/views/clay_powell/views-manifest.json')
const VENV = join(homedir(), '.village/engine/bay/venv/bin/python')
const near = (got, want, by, what) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= by, `${what}: ${got} is not ${want}`))

/** A wall 10 m wide and 9 m tall that looks along `normal` (x, z), its picture running from -0.5 to 10.5 m. */
const wall = (normal, origin = [0, 0]) => ({ origin_m: origin, normal, right: [normal[1], -normal[0]], width_m: 10, picture_low_m: -0.5, picture_high_m: 10.5 })
/** The pose of an eye `away` metres out from the middle of such a wall, `aside` metres along it. */
function pose(plane, away = 12, aside = 0) {
  const [x, y, z] = frontMiddle(plane).map((v) => v / 10), eye = [x + plane.normal[0] * away + plane.right[0] * aside, 2.5, z + plane.normal[1] * away + plane.right[1] * aside]
  const d = [x - eye[0], y - eye[1], z - eye[2]], deg = 180 / Math.PI
  return { x_m: eye[0], y_m: eye[1], z_m: eye[2], yaw_deg: Math.atan2(d[0], -d[2]) * deg, pitch_deg: Math.atan2(d[1], Math.hypot(d[0], d[2])) * deg, fov_deg: 60, width: 600, height: 480 }
}
const view = (name, plane, more = {}) => ({ name, doubtful: false, role: 'fit', pose: pose(plane), slip_px: { context: 0, rectified: 0 }, ...more })
const building = (id, ...fronts) => ({ id, neighbourhood: 'Made up', fronts: fronts.map((f, k) => ({ front: k, primary: k === 0, ...f })) })
function manifest() {
  const south = wall([0, 1]), east = wall([1, 0], [40, 40])
  return {
    version: 1, split: 'made_up', release: 'a'.repeat(64), eye_above_ground_m: 2.5, buildings: [
      building('one', { plane: south, views: [view('one-0-0', south), view('one-0-1', south, { pose: pose(south, 9, 6) })] }),
      building('none', { views: [] }),
      building('two', { plane: east, views: [view('two-0-0', east, { doubtful: true })] }),
      building('three', { plane: east, views: [view('three-0-0', east)] }),
    ],
  }
}
const scored = (name, shares) => {
  const list = Object.values(shares), dominant = Object.keys(shares).reduce((a, b) => (shares[a] >= shares[b] ? a : b))
  return { name, rectified: { status: 'scored', weakness: Math.sqrt(list.reduce((a, s) => a + s * s, 0) / list.length), shares, dominant, slid_px: [0, 0] }, context: { weakness: 0.5 } }
}
const folder = (t) => { const dir = mkdtempSync(join(tmpdir(), 'judge-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir }
const run = (...args) => spawnSync(process.execPath, [JUDGE, ...args], { encoding: 'utf8' })

test('yaw 0 looks north, 90 east, and a positive pitch looks up', () => {
  const at = { x_m: 1, y_m: 2, z_m: 3, fov_deg: 90, width: 100, height: 100 }
  for (const [yaw, pitch, way] of [[0, 0, [0, 0, -1]], [90, 0, [1, 0, 0]], [180, 0, [0, 0, 1]], [-90, 0, [-1, 0, 0]], [0, 45, [0, Math.SQRT1_2, -Math.SQRT1_2]]]) {
    near(engineCamera({ ...at, yaw_deg: yaw, pitch_deg: pitch }).forward, way, 1e-12, `yaw ${yaw}, pitch ${pitch}`)
  }
  assert.deepEqual(engineCamera({ ...at, yaw_deg: 0, pitch_deg: 0 }).eyeCells, [10, 20, 30])
})

test("the frame is the engine's own camera, looking from the pose at the same point", () => {
  for (const normal of [[0, 1], [1, 0], [-0.6, 0.8], [0.28, -0.96]]) {
    const plane = wall(normal, [51845, 66887]), p = pose(plane, 14, 5), c = engineCamera(p), own = camera(c.eyeCells, frontMiddle(plane), p.fov_deg)
    for (const k of ['forward', 'right', 'up']) near(c[k], own[k], 1e-9, k)
    assert.ok(Math.abs(c.tanHalf - own.tanHalf) < 1e-12)
    near(projectCells(c, frontMiddle(plane)), [300, 240], 1e-6, 'the middle of the front')
  }
})

test('the lens is the angle from top to bottom, and up to 16:9 the page keeps it', () => {
  const plane = wall([0, 1]), p = pose(plane), c = engineCamera(p), up = c.eyeCells.map((v, i) => v + 100 * (c.forward[i] + c.tanHalf * c.up[i]))
  near(projectCells(c, up), [300, 0], 1e-6, 'half a lens up')
  assert.equal(cappedVerticalFovDeg(60, 768 / 432).toFixed(9), '60.000000000')
  assert.equal(cameraProblem({ ...p, width: 768, height: 432 }, plane), null)
  assert.match(cameraProblem({ ...p, width: 769, height: 432 }, plane), /wider than 16:9/)
})

test('a camera that looks away, aside or nowhere is a problem', () => {
  const plane = wall([0, 1]), p = pose(plane)
  assert.equal(cameraProblem(p, plane), null)
  assert.match(cameraProblem({ ...p, yaw_deg: p.yaw_deg + 180 }, plane), /does not look at the wall/)
  assert.match(cameraProblem({ ...p, pitch_deg: -p.pitch_deg - 5 }, plane), /not in the middle/)
  assert.match(cameraProblem({ ...p, yaw_deg: p.yaw_deg + 20 }, plane), /not in the middle/)
  assert.match(cameraProblem({ ...p, y_m: null }, plane), /no y_m/)
})

test('every real Clay and Powell camera looks at its own front', { skip: !existsSync(CLAY) && `no ${CLAY}` }, () => {
  const all = JSON.parse(readFileSync(CLAY, 'utf8')), rows = all.buildings.flatMap((b) => b.fronts.flatMap((f) => f.views.map((v) => ({ v, plane: f.plane }))))
  assert.ok(rows.length >= 20)
  for (const { v, plane } of rows) {
    const c = engineCamera(v.pose)
    assert.equal(cameraProblem(v.pose, plane), null, v.name)
    assert.ok(Math.abs(facing(c, plane) / Math.cos((v.pose.pitch_deg * Math.PI) / 180) + v.facing_cos) < 0.01, `${v.name}: the manifest's own cosine`)
  }
  for (const name of ['bf49968d2dc3e8df-0-0', 'bf78be8d410708f0-0-0']) {
    const { v, plane } = rows.find((r) => r.v.name === name)
    assert.ok(facing(engineCamera(v.pose), plane) < -0.5, name)
  }
})

test('the plan is in the manifest\'s order, and says what each option leaves out', () => {
  const names = (o) => renderPlan(manifest(), o).views.map((v) => v.name)
  assert.deepEqual(names(), ['one-0-0', 'one-0-1', 'two-0-0', 'three-0-0'])
  assert.deepEqual(names({ limit: 2 }), ['one-0-0', 'one-0-1', 'two-0-0'])
  assert.deepEqual(names({ building: 'three' }), ['three-0-0'])
  assert.deepEqual(names({ skipDoubtful: true }), ['one-0-0', 'one-0-1', 'three-0-0'])
  assert.deepEqual(names({ skipDoubtful: true, limit: 2 }), ['one-0-0', 'one-0-1', 'three-0-0'], 'a building left with no view is not counted')
  assert.equal(renderPlan(manifest(), { skipDoubtful: true }).counts.doubtful_skipped, 1)
  assert.throws(() => renderPlan(manifest(), { building: 'four' }), /no building four/)
  const query = new URLSearchParams(renderPlan(manifest(), { hour: 9.5, rain: 0.8 }).views[0].query)
  assert.deepEqual([query.get('hour'), query.get('rain'), query.get('fov'), query.get('at').split(',').length, query.get('look').split(',').length], ['9.5', '0.8', '60', 3, 2])
})

test('--dry-run writes the same plan every time, starts nothing and refuses a folder of a repository', (t) => {
  const dir = folder(t), file = join(dir, 'views-manifest.json'), out = join(dir, 'out'), plan = join(out, 'render-plan.json')
  writeFileSync(file, JSON.stringify(manifest()))
  const first = run('--manifest', file, '--out', out, '--dry-run'), bytes = readFileSync(plan, 'utf8')
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /4 views of 3 buildings, 1 doubtful/)
  assert.match(first.stdout, /two-0-0 \[doubtful\]/)
  assert.equal(run('--manifest', file, '--out', out, '--dry-run').status, 0)
  assert.equal(readFileSync(plan, 'utf8'), bytes)
  assert.ok(!existsSync(join(out, 'renders')))
  const bad = manifest()
  bad.buildings[0].fronts[0].views[0].pose.yaw_deg += 180
  writeFileSync(file, JSON.stringify(bad))
  const away = run('--manifest', file, '--out', out, '--dry-run')
  assert.equal(away.status, 1)
  assert.match(away.stdout, /one-0-0: the camera does not look at the wall/)
  assert.throws(() => privateFolder(fileURLToPath(new URL('./judge', import.meta.url))), /inside a git repository/)
  assert.throws(() => options(['--manifest', file, '--out', out, '--hour', 'noon']), /--hour takes/)
  assert.throws(() => options(['--manifest', file, '--out', out, '--dry-run', '--score-only']), /two different runs/)
})

test('buildings rank worst first on trusted views, and doubtful or missing ones stand apart', () => {
  const plan = renderPlan(manifest()), scores = [
    scored('one-0-0', { colour_delta_e: 0.2, geometry_edges: 0.4 }), scored('one-0-1', { colour_delta_e: 0.4, geometry_edges: 0.2, roofline_mismatch: 0.9 }),
    scored('two-0-0', { colour_delta_e: 1, geometry_edges: 1 }), scored('three-0-0', { colour_delta_e: 0.9, geometry_edges: 0.8 }),
  ]
  const card = scorecard(plan, scores)
  assert.deepEqual(card.buildings.map((b) => [b.rank, b.id, b.dominant]), [[1, 'three', 'colour_delta_e'], [2, 'one', 'roofline_mismatch']])
  assert.ok(card.buildings[0].weakness > card.buildings[1].weakness)
  assert.deepEqual(card.buildings[1].shares, { colour_delta_e: 0.3, geometry_edges: 0.3, roofline_mismatch: 0.9 })
  assert.deepEqual(card.buildings[1].views.map((v) => v.name), ['one-0-1', 'one-0-0'])
  assert.deepEqual(card.doubtful.map((v) => v.name), ['two-0-0'])
  assert.deepEqual(card.axes.map((a) => [a.axis, a.buildings, a.dominant_in]), [['roofline_mismatch', 1, 1], ['colour_delta_e', 2, 1], ['geometry_edges', 2, 0]])
  assert.deepEqual(card, scorecard(plan, scores.toReversed()), 'the order of the scores does not matter')

  const part = scorecard(plan, [scores[0], { name: 'three-0-0', rectified: { status: 'abstained', reason: 'blank_render' } }], { 'one-0-1': 'capture_failed' })
  assert.deepEqual(part.buildings.map((b) => b.id), ['one'])
  assert.deepEqual(part.unscored.map((v) => [v.name, v.reason]), [['one-0-1', 'capture_failed'], ['two-0-0', 'no_render'], ['three-0-0', 'blank_render']])
  const text = scorecardMarkdown(card)
  assert.ok(text.indexOf('`three`') < text.indexOf('`one`') && text.indexOf('`one`') < text.indexOf('Doubtful views'))
  assert.match(scorecardMarkdown(card, 1), /1 better buildings are in scorecard.json/)
})

test('--score-only without a single render says so and needs no Python', (t) => {
  const dir = folder(t), file = join(dir, 'views-manifest.json'), out = join(dir, 'out')
  writeFileSync(file, JSON.stringify(manifest()))
  const ran = run('--manifest', file, '--out', out, '--score-only', '--python', '/no/such/python')
  assert.equal(ran.status, 0, ran.stderr)
  const card = JSON.parse(readFileSync(join(out, 'scorecard.json'), 'utf8'))
  assert.deepEqual([card.counts.scored, card.counts.unscored, card.weakness], [0, 4, null])
  assert.match(readFileSync(join(out, 'scorecard.md'), 'utf8'), /\| no_render \| 4 \|/)
})

const python = [process.env.PYTHON, VENV].find((p) => p && existsSync(p))
test('--score-only scores what is there with house_views.py and leaves out a render of another camera', { skip: !python && 'no Python with numpy, pillow and shapely (set PYTHON)' }, (t) => {
  const dir = folder(t), file = join(dir, 'views-manifest.json'), out = join(dir, 'out'), all = manifest(), renders = join(out, 'renders')
  mkdirSync(join(dir, 'crops'), { recursive: true })
  mkdirSync(renders, { recursive: true })
  const views = all.buildings.flatMap((b) => b.fronts.flatMap((f) => f.views))
  for (const v of views) v.files = Object.fromEntries(['rectified', 'rectified_mask', 'context', 'context_mask'].map((k) => [k, `crops/${v.name}-${k}.png`]))
  writeFileSync(file, JSON.stringify(all))
  // Each photograph is a painted wall seen by the view's own camera. `one` is rendered as it is, `three` in another colour.
  const paint = spawnSync(python, ['-c', `
import json, sys
import numpy as np
from PIL import Image
import house_views as hv
folder, renders = sys.argv[1:]
def wall(u, y, tint):
    window = (np.abs(u % 2.5 - 1.25) < 0.5) & (np.abs(y % 3 - 1.7) < 0.7)
    on = (u >= 0) & (u <= 10) & (y >= 0) & (y <= 9)
    return np.where(on[..., None], np.where(window[..., None], (50, 55, 70), tint), (120, 170, 230)).astype("u1")
for b in json.load(open(folder + "/views-manifest.json"))["buildings"]:
    for f in b["fronts"]:
        for v in f["views"]:
            plane, pose = f["plane"], v["pose"]
            normal, right = (np.array([plane[k][0], 0, plane[k][1]]) for k in ("normal", "right"))
            eye = np.array([pose["x_m"], pose["y_m"], pose["z_m"]]) - (plane["origin_m"][0], 0, plane["origin_m"][1])
            rays = hv.pose_rays(pose)
            hit = eye + rays * (-(eye @ normal) / (rays @ normal))[..., None]
            u, y = np.meshgrid((np.arange(400) + .5) / 40, 10.5 - (np.arange(440) + .5) / 40)
            brick = (190, 90, 70)
            put = lambda kind, a: Image.fromarray(a).save(folder + "/" + v["files"][kind])
            put("rectified", wall(u, y, brick)); put("rectified_mask", ((y > 0) & (y < 9)).astype("u1") * 255)
            hu = hit @ right
            put("context", wall(hu, hit[..., 1], brick)); put("context_mask", ((hu > 0) & (hu < 10) & (hit[..., 1] > 0) & (hit[..., 1] < 9)).astype("u1") * 255)
            Image.fromarray(wall(hu, hit[..., 1], (80, 150, 90) if b["id"] == "three" else brick)).save(renders + "/" + v["name"] + ".png")
`, dir, renders], { encoding: 'utf8', env: { ...process.env, PYTHONPATH: fileURLToPath(new URL('.', import.meta.url)), PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(paint.status, 0, paint.stderr)
  writeFileSync(join(renders, 'one-0-1.json'), JSON.stringify({ pose: { ...views[1].pose, yaw_deg: 1 } }))
  const ran = run('--manifest', file, '--out', out, '--score-only', '--python', python)
  assert.equal(ran.status, 0, ran.stderr)
  const card = JSON.parse(readFileSync(join(out, 'scorecard.json'), 'utf8'))
  assert.deepEqual(card.buildings.map((b) => b.id), ['three', 'one'])
  assert.equal(card.buildings[0].dominant, 'colour_delta_e')
  assert.ok(card.buildings[1].weakness < 0.05 && card.buildings[0].weakness > 0.3, JSON.stringify(card.buildings.map((b) => b.weakness)))
  assert.deepEqual(card.doubtful.map((v) => v.name), ['two-0-0'])
  assert.deepEqual(card.unscored.map((v) => [v.name, v.reason]), [['one-0-1', 'render_of_another_pose']])
})

test('a frame drawn from another place, way, lens, size or hour is refused', () => {
  const [v] = renderPlan(manifest()).views, want = { eye: v.engine.eye_cells, forward: v.engine.forward, fov: v.engine.fov, viewport: v.engine.viewport, hour: 13 }
  const live = { eye: [...want.eye], forward: [...want.forward], fov: 60, canvas: [600, 480], scale: 1, hour: 13, ground_m: 0 }
  assert.equal(drawnOff(live, want), null)
  for (const [change, says] of [[{ eye: [0, 0, 0] }, /the eye is at/], [{ forward: [0, 0, 1] }, /looks along/], [{ fov: 70 }, /the lens/], [{ canvas: [512, 410] }, /drew 512x410/], [{ scale: 0.25 }, /at scale/], [{ hour: 18 }, /it is 18 h/], [{ ground_m: 3 }, /under the ground/]]) {
    assert.match(drawnOff({ ...live, ...change }, want), says)
  }
})

test('sun settle wait ignores non-zero engine.dropping and never uses kit still()', async (t) => {
  const source = readFileSync(JUDGE, 'utf8').replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')
  assert.doesNotMatch(source, /\bstill\s*\(/, 'house_render_judge must not call still()')
  assert.doesNotMatch(source, /\bimport\b[^;\n]*kit\.mjs[^;\n]*\bstill\b|\bstill\b[^;\n]*kit\.mjs/, 'house_render_judge must not import still from kit.mjs')
  assert.doesNotMatch(source, /\.dropping\b/, 'house_render_judge must not gate on engine.dropping')

  const settled = (over = {}) => ({
    world: { stats: { wanted: 0, stale: 0, ready: 12, ...over.stats } },
    settling: over.settling ?? false,
    dropping: over.dropping ?? 48,
    march: { glassReady: true, sun: { undrawn: 0, spoiled: 0, ...over.sun } },
    far: { whole: true },
  })
  assert.equal(sunReady(settled()), true, 'non-zero dropping must not block sunReady')
  for (const bad of [{ stats: { wanted: 1 } }, { stats: { stale: 1 } }, { stats: { ready: 0 } }, { settling: true }, { sun: { undrawn: 1 } }, { sun: { spoiled: 1 } }]) {
    assert.equal(sunReady(settled(bad)), false, JSON.stringify(bad))
  }

  // Serialized as Playwright runs it (`waitForFunction(sunReady, null)`), `sunReady` reads `globalThis.engine` and resolves with dropping === 48.
  const [v] = renderPlan(manifest()).views
  const prevEngine = globalThis.engine, prevDocument = globalThis.document, prevRaf = globalThis.requestAnimationFrame, prevSince = globalThis.__judgeSince
  t.after(() => {
    globalThis.engine = prevEngine
    globalThis.document = prevDocument
    globalThis.requestAnimationFrame = prevRaf
    globalThis.__judgeSince = prevSince
  })
  const engine = {
    ...settled({ sun: { undrawn: 2, spoiled: 0 } }),
    scale: 1,
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 },
    fov: 60,
    hour: 13,
    fog: 0,
    rain: 0,
    off: new Set(),
    realmControls: { sky: { set() {} } },
    gi: { enabled: true, active: true, reset() {} },
    taa: { reset() {} },
    restir: { reset() {} },
    tiles: { tally: { failed: 0 } },
    ground: () => 0,
    view: () => ({ eye: v.engine.eye_cells, forward: v.engine.forward, tanHalf: Math.tan((v.engine.fov * Math.PI) / 360) }),
  }
  globalThis.engine = engine
  globalThis.document = { querySelector: () => ({ width: v.engine.viewport.width, height: v.engine.viewport.height }) }
  globalThis.requestAnimationFrame = (cb) => { queueMicrotask(cb); return 1 }

  const waits = []
  const page = {
    setViewportSize: async () => {},
    evaluate: async (fn, arg) => fn(arg),
    waitForFunction: async (fn, arg) => {
      // Run the serialized function source as Playwright does in the browser.
      const runInPage = new Function('arg', `return (${fn.toString()})(arg)`)
      waits.push(fn.name || 'anonymous')
      if (fn === sunReady) {
        assert.equal(runInPage(arg), false, 'sun wait must block while sun maps are undrawn')
        engine.march.sun.undrawn = 0
        engine.march.sun.spoiled = 1
        assert.equal(runInPage(arg), false, 'sun wait must block while sun maps are spoiled')
        engine.march.sun.spoiled = 0
        assert.equal(engine.dropping, 48)
        assert.equal(runInPage(arg), true, 'sun wait must pass with dropping === 48 once sun maps settle')
        return
      }
      if (!runInPage(arg) && globalThis.__judgeSince !== undefined) {
        globalThis.__judgeSince -= 1500
      }
      assert.equal(Boolean(runInPage(arg)), true)
    },
  }
  const live = await drawView(page, v, { hour: 13, rain: 0 }, { frames: 2 })
  assert.equal(live.scale, 1)
  assert.ok(waits.includes('sunReady'), 'daytime drawView must run sunReady wait')

  waits.length = 0
  await drawView(page, v, { hour: 22, rain: 0 }, { frames: 2 })
  assert.ok(!waits.includes('sunReady'), 'nighttime drawView skips sunReady wait')
})
