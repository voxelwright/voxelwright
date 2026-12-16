# Which kind of cabin a car body asks for (#1849): sedan, coupe, hatch, suv or supercar, or None when the body is too
# close to a boundary or is none of the five. Everything is measured on the sealed body and its own glass, in the cabin
# frame (mm, x forward, y up from the body's lowest point): the roof over the ground, the back glass and the deck behind
# it, how far the side glass runs past the front doors, and where the cabin sits between the axles.
#
# A wrong answer costs more than no answer: None keeps the cabin that fits any car, and the report says why.
import numpy as np

KINDS = ('sedan', 'coupe', 'hatch', 'suv', 'supercar')
PANE_MM2 = 15000.0        # the smallest pane the game draws see-through (husk-bindings.mjs MIN_PANE_CM2)


def rear_glass(P, tri, panes):
    """The back glass, off its pane on the car's middle line: (top x, foot x, foot y) in mm, or None.

    A fast back lies almost flat, so its facing cannot tell it from a roof panel: what tells it is that it is glass, on
    the middle line and behind the middle of the car. Specks in the lamps are not panes and never get here."""
    v = P[tri]; mid = v.mean(1)
    n = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0]); area = np.linalg.norm(n, axis=1) / 2
    n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    half = np.abs(P[:, 2]).max()
    back = panes & (mid[:, 0] < 0) & (np.abs(mid[:, 2]) < .42 * half) & (np.abs(n[:, 2]) < .55)
    # A glass roof is flat: the back glass is at least 8 degrees off it.
    back &= np.abs(n[:, 1]) < .99
    if area[back].sum() < PANE_MM2: return None
    # Walk back from its top edge in 40 mm steps and stop at the first gap: a glass panel lower on the tail is another
    # pane. A step counts when its glass spans at least 200 mm of the car's width on average.
    step = 40.0; x = v[back][:, :, 0]; y = v[back][:, :, 1]; w = area[back]
    flat = w * np.hypot(n[back][:, 0], n[back][:, 1])       # seen square to the middle line: width times run
    bins = np.arange(np.floor(x.min() / step), np.ceil(x.max() / step) + 1) * step
    cover = np.zeros(len(bins) - 1)
    for lo, hi, a in zip(x.min(1), x.max(1), flat):
        share = np.clip(np.minimum(bins[1:], hi) - np.maximum(bins[:-1], lo), 0, None)
        cover += a * share / max(share.sum(), 1e-6) if share.sum() else 0
    solid = cover > 200 * step
    if not solid.any(): return None
    runs = np.split(np.flatnonzero(solid), np.flatnonzero(np.diff(np.flatnonzero(solid)) > 2) + 1)
    run = max(runs, key=lambda r: cover[r].sum())
    foot, top = bins[run[0]], bins[run[-1] + 1]
    here = (x.mean(1) >= foot) & (x.mean(1) <= top)
    return float(top), float(foot), float(np.percentile(y[here], 3))


def axles(wheels, sx):
    """Front and rear axle x in the cabin frame (wheels.json's arch centres share the body's frame, mm from mid box)."""
    w = wheels['wheels']
    at = lambda end: float(np.mean([v['arch_centre_mm'][0] for k, v in w.items() if k.startswith(end)])) * sx
    return at('front'), at('rear')


def side_windows(scene, panes, m):
    """The side glass as runs along the car: [[front run, next run back, ...] per side], each (rear x, front x) in mm.

    Cast square to the car through the lower half of the window line, where pillars stand clear of the glass. The front
    run is the front door's window, so the run behind it says whether there is a second door."""
    import open3d as o3d
    x = np.arange(m['side_back_x'] - 80, m['side_front_x'] + 80, 10.0); out = []
    for side in (-1, 1):
        seen = np.zeros(len(x))
        for q in (.25, .4, .55):
            y = m['belt_y'] + q * (m['side_top_y'] - m['belt_y'])
            rays = np.stack([x, x * 0 + y, x * 0 + side * 1800, x * 0, x * 0, x * 0 - side], 1).astype(np.float32)
            hit = scene.cast_rays(o3d.core.Tensor(rays)); ids = hit['primitive_ids'].numpy()
            seen += panes[np.minimum(ids, len(panes) - 1)] & (ids < len(panes))
        on = np.r_[0, (seen >= 2).astype(int), 0]; e = np.flatnonzero(np.diff(on))
        runs = [(float(x[a]), float(x[b - 1])) for a, b in zip(e[::2], e[1::2]) if b - a >= 12]
        # The quarter light ahead of the front door's window is short and starts ahead of it.
        while len(runs) > 1 and runs[-1][1] - runs[-1][0] < 300: runs.pop()
        out.append(runs[::-1])
    return out


