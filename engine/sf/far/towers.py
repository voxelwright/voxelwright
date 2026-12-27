"""Bakes the skyline of a building selection's measured towers (#2580): far tiles for `delta.mjs` to merge.

The heights are the selection's own `TWR1` and `CRN1` sections. The core's readers print the tiers of one
(`building_rules read`) and answer the roof over each column of the other (`crown_rules roofs`), so the distance shows
what the cells are built from and no plane is worked out here. A tower is its survey key in both.

Each survey square that holds a chosen tile is baked twice from its archive: as it was, which must repack to the
release's own faces, and with the towers' heights in it. A tower whose tiles cannot be proven that way, or that stands
where the photograph, the first view or a landmark does, keeps its old skyline and is listed with the reason.

    python engine/sf/far/towers.py --sf <dist>/sf --buildings <selection.json> --reader <building_rules> \\
        --crowns-reader <crown_rules> --out <new folder>

`--reader` goes with a selection's towers and `--crowns-reader` with its crowns. Writes <out>/buildings.json, the
selection with its `far` record, and beside it the files it names. Nothing else.
"""
import argparse
from collections import defaultdict
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import zipfile

import numpy as np
import pyproj
import shapely

import bake
import house_census as census  # bake adds engine/bay to the path

HERE = Path(__file__).parent
SIZE = 5000  # a tile's side, cells (pack.mjs)
NUMBER = 0x7FFFF  # what every face keeps of its building's number (delta.mjs)


def read_towers(text):
    """The rows `building_rules read` prints. The core has already refused any unsound one."""
    towers = {}
    for line in text.splitlines():
        head, *words = line.split()
        if head == 'tower':
            tower = towers[words[0]] = dict(base=int(words[1]), root=[], tiers=[(None, int(words[2]), None)])
            continue
        values = [int(w) for w in words]
        if head == 'v':
            tower['root'].append(values)
        elif head == 'tier':
            tower['tiers'].append((values[0], values[1], list(zip(values[2::2], values[3::2]))))
        else:
            raise ValueError(f'unknown row {head}')
    return towers


def read_crowns(text):
    """The buildings of `crown_rules read`: base and root. Their roofs are the core's to say (`ask_roofs`)."""
    crowns = {}
    for line in text.splitlines():
        head, *words = line.split()
        if head == 'crown':
            crown = crowns[words[0]] = dict(base=int(words[1]), root=[])
        elif head == 'v':
            crown['root'].append([int(w) for w in words])
        elif head not in ('plane', 'side', 'chain'):
            raise ValueError(f'unknown row {head}')
    return crowns


def ask_roofs(reader, section, key):
    """The core's roof over columns of a crowned building, in cells: a function of (xs, zs). None where its outline ends."""
    def ask(xs, zs):
        asked = ''.join(f'{key} {x} {z}\n' for x, z in zip(xs, zs))
        said = subprocess.run([reader, 'roofs', section], input=asked, check=True, stdout=subprocess.PIPE, text=True).stdout.split()
        if len(said) != len(xs):
            raise ValueError(f'{len(said)} roofs for {len(xs)} columns of {key}')
        return [None if roof == '-' else int(roof) for roof in said]
    return ask


def outline(verts):
    """The survey's corners as a shape, courtyards out. A courtyard closed down to nothing is none."""
    rings = [shapely.Polygon(r) for r in census.rings_of(verts)]
    shape = shapely.make_valid(rings[0])
    for hole in rings[1:]:
        shape = shape.difference(shapely.make_valid(hole))
    return shape


def metres(top):
    """A roof in the far model's whole metres."""
    return (top + 5) // 10


def layers_of(tower):
    """Each tier's shape, its parent and its top in the far model's whole metres."""
    return [(outline(tower['root']) if ring is None else shapely.Polygon(ring), parent, metres(top))
            for parent, top, ring in tower['tiers']]


def tops_of(tower):
    """What a tower's own section stands over its columns: a function of (xs, zs, old tops) to new ones. A column no roof
    of it covers keeps its top."""
    if 'roofs' in tower:
        def crown(xs, zs, old):
            return np.array([was if roof is None else metres(roof) for roof, was in zip(tower['roofs'](xs, zs), old)], old.dtype)
        return crown
    layers = layers_of(tower)

    def tiers(xs, zs, old):
        target, masks = old.copy(), []
        for shape, parent, top in layers:
            mask = shapely.contains_xy(shape, xs, zs)
            if parent is not None:
                mask &= masks[parent]
            masks.append(mask)
            target[mask] = top
        return target
    return tiers


