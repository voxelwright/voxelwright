# The car's brand badge (#1373): the brand's emblem as its own small mesh on the nose and the tailgate, raised and bevelled, standing on
# a plinth, with its own 256 px colour and material maps. The outside's mesh and maps are not touched; the badge is one more node, `badge`.
#   python -I -B badge.py <car.glb> <wells/car.json> <out car.glb> <out badge.json> [--badge <brand id | picture>] [--rear-badge <picture>] [--place <json>] [--car <in-game id>]
# Without --badge (or with an empty one) the car passes through unchanged and badge.json says why (a car with no brand). With one, a
# picture that cannot be made into an emblem stops the stage (exit 1): a branded car never passes as an unbranded one. So does an end
# with no mount, unless --place turned that end off: a car never ships with one badge by accident.
#
# Why a mesh and not a decal in the outside's maps (December 11, 2026; matched renders and badgeview.py on the Rove in PR #1382):
# - the decal's edge was drawn in 3.5 mm colour texels on a 4600 mm car, so it stepped, and a UV chart seam through the site cut the rim;
#   the mesh's edge is geometry and its maps are its own, so nothing it draws crosses a body seam;
# - the decal needed a flat spot, and a grille has none, so the Rove's front badge went on the hood's leading edge facing 56 deg up,
#   where it mirrors the sky as the white paint does and washes out. The mesh stands facing the end on a plinth that reaches back into
#   the body, so a honeycomb grille is a mount;
# - the decal made a material map the size of the colour map for the whole outside (22.37 MB of GPU memory with mips on desktop); the
#   mesh's three maps are 256 px (about 0.35 MB each with mips) and the outside keeps no material map it did not have.
#
# The picture (load_icon): a brand id resolves to its shipped flat icon (engine/page/brands/<id>-icon.webp). Any picture is used by its
# alpha; one without a transparent background (an uploaded JPEG, a drawn badge on a flat grey) has its backdrop keyed out: the border's
# colour, flood-filled from the border within a tolerance, so grey inside the emblem stays. A busy border stops the stage. The emblem
# is then cropped to its box and padded square (PAD of the side), at ICON_SIDE px; a square over SQUARE_PX is shrunk before it is
# padded. A picture over MAX_PICTURE_PIXELS stops the stage before it is decoded, and one whose strokes vanish at ICON_SIDE stops it.
#
# Geometry, in the badge's plane (a right, b up as a viewer facing the end sees it, mm; the icon square SIZE mm on a side): the icon's
# alpha edge (signed distance from its 0.5 level, upsampled 4x) gives rings of points at d = 0, BEVEL/2 and BEVEL inside the edge and a
# sparse fill further in; their Delaunay triangles inside the edge are the face. Its height is WALL + ROUND sin(pi/2 d/BEVEL): the edge
# rolls over like a pressed badge, so highlights run round it. The face's normals (no normal map) lean as that roll slopes, turned with
# the outline blurred by TIP_BLUR_MM, so a sharp point rolls down toward its tip and not across it. The outline
# drops as a chrome wall to the badge's back, then as a dark plinth to RAY_PAST behind the body under each outline point.
#
# Maps (ATLAS px; the icon in the top-left ICON_PX square, a chrome patch and a plinth patch in the bottom row):
# - colour: satin metallic ink for light, unsaturated strokes and solid chrome around the raised edge, neither brighter than chromium.
#   Dark or saturated strokes stay enamel. The metal has no diffuse colour: with 70% of it diffuse and a base up to 1.0 (#2095), a
#   light emblem read as chalk under the night's ambient light.
# - material: R (paint mask) 0 everywhere, so a respray never paints the badge; G roughness, B metallic, A coat 255.
#
# Placement, per end: on the centreline at the height of that end's lamps in the mask map (0.55 of its height without them), searched
# SEARCH_MM up and down. The badge faces the end, tilted at most PITCH_MAX_DEG to the surface behind it; its footprint must hit the body
# everywhere within MAX_GAP_MM behind its frontmost point and touch no glass, lamp or reflector. The flattest, squarest spot nearest the
# anchor wins. A low wedge nose has no upright face at lamp height: when the best front spot has dropped CHIN_DROP_MM below the lamps
# (onto a bumper lip) or none exists, and the nose at lamp height is laid back (nose_is_sloped), the badge goes on the sloped nose
# instead, lying on its surface, up to SLOPED_PITCH_MAX_DEG up and a smaller size. --place <json> overrides it all:
# {"front": {"y_mm", "z_mm", "size_mm", "pitch_deg"} | false, "rear": ...} (y from the body's lowest point, z across; false: no badge
# at that end). --car <in-game id> applies that car's entry from CAR_PLACE under --place (none today: placement is a geometry rule);
# `height_mm` is the height the badge's centre is to stand at, whatever the pitch.
import sys, os, io, json, time, hashlib, shutil
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import numpy as np
from PIL import Image
from scipy import ndimage as ndi
Image.MAX_IMAGE_PIXELS = None

