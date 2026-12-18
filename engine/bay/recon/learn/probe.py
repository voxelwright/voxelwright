"""A small probe, not the model: is it the picture features or the training data that limits reading a wall (#1867)?

Frozen DINOv2 features (one patch a cell) and a light pixel encoder go through one small head that looks across the
views of each cell, then across the wall. Only what it is trained on changes between arms. Runs on a GPU with torch
and transformers; needs sheets.py beside it and sheets packed with JPEG pictures (`jpg0`, `jpg1`, ...).

    probe.py basis STORE FOLDER ...           # the DIM directions that carry most of the features, from sheets no arm is scored on
    probe.py features FOLDER STORE/PART       # backbone features of every sheet in FOLDER, and of its mirror image
    probe.py cmp ZIP ZIP FOLDER               # CMP facades as one-view sheets of kinds only
    probe.py run STORE OUT ARM[:SEED] ...     # trains, answers every real wall it may, scores. `arms` lists them

Nothing is chosen on a real wall: every arm takes the same number of steps, and its last weights are the ones scored."""
import argparse
import io
import json
import math
import os
import pathlib
import re
import sys
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

from sheets import KINDS, PX, agree

# Both Apache-2.0. The small one is here to see whether a weaker eye reads worse: VW_BACKBONE=small, with a store of its own
BACKBONE, REVISION, WIDE = {'base': ('facebook/dinov2-with-registers-base', 'a1d738ccfa7ae170945f210395d99dde8adb1805', 768),
                            'small': ('facebook/dinov2-with-registers-small', '0d9846e56b43a21fa46d7f3f5070f0506a5795a9', 384)}[os.environ.get('VW_BACKBONE', 'base')]
LAYERS = 8, 12
DIM = 256                       # numbers kept of a patch's WIDE in each of the two layers
TILE, LAP = 48, 8               # cells a side the backbone reads at once, and how far tiles overlap
CROP = 40, 56                   # cells a training crop holds
VIEWS, BATCH, STEPS = 6, 4, 1200
FAR = 12.                       # cells: depth beyond this counts no more
GPU = 'cuda'
HALF = torch.bfloat16 if torch.cuda.is_available() and torch.cuda.get_device_capability()[0] >= 8 else torch.float16      # a T4 only pretends to know the first
if os.environ.get('VW_HALF'):       # float16 reads and trains on another card as a T4 did
    HALF = {'float16': torch.float16, 'bfloat16': torch.bfloat16}[os.environ['VW_HALF']]
HANDS = 2
FRONTS = 'E01', 'W02', 'W03', 'W08'
NEIGHBOUR = {'W02': 'W03', 'W03': 'W02'}        # whose own pictures may show the other through its party walls
NOT, GLASS, TRIM, WALL, DOOR = (KINDS.index(k) for k in ('not the building', 'glass', 'trim', 'wall', 'door'))


# what the model reads ------------------------------------------------------------------------------------------------
def load(path):
    with np.load(path) as f:
        s = dict(f)
    if 'jpg0' in s:
        s['rgb'] = np.stack([cv2.imdecode(s.pop(f'jpg{v}'), 1)[..., ::-1] for v in range(len(s['ray']))])
    return s


def starts(n):
    return [0] if n <= TILE else sorted({*range(0, n - TILE, TILE - LAP), n - TILE})


