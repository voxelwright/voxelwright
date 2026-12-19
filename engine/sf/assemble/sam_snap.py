# Optional contour snapping of coarse lamp and glass masks to the sharp edges of the rendered view (#2096).
# snap() moves a mask's boundary by at most BAND_MM (one pixel where a pixel is already longer), and changes nothing else.
# Two modes, always named in the report:
#   sam3.1    a subprocess under the segmentation venv (~/.village/engine/local-gen/seg/venv, or VW_SEG_VENV) loads SAM 3.1's
#             detector on CUDA (about 4.1 GiB), proposes each mask again from its box and class name, and exits, which frees the card.
#   cpu-edge  numpy/scipy only: a watershed on the image gradient inside the band. Used with cpu_fallback, or when the venv,
#             the weights or CUDA are missing, or the worker fails (the report says why).
#   python -I sam_snap.py --selftest [--cpu-fallback]      (engine/test/car-detail.mjs)
import sys, os, json, subprocess, tempfile, heapq
import numpy as np
from scipy import ndimage as ndi

BAND_MM, EDGE_MIN, MIN_IOU = 3.0, 0.02, 0.5
PROMPTS = {'glass': 'car window', 'head': 'headlight', 'tail': 'tail light', 'reflector': 'reflector'}


def band_px(mm_per_px):
    return max(1, int(BAND_MM / mm_per_px + 1e-6))


def band_of(m, px):
    """The pixels a mask's boundary may move through, leaving alone components too thin to keep a core."""
    core = ndi.binary_erosion(m, iterations=px)
    band = ndi.binary_dilation(m, iterations=px) & ~core
    lab, n = ndi.label(m)
    lost = np.setdiff1d(np.arange(1, n + 1), np.unique(lab[core]))
    if len(lost): band &= ~ndi.binary_dilation(np.isin(lab, lost), iterations=px)
    return core, band


def watershed(g, markers):
    """Meyer's flood over the unlabelled (0) pixels, lowest gradient first: the two labels meet on the gradient's ridge.
    (scipy's watershed_ift stopped 1 to 2 px short of a clean step, so the few band pixels are flooded here.)"""
    lab = np.pad(markers, 1, constant_values=-1); g = np.pad(g, 1); step = ((-1, 0), (1, 0), (0, -1), (0, 1))
    heap, n = [], 0
    def push(y, x):
        nonlocal n
        for dy, dx in step:
            q = (y + dy, x + dx)
            if lab[q] == 0: heapq.heappush(heap, (g[q], n, q, lab[y, x])); n += 1
    for y, x in zip(*np.nonzero((lab > 0) & ndi.binary_dilation(lab == 0))): push(y, x)
    while heap:
        _, _, q, label = heapq.heappop(heap)
        if lab[q] == 0:
            lab[q] = label; push(*q)
    return lab[1:-1, 1:-1]


def edge_snap(mask, rgb, px):
    """mask (H, W) float 0..1, rgb (H, W, 3) float 0..1. A copy with the boundary on the strongest image edge in the band."""
    m = mask > 0.5
    if not m.any(): return mask.copy()
    core, band = band_of(m, px)
    g = np.zeros(m.shape)
    for k in range(3):
        c = ndi.gaussian_filter(rgb[..., k].astype(np.float64), 0.6)
        g = np.maximum(g, np.hypot(ndi.sobel(c, 0), ndi.sobel(c, 1)) / 8)
    markers = np.ones(m.shape, np.int32); markers[band] = 0; markers[core] = 2
    inside = watershed(g, markers) == 2
    apply = band & ndi.binary_dilation((g > EDGE_MIN) & band, iterations=px)      # no edge near: the mask stays
    apply &= inside != m
    out = mask.copy(); out[apply] = inside[apply]
    return out


def seg_home():
    return os.path.abspath(os.environ.get('VW_SEG_VENV') or os.path.expanduser('~/.village/engine/local-gen/seg/venv'))


def sam_candidates(masks, images):
    """Runs the worker. Returns ({view: {class: bool mask}}, None) or (None, why not)."""
    venv = seg_home(); root = os.path.dirname(venv)
    python, ckpt = f'{venv}/bin/python', f'{root}/models/sam3.1/sam3.1_multiplex.pt'
    for path in (python, ckpt, f'{root}/src/sam3'):
        if not os.path.exists(path): return None, f'{path} is missing'
    with tempfile.TemporaryDirectory() as d:
        data = {f'img:{v}': np.clip(images[v] * 255 + 0.5, 0, 255).astype(np.uint8) for v in masks}
        data.update({f'mask:{v}:{c}': m > 0.5 for v in masks for c, m in masks[v].items()})
        np.savez(f'{d}/in.npz', **data)
        try:
            r = subprocess.run([python, '-I', '-B', os.path.abspath(__file__), '--worker', f'{d}/in.npz', f'{d}/out.npz', root],
                               capture_output=True, text=True, timeout=900)
        except subprocess.TimeoutExpired:
            return None, 'the SAM worker ran over 900 s'
        if r.returncode:
            return None, f'the SAM worker exited {r.returncode}: {(r.stderr.strip().splitlines() or ["no message"])[-1][:300]}'
        with np.load(f'{d}/out.npz') as out:
            return {v: {c: out[f'mask:{v}:{c}'] for c in masks[v]} for v in masks}, None


