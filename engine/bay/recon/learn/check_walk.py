"""Walk to every surveyed door with the installed game. Keep the report and baseline private."""
import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess

import numpy as np
from scipy.optimize import linear_sum_assignment

import answer_cells as ac
import cells
import leaves
import pavement
import world


def marks(survey):
    """The same face and span as check_ground.surveyed, including the recess to the closed leaf."""
    o, along, out = pavement.frame(survey)
    line = np.asarray(survey['front']) @ np.stack([along, out]) + o
    for mark in survey['marks']:
        if mark['kind'] != 'door':
            continue
        face, (left, right) = mark['face'], mark['a']
        p, q = line[face:face+2]
        t = (q - p) / np.linalg.norm(q - p)
        n = np.array([-t[1], t[0]])
        mouth = p + t * (left + right) / 2
        key = f"{survey['id']}-{mark['mass']}:{face}/{left:g}-{right:g}"
        yield dict(id=key, front=survey['id'], mass=mark['mass'], width=right-left,
                   at=(mouth - n * mark['deep']) * 10, mouth=mouth * 10, normal=n,
                   surveyY=(mark['y'][0] - ac.bake.SEA) * 10)


def candidates(front, answer):
    """The seated leaves and the additional closures behind approaches, without double counting."""
    seen = []
    for p, n, *_ in pavement.entrances(front, answer):
        seen.append(p)
        yield p, n, 'door'
    mass = next(m for m in front['masses'] if not m.get('slab'))
    o, along, out = pavement.frame(front)
    line = np.asarray(mass['front']) @ np.stack([along, out]) + o
    lengths = np.linalg.norm(np.diff(line, axis=0), axis=1)
    steps = np.r_[0, np.cumsum(lengths)]
    for i, (left, right, depth) in enumerate(answer.get('approaches', [])):
        if f"{front['id']}-{i}" in leaves.OPEN:
            continue
        s = (left + right) / 20
        j = np.searchsorted(steps[1:], s)
        t = (line[j+1] - line[j]) / lengths[j]
        n = np.array([-t[1], t[0]])
        p = (line[j] + t * (s - steps[j])) * 10 + n * depth
        if n @ out >= .7 and all(abs((p - q) @ t) >= 6 for q in seen):
            yield p, n, 'closure'


def installed(game, entry, points, base):
    """Look for a body-wide leaf in the packed front. The game confirms the actual cells at run time."""
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    path = game / f"{entry['sort']}.cells"
    grade = np.memmap(path, '<i4', 'r', shape=(nz, nx))
    grid = np.memmap(path, '<u2', 'r', offset=4*nx*nz, shape=(ny, nz, nx))
    for p, n, source in points:
        # The builder seats two courses. Diagonal closure faces can fall on the next course.
        path = pavement.passage(p, n, 6)[:, :2]
        x, z = (path - [ox, oz]).transpose(2, 0, 1)
        if (x < 0).any() or (x >= nx).any() or (z < 0).any() or (z >= nz).any():
            continue
        y = np.maximum(grade[z, x].astype(int) + 1, base)[..., None] + np.arange(21)
        kind = grid[(y-oy).clip(0, ny-1), z[..., None], x[..., None]]
        joinery = np.isin(kind & 15, leaves.JOINERY) & (y >= oy) & (y < oy+ny)
        ok = joinery.sum(2) >= 18
        if not ok.any(1).all():
            continue
        course = ok[:, 1].astype(int)
        at = np.arange(len(course)), course
        sill = y[at][:, 0] + joinery[at].argmax(1)
        yield dict(point=p, facing=n, source=source, sill=int(np.median(sill)),
                   columns=np.column_stack([path[at], sill]))


def match(rows, doors):
    """Reserve each right-place leaf once before looking for shifted counterparts."""
    if not rows or not doors:
        return
    limits = np.array([min(1., r['width']/3) for r in rows])
    distance = np.linalg.norm(np.array([d['point'] for d in doors])[None] -
                              np.array([r['at'] for r in rows])[:, None], axis=2) / 10
    # Equality is allowed. Round away cancellation of city coordinates well below survey precision.
    shifted = np.round(distance - limits[:, None], 8) > 0
    for i, j in zip(*linear_sum_assignment(distance + shifted * (1 + distance.sum()))):
        row = rows[i]
        delta = (doors[j]['point'] - row['at']) / 10
        n = row['normal']
        row.update(leaf=doors[j], offset=distance[i, j], shifted=bool(shifted[i, j]),
                   along=delta @ [n[1], -n[0]], out=delta @ n)


