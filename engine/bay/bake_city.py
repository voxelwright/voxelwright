"""A generated building for every building of the city (#2580), in one file.

Everything goes through the one house generator. A plain lot under 24 m is told as a rectangle or a few wings
(`bake_houses.py`), and all else as an outline with its masses (`building_forms.py`): towers, broken outlines, strips,
sheds, halls. Only an authored landmark keeps its ground. It refuses to write a city with an ordinary old building left.

    PY=~/.village/engine/bay/recon-1867/venv/bin/python
    $PY engine/bay/tower_sites.py --dist <built sf> --least 0 --out <private folder>
    $PY engine/bay/bake_city.py --dist <built sf> --sites <that folder> --out city.hse \\
        [--priors learned.json] [--study photo-study.json] [--reads reads.json] [--near x,z,cells]

Beside `city.hse` comes its note `city.json`: whether it is the whole city, of which survey release, and its digest.
The far and coarse bakes and `sf/release.py --restock --houses` go by it.

The open records of every building (use, year, storeys, streets) are joined once and kept beside the sites (records.json).
"""
import argparse
import hashlib
import json
import math
import os
import struct
import subprocess
import time
from collections import Counter
from multiprocessing import get_context
from pathlib import Path

import numpy as np
import shapely

import bake_houses as bh
import bake_traits as bt
import building_forms as bf
import city_traits as ct
import house_census as hc
import tower_sites

ROW, EXTRA = bh.HOUSE_BYTES, bh.HOUSE_EXTRAS_BYTES
KEPT = ("id", "bounds", "saturated", "special", "neighbourhood", "corner", "parcel", "facts", "fronts")
WORKERS = 2


def records_of(folder, pin, release):
    """What the open records say of every building with a key of its own, joined once for a release."""
    at = folder / "records.json"
    if at.exists():
        got = json.loads(at.read_bytes())
        if got["release"] == release:
            return got["buildings"]
    raw, ground = hc.read_tiles(ct.DEFAULT_RELEASE, pin)
    parcels, _, segments, osm, _ = hc.read_records(ct.DEFAULT_INPUTS)
    rows, _, _ = ct.join_city_outlines(raw, parcels, segments, ct.load_neighbourhoods(ct.DEFAULT_NHOODS), ground, shops=hc.read_shops(hc.PLACES), osm=osm)
    rows = [{k: o[k] for k in KEPT} for o in rows]
    at.write_bytes(hc.encoded(dict(release=release, buildings=rows)))
    return json.loads(at.read_bytes())["buildings"]


def facts_of(building):
    """A joined record as `building_forms.look_of` reads one."""
    f = building["facts"]
    return dict(year=f["year_built"], storeys=f["storeys_assessor"], use=f["use"])


POST_SURVEY_YEAR = 2020  # buildings known only to the far scan were built after the 2015 footprint survey


def far_facts_and_rows(sites, facts, rows):
    """Add post-2015 era facts for far-scan sites and update `rows` so `City` sees their walls instead of replaced outlines."""
    facts = dict(facts)
    rows = dict(rows)
    replaced = {rid for s in sites for rid in s.get("replaces", ())}
    for rid in replaced:
        rows.pop(rid, None)
    for s in sites:
        if s.get("source") != "far":
            continue
        key = s["id"]
        known = facts.get(key) or {}
        if not known.get("year"):
            use = known.get("use") if known.get("use") not in (None, "unknown") else ("apartments" if s.get("home") else "office")
            facts[key] = dict(year=POST_SURVEY_YEAR, storeys=known.get("storeys"), use=use)
        if key not in rows:
            rows[key] = dict(verts=s["verts"], style=s["style"], base=s["base"])
    return facts, rows


def is_plain(site, record, looked_at, twice):
    """Whether a building is told as a lot. What is tall, broken, broad or was studied in photographs is told by its form."""
    if record is None or site.get("source") == "far" or site["sliver"] or site["special"] or site["id"] in twice or site["id"] in looked_at:
        return False
    if record["saturated"] or max(site["high"], site["eave"]) >= bf.TALL:
        return False
    return record["facts"]["use"] != "industry"


