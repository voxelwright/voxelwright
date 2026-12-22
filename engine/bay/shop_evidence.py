"""Decide what stands at a building's street floor, and list the shop fronts a released city cannot support (#2319).

One business registration used to turn every street wall on a parcel into shop fronts. Those registrations include
short-term rentals, online sellers, food trucks and home offices. A shop front now needs retail floor area on the
parcel, or a retail or food registration there together with a listed place on the building's own wall.

`appearance.py` asks `ground_use` for every building it bakes. Run as a script, this file asks the same question about
the tiles of a built city and writes the outlines that lose their shop front. `engine/sf/place-rules.mjs` ships them.

  ~/.village/engine/bay/venv/bin/python3 engine/bay/shop_evidence.py --dist <build>
"""

import argparse
import gzip
import json
import struct
import subprocess
import zipfile
from collections import Counter
from pathlib import Path

import numpy as np
from shapely import make_valid
from shapely.geometry import Point, Polygon, shape
from shapely.strtree import STRtree

SF = Path(__file__).resolve().parents[1] / "sf"
PLACES = SF / "places-raw.json.br"
OUT = SF / "no-shops.bin"
INPUTS = Path.home() / ".village/engine/bay/sf-450-city/inputs"
PLAIN, SHOP, GARAGE, LOADING, LOBBY = range(5)
RETAIL_CODES = {"44", "45", "72"}
# Cells. The catalogue snaps each place to a wall and keeps it to 10 cm.
ON_WALL = 15
# Set beside the use of an outline whose main front has room for a garage as well as a door.
WITH_GARAGE = 16


def ground_use(lot, business, addressed, listed):
    """`lot` holds the parcel's land use, `business` the registrations on it, `listed` a place on this building."""
    area = lambda key: float(lot.get(key) or 0)
    if lot.get("garage") is True or "garage" in business:
        return GARAGE
    if area("retail") > 0 or (listed and business & RETAIL_CODES):
        return SHOP
    if area("pdr") > 0:
        return LOADING
    if area("mips") > 0 and addressed:
        return LOBBY
    return PLAIN


def outline(verts):
    """The outer ring of a tile's outline, whose last corner carries bit 2."""
    ends = np.flatnonzero(np.asarray(verts)[:, 2] & 4)
    polygon = Polygon([v[:2] for v in verts[: ends[0] + 1 if len(ends) else len(verts)]])
    return polygon if polygon.is_valid else make_valid(polygon)


class Places:
    """The storefront catalogue, asked which buildings it stands on."""

    def __init__(self, shops):
        self.tree = STRtree([Point(s["x"] * 10, s["z"] * 10) for s in shops])

    @classmethod
    def read(cls, path=PLACES):
        unpack = "process.stdout.write(require('zlib').brotliDecompressSync(require('fs').readFileSync(process.argv[1])))"
        raw = subprocess.run(["node", "-e", unpack, str(path)], check=True, capture_output=True).stdout
        return cls(json.loads(raw)["shops"])

    def on(self, verts):
        """`verts` are the rows of a tile's outline, in cells."""
        return len(self.tree.query(outline(verts), predicate="dwithin", distance=ON_WALL)) > 0


class Parcels:
    """Land use, registrations and addresses, as the bake reads them for one square."""

    def __init__(self, src, businesses):
        lots = json.loads(src.read("landuse.geojson"))["features"]
        self.lots = [f["properties"] for f in lots]
        self.tree = STRtree([shape(f["geometry"]) for f in lots])
        self.uses = {}
        for business in businesses:
            code = business.get("self_reported_naics_code", "")[:2]
            for i in self.tree.query(Point(business["location"]["coordinates"]), predicate="intersects"):
                self.uses.setdefault(i, set()).add("garage" if business.get("parking_tax") else code)
        self.addressed = set()
        for f in json.loads(src.read("addresses.geojson"))["features"]:
            if f["geometry"]:
                self.addressed.update(self.tree.query(shape(f["geometry"]), predicate="intersects"))

    def at(self, centre):
        """The parcel under a building's centre, or None."""
        found = self.tree.query(centre, predicate="intersects")
        return found[0] if len(found) else None

    def use(self, i, listed):
        return ground_use(self.lots[i], self.uses.get(i, set()), i in self.addressed, listed)


