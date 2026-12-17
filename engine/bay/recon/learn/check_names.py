"""Does every sign of a street carry its name, and does the name hang where the sign is? Read from the pack the game loads.

    check_names.py ANSWERS GAME SHEETS MASKS     # ANSWERS: street.py's painted answers, GAME: pack.mjs's folder

Every area of touching `sign` cells of signs.LEAST cells or more has to be covered by a face in the packed list or by a refusal
that says why. For a face it walks from the picture's plane into the built cells: nothing may stand in front of it, and at its four
corners something solid has to be within NEAR behind it (of letters straight on glass, where the letters are). The board under it is
one depth and one colour. Its picture, laid
back on the wall through the place the list gives it, has to show the same print as the sharpest view it came from.
A street built before there were faces fails on every area. Needs VW_RECON. A reserved photograph stops it: street.read
refuses the sheet, and the list's own evidence is looked through as well."""
import argparse
import json
import os
from pathlib import Path
import sys

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import answer_cells as ac  # noqa: E402
import blades  # noqa: E402
import cells  # noqa: E402
import more_masks  # noqa: E402
import placements  # noqa: E402
import real  # noqa: E402
import signs  # noqa: E402
import street  # noqa: E402

NEAR = .12          # metres between a corner of a face and the cells behind it. A wall that stands askew on the grid steps by a whole
                    # cell, and a flat face has to clear every step by signs.PROUD: 11.2 cm is the least that can be asked
BEFORE = .25        # metres in front of a face that have to be free
OPEN = .95          # the share of a face nothing stands in front of: an awning's edge may cover a corner's worth
AGREE = .5          # how alike a picture's print is to its sharpest view's, at least
STEP = .01
STRIP = .1          # m: the rim of a face square to the wall that has to be its board's colour
APART = 60          # how far a pixel may lie from the board's colour and still be it (sRGB, the length of the difference)
OWN = .5            # the share of each side's rim that has to be the board's colour
SIDES = 2           # sides that may be another colour: a framed, slanted or lettered edge has one or two, a board twice its sign three


def uncovered(areas, hung, refused):
    """The areas neither a face nor a refusal speaks for. Boxes are (top, left, bottom, right)."""
    def over(a, b):
        return min(a[2], b[2]) > max(a[0], b[0]) and min(a[3], b[3]) > max(a[1], b[1])
    told = [q['cells'] for q in hung] + [q['area'] for q in hung] + [q['cells'] for q in refused if q['why'].strip()]
    return [a for a in areas if not any(over(a, q) for q in told)]


def rim(img, size):
    """For a picture `size` (width, height) metres large: the share of the rim's top, left, bottom and right that is the board's
    colour, which is the commonest one of the whole rim. A face bigger than its sign carries wall or street on a side."""
    w = max(int(img.shape[1] * STRIP / size[0]), 1)
    h = max(int(img.shape[0] * STRIP / size[1]), 1)
    strips = [q.reshape(-1, 3).astype(float) for q in (img[:h], img[:, :w], img[-h:], img[:, -w:])]
    own = signs.ground(np.concatenate(strips).astype(np.uint8)[None])
    return [float((np.linalg.norm(q - own, axis=1) < APART).mean()) for q in strips]


def depths(face, solid):
    """For points all over a face: metres to the first solid cell behind it, whether one stands in front, and where on the face they
    are (shares of its width and height). The four corners come first. `solid(points)`: whether the cells at world points (NAVD88) are solid."""
    c = np.float64(placements.corners(face))
    across, down = c[1] - c[0], c[3] - c[0]
    wide, tall = np.linalg.norm(across), np.linalg.norm(down)
    u, v = (np.linspace(.03 / q, 1 - .03 / q, max(int(q / CELL) + 1, 2)) for q in (wide, tall))
    at = [(u[0], v[0]), (u[-1], v[0]), (u[-1], v[-1]), (u[0], v[-1])] + [(a, b) for a in u for b in v]
    p = np.array([c[0] + a * across + b * down for a, b in at])
    turn = np.radians(face['turn'])
    out = np.array([np.sin(turn), 0, -np.cos(turn)])
    step = np.arange(STEP, .6, STEP)
    back = solid(p[:, None] - step[None, :, None] * out)
    front = solid(p[:, None] + np.arange(STEP, BEFORE, STEP)[None, :, None] * out).any(1)
    return np.where(back.any(1), step[back.argmax(1)], np.inf), front, np.array(at)