def plan(street):
    game = street / 'game'
    rows, sides = [], {}
    audit = {e['file']: e for e in json.loads((game / 'audit.json').read_text())}
    folder = world.ROOT / 'fronts'
    for record in json.loads((folder / 'index.json').read_text())['fronts']:
        front = json.loads((folder / record['file']).read_text())
        name = front['id']
        o, a, n = pavement.frame(front)
        ends = sides.setdefault(front['side'], [])
        ends.extend([10*(o + n*(front['main']+2) + a*s) for s in (0, front['width'])])
        survey = json.loads((world.ROOT / 'ground' / f'{name}.json').read_text())
        group = list(marks(survey))
        for row in group:
            row['side'] = front['side']
        rows.extend(group)
        entry = audit.get(record['file'])
        if entry is None:  # Missing even from the pack. Keep the survey walks.
            continue
        first = next(i for i, m in enumerate(front['masses']) if not m.get('slab'))
        for j, mass in enumerate(front['masses']):
            if mass.get('slab'):
                continue
            base = int(cells.index(mass['y'][0] - ac.bake.SEA)) if j != first else entry['origin'][1]
            with np.load(street / f'{name}-{j}.npz') as answer:
                points = list(candidates(dict(front, masses=[mass]), answer))
            doors = list(installed(game, entry, points, base))
            match([r for r in group if r['mass'] == j], doors)
            if j != first:
                for k, (point, normal, _) in enumerate(points):
                    mouth = point + normal * ((10*(o @ n + front['main']) - point @ n) / (normal @ n))
                    row = dict(id=f'{name}-{j}:upper{k+1}', front=name, side=front['side'], mass=j, upper=True,
                               at=point, normal=normal, mouth=mouth)
                    leaf = next((d for d in doors if np.array_equal(d['point'], point)), None)
                    if leaf:
                        row.update(leaf=leaf)
                    rows.append(row)
    if not rows:
        raise ValueError('No entrances')
    return dict(rows=rows, paths={s: [p[0], p[-1]] for s, p in sides.items()})


def encode(obj):
    return json.dumps(obj, default=lambda x: x.tolist(), allow_nan=False)


def classify(row):
    if not row.get('standing'):
        return 'NOT BUILT', 'No distinct complete leaf'
    if row.get('shifted'):
        return 'MISPLACED', 'Along the wall' if abs(row['along']) >= abs(row['out']) else 'Recess depth'
    if len(row['trips']) != 2:
        raise ValueError('Incomplete walk')
    for trip in row['trips']:
        if not trip['reached']:
            return 'BLOCKED', trip.get('reason', 'Obstruction')
        if abs(trip['feet'][1] - row['leaf']['sill']) > 2.5:
            return 'BLOCKED', 'Threshold height'
    return 'REACHED', 'Reached from both sides'


def owners(game, size):
    """Compare the exact material and tint at the game coordinate with each packed front."""
    fronts = []
    for entry in json.loads((game / 'audit.json').read_text()):
        nx, ny, nz = entry['size']
        grid = np.memmap(game / f"{entry['sort']}.cells", '<u2', 'r', offset=4*nx*nz, shape=(ny, nz, nx))
        fronts.append((entry['origin'], grid, Path(entry['file']).stem))

    def cell(x, y, z, kind, post):
        material = ('air earth rock grass sand water asphalt concrete brick plaster wood glass steel leaves roof lamp'
                    .split()[kind & 15])
        for (a, b, c), grid, name in fronts:
            ny, nz, nx = grid.shape
            if 0 <= x-a < nx and 0 <= y-b < ny and 0 <= z-c < nz and grid[y-b, z-c, x-a] == kind:
                return name, material
        post_name = ['', 'lamp', 'stop sign', 'pole', 'steel pole'][post]
        return f'tile {x//size}_{z//size}', (material + ' ' + post_name).strip()
    return cell


