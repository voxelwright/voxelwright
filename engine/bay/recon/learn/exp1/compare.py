"""Four colour sources for one front, judged against two references that none of them reads (#1867).

    compare.py ID [PICTURE]          # prints the table, writes ~/.cache/vw-1867/learn/exp1/compare-ID.json (and ID-colour.png)

Sources, each one colour a cell (the middle of its views after `colour.level`), as linear RGB:
  a  photo       the photograph as taken
  b  photo + WB  a with one gain a channel, the same for the whole front
  c  albedo      Marigold V2 albedo
  d  albedo + WB c with its own one gain a channel
WB anchors: cells whose hand label is white paint (sRGB all channels within 15 of each other, linear luminance of the label
at least 0.5), interior to their kind. Gains make the median anchor colour neutral at its own mean. Those cells are left out
of every score of every source, so a source is never scored where it was set to be right.
Exposure, one rule for all four: one gain a source and front so that the median anchor cell (white paint) has linear luminance 0.75.

References:
  hand      the paint colours in labels/*.json, rasterised by hand_labels.py onto the strip's cells; lined up with the strips by one
            shift along and one shift up per (strip, labelled mass), found on the photograph's own light and dark, never on a colour
  otherday  stacks/otherday-ID.npz from other_day.py (December 17, 2019, overcast). Only brightness is levelled, as other_day.apart does
Groups: wall, trim, accents (frame, door, sign, awning, shutter, metalwork). Glass and openings show what is behind them, so they are
left out. A cell counts only when its kind is the same over its 3 x 3 neighbours. CIE76 in Lab (D65); 'ab' is the same without L."""
import json
import os
import sys

import cv2
import numpy as np
from scipy import ndimage

import colour
import cut
import fuse
import hand_labels
import other_day
import split
import world

HAND = world.ROOT / 'labels'
LABELS = {'E01': [HAND / f'E01-{m}.json' for m in range(3)], 'W03': [HAND / f'W03-{m}.json' for m in range(3)]}
READER2 = {'W03': [HAND / 'reader2' / 'W03-0.json', HAND / 'reader2' / 'W03-1.json', None]}
KINDS = hand_labels.KINDS
GROUP = {'wall': ['wall'], 'trim': ['trim'], 'accents': ['frame', 'door', 'sign', 'awning', 'shutter', 'metalwork']}
GROUP_OF = {KINDS.index(k): g for g, ks in GROUP.items() for k in ks}
WHITE = .75      # white paint's luminance: #dcdfe0 .74, #e9e9e3 .80, #eeeee9 .85, the whites the readers wrote


def srgb(c):
    c = np.clip(c, 0, 1)
    return np.where(c <= .0031308, c * 12.92, 1.055 * np.maximum(c, 1e-6) ** (1 / 2.4) - .055)


def lum(c):
    return c @ np.array([.2126, .7152, .0722])


def sheet(name, kind):
    """Per strip: one colour a cell, linear RGB, NaN where no view has points."""
    with np.load(split.OUT / f'stacks/colour-{kind}-{name}.npz') as f:
        each = [f[f's{j}'].astype(np.float32) for j in range(len(f.files))]
    gain = colour.level(each)
    return [np.nanmedian(v * gain[:, None, None, None], 0) for v in each]


def raster(name, labels):
    """The hand labels on the strips' cells: kind, linear colour, and which labelled mass each cell came from."""
    wall = cut.Wall(name)
    out = []
    for s, shape in zip(wall.strips, fuse.grid(wall.strips)):
        out.append({'kind': np.zeros(shape, np.uint8), 'col': np.zeros((*shape, 3), np.float32), 'mass': np.full(shape, -1)})
    for m, path in enumerate(labels):
        if path is None:
            continue
        spec = json.loads(path.read_text())
        a = hand_labels.answer(spec)
        top = spec['y'][1]
        for s, o, shape in zip(wall.strips, out, fuse.grid(wall.strips)):
            rows = np.arange(shape[0])
            height = s.y1 - (rows + .5) * .1
            r = np.floor((top - height) / .1).astype(int)
            inside = (r >= 0) & (r < a['kind'].shape[0])
            o.setdefault('pieces', []).append((m, rows[inside], r[inside], a))
    return out


def lab(c):
    return other_day.lab(c)