CELL = signs.CELL


def packed(game, entry):
    ox, oy, oz = entry['origin']
    nx, ny, nz = entry['size']
    grid = np.memmap(game / f"{entry['sort']}.cells", '<u2', 'r', offset=4 * nx * nz, shape=(ny, nz, nx))
    low = np.array([ox, oy + int(cells.index(ac.bake.SEA)), oz])

    def solid(points):
        x, y, z = np.moveaxis(np.floor(points / CELL + 1e-6).astype(int) - low, -1, 0)
        ok = (x >= 0) & (x < nx) & (y >= 0) & (y < ny) & (z >= 0) & (z < nz)
        got = np.zeros(ok.shape, bool)
        got[ok] = grid[y[ok], z[ok], x[ok]] != 0
        return got
    return solid


def likeness(record, picture, wall, sheet, hide, view):
    """How alike the print of a face and of one view is, the view laid where the list says the face stands."""
    face, col = record['face'], (record['cells'][1] + record['cells'][3]) // 2
    f = int(sheet['turn'][min(col, len(sheet['turn']) - 1)])
    x, y, z = face['centre']
    off = np.array([x, z]) - wall.p[f]
    mid, out, (wide, tall) = off @ wall.t[f] + wall.start[f], off @ wall.n[f], face['size']
    box = (wall.y1 - y - tall / 2) / CELL, (mid - wide / 2) / CELL, (wall.y1 - y + tall / 2) / CELL, (mid + wide / 2) / CELL
    room = 2
    img, clear = signs.laid(sheet, hide, view, (box[0] - room, box[1] - room, box[2] + room, box[3] + room), out)
    k = signs.PX * signs.FINE
    size = img.shape[1] - 2 * room * k, img.shape[0] - 2 * room * k
    mine = cv2.resize(picture, size, interpolation=cv2.INTER_AREA)
    a, b = signs.print_of(np.where(clear[..., None], img, 0).astype(np.uint8)), signs.print_of(mine)
    edge = 6
    return float(cv2.matchTemplate(a, b[edge:-edge, edge:-edge], cv2.TM_CCOEFF_NORMED).max())


def likeness_square(record, picture, wall, sheet, hide, view):
    """likeness() of a face square to the wall: the view laid on the plane the face was read on, its own side of a thick box."""
    face, at, side = record['face'], record['blade'].get('read', record['blade']['at']), record['blade']['side']
    f = int(sheet['turn'][min(int(at), len(sheet['turn']) - 1)])
    x, y, z = face['centre']
    out, (wide, tall) = float((np.array([x, z]) - wall.p[f]) @ wall.n[f]) / CELL, (q / CELL for q in face['size'])
    mid = out if side < 0 else blades.DEEP - out
    top = (wall.y1 - y) / CELL - tall / 2
    room, box = 2, (top, mid - wide / 2, top + tall, mid + wide / 2)
    img, clear = blades.plane(sheet, hide, view, (box[0] - room, box[1] - room, box[2] + room, box[3] + room), at, side, signs.FINE)
    k = signs.PX * signs.FINE
    mine = cv2.resize(picture, (img.shape[1] - 2 * room * k, img.shape[0] - 2 * room * k), interpolation=cv2.INTER_AREA)
    a, b = signs.print_of(np.where(clear[..., None], img, 0).astype(np.uint8)), signs.print_of(mine)
    return float(cv2.matchTemplate(a, b[6:-6, 6:-6], cv2.TM_CCOEFF_NORMED).max())


def shown(path):
    """A face's picture. Letters straight on glass are laid on black, as the pane behind them is."""
    img = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if img.shape[2] == 4:
        img = (img[..., :3] * (img[..., 3:] / 255.)).astype(np.uint8)
    return img[..., ::-1].copy()


