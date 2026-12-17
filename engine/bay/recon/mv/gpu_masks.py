"""What in a picture is not the building: trees, people, vehicles, sky. Runs on the GPU machine.

    python gpu_masks.py OUT FOLDER ...      # FOLDER/**/*.jpg to OUT/<same path>.png, 255 where something else stands

Only what the model names for sure is dropped, so a sign, an awning or a railing it cannot name stays in."""
import pathlib
import sys

import cv2
import numpy as np
import torch
from transformers import AutoModelForSemanticSegmentation

MODEL = 'openmmlab/upernet-convnext-tiny'
OTHER = [2, 4, 9, 12, 17, 20, 66, 72, 80, 83, 87, 102, 116, 127, 136]      # ADE20K: sky, tree, grass, person, plant, car, flower, palm, bus, truck, streetlight, van, motorbike, bicycle, lights
net = AutoModelForSemanticSegmentation.from_pretrained(MODEL).cuda().eval()
out = pathlib.Path(sys.argv[1])
for folder in map(pathlib.Path, sys.argv[2:]):
    for f in sorted(folder.rglob('*.jpg')):
        img = cv2.imread(str(f))
        h, w = img.shape[:2]
        k = 1024 / max(h, w)
        small = cv2.resize(img, (round(w * k / 32) * 32, round(h * k / 32) * 32), interpolation=cv2.INTER_AREA)
        a = torch.from_numpy(small[..., ::-1].copy()).cuda().float() / 255
        a = (a - a.new_tensor([.485, .456, .406])) / a.new_tensor([.229, .224, .225])
        with torch.inference_mode():
            p = net(pixel_values=a.permute(2, 0, 1)[None]).logits[0].softmax(0)[OTHER].sum(0).cpu().numpy()
        to = out / folder.name / f.relative_to(folder).with_suffix('.png')
        to.parent.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(to), (cv2.resize(p, (w, h)) > .5).astype(np.uint8) * 255)
    print(folder, 'done', flush=True)
