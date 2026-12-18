"""Signs measured and hung, on drawn walls: no photograph and no real name is read here."""
import json
import os
from pathlib import Path
import sys
import tempfile

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import check_names  # noqa: E402
import placements  # noqa: E402
import signs  # noqa: E402
from sheets import KINDS, PX  # noqa: E402

WALL, GLASS = KINDS.index('wall'), KINDS.index('glass')
H, W = 40, 80
AREA = (10, 20, 19, 60)         # top, left, bottom, right, in cells


class Wall:
    """One straight face of 8 m that looks along +x, its wall line at x = 100."""
    p, t, n = np.array([[100., 50.]]), np.array([[0., 1.]]), np.array([[1., 0.]])
    start, length, y1 = np.array([0., W / 10]), np.array([W / 10]), 30.


def drawn(word='ABCDE', out=.2, views=6, seed=1):
    """A sheet of `views` photographs of a board with `word` on it, `out` metres out of the wall: each view sees it shifted by its own angle."""
    rng = np.random.default_rng(seed)
    flat = np.full((H * PX, W * PX, 3), 120, np.uint8)
    flat = np.clip(flat + rng.normal(0, 6, flat.shape), 0, 255).astype(np.uint8)
    t, l, b, r = (q * PX for q in AREA)
    rgb, ray = [], []
    for v in range(views):
        along, up = (v - (views - 1) / 2) * .2, -.15
        front = np.sqrt(1 - along ** 2 - up ** 2)
        dx, dy = -out / signs.CELL * along / front * PX, out / signs.CELL * up / front * PX
        board = np.full(flat.shape, 200, np.uint8)
        said = word if isinstance(word, str) else word[v]
        cv2.putText(board, said, (l + 14, b - 16), cv2.FONT_HERSHEY_SIMPLEX, 1.7, (20, 20, 60), 5, cv2.LINE_AA)
        on = np.zeros(flat.shape[:2], np.uint8)
        on[t:b, l:r] = 1
        M = np.float32([[1, 0, dx], [0, 1, dy]])
        on, board = (cv2.warpAffine(q, M, (W * PX, H * PX)) for q in (on, board))
        rgb.append(np.where(on[..., None] > 0, board, flat))
        ray.append(np.broadcast_to(np.float32([along, up, front]), (H, W, 3)))
    sheet = dict(rgb=np.stack(rgb), seen=np.ones((views, H * PX, W * PX), bool), ray=np.stack(ray), turn=np.zeros(W))
    kind = np.full((H, W), WALL, np.uint8)
    kind[AREA[0]:AREA[2], AREA[1]:AREA[3]] = signs.SIGN
    kind[AREA[0], AREA[1]:AREA[1] + 9] = WALL                 # an area is ragged where the board is not
    answer = dict(kind=kind, out=np.zeros((H, W), np.int8), colour=np.full((H, W, 3), .2, np.float32))
    answer['out'][kind == signs.SIGN] = round(out * 10)
    return sheet | {'kinds': kind}, np.zeros((views, H * PX, W * PX), bool), answer


def relief(out):
    got = np.full((H, W), np.nan)
    got[AREA[0]:AREA[2], AREA[1]:AREA[3]] = out
    return got


def test_areas_and_joined():
    kind = np.full((20, 60), WALL)
    kind[2:6, 3:20] = kind[2:6, 22:40] = kind[12:14, 5:8] = signs.SIGN
    rows = signs.areas(kind, np.zeros(60))
    assert [r[:4] for r in rows] == [(2, 3, 6, 20), (2, 22, 6, 40)]         # six cells are a sticker
    assert signs.joined(rows) == [(2, 3, 6, 40, 4 * 17 + 4 * 18, 0)]        # a post stood in front
    turn = np.r_[np.zeros(21), np.ones(39)]
    assert len(signs.joined(signs.areas(kind, turn))) == 2                  # round a corner it is another board


def test_a_board_is_found_whole_and_on_its_plane():
    sheet, hide, answer = drawn()
    area = signs.areas(answer['kind'], sheet['turn'])[0]
    got = signs.one(sheet, hide, answer, relief(.2), Wall, area)
    assert 'why' not in got, got
    assert got['by'] == 'lidar' and abs(got['out'] - .2) < .01
    assert np.abs(np.array(got['rect']) - AREA).max() < .5, got['rect']
    assert got['same'] > .9 and got['sharpest'] in got['views']


