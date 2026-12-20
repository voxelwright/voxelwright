# Self-test of the views node and the badge-free wheel finder (#1002), on a synthetic side view drawn here: flat grey
# backdrop (RGB 121, as a generated sheet has), a white body whose very dark wheel wells join each tyre from above, black
# tyres with black rims and no light hub badge, and tyres flattened 4 px at the floor like a loaded tyre. Before #1002 the
# wheel finder read the grey backdrop as car and needed the badge, so it found no wheels here.
# It also holds the closed-body stop (#1002): split.py on a small synthetic body, a subdivided box whose cabin patch is one side, 17% of the
# faces (windows open: must pass) and the same box with a 0.4% patch (windows closed: must stop with the share in its message).
# And the lamp gate (#961): lampgate.py on a synthetic outside node (a flat grid, UV = x and z) with no mask map must FAIL (today's car.glb
# has none), with head lamps at the x = 0 end and tail lamps at the x = 1 end on both sides must PASS, and with the tail lamp on one side only
# must FAIL naming that side.
# And seamgate.verdict (#951): a car whose crease (or gap) readings are lost fails even when the other kind is smooth. And seamgate's floor
# (#951, #976): a perfectly smooth gap of the Rove's shape passes the edge-stray row from exact normals and bilinear maps, and fails it read nearest-texel.
# And normalbake.py (#976): a 16-bit bake draws the high mesh exactly and passes the paint row; the same bake rounded to 8 bits fails it.
# And wells.py on a wide-fendered body (arches found; #1002), and on a body with no arch (a plain stop), the tail-lamp shape row (lampshape.py: a lamp
# with a ring removed fails), and the uncut route's wheels (#1002): wheels_arch.py on synthetic wells, wheelgate_uncut.judge on its record (must pass) and on uncut1's
# borrowed-ratio placement (must fail: tyre 87 to 90 mm under the arch, front and rear tyre bottoms 27 mm apart), and a squared-off SUV flare:
# the arch trace must drop a valance corner beside it, and the placement must pass the gate read at the lip, not the circle top.
#   python -I selftest.py            (engine/test/car-assembler.mjs runs it when the assembler's venv is present)
import sys, os, json, struct, tempfile, subprocess, numpy as np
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
    return write_glb(path, np.array(v, np.float32), np.array(t, np.uint32))
def write_glb(path, pos, idx):
    """A minimal GLB (positions + indices); returns the face count."""
    pos = np.asarray(pos, np.float32); idx = np.asarray(idx, np.uint32).ravel(); bp, bi = pos.tobytes(), idx.tobytes()
    J = {'asset': {'version': '2.0'}, 'buffers': [{'byteLength': len(bp) + len(bi)}],
         'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': len(bp)}, {'buffer': 0, 'byteOffset': len(bp), 'byteLength': len(bi)}],
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3'}, {'bufferView': 1, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}]}
    js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4); body = bp + bi
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body))); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)
    return len(idx) // 3
def wide_fender_body(path, length=4400.0, zlin=(650.0, 350.0, 700.0), liner=600.0, hub=(180.0, 400.0)):
    """A union of 20 mm boxes (x, y, z in mm; x long, +x the front, y up) standing for a wide-fendered car: the skin tucks in toward the sill
    (half-width 650 at the ground to 1000 from 700 up, a straight gradient like the Furia's), a bonnet 600 high ahead of x = 1500, and an open
    wheel arch at x = +-1300 (centre height hub[0], radius hub[1]) whose liner stands at half-width `liner`, 50 mm inboard of the skin at the sill."""
    z0, dz, ytop = zlin; boxes = []
    for x in np.arange(-length / 2, length / 2, 20.0):
        for y in np.arange(0.0, 1100.0, 20.0):
            if x > 1500 and y >= 600: continue
            inside = min(np.hypot(x + 10 - cx, y + 10 - hub[0]) for cx in (-1300.0, 1300.0)) < hub[1]
            zo = liner if inside else z0 + dz * min(y + 10, ytop) / ytop
            boxes.append((x, y, zo))
    b = np.array(boxes); n = len(b); o = np.array([[(i >> 2) & 1, (i >> 1) & 1, i & 1] for i in range(8)], float)
    lo = np.stack([b[:, 0], b[:, 1], -b[:, 2]], 1); sz = np.stack([np.full(n, 20.0), np.full(n, 20.0), 2 * b[:, 2]], 1)
    pos = (lo[:, None, :] + o[None] * sz[:, None, :]).reshape(-1, 3)
    quads = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
    tri = np.array([t for q in quads for t in ((q[0], q[1], q[2]), (q[0], q[2], q[3]))])
    idx = (np.arange(n)[:, None, None] * 8 + tri[None]).reshape(-1, 3)
    return write_glb(path, pos, idx)
def wells_cases(bad):
    # wells.py (#1002): (1) a wide-fendered body whose skirt tucks 100 to 350 mm under its flare found no outer pixel under the arch tops, the lip
    # trace was flat and nanmax of an empty run crashed with a traceback (the Furia). It must now find both arches (centres within 25 mm of
    # +-1300, radius within 40 mm of 400). (2) A body with no arch at all (a box) must stop with a plain message, never a traceback.
    here = os.path.dirname(os.path.abspath(__file__)); d = tempfile.mkdtemp(prefix='vw-wells-'); MADE.append(d); env = {**os.environ, 'CAR_MM': '4400'}
    wide_fender_body(f'{d}/wide.glb'); box_glb(f'{d}/box.glb')
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/wells.py', 'car', f'{d}/wide.glb'], capture_output=True, text=True, env=env, cwd=d)
    if r.returncode != 0: bad.append(f'wells on a wide-fendered body: exit {r.returncode}: {r.stderr.strip()[-200:]}')
    else:
        w = json.load(open(f'{d}/wells/car.json'))['wheels']
        off = {k: (round(v['arch_centre_x_mm'] - (1300 if k.startswith('front') else -1300)), round(v['arch_radius_mm'] - 400)) for k, v in w.items()}
        if any(abs(dx) > 25 or abs(dr) > 40 for dx, dr in off.values()): bad.append(f'wells on a wide-fendered body: arch centre/radius off by {off}')
        else: print(f'  ok   wells finds the arches of a wide-fendered body (centre x, radius off by {off})')
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/wells.py', 'car', f'{d}/box.glb'], capture_output=True, text=True, env=env, cwd=d)
    if r.returncode == 0 or 'Traceback' in r.stderr or 'no wheel arch found' not in r.stderr: bad.append(f'wells on a body with no arch: want a plain stop, got exit {r.returncode}: {r.stderr.strip()[-200:]}')
    else: print('  ok   wells stops on a body with no arch: ' + r.stderr.strip().splitlines()[-1][:100])
def lamp_shape(bad):
    # Registering and sampling a view uses integer pixel centres. Projecting
    # back from either side of a centre must recover the same pixel.
    from types import SimpleNamespace
    import maskgate as MG, cutlamps as CL
    cam = CL.Cam('rear', [1, 1, 10, 10])
    body = SimpleNamespace(views={'rear': (cam, None, None, np.ones(3, bool))})
    points = np.array([[0, .4, -.4], [0, -.4, .4], [0, -.6, .6]])
    _, _, _, iy, ix, _, _ = MG.project_view(body, points, np.tile(cam.t, (3, 1)), 'rear', np.zeros((20, 20)))
    if list(zip(iy, ix)) != [(10, 10), (10, 10), (11, 11)]:
        bad.append(f'projected mask shifted off pixel centres: {iy}, {ix}')
    # lampshape.py (#1002): the tail-lamp shape row. A synthetic rear view, 1000 x 560: a white car on grey, and on each side a tail lamp of TWO red
    # rings (dark inside) side by side, plus a small red reflector low on the bumper. reference_lamps must give each side's two rings filled and
    # drop the reflectors; judge must pass the game lamp equal to it and FAIL one with a ring removed on one side (IoU about 0.5, floor 0.7) and one
    # shifted a ring's width. lampgate (area) would pass the one-ring lamp (a ring is more than 250 cm2); no earlier row saw the missing ring.
    import lampshape as LS
    H_, W_ = 560, 1000; yy, xx = np.mgrid[:H_, :W_]; img = np.full((H_, W_, 3), 130, np.uint8); img[(xx > 200) & (xx < 800) & (yy > 100) & (yy < 470)] = 235
    rings = [(300, 300), (380, 300), (620, 300), (700, 300)]; want = np.zeros((H_, W_), bool)
    for cx, cy in rings:
        d = np.hypot(xx - cx, yy - cy); img[d < 34] = (170, 25, 30); img[d < 20] = (45, 12, 14)   # red ring, dark-red inside it
        want |= d < 34
    for cx in (260, 740): img[(np.abs(xx - cx) < 14) & (np.abs(yy - 440) < 5)] = (200, 30, 30)     # bumper reflectors
    ref = LS.reference_lamps(img); seen = np.asarray(img[..., 0] == 235)
    inter, uni = (ref & want).sum(), (ref | want).sum()
    if inter / uni < 0.9 or ref[435:445, 250:270].any(): bad.append(f'lampshape.reference_lamps: IoU with the drawn rings {inter / uni:.3f}, reflector kept {bool(ref[435:445, 250:270].any())}')
    else: print(f'  ok   lampshape reads the rings of both tail lamps filled ({inter / uni:.3f} of the drawn ones) and drops the reflectors')
    seen = seen | want
    rows, ok = LS.judge(want.copy(), ref, seen)
    if not ok: bad.append(f'lampshape.judge failed the lamp equal to the reference: {rows}')
    # The reference reader groups red paint with red lenses. Even a predicted
    # mask covering exactly that region must not validate a whole red boot.
    painted = img.copy(); painted[seen & ~want] = (170, 25, 30)
    flooded = LS.reference_lamps(painted) & seen
    if LS.judge(flooded, flooded, seen)[1]:
        bad.append('lampshape.judge accepted body paint as a matching pair of lamps')
    one = want.copy(); one[:, :340] = False                                                          # the left lamp loses its outer ring
    rows1, ok1 = LS.judge(one, ref, seen)
    shifted = np.roll(want, 70, axis=1)
    rows2, ok2 = LS.judge(shifted, ref, seen)
    if ok1 or ok2 or rows1['image_right']['iou'] < 0.9: bad.append(f'lampshape.judge: a lamp with a ring removed passed ({rows1}) or a lamp shifted a ring along passed ({rows2})')
    else: print(f'  ok   lampshape.judge passes the matching lamp {[r["iou"] for r in rows.values()]}, fails a lamp with one ring removed {[r["iou"] for r in rows1.values()]} and one shifted {[r["iou"] for r in rows2.values()]}')
def lamp_spill(bad):
    # lampmask.vote_texels (#1002, the tail-lamp spill). A plate of texels seen by a rear camera and a left camera (the cameras of cutlamps.VIEWS,
    # 1 px/mm). The rear key view marks nothing on it and the left key view marks tail lamp all over it. (1) A rear-facing plate tilted 11 deg toward
    # the left camera: the rear sees it square (weight 1) and calls it paint, the left sees a sliver (cos 0.2, weight 0.17) and calls it a lamp. The
    # first pass alone counted only the left (the rear marks nothing near, so no ray was cast for it) and painted a lamp on it: the patrol's deck and
    # spoiler. It must stay paint. (2) A plate facing the left camera only (a lamp wrapped round the corner, the rear cannot see it): the lamp. (3) A
    # plate facing the rear with the rear marking the tail lamp: the lamp, and so is a corner plate (45 deg) the rear marks and the left key leaves paint
    # (a view that sees it no more squarely does not veto; the Furia's head lamps).
    import cutlamps as CL, lampmask as LM
    Hh, Ww = 400, 600; A = (1.0, 1.0, Ww / 2, Hh / 2)
    cams = {'rear': CL.Cam('rear', A), 'left': CL.Cam('left', A)}
    def run(normal, rear_tail, left_tail, second_pass=True):
        n = np.asarray(normal, float); n /= np.linalg.norm(n); a = np.cross(n, [0.0, 1.0, 0.0]); a /= np.linalg.norm(a)
        g = np.arange(-80.0, 81.0, 10.0); pt = np.array([s * a + q * np.array([0.0, 1.0, 0.0]) for s in g for q in g])
        P = np.array([-300 * a - 300 * np.array([0, 1.0, 0]), 300 * a - 300 * np.array([0, 1.0, 0]), 300 * a + 300 * np.array([0, 1.0, 0]), -300 * a + 300 * np.array([0, 1.0, 0])])
        body = CL.Body.__new__(CL.Body); body.scn = CL.scene_of(P, np.array([[0, 1, 2], [0, 2, 3]]))
        zeros = np.zeros((Hh, Ww), np.float32); one = np.ones((Hh, Ww), np.float32)
        masks = {'rear': {c: zeros for c in LM.CLASSES}, 'left': {c: zeros for c in LM.CLASSES}}
        if rear_tail: masks['rear']['tail'] = one
        if left_tail: masks['left']['tail'] = one
        num, den, seen, extra = LM.vote_texels(body.scn, cams, masks, pt, np.tile(n, (len(pt), 1)), second_pass=second_pass)
        return float(((den > 0.05) & (num['tail'] > 0.5 * den)).mean())
    tilt = (-0.98, 0.0, -0.2)                                  # n . rear.t 0.98, n . left.t 0.2
    first, fixed = run(tilt, False, True, second_pass=False), run(tilt, False, True)
    wrap, lamp = run((0.0, 0.0, -1.0), False, True), run((-1.0, 0.0, 0.0), True, False)
    oblique = run((-0.85, 0.0, -0.53), True, False)            # a corner lamp: the rear key marks it, the left key (45 deg, weight 1 as well) leaves it paint
    if first < 0.9: bad.append(f'lampmask.vote_texels: the first pass alone no longer reproduces the spill ({first:.2f} of the sliver plate called lamp, want 1: the test lost its fault)')
    if fixed > 0.05: bad.append(f'lampmask.vote_texels: a texel the rear view sees square and calls paint took the tail lamp from the left view\'s sliver ({fixed:.2f} of the plate)')
    if wrap < 0.9 or lamp < 0.9 or oblique < 0.9: bad.append(f'lampmask.vote_texels: a lamp lost its vote (wrapped round the side {wrap:.2f}, seen square by the rear {lamp:.2f}, a corner lamp one view leaves paint {oblique:.2f}, want 1)')
    if not (fixed <= 0.05 and wrap >= 0.9 and lamp >= 0.9 and oblique >= 0.9 and first >= 0.9): return
    print(f'  ok   lampmask: a deck seen square by the rear and by a left sliver is paint ({fixed:.2f}; the first pass alone said lamp, {first:.2f}), a lamp wrapped round the side ({wrap:.2f}) one the rear sees square ({lamp:.2f}) and a corner lamp the side key leaves paint ({oblique:.2f}) are kept')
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
def lamp_gate(bad):
    import subprocess, io
    import cutlamps as CL, lampmask
    d = tempfile.mkdtemp(prefix='vw-lamps-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); n = 40
    g = np.stack(np.meshgrid(np.linspace(0, 1, n + 1), np.linspace(-0.5, 0.5, n + 1)), -1).reshape(-1, 2)
    pos = np.stack([g[:, 0], np.zeros(len(g)), g[:, 1]], 1); uv = np.stack([g[:, 0], g[:, 1] + 0.5], 1)
    idx = np.array([[i * (n + 1) + j, i * (n + 1) + j + 1, (i + 1) * (n + 1) + j] for i in range(n) for j in range(n)] +
                   [[i * (n + 1) + j + 1, (i + 1) * (n + 1) + j + 1, (i + 1) * (n + 1) + j] for i in range(n) for j in range(n)])
    CL.write_glb(f'{d}/car.glb', [dict(name='outside', pos=pos, nrm=np.tile([0.0, 1, 0], (len(pos), 1)), uv=uv, idx=idx, img_rgb=np.full((8, 8, 3), 200, np.uint8))])
    def gate(path):
        subprocess.run([sys.executable, '-I', '-B', f'{here}/lampgate.py', path, f'{d}/gate.json'], check=True, capture_output=True, env={**os.environ, 'CAR_MM': '4600'}); return json.load(open(f'{d}/gate.json'))
    def masked(name, tail_sides):
        m = np.zeros((64, 64, 4), np.uint8); m[:, :12, 1] = 255                       # head lamp across the x < 0.19 end, both sides
        for rows in tail_sides: m[rows, 52:, 2] = 255                                 # tail lamp at the x > 0.81 end
        buf = io.BytesIO(); Image.fromarray(m, 'RGBA').save(buf, 'PNG'); lampmask.attach_mask(f'{d}/car.glb', f'{d}/{name}.glb', buf.getvalue()); return gate(f'{d}/{name}.glb')
    r = gate(f'{d}/car.glb')
    if r['PASS'] or r['mask_map']: bad.append(f'lampgate: a car with no mask map passed: {r}')
    else: print(f'  ok   lampgate fails a car with no mask map: {r["why"][:60]}')
    r = masked('both', [slice(0, 64)])
    if not r['PASS']: bad.append(f'lampgate: head and tail lamps on both sides failed: {r}')
    else: print(f'  ok   lampgate passes head and tail lamps on both sides: head {r["areas_cm2"]["head"]}')
    r = masked('one', [slice(0, 32)])
    if r['PASS'] or 'tail' not in r['why']: bad.append(f'lampgate: a tail lamp on one side only passed: {r}')
    else: print(f'  ok   lampgate fails a tail lamp on one side only: {r["why"]}')
def uncut_wheels(bad):
    # The uncut route's wheels (#1002): wheels_arch.py places them from the arches (wells.json) alone, and wheelgate_uncut.judge reads each arch's EDGE
    # (here the synthetic edge = arch circle top - 2 mm, as car2nb measured) and must fail the placement uncut1 made with another car's ratios
    # (hub 39 / 45 mm under the arch centre, tyre 346 / 353 mm: 87 to 90 mm under the arch, tyre bottoms 27 mm apart front to rear) and pass this one.
    import subprocess
    import wheelgate_uncut as WG
    d = tempfile.mkdtemp(prefix='vw-wheels-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__))
    arch = {'front': (1375.3, 208.2, 395.7), 'rear': (-1470.6, 196.2, 402.2)}; wells = {'front_is': 'x>0', 'wheels': {}}
    for end, (cx, cy, R) in arch.items():
        for side, lip in (('left', 921.2), ('right', 922.3)):
            wells['wheels'][f'{end}_{side}'] = {'arch_centre_x_mm': cx, 'arch_centre_y_mm': cy, 'arch_radius_mm': R, 'arch_top_y_mm': cy + R, 'lip_plane_outboard_mm': lip,
                                                'usable_depth_upper_disc_mm': {'p10': 346.6, 'median': 352.7, 'p90': 352.8}}
    json.dump(wells, open(f'{d}/wells.json', 'w'))
    subprocess.run([sys.executable, '-I', '-B', f'{here}/wheels_arch.py', f'{d}/wells.json', f'{d}/wheels.json'], check=True, capture_output=True)
    mine = json.load(open(f'{d}/wheels.json'))['wheels']; edge = {k: v['arch_centre_y_mm'] + v['arch_radius_mm'] - 2 for k, v in wells['wheels'].items()}
    borrowed = {k: {'radius_mm': {'default': r}, 'default_centre_x_mm': w['arch_centre_x_mm'], 'default_centre_y_mm': y} for (k, w), r, y in
                zip(wells['wheels'].items(), (346.2, 346.2, 353.0, 353.0), (169.1, 169.1, 151.0, 151.0))}
    rows, car, ok = WG.judge(mine, wells, edge)
    if not ok: bad.append(f'wheelgate_uncut: the arch placement failed its own gate: {rows} {car}')
    else: print(f'  ok   wheelgate_uncut passes the arch placement: top gap {[r_["top_gap_mm"]["value"] for r_ in rows.values()]} mm, tyre bottoms {car["ground_spread_mm"]["value"]} mm apart')
    rows, car, ok = WG.judge(borrowed, wells, edge)
    if ok or rows['front_left']['top_gap_mm']['pass'] or car['ground_spread_mm']['pass']: bad.append(f'wheelgate_uncut: the borrowed-ratio placement passed: {rows} {car}')
    else: print(f'  ok   wheelgate_uncut fails the borrowed-ratio placement: top gap {[r_["top_gap_mm"]["value"] for r_ in rows.values()]} mm, tyre bottoms {car["ground_spread_mm"]["value"]} mm apart')
    through = {k: {**v, 'radius_mm': {'default': v['radius_mm']['default'] + 40}} for k, v in mine.items()}
    if WG.judge(through, wells, edge)[2]: bad.append('wheelgate_uncut: a tyre 40 mm through the arch passed')
    else: print('  ok   wheelgate_uncut fails a tyre 40 mm larger (through the arch)')
def squared_flare(bad):
    # A squared-off SUV flare (#1002, the Rove's second body): (1) wells.arch_run must keep the arch's own hump and drop the rear valance
    # corner that stands over sill + 40 mm and joins it through a dip (the longest raised run took it and the fit came out R 469, 37 mm rearward);
    # (2) wheels_arch.py on the Rove's arches (circle top 24 / 21 mm over the flat lip) must pass wheelgate_uncut.judge read at the LIP:
    # pinning the hub to the circle centre put the front tyre 8.6 mm through the arch, the rear 71 mm under it, tyre bottoms 45 mm apart.
    import subprocess, wells as WL
    import wheelgate_uncut as WG
    x = np.arange(-2150.0, -600.0, 2.0); sill = 130.0; cx_true = -1350.0
    hump = np.clip(590.0 - np.maximum(np.abs(x - cx_true) - 220.0, 0) * 2.6, sill, None)        # flat top 440 mm long, straight sides
    yb = np.where(x < -1729, 176.0 + np.maximum(-1760 - x, 0) * 1.45, hump)                       # behind the arch: a dip at 176 (over sill + 40), then the valance corner
    yb[x < -1950] = np.nan                                                                          # past the bumper: no outer skin (as the Rove's trace)
    run = WL.arch_run(yb, sill); xs, ys = x[run], yb[run]
    A = np.stack([xs, ys, np.ones_like(xs)], 1); fx = np.linalg.lstsq(A, xs ** 2 + ys ** 2, rcond=None)[0][0] / 2   # wells.py's circle fit, centre x
    if xs.min() < -1790 or abs(fx - cx_true) > 15: bad.append(f'wells.arch_run: run {xs.min():.0f}..{xs.max():.0f}, fit centre {fx:.0f} (true {cx_true}): took the valance corner')
    else: print(f'  ok   wells.arch_run keeps the hump {xs.min():.0f}..{xs.max():.0f} mm (fit centre {fx:.0f}, true {cx_true:.0f}) and drops the valance corner')
    # Flat lower front-bumper shelf sitting > sill + 40 mm ahead of a circular front arch (#1970):
    # without trimming the flat horizontal shelf below mid-arch height, arch_run walked onto the bumper overhang
    # and pulled the front circle fit from R ~370 mm to R > 450 mm.
    xf = np.arange(600.0, 2150.0, 2.0); sill_f = 10.0; cx_f = 1310.0; cy_f = 140.0; R_f = 370.0
    dx_f = np.abs(xf - cx_f)
    circ = np.where(dx_f < R_f, cy_f + np.sqrt(np.maximum(R_f ** 2 - dx_f ** 2, 0.0)), sill_f)
    yb_f = np.where(xf > cx_f + R_f - 5.0, 88.0, circ)
    yb_f[xf > 1900.0] = 210.0
    run_f = WL.arch_run(yb_f, sill_f); xsf, ysf = xf[run_f], yb_f[run_f]
    Af = np.stack([xsf, ysf, np.ones_like(xsf)], 1); cf = np.linalg.lstsq(Af, xsf ** 2 + ysf ** 2, rcond=None)[0]
    fxf, fyf = cf[0] / 2, cf[1] / 2; Rf = float(np.sqrt(cf[2] + fxf ** 2 + fyf ** 2))
    if xsf.max() > 1750 or abs(Rf - R_f) > 25 or abs(fxf - cx_f) > 15:
        bad.append(f'wells.arch_run flat bumper shelf: run {xsf.min():.0f}..{xsf.max():.0f}, fit cx={fxf:.0f} R={Rf:.0f} (true {cx_f:.0f}, {R_f:.0f})')
    else:
        print(f'  ok   wells.arch_run drops a flat front bumper shelf ({xsf.min():.0f}..{xsf.max():.0f} mm, fit cx={fxf:.0f} R={Rf:.0f})')
    d = tempfile.mkdtemp(prefix='vw-flare-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__))
    arch = {'front': (1422.9, 206.3, 417.3, 600.0), 'rear': (-1353.2, 179.4, 427.9, 586.0)}; wl = {'front_is': 'x>0', 'wheels': {}}
    for end, (cx, cy, R, e) in arch.items():
        for side in ('left', 'right'):
            wl['wheels'][f'{end}_{side}'] = {'arch_centre_x_mm': cx, 'arch_centre_y_mm': cy, 'arch_radius_mm': R, 'arch_top_y_mm': cy + R, 'arch_edge_y_mm': e,
                                             'lip_plane_outboard_mm': 910.0, 'usable_depth_upper_disc_mm': {'p10': 308.1, 'median': 325.0, 'p90': 332.9}}
    json.dump(wl, open(f'{d}/wells.json', 'w'))
    subprocess.run([sys.executable, '-I', '-B', f'{here}/wheels_arch.py', f'{d}/wells.json', f'{d}/wheels.json'], check=True, capture_output=True)
    mine = json.load(open(f'{d}/wheels.json'))['wheels']
    rows, car, ok = WG.judge(mine, wl, {k: v['arch_edge_y_mm'] for k, v in wl['wheels'].items()})
    if not ok: bad.append(f'wheels_arch: the squared flare failed the gate at the lip: {rows} {car}')
    else: print(f'  ok   wheels_arch on a squared flare: top gap {[r_["top_gap_mm"]["value"] for r_ in rows.values()]} mm, tyre bottoms {car["ground_spread_mm"]["value"]} mm apart')
def panel_glb(path, tilt_deg, crumple_deg=0.0, nx=40, ny=14, sphere=4.0, flat_normals=False):
    # a gently curved panel (a sphere patch, radius 18 m, so its normal turns 0.003 deg/mm: a flat door), 4.6 m long, vertex normals analytic, UV planar,
    # one paint-white colour texture and a normal map holding a slow tilt of at most tilt_deg along u (0: flat). Stored 8 bit: the tilt steps in whole codes.
    import io
    R = sphere; v, n, uv, t = [], [], [], []; rng = np.random.default_rng(5)   # flat_normals: every vertex normal (0, 0, -1), a coarse low mesh's
    # crumple_deg: a dark panel (the patrol's black paint) with a pale band at its end, its vertex normals carrying the generator's crumple: lumps a
    # few cm across plus per-vertex noise, about crumple_deg each. No normal map then: the vertex normals are what is measured.
    waves = [(rng.uniform(15, 45), rng.uniform(15, 45), rng.uniform(0, 6.3), rng.uniform(0, 6.3)) for _ in range(6)]
    for j in range(ny + 1):
        for i in range(nx + 1):
            x, y = -0.5 + i / nx, 0.05 + 0.25 * j / ny; z = -(R - np.sqrt(R * R - x * x - (y - 0.17) ** 2)); nn = np.array([x / R, (y - 0.17) / R, -1.0]); nn /= np.linalg.norm(nn)
            if crumple_deg:
                ax = sum(np.sin(kx * x + ph) for kx, _, ph, _ in waves) / 6 + rng.normal(0, 0.5); ay = sum(np.sin(ky * y + q) for _, ky, _, q in waves) / 6 + rng.normal(0, 0.5)
                nn = nn + np.radians(crumple_deg) * np.array([ax, ay, 0.0]); nn /= np.linalg.norm(nn)
            if flat_normals: nn = np.array([0.0, 0.0, -1.0])
            v.append([x, y, z]); n.append(nn); uv.append([i / nx, 1 - j / ny])
    for j in range(ny):
        for i in range(nx):
            a = j * (nx + 1) + i; t += [[a, a + nx + 1, a + 1], [a + 1, a + nx + 1, a + nx + 2]]
    pos, nrm, uvs = (np.array(a, np.float32) for a in (v, n, uv)); idx = np.array(t, np.uint32).ravel()
    S = 256; u = (np.arange(S) + 0.5) / S; tilt = np.radians(tilt_deg) * np.sin(2 * np.pi * u * 2.3)[None, :].repeat(S, 0)
    nm = np.stack([0.5 + 0.5 * np.sin(tilt), np.full((S, S), 0.5), 0.5 + 0.5 * np.cos(tilt)], -1); nm = (np.clip(np.round(nm * 255), 0, 255)).astype(np.uint8)
    png = lambda a: (lambda b: (Image.fromarray(a).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    col = np.full((8, 8, 3), (209, 209, 207), np.uint8)
    if crumple_deg: col[:] = (14, 14, 15); col[:, 6:] = (235, 235, 232)   # dark paint, a pale band at u over 0.75
    imgs = [png(col), png(nm)]
    blobs = [pos.tobytes(), nrm.tobytes(), uvs.tobytes(), idx.tobytes()] + imgs; views, off = [], 0
    for b in blobs: views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)}); off += len(b) + (-len(b) % 4)
    body = b''.join(b + b'\0' * (-len(b) % 4) for b in blobs)
    J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}], 'buffers': [{'byteLength': len(body)}], 'bufferViews': views,
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                       {'bufferView': 1, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3'}, {'bufferView': 2, 'componentType': 5126, 'count': len(pos), 'type': 'VEC2'},
                       {'bufferView': 3, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
         'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}, 'metallicFactor': 0, 'roughnessFactor': 0.35}, **({} if crumple_deg else {'normalTexture': {'index': 1}}), 'doubleSided': True}],
         'textures': [{'source': 0}, {'source': 1}], 'images': [{'bufferView': 4, 'mimeType': 'image/png'}, {'bufferView': 5, 'mimeType': 'image/png'}]}
    js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body))); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)
