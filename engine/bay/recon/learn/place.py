"""A net that places things: on what a frozen Reader (train.py) sees at each cell it says where a window, a door or a sign is, and
reads each of them whole (#1867). The things are those of things.py; what no thing holds stays with the Reader's cells.

1. `Placer.find`: at every cell, is the middle of a thing of each kind here, and how far is it to its four sides.
2. `Placer.tell`: what the cells say is averaged down each column of a box and along each row. From the columns a small net says where
   the left and right side really are and which columns are bars, from the rows the same for top, foot, level bars and the split.
   So a bar is whole or absent, and a bar of one cell is as easy to say on a shopfront as on a sash.
3. `choose`: the surest first, unless one of its own sort has the place. How much the cells agree may be added to how sure a thing is;
   it is never a condition: the cells' own chances turn down 162 of the 194 dividers they missed.

    place.py cache STORE WEIGHTS.pt,... FOLDER ...       # on a GPU: what each fold's Reader sees of every sheet, once
    place.py offer STORE                                 # the things each fold's cells show, once: they are proposed too
    place.py train STORE THINGS.npz OUT FOLD ... [--steps N] [--more]      # heads for each fold, and its answers on true, moved and own boxes

No Reader and no head has trained on a wall, or on the neighbour of a wall, it is scored on: the folds are those of the weights."""
import argparse
import json
import pathlib
import sys
import time
from concurrent.futures import ProcessPoolExecutor

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import things as T  # noqa: E402
import train as R  # noqa: E402
from sheets import KINDS  # noqa: E402

W, K, NONE = T.W, T.K, T.NONE
PAD = 4                 # cells a side may be moved by when a box is read
LEAST = 4               # cells: smaller things are neither taught nor held against it
MOST = 200              # proposals kept of a wall
SOME = 48               # boxes of a wall taught at a time, of each sort: true ones, its own
SORT = {'group': 0, 'opening': 1, 'shutter': 1, 'door': 1, 'window': 1, 'awning': 2, 'grille': 3, 'sign': 4}      # two of one sort cannot share a place
SUM = .5                # of the chances of three neighbouring lines, from which one bar is drawn (made-up walls)
SURE = -2.              # how sure a thing must be to go on a wall: where its false parts equal those of the cells after shapes.py
# how much the cells' word adds to that, from made-up walls
AGREE = .5
DOOR = .25              # of the smaller box: a door laid further than this over another of its sort, past a shared jamb, is the same place
MAKES = 'plain', 'lights', 'post'       # its own fill; what is seen between bars of its own; bars of trim


# no torch below, so it can be tested anywhere --------------------------------------------------------------------------
def boxes(t):
    return np.stack([t[k] for k in ('y0', 'x0', 'y1', 'x1')], -1).astype(np.float32).reshape(-1, 4)


def overlap(a, b):
    """Of every box of a with every one of b: shared area over the whole, and over the smaller of the two."""
    a, b = np.asarray(a, np.float32).reshape(-1, 1, 4), np.asarray(b, np.float32).reshape(1, -1, 4)
    side = np.clip(np.minimum(a[..., 2:], b[..., 2:]) - np.maximum(a[..., :2], b[..., :2]), 0, None)
    area = lambda q: (q[..., 2] - q[..., 0]) * (q[..., 3] - q[..., 1])
    both = side.prod(-1)
    return both / np.maximum(area(a) + area(b) - both, 1e-6), both / np.maximum(np.minimum(area(a), area(b)), 1e-6)


def make(t):
    """Which of MAKES a thing is."""
    if t['what'] == W['window']:
        return 2 if t['bar'] == K['trim'] else 1
    return int(t['what'] in (W['door'], W['grille']) and t['fill'] != K[T.FILL[T.WHATS[t['what']]]])


def lines(t, shape):
    """Which columns of the wall are upright bar or rim of a thing in its upper and in its lower part, which rows are level ones, and
    the row of its split (NONE: it has none). Places count from the wall's corner."""
    up, low, level = np.zeros(shape[1] + 1, bool), np.zeros(shape[1] + 1, bool), np.zeros(shape[0] + 1, bool)
    y0, x0, y1, x1 = (int(t[k]) for k in ('y0', 'x0', 'y1', 'x1'))
    l, top, r, b = (int(v) for v in t['rim'])
    s = int(t['split'])
    at = lambda q, o, n: np.clip(q[q != NONE] + o, 0, n)
    for on, k in ((up, 'ux'), (low, 'lx' if s != NONE else 'ux')):
        on[x0:x0 + l] = on[max(x1 - r, 0):x1] = True
        on[at(t[k], x0, shape[1])] = True
    level[y0:y0 + top] = level[max(y1 - b, 0):y1] = True
    level[at(t['uy'], y0, shape[0])] = True
    if s != NONE:
        level[at(t['ly'], y0, shape[0])] = True
    return up[:-1], low[:-1], level[:-1], y0 + s if s != NONE else NONE


def thing(what, box, how, up=None, low=None, level=None, split=NONE):
    """The row of a thing read off a wall: `up`, `low` and `level` are the bars inside its box, `split` counts from its top."""
    fill = K[T.FILL[what]] if what != 'group' else 0
    bar = {'door': K['door'], 'grille': K['metalwork']}.get(what, T.RIM)
    if how == 1 and what in ('door', 'grille'):
        fill = K['glass'] if what == 'door' else 0
    t = T.blank(what, tuple(int(v) for v in box), fill, K['trim'] if how == 2 and what == 'window' else bar)
    if not how or up is None or what not in ('window', 'door', 'grille'):
        return t
    h, w = len(level), len(up)
    if split != NONE and not 0 < split < h - 1:
        split = NONE
    low = up if split == NONE else low
    level = level.copy()
    if split != NONE:
        level[split] = False
    l, r = (min(T.edge(a), T.edge(c)) for a, c in ((up, low), (up[::-1], low[::-1])))
    top, b = T.edge(level), T.edge(level[::-1])
    t['rim'], t['split'] = (l, top, r, b), split
    end = split if split != NONE else h
    for k, q, lo, hi in (('ux', up, l, w - r), ('lx', low, l, w - r), ('uy', level, top, min(end, h - b)), ('ly', level, end + 1, h - b)):
        if split == NONE and k[0] == 'l':
            continue
        at = np.flatnonzero(q)
        at = at[(at >= lo) & (at < hi)][:T.BARS]
        t[k][:len(at)] = at
    return t


