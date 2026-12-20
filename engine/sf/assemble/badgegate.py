# The badge gate (#1373): reads the car the badge node wrote beside the car it was given, and judges the badge from the car itself; the
# node's report is read only for its words when a badge that was expected is missing.
#   python -I -B badgegate.py <car.glb> <car before the badge.glb> <wells/car.json> <out json> [--expect --badge <brand id | picture>] [--rear-badge <picture>] [--report <badge.json>]
#   python -I -B badgegate.py --selftest
# --expect: the car has a brand, so a badge must be there (--badge names it, for the view row's outline). Without it nothing may change.
# Rows:
#   part       a `badge` node with a brand, none without.
#   untouched  every node the car had (its geometry, its maps) is byte for byte the car's before: the badge only adds.
#   sites      the badge's vertices (those within PIECE_MM of each other one piece: an emblem's letters are separate shells) make one
#              piece at the front end and one at the rear (wells.py's front_is), each on the centreline (|z| <= CENTRE_MM) and
#              DIAMETER_MM across, and none elsewhere.
#   material   no texel of the badge's material map is repaintable (R <= 2), and the edge of its face (the top of its wall) is metal
#              (metallic p5 >= METAL_MIN): a respray never covers the emblem, and its rim catches the light.
#   mount      no point of the face is behind the outside (along the badge's normal), and at least 98% of the plinth's feet are behind the
#              outside's surface by at most FOOT_MM: no badge sunk into the paint, none floating off it.
#   no_bleed   the body under the badge (straight behind each face point) is no glass, lamp or reflector.
#   view       badgeview.py: head-on, each badge faces the end and reads full size, and its rim is whole (the first cut of #1373, a decal in
#              the outside's maps, failed both on the Rove: its nose badge faced 56 deg up and both rims broke on the maps' texels and seams).
import sys, os, io, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np

CENTRE_MM, DIAMETER_MM = 10.0, (40.0, 190.0)
METAL_MIN, FOOT_MM, PIECE_MM = 242, 6.0, 30.0   # metallic (of 255) at the edge; how far behind the body a plinth foot may stop


def nodes(path):
    """{node name: (mesh accessor bytes, image bytes by slot)} of a GLB, and (J, B)."""
    import glbw
    J, B = glbw.load(path)
    def view(i): v = J['bufferViews'][i]; o = v.get('byteOffset', 0); return B[o:o + v['byteLength']]
    def acc(i): a = J['accessors'][i]; return view(a['bufferView'])
    def tex(info): return None if info is None else view(J['images'][J['textures'][info['index']]['source']]['bufferView'])
    out = {}
    for n in J['nodes']:
        if 'mesh' not in n: continue
        p = J['meshes'][n['mesh']]['primitives'][0]; m = J['materials'][p.get('material', 0)] if 'material' in p else {}
        pbr = m.get('pbrMetallicRoughness', {}); ex = m.get('extras', {})
        out[n.get('name', '')] = dict(geo=[acc(v) for v in sorted(p['attributes'].values())] + [acc(p['indices'])],
                                      maps={k: tex(v) for k, v in (('base', pbr.get('baseColorTexture')), ('normal', m.get('normalTexture')),
                                                                   ('mask', ex.get('maskTexture')), ('material', ex.get('materialTexture')))})
    return out, J, B


