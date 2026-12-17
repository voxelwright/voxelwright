"""Shifts read by eye on enlarged crops of a rectified pair, against the model's shift and the fused sheet.

    eye.py ID RUN

The readings were written down from `pair/*.jpg` before looking at any model's answer there. Each is an edge of one
surface found in both pictures; the place it is compared at lies inside that surface, not on the edge."""
import json
import sys

import numpy as np

import cut
import fuse
import split
import world

READ = {     # name, kind, pixel inside the surface in the left picture, shift in pixels
    'E01': ('2-1024586935336952-768035585127174', [
        ('bay window casing', 'wall', 693, 790, 113.6), ('bay window sash', 'opening', 780, 800, 110.8),
        ('wall window casing', 'wall', 967, 590, 69.8), ('wall window sash', 'opening', 1035, 590, 59.3),
        ('bay cornice fascia', 'ledge', 700, 373, 125.4), ('street cornice', 'ledge', 900, 1318, 127.0)]),
    'W03': ('2-3005049249625874-224183997346836', [
        ('bay post', 'wall', 683, 710, 171.7), ('transom light', 'opening', 755, 703, 161.4), ('sash', 'opening', 740, 755, 160.1),
        ('frieze blocks', 'ledge', 860, 117, 239.5), ('red street cornice', 'ledge', 700, 1245, 173.8),
        ('shop fascia', 'wall', 700, 1330, 94.8), ('entry keystone', 'ledge', 820, 1335, 92.1), ('entry arch ring', 'wall', 738, 1390, 89.0),
        ('entry gate', 'opening', 757, 1440, 80.4)])}

if __name__ == '__main__':
    name, run = sys.argv[1:3]
    wall, index = cut.Wall(name), json.loads((cut.PACK / name / 'index.json').read_text())
    label, read = READ[name]
    p = next(p for p in index['pair'] if p['name'] == label)
    raw = run.removesuffix('+fit')
    move = np.load(split.OUT / f'stacks/move-{raw}-{name}.npy') if run.endswith('+fit') else np.zeros((len(index['views']), 6))
    seen = np.load(split.OUT / 'out' / raw / name / f'{label}-L.npz')['shift']
    stack = np.load(split.OUT / f'stacks/{run}-{name}.npz')
    mid = [fuse.middle(stack[f's{j}'].astype(float)) for j in range(len(wall.strips))]
    A, B = (move[index['views'].index(p[s]['view'])] for s in 'LR')
    L, R = p['L'], p['R']

    def place(x, y, d):
        ray = np.array([(x + .5 - L['cx']) / L['f'], (y + .5 - L['cy']) / L['f'], 1]) @ np.array(L['axes']) @ world.rotation(A[3:])
        axes = np.array(R['axes']) @ world.rotation(B[3:])
        across = np.cross((x - d + .5 - R['cx']) / R['f'] * axes[0] + axes[2], axes[1])
        c, e = np.array(L['centre']) + A[:3], np.array(R['centre']) + B[:3]
        return np.array(index['origin']) + c + ray * (across @ (e - c)) / (across @ ray)

    print(f'{name} {run}: shift by eye and by the model (px), distance out of the wall line by eye, by this pair, on the sheet (cm)')
    miss = []
    for what, kind, x, y, d in read:
        m = float(np.median(seen[y - 1:y + 2, x - 1:x + 2]))
        X = np.stack([place(x, y, d), place(x, y, m)])
        strip, along, up, out = fuse.locate(wall.strips, X)
        j, s = strip[0], wall.strips[strip[0]]
        near = mid[j][max(0, int((s.y1 - up[0]) / .1)), int(along[0] / .1)] if j >= 0 else np.nan
        miss.append((near - out[0]) * 100)
        print(f'  {what:20s} {kind:8s} {d:6.1f} {m:6.1f}   {out[0] * 100:6.1f} {out[1] * 100:6.1f} {near * 100:6.1f}   off {miss[-1]:+5.1f}' + ('' if j >= 0 else '  (outside every strip)'))
    miss = np.array(miss)
    print(f'  within 10 cm on the sheet: {(abs(miss) <= 10).sum()} of {len(miss)}, not shown {np.isnan(miss).sum()}, median miss {np.nanmedian(abs(miss)):.1f} cm')
