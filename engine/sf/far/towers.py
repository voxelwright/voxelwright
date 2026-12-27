"""Bake a private, single-tile FAR comparison against a pinned release (#2580)."""
import argparse
from copy import deepcopy
from hashlib import sha256
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
import zipfile

import numpy as np
import pyproj
import shapely

import bake
import house_census as census  # bake adds engine/bay to the path


def levels(root, base, tiers):
    """Resolve a parent-first plan. Rasterisation clips sub-decimetre vertex rounding at each parent."""
    if not tiers or not root.is_valid or root.is_empty or type(base) is not int or not -(2**31) <= base < 2**31:
        raise ValueError('invalid tower root')
    layers = []
    for i, tier in enumerate(tiers):
        parent, top, ring = tier['parent'], tier['top'], tier['ring']
        if type(top) is not int or not 5 <= top < 65535:
            raise ValueError('unsupported FAR height')
        if i == 0:
            if parent is not None or ring != [] or top <= base:
                raise ValueError('root must use the survey')
            shape = root
        else:
            if (type(parent) is not int or not 0 <= parent < i or top <= tiers[parent]['top']
                    or len(ring) < 3 or any(len(p) != 2 or any(type(v) is not int for v in p) for p in ring)):
                raise ValueError('invalid tower child')
            shape = shapely.Polygon(ring)
            if not shape.is_valid or not layers[parent][0].buffer(1).covers(shape):
                raise ValueError('child outside parent')
            if any(p == parent and shape.intersection(s).area > 0 for s, p, _ in layers):
                raise ValueError('overlapping tower children')
        layers.append((shape, parent, (top + 5) // 10))
    return layers


def plans_for(features, rows, tile):
    """Join by the complete projected survey bounds, never by a truncated FAR face ID."""
    wanted = {}
    for row in rows:
        key = row['id'].lower()
        if not re.fullmatch('[0-9a-f]{16}', key) or key in wanted:
            raise ValueError('invalid or repeated tower key')
        wanted[key] = row
    utm = pyproj.Transformer.from_crs(4326, 26910, always_xy=True)
    x0, z0 = (int(v) * 5000 for v in tile.split('_'))
    plans, seen = {}, set()
    for fid, feature in enumerate(features, 1):
        g = feature['geometry']
        polygons = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
        for poly in polygons:
            rings = []
            for ring in poly:
                points = (utm.transform(*p[:2]) for p in ring)
                rings.append([(round((e - bake.E0) * 10), round((bake.N0 - n) * 10)) for e, n in points])
            bounds = census.bounds_of(rings[0])
            key = f'{census.pack_key(bounds):016x}'
            if key not in wanted:
                continue
            x, z, right, bottom = bounds
            if not (x0 <= x < x0 + 5000 and z0 <= z < z0 + 5000):
                continue
            if (key in seen or len(polygons) != 1 or census.saturated(bounds)
                    or min(x - x0, z - z0, x0 + 5000 - right, z0 + 5000 - bottom) < 10):
                raise ValueError('ambiguous outline or tile seam')
            seen.add(key)
            row = wanted[key]
            ground = feature['properties'].get('gnd_min_m')
            if ground in (None, '') or round((float(ground) - bake.SEA) * 10) != row['base']:
                raise ValueError('tower base differs from survey')
            plans[fid] = levels(shapely.Polygon(rings[0], rings[1:]), row['base'], row['tiers'])
    if not plans:
        raise ValueError('no requested towers in tile')
    return plans


def apply(plans, xs, zs, h, floor, ids, excluded, own):
    """Change only the metre-grid heights. Leave a neighbour's exposed wall exactly as baked."""
    edits = []
    for fid, layers in plans.items():
        x, z, right, bottom = layers[0][0].bounds
        cols = np.flatnonzero((xs >= x) & (xs <= right))
        rows = np.flatnonzero((zs >= z) & (zs <= bottom))
        if not len(cols) or not len(rows) or min(cols[0], rows[0], len(xs) - 1 - cols[-1], len(zs) - 1 - rows[-1]) < 1:
            raise ValueError('tower outside survey grid')
        # Unsaturated outlines span at most 205 x 205 metre samples.
        r, c = np.nonzero(ids[np.ix_(rows, cols)] == fid)
        r, c = rows[r], cols[c]
        old = h[r, c]
        target = old.copy()
        masks = []
        for shape, parent, top in layers:
            mask = shapely.contains_xy(shape, xs[c], zs[r])
            if parent is not None:
                mask &= masks[parent]
            masks.append(mask)
            target[mask] = top
        keep = (target != old) & (target > floor[r, c]) & own[r, c]
        for mask in excluded:
            keep &= ~mask[r, c]
        for dr, dc in ((0, 1), (0, -1), (1, 0), (-1, 0)):
            other = (r + dr, c + dc)
            keep &= (ids[other] == fid) | (h[other] <= np.minimum(old, target))
        edits.append((r[keep], c[keep], target[keep]))
    for r, c, top in edits:
        h[r, c] = top


def protected(far, tile):
    """Reject even partial overlap with the photo sector, conservatively using a tile's bounding circle."""
    if tile in far.get('landmarks', []) or tile in far.get('landing', {}).get('tiles', {}):
        return True
    wedge = far.get('wedge')
    if not wedge:
        return False
    dx, dz = [(int(v) + 0.5) * 5000 - a for v, a in zip(tile.split('_'), wedge['at'])]
    d, radius = math.hypot(dx, dz), math.hypot(2500, 2500)
    if d <= radius:
        return True
    half = math.degrees(math.asin(radius / d))
    bearing = math.degrees(math.atan2(dx, -dz)) % 360
    return d - radius <= wedge['far'] * 10 and any(
        wedge['from'] - half <= bearing + turn <= wedge['to'] + half for turn in (-360, 0, 360))


def overlay(far, prefix, tile, before, after, packed, out):
    # Byte identity with an unmasked square-only bake also excludes mixed sources and landmark cuts.
    if before != far['tiles'][tile] or before == after:
        raise ValueError('base tile differs from survey bake or no change')
    listing = deepcopy(far)
    for bands in listing['tiles'].values():
        for rec in bands:
            if rec:
                rec['path'] = prefix + rec['path']
    for rec in listing.get('landing', {}).get('tiles', {}).values():
        rec['path'] = prefix + rec['path']
    out.mkdir(mode=0o700)
    for band, rec in enumerate(after):
        if rec != before[band]:
            listing['tiles'][tile][band] = rec
            if rec:
                path = rec['path']
                (out / path).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(packed / path, out / path)
    (out / 'far.json').write_text(json.dumps(listing, separators=(',', ':')))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ('sf', 'tiers', 'out'):
        parser.add_argument('--' + flag, type=Path, required=True)
    parser.add_argument('--square', required=True)
    parser.add_argument('--tile', required=True)
    args = parser.parse_args()
    tile, square = args.tile, args.square
    if not re.fullmatch(r'\d+_\d+', tile) or not re.fullmatch(r'\d+\.\d+_\d+\.\d+', square):
        raise ValueError('invalid tile or square')
    if args.out.exists() or args.out.resolve().is_relative_to(args.sf.resolve().parent):
        raise ValueError('use a fresh output directory outside the release tree')
    pointer = json.loads((args.sf / 'current.json').read_bytes())
    manifest = (args.sf / pointer['manifest']).read_bytes()
    if sha256(manifest).hexdigest() != pointer['release']:
        raise ValueError('wrong release')
    far = json.loads(manifest)['far']
    if (far['size'] != 5000 or far['bands'] != [4, 1, 0] or tile not in far['ground']
            or not far['tiles'][tile][1] or protected(far, tile)):
        raise ValueError('not an independent surveyed tile')
    directory = (args.sf / pointer['manifest']).parent
    for rec in filter(None, far['tiles'][tile]):
        if sha256((directory / rec['path']).read_bytes()).hexdigest() != rec['sha256']:
            raise ValueError('release tile digest mismatch')
    band = directory / far['tiles'][tile][1]['path']
    layout = subprocess.check_output(['node', Path(__file__).with_name('tower-guard.mjs'), args.sf, tile, band],
                                     text=True).strip()
    with zipfile.ZipFile(bake.archive(square)) as archive:
        features = json.loads(archive.read('footprints.geojson'))['features']
    plans = plans_for(features, json.loads(args.tiers.read_bytes()), tile)

    def adjust(xs, zs, h, floor, ids, excluded, own, names):
        if plans.keys() & names.keys():
            raise ValueError('named landmark')
        apply(plans, xs, zs, h, floor, ids, excluded, own)

    def build(work, change):
        squares = work / 'squares'
        bake.bake(square, cell=1.0, out=squares, tile=tile, adjust=change)
        subprocess.run(['node', Path(__file__).with_name('pack.mjs'), '--out', work, '--squares', squares,
                        '--heroes', work / 'none', '--place', work / 'none',
                        *(['--plain-band1'] if layout == 'plain' else [])], check=True)
        return json.loads((work / 'far.json').read_bytes())['tiles'][tile]

    with TemporaryDirectory() as tmp:
        before = build(Path(tmp) / 'before', None)
        packed = Path(tmp) / 'after'
        after = build(packed, adjust)
        prefix = '/sf/' + str(Path(pointer['manifest']).parent) + '/'
        overlay(far, prefix, tile, before, after, packed, args.out)
    print(f'{len(plans)} tower(s), {sum(a != b for a, b in zip(before, after))} changed bands')


if __name__ == '__main__':
    main()
