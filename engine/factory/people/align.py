"""Where a scan of the same head with its hair stands on the wrapped bald one (#2498).

    python align.py HAIR.npz HEAD.npz WRAP.npz OUT.npy

Two scans never agree on scale or place. Their faces are the same face, so the skin of the one is laid on the other: turn, scale and
move by the nearest points, over and over, leaving out the fifth that fits worst. OUT is 4x4, hair scan to body.
"""
import sys
import numpy as np
from scipy.spatial import cKDTree

WORST = .0025  # metres; a median further off than this is not the same face


def rigid(a, b):
    """The turn, scale and move that bring points a nearest to points b."""
    ma, mb = a.mean(0), b.mean(0)
    U, S, V = np.linalg.svd((b - mb).T @ (a - ma))
    D = np.diag([1, 1, np.sign(np.linalg.det(U @ V))])
    R = U @ D @ V
    s = (S * np.diag(D)).sum() / ((a - ma) ** 2).sum()
    return R, s, mb - s * R @ ma


def align(hair, head, to, rounds=60):
    v, c = hair['v'][::20].astype(float), hair['c'][::20, :3].astype(float) / 255
    b = v @ to[:3, :3].T + to[:3, 3]
    # Bare skin of the face: nothing dark, nothing round the back.
    p = v[(b[:, 1] < -.02) & (b[:, 2] > 1.52) & (b[:, 2] < 1.645) & (np.abs(b[:, 0]) < .075) & (c.max(1) > .3)]
    if len(p) < 500:
        raise SystemExit(f'only {len(p)} points of bare face in the scan with hair')
    H = head['v'][::6].astype(float)
    tree = cKDTree(H)
    R, s, t = np.eye(3), 1.0, np.zeros(3)
    for _ in range(rounds):
        d, i = tree.query(p @ R.T * s + t, workers=-1)
        g = d < np.quantile(d, .8)
        R, s, t = rigid(p[g], H[i[g]])
    off = np.median(tree.query(p @ R.T * s + t)[0]) * np.cbrt(np.linalg.det(to[:3, :3]))
    A = np.eye(4)
    A[:3, :3], A[:3, 3] = s * R, t
    return to @ A, off


def main(hair, head, wrap, out):
    M, off = align(np.load(hair), np.load(head), np.load(wrap)['to'])
    print(f'the two faces lie {off * 1000:.2f} mm apart (median)')
    if off > WORST:
        raise SystemExit('these are not scans of the same face')
    np.save(out, M)


if __name__ == '__main__':
    main(*sys.argv[1:])
