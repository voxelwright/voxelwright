"""A generated building for every building of the city (#2580), in one file.

Everything goes through the one house generator. A plain lot under 24 m is told as a rectangle or a few wings
(`bake_houses.py`), and all else as an outline with its masses (`building_forms.py`): towers, broken outlines, strips,
sheds, halls. Only an authored landmark keeps its ground. It refuses to write a city with an ordinary old building left.

    PY=~/.village/engine/bay/recon-1867/venv/bin/python
    $PY engine/bay/tower_sites.py --dist <built sf> --least 0 --out <private folder>
    $PY engine/bay/bake_city.py --dist <built sf> --sites <that folder> --out city.hse \\
        [--priors learned.json] [--study photo-study.json] [--reads reads.json] [--near x,z,cells]

The open records of every building (use, year, storeys, streets) are joined once and kept beside the sites (records.json).
"""
import argparse
import json
import os
import struct
import subprocess
import time
from collections import Counter
from multiprocessing import get_context
from pathlib import Path

import numpy as np

import bake_houses as bh
import bake_traits as bt
import building_forms as bf
import city_traits as ct
import house_census as hc
import tower_sites

ROW, EXTRA = bh.HOUSE_BYTES, bh.HOUSE_EXTRAS_BYTES
KEPT = ("id", "bounds", "saturated", "special", "neighbourhood", "corner", "parcel", "facts", "fronts")
WORKERS = 2


def records_of(folder, release):
    """What the open records say of every building with a key of its own, joined once for a release."""
    at = folder / "records.json"
    if at.exists():
        got = json.loads(at.read_bytes())
        if got["release"] == release:
            return got["buildings"]
    raw, ground = hc.read_tiles(ct.DEFAULT_RELEASE, hc.PIN)
    parcels, _, segments, osm, _ = hc.read_records(ct.DEFAULT_INPUTS)
    rows, _, _ = ct.join_city_outlines(raw, parcels, segments, ct.load_neighbourhoods(ct.DEFAULT_NHOODS), ground, shops=hc.read_shops(hc.PLACES), osm=osm)
    rows = [{k: o[k] for k in KEPT} for o in rows]
    at.write_bytes(hc.encoded(dict(release=release, buildings=rows)))
    return json.loads(at.read_bytes())["buildings"]


def facts_of(building):
    """A joined record as `building_forms.look_of` reads one."""
    f = building["facts"]
    return dict(year=f["year_built"], storeys=f["storeys_assessor"], use=f["use"])


def is_plain(site, record, looked_at, twice):
    """Whether a building is told as a lot. What is tall, broken, broad or was studied in photographs is told by its form."""
    if record is None or site["sliver"] or site["special"] or site["id"] in twice or site["id"] in looked_at:
        return False
    if record["saturated"] or max(site["high"], site["eave"]) >= bf.TALL:
        return False
    return record["facts"]["use"] != "industry"


def lots(chosen, records, outlines, ground, release, model):
    """({key: [(row, extras)]}, {key: why it has no lot}) of the plain buildings."""
    # The old rule kept a front whose paint was read from photographs. Its colour is in the tile and is used here too.
    outlines = {k: {a: b for a, b in o.items() if a != "photo_paint"} for k, o in outlines.items()}
    rows, raw, summary = bh.bake_houses(dict(release=release, buildings=[records[s["id"]] for s in chosen]), outlines, ground, priors_model=model)
    first, extra = 8, 8 + len(rows) * ROW + 8
    told = {}
    for i, r in enumerate(rows):
        more = raw[extra + i * EXTRA:extra + (i + 1) * EXTRA] or bytes(EXTRA)
        told.setdefault(r["id"].split("_")[0], []).append((raw[first + i * ROW:first + (i + 1) * ROW], more))
    return told, summary["skipped_by_id"]


_shared = None


def _part(sites):
    everything, maker = _shared
    wanted = {(s["id"], s["shape"]) for s in sites}
    return maker(lambda s: (s["id"], s["shape"]) in wanted)


def forms(sites, maker):
    """`maker` over the sites in a few processes. The survey is shared, not copied."""
    global _shared
    if len(sites) < 500:
        wanted = {(s["id"], s["shape"]) for s in sites}
        return [maker(lambda s: (s["id"], s["shape"]) in wanted)]
    _shared = (None, maker)
    size = 400
    with get_context("fork").Pool(WORKERS) as pool:
        return pool.map(_part, [sites[i:i + size] for i in range(0, len(sites), size)], chunksize=1)


