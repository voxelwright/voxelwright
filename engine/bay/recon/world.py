"""The frames every reconstruction step shares.

World: metres, x east (UTM 10N easting - 500000), y up (NAVD88), z south (4250000 - northing). A cell is
`floor(metres * 10)` on each axis, so a cell's centre is at `(n + 0.5) / 10`.
Keep NAVD88 through folding. At the packed game boundary subtract bake.SEA from heights, including camera centres.
Camera: x right, y down, z forward. `R` takes a world direction (x, y, z) to the camera. A panorama is
equirectangular with the camera's forward axis at its centre column."""
import json
import math
import os
from pathlib import Path

import cv2
import numpy as np
import pyproj

ROOT = Path(os.environ.get('VW_RECON', '~/.village/engine/bay/recon-1867/valencia')).expanduser()
_UTM = pyproj.Transformer.from_crs(4326, 26910, always_xy=True)
# world (east, up, south) from Mapillary's (east, north, up)
_ENU = np.array([[1., 0, 0], [0, 0, 1], [0, -1, 0]])


def rotation(r):
    """Axis-angle to matrix."""
    r = np.asarray(r, float)
    a = np.linalg.norm(r)
    if a < 1e-12:
        return np.eye(3)
    x, y, z = r / a
    c = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    return np.eye(3) + math.sin(a) * c + (1 - math.cos(a)) * (c @ c)


def lonlat(lon, lat):
    e, n = _UTM.transform(lon, lat)
    return e - 500000, 4250000 - n


def mapillary_camera(meta, up):
    """The camera Mapillary publishes, before any correction: centre and world-to-camera rotation."""
    x, z = lonlat(*(meta.get('computed_geometry') or meta['geometry'])['coordinates'])
    return np.array([x, up, z]), rotation(meta['computed_rotation']) @ _ENU.T


def rays(h, w):
    """Unit ray of every pixel of an h x w panorama, in the camera's frame."""
    u, v = np.meshgrid((np.arange(w) + .5) / w * 2 * np.pi - np.pi, (np.arange(h) + .5) / h * np.pi - np.pi / 2)
    return np.stack([np.cos(v) * np.sin(u), np.sin(v), np.cos(v) * np.cos(u)], -1)


def pano_pixel(d, h, w):
    """Pixel (column, row) of camera-frame directions `d` in an h x w panorama."""
    return ((np.arctan2(d[..., 0], d[..., 2]) / (2 * np.pi) + .5) * w - .5,
            (.5 + np.arctan2(d[..., 1], np.hypot(d[..., 0], d[..., 2])) / np.pi) * h - .5)


class View:
    """A level pinhole view cut from a panorama. `heading` is clockwise from north, both angles in radians."""

    def __init__(self, centre, R, heading, pitch, w, h, f):
        self.c, self.R, self.w, self.h, self.f = np.asarray(centre, float), R, w, h, f
        ch, sh, cp, sp = math.cos(heading), math.sin(heading), math.cos(pitch), math.sin(pitch)
        self.forward = np.array([sh * cp, sp, -ch * cp])
        self.right = np.array([ch, 0., sh])
        self.up = np.cross(self.right, self.forward)

    def cut(self, pano):
        px, py = np.meshgrid(np.arange(self.w) - self.w / 2 + .5, np.arange(self.h) - self.h / 2 + .5)
        d = (self.f * self.forward + px[..., None] * self.right - py[..., None] * self.up) @ self.R.T
        u, v = pano_pixel(d, *pano.shape[:2])
        return cv2.remap(pano, u.astype(np.float32), v.astype(np.float32), cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)

    def project(self, p):
        """Pixel x, pixel y and depth of world points."""
        v = np.asarray(p, float) - self.c
        d = v @ self.forward
        with np.errstate(divide='ignore', invalid='ignore'):
            return self.w / 2 + self.f * (v @ self.right) / d, self.h / 2 - self.f * (v @ self.up) / d, d


def lidar(path=None):
    """World points and their class codes."""
    p = np.load(path or ROOT / 'lidar/wide.npz')
    return np.c_[p['x'] - 500000, p['y'], 4250000 - p['n']], p['cls']


def images():
    return {str(m['id']): m for m in json.loads((ROOT / 'images.json').read_text())}
