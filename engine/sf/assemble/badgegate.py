# The badge gate (#1373): reads the car the badge node wrote beside the car it was given and judges the difference itself, never the
# badge node's own placement.
#   python -I -B badgegate.py <car.glb> <car before the badge.glb> <wells/car.json> <out json> [--expect] [--report <badge.json>]
#   python -I -B badgegate.py --selftest
# --expect: the car has a brand, so a badge must be there. Without it nothing may change ("not present" passes). --report is read for
# its words only, to say why a badge that was expected is missing.
# Every texel that differs between the two cars' colour, material and normal maps is put on the surface (its triangle in the UV layout),
# and the changed texels are grouped in 3D (15 mm links). Rows:
#   sites      one group at the front end and one at the rear (wells.py's front_is), each on the centreline (|z| <= CENTRE_MM) and
#              DIAMETER_MM across; with no other group: a stray group is a badge painted somewhere else.
#   material   every changed material texel is not repaintable (R <= 2), metallic (B >= 242) and glossy (G 0.12 to 0.25): a respray
#              never covers the emblem and it reads as chrome, not grey plastic.
#   relief     each site's normal map turns: at least MIN_RELIEF texels changed and their p90 turn at least RELIEF_DEG, so the bevel
#              is in the map the page lights, not drawn into the colour.
#   no_bleed   no changed texel on glass, a lamp or a reflector (the output's own mask map), none facing more than 60 deg off its
#              group, and every changed texel off the UV layout (gutter) within GUTTER_PX of a changed texel on it.
#   untouched  the geometry, the mask map and every other image are byte for byte the car's before.
import sys, os, io, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np

CENTRE_MM, DIAMETER_MM = 10.0, (40.0, 170.0)
LINK_MM, MIN_GROUP = 15.0, 30
RELIEF_DEG, MIN_RELIEF = 8.0, 50
FACE_COS, GUTTER_PX = 0.5, 2
FALLBACK = (255, 89, 0, 255)


def images(path):
    """(J, B, outside part, {slot: image array or None}, {slot: bufferView}) of a car."""
    import badge as BD, png16
    from PIL import Image
    J, B, part, views = BD.read_outside(path); out = {}
    for k, v in views.items():
        if v is None: out[k] = None; continue
        raw = BD.view_bytes(J, B, v)
        if k == 'normal' and png16.is16(raw): out[k] = png16.read(raw).astype(np.int64)
        else:
            im = Image.open(io.BytesIO(raw)); out[k] = np.asarray(im.convert('RGBA' if k in ('mask', 'material') else 'RGB')).astype(np.int64)
            if k == 'normal': out[k] = out[k] * 257
    return J, B, part, out, views


