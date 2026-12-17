"""One wall, row under row at one scale: the photographs, the label, then each answer. `kind` in flat colours, or the answer's own colour.

    rows.py SHEET.npz OUT.png [--paint] [--scale 8] NAME=ANSWERS.npz ...      # an answers file holds WALL/kind, WALL/out, WALL/colour"""
import argparse
import pathlib
import sys

import cv2
import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
from sheets import KINDS, PX, agree  # noqa: E402

INK = np.array([(25, 25, 25), (205, 205, 200), (240, 170, 60), (60, 120, 220), (250, 240, 90), (190, 60, 50), (150, 60, 170), (70, 170, 90),
                (240, 110, 170), (90, 220, 220), (150, 110, 70), (85, 85, 85)], np.uint8)


def photograph(s):
    """Each column from the view that faces it most squarely."""
    best = np.where(s['seen'][:, ::PX, ::PX], s['ray'][..., 2].astype(float), -1).mean(1).argmax(0)
    out = np.zeros(s['rgb'].shape[1:], np.uint8)
    for c, v in enumerate(best):
        out[:, c * PX:(c + 1) * PX] = s['rgb'][v][:, c * PX:(c + 1) * PX]
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('sheet')
    ap.add_argument('to')
    ap.add_argument('answers', nargs='*')
    ap.add_argument('--paint', action='store_true')
    ap.add_argument('--scale', type=int, default=PX)
    a = ap.parse_args()
    with np.load(a.sheet) as f:
        s = dict(f)
    name, (h, w) = pathlib.Path(a.sheet).stem, s['kind'].shape
    rows = [('photographs', cv2.resize(photograph(s), (w * a.scale, h * a.scale), interpolation=cv2.INTER_AREA))]

    def cells(q):
        img = (np.clip(q['colour'].astype(float), 0, 1) ** (1 / 2.2) * 255).astype(np.uint8) if a.paint else INK[q['kind']]
        img = np.where((s['sure'] > 0)[..., None], img, img // 3)      # dim where nobody knows the truth
        return np.repeat(np.repeat(img, a.scale, 0), a.scale, 1)

    rows.append(('label, by eye', cells(s)))
    for q in a.answers:
        title, path = q.split('=', 1)
        with np.load(path) as f:
            if f'{name}/kind' not in f:
                continue
            mine = {k: f[f'{name}/{k}'] for k in ('kind', 'out', 'colour')}
        rows.append((f'{title}: {agree(mine, s)["mean found"]:.2f}', cells(mine)))
    page = []
    for title, img in rows:
        bar = np.full((26, w * a.scale, 3), 255, np.uint8)
        cv2.putText(bar, title, (6, 19), 0, .6, (0, 0, 0), 1, cv2.LINE_AA)
        page += [bar, img]
    key = np.full((30, w * a.scale, 3), 255, np.uint8)
    for k, kind in enumerate(KINDS):
        x = 6 + k * 150
        cv2.rectangle(key, (x, 7), (x + 16, 23), tuple(int(v) for v in INK[k]), -1)
        cv2.putText(key, kind, (x + 21, 20), 0, .45, (0, 0, 0), 1, cv2.LINE_AA)
    cv2.imwrite(a.to, np.vstack(page + ([] if a.paint else [key]))[..., ::-1])


if __name__ == '__main__':
    main()
