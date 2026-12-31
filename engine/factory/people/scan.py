"""Posed pictures of one thing -> a dense mesh with colour, on the workstation's own card (#2498).

    <pixal venv>/bin/python scan.py VIEWS_DIR OUT.npz [--res 1536] [--seed 42]

VIEWS_DIR comes from views.py. OUT holds `v` (vertices, Z up, facing -Y, their left at +X, in the pictures' own units), `f` (triangles) and
`c` (base colour, roughness and metal per vertex, 0..1). The vertices are as dense as the model's own voxels, so the
colour needs no texture bake (the authors' bake is licensed for research only, and is not used here).

One network is in memory at a time: the stock script holds all eleven (24 GB of main memory), this machine has 31.
"""
import argparse, gc, json, os, sys, time
import numpy as np

G = os.environ.get('VW_PIXAL') or os.path.expanduser('~/.village/engine/local-gen/pixal')
sys.path.insert(0, f'{G}/Pixal3D')
os.environ.setdefault('ATTN_BACKEND', 'flash_attn')
os.environ.setdefault('PIXAL3D_NAF_DIR', f'{G}/NAF')
os.environ.setdefault('PYTORCH_CUDA_ALLOC_CONF', 'expandable_segments:True')
os.environ.setdefault('HF_HUB_OFFLINE', '1')

import torch
import inference_mv as mv
from pixal3d import models
from pixal3d.pipelines import Pixal3DMVImageTo3DPipeline as Pipe
from pixal3d.pipelines import samplers
from pixal3d.modules.sparse import SparseTensor

DEV = torch.device('cuda')


def free():
    gc.collect()
    torch.cuda.empty_cache()


class Lazy(torch.nn.Module):
    """A network that is read from disk when it is sent to the card and forgotten when it is sent back."""

    def __init__(self, path):
        super().__init__()
        self.path, self.net, self.late = path, None, {}
        self.args = json.load(open(f'{path}.json'))['args']

    def to(self, *_a, **_k):
        if self.net is None:
            t = time.time()
            self.net = models.from_pretrained(self.path).eval().to(DEV)
            for k, v in self.late.items():
                k(self.net, v)
            gc.collect()
            print(f'[load] {os.path.basename(self.path)} {time.time() - t:.0f} s', flush=True)
        return self

    def cpu(self):
        self.net = None
        free()
        return self

    def set_resolution(self, r):
        self.late = {lambda n, v: n.set_resolution(v): r}
        if self.net is not None:
            self.net.set_resolution(r)

    def upsample(self, *a, **k):
        return self.net.upsample(*a, **k)

    def forward(self, *a, **k):
        return self.net(*a, **k)

    def __getattr__(self, n):
        try:
            return super().__getattr__(n)
        except AttributeError:
            args = self.__dict__.get('args', {})
            if n in args:
                return args[n]
            net = self.__dict__.get('_modules', {}).get('net')
            if net is not None:
                return getattr(net, n)
            raise

    def __setattr__(self, n, v):
        if n == 'low_vram' and self.__dict__.get('_modules', {}).get('net') is not None:
            self.net.low_vram = v
        super().__setattr__(n, v)


