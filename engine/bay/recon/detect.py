"""Finds what is on unrolled fronts with two open models. Needs a GPU, so it runs alone there: no other file of this folder.

    detect.py DIRECTORY     # a folder from unroll.py; adds detections.json and look-VIEW.seg.png (ADE20K classes plus 1)

OWLv2 boxes what each prompt names, in overlapping tiles. UperNet names every pixel, to tell the front from what hides it."""
import json
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image
from transformers import AutoModelForSemanticSegmentation, AutoModelForZeroShotObjectDetection, AutoProcessor

BOXES = ('google/owlv2-large-patch14-ensemble', '95e26936e865f87db1742128404b3c035d47d89d')       # Apache-2.0
PIXELS = ('openmmlab/upernet-convnext-tiny', '876ffc56b819a829448f7e81e9f8606deef6fb65')           # MIT
PROMPTS = {'window': 'a photo of a window', 'shopfront': 'a photo of a storefront window', 'transom': 'a photo of a transom window',
           'door': 'a photo of a door', 'awning': 'a photo of an awning', 'sign': 'a photo of a shop sign', 'blade': 'a photo of a hanging sign',
           'cornice': 'a photo of a cornice', 'balcony': 'a photo of a balcony', 'escape': 'a photo of a fire escape', 'ac': 'a photo of an air conditioner',
           'tree': 'a photo of a tree', 'pole': 'a photo of a street light pole', 'banner': 'a photo of a street banner', 'person': 'a photo of a person',
           'car': 'a photo of a car', 'shelter': 'a photo of an outdoor dining shelter'}
HIDING = [4, 17, 66, 9]     # ADE20K's tree, plant, flower, grass
LEAST = .08     # the lowest score kept; parse.py weighs the rest by how many views agree
TILES = (8., 16.)   # metres of front in one look: small things need the near one, shopfronts the far one


def tiles(w, size):
    if w <= size:
        return [0]
    n = int(np.ceil((w - size) / (size * .6))) + 1
    return np.linspace(0, w - size, n).astype(int).tolist()


def load():
    proc = AutoProcessor.from_pretrained(BOXES[0], revision=BOXES[1])
    det = AutoModelForZeroShotObjectDetection.from_pretrained(BOXES[0], revision=BOXES[1]).cuda().eval()
    seg = AutoModelForSemanticSegmentation.from_pretrained(PIXELS[0], revision=PIXELS[1]).cuda().eval()
    return proc, det, seg


def boxes(img, scale, proc, det):
    names, found = list(PROMPTS), []
    seen = np.asarray(img).any(2)
    w, h = img.size
    for metres in TILES:
        size = int(metres * scale)
        for x in tiles(w, size):
            x1 = min(w, x + size)
            if seen[:, x:x1].mean() < .05:
                continue
            c = img.crop((x, 0, x1, h))
            z = 1008 / max(c.size)
            c = c.resize((round(c.width * z), round(c.height * z)), Image.BICUBIC)
            q = proc(images=c, text=[list(PROMPTS.values())], return_tensors='pt').to('cuda')
            with torch.no_grad(), torch.autocast('cuda', torch.float16):
                o = det(**q)
            r = proc.post_process_grounded_object_detection(o, threshold=LEAST, target_sizes=[c.size[::-1]])[0]
            for b, s, k in zip(r['boxes'].float().cpu().numpy() / z, r['scores'].tolist(), r['labels'].tolist()):
                b = b + [x, 0, x, 0]
                # a side on the seam of a tile is the tile's, not the thing's
                if (b[0] < x + 4 and x > 0) or (b[2] > x1 - 4 and x1 < w):
                    continue
                found.append([*[round(float(v), 1) for v in b], round(s, 3), names[k]])
    return found


def pixels(img, seg):
    """ADE20K class of every pixel, as photographed and with the shade lifted: leaves in shade are called building until it is."""
    g = cv2.cvtColor(img, cv2.COLOR_RGB2LAB)
    g[..., 0] = cv2.createCLAHE(5., (6, 6)).apply(g[..., 0])
    h, w, parts = *img.shape[:2], []
    for a in (img, cv2.cvtColor(g, cv2.COLOR_LAB2RGB)):
        a = torch.from_numpy(a).permute(2, 0, 1)[None].float().cuda() / 255
        a = (a - torch.tensor([.485, .456, .406], device='cuda')[:, None, None]) / torch.tensor([.229, .224, .225], device='cuda')[:, None, None]
        for z in (.55, .9):
            size = [round(n * z / 32) * 32 for n in (h, w)]
            with torch.no_grad():
                o = seg(pixel_values=F.interpolate(a, size, mode='bilinear', antialias=True)).logits
            parts.append(F.interpolate(o, (h, w), mode='bilinear')[0].softmax(0))
    total = sum(parts) / len(parts)
    out = total.argmax(0) + 1
    tree = total[HIDING].sum(0)
    out[(tree > .25) & (out != 3)] = HIDING[0] + 1      # thin leaves: a fair chance is enough
    return out.byte().cpu().numpy()


def main(folder, models):
    folder = Path(folder)
    meta = json.loads((folder / 'unrolled.json').read_text())
    torch.cuda.reset_peak_memory_stats()
    t, out = time.time(), {}
    for k in range(len(meta['strips'])):
        for v in meta['views']:
            img = Image.open(folder / f'{k}-{v}.png').convert('RGB')
            out[f'{k}-{v}'] = boxes(img, meta['scale'], *models[:2])
    for v in meta['views']:
        Image.fromarray(pixels(np.asarray(Image.open(folder / f'look-{v}.jpg').convert('RGB')).copy(), models[2])).save(folder / f'look-{v}.seg.png')
    took = {'seconds': round(time.time() - t, 1), 'gigabytes': round(torch.cuda.max_memory_allocated() / 1e9, 2), 'gpu': torch.cuda.get_device_name(0)}
    (folder / 'detections.json').write_text(json.dumps({'boxes': BOXES, 'pixels': PIXELS, 'took': took, 'found': out}))
    print(folder.name, took, sum(map(len, out.values())), 'boxes')


if __name__ == '__main__':
    models = load()
    for name in sys.argv[1:]:
        main(name, models)
