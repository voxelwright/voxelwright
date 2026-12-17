"""Turns measured fronts into whole buildings, ready for pack.mjs. Nothing about a building is typed in.

    block.py RELEASE_DIST OUT [--bare | --answers FOLDER | --volumes FOLDER] [ID ...]      every front of ROOT/fronts, or the ones named

--bare leaves out everything photographs said. What that scores is the floor: a reader that does no better reads nothing.

For each front: its lot is the building of the pinned release that its outline covers, its roof is what lidar saw just
behind the street wall, its storeys divide the height between the shopfront and the roof. What was read from photographs comes from
ROOT/parsed/<id>.json (openings, trim, colours) and ROOT/ground/<id>.json (the ground floor), where they exist for the
automatic shape. A front with neither still gets its true shape, in plain grey."""
import argparse
import json
import pathlib
import struct
import subprocess
import sys

import numpy as np
import shapely as sh

import build
import cells
import solid
import world

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import compact_store  # noqa: E402

TILE = 2500         # cells along a release tile
STOREY = 3.1        # metres, the usual height of one floor where no window says otherwise
COVER = .8          # share of the front's outline its lot must hold, and the other way round
BEHIND = 9.         # metres behind the street wall in which the roof's height is read
PLAIN = {'wall': [9, 4], 'trim': [9, 2], 'glass': [11, 242], 'sash': [10, 14], 'shade': [9, 9], 'blind': [10, 3]}


def rows(path):
    """The buildings of one release tile: their corners (x, z, flags) in cells."""
    b = compact_store.read(path)
    h = struct.unpack('<16i', b[:64])
    gw, tw, nb, nv = h[5], h[9], h[12], h[13]
    at = 64 + 2 * gw * gw + (2 + 1 + 1 + (2 if h[15] & 1 else 0)) * tw * tw
    row = np.frombuffer(b, '<i4', nb * 6, at).reshape(nb, 6)
    corner = np.frombuffer(b, '<i4', nv * 3, at + row.nbytes).reshape(nv, 3)
    return [corner[r[0]:r[0] + r[1]] for r in row]


def ring(corners):
    """The outer ring: the corners up to the first that closes one."""
    ends = np.flatnonzero(corners[:, 2] & 4)
    return corners[:ends[0] + 1 if len(ends) else len(corners), :2]


def frame(front):
    along = np.array(front['along']) / np.linalg.norm(front['along'])
    return np.array(front['origin']), along, np.array([-along[1], along[0]])


def lot(front, tiles):
    """The release building this front belongs to. Refused when the two outlines are not the same building."""
    o, a, n = frame(front)
    mine = sh.Polygon([(o + s * a + d * n) * 10 for s, d in front['outline']]).buffer(0)
    x, z = np.array(mine.bounds)[[0, 2]] // TILE, np.array(mine.bounds)[[1, 3]] // TILE
    best = (0, 0, None)
    for tx in range(int(x[0]), int(x[1]) + 1):
        for tz in range(int(z[0]), int(z[1]) + 1):
            for c in rows(tiles / f'{tx}_{tz}.bay'):
                if len(ring(c)) < 3:
                    continue
                p = sh.Polygon(ring(c)).buffer(0)
                if p.is_empty or not p.intersects(mine):
                    continue
                both = p.intersection(mine).area
                best = max(best, (both / mine.area, both / p.area, ring(c).tolist()), key=lambda b: min(b[:2]))
    if min(best[:2]) < COVER:
        raise ValueError(f"no lot of the release is this building: the best shares {best[0]:.2f} and {best[1]:.2f}")
    return best[2]


def heights(front):
    """Roof and upper floors in metres. The roof is the middle of what lidar saw just behind the street wall: many of
    these buildings have a lower part at the back, which this shape does not have yet."""
    g, r = front['ground'], front['roof']
    y = np.array([[np.nan if v is None else v for v in row] for row in r['y']], float)
    along, deep = np.indices(y.shape)
    plan, s, d = sh.Polygon(front['outline']), r['s0'] + (along + .5) * r['step'], r['d0'] + (deep + .5) * r['step']
    seen = y[sh.contains_xy(plan.buffer(-1.), s, d) & (d > plan.bounds[3] - BEHIND) & np.isfinite(y)]
    seen = seen[seen > g + 2.4]
    if len(seen) < 20:
        raise ValueError('lidar saw too little of the roof')
    roof = round(float(np.median(seen)), 1)
    walls = [m for m in front['masses'] if not m.get('slab')]
    first = walls[1]['y'][0] if len(walls) > 1 and walls[1]['y'][0] - g >= 2.4 else g + min(4.2, max(2.6, (roof - g) / max(1, round((roof - g) / 3.4))))
    if roof - first < 2.4:
        return roof, []
    n = max(1, round((roof - first) / STOREY))
    return roof, [round(first + k * (roof - first) / n, 2) for k in range(n)]