SIDES = (("front", 0), ("left", 1), ("right", 2), ("back", 3))


def yards(rec, wings, city):
    """The sides of a lot with a yard in front of them, as bits (`HouseExtras::yards`). A side has one where most of its
    length is free of neighbours and of the building's own other wings. A wall that only looks over a lower roof has none:
    it stands on the line between two lots, where windows are not allowed."""
    a, b = (np.array(rec[k], float) for k in ("corner", "toward"))
    along = (b - a) / math.dist(a, b)
    back = np.array([-along[1], along[0]]) * float(rec["depth"])
    seams = bh._resolve_wing_seams(rec.get("wingSeams", 0))
    out = 0
    for name, bit in SIDES:
        if name in rec["streets"] or seams >> bit & 1 or name == "front":
            continue
        p, q, away = {"left": (a, a + back, -along), "right": (b, b + back, along), "back": (a + back, b + back, back / float(rec["depth"]))}[name]
        long = math.dist(p, q)
        hidden = [(f, t) for f, t, high in city.against({rec["id"].split("_")[0]}, tuple(p), tuple(q), away) if high >= rec["foot"] + 20]
        beside = shapely.LineString([p + away * 5, q + away * 5])
        for w in wings:
            part = shapely.intersection(beside, w)
            if part.length > 4:
                t = sorted(float(np.dot(np.array(c) - p, (q - p) / long)) for piece in shapely.get_parts(part) for c in piece.coords)
                hidden.append((max(0.0, t[0]), min(long, t[-1])))
        if shapely.union_all([shapely.LineString([(f, 0), (t, 0)]) for f, t in hidden if t > f]).length < 0.35 * long:
            out |= 1 << bit
    return out


def shape_of(rec):
    a, b = (np.array(rec[k], float) for k in ("corner", "toward"))
    way = (b - a) / math.dist(a, b)
    back = np.array([-way[1], way[0]]) * float(rec["depth"])
    return shapely.Polygon([a, b, b + back, a + back])


def lots(chosen, records, outlines, ground, release, model):
    """({key: [(row, extras)]}, {key: why it has no lot}) of the plain buildings."""
    # The old rule kept a front whose paint was read from photographs. Its colour is in the tile and is used here too.
    outlines = {k: {a: b for a, b in o.items() if a != "photo_paint"} for k, o in outlines.items()}
    rows, raw, summary = bh.bake_houses(dict(release=release, buildings=[records[s["id"]] for s in chosen]), outlines, ground, priors_model=model)
    first, extra = 8, 8 + len(rows) * ROW + 8
    told, city, wings = {}, bf.City(outlines, ground), {}
    for r in rows:
        wings.setdefault(r["id"].split("_")[0], []).append(shape_of(r))
    for i, r in enumerate(rows):
        key, shape = r["id"].split("_")[0], shape_of(r)
        more = bytearray(raw[extra + i * EXTRA:extra + (i + 1) * EXTRA] or bytes(EXTRA))
        more[4] |= yards(r, [w for w in wings[key] if not w.equals(shape)], city) << 4
        told.setdefault(key, []).append((raw[first + i * ROW:first + (i + 1) * ROW], bytes(more)))
    return told, summary["skipped_by_id"]


WHOLE_FROM = 400  # m2


def told_whole(sites, told):
    """The keys of the broad buildings that `lots` could only tell as several lots side by side. A lot has windows on a
    whole side or on none, so a long wall that a wing touches once stayed blank. A form knows it edge by edge."""
    area = {s["id"]: s["area"] for s in sites}
    return {k for k, own in told.items() if len(own) > 1 and area[k] >= WHOLE_FROM}


_shared = None


def _part(sites):
    everything, maker = _shared
    wanted = {(s["id"], s["shape"]) for s in sites}
    return maker(lambda s: (s["id"], s["shape"]) in wanted)


def seen_from_above(more, light):
    """A house's extras with how light its roof is (`HouseExtras::roof_light`)."""
    return more[:15] + bytes([more[15] & 1 | light << 1])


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


