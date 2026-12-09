# husk10b: PAINT ONLY. Pane nodes and texel glass are left alone (another job owns the panes); --base <png> is the map the
# composite starts from (reduce.py's with-texture bake), so running this twice on the same car gives the same file.
# Smooth shading normals for paint and glass of a reduced car GLB (#976), everything else untouched.
#   python -I smoothshade.py <in.glb> <out.glb> --paint-from <zebra json of in.glb> [--nosrc <normal png baked with the source's
#     normal texture unlinked>]   (the dominant body colour comes from the zebra check's views of the same car)
# 1. Panes (nodes pane*): each pane is a quadratic height field (panes.py builds it so); refit it to the pane's own
#    vertices in their PCA frame and write the exact analytic normal at every vertex (the panes were flat-shaded facets).
# 2. Body node with a normal map: texels are mapped to the surface (UV rasterisation of the low mesh). Paint = base colour
#    within 0.15 of the dominant colour; glass = grey (chroma < .12), .12 < lum < .55, non-paint, above half height, not
#    facing up. Inside paint the texel takes the --nosrc bake (source vertex normals after fairing, without the
#    generator's own normal texture; a car with pane nodes has no texel glass); glass texels go flat and the low mesh's glass vertices take glass-only diffused
#    normals (300 rounds over the welded mesh, glass edges only) in the NORMAL accessor (GLASS_MODE=texel encodes them
#    in the 8-bit map instead, which steps).
#    Texels within 8 mm of anything that is not paint/glass keep the original bake, with an 8 mm feather after that.
#    --nosrc flat (the uncut route, #1002): paint texels are exactly neutral, so the low mesh's own vertex normals shade the paint, and the feather is 0.5 mm.
#    A baked paint delta is 8 bits, a whole code is 0.45 deg, and on a flat door (the normal turns 0.01 to 0.05 deg/mm) that moves a reflection line 10 to 40 mm.
#    --or-bake <nosrc png> --judge <zebra dir with n-packed-*.npz> --wheels <wheels.json> (the uncut route, #976): build both the flat
#    paint and the 8-bit --nosrc bake (same 0.5 mm feather), measure each with zebra.py (paint stray p95, tyres in) and crease.py
#    (against the packed car), and keep the bake only when it passes both rows and turns the creases more than flat does; otherwise
#    flat, so reflection still comes first (#1052). Whether 8 bits step a car's paint depends on its panels: the patrol's and the
#    Furia's bake passed both rows, the Rove's flat doors stepped (27.8 mm), so the gates choose per car, not a rule per car.
import sys, os, io, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage, sparse
from PIL import Image
import glbx, glbw
Image.MAX_IMAGE_PIXELS = None
CAR_MM = float(os.environ['CAR_MM']); EXCL_MM = 8.0
from zebra import weld, tangents

def pane_normals(pos):
    c = pos.mean(0); X = pos - c; _, _, vt = np.linalg.svd(X, full_matrices=False); au, av, an = vt
    u, v, w = X @ au, X @ av, X @ an; s = max(np.abs(u).max(), np.abs(v).max())
    A = np.stack([np.ones_like(u), u / s, v / s, (u / s) ** 2, u * v / s ** 2, (v / s) ** 2], 1)
    k = np.linalg.lstsq(A, w, rcond=None)[0]; rms = float(np.sqrt(((A @ k - w) ** 2).mean()))
    dwdu = (k[1] + 2 * k[3] * u / s + k[4] * v / s) / s; dwdv = (k[2] + k[4] * u / s + 2 * k[5] * v / s) / s
    n = an[None] - dwdu[:, None] * au[None] - dwdv[:, None] * av[None]; n /= np.linalg.norm(n, axis=1, keepdims=True)
    return n, rms