def described(front, bare=False, roof=None):
    """The front with what photographs said about it, if that was read on this very shape."""
    spec = {k: front[k] for k in ('origin', 'along', 'masses')} | {'colours': dict(PLAIN), 'marks': []}
    path, own = world.ROOT / f"parsed/{front['id']}.json", 'none'
    if not bare and path.exists():
        read = json.loads(path.read_text())
        if np.allclose(read['origin'], front['origin']) and len(read['masses']) == len(front['masses']):
            spec, own = {**spec, 'masses': read['masses'], 'marks': read['marks'], 'colours': PLAIN | read['colours']}, 'parsed'
            spec['colours']['wall'] = next(read['colours'][k] for k in ('wall1', 'wall0') if k in read['colours'])
    path = world.ROOT / f"ground/{front['id']}.json"
    if not bare and path.exists():
        read = json.loads(path.read_text())
        # A straight wall can run all the way to the roof. The shop reading
        # supersedes the low windows, even when there is no separate mass upstairs.
        shop = read['marks']
        head = max((m['y'][1] for m in shop if m['kind'] != 'paint'), default=-np.inf)
        spec['marks'] = [m for m in spec['marks'] if m['mass'] != 0
                         or (m['kind'] == 'window' and m['y'][0] >= head)] + shop
        spec['colours'] |= read.get('colours', {})
        own += '+ground'
    # solid.py closes the undersides itself
    walls = [k for k, m in enumerate(spec['masses']) if not m.get('slab')]
    spec['marks'] = [{**m, 'mass': walls.index(m['mass'])} for m in spec['marks'] if m['mass'] in walls]
    spec['masses'] = [spec['masses'][k] for k in walls]
    if roof is not None:
        spec['masses'] = [m for k, m in enumerate(spec['masses']) if k == 0 or m['y'][0] < roof - .1]
        spec['marks'] = [m for m in spec['marks'] if m['mass'] < len(spec['masses'])]
    return spec, own


def answered(front, spec, folder, *, bearing=False):
    """Supply the sheet cells and set the plain shell colour on this spec."""
    from learn import answer_cells
    answers = {}
    # Files keep the original mass number, even when a slab comes first.
    ids = [i for i, m in enumerate(front['masses']) if not m.get('slab') and m in spec['masses']]
    for j, i in enumerate(ids):
        path = folder / f"{front['id']}-{i}.npz"
        if path.exists():
            with np.load(path) as data:
                answers[j] = {k: data[k] for k in ('kind', 'out', 'colour', 'guessed') if k in data}
    own = answer_cells.Own(answers.values())
    result, report = answer_cells.front(spec, answers, framed=True, bearing=bearing, own=own)
    # Metalwork can stand clear of the shell. Continue the dominant wall
    # behind it and around the corner. Never take a tint from the trim.
    counts = np.zeros(256, np.int64)
    for sheet in answers.values():
        mask = sheet['kind'] == answer_cells.K['wall']
        tints = answer_cells.packed(sheet['kind'][mask], sheet['colour'][mask], own) >> 8
        counts += np.bincount(tints, minlength=256)
    if counts.any():
        spec['colours'] = dict(spec['colours'], wall=[9, int(counts.argmax())])
    return result, {ids[j]: stats for j, stats in report.items()}, own.table


def street_level(dist, front):
    """Sample the ground just in front of the shop, clear of both corners."""
    o, along, normal = frame(front)
    offsets = np.arange(.5, front['width'] - .5, .1)
    points = o + offsets[:, None] * along + (front['main'] + 1.3) * normal
    probe = pathlib.Path(__file__).with_name('learn') / 'pavement.mjs'
    heights = subprocess.check_output(['node', probe, dist], text=True, input=json.dumps(cells.index(points).tolist()))
    return int(np.median(json.loads(heights)))