def shape(P, tri, panes, m, wheels, sx, scene, ground=0.0):
    """The measures the choice is made from: mm, or shares of the wheelbase."""
    import open3d as o3d
    front, rear = axles(wheels, sx); base = front - rear
    if not 1500 < base < 5000: raise ValueError(f'the axles are {base:.0f} mm apart')
    glass = rear_glass(P, tri, panes)
    xs = np.linspace(m['ws_top_x'] - 150, max(m['side_back_x'], m['ws_top_x'] - 900), 7)
    down = scene.cast_rays(o3d.core.Tensor(np.array([[x, 4000, z, 0, -1, 0] for x in xs for z in (-90, 90)], np.float32)))['t_hit'].numpy()
    # The median keeps a light bar, a scoop or an aerial out of the roof's height.
    roof = 4000 - float(np.median(down[np.isfinite(down)])) if np.isfinite(down).any() else m['roof_y']
    windows = side_windows(scene, panes, m)
    first = [w[0][1] - w[0][0] for w in windows if w]
    second = [w[1][1] - w[1][0] if len(w) > 1 else 0.0 for w in windows if w]
    return dict(wheelbase=round(base, 1), roof=round(roof - ground, 1),
                cowl=round((front - m['ws_foot_x']) / base, 3),
                deck=None if glass is None else round((glass[1] - float(P[:, 0].min())) / base, 3),
                front_window=round(min(first), 1) if first else None,
                rear_window=round(min(second), 1) if second else None,
                back_glass_mm=None if glass is None else [round(v, 1) for v in glass],
                windows_mm=[[[round(a, 1), round(b, 1)] for a, b in side] for side in windows])


# The limits. Each deciding measure keeps its distance from a limit, else the choice is refused.
TALL_MM, LOW_MM = 1600.0, 1340.0       # roof over the ground: a tall wagon over the first, a supercar under the second
SECOND_DOOR_MM = 430.0                 # a rear door's window is longer, a coupe's quarter window shorter
ONE_WINDOW_MM = 1180.0                 # a front window longer than this hides a pillar the mask did not see
SHORT_DECK, CAB_FORWARD = .10, .085    # shares of the wheelbase
ROOF_SLACK, WINDOW_SLACK, DECK_SLACK, COWL_SLACK = 22.0, 55.0, .02, .02


def choose(s):
    """(kind or None, why, the margins of every measure that decided)."""
    used = {}
    def over(name, limit, slack):
        d = s[name] - limit; used[name] = round(d, 3)
        if abs(d) < slack: raise Undecided(f'{name} {s[name]:g} is too near {limit:g}')
        return d > 0
    try:
        if s['deck'] is None: raise Undecided('no back glass on the middle line')
        if s['rear_window'] is None: raise Undecided('no side windows to count the doors by')
        if over('roof', TALL_MM, ROOF_SLACK):
            if s['deck'] > .3: raise Undecided('a tall cab ahead of a long deck is a pickup')
            return 'suv', f"roof {s['roof']:.0f} mm over the ground", used
        if over('rear_window', SECOND_DOOR_MM, WINDOW_SLACK):
            if over('deck', SHORT_DECK, DECK_SLACK):
                return 'sedan', f"a {s['rear_window']:.0f} mm rear door window and a deck behind the back glass", used
            return 'hatch', f"a {s['rear_window']:.0f} mm rear door window and no deck behind the back glass", used
        if s['front_window'] > ONE_WINDOW_MM:
            raise Undecided(f"one {s['front_window']:.0f} mm side window with no pillar: two or four doors")
        if s['roof'] < LOW_MM - ROOF_SLACK and not over('cowl', CAB_FORWARD, COWL_SLACK):
            used['roof'] = round(s['roof'] - LOW_MM, 3)
            return 'supercar', f"two doors, roof {s['roof']:.0f} mm over the ground and the cab over the front axle", used
        if s['roof'] > LOW_MM + ROOF_SLACK and not over('deck', SHORT_DECK, DECK_SLACK):
            return 'hatch', 'two doors and no deck behind the back glass', used
        return 'coupe', 'two doors behind a long bonnet', used
    except Undecided as e:
        return None, str(e), used


class Undecided(Exception):
    pass


def read(P, tri, panes, m, wheels, sx, scene, ground=0.0):
    """{kind, why, margins, measures} for interior.json. `kind` None asks for the cabin that fits any car."""
    try: s = shape(P, tri, panes, m, wheels, sx, scene, ground)
    except (ValueError, KeyError) as e: return dict(kind=None, why=f'not measured: {e}', margins={}, measures=None)
    kind, why, used = choose(s)
    return dict(kind=kind, why=why, margins=used, measures=s)


def selftest():
    """The limits, without a car: each kind from its own numbers, and no answer near a limit or without the measure."""
    car = lambda **k: dict(dict(roof=1450, deck=.17, rear_window=600, front_window=720, cowl=.12), **k)
    cases = [('sedan', car()), ('hatch', car(deck=.04)), ('suv', car(roof=1700, deck=.04)), ('coupe', car(rear_window=260, roof=1380)),
             ('supercar', car(rear_window=240, roof=1210, cowl=.03, deck=.33)), ('hatch', car(rear_window=300, deck=.03)),
             ('coupe', car(rear_window=240, roof=1250, cowl=.2)),
             (None, car(roof=1605)), (None, car(rear_window=440)), (None, car(deck=.105)), (None, car(deck=None)),
             (None, car(rear_window=None)), (None, car(rear_window=0, front_window=1330)), (None, car(roof=1800, deck=.5))]
    bad = [(want, choose(s)[:2]) for want, s in cases if choose(s)[0] != want]
    if bad: raise SystemExit(f'archetype selftest: {bad}')
    print('archetype ok', len(cases), 'cases')


if __name__ == '__main__':
    selftest()