def whole_city(sites, near):
    """Whether these are all the buildings there are: the sites of every height and place, and all of them asked for."""
    return near is None and sites.get("least") == 0 and "near" in sites and sites["near"] is None


def told_of(data, keys, survey, whole):
    return dict(version=1, whole=whole, survey=survey, sha256=hashlib.sha256(data).hexdigest(), houses=len(keys), buildings=len(set(keys)))


# The game's own reader, which takes a file whole or refuses it.
READ = "import {readHouses} from '../sf/houses.mjs'; readHouses(process.argv[1])"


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
    dist = args.dist.expanduser()
    pin = hc.survey_pin(dist)
    sites = json.loads((args.sites / "sites.json").read_bytes())
    release, every, whole = sites["release"], sites["rows"], whole_city(sites, args.near)
    authored = json.loads(subprocess.run(["node", Path(__file__).with_name("landmark_lots.mjs"), args.sites / "sites.json"], check=True, capture_output=True, text=True).stdout)
    records = {b["id"]: b for b in records_of(args.sites, pin, release)}
    say(len(every), "buildings,", len(records), "with records,", len(authored), "under landmarks")

    near = [float(v) for v in args.near.split(",")] if args.near else None
    middle = lambda s: ((s["bounds"][i] + s["bounds"][i + 2]) / 2 for i in (0, 1))
    here = lambda s: near is None or max(abs(a - b) for a, b in zip(middle(s), near)) < near[2]
    chosen = [s for s in every if s["id"] not in authored and here(s)]
    study, reads = read(args.study), read(args.reads)
    seen = {p["key"] for p in study.get("photos", ())} | set(reads)
    count = Counter(s["id"] for s in every)
    twice = {k for k, n in count.items() if n > 1}

    rows, ground, _ = bh.read_tile_outlines(dist / "sf", pin, target_bounds=[s["bounds"] for s in chosen] if near else None, expected_release=release)
    plain = [s for s in chosen if is_plain(s, records.get(s["id"]), seen, twice)]
    say(len(chosen), "to build,", len(plain), "of them plain lots at first sight")
    told, why = lots(plain, records, rows, ground, release, bt.load_priors_model(args.priors) if args.priors else None)
    say(len(told), "are plain lots. The others by reason:", dict(Counter(why.values())))

    broad = told_whole(plain, told)
    told = {k: own for k, own in told.items() if k not in broad}
    say(len(broad), "of them were cut into wings and are told as one building")

    rest = [s for s in chosen if s["id"] not in told]
    facts, rows = far_facts_and_rows(every, {k: facts_of(b) for k, b in records.items()}, rows)
    with np.load(args.sites / "roofs.npz") as packed:  # taken out of the file here: the processes would share its place in it
        roofs = {s["id"] + s["shape"]: packed[s["id"] + s["shape"]] for s in rest}
    maker = bf.maker(dist, sites, roofs, rows, ground, facts, study, reads)
    built = forms(rest, maker)
    say(len(rest), "by their form")

    roof = {s["id"]: s.get("roof", 0) for s in every}
    city = [(k, row, seen_from_above(more, roof[k]), None) for k, own in told.items() for row, more in own]
    looks = Counter()
    for made, shapes, notes in built:
        for row, form, note in zip(made, shapes, notes):
            looks[note["look"]["style"]] += 1
            city.append((note["id"], row, seen_from_above(bytes(EXTRA), roof[note["id"]]), form))
    data, keys = pack(city)
    old = left_over(chosen, authored, keys)
    if old:
        raise SystemExit(f"{len(old)} old buildings are left, the first of them {[(s['id'], s['area']) for s in old[:8]]}")
    raw = out.with_suffix(".part")
    raw.write_bytes(data)
    subprocess.run(["node", "--input-type=module", "-e", READ, str(raw)], check=True, cwd=Path(__file__).parent)
    raw.replace(out)
    out.with_suffix(".json").write_text(json.dumps(told_of(data, keys, release, whole)))
    say(len(keys), "houses for", len(set(keys)), "buildings,", len(data) >> 10, "KB. Forms by style:", dict(looks.most_common()))


if __name__ == "__main__":
    main()
