#!/usr/bin/env python3
"""Local Pixal3D multi-view geometry inference without nvdiffrast or texture models (#1970).

Runs one car per process inside the clean Pixal3D venv (zero nvdiffrast, asserted before any model import).
Stages 1-3b match Pixal3DMVImageTo3DPipeline.run() with optional sparse occupied-cell projection (required at
resolution=1536 on 24 GB GPUs), followed by decode_shape_slat(). Emits a-raw.glb, shape-latent.npz, and run.json.

Usage:
  <venv-clean/bin/python> -u -B engine/factory/programs/pixal_geom.py <plan.json>
"""

import hashlib
import importlib.util
import json
import os
import struct
import subprocess
import sys
import time
import types
from pathlib import Path

T0 = time.monotonic()
try:
    BORN = time.time() - float(os.popen(f'ps -o etimes= -p {os.getpid()}').read() or 0)
except Exception:
    BORN = time.time()

assert importlib.util.find_spec('nvdiffrast') is None, (
    'nvdiffrast is installed in this Python venv: zero-nvdiffrast local mesh policy refuses to run'
)
assert importlib.util.find_spec('nvdiffrec_render') is None, (
    'nvdiffrec_render is installed in this Python venv: zero-nvdiffrast local mesh policy refuses to run'
)

PIX = os.environ['PIXAL3D_DIR']
sys.path.insert(0, PIX)
os.environ.setdefault('ATTN_BACKEND', 'flash_attn')
os.environ['FLEX_GEMM_AUTOTUNE_CACHE_PATH'] = os.path.join(PIX, 'autotune_cache.json')
os.environ['FLEX_GEMM_AUTOSAVE_AUTOTUNE_CACHE'] = '0'

# o_voxel/__init__.py imports postprocess, which imports nvdiffrast. Register the package without running
# its __init__, so only o_voxel.convert (the dual-grid extractor the shape decoder needs) loads.
_ov_spec = importlib.util.find_spec('o_voxel')
assert _ov_spec is not None and _ov_spec.submodule_search_locations, 'o_voxel package not found in Pixal3D venv'
_ov_pkg = types.ModuleType('o_voxel')
_ov_pkg.__path__ = list(_ov_spec.submodule_search_locations)
sys.modules['o_voxel'] = _ov_pkg

import numpy as np  # noqa: E402
import torch  # noqa: E402
from pixal3d.modules.sparse import SparseTensor  # noqa: E402
from pixal3d.pipelines import Pixal3DMVImageTo3DPipeline  # noqa: E402

IMPORT_S = time.monotonic() - T0
SPARSE_PROJECTION = False


def forbidden_modules():
    return sorted(
        m for m in sys.modules
        if 'nvdiff' in m.lower() or m == 'o_voxel.postprocess' or 'trellis2_texturing' in m
    )


class GeometryPipeline(Pixal3DMVImageTo3DPipeline):
    model_names_to_load = [
        'sparse_structure_flow_model',
        'sparse_structure_decoder',
        'shape_slat_flow_model_512',
        'shape_slat_flow_model_1024',
        'shape_slat_decoder',
    ]

    @torch.no_grad()
    def get_proj_cond_shape(
        self,
        image_cond_model,
        image,
        coords,
        camera_angle_x=None,
        distance=None,
        mesh_scale=1.0,
        grid_resolution_override=None,
    ):
        """Sample image features only at occupied sparse coordinates instead of materializing all R^3 cells."""
        if not SPARSE_PROJECTION:
            return super().get_proj_cond_shape(
                image_cond_model,
                image,
                coords,
                camera_angle_x,
                distance,
                mesh_scale,
                grid_resolution_override,
            )
        views = self._views_of(image)
        m = image_cond_model
        if self.low_vram:
            m.to(self.device)
        old = m.proj_grid
        R = grid_resolution_override or m.grid_resolution
        g = old.__class__(grid_resolution=R, image_resolution=old.image_resolution).to(self.device)
        c = coords.long()
        assert int(c[:, 0].max()) == 0
        g.grid_points = g.grid_points[(c[:, 1] * R + c[:, 2]) * R + c[:, 3]]
        m.proj_grid = g
        try:
            z_global, z = self._run_extractor(m, views, camera_angle_x, distance, mesh_scale)
        finally:
            m.proj_grid = old
        z = z[0]
        if self.low_vram:
            m.cpu()
        return {
            'cond': {'global': z_global, 'proj': SparseTensor(feats=z, coords=coords)},
            'neg_cond': {
                'global': torch.zeros_like(z_global),
                'proj': SparseTensor(feats=torch.zeros_like(z), coords=coords),
            },
        }