def test_the_views_say_the_depth_where_the_survey_is_silent():
    sheet, hide, answer = drawn(out=.2)
    answer['out'][:] = 0
    area = signs.areas(answer['kind'], sheet['turn'])[0]
    got = signs.one(sheet, hide, answer, np.full((H, W), np.nan), Wall, area)
    assert 'why' not in got and got['by'] == 'views' and abs(got['out'] - .2) < .04, got


def test_views_that_do_not_agree_are_refused():
    sheet, hide, answer = drawn(word=['ABCDE', 'XWVUT', 'KLMNO', 'RSQPZ', 'HIJYX', 'GGEWM'])
    got = signs.one(sheet, hide, answer, relief(.2), Wall, signs.areas(answer['kind'], sheet['turn'])[0])
    assert 'why' in got


def test_one_view_is_never_enough():
    sheet, hide, answer = drawn(views=1)
    got = signs.one(sheet, hide, answer, relief(.2), Wall, signs.areas(answer['kind'], sheet['turn'])[0])
    assert got['why'].startswith('only one view')


def test_plain_boards_are_refused():
    assert signs.printed(np.full((120, 400, 3), 90, np.uint8)) < signs.PRINTED
    seam = np.full((120, 400, 3), 90, np.uint8)
    seam[:, 100:] = 110
    assert signs.printed(seam) < signs.PRINTED


def test_what_a_pole_hides_comes_from_the_other_views():
    sheet, hide, answer = drawn()
    clean = signs.one(sheet, hide, answer, relief(.2), Wall, signs.areas(answer['kind'], sheet['turn'])[0])['img']
    for v in range(6):
        at = 26 * PX + v * 30
        sheet['rgb'][v][:, at:at + 8] = (10, 90, 10)
    got = signs.one(sheet, hide, answer, relief(.2), Wall, signs.areas(answer['kind'], sheet['turn'])[0])
    assert 'why' not in got, got
    a, b = signs.print_of(cv2.resize(got['img'], clean.shape[1::-1])), signs.print_of(clean)
    assert signs.alike(a, b, np.ones(a.shape, bool)) > .85


def test_letters_on_glass():
    img = np.full((120, 500, 3), 12, np.uint8)
    cv2.putText(img, 'ABCDE', (40, 95), cv2.FONT_HERSHEY_SIMPLEX, 3, (230, 230, 225), 9, cv2.LINE_AA)
    solid = signs.letters(img)
    assert solid is not None and solid[60, 5] == 0 and solid.max() > .9
    blue = img.copy()
    blue[..., :2] //= 20
    assert signs.letters(blue) is not None                    # a blue is as much a letter as a white
    part = img.copy()
    part[30:90, 8:38] = (20, 20, 110)                          # a dim patch of colour the cut would lose
    assert signs.letters(part) is None
    assert signs.letters(255 - img) is None                     # dark letters need a board


def test_the_face_stands_on_its_board():
    face = signs.face_at(Wall, (28.1, 29., 2., 6.), 0, .2 + .05 + signs.PROUD)
    c = placements.corners(face)
    assert np.allclose(c[:, 0], 100.262) and np.allclose(sorted(set(c[:, 2].round(3))), [52, 56]) and np.isclose(c[:, 1].max(), 29)

    def solid(upto):
        return lambda p: (p[..., 0] < upto) & (p[..., 1] > 28) & (p[..., 1] < 29.1) & (p[..., 2] > 51.9) & (p[..., 2] < 56.1)
    back, hidden, at = check_names.depths(face, solid(100.25))
    assert len(at) == len(back)
    assert back.max() <= check_names.NEAR and not hidden.any()
    back, *_ = check_names.depths(face, solid(100.1))            # the board stands further back
    assert back[:4].min() > check_names.NEAR
    _, hidden, _ = check_names.depths(face, solid(100.45))         # cells in front of the face
    assert hidden.all()


def test_a_face_ends_where_its_board_ends():
    """The pavement takes the foot, a neighbour stands before the first column, and more than that is no sign."""
    bad = np.zeros((20, 40), bool)
    assert signs.clean(bad) == (0, 0, 20, 40)
    bad[17:] = True
    bad[:, 0] = True
    bad[8, 20] = True                                           # an awning's corner inside may stay
    assert signs.clean(bad) == (0, 1, 17, 40)
    assert signs.clean(np.ones((20, 40), bool)) is None
    face = signs.face_at(Wall, (28., 29., 2., 6.), 0, .262)
    cut = signs.cut_to(face, (.25, 0., 1., .5))
    c, was = placements.corners(cut), placements.corners(face)
    assert np.allclose(cut['size'], [3., .5]) and np.isclose(c[:, 1].max(), 29) and np.isclose(c[:, 1].min(), 28.5)
    assert np.isclose(np.linalg.norm(c[1] - was[1]), 0) and np.isclose(np.linalg.norm(c[0] - was[0]), 1.)