def shift_pieces(name, labels, photo):
    """Lines each (strip, mass) piece up with the photograph by one shift along and one up, by the correlation of light and dark."""
    out = raster(name, labels)
    notes = []
    for j, o in enumerate(out):
        h, w = o['kind'].shape
        ph = np.log(np.maximum(lum(np.nan_to_num(photo[j], nan=np.nan)), 1e-3))
        for m, rows, r, a in o.pop('pieces', []):
            if len(rows) < 6:
                continue
            ll = np.log(np.maximum(lum(a['colour'].astype(np.float32)), 1e-3))
            known = a['kind'] != 0
            best = (-9, 0, 0)
            for dr in range(-3, 4):
                for dc in range(-10, 11):
                    rr = np.clip(r + dr, 0, ll.shape[0] - 1)
                    cc = np.arange(w) - dc
                    ok = (cc >= 0) & (cc < ll.shape[1])
                    A, B = ph[rows][:, ok], ll[rr][:, cc[ok]]
                    K = np.isfinite(A) & known[rr][:, cc[ok]] & ((r + dr >= 0) & (r + dr < ll.shape[0]))[:, None]
                    if K.sum() < 200:
                        continue
                    x, y = A[K] - A[K].mean(), B[K] - B[K].mean()
                    score = float((x * y).sum() / np.sqrt((x * x).sum() * (y * y).sum() + 1e-9))
                    if score > best[0]:
                        best = (score, dr, dc)
            score, dr, dc = best
            notes.append({'strip': j, 'mass': m, 'rows': [int(rows[0]), int(rows[-1])], 'shift cm (up, along)': [-dr * 10, dc * 10], 'correlation': round(score, 2)})
            rr = np.clip(r + dr, 0, a['kind'].shape[0] - 1)
            cc = np.arange(w) - dc
            ok = (cc >= 0) & (cc < a['kind'].shape[1])
            good = ((r + dr >= 0) & (r + dr < a['kind'].shape[0]))
            for k in np.flatnonzero(good):
                o['kind'][rows[k], ok] = a['kind'][rr[k], cc[ok]]
                o['col'][rows[k], ok] = a['colour'][rr[k], cc[ok]]
                o['mass'][rows[k], ok] = m
    return out, notes


def interior(o):
    k = o['kind'].astype(int)
    same = (ndimage.minimum_filter(k, 3, mode='nearest') == ndimage.maximum_filter(k, 3, mode='nearest')) & (k != 0) & (k != KINDS.index('not the building'))
    return same & (o['mass'] >= 0)


def anchors(o, ok):
    """Interior cells of white paint in the labels."""
    s = np.rint(srgb(o['col']) * 255)
    white = (s.max(-1) - s.min(-1) <= 15) & (lum(o['col']) >= .5)
    return ok & white & np.isin(o['kind'], [KINDS.index(k) for k in ('wall', 'trim', 'frame')])


def whiten(sheets, raster_, oks):
    """One gain a channel for the front: the median colour of the anchor cells made neutral."""
    c = np.concatenate([s[a] for s, o, a in zip(sheets, raster_, [anchors(o, k) for o, k in zip(raster_, oks)])])
    c = c[np.isfinite(c).all(-1)]
    if len(c) < 30:
        return np.ones(3), len(c)
    m = np.median(c, 0)
    return m.mean() / m, len(c)


def expose(sheets, anch):
    """One gain for the front so that the median white-paint anchor cell has luminance WHITE."""
    c = np.concatenate([s[a] for s, a in zip(sheets, anch)])
    c = c[np.isfinite(c).all(-1)]
    return [s * (WHITE / np.median(lum(c))) for s in sheets]


def cie(a, b):
    A, B = lab(a), lab(b)
    return np.linalg.norm(A - B, axis=-1), np.linalg.norm(A[:, 1:] - B[:, 1:], axis=-1)


def say(e):
    return {'n': len(e), 'median': round(float(np.median(e)), 1) if len(e) else None}


def score(sheets, truth, gate, scored):
    """Median CIE76 and ab-only difference per group, over cells that are interior, not anchors, and coloured in both."""
    cells = {}
    for g, ks in GROUP.items():
        ids = [KINDS.index(k) for k in ks]
        cells[g] = [(s[q], c[q]) for s, t, c, ok in zip(sheets, truth, gate, scored)
                    for q in [ok & np.isin(t['kind'], ids) & np.isfinite(s).all(-1) & np.isfinite(c).all(-1)] if q.any()]
    out = {}
    for g, v in cells.items():
        if not v:
            out[g] = {'n': 0}
            continue
        s, c = np.concatenate([x for x, _ in v]), np.concatenate([y for _, y in v])
        d, ab = cie(s, c)
        sw, swab = (x[0] for x in cie(np.median(s, 0)[None], np.median(c, 0)[None]))
        out[g] = {'n': len(d), 'CIE76': round(float(np.median(d)), 1), 'ab': round(float(np.median(ab)), 1), 'swatch': round(float(sw), 1), 'swatch ab': round(float(swab), 1)}
    return out


