"""Read a street of net answers, shape and paint them, optionally build and check a private game."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import functools
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

for key in ('OPENBLAS_NUM_THREADS', 'MKL_NUM_THREADS', 'OMP_NUM_THREADS'):
    os.environ[key] = '1'

import cv2
import numpy as np

import entrance
import gates
import leaves
import measured
import metal
import mix
import shapes
import sheets
import shop
import signs

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import more_masks  # noqa: E402


def read(path, reserved):
    views = path.with_suffix('.views').read_text().split()
    if not views or not all(v.isdecimal() for v in views) or reserved.intersection(views):
        raise ValueError(f'{path}: missing, invalid or reserved view')
    # A training archive may also contain answers. Never load those members.
    with np.load(path) as z:
        if 'rgb' in z:
            rgb = z['rgb']
        else:
            if {k for k in z if k.startswith('jpg')} != {f'jpg{i}' for i in range(len(views))}:
                raise ValueError(f'{path}: inconsistent view count')
            rgb = np.stack([cv2.imdecode(z[f'jpg{i}'], 1)[..., ::-1] for i in range(len(views))])
        seen, ray = z['seen'], z['ray']
        if (ray.ndim != 4 or ray.shape[0] != len(views) or ray.shape[-1] != 3
                or seen.shape != (len(views), ray.shape[1] * sheets.PX, ray.shape[2] * sheets.PX)
                or rgb.shape != (*seen.shape, 3) or seen.dtype != bool or rgb.dtype != np.uint8):
            raise ValueError(f'{path}: inconsistent views')
        turn = z['turn'] if 'turn' in z else np.zeros(ray.shape[2])
        if turn.shape != (ray.shape[2],):
            raise ValueError(f'{path}: inconsistent face indices')
        return views, dict(rgb=rgb, seen=seen, ray=ray, turn=turn)


@functools.cache
def segment():
    import torch
    from detect import PIXELS
    from transformers import AutoModelForSemanticSegmentation
    torch.set_num_threads(3)
    torch.set_num_interop_threads(1)
    model = AutoModelForSemanticSegmentation.from_pretrained(PIXELS[0], revision=PIXELS[1], local_files_only=True).eval()
    return lambda p: more_masks.exclude(np.ascontiguousarray(p[..., ::-1]), model, 'cpu') > 0


def masks(dest, rgb):
    """Cache the mask by the pixels, including their order and dimensions."""
    key = hashlib.sha256(rgb).hexdigest()
    if dest.exists():
        with np.load(dest) as old:
            if old['key'] == key:
                hide = old['mask']
                if hide.shape == rgb.shape[:-1] and hide.dtype == bool:
                    return hide, 'cached'
    exclude = segment()
    hide = np.stack([exclude(p) for p in rgb])
    tmp = dest.with_suffix('.tmp.npz')
    np.savez_compressed(tmp, key=key, mask=hide)
    tmp.replace(dest)
    return hide, 'made'


def unseen(seen, hide):
    """A single clear pixel in any view is enough to rule out complete cover."""
    clear = (seen & ~hide).any(axis=0)
    h, w = clear.shape
    px = sheets.PX
    return ~clear.reshape(h // px, px, w // px, px).any((1, 3))


def infill(answer, blind):
    """Use a flat continuation of this wall, never the net's guesses behind an obstruction."""
    wall = sheets.KINDS.index('wall')
    use = ~blind & (answer['kind'] == wall)
    if not use.any():
        use = ~blind & ~np.isin(answer['kind'], [0, sheets.KINDS.index('not the building'), sheets.KINDS.index('opening')])
    if use.any():
        paint, count = np.unique(answer['colour'][use], axis=0, return_counts=True)
        colour = paint[count.argmax()]
    else:
        colour = [.18] * 3  # no paint on the entire sheet
    answer['kind'][blind] = wall
    answer['out'][blind] = 0
    answer['colour'][blind] = colour
    answer['guessed'] = blind


def shape(path):
    start = time.monotonic()
    # The delivered reader uses the winning kind, even when it includes
    # probabilities. Passing chance to shapes would join more panes.
    with np.load(path) as z:
        net = {k: z[k] for k in ('kind', 'out', 'colour')}
        # `things`, `sure`: whole windows from place.py. They go on last, over the wall made whole behind a fire escape too,
        # or its iron would cut them and they would hide it.
        own = (z['things'], z['sure']) if 'things' in z else None
        if 'chance' in z:
            net['chance'] = z['chance']
        if 'foot_rows' in z:
            net.update({k: z[k] for k in ('foot_rows', 'foot', 'foot_source')})

    def drawn(cells):
        cells = {k: cells[k] for k in ('kind', 'out', 'colour')}
        got = shapes.shapes(cells)
        if own:
            mixed = mix.mixed(got, cells, *own)
            got = got | {k: mixed[k].astype(got[k].dtype) for k in cells}
        return got
    a = drawn(net)
    escape = metal.beneath(net, len(net['kind']) - (28 if path.stem.endswith('-0') else 0))
    if escape:      # straight windows need the wall without its fire escapes
        net['escape'] = escape | drawn(escape)
    return a, net, time.monotonic() - start