def thin(p, least=.4, three=SUM):
    """The bars of a line of chances: what is likelier than not, but not a second cell only because the first is sure; and where no one
    cell is, the crest of three neighbours that together are likelier than `three`: a bar that is there, in one place or the next."""
    q = np.pad(p, 1)
    a, b = q[:-2], q[2:]
    on = (p > least) & ((p >= a) & (p >= b) | (p > .8))
    by = np.pad(on, 1)
    near = by[:-2] | by[2:]
    spare = np.pad(np.where(on | near, 0, p), 1)        # what a drawn bar and the cells beside it hold is that bar's
    return on | (p >= a) & (p > b) & (spare[:-2] + p + spare[2:] > three) & ~near


def decoded(raw, least=.4, three=SUM):
    """The things in what `read` says: boxes, kinds and the chances of every column and row of each."""
    rows = []
    for i, (b, k) in enumerate(zip(raw['box'].astype(int), raw['what'])):
        x, y = slice(PAD, PAD + b[3] - b[1]), slice(PAD, PAD + b[2] - b[0])
        name, how = T.WHATS[k], int(raw['make'][i].argmax())
        cut = int(raw['cut'][i]) - b[0] if raw['cut'][i] != NONE else NONE
        rows.append(thing(name, b, how if name != 'window' else max(how, 1), *(thin(raw[n][i, q].astype(np.float32), least, three) for n, q in (('up', x), ('low', x), ('level', y))), cut))
    return np.array(rows, T.ROW) if rows else np.zeros(0, T.ROW)


class Usual:
    """What is known of a box without looking: the bars most things of its kind and about its size have, evenly spaced."""

    def __init__(self, known, near=15):
        self.t, self.near = known[(known['what'] != W['group']) & (known['slant'] == 0)], near
        b = boxes(self.t)
        self.size = np.log(np.maximum(b[:, 2:] - b[:, :2], 1))

    def __call__(self, what, box):
        size = np.log(np.maximum([box[2] - box[0], box[3] - box[1]], 1))
        mine = np.flatnonzero(self.t['what'] == W[what])
        mine = mine[np.argsort(np.abs(self.size[mine] - size).sum(1), kind='stable')[:self.near]]
        if not len(mine):
            return thing(what, box, int(what == 'window'))
        how = [(make(t), *(int((t[k] != NONE).sum()) for k in ('ux', 'lx', 'uy', 'ly')), int(t['split'] != NONE), *(int(v) for v in t['rim'])) for t in self.t[mine]]
        m, ux, lx, uy, ly, cut, l, top, r, b = max(how, key=how.count)
        h, w = int(box[2] - box[0]), int(box[3] - box[1])
        split = int(np.median([t['split'] / max(t['y1'] - t['y0'], 1) for t, q in zip(self.t[mine], how) if q[5]]) * h) if cut else NONE
        spread = lambda n, lo, hi: np.round(np.linspace(lo, hi, n + 2)[1:-1] - .5).astype(int)
        lines = [np.zeros(w, bool), np.zeros(w, bool), np.zeros(h, bool)]
        for on, n in ((lines[0], ux), (lines[1], lx)):
            on[:l] = on[w - r:] = True
            at = spread(n, l, w - r)
            on[at[(at >= 0) & (at < w)]] = True
        lines[2][:top] = lines[2][h - b:] = True
        for at in (spread(uy, top, split if cut else h - b), spread(ly, split + 1, h - b) if cut else []):
            at = np.asarray(at, int)
            lines[2][at[(at >= 0) & (at < h)]] = True
        return thing(what, box, m, *lines, split)


def choose(things, sure, least=SURE, share=.5, inside=.5):
    """Which things go on a wall: the surest first, none on the place of another of its sort, and no door half over one."""
    sort, kept = np.array([SORT[k] for k in T.WHATS])[things['what']], []
    box = boxes(things)
    iou, within = overlap(box, box)

    def taken(i, j):
        if sort[i] != sort[j]:
            return False
        if iou[i, j] > share or within[i, j] > inside:
            return True
        deep = (np.minimum(box[i, 2:], box[j, 2:]) - np.maximum(box[i, :2], box[j, :2])).min()      # one cell is a shared jamb
        return W['door'] in (things['what'][i], things['what'][j]) and sort[i] == SORT['door'] and deep > 1 and within[i, j] > DOOR

    for i in np.argsort(-sure, kind='stable'):
        if sure[i] < least:
            break
        if not any(taken(i, j) for j in kept):
            kept.append(i)
    return np.array(sorted(kept, key=lambda i: things['what'][i]), int)


def agreement(things, chance):
    """How much likelier, a cell, the cells' own chances make what a thing paints than plain wall: a mean of logs."""
    log = np.log(np.maximum(chance.astype(np.float32), 1e-3))
    bare, got = {'kind': np.zeros(chance.shape[:2], np.uint8), 'out': np.zeros(chance.shape[:2], np.int8)}, np.zeros(len(things))
    for i in range(len(things)):
        q = T.paint(things[i:i + 1], bare)
        at = np.nonzero(q['of'] == 0)
        if len(at[0]):
            got[i] = (log[(*at, q['kind'][at])] - log[(*at, np.full(len(at[0]), K['wall']))]).mean()
    return got


