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
# (#951): a perfectly smooth gap of the Rove's shape passes from exact normals and from a 1.83 mm map, and fails from today's 3.65 mm map.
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
def panel_glb(path, tilt_deg, crumple_deg=0.0, nx=40, ny=14):
    # a gently curved panel (a sphere patch, radius 18 m, so its normal turns 0.003 deg/mm: a flat door), 4.6 m long, vertex normals analytic, UV planar,
    # one paint-white colour texture and a normal map holding a slow tilt of at most tilt_deg along u (0: flat). Stored 8 bit: the tilt steps in whole codes.
    import io
    R = 4.0; v, n, uv, t = [], [], [], []; rng = np.random.default_rng(5)
    # crumple_deg: a dark panel (the patrol's black paint) with a pale band at its end, its vertex normals carrying the generator's crumple: lumps a
    # few cm across plus per-vertex noise, about crumple_deg each. No normal map then: the vertex normals are what is measured.
    waves = [(rng.uniform(15, 45), rng.uniform(15, 45), rng.uniform(0, 6.3), rng.uniform(0, 6.3)) for _ in range(6)]
    for j in range(ny + 1):
        for i in range(nx + 1):
            x, y = -0.5 + i / nx, 0.05 + 0.25 * j / ny; z = -(R - np.sqrt(R * R - x * x - (y - 0.17) ** 2)); nn = np.array([x / R, (y - 0.17) / R, -1.0]); nn /= np.linalg.norm(nn)
            if crumple_deg:
                ax = sum(np.sin(kx * x + ph) for kx, _, ph, _ in waves) / 6 + rng.normal(0, 0.5); ay = sum(np.sin(ky * y + q) for _, ky, _, q in waves) / 6 + rng.normal(0, 0.5)
                nn = nn + np.radians(crumple_deg) * np.array([ax, ay, 0.0]); nn /= np.linalg.norm(nn)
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
def paint_map_steps(bad):
    # #1002: a smooth panel whose baked 8-bit paint map steps in whole codes (a slow tilt of 0.9 deg is two codes, 0.45 deg each) must fail zebra.py's paint row;
    # the paint stage's flat paint (smoothshade.py --nosrc flat) must pass on the same panel, vertex normals alone shading it.
    import subprocess
    d = tempfile.mkdtemp(prefix='vw-paintmap-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '4600'}
    def zebra(glb, tag):
        subprocess.run([sys.executable, '-I', '-B', f'{here}/zebra.py', glb, tag, d, '--views', 'side'], capture_output=True, text=True, env=env, check=True)
        return json.load(open(f'{d}/zebra-{tag}.json'))['views']['side']['paint']
    panel_glb(f'{d}/stepped.glb', 0.9); a = zebra(f'{d}/stepped.glb', 'stepped')
    subprocess.run([sys.executable, '-I', '-B', f'{here}/smoothshade.py', f'{d}/stepped.glb', f'{d}/flat.glb', '--paint-from', f'{d}/zebra-stepped.json', '--nosrc', 'flat'], capture_output=True, text=True, env=env, check=True)
    b = zebra(f'{d}/flat.glb', 'flat')
    for name, r, want_pass in (('stepped 8-bit paint map', a, False), ('flat paint', b, True)):
        e = r['edge_mm_p95']; ok = r['measured_m2'] >= 0.05 and e is not None and ((e <= 15) == want_pass)
        if not ok: bad.append(f'paint map {name}: stripe-edge p95 {e} mm over {r["measured_m2"]} m2, want {"at most" if want_pass else "over"} 15')
        else: print(f'  ok   paint map {name}: stripe-edge p95 {e} mm over {r["measured_m2"]} m2 ({"passes" if want_pass else "fails"} 15)')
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
    row = lambda w, s, m: {'length_m': m, 'wobble_deg_mean': w, 'wobble_deg_p90': w, 'stray_mm_p50': s, 'stray_mm_p90': s}
    whole = {'gap': row(0.8, 0.5, 9.0), 'crease': row(0.7, 0.3, 1.0), 'border': row(3.0, 1.0, 50.0)}
    no_crease = dict(whole, crease=row(None, None, 0.0))
    cases = (('smooth whole car', whole, {'gap': 1.0, 'crease': 1.0}, True),
             ('creases flattened into plain panel (smooth, fully read)', whole, {'gap': 1.0, 'crease': 1.0}, False),
             ('crease readings lost', no_crease, {'gap': 1.0, 'crease': 0.0}, False),
             ('gap readings lost', dict(whole, gap=row(None, None, 0.0)), {'gap': 0.0, 'crease': 1.0}, False))
    for name, car, cover, want in cases:
        kept = {'gap': 0.9, 'crease': 0.1 if 'flattened' in name else 0.95}
        _, fails = seamgate.verdict(car, cover, True, kept)
        if (not fails) != want: bad.append(f'seamgate verdict, {name}: {"PASS" if not fails else "FAIL"} {fails}, want {"PASS" if want else "FAIL"}')
        else: print(f'  ok   seamgate verdict, {name}: {"PASS" if not fails else "FAIL " + "; ".join(fails)}')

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

def groove_glb(path, S=256, seed=3):
    # a flat 1 m x 0.4 m panel (CAR_MM 1000: a texel is 3.9 mm along the gap, as the reduced Rove's 3.6 mm, but 1.56 mm across it, and the gap is straight
    # and on a texel row: oblique and curved gaps on a 3.6 mm grid are not covered) whose normal map holds one panel gap along u: the
    # walls tilt +-20 deg across it, about a texel and a half wide, and its centre line wanders sideways by up to a texel, a few texels at a time,
    # as the generated surface's gaps do; the base colour has the gap's dark line on the same wandering centre. Returns the centre line (rows).
    import io
    rng = np.random.default_rng(seed); x = np.arange(S); knots = rng.uniform(-0.8, 0.8, S // 3 + 2)
    c = S / 2 + np.interp(x / 3.0, np.arange(len(knots)), knots)
    d = (np.arange(S)[:, None] + 0.5 - (c[None, :] + 0.5)) / 1.5
    th = np.radians(20) * d * np.exp(0.5 - 0.5 * d * d)
    nm = np.stack([np.full((S, S), 0.5), 0.5 - 0.5 * np.sin(th), 0.5 + 0.5 * np.cos(th)], -1)
    col = np.full((S, S, 3), 0.82) * (1 - 0.75 * np.exp(-0.5 * (d * 1.5) ** 2))[..., None]
    q = lambda a: (lambda b: (Image.fromarray(np.clip(np.round(a * 255), 0, 255).astype(np.uint8)).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    n = 16; v, uv = [], []
    for j in range(n + 1):
        for i in range(n + 1): v.append([-0.5 + i / n, 0.4 - 0.4 * j / n, 0.0]); uv.append([i / n, j / n])
    t = [[j * (n + 1) + i, j * (n + 1) + i + n + 1, j * (n + 1) + i + 1] for j in range(n) for i in range(n)] + \
        [[j * (n + 1) + i + 1, j * (n + 1) + i + n + 1, j * (n + 1) + i + n + 2] for j in range(n) for i in range(n)]
    pos, uvs = np.array(v, np.float32), np.array(uv, np.float32); nrm = np.tile(np.array([0, 0, 1.0], np.float32), (len(pos), 1)); idx = np.array(t, np.uint32).ravel()
    blobs = [pos.tobytes(), nrm.tobytes(), uvs.tobytes(), idx.tobytes(), q(col), q(nm)]; views, off = [], 0
    for b in blobs: views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)}); off += len(b) + (-len(b) % 4)
    body = b''.join(b + b'\0' * (-len(b) % 4) for b in blobs)
    J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}], 'buffers': [{'byteLength': len(body)}], 'bufferViews': views,
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                       {'bufferView': 1, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3'}, {'bufferView': 2, 'componentType': 5126, 'count': len(pos), 'type': 'VEC2'},
                       {'bufferView': 3, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
         'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}, 'metallicFactor': 0, 'roughnessFactor': 0.35}, 'normalTexture': {'index': 1}}],
         'textures': [{'source': 0}, {'source': 1}], 'images': [{'bufferView': 4, 'mimeType': 'image/png'}, {'bufferView': 5, 'mimeType': 'image/png'}]}
    js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body))); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
        f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)
    return c