class Backbone:
    def __init__(self):
        from transformers import AutoModel
        self.net = AutoModel.from_pretrained(BACKBONE, revision=REVISION, torch_dtype=torch.float16, attn_implementation='sdpa').to(GPU).eval()
        self.mean, self.std = (torch.tensor(q, device=GPU).view(1, 3, 1, 1) for q in ((.485, .456, .406), (.229, .224, .225)))
        self.skip = 1 + self.net.config.num_register_tokens

    @torch.no_grad()
    def __call__(self, rgb, seen, basis=None):
        """Both layers' patches, one a cell, on the CPU: views, up, along, numbers."""
        rgb, on = torch.from_numpy(rgb.copy()).to(GPU).permute(0, 3, 1, 2).float() / 255, torch.from_numpy(seen.copy()).to(GPU)[:, None].float()
        v, _, h, w = on.shape
        on = F.interpolate(on, rgb.shape[-2:])
        img = (rgb * on + self.mean * (1 - on) - self.mean) / self.std
        total, count = torch.zeros(v, h, w, 2 * WIDE if basis is None else DIM, device=GPU), torch.zeros(h, w, 1, device=GPU)
        for y in starts(h):
            for x in starts(w):
                part = img[:, :, y * PX:(y + TILE) * PX, x * PX:(x + TILE) * PX]
                part = F.interpolate(part, scale_factor=14 / PX, mode='bilinear', align_corners=False).half()
                a, b = part.shape[-2] // 14, part.shape[-1] // 14
                for i in range(0, v, 4):
                    hid = self.net(part[i:i + 4], output_hidden_states=True).hidden_states
                    got = torch.cat([F.layer_norm(hid[k][:, self.skip:].float(), (WIDE,)) for k in LAYERS], -1)
                    if basis is not None:
                        got = (got - basis['mean']) @ basis['to']
                    total[i:i + 4, y:y + a, x:x + b] += got.view(-1, a, b, got.shape[-1])
                count[y:y + a, x:x + b] += 1
        return (total / count).half().cpu()


def basis(store, folders):
    net, r, some = Backbone(), np.random.default_rng(0), []
    for folder in folders:
        files = sorted(pathlib.Path(folder).glob('*.npz'))
        for i in r.permutation(len(files))[:24]:
            s = load(files[i])
            v = r.permutation(len(s['rgb']))[:2]
            f = net(s['rgb'][v], s['seen'][v])[torch.from_numpy(s['seen'][v])]
            some.append(f[torch.from_numpy(r.permutation(len(f))[:3000])].float())
    f = torch.cat(some).to(GPU).double()
    mean = f.mean(0)
    value, vector = torch.linalg.eigh((f - mean).T @ (f - mean) / len(f))
    to = vector[:, -DIM:].flip(1)
    print(f'{len(f)} patches, {DIM} of {f.shape[1]} directions hold {float(value[-DIM:].sum() / value.sum()):.3f} of the variance')
    pathlib.Path(store).mkdir(parents=True, exist_ok=True)
    torch.save({'mean': mean.float(), 'to': (to / value[-DIM:].mean().sqrt()).float()}, pathlib.Path(store) / 'basis.pt')


def features(folder, store):
    """As STORE/NAME.npy and NAME-m.npy for the mirror image."""
    store, net = pathlib.Path(store), Backbone()
    store.mkdir(parents=True, exist_ok=True)
    to = torch.load(store.parent / 'basis.pt', map_location=GPU)
    for p in sorted(pathlib.Path(folder).glob('*.npz')):
        if (store / f'{p.stem}.pt').exists():
            continue
        t, s = time.time(), load(p)
        np.save(store / f'{p.stem}.npy', net(s['rgb'], s['seen'], to).numpy())
        np.save(store / f'{p.stem}-m.npy', net(s['rgb'][:, :, ::-1], s['seen'][:, :, ::-1], to).numpy())
        torch.save({k: torch.from_numpy(np.ascontiguousarray(q)) for k, q in s.items() if q.dtype != np.int16}, store / f'{p.stem}.pt')
        print(p.stem, s['ray'].shape[:3], f'{time.time() - t:.1f} s', flush=True)


