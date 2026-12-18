#!/usr/bin/env python3
"""Colab GPU runner for Tencent HY-Motion 1.0 -> Mixamo-compatible BVH/FBX export.

Intended to be executed on a Google Colab GPU VM via `tools/animation-colab/generate_motion.mjs`
(or directly via `python3 hymotion_colab.py --prompt "..." --name slug`).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HYMOTION_REPO_URL = "https://github.com/Tencent-Hunyuan/HY-Motion-1.0.git"
HYMOTION_HF_REPO = "tencent/HY-Motion-1.0"
HYMOTION_VARIANT_LITE = "HY-Motion-1.0-Lite"
HYMOTION_VARIANT_FULL = "HY-Motion-1.0"
# Real 24 GB L4 GPUs report ~23.7 GB total_memory after firmware/ECC reservation.
MIN_VRAM_LITE_GB = 22.0
MIN_VRAM_FULL_GB = 26.0
SOURCE_FPS = 30
# Resolve before entering the upstream checkout, even for a relative local root.
HYMOTION_ROOT = Path(os.environ.get("HYMOTION_ROOT", "/content")).expanduser().resolve()
HYMOTION_DIR = HYMOTION_ROOT / "HY-Motion-1.0"
DEFAULT_OUT_DIR = HYMOTION_ROOT / "out"

# SMPL 22-joint parent indices (matches SMPL/SMPL-H body joints 0..21).
SMPL_PARENTS = [
    -1,  # 0: Pelvis / Hips
    0,   # 1: Left Hip
    0,   # 2: Right Hip
    0,   # 3: Spine1
    1,   # 4: Left Knee
    2,   # 5: Right Knee
    3,   # 6: Spine2
    4,   # 7: Left Ankle
    5,   # 8: Right Ankle
    6,   # 9: Spine3
    7,   # 10: Left Foot / Toe
    8,   # 11: Right Foot / Toe
    9,   # 12: Neck
    9,   # 13: Left Collar / Shoulder
    9,   # 14: Right Collar / Shoulder
    12,  # 15: Head
    13,  # 16: Left Shoulder / Arm
    14,  # 17: Right Shoulder / Arm
    16,  # 18: Left Elbow / ForeArm
    17,  # 19: Right Elbow / ForeArm
    18,  # 20: Left Wrist / Hand
    19,  # 21: Right Wrist / Hand
]

# Mixamo bone names corresponding to the 22 SMPL body joints (in centimeters, Y-up T-pose).
SMPL_TO_MIXAMO = {
    0: "mixamorig:Hips",
    1: "mixamorig:LeftUpLeg",
    2: "mixamorig:RightUpLeg",
    3: "mixamorig:Spine",
    4: "mixamorig:LeftLeg",
    5: "mixamorig:RightLeg",
    6: "mixamorig:Spine1",
    7: "mixamorig:LeftFoot",
    8: "mixamorig:RightFoot",
    9: "mixamorig:Spine2",
    10: "mixamorig:LeftToeBase",
    11: "mixamorig:RightToeBase",
    12: "mixamorig:Neck",
    13: "mixamorig:LeftShoulder",
    14: "mixamorig:RightShoulder",
    15: "mixamorig:Head",
    16: "mixamorig:LeftArm",
    17: "mixamorig:RightArm",
    18: "mixamorig:LeftForeArm",
    19: "mixamorig:RightForeArm",
    20: "mixamorig:LeftHand",
    21: "mixamorig:RightHand",
}

# Canonical T-pose offsets (cm, Y-up, facing +Z before engine -Z normalization) per SMPL joint.
MIXAMO_TPOSE_OFFSETS_CM = {
    0: (0.0, 96.0, 0.0),
    1: (9.5, -6.0, 0.0),
    2: (-9.5, -6.0, 0.0),
    3: (0.0, 11.0, 0.0),
    4: (0.0, -42.0, 0.0),
    5: (0.0, -42.0, 0.0),
    6: (0.0, 14.0, 0.0),
    7: (0.0, -41.0, 0.0),
    8: (0.0, -41.0, 0.0),
    9: (0.0, 14.0, 0.0),
    10: (0.0, -7.0, 12.0),
    11: (0.0, -7.0, 12.0),
    12: (0.0, 15.0, 0.0),
    13: (6.0, 10.0, 0.0),
    14: (-6.0, 10.0, 0.0),
    15: (0.0, 10.0, 0.0),
    16: (12.0, 0.0, 0.0),
    17: (-12.0, 0.0, 0.0),
    18: (27.0, 0.0, 0.0),
    19: (-27.0, 0.0, 0.0),
    20: (25.0, 0.0, 0.0),
    21: (-25.0, 0.0, 0.0),
}

BVH_TREE = {
    0: [3, 1, 2],
    3: [6],
    6: [9],
    9: [12, 13, 14],
    12: [15],
    15: [],
    13: [16],
    16: [18],
    18: [20],
    20: [],
    14: [17],
    17: [19],
    19: [21],
    21: [],
    1: [4],
    4: [7],
    7: [10],
    10: [],
    2: [5],
    5: [8],
    8: [11],
    11: [],
}

BVH_ORDER = [0, 3, 6, 9, 12, 15, 13, 16, 18, 20, 14, 17, 19, 21, 1, 4, 7, 10, 2, 5, 8, 11]


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    env_cfg = {}
    if os.environ.get("HYMOTION_CONFIG"):
        env_cfg = json.loads(os.environ["HYMOTION_CONFIG"])

    parser = argparse.ArgumentParser(description="Generate 30 fps Mixamo BVH/FBX via HY-Motion 1.0 on Colab GPU")
    parser.add_argument("--prompt", default=env_cfg.get("prompt"), help="Motion prompt")
    parser.add_argument("--name", default=env_cfg.get("name"), help="Clip slug name")
    parser.add_argument("--duration", type=float, default=float(env_cfg.get("duration", 3.0)), help="Duration in seconds")
    parser.add_argument("--fps", type=int, default=int(env_cfg.get("fps", SOURCE_FPS)), help="Output frame rate (native 30 fps only)")
    parser.add_argument("--format", choices=["bvh", "fbx"], default=env_cfg.get("format", "bvh"), help="Output animation format")
    parser.add_argument("--seed", type=int, default=int(env_cfg.get("seed", 42)), help="Random seed")
    parser.add_argument("--out", default=env_cfg.get("out"), help="Output file path")
    parser.add_argument("--model-id", default=env_cfg.get("modelId", "auto"), help="Model variant: auto | HY-Motion-1.0 | HY-Motion-1.0-Lite")
    parser.add_argument("--batch", default=env_cfg.get("batch"), help="Optional JSON list of clip specs [{name, prompt, duration, seeds, out}]")
    parser.add_argument("--cpu-text", action="store_true", help="Keep text encoders on CPU and run motion generation on CUDA")
    parser.add_argument("--skip-setup", action="store_true", default=bool(env_cfg.get("skipSetup", False)), help="Skip git clone and pip install")
    args = parser.parse_args(argv)
    if not args.batch and not args.prompt:
        parser.error("--prompt (or HYMOTION_CONFIG.prompt / --batch) is required")
    if args.fps != SOURCE_FPS:
        parser.error(f"--fps must be {SOURCE_FPS} (HY-Motion outputs native {SOURCE_FPS} fps; resample externally for other rates)")
    if not args.name:
        args.name = "motion"
    if not args.out:
        args.out = str(DEFAULT_OUT_DIR / f"{args.name}.{args.format}")
    return args


def run(cmd: list[str], cwd: Path | None = None) -> None:
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=str(cwd) if cwd else None, check=True)


def detect_gpu_vram_gb() -> float:
    try:
        import torch  # type: ignore
        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            # Use decimal GB (1e9) to match NVIDIA & HY-Motion model-zoo VRAM specs (e.g. L4 = 24 GB, T4 = 16 GB).
            return props.total_memory / 1e9
    except Exception:
        pass
    return 0.0


def resolve_model_variant(model_id: str, vram_gb: float) -> tuple[str, str]:
    """Return `(hf_repo_id, variant_subdir)` and enforce documented HY-Motion VRAM minimums before downloading."""
    raw = (model_id or "auto").strip()
    if raw == "auto":
        if vram_gb >= MIN_VRAM_FULL_GB:
            variant = HYMOTION_VARIANT_FULL
        elif vram_gb >= MIN_VRAM_LITE_GB:
            variant = HYMOTION_VARIANT_LITE
        else:
            raise RuntimeError(
                f"GPU VRAM ({vram_gb:.1f} GB) is below the 24 GB-class ({MIN_VRAM_LITE_GB:.0f} GB usable) minimum for "
                f"{HYMOTION_VARIANT_LITE} (use --gpu L4, A100, or H100)."
            )
        return (HYMOTION_HF_REPO, variant)

    tail = raw.split("/")[-1]
    if tail == HYMOTION_VARIANT_LITE:
        if vram_gb < MIN_VRAM_LITE_GB:
            raise RuntimeError(
                f"GPU VRAM ({vram_gb:.1f} GB) is below the 24 GB-class ({MIN_VRAM_LITE_GB:.0f} GB usable) minimum for {HYMOTION_VARIANT_LITE}."
            )
        return (HYMOTION_HF_REPO, HYMOTION_VARIANT_LITE)
    if tail == HYMOTION_VARIANT_FULL:
        if vram_gb < MIN_VRAM_FULL_GB:
            raise RuntimeError(
                f"GPU VRAM ({vram_gb:.1f} GB) is below the {MIN_VRAM_FULL_GB:.0f} GB minimum for {HYMOTION_VARIANT_FULL}."
            )
        return (HYMOTION_HF_REPO, HYMOTION_VARIANT_FULL)
    raise ValueError(f"Unsupported --model-id {model_id!r}: expected auto, {HYMOTION_VARIANT_LITE}, or {HYMOTION_VARIANT_FULL}")


def ensure_hymotion_installed() -> None:
    # Ensure git-lfs is available before cloning/pulling (stats/*.npy & WoodenMesh *.bin are in LFS).
    lfs_check = subprocess.run(["git", "lfs", "version"], capture_output=True, text=True)
    if lfs_check.returncode != 0:
        if not shutil.which("apt-get"):
            raise RuntimeError("Install git-lfs and put it on PATH before running HY-Motion")
        run(["apt-get", "update", "-qq"])
        run(["apt-get", "install", "-qq", "-y", "git-lfs"])
    if not HYMOTION_DIR.exists():
        run(["git", "clone", "--depth", "1", HYMOTION_REPO_URL, str(HYMOTION_DIR)])
    run(["git", "lfs", "install", "--local"], cwd=HYMOTION_DIR)
    run(["git", "lfs", "pull"], cwd=HYMOTION_DIR)

    # Keep Colab's preinstalled CUDA PyTorch/torchvision/numpy intact and skip optional fbxsdkpy wheel issues.
    pkgs = [
        "huggingface_hub>=0.30.0",
        "torchdiffeq==0.2.5",
        "accelerate>=0.30.1",
        "diffusers>=0.26.3",
        "transformers>=4.53.3",
        "einops>=0.8.1",
        "safetensors>=0.5.3",
        "scipy>=1.10.0",
        "transforms3d==0.4.2",
        "PyYAML>=6.0",
        "omegaconf>=2.3.0",
        # T2MRuntime imports the prompt rewriter, and so `openai`, even with prompt engineering off.
        "openai",
    ]
    run([sys.executable, "-m", "pip", "install", "-q", *pkgs])


def rotmat_to_euler_zyx_deg(mat) -> tuple[float, float, float]:
    """Convert a 3x3 rotation matrix to BVH ZYX Euler angles (Z, Y, X) in degrees."""
    sy = -float(mat[2][0])
    sy = max(-1.0, min(1.0, sy))
    y = math.asin(sy)
    if abs(math.cos(y)) > 1e-6:
        z = math.atan2(float(mat[1][0]), float(mat[0][0]))
        x = math.atan2(float(mat[2][1]), float(mat[2][2]))
    else:
        z = math.atan2(-float(mat[0][1]), float(mat[1][1]))
        x = 0.0
    return (math.degrees(z), math.degrees(y), math.degrees(x))


def axis_angle_to_rotmat(rx: float, ry: float, rz: float):
    theta = math.sqrt(rx * rx + ry * ry + rz * rz)
    if theta < 1e-8:
        return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    kx, ky, kz = rx / theta, ry / theta, rz / theta
    c, s = math.cos(theta), math.sin(theta)
    v = 1.0 - c
    return [
        [kx * kx * v + c, kx * ky * v - kz * s, kx * kz * v + ky * s],
        [ky * kx * v + kz * s, ky * ky * v + c, ky * kz * v - kx * s],
        [kz * kx * v - ky * s, kz * ky * v + kx * s, kz * kz * v + c],
    ]


def write_bvh_hierarchy(lines: list[str], joint: int, depth: int) -> None:
    indent = "  " * depth
    name = SMPL_TO_MIXAMO[joint]
    # The root's offset is zero and its position channels are absolute: readers disagree on whether the channels add to
    # the offset (three.js) or replace it (Blender), and with a zero offset both put the hips at the same height.
    ox, oy, oz = (0.0, 0.0, 0.0) if depth == 0 else MIXAMO_TPOSE_OFFSETS_CM[joint]
    header = "ROOT" if depth == 0 else "JOINT"
    lines.append(f"{indent}{header} {name}")
    lines.append(f"{indent}{{")
    lines.append(f"{indent}  OFFSET {ox:.4f} {oy:.4f} {oz:.4f}")
    if depth == 0:
        lines.append(f"{indent}  CHANNELS 6 Xposition Yposition Zposition Zrotation Yrotation Xrotation")
    else:
        lines.append(f"{indent}  CHANNELS 3 Zrotation Yrotation Xrotation")
    children = BVH_TREE[joint]
    if not children:
        lines.append(f"{indent}  End Site")
        lines.append(f"{indent}  {{")
        lines.append(f"{indent}    OFFSET 0.0000 0.0000 0.0000")
        lines.append(f"{indent}  }}")
    else:
        for child in children:
            write_bvh_hierarchy(lines, child, depth + 1)
    lines.append(f"{indent}}}")


def write_smpl_to_mixamo_bvh(
    out_path: Path,
    rotmats_or_axis_angles,
    root_trans_m,
    fps: int = 30,
) -> None:
    """Write SMPL 22-joint rotations + root translation (meters) into Mixamo BVH (centimeters)."""
    num_frames = len(root_trans_m)
    lines = ["HIERARCHY"]
    write_bvh_hierarchy(lines, 0, 0)
    lines.append("MOTION")
    lines.append(f"Frames: {num_frames}")
    lines.append(f"Frame Time: {1.0 / max(1, fps):.6f}")

    base_hip_y_cm = MIXAMO_TPOSE_OFFSETS_CM[0][1]
    for f in range(num_frames):
        tx, ty, tz = root_trans_m[f]
        frame_vals = [f"{tx * 100.0:.4f}", f"{base_hip_y_cm + ty * 100.0:.4f}", f"{tz * 100.0:.4f}"]
        pose_f = rotmats_or_axis_angles[f]
        for j in BVH_ORDER:
            j_val = pose_f[j]
            if len(j_val) == 3 and not isinstance(j_val[0], (list, tuple)):
                mat = axis_angle_to_rotmat(float(j_val[0]), float(j_val[1]), float(j_val[2]))
            else:
                mat = j_val
            rz, ry, rx = rotmat_to_euler_zyx_deg(mat)
            frame_vals.extend([f"{rz:.4f}", f"{ry:.4f}", f"{rx:.4f}"])
        lines.append(" ".join(frame_vals))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def convert_bvh_to_fbx_via_blender(bvh_path: Path, fbx_path: Path) -> None:
    blender_bin = subprocess.run(["which", "blender"], capture_output=True, text=True).stdout.strip()
    if not blender_bin:
        raise RuntimeError(
            "FBX export requested but `blender` is not installed on this Colab runtime; use --format bvh instead."
        )
    py = (
        "import bpy, sys\n"
        "bpy.ops.wm.read_factory_settings(use_empty=True)\n"
        f"bpy.ops.import_anim.bvh(filepath={str(bvh_path)!r}, global_scale=0.01, update_scene_fps=True)\n"
        f"bpy.ops.export_scene.fbx(filepath={str(fbx_path)!r}, use_selection=False, add_leaf_bones=False)\n"
    )
    run([blender_bin, "--background", "--python-exit-code", "1", "--python-expr", py])


# HY-Motion WoodenMesh SMPL-H outputs absolute `trans[:, 1]` ~= 1.175 m for a standing figure on Y=0
# because its template feet sit ~1.175 m below the template origin; subtract this to get pelvis delta from standing.
HYMOTION_STANDING_TRANS_Y_M = 1.175


def _export_npz_to_target(npz_path: Path, out_path: Path, fmt: str, fps: int) -> Path:
    import numpy as np  # type: ignore

    # The FBX route's intermediate BVH stays in scratch, so it can never overwrite a requested BVH.
    bvh_path = out_path if fmt == "bvh" else npz_path.with_suffix(".bvh")
    data = np.load(npz_path, allow_pickle=True)
    poses = data["poses"] if "poses" in data else data["rot6d"] if "rot6d" in data else data["body_pose"]
    trans = np.array(data["trans"], dtype=np.float32, copy=True) if "trans" in data else np.zeros((len(poses), 3), dtype=np.float32)

    # Convert HY-Motion absolute Y translation into displacement relative to standing T-pose.
    if trans.ndim == 2 and trans.shape[1] >= 2 and float(np.max(trans[:, 1])) > 0.4:
        trans[:, 1] -= HYMOTION_STANDING_TRANS_Y_M

    # Reshape axis-angle flat vector (F, >=66) -> (F, 22, 3) when needed.
    if poses.ndim == 2 and poses.shape[1] >= 66:
        poses = poses[:, :66].reshape(poses.shape[0], 22, 3)

    write_smpl_to_mixamo_bvh(bvh_path, poses.tolist(), trans.tolist(), fps=fps)

    if fmt == "fbx":
        out_path.parent.mkdir(parents=True, exist_ok=True)
        convert_bvh_to_fbx_via_blender(bvh_path, out_path)
        return out_path
    return bvh_path


def plan_clips(args: argparse.Namespace) -> list[dict]:
    """Resolve every requested clip and output path, and refuse what would fail or overwrite, before any GPU work.

    Paths are made absolute here, against the launch directory, because generation runs inside the HY-Motion checkout.
    """
    if args.batch:
        batch_specs = json.loads(args.batch) if isinstance(args.batch, str) else list(args.batch)
    else:
        batch_specs = [{
            "name": args.name,
            "prompt": args.prompt,
            "duration": args.duration,
            "seeds": [args.seed],
            "out": args.out,
            "format": args.format,
        }]

    clips: list[dict] = []
    targets: set[Path] = set()
    for spec in batch_specs:
        name = str(spec["name"])
        if name in ("", ".", "..") or Path(name).name != name:
            raise ValueError(f"Clip name {name!r} must be a plain file name")
        fmt = str(spec.get("format", args.format))
        if fmt not in ("bvh", "fbx"):
            raise ValueError(f"Unsupported format {fmt!r} for clip {name}: expected bvh or fbx")
        if fmt == "fbx" and not shutil.which("blender"):
            raise RuntimeError(
                "FBX export requested but `blender` is not installed on this Colab runtime; use --format bvh instead."
            )
        seeds = [int(s) for s in spec.get("seeds", [spec.get("seed", args.seed)])]
        if not seeds:
            raise ValueError(f"Clip {name} has an empty seed list")
        if len(seeds) > 1 and spec.get("out"):
            raise ValueError(f"Clip {name} has several seeds, so `out` cannot name them all: use `out_dir`")
        outputs = []
        for seed in seeds:
            stem = name if len(seeds) == 1 else f"{name}_s{seed}"
            if spec.get("out"):
                target = Path(spec["out"]).resolve()
            else:
                target = (Path(spec.get("out_dir", DEFAULT_OUT_DIR)) / f"{stem}.{fmt}").resolve()
            if target in targets:
                raise ValueError(f"Two clips would write the same file: {target}")
            targets.add(target)
            outputs.append((seed, stem, target))
        clips.append({
            "name": name,
            "prompt": str(spec["prompt"]),
            "duration": float(spec.get("duration", args.duration)),
            "cfg_scale": float(spec.get("cfg_scale", 5.0)),
            "format": fmt,
            "outputs": outputs,
        })
    return clips


def place_motion_on_cuda(pipeline) -> None:
    """Leave the loaded text weights on the CPU. Only their three output tensors cross devices."""
    import torch

    class CPUTextEncoder(torch.nn.Module):
        def __init__(self, encoder):
            super().__init__()
            self.encoder = encoder

        def encode(self, text):
            return tuple(t.to("cuda") for t in self.encoder.encode(text=text))

    encoder = pipeline.text_encoder
    del pipeline.text_encoder
    pipeline.to("cuda")
    pipeline.text_encoder = CPUTextEncoder(encoder)


def run_hymotion(args: argparse.Namespace, clips: list[dict]) -> list[Path]:
    if args.fps != SOURCE_FPS:
        raise ValueError(f"HY-Motion 1.0 outputs native {SOURCE_FPS} fps; got --fps={args.fps}")

    vram_gb = detect_gpu_vram_gb()
    hf_repo, variant = resolve_model_variant(args.model_id, vram_gb)

    print(
        f"[hymotion] VRAM={vram_gb:.1f} GB repo={hf_repo} variant={variant} "
        f"clips={len(clips)} fps={SOURCE_FPS}",
        flush=True,
    )

    from huggingface_hub import snapshot_download  # type: ignore

    ckpt_root = HYMOTION_ROOT / "ckpts"
    ckpt_dir = ckpt_root / variant
    # Called every time: files already complete are not fetched again, and a download cut short is finished.
    snapshot_download(repo_id=hf_repo, allow_patterns=[f"{variant}/*"], local_dir=str(ckpt_root))

    cfg_path = ckpt_dir / "config.yml"
    ckpt_path = ckpt_dir / "latest.ckpt"
    if not cfg_path.exists() or not ckpt_path.exists():
        raise RuntimeError(f"Missing HY-Motion checkpoint files in {ckpt_dir}")

    # Load T2MRuntime directly so we pass exact seeds/durations and reuse the loaded model across clips.
    os.environ.setdefault("USE_HF_MODELS", "1")
    sys.path.insert(0, str(HYMOTION_DIR))
    prev_cwd = os.getcwd()
    os.chdir(str(HYMOTION_DIR))
    saved_paths: list[Path] = []
    try:
        import torch
        from hymotion.utils.t2m_runtime import T2MRuntime  # type: ignore

        runtime = T2MRuntime(
            config_path=str(cfg_path),
            ckpt_name=str(ckpt_path),
            disable_prompt_engineering=True,
            force_cpu=args.cpu_text,
        )
        if args.cpu_text:
            place_motion_on_cuda(runtime.pipelines[0])

        torch.cuda.synchronize()
        print(f"[hymotion] Load peak: {torch.cuda.max_memory_allocated() / 2**20:.1f} MiB allocated", flush=True)
        for clip in clips:
            name, prompt, duration = clip["name"], clip["prompt"], clip["duration"]
            seeds = [seed for seed, _, _ in clip["outputs"]]
            print(f"[hymotion] Generating {name}: duration={duration}s seeds={seeds} prompt={prompt!r}", flush=True)

            # Generate one seed at a time to stay within 24 GB-class L4 VRAM limits.
            for seed, stem, target in clip["outputs"]:
                torch.cuda.reset_peak_memory_stats()
                started = time.perf_counter()
                # A fresh directory the runner owns: no stale .npz to pick up, nothing of the caller's to delete.
                with tempfile.TemporaryDirectory(prefix="hymotion-") as scratch:
                    runtime.generate_motion(
                        text=prompt,
                        seeds_csv=str(seed),
                        duration=duration,
                        cfg_scale=clip["cfg_scale"],
                        output_format="dict",
                        original_text=prompt,
                        output_dir=scratch,
                        output_filename=stem,
                    )

                    # HY-Motion sanitizes the file name it is given, and this directory holds only this take.
                    npz_files = sorted(Path(scratch).glob("*.npz"))
                    if not npz_files:
                        raise RuntimeError(f"HY-Motion finished without writing .npz for {stem}")

                    saved = _export_npz_to_target(npz_files[0], target, clip["format"], args.fps)
                torch.cuda.synchronize()
                seconds = time.perf_counter() - started
                peak_mib = torch.cuda.max_memory_allocated() / 2**20
                print(f"[hymotion] Exported {saved} in {seconds:.3f} s, peak {peak_mib:.1f} MiB allocated", flush=True)
                saved_paths.append(saved)
    finally:
        os.chdir(prev_cwd)

    return saved_paths


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    clips = plan_clips(args)
    if not args.skip_setup:
        ensure_hymotion_installed()
    saved_list = run_hymotion(args, clips)
    if not saved_list:
        raise RuntimeError("HY-Motion produced no output files")
    for saved in saved_list:
        if not saved.exists() or saved.stat().st_size == 0:
            raise RuntimeError(f"Generated animation file is missing or empty: {saved}")
        print(f"[hymotion] Wrote {saved} ({saved.stat().st_size} bytes)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