def seam_fair(bad):
    from scipy import ndimage
    # seamfair.py (#951) on groove_glb: the wobble along the gap (each row's wall tilt minus its own 8-texel running mean along the gap, RMS over
    # the rows beside the centre) must fall to under half, while the gap keeps at least 70% of its turn across (max minus min tilt per column).
    import glbx
    d = tempfile.mkdtemp(prefix='vw-seamfair-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '1000'}; env.pop('VW_SEAMFAIR', None)
    groove_glb(f'{d}/gap.glb')
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/seamfair.py', f'{d}/gap.glb', f'{d}/faired.glb'], capture_output=True, text=True, env=env)
    if r.returncode: bad.append(f'seamfair on a synthetic gap exited {r.returncode}: {r.stderr[-400:]}'); return
    def measure(glb):
        nm = next(p for p in glbx.read(glb) if p.get('nmap') is not None)['nmap']; S = nm.shape[0]; th = np.degrees(np.arcsin(np.clip(1 - 2 * nm[..., 1], -1, 1)))
        band = th[S // 2 - 3:S // 2 + 4, 16:-16]; wob = band - ndimage.uniform_filter1d(band, 9, axis=1)
        return float(np.sqrt((wob ** 2).mean())), float((band.max(0) - band.min(0)).mean())
    (w0, t0), (w1, t1) = measure(f'{d}/gap.glb'), measure(f'{d}/faired.glb')
    if not (w1 < 0.5 * w0 and t1 >= 0.7 * t0): bad.append(f'seamfair on a wandering gap: wobble {w0:.2f} -> {w1:.2f} deg (want under half), turn across {t0:.1f} -> {t1:.1f} deg (want 70% kept)')
    else: print(f'  ok   seamfair on a wandering gap: wobble along it {w0:.2f} -> {w1:.2f} deg, turn across kept {t1 / t0:.0%} ({t0:.1f} -> {t1:.1f} deg)')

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
        wob, stray = seamgate.measure(v, sm); car = seamgate.summarise([dict(wob=wob, stray=stray, kind=sm['kind'], mmpx=MM)])
        ts = seamgate.swing(v, sm); k2 = [k for k in range(2) if (sm['kind'] == k).any()]
        kept = {seamgate.KINDS[k]: float(ts[sm['kind'] == k].sum() / rs[sm['kind'] == k].sum()) for k in k2}
        runs = seamgate.flat_runs(rs, ts, sm['kind'], sm['ys'], sm['xs'], (H, W), MM)
        wl, fails = seamgate.verdict(car, {seamgate.KINDS[k]: 1.0 for k in k2}, True, kept, runs)
        rows.append((name, wl, fails, f'gap+crease {wl:.2f} deg (gaps {car["gap"]["wobble_deg_mean"]} over {car["gap"]["length_m"]} m, creases '
                     f'{car["crease"]["wobble_deg_mean"]} over {car["crease"]["length_m"]} m), gap stray p90 {car["gap"]["stray_mm_p90"]} mm, gap turn kept {kept.get("gap", 0):.2f}'))
    return float(np.median(rs[sm['kind'] == 0])), rows

def seam_floor(bad):
    # seam_floor_rows (#951): each row must land on its side of the wobble limit (not just pass or fail for any reason) and get that verdict.
    import seamgate
    swing, rows = seam_floor_rows()
    for (name, wl, fails, got), want in zip(rows, (True, True, False, False, True)):
        ok = ((not fails) == want) and ((wl <= seamgate.LIMIT_WOBBLE_DEG) == want)
        if not ok: bad.append(f'seam floor, smooth Rove-shaped gap, {name}: {got}, {"PASS" if not fails else "FAIL " + "; ".join(fails)}, want {"PASS" if want else "FAIL"} on wobble')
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

def seam_fair_high(bad):
    # #951 Round 8: tests all four parts of high-mesh anisotropic seam fairing so each part genuinely fails if broken:
    # (1) high-mesh resampling + packed-normal detection restores a sharp crease wiped flat by smoothshade.py and fairs an oblique
    #     wandering narrow groove (1.83 mm walls, 26 deg tilt) baked onto a 3.65 mm low mesh — surface-only fairing without --high fails;
    # (2) extrapolated UV seam gutters across a 4 px chart slit replace nearest-texel clamping with continuous extrapolated normals;
    # (3) flat livery (crisp black/white step) stays untouched even while a groove elsewhere on the same panel is actively faired;
    # (4) a misaligned --high mesh exits non-zero instead of silently erasing seams.
    import io
    os.environ.setdefault('CAR_MM', '1000'); import seamgate, glbx
    d = tempfile.mkdtemp(prefix='vw-seamhigh-'); MADE.append(d); here = os.path.dirname(os.path.abspath(__file__)); env = {**os.environ, 'CAR_MM': '1000'}; env.pop('VW_SEAMFAIR', None)
    q = lambda a: (lambda b: (Image.fromarray(np.clip(np.round(a * 255), 0, 255).astype(np.uint8)).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    def write_panel(path, pos, uv, idx, col_img, nm_img):
        pos = np.asarray(pos, np.float32); uvs = np.asarray(uv, np.float32); idx = np.asarray(idx, np.uint32).ravel()
        nrm = np.tile(np.array([0.0, 0.0, 1.0], np.float32), (len(pos), 1))
        blobs = [pos.tobytes(), nrm.tobytes(), uvs.tobytes(), idx.tobytes(), q(col_img), q(nm_img)]; views, off = [], 0
        for b in blobs: views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)}); off += len(b) + (-len(b) % 4)
        body = b''.join(b + b'\0' * (-len(b) % 4) for b in blobs)
        J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}], 'buffers': [{'byteLength': len(body)}], 'bufferViews': views,
             'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                           {'bufferView': 1, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3'}, {'bufferView': 2, 'componentType': 5126, 'count': len(pos), 'type': 'VEC2'},
                           {'bufferView': 3, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
             'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
             'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}, 'metallicFactor': 0, 'roughnessFactor': 0.35}, 'normalTexture': {'index': 1}}],
             'textures': [{'source': 0}, {'source': 1}], 'images': [{'bufferView': 4, 'mimeType': 'image/png'}, {'bufferView': 5, 'mimeType': 'image/png'}]}
        js = json.dumps(J).encode(); js += b' ' * (-len(js) % 4)
        with open(path, 'wb') as f:
            f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(body))); f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js)
            f.write(struct.pack('<II', len(body), 0x004E4942)); f.write(body)
    # 1000 mm x 500 mm panel; an oblique (30 deg) wandering dark groove at d0=0 AND a parallel body crease at d0=+110 mm
    W_MM, H_MM = 1000.0, 500.0; A = np.radians(30.0); ca, sa = np.cos(A), np.sin(A)
    rng = np.random.default_rng(19); knots = rng.uniform(-1.0, 1.0, 60)
    def field(x_mm, y_mm, include_crease=True):
        s_mm = x_mm * ca + y_mm * sa; d0 = -x_mm * sa + y_mm * ca
        wob = np.interp(s_mm / 25.0 + 30.0, np.arange(len(knots)), knots)
        dist = d0 - wob; u = dist / 1.83
        th = np.radians(26.0) * u * np.exp(0.5 - 0.5 * u * u)
        if include_crease:
            # Smooth 18 deg shoulder crease (normal-only, no dark valley) at d0=+110 mm
            th = th + np.radians(18.0) * np.tanh((d0 - 110.0) / 4.0) * np.exp(-0.5 * ((d0 - 110.0) / 14.0) ** 2)
        nx = -np.sin(th) * (-sa); ny = -np.sin(th) * ca; nz = np.cos(th)
        nm = np.stack([0.5 + 0.5 * nx, 0.5 + 0.5 * ny, 0.5 + 0.5 * nz], -1)
        lum = 0.82 * (1 - 0.75 * np.exp(-0.5 * (dist / 2.3) ** 2))
        return nm, np.repeat(lum[..., None], 3, -1)
    # High mesh: 1024x512 (~1 mm texels) with both the groove and the sharp crease
    Sh_x, Sh_y = 1024, 512; hy, hx = np.mgrid[:Sh_y, :Sh_x]
    h_nm, h_col = field((hx + 0.5) / Sh_x * W_MM - W_MM / 2, H_MM / 2 - (hy + 0.5) / Sh_y * H_MM, include_crease=True)
    h_pos = [[-0.5, 0.25, 0], [0.5, 0.25, 0], [0.5, -0.25, 0], [-0.5, -0.25, 0]]
    h_uv = [[0, 0], [1, 0], [1, 1], [0, 1]]; h_idx = [[0, 2, 1], [0, 3, 2]]
    write_panel(f'{d}/high.glb', h_pos, h_uv, h_idx, h_col, h_nm)
    # Low mesh: 274x140 (~3.65 mm texels) split into two UV charts separated by a 4 px horizontal slit (rows 68..71 uncovered)
    Sl_x, Sl_y = 274, 140; ly, lx = np.mgrid[:Sl_y, :Sl_x]
    l_pos = [[-0.5, 0.25, 0], [0.5, 0.25, 0], [0.5, 0.0, 0], [-0.5, 0.0, 0],
             [-0.5, 0.0, 0], [0.5, 0.0, 0], [0.5, -0.25, 0], [-0.5, -0.25, 0]]
    l_uv = [[0, 0], [1, 0], [1, 68 / Sl_y], [0, 68 / Sl_y],
            [0, 72 / Sl_y], [1, 72 / Sl_y], [1, 1], [0, 1]]
    l_idx = [[0, 2, 1], [0, 3, 2], [4, 6, 5], [4, 7, 6]]
    x_low = (lx + 0.5) / Sl_x * W_MM - W_MM / 2
    y_top = (1.0 - (ly + 0.5) / 68.0) * (H_MM / 2)
    y_bot = -((ly + 0.5 - 72.0) / (Sl_y - 72.0)) * (H_MM / 2)
    y_low = np.where(ly < 70, y_top, y_bot)
    # packed-nm has both groove and crease; smoothshade wiped the crease flat on low.glb and nearest-clamped the 4 px UV slit
    p_nm, l_col = field(x_low, y_low, include_crease=True)
    l_nm, _ = field(x_low, y_low, include_crease=False)
    for img in (p_nm, l_nm, l_col):
        img[68:70] = img[67:68]; img[70:72] = img[72:73]
    write_panel(f'{d}/low.glb', l_pos, l_uv, l_idx, l_col, l_nm)
    Image.fromarray(np.clip(np.round(p_nm * 255), 0, 255).astype(np.uint8)).save(f'{d}/packed-nm.png')
    r = subprocess.run([sys.executable, '-I', '-B', f'{here}/seamfair.py', f'{d}/low.glb', f'{d}/faired.glb',
                        '--high', f'{d}/high.glb', '--packed-normal', f'{d}/packed-nm.png', '--route', 'uncut'], capture_output=True, text=True, env=env)
    if r.returncode: bad.append(f'seamfair --high failed ({r.returncode}): {r.stderr[-400:]}'); return
    old_cam = seamgate.cameras; old_mm = seamgate.CAR_MM; seamgate.CAR_MM = 1000.0
    seamgate.cameras = lambda lo, hi, front: {'side': ((lo + hi) / 2, np.array([0.0, 0.0, 1.0]), 1.6, 2.0)}
    try:
        r0 = seamgate.run(f'{d}/low.glb', 'before', d, ref=f'{d}/high.glb', views=('side',))
        r1 = seamgate.run(f'{d}/faired.glb', 'after', d, ref=f'{d}/high.glb', views=('side',))
    finally: seamgate.cameras = old_cam; seamgate.CAR_MM = old_mm
    if r0['verdict'] != 'FAIL' or r1['verdict'] != 'PASS':
        bad.append(f'seamfair --high on oblique slit groove + wiped crease: before {r0["verdict"]} ({r0["gap_crease_wobble_deg"]} deg), after {r1["verdict"]} ({r1["gap_crease_wobble_deg"]} deg, {r1["fails"]})')
    else: print(f'  ok   seamfair --high on oblique groove + wiped crease: {r0["gap_crease_wobble_deg"]} deg FAIL -> {r1["gap_crease_wobble_deg"]} deg PASS (stray {r1["car"]["gap"]["stray_mm_p90"]} mm, kept gap {r1["swing_kept"]["gap"]} / crease {r1["swing_kept"]["crease"]})')
    # (2) Direct UV gutter extrapolation check on uncovered slit rows 68 and 71 where the oblique groove crosses y=0:
    # row 68 extrapolates from the top chart to y_top(68) < 0, row 71 from the bottom chart to y_bot(71) > 0.
    # Nearest-texel clamping (GUTTER_PX=0) leaves row 68 == row 67 and row 71 == row 72; extrapolated gutters must differ cleanly toward the extrapolated field.
    nm_out = glbx.read(f'{d}/faired.glb')[0]['nmap']
    near_cross = np.abs(-x_low[68] * sa) < 12.0   # columns where the groove crosses the UV slit
    def row_diff_deg(a, b):
        va = seamgate.unit(a * 2 - 1); vb = seamgate.unit(b * 2 - 1)
        return float(np.degrees(np.arccos(np.clip((va * vb).sum(-1), -1, 1))).mean())
    gut_delta = 0.5 * (row_diff_deg(nm_out[68, near_cross], nm_out[67, near_cross]) + row_diff_deg(nm_out[71, near_cross], nm_out[72, near_cross]))
    # Compare row 68 & 71 against the smooth extrapolated field (evaluated at y_top(68) and y_bot(71), smoothed across)
    u_g = np.arange(-3, 4) * 2.0; w_g = np.exp(-0.5 * (u_g / 3.0) ** 2); w_g /= w_g.sum()
    def smooth_n(xv, yv):
        acc = np.zeros((len(xv), 3))
        for uu, ww in zip(u_g, w_g):
            nm_u, _ = field(xv - uu * sa, yv + uu * ca, include_crease=True)
            acc += ww * seamgate.unit(nm_u * 2 - 1)
        return seamgate.unit(acc) * 0.5 + 0.5
    exp68 = smooth_n(x_low[68, near_cross], np.full(near_cross.sum(), y_top[68, 0]))
    exp71 = smooth_n(x_low[71, near_cross], np.full(near_cross.sum(), y_bot[71, 0]))
    err_clamp = 0.5 * (row_diff_deg(nm_out[67, near_cross], exp68) + row_diff_deg(nm_out[72, near_cross], exp71))
    err_gut = 0.5 * (row_diff_deg(nm_out[68, near_cross], exp68) + row_diff_deg(nm_out[71, near_cross], exp71))
    if not (gut_delta > 2.0 and err_gut < err_clamp * 0.7):
        bad.append(f'seamfair extrapolated UV gutter failed: gutter-vs-edge diff {gut_delta:.2f} deg, err {err_gut:.2f} vs clamp {err_clamp:.2f} deg')
    else: print(f'  ok   seamfair extrapolated UV seam gutter tracks groove across chart slit (err {err_clamp:.2f} -> {err_gut:.2f} deg, delta {gut_delta:.2f} deg)')
    # (3) Livery guard with active fairing: panel has a real groove on the left (x < -200 mm), a crisp black/white step at
    # x = +150 mm, AND a 1-texel dark painted pinstripe on flat light paint at x = +300 mm (zero normal turn -> must stay crisp)
    x_f = (lx + 0.5) / Sl_x * W_MM - W_MM / 2; y_f = H_MM / 2 - (ly + 0.5) / Sl_y * H_MM
    u_left = (x_f + 300.0) / 2.5; th_l = np.radians(22.0) * u_left * np.exp(0.5 - 0.5 * u_left * u_left)
    liv_nm = np.stack([0.5 - 0.5 * np.sin(th_l), np.full((Sl_y, Sl_x), 0.5), 0.5 + 0.5 * np.cos(th_l)], -1).astype(np.float32)
    liv_col = np.full((Sl_y, Sl_x, 3), 0.06, np.float32); liv_col[:, x_f[0] >= 150.0] = 0.90
    pin_col = int(np.argmin(np.abs(x_f[0] - 300.0))); liv_col[:, pin_col] = 0.06   # 1-texel dark pinstripe on flat light paint
    write_panel(f'{d}/liv.glb', h_pos, h_uv, h_idx, liv_col, liv_nm)
    Image.fromarray(np.clip(np.round(liv_nm * 255), 0, 255).astype(np.uint8)).save(f'{d}/liv-nm.png')
    r2 = subprocess.run([sys.executable, '-I', '-B', f'{here}/seamfair.py', f'{d}/liv.glb', f'{d}/liv-out.glb',
                         '--high', f'{d}/liv.glb', '--packed-normal', f'{d}/liv-nm.png', '--route', 'uncut'], capture_output=True, text=True, env=env)
    if r2.returncode: bad.append(f'seamfair livery guard exited {r2.returncode}: {r2.stderr[-300:]}'); return
    rep2 = json.loads(r2.stdout.strip().splitlines()[-1])
    c_out = glbx.read(f'{d}/liv-out.glb')[0]['col']; right = x_f[0] >= 0.0
    diff = float(np.abs(c_out[:, right] - liv_col[:, right]).max())
    if rep2.get('texels_faired', 0) == 0 or diff > 0.01:
        bad.append(f'seamfair livery guard: texels_faired={rep2.get("texels_faired")}, right-half max colour change {diff:.3f}')
    else: print(f'  ok   seamfair leaves flat livery and 1-texel dark pinstripe untouched while fairing {rep2["texels_faired"]} groove texels (max livery diff {diff:.4f})')
    # (4) Misaligned --high mesh must exit non-zero with hit-rate diagnostic instead of silently erasing seams
    h_shift = [[p[0], p[1], p[2] + 0.10] for p in h_pos]
    write_panel(f'{d}/high-shift.glb', h_shift, h_uv, h_idx, h_col, h_nm)
    r3 = subprocess.run([sys.executable, '-I', '-B', f'{here}/seamfair.py', f'{d}/low.glb', f'{d}/shift-out.glb',
                         '--high', f'{d}/high-shift.glb', '--packed-normal', f'{d}/packed-nm.png', '--route', 'uncut'], capture_output=True, text=True, env=env)
    if r3.returncode == 0 or os.path.exists(f'{d}/shift-out.glb') or 'hit rate' not in r3.stderr:
        bad.append(f'seamfair misaligned --high: exit {r3.returncode}, exists={os.path.exists(f"{d}/shift-out.glb")}, stderr={r3.stderr[-200:]!r}')
    else: print('  ok   seamfair refuses a 100 mm misaligned --high mesh with hit-rate diagnostic')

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
    paint_map_steps(bad)
    dark_paint_fair(bad)
    seam_verdict(bad)
    seam_flat_runs(bad)
    seam_fair(bad)
    seam_floor(bad)
    zebra_grazing_flip(bad)
    seam_fair_high(bad)
    if bad: print('selftest FAIL\n  ' + '\n  '.join(bad)); sys.exit(1)
    print('selftest pass: grey backdrop made white, two badge-free wheels a side within 1.5 px and 2%, split stops on a body with closed windows, the lamp gate fails no mask or one-sided lamps and passes both, and the uncut wheel gate fails the borrowed-ratio placement and passes the arch one, a squared flare included, and a smooth panel whose 8-bit paint map steps fails the paint reflection row while flat paint passes it, and crumpled dark paint fails it until fairdark fairs it, and zebra points its views and tyres at the front end wells.py names and keeps grazing mapped normals continuous across the horizon, and the seam gate fails a car that lost its creases or gaps or smoothed its creases away, one crease at a time, and seam fairing halves the wobble along a wandering gap and keeps its turn across, and high-mesh seam fairing with extrapolated UV gutters restores wiped creases and passes an oblique slit groove while leaving flat livery untouched and refusing a misaligned high mesh, and a perfectly smooth gap of the Rove\'s shape passes the seam gate from exact normals and from a map of twice today\'s texel density, and fails it on wobble from today\'s 3.65 mm map unless the groove is redrawn a texel wide')
if __name__ == '__main__':
    import shutil
    try: main()
    finally:
        for d in MADE: shutil.rmtree(d, ignore_errors=True)
