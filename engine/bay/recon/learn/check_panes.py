"""Counts the shop panes and the bars between them that came through, as a person would: the cell score hardly moves when one breaks.

Only the ground floor, only cells the label is sure of. The shop ends where, going up, the label first shows a metre with no glass
and no door in any column.

A pane is label glass touching edge to edge, at least 12 cells of it. A built pane is the same in the built cells. Each pane gets
the first word that holds:
    lost    under .3 of it is glass
    split   two or more built panes hold at least .15 of it each
    merged  a built pane holding .15 of it or more also holds .3 of another pane
    kept    one built pane holds at least .6 of it
    part    none of these: glass is left, but no one pane of it is most of the pane

A bar is label cells, neither glass nor open, with glass of the same two panes within 3 cells on opposite sides, at least 3 cells
long. It is `whole` when the built cells are never glass or open all across it, one cell of slip either side allowed, for more than
one cell of its length; else `broken`. A blank wall where the panes were also reads `whole`, so those are counted too (`beside lost`).

    check_panes.py LABELS NAME=CELLS ... [--out DIR] [--most N]

LABELS holds WALL.json; every WALL-0.json directly in it is counted. CELLS is a folder of WALL.npz, or one .npz with WALL/kind
keys, or either after `shapes:` to run the shapes step on it first. Reports only; with --most, exits 1 when a source has more than
N faults (panes not kept and bars broken). --out writes a picture a wall: the label, then each source, faults outlined."""
import argparse
import pathlib
import sys

import cv2
import numpy as np

import labels
from sheets import KINDS

GLASS, OPENING, OFF, DOOR = (KINDS.index(k) for k in ('glass', 'opening', 'not the building', 'door'))
LEAST, LOST, PART, OTHER, KEPT = 12, .3, .15, .3, .6      # cells of a pane; shares of a pane's cells
REACH, LONG, STOREY = 3, 3, 10                            # cells: to the glass beside a bar, a bar's length, the gap over a shop
WORDS = 'kept', 'merged', 'split', 'lost', 'part'
PICTURE = [(0, 0, 0), (200, 200, 200), (235, 235, 160), (230, 160, 60), (40, 40, 220), (40, 120, 40), (30, 30, 30), (200, 80, 200),
           (60, 200, 230), (130, 130, 130), (150, 100, 60), (90, 60, 30)]      # BGR of each kind
PX = 8


def pieces(mask):
    """Touching cells, edge to edge: the number of each cell's piece (0 outside) and how many."""
    n, of = cv2.connectedComponents(mask.astype(np.uint8), connectivity=4)
    return of, n - 1


def shop_top(label):
    """The first row of the shop: rows from here down are counted."""
    lit = (np.isin(label['kind'], (GLASS, DOOR)) & (label['sure'] > 0)).any(1)
    rows = np.nonzero(lit)[0][::-1]                    # from the pavement up
    if not len(rows):
        return 0
    top = rows[0]
    for row in rows[1:]:
        if top - row - 1 >= STOREY:
            break
        top = row
    return int(top)


def panes(label):
    """The label's panes of the ground floor: their number in `of`, and `of` itself."""
    of, n = pieces((label['kind'] == GLASS) & (label['sure'] > 0))
    size = np.bincount(of.ravel(), minlength=n + 1)
    top = shop_top(label)
    return [i for i in range(1, n + 1) if size[i] >= LEAST and np.nonzero(of == i)[0].mean() >= top], of


def bars(label, of, mine):
    """The bars between two of the panes `mine`: (upright, left or upper pane, other pane, cells as a mask)."""
    got = []
    for upright in (True, False):
        o = of if upright else of.T
        kind, sure = (label[k] if upright else label[k].T for k in ('kind', 'sure'))
        use = (sure > 0) & ~np.isin(kind, (GLASS, OPENING, OFF))
        cells = {}
        for y, x in zip(*np.nonzero(use)):
            before, after = o[y, max(x - REACH, 0):x][::-1], o[y, x + 1:x + 1 + REACH]
            a, b = (next((int(i) for i in side if i), 0) for side in (before, after))
            if a in mine and b in mine and a != b:
                cells.setdefault((a, b), []).append((y, x))
        for (a, b), at in cells.items():
            mask = np.zeros(o.shape, np.uint8)
            mask[tuple(np.array(at).T)] = 1
            n, run = cv2.connectedComponents(mask, connectivity=8)
            for i in range(1, n):
                one = run == i
                if one.any(1).sum() >= LONG:
                    got.append((upright, a, b, one if upright else one.T))
    return got


def broken(built, upright, mask):
    """Whether the built cells let glass or air through a bar for more than one cell of its length."""
    kind, mask = (built, mask) if upright else (built.T, mask.T)
    gap = 0
    for y in np.nonzero(mask.any(1))[0]:
        x = np.nonzero(mask[y])[0]
        gap = gap + 1 if np.isin(kind[y, max(x[0] - 1, 0):x[-1] + 2], (GLASS, OPENING)).all() else 0
        if gap > 1:
            return True
    return False