def normal_bake(bad):
    # #976: the car's normal map is normalbake.py's bake of the high geometry, decoded as the game decodes it. A sphere patch (radius 10 m, 46 m at car scale: its normal
    # turns 3 deg across the panel) drawn by a coarse low panel with flat vertex normals, so the map carries all of the turn. Baked at 16 bits the
    # car must draw what the high mesh draws (shading normals within 0.1 deg, paint row passing); the same bake rounded to 8 bits must step (0.45 deg a
    # code) and fail the paint row. And png16 must read back what it wrote, bit for bit.
    import subprocess, io, glbx, glbw, png16
    d = tempfile.mkdtemp(prefix='vw-normalbake-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '4600'}
    a = np.random.default_rng(1).integers(0, 65536, (37, 53, 3)).astype(np.uint16)
    enc = png16.write(a)
    import zlib
    for block in [31, 32, 2048]:
        raw = memoryview(a).cast('B')[:2048]
        if zlib.decompress(png16.compress(raw, block)) != raw:
            bad.append('parallel 16-bit deflate block broke the PNG stream')
    if png16.is16(b'\x89PNG\r\n\x1a\nshort') or not (png16.is16(enc) and np.array_equal(png16.read(enc), a)):
        bad.append('png16 does not read back what it wrote or failed short-buffer guard'); return
    pil8 = np.asarray(Image.open(io.BytesIO(enc)).convert('RGB'))
    if not np.array_equal(pil8, (a >> 8).astype(np.uint8)):
        bad.append('png16 output does not match Pillow 8-bit decode (a >> 8)'); return
    panel_glb(f'{d}/high.glb', 0, nx=240, ny=60, sphere=10.0); panel_glb(f'{d}/low.glb', 0, nx=6, ny=2, sphere=10.0, flat_normals=True)
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/normalbake.py', f'{d}/low.glb', f'{d}/high.glb', f'{d}/baked.glb'], capture_output=True, text=True, env=env)
    if r.returncode: bad.append(f'normalbake on a sphere patch exited {r.returncode}: {r.stderr[-400:]}'); return
    J, B = glbw.load(f'{d}/baked.glb'); nm = next(p for p in glbx.read(f'{d}/baked.glb') if p.get('nmap') is not None)['nmap']
    q = (lambda b: (Image.fromarray(np.round(nm * 255).astype(np.uint8)).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    glbw.save(f'{d}/baked8.glb', J, B, {J['images'][J['textures'][J['materials'][0]['normalTexture']['index']]['source']]['bufferView']: q})
    def zebra(glb, tag, *extra):
        subprocess.run([sys.executable, '-I', '-B', f'{here}/zebra.py', glb, tag, d, '--views', 'side', *extra], capture_output=True, text=True, env=env, check=True)
        return json.load(open(f'{d}/zebra-{tag}.json'))['views']['side']['paint'], np.load(f'{d}/n-{tag}-side.npz')
    (zh, nh), (z16, n16), (z8, n8) = zebra(f'{d}/high.glb', 'high', '--no-nmap'), zebra(f'{d}/baked.glb', 'b16'), zebra(f'{d}/baked8.glb', 'b8')
    m = nh['paint'] & n16['paint'] & n8['paint']
    def err(n):   # atan2(|a x b|, a . b): zebra keeps N as float16, whose arccos of a dot product near 1 reads 1.8 deg on equal normals
        a, b = nh['N'][m].astype(np.float64), n['N'][m].astype(np.float64)
        return float(np.percentile(np.degrees(np.arctan2(np.linalg.norm(np.cross(a, b), axis=-1), (a * b).sum(-1))), 99))
    e16, e8 = err(n16), err(n8)
    ok16 = e16 < 0.1 and z16['edge_mm_p95'] is not None and z16['edge_mm_p95'] <= 15
    ok8 = z8['edge_mm_p95'] is not None and z8['edge_mm_p95'] > 15
    diag_ok = (zh.get('region_m2', 0) > 0 and 0 < zh.get('measured_share', 0) <= 1.0 and zh.get('turn_36mm_p95_deg') is not None)
    if not (ok16 and ok8 and diag_ok): bad.append(f'normal bake: 16-bit p99 {e16:.3f} deg from the high mesh, paint row {z16["edge_mm_p95"]} mm (want < 0.1 deg, <= 15); 8-bit {e8:.3f} deg, paint row {z8["edge_mm_p95"]} mm (want over 15); diag_ok={diag_ok}')
    else: print(f'  ok   normal bake of a sphere patch onto a flat-normal panel: 16-bit within {e16:.3f} deg of the high mesh (p99), paint row {z16["edge_mm_p95"]} mm; rounded to 8 bits {e8:.3f} deg, {z8["edge_mm_p95"]} mm fails; png16 round trip + Pillow exact')
    # A high mesh whose normals never agree with the car's is not its source: the bake must stop and name both files (#2098: it died of a NameError
    # while building that message), and write no map.
    J, B = glbw.load(f'{d}/high.glb'); view = J['accessors'][J['meshes'][0]['primitives'][0]['attributes']['NORMAL']]['bufferView']
    o, size = J['bufferViews'][view].get('byteOffset', 0), J['bufferViews'][view]['byteLength']
    glbw.save(f'{d}/wrong.glb', J, B, {view: (-np.frombuffer(B, np.float32, size // 4, o)).tobytes()})
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/normalbake.py', f'{d}/low.glb', f'{d}/wrong.glb', f'{d}/refused.glb'], capture_output=True, text=True, env=env)
    if r.returncode == 0 or os.path.exists(f'{d}/refused.glb') or f'{d}/wrong.glb is not the source of {d}/low.glb' not in r.stderr:
        bad.append(f'normal bake from the wrong high mesh exited {r.returncode} without naming both files: {r.stderr.strip()[-300:]}')
    else: print('  ok   normal bake from the wrong high mesh stops, names both files and writes no map')
    # Non-orthonormal / mirrored-UV / partial-coverage / sharp-crease / singular-frame bake check (#976 review)
    import open3d as o3d, normalbake as NB, frames as FR
    pos = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]], np.float64)
    idx = np.array([[0, 1, 2], [1, 3, 2]], np.int64)
    # Skewed/non-constant vertex normals and mirrored + inset UVs [0.15..0.85] so solve(M, Hn), w=-1 handedness, and gutter fill all run
    lnrm = NB.unit(np.array([[0.3, -0.2, 1.0], [-0.4, 0.3, 1.0], [0.2, 0.4, 1.0], [-0.2, -0.3, 1.0]], np.float64))
    luv = np.array([[0.85, 0.15], [0.15, 0.25], [0.75, 0.85], [0.15, 0.85]], np.float64)   # mirrored U + skewed V, 15% gutter
    # High mesh: 64x64 grid over [0,1]^2 with a 25 deg crease across x=0.5 so adaptive supersampling triggers
    gx, gy = np.meshgrid(np.linspace(0, 1, 65), np.linspace(0, 1, 65))
    hpos = np.stack([gx.ravel(), gy.ravel(), np.zeros(65 * 65)], 1).astype(np.float32)
    hidx = np.array([[j * 65 + i, j * 65 + i + 1, (j + 1) * 65 + i] for j in range(64) for i in range(64)] +
                    [[j * 65 + i + 1, (j + 1) * 65 + i + 1, (j + 1) * 65 + i] for j in range(64) for i in range(64)], np.int64)
    hnrm = NB.unit(np.stack([np.where(gx.ravel() < 0.5, -0.22, 0.22), np.full(65 * 65, 0.1), np.ones(65 * 65)], 1).astype(np.float32))
    hs = o3d.t.geometry.RaycastingScene(); hs.add_triangles(o3d.core.Tensor(hpos), o3d.core.Tensor(hidx.astype(np.uint32)))
    T, Bt = FR.vertex_frames(pos, lnrm, luv, idx)
    img, cov, miss, share = NB.bake(dict(pos=pos, nrm=lnrm, uv=luv, idx=idx), T, Bt, hs, hnrm[hidx], 64, 64)
    if cov.all() or share <= 0 or not np.isfinite(img).all():
        bad.append(f'normal bake non-trivial test: cov.all()={cov.all()}, share={share}, finite={np.isfinite(img).all()}')
    else:
        # Check interior non-seam texel decodes back to target high normal within 0.05 deg, and gutter copies nearest covered texel (not flat (0,0,1))
        py_, px_ = 32, 19; tn = img[py_, px_]
        us = o3d.t.geometry.RaycastingScene(); us.add_triangles(o3d.core.Tensor(np.c_[luv, np.zeros(4)].astype(np.float32)), o3d.core.Tensor(idx.astype(np.uint32)))
        rr = us.cast_rays(o3d.core.Tensor(np.array([[(px_ + 0.5) / 64, (py_ + 0.5) / 64, 1, 0, 0, -1]], np.float32)))
        fid = int(rr['primitive_ids'].numpy()[0]); bb = rr['primitive_uvs'].numpy()[0]; bw = np.array([1 - bb[0] - bb[1], bb[0], bb[1]])
        tri = idx[fid]; ti = (T[tri] * bw[:, None]).sum(0); bi = (Bt[tri] * bw[:, None]).sum(0); ni = (lnrm[tri] * bw[:, None]).sum(0)
        dec = ti * tn[0] + bi * tn[1] + ni * tn[2]; dec /= np.linalg.norm(dec)
        xw = (pos[tri, 0] * bw).sum(); want_n = np.array([-0.22 if xw < 0.5 else 0.22, 0.1, 1.0]); want_n /= np.linalg.norm(want_n)
        ang_err = float(np.degrees(np.arctan2(np.linalg.norm(np.cross(dec, want_n)), np.dot(dec, want_n))))
        gutter_ok = np.linalg.norm(img[0, 0] - np.array([0, 0, 1])) > 0.05
        # Singular frame check (#976 review): B flips sign across a mirrored seam so |B| -> 0 while staying orthogonal to T and N;
        # after 16-bit quantisation, decoding must stay within 0.5 deg of the 5.7 deg tilted source normal (old scaled det test gave 45.3 deg).
        pos_q = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]], np.float64)
        idx_q = np.array([[0, 1, 2], [1, 3, 2]], np.int64)
        uv_q = np.array([[0.0, 0.0], [1.0, 0.0], [0.0, 1.0], [1.0, 1.0]], np.float64)
        n_q = np.tile(np.array([0.0, 0.0, 1.0]), (4, 1))
        T_q = np.tile(np.array([1.0, 0.0, 0.0]), (4, 1))
        B_q = np.array([[0.0, 1.0, 0.0], [0.0, -1.0, 0.0], [0.0, 1.0, 0.0], [0.0, -1.0, 0.0]])   # cancels along x=0.5!
        want_s = np.array([0.1, 0.0, 1.0]); want_s /= np.linalg.norm(want_s)   # 5.7 deg in span(T, N)
        hs_s = o3d.t.geometry.RaycastingScene(); hs_s.add_triangles(o3d.core.Tensor(pos_q.astype(np.float32)), o3d.core.Tensor(idx_q.astype(np.uint32)))
        img_s, _, _, _ = NB.bake(dict(pos=pos_q, nrm=n_q, uv=uv_q, idx=idx_q), T_q, B_q, hs_s, np.tile(want_s.astype(np.float32), (2, 3, 1)), 4, 4)
        q16 = np.round((img_s * 0.5 + 0.5) * 65535).astype(np.uint16)
        dec_tn = (q16.astype(np.float64) / 65535.0) * 2.0 - 1.0
        # Decode at texel (1, 1) and (2, 1) near the B=0 seam using the interpolated (T, B, N)
        max_sing_err = 0.0
        for py_s in range(4):
            for px_s in range(4):
                ux, uy = (px_s + 0.5) / 4.0, (py_s + 0.5) / 4.0
                bi_s = np.array([0.0, 1.0 - 2.0 * ux, 0.0])
                tn_s = dec_tn[py_s, px_s]
                dv = np.array([1.0, 0.0, 0.0]) * tn_s[0] + bi_s * tn_s[1] + np.array([0.0, 0.0, 1.0]) * tn_s[2]
                dv /= np.linalg.norm(dv)
                max_sing_err = max(max_sing_err, float(np.degrees(np.arctan2(np.linalg.norm(np.cross(dv, want_s)), np.dot(dv, want_s)))))
        # Disconnected UV charts 0.1 texel apart must never mix during supersampling (#976 review)
        pos_c = np.array([[0,0,0],[1,0,0],[0,1,0],[1,1,0], [2,0,0],[3,0,0],[2,1,0],[3,1,0]], np.float64)
        idx_c = np.array([[0,1,2],[1,3,2], [4,5,6],[5,7,6]], np.int64)
        uv_c = np.array([[0.0,0.0],[0.495,0.0],[0.0,1.0],[0.495,1.0], [0.505,0.0],[1.0,0.0],[0.505,1.0],[1.0,1.0]], np.float64)
        n_c = np.tile(np.array([0.0, 0.0, 1.0]), (8, 1))
        T_c, B_c = FR.vertex_frames(pos_c, n_c, uv_c, idx_c)
        hn_c = np.zeros((4, 3, 3), np.float32); hn_c[:2] = np.array([0.0, 0.0, 1.0], np.float32); hn_c[2:] = np.array([0.8, 0.0, 0.6], np.float32)
        hs_c = o3d.t.geometry.RaycastingScene(); hs_c.add_triangles(o3d.core.Tensor(pos_c.astype(np.float32)), o3d.core.Tensor(idx_c.astype(np.uint32)))
        img_c, _, _, _ = NB.bake(dict(pos=pos_c, nrm=n_c, uv=uv_c, idx=idx_c), T_c, B_c, hs_c, hn_c, 16, 16)
        chart_err = float(np.degrees(np.arccos(np.clip(img_c[8, 7, 2], -1, 1))))   # right edge of chart 0 (x=7) beside chart 1 (x=8)
        # png16 integrity check: truncated IEND and corrupted CRC must raise ValueError (#976 review)
        import png16 as P16
        good_png = P16.write(q16)
        trunc_ok = crc_ok = False
        try: P16.read(good_png[:-12])
        except ValueError: trunc_ok = True
        bad_crc = bytearray(good_png); bad_crc[-1] ^= 0xff
        try: P16.read(bytes(bad_crc))
        except ValueError: crc_ok = True
        if ang_err > 0.05 or not gutter_ok or not np.isfinite(img_s).all() or max_sing_err > 0.5 or chart_err > 0.1 or not (trunc_ok and crc_ok):
            bad.append(f'normal bake non-trivial test: decode err {ang_err:.3f} deg, gutter_ok={gutter_ok}, sing_err={max_sing_err:.2f} deg, chart_err={chart_err:.2f} deg, png16 trunc={trunc_ok} crc={crc_ok}')
        else: print(f'  ok   normal bake mirrored/skewed frame decodes within {ang_err:.4f} deg, supersampled {share:.1%}, gutter filled, singular seam {max_sing_err:.3f} deg, chart isolation {chart_err:.3f} deg, png16 CRC/IEND checked')
def paint_over_source(bad):
    # #976: gate_uncut.py's paint and glass reflection rows, on the Rove's measured readings (stripe-edge p95, mm, side / front34):
    # the 15 mm limit passed the 8-bit paint car (11.9 / 14.0), which adds 6.5 mm over the faired source (5.4 / 13.8) and must fail;
    # the 16-bit bake (paint 5.4 / 13.7, glass 18.3 / 11.2 vs source 15.8 / 11.1) stays within a zebra pixel on both and must pass;
    # 8-bit glass (64.0 / 25.8) and heuristic glass (no maskTexture) must fail.
    import subprocess
    d = tempfile.mkdtemp(prefix='vw-paintsrc-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__))
    zj = lambda ps, pf, gs=18.3, gf=11.2, gsrc='mask': {
        'limit_edge_mm_p95': 15.0, 'glass_source': gsrc,
        'views': {'side': {'mm_per_px': 2.84, 'paint': {'edge_mm_p95': ps, 'measured_m2': 1.1}, 'glass': {'edge_mm_p95': gs, 'measured_m2': 0.34}},
                  'front34': {'mm_per_px': 3.81, 'paint': {'edge_mm_p95': pf, 'measured_m2': 1.5}, 'glass': {'edge_mm_p95': gf, 'measured_m2': 1.03}}}}
    for name, js in (('maskgate', {'PASS': True, 'why': '', 'glass_rows': {}}), ('lampgate', {'PASS': True, 'why': ''}), ('wheelgate', {'pass': True}),
                     ('crease', {'pass_at_0.8': {'car': True}, 'min_share_of_ref': {'car': 0.9}}),
                     ('source', zj(5.4, 13.8, 15.8, 11.1, 'from')),
                     ('before', zj(11.9, 14.0, 64.0, 25.8, 'mask')),
                     ('baked', zj(5.4, 13.7, 18.3, 11.2, 'mask')),
                     ('null_edge', zj(None, 13.7, 18.3, None, 'mask')),
                     ('heur_glass', zj(5.4, 13.7, 18.3, 11.2, 'heuristic')),
                     ('lost_view', {'limit_edge_mm_p95': 15.0, 'glass_source': 'mask',
                                    'views': {'side': {'mm_per_px': 2.84, 'paint': {'edge_mm_p95': 5.4, 'measured_m2': 1.1}, 'glass': {'edge_mm_p95': 18.3, 'measured_m2': 0.34}},
                                              'front34': {'mm_per_px': 3.81, 'paint': {'edge_mm_p95': 99.0, 'measured_m2': 0.049}, 'glass': {'edge_mm_p95': 99.0, 'measured_m2': 0.049}}}}),
                     ('dropped_view', {'limit_edge_mm_p95': 15.0, 'glass_source': 'mask',
                                       'views': {'side': {'mm_per_px': 2.84, 'paint': {'edge_mm_p95': 5.4, 'measured_m2': 1.1}, 'glass': {'edge_mm_p95': 18.3, 'measured_m2': 0.34}}}})):
        json.dump(js, open(f'{d}/{name}.json', 'w'))
    for tag, want_p, want_g in (('before', False, False), ('baked', True, True), ('null_edge', False, False), ('heur_glass', True, False), ('lost_view', False, False), ('dropped_view', False, False)):
        subprocess.run([sys.executable, '-I', '-B', f'{here}/gate_uncut.py', f'{d}/maskgate.json', f'{d}/lampgate.json', f'{d}/wheelgate.json', f'{d}/{tag}.json',
                        f'{d}/crease.json', f'{d}/gate-{tag}.json', '--source-zebra', f'{d}/source.json'], check=True, capture_output=True)
        rows = json.load(open(f'{d}/gate-{tag}.json'))['rows']
        rp, rg = rows['paint_reflection'], rows['glass_reflection']
        if rp['pass'] != want_p or rg['pass'] != want_g:
            bad.append(f'reflection rows over the source, {tag}: paint={rp} (want {want_p}), glass={rg} (want {want_g})')
        else: print(f'  ok   reflection rows over the source, {tag}: paint adds {rp["added_over_source_mm"]} mm ({"pass" if want_p else "fail"}), glass adds {rg["added_over_source_mm"]} mm ({rg["glass_source"]}, {"pass" if want_g else "fail"})')

def part_maps(bad):
    # #2004: the part maps store distances, paint ends where a part begins, the source paint's colour outside every part is paint, and the
    # paint gate fails a car that leaves it unmarked.
    import partmaps as PM, paintgate
    on = np.ones((200, 200), bool); yy, xx = np.mgrid[:200, :200]; mpp = 1.8
    d = PM.distance(np.hypot(xx - 100, yy - 100) < 40, on, mpp)                      # a lamp of 72 mm radius
    got = [float(d[100, 100 + r]) for r in (30, 40, 50)]
    if not (abs(got[0] - 18) < 3 and abs(got[1]) < 2.5 and abs(got[2] + 18) < 3): bad.append(f'partmaps distance: {got} mm at 30, 40, 50 px from a 40 px disc')
    # five texels: the body; the lamp's inside; 4 mm outside the lamp; the same in shadow that the outline did not call paint; black trim
    D = {c: np.full(5, -120.) for c in PM.PARTS}; D['tail'] = np.array([-120., 12, -4, -4, -120]); D['paint'] = np.array([16., 16, 16, -16, -16])
    own = np.array([1., 1, 1, 1, 0]); chroma = np.array([150., 150, 150, 150, 2]); blind = np.zeros(5, bool)
    paint, _ = PM.paint_distance(D, own, chroma, np.array([0., .4, 1.]), blind)
    if not (paint[0] > 6 and paint[1] <= -11 and abs(paint[2] - 4) < 1e-6 and abs(paint[3] - 4) < 1e-6 and paint[4] < -6):
        bad.append(f'partmaps paint distance: {np.round(paint, 1).tolist()}')
    # a tail lamp of 40 texels, 3 of them paint-coloured near its outline and 1 deep inside: only the rim ones go to paint; on a car whose
    # lamp is the paint's colour, none do
    tail = np.full(40, 12.); tail[:3] = 3.; hue = np.zeros(40); hue[:4] = 1.; chroma = np.full(40, 150.)
    D = {c: np.full(40, -120.) for c in PM.PARTS}; D['tail'] = tail.copy(); PM.lamp_rims(D, hue, chroma)
    same = {c: np.full(40, -120.) for c in PM.PARTS}; same['tail'] = tail.copy(); PM.lamp_rims(same, np.ones(40), chroma)
    if not ((D['tail'][:3] < 0).all() and (D['tail'][3:] == 12).all() and (same['tail'] == tail).all()): bad.append(f"partmaps lamp rim: {D['tail'][:5].tolist()} {same['tail'][:5].tolist()}")
    old = np.array([[0., .63, 0., .12], [1., .35, 0., 1.], [0., .78, .96, 0.]])
    new = PM.remap_material(old, np.array([1., 0., 1.]), np.array([False, True, False]))
    if not (np.allclose(new[0], PM.PAINT) and np.allclose(new[1], PM.LENS) and np.allclose(new[2], [.78, .96, 0.])): bad.append(f'partmaps material remap: {new.round(2).tolist()}')
    # Regression (#2007 review): resizing an RGBA material map with clearcoat=0 (e.g. grille [0, 198, 245, 0]) must NOT premultiply RGB by alpha.
    from PIL import Image
    grille_img = Image.fromarray(np.tile(np.array([0, 198, 245, 0], np.uint8), (4, 4, 1)), 'RGBA')
    resized = PM.resize_rgba(grille_img, 8)
    if not np.allclose(resized[0, 0], [0, 198, 245, 0]): bad.append(f'partmaps resize_rgba premultiplied alpha=0 grille: {resized[0, 0].tolist()}')
    try: paintgate.selftest()
    except AssertionError as e: bad.append(f'paintgate: {e}')
    # #2097: shadowed-paint rescue (chroma=32 matching mode -> paint > 0; neutral dark trim chroma=8 -> <= -REACH_MM)
    D_sh = {c: np.full(2, -120.) for c in PM.PARTS}; D_sh['paint'] = np.array([-16., -16.])
    p_sh, _ = PM.paint_distance(D_sh, np.array([1.0, 0.0]), np.array([32.0, 8.0]), np.array([0., .4, 1.]), np.zeros(2, bool))
    if not (p_sh[0] > 0 and p_sh[1] <= -PM.REACH_MM):
        bad.append(f'partmaps shadowed paint rescue: got {np.round(p_sh, 2).tolist()}, want [>0, <=-{PM.REACH_MM}]')
    # #2097: clean_glass_distance drops UV specks + holes and smooths 1-px stairsteps while keeping glass & paint exclusive
    import maskgate as MG
    from scipy import ndimage as ndi
    S_pm = 256; gy, gx = np.mgrid[:S_pm, :S_pm]
    chart_a = (gx >= 16) & (gx < 180) & (gy >= 16) & (gy < 240)
    chart_b = (gx >= 182) & (gx < 240) & (gy >= 16) & (gy < 240)
    ids_pm = np.where(chart_a, 1, np.where(chart_b, 2, 0))
    cy, cx = np.nonzero(ids_pm); rng_pm = np.random.default_rng(11)
    edge_px = (cx - 105) * 0.6 + (cy - 128) * 0.8
    raw_grid = np.full((S_pm, S_pm), -16.0, np.float32)
    raw_grid[cy, cx] = np.where(ids_pm[cy, cx] == 1, (edge_px + rng_pm.normal(0, 1.6, len(cy))) * 7.0, -16.0)
    raw_grid[140:145, 130:135] = -12.0                                  # enclosed hole inside glass
    for sx, sy in ((30, 40), (48, 55), (62, 42), (35, 90), (50, 110), (42, 135), (56, 150), (34, 175)):
        raw_grid[sy:sy + 3, sx:sx + 3] = 12.0                           # detached specks on paint side
    raw_d = raw_grid[cy, cx].copy()
    fill_pm = ndi.distance_transform_edt(ids_pm == 0, return_distances=False, return_indices=True)
    def pack_u8(d_vec):
        a = np.zeros((S_pm, S_pm), np.float32); a[cy, cx] = PM.encode(d_vec)
        return (np.clip(a[fill_pm[0], fill_pm[1]], 0, 1) * 255 + .5).astype(np.uint8)
    q_raw = MG.judge_edge_quality(MG.glass_edge_quality(pack_u8(raw_d), ids_pm > 0))
    if q_raw['PASS'] or q_raw['jaggy_ratio'] <= 0.18 or q_raw['specks'] == 0:
        bad.append(f'partmaps clean_glass_distance: raw ragged SDF did not fail maskgate: {q_raw}')
    clean_d = PM.clean_glass_distance(raw_d, ids_pm, cy, cx, 7.0)
    q_clean = MG.judge_edge_quality(MG.glass_edge_quality(pack_u8(clean_d), ids_pm > 0))
    if not q_clean['PASS'] or q_clean['jaggy_ratio'] > 0.16 or q_clean['specks'] != 0 or q_clean['holes_px'] != 0:
        bad.append(f'partmaps clean_glass_distance failed: {q_clean}')
    if (clean_d[ids_pm[cy, cx] == 2] > 0).any():
        bad.append('partmaps clean_glass_distance leaked glass onto neighboring paint chart')
    D_ex = {c: np.full(len(cy), -120.) for c in PM.PARTS}; D_ex['glass'] = clean_d; D_ex['paint'] = np.full(len(cy), 16.0)
    p_ex, _ = PM.paint_distance(D_ex, np.ones(len(cy)), np.full(len(cy), 120.0), np.array([0., .4, 1.]), np.zeros(len(cy), bool))
    if np.any((clean_d > 0) & (p_ex > 0)):
        bad.append('partmaps clean_glass_distance broke glass/paint mutual exclusivity')
    # #2123 review P1: diagonally touching UV islands stay isolated (4-connected chart segmentation)
    ids_diag = np.zeros((64, 64), int)
    ids_diag[10:30, 10:30] = 1; ids_diag[30:50, 30:50] = 2
    dy_d, dx_d = np.nonzero(ids_diag)
    d_diag = np.where(ids_diag[dy_d, dx_d] == 1, 16.0, -16.0).astype(np.float32)
    c_diag = PM.clean_glass_distance(d_diag, ids_diag, dy_d, dx_d, 7.0)
    if not np.allclose(c_diag, d_diag):
        bad.append(f'partmaps clean_glass_distance merged diagonally touching UV islands: min1={c_diag[ids_diag[dy_d, dx_d]==1].min():.2f}, max2={c_diag[ids_diag[dy_d, dx_d]==2].max():.2f}')
    # #2123 review P2: a qualifying 55-texel triangular quarter window survives smoothing
    ids_qw = np.zeros((64, 64), int); ids_qw[4:60, 4:60] = 1
    qy, qx = np.nonzero(ids_qw)
    tri_mask = (qx >= 20) & (qy >= 20) & ((qx - 20) + (qy - 20) < 10)   # 10*11/2 = 55 px interior triangle
    d_qw = np.where(tri_mask, 12.0, -12.0).astype(np.float32)
    c_qw = PM.clean_glass_distance(d_qw, ids_qw, qy, qx, 7.0)
    if int((c_qw > 0).sum()) < 30:
        bad.append(f'partmaps clean_glass_distance erased 55-texel quarter pane (left {int((c_qw > 0).sum())} px)')
    if not bad:
        print(f'  ok   part maps store distances, paint ends at each part and rescues shadowed paint (chroma=32), clean_glass_distance cleans jaggy {q_raw["jaggy_ratio"]}->{q_clean["jaggy_ratio"]} and specks {q_raw["specks"]}->{q_clean["specks"]}; paintgate ok')

def glass_edge_check(bad):
    # #961: (1) a ragged binary glass mask (sawtooth seam, detached specks on a painted chart, interior hole, unbled UV
    # gutter) must FAIL maskgate's edge-quality detector; lampmask.clean_glass_mask on the same mask must PASS it
    # without bleeding across a 2 px gutter onto a neighboring painted UV chart, while an over-blurred 10-texel ramp
    # must FAIL aa_ramp_width_px.
    # (2) render_frame_specks must FAIL a rendered frame with bright paint specks inside dark glass and PASS a clean one.
    # (3) two-mesh pane car guard: when pane_* parts exist in car.glb, lampmask leaves outside glass R == 0 (preserving
    # lamps) and maskgate fails if glass leaks onto outside and passes when R == 0.
    import io
    import cutlamps as CL, lampmask as LM, maskgate as MG
    S = 256; yy, xx = np.mgrid[:S, :S]
    chart_a = (xx >= 20) & (xx < 180) & (yy >= 20) & (yy < 236)
    chart_b = (xx >= 182) & (xx < 236) & (yy >= 20) & (yy < 236)      # 2 px UV gutter separating an unrelated painted chart
    covered = chart_a | chart_b
    dist = (xx - 105) * 0.6 + (yy - 128) * 0.8
    rng = np.random.default_rng(7)
    raw = ((dist + rng.normal(0, 2.2, (S, S))) > 0) & chart_a
    raw[140:146, 130:136] = False                                     # interior dropout hole
    for sx, sy in ((35, 40), (50, 55), (65, 45), (40, 85), (55, 100), (45, 130), (60, 145), (35, 165)):
        raw[sy:sy + 3, sx:sx + 3] = True                              # detached specks on paint side
    old_r = raw.astype(np.uint8) * 255
    q_old = MG.judge_edge_quality(MG.glass_edge_quality(old_r, covered))
    if q_old['PASS']: bad.append(f'maskgate.judge_edge_quality: a ragged binary glass mask passed: {q_old}')
    new_r = LM.clean_glass_mask(raw, covered)
    q_new = MG.judge_edge_quality(MG.glass_edge_quality(new_r, covered))
    leak = int((new_r[chart_b] > 0).sum())
    if not q_new['PASS'] or leak > 0:
        bad.append(f'lampmask.clean_glass_mask: fixed glass mask failed ({q_new}) or leaked {leak} px into neighboring chart')
    # At half resolution a single gutter sample can belong to two charts.
    # Rotating the layout must not turn the gutter from solid paint to glass.
    for reverse in (False, True):
        charts = (xx != 128)
        pane = (xx > 128) if reverse else (xx < 128)
        ramp = LM.clean_glass_mask(pane, charts)
        if not (np.all(ramp[:, 128] == 128) and np.all(ramp[pane] == 255) and np.all(ramp[charts & ~pane] == 0)):
            bad.append('a one-texel glass gutter bled into its neighbour or favoured one chart')
    # Over-blurred (~10+ texel) ramp must fail aa_ramp_width_px ceiling
    blur_r = LM.clean_glass_mask(raw, covered, smooth_sigma=4.0, ramp_gain=1.0)
    q_blur = MG.judge_edge_quality(MG.glass_edge_quality(blur_r, covered))
    if q_blur['PASS'] or 'aa_ramp_width_px' not in q_blur['why']:
        bad.append(f'maskgate.judge_edge_quality: over-blurred glass mask (width {q_blur["aa_ramp_width_px"]}) passed: {q_blur}')
    # Render-level speck detector: bright paint specks inside rendered dark glass must fail, clean render must pass
    hit = (xx >= 16) & (xx < 240) & (yy >= 16) & (yy < 240)
    g_clean = np.clip((dist + 2.0) / 4.0, 0.0, 1.0).astype(np.float32) * hit
    rgb_clean = np.full((S, S, 3), 0.85, np.float32) * (1.0 - g_clean[..., None]) + np.array([0.02, 0.025, 0.03], np.float32) * g_clean[..., None]
    r_clean = MG.render_frame_specks(rgb_clean, g_clean, hit)
    rgb_speck = rgb_clean.copy(); g_speck = g_clean.copy()
    for sx in range(130, 220, 12):
        for sy in range(130, 220, 12):
            g_speck[sy:sy + 2, sx:sx + 2] = 0.0; rgb_speck[sy:sy + 2, sx:sx + 2] = 0.85   # 256 bright paint specks inside glass
    r_speck = MG.render_frame_specks(rgb_speck, g_speck, hit)
    if r_clean['bright_speck_px'] > 0 or r_speck['bright_speck_px'] <= MG.RENDER_BRIGHT_SPECK_PX_MAX:
        bad.append(f'maskgate.render_frame_specks: clean={r_clean}, speckled={r_speck}')
    # Two-mesh pane car guard: lampmask.build_mask_rgba(has_panes=True) leaves glass R == 0 while keeping lamps intact,
    # and maskgate.measure fails if a pane car leaks glass onto outside and passes when R == 0.
    vy, vx = np.nonzero(covered)
    vnum = {'glass': raw[vy, vx].astype(float), 'head': ((vx < 40) & (vy < 60)).astype(float),
            'tail': ((vx > 200) & (vy > 190)).astype(float), 'reflector': np.zeros(len(vy))}
    vden = np.ones(len(vy))
    rgba_pane = LM.build_mask_rgba(vnum, vden, vy, vx, S, has_panes=True)
    rgba_uncut = LM.build_mask_rgba(vnum, vden, vy, vx, S, has_panes=False)
    if rgba_pane[..., 0].max() != 0 or not np.array_equal(rgba_pane[..., 1:], rgba_uncut[..., 1:]) or rgba_uncut[..., 0].max() == 0:
        bad.append(f'lampmask.build_mask_rgba(has_panes=True): glass max={rgba_pane[...,0].max()}, uncut max={rgba_uncut[...,0].max()}')
    d = tempfile.mkdtemp(prefix='vw-panemask-'); MADE.append(d)
    g2 = np.stack(np.meshgrid(np.linspace(0, 1, 9), np.linspace(-0.5, 0.5, 9)), -1).reshape(-1, 2)
    pos = np.stack([g2[:, 0], np.zeros(len(g2)), g2[:, 1]], 1); uv = np.stack([g2[:, 0], g2[:, 1] + 0.5], 1)
    idx = np.array([[i * 9 + j, i * 9 + j + 1, (i + 1) * 9 + j] for i in range(8) for j in range(8)] +
                   [[i * 9 + j + 1, (i + 1) * 9 + j + 1, (i + 1) * 9 + j] for i in range(8) for j in range(8)])
    body_p, pane_p = f'{d}/body.glb', f'{d}/pane.glb'
    CL.write_glb(body_p, [dict(name='body', pos=pos, nrm=np.tile([0.0, 1, 0], (len(pos), 1)), uv=uv, idx=idx, img_rgb=np.full((8, 8, 3), 220, np.uint8))])
    CL.write_glb(pane_p, [
        dict(name='outside', pos=pos, nrm=np.tile([0.0, 1, 0], (len(pos), 1)), uv=uv, idx=idx, img_rgb=np.full((8, 8, 3), 220, np.uint8)),
        dict(name='pane_rear', pos=pos[:9], nrm=np.tile([0.0, 1, 0], (9, 1)), uv=uv[:9], idx=np.array([[0, 1, 2]]), img_rgb=np.full((4, 4, 3), 20, np.uint8)),
    ])
    old_env = os.environ.get('CAR_MM'); os.environ['CAR_MM'] = '4600'
    try:
        m_leak = np.zeros((32, 32, 4), np.uint8); m_leak[4:16, 4:16, 0] = 255
        buf = io.BytesIO(); Image.fromarray(m_leak, 'RGBA').save(buf, 'PNG'); LM.attach_mask(pane_p, f'{d}/leak.glb', buf.getvalue())
        m_zero = np.zeros((32, 32, 4), np.uint8); m_zero[:, :6, 1] = 255; m_zero[:, 26:, 2] = 255
        buf2 = io.BytesIO(); Image.fromarray(m_zero, 'RGBA').save(buf2, 'PNG'); LM.attach_mask(pane_p, f'{d}/clean.glb', buf2.getvalue())
        _, eq_leak = MG.measure(body_p, f'{d}/leak.glb', d, d)
        _, eq_zero = MG.measure(body_p, f'{d}/clean.glb', d, d)
        if eq_leak['PASS'] or not eq_zero['PASS']:
            bad.append(f'maskgate pane guard: leak={eq_leak}, clean={eq_zero}')
    finally:
        if old_env is None: os.environ.pop('CAR_MM', None)
        else: os.environ['CAR_MM'] = old_env
    if not bad:
        print(f'  ok   glass edge gate: ragged fails ({q_old["jaggy_ratio"]} jaggy), over-blurred fails (width {q_blur["aa_ramp_width_px"]}), clean passes ({q_new["jaggy_ratio"]} jaggy, width {q_new["aa_ramp_width_px"]}, 0 leak), render specks {r_speck["bright_speck_px"]}->0, pane guard ok')
def shaded_panel_glb(path, ripple_mm, ripple_from, material):
    """panel_glb as a car's painted panel under studio shading (#2098): the albedo is dark past u 0.6 (as glare or shade leaves it), a lamp
    sits on the last 5% of its length, and the normal map holds a ripple of 2.5 deg with period ripple_mm from u ripple_from on. With
    `material`, extras.materialTexture says the whole panel is paint (R 255)."""
    import io, glbw
    panel_glb(path, 0); J, B = glbw.load(path); B = bytearray(B)
    png = lambda a: (lambda b: (Image.fromarray(a).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    def add(a):
        data = png(a)
        while len(B) % 4: B.append(0)
        J['bufferViews'].append({'buffer': 0, 'byteOffset': len(B), 'byteLength': len(data)}); B.extend(data)
        J['images'].append({'bufferView': len(J['bufferViews']) - 1, 'mimeType': 'image/png'}); J['textures'].append({'source': len(J['images']) - 1})
        return {'index': len(J['textures']) - 1}
    u = (np.arange(1024) + 0.5) / 1024; row = lambda a: np.repeat(a[None], 8, 0).astype(np.uint8)
    col = np.where((u < 0.6)[:, None], (209, 209, 207), (90, 90, 88))
    tilt = np.where(u >= ripple_from, np.radians(2.5) * np.sin(2 * np.pi * u * 4600 / ripple_mm), 0)
    nm = np.round(255 * np.stack([0.5 + 0.5 * np.sin(tilt), np.full(1024, 0.5), 0.5 + 0.5 * np.cos(tilt)], -1))
    mask = np.zeros((1024, 4)); mask[u >= 0.95, 2] = 255   # RGBA: R glass, G head lamp, B tail lamp, A reflector
    mat = J['materials'][0]; mat['pbrMetallicRoughness']['baseColorTexture'] = add(row(col)); mat['normalTexture'] = add(row(nm))
    mat['extras'] = {'maskTexture': add(row(mask))}
    if material: mat['extras']['materialTexture'] = add(row(np.tile((255, 90, 0, 255), (1024, 1))))
    J['buffers'][0]['byteLength'] = len(B); glbw.save(path, J, bytes(B), {})
def paint_mask_material(bad):
    # #2098: zebra.py found paint by colour, so a shaded or glared part of the body, ripple and all, was never measured. With a material map
    # the paint is its R channel (less glass and lamps); without one (the faired source) it stays the colour rule. And the 450 mm window must
    # read a wave about as long as itself that the 150 mm gate window follows.
    d = tempfile.mkdtemp(prefix='vw-paintmask-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '4600'}
    def zebra(tag, *panel):
        shaded_panel_glb(f'{d}/{tag}.glb', *panel)
        subprocess.run([sys.executable, '-I', '-B', f'{here}/zebra.py', f'{d}/{tag}.glb', tag, d, '--views', 'side'], capture_output=True, text=True, env=env, check=True)
        r = json.load(open(f'{d}/zebra-{tag}.json')); return r.get('paint_mask_source'), r['views']['side']['paint']
    (cs, c), (ms, m), (_, w) = zebra('nomap', 130, 0.65, False), zebra('mapped', 130, 0.65, True), zebra('longwave', 450, 0.0, True)
    # When sourceref borrows glass from the car (--glass-model), it must also borrow the car's material paint mask so identical normals
    # never produce a false added_over_source_mm delta from mismatched paint regions (#2098 review).
    subprocess.run([sys.executable, '-I', '-B', f'{here}/zebra.py', f'{d}/nomap.glb', 'srcborrow', d, '--views', 'side', '--glass-model', f'{d}/mapped.glb'], capture_output=True, text=True, env=env, check=True)
    rb = json.load(open(f'{d}/zebra-srcborrow.json')); bs, b = rb.get('paint_mask_source'), rb['views']['side']['paint']
    say = lambda q: f'{q["region_m2"]} m2, {q["edge_mm_p95"]} mm'
    if not (cs == 'colour' and c['edge_mm_p95'] <= 15 and ms == 'material' and m['region_m2'] > 1.4 * c['region_m2'] and m['edge_mm_p95'] > 15):
        bad.append(f'material paint mask: without a map {cs} {say(c)} (want colour, the ripple unseen), with one {ms} {say(m)} (want material, the whole panel, over 15 mm)')
    elif not (bs == 'from' and abs(b['region_m2'] - m['region_m2']) < 1e-3 and abs(b['edge_mm_p95'] - m['edge_mm_p95']) <= 0.1):
        bad.append(f'borrowed paint mask for sourceref: {bs} {say(b)} vs car {say(m)} (must match identical normals within 0.1 mm)')
    # the whole 4.6 x 1.15 m panel less the lamp's 5%, and the long wave
    elif not (4.9 < m['region_m2'] < 5.15 and c.get('edge_450mm_p95') is not None and c['edge_450mm_p95'] <= 15 and w.get('edge_450mm_p95') is not None and w['edge_450mm_p95'] > 2 * w['edge_mm_p95']):
        bad.append(f'lamp exclusion or 450 mm diagnostic: region {m["region_m2"]} m2 (want 4.9 to 5.15); the smooth part reads {c.get("edge_450mm_p95")} mm at 450 mm (want at most 15); a 450 mm wave reads {w.get("edge_450mm_p95")} mm at 450 mm and {w["edge_mm_p95"]} mm at 150 mm')
    else: print(f'  ok   paint from the material map: {say(m)} (borrowed source {bs} {say(b)}, colour alone {say(c)}); a 450 mm wave reads {w["edge_450mm_p95"]} mm at 450 mm, {w["edge_mm_p95"]} mm at 150 mm')
def dark_paint_fair(bad):
    # #976: source fairing fairs only above the Otsu luminance split, which on a dark car leaves its paint with the generator's crumple (the patrol:
    # 36.9 / 40.9 mm of paint reflection stray on its source, zig-zag white streaks on every dark panel). A dark panel with a pale band and crumpled
    # vertex normals must fail zebra.py's paint row; fairdark.mjs (source fairing's own filters on the class under the split) must make it pass.
    import subprocess, shutil
    d = tempfile.mkdtemp(prefix='vw-fairdark-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '4600'}
    node = os.environ.get('VW_NODE') or shutil.which('node')
    if not node: bad.append('dark paint fairing: no node (set VW_NODE)'); return
    def zebra(glb, tag):
        subprocess.run([sys.executable, '-I', '-B', f'{here}/zebra.py', glb, tag, d, '--views', 'side'], capture_output=True, text=True, env=env, check=True)
        return json.load(open(f'{d}/zebra-{tag}.json'))['views']['side']['paint']
    panel_glb(f'{d}/crumpled.glb', 0, crumple_deg=1.5, nx=160, ny=56); a = zebra(f'{d}/crumpled.glb', 'crumpled')
    r = subprocess.run([node, f'{here}/fairdark.mjs', f'{d}/crumpled.glb', f'{d}/faired.glb', f'{d}/fairdark.json'], capture_output=True, text=True, env=env)
    if r.returncode: bad.append(f'fairdark failed: {r.stderr.strip()[-400:]}'); return
    b = zebra(f'{d}/faired.glb', 'faired')
    for name, q, want_pass in (('crumpled dark paint', a, False), ('dark paint after fairdark', b, True)):
        e = q['edge_mm_p95']; ok = q['measured_m2'] >= 0.05 and e is not None and ((e <= 15) == want_pass)
        if not ok: bad.append(f'{name}: stripe-edge p95 {e} mm over {q["measured_m2"]} m2, want {"at most" if want_pass else "over"} 15')
        else: print(f'  ok   {name}: stripe-edge p95 {e} mm over {q["measured_m2"]} m2 ({"passes" if want_pass else "fails"} 15)')
def zebra_front(bad):
    # Review of #976: zebra.py took the front end from FRONT (env, default x>0), which no node sets, so on a body whose wells.py front is x<0 its
    # views looked at the far side and its tyres stood on the wrong sides. The same crumpled panel and one tyre, turned 180 degrees about y (a car
    # whose front is x<0), must measure as the original does when --wells says x<0.
    import subprocess
    d = tempfile.mkdtemp(prefix='vw-front-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '4600'}
    panel_glb(f'{d}/a.glb', 0, crumple_deg=1.5, nx=160, ny=56)
    raw = open(f'{d}/a.glb', 'rb').read(); jl = struct.unpack_from('<I', raw, 12)[0]; J = json.loads(raw[20:20 + jl]); body = bytearray(raw[28 + jl:])
    for k in (0, 1):   # positions and normals: (x, y, z) -> (-x, y, -z), a proper rotation, so the winding stays
        v = J['bufferViews'][J['accessors'][k]['bufferView']]; a = np.frombuffer(body, np.float32, v['byteLength'] // 4, v['byteOffset']).reshape(-1, 3) * [-1, 1, -1]
        body[v['byteOffset']:v['byteOffset'] + v['byteLength']] = a.astype(np.float32).tobytes()
        if 'min' in J['accessors'][k]: J['accessors'][k]['min'], J['accessors'][k]['max'] = a.min(0).tolist(), a.max(0).tolist()
    js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4)
    with open(f'{d}/b.glb', 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body))); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(bytes(body))
    tyre = lambda x: {'wheels': {'front_left': {'radius_mm': {'default': 450.0}, 'width_mm': {'default': 200.0}, 'arch_centre_mm': [x, 500.0], 'default_centre_x_mm': x,
                                                  'default_centre_y_mm': 600.0, 'default_outer_face_outboard_mm': 600.0}}}
    for name, x, front in (('a', 1000.0, 'x>0'), ('b', -1000.0, 'x<0')):
        json.dump(tyre(x), open(f'{d}/wheels-{name}.json', 'w')); json.dump({'front_is': front, 'wheels': {}}, open(f'{d}/wells-{name}.json', 'w'))
    def side(glb, tag, *extra):
        subprocess.run([sys.executable, '-I', '-B', f'{here}/zebra.py', f'{d}/{glb}.glb', tag, d, '--views', 'side', '--wheels', f'{d}/wheels-{glb}.json', *extra],
                       capture_output=True, text=True, env=env, check=True)
        return json.load(open(f'{d}/zebra-{tag}.json'))['views']['side']['paint']
    a, b = side('a', 'a', '--wells', f'{d}/wells-a.json'), side('b', 'b', '--wells', f'{d}/wells-b.json')
    if not (abs(a['measured_m2'] - b['measured_m2']) <= 0.02 * a['measured_m2'] and a['edge_mm_p95'] is not None and b['edge_mm_p95'] is not None and abs(a['edge_mm_p95'] - b['edge_mm_p95']) <= 1.0):
        bad.append(f'zebra front: the turned panel (front x<0) measures {b} against {a} for the original')
    else: print(f'  ok   zebra front: the panel turned to front x<0 measures {b["measured_m2"]} m2, {b["edge_mm_p95"]} mm as the original ({a["measured_m2"]} m2, {a["edge_mm_p95"]} mm)')
    # The fault itself: front34 must look at the front end, and a left tyre must stand on the car's left (-z when the front is +x, +z when it is -x).
    # The turned panel alone cannot show it: views and tyres flip together, so the old code measured the far face of the same panel.
    os.environ.setdefault('CAR_MM', '4600'); sys.path.insert(0, here); import zebra
    lo, hi = np.array([-0.5, 0.0, -0.2]), np.array([0.5, 0.3, 0.2])
    for front, fs in (('x>0', 1), ('x<0', -1)):
        look = zebra.views_of(lo, hi, front)['front34'][1]; tz = zebra.tyres(f'{d}/wheels-a.json', lo, hi, 4600.0, front)[0][0][:, 2].mean()
        if look[0] * fs <= 0 or tz * fs >= 0: bad.append(f'zebra front {front}: front34 looks along x {look[0]:+.2f}, the left tyre stands at z {tz:+.3f}')
        else: print(f'  ok   zebra front {front}: front34 looks from x {look[0]:+.2f} (the front end), the left tyre stands at z {tz:+.3f} (the car\'s left)')
def seam_verdict(bad):
    # seamgate.verdict (#951): a seam kind the tested car lost must fail on its own, even when the other kind's readings
    # are smooth and make up most of the pixels; a whole, smooth car passes.
    os.environ.setdefault('CAR_MM', '4600'); import seamgate
    row = lambda w, s, m: {'length_m': m, 'wobble_deg_mean': w, 'wobble_deg_p90': w, 'stray_mm_p50': s, 'stray_mm_p90': s, 'edge_mm_p90': s}
    whole = {'gap': row(0.8, 0.5, 9.0), 'crease': row(0.7, 0.3, 1.0), 'border': row(3.0, 1.0, 50.0)}
    no_crease = dict(whole, crease=row(None, None, 0.0))
    missing_crease_edge = dict(whole, crease={**row(0.7, 0.3, 1.0), 'edge_mm_p90': None})
    cases = (('smooth whole car', whole, {'gap': 1.0, 'crease': 1.0}, True),
             ('creases flattened into plain panel (smooth, fully read)', whole, {'gap': 1.0, 'crease': 1.0}, False),
             ('crease readings lost', no_crease, {'gap': 1.0, 'crease': 0.0}, False),
             ('gap readings lost', dict(whole, gap=row(None, None, 0.0)), {'gap': 0.0, 'crease': 1.0}, False),
             ('crease edge stray missing at 100% wobble coverage', missing_crease_edge, {'gap': 1.0, 'crease': 1.0}, False))
    for name, car, cover, want in cases:
        kept = {'gap': 0.9, 'crease': 0.1 if 'flattened' in name else 0.95}
        _, fails = seamgate.verdict(car, cover, True, kept, ref_car=whole)
        if (not fails) != want: bad.append(f'seamgate verdict, {name}: {"PASS" if not fails else "FAIL"} {fails}, want {"PASS" if want else "FAIL"}')
        else: print(f'  ok   seamgate verdict, {name}: {"PASS" if not fails else "FAIL " + "; ".join(fails)}')
    # Colour-only reference crease seam (ref edge_mm_p90 is None) must not fail an intact candidate against itself
    _, fails_co = seamgate.verdict(missing_crease_edge, {'gap': 1.0, 'crease': 1.0}, True, {'gap': 0.9, 'crease': 0.95}, ref_car=missing_crease_edge)
    if fails_co: bad.append(f'seamgate verdict, colour-only ref crease: FAIL {fails_co}, want PASS')
    else: print('  ok   seamgate verdict, colour-only ref crease: PASS')
    # Dark-paint grille & gap check (#976): on a black car (lum ~0.06), a black honeycomb grille (dense normal-edge cells < 50 cm2)
    # must NOT be classified as paint creases, and a dark gap (lum 0.015 vs 0.064 paint) MUST be classified as a gap (old GAP_DARK=0.10 missed it).
    MM = 1.25; H, W = 320, 480; yy, xx = np.mgrid[0:H, 0:W]
    N = np.zeros((H, W, 3)); N[..., 2] = 1.0; C = np.full((H, W, 3), 0.064)
    # Left half: smooth black paint panel with a vertical door gap at x=120 (lum dips to 0.015, walls tilt +-25 deg)
    dx = (xx - 120) * MM; u = dx / 1.83; th = np.radians(25.0) * u * np.exp(0.5 - 0.5 * u * u)
    m_gap = np.abs(dx) < 12; N[m_gap, 0] = -np.sin(th[m_gap]); N[m_gap, 2] = np.cos(th[m_gap])
    C[..., :] = np.where(np.abs(dx)[..., None] < 3.0, 0.015, 0.064)
    # Right region [300..440, 80..240]: black honeycomb grille (normals tilt +-45 deg on a 10 px grid, same dark colour 0.064)
    gmask = (xx >= 300) & (xx < 440) & (yy >= 80) & (yy < 240)
    cell = ((xx % 10) < 3) | ((yy % 10) < 3)
    N[gmask & cell, 0] = 0.707; N[gmask & cell, 2] = 0.707
    v = dict(valid=np.ones((H, W), bool), G=np.zeros((H, W), bool), T=np.zeros((H, W), bool), N=N, C=C, mmpx=MM)
    paint = seamgate.paint_mask({'v': v})[0]['v']; sm = seamgate.seams(v, paint)
    in_grille = (sm['xs'] >= 312) & (sm['xs'] < 428) & (sm['ys'] >= 92) & (sm['ys'] < 228)
    grille_creases = int(((sm['kind'] == 1) & in_grille).sum())
    near_gap = np.abs(sm['xs'] - 120) <= 4
    gap_px = int(((sm['kind'] == 0) & near_gap).sum())
    if grille_creases > 0 or gap_px < 50:
        bad.append(f'seamgate dark paint: grille_creases={grille_creases} (want 0), dark-paint gap_px={gap_px} (want >= 50)')
    else: print(f'  ok   seamgate dark paint (lum 0.064): honeycomb grille gives 0 paint creases, dark gap detected ({gap_px} px)')

def seam_flat_runs(bad):
    # seamgate.flat_runs (#951) on synthetic seam pixels: three 300 mm creases at 1 mm a pixel turning 20 deg each in the
    # reference; on the tested car two keep their turn and one is flattened to 1 deg. The kind-wide ratio (0.68) passes the
    # 0.5 floor, so only the local run can catch the flattened crease; with all three intact there is no run.
    os.environ.setdefault('CAR_MM', '4600'); import seamgate
    # each crease is a band 6 px wide, as seams() marks a seam (SEAM_MM each side of the edge)
    H, W = 120, 400; rows = [r + d for r in (20, 60, 100) for d in range(-3, 3)]
    ys, xs = np.concatenate([np.full(300, r) for r in rows]), np.tile(np.arange(50, 350), len(rows))
    rs = np.full(ys.size, 20.0); kind = np.ones(ys.size, int); intact = rs * 0.95; flat = intact.copy(); flat[np.abs(ys - 60) <= 3] = 1.0
    for name, ts, want in (('all creases intact', intact, False), ('one crease flattened', flat, True)):
        run = seamgate.flat_runs(rs, ts, kind, ys, xs, (H, W), 1.0)['crease']; ratio = ts.sum() / rs.sum()
        hit = run > seamgate.MAX_FLAT_RUN_MM
        if hit != want: bad.append(f'seamgate flat run, {name}: {run} mm (ratio {ratio:.2f}), want {"a run" if want else "none"}')
        else: print(f'  ok   seamgate flat run, {name}: longest {run} mm at kind-wide ratio {ratio:.2f}')

SEAM_FLOOR_TILT = 26   # deg: the wall tilt whose seamgate.swing median matches the Rove's gaps (35 deg), see seam_floor_rows

def seam_floor_rows(tilt=SEAM_FLOOR_TILT, wide=(3.65, 30)):
    """The floor seamgate (#951) can read on a perfectly smooth gap: an analytic panel, no mesh, no renderer. The gap is a recessed groove
    along a circular arc of radius 1.5 m crossing the panel at 30 deg to the texel grid, its dark line 5.5 mm wide at half depth (sigma
    2.3 mm, the median on uncut11's body-faired.glb in the side view) and its walls tilting to `tilt` at 1.83 mm either side of the centre.
    Shaded at 1.25 mm a pixel from exact normals (the gate's own floor: its 3 mm seam band, 20 mm direction tensor and quadratic detrend),
    and from the same groove baked into an 8-bit normal and colour map read as zebra.shade reads them. Seams, their kinds (with the gate's
    own paint_mask) and the reference turn come from the exact render, as --ref does. The last row bakes a wider groove (walls wide[0] mm
    out, wide[1] deg) against the narrow reference. Returns the gap pixels' median swing on the exact render and per row (name, wobble,
    fails, text). A lower bound only: a symmetric groove, no UV chart seams, no mesh facets, no texels locally coarser than the mean."""
    os.environ.setdefault('CAR_MM', '4600'); import seamgate, zebra
    MM, R, A, W_MM, H_MM = 1.25, 1500.0, np.radians(30), 700.0, 450.0
    cx, cy = W_MM / 2 - R * np.sin(A), H_MM / 2 + R * np.cos(A)
    def gap(px, py, wall=1.83, tilt=tilt):
        dx, dy = px - cx, py - cy; r = np.hypot(dx, dy); d = r - R; u = d / wall
        th = np.radians(tilt) * u * np.exp(0.5 - 0.5 * u * u)   # each wall faces in, towards the centre line: a groove, not a ridge
        lum = 0.82 * (1 - 0.75 * np.exp(-0.5 * (d / 2.3) ** 2))
        return np.stack([-np.sin(th) * dx / r, -np.sin(th) * dy / r, np.cos(th)], -1), np.repeat(lum[..., None], 3, -1)
    H, W = int(H_MM / MM), int(W_MM / MM); py, px = (np.mgrid[0:H, 0:W] + 0.5) * MM
    base = dict(valid=np.ones((H, W), bool), G=np.zeros((H, W), bool), T=np.zeros((H, W), bool), mmpx=MM)
    N, C = gap(px, py); exact = dict(base, N=N, C=C)
    def baked(tex, bilinear=True, **shape):
        S = int(np.ceil(W_MM / tex)) + 2; ty, tx = (np.mgrid[0:S, 0:S] + 0.5) * tex; Nt, Ct = gap(tx, ty, **shape)
        q = lambda a: np.round(np.clip(a, 0, 1) * 255) / 255; uv = np.stack([px.ravel(), py.ravel()], 1) / (S * tex)
        Nm = seamgate.unit(zebra.sample(q(Nt * 0.5 + 0.5), uv, bilinear) * 2 - 1); Cm = zebra.sample(q(Ct), uv, bilinear)
        return dict(base, N=Nm.reshape(H, W, 3), C=Cm.reshape(H, W, 3))
    paint = seamgate.paint_mask({'panel': exact})[0]['panel']
    sm = seamgate.seams(exact, paint); rs = seamgate.swing(exact, sm); rows = []
    cases = (('exact normals (the gate\'s floor)', exact), ('8-bit map, 1.83 mm texels, bilinear (twice the density)', baked(1.83)),
             ('8-bit map, 3.65 mm texels, bilinear (today\'s 2048 px map)', baked(3.65)), ('8-bit map, 3.65 mm texels, nearest texel', baked(3.65, False)),
             (f'the groove redrawn wider (walls {wide[0]} mm out, {wide[1]} deg) on today\'s map', baked(3.65, wall=wide[0], tilt=wide[1])))
    for name, v in cases:
        wob, stray, edge = seamgate.measure(v, sm); car = seamgate.summarise([dict(wob=wob, stray=stray, edge=edge, kind=sm['kind'], mmpx=MM)])
        ts = seamgate.swing(v, sm); k2 = [k for k in range(2) if (sm['kind'] == k).any()]
        kept = {seamgate.KINDS[k]: float(ts[sm['kind'] == k].sum() / rs[sm['kind'] == k].sum()) for k in k2}
        runs = seamgate.flat_runs(rs, ts, sm['kind'], sm['ys'], sm['xs'], (H, W), MM)
        wl, fails = seamgate.verdict(car, {seamgate.KINDS[k]: 1.0 for k in k2}, True, kept, runs)
        rows.append((name, wl, fails, f'gap+crease edge stray p90 {wl} mm (gap wobble {car["gap"]["wobble_deg_mean"]} deg over {car["gap"]["length_m"]} m, creases '
                     f'{car["crease"]["wobble_deg_mean"]} over {car["crease"]["length_m"]} m), gap stray p90 {car["gap"]["stray_mm_p90"]} mm, gap turn kept {kept.get("gap", 0):.2f}'))
    return float(np.median(rs[sm['kind'] == 0])), rows

def seam_floor(bad):
    # seam_floor_rows (#951, #976): each row must land on its side of the edge-stray limit (not just pass or fail for any reason) and get that verdict.
    # In mm the smooth groove read from today's 3.65 mm map wanders 0.85 mm, under a pixel of the gate's render; only the nearest-texel read fails.
    import seamgate
    swing, rows = seam_floor_rows()
    for (name, wl, fails, got), want in zip(rows, (True, True, True, False, True)):
        ok = ((not fails) == want) and ((wl <= seamgate.LIMIT_EDGE_MM) == want)
        if not ok: bad.append(f'seam floor, smooth Rove-shaped gap, {name}: {got}, {"PASS" if not fails else "FAIL " + "; ".join(fails)}, want {"PASS" if want else "FAIL"} on edge stray')
        else: print(f'  ok   seam floor, smooth Rove-shaped gap (swing median {swing:.1f} deg), {name}: {got}, {"PASS" if not fails else "FAIL"}')

def zebra_grazing_flip(bad):
    # #951: zebra.shade used to flip the post-normal-map normal whenever (n . D) > 0, so a grazing front-facing triangle whose
    # normal map tilted 5 deg past 90 deg from the eye flipped 180 deg back and forth (+0.9 deg fake wobble on Rove's bumper/hood).
    # Flipping by the triangle's geometric face normal (matching oracle-glb.ts @builtin(front_facing)) keeps the normal continuous.
    os.environ.setdefault('CAR_MM', '1000'); import zebra, open3d as o3d
    # One front-facing flat quad tilted 85 deg from the eye looking along +z: geometric normal faces slightly toward the eye (-z)
    a = np.radians(85.0); n0 = np.array([np.sin(a), 0.0, -np.cos(a)], np.float64)
    tx_v = np.array([np.cos(a), 0.0, np.sin(a)], np.float64); ty_v = np.array([0.0, 1.0, 0.0], np.float64)
    # Build quad spanning +-0.5 along tx_v and ty_v, wound CCW facing n0 (cross(v2-v0, v1-v0) = +n0)
    pos = np.array([-0.5*tx_v - 0.5*ty_v, 0.5*tx_v - 0.5*ty_v, 0.5*tx_v + 0.5*ty_v, -0.5*tx_v + 0.5*ty_v], np.float32)
    idx = np.array([[0, 2, 1], [0, 3, 2]], np.int64); uv = np.array([[0, 0], [1, 0], [1, 1], [0, 1]], np.float32)
    # Normal map smoothly tilts +-12 deg along u so n.D crosses 0 (tilting past 90 deg from D = [0, 0, +1])
    S = 64; th = np.radians(12.0) * np.linspace(-1, 1, S)[None, :].repeat(S, 0)
    nm = np.stack([0.5 + 0.5 * np.sin(th), np.full((S, S), 0.5), 0.5 + 0.5 * np.cos(th)], -1).astype(np.float32)
    p = dict(name='outside', pos=pos, nrm=np.tile(n0, (4, 1)), uv=uv, idx=idx, col=np.full((8, 8, 3), 0.8, np.float32),
             colf=np.ones(4), nmap=nm, glass=False)
    zebra.tangents(p)
    sc = o3d.t.geometry.RaycastingScene(); sc.add_triangles(o3d.core.Tensor(pos), o3d.core.Tensor(idx.astype(np.uint32)))
    eye = np.array([0.0, 0.0, -2.0], np.float64); D = np.zeros((16, 64, 3), np.float64); D[..., 2] = 1.0
    xs = np.linspace(-0.03, 0.03, 64); ys = np.linspace(-0.3, 0.3, 16)
    # Perspective rays sweeping straight across the grazing quad
    px_, py_ = np.meshgrid(xs, ys); D[..., 0] = px_; D[..., 1] = py_; D /= np.linalg.norm(D, axis=-1, keepdims=True)
    v = zebra.shade([p], sc, [], eye, D)
    row = v['N'][8, v['valid'][8]]
    min_dot = float((row[:-1] * row[1:]).sum(1).min()) if len(row) > 4 else -1.0
    if len(row) < 8 or min_dot < 0.9:
        bad.append(f'zebra_grazing_flip: grazing mapped normal flipped across horizon (min adjacent dot {min_dot:.3f}, hits {len(row)})')
    else: print(f'  ok   zebra.shade keeps grazing mapped normals continuous across the horizon (min adjacent dot {min_dot:.4f} over {len(row)} hits)')

def uncut_cabin(bad):
    # #1214: the uncut cabin stage (`interior.py`) and its independent area-weighted through-glass gate (`interiorgate.py`).
    # Build a synthetic sealed box-car (4.6 m x 1.45 m x 1.9 m) with glass masked on front, rear and side windows above 0.85 m.
    # Must fail empty, pass after interior.py, stay triangulation-invariant when glass is subdivided 4x, fail when the cabin is
    # replaced with a tiny sliver, and fail gate_uncut.py PASS when --interiorgate fails.
    import subprocess, io, glbw, interior as I, interiorgate as IG
    # Narrow creases on both sides should beat a single-sided stripe and an isolated door handle.
    xs = np.arange(-1200, 1200, 4)
    light = np.full((2, 18, len(xs)), 115.0)
    light[0, :, xs == -400] = 5
    light[:, :3, xs == 600] = 20
    if I.panel_seams(xs, light, -80) is not None: bad.append('spurious door seams')
    light[:, :, xs == 920] = 42
    for i in range(18): light[:, i, xs == -192 + 4 * i] = 37
    if I.panel_seams(xs, light, -80) != (-158, 920): bad.append('door opening missed exterior seams')
    d = tempfile.mkdtemp(prefix='vw-cabin-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__))
    # Build a closed car-shaped shell: lower tub (0..850 mm) + greenhouse (850..1450 mm) with clean quads split into triangles.
    def make_shell(subdiv=False):
        verts, tris, uvs = [], [], []
        n = 4 if subdiv else 2
        def quad(p0, p1, p2, p3, glass_uv):
            u0, v0 = (0.75, 0.5) if glass_uv else (0.25, 0.5)
            p0, p1, p2, p3 = (np.array(p, float) for p in (p0, p1, p2, p3))
            base = len(verts)
            for j in range(n + 1):
                tj = j / n
                a = p0 * (1 - tj) + p3 * tj
                b = p1 * (1 - tj) + p2 * tj
                for i in range(n + 1):
                    ti = i / n
                    verts.append(a * (1 - ti) + b * ti)
                    uvs.append((u0, v0))
            for j in range(n):
                for i in range(n):
                    k = base + j * (n + 1) + i
                    tris.extend([[k, k + 1, k + n + 2], [k, k + n + 2, k + n + 1]])
        # Box from x -2.3..2.3, y 0..1.45, z -0.95..0.95 (metres; length_mm = 4600).
        X0, X1, Y0, YB, Y1, Z0, Z1 = -2.3, 2.3, 0.0, 0.85, 1.45, -0.95, 0.95
        WX0, WX1 = -1.2, 1.1  # greenhouse x span
        # Floor and roof
        quad([X0, Y0, Z0], [X1, Y0, Z0], [X1, Y0, Z1], [X0, Y0, Z1], False)
        quad([X0, Y1, Z1], [X1, Y1, Z1], [X1, Y1, Z0], [X0, Y1, Z0], False)
        # Lower sides (y 0..0.85) and front/rear ends (below beltline)
        quad([X0, Y0, Z1], [X1, Y0, Z1], [X1, YB, Z1], [X0, YB, Z1], False)
        quad([X1, Y0, Z0], [X0, Y0, Z0], [X0, YB, Z0], [X1, YB, Z0], False)
        quad([X1, Y0, Z1], [X1, Y0, Z0], [X1, YB, Z0], [X1, YB, Z1], False)
        quad([X0, Y0, Z0], [X0, Y0, Z1], [X0, YB, Z1], [X0, YB, Z0], False)
        # Upper sides: front/rear solid pillars + glass middle (WX0..WX1)
        for a, b, is_g in ((X0, WX0, False), (WX0, WX1, True), (WX1, X1, False)):
            quad([a, YB, Z1], [b, YB, Z1], [b, Y1, Z1], [a, Y1, Z1], is_g)
            quad([b, YB, Z0], [a, YB, Z0], [a, Y1, Z0], [b, Y1, Z0], is_g)
        # Upper front (windshield) and rear (rear glass)
        quad([X1, YB, Z1], [X1, YB, Z0], [X1, Y1, Z0], [X1, Y1, Z1], True)
        quad([X0, YB, Z0], [X0, YB, Z1], [X0, Y1, Z1], [X0, Y1, Z0], True)
        return np.array(verts, np.float32), np.array(tris, np.uint32).ravel(), np.array(uvs, np.float32)

    def write_car(path, subdiv=False):
        pos, idx, uv = make_shell(subdiv)
        col = np.full((8, 8, 4), (190, 190, 195, 255), np.uint8)
        msk = np.zeros((8, 8, 4), np.uint8); msk[:, 4:, 0] = 255; msk[:, :, 3] = 255
        png = lambda a: (lambda b: (Image.fromarray(a).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
        blobs = [pos.tobytes(), uv.tobytes(), idx.tobytes(), png(col), png(msk)]
        views, off = [], 0
        for b in blobs: views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)}); off += len(b) + (-len(b) % 4)
        body = b''.join(b + b'\0' * (-len(b) % 4) for b in blobs)
        J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}],
             'buffers': [{'byteLength': len(body)}], 'bufferViews': views,
             'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                           {'bufferView': 1, 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'},
                           {'bufferView': 2, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
             'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'TEXCOORD_0': 1}, 'indices': 2, 'material': 0}]}],
             'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}}, 'extras': {'maskTexture': {'index': 1}}}],
             'textures': [{'source': 0}, {'source': 1}],
             'images': [{'bufferView': 3, 'mimeType': 'image/png'}, {'bufferView': 4, 'mimeType': 'image/png'}]}
        js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4)
        with open(path, 'wb') as f:
            f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body)))
            f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
            f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)

    wheels = {'wheels': {'front_left': {'arch_centre_mm': [1400, 350, -900]}, 'front_right': {'arch_centre_mm': [1400, 350, 900]},
                         'rear_left': {'arch_centre_mm': [-1400, 350, -900]}, 'rear_right': {'arch_centre_mm': [-1400, 350, 900]}}}
    json.dump(wheels, open(f'{d}/wheels.json', 'w'))
    write_car(f'{d}/empty.glb', subdiv=False); write_car(f'{d}/subdiv.glb', subdiv=True)
    # 1. Empty car fails interiorgate
    subprocess.run([sys.executable, '-I', '-B', f'{here}/interiorgate.py', f'{d}/empty.glb', f'{d}/wheels.json', '4600', f'{d}/g-empty.json'], check=True, capture_output=True)
    ge = json.load(open(f'{d}/g-empty.json'))
    if ge['PASS'] or 'no cabin' not in ge['why']: bad.append(f'uncut_cabin: empty car passed interiorgate: {ge}'); return
    # 2. interior.py populates cabin -> interiorgate passes
    subprocess.run([sys.executable, '-I', '-B', f'{here}/interior.py', f'{d}/empty.glb', f'{d}/wheels.json', '4600', f'{d}/filled.glb', f'{d}/int.json'], check=True, capture_output=True)
    subprocess.run([sys.executable, '-I', '-B', f'{here}/interiorgate.py', f'{d}/filled.glb', f'{d}/wheels.json', '4600', f'{d}/g-filled.json'], check=True, capture_output=True)
    gf = json.load(open(f'{d}/g-filled.json'))
    if not gf['PASS']: bad.append(f'uncut_cabin: filled car failed interiorgate: {gf}'); return
    # Asymmetric emblem: red left, blue right. Check the actual atlas and the driver's view in both axle orientations.
    mark = np.zeros((64, 64, 4), np.uint8)
    mark[8:56, 8:32] = [240, 0, 0, 255]
    mark[8:56, 32:56] = [0, 0, 240, 255]
    I.Image.fromarray(mark).save(f'{d}/brand.png')
    # Hold five differently sized bodies and glass spans, including an offset short cab, in both axle orientations.
    # Transform the sealed shell, then run the actual fitter and re-read its emitted GLB for each case.
    for kind, length, height, width, belt, tail, nose, sx, want in [
        ('compact', 3.4, 1.28, 1.49, .79, -.77, .76, -1, 'bench'),
        ('coupe', 4.4, 1.07, 1.86, .68, -.63, .70, 1, 'two-seat'),
        ('sedan', 4.8, 1.32, 1.92, .84, -1.25, .96, 1, 'bench'),
        ('suv', 5.0, 1.72, 2.16, 1.0, -1.65, 1.02, -1, 'bench'),
        ('truck', 6.8, 2.3, 2.46, 1.43, 1.55, 2.46, 1, 'two-seat'),
    ]:
        shell, buf = glbw.load(f'{d}/empty.glb')
        p, t, u, mask = I.outside_of(shell, buf)
        p[:, 0] = np.interp(p[:, 0], [-2.3, -1.2, 1.1, 2.3], [-length/2, tail, nose, length/2]) * sx
        p[:, 1] = np.interp(p[:, 1], [0, .85, 1.45], [0, belt, height])
        p[:, 2] *= sx * width / 1.9
        emblem = f'{d}/brand.png' if kind in ('compact', 'truck') else None
        v, n, tex, idx, report = I.build(p, t, u, mask, length * 1000, sx, bool(emblem))
        car, blobs = I.add_cabin(shell, buf, v, n, tex, idx, report, emblem)
        blobs[0] = p.astype(np.float32).tobytes()
        glbw.save(f'{d}/{kind}.glb', car, buf, blobs)
        doc, data = glbw.load(f'{d}/{kind}.glb')
        c, ct = IG.cabin_of(doc, data)
        frame = I.Frame(p, length * 1000, sx)
        node = next(a for a in doc['nodes'] if a['name'] == 'cabin')
        prim = doc['meshes'][node['mesh']]['primitives'][0]
        uv = I.accessor(doc, data, prim['attributes']['TEXCOORD_0'])
        atlas = I.image(doc, data, doc['materials'][prim['material']]['pbrMetallicRoughness']['baseColorTexture']['index'])
        tags = node['extras']['upholstery']
        if len(set(map(tuple, tags))) != 3 or not all(np.any(np.all(uv == pair, axis=1)) for pair in tags):
            bad.append(f'{kind}: missing upholstery panels'); return
        if node['extras']['wheelBadgeFaces'] != (6 if emblem else 0) or atlas.shape[:2] != ((128, 256) if emblem else (16, 16)):
            bad.append(f'{kind}: unexpected badge atlas'); return
        if emblem:
            face = uv[:, 0] > .5
            xyz = frame.to(c)[face]
            if (len(xyz) != 18 or xyz[:, 2].max() >= 0 or np.corrcoef(xyz[:, 2], uv[face, 0])[0, 1] < .99
                    or np.corrcoef(xyz[:, 1], uv[face, 1])[0, 1] > -.99 or atlas[64, 180, 0] < 200 or atlas[64, 204, 2] < 200):
                bad.append(f'{kind}: incorrect or mirrored steering emblem'); return
        fault = IG.entry_fault(doc, frame.to(c), ct, uv)
        if fault or report['layout'] != want or IG.measure_poke(frame.to(p), t, frame.to(c), ct)[0]:
            bad.append(f"{kind}: {fault or report['layout']}, wanted {want} inside the shell"); return
        if 'insert obscured' not in (IG.entry_fault(doc, frame.to(c), ct, np.zeros_like(uv)) or ''):
            bad.append(f'{kind}: missing door upholstery passed'); return
        # Leaving a second copy of the card behind fails even though the closed view is identical.
        start, count = report['entry']['left']
        clipped = frame.to(c)
        frame_ids = ct[start:start + count].ravel()
        clipped[frame_ids, 1] = np.minimum(clipped[frame_ids, 1], report['entry']['belt'])
        if 'window frame missing' not in (IG.entry_fault(doc, clipped, ct) or ''):
            bad.append(f'{kind}: frameless panel passed'); return
        blocked = np.vstack([ct, ct[start:start + count]])
        if 'blocks entry' not in (IG.entry_fault(doc, frame.to(c), blocked) or ''):
            bad.append(f'{kind}: missed the fixed wall across the entrance'); return
    print('  ok   five cabin fits: compact, coupe, sedan, SUV, short truck cab. Fixed door trim fails all five')
    # 3. Subdividing glass 4x on the SAME cabin gives essentially the same score (triangulation invariance)
    Jf, Bf = glbw.load(f'{d}/filled.glb'); Cf, CTf = IG.cabin_of(Jf, Bf)
    Js, Bs = glbw.load(f'{d}/subdiv.glb'); ps, ts, uvs, ms = I.outside_of(Js, Bs); Fs = I.Frame(ps, 4600.0, 1.0)
    gs_mask = IG.glass_panes(Fs.to(ps), ts, I.glass_triangles(ts, uvs, ms)); Ps = Fs.to(ps); bs = IG.beltline_y(Ps, ts, gs_mask)
    vs_sub, sub_share, sub_upper, sub_worst, sub_q = IG.measure(Ps, ts, gs_mask, Fs.to(Cf), CTf, bs)
    if sub_q == 0 or abs(sub_share - gf['share']) > 0.02 or abs(sub_worst - gf['worst_view']) > 0.03 or abs(sub_upper - gf['upper_share']) > 0.02:
        bad.append(f'uncut_cabin: glass subdivision moved score ({gf["share"]}/{gf["worst_view"]}/{gf["upper_share"]} -> {sub_share:.3f}/{sub_worst:.3f}/{sub_upper:.3f})'); return
    gs = {'share': sub_share, 'worst_view': sub_worst}
    # 3b. Headrests sit over their seat backs (not floated ~18 cm forward by a sign flip)
    m_box = I.measure(Ps, ts, gs_mask)
    parts_box, _ = I.layout(m_box, 100.0, lambda _x: 1420.0)
    # Compare the actual seat pads to the headrests, including their posts' gap.
    pads = [v for v, _, slot, _ in parts_box if slot[0] == 0]
    rests = [v for v in pads if 120 < np.ptp(v[:, 1]) < 190 and np.ptp(v[:, 0]) < 200]
    backs = [v for v in pads if np.ptp(v[:, 1]) > 220]
    if len(rests) != 2: bad.append('uncut_cabin: missing front headrests'); return
    for v in rests:
        x, y, z = v.mean(0)
        if not any(abs(b[:, 2].mean() - z) < 100 and abs(b[b[:, 1] > b[:, 1].max() - 40, 0].mean() - 90 - x) < 80
                   and 0 < v[:, 1].min() - b[:, 1].max() < 110 for b in backs):
            bad.append('uncut_cabin: front headrest off its backrest'); return
    def cube(c, size):
        import open3d as o3d
        mesh = o3d.geometry.TriangleMesh.create_box(*size)
        return np.asarray(mesh.vertices) + c - np.array(size) / 2, np.asarray(mesh.triangles)
    # 4. Tiny sliver cabin (50 mm cube at centre) AND flat beltline lid (no seats/headrests above beltline) both fail
    J, B = glbw.load(f'{d}/empty.glb'); pos, tri, uv, mask = I.outside_of(J, B); F = I.Frame(pos, 4600.0, 1.0)
    glass = IG.glass_panes(F.to(pos), tri, I.glass_triangles(tri, uv, mask)); P = F.to(pos); belt = IG.beltline_y(P, tri, glass)
    sv, st = cube((0, 500, 0), (50, 50, 50))
    _, tiny_share, _, _, _ = IG.measure(P, tri, glass, sv, st, belt)
    if tiny_share >= IG.FLOOR: bad.append(f'uncut_cabin: tiny 50 mm cabin cube passed ({tiny_share:.3f})'); return
    lv, lt = cube((0, belt - 40, 0), (3800, 20, 1700))
    _, lid_share, lid_upper, _, _ = IG.measure(P, tri, glass, lv, lt, belt)
    if lid_upper >= IG.UPPER_FLOOR: bad.append(f'uncut_cabin: flat beltline lid without seats passed upper_share ({lid_upper:.3f}, share {lid_share:.3f})'); return
    # 4b. Cabin poking 30 mm outside the body must fail poke check
    pv, pt = cube((-2350, 500, 0), (100, 100, 100))
    poke_n, poke_mm = IG.measure_poke(P, tri, pv, pt)
    if poke_n == 0 or poke_mm <= 0.0: bad.append(f'uncut_cabin: cabin poking outside shell was not caught ({poke_n}, {poke_mm})'); return
    # 4c. Interior-crossing poke: all 7 sample points strictly inside a shell while a narrow shell fin pokes through the triangle interior
    box_v, box_t = cube((0, 500, 0), (2000, 1000, 2000))
    fin_v, fin_t = cube((150, 500, 0), (30, 600, 30))
    sh_v = np.concatenate([box_v, fin_v]); sh_t = np.concatenate([box_t, fin_t + len(box_v)])
    # Cabin triangle spanning x=[-400, 400], z=[-400, 400] at y=500: vertices, midpoints and centroid are all far from (150, 500, 0)
    cab_v = np.array([[-400.0, 500.0, -400.0], [400.0, 500.0, -400.0], [0.0, 500.0, 400.0]])
    cab_t = np.array([[0, 1, 2]], np.int64)
    cross_n, _ = IG.measure_poke(sh_v, sh_t, cab_v, cab_t)
    if cross_n == 0: bad.append('uncut_cabin: interior shell crossing between 7 sample points was not caught by measure_poke'); return
    # 4d. Disconnected glass speck under 150 cm² is ignored by glass_panes (opaque in game)
    sp_v = np.array([[0.0, 1000.0, 0.0], [80.0, 1000.0, 0.0], [0.0, 1000.0, 80.0]])
    sp_t = np.array([[0, 1, 2]], np.int64)
    if IG.glass_panes(sp_v, sp_t, np.array([True])).any():
        bad.append('uncut_cabin: 32 cm² disconnected glass speck was not excluded by glass_panes'); return
    # 4e. Qualifying view with zero filled+hollow (all rays exit through far glass) is NOT skipped -> worst == 0.0
    _, _, _, empty_worst, empty_q = IG.measure(P, tri, glass, None, None, -1000.0)
    if empty_q == 0 or empty_worst != 0.0:
        bad.append(f'uncut_cabin: qualifying all-through view was skipped (q={empty_q}, worst={empty_worst})'); return
    # 5. gate_uncut.py folds --interiorgate and fails PASS when cabin fails
    json.dump({'PASS': True, 'why': 'ok', 'glass_rows': {}}, open(f'{d}/m.json', 'w'))
    json.dump({'PASS': True, 'why': 'ok'}, open(f'{d}/l.json', 'w'))
    json.dump({'pass': True}, open(f'{d}/w.json', 'w'))
    json.dump({'limit_edge_mm_p95': 15.0, 'glass_source': 'mask', 'views': {'side': {'mm_per_px': 3.0, 'paint': {'measured_m2': 1.0, 'edge_mm_p95': 5.0}, 'glass': {'measured_m2': 0.5, 'edge_mm_p95': 5.0}}}}, open(f'{d}/z.json', 'w'))
    json.dump({'pass_at_0.8': {'car': True}, 'min_share_of_ref': {'car': 0.9}}, open(f'{d}/c.json', 'w'))
    subprocess.run([sys.executable, '-I', '-B', f'{here}/gate_uncut.py', f'{d}/m.json', f'{d}/l.json', f'{d}/w.json', f'{d}/z.json', f'{d}/c.json', f'{d}/gate-fail.json', '--interiorgate', f'{d}/g-empty.json'], check=True, capture_output=True)
    subprocess.run([sys.executable, '-I', '-B', f'{here}/gate_uncut.py', f'{d}/m.json', f'{d}/l.json', f'{d}/w.json', f'{d}/z.json', f'{d}/c.json', f'{d}/gate-pass.json', '--interiorgate', f'{d}/g-filled.json'], check=True, capture_output=True)
    gfail, gpass = json.load(open(f'{d}/gate-fail.json')), json.load(open(f'{d}/gate-pass.json'))
    if gfail['PASS'] or gfail['rows']['cabin']['pass'] or not gpass['PASS'] or not gpass['rows']['cabin']['pass']:
        bad.append(f'uncut_cabin: gate_uncut --interiorgate folding broken: fail={gfail["PASS"]} pass={gpass["PASS"]}'); return
    print(f'  ok   uncut cabin gate: empty fails, fitted passes ({gf["share"]:.3f} / worst {gf["worst_view"]:.3f} / upper {gf["upper_share"]:.3f}), 4x subdiv matches ({gs["share"]:.3f} / {gs["worst_view"]:.3f}), lid fails upper ({lid_upper:.3f}), poke fails ({poke_n} tris), headrests aligned, gate_uncut folds cabin row')