def judge(car, before, wells, expect, why_missing=None):
    import badge as BD, lampmask as LM
    from scipy.spatial import cKDTree
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    J1, B1, p1, im1, v1 = images(car); J0, B0, p0, im0, v0 = images(before)
    rows = {}
    same_geo = all(np.array_equal(p1[k], p0[k]) for k in ('pos', 'idx', 'uv'))
    other = set()
    for i, im in enumerate(J1.get('images', [])):
        if i < len(J0.get('images', [])) and im.get('bufferView') not in (v1['base'], v1['normal'], v1['material']):
            if BD.view_bytes(J1, B1, im['bufferView']) != BD.view_bytes(J0, B0, J0['images'][i]['bufferView']): other.add(im.get('name', str(i)))
    mask_same = im0['mask'] is not None and np.array_equal(im0['mask'], im1['mask'])
    rows['untouched'] = dict(pass_=same_geo and mask_same and not other, why='geometry, mask map and other images unchanged' if same_geo and mask_same and not other
                             else f'changed: {", ".join((["geometry"] if not same_geo else []) + (["mask map"] if not mask_same else []) + sorted(other))}')
    if not same_geo: return finish(rows, expect, 'the geometry changed: the gate cannot read the maps against each other')
    if im0['material'] is None:   # the car before had no map: the game drew the fallback texel everywhere
        im0['material'] = np.broadcast_to(np.array(FALLBACK), im1['material'].shape if im1['material'] is not None else (1, 1, 4)).copy()
    length = float(os.environ['CAR_MM']); fs = 1.0 if json.load(open(wells)).get('front_is', 'x>0') == 'x>0' else -1.0
    P, idx, uv = p1['pos'], p1['idx'], p1['uv']; frame = BD.frame_of(P, length); Pmm = BD.to_mm(P, frame); N = BD.unit(p1['nrm']); L = np.ptp(Pmm[:, 0])
    pts, nrs, tag, bleed = [], [], [], []
    changed = {}
    for k in ('base', 'material', 'normal'):
        a, b = im1[k], im0[k]
        if a is None: changed[k] = None; continue
        if a.shape != b.shape: bleed.append(f'{k} map size changed'); changed[k] = None; continue
        ch = (a != b).any(2); size = a.shape[0]; ids = LM.raster_ids(uv, idx, size)
        on = ch & (ids > 0); off = ch & (ids == 0)
        if off.any():
            from scipy import ndimage as ndi
            near = ndi.binary_dilation(on, np.ones((2 * GUTTER_PX + 1,) * 2, bool))
            if (off & ~near).any(): bleed.append(f'{int((off & ~near).sum())} {k} texels changed off the layout and away from the badge')
        yy, xx, tri, w = BD.texels(uv, idx, np.where(on, ids, 0), np.ones(len(idx), bool), size)
        pt = BD.mix(Pmm, idx, tri, w); nr = BD.unit(BD.mix(N, idx, tri, w)); uvs = (np.stack([xx, yy], 1) + 0.5) / size
        if BD.blocked(BD.mask_at(im1['mask'].astype(np.uint8), uvs)).any(): bleed.append(f'{int(BD.blocked(BD.mask_at(im1["mask"].astype(np.uint8), uvs)).sum())} {k} texels on glass, a lamp or a reflector')
        changed[k] = dict(yy=yy, xx=xx, n=len(yy)); pts.append(pt); nrs.append(nr); tag += [k] * len(yy)
    pts = np.concatenate(pts) if pts else np.zeros((0, 3)); nrs = np.concatenate(nrs) if nrs else np.zeros((0, 3)); tag = np.array(tag)
    if not len(pts):
        rows['sites'] = dict(pass_=not expect, found=[], why=('no badge on the car' + (f': {why_missing}' if why_missing else '')) if expect else 'not present (no brand)')
        return finish(rows, expect, None, bleed)
    pairs = cKDTree(pts).query_pairs(LINK_MM, output_type='ndarray')
    n = len(pts); _, lab = connected_components(coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(n, n)), directed=False)
    groups = []
    for g in np.unique(lab):
        s = lab == g; c = pts[s].mean(0); m = BD.unit(nrs[s].mean(0)[None])[0]
        groups.append(dict(texels=int(s.sum()), centre_mm=c, normal=m, diameter_mm=float(2 * np.linalg.norm(pts[s] - c, axis=1).max()),
                           end='front' if c[0] * fs > 0.35 * L else ('rear' if c[0] * fs < -0.35 * L else 'middle'), sel=s))
        if (nrs[s] @ m < FACE_COS).any(): bleed.append(f'{int((nrs[s] @ m < FACE_COS).sum())} texels of the {groups[-1]["end"]} group face over 60 deg off it')
    big = [g for g in groups if g['texels'] >= MIN_GROUP]; stray = [g for g in groups if g['texels'] < MIN_GROUP or g['end'] == 'middle']
    if stray: bleed.append(f'{len(stray)} stray group(s) of changed texels away from the two ends: ' + ', '.join(f'{g["texels"]} at {np.round(g["centre_mm"]).tolist()}' for g in stray[:4]))
    found = {}
    for e in ('front', 'rear'):
        gs = [g for g in big if g['end'] == e]
        if len(gs) > 1: bleed.append(f'{len(gs)} groups at the {e}')
        if gs: found[e] = max(gs, key=lambda g: g['texels'])
    site_rows = {e: dict(centre_mm=np.round(g['centre_mm'], 1).tolist(), diameter_mm=round(g['diameter_mm'], 1), texels=g['texels'],
                         centred=bool(abs(g['centre_mm'][2]) <= CENTRE_MM), sized=bool(DIAMETER_MM[0] <= g['diameter_mm'] <= DIAMETER_MM[1])) for e, g in found.items()}
    ok = (set(found) == {'front', 'rear'} if expect else not found) and all(s['centred'] and s['sized'] for s in site_rows.values())
    rows['sites'] = dict(pass_=ok, found=site_rows, why=(('a badge at both ends, on the centreline and badge-sized' if ok else
                         f'want one badge at each end on the centreline ({CENTRE_MM:.0f} mm) and {DIAMETER_MM[0]:.0f} to {DIAMETER_MM[1]:.0f} mm across; found {sorted(found)}'
                         + (f' ({why_missing})' if why_missing and len(found) < 2 else '')) if expect else ('not present' if ok else 'a badge on a car with no brand')))
    # material
    m = im1['material']; mc = changed['material']
    if mc is None or not mc['n']: rows['material'] = dict(pass_=False, why='no material texel changed: the badge would be repainted with the body')
    else:
        v = m[mc['yy'], mc['xx']]; okm = (v[:, 0] <= 2) & (v[:, 2] >= 242) & (v[:, 1] >= 31) & (v[:, 1] <= 64)
        rows['material'] = dict(pass_=bool(okm.all()), texels=mc['n'], paint_max=int(v[:, 0].max()), metallic_min=round(float(v[:, 2].min()) / 255, 3),
                                roughness=[round(float(v[:, 1].min()) / 255, 3), round(float(v[:, 1].max()) / 255, 3)],
                                why='every badge texel is chrome: not repaintable, metallic, roughness 0.12 to 0.25' if okm.all() else f'{int((~okm).sum())} badge texels are paintable, not metal or not glossy')
    # relief, per site
    nc = changed['normal']; rel = {}
    if nc is not None and nc['n']:
        a = im1['normal'][nc['yy'], nc['xx']] / 65535.0 * 2 - 1; b = im0['normal'][nc['yy'], nc['xx']] / 65535.0 * 2 - 1
        ang = np.degrees(np.arctan2(np.linalg.norm(np.cross(a, b), axis=1), (a * b).sum(1)))
        nl = lab[tag == 'normal']
        for e, g in found.items():
            gi = np.unique(lab[g['sel']]); s = np.isin(nl, gi)
            rel[e] = dict(texels=int(s.sum()), turn_deg_p90=round(float(np.percentile(ang[s], 90)), 1) if s.any() else 0.0)
    okr = bool(found) and all(e in rel and rel[e]['texels'] >= MIN_RELIEF and rel[e]['turn_deg_p90'] >= RELIEF_DEG for e in found)
    rows['relief'] = dict(pass_=okr, sites=rel, why=f'each badge turns the normal map (p90 at least {RELIEF_DEG:.0f} deg over at least {MIN_RELIEF} texels)' if okr
                          else 'a badge without its bevel in the normal map (flat paint that only looks raised)')
    return finish(rows, expect, None, bleed)