ENC = 'facebook/dinov3-vitl16-pretrain-lvd1689m'
COND = {
    'ss': dict(model_name=ENC, image_size=512, grid_resolution=16, multiview_fusion='average'),
    'shape_512': dict(
        model_name=ENC,
        image_size=512,
        grid_resolution=32,
        use_naf_upsample=True,
        naf_target_size=512,
        multiview_fusion='average',
    ),
    'shape_1024': dict(
        model_name=ENC,
        image_size=1024,
        grid_resolution=64,
        use_naf_upsample=True,
        naf_target_size=512,
        multiview_fusion='average',
    ),
}

# Load authors' view loader without executing inference_mv.py's o_voxel postprocess import (stubbed above).
_imv_spec = importlib.util.spec_from_file_location('inference_mv', os.path.join(PIX, 'inference_mv.py'))
imv = importlib.util.module_from_spec(_imv_spec)
_imv_spec.loader.exec_module(imv)


def mem_host():
    d = {}
    try:
        r = dict(
            l.split(':', 1)
            for l in open('/proc/self/status')
            if l.startswith(('VmRSS', 'VmHWM', 'VmSwap'))
        )
        d.update({k: int(v.split()[0]) // 1024 for k, v in r.items()})
    except Exception:
        pass
    try:
        g = open('/proc/self/cgroup').read().strip().split('::')[-1]
        sl = '/sys/fs/cgroup' + g.split('/app-t3code-agents.slice')[0] + '/app-t3code-agents.slice'
        for f in ('memory.current', 'memory.swap.current'):
            try:
                d['slice.' + f] = int(open(f'{sl}/{f}').read()) >> 20
            except Exception:
                pass
    except Exception:
        pass
    try:
        d['psi'] = open('/proc/pressure/memory').read().splitlines()[0]
    except Exception:
        pass
    return d


def card_vram():
    u, f = subprocess.check_output(
        ['nvidia-smi', '--query-gpu=memory.used,memory.free', '--format=csv,noheader,nounits'],
        text=True,
    ).splitlines()[0].split(',')
    return {'used': int(u), 'free': int(f)}


class Clock:
    def __init__(self):
        self.t = {}

    def __call__(self, name):
        clock = self

        class _Timer:
            def __enter__(self):
                torch.cuda.synchronize()
                self.a = time.monotonic()

            def __exit__(self, *exc):
                torch.cuda.synchronize()
                clock.t[name] = round(clock.t.get(name, 0.0) + time.monotonic() - self.a, 3)

        return _Timer()


@torch.no_grad()
def generate(pipeline, views, seed, resolution, max_tokens, ck):
    cam = dict(
        camera_angle_x=views['camera_angle_x'],
        distance=views['camera_distance'],
        mesh_scale=views['mesh_scale'],
    )
    ssp = dict(steps=12, guidance_strength=7.5, guidance_rescale=0.7, rescale_t=5.0)
    shp = dict(steps=12, guidance_strength=7.5, guidance_rescale=0.5, rescale_t=3.0)
    torch.manual_seed(seed)
    torch.manual_seed(seed)
    with ck('cond_ss'):
        c = pipeline.get_proj_cond_ss([views], **cam)
    with ck('sample_ss'):
        coords = pipeline.sample_sparse_structure(c, 32, 1, ssp)
    del c
    torch.cuda.empty_cache()

    with ck('cond_512'):
        c = pipeline.get_proj_cond_shape(pipeline.image_cond_model_shape_512, [views], coords, **cam)
    with ck('sample_512'):
        lr = pipeline.sample_shape_slat(c, pipeline.models['shape_slat_flow_model_512'], coords, shp)
    del c
    torch.cuda.empty_cache()

    dec = pipeline.models['shape_slat_decoder']
    with ck('upsample'):
        if pipeline.low_vram:
            dec.to(pipeline.device)
            dec.low_vram = True
        hr = dec.upsample(lr, upsample_times=4)
        if pipeline.low_vram:
            dec.cpu()
            dec.low_vram = False

    res = int(resolution)
    ladder = []
    while True:
        g = res // 16
        q = torch.cat([hr[:, :1], ((hr[:, 1:] + 0.5) / 512 * (g - 1)).round().int()], dim=1).unique(dim=0)
        ladder.append([res, int(q.shape[0])])
        if q.shape[0] < max_tokens or res <= 1024:
            break
        res -= 128
    del lr, hr
    torch.cuda.empty_cache()

    with ck('cond_hr'):
        c = pipeline.get_proj_cond_shape(
            pipeline.image_cond_model_shape_1024,
            [views],
            q,
            **cam,
            grid_resolution_override=res // 16,
        )
    fm = pipeline.models['shape_slat_flow_model_1024']
    noise = SparseTensor(feats=torch.randn(q.shape[0], fm.in_channels).to(pipeline.device), coords=q)
    with ck('sample_hr'):
        if pipeline.low_vram:
            fm.to(pipeline.device)
        s = pipeline.shape_slat_sampler.sample(
            fm,
            noise,
            **c,
            **{**pipeline.shape_slat_sampler_params, **shp},
            verbose=False,
        ).samples
        if pipeline.low_vram:
            fm.cpu()
    n = pipeline.shape_slat_normalization
    slat = s * torch.tensor(n['std'])[None].to(s.device) + torch.tensor(n['mean'])[None].to(s.device)
    del c, noise, s
    torch.cuda.empty_cache()

    with ck('decode_shape'):
        meshes, subs = pipeline.decode_shape_slat(slat, res)
    del subs
    return meshes[0], slat, {
        'requested_resolution': int(resolution),
        'actual_resolution': int(res),
        'tokens': int(q.shape[0]),
        'max_tokens': int(max_tokens),
        'ladder': ladder,
        'ss_tokens': int(coords.shape[0]),
    }


def to_pixal_frame(v):
    """Native Z-up -> Y-up, nose -Z (matching inference_mv output convention; canonical_import --nose=-z follows)."""
    x, y, z = v[:, 0], v[:, 2], -v[:, 1]
    return np.stack([-x, -z, -y], axis=1).astype('<f4')


def write_bare_glb(path: Path, v, f):
    v = np.ascontiguousarray(v, '<f4')
    f = np.ascontiguousarray(f, '<u4')
    b = v.tobytes() + f.tobytes()
    j = {
        'asset': {'version': '2.0', 'generator': 'voxelwright pixal_geom.py (#1970)'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'mesh': 0}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}],
        'accessors': [
            {
                'bufferView': 0,
                'componentType': 5126,
                'count': len(v),
                'type': 'VEC3',
                'min': v.min(0).tolist(),
                'max': v.max(0).tolist(),
            },
            {'bufferView': 1, 'componentType': 5125, 'count': f.size, 'type': 'SCALAR'},
        ],
        'bufferViews': [
            {'buffer': 0, 'byteOffset': 0, 'byteLength': v.nbytes, 'target': 34962},
            {'buffer': 0, 'byteOffset': v.nbytes, 'byteLength': f.nbytes, 'target': 34963},
        ],
        'buffers': [{'byteLength': len(b)}],
    }
    js = json.dumps(j).encode('utf-8')
    js += b' ' * (-len(js) % 4)
    tmp = path.with_suffix(path.suffix + f'.{os.getpid()}.part')
    try:
        with tmp.open('wb') as out:
            out.write(struct.pack('<4s3I4s', b'glTF', 2, 28 + len(js) + len(b), len(js), b'JSON'))
            out.write(js)
            out.write(struct.pack('<I4s', len(b), b'BIN\0'))
            out.write(b)
        tmp.replace(path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def sha256_file(path: Path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def main():
    global SPARSE_PROJECTION
    plan = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    SPARSE_PROJECTION = bool(plan.get('sparse_projection', True))
    low_vram = bool(plan.get('low_vram', True))
    out_dir = Path(plan['out'])
    out_dir.mkdir(parents=True, exist_ok=True)

    print(
        json.dumps({
            'event': 'start',
            'import_s': round(IMPORT_S, 2),
            'card': card_vram(),
            'host': mem_host(),
            'forbidden': forbidden_modules(),
            'low_vram': low_vram,
            'sparse_projection': SPARSE_PROJECTION,
        }),
        flush=True,
    )

    t_ckpt = time.monotonic()
    pipeline = GeometryPipeline.from_pretrained(plan['model'], 'pipeline_mv.json')
    ckpt_s = time.monotonic() - t_ckpt
    assert not [k for k in pipeline.models if 'tex' in k], f'unexpected texture models: {list(pipeline.models)}'
    assert getattr(pipeline, 'rembg_model', None) is None, (
        'pipeline_mv.json configures a rembg_model (non-commercial background remover); '
        'use the patched pipeline_mv.json with rembg_model: null and pre-matted RGBA views'
    )

    t_enc = time.monotonic()
    for k, c in COND.items():
        setattr(pipeline, f'image_cond_model_{k}', imv.build_image_cond_model(c))
    for k in ('shape_512', 'shape_1024'):
        getattr(pipeline, f'image_cond_model_{k}')._load_naf()
    enc_s = time.monotonic() - t_enc
    pipeline.low_vram = low_vram
    pipeline._device = torch.device('cuda')
    if not low_vram:
        for m in pipeline.models.values():
            m.to(pipeline._device)
        for k in COND:
            getattr(pipeline, f'image_cond_model_{k}').cuda()
        torch.cuda.synchronize()

    print(
        json.dumps({
            'event': 'loaded',
            'checkpoints_s': round(ckpt_s, 2),
            'encoders_s': round(enc_s, 2),
            'models': sorted(pipeline.models),
            'host': mem_host(),
            'since_process_start_s': round(time.time() - BORN, 1),
        }),
        flush=True,
    )

    ck = Clock()
    torch.cuda.reset_peak_memory_stats()
    c0 = card_vram()
    t_gen = time.monotonic()
    with ck('load_views'):
        views = imv.load_views(plan['views_dir'])
        imv.check_main_view(views)

    mesh, slat, info = generate(
        pipeline,
        views,
        int(plan.get('seed', 42)),
        int(plan.get('resolution', 1536)),
        int(plan.get('max_tokens', 49152)),
        ck,
    )
    gen_s = time.monotonic() - t_gen
    peak_mib = torch.cuda.max_memory_allocated() >> 20
    reserved_mib = torch.cuda.max_memory_reserved() >> 20
    v, f = mesh.vertices, mesh.faces

    raw_path = out_dir / 'a-raw.glb'
    latent_path = out_dir / 'shape-latent.npz'
    with ck('export_raw'):
        write_bare_glb(raw_path, to_pixal_frame(v.cpu().numpy()), f.cpu().numpy())
    tmp_latent = out_dir / f'shape-latent.{os.getpid()}.part.npz'
    try:
        np.savez(
            tmp_latent,
            feats=slat.feats.float().cpu().numpy(),
            coords=slat.coords.cpu().numpy(),
            resolution=info['actual_resolution'],
        )
        tmp_latent.replace(latent_path)
    except Exception:
        tmp_latent.unlink(missing_ok=True)
        raise

    forb = forbidden_modules()
    assert not forb, f'forbidden modules loaded: {forb}'
    nv_spec = str(importlib.util.find_spec('nvdiffrast'))
    assert nv_spec == 'None', f'nvdiffrast spec must be None, got {nv_spec}'

    rec = {
        'event': 'run',
        'seed': int(plan.get('seed', 42)),
        **info,
        'low_vram': low_vram,
        'sparse_projection': SPARSE_PROJECTION,
        'fov_deg': round(float(torch.rad2deg(views['camera_angle_x'][0, 0])), 3),
        'camera_distance': float(views['camera_distance'][0, 0]),
        'load_checkpoints_s': round(ckpt_s, 2),
        'load_encoders_s': round(enc_s, 2),
        'stages_s': ck.t,
        'generate_s': round(gen_s, 2),
        'process_start_to_raw_glb_s': round(time.time() - BORN, 2),
        'torch_peak_MiB': peak_mib,
        'torch_reserved_peak_MiB': reserved_mib,
        'card_before': c0,
        'card_after': card_vram(),
        'host': mem_host(),
        'raw': [int(len(v)), int(len(f))],
        'forbidden_modules': forb,
        'nvdiffrast_spec': nv_spec,
        'files': {
            'a-raw.glb': sha256_file(raw_path),
            'shape-latent.npz': sha256_file(latent_path),
        },
    }
    tmp_run = out_dir / f'run.{os.getpid()}.part.json'
    tmp_run.write_text(json.dumps(rec, indent=2) + '\n', encoding='utf-8')
    tmp_run.replace(out_dir / 'run.json')
    print(json.dumps(rec), flush=True)


if __name__ == '__main__':
    main()