def judge(car, before, wells, expect, badge_arg=None, why_missing=None, rear_arg=None):
    import badge as BD, matmap, badgeview
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    after, _, _ = nodes(car); prior, _, _ = nodes(before); rows = {}
    has = 'badge' in after
    rows['part'] = dict(pass_=has == bool(expect), why=('a badge node' if has else 'no badge node') + (' and a brand' if expect else ' and no brand') +
                        ('' if has == bool(expect) else (f': {why_missing}' if why_missing else '')))
    changed = sorted(k for k, v in prior.items() if k not in after or after[k] != v)
    extra = sorted(set(after) - set(prior) - {'badge'})
    rows['untouched'] = dict(pass_=not changed and not extra, why='every node of the car before is byte for byte the same' if not changed and not extra
                             else f'changed: {", ".join(changed)}' + (f'; new nodes {", ".join(extra)}' if extra else ''))
    if not has or not expect: return finish(rows)
    length = float(os.environ['CAR_MM']); fs = 1.0 if json.load(open(wells)).get('front_is', 'x>0') == 'x>0' else -1.0
    J0, B0, o, views = BD.read_outside(car)
    frame = BD.frame_of(o['pos'], length); Omm = BD.to_mm(o['pos'], frame); L = np.ptp(Omm[:, 0])
    _, _, b = matmap.read_part(car, 'badge'); P = BD.to_mm(b['pos'].astype(np.float64), frame); idx = b['idx']; N = BD.unit(b['nrm'].astype(np.float64))
    # pieces: the badge's vertices within PIECE_MM of each other (an emblem's letters and rings are separate shells). A piece's normal: the
    # sum of its triangles' area vectors is near it (mostly the face's), which finds the wall (vertex normals near square to it); the wall is
    # the outline drawn straight along the badge's normal, so the one direction square to all the wall's normals is the badge's normal.
    from scipy.spatial import cKDTree
    pairs = cKDTree(P).query_pairs(PIECE_MM, output_type='ndarray'); n = len(P)
    _, vlab = connected_components(coo_matrix((np.ones(len(pairs)), (pairs[:, 0], pairs[:, 1])), shape=(n, n)), directed=False)
    pieces = []; site_n = np.zeros_like(P)
    for g in np.unique(vlab):
        s = vlab == g; c = (P[s].min(0) + P[s].max(0)) / 2
        ts = idx[s[idx[:, 0]]]; ar = np.cross(P[ts[:, 1]] - P[ts[:, 0]], P[ts[:, 2]] - P[ts[:, 0]]).sum(0); nn = ar / max(np.linalg.norm(ar), 1e-9)
        for _ in range(3):
            side = np.abs(N[s] @ nn) < 0.35
            if side.sum() < 3: break
            v = np.linalg.svd(N[s][side], full_matrices=False)[2][-1]; nn = v if v @ ar >= 0 else -v
        site_n[s] = nn
        pieces.append(dict(group=g, centre_mm=c, normal=nn, diameter_mm=float(max(np.ptp(P[s, 1]), np.ptp(P[s, 2]))),
                           end='front' if c[0] * fs > 0.35 * L else ('rear' if c[0] * fs < -0.35 * L else 'middle')))
    found = {}; stray = []
    for p in pieces:
        if p['end'] == 'middle' or p['end'] in found: stray.append(p)
        else: found[p['end']] = p
    site_rows = {k: dict(centre_mm=np.round(v['centre_mm'], 1).tolist(), diameter_mm=round(v['diameter_mm'], 1), centred=bool(abs(v['centre_mm'][2]) <= CENTRE_MM),
                         sized=bool(DIAMETER_MM[0] <= v['diameter_mm'] <= DIAMETER_MM[1])) for k, v in found.items()}
    ok = set(found) == {'front', 'rear'} and not stray and all(s['centred'] and s['sized'] for s in site_rows.values())
    rows['sites'] = dict(pass_=ok, found=site_rows, stray=len(stray), why='one badge at each end, on the centreline and badge-sized' if ok else
                         f'want one piece at each end on the centreline ({CENTRE_MM:.0f} mm) and {DIAMETER_MM[0]:.0f} to {DIAMETER_MM[1]:.0f} mm across; found {sorted(found)}'
                         + (f' and {len(stray)} more' if stray else ''))
    dot = (N * site_n).sum(1); wall = np.abs(dot) < 0.2; face = dot > 0.5
    # over each outline point (one place in the badge's plane) the wall's vertices run from the face's edge (its top, chrome) down to the
    # plinth's foot (its deepest)
    feet, tops = [], []
    for p in pieces:
        s = np.nonzero((vlab == p['group']) & wall)[0]
        if not len(s): continue
        r, u = BD.site_axes(p['normal']); ab = np.c_[P[s] @ r, P[s] @ u]; pr = cKDTree(ab).query_pairs(0.1, output_type='ndarray'); k = len(s)
        inv = connected_components(coo_matrix((np.ones(len(pr)), (pr[:, 0], pr[:, 1])), shape=(k, k)), directed=False)[1]; depth = P[s] @ p['normal']
        order = np.lexsort((depth, inv)); first = np.r_[True, np.diff(inv[order]) != 0]; last = np.r_[first[1:], True]
        feet += s[order[first]].tolist(); tops += s[order[last]].tolist()
    feet = np.array(feet, np.int64)
    # material: the whole map is the badge's, so every texel must be unpaintable; the edge of the face (the wall's tops) must be metal
    m = b.get('material')
    if m is None: rows['material'] = dict(pass_=False, why='the badge has no material map: the game would paint it with the body')
    else:
        mt = matmap.sample(m.astype(np.float64), b['uv'].astype(np.float64))
        paint_max = int(m[..., 0].max()); metal_wall = float(np.percentile(mt[np.array(tops, np.int64), 2], 5)) if tops else 0.0
        okm = paint_max <= 2 and metal_wall >= METAL_MIN
        rows['material'] = dict(pass_=bool(okm), paint_max=paint_max, wall_metallic_p5=round(metal_wall / 255, 3),
                                why='no badge texel is repaintable and its edge is metal' if okm else
                                f'paint mask up to {paint_max} (want at most 2) or an edge that is not metal (metallic p5 {metal_wall / 255:.2f}, want at least {METAL_MIN / 255:.2f})')
    # mount: rays from the badge to the body
    from PIL import Image
    S = BD.Surface(Omm, o['idx'], o['uv'], np.asarray(Image.open(io.BytesIO(BD.view_bytes(J0, B0, views['mask']))).convert('RGBA')))
    lip = BD.plate_lip(S, -fs, BD.lamp_height(S, -fs, 2))
    if lip is not None and 'rear' in found:
        bottom = float(P[vlab == found['rear']['group'], 1].min())
        rows['plate'] = dict(pass_=bottom > lip, why=f'rear badge starts at {bottom:.0f} mm, plate pocket ends at {lip:.0f} mm')
    fp, fn = P[face], site_n[face]
    hit_out, q, _, _ = S.cast(fp + fn * 0.05, fn)   # the body in front of a face point: the face is sunk into it
    sunk = hit_out & (np.linalg.norm(q - fp, axis=1) < 200)
    hb, qb, _, _ = S.cast(P[feet] - site_n[feet] * 0.01, site_n[feet])   # from a foot outward the body is crossed: the foot is behind its surface
    behind = hb & (np.linalg.norm(qb - P[feet], axis=1) <= FOOT_MM)
    share = float(behind.mean()) if len(feet) else 0.0
    okmount = not sunk.any() and share >= 0.98
    rows['mount'] = dict(pass_=bool(okmount), sunk_points=int(sunk.sum()), feet=int(len(feet)), feet_behind_share=round(share, 3),
                         why='the face stands proud of the body and the plinth reaches into it' if okmount else
                         f'{int(sunk.sum())} face points behind the body; {1 - share:.0%} of the plinth stops short of it')
    hit_in, _, _, uvs = S.cast(fp - fn * 0.05, -fn)
    bl = BD.blocked(BD.mask_at(S.mask, uvs[hit_in]))
    rows['no_bleed'] = dict(pass_=not bl.any(), why='nothing under the badge is glass, a lamp or a reflector' if not bl.any() else f'{int(bl.sum())} face points over glass, a lamp or a reflector')
    if badge_arg:
        v = badgeview.judge(car, wells, badge_arg, expect=True, rear_arg=rear_arg)
        rows['view'] = dict(pass_=v['PASS'], ends={k: {'frontal': x.get('frontal'), 'rim': x.get('rim')} for k, x in v['rows'].items()}, why=v['why'])
    return finish(rows)