def badge_stage(bad):
    """The brand badge stage and its gate (#1373, badgegate.selftest): a pass-through with no brand, a badge part at each end on the
    centreline, bytes the same twice, pictures on a flat backdrop keyed and a busy one refused, and made faults (repaintable, sunk, lifted,
    off the centreline, facing the sky, a bitten rim) each failing their row."""
    import badgegate
    old = os.environ.get('CAR_MM')
    try: bad += badgegate.selftest()
    finally:
        if old is None: os.environ.pop('CAR_MM', None)
        else: os.environ['CAR_MM'] = old


def glassfit_outlier_trim(bad):
    """Regression (#1970): ~1% stray glass-masked pixels on an opposite-side mirror (>500 mm off plane)
    inflated the L2 SVD thickness ratio in glassfit.pane() and caused valid flat side windows to be rejected."""
    import glassfit
    mm = 4600.0
    # 2000 points on a gently curved left side window facing [0, 0.3, -1] (normalised)
    d = glassfit.DIRECTIONS[2]
    rng = np.random.default_rng(7)
    u = rng.uniform(-0.12, 0.12, 2000)
    v = rng.uniform(-0.04, 0.04, 2000)
    # Build orthonormal frame with d as plane normal
    t1 = np.array([1.0, 0.0, 0.0])
    t2 = np.cross(d, t1); t2 /= np.linalg.norm(t2)
    pts_win = np.outer(u, t1) + np.outer(v, t2) + np.outer(0.02 * (u * u + v * v), d)
    nrm_win = np.tile(d, (len(pts_win), 1)).astype(np.float32)
    # Add 5% far-offset strays (~1100 mm off-plane, e.g. opposite mirror / spoiler fin)
    off = np.outer(rng.uniform(0.35, 0.50, 100), t1) + np.outer(rng.uniform(-0.02, 0.02, 100), t2) + np.outer(np.full(100, -1100.0 / mm), d)
    pts = np.vstack([pts_win, off]).astype(np.float32)
    nrms = np.vstack([nrm_win, np.tile(d, (100, 1)).astype(np.float32)])
    # Without direction-based outlier trimming, the L2 SVD rejects the valid pane
    old_res = glassfit.pane(pts, nrms, mm, direction=None)
    new_res = glassfit.pane(pts, nrms, mm, direction=d)
    if old_res is not None:
        bad.append('glassfit outlier regression: test fixture did not reproduce pre-fix L2 SVD rejection')
    elif new_res is None or len(new_res[0]) < 1900:
        bad.append(f'glassfit outlier regression: valid side window still rejected with direction trimming ({None if new_res is None else len(new_res[0])})')
    else:
        # A genuine 3D scattered cloud must still be rejected
        cube = rng.uniform(-0.15, 0.15, (2000, 3)).astype(np.float32)
        if glassfit.pane(cube, nrm_win, mm, direction=d) is not None:
            bad.append('glassfit outlier regression: 3D cube cloud was falsely accepted as a pane')
        else:
            print(f'  ok   glassfit outlier trim: 5% far off-plane outliers fail untrimmed SVD, pass trimmed ({len(new_res[0])}/{len(pts)} pts), 3D cloud rejected')