def check(answers, game, sheets, masks):
    root = Path(os.environ['VW_RECON'])
    reserved = more_masks.excluded(root)
    folder = game / 'dist/sf/names'
    names = json.loads((folder / 'names.json').read_text())['names'] if (folder / 'names.json').is_file() else []
    told = answers / 'names/names.json'
    refused = json.loads(told.read_text())['refused'] if told.is_file() else []
    index = {row['id']: row['file'] for row in json.loads((root / 'fronts/index.json').read_text())['fronts']}
    entries = {Path(e['file']).stem: e for e in json.loads((game / 'audit.json').read_text())}
    bad, count = [], 0
    if held := {e['image'] for n in names for e in n['evidence']} & set(reserved):
        bad.append(f'{len(held)} reserved photographs in the list')
    for path in sorted(answers.glob('*-*.npz')):
        wall_name = path.stem
        mine = [n for n in names if n['wall'] == wall_name]
        with np.load(path) as z:
            answer = {k: z[k] for k in ('kind', 'out', 'colour')}
        if not mine and not (answer['kind'] == signs.SIGN).any():
            continue
        views, sheet = street.read(sheets / path.name, reserved)
        areas = signs.areas(answer['kind'], sheet['turn'])
        count += len(areas)
        flat = [n for n in mine if 'blade' not in n]     # a board square to the wall speaks for no area of it
        for a in uncovered(areas, flat, [q for q in refused if q['wall'] == wall_name]):
            bad.append(f'{wall_name} sign at {a[:4]}, {a[4]} cells: no face, and nothing says why')
        if not mine:
            continue
        hide, _ = street.masks(masks / path.name, sheet['rgb'])
        front, mass = wall_name.rsplit('-', 1)
        wall = real.Wall(json.loads((root / 'fronts' / index[front]).read_text()), int(mass), *answer['kind'].shape)
        solid = packed(game, entries[front])
        for n in mine:
            why = []
            back, hidden, at = depths(n['face'], solid)
            if n.get('cut'):
                solid_at = cv2.imread(str(folder / n['picture']), cv2.IMREAD_UNCHANGED)[..., 3]
                on = solid_at[tuple((at[:, ::-1] * solid_at.shape).astype(int).T)] > 127
                back, hidden = (back[on], hidden[on]) if on.sum() >= 4 else (back, hidden)
            if back[:4].max() > NEAR:
                why.append(f'a corner is {back[:4].max():.2f} m off its board')
            if (back > NEAR).mean() > 1 - OPEN:
                why.append(f'{(back > NEAR).mean():.0%} of it has no board within {NEAR:.2f} m')
            if hidden.mean() > 1 - OPEN:
                why.append(f'cells stand in front of {hidden.mean():.0%} of it')
            t, l, b, r = n['cells']
            if not n.get('cut') and 'blade' not in n and any(len(np.unique(answer[k][t:b, l:r].reshape(-1, *answer[k].shape[2:]), axis=0)) != 1 for k in answer):
                why.append('its board is not one flat board of one colour')
            same = 1. if n['source'] == 'guessed' else (likeness_square if 'blade' in n else likeness)(n, shown(folder / n['picture']), wall, sheet, hide, views.index(n['evidence'][0]['image']))
            if 'blade' in n:
                off = [f'{name} {share:.0%}' for name, share in zip(('top', 'left', 'bottom', 'right'), rim(shown(folder / n['picture']), n['face']['size'])) if share < OWN]
                if off:
                    told = 'its rim is not its board: of its colour ' + ', '.join(off)
                    why.append(told) if len(off) > SIDES else print(f"{n['id']:14s} look at it: {told}")
            if same < AGREE:
                why.append(f'its picture is not what its sharpest view shows ({same:.2f})')
            print(f"{n['id']:14s} board {np.median(back[np.isfinite(back)]) * 100 if np.isfinite(back).any() else -1:4.1f} cm behind, corners {back[:4].max() * 100:4.1f}, "
                  f"hidden {hidden.mean():4.0%}, {'guessed from its other side' if n['source'] == 'guessed' else f'like its sharpest view {same:.2f}'}", '' if not why else 'BAD')
            bad += [f"{n['id']}: {q}" for q in why]
    for q in bad:
        print('BAD', q)
    print(f'{count} sign areas of {signs.LEAST} cells or more in the cells, {len(names)} faces hung, {len(refused)} refused with a reason, {len(bad)} faults')
    return len(bad)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for a in ('answers', 'game', 'sheets', 'masks'):
        parser.add_argument(a, type=Path)
    args = parser.parse_args()
    cv2.setNumThreads(1)
    sys.exit(bool(check(args.answers, args.game, args.sheets, args.masks)))
