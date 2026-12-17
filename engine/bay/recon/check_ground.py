"""Check each packed shop foot and walk up to the doors predicted in the answers.
Usage: python check_ground.py ANSWERS PRIVATE_GAME [ORIGINAL_DIST] [--feet] [--survey] [--raised ID-MASS]

It also lists where the drawn ground buries a front: at least a glass door's 40 cm solid foot and one 20 cm step over
the lowest cell the front has there, along a door's width. `--feet` rejects this and gaps over 20 cm.
--survey requires a walk to a complete installed leaf for every ground survey door, even when the net missed it.
"""
import argparse
import json
from pathlib import Path
import subprocess
import sys

import numpy as np
from scipy.spatial import cKDTree

import cells
import pavement
import world
from learn.answer_cells import K, bake

BURIED = .6             # m: past a glass door's 40 cm solid foot and a 20 cm step, its glass is under the ground
DOOR = 6                # columns of 10 cm: a narrower stretch hides no door
NEAR = .8               # m: lidar ground this close before the wall says what stands at its foot


def contacts(front, entry, game, answer):
    """One transect per 10 cm of street face. Find the foot in the decoded
    10 cm volume, not the input wall height or a generated footing."""
    o, a, n = pavement.frame(front)
    m = next(m for m in front['masses'] if not m.get('slab'))
    lo, hi = np.min(m['front'], axis=0)[0], np.max(m['front'], axis=0)[0]
    along = np.arange(lo + .05, hi, .1)
    depths = np.arange(1.2, -3.6, -.05)
    rays = cells.index(o + along[:, None, None] * a + (front['main'] + depths[None, :, None]) * n)
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    path = game / f"{entry['sort']}.cells"
    grid = np.memmap(path, '<i4', 'r', shape=(nz, nx))
    packed = np.memmap(path, '<u2', 'r', offset=4 * nx * nz, shape=(ny, nz, nx))
    x, z = (rays - [ox, oz]).transpose(2, 0, 1)
    inside = (x >= 0) & (x < nx) & (z >= 0) & (z < nz)
    x, z = x.clip(0, nx-1), z.clip(0, nz-1)
    grade = grid[z, x]
    inside &= grade != np.iinfo('i4').max
    y = (grade[..., None] - oy + np.arange(1, 21)).clip(0, ny-1)
    material = packed[y, z[..., None], x[..., None]]
    # An awning or isolated trim is not a wall. Look for a bearing behind
    # it. Allow a deep recess, but never accept the plain foundation (7).
    wall = inside[..., None] & (material != 0) & (material != 7)
    low = np.where(wall, y + oy, 100000).min(axis=2)
    hit = low < 100000
    depth = np.where(hit, low - grade, 100000).argmin(axis=1)
    at = np.arange(len(depth)), depth
    # The party-wall trim takes a few columns from either end of an
    # overlapping survey. Measure the full surviving run, including any
    # holes in its middle. A true opening has a threshold, no wall foot.
    ends = np.flatnonzero(hit.any(axis=1))
    if not ends.size or ends[-1] - ends[0] + 1 < .9 * len(along):
        raise ValueError(f"{front['id']}: missing street wall")
    strip = slice(ends[0], ends[-1] + 1)
    line = np.asarray(m['front'])
    lengths = np.linalg.norm(np.diff(line, axis=0), axis=1)
    # Street-facing segments go from left to right. Sheet columns include
    # the returns and the sides of every bay.
    u = np.interp(along, line[:, 0], np.r_[0, np.cumsum(lengths)])
    col = cells.index(u).clip(0, answer.shape[1]-1)
    opening = (answer[-6:, col] == K['opening']).any(axis=0)
    # Only substitute the open threshold where there is no low bearing.
    threshold = opening & (low[at] > grade[at] + 1)
    points = rays[at]
    points[threshold] = cells.index(o + along[threshold, None] * a + front['main'] * n)
    return points[strip], low[at][strip], threshold[strip], len(along) - (ends[-1] - ends[0] + 1)


def clearance(area):
    """Sill and clearance in the installed game. Stand on the highest
    point under the moving 60 by 60 cm footprint, including on a slope."""
    # Probe fields are first free y, fine height in quarter cells, surface,
    # expected ground kind, actual ground kind and the cells above it.
    if area.shape[0] != 6 or area.shape[1] < 7 or area.shape[2] < 25:
        raise ValueError('incomplete door sweep')
    leaf = np.isin(area[:, 0, 5:] & 15, [10, 11])
    present = leaf.any(axis=1)
    sill = area[:, 0, 0] + leaf.argmax(axis=1)
    walk = area[:, 1:]
    # A 20 cm cell step can be >20 cm above the drawn ramp. Require
    # both the collision step and the visible sill to fit one stride.
    rise = np.abs(sill * 4 - walk[:, 0, 1])
    collision = np.abs(sill - walk[:, 0, 0]) * 4
    step = np.maximum(rise, collision)[present].max(initial=0) * 2.5
    blocked = False
    unpaved = np.any(walk[:, :, 4] != walk[:, :, 3]) or np.any(walk[:, :, 2] != 1)
    for i in range(walk.shape[1] - 5):
        box = walk[:, i:i + 6]
        floor = box[:, :, 0]
        if np.ptp(floor) > 2:
            blocked = True
            break
        head = 5 + (floor.max() - floor)[..., None] + np.arange(18)
        if np.take_along_axis(box, head, axis=2).any():
            blocked = True
            break
    return float(step), int(blocked), int(not present.all()), int(unpaved)