def glassfit_pitched_windshield(bad):
    """Regression (#1970): the flat sunroof bucket ([0, 1, 0]) must not steal the upper rim of
    a forward-pitched windshield (nx > 0.18), while flat/rearward panoramic roofs stay in bucket 4
    and a separate forward-pitched domed roof behind a header falls back cleanly without killing
    the windshield fit."""
    import glassfit
    nx_grid, ny_grid = 20, 20

    def run_case(ws_fn, roof_fn):
        pos_list, nrm_list, uv_list, idx_list = [], [], [], []
        def add_patch(u0, u1, v0, v1, fn):
            base = len(pos_list)
            for j in range(ny_grid + 1):
                tv = j / ny_grid
                for i in range(nx_grid + 1):
                    tu = i / nx_grid
                    p, n = fn(tu, tv)
                    n = n / np.linalg.norm(n)
                    pos_list.append(p); nrm_list.append(n)
                    uv_list.append((u0 + tu * (u1 - u0), v0 + tv * (v1 - v0)))
            for j in range(ny_grid):
                for i in range(nx_grid):
                    k = base + j * (nx_grid + 1) + i
                    idx_list.extend([[k, k + 1, k + nx_grid + 2], [k, k + nx_grid + 2, k + nx_grid + 1]])
        add_patch(0.05, 0.45, 0.10, 0.90, ws_fn)
        add_patch(0.55, 0.95, 0.10, 0.90, roof_fn)
        # Anchor triangles spanning x in [-2.3, 2.3] so ptp(pos[:, 0]) == 4.6 m
        for xa, uu in ((-2.3, 0.005), (2.3, 0.995)):
            b = len(pos_list)
            pos_list.extend([[xa, 0.0, 0.0], [xa, 0.01, 0.0], [xa, 0.0, 0.01]])
            nrm_list.extend([[0.0, 1.0, 0.0]] * 3)
            uv_list.extend([(uu, 0.005), (uu, 0.008), (uu + 0.002, 0.005)])
            idx_list.append([b, b + 1, b + 2])
        mesh = dict(
            pos=np.asarray(pos_list, np.float32), nrm=np.asarray(nrm_list, np.float32),
            uv=np.asarray(uv_list, np.float32), idx=np.asarray(idx_list, np.int32),
        )
        W = 128
        glass = np.zeros((W, W), np.uint8)
        glass[int(0.12 * W):int(0.88 * W), int(0.07 * W):int(0.43 * W)] = 255
        glass[int(0.12 * W):int(0.88 * W), int(0.57 * W):int(0.93 * W)] = 255
        tex = np.zeros((W, W, 3), np.uint16)
        tex[..., 0] = 32768; tex[..., 1] = 32768; tex[..., 2] = 65535
        surfaces = []
        updated = glassfit.fit(mesh, glass, tex, 4600.0, surfaces)
        return surfaces, updated

    # Case 1: curved forward-pitched windshield (nx ~0.48 at foot to ~0.22 at top, crossing the
    # 18.4 deg bisector nx=0.316) + rearward-sloping panoramic roof (nx=-0.21).
    def ws_curved(tu, tv):
        z = (tu - 0.5) * 1.1; x = 1.2 - 0.8 * tv
        y = 0.72 + 0.8 * (0.55 * tv - 0.165 * tv * tv)
        dy_ds = 0.8 * (0.55 - 0.33 * tv)
        return np.array([x, y, z], np.float32), np.array([dy_ds, 0.8, 0.0], np.float32)

    def roof_rearward(tu, tv):
        z = (tu - 0.5) * 0.9; x = 0.1 - 0.8 * tv
        y = 1.18 - 0.215 * (0.1 - x)
        return np.array([x, y, z], np.float32), np.array([-0.21, 0.978, 0.0], np.float32)

    surfs1, upd1 = run_case(ws_curved, roof_rearward)
    roof1 = [s for s in surfs1 if abs(s['direction'][0]) < 0.1 and s['direction'][1] > 0.95]
    front1 = [s for s in surfs1 if s['direction'][0] > 0.4 and s['direction'][1] > 0.6]
    if not front1 or not roof1:
        bad.append(f'glassfit pitched windshield: expected front and roof surfaces, got {len(surfs1)}')
        return
    if roof1[0]['origin'][0] > 0.0 or front1[0]['origin'][0] > 0.90:
        bad.append(f'glassfit pitched windshield: windshield split (front_x={front1[0]["origin"][0]:.3f}, roof_x={roof1[0]["origin"][0]:.3f})')
        return

    # Case 2: separate windshield + separate forward-pitched domed roof behind a header (front edge
    # slope nx=0.25..0.32). Merging them fails pane(), so fallback must preserve BOTH surfaces.
    def ws_steep(tu, tv):
        z = (tu - 0.5) * 1.1; x = 1.2 - 0.6 * tv
        y = 0.72 + 0.6 * 0.75 * tv
        return np.array([x, y, z], np.float32), np.array([0.6, 0.8, 0.0], np.float32)

    def roof_domed_fwd(tu, tv):
        z = (tu - 0.5) * 0.9; x = 0.15 - 0.9 * tv  # behind a 0.45 m header
        # Gently domed roof whose front edge pitches forward at nx ~0.28 and rear slopes back at nx ~-0.12
        slope = 0.28 - 0.40 * tv
        y = 1.28 + 0.9 * (0.28 * tv - 0.20 * tv * tv)
        return np.array([x, y, z], np.float32), np.array([slope, 1.0, 0.0], np.float32)

    surfs2, upd2 = run_case(ws_steep, roof_domed_fwd)
    roof2 = [s for s in surfs2 if abs(s['direction'][0]) < 0.1 and s['direction'][1] > 0.95]
    front2 = [s for s in surfs2 if s['direction'][0] > 0.4 and s['direction'][1] > 0.6]
    if not front2 or not roof2 or upd2 < 7000:
        bad.append(f'glassfit domed roof fallback: expected both windshield and domed roof preserved, got front={bool(front2)} roof={bool(roof2)} upd={upd2}')
    else:
        print(f'  ok   glassfit pitched windshield: curved ws (nx 0.48..0.22) united in dir 0 (x={front1[0]["origin"][0]:.2f}), rearward roof in dir 4 (x={roof1[0]["origin"][0]:.2f}); separate forward-domed roof falls back cleanly ({upd2} texels)')