def finish(rows, expect, stop=None, bleed=()):
    if stop: rows['stop'] = dict(pass_=False, why=stop)
    rows['no_bleed'] = dict(pass_=not bleed, why='no texel changed off the badges, on glass or lamps, or facing away' if not bleed else '; '.join(bleed))
    out = {k: {('pass' if kk == 'pass_' else kk): vv for kk, vv in v.items()} for k, v in rows.items()}
    present = bool(rows.get('sites', {}).get('found'))
    return dict(expect=bool(expect), present=present, rows=out, PASS=bool(all(v['pass_'] for v in rows.values())),
                why='; '.join(v['why'] for v in rows.values() if not v['pass_']) or ('badges in place' if present else 'not present (no brand)'))


def selftest():
    """A box car (wells front +x): no badge passes without --expect and fails with it; the badge stage's output passes; a badge painted on
    the side or the windscreen, a repaintable badge, a badge with no bevel, and one off the centreline each fail; two runs of the stage write the same bytes."""
    import tempfile, shutil, subprocess, hashlib
    d = tempfile.mkdtemp(prefix='vw-badge-'); bad = []
    try:
        car, wells, icon = box_car(d)
        env = {**os.environ, 'CAR_MM': '4400'}; here = os.path.dirname(os.path.abspath(__file__))
        def stage(out, *extra):
            r = subprocess.run([sys.executable, '-I', '-B', f'{here}/badge.py', car, wells, f'{d}/{out}.glb', f'{d}/{out}.json', *extra], capture_output=True, text=True, env=env)
            if r.returncode: bad.append(f'badge.py {out} failed: {r.stderr.strip()[-400:]}')
            return f'{d}/{out}.glb'
        os.environ['CAR_MM'] = '4400'
        def verdict(glb, expect, label, want):
            g = judge(glb, car, wells, expect); ok = g['PASS'] == want
            print(f"  {'ok  ' if ok else 'BAD '} badge gate: {label}: {'PASS' if g['PASS'] else 'FAIL'} ({g['why'][:150]})")
            if not ok: bad.append(f'badge gate {label}')
            return g
        verdict(car, False, 'no brand, no badge', True)
        verdict(car, True, 'a brand and no badge', False)
        a = stage('a', '--badge', icon); b = stage('b', '--badge', icon)
        if not os.path.exists(a) or not os.path.exists(b): return bad
        same = hashlib.sha256(open(a, 'rb').read()).digest() == hashlib.sha256(open(b, 'rb').read()).digest()
        print(f"  {'ok  ' if same else 'BAD '} badge.py writes the same bytes twice"); bad += [] if same else ['badge.py is not deterministic']
        g = verdict(a, True, 'the stage\'s badges', True)
        verdict(a, False, 'a badge on a car with no brand', False)
        rep = json.load(open(f'{d}/a.json'))
        none = stage('none'); same0 = open(none, 'rb').read() == open(car, 'rb').read()
        print(f"  {'ok  ' if same0 else 'BAD '} no --badge: the car passes through byte for byte"); bad += [] if same0 else ['pass-through changed the car']
        # faults, each made from the stage's output
        import badge as BD, glbw, png16
        from PIL import Image
        J, B, part, views = BD.read_outside(a)
        def write(name, slot, fn):
            raw = BD.view_bytes(J, B, views[slot]);
            if slot == 'normal': img = png16.read(raw); img = fn(img); data = png16.write(img)
            else:
                im = Image.open(io.BytesIO(raw)); arr = np.asarray(im).copy(); arr = fn(arr); bb = io.BytesIO(); Image.fromarray(arr, im.mode).save(bb, 'PNG'); data = bb.getvalue()
            J2 = json.loads(json.dumps(J)); glbw.save(f'{d}/{name}.glb', J2, B, {views[slot]: data}); return f'{d}/{name}.glb'
        _, _, _, im0, _ = images(car)
        def paint_side(arr):   # a patch of chrome on the left door's texels
            side = side_texels(car, arr.shape[0]); arr[side[0], side[1]] = (0, 46, 255, 255); return arr
        verdict(write('side', 'material', paint_side), True, 'chrome painted on the side door', False)
        def paint_glass(arr):  # chrome on a patch of the windscreen's texels (mask R), near the front badge
            mk = np.asarray(im0['mask']); ys, xs = np.nonzero(mk[..., 0] > 127); k = arr.shape[0] / mk.shape[0]
            sel = np.argsort(np.abs(xs - np.median(xs)) + np.abs(ys - ys.max()))[:12]
            for y, x in zip(ys[sel], xs[sel]): arr[int(y * k):int((y + 1) * k), int(x * k):int((x + 1) * k)] = (0, 46, 255, 255)
            return arr
        verdict(write('glass', 'material', paint_glass), True, 'chrome on the windscreen', False)
        verdict(write('paintable', 'material', lambda arr: np.where((arr == (0, 46, 255, 255)).all(2, keepdims=True), np.array([255, 46, 255, 255], np.uint8), arr)), True, 'a repaintable badge', False)
        verdict(write('flat', 'normal', lambda img: im0['normal'].astype(np.uint16)), True, 'a badge without its bevel', False)
        off = f'{d}/off.json'; json.dump({'front': {'y_mm': 600, 'z_mm': 250}, 'rear': {'y_mm': 600, 'z_mm': 250}}, open(off, 'w'))
        verdict(stage('offc', '--badge', icon, '--place', off), True, 'badges off the centreline', False)
        opaque = f'{d}/opaque.png'; Image.new('RGB', (64, 64), (128, 128, 128)).save(opaque); o = stage('opaque', '--badge', opaque)
        r = json.load(open(f'{d}/opaque.json')); ok = not r['present'] and 'alpha' in r['why'] and open(o, 'rb').read() == open(car, 'rb').read()
        print(f"  {'ok  ' if ok else 'BAD '} a picture with no alpha passes the car through and says why ({r['why'][:70]})"); bad += [] if ok else ['opaque badge picture']
        g = judge(o, car, wells, True, r['why']); ok = not g['PASS'] and 'alpha' in g['rows']['sites']['why']   # a brand whose picture cannot be stamped: the row fails and says why
        print(f"  {'ok  ' if ok else 'BAD '} badge gate: a brand whose picture has no alpha: {'PASS' if g['PASS'] else 'FAIL'} ({g['rows']['sites']['why'][:90]})"); bad += [] if ok else ['gate on an opaque badge picture']
        st = rep['sites']; okp = all(st[e]['placed'] and abs(st[e]['centre_mm'][2]) < 1 for e in ('front', 'rear'))
        print(f"  {'ok  ' if okp else 'BAD '} the stage placed both badges on the centreline: front {st['front'].get('centre_mm')}, rear {st['rear'].get('centre_mm')}"); bad += [] if okp else ['placement']
    finally: shutil.rmtree(d, ignore_errors=True)
    return bad