def raster(uv, idx, W, H):
    """texel -> (triangle, barycentrics) for texel centres inside triangles (glTF uv: row = v * H)."""
    tri = np.full((H, W), -1, np.int64); bary = np.zeros((H, W, 3), np.float32)
    P = np.stack([uv[:, 0] * W - 0.5, uv[:, 1] * H - 0.5], 1)
    for t, (a, b, c) in enumerate(idx):
        pa, pb, pc = P[a], P[b], P[c]
        x0, x1 = int(np.floor(min(pa[0], pb[0], pc[0]))), int(np.ceil(max(pa[0], pb[0], pc[0])))
        y0, y1 = int(np.floor(min(pa[1], pb[1], pc[1]))), int(np.ceil(max(pa[1], pb[1], pc[1])))
        x0, y0 = max(x0, 0), max(y0, 0); x1, y1 = min(x1, W - 1), min(y1, H - 1)
        if x1 < x0 or y1 < y0: continue
        xs, ys = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        d = (pb[1] - pc[1]) * (pa[0] - pc[0]) + (pc[0] - pb[0]) * (pa[1] - pc[1])
        if abs(d) < 1e-12: continue
        l0 = ((pb[1] - pc[1]) * (xs - pc[0]) + (pc[0] - pb[0]) * (ys - pc[1])) / d
        l1 = ((pc[1] - pa[1]) * (xs - pc[0]) + (pa[0] - pc[0]) * (ys - pc[1])) / d; l2 = 1 - l0 - l1
        m = (l0 >= -1e-4) & (l1 >= -1e-4) & (l2 >= -1e-4)
        tri[ys[m], xs[m]] = t; bary[ys[m], xs[m]] = np.stack([l0[m], l1[m], l2[m]], 1)
    return tri, bary

def main(inp, outp, nosrc=None, paint_rgb=None, base=None, feather=None):
    FEATHER_MM = feather if feather is not None else 0.5 if nosrc == 'flat' else 8.0
    t0 = time.time(); J, B = glbw.load(inp); parts = glbx.read(inp); rep = {'in': inp, 'out': outp, 'panes': {}, 'body': {}}
    replace = {}
    allp = np.concatenate([p['pos'] for p in parts]); lo, hi = allp.min(0), allp.max(0); MM = CAR_MM / (hi - lo)[0]
    # accessor lookup: node name -> primitive attributes
    for node in J['nodes']:
        if 'mesh' not in node: continue
        prim = J['meshes'][node['mesh']]['primitives'][0]; name = node.get('name', '')
        if False and name.lower().startswith('pane'):  # husk10b: panes untouched
            p = next(q for q in parts if q['name'] == name); n, rms = pane_normals(p['pos'])
            a = J['accessors'][prim['attributes']['NORMAL']]; v = J['bufferViews'][a['bufferView']]
            assert a.get('byteOffset', 0) == 0 and v.get('byteStride', 12) == 12 and v['byteLength'] == a['count'] * 12
            replace[a['bufferView']] = n.astype(np.float32).tobytes()
            rep['panes'][name] = {'fit_rms_mm': round(rms * MM, 3), 'verts': int(len(n))}
    body = next((q for q in parts if q.get('nmap') is not None), None)
    if body is not None:
        node = next(nd for nd in J['nodes'] if nd.get('name') == body['name']) if any(nd.get('name') == body['name'] for nd in J['nodes']) else J['nodes'][0]
        mat = J['materials'][J['meshes'][node['mesh']]['primitives'][0]['material']]
        img_i = J['textures'][mat['normalTexture']['index']]['source']; nm = body['nmap'] if base is None else np.asarray(Image.open(base).convert('RGB'), np.float32) / 255.0; H, W = nm.shape[:2]
        assert nm.shape[:2] == body['nmap'].shape[:2]
        tangents(body)
        tri, bary = raster(body['uv'], body['idx'], W, H); cov = tri >= 0; tt = body['idx'][tri[cov]]; bb = bary[cov]
        def interp(attr): return (attr[tt[:, 0]] * bb[:, 0:1] + attr[tt[:, 1]] * bb[:, 1:2] + attr[tt[:, 2]] * bb[:, 2:3])
        pos = interp(body['pos']); nv = interp(body['nrm']); nv /= np.linalg.norm(nv, axis=1, keepdims=True)
        col = body['col'] * body['colf'][:3]
        if col.shape[:2] != (H, W): col = np.asarray(Image.fromarray((col * 255).astype(np.uint8)).resize((W, H), Image.BILINEAR)) / 255.0
        C = col[cov]; paint_col = np.array(paint_rgb)
        paint = np.linalg.norm(C - paint_col, axis=1) < 0.15
        lum = C.mean(1); chroma = C.max(1) - C.min(1); hgt = (pos[:, 1] - lo[1]) / (hi - lo)[1]
        glass = False & (~paint) & (lum > 0.12) & (lum < 0.55) & (chroma < 0.12) & (hgt > 0.5) & (np.abs(nv[:, 1]) < 0.9)
        # mm per texel from the surface positions of neighbouring texels
        P3 = np.full((H, W, 3), np.nan); P3[cov] = pos
        st = np.linalg.norm(np.diff(P3, axis=1), axis=-1) * MM; mmtx = float(np.nanmedian(st))
        dist = {}
        for nme, reg in (('paint', paint), ('glass', glass)):
            R = np.zeros((H, W), bool); R[cov] = reg; other = cov & ~R
            d = ndimage.distance_transform_edt(~other) * mmtx
            dist[nme] = (np.clip((d - EXCL_MM) / FEATHER_MM, 0, 1) * R)
        new = nm.copy()
        # paint: nosrc bake
        if nosrc == 'flat':  # no map on paint: the low mesh's own vertex normals shade it
            ns = np.zeros((H, W, 3), np.float32) + np.array([0.5, 0.5, 1.0], np.float32)
            w = dist['paint'][..., None]; new = new * (1 - w) + ns * w
        elif nosrc:
            ns = np.asarray(Image.open(nosrc).convert('RGB'), np.float32) / 255.0
            w = dist['paint'][..., None]; new = new * (1 - w) + ns * w
        png = io.BytesIO(); Image.fromarray(np.clip(np.round(new * 255), 0, 255).astype(np.uint8)).save(png, 'PNG')
        replace[J['images'][img_i]['bufferView']] = png.getvalue()
        Image.fromarray((np.stack([dist['paint'], dist['paint'] * 0, np.zeros_like(dist['paint'])], -1) * 255).astype(np.uint8)).save(outp.replace('.glb', '-mask.png'))
        rep['body'] = {'texels_paint': int((dist['paint'] > 0).sum()), 'mm_per_texel': round(mmtx, 2),
                       'paint_rgb': [round(float(x), 3) for x in paint_col], 'nosrc': nosrc}
    glbw.save(outp, J, B, replace); rep['seconds'] = round(time.time() - t0, 1)
    json.dump(rep, open(outp.replace('.glb', '.json'), 'w'), indent=1); print(json.dumps(rep))