def finish(rows):
    out = {k: {('pass' if kk == 'pass_' else kk): vv for kk, vv in v.items()} for k, v in rows.items()}
    present = rows['part']['why'].startswith('a badge')
    return dict(present=present, rows=out, PASS=bool(all(v['pass_'] for v in rows.values())),
                why='; '.join(v['why'] for v in rows.values() if not v['pass_']) or ('badges in place' if present else 'not present (no brand)'),
                expect=None)


# ---------------------------------------------------------------- selftest
BOX = (4400.0, 1400.0, 1800.0)   # length, height, width (mm; the GLB is in metres)


def box_car(d, blind_rear=False, wedge=False):
    """A box car in metres: each face a 24 x 24 grid with its own atlas cell (2 x 3 cells over a 512 px map), a white colour map, a flat 16-bit
    normal map, a mask map with glass on the upper third of the front and rear faces, head lamps on the front face and tail lamps on the rear one
    at 0.55 of the height; wells front_is x>0. And a 64 px icon: a ring with a bar. blind_rear: the whole rear face is glass, so it has no mount.
    wedge: the front above 350 mm is laid back 1.9 mm per mm of height (a nose about 62 deg up) over an upright chin, its head lamps
    at 0.36 of the height, on the slope."""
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
    ids = LM.raster_ids(U.astype(np.float64), I.astype(np.int64), 256); yy, xx, tri, pt, nr = LM.texel_points(P.astype(np.float64), Nn.astype(np.float64), U.astype(np.float64), I.astype(np.int64), ids, 256)
    mk = np.zeros((256, 256, 4), np.uint8); h = pt[:, 1] / Hm; end = np.abs(nr[:, 0]) > 0.9; zz = np.abs(pt[:, 2]) / (Wm / 2)
    glass = end & ((h > 0.7) | (blind_rear & (nr[:, 0] < 0)))
    mk[yy[glass], xx[glass], 0] = 255
    lamp = end & (np.abs(h - np.where(wedge & (nr[:, 0] > 0), 0.36, 0.55)) < 0.04) & (zz > 0.6)
    mk[yy[lamp & (nr[:, 0] > 0)], xx[lamp & (nr[:, 0] > 0)], 1] = 255; mk[yy[lamp & (nr[:, 0] < 0)], xx[lamp & (nr[:, 0] < 0)], 2] = 255
    bb = io.BytesIO(); Image.fromarray(mk, 'RGBA').save(bb, 'PNG')
    J['materials'][0].setdefault('extras', {})['maskTexture'] = {'index': add(bb.getvalue(), 'outside_mask')}
    rep = {}
    if wedge:   # lay the front back above the chin, after the maps were painted on the upright faces
        W = P.astype(np.float64); W[:, 0] -= 1.9 * np.maximum(W[:, 1] - 0.35, 0) * np.clip(W[:, 0] / (Lm / 2), 0, 1)
        fnr = np.cross(W[I[:, 1]] - W[I[:, 0]], W[I[:, 2]] - W[I[:, 0]]); fnr *= np.where((fnr * Nn[I[:, 0]]).sum(1) < 0, -1.0, 1.0)[:, None]
        vn = np.zeros_like(W)
        for k in range(3): np.add.at(vn, I[:, k], fnr)
        vn /= np.maximum(np.linalg.norm(vn, axis=1, keepdims=True), 1e-12)
        at = J['meshes'][0]['primitives'][0]['attributes']
        for key, arr in (('POSITION', W.astype(np.float32)), ('NORMAL', vn.astype(np.float32))):
            rep[J['accessors'][at[key]]['bufferView']] = arr.tobytes()
        J['accessors'][at['POSITION']].update(min=W.astype(np.float32).min(0).tolist(), max=W.astype(np.float32).max(0).tolist())
    glbw.save(f'{d}/car.glb', J, bytes(B), rep)
    wells = f'{d}/wells.json'; json.dump({'front_is': 'x>0', 'end_heights_mm': {'x>0': BOX[1], 'x<0': BOX[1]}}, open(wells, 'w'))
    ic = Image.new('RGBA', (128, 128), (0, 0, 0, 0)); dr = ImageDraw.Draw(ic)
    dr.ellipse((12, 12, 115, 115), outline=(200, 205, 210, 255), width=12); dr.rectangle((28, 56, 99, 71), fill=(190, 160, 70, 255))
    icon = f'{d}/icon.png'; ic.save(icon)
    return f'{d}/car.glb', wells, icon