ICONS = os.path.normpath(os.path.join(HERE, '..', '..', 'page', 'brands'))   # <brand>-icon.webp: flat colour, alpha (import-brand-assets.mjs)
ICON_SIDE, PAD = 256, 0.06
MAX_PICTURE_PIXELS = 4096 * 4096   # a small file can decode to gigabytes: a picture's size is read from its header and checked first
SQUARE_PX = 2048                   # the padded square's largest side before the resize: a long thin picture's square is its length squared
KEY_SPREAD, KEY_TOL = 0.12, 0.06   # a backdrop's border may vary by 0.12 (sRGB, any channel); pixels within tolerance of it are backdrop
ATLAS, ICON_PX = 256, 224
CHROME_PATCH, PLINTH_PATCH = (4, 232, 24, 252), (232, 232, 252, 252)   # x0, y0, x1, y1 px
WALL_MM, ROUND_MM, BEVEL_MM = 1.2, 1.4, 2.2
TIP_BLUR_MM = 1.0   # the face's normals turn with the outline blurred this far (Icon.turn)
EDGE_STEP_MM, FILL_STEP_MM = 0.75, 7.0
SEARCH_MM, STEP_MM, MAX_GAP_MM, PITCH_MAX_DEG, RAY_PAST = 220.0, 5.0, 35.0, 20.0, 1.5
SIZE_SHARE, SIZE_MM, MIN_MM = 0.064, (100.0, 140.0), 70.0
SLOPED_PITCH_MAX_DEG, SLOPED_SIZE_SHARE, SLOPED_SIZE_MM = 68.0, 0.052, (90.0, 108.0)
CHIN_DROP_MM, LAID_BACK_DEG = 140.0, 30.0
METAL = (0, 64, 255, 255); ENAMEL = (0, 31, 0, 255); PLINTH = (0, 115, 0, 255)   # material texels: roughness 0.25, 0.12, 0.45
SATIN = (0, 77, 255, 255)
CHROME_F0, PLINTH_RGB = (0.549, 0.556, 0.554), (0.025, 0.025, 0.028)              # linear; chromium head-on
CAR_PLACE = {}   # per-car overrides; empty: every car is placed by the rules below
HEIGHT_TOL_MM = 20.0


def unit(v): return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)
def lin(c): return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
def srgb(c): c = np.clip(c, 0, 1); return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)


def resolve_badge(arg):
    """A brand id (a shipped icon) or a picture path, to a path; None when there is none."""
    if not arg: return None
    if os.path.isfile(arg): return arg
    p = os.path.join(ICONS, f'{arg}-icon.webp')
    if os.path.isfile(p): return p
    sys.exit(f'badge: {arg} is neither a picture nor a brand with an icon in {ICONS}')


def key_backdrop(rgb):
    """(alpha, why) for an opaque picture on a flat backdrop: the border's colour, flood-filled from the border; (None, why) if the
    border is not one colour."""
    b = np.concatenate([rgb[:3].reshape(-1, 3), rgb[-3:].reshape(-1, 3), rgb[:, :3].reshape(-1, 3), rgb[:, -3:].reshape(-1, 3)])
    bg = np.median(b, 0); spread = float(np.percentile(np.abs(b - bg).max(1), 90))
    if spread > KEY_SPREAD: return None, f'its background is not one flat colour (border varies by {spread:.2f}): give a picture with a transparent background'
    lo = max(1.5 * spread, KEY_TOL * 0.5); hi = lo + KEY_TOL
    dist = np.abs(rgb - bg).max(2); lab, _ = ndi.label(dist < hi)
    edge = np.unique(np.r_[lab[0], lab[-1], lab[:, 0], lab[:, -1]]); back = np.isin(lab, edge[edge > 0])
    alpha = np.where(back, np.clip((dist - lo) / (hi - lo), 0, 1), 1.0)
    return alpha, f'backdrop {np.round(bg * 255).astype(int).tolist()} keyed out'


def load_icon(path):
    """(alpha [S, S] 0..1, linear colour [S, S, 3], how) of the emblem cropped to its box and padded square, or (None, why, None)."""
    im = Image.open(path); name = os.path.basename(path)
    if im.width * im.height > MAX_PICTURE_PIXELS: return None, f'{name}: it is {im.width} x {im.height} px, over the {MAX_PICTURE_PIXELS / 1e6:.1f} million a badge may have: give a smaller picture', None
    a = np.asarray(im.convert('RGBA')).astype(np.float64) / 255.0; how = 'its own alpha'
    if 'A' not in im.getbands() or (a[..., 3] < 0.5).mean() < 0.02:
        alpha, how = key_backdrop(a[..., :3])
        if alpha is None: return None, f'{name}: {how}', None
        a = np.dstack([a[..., :3], alpha])
    fg = a[..., 3] > 0.5
    if not (0.02 <= fg.mean() <= 0.97): return None, f'{name}: the emblem covers {fg.mean():.0%} of the picture (want 2% to 97%)', None
    ys, xs = np.nonzero(fg); y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    side = int(round(max(y1 - y0, x1 - x0) / (1 - 2 * PAD))); cy, cx = (y0 + y1) // 2, (x0 + x1) // 2
    oy, ox = cy - side // 2, cx - side // 2
    sy0, sx0 = max(oy, 0), max(ox, 0); sy1, sx1 = min(oy + side, a.shape[0]), min(ox + side, a.shape[1])
    win = a[sy0:sy1, sx0:sx1]   # the part of the picture inside the square; the rest of the square is clear
    s = min(1.0, SQUARE_PX / side); n = int(round(side * s))   # a larger square is shrunk before it is padded, never allocated
    h, w = (max(1, min(n, int(round(v * s)))) for v in win.shape[:2])
    y, x = (max(0, min(n - v, int(round(o * s)))) for o, v in ((sy0 - oy, h), (sx0 - ox, w)))
    def square(k):
        c = Image.fromarray((win[..., k] * win[..., 3] if k < 3 else win[..., 3]).astype(np.float32), 'F')   # premultiplied, so resizing never pulls the backdrop's colour in
        if s < 1: c = c.resize((w, h), Image.LANCZOS)
        sq = np.zeros((n, n), np.float32); sq[y:y + h, x:x + w] = np.asarray(c)
        return np.asarray(Image.fromarray(sq, 'F').resize((ICON_SIDE, ICON_SIDE), Image.LANCZOS))
    chans = [square(k) for k in range(4)]
    al = np.clip(chans[3], 0, 1); col = np.clip(np.dstack(chans[:3]) / np.maximum(al, 1e-4)[..., None], 0, 1)
    if not (al > 0.5).any(): return None, f'{name}: nothing of the emblem is left at {ICON_SIDE} px: its strokes are too thin', None
    return al, lin(col), how