def pack(told):
    """`told` is [(key, row, extras, form or None)]. The game looks a key up in a sorted table."""
    told = sorted(told, key=lambda t: (int(t[0], 16), t[1]))
    out = bytearray(b"HSE1" + struct.pack("<I", len(told)))
    for t in told:
        out += t[1]
    out += b"HSX2" + struct.pack("<I", len(told))
    for t in told:
        out += t[2]
    return bytes(out) + bf.pack_forms((i, t[3]) for i, t in enumerate(told) if t[3]), [t[0] for t in told]


def left_over(sites, authored, keys):
    """The buildings that would stand in the city as they were: no landmark has their ground, and nothing replaces them.
    A line on the survey's map is no building."""
    made = set(keys)
    return [s for s in sites if s["id"] not in authored and s["id"] not in made and tower_sites.polygon(s["verts"]).area >= bf.LEAST]


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("dist", "sites", "out"):
        p.add_argument("--" + name, type=Path, required=True)
    p.add_argument("--priors", type=Path, help="what buildings of an age and a use look like (house_priors.py)")
    p.add_argument("--study", type=Path, help="what was read off open photographs of towers")
    p.add_argument("--reads", type=Path, help="style, variant and palette colours by building, as read off photographs")
    p.add_argument("--near", help="x,z,cells: only what stands that near a place")
    args = p.parse_args()
    out, began = hc.outside_git(args.out), time.monotonic()
    say = lambda *a: print(f"{time.monotonic() - began:6.0f} s", *a, flush=True)
    read = lambda at: json.loads(at.expanduser().read_text()) if at else {}
    sites = json.loads((args.sites / "sites.json").read_bytes())
    release, every = sites["release"], sites["rows"]
    authored = json.loads(subprocess.run(["node", Path(__file__).with_name("landmark_lots.mjs"), args.sites / "sites.json"], check=True, capture_output=True, text=True).stdout)
    records = {b["id"]: b for b in records_of(args.sites, release)}
    say(len(every), "buildings,", len(records), "with records,", len(authored), "under landmarks")

    near = [float(v) for v in args.near.split(",")] if args.near else None
    middle = lambda s: ((s["bounds"][i] + s["bounds"][i + 2]) / 2 for i in (0, 1))
    here = lambda s: near is None or max(abs(a - b) for a, b in zip(middle(s), near)) < near[2]
    chosen = [s for s in every if s["id"] not in authored and here(s)]
    study, reads = read(args.study), read(args.reads)
    seen = {p["key"] for p in study.get("photos", ())} | set(reads)
    count = Counter(s["id"] for s in every)
    twice = {k for k, n in count.items() if n > 1}

    dist = args.dist.expanduser()
    rows, ground, _ = bh.read_tile_outlines(dist / "sf", hc.PIN, target_bounds=[s["bounds"] for s in chosen] if near else None, expected_release=release)
    plain = [s for s in chosen if is_plain(s, records.get(s["id"]), seen, twice)]
    say(len(chosen), "to build,", len(plain), "of them plain lots at first sight")
    told, why = lots(plain, records, rows, ground, release, bt.load_priors_model(args.priors) if args.priors else None)
    say(len(told), "are plain lots. The others by reason:", dict(Counter(why.values())))

    rest = [s for s in chosen if s["id"] not in told]
    facts = {k: facts_of(b) for k, b in records.items()}
    with np.load(args.sites / "roofs.npz") as packed:  # taken out of the file here: the processes would share its place in it
        roofs = {s["id"] + s["shape"]: packed[s["id"] + s["shape"]] for s in rest}
    maker = bf.maker(dist, sites, roofs, rows, ground, facts, study, reads)
    built = forms(rest, maker)
    say(len(rest), "by their form")

    city = [(k, row, more, None) for k, own in told.items() for row, more in own]
    looks = Counter()
    for made, shapes, notes in built:
        for row, form, note in zip(made, shapes, notes):
            looks[note["look"]["style"]] += 1
            city.append((note["id"], row, bytes(EXTRA), form))
    data, keys = pack(city)
    old = left_over(chosen, authored, keys)
    if old:
        raise SystemExit(f"{len(old)} old buildings are left, the first of them {[(s['id'], s['area']) for s in old[:8]]}")
    out.write_bytes(data)
    out.with_suffix(".json").write_text(json.dumps(keys))
    say(len(keys), "houses for", len(set(keys)), "buildings,", len(data) >> 10, "KB. Forms by style:", dict(looks.most_common()))


if __name__ == "__main__":
    main()
