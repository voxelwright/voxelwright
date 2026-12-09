# Self-test of the views node and the badge-free wheel finder (#1002), on a synthetic side view drawn here: flat grey
# backdrop (RGB 121, as a generated sheet has), a white body whose very dark wheel wells join each tyre from above, black
# tyres with black rims and no light hub badge, and tyres flattened 4 px at the floor like a loaded tyre. Before #1002 the
# wheel finder read the grey backdrop as car and needed the badge, so it found no wheels here.
# It also holds the closed-body stop (#1002): split.py on a small synthetic body, a subdivided box whose cabin patch is one side, 17% of the
# faces (windows open: must pass) and the same box with a 0.4% patch (windows closed: must stop with the share in its message).
#   python -I selftest.py            (engine/test/car-assembler.mjs runs it when the assembler's venv is present)
import sys, os, json, struct, tempfile, numpy as np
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
def box_glb(path, n=20):
    # a box of 6 faces of n x n quads (2 triangles each), as a minimal GLB (positions + indices); returns the face count
    v, t = [], []
    for ax in range(3):
        for sgn in (0.0, 1.0):
            base = len(v)
            for i in range(n + 1):
                for j in range(n + 1):
                    p = [0.0] * 3; p[ax] = sgn; p[(ax + 1) % 3] = i / n; p[(ax + 2) % 3] = j / n; v.append(p)
            for i in range(n):
                for j in range(n):
                    a = base + i * (n + 1) + j; b, c, d = a + 1, a + n + 1, a + n + 2; t += [[a, b, c], [b, d, c]]
    pos = np.array(v, np.float32); idx = np.array(t, np.uint32).ravel(); bp, bi = pos.tobytes(), idx.tobytes()
    J = {'asset': {'version': '2.0'}, 'buffers': [{'byteLength': len(bp) + len(bi)}],
         'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': len(bp)}, {'buffer': 0, 'byteOffset': len(bp), 'byteLength': len(bi)}],
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3'}, {'bufferView': 1, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}]}
    js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4); body = bp + bi
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body))); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)
    return len(idx) // 3
def closed_body_stop(bad):
    import subprocess
    d = tempfile.mkdtemp(prefix='vw-split-'); MADE.append(d); nf = box_glb(f'{d}/body.glb'); here = os.path.dirname(os.path.abspath(__file__))
    for name, want_stop, share in (('open windows', False, 1 / 6), ('closed windows', True, 0.004)):
        cls = np.zeros(nf, np.uint8); cls[:int(nf * share)] = 1   # the first faces run along one box side: one edge-connected cabin patch
        np.save(f'{d}/cls.npy', cls)
        r = subprocess.run([sys.executable, '-I', '-B', f'{here}/split.py', f'{d}/body.glb', f'{d}/cls.npy', d], capture_output=True, text=True, env={**os.environ, 'CAR_MM': '4600'})
        got = json.load(open(f'{d}/split.json'))['cabin_share']   # written before the stop, so the number is on disk either way
        if want_stop and (r.returncode == 0 or 'closed windows' not in r.stderr or f'{100 * got:.1f}%' not in r.stderr): bad.append(f'split {name}: did not stop, or not with its share (exit {r.returncode}, {r.stderr.strip()[-160:]})')
        elif not want_stop and r.returncode != 0: bad.append(f'split {name}: stopped at share {got}: {r.stderr.strip()[-160:]}')
        else: print(f'  ok   split on {name}: cabin share {got}, ' + ('stopped: ' + r.stderr.strip().splitlines()[-1][:90] if want_stop else 'went on'))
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
    closed_body_stop(bad)
    if bad: print('selftest FAIL\n  ' + '\n  '.join(bad)); sys.exit(1)
    print('selftest pass: grey backdrop made white, two badge-free wheels a side within 1.5 px and 2%, and split stops on a body with closed windows')
if __name__ == '__main__':
    import shutil
    try: main()
    finally:
        for d in MADE: shutil.rmtree(d, ignore_errors=True)