def bilinear(img, x, y):
    """img [H, W] or [H, W, C] at pixel coordinates (x right, y down; pixel centres at +0.5), clamped at the border."""
    H, W = img.shape[:2]; x = x - 0.5; y = y - 0.5
    x0 = np.floor(x).astype(np.int64); y0 = np.floor(y).astype(np.int64); fx = x - x0; fy = y - y0
    if img.ndim == 3: fx, fy = fx[:, None], fy[:, None]
    g = lambda yy, xx: img[np.clip(yy, 0, H - 1), np.clip(xx, 0, W - 1)]
    return (g(y0, x0) * (1 - fx) + g(y0, x0 + 1) * fx) * (1 - fy) + (g(y0 + 1, x0) * (1 - fx) + g(y0 + 1, x0 + 1) * fx) * fy


# ---------------------------------------------------------------- the car
def read_outside(path):
    import glbw, glbx
    J, B = glbw.load(path)
    part = next(p for p in glbx.read(path, images=False) if p['name'] == 'outside')
    ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == 'outside')
    mat = J['materials'][J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]['material']]
    def view_of(info): return None if info is None else J['images'][J['textures'][info['index']]['source']]['bufferView']
    pbr = mat.get('pbrMetallicRoughness', {}); ex = mat.get('extras', {})
    views = dict(base=view_of(pbr.get('baseColorTexture')), normal=view_of(mat.get('normalTexture')), mask=view_of(ex.get('maskTexture')),
                 material=view_of(ex.get('materialTexture')))
    return J, B, part, views


def view_bytes(J, B, v):
    bv = J['bufferViews'][v]; o = bv.get('byteOffset', 0); return B[o:o + bv['byteLength']]


def frame_of(P, length_mm):
    """matmap.texels' frame: mm, centred in x and z, y up from the lowest point."""
    return ((P.min(0) + P.max(0)) / 2, length_mm / np.ptp(P[:, 0]), P[:, 1].min())


def to_mm(p, frame):
    c0, mm, y0 = frame; q = (p - c0) * mm; q[:, 1] = (p[:, 1] - y0) * mm; return q


def mask_at(mask, uvs):
    """The mask map's texel (RGBA, A as stored: 255 where reflector) under glTF UVs, nearest."""
    H, W = mask.shape[:2]; x = np.clip((uvs[:, 0] % 1 * W).astype(int), 0, W - 1); y = np.clip((uvs[:, 1] % 1 * H).astype(int), 0, H - 1)
    return mask[y, x]


def blocked(m): return (m[:, 0] > 127) | (m[:, 1] > 127) | (m[:, 2] > 127) | (m[:, 3] > 127)


class Surface:
    def __init__(self, Pmm, idx, uv, mask):
        import open3d as o3d
        self.o3d = o3d; self.P, self.idx, self.uv, self.mask = Pmm, idx, uv, mask
        self.s = o3d.t.geometry.RaycastingScene()
        self.s.add_triangles(o3d.core.Tensor(Pmm.astype(np.float32)), o3d.core.Tensor(idx.astype(np.uint32)))
        fn = np.cross(Pmm[idx[:, 1]] - Pmm[idx[:, 0]], Pmm[idx[:, 2]] - Pmm[idx[:, 0]]); self.fn = unit(fn)

    def cast(self, O, D):
        r = self.s.cast_rays(self.o3d.core.Tensor(np.c_[O, D].astype(np.float32)))
        t = r['t_hit'].numpy().astype(np.float64); f = r['primitive_ids'].numpy().astype(np.int64); b = r['primitive_uvs'].numpy().astype(np.float64)
        hit = np.isfinite(t); f = np.where(hit, f, 0)
        w = np.c_[1 - b.sum(1), b]; uvs = (self.uv[self.idx[f]] * w[:, :, None]).sum(1)
        return hit, O + D * np.where(hit, t, 0)[:, None], self.fn[f], uvs


def disc(r, rings=5, spokes=16):
    pts = [(0.0, 0.0)]
    for k in range(1, rings + 1):
        rr = r * k / rings; n = spokes * k // 2 + 4
        pts += [(rr * np.cos(2 * np.pi * j / n), rr * np.sin(2 * np.pi * j / n)) for j in range(n)]
    return np.array(pts)


def site_axes(n):
    up = np.array([0.0, 1.0, 0.0]) - n * n[1]; up = up / max(np.linalg.norm(up), 1e-9)
    return np.cross(up, n), up   # right as a viewer facing the surface sees it (looking along -n), up


def lamp_height(S, end, channel):
    """Median height of the mask's head (G) or tail (B) lamp at one end, from the mesh's triangles' UVs: None without lamps."""
    L = np.ptp(S.P[:, 0]); cen = S.P[S.idx].mean(1); cuv = S.uv[S.idx].mean(1)
    at = (cen[:, 0] * end > 0.3 * L) & (S.fn[:, 0] * end > 0.2)
    if not at.any(): return None
    lit = mask_at(S.mask, cuv[at])[:, channel] > 127
    return float(np.median(cen[at][lit, 1])) if lit.sum() >= 3 else None


# ---------------------------------------------------------------- the emblem's mesh
def ramp(d):
    """(height, d height / d d) of the face at signed distance d mm inside the edge."""
    t = np.clip(d / BEVEL_MM, 0, 1)
    return WALL_MM + ROUND_MM * np.sin(0.5 * np.pi * t), np.where(d < BEVEL_MM, ROUND_MM * 0.5 * np.pi / BEVEL_MM * np.cos(0.5 * np.pi * t), 0.0)