def judge(label, built):
    """A word for each pane, `whole` or `broken` for each bar: (panes [(mask, word)], bars [(mask, word, beside a lost pane)])."""
    if built.shape != label['kind'].shape:
        raise ValueError(f'the built cells are {built.shape}, the label {label["kind"].shape}')
    mine, of = panes(label)
    got, n = pieces((built == GLASS) & (label['sure'] > 0))
    size = np.bincount(of.ravel())
    held = {i: {j: c / size[i] for j, c in enumerate(np.bincount(got[of == i], minlength=n + 1)) if j and c} for i in mine}
    word = {}
    for i in mine:
        big = [j for j, share in held[i].items() if share >= PART]
        if sum(held[i].values()) < LOST:
            word[i] = 'lost'
        elif len(big) >= 2:
            word[i] = 'split'
        elif any(held[q].get(j, 0) >= OTHER for j in big for q in mine if q != i):
            word[i] = 'merged'
        else:
            word[i] = 'kept' if max(held[i].values()) >= KEPT else 'part'
    return ([(of == i, word[i]) for i in mine],
            [(mask, 'broken' if broken(built, up, mask) else 'whole', 'lost' in (word[a], word[b])) for up, a, b, mask in bars(label, of, set(mine))])


def counts(found):
    p, b = found
    words = [w for _, w in p]
    got = {'panes': len(p), **{w: words.count(w) for w in WORDS}}
    got |= {'bars': len(b), 'broken': sum(w == 'broken' for _, w, _ in b), 'beside lost': sum(w == 'whole' and lost for _, w, lost in b)}
    got['faults'] = got['panes'] - got['kept'] + got['broken']
    return got


def line(name, c):
    return (f'{name:24} panes {c["panes"]:4}: ' + ' '.join(f'{w} {c[w]:3}' for w in WORDS)
            + f' | bars {c["bars"]:4}: broken {c["broken"]:3}, whole beside lost {c["beside lost"]:3} | faults {c["faults"]:4}')


def picture(kind, title, found):
    """The cells as colours, each faulty pane and bar of `found` outlined with its word."""
    colour = np.array(PICTURE, np.uint8)[kind]
    pic = cv2.resize(colour, None, fx=PX, fy=PX, interpolation=cv2.INTER_NEAREST)
    faults = [(m, w) for m, w, *_ in (*found[0], *found[1]) if w not in ('kept', 'whole')]
    for mask, word in faults:
        big = cv2.resize(mask.astype(np.uint8), None, fx=PX, fy=PX, interpolation=cv2.INTER_NEAREST)
        edges = cv2.findContours(big, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)[0]      # the holes too: a pane may ring another
        cv2.drawContours(pic, edges, -1, (0, 0, 0), 4)
        cv2.drawContours(pic, edges, -1, (255, 0, 255) if word == 'broken' else (255, 255, 255), 2)
    for mask, word in faults:
        y, x = np.nonzero(mask)
        i = np.argmin((y - y.mean()) ** 2 + (x - x.mean()) ** 2)       # on the pane itself, also when it is a ring or a U
        at = max(int(x[i] * PX) - 20, 0), int(y[i] * PX) + (20 if word == 'broken' else 5)
        cv2.putText(pic, word, at, cv2.FONT_HERSHEY_SIMPLEX, .5, (0, 0, 0), 4, cv2.LINE_AA)
        cv2.putText(pic, word, at, cv2.FONT_HERSHEY_SIMPLEX, .5, (255, 255, 255), 1, cv2.LINE_AA)
    pic = cv2.copyMakeBorder(pic, 26, 6, 0, 0, cv2.BORDER_CONSTANT, value=(255, 255, 255))
    cv2.putText(pic, title, (6, 19), cv2.FONT_HERSHEY_SIMPLEX, .6, (0, 0, 0), 1, cv2.LINE_AA)
    return pic


def source(spec):
    """NAME=[shapes:]PATH as (name, what gives the kinds of a wall)."""
    name, _, path = spec.partition('=')
    shaped, path = path.startswith('shapes:'), pathlib.Path(path.removeprefix('shapes:'))
    if not name or not path.exists():
        raise ValueError(f'not NAME=CELLS: {spec}')
    keys = 'kind', 'out', 'colour'

    def kinds(wall):
        with np.load(path / f'{wall}.npz' if path.is_dir() else path) as z:
            cells = {k: z[k if path.is_dir() else f'{wall}/{k}'] for k in (keys if shaped else keys[:1])}
        if shaped:
            from shapes import shapes
            cells = shapes(cells)
        return cells['kind']
    return name, kinds


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('labels', type=pathlib.Path)
    parser.add_argument('cells', nargs='+', metavar='NAME=CELLS')
    parser.add_argument('--out', type=pathlib.Path)
    parser.add_argument('--most', type=int)
    args = parser.parse_args(argv)
    sources = [source(s) for s in args.cells]
    walls = sorted(args.labels.glob('*-0.json'))
    if not walls:
        parser.error('no WALL-0.json labels there')
    total = {name: {} for name, _ in sources}
    for path in walls:
        label, pics = labels.read(path), []
        mine, of = panes(label)
        print(f'{path.stem}: shop counted up to {(len(label["kind"]) - shop_top(label)) / 10:.1f} m')
        for name, kinds in sources:
            built = kinds(path.stem)
            found = judge(label, built)
            c = counts(found)
            print(line(f'  {name}', c))
            total[name] = {k: total[name].get(k, 0) + v for k, v in c.items()}
            if args.out:
                if not pics:
                    bare = [(of == i, 'kept') for i in mine], []
                    pics.append(picture(label['kind'], f'{path.stem} label', bare))
                pics.append(picture(built, f'{path.stem} {name}: {c["faults"]} faults', found))
        if args.out:
            args.out.mkdir(parents=True, exist_ok=True)
            cv2.imwrite(str(args.out / f'{path.stem}.png'), np.vstack(pics))
    print(f'total, {len(walls)} walls')
    for name, c in total.items():
        print(line(f'  {name}', c))
    return int(args.most is not None and any(c['faults'] > args.most for c in total.values()))


if __name__ == '__main__':
    sys.exit(main())
