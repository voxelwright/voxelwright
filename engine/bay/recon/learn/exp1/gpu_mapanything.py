"""MapAnything over the tiles of `cut.py`, with our cameras, and with or without the depth of the wall lines.

    python gpu_mapanything.py PACK OUT      # writes OUT/{pose,lidar,lidarA,lidarB}/ID/TILE-VIEW.npz: depth along the camera's axis, confidence"""
import collections
import json
import pathlib
import sys
import time

import cv2
import numpy as np
import torch
from mapanything.models import MapAnything
from mapanything.utils.image import preprocess_inputs

pack, out = map(pathlib.Path, sys.argv[1:3])
HALF = 'bf16' if torch.cuda.is_bf16_supported(including_emulation=False) else 'fp16'
net = MapAnything.from_pretrained('facebook/map-anything-apache-v1').cuda().eval()
for index in sorted(pack.glob('*/index.json')):
    front = json.loads(index.read_text())
    tiles = collections.defaultdict(list)
    for t in front['tile']:
        tiles[t['tile']].append(t)
    order = {v: k % 2 for k, v in enumerate(front['views'])}
    for how in ('pose', 'lidar', 'lidarA', 'lidarB'):      # A and B see every other photograph, to compare with each other
        (out / how / front['id']).mkdir(parents=True, exist_ok=True)
        for name, ts in tiles.items():
            since, views = time.time(), []
            if how[-1] in 'AB':
                ts = [t for t in ts if order[t['view']] == 'AB'.index(how[-1])]
            if len(ts) < 2:
                continue
            for t in ts:
                pose = np.eye(4, dtype=np.float32)
                pose[:3, :3], pose[:3, 3] = np.array(t['axes']).T, t['centre']
                v = {'img': torch.from_numpy(cv2.imread(str(index.parent / 'tile' / f"{t['name']}.jpg"))[..., ::-1].copy()),
                     'intrinsics': torch.tensor([[t['f'], 0, t['cx'] - .5], [0, t['f'], t['cy'] - .5], [0, 0, 1]], dtype=torch.float32),
                     'camera_poses': torch.from_numpy(pose), 'is_metric_scale': torch.tensor([True])}
                if how != 'pose':
                    v['depth_z'] = torch.from_numpy(np.load(index.parent / 'tile' / f"{t['name']}.npz")['z'])
                views.append(v)
            with torch.inference_mode():
                got = net.infer(preprocess_inputs(views), memory_efficient_inference=False, use_amp=True, amp_dtype=HALF, apply_mask=False, mask_edges=False)
            for t, g in zip(ts, got):
                K, P = g['intrinsics'][0].float().cpu().numpy(), g['camera_poses'][0].float().cpu().numpy()
                np.savez_compressed(out / how / front['id'] / f"{t['name']}.npz", z=g['depth_z'][0, ..., 0].float().cpu().numpy().astype(np.float32),
                                    conf=g['conf'][0].float().cpu().numpy().astype(np.float16), K=K, P=P)
            print(front['id'], how, name, g['depth_z'].shape, f'{time.time() - since:.1f} s', f'{torch.cuda.max_memory_allocated() / 2 ** 30:.1f} GB', flush=True)