def paint(paths, jobs, cache, out, reserved):
    tables, answers, nets, covered, times, seen, results, deep = [], [], [], [], [], [], [], []
    for path in paths:
        a, net, seconds = jobs[path].result()
        start = time.monotonic()
        views, sheet = read(path, reserved)
        if net['kind'].shape != sheet['ray'].shape[1:3]:
            raise ValueError(f'{path}: answer and sheet disagree')
        hide, status = masks(cache / path.name, sheet['rgb'])
        blind = unseen(sheet['seen'], hide)
        inferred = np.zeros_like(blind)
        if path.stem.endswith('-0'):
            ground = sheet, hide
            inferred, unknown = shop.refine(a, net, sheet, hide, blind, views)
            (out / f'{path.stem}.unknown.json').write_text(json.dumps(unknown, indent=2) + '\n')
        owner, _ = shapes.pieces(a)
        covered.append((blind, inferred))
        deep.append(leaves.behind(sheet, hide, a['approaches']) if len(a.get('approaches', [])) else None)
        tables.append(measured.look(sheet, views, owner, a['out'], hide))
        answers.append((a, owner))
        nets.append(net)
        seen.append((sheet, hide) if 'escape' in net else None)
        times.append((seconds + time.monotonic() - start, len(views), status))
    start = time.monotonic()
    if any(t for t, _ in tables):
        solved = measured.solve(tables)
    else:
        solved = [np.full((len(sizes), 4), np.nan) for _, sizes in tables]
    gain, neutrals = measured.balance(tables, solved, answers, nets)
    shared = (time.monotonic() - start) / len(paths)
    for path, (a, owner), c, net, (blind, inferred), (elapsed, views, status), back, neutral in zip(
            paths, answers, solved, nets, covered, times, deep, neutrals):
        start = time.monotonic()
        result = measured.repaint(a, owner, c, gain, net=net, neutral=neutral)
        result.update({k: a[k] for k in ('display', 'approaches') if k in a})
        if back is not None:        # what the photographs show in each entry: glazed or painted, for leaves.py
            result['behind'] = back
        infill(result, blind)
        result['guessed'] |= inferred
        results.append(result)
        print(path.stem, views, 'masks', status, len(c), 'shapes painted,', result['guessed'].sum(), 'cells guessed,',
              round(elapsed + shared + time.monotonic() - start, 2), 's', flush=True)
    if any(seen):
        metal.front(survey(paths[0]), [int(p.stem.rsplit('-', 1)[1]) for p in paths], seen, nets, results)
    if paths[0].stem.endswith('-0') and np.any(nets[0]['kind'][-gates.ROWS:] == shop.METAL):
        gates.fit(survey(paths[0])['masses'][0], nets[0], results[0], *ground)
    for path, result, (a, owner), neutral, net in zip(paths, results, answers, neutrals, nets):
        check_neutrals(path.stem, result, owner, a['kind'], neutral)
        if 'foot_rows' in net:
            # Shape fitting and blind infill can both paint back over the cut.
            result.update({k: net[k] for k in ('foot_rows', 'foot', 'foot_source')})
            below = np.arange(len(result['kind']))[::-1, None] < net['foot_rows']
            result['kind'][below] = sheets.KINDS.index('not the building')
            result['guessed'][below] = True
            if 'display' in result:
                result['display'][below] = 0
        np.savez_compressed(out / path.name, **result)


def check_neutrals(name, result, owner, measured_kind, neutral):
    """Check the actual paint after merging, infill and ironwork. Only the original shape has this evidence."""
    seen = np.isfinite(neutral[owner, 0]) & ~result['guessed'] & (result['kind'] == measured_kind)
    ab = sheets.oklab(result['colour'][seen])[:, 1:]
    tinted = np.linalg.norm(ab, axis=1) > .02
    if tinted.any():
        raise ValueError(f'{name}: tinted cells despite neutral paint in most views ({tinted.sum()})')


def survey(path):
    folder, name = Path(os.environ['VW_RECON']) / 'fronts', path.stem.rsplit('-', 1)[0]
    files = {row['id']: row['file'] for row in json.loads((folder / 'index.json').read_text())['fronts']}
    return json.loads((folder / files[name]).read_text())


