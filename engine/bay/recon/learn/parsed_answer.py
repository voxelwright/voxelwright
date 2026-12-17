"""What the hand-written reader says (ROOT/parsed/<ID>-merged.json, build.py's form) as the answer part of a sheet, so
that `sheets.agree` can judge it as it judges a model. It goes through labels.py, so both are laid into cells one way.

    parsed_answer.py PARSED.json MASS H W OUT.npz

Bands are trim, a window is glass with a frame 10 cm wide and its bars, a cut is an opening, a gate metalwork. Lettering
is not in the file and pavement is not marked, so `sign` and `not the building` are never answered."""
import json
import pathlib
import sys

import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent), str(HERE.parent.parent)]
import bake  # noqa: E402  (the palette's Python twin)
import labels  # noqa: E402

BAR = .1


def label(spec, mass):
    m = spec['masses'][mass]
    start = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.asarray(m['front'], float), axis=0), axis=1))]
    tones = np.clip(bake.palette(), 0, 1)
    hexed = lambda name: '#' + ''.join(f'{int(round(v * 255)):02x}' for v in tones[spec['colours'][name][1]])
    shapes = []

    def box(kind, a0, a1, y0, y1, out, colour):
        if a1 - a0 > 1e-6 and y1 - y0 > 1e-6:
            shapes.append({'kind': kind, 'box': [a0, y0, a1, y1], 'out': out, 'colour': hexed(colour)})

    def pane(a0, a1, y0, y1, out, q, rim):
        """Glass with a rim, and the bars across and up it."""
        bar = q.get('sash') or q.get('frame', 'sash')
        box(rim, a0, a1, y0, y1, out, bar)
        box('glass', a0 + BAR, a1 - BAR, y0 + BAR, y1 - BAR, out, q.get('behind') or 'glass')
        for v in q.get('rails', []):
            y = y0 + (y1 - y0) * v
            box('frame', a0 + BAR, a1 - BAR, y - BAR / 2, y + BAR / 2, out, bar)
        for v in q.get('mullions', []):
            a = a0 + (a1 - a0) * v
            box('frame', a - BAR / 2, a + BAR / 2, y0 + BAR, y1 - BAR, out, bar)

    for q in spec['marks']:
        if q['mass'] != mass:
            continue
        at = 0 if q['face'] == 'all' else start[q['face']]
        a0, a1 = (at + v for v in q.get('a', [0, start[-1] if q['face'] == 'all' else start[q['face'] + 1] - at]))
        (y0, y1), deep = q['y'], q.get('deep', .1)
        if q['kind'] == 'paint':
            box('wall', a0, a1, y0, y1, 0, q['colour'])
        elif q['kind'] == 'band':
            box('trim', a0, a1, y0, y1, q['out'], q['colour'])
        elif q['kind'] == 'cut':
            box('opening', a0, a1, y0, y1, -deep, 'shade')
        elif q['kind'] == 'window':
            pane(a0, a1, y0, y1, -deep, q, 'door' if q.get('what') == 'door' else 'frame')
        elif q['kind'] == 'door':
            m0, m1 = (at + v for v in q.get('entry', q['a']))
            box('wall', m0, m1, y0, max(y1, q.get('transom', [0, 0])[1]), -deep / 2, q.get('side', 'wall'))
            if q.get('fill') == 'solid':
                box('door', a0, a1, y0, y1, -deep, q.get('leaf', q.get('frame', 'sash')))
            elif q.get('fill') == 'bars':
                box('metalwork', a0, a1, y0, y1, -deep, q.get('frame', 'sash'))
            else:
                box('door', a0, a1, y0, y1, -deep, q.get('leaf', q.get('frame', 'sash')))
                box('glass', a0 + BAR, a1 - BAR, y0 + max(q.get('panel', .2), BAR), y1 - BAR, -deep, q.get('behind') or 'glass')
                if q.get('leaves') == 2:
                    box('door', (a0 + a1) / 2 - BAR / 2, (a0 + a1) / 2 + BAR / 2, y0, y1, -deep, q.get('frame', 'sash'))
            if q.get('transom'):
                pane(a0, a1, *q['transom'], -deep, {'frame': q.get('frame', 'sash'), 'behind': q.get('behind')}, 'frame')
    return {'length': float(start[-1]), 'y': m['y'], 'kind': 'wall', 'colour': hexed(m['wall']), 'out': 0, 'shapes': shapes}


def answer(spec, mass, h, w):
    got = labels.answer(label(spec, mass))
    if got['kind'].shape[1] != w or abs(got['kind'].shape[0] - h) > 3:
        raise ValueError(f'the parsed wall is {got["kind"].shape}, not {(h, w)}')
    return got


if __name__ == '__main__':
    with open(sys.argv[1]) as f:
        got = answer(json.load(f), *(int(v) for v in sys.argv[2:5]))
    np.savez_compressed(sys.argv[5], **got)