def stood(things, cells):
    """The things with the depths the cells give them: the middle of what lies under their fill and under their bars."""
    things, bare = things.copy(), {'kind': np.zeros(cells['kind'].shape, np.uint8), 'out': np.zeros(cells['kind'].shape, np.int8)}
    for i in range(len(things)):
        t = things[i]
        if t['what'] == W['group']:
            continue
        q = T.paint(things[i:i + 1], bare)
        for k, name in (('fill', 'out'), ('bar', 'rout')):
            at = (q['of'] == 0) & (q['kind'] == t[k]) & (t[k] > 0)
            if at.any():
                right = at & (cells['kind'] == t[k])
                T.stand(t, 'guessed', **{name: np.median(cells['out'][right if right.any() else at])})
    return things


def offered(cells):
    """The things the cells show, read with the bars they are sure of but cannot place."""
    k = R.bars(cells)
    t = T.read(k['kind'], k['out'])[0]
    b = boxes(t)
    return t[(b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1]) >= LEAST]


def under(cells):
    """The layer: what the cells say where nothing a thing should hold may be said."""
    p = cells['chance'].copy()
    p[..., [0, *T.NAMED]] = -1
    return {'kind': p.argmax(-1).astype(np.uint8), 'out': cells['out'], 'colour': cells['colour']}


def drawn_on(things, layer, cells):
    """An answer: the layer with the things on it. A thing's colour is the middle one of the cells under its fill, and under its bars."""
    q = T.paint(things, layer)
    colour = layer['colour'].copy()
    for i in np.unique(q['of'][q['of'] >= 0]):
        for k in np.unique(q['kind'][q['of'] == i]):
            at = (q['of'] == i) & (q['kind'] == k)
            right = at & (cells['kind'] == k)
            colour[at] = np.median(cells['colour'][right if right.any() else at].astype(np.float32), axis=0)
    return {'kind': q['kind'], 'out': q['out'], 'colour': colour, 'of': q['of']}


def matched(mine, sure, truth, share=.5):
    """One to one, the surest first: for each thing of the truth the one of mine that is it, of the same kind and with `share` of the
    area in common, or NONE. A window that covers a door is not the door."""
    home = np.full(len(truth), NONE)
    if len(mine) and len(truth):
        iou = overlap(boxes(mine), boxes(truth))[0] * (mine['what'][:, None] == truth['what'][None])
        for i in np.argsort(-sure, kind='stable'):
            q = np.where(home == NONE, iou[i], 0)
            if q.max() >= share:
                home[q.argmax()] = i
    return home


try:
    import torch
    import torch.nn.functional as F
    from torch import nn

    import probe as P
except ImportError:         # the machine that only tests and draws
    torch = None


