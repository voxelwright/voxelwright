# The fitted cabin, door outline and traced wheel (#1849), on cars and wheels made here, so no picture of a real car is
# needed and every answer is known beforehand.
#   python -I -B detailtest.py
import os, sys, tempfile, shutil, json, subprocess, math
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import archetype, glbw, interior as I, interiorgate as G, optics, wheel_build as W, wheel_trace as T  # noqa: E402
import cutlamps as CL, grille, skin  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
LENGTH, HALF, BELT = 4500.0, 900.0, 860.0
SEAM = lambda y: -190 - 34 * max(0, (y - 500) / 360) ** 2         # the latch line leans back toward the belt
HINGE, SILL = 900.0, 190.0
PX, MAPW, MAPH = 3.0, 1500, 500                                     # the side's picture: 3 mm a pixel


def top_at(x, kind):
    """The body's height over x, mm."""
    back = dict(sedan=[(-2250, 930), (-1750, 960), (-1150, 1380)], hatch=[(-2250, 900), (-2130, 960), (-1700, 1400)],
                coupe=[(-2250, 900), (-1700, 940), (-900, 1260)])[kind]
    roof = 1290 if kind == 'coupe' else 1430
    pts = back + [(-400, roof), (420 if kind == 'coupe' else 250, roof - 20), (1000, 930), (2250, 760)]
    return np.interp(x, *zip(*pts))