def tapered_door_card(bad):
    """Regression (#1970): a wide-haunch shell whose front shoulder pinches sharply inward at the
    A-pillar (970 mm lower door -> 720 mm front beltline) must not tilt the door backing through
    the upholstery insert during clamp_inside."""
    import subprocess, io
    d = tempfile.mkdtemp(prefix='vw-taper-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__))
    # Wide lower/rear door (0.97 m) pinching smoothly inward at the front shoulder (x=0.15..0.60, y=0.58..0.73)
    # to 0.72 m at the front beltline and 0.62 m at the roof.
    def z_of(x, y):
        t_x = float(np.clip((x - 0.15) / 0.45, 0.0, 1.0))
        z_belt = 0.95 * (1.0 - t_x) + 0.72 * t_x
        if y <= 0.58: return 0.97
        if y <= 0.73:
            ty = (y - 0.58) / 0.15
            return 0.97 * (1.0 - ty) + z_belt * ty
        ty = float(np.clip((y - 0.73) / (1.02 - 0.73), 0.0, 1.0))
        return z_belt * (1.0 - ty) + 0.62 * ty

    verts, tris, uvs = [], [], []
    xs = np.linspace(-2.25, 2.25, 25)
    ys = np.array([0.0, 0.30, 0.58, 0.66, 0.73, 0.87, 1.02])
    for sgn in (1, -1):
        for j in range(len(ys) - 1):
            for i in range(len(xs) - 1):
                x0, x1 = xs[i], xs[i + 1]; y0, y1 = ys[j], ys[j + 1]
                xm, ym = (x0 + x1) / 2, (y0 + y1) / 2
                is_g = (ym > 0.73) and (-0.60 <= xm <= 0.85)
                u0 = (0.75, 0.5) if is_g else (0.25, 0.5)
                p00 = [x0, y0, sgn * z_of(x0, y0)]; p10 = [x1, y0, sgn * z_of(x1, y0)]
                p11 = [x1, y1, sgn * z_of(x1, y1)]; p01 = [x0, y1, sgn * z_of(x0, y1)]
                b = len(verts); verts.extend([p00, p10, p11, p01]); uvs.extend([u0] * 4)
                if sgn > 0: tris.extend([[b, b + 1, b + 2], [b, b + 2, b + 3]])
                else: tris.extend([[b, b + 2, b + 1], [b, b + 3, b + 2]])
    for i in range(len(xs) - 1):
        x0, x1 = xs[i], xs[i + 1]
        b = len(verts)
        verts.extend([[x0, 0.0, -z_of(x0, 0.0)], [x1, 0.0, -z_of(x1, 0.0)], [x1, 0.0, z_of(x1, 0.0)], [x0, 0.0, z_of(x0, 0.0)]])
        uvs.extend([(0.25, 0.5)] * 4); tris.extend([[b, b + 1, b + 2], [b, b + 2, b + 3]])
        b = len(verts)
        verts.extend([[x0, 1.02, z_of(x0, 1.02)], [x1, 1.02, z_of(x1, 1.02)], [x1, 1.02, -z_of(x1, 1.02)], [x0, 1.02, -z_of(x0, 1.02)]])
        uvs.extend([(0.25, 0.5)] * 4); tris.extend([[b, b + 1, b + 2], [b, b + 2, b + 3]])
    for j in range(len(ys) - 1):
        y0, y1 = ys[j], ys[j + 1]; ym = (y0 + y1) / 2
        u0 = (0.75, 0.5) if ym > 0.73 else (0.25, 0.5)
        b = len(verts)
        verts.extend([[2.25, y0, z_of(2.25, y0)], [2.25, y0, -z_of(2.25, y0)], [2.25, y1, -z_of(2.25, y1)], [2.25, y1, z_of(2.25, y1)]])
        uvs.extend([u0] * 4); tris.extend([[b, b + 1, b + 2], [b, b + 2, b + 3]])
        b = len(verts)
        verts.extend([[-2.25, y0, -z_of(-2.25, y0)], [-2.25, y0, z_of(-2.25, y0)], [-2.25, y1, z_of(-2.25, y1)], [-2.25, y1, -z_of(-2.25, y1)]])
        uvs.extend([u0] * 4); tris.extend([[b, b + 1, b + 2], [b, b + 2, b + 3]])

    pos = np.array(verts, np.float32); idx = np.array(tris, np.uint32).ravel(); uv = np.array(uvs, np.float32)
    col = np.full((8, 8, 4), (210, 120, 40, 255), np.uint8)
    msk = np.zeros((8, 8, 4), np.uint8); msk[:, 4:, 0] = 255; msk[:, :, 3] = 255
    png = lambda a: (lambda b: (Image.fromarray(a).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    blobs = [pos.tobytes(), uv.tobytes(), idx.tobytes(), png(col), png(msk)]
    views, off = [], 0
    for b in blobs: views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)}); off += len(b) + (-len(b) % 4)
    body = b''.join(b + b'\0' * (-len(b) % 4) for b in blobs)
    J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}],
         'buffers': [{'byteLength': len(body)}], 'bufferViews': views,
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                       {'bufferView': 1, 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'},
                       {'bufferView': 2, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'TEXCOORD_0': 1}, 'indices': 2, 'material': 0}]}],
         'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}}, 'extras': {'maskTexture': {'index': 1}}}],
         'textures': [{'source': 0}, {'source': 1}],
         'images': [{'bufferView': 3, 'mimeType': 'image/png'}, {'bufferView': 4, 'mimeType': 'image/png'}]}
    js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4)
    with open(f'{d}/taper.glb', 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body)))
        f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)
    wheels = {'wheels': {'front_left': {'arch_centre_mm': [1350, 320, -900]}, 'front_right': {'arch_centre_mm': [1350, 320, 900]},
                         'rear_left': {'arch_centre_mm': [-1350, 320, -900]}, 'rear_right': {'arch_centre_mm': [-1350, 320, 900]}}}
    json.dump(wheels, open(f'{d}/wheels.json', 'w'))
    subprocess.run([sys.executable, '-I', '-B', f'{here}/interior.py', f'{d}/taper.glb', f'{d}/wheels.json', '4500', f'{d}/filled.glb', f'{d}/int.json'], check=True, capture_output=True)
    subprocess.run([sys.executable, '-I', '-B', f'{here}/interiorgate.py', f'{d}/filled.glb', f'{d}/wheels.json', '4500', f'{d}/gate.json'], check=False, capture_output=True)
    gt = json.load(open(f'{d}/gate.json'))
    if not gt['entry'] or gt['poke_tris'] != 0:
        bad.append(f'tapered door card: front-pinched supercar shoulder failed entry/poke: entry={gt["entry"]}, poke={gt["poke_tris"]}, why={gt["why"]}')
    else:
        print(f'  ok   tapered door card: 970->720 mm front-pinched shoulder passes entry & zero poke (tris={gt["cabin_triangles"]})')


