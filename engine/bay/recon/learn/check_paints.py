"""Is a front in the pack painted as its sheet says? Every seen cell of the sheets is looked up in the bundle the game loads.

    check_paints.py SHEETS GAME          # SHEETS: the painted answers, GAME: pack.mjs's folder, solids beside the sheets

A cell the pack gives no paint of its own is drawn in its tint, and is compared as the game draws that by day. Fails where a
paint is farther than LEAST in OKLab from the sheet. Needs VW_RECON. Nothing here reads a photograph."""
import argparse
import json
import pathlib
import subprocess
import sys

import numpy as np

import answer_cells as ac
import block
import bake
import blades
import cells
import world

LEAST = .005


def witnesses(front, spec, made, sheets):
    """The game's cells of a solid that show a sheet's own paint, with the paint and the kind."""
    xyz, kinds = cells.unpack(made['runs'])
    survey = xyz + [0, int(cells.index(bake.SEA)), 0]       # the solid stands on the city's heights, the sheet on the survey's
    guess = np.zeros(len(made['runs']) // 5, bool)
    guess[made.get('frontGuesses', [])] = True
    runs = np.asarray(made['runs']).reshape(-1, 5)
    guess = np.repeat(guess, runs[:, 1] - runs[:, 0])
    material = np.array([ac.MATERIAL.get(name, 0) for name in ac.KINDS])
    ids = [i for i, m in enumerate(front['masses']) if not m.get('slab') and m in spec['masses']]
    for j, i in enumerate(ids):
        if i not in sheets:
            continue
        sheet = sheets[i]
        at = ac.unfold(spec, j, survey, kinds)[1]
        want = material[sheet['kind']]
        use = (at >= 0) & (want != 0) & (want != ac.MATERIAL['glass'])
        if 'blades' in sheet:       # a board square to the wall is painted as itself, not as the wall behind it
            boards = set(map(tuple, blades.cells_of(sheet['blades'], spec, j)[0].tolist()))
            use &= ~np.array([tuple(p) in boards for p in survey[at.ravel()].tolist()]).reshape(at.shape)
        use[use] &= ~guess[at[use]] & ((kinds[at[use]] & 15) == want[use])
        yield xyz[at[use]], sheet['colour'][use].astype(float), sheet['kind'][use]


def drawn(material, tint, paint):
    own = (np.stack([paint >> s & 1023 for s in (0, 10, 20)], -1) / 1023) ** 2
    palette = np.stack([ac.DRAWN[m][t] if m in ac.DRAWN else np.full(3, np.nan) for m, t in zip(material, tint)])
    return np.where((paint >= 0)[:, None], ac.oklab(own), palette)


def check(folder, game):
    baker = pathlib.Path(__file__).resolve().parents[3] / 'sf/landmark-baker/Cargo.toml'
    index = {row['id']: row['file'] for row in json.loads((world.ROOT / 'fronts/index.json').read_text())['fronts']}
    rows, ask = [], []
    for entry in json.loads((game / 'audit.json').read_text()):
        name = pathlib.Path(entry['file']).stem
        front = json.loads((world.ROOT / 'fronts' / index[name]).read_text())
        spec, _ = block.described(front, True, block.heights(front)[0])
        sheets = {}
        for path in folder.glob(name + '-*.npz'):
            with np.load(path) as z:
                sheets[int(path.stem.rsplit('-', 1)[1])] = {k: z[k] for k in ('kind', 'colour', 'blades') if k in z}
        for xyz, colour, kind in witnesses(front, spec, json.loads((folder / 'solids' / entry['file']).read_text()), sheets):
            rows.append((name, colour, kind))
            ask.append(np.c_[np.full(len(xyz), entry['sort']), xyz - entry['origin']])
    ask = '\n'.join(' '.join(map(str, r)) for r in np.concatenate(ask).tolist())
    said = subprocess.run(['cargo', 'run', '--quiet', '--release', '--manifest-path', baker, '--bin', 'paints', '--', game / 'dist/bay/landmarks.bin'],
                          input=ask, capture_output=True, text=True, check=True).stdout
    material, tint, paint = np.array([r.split() for r in said.splitlines()], np.int64).T
    names = np.concatenate([np.full(len(k), n) for n, _, k in rows])
    kind = np.concatenate([k for _, _, k in rows])
    want = ac.oklab(np.concatenate([c for _, c, _ in rows]))
    missing = material == 0         # the ground or a neighbour took the cell
    got = drawn(material, tint, paint)
    off = np.linalg.norm(got - want, axis=1)
    far = 0
    print('front  wall cells  middle  worst   all cells  middle  worst  without its own')
    for n in np.unique(names):
        a = (names == n) & ~missing
        w = a & (kind == ac.K['wall'])
        far += (~(off[a] <= LEAST)).sum()
        print(f'{n:5s} {w.sum():11d} {np.median(off[w]):7.4f} {off[w].max():6.4f} {a.sum():11d} {np.median(off[a]):7.4f} {off[a].max():6.4f} {(paint[a] < 0).sum():16d}')
    print(f'{(~missing).sum()} cells, {missing.sum()} taken by the ground or a neighbour, {far} farther than {LEAST} from their sheet')
    return far


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('sheets', type=pathlib.Path)
    parser.add_argument('game', type=pathlib.Path)
    args = parser.parse_args()
    sys.exit(bool(check(args.sheets, args.game)))