def car(kind, path, one_sided=False, seams=True, sill_line=True, floor_y=0.0):
    """A closed body with glass, painted shut lines and a mask map, as the mask stage leaves it. Writes `path`."""
    xs = np.arange(-2250, 2251, 30.0); ys = np.linspace(0, 1, 34); rows = len(ys)
    h = top_at(xs, kind)
    width = lambda y: HALF - np.clip(y - BELT, 0, None) * .42
    V, U, F = [], [], []
    def sheet(pts, uv, flip):
        base = sum(len(v) for v in V); n, m = pts.shape[:2]; V.append(pts.reshape(-1, 3)); U.append(uv.reshape(-1, 2))
        a = base + (np.arange(n - 1)[:, None] * m + np.arange(m - 1)); q = np.stack([a, a + m, a + 1, a + 1, a + m, a + m + 1], -1).reshape(-1, 3)
        F.append(q[:, ::-1] if flip else q)
    y = h[:, None] * ys[None]; x = np.repeat(xs[:, None], rows, 1)
    at = np.stack([(x + 2250) / PX / MAPW, (1500 - y) / PX / (3 * MAPH)], -1)
    for k, side in enumerate((-1, 1)):
        sheet(np.stack([x, y, side * width(y)], -1), at + [0, k / 3], side < 0)
    across = np.linspace(-1, 1, 13); z = width(h)[:, None] * across[None]; X = np.repeat(xs[:, None], 13, 1)
    over = np.stack([(X + 2250) / PX / MAPW, 2 / 3 + (across[None] + 1) / 2 / 3 * np.ones_like(X)], -1)
    sheet(np.stack([X, np.repeat(h[:, None], 13, 1), z], -1), over, False)
    sheet(np.stack([X, X * 0 + floor_y, HALF * across[None] * np.ones_like(X)], -1), over * 0 + [.001, .999], floor_y == 0.0)
    for i, flip in ((0, False), (-1, True)):
        yy = (h[i] * ys)[:, None] * np.ones(13); zz = width(yy) * across[None]
        sheet(np.stack([yy * 0 + xs[i], yy, zz], -1), np.zeros(yy.shape + (2,)) + [.001, .999], flip)
    P = np.concatenate(V).astype(np.float32); uv = np.concatenate(U).astype(np.float32); tri = np.concatenate(F).astype(np.uint32)
    paint = Image.new('RGB', (MAPW, 3 * MAPH), (150, 152, 158)); mask = Image.new('RGBA', paint.size, (0, 0, 0, 255))
    d, g = ImageDraw.Draw(paint), ImageDraw.Draw(mask)
    to = lambda x, y, k: ((x + 2250) / PX, (1500 - y) / PX + k * MAPH)
    roof = 1235 if kind == 'coupe' else 1370
    panes = [[(-150, 905), (820, 905), (420, roof - 50), (230, roof), (-190, roof)]]
    panes.append([(-520, 905), (-270, 905), (-280, roof - 40), (-430, roof - 50)] if kind == 'coupe' else [(-1020, 905), (-270, 905), (-300, roof), (-960, roof - 40)])
    for k in (0, 1):
        for p in panes:
            g.polygon([to(a, b, k) for a, b in p], fill=(255, 0, 0, 255)); d.polygon([to(a, b, k) for a, b in p], fill=(60, 66, 70))
        if seams and not (one_sided and k):
            line = [to(SEAM(v), v, k) for v in range(int(SILL), 890, 10)]
            d.line(line, fill=(12, 12, 14), width=3); d.line([to(HINGE, v, k) for v in (SILL, 890)], fill=(12, 12, 14), width=3)
            if sill_line:
                d.line([to(-190, SILL, k), to(HINGE, SILL, k)], fill=(12, 12, 14), width=3)
        d.line([to(-150, 100, k), to(1000, 100, k)], fill=(12, 12, 14), width=3)   # the sill's own lower edge
        if floor_y > 0:
            d.line([to(-150, 32, k), to(1000, 32, k)], fill=(12, 12, 14), width=3)  # a dark skirt lip below the floor pan
        d.rectangle([*to(-110, 800, k), *to(90, 760, k)], fill=(20, 20, 24))      # a handle beside the latch line
    for a, b in ((290, 960), dict(sedan=(-1730, -1190), hatch=(-2120, -1730), coupe=(-1680, -940))[kind]):
        g.rectangle([(a + 2250) / PX, 2 * MAPH + 60, (b + 2250) / PX, 3 * MAPH - 60], fill=(255, 0, 0, 255))
    import io
    png = lambda im: (lambda b: (im.save(b, 'PNG'), b.getvalue())[1])(io.BytesIO())
    blobs = dict(enumerate([P.tobytes(), uv.tobytes(), tri.tobytes(), png(paint), png(mask)]))
    J = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'nodes': [{'name': 'outside', 'mesh': 0}], 'buffers': [{'byteLength': 0}],
         'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': len(b)} for b in blobs.values()],
         'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': len(P), 'type': 'VEC3', 'min': P.min(0).tolist(), 'max': P.max(0).tolist()},
                       {'bufferView': 1, 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'}, {'bufferView': 2, 'componentType': 5125, 'count': tri.size, 'type': 'SCALAR'}],
         'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'TEXCOORD_0': 1}, 'indices': 2, 'material': 0}]}],
         'materials': [{'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}}, 'extras': {'maskTexture': {'index': 1}}}],
         'textures': [{'source': 0}, {'source': 1}], 'images': [{'bufferView': 3, 'mimeType': 'image/png'}, {'bufferView': 4, 'mimeType': 'image/png'}]}
    glbw.save(path, J, b'', blobs)


def cabins(tmp, bad):
    wheels = {'wheels': {f'{a}_{b}': {'arch_centre_mm': [x, 320, z], 'default_centre_y_mm': 210, 'radius_mm': {'default': 320}}
                         for a, x in (('front', 1330), ('rear', -1330)) for b, z in (('left', -800), ('right', 800))}}
    json.dump(wheels, open(f'{tmp}/wheels.json', 'w'))
    def fit(name, *flags):
        r = subprocess.run([sys.executable, '-I', '-B', f'{HERE}/interior.py', f'{tmp}/{name}.glb', f'{tmp}/wheels.json', str(LENGTH), f'{tmp}/out.glb', f'{tmp}/out.json', *flags], capture_output=True, text=True)
        if r.returncode: bad.append(f'{name} {flags}: {r.stderr[-300:]}'); return None, None
        g = subprocess.run([sys.executable, '-I', '-B', f'{HERE}/interiorgate.py', f'{tmp}/out.glb', f'{tmp}/wheels.json', str(LENGTH), f'{tmp}/gate.json'], capture_output=True, text=True)
        if g.returncode: bad.append(f'{name} gate: {g.stderr[-300:]}'); return None, None
        return json.load(open(f'{tmp}/out.json')), json.load(open(f'{tmp}/gate.json'))
    for kind in ('sedan', 'hatch', 'coupe'):
        car(kind, f'{tmp}/{kind}.glb')
        rep, gate = fit(kind, '--archetype', 'auto')
        if not rep: return
        if rep['archetype']['kind'] != kind: bad.append(f"a {kind} read as {rep['archetype']}")
        if not gate['PASS']: bad.append(f"{kind} cabin: {gate['why']}")
        if rep['triangles'] > 8000: bad.append(f"{kind} cabin has {rep['triangles']} triangles")
        if 'profile' in rep['entry']: bad.append('an outline without --door-outline')
    rep, gate = fit('sedan')
    if rep and (rep['archetype']['kind'] or not gate['PASS']): bad.append(f"the cabin for any car: {rep['archetype']} {gate['why']}")
    for kind in archetype.KINDS:
        rep, gate = fit('sedan', '--archetype', kind)
        if rep and not gate['PASS']: bad.append(f"a {kind} cabin asked for by name: {gate['why']}")
    print('  ok   a sedan, a hatch and a coupe are told apart and get cabins whose doors swing clear')

    # The outline, against the lines this file drew.
    rep, gate = fit('sedan', '--archetype', 'auto', '--door-outline')
    if not rep: return
    rows = rep['entry'].get('profile')
    if not rows: bad.append(f"no outline: {rep['door_outline']}"); return
    rows = np.array(rows); worst = 0
    for y in range(320, 780, 20):
        rear, front = (np.interp(y, rows[:, 0], rows[:, k]) for k in (1, 2)); worst = max(worst, abs(rear - SEAM(y)), abs(front - HINGE))
    if worst > 12: bad.append(f'the outline is {worst:.0f} mm off the painted lines')
    if abs(rows[0, 0] - SILL) > 10: bad.append(f"the door's foot is at {rows[0, 0]:.0f} mm, drawn at {SILL:.0f}")
    if not (np.diff(rows[:, 0]) > 0).all(): bad.append('outline heights do not rise')
    glass_top = np.interp(1300, rows[:, 0], rows[:, 2])
    if not 300 < glass_top < 520: bad.append(f'the window frame leans to {glass_top:.0f} mm at 1300 mm')
    if not gate['PASS']: bad.append(f"outlined door: {gate['why']}")
    J, B = glbw.load(f'{tmp}/out.glb')
    C, CT = G.cabin_of(J, B)
    entry = next(n for n in J['nodes'] if n.get('name') == 'cabin')['extras']['entry']
    start, count = entry['left']
    # Expose a strip of daylight above the sill of one door.
    foot = entry['profile'][0][0]
    entry['bottom'] = max(entry['bottom'], foot + 70)
    left = np.unique(CT[start:start+count])
    C[left, 1] = np.maximum(C[left, 1], foot+48)
    if G.entry_fault(J, C, CT) != 'left gap below the door card':
        bad.append('a gap between the door backing and the sill passed')
    print(f'  ok   the door outline follows the painted lines within {worst:.0f} mm and stops at the sill line over the sill\'s own edge')
    for name, flags in (('one-sided', dict(one_sided=True)), ('unlined', dict(seams=False))):
        car('sedan', f'{tmp}/{name}.glb', **flags); rep, gate = fit(name, '--archetype', 'auto', '--door-outline')
        if rep and ('profile' in rep['entry'] or not rep['door_outline'].get('why') or not gate['PASS']): bad.append(f"{name} shut lines gave {rep['door_outline']}")
    print('  ok   shut lines on one side only, or none, give no outline and say why')

    # 1. Recessed underbody floor pan (y=80 mm) with dark skirt lip below (y=32 mm) and no painted sill line:
    #    outline stays above floor pan, and serialized interiorgate.py fails an outline reaching below the floor pan.
    car('sedan', f'{tmp}/recessed-floor.glb', sill_line=False, floor_y=80.0)
    rep, gate = fit('recessed-floor', '--archetype', 'auto', '--door-outline')
    if not rep: return
    rows = rep['entry'].get('profile')
    if not rows: bad.append(f"recessed-floor gave no outline: {rep['door_outline']}")
    elif rows[0][0] < 100.0: bad.append(f"recessed-floor door foot dropped below floor pan to {rows[0][0]:.1f} mm")
    if not gate['PASS'] or any(a > G.DOOR_UNDERBODY_MAX_CM2 for a in (gate.get('door_underbody_cm2') or {}).values()):
        bad.append(f"recessed-floor gate failed: {gate['why']} underbody={gate.get('door_underbody_cm2')}")
    J, B = glbw.load(f'{tmp}/out.glb')
    cab = next(n for n in J['nodes'] if n.get('name') == 'cabin')
    cab['extras']['entry']['profile'] = [[32.0, -200.0, 900.0]] + [r for r in cab['extras']['entry']['profile'] if r[0] > 32.0]
    glbw.save(f'{tmp}/bad-door.glb', J, B, {})
    bg = subprocess.run([sys.executable, '-I', '-B', f'{HERE}/interiorgate.py', f'{tmp}/bad-door.glb', f'{tmp}/wheels.json', str(LENGTH), f'{tmp}/bad-gate.json'], capture_output=True, text=True)
    bad_gate = json.load(open(f'{tmp}/bad-gate.json')) if bg.returncode == 0 else None
    if not bad_gate or bad_gate['PASS'] or bad_gate['entry'] or (bad_gate.get('door_underbody_cm2') or {}).get('left', 0) <= G.DOOR_UNDERBODY_MAX_CM2:
        bad.append(f'serialized interiorgate missed bad door outline capturing floor pan: {bad_gate}')

    # 2. Exact polygon clipping: a large straddling downward triangle whose centroid sits inboard of 0.60 * halfWidth
    #    (z_mid=533 < 540 mm) still contributes ~338 cm² clipped inside [540, 810] mm and must be caught.
    straddle_P = np.array([[0.0, 100.0, 400.0], [0.0, 100.0, 800.0], [400.0, 100.0, 400.0]], dtype=np.float64)
    straddle_tri = np.array([[0, 2, 1]], dtype=np.int64)
    straddle_entry = {'rear': -200.0, 'front': 900.0, 'bottom': 180.0, 'belt': 860.0, 'halfWidth': 900.0, 'profile': [[50.0, -200.0, 900.0], [860.0, -200.0, 900.0]]}
    sub = G.door_underbody_cm2(straddle_P, straddle_tri, straddle_entry)
    if not (300.0 < sub['right'] < 380.0) or sub['left'] != 0.0:
        bad.append(f'straddling floor triangle clip wrong: expected ~338 cm² on right, got {sub}')
    # Coplanar horizontal 15 cm² triangle sitting exactly on an internal profile row must be counted once, not twice.
    coplanar_P = np.array([[0.0, 120.0, 600.0], [0.0, 120.0, 660.0], [50.0, 120.0, 600.0]], dtype=np.float64)
    coplanar_entry = {'rear': -200.0, 'front': 900.0, 'bottom': 180.0, 'belt': 860.0, 'halfWidth': 900.0, 'profile': [[50.0, -200.0, 900.0], [120.0, -200.0, 900.0], [860.0, -200.0, 900.0]]}
    cub = G.door_underbody_cm2(coplanar_P, straddle_tri, coplanar_entry)
    if abs(cub['right'] - 15.0) > 1e-6 or cub['left'] != 0.0:
        bad.append(f'coplanar boundary triangle double-counted: expected 15.0 cm², got {cub}')

    # 3. Isolate doorline.underbody_ceiling (raised outboard pan above low center floor) and doorline.skirt_ceiling (stepped rocker shelf).
    import doorline as DL
    pan_P = np.array([[0.0, 260.0, 580.0], [0.0, 260.0, 780.0], [600.0, 260.0, 580.0], [600.0, 260.0, 780.0]], dtype=np.float64)
    pan_tri = np.array([[0, 2, 1], [2, 3, 1]], dtype=np.int64)
    uc = DL.underbody_ceiling(pan_P, pan_tri, -200.0, 900.0, 900.0, 860.0)
    if not (265.0 <= uc <= 275.0):
        bad.append(f'underbody_ceiling missed raised outboard pan at y=260 mm: got {uc}')
    # Stepped rocker skirt: outer skirt at z=935 mm for y=0..64 mm stepping inward across an upward shelf to z=900 mm at y=88..160 mm.
    xs = np.linspace(-200.0, 900.0, 20)
    prof_yz = [(0.0, 935.0), (64.0, 935.0), (88.0, 900.0), (160.0, 900.0)]
    sv, sf = [], []
    for side in (-1.0, 1.0):
        base = len(sv)
        for x in xs:
            for y, z in prof_yz:
                sv.append([x, y, side * z])
        m_r = len(prof_yz)
        for i in range(len(xs) - 1):
            for j in range(m_r - 1):
                a = base + i * m_r + j
                q = [[a, a + m_r, a + 1], [a + 1, a + m_r, a + m_r + 1]]
                sf.extend([t[::-1] for t in q] if side < 0 else q)
    sp = np.asarray(sv, dtype=np.float64); st = np.asarray(sf, dtype=np.int64)
    sc_val = DL.skirt_ceiling(I.body_scene(sp, st), sp, st, -200.0, 900.0, 25.0)
    if not (60.0 <= sc_val <= 90.0):
        bad.append(f'skirt_ceiling missed stepped rocker shelf at y=64..88 mm: got {sc_val}')
    print(f"  ok   door sill guards (floor {rows[0][0]:.0f} mm, raised pan {uc:.0f} mm, skirt shelf {sc_val:.0f} mm) and clipped gate catches straddling/serialized slabs ({sub['right']:.0f}/{bad_gate['door_underbody_cm2']['left']:.0f} cm²)")

    # The gate has to see a part the door cannot get past: a post of the kind the old dashboard end was.
    fit('sedan', '--archetype', 'auto'); J, B = glbw.load(f'{tmp}/out.glb'); C, CT = G.cabin_of(J, B)
    pos, tri, uv, mask = I.outside_of(J, B); F = I.Frame(pos, LENGTH, 1.0); C = F.to(C); P = F.to(pos)
    entry = next(n for n in J['nodes'] if n.get('name') == 'cabin')['extras']['entry']
    clear = G.measure_swing(P, tri, C, CT, entry)
    x, z0, z1 = entry['front'] - 130, HALF - 160, HALF - 30
    post = np.array([[x, 400, z0], [x, 400, z1], [x, 800, z0], [x, 800, z1]], float)
    stuck = G.measure_swing(P, tri, np.vstack([C, post]), np.vstack([CT, np.array([[0, 1, 2], [2, 1, 3]]) + len(C)]), entry)
    if any(n for row in clear.values() for n in row.values()): bad.append(f'a fitted door does not swing clear: {clear}')
    if not stuck['right']['12'] or any(stuck['left'].values()): bad.append(f'a post in the right doorway: {stuck}')
    print('  ok   the swing check passes the fitted doors and catches a post left in one doorway')


def wheel(bad):
    n, rim = 5, .78
    arm = lambda a0, a1, w: dict(path=[(rim, a0, w), (.5, a1, w)], stem=False)
    drawn = []
    for c in (.31, .95):
        drawn += [dict(path=[(rim, c - .2, .02), (.42, c, .022)], stem=False), dict(path=[(rim, c + .2, .02), (.42, c, .022)], stem=False), dict(path=[(.42, c, .03), (.22, c, .034)], stem=True)]
    one = T.paint(drawn, n, 128); r = np.linspace(0, 1, 128)[:, None]
    disc = .26 * ((r > .2) & (r < .48)); face = .12 + disc + (.62 - disc) * one
    face = np.where(r > rim, .06, np.where(r > rim - .035, .72, np.where(r < .2, .6, face)))
    noise = np.random.default_rng(7)
    def polar(shift): return np.roll(np.tile(face, (1, n)), shift, 1) + noise.normal(0, .03, (128, n * T.SECTOR))
    plain = [arm(0, 0, .05), arm(.2, .2, .05)]
    got = T.read_face([polar(0), polar(33), polar(71)], rim, n, plain)
    rep = got['report']
    if not rep['used'] or rep['rim_ends'] != 20 or rep['wheels'] != 3: bad.append(f'a twenty-ended lattice read as {rep}'); return
    if got['rotor'] is None or abs(got['rotor'] - .48) > .04: bad.append(f"the disc's edge read as {got['rotor']}, drawn at 0.48")
    blank = T.read_face([noise.normal(.3, .06, (128, 900)) for _ in range(3)], rim, n, plain)
    if blank['report']['used'] or blank['arms'] or not blank['report']['why']: bad.append(f"noise traced as a wheel: {blank['report']}")
    print(f"  ok   a lattice wheel is traced with its 20 rim ends (agreement {rep['agreement']} against {rep['parametric']}), and noise is refused: {blank['report']['why']}")
    # Built from a picture of that wheel, the pack keeps the traced face, passes the mesh audit and clears its caliper.
    size, c = 900, 450; Y, X = np.mgrid[0:size, 0:size]; rr = np.hypot(X - c, Y - c) / 300; aa = np.mod(np.arctan2(Y - c, X - c), 2 * math.pi)
    tile = np.tile(face, (1, n)); lum = tile[np.clip((rr * 127).astype(int), 0, 127), (aa / (2 * math.pi) * tile.shape[1]).astype(int) % tile.shape[1]]
    img = (np.where(rr <= 1, lum, 1)[..., None].repeat(3, 2) * 255).clip(0, 255).astype(np.uint8)
    an = W.analyze_wheel_reference(W.sample_polar(img, c, c, 300), spoke_override=n, rim_share_override=rim)
    an['traced'], an['rotor'] = got['arms'], got['rotor']; lods = [W.build_wheel_lod(an, k) for k in (0, 1, 2)]; audit = W.audit_lods(lods)
    if not audit['ok']: bad.append(f"the traced wheel's mesh: {audit['errors']}")
    # Render the same spoke pattern in two finishes. Read actual diffuse
    # vertex colours from the meshes, independently of the style report.
    finishes = []
    for scale, wall in [(.45, .1), (1., .27)]:
        sample = W.sample_polar(img, c, c, 300)*scale
        sample[np.linspace(0, 1, len(sample)) > rim] = wall
        shade = W.analyze_wheel_reference(sample, spoke_override=n, rim_share_override=rim)
        v = W.build_wheel_lod(shade, 0)['vertices'].reshape(-1, W.VERT_FLOATS)
        r = np.hypot(v[:, 0], v[:, 1])
        spokes = (r > .4) & (r < rim*.99) & (v[:, 2] > .23) & (v[:, 9] > .5)
        finishes.append([np.median(v[v[:, 13] == W.SIDEWALL, 6:9]), np.median(v[spokes, 6:9])])
    dark, bright = np.array(finishes)
    if not (np.all(np.isfinite(finishes)) and np.all(dark < bright*.75) and dark[0] < .01):
        bad.append(f'wheel finishes do not follow the crop: {finishes}')
    else:
        print('  ok   both rubber and alloy on the actual mesh follow dark and bright crops')
    fit = lambda width: {'wheels': {'front_left': {'default': {'radius_mm': 330, 'width_mm': width}}}}
    wide, thin = W.wheel_clearance(lods[0], fit(245)), W.wheel_clearance(lods[0], fit(60))
    if not wide['ok']: bad.append(f'a 245 mm wheel does not clear its caliper: {wide}')
    if thin['ok']: bad.append(f'a 60 mm wheel passed its clearance: {thin}')
    an['traced'] = []; plainly = W.wheel_clearance(W.build_wheel_lod(an, 0), fit(245))
    if not plainly['ok']: bad.append(f'the parametric face does not clear its caliper: {plainly}')
    print(f"  ok   its mesh passes the audit with {wide['spoke_gap_mm']} mm between spoke and caliper, and a wheel too thin for the caliper fails")


def sockets(bad):
    image = np.zeros((60, 60))
    image[5:55, 5:55] = 1
    image[12, 12] = 0
    image[21:39, 21:39] = 0
    d = optics.distances(image, 1)
    if d[12,12] < 0 or d[29,29] > 0 or optics.distances(np.eye(50), 1) is not None:
        bad.append('a socket lost a ring, kept a pinhole or recessed a speck')
    # One square split in the UV map. Both copies of its diagonal must move
    # exactly together, and the rest of the shell must not move.
    p = np.array([[0,0,0], [8,0,0], [0,8,0], [0,8,0], [8,0,0], [8,8,0], [80,0,0]], dtype=float)
    normal = np.tile([0.,0.,1.], (len(p),1))
    x, y = np.mgrid[-8:17:2, -8:17:2]
    samples = np.c_[x.ravel(), y.ravel(), np.zeros(x.size), np.full(x.size, 20.)]
    moved = optics.recess(p, normal, np.array([[0,1,2], [3,4,5]]), samples)
    expected = p.copy()
    expected[:6,2] = -optics.DEPTH_MM
    if not np.allclose(moved, expected):
        bad.append('the socket split a UV cut, left a floating lamp or moved adjacent paint')
    print('  ok   shallow sockets span UV cuts, reject specks and preserve holes in lamp rings')


def surfaces(bad):
    # At 5 mm/px the reference shows 40 by 20 mm diamond mesh. The
    # grille lies below the centre and leaves the same paint on both sides.
    cam = CL.Cam('front', [.2, .2, 125, 45])
    y, x = np.mgrid[0:32, 0:144]
    pattern = np.cos(x*np.pi/4)*np.cos(y*np.pi/2)
    view = np.full((120, 250, 3), [24, 86, 161], np.float32)
    for sample in [np.zeros_like(pattern), np.cos(x*np.pi/4), np.cos(y*np.pi/2),
                   np.random.default_rng(3).uniform(-1, 1, pattern.shape), pattern]:
        view[64:96, 53:197] = (26+23*sample)[..., None]
        found = list(grille.fit(view, cam))
        if sample is not pattern and found:
            bad.append('a blank, slatted or noisy panel was recognised as mesh')
    if len(found) != 1 or not np.allclose(found[0][-2:], [8,4], atol=.1):
        bad.append('expected a single diamond mesh with the photographed pitch')
        return
    y, x = np.mgrid[0:128, 0:576]
    # Project the finished surface back at four times the input resolution.
    p = np.c_[np.full(x.size, 2100), (45-64-y.ravel()/4)*5, (125-53-x.ravel()/4)*5]
    rgb = np.full((x.size, 3), 24., np.float32)
    rgb[0] = [24, 86, 161]
    grille.apply(rgb, p, cam, found, np.zeros(len(p)))
    measured = grille.pitch(rgb[:, 0].reshape(x.shape), 1.25)
    if not measured or not np.allclose(measured, [32,16], atol=.5) or not np.array_equal(rgb[0], [24,86,161]):
        bad.append(f'grille reconstruction altered body paint or lost its diamond spacing: {measured}')
    mat = skin.material(view.astype(np.uint8), np.array([0., 62/137, 1.]))
    if mat[300, 200, 0] != 0 or mat[40, 40, 0] != 255:
        bad.append('repainting affects the grille or misses the blue body')
    # Clear reverse insert neutralization inside a red+clear tail housing: strips warm pink cast on the
    # bright neutral reverse insert while preserving saturated red brake pixels, warm yellow turn signals,
    # and disconnected all-clear housings.
    red_px = np.tile(np.array([175.0, 48.0, 50.0], np.float32), (80, 1))
    warm_rev = np.tile(np.array([161.0, 145.0, 141.0], np.float32), (20, 1))
    warm_yel = np.tile(np.array([220.0, 200.0, 110.0], np.float32), (20, 1))
    sep_clr = np.tile(np.array([161.0, 145.0, 141.0], np.float32), (40, 1))
    mixed = np.vstack([red_px, warm_rev, warm_yel, sep_clr])
    # Housing 1 at z=-600 (mixed red + warm reverse + warm yellow); Housing 2 only 35 mm away at z=-565 (disconnected all-clear).
    xyz_h = np.vstack([
        np.tile(np.array([-2100.0, 700.0, -600.0], np.float64), (120, 1)),
        np.tile(np.array([-2100.0, 700.0, -565.0], np.float64), (40, 1)),
    ])
    is_tail = np.ones(len(mixed), bool)
    glass = np.ones(len(mixed), np.float32)
    out_m = skin.neutralize_reverse_lens(mixed, is_tail, glass, xyz_h)
    if not np.allclose(out_m[:80], red_px, atol=0.5):
        bad.append(f'neutralize_reverse_lens altered red brake lens: {out_m[0]}')
    if float(out_m[80, 0] - max(out_m[80, 1], out_m[80, 2])) > 2.0:
        bad.append(f'neutralize_reverse_lens left warm red cast on reverse insert: {out_m[80]}')
    if not np.allclose(out_m[100:120], warm_yel, atol=0.5):
        bad.append(f'neutralize_reverse_lens altered warm yellow turn signal: {out_m[100]}')
    if not np.allclose(out_m[120:], sep_clr, atol=0.5):
        bad.append(f'neutralize_reverse_lens leaked from red housing into disconnected all-clear housing: {out_m[120]}')
    print('  ok   the projected intake keeps both diagonals, exempts dark trim, and neutralizes clear reverse inserts per isolated housing')


def main():
    bad = []; tmp = tempfile.mkdtemp(prefix='vw-details-')
    try: archetype.selftest(); sockets(bad); wheel(bad); surfaces(bad); cabins(tmp, bad)
    finally: shutil.rmtree(tmp, ignore_errors=True)
    if bad: raise SystemExit('detailtest: ' + '\n  '.join(bad))
    print('detailtest ok')


if __name__ == '__main__':
    main()
