# Material gate for an uncut car (#961, #976): does the car's material read as paint, matte plastic, chrome, glass and lamps?
#   python -I -B matgate.py <car.glb> <car.json> <out json> [--length-mm L]     (CAR_MM otherwise)
#   python -I -B matgate.py --selftest
# Reads the output: the outside's `extras.materialTexture` (R paint mask, G roughness, B metallic, A clear coat; matmap.py writes it),
# or, on a car without one, the material's own factors everywhere (roughness 0.35, metallic 0, coat 1, all paint: what the game draws today).
# Its regions come from geometry matmap.py never reads: the wheel arches in car.json (wheels_arch.py) and big panels by height and facing.
# Bounds are material values a person sees, not this car's numbers:
#   liners     texels inside each arch circle (0.9 R) and 40 mm or more inboard of its lip: at least 75% matte (roughness >= 0.55, coat <= 0.2),
#              and at most 10% repaintable. A wheel well is never paint; a coated, glossy liner reads as a hole lined with paint.
#   panels     door band (side-facing, 25 to 60% of the height, middle 60% of the length) and hood and roof (up-facing, over 60%),
#              off glass and lamps: at least 30% repaintable; and of those in the probe's own commonest colour (the base texture, 1/4 bins,
#              within 0.2 per channel; the door band takes in cladding and the roof its rails, which are not panels): at least 95% coated
#              (coat >= 0.9), roughness p5 to p95 within 0.10 and the median 0.15 to 0.45.
#   separation liner median roughness at least 0.25 over the panels', liner median coat at least 0.7 under theirs.
#   mask       glass and lamp texels (the mask map): at least 98% not repaintable and coated.
#   half metal at most 1% of texels with metallic between 0.1 and 0.9 (rendering rule 11: half a metal reads as grey plastic).
#   lips       texels on the fender skin round each arch (side-facing, upper half, 0 to 10 mm outside the arch circle, no more than 40 mm
#              inboard of the lip plane, so not the well's own wall where it reaches past the circle further in) in the fender's own
#              colour (the commonest colour 150 to 250 mm outside the circle, 1/4 bins, within 0.2): at least 85% repaintable and coated.
#              A dark or matte ring there reads as a drawn outline round every wheel (the patrol before SKIN_MM in matmap.py: 82%).
#              "Not present" under 200 such texels, when cladding, not paint, rims the arch, or when no fender skin is found.
#   speckle    panel texels whose roughness or coat differs by more than 0.2 from the median of their 8 nearest same-sheet texels: at most 2%.
#   chrome     texels with metallic >= 0.9: median roughness <= 0.3 and at most 10% repaintable; "not present" under 0.05% of texels.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np

LINER_IN, LINER_R, LINER_MATTE, LINER_PAINT = 40.0, 0.9, 0.75, 0.10
MATTE_ROUGH, MATTE_COAT = 0.55, 0.2
PANEL_COAT, PANEL_SPREAD, PANEL_ROUGH, PANEL_PAINT = 0.95, 0.10, (0.15, 0.45), 0.30
SEP_ROUGH, SEP_COAT = 0.25, 0.7
MASK_OK, HALF_METAL, SPECKLE, SPECKLE_STEP, CHROME_MIN = 0.98, 0.01, 0.02, 0.2, 0.0005
LIP_MM, LIP_PAINT, LIP_MIN, FENDER_MM = 10.0, 0.85, 200, (150.0, 250.0)


def probes(pt, nr, mask, wheels):
    """Boolean texel sets: liners (from the arches), panels (height and facing), masked (glass and lamps), lips (the fender skin round
    each arch). pt in the wells frame (mm)."""
    masked = (mask > 127).any(1); H = np.ptp(pt[:, 1]); L = np.ptp(pt[:, 0]); h = (pt[:, 1] - pt[:, 1].min()) / H
    liner = np.zeros(len(pt), bool); lips = np.zeros(len(pt), bool); fender = np.zeros(len(pt), bool)
    for w in wheels:
        cx, cy = w['arch_centre_mm']; R = w['arch_radius_mm']; lip = w['lip_plane_outboard_mm']
        side = np.sign(pt[:, 2]) == (1 if w['key'].endswith('right') else -1)
        r = np.hypot(pt[:, 0] - cx, pt[:, 1] - cy)
        liner |= side & (r < LINER_R * R) & (np.abs(pt[:, 2]) < lip - LINER_IN)
        skin = side & (pt[:, 1] > cy) & (np.abs(nr[:, 2]) > 0.6) & (np.abs(pt[:, 2]) >= lip - LINER_IN)
        lips |= skin & (r >= R) & (r < R + LIP_MM); fender |= skin & (r >= R + FENDER_MM[0]) & (r < R + FENDER_MM[1])
    liner &= ~masked; lips &= ~masked & ~liner; fender &= ~masked
    door = (np.abs(nr[:, 2]) > 0.8) & (h > 0.25) & (h < 0.6) & (np.abs(pt[:, 0] - (pt[:, 0].max() + pt[:, 0].min()) / 2) < 0.3 * L)
    top = (nr[:, 1] > 0.8) & (h > 0.6)
    return liner, (door | top) & ~masked & ~liner, masked, (lips, fender)