def snap(masks, images, mm_per_px, cpu_fallback=False):
    """masks {view: {class: (H, W) float}}, images {view: (H, W, 3) float 0..1}, mm_per_px {view: float}.
    Returns (masks of the same keys, shapes and dtypes, report)."""
    found, why = (None, 'cpu fallback asked for') if cpu_fallback else sam_candidates(masks, images)
    if why and not cpu_fallback: print(f'sam_snap: CPU edge snap instead of SAM 3.1: {why}', file=sys.stderr)
    out, changed = {}, {}
    for v, classes in masks.items():
        px = band_px(mm_per_px[v]); out[v], changed[v] = {}, 0
        for c, mask in classes.items():
            if found is None:
                new = edge_snap(mask, images[v], px)
            else:
                m = mask > 0.5; new = mask.copy()
                if m.any():
                    band = band_of(m, px)[1] & (found[v][c] != m)
                    new[band] = found[v][c][band]
            out[v][c] = new.astype(mask.dtype, copy=False)
            changed[v] += int(((new > 0.5) != (mask > 0.5)).sum())
    return out, dict(mode='cpu-edge' if found is None else 'sam3.1', reason=why,
                     band_mm={v: round(band_px(mm_per_px[v]) * mm_per_px[v], 2) for v in masks}, changed_px=changed)


def worker(in_path, out_path, root):
    """Under the segmentation venv. SAM 3.1's checkpoint holds its detector under `detector.`, which the image model loads;
    its multiplex tracker does not fit the interactive predictor, so the prompt is the class name with the mask's box."""
    sys.path.insert(0, f'{root}/src/sam3')
    import torch
    if not torch.cuda.is_available(): raise SystemExit('no CUDA device')
    from PIL import Image
    from sam3.model_builder import build_sam3_image_model
    from sam3.model.sam3_image_processor import Sam3Processor
    model = build_sam3_image_model(checkpoint_path=f'{root}/models/sam3.1/sam3.1_multiplex.pt', load_from_HF=False, device='cuda')
    proc = Sam3Processor(model, device='cuda')
    with np.load(in_path) as d:
        data = {k: d[k] for k in d.files}
    out, states, taken = {}, {}, 0
    with torch.inference_mode(), torch.autocast('cuda', dtype=torch.bfloat16):
        for key, mask in data.items():
            if not key.startswith('mask:'): continue
            _, view, cls = key.split(':')
            out[key] = mask.copy()
            lab, n = ndi.label(mask)
            if not n: continue
            H, W = mask.shape
            if view not in states: states[view] = proc.set_image(Image.fromarray(data[f'img:{view}']))
            for k, sl in enumerate(ndi.find_objects(lab), 1):
                ys, xs = sl; part = lab == k
                proc.reset_all_prompts(states[view])
                state = proc.set_text_prompt(PROMPTS[cls], states[view])
                box = [(xs.start + xs.stop) / 2 / W, (ys.start + ys.stop) / 2 / H, (xs.stop - xs.start) / W, (ys.stop - ys.start) / H]
                state = proc.add_geometric_prompt(box, True, state)
                found = state['masks'].squeeze(1).cpu().numpy() > 0
                if not len(found): continue
                iou = [(f & part).sum() / max(1, (f | part).sum()) for f in found]
                best = int(np.argmax(iou))
                if iou[best] >= MIN_IOU:
                    near = ndi.binary_dilation(part, iterations=16)
                    out[key][near] = found[best][near]; taken += 1
    if any(m.any() for k, m in data.items() if k.startswith('mask:')) and not taken:
        raise SystemExit('SAM 3.1 proposed nothing that agrees with any mask')
    np.savez(out_path, **out)


def selftest(cpu_fallback):
    """A bright panel with a hard edge and masks drawn 3 mm wrong (1 mm pixels): the CPU snap must find the edge."""
    H = W = 96
    truth = np.zeros((H, W), bool); truth[30:66, 24:72] = True
    rgb = np.repeat(np.where(truth, 0.9, 0.2)[..., None], 3, 2)
    wrong = {'grown': ndi.binary_dilation(truth, iterations=3), 'shrunk': ndi.binary_erosion(truth, iterations=3),
             'shifted': np.roll(truth, 2, 1)}
    masks = {'rear': {k: m.astype(np.float32) for k, m in wrong.items()}}
    thin = np.zeros((H, W), np.float32); thin[5, 5:40] = 1.0
    masks['rear']['thin'] = thin; masks['rear']['empty'] = np.zeros((H, W), np.float32)
    out, rep = snap(masks, {'rear': rgb}, {'rear': 1.0}, cpu_fallback=cpu_fallback)
    iou = lambda m: float(((m > 0.5) & truth).sum() / ((m > 0.5) | truth).sum())
    flat, _ = snap({'rear': {'grown': masks['rear']['grown']}}, {'rear': np.full((H, W, 3), 0.5)}, {'rear': 1.0}, cpu_fallback=cpu_fallback)
    moved = [((out['rear'][k] > 0.5) != (masks['rear'][k] > 0.5)) & ~band_of(masks['rear'][k] > 0.5, 3)[1] for k in wrong]
    return dict(mode=rep['mode'], reason=rep['reason'], before={k: round(iou(masks['rear'][k]), 3) for k in wrong},
                after={k: round(iou(out['rear'][k]), 3) for k in wrong},
                shapes=all(out['rear'][k].shape == m.shape and out['rear'][k].dtype == m.dtype for k, m in masks['rear'].items()),
                outside_band=int(sum(x.sum() for x in moved)), thin_kept=bool(np.array_equal(out['rear']['thin'], thin)),
                empty_kept=not out['rear']['empty'].any(), flat_unchanged=bool(np.array_equal(flat['rear']['grown'], masks['rear']['grown'])))


if __name__ == '__main__':
    if sys.argv[1:2] == ['--worker']: worker(*sys.argv[2:5])
    elif sys.argv[1:2] == ['--selftest']: print(json.dumps(selftest('--cpu-fallback' in sys.argv)))
    else: raise SystemExit('usage: sam_snap.py --selftest [--cpu-fallback] (the module is used through lampmask.py --sam-snap)')