def pick(inp, outp, bake, paint_rgb, base, judge, wheels, wells):
    import zebra, crease
    cand, res = {'flat': 'flat', 'bake': bake}, {}
    for tag, ns in cand.items():
        main(inp, outp.replace('.glb', f'-{tag}.glb'), ns, paint_rgb, base, feather=0.5)
        z = zebra.run(outp.replace('.glb', f'-{tag}.glb'), f'smooth-{tag}', judge, wheels=wheels, wells=wells)
        mm = [vv['paint']['edge_mm_p95'] for vv in z['views'].values() if vv['paint']['measured_m2'] >= 0.05]   # the views gate_uncut.py reads
        res[tag] = {'paint_edge_mm_p95_max': max(mm) if mm and None not in mm else None}   # a measured view with no reading fails
    c = crease.measure(judge, 'packed', [f'smooth-{t}' for t in cand])
    for t in cand:
        r = res[t]; r['crease'] = c['min_share_of_ref'][f'smooth-{t}']
        r['passes'] = r['paint_edge_mm_p95_max'] is not None and r['paint_edge_mm_p95_max'] <= zebra.LIMIT_EDGE_MM_P95 and r['crease'] >= crease.FLOOR
    chosen = 'bake' if res['bake']['passes'] and res['bake']['crease'] > res['flat']['crease'] else 'flat'
    for t in cand:
        for ext in ('.glb', '.json', '-mask.png'):
            src, dst = outp.replace('.glb', f'-{t}{ext}'), outp.replace('.glb', ext)
            if not os.path.exists(src):   # the mask is written only when the body has a normal map: drop a stale one
                if t == chosen and os.path.exists(dst): os.remove(dst)
            elif t == chosen: os.replace(src, dst)
            else: os.remove(src)
    rep = json.load(open(outp.replace('.glb', '.json'))); rep['pick'] = {'chosen': chosen, 'candidates': res}
    json.dump(rep, open(outp.replace('.glb', '.json'), 'w'), indent=1); print(json.dumps(rep['pick']))

if __name__ == '__main__':
    a = sys.argv[1:]; arg = lambda k: a[a.index(k) + 1] if k in a else None
    paint_rgb = json.load(open(arg('--paint-from')))['paint_rgb']
    if arg('--or-bake'): pick(a[0], a[1], arg('--or-bake'), paint_rgb, arg('--base'), arg('--judge'), arg('--wheels'), arg('--wells'))
    else: main(a[0], a[1], arg('--nosrc'), paint_rgb, arg('--base'))
