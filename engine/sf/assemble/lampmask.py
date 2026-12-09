# Lamp mask map (#961): the key views' flat-colour lamps and glass, projected onto the game car's outside mesh as one RGBA8
# texture on its colour UVs, in the format husk-pack.mjs reads.
#   python -I lampmask.py <body.glb> <car-smooth.glb> <key views dir> <mesh views dir> <out car-masked.glb> <out lampmask.png> <out lampmask.json> [debug.png]
# CAR_MM set. The key views (front, left, rear, right .png) are the car's views edited so glass is flat magenta, head lamps green,
# tail lamps blue and markers and reflectors yellow. They are registered to the glassless body (cutlamps.register_view,
# the way glassmask.py registers the sheet views: the views the body was made from (no wheels) register to the mesh, and each key view
# registers to its mesh view image to image, cutlamps.to_frame), then each texel of the outside mesh's colour atlas takes a vote from every view that
# sees it square: weight clip((cos - 0.15) / 0.3, 0, 1), visible when a ray from the view hits the body within VIS_MM of the texel's
# point. A texel is a lamp (or glass) when more than half the weight says so, so views that disagree leave it paint. Head, tail and
# reflector texels are dilated DILATE texels so the texture filter does not bleed paint into the lamp.
# Channels (husk-pack.mjs): R glass, G head lamp, B tail lamp, A reflector, stored as is (the pack inverts A itself).
import sys, os, json, time, io
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image, ImageDraw
import cutlamps as CL
import glbw
import lampgate

SIZE, VIS_MM, DILATE, KEY_TOL, MIN_GRAZE = 1024, 6.0, 2, 60, 0.15
CLASSES = ('glass', 'head', 'tail', 'reflector')          # the channels R, G, B, A
KEYS = {'glass': (255, 0, 255), 'head': (0, 255, 0), 'tail': (0, 0, 255), 'reflector': (255, 255, 0)}


def key_mask(rgb8, target, tol=KEY_TOL):
    """Pixels within tol per channel of the key colour and saturated (the same reader as keysheet/measure.py)."""
    a = rgb8.astype(np.int16); close = np.all(np.abs(a - np.array(target, np.int16)) <= tol, axis=2)
    mx, mn = a.max(2), a.min(2)
    return close & ((mx - mn) >= 100) & ((mx - mn) >= 0.5 * np.maximum(mx, 1))


def raster_ids(uv, idx, size):
    """Per texel the triangle it lies in (index + 1; 0 where the atlas is empty). UV v is the image row, as the pack reads it."""
    im = Image.new('I', (size, size), 0); dr = ImageDraw.Draw(im)
    for t in range(len(idx)):
        q = uv[idx[t]] * size - 0.5
        dr.polygon([tuple(p) for p in q.tolist()], fill=t + 1)
    return np.asarray(im).astype(np.int64)


def texel_points(P, N, uv, idx, ids, size):
    """The 3D point and unit normal of every covered texel's centre, from its triangle's barycentrics."""
    yy, xx = np.nonzero(ids); tri = ids[yy, xx] - 1
    c = (np.stack([xx, yy], 1) + 0.5) / size
    a, b, d = uv[idx[tri, 0]], uv[idx[tri, 1]], uv[idx[tri, 2]]
    v0, v1, v2 = b - a, d - a, c - a
    den = v0[:, 0] * v1[:, 1] - v1[:, 0] * v0[:, 1]; den = np.where(np.abs(den) < 1e-12, 1e-12, den)
    w1 = (v2[:, 0] * v1[:, 1] - v1[:, 0] * v2[:, 1]) / den; w2 = (v0[:, 0] * v2[:, 1] - v2[:, 0] * v0[:, 1]) / den
    w1, w2 = np.clip(w1, 0, 1), np.clip(w2, 0, 1); s = np.maximum(w1 + w2, 1.0); w1, w2 = w1 / s, w2 / s; w0 = 1 - w1 - w2
    pt = w0[:, None] * P[idx[tri, 0]] + w1[:, None] * P[idx[tri, 1]] + w2[:, None] * P[idx[tri, 2]]
    nr = w0[:, None] * N[idx[tri, 0]] + w1[:, None] * N[idx[tri, 1]] + w2[:, None] * N[idx[tri, 2]]
    return yy, xx, tri, pt, nr / np.maximum(np.linalg.norm(nr, axis=1, keepdims=True), 1e-12)