class Icon:
    """The icon's signed distance (mm, inside positive), its unit gradient and the way the face's normals turn, at badge size `size`,
    on badge-plane points (a, b)."""
    def __init__(self, alpha, size, up=4):
        a = ndi.zoom(alpha, up, order=1); inside = a > 0.5; self.N = a.shape[0]; self.size = size; self.px = size / self.N
        d = np.where(inside, ndi.distance_transform_edt(inside) - 0.5, -(ndi.distance_transform_edt(~inside) - 0.5))
        self.d = ndi.gaussian_filter(d, 2.0) * self.px
        # A thin stroke can be narrower than two bevels. Where its opposing
        # slopes meet, press a small lip into the outline so the face still
        # rolls out at the tip. Broad faces and straight edges stay in place.
        ridge = self.d - ndi.gaussian_filter(self.d, 1.25 / self.px)
        self.d += np.clip((ridge - 0.1) * 1.6, 0, 1) * 0.62
        gy, gx = np.gradient(self.d, self.px); self.ga, self.gb = gx, -gy
        # At an acute point the two sides are closer than their rolls are wide,
        # so the nearest-edge gradient flips across the middle and one side's rim
        # reads the other side's lean. The blurred outline averages both there,
        # turning the face down toward the point; on a straight edge it is the
        # same direction as the gradient above.
        hy, hx = np.gradient(ndi.gaussian_filter((self.d > 0).astype(np.float64), TIP_BLUR_MM / self.px)); self.ta, self.tb = hx, -hy
    def xy(self, a, b): return (a / self.size + 0.5) * self.N, (0.5 - b / self.size) * self.N
    def sdf(self, a, b): x, y = self.xy(a, b); return bilinear(self.d, x, y)
    def grad(self, a, b): return self._unit(self.ga, self.gb, a, b)
    def turn(self, a, b):
        """Inward unit direction for the face's normals; the walls stand square on the outline (grad)."""
        t = self._unit(self.ta, self.tb, a, b)
        return np.where(np.any(t != 0, axis=1)[:, None], t, self.grad(a, b))
    def _unit(self, fa, fb, a, b):
        x, y = self.xy(a, b); g = np.c_[bilinear(fa, x, y), bilinear(fb, x, y)]
        return g / np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-9)


def thin(p, step):
    """Points no closer than about `step` (one kept per grid cell, then close pairs dropped)."""
    from scipy.spatial import cKDTree
    if not len(p): return p
    key = np.floor(p / (0.7 * step)).astype(np.int64); _, first = np.unique(key[:, 0] * 1_000_003 + key[:, 1], return_index=True); p = p[np.sort(first)]
    drop = set(j for i, j in sorted(cKDTree(p).query_pairs(0.55 * step)))
    return p[[i for i in range(len(p)) if i not in drop]]


def ring(I, level, step):
    """Points on the level set d = level (mm), about `step` apart."""
    y, x = np.nonzero(np.abs(I.d - level) < 0.75 * I.px)
    p = thin(np.c_[(x + 0.5) / I.N * I.size - I.size / 2, I.size / 2 - (y + 0.5) / I.N * I.size], step)
    for _ in range(3):   # Newton steps onto the level
        p = p - (I.sdf(p[:, 0], p[:, 1]) - level)[:, None] * I.grad(p[:, 0], p[:, 1])
    return p


def build(alpha, size):
    """The badge's face in its own plane: points P (a, b), triangles, heights z, normals, and the outline's edges in face order."""
    from scipy.spatial import Delaunay
    I = Icon(alpha, size)
    rings = [ring(I, 0.0, EDGE_STEP_MM), ring(I, 0.5 * BEVEL_MM, EDGE_STEP_MM), ring(I, BEVEL_MM, 1.15 * EDGE_STEP_MM)]
    g = np.arange(-size / 2, size / 2, FILL_STEP_MM) + FILL_STEP_MM / 2; A, Bb = np.meshgrid(g, g); fill = np.c_[A.ravel(), Bb.ravel()]
    fill = fill[I.sdf(fill[:, 0], fill[:, 1]) > BEVEL_MM + 0.5 * FILL_STEP_MM]
    edge_n = len(rings[0]); P = np.vstack(rings + [fill])
    tri = Delaunay(P).simplices
    c = P[tri].mean(1); keep = I.sdf(c[:, 0], c[:, 1]) > 0.02
    for k in range(3):   # and every edge's midpoint inside, so no chord cuts across a notch
        m = (P[tri[:, k]] + P[tri[:, (k + 1) % 3]]) / 2; keep &= I.sdf(m[:, 0], m[:, 1]) > -0.15
    tri = tri[keep]
    e1, e2 = P[tri[:, 1]] - P[tri[:, 0]], P[tri[:, 2]] - P[tri[:, 0]]; cw = (e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]) < 0
    tri[cw] = tri[cw][:, [0, 2, 1]]
    d = np.maximum(I.sdf(P[:, 0], P[:, 1]), 0.0); d[:edge_n] = 0.0
    z, dz = ramp(d); gr = I.turn(P[:, 0], P[:, 1])
    nrm = unit(np.c_[-dz[:, None] * gr, np.ones(len(P))])
    E = np.r_[tri[:, [0, 1]], tri[:, [1, 2]], tri[:, [2, 0]]]
    key = np.minimum(E[:, 0], E[:, 1]) * len(P) + np.maximum(E[:, 0], E[:, 1]); u, cnt = np.unique(key, return_counts=True)
    return dict(I=I, P=P, tri=tri, z=z, nrm=nrm, outline=E[np.isin(key, u[cnt == 1])], edge_n=edge_n)


