# The share of a frame (the HUD's corners left out) at or near white: python3 -I scripts/blown-pixels.py frame.png ..., for the portal glare (#704).
import sys
from PIL import Image
# Share of the picture (HUD corners left out: top 130 px, bottom-left map and bottom-right gauge) at or near white.
for p in sys.argv[1:]:
    im = Image.open(p).convert('RGB'); w, h = im.size; px = im.load()
    n = blown = 0
    for y in range(130, h, 2):
        for x in range(0, w, 2):
            if y > 540 and (x < 270 or x > 1060): continue
            r, g, b = px[x, y]; n += 1
            if min(r, g, b) >= 235: blown += 1
    print(f"{100*blown/n:5.1f}%  {p.split('/')[-1]}")
