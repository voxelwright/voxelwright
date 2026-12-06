"""SigLIP zero-shot scorer for sf/ref-identity.mjs (#584): which car is in each picture.

stdin: {"model": "google/siglip-base-patch16-224", "labels": ["a photo of a ...", ...], "images": ["/abs/a.png", ...]}
stdout: {"probs": [[p per label, softmax over the labels] per image]}
CPU only. Run it with a python that has torch, transformers, pillow and sentencepiece (the facade-evidence venv, or the
one ref-identity.mjs's --help names).
"""
import json
import sys

import torch
from PIL import Image
from transformers import AutoModel, AutoProcessor


def main():
    req = json.load(sys.stdin)
    name = req["model"]
    processor = AutoProcessor.from_pretrained(name)
    model = AutoModel.from_pretrained(name).eval()
    out = []
    with torch.no_grad():
        text = processor(text=req["labels"], padding="max_length", return_tensors="pt")
        for path in req["images"]:
            image = Image.open(path).convert("RGB")
            inputs = processor(images=image, return_tensors="pt")
            logits = model(**inputs, **text).logits_per_image[0]
            out.append(torch.softmax(logits, dim=-1).tolist())
    json.dump({"probs": out}, sys.stdout)


main()