# ---------------------------------------------------------------- placement
def site_at(S, end, y, z, size, pitch=None, at=None):
    """The badge's frame at (y, z) on one end (or at the surface point `at`), facing the end (tilted to the surface, or `pitch` deg
    up), or (None, why)."""
    L = np.ptp(S.P[:, 0]); c0 = np.array([end * L / 2, y, z]) if at is None else np.asarray(at, float)
    def foot(n):
        r, u = site_axes(n); off = disc(0.5 * size * 1.04, rings=6, spokes=20)
        O = c0 + n * 300.0 + off[:, :1] * r + off[:, 1:] * u
        hit, q, _, _ = S.cast(O, np.tile(-n, (len(O), 1))); return hit, q, r, u, O
    if pitch is None:
        hit, q, *_ = foot(np.array([end, 0.0, 0.0])); pitch = 0.0
        if hit.sum() >= 8:
            cq = q[hit].mean(0); _, _, vt = np.linalg.svd(q[hit] - cq); nf = vt[2] * np.sign(vt[2][0] * end or 1.0)
            pitch = float(np.clip(np.degrees(np.arctan2(nf[1], nf[0] * end)), -PITCH_MAX_DEG, PITCH_MAX_DEG))
    t = np.radians(pitch); n = np.array([end * np.cos(t), np.sin(t), 0.0])
    hit, q, r, u, O = foot(n)
    if not hit.all(): return None, 'footprint off the body'
    depth = (O - q) @ n; front = depth.min(); gap = float(depth.max() - front)
    if gap > MAX_GAP_MM: return None, f'{gap:.0f} mm deep behind the badge'
    big = disc(0.5 * size * 1.2, rings=6, spokes=20); Ob = c0 + n * 300.0 + big[:, :1] * r + big[:, 1:] * u
    hb, _, _, uvb = S.cast(Ob, np.tile(-n, (len(Ob), 1)))
    if blocked(mask_at(S.mask, uvb[hb])).any(): return None, 'touches glass, a lamp or a reflector'
    return dict(centre_mm=c0 + n * (300.0 - front), normal=n, right=r, up=u, size_mm=size, gap_mm=gap, pitch_deg=float(pitch)), None


def plate_lip(S, end, lamps):
    """Top of a recessed plate pocket, in mm. A broad step out above a panel
    set back from both flanks distinguishes a pocket from the bumper or a crease."""
    if lamps is None: return None
    y = np.arange(lamps - 220, lamps + 161, 10)
    yy, zz = np.meshgrid(y, [-350, -140, 0, 140, 350], indexing='ij')
    origin = np.stack((np.full_like(yy, end * (np.ptp(S.P[:, 0]) / 2 + 300)), yy, zz), axis=-1).reshape(-1, 3)
    hit, q, _, _ = S.cast(origin, np.tile([-end, 0, 0], (len(origin), 1)))
    depth = np.where(hit, end * q[:, 0], np.nan).reshape(yy.shape)
    step = (depth[2:, 1:4] - depth[:-2, 1:4]).min(axis=1)
    inset = depth[:, [0, 4]].min(axis=1) - depth[:, 2]
    for i in np.flatnonzero(step >= 20)[::-1]:
        if i >= 6 and np.median(inset[i - 6:i + 1]) > 8:
            # The 20 mm stencil can span the same sharp step twice. Use the
            # first sample over its lip, including when the rise took one bin.
            if (depth[i + 1, 1:4] - depth[i, 1:4]).min() >= 20:
                return float(y[i + 1])
            return float(y[i + 2])
    return None


def nose_is_sloped(S, end, y):
    """No upright face at height y on this end: most centreline rays there meet a surface laid back over LAID_BACK_DEG."""
    L = np.ptp(S.P[:, 0]); yy, zz = np.meshgrid(y + np.array([-20.0, 0.0, 20.0, 40.0]), [-40.0, 0.0, 40.0])
    O = np.c_[np.full(yy.size, end * (L / 2 + 300.0)), yy.ravel(), zz.ravel()]
    hit, _, fn, _ = S.cast(O, np.tile([-end, 0.0, 0.0], (len(O), 1)))
    if hit.sum() < 6: return False
    fn = fn[hit] * np.where(fn[hit][:, :1] * end < 0, -1.0, 1.0)
    return float((np.degrees(np.arctan2(fn[:, 1], fn[:, 0] * end)) > LAID_BACK_DEG).mean()) >= 0.6


def sloped_site(S, end, anchor, size):
    """The badge lying on a laid-back nose near lamp height, on the centreline, or None. Rays from above walk back from the tip; at each
    point the footprint's own plane gives the pitch."""
    L = np.ptp(S.P[:, 0]); xs = end * (L / 2 - np.arange(10.0, 0.15 * L, 10.0))   # the gate reads a piece past 0.35 L as this end
    O = np.c_[xs, np.full(len(xs), S.P[:, 1].max() + 300.0), np.zeros(len(xs))]
    hit, q, fn, _ = S.cast(O, np.tile([0.0, -1.0, 0.0], (len(O), 1)))
    best = None
    for p, f in zip(q[hit], fn[hit]):
        if not anchor - 40.0 <= p[1] <= anchor + 120.0: continue
        f = f * (1.0 if f[1] >= 0 else -1.0); n = unit(np.array([end * max(f[0] * end, 0.0), f[1], 0.0]))
        r, u = site_axes(n); off = disc(0.5 * size * 1.04, rings=6, spokes=20)
        h, qq, _, _ = S.cast(p + n * 300.0 + off[:, :1] * r + off[:, 1:] * u, np.tile(-n, (len(off), 1)))
        if not h.all(): continue
        _, _, vt = np.linalg.svd(qq - qq.mean(0), full_matrices=False); nf = vt[2] * np.sign(vt[2][1] or 1.0)
        pitch = float(np.degrees(np.arctan2(nf[1], nf[0] * end)))
        if not PITCH_MAX_DEG < pitch <= SLOPED_PITCH_MAX_DEG: continue
        st, _ = site_at(S, end, float(p[1]), 0.0, size, pitch, at=p)
        if st is None: continue
        score = st['gap_mm'] + 0.2 * abs(st['centre_mm'][1] - anchor)
        if best is None or score < best[0] - 1e-9: best = (score, st)
    return best and best[1]


