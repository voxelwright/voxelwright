#!/usr/bin/env python3
"""Prepare 4 cut studio car views (front/left/rear/right) as Pixal3D RGBA views + transforms.json (#1970).

Runs under the assembler's Python venv (numpy, Pillow, scipy; CPU only).
Mapping (Blender/NeRF Z-up world, camera looks -Z with +Y up, nose along -Y -> -Z after geom.py frame()):
  view00_azim000.png <- front.png  (camera at (0, -d, 0), canonical main view)
  view01_azim090.png <- left.png   (camera at (+d, 0, 0), front pointing image-left)
  view02_azim180.png <- rear.png   (camera at (0, +d, 0))
  view03_azim270.png <- right.png  (camera at (-d, 0, 0), front pointing image-right)

Camera distance matches the uniform framing pad:
  max_fg_span -> size * (0.5 / extent_pad)   (default extent_pad=0.55 -> ~931 px on 1024 px canvas)
  distance    = extent_pad / tan(radians(fov_deg) / 2)   (3.119205 at fov=20 deg)

Usage:
  python -I -B engine/factory/programs/pixal_prepare_views.py <views_dir> <out_dir> \
      [--fov-deg 20] [--size 1024] [--extent-pad 0.55]
"""

import argparse
import hashlib
import json
import math
import os
import time
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

Image.MAX_IMAGE_PIXELS = None

VIEW_MAP = (
    ('front', 'view00_azim000.png', 'azim000'),
    ('left', 'view01_azim090.png', 'azim090'),
    ('rear', 'view02_azim180.png', 'azim180'),
    ('right', 'view03_azim270.png', 'azim270'),
)


