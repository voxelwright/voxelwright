# Self-test of the views node and the badge-free wheel finder (#1002), on a synthetic side view drawn here: flat grey
# backdrop (RGB 121, as a generated sheet has), a white body whose very dark wheel wells join each tyre from above, black
# tyres with black rims and no light hub badge, and tyres flattened 4 px at the floor like a loaded tyre. Before #1002 the
# wheel finder read the grey backdrop as car and needed the badge, so it found no wheels here.
#   python -I selftest.py            (engine/test/car-assembler.mjs runs it when the assembler's venv is present)
import sys, os, tempfile, numpy as np
from PIL import Image
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import wheelview
W, H, BG = 1000, 512, 121
HUBS, R_OUT, FLAT, FLOOR = (240, 770), 72, 4, 440   # outline radius 72; hub row = floor - (72 - 4): hub-to-floor radius 68
def side():
    im = np.full((H, W, 3), BG, np.uint8); yy, xx = np.mgrid[:H, :W]; cy = FLOOR - (R_OUT - FLAT)
    im[(xx > 90) & (xx < 910) & (yy > 210) & (yy < FLOOR - 30)] = 238                                     # body down to the sill
    im[(yy > 150) & (yy <= 210) & (xx > 300) & (xx < 720)] = 236                                          # cabin
    for cx in HUBS:
        im[(np.hypot(xx - cx, yy - (cy - 6)) < R_OUT + 14) & (yy < cy + 10) & (yy < FLOOR - 30)] = 8       # the well, joined to the tyre
        im[(np.hypot(xx - cx, yy - cy) < R_OUT) & (yy <= FLOOR)] = 28                                     # tyre, flat at the floor
        im[np.hypot(xx - cx, yy - cy) < 0.65 * R_OUT] = 45                                                # black alloy, no badge
        for t in np.linspace(0, np.pi, 5, endpoint=False):                                                # spokes, dark grey, not enclosed light
            d = np.abs((xx - cx) * np.sin(t) - (yy - cy) * np.cos(t)); im[(d < 3) & (np.hypot(xx - cx, yy - cy) < 0.6 * R_OUT)] = 70
    return im
MADE = []
def main():
    import subprocess
    src = tempfile.mkdtemp(prefix='vw-views-src-'); out = tempfile.mkdtemp(prefix='vw-views-out-'); MADE.extend([src, out]); im = side()
    for n in ('left', 'right', 'front', 'rear'): Image.fromarray(im if n != 'right' else im[:, ::-1].copy()).save(f'{src}/{n}.png')
    subprocess.run([sys.executable, '-I', '-B', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'views.py'), src, out], check=True, capture_output=True)
    a = np.asarray(Image.open(f'{out}/left.png')); assert (a[5, 5] == 255).all() and (a[FLOOR + 30, 500] == 255).all(), 'views: backdrop not white'
    assert (a[300, 500] == 238).all(), 'views: the body changed'
    want = FLOOR - (R_OUT - FLAT); bad = []
    for view, hubs in (('left', HUBS), ('right', sorted(W - 1 - h for h in HUBS))):
        ws = wheelview.measure(f'{out}/{view}.png', 4600)['wheels']
        if len(ws) != 2: bad.append(f'{view}: {len(ws)} wheels, want 2'); continue
        for w, hx in zip(ws, hubs):
            cx, cy = w['centre_px']; r = w['radius_px']
            if abs(cx - hx) > 1.5 or abs(cy - want) > 1.5 or abs(r / (R_OUT - FLAT) - 1) > 0.02:
                bad.append(f'{view}: hub ({cx}, {cy}) r {r}, want ({hx}, {want}) r {R_OUT - FLAT}')
            else: print(f'  ok   {view} wheel at ({cx}, {cy}) r {r} px (drawn ({hx}, {want}) r {R_OUT - FLAT}), hub from {w["hub_from"]}')
    if bad: print('selftest FAIL\n  ' + '\n  '.join(bad)); sys.exit(1)
    print('selftest pass: grey backdrop made white, two badge-free wheels a side within 1.5 px and 2%')
if __name__ == '__main__':
    import shutil
    try: main()
    finally:
        for d in MADE: shutil.rmtree(d, ignore_errors=True)
