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

## Local CUDA generation

Run from the Voxelwright root, outside the upstream checkout. Set `HYMOTION_ROOT` to a private directory. The upstream checkout, the checkpoints and the default exports each get a folder inside it. It defaults to `/content` on Colab. Explicit `--out` files and batch `out_dir` paths still resolve from the launch directory.

On the shared host, put Git LFS on PATH first. The private environment already has it. For a fresh install with Git LFS available, run the following once:

```sh
export HYMOTION_ROOT="$HOME/.village/engine/hymotion-local"
uv venv --python 3.13 --seed "$HYMOTION_ROOT/.venv"
source "$HYMOTION_ROOT/.venv/bin/activate"
uv pip install torch --index-url https://download.pytorch.org/whl/cu130
uv pip install transformers==4.53.3
PYTHONPATH=tools/animation-colab python -c 'from hymotion_colab import ensure_hymotion_installed; ensure_hymotion_installed()'
```

Queue the whole batch together so the model loads once and releases the GPU on exit. The first run also downloads the selected checkpoint, Qwen3-8B and CLIP. To keep the queue free during downloads, prefetch these from the activated environment:

```sh
hf download tencent/HY-Motion-1.0 --include 'HY-Motion-1.0-Lite/*' --local-dir "$HYMOTION_ROOT/ckpts"
for model in Qwen/Qwen3-8B openai/clip-vit-large-patch14; do
  hf download "$model" --include '*.json' '*.txt' '*.safetensors'
done
```

Run a batch from the repository root:

```sh
export HYMOTION_ROOT="$HOME/.village/engine/hymotion-local"
cat > "$HYMOTION_ROOT/batch.sh" <<'EOF'
OMP_NUM_THREADS=8 exec "$HYMOTION_ROOT/.venv/bin/python" tools/animation-colab/hymotion_colab.py --skip-setup --cpu-text \
  --batch '[{"name":"wave","prompt":"A person waves.","duration":3,"seeds":[11,22,33]}]'
EOF
node engine/heavy.mjs gpu --label 1812-hymotion -- bash "$HYMOTION_ROOT/batch.sh"
```

On a shared RTX 4090 (Python 3.13, PyTorch 2.14.1+cu130), `auto` selected Lite. Loading everything on CUDA failed with 952 MiB free and a 1.16 GiB allocation pending. `--cpu-text` starts the upstream runtime on CPU, moves the motion pipeline to CUDA and transfers the encoded prompt tensors for each take. It leaves prompt rewriting off and guidance at 5 by default. The full model remains untested on this card.

Across 15 BVHs of 2.5–6 seconds, generation and export took 49.9 s median (37.4–139.7 s, mean 58.7 s), excluding model load. Peak PyTorch CUDA allocation was 4,190 MiB, excluding desktop usage. The optional upstream HTML preview reported missing SMPL data, but the NPZ exports produced all 1,620 expected BVH frames with 69 finite channels each.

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