def extract_rgba_and_bbox(img_path: Path):
    """Return (rgba PIL Image, bbox (x0, y0, x1, y1), sha256) with transparent background."""
    raw = img_path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    im = Image.open(img_path)
    arr = np.asarray(im)
    if arr.ndim == 3 and arr.shape[2] == 4 and int(arr[:, :, 3].min()) < 250:
        rgba = np.asarray(im.convert('RGBA')).copy()
        fg = rgba[:, :, 3] > 127
    else:
        rgb = np.asarray(im.convert('RGB'))
        h, w = rgb.shape[:2]
        m = max(4, min(20, w // 20, h // 20))
        border = np.concatenate([
            rgb[:m, :].reshape(-1, 3),
            rgb[-m:, :].reshape(-1, 3),
            rgb[:, :m].reshape(-1, 3),
            rgb[:, -m:].reshape(-1, 3),
        ], axis=0)
        bg = np.median(border, axis=0)
        fg0 = ndi.binary_fill_holes(
            ndi.binary_closing(np.abs(rgb.astype(np.float32) - bg).max(axis=-1) > 14.0, iterations=3)
        )
        fg1 = ndi.binary_opening(fg0, iterations=2)
        lab, nlab = ndi.label(fg1)
        if nlab:
            fg = lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1)
            fg = ndi.binary_fill_holes(ndi.binary_dilation(fg, iterations=2) & fg0)
        else:
            fg = fg0
        alpha = np.where(fg, np.uint8(255), np.uint8(0))
        rgba = np.dstack([rgb, alpha])

    rows = np.where(fg.any(axis=1))[0]
    cols = np.where(fg.any(axis=0))[0]
    if not len(rows) or not len(cols):
        raise ValueError(f'{img_path}: empty foreground mask')
    bbox = (int(cols[0]), int(rows[0]), int(cols[-1]) + 1, int(rows[-1]) + 1)
    return Image.fromarray(rgba, mode='RGBA'), bbox, digest


def camera_matrices(distance: float):
    d = float(distance)
    return {
        'azim000': [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, -1.0, -d],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        'azim090': [
            [0.0, 0.0, 1.0, d],
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        'azim180': [
            [-1.0, 0.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, d],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
        'azim270': [
            [0.0, 0.0, -1.0, -d],
            [-1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ],
    }


def atomic_write_bytes(path: Path, data: bytes):
    tmp = path.with_suffix(path.suffix + f'.{os.getpid()}.part')
    try:
        tmp.write_bytes(data)
        tmp.replace(path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def prepare_views(views_dir: Path, out_dir: Path, *, fov_deg: float = 20.0, size: int = 1024, extent_pad: float = 0.55):
    t0 = time.monotonic()
    if not (1.0 <= fov_deg <= 120.0):
        raise ValueError(f'fov_deg {fov_deg} outside [1, 120]')
    if size < 128 or size > 4096:
        raise ValueError(f'size {size} outside [128, 4096]')

    loaded = {}
    max_span = 0
    for src_name, _, _ in VIEW_MAP:
        src_path = views_dir / f'{src_name}.png'
        if not src_path.is_file():
            raise FileNotFoundError(f'missing cut view {src_path}')
        rgba, bbox, digest = extract_rgba_and_bbox(src_path)
        bw, bh = bbox[2] - bbox[0], bbox[3] - bbox[1]
        max_span = max(max_span, bw, bh)
        loaded[src_name] = (rgba, bbox, digest)

    if max_span <= 0:
        raise ValueError('degenerate foreground across cut views')

    target_span = size * (0.5 / extent_pad)
    scale = target_span / float(max_span)
    camera_angle_x = math.radians(fov_deg)
    distance = extent_pad / math.tan(camera_angle_x / 2.0)
    mats = camera_matrices(distance)

    out_dir.mkdir(parents=True, exist_ok=True)
    frames = []
    view_meta = {}
    for src_name, out_file, azim_name in VIEW_MAP:
        rgba, (x0, y0, x1, y1), digest = loaded[src_name]
        crop = rgba.crop((x0, y0, x1, y1))
        nw = max(1, int(round(crop.width * scale)))
        nh = max(1, int(round(crop.height * scale)))
        resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
        canvas = Image.new('RGBA', (size, size), (0, 0, 0, 0))
        ox = (size - nw) // 2
        oy = (size - nh) // 2
        canvas.paste(resized, (ox, oy))
        out_path = out_dir / out_file
        tmp_path = out_path.with_suffix(f'.{os.getpid()}.part.png')
        try:
            canvas.save(tmp_path, format='PNG')
            tmp_path.replace(out_path)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise
        frames.append({
            'file_path': out_file,
            'name': azim_name,
            'transform_matrix': mats[azim_name],
        })
        view_meta[src_name] = {
            'out_file': out_file,
            'input_sha256': digest,
            'src_bbox': [x0, y0, x1, y1],
            'placed_bbox': [ox, oy, ox + nw, oy + nh],
        }

    transforms = {
        'camera_angle_x': camera_angle_x,
        'mesh_scale': 1.0,
        'frames': frames,
    }
    atomic_write_bytes(out_dir / 'transforms.json', (json.dumps(transforms, indent=1) + '\n').encode('utf-8'))

    report = {
        'views_dir': str(views_dir),
        'out_dir': str(out_dir),
        'fov_deg': round(float(fov_deg), 4),
        'camera_angle_x': camera_angle_x,
        'camera_distance': distance,
        'size': int(size),
        'extent_pad': float(extent_pad),
        'scale': round(scale, 6),
        'views': view_meta,
        'seconds': round(time.monotonic() - t0, 3),
    }
    atomic_write_bytes(out_dir / 'views-meta.json', (json.dumps(report, indent=2) + '\n').encode('utf-8'))
    return report


def main(argv=None):
    ap = argparse.ArgumentParser(description='Prepare 4 studio views for local Pixal3D inference.')
    ap.add_argument('views_dir', help='Directory containing front.png, left.png, rear.png, right.png')
    ap.add_argument('out_dir', help='Output directory for RGBA views and transforms.json')
    ap.add_argument('--fov-deg', type=float, default=20.0, help='Horizontal FOV in degrees (default 20)')
    ap.add_argument('--size', type=int, default=1024, help='Square RGBA view size in pixels (default 1024)')
    ap.add_argument('--extent-pad', type=float, default=0.55, help='Framing half-extent pad (default 0.55)')
    args = ap.parse_args(argv)
    rep = prepare_views(
        Path(args.views_dir),
        Path(args.out_dir),
        fov_deg=args.fov_deg,
        size=args.size,
        extent_pad=args.extent_pad,
    )
    print(json.dumps(rep))


if __name__ == '__main__':
    main()