def through(area):
    """Walk up to the closed door, then check both courses of its sill.
    Use the installed paving and collision height on BOTH sides of the face."""
    step, blocked, missing, unpaved = clearance(area[:, 1:])
    for i in (0, 1):
        leaf, outside = area[:, i], area[:, i+1]
        joinery = np.isin(leaf[:, 5:] & 15, [10, 11])
        missing |= int(np.any(joinery.sum(1) < 18))
        unpaved |= int(np.any((leaf[:, 2] != 1) | (leaf[:, 3] != leaf[:, 4])))
        sill = leaf[:, 0] + joinery.argmax(1)
        present = joinery.any(1)
        if present.any():
            step = max(step, float(np.abs(sill - outside[:, 0])[present].max() * 10),
                       float(np.abs(4 * sill - outside[:, 1])[present].max() * 2.5))
    return step, blocked, missing, unpaved


def surveyed(survey, points):
    """Match distinct predicted thresholds inside surveyed door spans.
    Only horizontal position comes from the survey. Never take its height."""
    origin, along, normal = pavement.frame(survey)
    line = np.asarray(survey['front']) @ np.stack([along, normal]) + origin
    remaining = np.ones(len(points), bool)
    for m in survey['marks']:
        if m['kind'] != 'door':
            continue
        p, q = line[m['face']:m['face']+2]
        direction = (q - p) / np.linalg.norm(q - p)
        left, right = m['a']
        at = (np.asarray(points).reshape(-1, 2) / 10 - p) @ direction
        valid = np.flatnonzero(remaining & (at >= left) & (at <= right))
        if not len(valid):
            yield None
        else:
            i = valid[np.argmin(abs(at[valid] - (left + right) / 2))]
            remaining[i] = False
            yield i


def faces(front, answer):
    """One point every 10 cm, 15 cm before each street face of the ground floor: the point, the way out of the face,
    the sheet's column and the height of the column's lowest cell of this building. Columns with none are left out."""
    o, a, n = pavement.frame(front)
    mass = next(m for m in front['masses'] if not m.get('slab'))
    line = np.array(mass['front'])
    ours = ~np.isin(answer[::-1], [K['unknown'], K['not the building']])   # from the sheet's foot up
    start, rows = 0., []
    for p, q in zip(line[:-1], line[1:]):
        length = np.linalg.norm(q - p)
        t = (q - p) / length
        if t[0] >= .5:
            u = np.arange(.05, length, .1)
            col = cells.index(start + u).clip(0, answer.shape[1] - 1)
            keep = ours[:, col].any(0)
            u, col = u[keep], col[keep]
            normal = -t[1] * a + t[0] * n
            at = o + (p + t * u[:, None]) @ np.stack([a, n]) + .15 * normal
            foot = mass['y'][0] + ours[:, col].argmax(0) / 10
            rows.append((at, np.tile(normal, (len(u), 1)), col, foot))
        start += length
    return tuple(np.concatenate(part) for part in zip(*rows))


def stretches(buried, columns):
    """(first, past the last) of every run of buried neighbouring columns at least a door wide."""
    runs, first = [], None
    for i, down in enumerate(np.r_[buried, False]):
        if first is not None and (not down or columns[i] - columns[i - 1] > 1):
            if i - first >= DOOR:
                runs.append((first, i))
            first = None
        if down and first is None:
            first = i
    return runs


def seen(points, normals, returns):
    """The median height of `returns` just before each point's wall, NaN where there are fewer than two."""
    tree = cKDTree(returns[:, [0, 2]])
    heights = np.full(len(points), np.nan)
    for k, (point, normal, near) in enumerate(zip(points, normals, tree.query_ball_point(points + .25 * normals, .7))):
        rel = returns[near][:, [0, 2]] - (point - .15 * normal)
        out, aside = rel @ normal, rel @ np.array([-normal[1], normal[0]])
        use = (out >= 0) & (out < NEAR) & (np.abs(aside) < .5)
        if use.sum() >= 2:
            heights[k] = np.median(returns[near][use, 1])
    return heights