BOX = (4400.0, 1400.0, 1800.0)   # length, height, width (mm; the GLB is in metres)


def box_car(d):
    """A box car in metres: each face a 24 x 24 grid with its own atlas cell (2 x 3 cells over a 512 px map), a white colour map, a flat 16-bit
    normal map, a mask map with glass on the upper third of the front and rear faces, head lamps on the front face and tail lamps on the rear one
    at 0.55 of the height; wells front_is x>0. And a 64 px icon: a ring with a bar."""
    import cutlamps as CL, glbw, png16, lampmask as LM
    from PIL import Image, ImageDraw
    Lm, Hm, Wm = (v / 1000 for v in BOX); g = 24; P, Nn, U, I = [], [], [], []
    faces = [((1, 0, 0), (0, 0, -1), (0, 1, 0)), ((-1, 0, 0), (0, 0, 1), (0, 1, 0)), ((0, 0, 1), (1, 0, 0), (0, 1, 0)),
             ((0, 0, -1), (-1, 0, 0), (0, 1, 0)), ((0, 1, 0), (1, 0, 0), (0, 0, -1)), ((0, -1, 0), (1, 0, 0), (0, 0, 1))]
    half = np.array([Lm / 2, Hm / 2, Wm / 2])
    for fi, (n, r, u) in enumerate(faces):
        n, r, u = (np.array(v, float) for v in (n, r, u)); cu, cv = fi % 2, fi // 2
        for j in range(g + 1):
            for i in range(g + 1):
                s, t = i / g * 2 - 1, j / g * 2 - 1
                P.append(n * half + r * half * s + u * half * t + np.array([0, Hm / 2, 0])); Nn.append(n)
                U.append([(cu + 0.04 + 0.92 * i / g) / 2, (cv + 0.04 + 0.92 * (1 - j / g)) / 3])
        o = fi * (g + 1) ** 2
        for j in range(g):
            for i in range(g):
                a = o + j * (g + 1) + i; I += [[a, a + 1, a + g + 2], [a, a + g + 2, a + g + 1]]
    P, Nn, U, I = np.array(P, np.float32), np.array(Nn, np.float32), np.array(U, np.float32), np.array(I, np.uint32)
    size = 512; CL.write_glb(f'{d}/plain.glb', [dict(name='outside', pos=P, nrm=Nn, uv=U, idx=I, img_rgb=np.full((size, size, 3), 235, np.uint8))])
    J, B = glbw.load(f'{d}/plain.glb'); B = bytearray(B)
    def add(png, name):
        while len(B) % 4: B.append(0)
        J['bufferViews'].append({'buffer': 0, 'byteOffset': len(B), 'byteLength': len(png)}); B.extend(png)
        J['images'].append({'bufferView': len(J['bufferViews']) - 1, 'mimeType': 'image/png', 'name': name}); J['textures'].append({'source': len(J['images']) - 1, 'sampler': 0})
        return len(J['textures']) - 1
    nm = np.zeros((size * 2, size * 2, 3), np.uint16); nm[...] = (32768, 32768, 65535)
    J['materials'][0]['normalTexture'] = {'index': add(png16.write(nm), 'outside_normal')}
    # the mask: texels by their 3D height on the end faces
    ids = LM.raster_ids(U.astype(np.float64), I.astype(np.int64), 256); yy, xx, tri, pt, nr = LM.texel_points(P.astype(np.float64), Nn.astype(np.float64), U.astype(np.float64), I.astype(np.int64), ids, 256)
    mk = np.zeros((256, 256, 4), np.uint8); h = pt[:, 1] / Hm; end = np.abs(nr[:, 0]) > 0.9; zz = np.abs(pt[:, 2]) / (Wm / 2)
    mk[yy[end & (h > 0.7)], xx[end & (h > 0.7)], 0] = 255
    lamp = end & (np.abs(h - 0.55) < 0.04) & (zz > 0.6)
    mk[yy[lamp & (nr[:, 0] > 0)], xx[lamp & (nr[:, 0] > 0)], 1] = 255; mk[yy[lamp & (nr[:, 0] < 0)], xx[lamp & (nr[:, 0] < 0)], 2] = 255
    bb = io.BytesIO(); Image.fromarray(mk, 'RGBA').save(bb, 'PNG')
    J['materials'][0].setdefault('extras', {})['maskTexture'] = {'index': add(bb.getvalue(), 'outside_mask')}
    glbw.save(f'{d}/car.glb', J, bytes(B), {})
    wells = f'{d}/wells.json'; json.dump({'front_is': 'x>0', 'end_heights_mm': {'x>0': BOX[1], 'x<0': BOX[1]}}, open(wells, 'w'))
    ic = Image.new('RGBA', (64, 64), (0, 0, 0, 0)); dr = ImageDraw.Draw(ic)
    dr.ellipse((6, 6, 57, 57), outline=(200, 205, 210, 255), width=7); dr.rectangle((14, 28, 49, 35), fill=(190, 160, 70, 255))
    icon = f'{d}/icon.png'; ic.save(icon)
    return f'{d}/car.glb', wells, icon


