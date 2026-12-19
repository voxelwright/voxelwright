# Paint gate (#2004): is the source picture's paint marked as paint wherever it shows outside glass and lamps? Where it is not, a respray
# leaves the source picture's colour on the car (on the Hoshi, strips of blue beside every lamp).
#   python -I paintgate.py <car.glb> <out paintgate.json>      (CAR_MM set)
#   python -I paintgate.py --selftest
# Reads only the finished car.glb: the outside's colour map, mask map and material map, as husk-pack.mjs takes them. The paint's hue is
# read from the colour map itself. A texel counts when it has that hue strongly, lies on a face a person can see (its normal reaches open
# air and does not point at the road), is inside no part of the mask, and the material's paint channel is under half.
# The bound is what a person sees: at the chase camera one screen pixel is about 5.5 mm (0.3 cm2), so MAX_CM2 is about 330 pixels of
# leftover colour over the whole car. A car whose paint has no hue (white, black, silver) is not judged: its leftover reads as paint.
import io, json, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
import glbw
import lampmask as LM

MAX_CM2 = 100.0
STRONG_CHROMA, HUE_TOL = 45, .2          # of 255; a channel of the normalised hue


def pigment(rgb):
    """The paint's normalised hue from texels (n, 3) 0..255, or None when under a quarter of them are saturated."""
    lo, hi = rgb.min(1), rgb.max(1); s = (hi - lo > 55) & (hi > 90)
    if s.sum() < .25 * len(rgb): return None
    return np.median((rgb[s] - lo[s, None]) / (hi - lo)[s, None], 0)


def judge(rgb, part, paint, seen, area_cm2):
    """rgb (n, 3) 0..255; part, paint (n,) 0..1; seen (n,) bool; area_cm2 (n,). Returns the report."""
    mode = pigment(rgb[seen])
    if mode is None: return dict(PASS=True, judged=False, why='the paint has no hue to tell apart from trim: not judged')
    lo, hi = rgb.min(1), rgb.max(1); ch = hi - lo
    hue = (ch > STRONG_CHROMA) & (np.abs((rgb - lo[:, None]) / np.maximum(ch, 1)[:, None] - mode).max(1) < HUE_TOL)
    left = hue & seen & (part <= .5) & (paint <= .5)
    cm2 = float(area_cm2[left].sum())
    return dict(PASS=cm2 <= MAX_CM2, judged=True, unpainted_cm2=round(cm2, 1), limit_cm2=MAX_CM2, unpainted_texels=int(left.sum()),
                paint_hue_texels=int((hue & seen & (part <= .5)).sum()), pigment=mode.round(3).tolist(),
                why='the source paint is marked as paint' if cm2 <= MAX_CM2 else f'{cm2:.0f} cm2 of the source paint colour outside glass and lamps is not marked paint (at most {MAX_CM2:.0f})')


def read(car):
    J, B = glbw.load(car)
    node = next(n for n in J['nodes'] if n.get('name') == 'outside'); prim = J['meshes'][node['mesh']]['primitives'][0]
    mat = J['materials'][prim['material']]
    def acc(i, dtype, n):
        a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]
        return np.frombuffer(B, dtype, count=a['count'] * n, offset=v.get('byteOffset', 0) + a.get('byteOffset', 0)).reshape(a['count'], n)
    def image(info):
        if not info: return None
        v = J['bufferViews'][J['images'][J['textures'][info['index']]['source']]['bufferView']]; o = v.get('byteOffset', 0)
        return Image.open(io.BytesIO(B[o:o + v['byteLength']]))
    idx = J['accessors'][prim['indices']]
    extras = mat.get('extras') or {}
    return (acc(prim['attributes']['POSITION'], np.float32, 3).astype(np.float64), acc(prim['attributes']['NORMAL'], np.float32, 3).astype(np.float64),
            acc(prim['attributes']['TEXCOORD_0'], np.float32, 2).astype(np.float64), acc(prim['indices'], {5123: np.uint16, 5125: np.uint32}[idx['componentType']], 1).reshape(-1, 3).astype(np.int64),
            image(mat['pbrMetallicRoughness'].get('baseColorTexture')), image(extras.get('maskTexture')), image(extras.get('materialTexture')))


def exposed(P, N, idx, Q, n):
    """Whether each texel's normal reaches open air: an underside, a liner or the inside of a lip does not."""
    import cutlamps as CL
    hit = CL.cast(CL.scene_of(P, idx), Q + 3.0 * n, n)
    return ~np.isfinite(hit['t_hit']) & (n[:, 1] > -.5)


def main(car, out):
    P, N, uv, idx, art, mask, material = read(car)
    if mask is None or material is None: res = dict(PASS=False, judged=False, why='car.glb carries no mask map or no material map')
    else:
        size = mask.width; mm = float(os.environ['CAR_MM']) / np.ptp(P[:, 0]); P = (P - (P.min(0) + P.max(0)) / 2) * mm
        N = N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)
        ids = LM.raster_ids(uv, idx, size); yy, xx, tri, Q, n = LM.texel_points(P, N, uv, idx, ids, size)
        a, b, c = (P[idx[:, k]] for k in range(3)); ua, ub, uc = (uv[idx[:, k]] * size for k in range(3))
        flat = np.abs((ub - ua)[:, 0] * (uc - ua)[:, 1] - (ub - ua)[:, 1] * (uc - ua)[:, 0]) / 2
        # a triangle's area shared among the texels that fell to it
        texels = np.bincount(tri, minlength=len(idx))
        area = (np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2 / 100.0 / np.maximum(texels, flat * .5).clip(1))[tri]
        def at(im, mode):
            conv = im.convert(mode)
            if conv.size == (size, size): arr = np.asarray(conv, np.float64)
            elif mode == 'RGBA': arr = np.stack([np.asarray(ch.resize((size, size), Image.Resampling.BOX), np.float64) for ch in conv.split()], axis=-1)
            else: arr = np.asarray(conv.resize((size, size), Image.Resampling.BOX), np.float64)
            return arr[yy, xx]
        res = judge(at(art, 'RGB'), at(mask, 'RGBA').max(1) / 255, at(material, 'RGBA')[:, 0] / 255, exposed(P, N, idx, Q, n), area)
    json.dump(res, open(out, 'w'), indent=1); print(json.dumps(res))


def selftest():
    """A blue car of 1 cm2 texels: paint, a tail lamp and black trim. Unmarked blue beside the lamp fails; marked, or under the bound, passes."""
    n = 2000; rgb = np.tile([40., 90, 200], (n, 1)); rgb[1800:] = [20, 20, 22]; part = np.zeros(n); part[1500:1800] = 1
    paint = np.zeros(n); paint[:1500] = 1; seen = np.ones(n, bool); area = np.ones(n)
    assert judge(rgb, part, paint, seen, area)['PASS']
    strip = paint.copy(); strip[1200:1500] = 0
    bad = judge(rgb, part, strip, seen, area); assert not bad['PASS'] and bad['unpainted_cm2'] == 300, bad
    hidden = seen.copy(); hidden[1200:1500] = False; assert judge(rgb, part, strip, hidden, area)['PASS']
    small = paint.copy(); small[1450:1500] = 0; assert judge(rgb, part, small, seen, area)['PASS']
    grey = np.tile([180., 182, 185], (n, 1)); assert judge(grey, part, strip, seen, area)['judged'] is False
    print('paintgate selftest ok')


if __name__ == '__main__':
    selftest() if sys.argv[1:] == ['--selftest'] else main(*sys.argv[1:])
