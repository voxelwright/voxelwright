"""Signs square to the wall, on drawn sheets: no photograph and no real name is read here."""
import sys
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import blades  # noqa: E402
import signs  # noqa: E402
from sheets import PX  # noqa: E402

H, W = 40, 80
AT, ROWS, OUT = 40, (8, 22), (2, 10)
SLOPES = (-2., -1.2, -.7, .7, 1.2, 2.)


def texture(word):
    """What one side of the board says, as its reader sees it: PX pixels a cell."""
    got = np.full(((ROWS[1] - ROWS[0]) * PX, (OUT[1] - OUT[0]) * PX, 3), 215, np.uint8)
    cv2.putText(got, word, (3, 70), cv2.FONT_HERSHEY_SIMPLEX, .85, (30, 20, 20), 3, cv2.LINE_AA)
    cv2.rectangle(got, (1, 1), (got.shape[1] - 2, got.shape[0] - 2), (20, 20, 90), 2)
    return got


def drawn(words=('AB', 'KZ')):
    """A wall sheet of six photographs of a board square to it, `words` on the side that looks against the wall and along it."""
    rng = np.random.default_rng(2)
    rgb, ray = [], []
    v_, u = ((np.mgrid[0:H * PX, 0:W * PX] + .5) / PX).astype(np.float32)
    for slope in SLOPES:
        along, up = slope, -.1
        front = 1.
        d = (AT - u) * front / along                                        # cells out at which the ray meets the board's plane
        y = v_ - d * up / front
        side = 1 if slope > 0 else -1
        x = d if side < 0 else blades.DEEP - d
        x0 = OUT[0] if side < 0 else blades.DEEP - OUT[1]
        board = cv2.remap(texture(words[side > 0]), ((x - x0) * PX - .5).astype(np.float32), ((y - ROWS[0]) * PX - .5).astype(np.float32),
                          cv2.INTER_LINEAR)
        on = (d >= OUT[0]) & (d <= OUT[1]) & (y >= ROWS[0]) & (y <= ROWS[1])
        wall = np.clip(110 + rng.normal(0, 5, (H * PX, W * PX, 3)), 0, 255).astype(np.uint8)
        rgb.append(np.where(on[..., None], board, wall))
        ray.append(np.broadcast_to(np.float32([along, up, front]), (H, W, 3)))
    sheet = dict(rgb=np.stack(rgb), seen=np.ones((len(SLOPES), H * PX, W * PX), bool), ray=np.stack(ray), turn=np.zeros(W))
    return sheet, np.zeros((len(SLOPES), H * PX, W * PX), bool)


def alike(a, b):
    a = cv2.resize(a, b.shape[1::-1])
    return signs.alike(signs.print_of(a), signs.print_of(b), np.ones(b.shape[:2], bool))


def test_each_side_reads_the_right_way_and_from_its_own_views():
    sheet, hide = drawn()
    for side, word in ((-1, 'AB'), (1, 'KZ')):
        got = blades.face(sheet, hide, AT, side, ROWS, OUT)
        assert 'why' not in got, got
        assert all(np.sign(SLOPES[v]) == side for v in got['views'])
        assert np.abs(np.subtract(got['rows'], ROWS)).max() < 1 and np.abs(np.subtract(got['out'], OUT)).max() < 1, (got['rows'], got['out'])
        want = texture(word)
        assert alike(got['img'], want) > .6 > alike(got['img'][:, ::-1], want), 'mirrored'


def test_a_loose_rectangle_is_cut_to_the_board():
    sheet, hide = drawn()
    got = blades.face(sheet, hide, AT, -1, (4, 27), (1, 14))
    assert 'why' not in got, got
    assert np.abs(np.subtract(got['rows'], ROWS)).max() < 1 and np.abs(np.subtract(got['out'], OUT)).max() < 1, (got['rows'], got['out'])


def test_the_rim_of_a_face_is_its_board():
    import check_names
    good = texture('AB')
    size = (.8, 1.4)
    assert min(check_names.rim(good, size)) >= check_names.OWN
    big = cv2.copyMakeBorder(good, 30, 0, 0, 0, cv2.BORDER_CONSTANT, value=(90, 90, 90))
    assert check_names.rim(big, (.8, 1.75))[0] < check_names.OWN


def test_one_side_is_nothing_for_the_other():
    sheet, hide = drawn()
    hide[[v for v, s in enumerate(SLOPES) if s > 0]] = True
    assert 'why' not in blades.face(sheet, hide, AT, -1, ROWS, OUT)
    assert 'why' in blades.face(sheet, hide, AT, 1, ROWS, OUT)


def test_a_side_nobody_saw_says_what_the_other_does_and_is_marked():
    sheet, hide = drawn()
    seen = blades.face(sheet, hide, AT, -1, ROWS, OUT)
    got = blades.other_side({-1: seen})
    assert set(got) == {1} and got[1]['guessed'] and got[1]['img'] is seen['img'] and 'guessed' not in seen
    assert blades.other_side({-1: seen, 1: seen}) == {}


def test_the_board_holds_on_to_the_wall():
    spec = dict(origin=[0., 0.], along=[1., 0.], masses=[dict(front=[[0, 0], [8, 0]], y=[0, 4.0])])
    xyz, which = blades.cells_of([[AT, 8, 22, 4, 10, .1, .1, .1]], spec, 0)
    assert len(xyz) and set(which) == {0}
    assert set(xyz[:, 1]) == set(range(40 - 22, 40 - 8))
    left = set(map(tuple, xyz.tolist()))
    some = [next(iter(left))]
    left.remove(some[0])
    while some:
        p = some.pop()
        for q in ((p[0] + i, p[1] + j, p[2] + k) for i, j, k in ((1, 0, 0), (-1, 0, 0), (0, 1, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1))):
            if q in left:
                left.remove(q)
                some.append(q)
    assert not left, 'a loose cell'
    assert (xyz[:, 2] <= 0).any() and xyz[:, 2].max() >= 9           # from behind the wall line to the board's outer edge
    near, _ = blades.cells_of([[AT, 8, 22, .7, 10, .1, .1, .1]], spec, 0)
    assert all((near[near[:, 1] == y, 2] < 0).any() for y in set(near[:, 1])), 'every row of a board at the wall reaches into it'


def test_only_the_print_of_a_window_and_only_whole():
    img = np.full((160, 420, 3), 25, np.uint8)
    cv2.putText(img, 'ABCD', (90, 105), cv2.FONT_HERSHEY_SIMPLEX, 2.2, (235, 230, 220), 8, cv2.LINE_AA)
    alpha, (t, l, b, r) = signs.only_print(img, (30, 60, 130, 340))
    assert 40 < t < 60 and 70 < l < 100 and 100 < b < 120 and 0 < alpha.mean() < 1
    assert isinstance(signs.only_print(np.roll(img, -100, 1), (30, 0, 130, 240)), str)           # a letter runs out of the picture
    assert signs.only_print(255 - img, (30, 60, 130, 340)) is None                               # a light board is no pane


if __name__ == '__main__':
    cv2.setNumThreads(1)
    tests = [f for n, f in list(globals().items()) if n.startswith('test_')]
    for f in tests:
        f()
        print('ok', f.__name__)
    print(len(tests), 'passed')