def edit_badge(src, dst, fn):
    """A copy of a car with the badge node's positions (and normals, uvs, indices) changed by fn(dict) -> dict."""
    import glbw
    J, B = glbw.load(src); ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == 'badge'); p = J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]
    def get(i, dt, k):
        a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]; o = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        return np.frombuffer(B, dt, count=a['count'] * k, offset=o).reshape(a['count'], k).copy()
    at = p['attributes']; m = dict(pos=get(at['POSITION'], np.float32, 3), nrm=get(at['NORMAL'], np.float32, 3), uv=get(at['TEXCOORD_0'], np.float32, 2), idx=get(p['indices'], np.uint32, 1).reshape(-1, 3))
    m = fn(m); rep = {}
    for k, i in (('pos', at['POSITION']), ('nrm', at['NORMAL']), ('uv', at['TEXCOORD_0'])):
        rep[J['accessors'][i]['bufferView']] = m[k].astype(np.float32).tobytes()
    a = J['accessors'][at['POSITION']]; a['min'] = m['pos'].min(0).tolist(); a['max'] = m['pos'].max(0).tolist()
    J['accessors'][p['indices']]['count'] = int(m['idx'].size); rep[J['accessors'][p['indices']]['bufferView']] = m['idx'].astype(np.uint32).tobytes()
    glbw.save(dst, J, B, rep); return dst


