"""Recover a regular intake lattice only where the front view resolves both diagonals.

Transfer pitch and aperture in the registered camera, never the photograph.
A slot, slats, a shadow under the bonnet, and a blank nose have no lattice.
"""
import numpy as np
from scipy import ndimage as ndi
from optics import ramp


def pitch(light, mm):
    """Require several periods with the same power peak on both diagonals."""
    h, w = light.shape
    if h < 10 or w < 32:
        return
    signal = (light - ndi.gaussian_filter(light, max(1.2, 8.0/mm))) * np.outer(np.hanning(h), np.hanning(w))
    if signal.std() < 1.7:
        return
    power = abs(np.fft.rfft2(signal, s=(2*h, 2*w), axes=(0, 1)))**2
    # A mirrored ridge has opposite vertical but equal horizontal frequency.
    peaks = np.minimum(power[:h, :w], power[np.arange(0, -h, -1), :w])
    i, j = np.unravel_index(peaks.argmax(), peaks.shape)
    if i < 6 or j < 10 or peaks[i, j] < .18*power.max():
        return
    score = 2*peaks[i-3:i+4, j-3:j+4].sum()/power.sum()
    dx, dy = 2*w/j, 2*h/i
    if score > .17 and 10 < dy*mm < 75 and 12 < dx*mm < 90 and .7 < dx/dy < 4:
        return dx, dy


def fit(rgb, cam):
    light = rgb.mean(axis=2)
    neutral = (light < 65) & (np.ptp(rgb, axis=2) < 26)
    regions, _ = ndi.label(ndi.binary_closing(neutral, structure=np.ones((3, 3))))
    mm, centre = cam.mm_per_px(), cam.A[2]
    for label, (rows, cols) in enumerate(ndi.find_objects(regions), 1):
        h, w = rows.stop - rows.start, cols.stop - cols.start
        if not (250 < w*mm < 1650 and w > h*2 and abs((cols.start + cols.stop)/2 - centre) < w*.1):
            continue
        area = regions[rows, cols] == label
        if area.mean() < .55:
            continue
        lattice = pitch(light[rows, cols], mm)
        if lattice:
            dx, dy = lattice
            # A one-pixel blend at the edge protects the frame. Restrict
            # the correction to neutral trim again on the actual shell.
            yield (cols.start, rows.start, ndi.gaussian_filter(area.astype(float), .6), dx, dy)


def apply(rgb, points, camera, openings, coverage):
    if not openings:
        return []
    u, v = camera.proj(points)
    neutral = ramp((40 - np.ptp(rgb, axis=1))/20)*ramp((100 - rgb.max(1))/32)
    rows = []
    for x, y, area, dx, dy in openings:
        a = ndi.map_coordinates(area, [v-y, u-x], order=1) * neutral
        use = np.flatnonzero(a > .02)
        if not len(use):
            continue
        # Opposite diagonals with a shallow light-catching upper bevel.
        # Keep a constant physical width even where the atlas rotates.
        U, V = (u[use]-camera.A[2])/dx, (v[use]-y)/dy
        bright = np.zeros(len(use))
        for t in (V+U, V-U):
            f = (t+.5) % 1 - .5
            bar = ramp((.21-abs(f))/.15)
            bright = np.maximum(bright, bar * (1 - 2.7*f))
        target = 3. + 56.*bright
        rgb[use] += a[use, None]*(target[:, None] - rgb[use])
        coverage[use] = a[use]
        rows.append(dict(pitch_mm=[round(dx/camera.A[0], 1), round(dy/camera.A[1], 1)], texels=len(use)))
    return rows