def join(features, towers):
    """The square's footprint number of each tower: by the whole projected outline, never by a face's short number.
    Returns {key: number} and {key: why not}."""
    utm = pyproj.Transformer.from_crs(4326, 26910, always_xy=True)
    found, refused = {}, {}
    for fid, feature in enumerate(features, 1):
        g = feature['geometry']
        polygons = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
        for poly in polygons:
            rings = [[(round((e - bake.E0) * 10), round((bake.N0 - n) * 10)) for e, n in
                      (utm.transform(*p[:2]) for p in ring)] for ring in poly]
            bounds = census.bounds_of(rings[0])
            key = f'{census.pack_key(bounds):016x}'
            if key not in towers:
                continue
            tower = towers[key]
            shape = shapely.make_valid(shapely.Polygon(rings[0], [r for r in rings[1:] if len(r) > 2]))
            ground = feature['properties'].get('gnd_min_m')
            if key in found or key in refused or len(polygons) != 1 or census.saturated(bounds):
                refused[key] = 'ambiguous survey outline'
            elif ground in (None, '') or round((float(ground) - bake.SEA) * 10) != tower['base']:
                refused[key] = 'base differs from the survey'
            elif shape.symmetric_difference(outline(tower['root'])).area > shape.length:
                # A cell's rounding along every wall is the most the same outline can differ by.
                refused[key] = 'outline differs from the survey'
            else:
                found[key] = fid
    return {k: v for k, v in found.items() if k not in refused}, refused


def edits_of(bounds, tops, fid, xs, zs, h, floor, ids, excluded):
    """The columns whose heights a tower changes: {(x, z): (row, column, top)}, by its outline's bounds and its `tops_of`.
    A cell that is not the building's own, a tree, water, or one that would bare or bury a neighbour's wall stays as the
    lidar has it."""
    x, z, right, bottom = bounds
    cols, rows = (np.flatnonzero((a[1:-1] >= lo) & (a[1:-1] <= hi)) + 1 for a, lo, hi in ((xs, x, right), (zs, z, bottom)))
    r, c = np.nonzero(ids[np.ix_(rows, cols)] == fid)
    r, c = rows[r], cols[c]
    old = h[r, c]
    target = tops(xs[c], zs[r], old)
    keep = (target != old) & (target > floor[r, c])
    for mask in excluded:
        keep &= ~mask[r, c]
    for dr, dc in ((0, 1), (0, -1), (1, 0), (-1, 0)):
        other = (r + dr, c + dc)
        keep &= (ids[other] == fid) | (h[other] <= np.minimum(old, target))
    return {(int(xs[j]), int(zs[i])): (int(i), int(j), int(t)) for i, j, t in zip(r[keep], c[keep], target[keep])}