def floating(key, wall, drawn):
    """A single unsupported step matters, even if it is narrower than a door."""
    gap = wall[3] - drawn
    high = gap > .2 + 1e-9
    if high.any():
        print(f'floating {key} {high.sum()} columns (most {gap.max():.2f} m)')
    return int(high.sum())


def buried(wall, drawn, ground):
    """(first, past the last, cause, at the party line) of every buried stretch of a wall. `ground`: the lidar's before each point.
    Cause: `low`, the lidar ground stands there too, so the front's foot is low; `bake`, the drawn ground is over
    the lidar's; `unseen`, the lidar saw no ground along most of it."""
    out = []
    for i, j in stretches(drawn - wall[3] >= BURIED - 1e-9, wall[2]):
        known = np.isfinite(ground[i:j])
        cause = ('unseen' if known.mean() < .5 else
                 'bake' if np.median((drawn[i:j] - ground[i:j])[known]) > .4 else 'low')
        # Within a metre of either end the returns and the drawn ground may be the neighbour's yard or stairs.
        party = j - i < 20 and bool(wall[2][i] - wall[2][0] < 10 or wall[2][-1] - wall[2][j - 1] < 10)
        out.append((i, j, cause, party))
    return out


def feet(key, wall, drawn, lidar):
    """Print every buried stretch and what the lidar saw there. `lidar`: (ground returns, all returns).
    Heights are NAVD88 metres."""
    points, normals, columns, foot = wall
    over = drawn - foot
    if not stretches(over >= BURIED - 1e-9, columns):
        return 0
    found = buried(wall, drawn, seen(points, normals, lidar[0]))
    for i, j, cause, party in found:
        if cause == 'unseen':
            top = lidar[1][lidar[1][:, 1] < np.max(drawn[i:j]) + 1.5]
            top = seen(points[i:j], normals[i:j], top)
            top = f'{np.nanmedian(top):.2f}' if np.isfinite(top).any() else 'none'
            why = f'no lidar ground at the wall (other returns there at {top}, the drawn ground at {np.median(drawn[i:j]):.2f})'
        elif cause == 'bake':
            why = 'the drawn ground is over the lidar ground'
        else:
            why = 'the lidar ground stands there too: the front\'s foot is low'
        if party:
            why = 'at the party line, the neighbour\'s ground may be what stands here; ' + why
        print(f'buried {key} columns {columns[i]}-{columns[j - 1] + 1} {np.median(over[i:j]):.2f} m '
              f'(most {over[i:j].max():.2f}): {why}', flush=True)
    return len(found)


def check_tiles(original, private):
    """A street rebuild may patch walk material only. Check the installed
    tile bytes against the input, including every ground sample and road."""
    def level(dist):
        manifest = dist / 'sf' / json.loads((dist / 'sf/current.json').read_text())['manifest']
        return manifest.parent, json.loads(manifest.read_text())['levels'][0]['tiles']

    old_root, old = level(original)
    root, new = level(private)
    if new.keys() != old.keys():
        raise ValueError('changed L0 coverage')
    for key, rec in new.items():
        if rec == old[key]:
            continue
        before = (old_root / old[key]['path']).read_bytes()
        after = (root / rec['path']).read_bytes()
        if len(before) != len(after):
            raise ValueError(f'{key}: changed L0 tile size')
        h = np.frombuffer(before, '<i4', 16)
        start = 64 + 2 * (h[5]**2 + h[9]**2)
        end = start + h[9]**2
        if before[:start] != after[:start] or before[end:] != after[end:]:
            raise ValueError(f'{key}: changed terrain or street objects')
        a, b = (np.frombuffer(buf, 'u1', end - start, start) for buf in (before, after))
        if not ((a == b) | (np.isin(a & 7, [2, 6]) & (b == ((a & 248) | 1)))).all():
            raise ValueError(f'{key}: changed road, kerb or flags')


def raised_paths(front, mass, answer, dist):
    """A photographed entrance may stand on a higher mass behind a yard.
    Start on the sidewalk where the full width fits before the kerb."""
    o, a, n, along, edge, _ = pavement.profile(front, dist)
    upper = dict(front, masses=[front['masses'][mass]])
    for point, normal, _, reach in pavement.entrances(upper, answer):
        delta = point / 10 - o
        sidewalk = np.interp(delta @ a, along, edge)
        distance = (sidewalk - delta @ n) / (normal @ n)
        path = pavement.passage(point, normal, max(reach, distance * 10))
        surface = pavement.probe(dist, path.reshape(-1, 2))[:, 0].reshape(path.shape[:2])
        # At a diagonal the six tracks can meet the road at different cells.
        # Trim only the kerb end. Keep every hole on the way to the leaf.
        usable = np.flatnonzero((surface == 1).all(0))
        if not len(usable) or usable[-1] < 7:
            raise ValueError('no sidewalk for the raised entrance')
        yield path[:, :usable[-1]+1]