class LowMemory(Pipe):
    """The same cascade; the picture encoder is built for each stage and dropped after it."""

    def encoder(self, key):
        m = mv.build_image_cond_model(mv.IMAGE_COND_CONFIGS[key])
        if m.use_naf_upsample if hasattr(m, 'use_naf_upsample') else False:
            m._load_naf()
        return m.to(DEV)

    def get_proj_cond_ss(self, *a, **k):
        self.image_cond_model_ss = self.encoder('ss')
        try:
            return super().get_proj_cond_ss(*a, **k)
        finally:
            self.image_cond_model_ss = 'ss'
            free()

    @torch.no_grad()
    def get_proj_cond_shape(self, key, image, coords, camera_angle_x=None, distance=None, mesh_scale=1.0, grid_resolution_override=None):
        """What the pictures show at each occupied cell. The stock method asks it of every cell of the cube, 14 GB at 1536, and
        throws all but the occupied ones away."""
        m = self.encoder(key)
        try:
            res = grid_resolution_override or m.grid_resolution
            grid = m.proj_grid.__class__(grid_resolution=res, image_resolution=m.proj_grid.image_resolution)
            x, y, z = (coords[:, i].long().cpu() for i in (1, 2, 3))
            grid.grid_points = grid.grid_points[(x * res + y) * res + z]
            m.proj_grid = grid.to(DEV)
            whole, at = self._run_extractor(m, self._views_of(image), camera_angle_x, distance, mesh_scale)
            at = at[0]
            return {'cond': {'global': whole, 'proj': SparseTensor(feats=at, coords=coords)},
                    'neg_cond': {'global': torch.zeros_like(whole), 'proj': SparseTensor(feats=torch.zeros_like(at), coords=coords)}}
        finally:
            del m
            free()


def main():
    p = argparse.ArgumentParser()
    p.add_argument('views'), p.add_argument('out')
    p.add_argument('--res', type=int, default=1536), p.add_argument('--seed', type=int, default=42)
    p.add_argument('--tokens', type=int, default=49152)
    a = p.parse_args()
    args = json.load(open(f'{G}/model/pipeline_mv.json'))['args']
    pipe = LowMemory.__new__(LowMemory)
    pipe.__dict__.update(low_vram=True, _device=DEV, rembg_model=None, default_pipeline_type=args['default_pipeline_type'])
    pipe.models = {k: Lazy(f'{G}/model/{v}') for k, v in args['models'].items()}
    for s in ('sparse_structure', 'shape_slat', 'tex_slat'):
        c = args[f'{s}_sampler']
        setattr(pipe, f'{s}_sampler', getattr(samplers, c['name'])(**c['args']))
        setattr(pipe, f'{s}_sampler_params', c['params'])
    pipe.shape_slat_normalization, pipe.tex_slat_normalization = args['shape_slat_normalization'], args['tex_slat_normalization']
    pipe.pbr_attr_layout = {'base_color': slice(0, 3), 'metallic': slice(3, 4), 'roughness': slice(4, 5), 'alpha': slice(5, 6)}
    for k in ('ss', 'shape_512', 'shape_1024', 'tex_1024'):
        setattr(pipe, f'image_cond_model_{k}', k)
    views = mv.load_views(a.views)
    mv.check_main_view(views)
    t = time.time()
    # The authors' own settings for the multi-view route (inference_mv.py).
    ss = dict(steps=12, guidance_strength=7.5, guidance_rescale=.7, rescale_t=5.)
    shape = dict(steps=12, guidance_strength=7.5, guidance_rescale=.5, rescale_t=3.)
    tex = dict(steps=12, guidance_strength=1., guidance_rescale=0., rescale_t=3.)
    meshes, (_, _, res) = pipe.run_mv(views, seed=a.seed, sparse_structure_sampler_params=ss, shape_slat_sampler_params=shape,
                                      tex_slat_sampler_params=tex, return_latent=True, pipeline_type=f'{a.res}_cascade', max_num_tokens=a.tokens)
    m = meshes[0]
    v = m.vertices
    attrs = torch.cat([m.query_attrs(v[i:i + 500000]) for i in range(0, len(v), 500000)])
    v = torch.stack([v[:, 0], -v[:, 2], v[:, 1]], 1)  # the model's own frame is Y up, facing +Z
    v, f, c = v.cpu().numpy(), m.faces.cpu().numpy(), attrs.clamp(0, 1).cpu().numpy()
    np.savez(a.out, v=v.astype(np.float32), f=f.astype(np.int32), c=(c * 255 + .5).astype(np.uint8), res=res)
    print(f'{len(v)} vertices, {len(f)} triangles, at {res}, {time.time() - t:.0f} s, card peak '
          f'{torch.cuda.max_memory_allocated() / 2**30:.1f} GB -> {a.out}; box {v.min(0).round(3)} {v.max(0).round(3)}')


main()
