"""The roads of a release as `fit_rooms --doorless` reads them: which ones are public streets, and how wide each is (#2580).

A door without a street wall needs a walk to a public kerb. The tiles only say where asphalt lies, and that can be an
aisle behind the house. This takes each road's kind from the street graph of the same release, checked against its manifest.

    public_streets.py MANIFEST.json STREETS

One line a road, `public|private x z x z half far` in cells, under a line with their number. `half` and `far` are the widths
that the ground bake gave the road (`ground_stage.survey`). Roads on bridges and in tunnels meet no pavement and are left out. One
of unknown level is private.
The graph has no access tags. `street_graph.py` leaves private roads out of `roads`, so nothing is known of their asphalt: the
fitter takes it for a public road's only within `far` of that road's line, 11.5 m for one lane. One that is closed to motor
vehicles as well is in `closed` and counts as public. A public alley mapped as a service road counts as private.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path

# `street_detail.half_width` and `furthest`, `ground_stage.SERVICE`. test_public_streets.py compares them.
SERVICE = 20
PRIVATE = {"service", "busway", "motorway", "motorway_link", "trunk_link"}


def half_width(lanes):
    return max(50, 17.5 * lanes + 35) - 5


def furthest(lanes):
    return max(70, 17.5 * lanes + 35) + 45


def on_the_ground(road):
    """None where the graph does not say. A released car-free road has no layer, and a few have no tags at all."""
    if not road.get("bridge") or not road.get("tunnel"):
        return None
    return road["bridge"] == road["tunnel"] == "no" and not (
        road["highway"].startswith("motorway") and int(road.get("layer") or 0) > 0)


def streets(graphs):
    """The text for any number of square graphs. Squares overlap, and a two-way road is there once a direction."""
    roads = {}
    for graph in graphs:
        for r in graph["roads"] + graph["closed"]:
            level = on_the_ground(r)
            if level is False:
                continue
            public = bool(level) and r["highway"] not in PRIVATE
            half = SERVICE if r["highway"] == "service" else half_width(r["lanes"])
            for a, b in zip(r["line"], r["line"][1:]):
                key = (*sorted((tuple(a), tuple(b))), public)
                old = roads.get(key, (0, 0))
                roads[key] = max(old[0], math.ceil(half)), max(old[1], math.ceil(furthest(r["lanes"])))
    lines = [f"{'public' if public else 'private'} {a[0]} {a[1]} {b[0]} {b[1]} {half} {far}"
             for (a, b, public), (half, far) in sorted(roads.items())]
    return "\n".join([f"STREETS 1 {len(lines)}", *lines]) + "\n"


def load(manifest):
    """The graphs a manifest names, each with the bytes it promises."""
    manifest = Path(manifest)
    for name, record in sorted(json.loads(manifest.read_bytes())["graph"].items()):
        data = (manifest.parent / record["path"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != record["sha256"]:
            raise ValueError(f"the graph of {name} is not the one in the manifest")
        yield json.loads(data)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("manifest")
    ap.add_argument("out")
    args = ap.parse_args()
    text = streets(load(args.manifest))
    Path(args.out).write_text(text)
    print(text.split("\n", 1)[0], hashlib.sha256(text.encode()).hexdigest())