def main_colour(alb, sel):
    """Texels of `sel` within 0.2 per channel of its commonest colour (1/4 bins per channel)."""
    q = np.clip((alb[sel] * 4).astype(int), 0, 3); key = q[:, 0] * 16 + q[:, 1] * 4 + q[:, 2]; c = alb[sel][key == np.bincount(key).argmax()].mean(0)
    out = np.zeros(len(alb), bool); out[sel] = np.abs(alb[sel] - c).max(1) < 0.2; return out


def evaluate(pt, nr, mask, mat, wheels, alb):
    """mat: (n, 4) floats 0..1, R paint mask, G roughness, B metallic, A coat; alb: (n, 3) base colour 0..1. Returns the report with `pass`."""
    from scipy.spatial import cKDTree
    paint, rough, metal, coat = mat.T; liner, panel, masked, (lips, fender) = probes(pt, nr, mask, wheels); rows = {}
    main = main_colour(alb, panel) if panel.sum() >= 100 else panel
    matte = (rough >= MATTE_ROUGH) & (coat <= MATTE_COAT)
    def row(name, ok, **k): rows[name] = dict(ok=bool(ok), **{a: (round(float(b), 4) if isinstance(b, (float, np.floating)) else b) for a, b in k.items()})
    if liner.sum() < 100: row('liners', False, texels=int(liner.sum()), why='no liner texels inside the arches: wrong frame or car.json')
    else:
        row('liners', matte[liner].mean() >= LINER_MATTE and (paint[liner] > 0.5).mean() <= LINER_PAINT, texels=int(liner.sum()),
            matte_share=matte[liner].mean(), paint_share=(paint[liner] > 0.5).mean(), rough_median=np.median(rough[liner]), coat_median=np.median(coat[liner]),
            bound=f'matte (rough >= {MATTE_ROUGH}, coat <= {MATTE_COAT}) >= {LINER_MATTE}, paint <= {LINER_PAINT}')
    if panel.sum() < 100: row('panels', False, texels=int(panel.sum()), why='no panel texels')
    else:
        p5, p50, p95 = np.percentile(rough[main], [5, 50, 95])
        row('panels', (coat[main] >= 0.9).mean() >= PANEL_COAT and p95 - p5 <= PANEL_SPREAD and PANEL_ROUGH[0] <= p50 <= PANEL_ROUGH[1] and (paint[panel] > 0.5).mean() >= PANEL_PAINT,
            texels=int(panel.sum()), main_colour_texels=int(main.sum()), coated_share=(coat[main] >= 0.9).mean(), rough_p5_p50_p95=[round(float(x), 3) for x in (p5, p50, p95)], paint_share=(paint[panel] > 0.5).mean(),
            bound=f'coated >= {PANEL_COAT}, rough spread <= {PANEL_SPREAD}, median in {list(PANEL_ROUGH)}, paint >= {PANEL_PAINT}')
    if liner.sum() >= 100 and panel.sum() >= 100:
        dr = np.median(rough[liner]) - np.median(rough[main]); dc = np.median(coat[main]) - np.median(coat[liner])
        row('separation', dr >= SEP_ROUGH and dc >= SEP_COAT, rough_step=dr, coat_step=dc, bound=f'rough step >= {SEP_ROUGH}, coat step >= {SEP_COAT}')
    else: row('separation', False, why='needs liners and panels')
    if masked.any():
        okm = (paint[masked] <= 0.5) & (coat[masked] >= 0.9)
        row('mask', okm.mean() >= MASK_OK, texels=int(masked.sum()), ok_share=okm.mean(), bound=f'not paint and coated >= {MASK_OK}')
    else: row('mask', False, why='no mask map: glass and lamps unknown')
    if fender.sum() >= 100:
        lc = lips & (np.abs(alb - alb[main_colour(alb, fender)].mean(0)).max(1) < 0.2)
        lok = (paint[lc] > 0.5) & (coat[lc] >= 0.9)
        if lc.sum() < LIP_MIN: rows['lips'] = dict(ok=None, texels=int(lc.sum()), note="not present: the arch is rimmed in another colour than the fender's (cladding)")
        else: row('lips', lok.mean() >= LIP_PAINT, texels=int(lc.sum()), paint_share=lok.mean(), bound=f'paint and coated >= {LIP_PAINT}')
    else: rows['lips'] = dict(ok=None, texels=int(fender.sum()), note='not present: no fender skin 150 to 250 mm outside the arches')
    half = ((metal > 0.1) & (metal < 0.9)).mean(); row('half_metal', half <= HALF_METAL, share=half, bound=f'<= {HALF_METAL}')
    if panel.sum() >= 100:
        idx = np.nonzero(panel)[0]; d, j = cKDTree(pt[idx]).query(pt[idx], k=9); same = (nr[idx][j] * nr[idx][:, None, :]).sum(2) > 0.5
        def off(v):
            nb = np.where(same[:, 1:], v[idx][j[:, 1:]], np.nan); med = np.nanmedian(np.where(np.isnan(nb).all(1)[:, None], v[idx][:, None], nb), 1)
            return np.abs(v[idx] - med) > SPECKLE_STEP
        sp = (off(rough) | off(coat)).mean(); row('speckle', sp <= SPECKLE, share=sp, bound=f'<= {SPECKLE}')
    chrome = metal >= 0.9
    if chrome.mean() < CHROME_MIN: rows['chrome'] = dict(ok=None, present=False, share=round(float(chrome.mean()), 5), note='not present: nothing to judge')
    else: row('chrome', np.median(rough[chrome]) <= 0.3 and (paint[chrome] > 0.5).mean() <= 0.1, present=True, share=chrome.mean(), rough_median=np.median(rough[chrome]))
    return dict(**{'pass': all(r['ok'] is not False for r in rows.values())}, rows=rows)