def selftest():
    """The box car through the badge stage: a car with no brand passes through byte for byte and passes the gate, a brand without a badge
    fails, the stage's badges pass every row (twice the same bytes), emblems with sharp points pass at sizes where they once broke, and a picture on a flat backdrop is keyed and stamped while a busy one stops
    the stage. So does an end with no mount (unless --place turned it off). A long thin picture is loaded without its length squared in
    memory, a hollow ring passes every row, and a rim with no outline to walk is a failed row, not a crash. Faults made from the stage's output each fail their row: a repaintable badge, one sunk into the body, one lifted off it, one off
    the centreline, one tilted to face the sky (view: frontal), and one with a bite out of its rim (view: rim). A wedge-nosed car gets
    its front badge on the sloped nose, not the chin, and passes; tipped on toward a flat deck, lifted or off centre it fails."""
    import tempfile, shutil, subprocess, hashlib, glbw
    from PIL import Image, ImageDraw
    d = tempfile.mkdtemp(prefix='vw-badge-'); bad = []
    try:
        import badge as BD
        class Boot:
            P = np.array([[-2200], [2200]])
            def __init__(self, recessed): self.recessed = recessed
            def cast(self, origins, directions):
                q = origins.copy()
                low = q[:, 1] < 745
                q[:, 0] = -2200 + 40 * (low & ((abs(q[:, 2]) < 300) | (not self.recessed)))
                return np.ones(len(q), bool), q, None, None
        if BD.plate_lip(Boot(True), -1, 710) != 750 or BD.plate_lip(Boot(False), -1, 710) is not None:
            bad.append('a plate recess must move the badge up, a full-width step must not')
        car, wells, icon = box_car(d)
        env = {**os.environ, 'CAR_MM': str(BOX[0])}; here = os.path.dirname(os.path.abspath(__file__)); os.environ['CAR_MM'] = str(BOX[0])
        def stage(out, *extra, want=0, on=car):
            r = subprocess.run([sys.executable, '-I', '-B', f'{here}/badge.py', on, wells, f'{d}/{out}.glb', f'{d}/{out}.json', *extra], capture_output=True, text=True, env=env)
            if (r.returncode != 0) != bool(want): bad.append(f'badge.py {out} exited {r.returncode}: {r.stderr.strip()[-300:]}')
            return f'{d}/{out}.glb', r
        def verdict(glb, expect, label, want, row=None, arg=icon, rear=None):
            g = judge(glb, car, wells, expect, arg if expect else None, rear_arg=rear); ok = g['PASS'] == want and (row is None or not g['rows'][row]['pass'])
            print(f"  {'ok  ' if ok else 'BAD '} badge gate: {label}: {'PASS' if g['PASS'] else 'FAIL'}{f' at {row}' if row else ''} ({g['why'][:140]})")
            if not ok: bad.append(f'badge gate {label}'); print(json.dumps({k: {kk: vv for kk, vv in v.items() if kk != 'ends'} for k, v in g['rows'].items()}, default=str)[:2500])
            return g
        none, _ = stage('none')
        same0 = open(none, 'rb').read() == open(car, 'rb').read()
        print(f"  {'ok  ' if same0 else 'BAD '} no --badge: the car passes through byte for byte"); bad += [] if same0 else ['pass-through changed the car']
        verdict(none, False, 'no brand, no badge', True)
        verdict(none, True, 'a brand and no badge', False, 'part')
        a, _ = stage('a', '--badge', icon); b, _ = stage('b', '--badge', icon)
        same = hashlib.sha256(open(a, 'rb').read()).digest() == hashlib.sha256(open(b, 'rb').read()).digest()
        print(f"  {'ok  ' if same else 'BAD '} badge.py writes the same bytes twice"); bad += [] if same else ['badge.py is not deterministic']
        verdict(a, True, "the stage's badges", True)
        verdict(a, False, 'a badge on a car with no brand', False, 'part')
        # The two strokes of this emblem are disconnected in a head-on view.
        # Measuring only the larger one also miscentres the close-up of the rim.
        split, _ = stage('split', '--badge', 'marconi')
        verdict(split, True, 'separate strokes of one Marconi emblem', True, arg='marconi')
        # Sharp points, at sizes real cars asked for. With the face's normals
        # taken from the nearest edge, each point's rim read the lean of its
        # other side and these failed the view row with runs of 4.0 to 4.5 mm.
        for brand, mm in (('hoshi', 129.7), ('hoshi', 112.0), ('valor', 122.0)):
            with open(f'{d}/size.json', 'w') as f: json.dump({e: {'y_mm': 770.0, 'size_mm': mm, 'pitch_deg': 0.0} for e in ('front', 'rear')}, f)
            o, _ = stage(f'{brand}-{mm}', '--badge', brand, '--place', f'{d}/size.json')
            verdict(o, True, f'the sharp points of {brand} at {mm} mm', True, arg=brand)
        stag = os.path.join(BD.ICONS, 'jager-rear.webp')
        with open(f'{d}/defaults.json', 'w') as f: json.dump({'rear': None}, f)
        pair, _ = stage('pair', '--badge', 'jager', '--rear-badge', stag, '--place', f'{d}/defaults.json')
        verdict(pair, True, 'Jäger roundel and leaping stag', True, arg='jager', rear=stag)
        from matmap import read_part
        _, _, paired = read_part(pair, 'badge')
        front = paired['pos'][:, 0] > 0
        if not (np.all(paired['uv'][front, 0] < .5) and np.all(paired['uv'][~front, 0] > .5)):
            bad.append('front and rear badges must sample their own atlas tiles')
        verdict(pair, True, 'stag fails a roundel comparison', False, 'view', arg='jager')
        same, _ = stage('same', '--badge', 'jager')
        verdict(same, True, 'roundel on the tail fails a stag comparison', False, 'view', arg='jager', rear=stag)
        rep = json.load(open(f'{d}/a.json')); st = rep['sites']
        okp = all(st[e]['placed'] and abs(st[e]['centre_mm'][2]) < 1 for e in ('front', 'rear'))
        print(f"  {'ok  ' if okp else 'BAD '} both badges on the centreline: front {st['front'].get('centre_mm')}, rear {st['rear'].get('centre_mm')}, {rep.get('triangles')} triangles"); bad += [] if okp else ['placement']
        # pictures the factory hands over: an opaque one on a flat grey (a drawn badge), one on white (an uploaded JPEG), a busy one
        src = np.asarray(Image.open(icon).convert('RGBA')).astype(np.float64)
        for name, bg, fmt in (('grey', (128, 128, 128), 'PNG'), ('white', (255, 255, 255), 'JPEG')):
            flat = src[..., :3] * src[..., 3:] / 255 + np.array(bg) * (1 - src[..., 3:] / 255)
            p = f'{d}/{name}.{"jpg" if fmt == "JPEG" else "png"}'; Image.fromarray(flat.astype(np.uint8), 'RGB').save(p, fmt)
            o, _ = stage(name, '--badge', p); r = json.load(open(f'{d}/{name}.json'))
            ok = r['present'] and 'keyed' in r['badge'].get('alpha', '')
            print(f"  {'ok  ' if ok else 'BAD '} a badge on a flat {name} backdrop is keyed and stamped ({r['badge'].get('alpha')})"); bad += [] if ok else [f'{name} backdrop']
            if ok: verdict(o, True, f'the keyed {name} badge', True, arg=p)
        busy = f'{d}/busy.png'; Image.fromarray((np.random.default_rng(1).random((96, 96, 3)) * 255).astype(np.uint8), 'RGB').save(busy)
        _, r = stage('busy', '--badge', busy, want=1); okb = r.returncode == 1 and 'flat colour' in r.stderr
        print(f"  {'ok  ' if okb else 'BAD '} a picture on a busy background stops the stage ({r.stderr.strip()[-90:]})"); bad += [] if okb else ['busy picture']
        huge = f'{d}/huge.png'; im = Image.new('RGBA', (4097, 4097)); im.paste((200, 200, 200, 255), (1024, 1024, 3072, 3072)); im.save(huge)
        _, r = stage('huge', '--badge', huge, want=1); okh = r.returncode == 1 and 'give a smaller picture' in r.stderr
        print(f"  {'ok  ' if okh else 'BAD '} a picture too large to decode safely stops the stage ({r.stderr.strip()[-90:]})"); bad += [] if okh else ['huge picture']
        def check(ok, label, fault):
            print(f"  {'ok  ' if ok else 'BAD '} {label}"); bad.extend([] if ok else [fault])
        # a wedge nose: no upright face at lamp height, and no --car or --place
        os.mkdir(f'{d}/wedge'); wcar = box_car(f'{d}/wedge', wedge=True)[0]
        w, _ = stage('wedgeb', '--badge', icon, on=wcar)
        fs_ = json.load(open(f'{d}/wedgeb.json'))['sites']['front']
        check(440 <= fs_['centre_mm'][1] <= 580 and 45 <= fs_['pitch_deg'] <= 68 and 90 <= fs_['size_mm'] <= 108 and abs(fs_['centre_mm'][2]) <= 10,
              f"a wedge nose takes its front badge on the slope: y {fs_['centre_mm'][1]} mm, {fs_['pitch_deg']} deg, {fs_['size_mm']} mm", 'wedge placement')
        def wjudge(glb, label, want, row=None):
            g = judge(glb, wcar, wells, True, icon); ok = g['PASS'] == want and (row is None or not g['rows'][row]['pass'])
            check(ok, f"badge gate: {label}: {'PASS' if g['PASS'] else 'FAIL'} ({g['why'][:140]})", f'wedge gate {label}')
        wjudge(w, 'the sloped-nose badge', True)
        def tip(m):   # 16 deg further back than the nose under it: toward a flat deck
            P = m['pos'].copy(); f = P[:, 0] > 0; c = (P[f].min(0) + P[f].max(0)) / 2; t = np.radians(16)
            R = np.array([[np.cos(t), -np.sin(t), 0], [np.sin(t), np.cos(t), 0], [0, 0, 1]])
            P[f] = (P[f] - c) @ R.T + c + np.array([0, 0.012, 0]); m['nrm'][f] = m['nrm'][f] @ R.T; m['pos'] = P; return m
        wjudge(edit_badge(w, f'{d}/wtip.glb', tip), 'a nose badge tipped toward a flat deck', False, 'view')
        def shift(v): return lambda m: dict(m, pos=np.where((m['pos'][:, :1] > 0), m['pos'] + np.array(v), m['pos']))
        wjudge(edit_badge(w, f'{d}/wlift.glb', shift([0.05, 0.1, 0])), 'a nose badge floating over the slope', False, 'mount')
        wjudge(edit_badge(w, f'{d}/woff.glb', shift([0, 0, 0.25])), 'a nose badge off the centreline', False, 'sites')
        # an end with no mount stops the stage; an end turned off does not
        os.mkdir(f'{d}/blind'); blind = box_car(f'{d}/blind', blind_rear=True)[0]
        o, r = stage('blind', '--badge', icon, want=1, on=blind)
        check(r.returncode == 1 and 'no mount for the badge at the rear' in r.stderr and not os.path.exists(o),
              f"a car with no mount at the rear stops the stage and writes no car ({r.stderr.strip()[-90:]})", 'missing rear mount')
        json.dump({'rear': False}, open(f'{d}/front-only-place.json', 'w'))
        o, r = stage('frontonly', '--badge', icon, '--place', f'{d}/front-only-place.json', on=blind)
        sites = json.load(open(f'{d}/frontonly.json'))['sites']
        check(r.returncode == 0 and os.path.exists(o) and sites['front']['placed'] and not sites['rear']['placed'],
              'the same car with the rear turned off (--place) gets its front badge', 'rear turned off')
        # a long thin picture: its padded square would be 4655 px a side (1.4 GB in float64, twice)
        import badge as BD, tracemalloc, badgeview
        # The zero-red region of a modern finish protects dark trim too.
        # It still blocks rays, but neither an unbranded grille nor the
        # body under a dedicated emblem can become a giant decal.
        for source, branded in [(none, False), (a, True)]:
            J, B = glbw.load(source)
            extras = J['materials'][0]['extras']
            extras['materialTexture'] = dict(index=extras['maskTexture']['index'], extras=dict(usage='body-finish'))
            with_trim = f'{d}/trim-{branded}.glb'
            glbw.save(with_trim, J, B, {})
            parts = badgeview.paint_parts(with_trim, BOX[0])
            outside = next(p for p in parts if p['name'] == 'outside')
            has_badge = any(p['name'].startswith('badge') and p['material'] is not None for p in parts)
            check(outside['material'] is None and len(outside['idx']) and has_badge == branded,
                  f'body trim stays an occluder (badge present: {branded})', 'trim counted as emblem')
        def strip_of(rows):
            p = f'{d}/strip{rows}.png'; im = Image.new('RGBA', (4096, 32)); im.paste((200, 200, 200, 255), (0, 0, 4096, rows)); im.save(p); return p
        wide = strip_of(16); tracemalloc.start(); al, _, _ = BD.load_icon(wide); peak = tracemalloc.get_traced_memory()[1]; tracemalloc.stop()
        check(al is not None and peak < 300e6, f'a 4096 x 32 px picture loads in {peak / 1e6:.0f} MB (want under 300)', 'thin picture memory')
        al, why, _ = BD.load_icon(strip_of(1))
        check(al is None and 'too thin' in why, f'a stroke that vanishes in the resize is refused ({why})', 'vanished emblem')
        # a hollow emblem: nothing of it at the badge's centre
        hollow = f'{d}/hollow.png'; im = Image.new('RGBA', (128, 128), (0, 0, 0, 0))
        ImageDraw.Draw(im).ellipse((12, 12, 115, 115), outline=(200, 205, 210, 255), width=20); im.save(hollow)
        o, _ = stage('hollow', '--badge', hollow)
        try: verdict(o, True, 'a hollow ring badge', True, arg=hollow)
        except KeyError as e: check(False, f'a hollow ring badge: the gate crashed with KeyError {e}', 'hollow badge')
        real = badgeview.rim; badgeview.rim = lambda pic, alpha: dict(pass_=False, why='no badge at the plane picture\'s centre')
        try:
            for pics in (None, f'{d}/pics'):
                if pics: os.mkdir(pics)
                try: v = badgeview.judge(a, wells, icon, pics=pics); ok = not v['PASS'] and 'plane picture' in v['why']
                except KeyError: ok = False
                check(ok, f"a rim with no outline is a failed row{' with pictures asked for' if pics else ''}, not a crash", 'rim without outline')
        finally: badgeview.rim = real
        # faults from the stage's output
        _, _, bp = read_part(a, 'badge'); length = BOX[0] / 1000
        import badge as BD
        J0, B0, o, views = BD.read_outside(a); fr = BD.frame_of(o['pos'], BOX[0]); mm = fr[1]
        def per_end(m, f):
            x = m['pos'][:, 0]; m['pos'] = f(m['pos'], x > 0); return m
        J, B = glbw.load(a); mi = J['materials'][J['meshes'][J['nodes'][-1]['mesh']]['primitives'][0]['material']]['extras']['materialTexture']['index']
        bv = J['images'][J['textures'][mi]['source']]['bufferView']; arr = bp['material'].copy(); arr[..., 0] = 255
        bb = io.BytesIO(); Image.fromarray(arr.astype(np.uint8), 'RGBA').save(bb, 'PNG'); glbw.save(f'{d}/paintable.glb', J, B, {bv: bb.getvalue()})
        verdict(f'{d}/paintable.glb', True, 'a repaintable badge', False, 'material')
        verdict(edit_badge(a, f'{d}/sunk.glb', lambda m: per_end(m, lambda P, f: P - np.where(f, 1, -1)[:, None] * np.array([0.012, 0, 0]))), True, 'a badge sunk 12 mm into the body', False, 'mount')
        verdict(edit_badge(a, f'{d}/lifted.glb', lambda m: per_end(m, lambda P, f: P + np.where(f, 1, -1)[:, None] * np.array([0.12, 0, 0]))), True, 'a badge lifted 120 mm off the body', False, 'mount')
        verdict(edit_badge(a, f'{d}/offc.glb', lambda m: per_end(m, lambda P, f: P + np.array([0, 0, 0.25]))), True, 'badges 250 mm off the centreline', False, 'sites')
        def tilt(m):   # the front badge turned 60 deg about its own horizontal axis: it faces the sky
            P = m['pos'].copy(); f = P[:, 0] > 0; c = (P[f].min(0) + P[f].max(0)) / 2; t = np.radians(60)
            R = np.array([[np.cos(t), -np.sin(t), 0], [np.sin(t), np.cos(t), 0], [0, 0, 1]])
            P[f] = (P[f] - c) @ R.T + c + np.array([0.03, 0, 0]); m['nrm'][f] = m['nrm'][f] @ R.T; m['pos'] = P; return m
        g = verdict(edit_badge(a, f'{d}/tilt.glb', tilt), True, 'a front badge turned to face the sky', False, 'view')
        if 'front: seen head-on' not in g['rows']['view']['why']: bad.append('the tilted badge did not fail frontal')
        def bite(m):   # the face's triangles in a 50 deg wedge at the rear badge's lower rim removed: a broken rim
            P = m['pos']; tri = m['idx']; c = P[tri].mean(1); rear = c[:, 0] < 0; cen = (P[P[:, 0] < 0].min(0) + P[P[:, 0] < 0].max(0)) / 2
            ang = np.degrees(np.arctan2(c[:, 1] - cen[1], c[:, 2] - cen[2])); r = np.hypot(c[:, 1] - cen[1], c[:, 2] - cen[2])
            cut = rear & (np.abs(ang + 90) < 25) & (r > 0.6 * r[rear].max()); m['idx'] = tri[~cut]; return m
        g = verdict(edit_badge(a, f'{d}/bite.glb', bite), True, 'a rear badge with a bite out of its rim', False, 'view')
        if 'rim' not in g['rows']['view']['why']: bad.append('the bitten rim did not fail the rim check')
    finally: shutil.rmtree(d, ignore_errors=True)
    return bad


def main(a):
    def opt(k):
        nonlocal a
        if k not in a: return None
        i = a.index(k); v = a[i + 1]; a = a[:i] + a[i + 2:]; return v
    expect = '--expect' in a; a = [x for x in a if x != '--expect']; rp = opt('--report'); badge_arg = opt('--badge'); rear_arg = opt('--rear-badge')
    if len(a) != 4: sys.exit('usage: badgegate.py <car.glb> <car before the badge.glb> <wells/car.json> <out json> [--expect --badge <brand id | picture>] [--rear-badge <picture>] [--report <badge.json>]')
    why = json.load(open(rp)).get('why') if rp and os.path.exists(rp) else None
    res = judge(a[0], a[1], a[2], expect, badge_arg, why, rear_arg); res['expect'] = expect; json.dump(res, open(a[3], 'w'), indent=1)
    print(json.dumps({k: v['pass'] for k, v in res['rows'].items()} | {'PASS': res['PASS']}))


if __name__ == '__main__':
    if sys.argv[1:] == ['--selftest']:
        b = selftest()
        if b: sys.exit(f'badgegate selftest: {b}')
        print('badgegate selftest ok')
    else: main(sys.argv[1:])