def tiles_of(key):
    """The tiles a tower's faces can lie in: its bounds and a cell round them."""
    k = int(key, 16)
    x, z = (k >> 43) - (1 << 20), (k >> 22 & (1 << 21) - 1) - (1 << 20)
    x1, z1 = x + (k >> 11 & 2047), z + (k & 2047)
    return {f'{a}_{b}' for a in range((x - 10) // SIZE, (x1 + 10) // SIZE + 1) for b in range((z - 10) // SIZE, (z1 + 10) // SIZE + 1)}


def squares_of(tile):
    """The survey squares (a kilometre, named by their south-west corner) that hold a part of a tile."""
    x, z = (int(v) * SIZE for v in tile.split('_'))
    e, n = [bake.E0 + v / 10 for v in (x, x + SIZE - 10)], [bake.N0 - v / 10 for v in (z + 10, z + SIZE)]
    return {f'{math.floor((a - 700) / 1000) + 0.7:.1f}_{math.floor((b - 500) / 1000) + 0.5:.1f}' for a in e for b in n}


def owned(square, x, z):
    """Whether a column's middle is in the square's own kilometre (bake.py `own`)."""
    e0, n0 = (float(v) * 1000 for v in square.split('_'))
    e, n = bake.E0 + x / 10, bake.N0 - z / 10
    return e0 <= e < e0 + 1000 and n0 < n <= n0 + 1000


def sectors(far):
    """What an eye looks at that must stay as it was baked: the photograph's wedge and the first view's cut, which is
    a little wider than its own picture (landing.mjs `inView`)."""
    out = []
    if wedge := far.get('wedge'):
        out.append(('photographed view', wedge['at'], wedge['from'], wedge['to'], wedge['far'] * 10))
    if cut := far.get('landing'):
        half = math.degrees(math.atan(math.tan(math.radians(cut['fov'] / 2)) * cut['size'][0] / cut['size'][1] * 1.05))
        half += abs(cut.get('roll', 0))
        yaw = math.degrees(cut['yaw'])
        out.append(('first view', [cut['eye'][0], cut['eye'][2]], yaw - half, yaw + half, 10**7))
    return out


def seen_from(shape, sector):
    """Whether any of a shape lies in a sector: an eye, two bearings (clockwise from north) and a reach in cells."""
    _, (x, z), lo, hi, reach = sector
    turns = np.radians(np.linspace(lo, hi, 65))
    # Chords fall short of the arc: a little farther covers it.
    fan = shapely.Polygon([(x, z), *zip(x + np.sin(turns) * reach * 1.001, z - np.cos(turns) * reach * 1.001)])
    return fan.intersects(shape)


def place_reason(far, key, tower):
    """Why the listing alone says a tower's skyline is not the survey's to change, or None."""
    tiles = tiles_of(key)
    if any(t not in far['tiles'] or t not in far['ground'] or t in far.get('landmarks', []) for t in tiles):
        return 'outside the surveyed tiles'
    shape = outline(tower['root'])
    for sector in sectors(far):
        if seen_from(shape, sector):
            return sector[0]
    if tiles & far.get('landing', {}).get('tiles', {}).keys():
        return 'first view'
    return None


def node(script, *args):
    return subprocess.run(['node', HERE / script, *map(str, args)], check=True, stdout=subprocess.PIPE, text=True).stdout


def pack(squares, home, plain):
    node('pack.mjs', '--out', home, '--squares', squares, '--heroes', home / 'none', '--place', home / 'none',
         *(['--plain-band1'] if plain else []))


def skyline(far, folder, bay, towers, work, plain):
    """Bakes both sides under `work` and returns the draft `delta.mjs make` takes."""
    kept = {k: why for k, t in towers.items() if (why := place_reason(far, k, t))}
    if near := json.loads(node('tower-guard.mjs', bay, *towers)):
        kept = dict.fromkeys(near, 'beside a landmark') | kept
    left = {k: t for k, t in towers.items() if k not in kept}
    if not left:
        raise ValueError(f'no tower stands where the skyline may change: {kept}')
    tiles = {t for k in left for t in tiles_of(k)}
    squares = sorted({s for t in tiles for s in squares_of(t)})
    shapes = {k: (outline(t['root']).bounds, tops_of(t)) for k, t in left.items()}
    found, edits, numbers = defaultdict(set), defaultdict(dict), defaultdict(set)

    def survey(square):
        with zipfile.ZipFile(bake.archive(square)) as archive:
            features = json.loads(archive.read('footprints.geojson'))['features']
        rows, refused = join(features, left)
        for k, why in refused.items():
            kept.setdefault(k, why)

        def look(xs, zs, h, floor, ids, excluded, own, names, bid):
            for k, fid in rows.items():
                found[k].add(square)
                numbers[k].update(int(n) & NUMBER for n in np.unique(bid[ids == fid]))
                if fid in names:
                    kept.setdefault(k, 'named landmark')
                edits[k][square] = edits_of(*shapes[k], fid, xs, zs, h, floor, ids, excluded)
        return look

    for square in squares:
        bake.bake(square, cell=1.0, out=work / 'before', tiles=tiles, adjust=survey(square))
    pack(work / 'before', work, plain)
    asked = work / 'numbers.json'
    asked.write_text(json.dumps({k: next(iter(numbers[k])) if len(numbers[k]) == 1 else None for k in left}))
    proof = json.loads(node('delta.mjs', 'survey', folder, work, asked))
    for k in left:
        if proof[k]:
            kept.setdefault(k, proof[k])
        elif {s for t in tiles_of(k) for s in squares_of(t) if any(owned(s, *v[:2]) for v in left[k]['root'])} - found[k]:
            kept.setdefault(k, 'no survey outline')
        elif len(numbers[k]) != 1:
            kept.setdefault(k, 'no single building number')
        elif not meets(edits[k]):
            kept.setdefault(k, 'squares disagree at their seam')
    chosen = sorted(k for k in left if k not in kept)
    same = [k for k in chosen if not any(owned(s, *p) for s, e in edits[k].items() for p in e)]
    chosen = [k for k in chosen if k not in same]
    if not chosen:
        raise ValueError(f'no tower changes the skyline: {len(same)} as surveyed, kept {kept}')

    after = work / 'after'
    for square in squares:
        mine = [edits[k][square] for k in chosen if edits[k].get(square)]
        if not mine:
            after.mkdir(exist_ok=True)
            shutil.copytree(work / 'before' / square, after / square, copy_function=os.link)
            continue

        def raise_to(xs, zs, h, *_):
            for part in mine:
                for r, c, top in part.values():
                    h[r, c] = top
        bake.bake(square, cell=1.0, out=after, tiles=tiles, adjust=raise_to)
    (work / 'packed').mkdir()
    pack(after, work / 'packed', plain)
    wanted = defaultdict(list)
    for k in chosen:
        for t in tiles_of(k):
            wanted[t].append(k)
    return dict(tiles=wanted, numbers={k: next(iter(numbers[k])) for k in chosen}, same=same, kept=kept)


def meets(parts):
    """Whether two squares give a tower that crosses their seam the same columns wherever either draws or looks."""
    for a in parts:
        for b in parts:
            if a >= b:
                continue
            for x, z in parts[a].keys() | parts[b].keys():
                near = [(x + dx, z + dz) for dx, dz in ((0, 0), (10, 0), (-10, 0), (0, 10), (0, -10))]
                if all(any(owned(s, *p) for p in near) for s in (a, b)):
                    one, other = parts[a].get((x, z)), parts[b].get((x, z))
                    if not one or not other or one[2] != other[2]:
                        return False
    return True


def selected(plan, folder, readers):
    """The buildings of a selection's towers and crowns by survey key, each section read by the core's own reader."""
    if not plan.keys() & readers.keys() or 'far' in plan:
        raise ValueError('want a selection of towers or crowns without a skyline')
    buildings = {}
    for name, (flag, reader) in readers.items():
        if (name in plan) != (reader is not None):
            raise ValueError(f'{flag} goes with a selection of {name}')
        if name not in plan:
            continue
        section, reader = folder / plan[name]['file'], reader.resolve()
        if sha256(section.read_bytes()).hexdigest() != plan[name]['sha256']:
            raise ValueError(f'{name} changed since selection')
        rows = subprocess.run([reader, 'read', section], check=True, stdout=subprocess.PIPE, text=True).stdout
        if name == 'towers':
            found = read_towers(rows)
        else:
            found = {k: dict(crown, roofs=ask_roofs(reader, section, k)) for k, crown in read_crowns(rows).items()}
        if twice := buildings.keys() & found.keys():
            raise ValueError(f'both a tower and a crown: {sorted(twice)}')
        buildings |= found
    return buildings


def plain_band1(folder, far, towers):
    """Whether the release groups band 1 without deltas, as releases before the delta layout do (pack.mjs `--plain-band1`).
    One release packs one way, so any of the towers' tiles tells."""
    band = next((r[1] for k in towers for t in sorted(tiles_of(k)) if (r := far['tiles'].get(t)) and r[1]), None)
    if not band:
        raise ValueError('no selected tower stands in a far tile with small faces: nothing to replace')
    first = (folder / band['path']).read_bytes()
    return 'delta' not in json.loads(first[8:8 + int.from_bytes(first[4:8], 'little')])


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--sf', type=Path, required=True, help='the sf folder of a build of the survey release')
    parser.add_argument('--buildings', type=Path, required=True, help='the selection the cells are built from')
    parser.add_argument('--reader', type=Path, help='the built building_rules example, for a selection with towers')
    parser.add_argument('--crowns-reader', type=Path, help='the built crown_rules example, for a selection with crowns')
    parser.add_argument('--out', type=Path, required=True, help='a folder that does not exist yet')
    args = parser.parse_args()
    if args.out.exists() or args.out.resolve().is_relative_to(args.sf.resolve().parent):
        raise ValueError('use a fresh output folder outside the build')
    pointer = json.loads((args.sf / 'current.json').read_bytes())
    manifest = (args.sf / pointer['manifest']).read_bytes()
    plan = json.loads(args.buildings.read_bytes())
    if sha256(manifest).hexdigest() != pointer['release'] or plan.get('source') != pointer['release']:
        raise ValueError('the selection belongs to another release')
    towers = selected(plan, args.buildings.parent, dict(towers=('--reader', args.reader), crowns=('--crowns-reader', args.crowns_reader)))
    far = json.loads(manifest)['far']
    if far['size'] != SIZE or far['bands'] != [4, 1, 0]:
        raise ValueError('another far tile layout')
    folder = (args.sf / pointer['manifest']).parent
    plain = plain_band1(folder, far, towers)
    with TemporaryDirectory() as tmp:
        work = Path(tmp)
        draft = skyline(far, folder, args.sf.parent / 'bay', towers, work, plain)
        (work / 'draft.json').write_text(json.dumps(draft))
        print(node('delta.mjs', 'make', folder, args.buildings, work, work / 'packed', work / 'draft.json', args.out), end='')
    for why in sorted(set(draft['kept'].values())):
        print(f'  kept, {why}: {sum(v == why for v in draft["kept"].values())}')


if __name__ == '__main__':
    main()
