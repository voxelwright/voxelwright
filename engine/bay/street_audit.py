"""Find suspect sidewalks citywide and aim nearby archived panoramas at them.

Read-only, no network. A camera position is a lead, never proof of visibility.
"""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
import math
from pathlib import Path
import subprocess
import zipfile

from shapely import LineString, Point, STRtree

from street_graph import assign_levels, cells, check_transport, ground_way

HERE = Path(__file__).resolve().parent
PILOT = HERE.parent / 'sf/pilot'
BAY = Path.home() / '.village/engine/bay'
RADIUS = 250  # 25 m in cells. Only a search window, not a claim about resolution.


def cameras(inputs, squares):
    index = defaultdict(list)
    ids = set()
    reserved = {row['image'] for row in json.loads((HERE / 'neighbourhoods.json').read_bytes())}
    for square in squares:
        with zipfile.ZipFile(inputs / (square + '.zip')) as archive:
            if 'photos/cameras.json' not in archive.namelist():
                continue
            for row in json.loads(archive.read('photos/cameras.json')):
                key = str(row['id'])
                if key in ids or key in reserved or row.get('camera_type') != 'spherical':
                    continue
                rotation = row.get('computed_rotation') or []
                if len(rotation) != 3 or not all(map(math.isfinite, rotation)):
                    continue
                coord = (row.get('computed_geometry') or {}).get('coordinates') or []
                if len(coord) < 2 or not all(map(math.isfinite, coord[:2])):
                    continue
                if not key.isdecimal() or f'photos/{key}.jpg' not in archive.NameToInfo:
                    continue
                x, z = cells(*coord[:2])
                index[x // RADIUS, z // RADIUS].append(dict(
                    square=square, id=key, at=[x, z], capturedAt=row.get('captured_at'),
                    source='https://www.mapillary.com/app/?pKey=' + key))
                ids.add(key)
    return index


