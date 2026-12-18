"""The same pairs as `gpu_stereo.py` through OpenCV's semi-global matcher: exact cameras and no learned model.

    classic.py      # writes ~/.cache/vw-1867/learn/exp1/out/stereo-sgm/ID/PAIR-{L,R}.npz"""
import json
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np

import cut
import split

cv2.setNumThreads(1)


def one(job):
    folder, out, p = job
    L, R = (cv2.imread(str(folder / 'pair' / f"{p['name']}-{s}.jpg")) for s in 'LR')
    # relief from BEHIND the wall to FRONT before it, as a shift
    b, far = p['base'] * p['L']['f'], p['zero']
    most = int(np.ceil((b / (far - cut.BEHIND - cut.FRONT) - b / far) / 16) * 16)
    m = cv2.StereoSGBM_create(0, most, 7, 8 * 3 * 49, 32 * 3 * 49, 2, 31, 10, 100, 2, cv2.STEREO_SGBM_MODE_SGBM_3WAY)
    for side, (x, y) in (('L', (L, R)), ('R', (R[:, ::-1], L[:, ::-1]))):
        pad = [cv2.copyMakeBorder(v, 0, 0, most, 0, cv2.BORDER_CONSTANT) for v in (x, y)]
        d = m.compute(*pad)[:, most:].astype(np.float32) / 16
        d[d < 0] = np.nan
        np.savez_compressed(out / f"{p['name']}-{side}.npz", shift=np.nan_to_num(d[:, ::-1] if side == 'R' else d, nan=-999))


if __name__ == '__main__':
    jobs = []
    for index in cut.PACK.glob('*/index.json'):
        front = json.loads(index.read_text())
        out = split.OUT / 'out/stereo-sgm' / front['id']
        out.mkdir(parents=True, exist_ok=True)
        jobs += [(index.parent, out, p) for p in front['pair']]
    with ThreadPoolExecutor(10) as pool:
        list(pool.map(one, jobs))