def explain(trip, owner):
    """Group consecutive y cells by column, keeping both the packed word and its name."""
    if 'first' in trip:
        explain(trip['first'], owner)
    runs = []
    for x, y, z, kind, post in sorted(trip.pop('cells', []), key=lambda c: (c[0], c[2], c[1])):
        name, material = owner(x, y, z, kind, post)
        if runs and (runs[-1]['x'], runs[-1]['z'], runs[-1]['top'], runs[-1]['kind'], runs[-1]['owner']) == (
                x, z, y, kind, name):
            runs[-1]['top'] += 1
        else:
            runs.append(dict(x=x, z=z, base=y, top=y+1, kind=kind, material=material, owner=name))
    if runs:
        trip['stops'] = runs


def measure(street):
    request = plan(street)
    run = subprocess.run(['node', Path(__file__).with_name('walk.mjs'), street / 'game/dist'],
                         input=encode(request), capture_output=True, text=True, timeout=160)
    if run.returncode:
        raise RuntimeError(run.stderr)
    result = json.loads(run.stdout)
    owner = owners(street / 'game', result['tileSize'])
    for path in result['pavements'].values():
        explain(path, owner)
    result['rows'] = request['rows']
    for row, result_row in zip(result['rows'], result.pop('doors'), strict=True):
        row.update(result_row)
        for trip in row['trips'] + row['surveyTrips'] + row.get('streetTrips', []):
            explain(trip, owner)
        row['status'], row['cause'] = classify(row)
    result['reached'] = [r['id'] for r in result['rows'] if r['status'] == 'REACHED']
    return result


def lost(saved, report):
    return sorted(set(saved['reached']) - set(report['reached']))


def stops(trip):
    if trip['reached']:
        return 'yes (retry)' if 'first' in trip else 'yes'
    if not trip.get('stops'):
        return trip.get('reason', 'stall, no cell identified')
    return ', '.join(sorted({f"{s['owner']} {s['material']}" for s in trip['stops']}))


