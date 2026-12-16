"""Every USGS 3DEP return over a box, at the survey's full density.

The city bake reads the same survey to depth 9. Walls need depth 10, where this block has 88 to 96 returns
a square metre in plan.

    lidar_points.py EAST0 EAST1 NORTH0 NORTH1 OUT.npz      # EPSG:26910 metres"""
import io
import json
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

import laspy
import numpy as np
import pyproj

EPT = 'https://usgs-lidar-public.s3.amazonaws.com/CA_SanFrancisco_1_B23'
FIELDS = {'cls': 'classification', 'i': 'intensity', 'rn': 'return_number', 'nr': 'number_of_returns', 't': 'gps_time'}


def get(url):
    for tries in range(5):
        try:
            return urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'village-engine'}), timeout=60).read()
        except OSError:
            if tries == 4:
                raise


def points(x0, x1, n0, n1):
    out = pyproj.Transformer.from_crs(26910, 3857, always_xy=True)
    corners = np.array([out.transform(a, b) for a in (x0, x1) for b in (n0, n1)])
    lo, hi = corners.min(0), corners.max(0)
    b = json.loads(get(EPT + '/ept.json'))['bounds']
    nodes = []

    def walk(root):
        for key, count in json.loads(get(f'{EPT}/ept-hierarchy/{root}.json')).items():
            depth, x, y, _ = map(int, key.split('-'))
            s = (b[3] - b[0]) / 2 ** depth
            if b[0] + x * s > hi[0] or b[0] + (x + 1) * s < lo[0] or b[1] + y * s > hi[1] or b[1] + (y + 1) * s < lo[1]:
                continue
            if count == -1 and key != root:
                walk(key)
            elif count > 0:
                nodes.append(key)

    def read(key):
        las = laspy.read(io.BytesIO(get(f'{EPT}/ept-data/{key}.laz')))
        x, y = np.array(las.x), np.array(las.y)
        q = (x >= lo[0]) & (x <= hi[0]) & (y >= lo[1]) & (y <= hi[1])
        return np.c_[x[q], y[q], np.array(las.z)[q]], {k: np.array(getattr(las, v))[q] for k, v in FIELDS.items()}

    walk('0-0-0-0')
    with ThreadPoolExecutor(12) as pool:
        parts = list(pool.map(read, nodes))
    p = np.vstack([a for a, _ in parts])
    e, n = pyproj.Transformer.from_crs(3857, 26910, always_xy=True).transform(p[:, 0], p[:, 1])
    q = (e >= x0) & (e <= x1) & (n >= n0) & (n <= n1)
    return {'x': e[q], 'n': n[q], 'y': p[q, 2], **{k: np.concatenate([f[k] for _, f in parts])[q] for k in FIELDS}}


if __name__ == '__main__':
    x0, x1, n0, n1 = map(float, sys.argv[1:5])
    got = points(x0, x1, n0, n1)
    np.savez_compressed(sys.argv[5], **got)
    print(f"{len(got['x'])} returns, {len(got['x']) / ((x1 - x0) * (n1 - n0)):.1f} a square metre")