def material_of(m, yy, xx, size):
    """The material at each texel: the material texture, or the material's factors everywhere (all paint, coated)."""
    if 'material' in m:
        img = m['material']; return img[(yy * img.shape[0]) // size, (xx * img.shape[1]) // size].astype(np.float64) / 255.0, 'materialTexture'
    pbr = m['mat'].get('pbrMetallicRoughness', {}); n = len(yy)
    return np.tile([1.0, pbr.get('roughnessFactor', 1.0), pbr.get('metallicFactor', 1.0), 1.0], (n, 1)), 'factors (no material texture)'


def main(argv):
    import matmap
    car, carj, outp = argv[:3]; length = float(argv[argv.index('--length-mm') + 1]) if '--length-mm' in argv else float(os.environ['CAR_MM'])
    _, _, m = matmap.read_part(car, 'outside'); size = 1024
    yy, xx, pt, nr, _ = matmap.texels(m, size, length)
    mask = m['mask'][(yy * m['mask'].shape[0]) // size, (xx * m['mask'].shape[1]) // size] if 'mask' in m else np.zeros((len(yy), 4), np.uint8)
    mat, src = material_of(m, yy, xx, size)
    with open(carj) as fh: wl = json.load(fh)['wheels']['wheels']; wheels = [dict(key=k, **v) for k, v in wl.items()]
    alb = matmap.sample(m['base'], (np.stack([xx, yy], 1) + 0.5) / size) / 255.0
    rep = evaluate(pt, nr, mask, mat, wheels, alb); rep.update(car=car, source=src)
    with open(outp, 'w') as fh: json.dump(rep, fh, indent=1)
    print(('PASS' if rep['pass'] else 'FAIL'), src)
    for k, r in rep['rows'].items(): print(f"  {k:10s} {'ok  ' if r['ok'] else ('n/a ' if r['ok'] is None else 'FAIL')} {json.dumps({a: b for a, b in r.items() if a not in ('ok', 'bound')})}")


def selftest():
    """A synthetic side: a door panel, an arch liner behind its lip, a glass patch. The flat material fails, a separated one passes, and
    a half metal, a coated liner, a matte rim round the arch (painted or not), speckled roughness or coat, paint on the glass and painted dull
    chrome each fail their row; glossy unpainted chrome trim passes."""
    rng = np.random.default_rng(3); pts, nrs, kinds = [], [], []
    def add(n, f, nrm, kind):
        pts.append(f(rng.random((n, 2)))); nrs.append(np.tile(nrm, (n, 1))); kinds.extend([kind] * n)
    add(6000, lambda r: np.c_[r[:, 0] * 2400 - 1200, 330 + r[:, 1] * 360, np.full(len(r), 900.)], [0, 0, 1.], 'panel')   # door band, 25-60% of 1200 mm
    add(3000, lambda r: np.c_[r[:, 0] * 3000 - 1500, 760 + r[:, 1] * 400, r[:, 1] * 0 + 300 * r[:, 0] - 150], [0, 1., 0], 'panel')  # roof
    add(2000, lambda r: np.c_[1400 + (r[:, 0] - 0.5) * 500, 200 + r[:, 1] * 300, np.full(len(r), 700.)], [0, 0, 1.], 'liner')
    add(1500, lambda r: np.c_[1400 + (420 + 5 + r[:, 0] * 30) * np.cos(r[:, 1] * np.pi), 300 + (420 + 5 + r[:, 0] * 30) * np.sin(r[:, 1] * np.pi),
                              np.full(len(r), 900.)], [0, 0, 1.], 'lip')   # fender skin just outside the arch circle
    add(800, lambda r: np.c_[r[:, 0] * 800 - 400, 900 + r[:, 1] * 200, np.full(len(r), 850.)], [0, 0, 1.], 'glass')
    add(500, lambda r: np.c_[r[:, 0] * 4000 - 2000, np.zeros(len(r)) + 1200 * (r[:, 1] > 2), np.full(len(r), 0.)], [0, -1., 0], 'other')  # floor to anchor the height
    kinds = np.array(kinds); pt, nr = np.concatenate(pts), np.concatenate(nrs); alb = np.full((len(pt), 3), 0.9)
    mask = np.zeros((len(pt), 4), np.uint8); mask[kinds == 'glass', 0] = 255
    wheels = [dict(key='front_right', arch_centre_mm=[1400., 300.], arch_radius_mm=420., lip_plane_outboard_mm=900.)]
    flat = np.tile([1.0, 0.35, 0.0, 1.0], (len(pt), 1))
    good = flat.copy(); good[kinds == 'liner'] = [0, 0.75, 0, 0]; good[kinds == 'glass'] = [0, 0.05, 0, 1]
    cases = {'flat': (flat, False), 'separated': (good, True)}
    half = good.copy(); half[:, 2] = np.where(kinds == 'panel', 0.5, half[:, 2]); cases['half metal'] = (half, False)
    coated = good.copy(); coated[kinds == 'liner'] = [0, 0.75, 0, 1]; cases['coated liner'] = (coated, False)
    rim = good.copy(); rim[kinds == 'lip'] = [0, 0.75, 0, 0]; cases['matte rim'] = (rim, False)
    speck = good.copy(); s = (kinds == 'panel') & (rng.random(len(pt)) < 0.06); speck[s, 1] = 0.75; cases['speckled paint'] = (speck, False)
    flick = good.copy(); flick[s, 3] = 0.0; cases['speckled coat'] = (flick, False)   # roughness even, coat flickers
    dull = good.copy(); dull[kinds == 'lip'] = [1, 0.75, 0, 0]; cases['repaintable matte rim'] = (dull, False)
    leak = good.copy(); leak[kinds == 'glass'] = [1, 0.3, 0, 1]; cases['paint on glass'] = (leak, False)
    trim = good.copy(); trim[kinds == 'other'] = [0, 0.15, 1, 1]; cases['chrome trim'] = (trim, True)
    dull_chrome = good.copy(); dull_chrome[kinds == 'other'] = [1, 0.6, 1, 1]; cases['painted dull chrome'] = (dull_chrome, False)
    must = {'matte rim': 'lips', 'repaintable matte rim': 'lips', 'speckled coat': 'speckle', 'paint on glass': 'mask', 'painted dull chrome': 'chrome'}
    bad = []
    for name, (mat, want) in cases.items():
        r = evaluate(pt, nr, mask, mat, wheels, alb); fails = [k for k, v in r['rows'].items() if v['ok'] is False]
        print(f"  {'ok  ' if r['pass'] == want else 'BAD '} {name}: {'pass' if r['pass'] else 'fail ' + ','.join(fails)}")
        if r['pass'] != want: bad.append(name)
        if name in must and must[name] not in fails: bad.append(f'{name} must fail the {must[name]} row')
    r = evaluate(pt, nr, mask, good, wheels, alb)
    if r['rows']['chrome']['ok'] is not None: bad.append('chrome must read not present')
    if bad: sys.exit(f'matgate selftest: {bad}')
    print('matgate selftest ok')


if __name__ == '__main__':
    if '--selftest' in sys.argv: selftest()
    else: main(sys.argv[1:])