def main(name, picture=None):
    import warnings
    warnings.simplefilter('ignore')
    photo, albedo = sheet(name, 'photo'), sheet(name, 'albedo')
    with np.load(split.OUT / f'stacks/otherday-{name}.npz') as f:
        other = [f[f's{j}'].astype(np.float32) for j in range(len(f.files))]
    readers = {'reader 1': LABELS[name]} | ({'reader 2': READER2[name]} if name in READER2 else {})
    report = {'front': name, 'exposure': f'median white-paint anchor cell has linear luminance {WHITE}', 'readers': {}}
    keep = {}
    for who, paths in readers.items():
        truth, notes = shift_pieces(name, paths, photo)
        oks = [interior(o) for o in truth]
        report['readers'][who] = {'alignment': notes}
        if who == 'reader 1':
            keep = {'truth': truth, 'oks': oks}
    truth, oks = keep['truth'], keep['oks']
    ga, na = whiten(photo, truth, oks)
    gc, nc = whiten(albedo, truth, oks)
    sources = {'a photograph': photo, 'b photograph + white balance': [s * ga for s in photo], 'c albedo': albedo, 'd albedo + white balance': [s * gc for s in albedo]}
    anch = [anchors(o, k) for o, k in zip(truth, oks)]
    sources = {k: expose(v, anch) for k, v in sources.items()}
    report['white balance gains (photo, albedo)'] = [np.round(ga / ga[1], 3).tolist(), np.round(gc / gc[1], 3).tolist()]
    report['anchor cells'] = [na, nc]
    # --- hand labels, every reader on its own labels, with the same cells for all sources
    report['hand'] = {}
    for who, paths in readers.items():
        t2 = keep['truth'] if who == 'reader 1' else shift_pieces(name, paths, photo)[0]
        ok2 = [interior(o) & ~a for o, a in zip(t2, anch)]
        if who == 'reader 2':      # reader 2 has two masses of three: score reader 1 on the same cells for a fair spread
            ok2 = [k & (o['mass'] >= 0) for k, o in zip(ok2, t2)]
        report['hand'][who] = {k: score(v, t2, [o['col'] for o in t2], ok2) for k, v in (sources | {'e other day (the judge itself)': expose(other, anch)}).items()}
        if who == 'reader 2':
            both = [k & (r1['mass'] >= 0) & (np.isin(r1['kind'], list(GROUP_OF)) & (r1['kind'] == o['kind'])) for k, o, r1 in zip(ok2, t2, truth)]
            report['hand']['reader 2 on reader 1, same kinds'] = {}
            for g, ks in GROUP.items():
                ids = [KINDS.index(k) for k in ks]
                e = []
                for r1, o, k in zip(truth, t2, both):
                    q = k & np.isin(o['kind'], ids)
                    if q.any():
                        e.append(cie(r1['col'][q], o['col'][q])[0])
                e = np.concatenate(e) if e else np.zeros(0)
                report['hand']['reader 2 on reader 1, same kinds'][g] = {'n': len(e), 'CIE76': round(float(np.median(e)), 1) if len(e) else None}
    # --- the other day
    report['otherday'] = {}
    q = [np.isfinite(o).all(-1) for o in other]
    for k, v in sources.items():
        flat = lambda x: np.concatenate([s[m] for s, m in zip(x, q)])
        a, b = flat(v), flat(other)
        ok = np.isfinite(a).all(-1)
        b = b * (.35 / np.median(b[ok].mean(-1)))
        scale = np.median(b[ok].mean(-1) / np.maximum(a[ok].mean(-1), 1e-4))
        leveled = [np.where(m[..., None], s * scale, np.nan) for s, m in zip(v, q)]
        b2 = [np.where(m[..., None], o * (.35 / np.median(np.concatenate([x[m2] for x, m2 in zip(other, q)]).mean(-1))), np.nan) for o, m in zip(other, q)]
        report['otherday'][k] = score(leveled, truth, b2, [ok_ & ~a_ for ok_, a_ in zip(oks, anch)])
        report['otherday'][k]['all coloured cells'] = {'n': int(ok.sum()), 'CIE76': round(float(np.median(cie(a[ok] * scale, b[ok])[0])), 1), 'ab': round(float(np.median(cie(a[ok] * scale, b[ok])[1])), 1)}
    (split.OUT / f'compare-{name}.json').write_text(json.dumps(report, indent=1))
    if picture:
        make_picture(name, sources, other, truth, oks, anch)
    return report


def swatch(sheets, truth, oks, anch, group):
    ids = [KINDS.index(k) for k in GROUP[group]]
    c, t = [], []
    for s, o, ok, a in zip(sheets, truth, oks, anch):
        q = ok & ~a & np.isin(o['kind'], ids) & np.isfinite(s).all(-1)
        c.append(s[q]), t.append(o['col'][q])
    c, t = np.concatenate(c), np.concatenate(t)
    return (np.median(c, 0), np.median(t, 0)) if len(c) else (np.full(3, np.nan), np.full(3, np.nan))