def skin_tail_deglare(bad):
    """Regression (#1970): studio-glare subtraction inside skin.deglare_tail_lens() runs strictly
    inside the registered 3D tail-lamp mask, keeping red body paint adjacent to the lens and white
    reverse centres untouched while keeping bright lens glints monotonically brighter than the lens."""
    import skin
    rgb = np.array([
        [195.0,  50.0,  55.0],  # 0: glare-washed red tail lens (inside mask)
        [230.0, 150.0, 155.0],  # 1: bright specular glint inside red tail lens
        [210.0, 205.0, 205.0],  # 2: white reverse lens inside tail mask
        [185.0,  45.0,  48.0],  # 3: red body paint 1 px outside tail mask (is_tail=False)
        [185.0,  45.0,  48.0],  # 4: red body paint at zero socket ramp (glass=0)
        [158.0,   9.0,  19.0],  # 5: already de-lit hosted tail lens
    ], dtype=np.float32)
    is_tail = np.array([True, True, True, False, True, True])
    glass = np.array([1.0, 1.0, 1.0, 1.0, 0.0, 1.0], dtype=np.float32)
    out = skin.deglare_tail_lens(rgb, is_tail, glass)
    if not (140.0 <= out[0, 0] <= 160.0 and out[0, 1] <= 10.0 and out[0, 2] <= 15.0):
        bad.append(f'skin.deglare_tail_lens: red lens not de-glared cleanly: {out[0].tolist()}')
    elif not (out[1, 0] > out[0, 0] and out[1, 1] <= 20.0):
        bad.append(f'skin.deglare_tail_lens: bright lens glint inverted darker than lens ({out[1].tolist()} vs {out[0].tolist()})')
    elif not np.allclose(out[2], rgb[2], atol=0.5):
        bad.append(f'skin.deglare_tail_lens: white reverse lens altered: {out[2].tolist()}')
    elif not np.allclose(out[3], rgb[3], atol=1e-4) or not np.allclose(out[4], rgb[4], atol=1e-4):
        bad.append(f'skin.deglare_tail_lens: adjacent red body paint altered: {out[3].tolist()} / {out[4].tolist()}')
    elif out[5, 0] < 145.0:
        bad.append(f'skin.deglare_tail_lens: already de-lit lens over-darkened: {out[5].tolist()}')
    else:
        print(f'  ok   skin.deglare_tail_lens: lens {out[0].round(1).tolist()}, glint {out[1].round(1).tolist()} (monotonic), reverse & adjacent red paint untouched')