def cmp_sheets(zips, folder):
    """CMP as sheets. Its classes: facade wall; molding, cornice, pillar, sill, deco trim; window glass; door door; background not
    the building. Blind, balcony and shop have no one kind here, and the rim of a window is sash or casing: unknown. The
    photographs carry no scale, so each is set so that its middle window is 1.2 m wide: a guess."""
    to = {1: NOT, 2: WALL, 3: GLASS, 4: DOOR, 5: TRIM, 6: TRIM, 9: TRIM, 10: TRIM, 11: TRIM}
    folder = pathlib.Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    n = 0
    for z in zips:
        z = zipfile.ZipFile(z)
        for name in sorted(q for q in z.namelist() if q.endswith('.jpg')):
            img = cv2.imdecode(np.frombuffer(z.read(name), np.uint8), 1)
            got = cv2.imdecode(np.frombuffer(z.read(name[:-3] + 'png'), np.uint8), cv2.IMREAD_UNCHANGED)
            if got.ndim == 3:       # a palette picture that was opened as colours
                from PIL import Image
                got = np.array(Image.open(io.BytesIO(z.read(name[:-3] + 'png'))))
            boxes = re.findall(r'<object>(.*?)</object>', z.read(name[:-3] + 'xml').decode('latin1'), re.S)
            wide = [abs(float(y[1]) - float(y[0])) * img.shape[1] for b in boxes if re.search(r'<labelname>\s*window', b) for y in [re.findall(r'<y>\s*([\d.eE+-]+)', b)] if len(y) > 1]
            if len(wide) < 3:
                continue
            k = 12 * PX / max(np.median(wide), 1)
            h, w = (int(q * k / PX) for q in img.shape[:2])
            if not (24 <= h <= 260 and 24 <= w <= 400):
                continue
            rgb = cv2.resize(img, (w * PX, h * PX), interpolation=cv2.INTER_AREA if k < 1 else cv2.INTER_CUBIC)
            fine = cv2.resize(got, (w * 4, h * 4), interpolation=cv2.INTER_NEAREST)
            cover = np.stack([(fine == c).reshape(h, 4, w, 4).mean((1, 3)) for c in range(13)])
            c = cover.argmax(0)
            kind = np.vectorize(lambda q: to.get(q, 0))(c).astype(np.uint8)
            kind[(cv2.erode((c == 3).astype(np.uint8), np.ones((3, 3), np.uint8)) == 0) & (c == 3)] = 0
            ray = np.zeros((1, h, w, 3), np.float16)
            ray[..., 2] = 1
            np.savez(folder / f'{pathlib.Path(name).stem}.npz', jpg0=cv2.imencode('.jpg', rgb, [cv2.IMWRITE_JPEG_QUALITY, 95])[1], seen=np.ones((1, h, w), bool), ray=ray,
                     relief=np.full((h, w), np.nan, np.float16), kind=kind, out=np.zeros((h, w), np.int8), colour=np.zeros((h, w, 3), np.float16),
                     sure=(kind > 0).astype(np.float16), shown=kind > 0, flat=np.ones(1, bool))
            n += 1
    print(n, 'facades')


KEPT = {}


class Sheets:
    """Training walls. Crops are drawn evenly over walls, then over the columns that may be used."""

    def __init__(self, store, names, columns=None):
        self.s = []
        for n in names:
            if (store, n) not in KEPT:          # on the GPU once: reading crops from the disk of a small machine is slower than training
                s = {k: q.to(GPU) for k, q in torch.load(store / f'{n}.pt').items()}
                s['f'], s['m'] = (torch.from_numpy(np.load(store / f'{n}{q}.npy')).to(GPU) for q in ('', '-m'))
                s['name'], s['flat'] = n, 'flat' in s
                KEPT[store, n] = s
            s = dict(KEPT[store, n])
            s['use'] = (torch.ones(s['kind'].shape[1], dtype=torch.bool) if columns is None else columns(n, s)).to(GPU)
            self.s.append(s)

    def draw(self, r):
        s = self.s[r.integers(len(self.s))]
        (ch, cw), (v, h, w) = CROP, s['ray'].shape[:3]
        for _ in range(20):
            y, x = int(r.integers(min(0, h - ch), max(0, h - ch) + 1)), int(r.integers(min(0, w - cw), max(0, w - cw) + 1))
            rows, cols = slice(max(y, 0), min(y + ch, h)), slice(max(x, 0), min(x + cw, w))
            if (s['sure'][rows, cols] * s['use'][cols]).float().mean() > .15:
                break
        mirror = r.random() < .5
        some = s['seen'][:, rows, cols].float().mean((1, 2)).tolist()
        ids = [int(i) for i in r.permutation(v) if some[i] > .02][:int(r.integers(3, VIEWS + 1))] or [0]
        c2 = slice(w - cols.stop, w - cols.start) if mirror else cols
        b = {'f': torch.stack([(s['m'] if mirror else s['f'])[int(i), rows, c2] for i in ids]),
             'rgb': s['rgb'][ids][:, rows.start * PX:rows.stop * PX, cols.start * PX:cols.stop * PX],
             'seen': s['seen'][ids][:, rows, cols] & s['use'][cols], 'ray': s['ray'][ids][:, rows, cols].clone()}
        b |= {k: s[k][rows, cols] for k in ('relief', 'kind', 'out', 'colour', 'sure', 'shown')}
        b['sure'] = b['sure'] * s['use'][cols]
        b['relief'] = torch.where(s['use'][cols], b['relief'], torch.nan)
        if mirror:
            b = {k: q if k == 'f' else q.flip(2 if k in ('rgb', 'seen', 'ray') else 1) for k, q in b.items()}
            b['ray'][..., 0] *= -1
        b['deep'] = torch.full_like(b['sure'], 0 if s['flat'] else 1)
        # a wall smaller than a crop is padded with cells nobody sees or asks about
        b['rgb'] = F.pad(b['rgb'], (0, 0, 0, (cw - (cols.stop - cols.start)) * PX, 0, (ch - (rows.stop - rows.start)) * PX, 0, VIEWS - len(ids)))
        for k in ('f', 'seen', 'ray'):
            q = b[k]
            b[k] = F.pad(q, (0, 0) * (q.ndim - 3) + (0, cw - q.shape[2], 0, ch - q.shape[1], 0, VIEWS - len(ids)))
        for k in ('relief', 'kind', 'out', 'colour', 'sure', 'shown', 'deep'):
            q = b[k]
            b[k] = F.pad(q, (0, 0) * (q.ndim - 2) + (0, cw - q.shape[1], 0, ch - q.shape[0]), value=float('nan') if k == 'relief' else 0)
        return b