def to_pavement(spec, supplied, level):
    """Continue the lowest course, including door recesses, down to the street.

    The baker clips the high end on a slope. Never move a measured cell or
    raise a floor into a buried doorway.
    """
    shop = spec['masses'][0]
    base = int(cells.index(shop['y'][0]))
    if level >= base:
        return supplied
    xyz, kinds, sources = supplied
    bottom = xyz[:, 1] == base
    if not bottom.any():
        raise ValueError('no bottom course to extend')
    extra = np.tile(xyz[bottom], (base - level, 1))
    extra[:, 1] = np.repeat(np.arange(level, base), bottom.sum())
    spec['masses'][0] = dict(shop, y=[level / 10, shop['y'][1]])
    return (np.vstack([xyz, extra]), np.concatenate([kinds, np.tile(kinds[bottom], base - level)]),
            np.concatenate([sources, np.full(len(extra), build.SOURCES['guessed'], np.uint8)]))


def volume(path):
    """Sparse world cells, including cuts. Omitted cells retain the survey shell."""
    with np.load(path) as data:
        xyz, kinds, sources = (data[k] for k in ('xyz', 'kinds', 'sources'))
    if (xyz.dtype != np.int32 or kinds.dtype != np.int32 or sources.dtype != np.uint8
            or xyz.ndim != 2 or xyz.shape != (len(xyz), 3) or kinds.shape != (len(xyz),) or sources.shape != kinds.shape or not len(xyz)):
        raise ValueError('expected xyz int32[N,3], kinds int32[N], sources uint8[N]')
    material = kinds & 255
    valid = (kinds == 0) | ((kinds > 0) & (kinds <= 65535) & (material >= 1) & (material <= 15))
    if not valid.all() or not np.isin(sources, list(build.SOURCES.values())).all():
        raise ValueError('invalid packed kind or source')
    if len(np.unique(xyz, axis=0)) != len(xyz):
        raise ValueError('duplicate world cell')
    return xyz, kinds, sources


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('dist', type=pathlib.Path)
    parser.add_argument('out', type=pathlib.Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--bare', action='store_true')
    mode.add_argument('--answers', type=pathlib.Path)
    parser.add_argument('--bearing', action='store_true', help='fit inner returns to the depths of a predicted shop')
    parser.add_argument('--pavement', action='store_true', help='continue the shop down to the game pavement')
    mode.add_argument('--volumes', type=pathlib.Path)
    parser.add_argument('ids', nargs='*')
    args = parser.parse_intermixed_args()
    dist, out = args.dist.expanduser(), args.out.expanduser()
    if args.volumes and not args.volumes.is_dir():
        parser.error('expected a volumes folder')
    if args.pavement and not args.answers:
        parser.error('--pavement needs --answers')
    if args.bearing and not args.answers:
        parser.error('--bearing needs --answers')
    if args.answers and not args.answers.is_dir():
        parser.error('expected an answers folder')
    pointer = json.loads((dist / 'sf/current.json').read_text())
    tiles = (dist / 'sf' / pointer['manifest']).resolve().parent / 'tiles/0'
    out.mkdir(parents=True)
    index = json.loads((world.ROOT / 'fronts/index.json').read_text())['fronts']
    failed = 0
    for row in index:
        if args.ids and row['id'] not in args.ids:
            continue
        front = json.loads((world.ROOT / 'fronts' / row['file']).read_text())
        try:
            roof, floors = heights(front)
            spec, own = described(front, args.bare or args.answers is not None or args.volumes is not None, roof)
            supplied = None
            if args.answers:
                supplied, own, paints = answered(front, spec, args.answers, bearing=args.bearing)
                if args.pavement:
                    level = street_level(dist, front)
                    print(row['id'], 'shop base', int(cells.index(spec['masses'][0]['y'][0])), 'street', level)
                    supplied = to_pavement(spec, supplied, level)
            if args.volumes:
                supplied, own = volume(args.volumes / f"{row['id']}.npz"), 'volume'
            made = solid.solid(spec, lot(front, tiles), roof, floors, front=supplied)
            if args.answers:
                made |= {'answers': own, 'paints': paints}
            (out / f"{row['id']}.json").write_text(json.dumps(made | {'release': pointer['release']}))
            print(row['id'], f'roof {roof}, floors {floors}, {len(spec["marks"])} marks ({own})')
        except (ValueError, AssertionError, KeyError, OSError) as e:
            failed += 1
            print(row['id'], 'REFUSED:', e)
    sys.exit(bool(failed))