def shop_outlines(dist):
    """Every outline with a shop front in the near tiles of a built city, by its bounds."""
    pointer = json.loads((dist / "sf/current.json").read_text())
    manifest = dist / "sf" / pointer["manifest"]
    level = next(v for v in json.loads(manifest.read_text())["levels"] if v["level"] == 0)
    found = {}
    for tile in level["tiles"].values():
        data = (manifest.parent / tile["path"]).read_bytes()
        h = struct.unpack_from("<16i", data)
        if h[0] != 0x31594142:
            raise ValueError("expected a raw BAY1 tile: " + tile["path"])
        at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
        rows = np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6)
        verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
        for row in rows:
            style = int(row[4])
            if style >> 20 & 7 == SHOP and not style >> 17 & 3:
                own = verts[row[0] : row[0] + row[1]]
                found[(*own[:, :2].min(0).tolist(), *own[:, :2].max(0).tolist())] = own.copy()
    return found


def with_garage(assessed, lot):
    """The rule `street_detail.facade_features` gives a home's main front, less the wall's own length."""
    year, units, _ = assessed.get(lot.get("mapblklot"), (0, 0, 0))
    return year >= 1920 and max(units, int(float(lot.get("resunits") or 0))) <= 4


def unproven(found, places, inputs):
    """The outlines that lose their shop front, each with the use that takes its place."""
    from street_sources import UTM

    keys = list(found)
    shapes = [outline(found[k].tolist()) for k in keys]
    listed = [places.on(found[k].tolist()) for k in keys]
    centres = [s.representative_point() for s in shapes]
    centres = [Point(UTM.transform(500000 + c.x / 10, 4250000 - c.y / 10)) for c in centres]
    uses, seen = {}, set()
    for archive in sorted(inputs.glob("*.zip")):
        stem = archive.with_suffix("")
        with zipfile.ZipFile(archive) as src:
            parcels = Parcels(src, json.load(gzip.open(f"{stem}.json.gz"))["businesses"])
        assessed = json.load(gzip.open(f"{stem}.detail.json.gz"))["assessor2025"]
        for n, centre in enumerate(centres):
            i = parcels.at(centre)
            if i is None:
                continue
            seen.add(n)
            use = parcels.use(i, listed[n])
            # Squares overlap, and one at the edge of a parcel may miss its registrations. Any square can prove a shop.
            if use == SHOP or uses.get(n) == SHOP:
                uses[n] = SHOP
            elif n not in uses:
                uses[n] = use | (WITH_GARAGE if with_garage(assessed, parcels.lots[i]) else 0)
    print(f"  {len(keys)} outlines with shop fronts, {len(keys) - len(seen)} off every parcel and left alone")
    return {keys[n]: use for n, use in uses.items() if use != SHOP}


def encode(lost):
    """Four words an outline, sorted: west, north, its size as two 16-bit halves, then its use."""
    words = [(x0, z0, (x1 - x0) | (z1 - z0) << 16, use) for (x0, z0, x1, z1), use in sorted(lost.items())]
    return np.array(words, "<i4").reshape(-1, 4).tobytes()


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    args.add_argument("--dist", type=Path, required=True)
    args.add_argument("--inputs", type=Path, default=INPUTS)
    args.add_argument("--out", type=Path, default=OUT)
    args = args.parse_args()
    lost = unproven(shop_outlines(args.dist), Places.read(), args.inputs)
    args.out.write_bytes(encode(lost))
    names = {PLAIN: "plain", GARAGE: "garage", LOADING: "loading", LOBBY: "lobby"}
    print(f"  {len(lost)} lose them:", dict(Counter(names[use & 7] for use in lost.values())), "->", args.out)
