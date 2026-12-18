import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildColabPlan, executePlan, parseCliArgs, slugifyPromptName } from './generate_motion.mjs'

const SCRIPT = fileURLToPath(new URL('./generate_motion.mjs', import.meta.url))
const PY_SCRIPT = fileURLToPath(new URL('./hymotion_colab.py', import.meta.url))

test('slugifyPromptName normalizes prompt text into safe file stems', () => {
  assert.equal(slugifyPromptName('Open Car Door & Sit Down!'), 'open-car-door-sit-down')
  assert.equal(slugifyPromptName('   '), 'motion')
})

test('parseCliArgs parses valid flags, defaults to L4 GPU, and builds deterministic Colab plan', () => {
  const defaults = parseCliArgs(['--prompt', 'walk forward'])
  assert.equal(defaults.gpu, 'L4')
  assert.equal(defaults.fps, 30)

  const opts = parseCliArgs([
    '--prompt', 'open car door and sit down',
    '--name', 'car-enter',
    '--duration', '3.5',
    '--gpu', 'a100',
    '--format', 'bvh',
    '--seed', '7',
    '--out', '/tmp/vw-inbox-test',
    '--dry-run',
  ])
  assert.equal(opts.name, 'car-enter')
  assert.equal(opts.duration, 3.5)
  assert.equal(opts.gpu, 'A100')
  assert.equal(opts.format, 'bvh')
  assert.equal(opts.seed, 7)
  assert.equal(opts.outFile, resolve('/tmp/vw-inbox-test/car-enter.bvh'))
  assert.equal(opts.dryRun, true)

  const plan = buildColabPlan(opts, 'vw-test-session')
  assert.equal(plan.remoteOut, '/content/out/car-enter.bvh')
  assert.deepEqual(plan.downloadArgs, ['download', '--session', 'vw-test-session', '/content/out/car-enter.bvh', opts.outFile])
  assert.deepEqual(plan.stopArgs, ['stop', '--session', 'vw-test-session'])
  assert.ok(plan.runArgs.includes('--keep'))
  assert.ok(plan.runArgs.some((a) => a.startsWith('HYMOTION_CONFIG=')))
})

test('parseCliArgs rejects missing prompt and invalid duration/fps/gpu/format', () => {
  assert.throws(() => parseCliArgs([]), /Missing required --prompt/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--duration', '0']), /Invalid --duration/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--duration', '30']), /Invalid --duration/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--fps', '60']), /Invalid --fps/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--gpu', 'V100']), /Invalid --gpu/)
  assert.throws(() => parseCliArgs(['--prompt', 'walk', '--format', 'glb']), /Invalid --format/)
})