def nearby(index, x, z):
    i, j = int(x // RADIUS), int(z // RADIUS)
    for a in range(i - 1, i + 2):
        for b in range(j - 1, j + 2):
            for camera in index.get((a, b), ()):
                u, v = camera['at']
                if (x - u)**2 + (z - v)**2 <= RADIUS**2:
                    yield camera


def views(index, finding):
    """Prefer the road side, looking across the pavement. Reject grazing rays."""
    x, z = finding['target']
    nx, nz = finding['normal']
    candidates = []
    for camera in nearby(index, x, z):
        u, v = camera['at']
        dx, dz = x - u, z - v
        distance = math.hypot(dx, dz)
        if distance < 50 or (dx * nx + dz * nz) < distance * 0.5:
            continue
        candidates.append(dict(camera, metres=round(distance / 10, 2),
                               yaw=round(math.degrees(math.atan2(dx, -dz)) % 360, 2)))
    chosen = []
    for camera in sorted(candidates, key=lambda c: (c['metres'], c['id'])):
        if all(math.dist(camera['at'], other['at']) > 50 for other in chosen):
            chosen.append(camera)
        if len(chosen) == 3:
            break
    return chosen


def network(release, graph, index):
    """Length-weighted camera proximity, sampled at most 10 m apart."""
    seen = set()
    totals = defaultdict(Counter)
    lines = defaultdict(list)
    names = []
    for square, row in sorted(graph.items()):
        data = (release / row['path']).read_bytes()
        if sha256(data).hexdigest() != row['sha256']:
            raise ValueError('changed graph ' + square)
        g = json.loads(data)
        # Legacy pedestrian edges can carry false 'no' bridge flags. Only
        # restore them for the exact way inventory from the retained survey.
        if g.get('transportVersion') == 1:
            check_transport(g)
        else:
            assign_levels(g, {})
        for field in ('roads', 'pavements', 'crossings'):
            for edge in g[field]:
                if not ground_way(edge) or int(edge['layer']) != 0:
                    continue
                key = field, edge['id'].split('/')[0], *sorted(edge['nodes'])
                if key in seen:
                    continue
                seen.add(key)
                role = edge['kind'] if field == 'pavements' else field
                if role in ('roads', 'steps', 'sidewalk'):
                    lines[role].append(LineString(edge['line']))
                if role == 'roads':
                    names.append(edge.get('name'))
                if field == 'pavements' and role != 'sidewalk':
                    continue
                for (x, z), (u, v) in zip(edge['line'], edge['line'][1:]):
                    length = math.hypot(u - x, v - z) / 10
                    count = math.ceil(length / 10)
                    for i in range(count):
                        t = (i + 0.5) / count
                        n = sum(1 for _ in nearby(index, x + t * (u - x), z + t * (v - z)))
                        totals[field][min(n, 3)] += length / count
    buckets = ('none', 'one', 'two', 'threeOrMore')
    proximity = {
        field: {key: round(row[i], 1) for i, key in enumerate(buckets)}
        for field, row in totals.items()
    }
    return proximity, {role: STRtree(lines[role]) for role in ('roads', 'steps', 'sidewalk')}, names


def triage(finding, index, trees, names):
    """Choose one station for inspection. Preserve conflicts elsewhere in the run."""
    samples = finding.pop('samples')
    middle = (len(samples) - 1) / 2
    choices = []
    # Check up to two adjacent stations on either side. Stairs or a crossing
    # at one end must not veto the entire run. Missing linework is unknown.
    for i, row in enumerate(samples):
        point = Point(row['target'])
        window = LineString([s['target'] for s in samples[max(0, i - 2):i + 3]])
        conflicts = [role for role, radius in [('steps', 30), ('roads', 12)]
                     if trees[role].query(window, predicate='dwithin', distance=radius).size]
        mapped = bool(trees['sidewalk'].query(point, predicate='dwithin', distance=30).size)
        candidates = views(index, row)
        rank = (not conflicts, len(candidates), mapped, -abs(i - middle))
        choices.append((rank, i, conflicts, candidates))
    rank, i, conflicts, selected = max(choices, key=lambda choice: choice[0])
    finding.update(samples[i], start=samples[0]['target'], end=samples[-1]['target'],
                   nearestRoad=names[trees['roads'].nearest(Point(samples[i]['target']))],
                   conflicts=conflicts, views=selected, sidewalkMapped=rank[2],
                   stations=len(samples), conflictStations=sum(bool(c[2]) for c in choices))
    finding['status'] = ('map-conflict' if conflicts else
                         'inspect' if selected else 'no-view')


def references(report, inputs, folder, limit):
    """Reproject private images for inspection. Never feed them into a release."""
    from recognition import perspective

    folder.mkdir(mode=0o700)
    for i, finding in enumerate(report['findings']):
        if not limit:
            break
        if finding['status'] != 'inspect':
            continue
        for view in finding['views']:
            with zipfile.ZipFile(inputs / (view['square'] + '.zip')) as archive:
                meta = json.loads(archive.read('photos/cameras.json'))
                photo = next(m for m in meta if str(m['id']) == view['id'])
                image = perspective(photo, archive.read(f"photos/{view['id']}.jpg"), view['yaw'])
                image.save(folder / f"{i}-{view['id']}.png")
        limit -= 1


def survey(release, bay, core):
    pin = json.loads((PILOT / 'current.json').read_bytes())
    current = json.loads((PILOT / pin['manifest']).read_bytes())
    data = (release / 'manifest.json').read_bytes()
    manifest = json.loads(data)
    squares = json.loads((HERE / 'sf-squares.json').read_bytes())['lidar']
    if set(manifest['graph']) != set(squares) or any(
            current[k] != manifest[k] for k in ('graph', 'levels')):
        raise ValueError('need every graph and terrain tile record from the pinned city')
    root = bay / 'sf-450-city'
    index = cameras(root / 'inputs', squares)
    proximity, trees, names = network(release, manifest['graph'], index)
    result = json.loads(subprocess.check_output([
        'node', HERE / 'street-audit.mjs', release, root / 'packs/graph', core]))
    if result['manifest'] != sha256(data).hexdigest():
        raise ValueError('manifest changed during survey')
    for finding in result['findings']:
        triage(finding, index, trees, names)
    return dict(result, pin=pin['release'], squares=len(squares),
                archivedCameras=sum(map(len, index.values())), radiusM=RADIUS / 10,
                networkMetres=proximity)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--bay', type=Path, default=BAY)
    parser.add_argument('--release', type=Path)
    parser.add_argument('--core', type=Path, default=HERE.parent / 'page/core.wasm')
    parser.add_argument('--references', type=int, default=0, metavar='N',
                        help='project private images for the longest N runs with candidates and no map conflict')
    args = parser.parse_args()
    if args.references < 0:
        parser.error('reference count must be non-negative')
    folder = args.output.with_suffix('.views')
    if args.output.exists() or (args.references and (folder.exists() or folder == args.output)):
        parser.error('choose a fresh output file and views directory')
    pin = json.loads((PILOT / 'current.json').read_bytes())
    release = args.release or args.bay / '450-city-paint/sf/releases' / pin['release']
    report = survey(release, args.bay, args.core)
    if args.references:
        references(report, args.bay / 'sf-450-city/inputs', folder, args.references)
    with args.output.open('x') as out:
        json.dump(report, out, indent=2)
    findings = report.pop('findings')
    print(json.dumps(report, indent=2))
    print('Suspects by kind:', dict(Counter(f['kind'] for f in findings)))
    print('Suspects by status:', dict(Counter(f['status'] for f in findings)))
    print('Targets without a mapped sidewalk:', sum(not f['sidewalkMapped'] for f in findings))
    print('Suspects by candidate camera count:', dict(Counter(len(f['views']) for f in findings)))


if __name__ == '__main__':
    main()