# the head --------------------------------------------------------------------------------------------------------------
class Block(nn.Module):
    def __init__(self, d, k=5):
        super().__init__()
        self.a, self.n, self.b, self.c = nn.Conv2d(d, d, k, padding=k // 2, groups=d), nn.GroupNorm(1, d), nn.Conv2d(d, 3 * d, 1), nn.Conv2d(3 * d, d, 1)

    def forward(self, x):
        return x + self.c(F.gelu(self.b(self.n(self.a(x)))))


class Head(nn.Module):
    def __init__(self, d=128, backbone=True, pixels=True, relief=True):
        super().__init__()
        self.backbone, self.pixels, self.relief = backbone, pixels, relief
        self.f = nn.Sequential(nn.Dropout(.1), nn.Linear(DIM, d))
        self.p = nn.Sequential(nn.Conv2d(3, 32, 4, 2, 1), nn.GroupNorm(4, 32), nn.GELU(), nn.Conv2d(32, 64, 4, 2, 1), nn.GroupNorm(4, 64), nn.GELU(), nn.Conv2d(64, d, 4, 2, 1))
        self.r = nn.Linear(4, d)
        self.view = nn.Sequential(Block(d), Block(d))       # a thing off the wall line shows moved along the ray: the cells round it and the ray say so
        self.key, self.val, self.ask, self.join = nn.Linear(d, d), nn.Linear(d, d), nn.Linear(d, d), nn.Linear(d, d)
        self.lidar = nn.Conv2d(3, d, 3, padding=1)
        self.one, self.down, self.two, self.deeper, self.three = Block(d), nn.Conv2d(d, d, 2, 2), nn.Sequential(Block(d), Block(d)), nn.Conv2d(d, d, 2, 2), nn.Sequential(Block(d), Block(d))
        self.last = nn.Sequential(Block(d), nn.GroupNorm(1, d))
        self.kind, self.out, self.colour = nn.Conv2d(d, len(KINDS), 1), nn.Conv2d(d, 1, 1), nn.Conv2d(d, 3, 1)

    def forward(self, f, rgb, seen, ray, relief):
        b, v, h, w = seen.shape
        on = seen.float()
        x = self.r(torch.cat([ray.float(), on[..., None]], -1))
        if self.backbone:
            x = x + self.f(f.float())
        x = x.flatten(0, 1).permute(0, 3, 1, 2)
        if self.pixels:
            x = x + self.p(rgb.flatten(0, 1).permute(0, 3, 1, 2).float() / 127.5 - 1)
        x = x * on.flatten(0, 1)[:, None]
        x = self.view(x).permute(0, 2, 3, 1).reshape(b, v, h, w, -1)
        # each cell asks its own views, four ways
        many = on.sum(1).clamp(min=1)[..., None]
        ask = self.ask((x * on[..., None]).sum(1) / many)
        q, k, u = (y.unflatten(-1, (4, -1)) for y in (ask, self.key(x), self.val(x)))
        weight = (q[:, None] * k).sum(-1) / math.sqrt(q.shape[-1])
        weight = weight.masked_fill(~seen[..., None], -1e4).float().softmax(1) * on[..., None]
        y = ask + self.join((weight[..., None] * u).sum(1).flatten(-2))
        y = y.permute(0, 3, 1, 2)
        got = torch.isfinite(relief) & self.relief
        y = y + self.lidar(torch.stack([torch.where(got, relief, 0).float().clamp(-2, 2), got.float(), (on.sum(1) > 0).float()], 1))
        y = self.one(y)
        ph, pw = -h % 4, -w % 4
        z = F.pad(y, (0, pw, 0, ph))
        low = self.two(self.down(z))
        low = low + F.interpolate(self.three(self.deeper(low)), scale_factor=2., mode='bilinear')
        y = self.last(y + F.interpolate(low, scale_factor=2., mode='bilinear')[..., :h, :w])
        return self.kind(y), self.out(y)[:, 0] * 4, self.colour(y).sigmoid()


def loss(got, b, weight):
    kind, out, colour = (q.float() for q in got)
    sure = b['sure'].float() * torch.where(b['shown'], 1., .3)
    a = F.cross_entropy(kind, b['kind'].long(), weight=weight, reduction='none') * sure
    n = (sure * weight[b['kind'].long()]).sum().clamp(min=1)
    real = sure * b['deep'].float()
    off = b['out'].float().clamp(-FAR, FAR)
    d = F.smooth_l1_loss(out, off, reduction='none') * real * torch.where(off.abs() > 1, 3., 1.)
    c = (colour - b['colour'].float().permute(0, 3, 1, 2).clamp(min=1e-4) ** (1 / 2.2)).abs().mean(1) * real * (b['kind'] != NOT)
    m = real.sum().clamp(min=1)
    return a.sum() / n + .3 * d.sum() / m + 2 * c.sum() / m


# training and scoring --------------------------------------------------------------------------------------------------
def train(parts, seed, steps=STEPS, **kw):
    """`parts` are sets of walls that take turns: a batch holds as much of each."""
    torch.manual_seed(seed)
    r = np.random.default_rng(seed)
    net = Head(**kw).to(GPU)
    opt = torch.optim.AdamW(net.parameters(), 1e-3, weight_decay=.05)
    plan = torch.optim.lr_scheduler.OneCycleLR(opt, 1e-3, steps, pct_start=.1)
    share = sum(np.bincount(s['kind'][(s['sure'] > 0) & s['use']].cpu().numpy().ravel(), minlength=len(KINDS)) / len(p.s) for p in parts for s in p.s)
    share = share / share.sum()
    weight = torch.tensor(np.where(share > 0, np.clip(share, 1e-3, 1) ** -.5, 0), dtype=torch.float32, device=GPU)
    weight = weight / weight[weight > 0].min()
    def draw(n, seed):
        q = np.random.default_rng([7, seed])
        crops = [parts[(i + n) % len(parts)].draw(q) for i in range(BATCH)]
        return {k: torch.stack([c[k] for c in crops]) for k in crops[0]}

    hands, seeds = ThreadPoolExecutor(HANDS), [int(x) for x in r.integers(1 << 40, size=steps)]
    queue = [hands.submit(draw, n, seeds[n]) for n in range(min(8, steps))]
    run, grow = [], torch.amp.GradScaler(GPU, enabled=HALF == torch.float16)
    for n in range(steps):
        b = queue.pop(0).result()
        if n + 8 < steps:
            queue.append(hands.submit(draw, n + 8, seeds[n + 8]))
        light = torch.exp(torch.randn(BATCH, VIEWS, 1, 1, 3, device=GPU) * .05 + torch.randn(BATCH, VIEWS, 1, 1, 1, device=GPU) * .15)
        b['rgb'] = (b['rgb'].float() * light).clamp(0, 255)
        with torch.autocast(GPU, HALF):
            got = net(b['f'], b['rgb'], b['seen'], b['ray'], b['relief'])
        e = loss(got, b, weight)
        opt.zero_grad()
        grow.scale(e).backward()
        grow.unscale_(opt)
        nn.utils.clip_grad_norm_(net.parameters(), 1.)
        grow.step(opt)
        grow.update()
        plan.step()
        run.append(float(e.detach()) if n % 20 == 0 else None)
    hands.shutdown()
    return net.eval(), [x for x in run if x is not None]


@torch.no_grad()
def answer(net, s):
    """The answer for a whole wall, from all its views at once."""
    with torch.autocast(GPU, HALF):
        k, o, c = net(*(s[q][None] for q in ('f', 'rgb', 'seen', 'ray', 'relief')))
    k[:, 0] = -1e4
    return {'kind': k[0].float().argmax(0).cpu().numpy().astype(np.uint8), 'out': o[0].float().round().clamp(-100, 100).cpu().numpy().astype(np.int8),
            'colour': (c[0].float().permute(1, 2, 0) ** 2.2).cpu().numpy().astype(np.float16)}


def score(mine, s):
    truth = {k: s[k].cpu().numpy() for k in ('kind', 'out', 'colour', 'sure', 'shown')}
    got = agree(mine, truth)
    rel = s['relief'].cpu().numpy()
    on = np.isfinite(rel) & (truth['sure'] > 0) & (np.abs(rel) < 1.5)
    if on.any():
        got['lidar'] = [int(on.sum()), round(float((np.abs(mine['out'][on] * .1 - rel[on]) <= .15).mean()), 3), round(float((np.abs(rel[on]) <= .15).mean()), 3)]
        far = on & (np.abs(rel) > .15)
        got['lidar off the wall'] = [int(far.sum()), round(float((np.abs(mine['out'][far] * .1 - rel[far]) <= .15).mean()), 3)] if far.any() else None
    return got


def inner(front):
    """Columns of a real wall that may be used in training when `front` is the test: not those where a neighbour's strip shows it."""
    def use(name, s):
        n = s['kind'].shape[1]
        on = torch.ones(n, dtype=torch.bool)
        if NEIGHBOUR.get(front) == name[:3]:
            on[:44] = on[-44:] = False          # the party walls at both ends are 4 m; the backbone's view of a tile still crosses them, see README
        return on
    return use


def half(side):
    """One half of each wall, short of the middle by 8 cells."""
    def use(name, s):
        n = s['kind'].shape[1]
        on = torch.zeros(n, dtype=torch.bool)
        on[slice(0, n // 2 - 8) if side == 0 else slice(n // 2 + 8, n)] = True
        return on
    return use


ARMS = {
    'A': 'all synthetic sheets',
    'Aout': 'synthetic sheets but seeds 2016 and later, which it is then scored on as well as on the real walls',
    'Afew': 'the first 10 synthetic sheets', 'Ahalf': 'the first 20',
    'B': 'three labelled real fronts, tested on the fourth, four ways',
    'C': 'CMP photographs: kinds only',
    'AC': 'synthetic and CMP, by turns',
    'AB': 'synthetic and three real fronts, by turns, four ways',
    'H': 'one half of every real wall, tested on the other half, both ways: the same buildings, so a ceiling and not a result',
    'one': 'overfit: one synthetic wall, then one real, each scored on itself',
}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='what', required=True)
    q = sub.add_parser('basis')
    q.add_argument('store')
    q.add_argument('folders', nargs='+')
    q = sub.add_parser('features')
    q.add_argument('folder')
    q.add_argument('store')
    q = sub.add_parser('cmp')
    q.add_argument('zips', nargs=2)
    q.add_argument('folder')
    q = sub.add_parser('run')
    q.add_argument('store', type=pathlib.Path)
    q.add_argument('out', type=pathlib.Path)
    q.add_argument('arms', nargs='+', help='; '.join(f'{k}: {v}' for k, v in ARMS.items()) + '. Add - for no backbone (A-), . for no pixel encoder, ~ for no lidar')
    q.add_argument('--steps', type=int, default=STEPS)
    a = ap.parse_args()
    if a.what == 'basis':
        return basis(a.store, a.folders)
    if a.what == 'features':
        return features(a.folder, a.store)
    if a.what == 'cmp':
        return cmp_sheets(a.zips, a.folder)
    a.out.mkdir(parents=True, exist_ok=True)
    names = lambda f: sorted(p.stem for p in (a.store / f).glob('*.pt'))
    real, synth, cmps = names('real'), names('synth'), names('cmp')
    held = [n for n in synth if n[:6] >= '002016']
    walls = {s['name']: s for s in Sheets(a.store / 'real', real).s}

    for job in a.arms:
        arm, _, seed = job.partition(':')
        seed, kw = int(seed or 0), {'backbone': '-' not in arm, 'pixels': '.' not in arm, 'relief': '~' not in arm}
        base = arm.rstrip('-.~')
        made = lambda keep=lambda n: True: Sheets(a.store / 'synth', [n for n in synth if keep(n)])
        others = lambda f: Sheets(a.store / 'real', [n for n in real if n[:3] != f], inner(f))
        # what to train on, and the walls each may be scored on
        if base == 'one':
            runs = [([Sheets(a.store / d, [n])], [(n, None)]) for d, n in (('synth', '002003-1'), ('real', 'W03-1'))]
        elif base == 'A':
            runs = [([made()], [(n, None) for n in real])]
        elif base in ('Afew', 'Ahalf'):
            few = synth[:10 if base == 'Afew' else 20]
            runs = [([made(lambda n: n in few)], [(n, None) for n in real])]
        elif base == 'Aout':
            runs = [([made(lambda n: n not in held)], [(n, None) for n in real + held])]
        elif base == 'C':
            runs = [([Sheets(a.store / 'cmp', cmps)], [(n, None) for n in real])]
        elif base == 'AC':
            runs = [([made(), Sheets(a.store / 'cmp', cmps)], [(n, None) for n in real])]
        elif base in ('B', 'AB'):
            runs = [((([made()] if base == 'AB' else []) + [others(f)]), [(n, None) for n in real if n[:3] == f]) for f in FRONTS]
        elif base == 'H':
            runs = [([Sheets(a.store / 'real', real, half(k))], [(n, k) for n in real]) for k in (0, 1)]
        else:
            sys.exit(f'no arm {arm}')
        tested, found, whole = {}, {}, {}
        t = time.time()
        for parts, todo in runs:
            net, curve = train(parts, seed, a.steps, **kw)
            print(job, f'{time.time() - t:.0f} s, loss', [round(x, 2) for x in curve[:: max(len(curve) // 8, 1)]], flush=True)
            for n, side in todo:
                s = walls.get(n) or Sheets(a.store / 'synth', [n]).s[0]
                mine = answer(net, s)
                if side is not None:        # the half it was not trained on, kept beside the other half's answer
                    w = s['kind'].shape[1]
                    if n in whole:
                        mine = {k: np.concatenate([q[:, :w // 2], whole[n][k][:, w // 2:]] if side else [whole[n][k][:, :w // 2], q[:, w // 2:]], 1) for k, q in mine.items()}
                    whole[n] = mine
                found[n] = mine
                tested[n] = score(mine, s)
            p = parts[-1].s[0]              # how well it knows a wall it was trained on
            tested.setdefault('trained on', {})[p['name']] = score(answer(net, p), p)
            torch.save({k: q.half() for k, q in net.state_dict().items()}, a.out / f'{job.replace(":", "-")}-{todo[0][0][:3]}.pt')
        np.savez_compressed(a.out / f'{job.replace(":", "-")}.npz', **{f'{n}/{k}': q for n, m in found.items() for k, q in m.items()})
        (a.out / f'{job.replace(":", "-")}.json').write_text(json.dumps(tested))
        print(job, f'{time.time() - t:.0f} s', {n: g['mean found'] for n, g in tested.items() if n != 'trained on'}, 'trained on', {n: g['mean found'] for n, g in tested['trained on'].items()}, flush=True)


if __name__ == '__main__':
    main()