def vote_texels(scn, cams, masks, pt, nr, second_pass=True):
    """The votes: (num per class, den, texels seen per view, unmarked votes added). Each view that sees a texel square votes its key colour's weight
    clip((cos - MIN_GRAZE) / 0.3, 0, 1); a texel is visible to a view when a ray from it hits the body within VIS_MM of the texel.
    second_pass=False is the first pass alone (selftest.py holds that it spills). cams {view: Cam}; masks {view: {class: (H, W) float}} in the mesh views' frames; pt, nr the texels' points and unit normals."""
    n = len(pt); num = {c: np.zeros(n) for c in CLASSES}; den = np.zeros(n); seen, left_out = {}, {}; best = {c: np.zeros(n) for c in CLASSES}
    for v, cam in cams.items():
        H, W = masks[v]['glass'].shape; u, w = cam.proj(pt)
        wt = np.clip((nr @ cam.t - MIN_GRAZE) / 0.3, 0, 1)
        inside = (u > 1) & (u < W - 2) & (w > 1) & (w < H - 2)
        vals = {c: np.zeros(n) for c in CLASSES}
        for c in CLASSES: vals[c][inside] = ndi.map_coordinates(masks[v][c], [w[inside], u[inside]], order=1, mode='constant')
        # rays go only to texels near a key colour (12 px); the rest are left for the second pass below, which only the texels that win a class need
        reach = np.zeros((H, W), bool)
        for c in CLASSES: reach |= masks[v][c] > 0.01
        reach = ndi.binary_dilation(reach, iterations=12)
        cand = np.where(inside & (wt > 0) & reach[np.clip(w.astype(int), 0, H - 1), np.clip(u.astype(int), 0, W - 1)])[0]
        O, D = cam.rays(u[cand], w[cand]); th = CL.cast(scn, O, D)['t_hit'] - CL.FAR
        cand = cand[np.abs(th + pt[cand] @ cam.t) < VIS_MM]
        for c in CLASSES:
            num[c][cand] += wt[cand] * vals[c][cand]; best[c][cand] = np.maximum(best[c][cand], wt[cand] * (vals[c][cand] > 0.5))
        den[cand] += wt[cand]
        seen[v] = int(len(cand)); left_out[v] = (cam, u, w, wt, inside & (wt > 0), cand)
    # Second pass (#1002, the tail-lamp spill): a view that sees a texel but marks nothing within reach of it was left out above, so a texel the
    # rear view sees square and calls paint could still win a lamp from a side view's sliver of weight (the patrol's deck and spoiler took the
    # tail lamp from the side views' wrap-around lamp ends: 1800 px a side over the rear lamps). A texel that wins a class takes the vote of a
    # view that was left out (value 0, its weight) when that view sees it more squarely than every view that marked the class: the squarest
    # view has to agree. A view that sees it more obliquely does not veto (a head lamp the front key marks and the side key leaves paint at 45 deg
    # stays a lamp), and the vote is taken again.
    cls = np.argmax(np.stack([num[c] for c in CLASSES]), 0); wbest = np.stack([best[c] for c in CLASSES])[cls, np.arange(n)]
    won = np.zeros(n, bool)
    for c in CLASSES: won |= (den > 0.05) & (num[c] > 0.5 * den)
    won &= second_pass; added = 0
    for v, (cam, u, w, wt, sees, cand) in left_out.items():
        was = np.zeros(n, bool); was[cand] = True
        todo = np.where(won & sees & ~was & (wt > wbest))[0]
        if not len(todo): continue
        O, D = cam.rays(u[todo], w[todo]); th = CL.cast(scn, O, D)['t_hit'] - CL.FAR
        todo = todo[np.abs(th + pt[todo] @ cam.t) < VIS_MM]; den[todo] += wt[todo]; added += len(todo)
    return num, den, seen, added