def canonical_import_adapter(bad):
    """Canonical-frame local-mesh import adapter (#1970): X/Z/Z-up rotation equivalence, TRS baking,
    winding repair, WebP->PNG re-encode, bare-geometry 4-view projection, and double-wall stripping."""
    import canonical_import
    try:
        canonical_import.selftest()
    except Exception as exc:
        bad.append(f'canonical_import.selftest failed: {exc}')


def zebra_rear_ripple(bad):
    """Diagnostic coverage (#1970): zebra.py exposes rear/rear34 cameras, measured_share, and
    surface_ripple_metrics that separate broad sign-changing panel ripples from both smooth panels
    and single coherent narrow creases without turning diagnostic metrics into acceptance thresholds."""
    import math, zebra as ZB
    lo = np.array([-2.3, 0.0, -0.9]); hi = np.array([2.3, 1.35, 0.9])
    for front, sign in (('x>0', 1.0), ('x<0', -1.0)):
        vw = ZB.views_of(lo, hi, front)
        if 'rear' not in vw or 'rear34' not in vw:
            bad.append(f'zebra.views_of({front}) missing rear/rear34: {sorted(vw)}')
            return
        if vw['rear'][1][0] * sign >= 0:
            bad.append(f'zebra.views_of({front}) rear camera does not look from -fwd: {vw["rear"][1]}')
            return
    H, W = 180, 320
    mmpx = 3.0
    yy, xx = np.mgrid[:H, :W]
    region = np.ones((H, W), dtype=bool)
    jump = np.zeros((H, W), dtype=bool)

    def mk_norm(ax, ay):
        n = np.stack([ax, ay, np.ones_like(ax)], axis=-1)
        return n / np.linalg.norm(n, axis=-1, keepdims=True)

    # 1. Smooth gently curved panel (normal turns ~0.008 deg/mm)
    n_smooth = mk_norm((xx - W * 0.5) * 0.0004, (yy - H * 0.5) * 0.0004)
    m_smooth = ZB.surface_ripple_metrics(n_smooth, region, jump, region, mmpx)

    # 2. Broad sign-changing panel ripples (60 mm wavelength, +/-12 deg normal oscillation)
    amp = math.tan(math.radians(12.0))
    wave = amp * np.sin(2.0 * np.pi * (xx * mmpx) / 60.0)
    n_ripple = mk_norm(wave * 0.5, wave)
    m_ripple = ZB.surface_ripple_metrics(n_ripple, region, jump, region, mmpx)

    # 3. Clean panel with ONE coherent narrow 25-deg horizontal crease across the middle
    n_crease = mk_norm(np.zeros((H, W)), np.where(yy < H // 2, -0.22, 0.22))
    smooth_away_from_crease = region.copy()
    smooth_away_from_crease[H // 2 - 8:H // 2 + 8, :] = False
    m_crease = ZB.surface_ripple_metrics(n_crease, region, jump, smooth_away_from_crease, mmpx)

    # 4. Two smooth oppositely-sloped panels separated by a 1-px depth jump must NOT bridge turns or sign flips
    n_split = mk_norm(np.zeros((H, W)), np.where(xx < W // 2, -0.3 + xx * 0.004, 0.3 - (xx - W // 2) * 0.004))
    jump_split = np.zeros((H, W), dtype=bool)
    jump_split[:, W // 2] = True
    m_split = ZB.surface_ripple_metrics(n_split, region, jump_split, region & ~jump_split, mmpx)

    if not (m_smooth['turn_12mm_p95_deg'] < 2.0 and m_smooth['turn_36mm_p95_deg'] < 5.0 and m_smooth['ripple_flips_per_m'] == 0.0):
        bad.append(f'zebra.surface_ripple_metrics smooth panel too noisy: {m_smooth}')
    elif not (m_ripple['turn_12mm_p95_deg'] > 8.0 and m_ripple['turn_36mm_p95_deg'] > 18.0 and m_ripple['ripple_flips_per_m'] > 10.0):
        bad.append(f'zebra.surface_ripple_metrics failed to catch rippled panel: {m_ripple}')
    elif not (m_crease['interior_36mm_p75_deg'] < 3.0 and m_crease['ripple_flips_per_m'] < 1.0):
        bad.append(f'zebra.surface_ripple_metrics confused single crease with panel ripples: {m_crease}')
    elif not (m_split['turn_36mm_p95_deg'] < 5.0 and m_split['ripple_flips_per_m'] == 0.0):
        bad.append(f'zebra.surface_ripple_metrics bridged a depth jump: {m_split}')
    else:
        print(f'  ok   zebra rear/rear34 & ripple diagnostics: smooth 36mm p95={m_smooth["turn_36mm_p95_deg"]}° ({m_smooth["ripple_flips_per_m"]} flips/m), '
              f'ripple={m_ripple["turn_36mm_p95_deg"]}° ({m_ripple["ripple_flips_per_m"]} flips/m), '
              f'single crease int36 p75={m_crease["interior_36mm_p75_deg"]}°, split-jump p95={m_split["turn_36mm_p95_deg"]}° ({m_split["ripple_flips_per_m"]} flips/m)')



def recessed_taillamp_stage(bad):
    """Recessed 3D taillight optics stage (#2096): twin-ring quad and horizontal C-blade/bar clusters
    inside dark smoked reflector buckets, flush curved outer covers, and graceful no-mask pass-through."""
    import io, shutil, glbw
    here = os.path.dirname(os.path.abspath(__file__))
    blender = os.environ.get('VW_BLENDER') or shutil.which('blender') or os.path.expanduser('~/.local/bin/blender')
    if not blender or not os.path.exists(blender):
        bad.append('taillamp: missing blender binary to run recessed_taillamp_stage selftest')
        return
    d = tempfile.mkdtemp(prefix='vw-taillamp-'); MADE.append(d)

    # Build a smooth rear-curved car shell [-2.25 .. 2.25] x [0.0 .. 1.0] x [-0.90 .. 0.90] (4.5 m long).
    # Keep the lower central bumper at x = -2.25 outside the cutouts so x_min stays exact after opening.
    ny, nz = 40, 72
    ys = np.linspace(0.0, 1.0, ny + 1)
    zs = np.linspace(-0.90, 0.90, nz + 1)
    V, N, UV, F = [], [], [], []
    # Rear face with gentle horizontal curvature (+0.07 m wraparound at outer corners, flat below y=0.35).
    for j, y in enumerate(ys):
        fade = np.clip((y - 0.30) / 0.20, 0.0, 1.0)
        for i, z in enumerate(zs):
            x = -2.25 + 0.07 * fade * (z / 0.90) ** 2
            nx = -1.0
            nz_v = 2.0 * 0.07 * fade * z / (0.90 ** 2)
            nv = np.array([nx, 0.0, nz_v], np.float64); nv /= np.linalg.norm(nv)
            V.append([x, y, z]); N.append(nv)
            UV.append([(z + 0.90) / 1.80, (1.0 - y) / 1.0])
    for j in range(ny):
        for i in range(nz):
            a = j * (nz + 1) + i; b = a + 1; c = a + nz + 1; e = c + 1
            F.extend([[a, b, c], [b, e, c]])
    # Closed outer shell walls to front (+2.25) so bounding box and ray hits are realistic.
    base = len(V)
    front_pts = [
        [2.25, 0.0, -0.90], [2.25, 0.0, 0.90], [2.25, 1.0, 0.90], [2.25, 1.0, -0.90],
        [-2.25, 0.0, -0.90], [-2.25, 0.0, 0.90], [-2.18, 1.0, 0.90], [-2.18, 1.0, -0.90],
    ]
    front_nrm = [
        [1, 0, 0], [1, 0, 0], [1, 0, 0], [1, 0, 0],
        [0, -1, 0], [0, -1, 0], [0, 1, 0], [0, 1, 0],
    ]
    for pt, nm in zip(front_pts, front_nrm):
        V.append(pt); N.append(nm); UV.append([0.02, 0.02])
    F.extend([
        [base + 0, base + 2, base + 1], [base + 0, base + 3, base + 2],
        [base + 4, base + 1, base + 5], [base + 4, base + 0, base + 1],
        [base + 7, base + 2, base + 3], [base + 7, base + 6, base + 2],
        [base + 4, base + 3, base + 0], [base + 4, base + 7, base + 3],
        [base + 5, base + 2, base + 6], [base + 5, base + 1, base + 2],
    ])
    pos = np.array(V, np.float32); nrm = np.array(N, np.float32); uv = np.array(UV, np.float32); idx = np.array(F, np.uint32).ravel()

    W_m, H_m = 360, 200  # 5 mm/px across 1800 x 1000 mm rear face
    yy, xx = np.mgrid[:H_m, :W_m]
    z_mm = (xx + 0.5) / W_m * 1800.0 - 900.0
    y_mm = (1.0 - (yy + 0.5) / H_m) * 1000.0
    col_base = np.full((H_m, W_m, 3), (185, 188, 192), np.uint8)
    png = lambda im: (lambda b: (Image.fromarray(im).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())

    def write_case(name, tail_mask):
        msk = np.zeros((H_m, W_m, 4), np.uint8)
        msk[tail_mask, 2] = 255
        msk[:10, :10, 1] = 255  # synthetic headlamp mark elsewhere (must stay intact)
        col = col_base.copy()
        col[tail_mask] = (205, 28, 30)
        blobs = dict(enumerate([pos.tobytes(), nrm.tobytes(), uv.tobytes(), idx.tobytes(), png(col), png(msk)]))
        J = {
            'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
            'nodes': [{'name': 'outside', 'mesh': 0}],
            'buffers': [{'byteLength': 0}],
            'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': len(b)} for b in blobs.values()],
            'accessors': [
                {'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                {'bufferView': 1, 'componentType': 5126, 'count': len(nrm), 'type': 'VEC3'},
                {'bufferView': 2, 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'},
                {'bufferView': 3, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'},
            ],
            'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
            'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}}, 'extras': {'maskTexture': {'index': 1}}}],
            'textures': [{'source': 0}, {'source': 1}],
            'images': [{'bufferView': 4, 'mimeType': 'image/png'}, {'bufferView': 5, 'mimeType': 'image/png'}],
        }
        p = f'{d}/{name}.glb'
        glbw.save(p, J, b'', blobs)
        return p

    manifest = {
        'car_length_mm': 4500.0,
        'wheels': {'wheels': {'front_right': {'arch_centre_mm': [1350.0, 320.0, 880.0]}, 'rear_right': {'arch_centre_mm': [-1350.0, 320.0, 880.0]}}},
    }
    json.dump(manifest, open(f'{d}/car.json', 'w'))

    def read_glb_node(J, B, name):
        nd = next((x for x in J['nodes'] if x.get('name') == name), None)
        if nd is None:
            return None
        prim = J['meshes'][nd['mesh']]['primitives'][0]
        ct = {5123: np.uint16, 5125: np.uint32, 5126: np.float32}
        nc = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3}
        def acc(i):
            a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]
            return np.frombuffer(B, ct[a['componentType']], a['count'] * nc[a['type']], v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(a['count'], nc[a['type']])
        p = acc(prim['attributes']['POSITION']).astype(np.float64)
        n = acc(prim['attributes']['NORMAL']).astype(np.float64)
        u = acc(prim['attributes']['TEXCOORD_0']).astype(np.float64) if 'TEXCOORD_0' in prim['attributes'] else None
        tri = acc(prim['indices']).reshape(-1, 3).astype(np.int64)
        mat = J['materials'][prim['material']]
        def img_of(info):
            if info is None:
                return None
            v = J['bufferViews'][J['images'][J['textures'][info['index']]['source']]['bufferView']]
            return np.asarray(Image.open(io.BytesIO(B[v.get('byteOffset', 0):v.get('byteOffset', 0) + v['byteLength']])).convert('RGBA'))
        return {
            'node': nd, 'pos': p, 'nrm': n, 'uv': u, 'tri': tri, 'mat': mat,
            'mask': img_of((mat.get('extras') or {}).get('maskTexture')),
        }

    # Case 1: Twin-ring supercar quad (two separated circular lobes per side = 4 rings across rear).
    m_quad = (
        (np.hypot(np.abs(z_mm) - 730.0, y_mm - 660.0) < 48.0)
        | (np.hypot(np.abs(z_mm) - 570.0, y_mm - 660.0) < 48.0)
    )
    # Case 2: Connected twin-ring supercar capsule (two round lobes bridged by a narrower waist).
    m_capsule = (
        (np.hypot(np.abs(z_mm) - 710.0, y_mm - 660.0) < 46.0)
        | (np.hypot(np.abs(z_mm) - 580.0, y_mm - 660.0) < 46.0)
        | ((np.abs(z_mm) >= 580.0) & (np.abs(z_mm) <= 710.0) & (np.abs(y_mm - 660.0) < 18.0))
    )
    # Case 3: Horizontal C-blade / bar sedan cluster (~340 x 140 mm with inboard C-notch).
    m_sedan = (
        (np.abs(z_mm) >= 440.0) & (np.abs(z_mm) <= 780.0) & (y_mm >= 580.0) & (y_mm <= 720.0)
        & ~((np.abs(z_mm) < 550.0) & (y_mm > 625.0) & (y_mm < 675.0))
    )
    # Case 4: No tail-lamp mask regions (graceful pass-through).
    m_empty = np.zeros((H_m, W_m), bool)

    for label, mask_arr, want_arch, min_led_tris in (
        ('quad', m_quad, 'single_ring', 200),
        ('capsule', m_capsule, 'twin_rings', 200),
        ('sedan', m_sedan, 'blade', 120),
    ):
        in_glb = write_case(f'{label}_in', mask_arr)
        out_glb = f'{d}/{label}_out.glb'
        rep_json = f'{d}/{label}_rep.json'
        r = subprocess.run(
            [blender, '-b', '-t', '4', '--python-exit-code', '1', '-P', f'{here}/taillamp.py', '--', in_glb, f'{d}/car.json', out_glb, '--report', rep_json],
            capture_output=True, text=True,
        )
        if r.returncode != 0:
            bad.append(f'taillamp ({label}): blender exited {r.returncode}: {r.stderr[-400:]}')
            return
        rep = json.load(open(rep_json))
        if not rep.get('present') or want_arch not in rep['outline']['archetypes']:
            bad.append(f'taillamp ({label}): unexpected report {rep}')
            return
        J, B = glbw.load(out_glb)
        outside = read_glb_node(J, B, 'outside')
        tail = read_glb_node(J, B, 'lamp_tail')
        cov_l = read_glb_node(J, B, 'pane_lamp_tail_left')
        cov_r = read_glb_node(J, B, 'pane_lamp_tail_right')
        if not all((outside, tail, cov_l, cov_r)):
            bad.append(f'taillamp ({label}): missing expected GLB nodes')
            return
        if outside['mask'][..., 2].any() or outside['mask'][0, 0, 1] != 255:
            bad.append(f'taillamp ({label}): outside mask channel B not cleared or channel G disturbed')
            return
        if not outside['node'].get('extras', {}).get('nearPins'):
            bad.append(f'taillamp ({label}): outside missing nearPins on cut border')
            return
        for part_name, part in (('outside', outside), ('lamp_tail', tail), ('pane_lamp_tail_left', cov_l), ('pane_lamp_tail_right', cov_r)):
            p, n, tri = part['pos'], part['nrm'], part['tri']
            if not (np.isfinite(p).all() and np.isfinite(n).all()):
                bad.append(f'taillamp ({label}): non-finite vertex/normal in {part_name}')
                return
            area = np.linalg.norm(np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]]), axis=1)
            if (area <= 1e-10).any():
                bad.append(f'taillamp ({label}): degenerate triangle in {part_name}')
                return
            nlen = np.linalg.norm(n, axis=1)
            if (nlen < 0.9).any():
                bad.append(f'taillamp ({label}): zero/short normal in {part_name}')
                return
        # Check flush outer cover normals point cleanly rearward (-x) and match rim pins.
        if cov_l['nrm'][:, 0].max() > -0.7 or cov_r['nrm'][:, 0].max() > -0.7:
            bad.append(f'taillamp ({label}): outer cover normals not pointing rearward')
            return
        if not cov_l['node'].get('extras', {}).get('nearPins') or not cov_r['node'].get('extras', {}).get('nearPins'):
            bad.append(f'taillamp ({label}): cover missing nearPins')
            return
        # Check recessed smoked bucket depth & raised LED tube placement behind cover (in mm: * 1000).
        t_pos, t_uv, t_tri, t_mask = tail['pos'], tail['uv'], tail['tri'], tail['mask']
        mu = t_uv[t_tri].mean(1)
        px = np.clip((mu[:, 0] * t_mask.shape[1]).astype(int), 0, t_mask.shape[1] - 1)
        py = np.clip((mu[:, 1] * t_mask.shape[0]).astype(int), 0, t_mask.shape[0] - 1)
        led_tri = t_mask[py, px, 2] > 127
        if int(led_tri.sum()) < min_led_tris:
            bad.append(f'taillamp ({label}): expected >= {min_led_tris} raised LED triangles, got {int(led_tri.sum())}')
            return
        cover_x_mm = float(min(cov_l['pos'][:, 0].min(), cov_r['pos'][:, 0].min()) * 1000.0)
        led_x_mm = float(t_pos[t_tri[led_tri]].mean(1)[:, 0].min() * 1000.0)
        bucket_deep_mm = float(t_pos[:, 0].max() * 1000.0)
        if not (led_x_mm > cover_x_mm + 4.0 and bucket_deep_mm > led_x_mm + 12.0):
            bad.append(f'taillamp ({label}): invalid layer depth order cover={cover_x_mm:.1f} led={led_x_mm:.1f} floor={bucket_deep_mm:.1f} mm')
            return
        print(f'  ok   taillamp ({label}): {rep["outline"]["archetypes"]} ({len(t_tri)} tris, {int(led_tri.sum())} LED tris), cover={cover_x_mm:.1f} < led={led_x_mm:.1f} < bucket={bucket_deep_mm:.1f} mm')

    # Empty tail mask must pass through byte-for-byte unchanged.
    empty_in = write_case('empty_in', m_empty)
    empty_out = f'{d}/empty_out.glb'
    empty_rep = f'{d}/empty_rep.json'
    r = subprocess.run(
        [blender, '-b', '-t', '4', '--python-exit-code', '1', '-P', f'{here}/taillamp.py', '--', empty_in, f'{d}/car.json', empty_out, '--report', empty_rep],
        capture_output=True, text=True,
    )
    if r.returncode != 0 or json.load(open(empty_rep)).get('present') is not False or open(empty_in, 'rb').read() != open(empty_out, 'rb').read():
        bad.append(f'taillamp (empty): expected byte-for-byte pass-through, rc={r.returncode}')
    else:
        print('  ok   taillamp (no tail mask): graceful byte-for-byte pass-through')


def delight_stage(bad):
    # #2097: pre-skin specular de-lighting (delight.py + engine/factory/programs/delight_views.py).
    # Synthetic vivid-red car panel on uniform studio grey backdrop with a bright white lightbox reflection stripe
    # (L* > 90, low chroma) and matte black trim. Must fail before de-lighting (stripe L* > 90), and after de-lighting
    # must reduce the white stripe peak L* by >= 25 points while keeping mean paint hue shift <= 3 sRGB and leaving
    # matte black trim, backdrop, and maskTexture-marked lamp/glass texels bit-for-bit untouched.
    import io
    import delight as DL
    import glbw

    here = os.path.dirname(os.path.abspath(__file__))
    factory_wrapper = os.path.abspath(os.path.join(here, '..', '..', 'factory', 'programs', 'delight_views.py'))
    d = tempfile.mkdtemp(prefix='vw-delight-')
    MADE.append(d)

    H_, W_ = 256, 384
    img = np.full((H_, W_, 3), 128, np.uint8)              # studio grey backdrop
    body_mask = np.zeros((H_, W_), bool)
    body_mask[40:216, 48:336] = True
    img[body_mask] = (200, 28, 32)                         # vivid red car paint (L* ~ 44, C* ~ 81)
    trim_mask = np.zeros((H_, W_), bool)
    trim_mask[184:216, 64:320] = True
    img[trim_mask] = (18, 18, 20)                          # matte black splitter / lower trim (L* ~ 5.5)

    # Horizontal studio lightbox specular reflection stripe across the painted hood/door panel (L* > 90, low chroma).
    yy, xx = np.mgrid[:H_, :W_]
    stripe_core = (np.abs(yy - 104) <= 6) & (xx >= 76) & (xx <= 308)
    stripe_band = (np.abs(yy - 104) <= 12) & (xx >= 70) & (xx <= 314)
    dist_y = np.abs(yy - 104).astype(np.float64)
    blend = np.where((xx >= 70) & (xx <= 314), np.exp(-0.5 * (np.maximum(dist_y - 5.0, 0.0) / 2.5) ** 2), 0.0)
    blend = np.where(body_mask & ~trim_mask & (dist_y <= 14), blend, 0.0)
    white_spec = np.array([248.0, 240.0, 240.0])
    img_f = img.astype(np.float64) * (1.0 - blend[..., None]) + white_spec * blend[..., None]
    img = np.clip(np.rint(img_f), 0, 255).astype(np.uint8)
    paint_clean = body_mask & ~trim_mask & ~stripe_band
    bg_mask = ~body_mask

    # Failing-before check: raw input carries a blown white lightbox stripe (L* > 90, low chroma).
    lab_before = DL.srgb_to_lab(img)
    peak_before = float(lab_before[..., 0][stripe_core].max())
    chroma_stripe = float(np.hypot(lab_before[..., 1][stripe_core], lab_before[..., 2][stripe_core]).mean())
    if not (peak_before > 90.0 and chroma_stripe < 8.0):
        bad.append(f'delight synthetic setup invalid: stripe peak L*={peak_before:.1f}, chroma={chroma_stripe:.1f}')
        return

    src_png = f'{d}/panel.png'
    out_lab = f'{d}/panel_lab.png'
    rep_lab = f'{d}/panel_lab.json'
    Image.fromarray(img, 'RGB').save(src_png, 'PNG')

    # 1. Pure-CPU CIELAB mode via CLI.
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/delight.py', src_png, out_lab, '--mode', 'lab', '--report', rep_lab],
                       capture_output=True, text=True)
    if r.returncode != 0:
        bad.append(f'delight.py --mode lab exited {r.returncode}: {r.stderr[-300:]}')
        return
    rep = json.load(open(rep_lab))
    after = np.asarray(Image.open(out_lab).convert('RGB'), dtype=np.uint8)
    lab_after = DL.srgb_to_lab(after)
    peak_after = float(lab_after[..., 0][stripe_core].max())
    hue_shift = DL.mean_hue_delta_srgb(img, after, mask=body_mask & ~trim_mask)
    trim_diff = int(np.abs(after[trim_mask].astype(int) - img[trim_mask].astype(int)).max())
    bg_diff = int(np.abs(after[bg_mask].astype(int) - img[bg_mask].astype(int)).max())
    clean_diff = int(np.abs(after[paint_clean].astype(int) - img[paint_clean].astype(int)).max())
    if (rep.get('mode') != 'lab' or rep.get('pixels_delit', 0) <= 0
            or peak_after > peak_before - 25.0 or hue_shift > 3.0 or rep.get('mean_hue_delta_srgb', 99.0) > 3.0
            or trim_diff != 0 or bg_diff != 0 or clean_diff > 2):
        bad.append(
            f'delight lab failed: peak L* {peak_before:.1f}->{peak_after:.1f}, hue_shift={hue_shift:.3f}, '
            f'rep={rep}, trim_diff={trim_diff}, bg_diff={bg_diff}, clean_diff={clean_diff}'
        )
        return

    # 1b. Regressions (#2110 review): flat white panel (245) on silver atlas (160) must darken 0 pixels,
    #     and saturated yellow (255,255,0) on gray 100 must keep hue delta <= 1.0 (0 pixels altered).
    white_atlas = np.full((256, 256, 3), 160, np.uint8)
    white_atlas[64:192, 64:192] = 245
    out_white, rep_white = DL.delight_lab(white_atlas)
    if rep_white.get('pixels_delit', 0) != 0 or not np.array_equal(out_white, white_atlas):
        bad.append(f'delight darkened flat white panel on silver atlas: {rep_white}')
        return
    yellow_atlas = np.full((256, 256, 3), 100, np.uint8)
    yellow_atlas[64:192, 64:192] = (255, 255, 0)
    out_yellow, rep_yellow = DL.delight_lab(yellow_atlas)
    if rep_yellow.get('pixels_delit', 0) != 0 or rep_yellow.get('mean_hue_delta_srgb', 99.0) > 1.0:
        bad.append(f'delight shifted saturated yellow panel: {rep_yellow}')
        return

    # 2. --mode stabledelight must gracefully fall back to lab when weights dir is absent.
    out_fb = f'{d}/panel_fb.png'
    rep_fb = f'{d}/panel_fb.json'
    env_no_sd = {**os.environ, 'VW_DELIGHT_DIR': f'{d}/missing-sd-weights'}
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/delight.py', src_png, out_fb, '--mode', 'stabledelight', '--report', rep_fb],
                       capture_output=True, text=True, env=env_no_sd)
    if r.returncode != 0:
        bad.append(f'delight.py --mode stabledelight fallback exited {r.returncode}: {r.stderr[-300:]}')
        return
    rfb = json.load(open(rep_fb))
    if rfb.get('mode') != 'lab' or not rfb.get('fallback_reason') or rfb.get('pixels_delit', 0) <= 0:
        bad.append(f'delight stabledelight fallback unexpected report: {rfb}')
        return

    # 3. --no-delight must pass through byte-for-byte unchanged.
    out_pass = f'{d}/panel_pass.png'
    rep_pass = f'{d}/panel_pass.json'
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/delight.py', src_png, out_pass, '--no-delight', '--report', rep_pass],
                       capture_output=True, text=True)
    if r.returncode != 0 or open(src_png, 'rb').read() != open(out_pass, 'rb').read():
        bad.append(f'delight --no-delight did not pass through byte-for-byte (rc={r.returncode})')
        return
    rpass = json.load(open(rep_pass))
    if rpass.get('enabled') is not False or rpass.get('mode') != 'passthrough' or rpass.get('pixels_delit') != 0:
        bad.append(f'delight --no-delight unexpected report: {rpass}')
        return

    # 4. Thin factory wrapper engine/factory/programs/delight_views.py on a 4-view folder.
    v_in, v_out, v_rep = f'{d}/views_in', f'{d}/views_out', f'{d}/views_rep.json'
    os.makedirs(v_in, exist_ok=True)
    for vn in ('front', 'left', 'rear', 'right'):
        Image.fromarray(img, 'RGB').save(f'{v_in}/{vn}.png', 'PNG')
    r = subprocess.run([sys.executable, '-I', '-B', factory_wrapper, v_in, v_out, v_rep, '--mode', 'lab'],
                       capture_output=True, text=True)
    if r.returncode != 0:
        bad.append(f'delight_views.py exited {r.returncode}: {r.stderr[-300:]}')
        return
    rv = json.load(open(v_rep))
    if rv.get('mode') != 'lab' or rv.get('pixels_delit', 0) <= 0 or rv.get('mean_hue_delta_srgb', 99.0) > 3.0:
        bad.append(f'delight_views.py unexpected report: {rv}')
        return
    for vn in ('front', 'left', 'rear', 'right'):
        if not os.path.isfile(f'{v_out}/{vn}.png'):
            bad.append(f'delight_views.py missing output view {vn}.png')
            return

    # 5. GLB mode (nodes.json pre-skin path): opt-in pass-through vs --enable respecting maskTexture.
    mask_rgba = np.zeros((H_, W_, 4), np.uint8)
    mask_rgba[96:112, 260:300, 0] = 255                    # glass region overlapping the white stripe must stay untouched
    def encode_png(arr, mode_):
        buf = io.BytesIO()
        Image.fromarray(arr, mode_).save(buf, 'PNG')
        return buf.getvalue()
    pos = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0]], np.float32)
    idx = np.array([0, 1, 2], np.uint32)
    b_pos, b_idx, b_col, b_msk = pos.tobytes(), idx.tobytes(), encode_png(img, 'RGB'), encode_png(mask_rgba, 'RGBA')
    J = {
        'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
        'nodes': [{'name': 'outside', 'mesh': 0}],
        'buffers': [{'byteLength': 0}],
        'bufferViews': [
            {'buffer': 0, 'byteOffset': 0, 'byteLength': len(b_pos)},
            {'buffer': 0, 'byteOffset': 0, 'byteLength': len(b_idx)},
            {'buffer': 0, 'byteOffset': 0, 'byteLength': len(b_col)},
            {'buffer': 0, 'byteOffset': 0, 'byteLength': len(b_msk)},
        ],
        'accessors': [
            {'bufferView': 0, 'componentType': 5126, 'count': 3, 'type': 'VEC3', 'min': [0, 0, 0], 'max': [1, 1, 0]},
            {'bufferView': 1, 'componentType': 5125, 'count': 3, 'type': 'SCALAR'},
        ],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1, 'material': 0}]}],
        'materials': [{
            'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}},
            'extras': {'maskTexture': {'index': 1}},
        }],
        'textures': [{'source': 0}, {'source': 1}],
        'images': [{'bufferView': 2, 'mimeType': 'image/png'}, {'bufferView': 3, 'mimeType': 'image/png'}],
    }
    in_glb, out_glb_off, out_glb_on = f'{d}/in.glb', f'{d}/out_off.glb', f'{d}/out_on.glb'
    glbw.save(in_glb, J, b'', {0: b_pos, 1: b_idx, 2: b_col, 3: b_msk})
    r_off = subprocess.run([sys.executable, '-I', '-B', f'{here}/delight.py', in_glb, out_glb_off, '--report', f'{d}/glb_off.json', '--opt-in'],
                           capture_output=True, text=True)
    if r_off.returncode != 0 or open(in_glb, 'rb').read() != open(out_glb_off, 'rb').read():
        bad.append(f'delight GLB --opt-in default-off did not pass through byte-for-byte (rc={r_off.returncode})')
        return
    r_on = subprocess.run([sys.executable, '-I', '-B', f'{here}/delight.py', in_glb, out_glb_on, '--report', f'{d}/glb_on.json', '--opt-in', '--enable', '--mode', 'lab'],
                          capture_output=True, text=True)
    if r_on.returncode != 0:
        bad.append(f'delight GLB --enable exited {r_on.returncode}: {r_on.stderr[-300:]}')
        return
    J2, B2 = glbw.load(out_glb_on)
    bv_col = J2['bufferViews'][J2['images'][0]['bufferView']]
    glb_rgb = np.asarray(Image.open(io.BytesIO(B2[bv_col['byteOffset']:bv_col['byteOffset'] + bv_col['byteLength']])).convert('RGB'), dtype=np.uint8)
    glass_overlap = mask_rgba[..., 0] > 127
    unmasked_stripe = stripe_core & ~glass_overlap
    glb_peak_after = float(DL.srgb_to_lab(glb_rgb)[..., 0][unmasked_stripe].max())
    glass_diff = int(np.abs(glb_rgb[glass_overlap].astype(int) - img[glass_overlap].astype(int)).max())
    glb_trim_diff = int(np.abs(glb_rgb[trim_mask].astype(int) - img[trim_mask].astype(int)).max())
    if glb_peak_after > peak_before - 25.0 or glass_diff != 0 or glb_trim_diff != 0:
        bad.append(f'delight GLB failed: peak {peak_before:.1f}->{glb_peak_after:.1f}, glass_diff={glass_diff}, trim_diff={glb_trim_diff}')
        return
    print(f'  ok   delight: stripe L* {peak_before:.1f} -> {peak_after:.1f} (hue delta {hue_shift:.3f} sRGB <= 3, trim/backdrop/mask glass untouched, fallback + wrapper + GLB verified)')


