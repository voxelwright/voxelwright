"""What the answers of place.py lose of the real windows, signs, openings and doors, apart from the scraps a label leaves (#1867).

things.read covers an uneven region with boxes, so the frame round a door comes out as "windows" one cell wide. They are no things,
and counted with the rest they hide what a change is worth. Small lettering, under 30 cm, goes out with them. This counts real things alone, at as many false parts for every run,
and beside them the walls the heads were taught on, which says whether more labels can help.

    misses.py SHEETS ANSWERS.npz ... [--false 112] [--rows 42]      # SHEETS: folders of labelled sheets, comma between, the later one wins

Taught walls are those place.run marks with a star. Of a `--begun` run the star may stand on walls its heads never saw.
The rows counted are the lowest of each sheet named ID-0, 42 of 10 cm: the ground floor."""
import argparse
import collections
import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import place as Q  # noqa: E402
import things as T  # noqa: E402

KINDS = 'window', 'sign', 'opening', 'door'
ACROSS = {'sign': 3, 'opening': 6}      # cells a real thing measures at its narrowest; a window or a door 4


def real(things):
    """Which are wide enough not to be a strip of frame or a piece of a letter."""
    least = np.array([ACROSS.get(k, 4) for k in T.WHATS])
    return np.minimum(things['y1'].astype(int) - things['y0'], things['x1'].astype(int) - things['x0']) >= least[things['what']]


def ground(things, height, rows):
    return (things['y0'].astype(int) + things['y1']) / 2 > height - rows


def tally(wall, cut, rows):
    """What a wall keeps at a cut: {kind: [things, among the proposals, kept, false parts kept]}. A part over a scrap is not false."""
    own, sure, truth, known = wall
    keep = Q.choose(own, sure, cut)
    there, kept = Q.matched(own, sure, truth) != Q.NONE, Q.matched(own[keep], sure[keep], truth)
    use, out = real(truth) & ground(truth, len(known), rows), collections.defaultdict(lambda: np.zeros(4, int))
    for q, u, a, b in zip(truth, use, there, kept != Q.NONE):
        if u:
            out[T.WHATS[q['what']]] += [1, a, b, 0]
    for i in np.setdiff1d(np.arange(len(keep)), kept):
        q = own[keep[i]]
        if ground(own[keep[i:i + 1]], len(known), rows)[0] and known[q['y0']:q['y1'], q['x0']:q['x1']].mean() > .4:
            out[T.WHATS[q['what']]][3] += 1
    return out


def total(walls, cut, rows):
    got = [tally(w, cut, rows) for w in walls]
    return {k: sum((g[k] for g in got), np.zeros(4, int)) for k in KINDS}


def walls_of(path, sheets, taught):
    """The walls of one file of answers that its net was, or was not, taught on. The star is place.run's."""
    with np.load(path) as z:
        files = collections.defaultdict(dict)
        for k in z.files:
            n, rest = k.split('/', 1)
            files[n][rest] = k
        for n, a in files.items():
            name = n.rstrip('*')
            if n.endswith('*') != taught or not name.endswith('-0') or 'asked' not in a or 'own/box' not in a or name not in sheets:
                continue
            own = Q.decoded({k[4:]: z[v] for k, v in a.items() if k.startswith('own/')})
            # a wall it was taught on has no cells saved: there the cells' vote is left out
            vote = Q.AGREE * np.clip(Q.agreement(own, z[a['cells/chance']]), -3, 1) if 'cells/chance' in a else 0
            with np.load(sheets[name]) as s:
                known = s['sure'] > 0
            yield own, np.log(z[a['own/first']] + 1e-4) + np.log(z[a['own/second']] + 1e-4) + vote, z[a['asked']], known


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('sheets')
    ap.add_argument('answers', nargs='+')
    ap.add_argument('--false', type=int, default=112, help='false parts allowed on the walls it was not taught on')
    ap.add_argument('--rows', type=int, default=42)
    a = ap.parse_args()
    sheets = {p.stem: p for f in a.sheets.split(',') for p in sorted(pathlib.Path(f).glob('*.npz'))}
    new, old = ([w for p in a.answers for w in walls_of(p, sheets, t)] for t in (False, True))
    if not new:
        sys.exit('none of the sheets is a ground floor these answers were not taught on')
    cut = next((c for c in np.arange(-8, 0, .05) if sum(v[3] for v in total(new, c, a.rows).values()) <= a.false), 0.)
    print(f'cut {cut:.2f}; of each kind: among the proposals, kept, of how many, false parts kept')
    for name, walls in ('not taught', new), ('taught', old):
        got = total(walls, cut, a.rows)
        print(f'{name}, {len(walls)} walls:', '; '.join(f'{k} {v[1]} {v[2]} of {v[0]}, {v[3]}' for k, v in got.items()), '; all', *sum(got.values())[[1, 2, 0, 3]])


if __name__ == '__main__':
    main()
