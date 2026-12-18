"""train_here.py: jobs follow one another until the run is whole. With torch and a GPU (through the queue:
`node engine/heavy.mjs ml --vram 8000 -- python test_train_here.py`), also: a run cut into pieces gives the weights of a run in one."""
import pathlib
import sys
import tempfile

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import train  # noqa: E402
import train_here  # noqa: E402
from sheets import KINDS, PX  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:
    out = pathlib.Path(tmp) / 'out'
    args, ran = ['store', str(out), 'tune:0', '--only', 'E01'], []

    def fake(cmd, pauses=2, code=0):
        ran.append(cmd)
        (out / 'keep').mkdir(parents=True, exist_ok=True)
        (out / 'keep/paused').unlink(missing_ok=True)
        if len(ran) <= pauses:
            (out / 'keep/paused').touch()
        return code

    assert train_here.whole(args, 3.5, 'x', call=fake) == 0 and len(ran) == 3
    assert ran[0][2:7] == ['ml', '--label', 'x', '--vram', '12000'] and ran[0][-4:] == ['--keep', str((out / 'keep').resolve()), '--minutes', '3.5']
    ran.clear()
    assert train_here.whole(args, 1, 'x', call=lambda c: fake(c, code=7)) == 7 and len(ran) == 1
    ran.clear()
    assert train_here.whole(args, 1, 'x', most=4, call=lambda c: fake(c, pauses=99)) == 1 and len(ran) == 4

if not (train.torch and train.torch.cuda.is_available()):
    print('ok (no torch and GPU here: the cut run was not tried)')
    sys.exit()
torch = train.torch


def walls(store):
    """Walls of noise, four of them made up and two called real: enough to train on, private to nobody."""
    r = np.random.default_rng(0)
    for part, names in (('made', ['002000-0', '002001-0', '002002-0', '002016-0']), ('real', ['E01-0', 'W08-0'])):
        (store / part).mkdir(parents=True)
        for n in names:
            v, h, w = 4, 44, 60
            np.savez(store / part / f'{n}.npz', seen=np.ones((v, h, w), bool), ray=np.tile(np.float16([0, 0, 1]), (v, h, w, 1)), relief=np.zeros((h, w), np.float16),
                     kind=r.integers(1, len(KINDS), (h // 4, w // 4)).repeat(4, 0).repeat(4, 1).astype(np.uint8), out=np.zeros((h, w), np.int8),
                     colour=r.random((h, w, 3)).astype(np.float16), sure=np.ones((h, w), np.float16), shown=np.ones((h, w), bool))
            np.save(store / part / f'{n}-0-rgb.npy', r.integers(0, 255, (v, h * PX, w * PX, 3), np.uint8))
    torch.save({'mean': torch.zeros(1536), 'to': torch.randn(1536, train.P.DIM, generator=torch.Generator().manual_seed(1)) / 40}, store / 'basis.pt')


def one(store, out, steps=None):
    """A shared start of 24 steps and one fold of 16, in one piece or cut after every `steps`. Returns the fold's weights."""
    pieces = 0
    while True:
        pieces += 1
        assert pieces < 20
        try:
            train.run(store, out, ['tune:0'], always=['W08'], lengths=(24, 16), only=['E01'], keep=train.Keep(out / 'keep', steps=steps))
            break
        except train.Pause:
            pass
    s = torch.load(out / 'tune-0-E01.pt', map_location='cpu')
    return torch.cat([q.float().ravel() for w in (s['net'], s['mean'], s['eye']['top']) for q in w.values()]), pieces


with tempfile.TemporaryDirectory() as tmp:
    tmp = pathlib.Path(tmp)
    walls(tmp / 'store')
    a, _ = one(tmp / 'store', tmp / 'a')
    b, _ = one(tmp / 'store', tmp / 'b')
    c, pieces = one(tmp / 'store', tmp / 'c', steps=7)
    noise, cut = ((float((a - q).abs().max()), float((a - q).abs().mean())) for q in (b, c))
    print(f'{pieces} pieces. Two runs in one piece differ by at most {noise[0]:.2e} (mean {noise[1]:.2e}), a cut one by {cut[0]:.2e} ({cut[1]:.2e})')
    # training is not the same number for number on a GPU: the cut run may differ no more than two whole runs do
    assert pieces > 4 and cut[1] <= max(4 * noise[1], 1e-6)
    print('ok')
