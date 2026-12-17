"""Carry the surveyed sidewalk profile up to reconstructed shopfronts in private L0 tiles."""
import json
from pathlib import Path
import subprocess

import numpy as np
from scipy.ndimage import find_objects, label, maximum_filter, median_filter

import build
import cells


def frame(front):
    along = np.asarray(front['along']) / np.linalg.norm(front['along'])
    return np.array(front['origin'], float), along, np.array([-along[1], along[0]])


def probe(dist, points, overlay=None):
    cmd = ['node', Path(__file__).with_name('learn') / 'pavement.mjs', dist, '--detail']
    if overlay:
        cmd.append(overlay)
    result = subprocess.check_output(cmd, text=True, input=json.dumps(points.tolist()))
    return np.array(json.loads(result))


def profile(front, dist):
    """Measure the street side of the walk. A setback house can stand well behind it."""
    o, a, n = frame(front)
    o += n * front['main']
    along = np.arange(0, front['width'] + .25, .25)
    deep = np.arange(.5, 12., .25)
    xz = o + along[:, None, None] * a + deep[None, :, None] * n
    surface = probe(dist, cells.index(xz.reshape(-1, 2)))[:, 0].reshape(xz.shape[:2])
    # Ignore an isolated road pixel. Require a walk on the near side of the carriageway.
    road = (surface[:, :-2] == 0) & (surface[:, 1:-1] == 0) & (surface[:, 2:] == 0)
    edge = deep[road.argmax(axis=1)]
    ok = road.any(axis=1) & ((surface == 1) & (deep < edge[:, None])).any(axis=1)
    if not ok.any():
        raise ValueError(f"{front['id']}: no pavement beside a road")
    edge = median_filter(np.interp(along, along[ok], edge[ok]), size=13, mode='nearest')
    shop = next(m for m in front['masses'] if not m.get('slab'))
    back = min(p[1] for p in shop['front']) - front['main']
    return o, a, n, along, edge, back