test('executePlan surfaces colab stop failure with session ID and preserves primary error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-hymotion-test-'))
  try {
    const outDir = join(dir, 'inbox')
    const stubStopFails = join(dir, 'colab-stop-fail')
    writeFileSync(
      stubStopFails,
      [
        '#!/usr/bin/env bash',
        'set -e',
        'if [ "$1" = "download" ]; then touch "$5"; exit 0; fi',
        'if [ "$1" = "stop" ]; then exit 2; fi',
        'exit 0',
      ].join('\n') + '\n',
      'utf8',
    )
    chmodSync(stubStopFails, 0o755)
    const opts1 = parseCliArgs(['--prompt', 'wave', '--name', 'wave', '--out', outDir, '--colab-bin', stubStopFails])
    const plan1 = buildColabPlan(opts1, 'sess-stop-fail')
    assert.throws(
      () => executePlan(opts1, plan1),
      /colab stop failed for session "sess-stop-fail"/,
      'stop failure must throw and report the leaked session ID',
    )

    const stubBothFail = join(dir, 'colab-both-fail')
    writeFileSync(
      stubBothFail,
      [
        '#!/usr/bin/env bash',
        'if [ "$1" = "run" ]; then exit 7; fi',
        'if [ "$1" = "stop" ]; then exit 3; fi',
        'exit 0',
      ].join('\n') + '\n',
      'utf8',
    )
    chmodSync(stubBothFail, 0o755)
    const opts2 = parseCliArgs(['--prompt', 'wave', '--name', 'wave', '--out', outDir, '--colab-bin', stubBothFail])
    const plan2 = buildColabPlan(opts2, 'sess-both-fail')
    assert.throws(
      () => executePlan(opts2, plan2),
      /colab run failed with exit code 7/,
      'primary run failure must be preserved when stop also fails',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hymotion_colab.py enforces VRAM minimums, separates HF repo/variant, and rejects non-30 fps', () => {
  const pyCheck = [
    'import importlib.util, sys',
    `spec = importlib.util.spec_from_file_location("hm", ${JSON.stringify(PY_SCRIPT)})`,
    'hm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(hm)',
    'assert hm.resolve_model_variant("auto", 24.1) == ("tencent/HY-Motion-1.0", "HY-Motion-1.0-Lite")',
    'assert hm.resolve_model_variant("auto", 42.5) == ("tencent/HY-Motion-1.0", "HY-Motion-1.0")',
    'try:\n    hm.resolve_model_variant("auto", 15.8)\n    raise AssertionError("expected T4 to fail")\nexcept RuntimeError as e:\n    assert "24 GB" in str(e)',
    'try:\n    hm.resolve_model_variant("HY-Motion-1.0", 24.1)\n    raise AssertionError("expected Full on 24 GB to fail")\nexcept RuntimeError as e:\n    assert "26 GB" in str(e)',
    'try:\n    hm.parse_args(["--prompt", "walk", "--fps", "60"])\n    raise AssertionError("expected non-30 fps to fail")\nexcept SystemExit as e:\n    assert e.code != 0',
  ].join('\n')
  const res = spawnSync('python3', ['-c', pyCheck], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
})

test('hymotion_colab.py writes the hips height once: a zero root offset, the full height in the channel', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-bvh-'))
  const bvh = join(dir, 'still.bvh')
  const py = [
    'import importlib.util, pathlib, sys',
    'spec = importlib.util.spec_from_file_location("h", sys.argv[1]); h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)',
    'h.write_smpl_to_mixamo_bvh(pathlib.Path(sys.argv[2]), [[[0.0, 0.0, 0.0]] * 22], [[0.0, 0.0, 0.0]])',
  ].join('\n')
  const res = spawnSync('python3', ['-c', py, PY_SCRIPT, bvh], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const lines = readFileSync(bvh, 'utf8').trim().split('\n')
  const rootOffset = lines.find((l) => l.trim().startsWith('OFFSET')).trim().split(/\s+/).slice(1).map(Number)
  const [, height] = lines.at(-1).split(/\s+/).map(Number)
  rmSync(dir, { recursive: true, force: true })
  assert.deepEqual(rootOffset, [0, 0, 0])
  assert.equal(height, 96)
})

test('hymotion_colab.py plans outputs before GPU work: absolute paths, no overwrites, no escaping names, no FBX without Blender', () => {
  const py = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location("h", sys.argv[1]); h = importlib.util.module_from_spec(spec); spec.loader.exec_module(h)
h.shutil.which = lambda _: None

def plan(*specs):
    return h.plan_clips(h.parse_args(["--batch", json.dumps(list(specs))]))

def refused(match, *specs):
    try:
        plan(*specs)
    except (ValueError, RuntimeError) as e:
        assert match in str(e), str(e)
    else:
        raise AssertionError("accepted: " + json.dumps(specs))

a = {"name": "entry", "prompt": "walk"}
single = h.plan_clips(h.parse_args(["--prompt", "walk", "--out", "clip.bvh"]))
assert str(single[0]["outputs"][0][2]) == os.path.join(os.getcwd(), "clip.bvh")
two = plan({**a, "seeds": [1, 2], "out_dir": "rel"})
assert [o[2].name for o in two[0]["outputs"]] == ["entry_s1.bvh", "entry_s2.bvh"]
assert all(o[2].is_absolute() for o in two[0]["outputs"])
refused("same file", {**a, "seeds": [1]}, {**a, "seeds": [2]})
refused("same file", {**a, "seeds": [1, 1]})
refused("empty seed list", {**a, "seeds": []})
refused("several seeds", {**a, "seeds": [1, 2], "out": "entry.bvh"})
refused("plain file name", {**a, "name": "../entry"})
refused("plain file name", {**a, "name": "/tmp"})
refused("blender", {**a, "format": "fbx"})
`
  const res = spawnSync('python3', ['-c', py, PY_SCRIPT], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
})

test('hymotion_colab.py setup installs openai, which HY-Motion imports on load, and Blender failures are not swallowed', () => {
  const source = readFileSync(PY_SCRIPT, 'utf8')
  assert.match(source, /^\s+"openai",$/m)
  assert.match(source, /"--python-exit-code", "1", "--python-expr"/)
})

test('CLI --dry-run runs cleanly without invoking colab', () => {
  const res = spawnSync(process.execPath, [
    SCRIPT,
    '--prompt', 'open car door and sit down',
    '--name', 'car-enter',
    '--colab-bin', '/nonexistent/colab',
    '--dry-run',
  ], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout)
  assert.equal(payload.dryRun, true)
  assert.equal(payload.gpu, 'L4')
  assert.equal(payload.remoteConfig.prompt, 'open car door and sit down')
  assert.equal(payload.remoteConfig.name, 'car-enter')
  assert.equal(payload.remoteConfig.fps, 30)
  assert.equal(payload.commands.length, 3)
})

test('HY-Motion resolves local paths before changing directory and reuses installed Git LFS', () => {
  const py = `
import os, runpy, sys
from pathlib import Path
from unittest.mock import patch
os.environ.pop("HYMOTION_ROOT", None)
assert runpy.run_path(sys.argv[1])["HYMOTION_ROOT"] == Path("/content")
os.environ["HYMOTION_ROOT"] = "local"
h = runpy.run_path(sys.argv[1])
root = Path.cwd() / "local"
assert h["HYMOTION_DIR"] == root / "HY-Motion-1.0"
args = h["parse_args"](["--prompt", "walk", "--name", "step"])
assert Path(args.out) == root / "out/step.bvh"
with patch("subprocess.run") as run:
    run.return_value.returncode = 0
    h["ensure_hymotion_installed"]()
    assert all(call.args[0][0] != "apt-get" for call in run.call_args_list)
`
  const res = spawnSync('python3', ['-c', py, PY_SCRIPT], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
})

test('CPU text keeps weights off CUDA and transfers all three conditioning tensors', () => {
  const py = `
import runpy, sys
from unittest.mock import Mock
h = runpy.run_path(sys.argv[1])
torch = sys.modules["torch"] = Mock()
torch.nn.Module = object
pipeline = Mock()
encoder = pipeline.text_encoder
tensors = [Mock() for _ in range(3)]
encoder.encode.return_value = tensors
def move(device):
    assert device == "cuda" and not hasattr(pipeline, "text_encoder")
pipeline.to.side_effect = move
h["place_motion_on_cuda"](pipeline)
pipeline.to.assert_called_once_with("cuda")
result = pipeline.text_encoder.encode(["wave"])
encoder.encode.assert_called_once_with(text=["wave"])
assert result == tuple(t.to.return_value for t in tensors)
for t in tensors:
    t.to.assert_called_once_with("cuda")
`
  const res = spawnSync('python3', ['-c', py, PY_SCRIPT], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr || res.stdout)
})