def markdown(report):
    rows = report['rows']
    surveyed = [r for r in rows if not r.get('upper')]
    counts = Counter(r['status'] for r in surveyed)
    built = [r for r in surveyed if r.get('standing')]
    both = [r for r in built if all(t['reached'] for t in r['trips'])]
    exact = [r for r in surveyed if all(t['reached'] for t in r['surveyTrips'])]
    lines = ['# Walking the installed block', '', f"Release `{report['release']}`.", '',
             f"Reached {counts['REACHED']} of {len(surveyed)} surveyed entrances from both sides. "
             "Upper candidates are separate and have no ground survey mark.", '',
             f"Both walks reached {len(both)}/{len(built)} matched leaves regardless of placement. "
             f"Both reached {len(exact)} exact survey positions, including empty or shifted openings.", '']
    for cause in sorted({r['cause'] for r in surveyed}):
        fronts = Counter(r['front'] for r in surveyed if r['cause'] == cause)
        lines.append(f"- {cause} ({sum(fronts.values())}) " +
                     ', '.join(k if v == 1 else f'{k} ×{v}' for k, v in fronts.items()))
    lines += ['', 'The key gives front, mass, face and span in metres. Positions are surveyed leaf centres in game '
              'metres east and south. Offsets are along the face and outward. Rise compares the installed sill '
              'to pavement 2 m out and then to ground 30 cm before the leaf. A missing leaf has no sill.',
              '', 'Each pair gives the −3 m and +3 m walks. The survey pair aims at the exact mark, the built pair '
              'at the matched leaf. A yes in the survey pair alone can mean standing in an empty opening. '
              'MISPLACED takes precedence over blockage. Distance is in plan, limited by both 1 m and width/3.',
              '', '| Entrance | x,z m | Status | Along,out m | Rise cm | Survey walk | Built walk |',
              '|---|---|---|---|---|---|---|']
    for r in rows:
        x, z = np.asarray(r['at']) / 10
        delta = f"{r['along']:+.3f},{r['out']:+.3f}" if 'along' in r else '—'
        rise = f"{r['rise']*10:+}/{r['nearRise']*10:+}" if r.get('standing') else '—'
        survey = ' / '.join(map(stops, r['surveyTrips'])) if not r.get('upper') else '—'
        built = ' / '.join(map(stops, r['trips'])) if r.get('standing') else '—'
        lines.append(f"| {r['id']} | {x:.2f},{z:.2f} | {r['status']} | {delta} | {rise} | {survey} | {built} |")
    lines.extend(['', '## Corner to corner', ''])
    for p in report['pavements'].values():
        total = np.linalg.norm(np.subtract(p['end'], p['start'])) / 10
        done = np.linalg.norm(np.subtract([p['feet'][0], p['feet'][2]], p['start'])) / 10
        lines.append(f"- {p['side']} {p['offset']/10:g} m out, {done:.1f}/{total:.1f} m, {stops(p)}. "
                     f"Off pavement material for {p['offPavement']/10:.1f} m.")
    lines.extend(['', '## Setbacks', '',
                  'For fronts set back more than 1 m from the continuous walk, try the same two sides from that '
                  'walk too. The main result stays with the requested starts. A paved ground sample can have '
                  'a neighbouring wall above it.', ''])
    for r in rows:
        if 'streetTrips' in r:
            trips = ' / '.join(map(stops, r['streetTrips']))
            rise = f"{r['streetRise']*10:+} cm" if r.get('standing') else 'no complete leaf'
            lines.append(f"- {r['id']} from {r['streetDistance']/10:.1f} m out, {rise}, {trips}.")
    lines += ['', '## Stops and starts', '', 'Below, x,z and [base,top) are game cells of 10 cm. '
              'Stopping cells come from world_stops at the stalled body with a half-cell margin. '
              'The solver gives a contact count only. The JSON retains each column and packed kind.', '']
    for name, trips in [(r['id'], r['trips'] or r['surveyTrips']) for r in rows] + [
            (key, [p]) for key, p in report['pavements'].items()]:
        for i, trip in enumerate(trips):
            if 'requested' in trip:
                delta = np.linalg.norm(np.subtract(trip['start'], trip['requested']))
                if delta:
                    lines.append(f'- {name} start {i+1} moved {delta/10:.1f} m to pavement.')
            for stop in trip.get('stops', []):
                lines.append(f"- {name} walk {i+1} at {stop['x']},{stop['z']} "
                             f"[{stop['base']},{stop['top']}) {stop['material']} from {stop['owner']}.")
    lines += ['', '## What a player can do', '',
              'Walking stops at a closed leaf. It makes no edit. The fitter installs two solid courses and clears '
              'the approach (engine/bay/recon/pavement.py lines 199–228). The pack removes overlapping shop pins '
              '(engine/bay/recon/pack.mjs lines 103–113). These leaves have no opening action or linked walk-in '
              'shop. The separate shop system builds an open doorway (engine/page/walkin-interiors.ts line 821). '
              'An open garage recess is no proof of a usable room (engine/bay/recon/learn/leaves.py lines 19–22).',
              '', 'A blast can remove wood and glass cells. Glass breaks farther from the blast than wood '
              '(engine/core/src/kinds.rs lines 70–85, engine/core/src/ffi/bodies.rs lines 261–272). '
              'This is code inspection. The walk sends no destructive input.']
    return '\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('street', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--against', type=Path, help='earlier walk.json or private file with a reached list')
    args = parser.parse_args()
    saved = json.loads(args.against.read_text()) if args.against else dict(reached=[])
    if args.against and args.against.resolve() == (args.output / 'walk.json').resolve():
        parser.error('keep the baseline separate from the output')
    report = measure(args.street)
    args.output.mkdir(parents=True, exist_ok=True)
    text = markdown(report)
    (args.output / 'walk.json').write_text(encode(report) + '\n')
    (args.output / 'walk.md').write_text(text)
    print(text.split('## Stops')[0])
    missing = lost(saved, report)
    if missing:
        raise SystemExit('Lost previously reached entrances ' + ', '.join(missing))


if __name__ == '__main__':
    main()