def pave(blob, profiles):
    """Join the wall to the walk across ragged 50 cm yard/grass pixels.
    Leave every DEM sample and every road and kerb in place. Work in world
    coordinates so both copies of a tile border get the same material.
    """
    h = np.frombuffer(blob, '<i4', 16)
    if h[0] != 0x31594142 or h[4] != 10 or h[8] != 5:
        raise ValueError('need a raw L0 BAY1 tile')
    gw, tw = h[5], h[9]
    cover = np.frombuffer(blob, 'u1', tw**2, 64 + 2 * (gw**2 + tw**2)).reshape(tw, tw)
    near_road = maximum_filter((cover & 7) == 0, size=5)
    for o, a, n, along, edge, back in profiles:
        corners = np.array([o + a * s + n * d for s in (0, along[-1]) for d in (back, edge.max())])
        lo = np.maximum(0, ((corners.min(0) * 10 - 15 - h[10:12]) // 5).astype(int))
        hi = np.minimum(tw, ((corners.max(0) * 10 + 15 - h[10:12]) // 5).astype(int))
        if (hi <= lo).any():
            continue
        x, z = np.meshgrid(*[np.arange(i, j) for i, j in zip(lo, hi)])
        centres = np.stack([x, z], -1) * 5 + h[10:12] + 2.5
        delta = centres / 10 - o
        s, d = delta @ a, delta @ n
        # The core interpolates the half-metre samples and can move
        # the carriageway up to a metre to meet the surveyed kerb.
        inside = (s >= -.5) & (s <= along[-1] + .5) & (d >= back - .5) & (d <= np.interp(s, along, edge) - 1)
        mask = inside & np.isin(cover[z, x] & 7, [2, 6])
        mask &= ~near_road[z, x]
        at = z[mask], x[mask]
        cover[at] = (cover[at] & 248) | 1


def prepare(dist, tiles, output, fronts):
    profiles = [profile(f, dist) for f in fronts]
    keys = set()
    for front in fronts:
        o, a, n = frame(front)
        outline = o + np.asarray(front['outline']) @ np.stack([a, n])
        # Include the tile's 8 m collar, the approach, and the padded
        # landmark box used by the native baker.
        lo, hi = (np.floor(p / 250).astype(int) for p in (outline.min(0) - 24, outline.max(0) + 24))
        keys.update((i, j) for i in range(lo[0], hi[0] + 1) for j in range(lo[1], hi[1] + 1))
    output.mkdir()
    for i, j in sorted(keys):
        name = f'{i}_{j}.bay'
        blob = bytearray((tiles / name).read_bytes())
        pave(blob, profiles)
        (output / name).write_bytes(blob)


def entrances(front, answer):
    """Locate street-facing leaves, excluding isolated scraps and upper-storey doors.
    """
    from learn.answer_cells import K, packed
    o, a, n = frame(front)
    mass = next(m for m in front['masses'] if not m.get('slab'))
    line = np.array(mass['front'])
    lengths = np.linalg.norm(np.diff(line, axis=0), axis=1)
    steps = np.r_[0, np.cumsum(lengths)]
    # Restrict the sheet before finding components. A prediction can
    # wrap a corner and have its median on the adjoining party wall.
    doors = answer['kind'] == K['door']
    centres = (np.arange(doors.shape[1]) + .5) / 10
    segment = np.searchsorted(steps[1:], centres).clip(max=len(lengths) - 1)
    facing = np.diff(line[:, 0]) / lengths >= .7
    components, _ = label(doors & facing[segment])
    from learn import passages
    cuts = {tuple(q) for strip in passages.columns(front, answer.get('approaches', [])) for q in strip}
    # Use the actual door pixels, including their depths and colours.
    depth_map, colours = answer['out'], answer['colour']
    for i, (rows, cols) in enumerate(find_objects(components), 1):
        v, u = np.nonzero(components[rows, cols] == i)
        # Require at least a 60 cm vertical span and a 60 cm square's
        # worth of evidence within a component reaching the bottom metre.
        if len(components) - rows.stop > 10 or len(v) < 36 or np.ptp(v) < 5:
            continue
        v, u = v + rows.start, u + cols.start
        s = (np.median(u) + .5) / 10
        j = np.searchsorted(steps[1:], s)
        along = (line[j + 1] - line[j]) / lengths[j]
        loc = line[j] + along * (s - steps[j])
        depth = np.median(depth_map[v, u]) / 10
        loc += depth * np.array([-along[1], along[0]])
        # Half a body width beside the 30 cm party wall, even at a corner.
        loc[0] = np.clip(loc[0], line[:, 0].min() + .6, line[:, 0].max() - .6)
        point = (o + loc[0] * a + loc[1] * n) * 10
        tint = packed('door', np.median(colours[v, u], axis=0))
        normal = along[0] * n - along[1] * a
        reach = (front['main'] + 1.3 - loc[1]) * 10 / along[0]
        point, reach = passages.retreat(point, normal, reach, cuts, passage)
        yield point, normal, int(tint), reach


def passage(point, normal, reach):
    """Six parallel rows of cells from the leaf out to the pavement, following the wall on diagonals."""
    axis = int(abs(normal[1]) > abs(normal[0]))
    sign = int(np.sign(normal[axis]))
    lateral = np.arange(-3, 3) + round(point[1-axis])
    line = point[axis] - (lateral + .5 - point[1-axis]) * normal[1-axis] / normal[axis]
    # Pick the last cell centre inside the door for either facing.
    face = sign * np.floor(sign * (line - .5)).astype(int)
    steps = np.arange(-1, 1 + int(np.ceil(max(reach, 6) / abs(normal[axis]))))
    xz = np.stack(np.broadcast_arrays(face[:, None] + sign * steps, lateral[:, None]), -1)
    return xz[..., ::-1] if axis else xz


def seat(spec, supplied, front, answer, dist, overlay, sea_cells, ceiling, paints=()):
    """Stay in survey coordinates until the entire solid is converted to BAY1."""
    xyz, _, _ = supplied
    base = int(cells.index(spec['masses'][0]['y'][0]))
    bottom = xyz[:, 1] == base
    if not bottom.any():
        raise ValueError('no bottom course to extend')
    doors = list(entrances(front, answer))
    paths = [passage(p, n, reach) for p, n, _, reach in doors]
    points = np.vstack([xyz[bottom][:, [0, 2]], *(p.reshape(-1, 2) for p in paths)])
    free = probe(dist, points, overlay)[:, 1] + sea_cells
    # Keep the guessed room floor near the walk instead of pouring a
    # two-cell slab underground. The folded survey keeps its absolute rows.
    count = int(bottom.sum())
    slab = min(int(np.median(free[:count])), int(cells.index(ceiling)) - 24)
    spec['masses'][0] = dict(spec['masses'][0], y=[slab / 10, spec['masses'][0]['y'][1]])
    supplied = extend(supplied, bottom, free[:count])
    xyz, kinds, sources = supplied
    # Address existing cells by integer index. A clear cut must also win over
    # the room slab where the sheet did not supply a cell.
    from learn import passages
    cuts, leaves = {}, {}
    clear = [[int(x), int(z), base, base + 18]
             for strip in passages.columns(front, answer.get('approaches', [])) for x, z in strip]
    if 'display' in answer:
        clear.extend(passages.cavities(front, answer))

    def closed(supplied, taken=(), slabs=()):
        """A leaf for every surveyed entrance that still has none."""
        from learn import leaves
        if not len(answer.get('approaches', [])):
            return supplied, clear
        f, floor = leaves.floor(front, answer['approaches'], dist, overlay, sea_cells)
        supplied, cut, done = leaves.close(front, answer, supplied, clear, f, floor, int(cells.index(ceiling)), paints, taken, slabs)
        for name, what in done.items():
            print('leaf', name, what)
        return supplied, cut

    if not doors:
        return closed(supplied)
    start = count
    heights_of = []
    # Reserve two extra rows above the standing height for a 20 cm
    # change of grade under the walker. The cuts override even guessed slabs.
    for path, (_, _, tint, _) in zip(paths, doors):
        size = path.shape[0] * path.shape[1]
        ys = free[start:start+size].reshape(path.shape[:2])
        heights_of.append(ys)
        start += size
        for row, heights in zip(path.tolist(), ys.tolist()):
            for (x, z), y in zip(row[2:], heights[2:]):
                clear.append([x, z, y, y + 20])
                for up in range(y, y + 20):
                    cuts[x, up, z] = 0
            for (x, z), y in zip(row[:2], heights[:2]):
                for up in range(y, y + 18):
                    leaves[x, up, z] = tint
    if cuts.keys() & leaves.keys():
        raise ValueError('two door passages cross')
    # Preserve panes and wood already on the leaf, including their tint.
    edits = cuts | leaves
    nearby = np.flatnonzero(xyz[:, 1] <= max(y for _, y, _ in edits))
    for i, key in zip(nearby, map(tuple, xyz[nearby].tolist())):
        if key in edits:
            value = edits.pop(key)
            if (not value or (kinds[i] & 15) not in (10, 11)) and kinds[i] != value:
                kinds[i], sources[i] = value, build.SOURCES['guessed']
    if edits:
        xyz = np.vstack([xyz, np.array(list(edits), np.int32)])
        kinds = np.r_[kinds, np.array(list(edits.values()), np.int32)]
        sources = np.r_[sources, np.full(len(edits), build.SOURCES['guessed'], np.uint8)]
    # A measured leaf stays, and the walk to it up to a walker's height. Above that the entry may still be closed.
    low = set()
    for path, ys in zip(paths, heights_of):
        for row, rise in zip(path.tolist(), ys.tolist()):
            low.update((x, up, z) for (x, z), y in zip(row, rise) for up in range(y, y + 18))
    return closed((xyz, kinds, sources), low, {(x, z) for x, _, z in leaves})


def extend(supplied, bottom, free):
    """Only the missing cells below each column, keeping the cuts as air."""
    xyz, kinds, sources = supplied
    base = xyz[bottom, 1][0]
    count = np.maximum(0, base - free)
    if not count.any():
        return supplied
    extra = np.repeat(xyz[bottom], count, axis=0)
    extra[:, 1] = np.arange(len(extra)) + np.repeat(base - np.cumsum(count), count)
    return (np.vstack([xyz, extra]), np.r_[kinds, np.repeat(kinds[bottom], count)],
            np.r_[sources, np.full(len(extra), build.SOURCES['guessed'], np.uint8)])