def placement(car, override):
    """The per-end overrides: the car's own anchors, each end replaced by --place where it names that end."""
    return {**CAR_PLACE.get(car, {}), **override}


def place(S, end, name, width, end_height, override):
    if override is False: return None, 'off (--place or --car)'
    o = override or {}; size = float(o.get('size_mm', np.clip(SIZE_SHARE * width, *SIZE_MM)))
    if 'height_mm' in o:
        # A pitched site's centre is not at the y it is cast from: try heights until the centre lands where it is wanted.
        want = float(o['height_mm']); near = []
        for y in np.arange(want - 100.0, want + 600.0, STEP_MM):
            st, _ = site_at(S, end, float(y), 0.0, size, o.get('pitch_deg'))
            if st and abs(st['centre_mm'][1] - want) <= HEIGHT_TOL_MM: near.append((abs(float(st['centre_mm'][1]) - want), float(y), st))
        if near: return dict(min(near, key=lambda n: n[:2])[2], anchor=f'car {want:.0f} mm'), None
        st, why = place(S, end, name, width, end_height, None)
        return (dict(st, anchor=f'{st["anchor"]}; no spot at {want:.0f} mm') if st else None), why
    if 'y_mm' in o:
        st, why = site_at(S, end, float(o['y_mm']), float(o.get('z_mm', 0.0)), size, o.get('pitch_deg'))
        return (dict(st, anchor='--place') if st else None), why
    anchor = lamp_height(S, end, 1 if name == 'front' else 2); how = 'lamps'
    lip = plate_lip(S, end, anchor) if name == 'rear' else None
    if anchor is None: anchor = 0.55 * end_height; how = 'end height'
    ys = anchor + np.r_[0.0, np.repeat(np.arange(STEP_MM, SEARCH_MM + 1e-6, STEP_MM), 2) * np.tile([1.0, -1.0], int(SEARCH_MM / STEP_MM))]
    why = 'no spot'; full = size; found = None
    while size >= MIN_MM - 1e-6:
        best = None
        for y in ys:
            if lip is not None and y < lip + size / 2: continue
            st, why = site_at(S, end, float(y), 0.0, size)
            if st is None: continue
            if lip is not None and st['centre_mm'][1] - size / 2 < lip + 10: continue
            score = st['gap_mm'] + 0.5 * abs(st['pitch_deg']) + 0.05 * abs(y - anchor)   # 1 mm shallower is worth 20 mm nearer the anchor
            if best is None or score < best[0] - 1e-9: best = (score, st)
        if best: found = best[1]; break
        size *= 0.9
    # A front spot far below the lamps is a bumper lip: on a laid-back nose the badge belongs on the slope.
    if name == 'front' and (found is None or found['centre_mm'][1] < anchor - CHIN_DROP_MM) and nose_is_sloped(S, end, anchor):
        size = float(o.get('size_mm', np.clip(SLOPED_SIZE_SHARE * width, *SLOPED_SIZE_MM)))
        while size >= MIN_MM - 1e-6:
            st = sloped_site(S, end, anchor, size)
            if st: return dict(st, anchor=f'sloped nose at {how} {anchor:.0f} mm'), None
            size *= 0.9
    if found: return dict(found, anchor=f'{how} {anchor:.0f} mm'), None
    return None, f'no mount within {SEARCH_MM:.0f} mm of {how} of {full:.0f} mm or less ({why})'


# ---------------------------------------------------------------- maps and the part
def maps(alpha, colour):
    """(colour RGB, material RGBA, coat RGB) atlases as uint8 and the emblem's metal share; the emblem's colour is carried past its
    edge so filtering never pulls the background in."""
    al = np.asarray(Image.fromarray(alpha.astype(np.float32), 'F').resize((ICON_PX, ICON_PX), Image.BILINEAR))
    rgb = np.dstack([np.asarray(Image.fromarray(srgb(colour[..., k]).astype(np.float32), 'F').resize((ICON_PX, ICON_PX), Image.BILINEAR)) for k in range(3)])
    inside = al > 0.5; _, (iy, ix) = ndi.distance_transform_edt(~inside, return_indices=True); rgb = np.clip(rgb[iy, ix], 0, 1)
    li = lin(rgb); lum = li @ np.array([0.2126, 0.7152, 0.0722]); sat = rgb.max(-1) - rgb.min(-1)
    metal = (lum > 0.18) & (sat < 0.55)
    col = np.zeros((ATLAS, ATLAS, 3)); mat = np.zeros((ATLAS, ATLAS, 4), np.uint8); mat[:] = PLINTH
    # Bright metal ink is lifted to stay visible against a dark garage, up to
    # chromium, without lifting the black enamel of the icon itself.
    ink = np.maximum(li * 1.5, .04)
    ink *= np.minimum(1.0, CHROME_F0[1] / ink.max(-1, keepdims=True))   # all channels together: a per-channel clip turns gold grey
    col[:ICON_PX, :ICON_PX] = np.where(metal[..., None], ink, li)
    mat[:ICON_PX, :ICON_PX] = np.where(metal[..., None], SATIN, ENAMEL)
    x0, y0, x1, y1 = CHROME_PATCH; col[y0:y1, x0:x1] = CHROME_F0; mat[y0:y1, x0:x1] = METAL
    x0, y0, x1, y1 = PLINTH_PATCH; col[y0:y1, x0:x1] = PLINTH_RGB; mat[y0:y1, x0:x1] = PLINTH
    return np.round(srgb(col) * 255).astype(np.uint8), mat, np.repeat(mat[..., 3:4], 3, 2), float(metal[inside].mean())


def patch_uv(p): x0, y0, x1, y1 = p; return np.array([(x0 + x1) / 2, (y0 + y1) / 2]) / ATLAS