def measure(answers, game, original=None, strict=False, survey=False, raised=()):
    if original:
        check_tiles(original, game / 'dist')
    plans, requests, walls = [], [], []
    pending = set(raised)
    for entry in json.loads((game / 'audit.json').read_text()):
        front = json.loads((world.ROOT / 'fronts' / entry['file']).read_text())
        key = front['id']
        first = next(i for i, m in enumerate(front['masses']) if not m.get('slab'))
        with np.load(answers / f'{key}-{first}.npz') as answer:
            doors = list(pavement.entrances(front, answer))
            paths = [pavement.passage(p, n, reach) for p, n, _, reach in doors]
            targets = []
            if survey:
                record = json.loads((world.ROOT / 'ground' / f'{key}.json').read_text())
                targets = list(surveyed(record, [p for p, *_ in doors]))
            xz, foot, threshold, trimmed = contacts(front, entry, game, answer['kind'])
            wall = faces(front, answer['kind'])
        for name in sorted(pending):
            fid, mass = name.rsplit('-', 1)
            if fid == key:
                with np.load(answers / f'{name}.npz') as higher:
                    extra = list(raised_paths(front, int(mass), higher, game / 'dist'))
                if not extra:
                    raise ValueError(f'{name}: no raised entrance found')
                paths.extend(extra)
                pending.remove(name)
        walls.append((key, wall, len(requests)))
        requests.extend([int(x), int(z), 1] for x, z in cells.index(wall[0]))
        start = len(requests)
        requests.extend([int(x), int(z), 1] for x, z in xz)
        for path in paths:
            requests.extend([int(x), int(z), 20] for x, z in path.reshape(-1, 2))
        plans.append((key, start, foot, threshold, trimmed, paths, targets))
    if pending:
        raise ValueError(f'no such front in the build: {sorted(pending)}')
    if not plans:
        raise ValueError('no audited fronts')
    script = Path(__file__).with_name('learn') / 'pavement.mjs'
    raw = subprocess.check_output(['node', script, game / 'dist', '--walk'], text=True, input=json.dumps(requests))
    columns = json.loads(raw)
    failed = 0
    print('front samples trim open gap_cm missing doors step_cm blocked missing_leaf unpaved per_door_cm')
    for key, start, foot, threshold, trimmed, paths, targets in plans:
        stop = start + len(foot)
        free, ramp, surface, kind, ground, base = np.array(columns[start:stop]).T
        foot[threshold] = free[threshold]
        missing = ((ground != kind) | (surface != 1) | ((base == 0) != threshold) | (foot == 100000)).sum()
        gap = np.max(np.abs(foot * 4 - ramp), initial=0) * 2.5
        steps, passed = [], []
        step = blocked = absent = unpaved = 0
        for path in paths:
            end = stop + path.size // 2
            area = np.array(columns[stop:end]).reshape(*path.shape[:2], -1)
            stop = end
            rise, obstructed, lost, bad_walk = through(area) if survey else clearance(area[:, 1:])
            passed.append(rise <= 20 and not (obstructed or lost or bad_walk))
            steps.append(('?' if lost else f'{rise:g}') + ('!' if obstructed else '') + ('~' if bad_walk else ''))
            step = max(step, rise)
            blocked += obstructed
            absent += lost
            unpaved += bad_walk
        print(key, len(foot), trimmed, threshold.sum(), gap, missing, len(paths), step, blocked, absent, unpaved,
              ','.join(steps) or '-', flush=True)
        failed += int(gap > 5 or missing or step > 20 or blocked or absent or unpaved)
        if survey:
            hits = sum(i is not None and passed[i] for i in targets)
            print(key, 'survey doors', hits, 'of', len(targets), [steps[i] if i is not None else 'missing' for i in targets])
            failed += int(hits != len(targets))
    points, code = world.lidar()
    lidar = points[code == 2], points[code != 7]
    buried = 0
    for key, wall, start in walls:
        # The quarter-cell height the engine draws, put back over the sea the city's heights leave out.
        drawn = np.array([columns[start + i][1] for i in range(len(wall[0]))]) / 40 + bake.SEA
        buried += feet(key, wall, drawn, lidar)
        if strict:
            failed += int(floating(key, wall, drawn) > 0)
    print(f'buried stretches: {buried}', flush=True)
    return failed + (buried if strict else 0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('answers', type=Path)
    parser.add_argument('game', type=Path)
    parser.add_argument('original', nargs='?', type=Path)
    parser.add_argument('--feet', action='store_true', dest='strict')
    parser.add_argument('--survey', action='store_true')
    parser.add_argument('--raised', action='append', default=[], metavar='ID-MASS')
    sys.exit(bool(measure(**vars(parser.parse_args()))))
