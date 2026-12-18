"""WAFT-Stereo over the level pairs of `cut.py`, each way round. Runs on the GPU machine from inside its repository.

    python gpu_stereo.py PACK OUT CONFIG WEIGHTS      # writes OUT/ID/PAIR-{L,R}.npz: shift in pixels, spread"""
import json
import pathlib
import sys
import time

import cv2
import numpy as np
import torch

sys.path.insert(0, '.')
from algorithms.waft import WAFT  # noqa: E402
from bridgedepth.config import get_cfg  # noqa: E402

from thirdparty.DepthAnythingV2.depth_anything_v2.dinov2_layers import attention  # noqa: E402


def attend(self, x):
    """The encoder's own attention, in PyTorch's form that does not hold the whole table in memory."""
    b, n, c = x.shape
    q, k, v = self.qkv(x).reshape(b, n, 3, self.num_heads, c // self.num_heads).permute(2, 0, 3, 1, 4).unbind(0)
    return self.proj(torch.nn.functional.scaled_dot_product_attention(q, k, v).transpose(1, 2).reshape(b, n, c))


attention.Attention.forward = attend
pack, out, config, weights = map(pathlib.Path, sys.argv[1:5])
whole = WAFT.convex_upsample
# the first guess's 41 bins at full size are only for training, and take most of the memory
WAFT.convex_upsample = lambda self, info, mask: whole(self, info[:, :1] if info.shape[1] == self.n_bins else info, mask)
cfg = get_cfg()
cfg.merge_from_file(str(config))
net = WAFT(cfg)
state = torch.load(weights, map_location='cpu', weights_only=False)
state = state.get('model', state)
print('missing or unknown weights:', net.load_state_dict({k.removeprefix('module.'): v for k, v in state.items()}, strict=False))
net = net.cuda().eval()


HALF = torch.bfloat16 if torch.cuda.is_bf16_supported(including_emulation=False) else torch.float16


@torch.inference_mode()
def match(a, b):
    """Pixels each pixel of `a` moves left to its place in `b`, and the model's own log spread."""
    t = [torch.from_numpy(v[..., ::-1].copy()).permute(2, 0, 1)[None].float().cuda() for v in (a, b)]
    with torch.autocast('cuda', dtype=HALF):
        got = net.heirarchical_inference({'img1': t[0], 'img2': t[1]}, factor_list=[.5, 1.])
    return got['disp_pred'][0].float().cpu().numpy(), got['delta_info_preds'][-1][0].float().cpu().numpy()


fronts = [(i, json.loads(i.read_text())) for i in sorted(pack.glob('*/index.json'))]
for step in '2431':      # the longer baselines first: next-door views hardly see relief as a shift
    for index, front, p in [(i, f, p) for i, f in fronts for p in f['pair'] if p['name'][0] == step]:
        (out / front['id']).mkdir(parents=True, exist_ok=True)
        if (out / front['id'] / f"{p['name']}-R.npz").exists():
            continue
        since = time.time()
        L, R = (cv2.imread(str(index.parent / 'pair' / f"{p['name']}-{s}.jpg")) for s in 'LR')
        for side, (a, b) in (('L', (L, R)), ('R', (R[:, ::-1], L[:, ::-1]))):
            shift, info = match(a, b)
            if side == 'R':
                shift, info = shift[:, ::-1], info[..., ::-1]
            np.savez_compressed(out / front['id'] / f"{p['name']}-{side}.npz", shift=shift.astype(np.float32), info=info[:, ::4, ::4].astype(np.float16))
        print(front['id'], p['name'], shift.shape, f'{shift.min():.1f}..{shift.max():.1f} px', f'{time.time() - since:.1f} s', f'{torch.cuda.max_memory_allocated() / 2 ** 30:.1f} GB', flush=True)
