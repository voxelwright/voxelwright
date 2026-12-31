"""Pictures of one thing on a green backdrop -> the posed views scan.py reads (#2498).

    python views.py SPEC.json OUT_DIR

SPEC: {"dir": where the pictures are, "cut": keep only down to here (see below), "views": {"front": {"file", "marks": [y1, y2], "mid": x},
"side": {...}, "back": {...}}}

  marks  two heights in pixels that are the same two places in every picture (crown and chin, crown and sole). Generated pictures
         never agree on scale; these put them on one.
  mid    where the thing's middle line is, in pixels. Left out: the middle of the outline.
  cut    where to end the thing below, counted in marks: 0 is the first mark, 1 the second.

`side` shows their left side, nose to the picture's left. The right side is its mirror unless "right" is given.
The camera stands far off with a narrow angle, because such pictures have next to no perspective.
"""
import json, math, os, sys
import cv2
import numpy as np

SIZE, SPAN, FOV = 1024, 1.1, 12.0
TURN = {'front': 0, 'side': 90, 'back': 180, 'right': 270}


def keyed(path):
    """RGBA, 0..1: the green taken out, and out of the edges of what is left."""
    im = cv2.imread(path)[..., ::-1].astype(np.float32) / 255
    r, g, b = im[..., 0], im[..., 1], im[..., 2]
    over = g - np.maximum(r, b)
    a = np.clip(1 - (over - .06) / .26, 0, 1)
    back = np.median(im[:12].reshape(-1, 3), 0)
    rgb = np.where(a[..., None] > .02, (im - back * (1 - a[..., None])) / np.maximum(a[..., None], .02), 0)
    rgb[..., 1] = np.minimum(rgb[..., 1], np.maximum(rgb[..., 0], rgb[..., 2]))
    n, lab, st, _ = cv2.connectedComponentsWithStats((a > .5).astype(np.uint8))
    keep = np.isin(lab, [i for i in range(1, n) if st[i, 4] > .002 * lab.size])
    a = a * cv2.dilate(keep.astype(np.uint8), np.ones((9, 9)))
    return np.dstack([np.clip(rgb, 0, 1), a])


def main(spec, out):
    s = json.load(open(spec))
    os.makedirs(out, exist_ok=True)
    pics = {}
    for k, v in s['views'].items():
        im = keyed(os.path.join(os.path.dirname(os.path.abspath(spec)), os.path.expanduser(s.get('dir', '.')), v['file']))
        y1, y2 = v['marks']
        if 'cut' in s:
            im[int(round(y1 + (y2 - y1) * s['cut'])):, :, 3] = 0
        ys, xs = np.nonzero(im[..., 3] > .5)
        pics[k] = (im, 1 / (y2 - y1), y1, v.get('mid', (xs.min() + xs.max() + 1) / 2), (xs.min(), xs.max() + 1, ys.min(), ys.max() + 1))
    # In marks: how far the thing reaches to each side of its middle, above the first mark and below.
    top = min((b[2] - y1) * k for _, k, y1, _, b in pics.values())
    low = max((b[3] - y1) * k for _, k, y1, _, b in pics.values())
    half = max(max(mid - b[0], b[1] - mid) * k for _, k, _, mid, b in pics.values())
    scale = SIZE / SPAN / max(low - top, 2 * half)
    d = SPAN / 2 / math.tan(math.radians(FOV) / 2)
    frames = []
    if 'right' not in pics:
        pics['right'] = None
    done = {}
    for k in TURN:
        if pics[k] is None:
            view = done['side'][:, ::-1]
        else:
            im, unit, y1, mid, _ = pics[k]
            z = unit * scale
            pre = np.dstack([im[..., :3] * im[..., 3:], im[..., 3]])
            m = np.float32([[z, 0, SIZE / 2 - mid * z], [0, z, SIZE / 2 - (y1 * z + (top + low) / 2 * scale)]])
            pre = cv2.warpAffine(pre, m, (SIZE, SIZE), flags=cv2.INTER_AREA if z < 1 else cv2.INTER_CUBIC)
            a = np.clip(pre[..., 3:], 0, 1)
            view = np.dstack([np.clip(pre[..., :3] / np.maximum(a, 1e-3), 0, 1), a])
        done[k] = view
        name = f'{k}.png'
        w = (np.dstack([view[..., 2], view[..., 1], view[..., 0], view[..., 3]]) * 255 + .5).astype(np.uint8)
        cv2.imwrite(os.path.join(out, name), w)
        t = math.radians(TURN[k])
        c, n = round(math.cos(t), 6), round(math.sin(t), 6)
        # Camera to world: right, up, backward, place. At 0 it stands at -Y and sees the front; at 90 at +X, their left.
        frames.append({'file_path': name, 'name': k, 'transform_matrix': [[c, 0, n, n * d], [n, 0, -c, -c * d], [0, 1, 0, 0], [0, 0, 0, 1]]})
    json.dump({'camera_angle_x': math.radians(FOV), 'mesh_scale': 1.0, 'frames': frames}, open(os.path.join(out, 'transforms.json'), 'w'), indent=1)
    # What a unit of the scan is in marks, and where the first mark lies in it: the fit reads this.
    json.dump({'unit': SIZE / SPAN / scale, 'first': (top + low) / 2}, open(os.path.join(out, 'scale.json'), 'w'))
    sheet = np.hstack([cv2.resize(np.uint8(done[k][..., 2::-1] * done[k][..., 3:] * 255), (512, 512), interpolation=cv2.INTER_AREA) for k in TURN])
    for y in range(0, 512, 64):
        sheet[y] = np.maximum(sheet[y], 60)
    cv2.imwrite(os.path.join(out, 'sheet.png'), sheet)
    print(f'{out}: one unit is {SIZE / SPAN / scale:.4f} marks')


main(*sys.argv[1:3])