def test_every_area_is_spoken_for():
    rows = [(2, 3, 6, 20, 68, 0), (12, 5, 16, 9, 16, 0)]
    assert check_names.uncovered(rows, [], []) == rows
    hung = [{'cells': [2, 2, 6, 21], 'area': [2, 3, 6, 20]}]
    assert check_names.uncovered(rows, hung, []) == rows[1:]
    assert check_names.uncovered(rows, hung, [{'cells': [12, 5, 16, 9], 'why': ' '}]) == rows[1:]       # no reason is no answer
    assert check_names.uncovered(rows, hung, [{'cells': [12, 5, 16, 9], 'why': 'a smear'}]) == []


def test_reserved_photographs_stop_the_list():
    """A view that street.read let through would still be found in the list itself."""
    sheet, hide, answer = drawn()
    with tempfile.TemporaryDirectory() as d:
        root, out, kept = Path(d) / 'root', Path(d) / 'out', Path(d) / 'sheets'
        for folder in (root / 'fronts', root / 'unrolled/W00', out, kept):
            folder.mkdir(parents=True)
        ids = [str(i) for i in range(6)]
        (root / 'fronts/index.json').write_text(json.dumps({'fronts': [{'id': 'W00', 'file': 'w.json'}]}))
        (root / 'fronts/w.json').write_text(json.dumps({'footprint': 'none', 'masses': [{'top': [[0, 28.9], [8, 28.9]]}]}))
        (root / 'images.json').write_text(json.dumps([{'id': i, 'height': 4000, 'width': 8000, 'captured_at': 1} for i in ids]))
        (root / 'unrolled/W00/unrolled.json').write_text(json.dumps({'cameras': dict.fromkeys(ids)}))
        np.savez(out / 'W00-0.npz', **answer)
        np.savez(kept / 'W00-0.npz', relief=relief(.2))
        was, photo = signs.real.Wall, placements.Photo
        signs.real.Wall = lambda *a: Wall
        placements.Photo = lambda *a: type('P', (), {'pixel': staticmethod(lambda p: np.zeros((4, 2)))})
        try:
            def read(path, reserved):
                return ids, sheet

            def hang(reserved):
                return signs.hang(out, kept, kept, read, lambda *a: (hide, ''), reserved, root)
            names = hang(set())
            assert len(names) == 1 and names[0]['kind'] == 'name' and names[0]['cells'][1] in range(19, 22)
            with np.load(out / 'W00-0.npz') as z:
                t, l, b, r = names[0]['cells']
                assert (z['kind'][t:b, l:r] == signs.SIGN).all() and len(np.unique(z['colour'][t:b, l:r].reshape(-1, 3), axis=0)) == 1
                assert (z['out'][t:b, l:r] == 2).all()
            c = placements.corners(names[0]['face'])
            assert c[:, 1].max() <= 28.9 + 1e-6, 'no face over the roof line'
            assert l + .4 < (c[:, 2].min() - 50) * 10 and (c[:, 2].max() - 50) * 10 < r - .4 and (30 - c[:, 1].min()) * 10 <= b + 1e-6, 'no face larger than its board'
            np.savez(out / 'W00-0.npz', **drawn()[2])
            (root / 'signs.json').write_text(json.dumps({'hold': [{'wall': 'W00-0', 'cells': [10, 20, 19, 60], 'why': 'a smear'}]}))
            assert hang(set()) == [], 'a held sign hangs no face'
            assert json.loads((out / 'names/names.json').read_text())['refused'][0]['why'] == 'a smear'
            (root / 'signs.json').unlink()
            np.savez(out / 'W00-0.npz', **drawn()[2])
            try:
                hang({'3'})
            except ValueError as e:
                assert 'reserved' in str(e)
            else:
                raise AssertionError('a reserved photograph went into the list')
        finally:
            signs.real.Wall, placements.Photo = was, photo


if __name__ == '__main__':
    cv2.setNumThreads(1)
    tests = [f for n, f in list(globals().items()) if n.startswith('test_')]
    for f in tests:
        f()
        print('ok', f.__name__)
    print(len(tests), 'passed')
