"""Register non-reserved perspective photographs against the fixed Valencia drive."""
import json
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np
from scipy.spatial import cKDTree

import world
from more_masks import allowed, excluded

ROOT = world.ROOT


def fixed():
    import cameras
    poses = json.loads((ROOT / 'cameras.json').read_text())
    reserved = excluded(ROOT)
    if set(poses) != set(cameras.IDS) or set(poses).intersection(reserved):
        raise ValueError('need the fixed non-reserved drive')
    return tuple(np.array([poses[i][field] for i in cameras.IDS]) for field in ('centre', 'R'))


def features(i):
    import cameras
    if i not in allowed(ROOT):
        raise ValueError("unapproved image")
    dest = cameras.WORK / f'{i}.npz'
    if dest.exists():
        return
    img = cv2.imread(str(ROOT / 'orig_more' / f'{i}.jpg'), 0)
    scale = min(1., 2400 / img.shape[1])
    small = cv2.resize(img, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
    keys, desc = cv2.SIFT_create(nfeatures=6000, contrastThreshold=.025).detectAndCompute(small, None)
    xy = (np.float32([k.pt for k in keys]) + .5) / scale - .5
    temp = dest.with_suffix('.part.npz')
    np.savez(temp, xy=xy, desc=desc.astype(np.uint8))
    temp.replace(dest)


def start(ids, out, workers):
    import cameras
    meta = allowed(ROOT)
    ids = list(dict.fromkeys(ids))
    if not ids or not set(ids) <= meta.keys():
        raise ValueError('unapproved image')
    c, r = fixed()
    published = cameras.published()[0]
    pos = np.array([world.mapillary_camera(meta[i], 0)[0] for i in ids])

    def pair(n):
        # Same per-panorama RootSIFT test as cameras.pair_targets, restricted to the approved inputs.
        nearby = [ids[j] for j in np.where(abs(pos[:, 2] - published[n, 2]) <= 20)[0]
                  if not (cameras.WORK / f'pair{ids[j]}_{n}.npy').exists()]
        if not nearby:
            return
        cv2.setRNGSeed(n)
        _, desc = cameras.load_features(cameras.IDS[n])
        index = cv2.flann_Index(desc, {'algorithm': 1, 'trees': 4})
        for i in nearby:
            idx, d = index.knnSearch(cameras.load_features(i)[1], 2, params={'checks': 64})
            k = np.flatnonzero(d[:, 0] < .84**2 * d[:, 1])
            dest = cameras.WORK / f'pair{i}_{n}.npy'
            temp = dest.with_suffix('.part.npy')
            np.save(temp, np.column_stack((k, idx[k, 0])))
            temp.replace(dest)

    with ThreadPoolExecutor(workers) as pool:
        list(pool.map(features, ids))
        list(pool.map(pair, range(len(c))))
        p, code = world.lidar(ROOT / 'lidar/block.npz')
        p = p[code == 2]
        ground = cKDTree(p[:, [0, 2]]), p[:, 1]
        held = json.loads((ROOT / 'cameras_heldout.json').read_text())
        poses = {}
        for i, pose in zip(ids, pool.map(lambda k: held.get(k) or cameras.perspective(k, c, r, ground), ids)):
            if pose:
                poses[i] = pose
        print('registered', len(poses), 'of', len(ids), flush=True)
        out.write_text(json.dumps(poses))


if __name__ == '__main__':
    start(sys.argv[3:], Path(sys.argv[1]), int(sys.argv[2]))