def check_fronts(root, fronts):
    """Never let a missing answer silently turn into a plain wall."""
    folder = root / 'fronts'
    files = {row['id']: row['file'] for row in json.loads((folder / 'index.json').read_text())['fronts']}
    for name, group in fronts.items():
        if name not in files:
            raise ValueError(f'no surveyed front {name}')
        survey = json.loads((folder / files[name]).read_text())
        required = {f'{name}-{i}' for i, m in enumerate(survey['masses']) if not m.get('slab')}
        if required != {p.stem for p in group}:
            raise ValueError(f'{name}: expected answers for {sorted(required)}')
    if omitted := files.keys() - fronts.keys():
        print('No answers, omitted:', *sorted(omitted), flush=True)


def build(inputs, ids):
    dist, out, page = inputs.dist, inputs.out, not inputs.no_page
    # The far skyline reads the local core even with a prebuilt city.
    engine = HERE.parents[1]
    if not (engine / 'page/core.wasm').is_file():
        subprocess.run(['node', engine / 'core/build.mjs', '--fast'], check=True)
    solids, game = out / 'solids', out / 'game'
    import shop_support
    shop_support.build_shops(HERE, dist, out, ids)
    for cmd in (['node', HERE / 'pack.mjs', solids, dist, game],
                ['node', HERE / 'pack.mjs', solids, dist, game, '--check-skin']):
        subprocess.run(cmd, check=True)
    signs.seat(out, game, Path(os.environ['VW_RECON']))         # a face ends where the built cells end its board
    for cmd in filter(None, (
                [sys.executable, HERE / 'check_ground.py', out, game, dist],
                [sys.executable, HERE / 'learn/passages.py', out, game],
                [sys.executable, HERE / 'learn/check_leaves.py', out, game, dist],
                [sys.executable, HERE / 'learn/check_gates.py', inputs.cells, game, inputs.sheets, inputs.masks],
                [sys.executable, HERE / 'learn/check_support.py', out, game],
                [sys.executable, HERE / 'learn/check_paints.py', out, game],
                [sys.executable, HERE / 'learn/check_names.py', out, game, inputs.sheets, inputs.masks],
                page and ['node', HERE / 'check_pack.mjs', solids, game])):
        subprocess.run(cmd, check=True)
    size = (game / 'landmarks.bin').stat().st_size
    print(len(ids), 'fronts, landmarks.bin', round(size / 1e6, 2), 'MB',
          '' if page else '- NOT checked in the game: run check_pack.mjs on it')


def main():
    start = time.monotonic()
    cv2.setNumThreads(1)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cells', type=Path)
    parser.add_argument('sheets', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--masks', type=Path, required=True)
    parser.add_argument('--dist', type=Path, help='also pack and check the street over this city')
    parser.add_argument('--no-page', action='store_true', help='leave out check_pack.mjs, the one step that needs a GPU')
    parser.add_argument('--entrances', type=Path, help='a test: draw these hand-set entrances over the read ones (entrance.py)')
    parser.add_argument('--foot-only', action='store_true', help='with --entrances: only carry the read leaves down to the pavement')
    args = parser.parse_args()
    if args.entrances and not args.dist or args.foot_only and not args.entrances:
        parser.error('--entrances needs --dist, and --foot-only needs --entrances')
    root = Path(os.environ['VW_RECON'])
    reserved = more_masks.excluded(root)
    paths = [args.sheets / p.name for p in sorted(args.cells.glob('*.npz'))]
    if not paths:
        parser.error('no answers')
    fronts = {}
    for path in paths:
        fronts.setdefault(path.stem.rsplit('-', 1)[0], []).append(path)
    if args.dist:
        check_fronts(root, fronts)
    if args.masks.resolve() in {p.resolve() for p in (args.cells, args.sheets, args.out)}:
        parser.error('give masks a separate folder')
    args.out.mkdir(parents=True)
    args.masks.mkdir(parents=True, exist_ok=True)
    # Three shape workers and one paint process (up to three CPU
    # threads during segmentation). Only the latter holds the mask net.
    with ProcessPoolExecutor(3, initializer=cv2.setNumThreads, initargs=(1,)) as pool:
        jobs = {p: pool.submit(shape, args.cells / p.name) for p in paths}
        for group in fronts.values():
            paint(group, jobs, args.masks, args.out, reserved)
    signs.hang(args.out, args.sheets, args.masks, read, masks, reserved, root)
    segment.cache_clear()
    if args.entrances:      # last, so that no paint, sign or window beside an entrance is measured again
        entrance.street(args.out, args.entrances, root, args.dist, args.foot_only)
    if args.dist:
        build(args, list(fronts))
    print('total', round(time.monotonic() - start, 2), 's')


if __name__ == '__main__':
    main()