def badge_part(M, site, S, frame):
    """Vertices (GLB units), normals, UVs and triangles of one badge at its site."""
    P, tri, z, nrm, outline = M['P'], M['tri'], M['z'], M['nrm'], M['outline']; size = site['size_mm']
    r, u, n, c = site['right'], site['up'], site['normal'], site['centre_mm']
    world = lambda a, b, h: c + a[:, None] * r + b[:, None] * u + h[:, None] * n
    turn = lambda v: v[:, :1] * r + v[:, 1:2] * u + v[:, 2:3] * n
    sc = ICON_PX / ATLAS
    fv = world(P[:, 0], P[:, 1], z); fn = turn(nrm); fuv = np.c_[(P[:, 0] / size + 0.5) * sc, (0.5 - P[:, 1] / size) * sc]
    ids = np.unique(outline.ravel()); at = np.full(len(P), -1); at[ids] = np.arange(len(ids)); o = at[outline]
    Pa, Pb = P[ids, 0], P[ids, 1]; wn = turn(np.c_[-M['I'].grad(Pa, Pb), np.zeros(len(ids))])
    base = world(Pa, Pb, np.zeros(len(ids)))
    hit, q, _, _ = S.cast(base + n * 0.5, np.tile(-n, (len(ids), 1)))
    back = np.clip(np.where(hit, (base - q) @ n + RAY_PAST, 2.0), 1.0, MAX_GAP_MM + RAY_PAST + 5)
    top, bot = world(Pa, Pb, z[ids]), world(Pa, Pb, -back)
    k = len(ids); cuv, puv = patch_uv(CHROME_PATCH), patch_uv(PLINTH_PATCH)
    jit = np.c_[np.linspace(0, 1, k), np.zeros(k)] * 0.002   # every wall triangle keeps a UV area
    V = np.vstack([fv, top, base, base, bot]); N = np.vstack([fn, wn, wn, wn, wn])
    UV = np.vstack([fuv, cuv + jit, cuv + jit + [0, 0.002], puv + jit, puv + jit + [0, 0.002]])
    T, Mi, Mp, Bo = len(fv), len(fv) + k, len(fv) + 2 * k, len(fv) + 3 * k; i, j = o[:, 0], o[:, 1]
    wall = np.r_[np.c_[T + i, Mi + i, Mi + j], np.c_[T + i, Mi + j, T + j], np.c_[Mp + i, Bo + i, Bo + j], np.c_[Mp + i, Bo + j, Mp + j]]
    F = np.r_[tri, wall]
    e1, e2 = V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]]; flip = (np.cross(e1, e2) * N[F].sum(1)).sum(1) < 0; F[flip] = F[flip][:, [0, 2, 1]]
    c0, mm, y0 = frame; G = V / mm + c0; G[:, 1] = V[:, 1] / mm + y0
    return G, N, UV, F


def add_part(J, B, name, pos, nrm, uv, idx, colour_png, mat_png, coat_png):
    """Appends a node with one primitive and its own material (colour, extras.materialTexture, metallicRoughness, clear coat)."""
    import matmap
    B = bytearray(B)
    def view(data, target=None):
        while len(B) % 4: B.append(0)
        v = {'buffer': 0, 'byteOffset': len(B), 'byteLength': len(data)}
        if target: v['target'] = target
        J['bufferViews'].append(v); B.extend(data); return len(J['bufferViews']) - 1
    def accessor(arr, ctype, typ, target, box=False):
        a = {'bufferView': view(arr.tobytes(), target), 'componentType': ctype, 'count': int(len(arr)), 'type': typ}
        if box: a['min'] = arr.min(0).tolist(); a['max'] = arr.max(0).tolist()
        J['accessors'].append(a); return len(J['accessors']) - 1
    p = accessor(pos.astype(np.float32), 5126, 'VEC3', 34962, True); nn = accessor(nrm.astype(np.float32), 5126, 'VEC3', 34962)
    t = accessor(uv.astype(np.float32), 5126, 'VEC2', 34962); ix = accessor(idx.astype(np.uint32).ravel(), 5125, 'SCALAR', 34963)
    J.setdefault('images', []).append({'bufferView': view(colour_png), 'mimeType': 'image/png', 'name': f'{name}_colour'})
    if not J.get('samplers'): J['samplers'] = [{}]
    J.setdefault('textures', []).append({'source': len(J['images']) - 1, 'sampler': 0})
    J['materials'].append({'name': name, 'doubleSided': False, 'pbrMetallicRoughness': {'baseColorTexture': {'index': len(J['textures']) - 1}, 'metallicFactor': 0.0, 'roughnessFactor': 0.25}})
    J['meshes'].append({'name': name, 'primitives': [{'attributes': {'POSITION': p, 'NORMAL': nn, 'TEXCOORD_0': t}, 'indices': ix, 'material': len(J['materials']) - 1}]})
    J['nodes'].append({'name': name, 'mesh': len(J['meshes']) - 1}); J['scenes'][J.get('scene', 0)]['nodes'].append(len(J['nodes']) - 1)
    return matmap.attach_json(J, bytes(B), mat_png, coat_png, node=name)


def png(a, mode):
    b = io.BytesIO(); Image.fromarray(a, mode).save(b, 'PNG'); return b.getvalue()