def paint_texels(body_path, car_path, key_dir, mesh_dir, size=SIZE):
    """Returns (rgba uint8 (size, size, 4), report dict, per-texel covered-triangle ids, outside part in mesh mm)."""
    t0 = time.time(); mm = float(os.environ['CAR_MM'])
    body = CL.Body(CL.read_glb(body_path)[0], mm)
    out = [p for p in CL.read_glb(car_path) if p['name'] == 'outside'][0]
    P = (out['pos'] - body.c0) * body.MM; N = out['nrm'] / np.maximum(np.linalg.norm(out['nrm'], axis=1, keepdims=True), 1e-12)
    ids = raster_ids(out['uv'], out['idx'], size)
    yy, xx, tri, pt, nr = texel_points(P, N, out['uv'], out['idx'], ids, size)
    cams, rep, masks, tiles = {}, {}, {}, []
    for v in CL.VIEWS:
        k8 = np.asarray(Image.open(f'{key_dir}/{v}.png').convert('RGB')); mv = CL.load_rgb(f'{mesh_dir}/{v}.png'); H, W = mv.shape[:2]
        cam, reg = CL.register_view(body, v, mv); cams[v] = cam
        kr = np.asarray(Image.fromarray(k8).resize((W, H), Image.Resampling.LANCZOS)).astype(np.float32) / 255.0
        q, fit = CL.fit_frame(mv, kr)                       # the key view's own scale and shift onto the mesh view
        masks[v] = {}
        for c in CLASSES:
            m = np.asarray(Image.fromarray(key_mask(k8, KEYS[c]).astype(np.float32), 'F').resize((W, H), Image.Resampling.BILINEAR))
            masks[v][c] = ndi.gaussian_filter(CL.warp_frame(q, m, (H, W)), 0.7)
        rep[v] = dict(mesh_reg_mm=reg, key_fit=fit, key_px={c: int((masks[v][c] > 0.5).sum()) for c in CLASSES})
    num, den, seen, extra = vote_texels(body.scn, cams, masks, pt, nr)
    for v in cams: rep[v]['texels_seen'] = seen[v]
    rep['unmarked_votes_added'] = extra
    rgba = np.zeros((size, size, 4), np.uint8); covered = np.zeros((size, size), bool); covered[yy, xx] = True
    for k, c in enumerate(CLASSES):
        m = np.zeros((size, size), bool); on = den > 0.05; m[yy[on], xx[on]] = (num[c][on] / den[on]) > 0.5
        if c != 'glass': m = ndi.binary_dilation(ndi.binary_fill_holes(ndi.binary_closing(m, iterations=2)), iterations=DILATE)   # close the gaps a rough lamp surface leaves, then the filter margin
        rgba[..., k] = m.astype(np.uint8) * 255
    rep['s'] = round(time.time() - t0, 1)
    return rgba, rep, ids, out, body


def attach_mask(src, dst, png_bytes, node='outside'):
    """src GLB plus the mask PNG as image `<node>_mask`, a texture, and `extras.maskTexture` on the node's material (what husk-pack.mjs reads)."""
    J, B = glbw.load(src); B = bytearray(B)
    while len(B) % 4: B.append(0)
    J['bufferViews'].append({'buffer': 0, 'byteOffset': len(B), 'byteLength': len(png_bytes)}); B += png_bytes
    J.setdefault('images', []).append({'bufferView': len(J['bufferViews']) - 1, 'mimeType': 'image/png', 'name': f'{node}_mask'})
    J.setdefault('textures', []).append({'source': len(J['images']) - 1, 'sampler': 0})
    ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == node)
    mat = J['materials'][J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]['material']]
    mat.setdefault('extras', {})['maskTexture'] = {'index': len(J['textures']) - 1}
    glbw.save(dst, J, bytes(B), {})


def main():
    body_p, car_p, key_dir, mesh_dir, glb_out, png_out, json_out = sys.argv[1:8]; dbg = sys.argv[8] if len(sys.argv) > 8 else None
    rgba, rep, ids, out, body = paint_texels(body_p, car_p, key_dir, mesh_dir)
    buf = io.BytesIO(); Image.fromarray(rgba, 'RGBA').save(buf, 'PNG'); png = buf.getvalue()
    open(png_out, 'wb').write(png); attach_mask(car_p, glb_out, png)
    rep['areas_cm2'] = lampgate.lamp_areas(glb_out); rep['texels'] = {c: int((rgba[..., k] > 127).sum()) for k, c in enumerate(CLASSES)}
    json.dump(rep, open(json_out, 'w'), indent=1); print(json.dumps(rep))
    if dbg:
        t = np.zeros((SIZE, SIZE, 3), np.uint8); t[ids > 0] = 60
        for k, col in enumerate([(255, 0, 255), (0, 255, 0), (60, 60, 255), (255, 255, 0)]): t[rgba[..., k] > 127] = col
        Image.fromarray(t).save(dbg)


if __name__ == '__main__': main()