if torch:
    GPU, D = 'cuda', 128

    # what the Readers see -----------------------------------------------------------------------------------------------
    @torch.no_grad()
    def seen_by(net, tops, tos, rgb, seen):
        """The backbone's patches of a whole wall as each fold's own last blocks make them; the first eight are the same for all."""
        rgb, on = torch.from_numpy(rgb.copy()).to(GPU).permute(0, 3, 1, 2).float() / 255, torch.from_numpy(seen.copy()).to(GPU)[:, None].float()
        v, _, h, w = on.shape
        img = F.interpolate(on, rgb.shape[-2:])
        img = (rgb * img + net.mean * (1 - img) - net.mean) / net.std
        total, count = [torch.zeros(v, h, w, P.DIM, device=GPU) for _ in tops], torch.zeros(h, w, 1, device=GPU)
        layers = net.net.layers if hasattr(net.net, 'layers') else net.net.encoder.layer
        first = lambda q: q[0] if isinstance(q, tuple) else q
        for y in P.starts(h):
            for x in P.starts(w):
                part = F.interpolate(img[:, :, y * P.PX:(y + P.TILE) * P.PX, x * P.PX:(x + P.TILE) * P.PX], scale_factor=14 / P.PX, mode='bilinear', align_corners=False).half()
                a, b = part.shape[-2] // 14, part.shape[-1] // 14
                for i in range(0, v, 8):
                    low = net.net.embeddings(part[i:i + 8])
                    for layer in layers[:8]:
                        low = first(layer(low))
                    for n, top in enumerate(tops):
                        high = low
                        for layer in top:
                            high = first(layer(high))
                        got = torch.cat([F.layer_norm(q[:, net.skip:].float(), (P.WIDE,)) for q in (low, high)], -1)
                        total[n][i:i + 8, y:y + a, x:x + b] += ((got - tos[n]['mean']) @ tos[n]['to']).view(-1, a, b, P.DIM)
                count[y:y + a, x:x + b] += 1
        return [t / count for t in total]

    @torch.no_grad()
    def cache(store, weights, folders, few=3, most=6):
        """STORE/FOLD/NAME.pt: `y`, the Reader's 128 numbers a cell, from all views and from `few` random sets of 3 to 6 of them; `z`,
        what it makes of them just before it answers; and that answer, with the chance of every kind. Of a made-up wall only the `most`
        squarest views are looked at: the backbone is what takes the time."""
        import copy
        net, folds = P.Backbone(), []
        for p in weights:
            kept = torch.load(p, map_location=GPU)
            reader = R.Reader(kept['ideas']).to(GPU).eval()
            reader.load_state_dict(kept['mean'])
            layers = net.net.layers if hasattr(net.net, 'layers') else net.net.encoder.layer
            top = copy.deepcopy(layers[8:])
            top.load_state_dict(kept['eye']['top'])
            folds.append((pathlib.Path(p).stem.rsplit('-', 1)[-1], reader, top.half().eval(), {k: q.to(GPU).float() for k, q in kept['eye']['to'].items()}))
            (store / folds[-1][0]).mkdir(parents=True, exist_ok=True)
        t, files = time.time(), [p for f in folders for p in sorted(pathlib.Path(f).glob('*.npz'))]
        for n, p in enumerate(files):
            if (store / folds[-1][0] / f'{p.stem}.pt').exists():
                continue
            s = R.small(R.load(p))
            if R.seed(p.stem) is not None:
                s |= {k: s[k][i] for i in [R.squarest(s, most)] for k in ('rgb', 'seen', 'ray')}
            r, v = np.random.default_rng([*p.stem.encode()]), len(s['seen'])
            see = np.flatnonzero(s['seen'].any((1, 2)))
            sets = [np.arange(v)] + [np.sort(r.permutation(see)[:int(r.integers(3, 7))]) for _ in range(few)]
            every = seen_by(net, [f[2] for f in folds], [f[3] for f in folds], s['rgb'], s['seen'])
            b = {k: torch.from_numpy(np.array(s[k])).to(GPU) for k in ('rgb', 'seen', 'ray', 'relief')}
            for (name, reader, *_), f in zip(folds, every):
                ys, zs, hold = [], [], []
                hook = reader.last.register_forward_hook(lambda m, i, o: hold.append(o))
                for ids in sets:
                    i = torch.from_numpy(ids).to(GPU)
                    with torch.autocast(GPU, P.HALF):
                        y, _ = reader.look(f[i][None], b['rgb'][i][None], b['seen'][i][None], b['ray'][i][None], b['relief'][None])
                        k, o, c, *_ = reader.say(y)
                    ys.append(y[0].half().cpu())
                    zs.append(hold.pop()[0].half().cpu())
                    if len(ys) == 1:
                        k[:, 0] = -1e4
                        cells = {'kind': k[0].argmax(0).byte().cpu(), 'out': o[0].round().clamp(-100, 100).char().cpu(), 'colour': (c[0].permute(1, 2, 0) ** 2.2).half().cpu(), 'chance': k[0].softmax(0).permute(1, 2, 0).half().cpu()}
                hook.remove()
                torch.save({'y': torch.stack(ys), 'z': torch.stack(zs), 'sure': torch.from_numpy(np.array(s['sure'] > 0)) if 'sure' in s else None, 'cells': cells}, store / name / f'{p.stem}.pt')
            if n % 20 == 0 or n + 1 == len(files):
                print(f'{time.time() - t:.0f} s, {n + 1} of {len(files)} {p.stem}', flush=True)

    def offer(path):
        np.save(path.with_suffix('.npy'), offered({k: q.numpy() for k, q in torch.load(path, map_location='cpu')['cells'].items()}))

    # the net ------------------------------------------------------------------------------------------------------------
    class Line(nn.Module):
        """Reads a line of cells, each the mean of a column or a row of a box."""

        def __init__(self, parts, out, d=D):
            super().__init__()
            self.into, self.kind = nn.Conv1d(parts * d, d, 1), nn.Embedding(len(T.WHATS), d)
            self.mix = nn.ModuleList(nn.Sequential(nn.GroupNorm(1, d), nn.Conv1d(d, d, 5, padding=2), nn.GELU(), nn.Dropout(.1), nn.Conv1d(d, d, 3, padding=1)) for _ in range(3))
            self.out = nn.Conv1d(d, out, 1)

        def forward(self, x, what):
            x = self.into(x) + self.kind(what)[..., None]
            for m in self.mix:
                x = x + m(x)
            return self.out(x)

    class Placer(nn.Module):
        def __init__(self, more=False, d=D):
            super().__init__()
            self.more, B = more, P.Block
            self.into = nn.Conv2d(2 * D if more else D, d, 1)
            self.one, self.two, self.three, self.four = B(d), nn.Sequential(B(d), B(d)), nn.Sequential(B(d), B(d)), nn.Sequential(B(d), B(d), B(d))
            self.down = nn.ModuleList(nn.Conv2d(d, d, 2, 2) for _ in range(3))
            self.last = nn.Sequential(B(d), nn.GroupNorm(1, d))
            self.middle, self.sides = nn.Conv2d(d, len(T.WHATS), 1), nn.Conv2d(d, 4 * len(T.WHATS), 1)
            nn.init.constant_(self.middle.bias, -4.)
            self.look = nn.Sequential(nn.Conv2d(2 * d, d, 1), nn.GELU(), nn.Conv2d(d, d, 3, padding=1))
            self.cols, self.colbars, self.rows = Line(3, 2), Line(2, 1), Line(3, 4)       # sides; bars of one part; top, foot, level bars, split
            self.small = nn.Conv2d(d, 48, 1)
            self.say = nn.Sequential(nn.Linear(48 * 49 + 2, 256), nn.GELU(), nn.Dropout(.2), nn.Linear(256, 1 + len(T.WHATS) + len(MAKES)))

        def find(self, x):
            """x: 1, numbers, up, along. Chances (as logits) of a middle, a kind each, the sides for each kind, and what `tell` reads."""
            h, w = x.shape[-2:]
            x = self.into(x)
            a = self.one(F.pad(x, (0, -w % 8, 0, -h % 8)))
            b = self.two(self.down[0](a))
            c = self.three(self.down[1](b))
            e = self.four(self.down[2](c))
            up = lambda q: F.interpolate(q, scale_factor=2., mode='bilinear')
            y = self.last(a + up(b + up(c + up(e))))[..., :h, :w]
            return self.middle(y)[0].float(), F.softplus(self.sides(y)[0].float()).view(len(T.WHATS), 4, h, w) * 6, self.look(torch.cat([y, x], 1))[0].float()

        @staticmethod
        def mean(sums, lo, hi):
            """Means over rows lo..hi of every column, from running sums (numbers, rows + 1, columns): boxes, numbers, columns."""
            return ((sums[:, hi] - sums[:, lo]) / (hi - lo).clamp(min=1)[None, :, None]).permute(1, 0, 2)

        @staticmethod
        def cut(line, start, long):
            """`long` places of each box's line from `start` on, 0 where the wall has ended; and which are on the wall."""
            at = start[:, None] + torch.arange(long, device=line.device)
            on = (at >= 0) & (at < line.shape[-1])
            return line.gather(2, at.clamp(0, line.shape[-1] - 1)[:, None].expand(-1, line.shape[1], -1)) * on[:, None], at, on

        def tell(self, f, box, what, split=None):
            """Reads boxes (whole numbers, on the wall). `split`, a row of the wall or NONE for each, is found from the rows if not given."""
            H, WIDE = f.shape[-2:]
            y0, x0, y1, x1 = (box[:, i].long() for i in range(4))
            down, along = F.pad(f.cumsum(1), (0, 0, 1, 0)), F.pad(f.cumsum(2), (1, 0)).transpose(1, 2)
            my, mx = (y0 + y1 + 1) // 2, (x0 + x1 + 1) // 2
            long = lambda a, b: int((b - a).max()) + 2 * PAD
            rows = torch.cat([self.mean(along, a, b) for a, b in ((x0, x1), (x0, mx), (torch.minimum(mx, x1 - 1), x1))], 1)
            rows, ry, ron = self.cut(rows, y0 - PAD, long(y0, y1))
            r = self.rows(rows, what).float()
            if split is None:
                inner = (ry > y0[:, None]) & (ry < y1[:, None] - 1) & ron
                p = r[:, 3].masked_fill(~inner, -1e4)
                split = torch.where(p.max(1).values > 0, ry.gather(1, p.argmax(1)[:, None])[:, 0], NONE)
            whole = self.mean(down, y0, y1)
            cols, cx, con = self.cut(torch.cat([whole, self.mean(down, y0, my), self.mean(down, torch.minimum(my, y1 - 1), y1)], 1), x0 - PAD, long(x0, x1))
            c = self.cols(cols, what).float()
            has = split != NONE
            part = [self.cut(torch.cat([self.mean(down, torch.where(has, a, y0), torch.where(has, b, y1)), whole], 1), x0 - PAD, long(x0, x1))[0] for a, b in ((y0, split), (split + 1, y1))]
            u, l = (self.colbars(q, what)[:, 0].float() for q in part)
            # what it is, from 7 by 7 places in it
            go = lambda a, b, n: (a[:, None] + (b - a)[:, None] * (torch.arange(7, device=f.device) + .5) / 7) / n * 2 - 1
            gy, gx = go(y0, y1, H), go(x0, x1, WIDE)
            grid = torch.stack([gx[:, None, :].expand(-1, 7, -1), gy[:, :, None].expand(-1, -1, 7)], -1)
            q = F.grid_sample(self.small(f[None]).float(), grid.reshape(1, -1, 7, 2), align_corners=False)[0]          # all boxes from one wall
            q = q.unflatten(1, (-1, 7)).permute(1, 0, 2, 3).flatten(1)
            s = self.say(torch.cat([q, torch.log((y1 - y0).float())[:, None], torch.log((x1 - x0).float())[:, None]], 1)).float()
            return {'top': r[:, 0], 'foot': r[:, 1], 'level': r[:, 2], 'split': r[:, 3], 'y': ry, 'on y': ron, 'left': c[:, 0], 'right': c[:, 1], 'up': u, 'low': l, 'x': cx, 'on x': con,
                    'what': s[:, :1 + len(T.WHATS)], 'make': s[:, 1 + len(T.WHATS):], 'cut': split}

    def near(p, at, on, side):
        """Chances of where a side is, only as far from `side` as PAD."""
        return p.masked_fill(~on | ((at - side[:, None]).abs() > PAD), -1e4)

    def sides(got, box):
        """The boxes with their sides where the rows and the columns say they are."""
        pick = lambda k, axis, side: got[axis].gather(1, near(got[k], got[axis], got['on ' + axis], side).argmax(1)[:, None])[:, 0]
        y0, x0, y1, x1 = pick('top', 'y', box[:, 0]), pick('left', 'x', box[:, 1]), pick('foot', 'y', box[:, 2] - 1) + 1, pick('right', 'x', box[:, 3] - 1) + 1
        return torch.stack([torch.minimum(y0, y1 - 1), torch.minimum(x0, x1 - 1), torch.maximum(y1, y0 + 1), torch.maximum(x1, x0 + 1)], 1)

    def proposals(middle, side, most=MOST, least=.02):
        p = middle.sigmoid()
        top = (p == F.max_pool2d(p[None], 3, 1, 1)[0]) & (p > least)
        k, y, x = top.nonzero(as_tuple=True)
        s, order = p[k, y, x].sort(descending=True, stable=True)
        k, y, x = (q[order[:4 * most]] for q in (k, y, x))
        l = side[k, :, y, x]
        (h, w), y_, x_ = p.shape[-2:], y + .5, x + .5
        b = torch.stack([y_ - l[:, 0], x_ - l[:, 1], y_ + l[:, 2], x_ + l[:, 3]], 1).round()
        b = torch.stack([b[:, 0].clamp(0, h - 1), b[:, 1].clamp(0, w - 1), b[:, 2].clamp(1, h), b[:, 3].clamp(1, w)], 1)
        b[:, 2:] = torch.maximum(b[:, 2:], b[:, :2] + 1)
        flat, kind = b.detach().cpu().numpy(), k.cpu().numpy()
        near, gone, keep = overlap(flat, flat)[0] * (kind[:, None] == kind[None]) > .6, np.zeros(len(flat), bool), []
        for i in range(len(flat)):
            if not gone[i] and len(keep) < most:
                keep.append(i)
                gone |= near[i]
        return b[keep], k[keep], s[:len(order[:4 * most])][keep]

    # teaching -----------------------------------------------------------------------------------------------------------
    class Wall:
        def __init__(self, path, things, more):
            s = torch.load(path, mmap=True)         # stays on disk: three folds fit on one machine
            self.seen, self.turn = [s['y'], s['z']] if more else [s['y']], False
            self.name, self.cells, shape, kept = path.stem, s['cells'], s['y'].shape[-2:], path.with_suffix('.npy')
            self.offered = np.load(kept) if kept.exists() else None
            self.sure = s['sure'].to(GPU) if s['sure'] is not None else None
            self.all = things
            if things is None:
                return
            b = boxes(things)
            t = things[(b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1]) >= LEAST]
            up = lambda q, kind=torch.long: torch.from_numpy(np.array(q)).to(GPU, kind)
            self.t, self.box, self.what, self.make = t, up(np.clip(boxes(t), 0, [shape[0] - 1, shape[1] - 1, shape[0], shape[1]]), torch.float), up(t['what']), up([make(q) for q in t])
            q = [lines(i, shape) for i in t]
            self.up, self.low, self.level = (up(np.array([i[n] for i in q]).reshape(len(t), -1), torch.float) for n in range(3))
            self.split = up([i[3] for i in q])
            self.barred = up([t_['slant'] == 0 and make(t_) > 0 for t_ in t], torch.bool)
            tiny = things[(b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1]) < LEAST]
            # heat: 1 at the middle of a thing, less round it; `ask` 0 where nobody knows
            h, w = shape
            yy, xx = torch.meshgrid(torch.arange(h, device=GPU) + .5, torch.arange(w, device=GPU) + .5, indexing='ij')
            self.heat, self.ask = torch.zeros(len(T.WHATS), h, w, device=GPU), self.sure.float().expand(len(T.WHATS), -1, -1).clone()
            self.own = torch.full((len(T.WHATS), h, w), NONE, device=GPU)
            near = torch.zeros(len(T.WHATS), h, w, device=GPU)
            for n, (b, k) in enumerate(zip(self.box, self.what)):
                cy, cx, sy, sx = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2, (b[2] - b[0]) / 12 + .4, (b[3] - b[1]) / 12 + .4
                g = torch.exp(-((yy - cy) / sy) ** 2 / 2 - ((xx - cx) / sx) ** 2 / 2)
                mine = (g > near[k]) & (g > .6) & (yy > b[0]) & (yy < b[2]) & (xx > b[1]) & (xx < b[3])
                self.own[k][mine] = n
                near[k] = torch.maximum(near[k], g)
                y, x = int(min(cy, h - 1)), int(min(cx, w - 1))
                self.heat[k] = torch.maximum(self.heat[k], g * .98)
                self.heat[k, y, x] = 1.
                self.own[k, y, x], self.ask[k, y, x] = n, 1.
            for t_ in tiny:
                self.ask[t_['what'], t_['y0']:t_['y1'], t_['x0']:t_['x1']] = 0

        def look(self, i=0):
            x = torch.cat([q[i] for q in self.seen]).to(GPU).float()[None]
            return x.flip(-1) if self.turn else x

        def turned(self):
            """Its mirror image: the same numbers a cell in the other order."""
            q, w = object.__new__(Wall), self.sure.shape[-1]
            q.__dict__ |= self.__dict__ | {'turn': not self.turn}
            for k in ('sure', 'up', 'low', 'heat', 'ask', 'own'):
                setattr(q, k, getattr(self, k).flip(-1))
            q.box = torch.stack([self.box[:, 0], w - self.box[:, 3], self.box[:, 2], w - self.box[:, 1]], 1)
            return q

    def giou(a, b):
        area = lambda q: (q[:, 2] - q[:, 0]).clamp(min=0) * (q[:, 3] - q[:, 1]).clamp(min=0)
        both = (torch.minimum(a[:, 2:], b[:, 2:]) - torch.maximum(a[:, :2], b[:, :2])).clamp(min=0).prod(1)
        hull = (torch.maximum(a[:, 2:], b[:, 2:]) - torch.minimum(a[:, :2], b[:, :2])).prod(1)
        total = area(a) + area(b) - both
        return both / total.clamp(min=1e-6) - (hull - total) / hull.clamp(min=1e-6)

    def shaken(box, g, shape, far=3):
        """Boxes whose sides were moved a little, a third of them not at all."""
        move = torch.randint(-far, far + 1, box.shape, generator=g, device=GPU).float() * (torch.rand(len(box), 1, generator=g, device=GPU) > .33)
        return held(box + move.clamp(min=-PAD, max=PAD), shape)

    def held(b, shape):
        h, w = shape
        a = torch.stack([b[:, 0].clamp(0, h - 1), b[:, 1].clamp(0, w - 1)], 1)
        return torch.cat([a, torch.maximum(torch.stack([b[:, 2].clamp(max=h), b[:, 3].clamp(max=w)], 1), a + 1)], 1)

    def lesson(net, s, g, own):
        """The loss on one wall. `own`: also teach on the boxes it finds by itself."""
        x = s.look(int(torch.randint(len(s.seen[0]), (1,))))
        x = F.dropout2d(x, .1) + .1 * x.std() * torch.randn(x.shape, generator=g, device=GPU)
        with torch.autocast(GPU, P.HALF):
            middle, side, f = net.find(x)
        shape, n = f.shape[-2:], max(len(s.box), 1)
        p = middle.sigmoid().clamp(1e-4, 1 - 1e-4)
        hit = s.heat == 1
        e = -(torch.where(hit, (1 - p) ** 2 * p.log(), (1 - s.heat) ** 4 * p ** 2 * (1 - p).log()) * s.ask).sum() / n
        k, y, x_ = (s.own != NONE).nonzero(as_tuple=True)
        if not len(k):
            return e
        of, l = s.own[k, y, x_], side[k, :, y, x_]
        many = torch.bincount(of, minlength=n).float()[of]
        mine = torch.stack([y + .5 - l[:, 0], x_ + .5 - l[:, 1], y + .5 + l[:, 2], x_ + .5 + l[:, 3]], 1)
        e = e + ((1 - giou(mine, s.box[of]) + .1 * (mine - s.box[of]).abs().clamp(max=10).mean(1)) / many).sum() / n
        some = torch.randperm(len(s.box), generator=g, device=GPU)[:SOME]
        far = s.box[some] + (torch.rand(len(some), 4, generator=g, device=GPU) - .5) * 1.6 * (s.box[some, 2:] - s.box[some, :2]).repeat(1, 2)        # and some that are not a thing
        box, what = [shaken(s.box[some], g, shape), held(far.round(), shape)[:SOME // 2]], [s.what[some], s.what[some][:SOME // 2]]
        if own:
            b, w_, _ = proposals(middle.detach(), side.detach(), 60, .05)
            i = torch.randperm(len(b), generator=g, device=GPU)[:SOME]
            box.append(b[i])
            what.append(w_[i])
        box, what = torch.cat(box), torch.cat(what)
        iou = torch.from_numpy(overlap(box.cpu().numpy(), s.box.cpu().numpy())[0]).to(GPU)
        same = iou * (what[:, None] == s.what[None])
        best, to = same.max(1)
        to[:len(some)] = some
        good = best >= .5
        good[:len(some)] = True
        y0, x0, y1, x1 = box.long().unbind(1)
        down, along = F.pad(s.sure.float().cumsum(0), (0, 0, 1, 0)), F.pad(s.sure.float().cumsum(1), (1, 0)).T
        seen_x, seen_y = (down[y1] - down[y0]) / (y1 - y0)[:, None], (along[x1] - along[x0]) / (x1 - x0)[:, None]      # how much is known of each column, each row
        total = F.pad(seen_x.cumsum(1), (1, 0))
        known = (total.gather(1, x1[:, None]) - total.gather(1, x0[:, None]))[:, 0] / (x1 - x0) > .4
        split = torch.where(good, s.split[to], NONE)
        split = torch.where((split > box[:, 0]) & (split < box[:, 2] - 1), split, NONE)
        with torch.autocast(GPU, P.HALF):
            got = net.tell(f, box, what, split)
        kind = torch.where(good, what + 1, 0)
        other = iou.max(1)
        kind = torch.where(~good & (other.values >= .6), s.what[other.indices] + 1, kind)
        e = e + (F.cross_entropy(got['what'], kind, reduction='none') * known).sum() / known.sum().clamp(min=1)
        use = good & known
        use[:len(some)] = True
        m, true = use.float(), s.box[to]
        each = m.sum().clamp(min=1)
        for name, axis, i, off in (('top', 'y', 0, 0), ('left', 'x', 1, 0), ('foot', 'y', 2, 1), ('right', 'x', 3, 1)):
            at = box[:, i] - off
            score, want = near(got[name], got[axis], got['on ' + axis], at), true[:, i] - off
            place = (want - got[axis][:, 0]).long()
            can = use & ((want - at).abs() <= PAD) & (place >= 0) & (place < score.shape[1])
            if can.any():
                e = e + .3 * F.cross_entropy(score[can], place[can], reduction='sum') / each
        bar = use & s.barred[to]
        if bar.any():
            e = e + F.cross_entropy(got['make'][use], s.make[to][use], reduction='sum') * .5 / each
            count = bar.sum()
            for name, axis, line, seen, lo, hi in (('up', 'x', s.up, seen_x, 1, 3), ('low', 'x', s.low, seen_x, 1, 3), ('level', 'y', s.level, seen_y, 0, 2)):
                at = got[axis].clamp(0, line.shape[1] - 1)
                inner = got['on ' + axis] & (got[axis] >= true[:, lo, None]) & (got[axis] < true[:, hi, None]) & (seen.gather(1, at) > .3) & bar[:, None]
                want = line[to].gather(1, at)
                e = e + .12 * (F.binary_cross_entropy_with_logits(got[name], want, reduction='none') * inner * (1 + want)).sum() / count
            at = got['y']
            inner = got['on y'] & (at > box[:, 0, None]) & (at < box[:, 2, None] - 1) & bar[:, None]
            want = (at == s.split[to][:, None]).float()
            e = e + .12 * (F.binary_cross_entropy_with_logits(got['split'], want, reduction='none') * inner * (1 + 3 * want)).sum() / count
        return e

    def learn(walls, steps, seed=0, more=False, batch=4):
        """`walls`: made-up ones and real ones, by turns. The running average of the weights is what is kept."""
        torch.manual_seed(seed)
        net, mean = Placer(more).to(GPU), Placer(more).to(GPU).eval().requires_grad_(False)
        mean.load_state_dict(net.state_dict())
        opt = torch.optim.AdamW(net.parameters(), 1e-3, weight_decay=.05, fused=True)
        plan = torch.optim.lr_scheduler.OneCycleLR(opt, 1e-3, steps, pct_start=.1)
        g, r, curve, t = torch.Generator(GPU).manual_seed(seed), np.random.default_rng(seed), [], time.time()
        for n in range(steps):
            opt.zero_grad(set_to_none=True)
            total = 0.
            for i in range(batch):
                part = walls[(i + n) % len(walls)]
                s = part[r.integers(len(part))]
                if r.random() < .5:
                    s = s.turned()
                e = lesson(net, s, g, n > steps // 4) / batch
                e.backward()
                total += e.detach()
            nn.utils.clip_grad_norm_(net.parameters(), 1.)
            opt.step()
            plan.step()
            with torch.no_grad():
                torch._foreach_lerp_(list(mean.parameters()), list(net.parameters()), max(.01, 1 / (n + 1)))
            if n % 20 == 0:
                curve.append(float(total))
            if n % 250 == 249:
                print(f'step {n + 1}, {time.time() - t:.0f} s, loss {np.mean(curve[-10:]):.2f}', flush=True)
        return mean

    # answering ----------------------------------------------------------------------------------------------------------
    @torch.no_grad()
    def read(net, f, box, what, move=True):
        """What `decoded` makes things of, with how sure the second look is that each is what it was said to be. `move`: its sides are read too."""
        shape = f.shape[-2:]
        box = held(box, shape)
        with torch.autocast(GPU, P.HALF):
            got = net.tell(f, box, what)
            if move:
                box = held(sides(got, box).float(), shape)
                got = net.tell(f, box, what)
        raw = {'box': box.short(), 'what': what, 'second': got['what'].softmax(1).gather(1, what[:, None] + 1)[:, 0], 'make': got['make'].half(), 'cut': got['cut'].short(), **{k: got[k].sigmoid().half() for k in ('up', 'low', 'level')}}
        return {k: q.cpu().numpy() for k, q in raw.items()}

    @torch.no_grad()
    def answers(net, s):
        """What it says of a wall it has not trained on: its own things, and those in true boxes, moved by one cell, sides read or not."""
        with torch.autocast(GPU, P.HALF):
            middle, side, f = net.find(s.look())
        b, what, first = proposals(middle, side)
        # what the cells show is offered too, as sure as this net is of a thing of that kind about its middle
        t = s.offered if s.offered is not None else offered({k: q.numpy() for k, q in s.cells.items()})
        if len(t):
            q, k = torch.from_numpy(boxes(t)).to(GPU), torch.from_numpy(t['what'].astype(int)).to(GPU)
            near = F.max_pool2d(middle.sigmoid()[None], 5, 1, 2)[0]
            at = ((q[:, :2] + q[:, 2:]) / 2).long()
            b, what, first = torch.cat([b, q]), torch.cat([what, k]), torch.cat([first, near[k, at[:, 0], at[:, 1]]])
        out = {'own/cells': np.arange(len(b)) >= len(b) - len(t)}
        if len(b):
            out |= {f'own/{k}': q for k, q in read(net, f, b, what).items()} | {'own/first': first.cpu().numpy()}
        if s.all is not None and len(s.box):
            go = torch.from_numpy(np.random.default_rng([*s.name.encode()]).choice([-1., 1.], (len(s.box), 2)).astype(np.float32)).to(GPU).repeat(1, 2)
            for name, q, move in (('true', s.box, False), ('moved', s.box + go, True), ('moved, kept', s.box + go, False)):
                out |= {f'{name}/{k}': v for k, v in read(net, f, q, s.what, move).items()}
            out['asked'] = s.t
        return out

    def run(store, things, out, jobs, steps, seed, more, fresh=(), title='place', begun=None):
        """`fresh`: labelled walls no Reader has learned, so what it sees of them is as unsure as of a new one; every other lesson is on those.
        `begun`: no training, the heads an earlier run of that title ended with answer again."""
        known = np.load(things)
        out.mkdir(parents=True, exist_ok=True)
        for fold in jobs:
            t, test = time.time(), FOLDS[fold]
            every = [Wall(p, known[p.stem] if p.stem in known else None, more) for p in sorted((store / fold).glob('*.pt'))]
            kind = lambda s: 'blank' if s.all is None else 'real' if R.seed(s.name) is None else 'same' if R.seed(s.name) in SAME else 'made'
            ask = [s for s in every if kind(s) in ('blank', 'same') or R.front(s.name) in test]
            real = [s for s in every if kind(s) == 'real' and s not in ask]
            parts = [[s for s in every if kind(s) == 'made' and s not in ask], [s for s in real if s.name not in fresh], [s for s in real if s.name in fresh]]
            parts = [q for q in (parts + parts[2:] if fresh else parts) if q]
            for s in real:        # party walls that show a tested neighbour
                use = torch.from_numpy(R.usable(s.name, s.sure.shape[-1], test)).to(GPU)
                s.ask, s.sure = s.ask * use, s.sure & use
            print(fold, 'made-up and real', *map(len, parts), 'asked', len(ask), f'{time.time() - t:.0f} s', flush=True)
            if begun:
                net = Placer(more).to(GPU).eval()
                net.load_state_dict(torch.load(out / f'{begun}-{fold}.pt'))
            else:
                net = learn(parts, steps, seed, more)
            torch.save({k: q.half() for k, q in net.state_dict().items()}, out / f'{title}-{fold}.pt')
            got = {}
            # two walls it trained on say whether it can do it at all
            for s in ask + real[::4]:
                got |= {f'{s.name}{"" if s in ask else "*"}/{k}': a for k, a in answers(net, s).items()}
                got |= {f'{s.name}/cells/{k}': a.numpy() for k, a in s.cells.items()} if s in ask else {}
            np.savez_compressed(out / f'{title}-{fold}.npz', **got)
            print(fold, f'{time.time() - t:.0f} s, {torch.cuda.max_memory_allocated() / 1e9:.1f} GB', flush=True)
            del every, ask, real, parts, net
            torch.cuda.empty_cache()


# the folds of the second training round: the fronts each net has not seen, neighbours together
FOLDS = {'E01': ('E01', 'E02', 'E03', 'W06', 'W08'), 'W01': ('W01', 'W02', 'W03'), 'E11': ('E11', 'E12', 'E13', 'E15', 'E16')}
SAME = range(2000, 2024)        # seeds of made-up fronts no Reader and no head has trained on


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='what', required=True)
    q = sub.add_parser('cache')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('weights')
    q.add_argument('folders', nargs='+')
    q = sub.add_parser('offer')
    q.add_argument('store', type=pathlib.Path)
    q = sub.add_parser('train')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('things')
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('folds', nargs='+', choices=FOLDS)
    q.add_argument('--steps', type=int, default=1500)
    q.add_argument('--seed', type=int, default=0)
    q.add_argument('--title', default='place')
    q.add_argument('--more', action='store_true', help='also read what the Reader makes of its numbers just before it answers')
    q.add_argument('--fresh', type=pathlib.Path, help='folder of the labelled sheets no Reader has learned')
    q.add_argument('--begun', help='no training: the heads of the run of this title answer again')
    a = ap.parse_args()
    if not torch:
        sys.exit('this needs torch: run it on a machine with a GPU')
    if a.what == 'cache':
        cache(a.store, a.weights.split(','), a.folders)
    elif a.what == 'offer':
        todo = [p for p in sorted(a.store.glob('*/*.pt')) if not p.with_suffix('.npy').exists()]
        with ProcessPoolExecutor(8) as e:
            list(e.map(offer, todo))
        print(len(todo), 'walls')
    else:
        run(a.store, a.things, a.out, a.folds, a.steps, a.seed, a.more, {p.stem for p in a.fresh.glob('*.npz')} if a.fresh else (), a.title, a.begun)


if __name__ == '__main__':
    main()
