"""Identify single-tenant anchor supermarket houses for unified storefront generation (#3232).

Cross-references San Francisco's open-data storefront directory (`engine/sf/places-raw.json.br`)
against the pinned release's whole-building records (`houses/city.hse`) and writes `ANC1`
(`engine/sf/anchor-houses.bin`): sorted little-endian `u64` house keys for wide low-rise
commercial buildings occupied by a single anchor supermarket tenant.

  ~/.village/engine/bay/venv/bin/python3 engine/bay/anchor_houses.py
"""

import argparse
import json
import struct
import subprocess
from collections import defaultdict
from pathlib import Path

import numpy as np

SF = Path(__file__).resolve().parents[1] / "sf"
PLACES = SF / "places-raw.json.br"
CURRENT = SF / "pilot/current.json"
OUT = SF / "anchor-houses.bin"
BAY = Path.home() / ".village/engine/bay"
MAGIC = b"ANC1"
HOUSE_LOT_MARGIN = 15.0  # cells (1.5 m), matching engine/page/whole-houses.ts
MIN_ANCHOR_WIDTH_CELLS = 140.0  # 14.0 m — wide enough for SPLIT_SHOP_WIDTH subdivision
MAX_ANCHOR_UPPER_FLOORS = 2  # standalone / low-rise podium supermarkets (1-3 storeys total)
GROCERY_CATS = {"supermarket", "grocery", "market"}


def norm(text: str | None) -> str:
    return "".join(ch for ch in (text or "").lower() if ch.isalnum())


def load_shops(path: Path = PLACES) -> list[dict]:
    unpack = "process.stdout.write(require('zlib').brotliDecompressSync(require('fs').readFileSync(process.argv[1])))"
    raw = subprocess.run(["node", "-e", unpack, str(path)], check=True, capture_output=True).stdout
    return json.loads(raw)["shops"]


def read_houses(hse_path: Path) -> np.ndarray:
    data = hse_path.read_bytes()
    if data[:4] != b"HSE1":
        raise ValueError(f"not an HSE1 file: {hse_path}")
    count = struct.unpack_from("<I", data, 4)[0]
    dtype = np.dtype([
        ("key", "<u8"), ("x", "<i4"), ("z", "<i4"), ("turn", "<i4"), ("foot", "<i4"),
        ("w", "<u2"), ("d", "<u2"), ("style", "u1"), ("floors", "u1"), ("streets", "u1"),
        ("trade", "u1"), ("scheme", "u1"), ("wall_ci", "u1"), ("eave", "u1"), ("detail", "u1"),
        ("seed", "<u4"), ("gnd", "<i2", (36,)),
    ])
    return np.frombuffer(data, dtype=dtype, count=count, offset=8)


def find_anchor_keys(houses: np.ndarray, shops: list[dict]) -> list[int]:
    hx = houses["x"].astype(np.float64) / 10.0
    hz = houses["z"].astype(np.float64) / 10.0
    rad = houses["turn"].astype(np.float64) * 1e-6
    cos = np.cos(rad)
    sin = np.sin(rad)
    wide = houses["w"].astype(np.float64) / 10.0
    deep = houses["d"].astype(np.float64) / 10.0

    grid: dict[tuple[int, int], list[int]] = defaultdict(list)
    for i in range(len(houses)):
        reach = max(wide[i], deep[i]) + HOUSE_LOT_MARGIN + 5.0
        for gx in range(int((hx[i] - reach) // 500), int((hx[i] + reach) // 500) + 1):
            for gz in range(int((hz[i] - reach) // 500), int((hz[i] + reach) // 500) + 1):
                grid[(gx, gz)].append(i)

    house_shops: dict[int, list[dict]] = defaultdict(list)
    for s in shops:
        sx, sz = s["x"] * 10.0, s["z"] * 10.0
        for i in grid.get((int(sx // 500), int(sz // 500)), ()):
            dx, dz = sx - hx[i], sz - hz[i]
            a = dx * cos[i] + dz * sin[i]
            o = dz * cos[i] - dx * sin[i]
            if -HOUSE_LOT_MARGIN < a < wide[i] + HOUSE_LOT_MARGIN and -HOUSE_LOT_MARGIN < o < deep[i] + HOUSE_LOT_MARGIN:
                house_shops[i].append(s)

    keys: set[int] = set()
    for i, ss in house_shops.items():
        r = houses[i]
        # Commercial low-rise building wide enough to trigger multi-shop subdivision.
        if wide[i] < MIN_ANCHOR_WIDTH_CELLS or int(r["floors"]) > MAX_ANCHOR_UPPER_FLOORS:
            continue
        if int(r["trade"]) not in (0, 2, 3):  # Grocery, Lobby (formed/commercial), Cafe
            continue
        supers = [
            s for s in ss
            if s.get("c") == "supermarket" and (float(s.get("w") or 0) >= 10.0 or s.get("b") or int(r["floors"]) == 0)
        ]
        if not supers:
            continue
        anchor_brands = {norm(s.get("b") or s.get("n")) for s in supers}
        # Only mark as single-tenant when no distinct non-grocery retail tenant occupies the same building.
        competing = [
            s for s in ss
            if s.get("c") not in GROCERY_CATS and norm(s.get("b") or s.get("n")) not in anchor_brands
        ]
        if competing:
            continue
        keys.add(int(r["key"]))
    return sorted(keys)


def encode_anc1(keys: list[int]) -> bytes:
    ordered = sorted(set(keys))
    out = bytearray(MAGIC + struct.pack("<I", len(ordered)))
    for k in ordered:
        out.extend(struct.pack("<Q", k))
    return bytes(out)


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("--hse", type=Path, help="HSE1 city.hse path (default: pinned release)")
    cli.add_argument("--places", type=Path, default=PLACES)
    cli.add_argument("--out", type=Path, default=OUT)
    args = cli.parse_args()
    hse_path = args.hse
    if hse_path is None:
        pin = json.loads(CURRENT.read_text())["release"]
        hse_path = BAY / "450-city-paint/sf/releases" / pin / "houses/city.hse"
    houses = read_houses(hse_path)
    shops = load_shops(args.places)
    keys = find_anchor_keys(houses, shops)
    payload = encode_anc1(keys)
    args.out.write_bytes(payload)
    print(f"wrote {args.out}: {len(keys)} single-tenant anchor houses ({len(payload)} bytes)")


if __name__ == "__main__":
    main()
