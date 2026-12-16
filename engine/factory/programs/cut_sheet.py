"""Cuts 2x2 four-view sheets into front, left, rear and right views (#1028).

    python cut_sheet.py <sheet> <out dir> [<sheet> <out dir> ...]

The first sheet sets the cut: its backdrop is the colour along its border, and the split lines are the column and row
near the middle that the fewest car pixels cross. The cells are front (top left), left (top right), rear (bottom left)
and right (bottom right). Every later sheet is an edit of the first ("change nothing else"), so it is cut at the same
places, scaled to its size: the views of all the sheets then line up pixel for pixel, which the assembler's mask
map (lampmask.py) and tail-lamp shape check (lampshape.py) need. Writes <out dir>/<view>.png for each sheet and cut.json in the working directory. Exits 1
when the first sheet is not a 2x2 grid of four cars on one backdrop, or when a side view's ground shadow is as dark as
its tyres and joins them (the assembler's wheel finder would fail on it minutes later).
"""
import json
import os
import sys

import numpy as np
from PIL import Image

VIEWS = (("front", 0, 0), ("left", 1, 0), ("rear", 0, 1), ("right", 1, 1))
TOLERANCE = 30  # RGB distance from the backdrop that counts as car
MIDDLE = (0.3, 0.7)  # where a split line is looked for, as a share of the sheet
LINE = 0.85  # a row or column this much non-backdrop is a drawn line, not car
DARK = 60  # luminance the assembler's wheel finder (engine/sf/assemble/wheelview.py) reads as tyre
JOINED = 0.6  # a dark run this share of the car's length near the ground is the two tyres joined by a shadow


def backdrop(rgb):
    h, w, _ = rgb.shape
    b = max(2, round(min(h, w) * 0.01))
    frame = np.concatenate([rgb[:b].reshape(-1, 3), rgb[-b:].reshape(-1, 3), rgb[:, :b].reshape(-1, 3), rgb[:, -b:].reshape(-1, 3)])
    return np.median(frame, axis=0)


def split(profile, length, across, band_limits=MIDDLE):
    """Where the cells meet along one axis: (end of the first cell, start of the second, car pixels crossing).

    A drawn gutter (a line of non-backdrop pixels across the whole sheet) is the split when there is one near the
    middle; otherwise the line the fewest car pixels cross."""
    lo, hi = round(length * band_limits[0]), round(length * band_limits[1])
    band = profile[lo:hi]
    lines = np.flatnonzero(band > LINE * across)
    if len(lines):
        runs = np.split(lines, np.flatnonzero(np.diff(lines) > 1) + 1)
        best = min(runs, key=lambda r: abs(lo + (r[0] + r[-1]) / 2 - length / 2))
        return lo + int(best[0]) - 2, lo + int(best[-1]) + 3, 0
    least = band.min()
    near = np.flatnonzero(band <= least + max(1, 0.002 * profile.max()))
    runs = np.split(near, np.flatnonzero(np.diff(near) > 1) + 1)
    best = min(runs, key=lambda r: abs(lo + (r[0] + r[-1]) / 2 - length / 2))
    at = lo + int(round((best[0] + best[-1]) / 2))
    return at, at, int(least)


def paint_lines(arr, mask, colour):
    """Paints over gutter remnants: rows and columns near a cell's edge that run almost its whole length."""
    h, w = mask.shape
    reach = max(3, round(0.05 * min(h, w)))
    for axis, size, across in ((0, h, w), (1, w, h)):
        share = mask.mean(axis=1 - axis)
        for i in list(range(reach)) + list(range(size - reach, size)):
            if share[i] > LINE:
                if axis == 0:
                    arr[i, :] = colour; mask[i, :] = False
                else:
                    arr[:, i] = colour; mask[:, i] = False


def joined_wheels(arr, found):
    """Where the assembler's wheel finder would look for tyres in a side view, the share of the car's length one dark run
    covers: (row, share), or None when the tyres stand apart. The finder (engine/sf/assemble/wheelview.py measure) reads
    one row, 40 px above the ground for a 2752 px wide view (scaled), as dark below luminance 60. A contact shadow drawn
    as dark as the tyres joins them into one run there, and it then finds one wheel or none (the Rove, December 2026:
    wheels.py KeyError 'front' after six minutes of assembling)."""
    x0, y0, x1, y1 = found
    lum = arr[..., :3].astype(np.float32) @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    row = (y1 - 1) - round(40 * arr.shape[1] / 2752)
    xs = np.flatnonzero(lum[row, x0:x1] < DARK)
    if not len(xs):
        return None
    runs = np.split(xs, np.flatnonzero(np.diff(xs) > 3) + 1)
    share = max(r[-1] - r[0] + 1 for r in runs) / max(1, x1 - x0)
    return (int(row), float(share)) if share > JOINED else None


