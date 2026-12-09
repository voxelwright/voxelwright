# Self-test of the views node and the badge-free wheel finder (#1002), on a synthetic side view drawn here: flat grey
# backdrop (RGB 121, as a generated sheet has), a white body whose very dark wheel wells join each tyre from above, black
# tyres with black rims and no light hub badge, and tyres flattened 4 px at the floor like a loaded tyre. Before #1002 the
# wheel finder read the grey backdrop as car and needed the badge, so it found no wheels here.
# It also holds the closed-body stop (#1002): split.py on a small synthetic body, a subdivided box whose cabin patch is one side, 17% of the
# faces (windows open: must pass) and the same box with a 0.4% patch (windows closed: must stop with the share in its message).
# And the lamp gate (#961): lampgate.py on a synthetic outside node (a flat grid, UV = x and z) with no mask map must FAIL (today's car.glb
# has none), with head lamps at the x = 0 end and tail lamps at the x = 1 end on both sides must PASS, and with the tail lamp on one side only
# must FAIL naming that side.
# And the uncut route's wheels (#1002): wheels_arch.py on synthetic wells, wheelgate_uncut.judge on its record (must pass) and on uncut1's
# borrowed-ratio placement (must fail: tyre 87 to 90 mm under the arch, front and rear tyre bottoms 27 mm apart), and a squared-off SUV flare:
# the arch trace must drop a valance corner beside it, and the placement must pass the gate read at the lip, not the circle top.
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
def panel_glb(path, tilt_deg):
    # a gently curved panel (a sphere patch, radius 18 m, so its normal turns 0.003 deg/mm: a flat door), 4.6 m long, vertex normals analytic, UV planar,
    # one paint-white colour texture and a normal map holding a slow tilt of at most tilt_deg along u (0: flat). Stored 8 bit: the tilt steps in whole codes.
    import io
    nx, ny, R = 40, 14, 4.0; v, n, uv, t = [], [], [], []
    for j in range(ny + 1):
        for i in range(nx + 1):
            x, y = -0.5 + i / nx, 0.05 + 0.25 * j / ny; z = -(R - np.sqrt(R * R - x * x - (y - 0.17) ** 2)); nn = np.array([x / R, (y - 0.17) / R, -1.0]); nn /= np.linalg.norm(nn)
            v.append([x, y, z]); n.append(nn); uv.append([i / nx, 1 - j / ny])
    for j in range(ny):
        for i in range(nx):
            a = j * (nx + 1) + i; t += [[a, a + 1, a + nx + 1], [a + 1, a + nx + 2, a + nx + 1]]
    pos, nrm, uvs = (np.array(a, np.float32) for a in (v, n, uv)); idx = np.array(t, np.uint32).ravel()
    S = 256; u = (np.arange(S) + 0.5) / S; tilt = np.radians(tilt_deg) * np.sin(2 * np.pi * u * 2.3)[None, :].repeat(S, 0)
    nm = np.stack([0.5 + 0.5 * np.sin(tilt), np.full((S, S), 0.5), 0.5 + 0.5 * np.cos(tilt)], -1); nm = (np.clip(np.round(nm * 255), 0, 255)).astype(np.uint8)
    png = lambda a: (lambda b: (Image.fromarray(a).save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    imgs = [png(np.full((8, 8, 3), (209, 209, 207), np.uint8)), png(nm)]
    blobs = [pos.tobytes(), nrm.tobytes(), uvs.tobytes(), idx.tobytes()] + imgs; views, off = [], 0
    for b in blobs: views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)}); off += len(b) + (-len(b) % 4)
    body = b''.join(b + b'\0' * (-len(b) % 4) for b in blobs)
    J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}], 'buffers': [{'byteLength': len(body)}], 'bufferViews': views,
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
                       {'bufferView': 1, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3'}, {'bufferView': 2, 'componentType': 5126, 'count': len(pos), 'type': 'VEC2'},
                       {'bufferView': 3, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
         'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}, 'metallicFactor': 0, 'roughnessFactor': 0.35}, 'normalTexture': {'index': 1}, 'doubleSided': True}],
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
    lamp_gate(bad)
    uncut_wheels(bad)
    squared_flare(bad)
    paint_map_steps(bad)
    if bad: print('selftest FAIL\n  ' + '\n  '.join(bad)); sys.exit(1)
    print('selftest pass: grey backdrop made white, two badge-free wheels a side within 1.5 px and 2%, split stops on a body with closed windows, the lamp gate fails no mask or one-sided lamps and passes both, and the uncut wheel gate fails the borrowed-ratio placement and passes the arch one, a squared flare included, and a smooth panel whose 8-bit paint map steps fails the paint reflection row while flat paint passes it')
if __name__ == '__main__':
    import shutil
    try: main()
    finally:
        for d in MADE: shutil.rmtree(d, ignore_errors=True)
