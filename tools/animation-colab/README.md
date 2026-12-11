# Animation Colab Runner (`HY-Motion 1.0`)

Tier-2 text-to-motion generator for bespoke Voxelwright character actions (actions not covered by Mixamo optical mocap). Runs `Tencent-Hunyuan/HY-Motion-1.0` on a Google Colab GPU via `/home/pasha_knz/.local/bin/colab`, exports 30 fps SMPL-H skeletal motion retargeted to Mixamo bone names (`.bvh` or `.fbx`), and downloads the result into `~/.local/share/just-add-z/inbox/`.

## Usage

```sh
node tools/animation-colab/generate_motion.mjs --prompt "open car door and sit down" --name car-enter --dry-run
node tools/animation-colab/generate_motion.mjs --prompt "open car door and sit down" --name car-enter --duration 3.0 --gpu L4
```

Run tests without spending Colab GPU units:

```sh
node tools/animation-colab/generate_motion.test.mjs
```

## Options (`generate_motion.mjs`)

- `--prompt <text>`: Motion description (required).
- `--name <slug>`: Clip filename stem (defaults to slugified prompt).
- `--duration <seconds>`: Clip duration in seconds (`0.5`–`15`, default `3.0`).
- `--fps <hz>`: Output frame rate (native `30` fps only).
- `--out <dir>`: Local destination folder (default `~/.local/share/just-add-z/inbox`).
- `--gpu <variant>`: Colab GPU (`L4`, `G4`, `A100`, `H100`, default `L4`; `24 GB`-class GPU with `>=22 GB` usable VRAM required for `HY-Motion-1.0-Lite`, `>=26 GB` for `HY-Motion-1.0`).
- `--format <bvh|fbx>`: Output format (default `bvh`).
- `--seed <int>`: Random seed (default `42`).
- `--colab-bin <path>`: Path to `colab` CLI (default `/home/pasha_knz/.local/bin/colab`).
- `--dry-run`: Print planned `colab run` / `download` / `stop` commands without executing.

## Remote runner details (`hymotion_colab.py`)

- Installs `git-lfs` if missing and runs `git lfs pull` inside the cloned HY-Motion checkout so `WoodenMesh` binary templates and normalization stats are hydrated.
- Invokes `T2MRuntime` directly (one seed at a time to stay inside 24 GB-class L4 VRAM), supporting both single-clip CLI runs and `--batch` JSON arrays (`[{name, prompt, duration, seeds, out}]`) to reuse one loaded model across multiple clips.
- Checks every clip before any GPU work: output paths resolve against the launch directory, two clips may not write the same file, clip names must be plain file names, and `--format fbx` is refused when Blender is not on `PATH` (a fresh Colab runtime has none).
- Subtracts HY-Motion `WoodenMesh`'s standing root offset (`1.175 m`) when converting `trans[:, 1]` into Mixamo BVH Y-channels so feet ground cleanly at `Y = 0` in Just Add Z without floating.

## Next steps after download

Load the downloaded `.bvh` or `.fbx` onto `Voxelwright Style C - Combat Animation Master.glb` in Just Add Z (`load { as: 'animation' }`), run `motion_check` and inspect the returned contact sheet PNG, export `.glb` to `~/.local/share/just-add-z/exports/`, and pack with `node engine/sf/character-pack.mjs --latest --name style-c --ship`.