def bbox(mask):
    ys, xs = np.nonzero(mask)
    if not len(ys):
        return None
    return [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]


def main(argv):
    if len(argv) < 2 or len(argv) % 2:
        sys.exit(__doc__)
    pairs = list(zip(argv[0::2], argv[1::2]))
    first = np.asarray(Image.open(pairs[0][0]).convert("RGB"), dtype=np.float32)
    h, w, _ = first.shape
    colour = backdrop(first)
    car = np.linalg.norm(first - colour, axis=-1) > TOLERANCE
    columns = car.sum(axis=0)
    xa, xb, xcross = split(columns, w, h)
    # A bus or tram in profile takes most of the width. Keep the normal crop when it works.
    # Only consider a wider search when the middle would cut through the body.
    if xcross > 0.02 * h:
        xa, xb, xcross = split(columns, w, h, (0.15, 0.7))
    ya, yb, ycross = split(car.sum(axis=1), h, w)
    x, y = xa, ya
    report = {"sheet": pairs[0][0], "size": [w, h], "backdrop": [round(float(c)) for c in colour], "split": [[xa, xb], [ya, yb]],
              "crossing": [xcross, ycross], "sheets": []}
    faults = []
    if xcross > 0.02 * h or ycross > 0.02 * w:
        faults.append(f"no clear split line: {xcross} car pixels cross the column at x {x}, {ycross} the row at y {y}")
    boxes = {}
    for view, cx, cy in VIEWS:
        boxes[view] = [0 if cx == 0 else xb, 0 if cy == 0 else yb, xa if cx == 0 else w, ya if cy == 0 else h]
    for sheet, out in pairs:
        img = Image.open(sheet).convert("RGB")
        sx, sy = img.width / w, img.height / h
        rgb = np.asarray(img, dtype=np.float32)
        bg = backdrop(rgb)
        entry = {"sheet": sheet, "out": out, "size": [img.width, img.height], "views": {}}
        os.makedirs(out, exist_ok=True)
        for view, (x0, y0, x1, y1) in boxes.items():
            box = (round(x0 * sx), round(y0 * sy), round(x1 * sx), round(y1 * sy))
            arr = np.asarray(img.crop(box)).copy()
            mask = np.linalg.norm(arr.astype(np.float32) - bg, axis=-1) > TOLERANCE
            paint_lines(arr, mask, np.round(bg).astype(np.uint8))
            cell = Image.fromarray(arr)
            found = bbox(mask)
            share = float(mask.mean())
            edge = None
            if found:
                cw, ch = cell.size
                edge = [side for side, touch in (("left", found[0] <= 1), ("top", found[1] <= 1), ("right", found[2] >= cw - 1), ("bottom", found[3] >= ch - 1)) if touch]
            if not found or share < 0.02:
                faults.append(f"{sheet}: the {view} cell holds no car")
            cell.save(f"{out}/{view}.png")
            entry["views"][view] = {"box": list(box), "car": found, "share": round(share, 3), "touches": edge}
            if sheet == pairs[0][0] and view in ("left", "right") and found:
                joined = joined_wheels(arr, found)
                entry["views"][view]["joined_wheels"] = None if joined is None else {"row": joined[0], "share": round(joined[1], 2)}
                if joined:
                    faults.append(f"{sheet}: in the {view} view a dark ground shadow joins the wheels (row {joined[0]}: one dark run over "
                                  f"{joined[1]:.0%} of the car's length), so the assembler cannot find them. Draw the sheet again, "
                                  "or drop in one without the shadow.")
        report["sheets"].append(entry)
    report["faults"] = faults
    with open("cut.json", "w") as f:
        json.dump(report, f, indent=1)
    if faults:
        print("\n".join(faults), file=sys.stderr)
        sys.exit(1)
    print(json.dumps({"split": report["split"], "sheets": len(pairs)}))


if __name__ == "__main__":
    main(sys.argv[1:])