def pitched_badge_plinth_rim(bad):
    # Regression (#2097): on a pitched badge with a deep mounting plinth (18-25 mm, e.g. curved grille/tailgate),
    # badgeview.frontal() previously included perpendicular plinth hits in its unweighted SVD plane fit,
    # skewing the camera normal by 1.5-6 deg and exposing wall/plinth hits in plane_picture(), breaking rim().
    import badge as BD, badgeview as BV
    here = os.path.dirname(os.path.abspath(__file__))
    jager_rear = os.path.normpath(os.path.join(here, '..', '..', 'page', 'brands', 'jager-rear.webp'))
    mat = np.zeros((4, 4, 4), np.uint8); mat[..., 1] = 64; mat[..., 2] = 255; mat[..., 3] = 255
    for label, arg, size_mm, pitch_deg, depth_mm in (
        ('hoshi (-15 deg, 25 mm plinth)', 'hoshi', 129.2, -15.0, 25.0),
        ('jager-rear (-15 deg, 25 mm plinth)', jager_rear, 195.0, -15.0, 25.0),
    ):
        al, _, _ = BD.load_icon(BD.resolve_badge(arg))
        M = BD.build(al, size_mm)
        t = np.radians(pitch_deg); n = np.array([np.cos(t), np.sin(t), 0.0]); r, u = BD.site_axes(n); c = np.array([2200.0, 500.0, 0.0])
        P, tri, z, nrm, outline = M['P'], M['tri'], M['z'], M['nrm'], M['outline']
        V = c + P[:, :1] * r + P[:, 1:2] * u + z[:, None] * n
        N = nrm[:, :1] * r + nrm[:, 1:2] * u + nrm[:, 2:3] * n
        ids = np.unique(outline.ravel()); at = np.full(len(P), -1); at[ids] = np.arange(len(ids)); o = at[outline]
        Pa, Pb = P[ids, 0], P[ids, 1]; wn = -M['I'].grad(Pa, Pb)[:, :1] * r - M['I'].grad(Pa, Pb)[:, 1:2] * u
        top = c + Pa[:, None] * r + Pb[:, None] * u + z[ids, None] * n
        bot = c + Pa[:, None] * r + Pb[:, None] * u - depth_mm * n
        k = len(ids); V2 = np.vstack([V, top, bot]); N2 = np.vstack([N, wn, wn])
        T, Bo = len(V), len(V) + k; i, j = o[:, 0], o[:, 1]
        F2 = np.r_[tri, np.c_[T + i, Bo + i, Bo + j], np.c_[T + i, Bo + j, T + j]]
        S = BV.Scene([dict(name='badge', pos=V2, mm=V2, nrm=N2, uv=np.full((len(V2), 2), 0.5), idx=F2, material=mat, mask=None, nmap=None, frames=None)])
        # Failing-before proof: raw unweighted SVD over all hits (including deep plinth) tilts normal > 1.5 deg
        # and unfiltered plane_picture (which includes plinth/wall hits) fails rim().
        zs = np.arange(-400.0, 400.0, 1.0) + 0.5; ys = np.arange(0, 1400.0, 1.0) + 0.5; Z, Y = np.meshgrid(zs, ys[::-1])
        O = np.c_[np.full(Z.size, 2800.0), Y.ravel(), Z.ravel()]; D = np.tile([-1.0, 0.0, 0.0], (Z.size, 1))
        _, _, pt_raw, b_raw, _, _ = S.cast(O, D, normals=False)
        q_raw = pt_raw[b_raw]; c_raw = q_raw.mean(0); _, _, vt_raw = np.linalg.svd(q_raw - c_raw, full_matrices=False)
        n_raw = vt_raw[2] * np.sign(vt_raw[2][0] or 1.0)
        raw_ang = float(np.degrees(np.arccos(np.clip(n_raw @ n, -1, 1))))
        r_r, u_r = BD.site_axes(n_raw); g_r = np.arange(-0.75 * size_mm, 0.75 * size_mm, BV.RIM_PX) + BV.RIM_PX / 2
        Ar, Br = np.meshgrid(g_r, g_r[::-1])
        Op_r = c_raw + n_raw * 200.0 + Ar.ravel()[:, None] * r_r + Br.ravel()[:, None] * u_r
        _, _, _, br_p, _, snr_p = S.cast(Op_r, np.tile(-n_raw, (Ar.size, 1)))
        raw_rr = BV.rim(dict(a=g_r, badge=br_p.reshape(Ar.shape), sn=snr_p.reshape(Ar.shape + (3,)), r=r_r, u=u_r, n=n_raw, px=BV.RIM_PX), al)
        if raw_ang <= 1.5 or raw_rr['pass_']:
            bad.append(f'pitched badge {label}: raw plinth-skewed SVD did not reproduce failure (ang={raw_ang:.2f}, pass={raw_rr["pass_"]})')
            return
        # Passing-after check: fixed frontal() + plane_picture() recover face normal within 0.2 deg and pass rim().
        fr, _ = BV.frontal(S, 1.0, 4400.0, 1400.0)
        fix_ang = float(np.degrees(np.arccos(np.clip(fr['normal'] @ n, -1, 1))))
        span = max(fr['width_mm'], fr['height_mm'])
        fix_rr = BV.rim(BV.plane_picture(S, fr['centre_mm'], fr['normal'], 1.5 * span), al)
        if fix_ang > 0.2 or not fix_rr['pass_']:
            bad.append(f'pitched badge {label}: fixed badgeview failed (ang={fix_ang:.3f} deg, run={fix_rr["longest_bad_run_mm"]} mm, why={fix_rr["why"]})')
            return
    print('  ok   badgeview: pitched badges with 25 mm mounting plinths keep face normal within 0.2 deg and pass rim() (plinth-skewed SVD fails)')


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
    wells_cases(bad)
    lamp_shape(bad)
    lamp_spill(bad)
    glass_edge_check(bad)
    lamp_gate(bad)
    uncut_wheels(bad)
    zebra_front(bad)
    squared_flare(bad)
    normal_bake(bad)
    paint_over_source(bad)
    dark_paint_fair(bad)
    paint_mask_material(bad)
    seam_verdict(bad)
    seam_flat_runs(bad)
    seam_floor(bad)
    zebra_grazing_flip(bad)
    uncut_cabin(bad)
    badge_stage(bad)
    pitched_badge_plinth_rim(bad)
    glassfit_outlier_trim(bad)
    glassfit_pitched_windshield(bad)
    tapered_door_card(bad)
    skin_tail_deglare(bad)
    canonical_import_adapter(bad)
    zebra_rear_ripple(bad)
    part_maps(bad)
    recessed_taillamp_stage(bad)
    delight_stage(bad)
    if bad: print('selftest FAIL\n  ' + '\n  '.join(bad)); sys.exit(1)
    print('selftest pass: grey backdrop made white, two badge-free wheels a side within 1.5 px and 2%, split stops on a body with closed windows, the lamp gate fails no mask or one-sided lamps and passes both, and the uncut wheel gate fails the borrowed-ratio placement and passes the arch one, a squared flare included, and the normal bake draws the high mesh within 0.1 deg at 16 bits and passes the paint reflection row while the same bake rounded to 8 bits fails it, and the paint row fails a car that draws its lines more than a zebra pixel further astray than its source, and crumpled dark paint fails it until fairdark fairs it, and zebra takes paint from the material map through shading and reads a long wave at 450 mm, and zebra points its views and tyres at the front end wells.py names and keeps grazing mapped normals continuous across the horizon, and the seam gate fails a car that lost its creases or gaps or smoothed its creases away, one crease at a time, and a perfectly smooth gap of the Rove\'s shape passes its edge-stray row from exact normals and bilinear maps and fails it read nearest-texel, and the badge stage puts chrome with a bevel at both ends on the centreline, the same bytes twice, and its gate fails a badge on the side, a repaintable one, a flat one and one off the centreline')
if __name__ == '__main__':
    import shutil
    try: main()
    finally:
        for d in MADE: shutil.rmtree(d, ignore_errors=True)
