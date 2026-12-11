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
import subprocess
import sys
from pathlib import Path

HYMOTION_REPO_URL = "https://github.com/Tencent-Hunyuan/HY-Motion-1.0.git"
HYMOTION_HF_REPO = "tencent/HY-Motion-1.0"
HYMOTION_VARIANT_LITE = "HY-Motion-1.0-Lite"
HYMOTION_VARIANT_FULL = "HY-Motion-1.0"
MIN_VRAM_LITE_GB = 24.0
MIN_VRAM_FULL_GB = 26.0
SOURCE_FPS = 30
HYMOTION_DIR = Path("/content/HY-Motion-1.0")
DEFAULT_OUT_DIR = Path("/content/out")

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
    parser.add_argument("--skip-setup", action="store_true", default=bool(env_cfg.get("skipSetup", False)), help="Skip git clone and pip install")
    args = parser.parse_args(argv)
    if not args.prompt:
        parser.error("--prompt (or HYMOTION_CONFIG.prompt) is required")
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
                f"GPU VRAM ({vram_gb:.1f} GB) is below the {MIN_VRAM_LITE_GB:.0f} GB minimum for "
                f"{HYMOTION_VARIANT_LITE} (use --gpu L4, A100, or H100)."
            )
        return (HYMOTION_HF_REPO, variant)

    tail = raw.split("/")[-1]
    if tail == HYMOTION_VARIANT_LITE:
        if vram_gb < MIN_VRAM_LITE_GB:
            raise RuntimeError(
                f"GPU VRAM ({vram_gb:.1f} GB) is below the {MIN_VRAM_LITE_GB:.0f} GB minimum for {HYMOTION_VARIANT_LITE}."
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
    if not HYMOTION_DIR.exists():
        run(["git", "clone", "--depth", "1", HYMOTION_REPO_URL, str(HYMOTION_DIR)])

    req_file = HYMOTION_DIR / "requirements.txt"
    if req_file.exists():
        run([sys.executable, "-m", "pip", "install", "-q", "-r", str(req_file)])
    run([sys.executable, "-m", "pip", "install", "-q", "huggingface_hub", "scipy", "einops"])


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
        f"bpy.ops.import_anim.bvh(filepath={str(bvh_path)!r}, global_scale=0.01)\n"
        f"bpy.ops.export_scene.fbx(filepath={str(fbx_path)!r}, use_selection=False, add_leaf_bones=False)\n"
    )
    run([blender_bin, "--background", "--python-expr", py])


def run_hymotion(args: argparse.Namespace) -> Path:
    if args.fps != SOURCE_FPS:
        raise ValueError(f"HY-Motion 1.0 outputs native {SOURCE_FPS} fps; got --fps={args.fps}")
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    bvh_path = out_path if args.format == "bvh" else out_path.with_suffix(".bvh")

    vram_gb = detect_gpu_vram_gb()
    hf_repo, variant = resolve_model_variant(args.model_id, vram_gb)

    print(f"[hymotion] VRAM={vram_gb:.1f} GB repo={hf_repo} variant={variant} duration={args.duration}s fps={SOURCE_FPS} seed={args.seed}", flush=True)

    from huggingface_hub import snapshot_download  # type: ignore

    ckpt_root = Path("/content/ckpts")
    ckpt_dir = ckpt_root / variant
    # Called every time: files already complete are not fetched again, and a download cut short is finished.
    snapshot_download(repo_id=hf_repo, allow_patterns=[f"{variant}/*"], local_dir=str(ckpt_root))

    work_dir = Path("/content/hymotion_work")
    prompt_dir = work_dir / "prompts"
    prompt_dir.mkdir(parents=True, exist_ok=True)
    for old in prompt_dir.glob("*"):
        if old.is_file():
            old.unlink()
    prompt_file = prompt_dir / f"{args.name}.json"
    prompt_file.write_text(
        json.dumps({"text": args.prompt, "duration": args.duration}),
        encoding="utf-8",
    )

    infer_script = HYMOTION_DIR / "local_infer.py"
    if not infer_script.exists():
        raise RuntimeError(f"HY-Motion inference script not found at {infer_script}")

    infer_out = work_dir / "outputs"
    infer_out.mkdir(parents=True, exist_ok=True)
    # Seed Python & PyTorch RNGs before running local_infer.py so its seed generator deterministically uses --seed.
    seed_bootstrap = (
        "import random, runpy, sys\n"
        "seed = int(sys.argv[1])\n"
        "random.seed(seed)\n"
        "try:\n"
        "    import torch\n"
        "    torch.manual_seed(seed)\n"
        "    if torch.cuda.is_available(): torch.cuda.manual_seed_all(seed)\n"
        "except Exception:\n"
        "    pass\n"
        "sys.argv = sys.argv[2:]\n"
        "runpy.run_path(sys.argv[0], run_name='__main__')\n"
    )
    run(
        [
            sys.executable,
            "-c",
            seed_bootstrap,
            str(args.seed),
            str(infer_script),
            "--model_path",
            str(ckpt_dir),
            "--input_text_dir",
            str(prompt_dir),
            "--output_dir",
            str(infer_out),
            "--num_seeds",
            "1",
            "--disable_rewrite",
            "--disable_duration_est",
        ],
        cwd=HYMOTION_DIR,
    )

    # Locate generated motion artifact (.npz or .json/.pkl/.fbx) from HY-Motion output.
    fbx_candidates = sorted(infer_out.rglob("*.fbx"))
    if args.format == "fbx" and fbx_candidates:
        fbx_candidates[0].replace(out_path)
        return out_path

    npz_candidates = sorted(infer_out.rglob("*.npz"))
    if not npz_candidates:
        raise RuntimeError(f"HY-Motion finished without writing .npz or .fbx in {infer_out}")

    import numpy as np  # type: ignore

    data = np.load(npz_candidates[0], allow_pickle=True)
    poses = data["poses"] if "poses" in data else data["rot6d"] if "rot6d" in data else data["body_pose"]
    trans = data["trans"] if "trans" in data else np.zeros((len(poses), 3), dtype=np.float32)

    # Reshape axis-angle flat vector (F, >=66) -> (F, 22, 3) when needed.
    if poses.ndim == 2 and poses.shape[1] >= 66:
        poses = poses[:, :66].reshape(poses.shape[0], 22, 3)

    write_smpl_to_mixamo_bvh(bvh_path, poses.tolist(), trans.tolist(), fps=args.fps)

    if args.format == "fbx":
        convert_bvh_to_fbx_via_blender(bvh_path, out_path)
        return out_path
    return bvh_path


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.skip_setup:
        ensure_hymotion_installed()
    saved = run_hymotion(args)
    if not saved.exists() or saved.stat().st_size == 0:
        raise RuntimeError(f"Generated animation file is missing or empty: {saved}")
    print(f"[hymotion] Wrote {saved} ({saved.stat().st_size} bytes)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