def side_texels(car, size):
    """(rows, cols) of a 20 x 20 texel patch on the box car's +z face (its atlas cell: column 0, row 1)."""
    y0 = int((1 + 0.5) / 3 * size); x0 = int(0.25 * size); return np.mgrid[y0:y0 + 20, x0:x0 + 20].reshape(2, -1)


def main(a):
    expect = '--expect' in a; a = [x for x in a if x != '--expect']; rp = None
    if '--report' in a: i = a.index('--report'); rp = a[i + 1]; a = a[:i] + a[i + 2:]
    if len(a) != 4: sys.exit('usage: badgegate.py <car.glb> <car before the badge.glb> <wells/car.json> <out json> [--expect] [--report <badge.json>]')
    why = json.load(open(rp)).get('why') if rp and os.path.exists(rp) else None
    res = judge(a[0], a[1], a[2], expect, why); json.dump(res, open(a[3], 'w'), indent=1)
    print(json.dumps({k: v['pass'] for k, v in res['rows'].items()} | {'PASS': res['PASS']}))


if __name__ == '__main__':
    if sys.argv[1:] == ['--selftest']:
        b = selftest()
        if b: sys.exit(f'badgegate selftest: {b}')
        print('badgegate selftest ok')
    else: main(sys.argv[1:])