def main(argv):
    def opt(k):
        if k not in argv: return None
        i = argv.index(k); v = argv[i + 1]; del argv[i:i + 2]; return v
    badge_arg, place_arg, car = opt('--badge'), opt('--place'), opt('--car')
    rear_arg = opt('--rear-badge')
    if rear_arg and not badge_arg: sys.exit('badge: --rear-badge requires --badge')
    if len(argv) != 4: sys.exit('usage: badge.py <car.glb> <wells/car.json> <out car.glb> <out badge.json> [--badge <brand id | picture>] [--rear-badge <picture>] [--place <json>] [--car <in-game id>]')
    src, wells_p, dst, rep_p = argv
    t0 = time.time(); rep = dict(present=False, part=None, sites={})
    def write(): json.dump(rep, open(rep_p, 'w'), indent=1)
    path = resolve_badge(badge_arg)
    if path is None:
        rep.update(why='no brand: the car passes through unchanged', seconds=round(time.time() - t0, 2))
        if os.path.abspath(src) != os.path.abspath(dst): shutil.copyfile(src, dst)
        write(); print(json.dumps({k: rep[k] for k in ('present', 'why')})); return
    rep['badge'] = dict(path=os.path.basename(path), sha256=hashlib.sha256(open(path, 'rb').read()).hexdigest()[:16])
    alpha, colour, how = load_icon(path)
    if alpha is None: rep['why'] = colour; write(); sys.exit(f'badge: the brand\'s picture cannot be made into an emblem: {colour}')
    rep['badge']['alpha'] = how
    icons = [(alpha, colour)]
    if rear_arg:
        rear = resolve_badge(rear_arg)
        ra, rc, how = load_icon(rear)
        if ra is None: rep['why'] = rc; write(); sys.exit(f'badge: bad rear emblem: {rc}')
        icons.append((ra, rc))
        rep['rear_badge'] = dict(path=os.path.basename(rear), sha256=hashlib.sha256(open(rear, 'rb').read()).hexdigest()[:16], alpha=how)
    length = float(os.environ['CAR_MM']); wells = json.load(open(wells_p)); fs = 1.0 if wells.get('front_is', 'x>0') == 'x>0' else -1.0
    override = placement(car, json.load(open(place_arg)) if place_arg else {})
    # Give the long leaping stag room for the pressed antlers. Explicit placement wins.
    if rear_arg and override.get('rear') is not False:
        override['rear'] = {'size_mm': 195.0, **(override.get('rear') or {})}
    import glbw
    J, B, part, views = read_outside(src)
    if views['mask'] is None: sys.exit('badge: the outside needs a mask map (run lampmask first)')
    if any(n.get('name') == 'badge' for n in J['nodes']): sys.exit('badge: the car already has a badge node')
    P, idx, uv = part['pos'], part['idx'], part['uv']
    frame = frame_of(P, length); Pmm = to_mm(P, frame)
    mask = np.asarray(Image.open(io.BytesIO(view_bytes(J, B, views['mask']))).convert('RGBA'))
    S = Surface(Pmm, idx, uv, mask); width = float(np.ptp(Pmm[:, 2])); eh = wells.get('end_heights_mm', {})
    sites = {}; unmounted = []
    for name, end in (('front', fs), ('rear', -fs)):
        st, why = place(S, end, name, width, float(eh.get('x>0' if end > 0 else 'x<0', np.ptp(Pmm[:, 1]))), override.get(name))
        if st is None:
            rep['sites'][name] = dict(placed=False, why=why)
            if override.get(name) is not False: unmounted.append(name)   # asked for and not mounted, not turned off
            continue
        sites[name] = st
    if unmounted or not sites:
        rep['why'] = f'no mount for the badge at the {" or the ".join(unmounted)}: ' if unmounted else 'no end has a mount for the badge: '
        rep['why'] += '; '.join(f'{k}: {v["why"]}' for k, v in rep['sites'].items()); write()
        sys.exit(f'badge: {rep["why"]}')
    # Keep one draw and the same texel density at both ends.
    tiles = [maps(*icon) for icon in icons]
    colour8, mat8, coat8 = (np.hstack([t[k] for t in tiles]) for k in range(3))
    metal_share = sum(t[3] for t in tiles) / len(tiles)
    Vs, Ns, UVs, Fs = [], [], [], []; nv = 0; built = {}
    for name, st in sites.items():
        tile = 1 if name == 'rear' and rear_arg else 0
        key = tile, st['size_mm']
        if key not in built: built[key] = build(icons[tile][0], st['size_mm'])
        G, N, UV, F = badge_part(built[key], st, S, frame)
        UV[:, 0] = (UV[:, 0] + tile) / len(tiles)
        Vs.append(G); Ns.append(N); UVs.append(UV); Fs.append(F + nv); nv += len(G)
        rep['sites'][name] = dict(placed=True, centre_mm=[round(float(v), 1) for v in st['centre_mm']], normal=[round(float(v), 3) for v in st['normal']],
                                  size_mm=round(st['size_mm'], 1), gap_mm=round(st['gap_mm'], 1), pitch_deg=round(st['pitch_deg'], 1), anchor=st['anchor'], triangles=int(len(F)))
    J2, B2 = add_part(J, B, 'badge', np.vstack(Vs), np.vstack(Ns), np.vstack(UVs), np.vstack(Fs), png(colour8, 'RGB'), png(mat8, 'RGBA'), png(coat8, 'RGB'))
    glbw.save(dst, J2, B2, {})
    rep.update(present=True, part='badge', why='badge on ' + ' and '.join(sites), triangles=int(sum(len(f) for f in Fs)), atlas_px=ATLAS, atlas_tiles=len(tiles), metal_share=round(metal_share, 2),
               values=dict(paint=0, metal=dict(roughness=round(METAL[1] / 255, 3), metallic=1),
                           satin=dict(roughness=round(SATIN[1] / 255, 3), metallic=round(SATIN[2] / 255, 3)),
                           enamel=dict(roughness=round(ENAMEL[1] / 255, 3), metallic=0),
                           wall_mm=WALL_MM, round_mm=ROUND_MM, bevel_mm=BEVEL_MM), seconds=round(time.time() - t0, 2))
    write(); print(json.dumps({k: rep[k] for k in ('present', 'why', 'triangles', 'seconds')}))


if __name__ == '__main__':
    main(sys.argv[1:])
