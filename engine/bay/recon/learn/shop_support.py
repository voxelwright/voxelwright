"""Ask the existing structural solver which shop openings need their backing."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile

import numpy as np
from scipy.spatial import cKDTree
from scipy.ndimage import distance_transform_edt

import build
import cells
import world
from displays import runs, FRAME, GLASS, OPEN, BRACED, ORIGINAL, SHALLOW


def failures(report):
    """Only a complete structural rejection can request a different backing."""
    names = dict(re.findall(r'^(\d+) (.+)\.json$', report.stdout, re.M))
    rows = re.findall(r'^skin (\d+) checked \d+ changed (\d+) extra (\d+) missing (\d+) loose (\d+) ', report.stdout, re.M)
    if not names or set(names) != {r[0] for r in rows} or len(rows) != len(names):
        raise RuntimeError(report.stdout + report.stderr)
    bad = {}
    for i, changed, extra, missing, loose in rows:
        if int(loose):
            bad[names[i]] = []
        elif int(changed) or int(extra) or int(missing):
            raise RuntimeError(f'{names[i]}: solver changed a stable skin')
    for i, x, z in re.findall(r'^(?:loose|overload) (\d+) (-?\d+) -?\d+ (-?\d+)\b', report.stdout, re.M):
        if names[i] in bad:
            bad[names[i]].append((int(x), int(z)))
    if report.returncode and (not bad or 'rejected reconstructions' not in report.stderr):
        raise RuntimeError(report.stdout + report.stderr)
    return bad


def ranges(answer, front, points, local):
    """Split the strip at entrances and gaps. Locate overloaded members in plan."""
    use = answer['display'].any(0)
    edges = np.zeros(len(use) + 1, bool)
    for left, right, _ in answer['approaches']:
        edges[[left, right]] = True
    spans = []
    for left, right in runs(use):
        breaks = [left, *np.flatnonzero(edges[left+1:right]) + left + 1, right]
        spans.extend(zip(breaks, breaks[1:]))
    if not points or not spans:
        return spans
    f = build.Front(front['masses'][0]['front'], front['origin'], front['along'], 2.5)
    cols = np.unique(cells.index(f.along[cKDTree(f.xz).query(points)[1]]))
    if local:
        # A diagonal plane can miss a 10 cm sample. Return the failed
        # columns and their immediate neighbours to the old backing.
        strip = np.zeros(len(use), bool)
        for x in cols:
            strip[max(0, x-2):x+3] = True
        if (strip & use).any():
            return runs(strip & use)
    return sorted({min(spans, key=lambda pair: max(pair[0] - x, x - pair[1] + 1, 0)) for x in cols})


def brace(answer, spans, lining):
    """Retain backing under existing joinery first. Fall back to the
    original structural fold only where that is insufficient.
    """
    changed = []
    if not lining:
        # Restrict support to the core of an opaque frame. At 45 degrees
        # a return reaches sideways by its own depth.
        joinery = (answer['kind'] == FRAME) & (distance_transform_edt(answer['kind'] != GLASS) > 6)
    for left, right in spans:
        mask = answer['display'][:, left:right]
        if not lining:
            use = joinery[:, left:right] & (mask == OPEN)
            mode = BRACED
        elif lining == 'short':
            use, mode = mask == OPEN, SHALLOW
        else:
            use, mode = (mask > 0) & (mask != ORIGINAL), ORIGINAL
        if use.any():
            mask[use] = mode
            changed.append(f'{left}-{right}')
    return changed


def build_shops(here, dist, out, ids):
    """Rebuild only the failing fronts. The final pack checks them all together."""
    block = [sys.executable, here / 'block.py', dist]
    folder = out / 'solids'

    def bake(work, names):
        subprocess.run([*block, work, '--answers', out, '--bearing', '--pavement', *names], check=True)
        report = subprocess.run(['node', here / 'pack.mjs', work, dist, '-', '--diagnose'],
                                capture_output=True, text=True)
        bad = failures(report)
        if work != folder:
            for name in names:
                (folder / f'{name}.json').write_bytes((work / f'{name}.json').read_bytes())
        return bad

    bad = bake(folder, ids)
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        for step in ('joinery', 'short', 'local lining', 'opening lining', 'full old lining'):
            if not bad:
                return
            retry = []
            for name, points in bad.items():
                path = out / f'{name}-0.npz'
                front = json.loads((world.ROOT / 'fronts' / f'{name}.json').read_text())
                with np.load(path) as f:
                    answer = dict(f)
                if 'display' not in answer:
                    raise ValueError(f'{name} failed without a display')
                spans = ranges(answer, front, points if step != 'full old lining' else [], step in ('short', 'local lining'))
                changed = brace(answer, spans, step if step != 'joinery' else None)
                if changed:
                    print(name, step, 'columns', *changed, flush=True)
                    np.savez_compressed(path, **answer)
                    retry.append(name)
            if retry:
                for name in retry:
                    del bad[name]
                bad.update(bake(Path(tmp) / step, retry))
    if bad:
        raise ValueError(f'unstable even with original lining: {sorted(bad)}')
