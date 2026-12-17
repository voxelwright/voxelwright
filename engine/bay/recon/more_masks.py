"""Native-size exclusion masks for perspective originals. Use the evidence environment with cached UperNet weights."""
import json
import os
import sys
import time
from pathlib import Path

import cv2
import numpy as np


def excluded(root):
    # Fail closed if the reservation ledger is absent. Never enumerate originals as inputs.
    ledger = json.loads((root / 'reserved.json').read_text())
    ids = set(ledger['reserved']).union(*ledger.get('shots', {}).values())
    return {str(i) for i in ids}


def allowed(root):
    reserved = excluded(root)
    return {m['id']: m for m in json.loads((root / 'images.json').read_text())
            if m['id'].isdigit() and m['id'] not in reserved and m['camera_type'] == 'perspective'}


def wires(gray, sky):
    """Thin dark lines crossing the sky. ADE20K has a pole class but no wire class."""
    dark = cv2.morphologyEx(gray, cv2.MORPH_BLACKHAT, np.ones((9, 9), np.uint8))
    lines = cv2.HoughLinesP((dark > 35).astype('uint8'), 1, np.pi / 720, 70, minLineLength=100, maxLineGap=8)
    mask = np.zeros_like(gray)
    if lines is not None:
        for x, y, u, v in lines.reshape(-1, 4):
            a = np.linspace(y, v, 30).astype(int)
            b = np.linspace(x, u, 30).astype(int)
            if sky[a, b].sum() >= 3:
                cv2.line(mask, (x, y), (u, v), 255, 7)
    return mask


def exclude(img, model, device):
    import torch
    h, w = img.shape[:2]
    size = (640, round(20 * h / w) * 32)
    small = cv2.resize(img, size, interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(small, cv2.COLOR_BGR2LAB)
    lab[..., 0] = cv2.createCLAHE(5., (6, 6)).apply(lab[..., 0])
    # As in detect.pixels, lift dark foliage in a second pass.
    keep = [0, 1, 3, 5, 6, 8, 11, 13, 14, 18, 25, 38, 42, 43, 48, 52, 53,
            58, 59, 63, 84, 86, 94, 95, 106, 121, 123, 147]
    clean, sky = [], []
    for bgr in (small, cv2.cvtColor(lab, cv2.COLOR_LAB2BGR)):
        a = torch.from_numpy(bgr[..., ::-1].copy()).to(device).float() / 255
        a = (a - a.new_tensor([.485, .456, .406])) / a.new_tensor([.229, .224, .225])
        with torch.inference_mode():
            p = model(pixel_values=a.permute(2, 0, 1)[None]).logits[0].softmax(0)
            clean.append(p[keep].sum(0).cpu().numpy())
            sky.append(p[2].cpu().numpy())
    mask = (cv2.resize(np.mean(clean, 0), (w, h)) < .70).astype('uint8') * 255
    gray = cv2.resize(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), (1280, round(1280 * h / w)))
    wire = wires(gray, cv2.resize(np.mean(sky, 0), gray.shape[::-1]) > .4)
    return mask | cv2.resize(wire, (w, h), interpolation=cv2.INTER_NEAREST)


def main():
    import torch
    from detect import PIXELS
    from transformers import AutoModelForSemanticSegmentation
    root = Path(os.environ['VW_RECON'])
    folder = root / 'masks_more'
    folder.mkdir(exist_ok=True)
    meta = allowed(root)
    if not sys.argv[2:] or not set(sys.argv[2:]) <= meta.keys():
        raise ValueError("unapproved image")
    cv2.setNumThreads(1)
    device = sys.argv[1]
    model = AutoModelForSemanticSegmentation.from_pretrained(PIXELS[0], revision=PIXELS[1]).to(device).eval()
    for i in sys.argv[2:]:
        dest = folder / f'{i}.png'
        if dest.exists():
            continue
        t = time.monotonic()
        img = cv2.imread(str(root / 'orig_more' / f'{i}.jpg'))
        mask = exclude(img, model, device)
        tmp = folder / f'{i}.tmp.png'
        if not cv2.imwrite(str(tmp), mask):
            raise OSError(tmp)
        tmp.replace(dest)
        print(i, round(mask.mean() / 255, 3), round(time.monotonic() - t, 2), flush=True)


if __name__ == '__main__':
    main()