def make_picture(name, sources, other, truth, oks, anch):
    import unroll
    import picture
    wall, cams = cut.Wall(name), unroll.cameras()
    ids = json.loads((cut.PACK / name / 'index.json').read_text())['views']
    up = 3
    wide = max(w for _, w in fuse.grid(wall.strips)) * up
    panels = {'photograph as taken': None, **sources, 'other day, 2019-12-17 (judge)': other, 'hand labels (paint)': None}
    cols, order = [], list(reversed(range(len(wall.strips))))
    bright = None
    for title, sh in panels.items():
        parts = []
        for j in order:
            s, h = wall.strips[j], fuse.grid(wall.strips)[j]
            if title.startswith('photograph'):
                p = picture.photograph(s, cams, ids)
            elif title.startswith('hand'):
                p = (srgb(truth[j]['col']) * 255).astype(np.uint8)[..., ::-1]
                p[truth[j]['kind'] == 0] = 25
            else:
                v = sh[j]
                if title.startswith('other'):
                    v = expose(sh, anch)[j]
                p = np.where(np.isfinite(v), srgb(v) * 255, 25).astype(np.uint8)[..., ::-1]
            p = cv2.resize(p, (h[1] * up, h[0] * up), interpolation=cv2.INTER_AREA if p.shape[0] > h[0] * up else cv2.INTER_NEAREST)
            left = int(round((4 - s.start[1]) / .1)) * up
            q = np.full((h[0] * up, wide + 5 * up, 3), 25, np.uint8)
            q[:, left:left + p.shape[1]] = p[:, :q.shape[1] - left]
            parts += [q, np.full((2, q.shape[1], 3), 90, np.uint8)]
        body = np.vstack(parts)
        sw = np.full((90, body.shape[1], 3), 25, np.uint8)
        if title[0] in 'abcd':
            for n, g in enumerate(('wall', 'trim')):
                mine, ref = swatch(sh, truth, oks, anch, g)
                for k, c in enumerate((mine, ref)):
                    x = 10 + n * 250 + k * 110
                    sw[24:84, x:x + 100] = (srgb(c) * 255)[::-1] if np.isfinite(c).all() else 90
                cv2.putText(sw, f'{g}: source | label', (10 + n * 250, 18), cv2.FONT_HERSHEY_SIMPLEX, .5, (235, 235, 235), 1, cv2.LINE_AA)
        elif title.startswith('other'):
            sh = expose(sh, anch)
            for n, g in enumerate(('wall', 'trim')):
                mine, ref = swatch(sh, truth, oks, anch, g)
                for k, c in enumerate((mine, ref)):
                    x = 10 + n * 250 + k * 110
                    sw[24:84, x:x + 100] = (srgb(c) * 255)[::-1] if np.isfinite(c).all() else 90
                cv2.putText(sw, f'{g}: other day | label', (10 + n * 250, 18), cv2.FONT_HERSHEY_SIMPLEX, .5, (235, 235, 235), 1, cv2.LINE_AA)
        head = np.full((34, body.shape[1], 3), 25, np.uint8)
        cv2.putText(head, title, (10, 24), cv2.FONT_HERSHEY_SIMPLEX, .7, (235, 235, 235), 1, cv2.LINE_AA)
        cols.append(np.vstack([head, body, sw]))
    cols += [np.zeros_like(cols[0])] * (-len(cols) % 3)
    out = split.OUT / f'{name}-colour.png'
    cv2.imwrite(str(out), np.vstack([np.hstack(cols[k:k + 3]) for k in range(0, len(cols), 3)]))
    print(out)




def show(r):
    print(r['front'], r['exposure'], 'WB gains (R,G,B) photo', r['white balance gains (photo, albedo)'][0], 'albedo', r['white balance gains (photo, albedo)'][1], 'anchors', r['anchor cells'])
    for ref in [*(('hand', w) for w in r['hand']), ('otherday', None)]:
        d = r['hand'][ref[1]] if ref[0] == 'hand' else r['otherday']
        print(f'-- {ref[0]} {ref[1] or ""}: median CIE76 / chroma-only ab, per cell and between median colours (swatch)')
        if ref[1] == 'reader 2 on reader 1, same kinds':
            print('  ', d)
            continue
        for k, v in d.items():
            print(f'  {k:30s}', *(f"{g}: cell {x.get('CIE76')}/{x.get('ab')} swatch {x.get('swatch')}/{x.get('swatch ab')} n{x.get('n')}" for g, x in v.items() if g != 'all coloured cells'), sep='  ')
    for who, v in r['readers'].items():
        print(who, 'alignment', [(n['strip'], n['mass'], n['shift cm (up, along)'], n['correlation']) for n in v['alignment']])


if __name__ == '__main__':
    r = main(*sys.argv[1:])
    show(r)
