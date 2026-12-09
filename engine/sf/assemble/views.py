# The `views` node (#1002), the one owner of the reference views' backdrop: whatever the backdrop (white studio, flat grey, a smooth sweep), write the same views with
# the backdrop set to pure white, so every later stage reads one form. The backdrop is what connects to the picture's
# border and stays within a tolerance of its own row's border colour (a sweep shades down the picture). The car is the rest.
# Every later node reads <out dir>, never the source folder.
#   python -I views.py <views dir> <out dir>      -> <out>/{front,left,rear,right}.png, <out>/views.json
import sys, os, json, numpy as np
from PIL import Image
from scipy import ndimage
src, out = sys.argv[1:3]; os.makedirs(out, exist_ok=True); rep = {}
for n in ('front', 'left', 'rear', 'right'):
    im = np.asarray(Image.open(f'{src}/{n}.png').convert('RGB')).astype(np.int16); H, W = im.shape[:2]
    rowbg = np.median(np.concatenate([im[:, :8], im[:, -8:]], 1), 1)[:, None, :]
    edge = np.concatenate([im[:, :8] - rowbg, im[:, -8:] - rowbg], 1)
    tol = max(14.0, float(np.percentile(np.abs(edge).max(2), 99.5)) * 2.0)
    near = np.abs(im - rowbg).max(2) <= tol
    lab, k = ndimage.label(near); border = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]])); border = border[border > 0]
    bg = np.isin(lab, border)
    car = ndimage.binary_fill_holes(~bg); bg = ~car
    o = im.copy(); o[bg] = 255; Image.fromarray(o.astype(np.uint8)).save(f'{out}/{n}.png')
    ys, xs = np.nonzero(car)
    rep[n] = {'backdrop_rgb_median': [int(v) for v in np.median(rowbg[:, 0], 0)], 'tolerance': round(tol, 1), 'car_box_px': [int(xs.min()), int(ys.min()), int(xs.max()), int(ys.max())], 'car_share': round(float(car.mean()), 3)}
json.dump(rep, open(f'{out}/views.json', 'w'), indent=1); print(json.dumps(rep))
