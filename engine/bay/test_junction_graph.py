"""The junction graph (`junction_graph.junctions`): roads folded to junctions, still connected and much smaller.

A hand-made square checks the folding rules exactly; the six pilot squares in the repository and, where it is staged,
the whole San Francisco release check connectivity and size on real streets. Standard library only:

    uvx pytest engine/bay/test_junction_graph.py
"""

import json
import math
import sys
from collections import defaultdict
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import junction_graph as sg  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
PILOT = ROOT / "engine/sf/pilot-graph"


def released_graphs():
    pin = json.loads((ROOT / "engine/sf/pilot/current.json").read_text())["release"]
    return Path.home() / f".village/engine/bay/450-city-paint/sf/releases/{pin}/graph"


# ── A hand-made square ──

POS = {
    1: (0, 0), 11: (300, 10), 12: (700, -10), 2: (1000, 0), 13: (1500, 0), 3: (2000, 0),
    4: (1000, -1000), 21: (1000, -500), 22: (1000, 500), 5: (1000, 1000), 31: (2000, 1000), 41: (500, -600),
    51: (9000, 9000), 52: (9100, 9000), 53: (9200, 9000), 71: (5000, 0), 72: (5200, 0), 73: (5100, 200),
}
FORBIDDEN = ("100/12/2", "200/2/21")  # no left from eastbound way 100 onto northbound way 200


def road(way, a, b, highway="residential", lanes=1, **extra):
    return {"id": f"{way}/{a}/{b}", "nodes": [a, b], "line": [list(POS[a]), list(POS[b])], "highway": highway,
            "tunnel": "no", "bridge": "no", "layer": "0", "lanes": lanes, "lanesInferred": False, "name": f"way {way}",
            **extra}


def two_way(way, nodes, **kw):
    return [road(way, a, b, **kw) for a, b in zip(nodes, nodes[1:])] + [road(way, b, a, **kw) for a, b in zip(nodes, nodes[1:])]


def fixture(folder):
    roads = two_way(100, [1, 11, 12, 2, 13, 3], highway="secondary")
    roads[0]["lanes"] = 2  # 1 -> 11 is wider: the folded edge keeps the narrowest
    roads += two_way(200, [4, 21, 2, 22, 5])
    roads += [road(300, 3, 31), road(300, 31, 5)]  # one way
    roads += two_way(700, [71, 72, 73, 71])  # a loop with no junction on it
    out = defaultdict(list)
    for r in roads:
        out[r["nodes"][0]].append(r)
    turns = [[f["id"], g["id"]] for f in roads for g in out[f["nodes"][1]]
             if g["nodes"][1] != f["nodes"][0] and (f["id"], g["id"]) != FORBIDDEN]
    closed = [{"id": f"400/{a}/{b}", "nodes": [a, b], "line": [list(POS[a]), list(POS[b])], "highway": "tertiary",
               "lanes": 2} for a, b in ((1, 41), (41, 4))]
    plaza = [{"id": f"500/{a}/{b}", "nodes": [a, b], "line": [list(POS[a]), list(POS[b])], "kind": "pedestrian"}
             for a, b in ((51, 52), (52, 53))]
    graph = {"version": 1, "square": "test", "roads": roads, "turns": turns, "closed": closed, "pavements": plaza}
    (folder / "test.json").write_text(json.dumps(graph))


def edges_by_ends(g):
    ids = g["ids"]
    return {(ids[a], ids[b]): e for e, (a, b) in enumerate(zip(g["frm"], g["to"])) if not g["flags"][e] & sg.J_SHORTCUT}


def test_folds_bends_into_edges(tmp_path):
    fixture(tmp_path)
    g = sg.junctions(tmp_path)
    assert sorted(g["ids"]) == [1, 2, 3, 4, 5, 71], "bends fold away; ends, crossings, one-way joins and a loop's opening stay"
    ends = edges_by_ends(g)
    assert set(ends) >= {(1, 2), (2, 1), (2, 3), (3, 2), (4, 2), (2, 4), (2, 5), (5, 2), (3, 5), (71, 71)}
    assert (5, 3) not in ends, "way 300 is one way"
    e = ends[1, 2]
    assert g["length"][e] == round(sum(math.dist(POS[a], POS[b]) for a, b in ((1, 11), (11, 12), (12, 2))))
    assert g["lanes"][e] == 1 and g["cls"][e] == sg.SPEED_CLASS["secondary"]
    assert (g["first_way"][e], g["first_b"][e], g["last_way"][e], g["last_a"][e]) == (100, 11, 100, 12)
    assert g["flags"][ends[3, 5]] & sg.J_ONEWAY and not g["flags"][e] & sg.J_ONEWAY
    start, end = g["point_start"][e], g["point_start"][e + 1]
    assert (g["px"][start], g["pz"][start]) == POS[1] and (g["px"][end - 1], g["pz"][end - 1]) == POS[2]


def test_turn_restrictions_and_shortcuts(tmp_path):
    fixture(tmp_path)
    g = sg.junctions(tmp_path)
    ends = edges_by_ends(g)
    onward = lambda e: set(g["turn_to"][g["turn_start"][e]:g["turn_start"][e + 1]])  # noqa: E731
    assert ends[2, 4] not in onward(ends[1, 2]), "the banned left turn is not a macro turn"
    assert {ends[2, 3], ends[2, 5]} <= onward(ends[1, 2])
    assert ends[2, 1] not in onward(ends[1, 2]), "no U-turn back the way it came"
    shortcuts = [e for e, f in enumerate(g["flags"]) if f & sg.J_SHORTCUT]
    ids = g["ids"]
    assert sorted((ids[g["frm"][e]], ids[g["to"][e]]) for e in shortcuts) == [(1, 4), (4, 1)], "the car-free carriageway"
    assert all(g["flags"][e] & sg.J_CLOSED for e in shortcuts)
    assert 51 not in ids and 53 not in ids, "a plaza no road reaches is dropped"


def test_round_trip(tmp_path):
    fixture(tmp_path)
    g = sg.junctions(tmp_path)
    size = sg.write_junctions(g, tmp_path / "out.vjg")
    back = sg.read_junctions(tmp_path / "out.vjg")
    assert size == (tmp_path / "out.vjg").stat().st_size and size % 8 == 0
    for k in ("ids", "x", "z", "layer", "frm", "to", "length", "lanes", "cls", "flags", "first_way", "first_b",
              "last_way", "last_a", "turn_start", "turn_to", "point_start", "px", "pz", "squares", "segments"):
        assert back[k] == g[k], k


# ── Real streets ──


def strong_core(g):
    """Share of drivable road edges (no shortcuts, no tunnels) in the largest set that can all reach each other."""
    e_count = len(g["frm"])
    ok = [not g["flags"][e] & (sg.J_SHORTCUT | sg.J_TUNNEL) for e in range(e_count)]
    succ = [[f for f in g["turn_to"][g["turn_start"][e]:g["turn_start"][e + 1]] if ok[f]] for e in range(e_count)]
    pred = [[] for _ in range(e_count)]
    for e in range(e_count):
        for f in succ[e]:
            pred[f].append(e)
    order, seen = [], [False] * e_count
    for root in range(e_count):  # Kosaraju, iteratively
        if seen[root] or not ok[root]:
            continue
        seen[root] = True
        stack = [(root, 0)]
        while stack:
            v, i = stack.pop()
            if i < len(succ[v]):
                stack.append((v, i + 1))
                w = succ[v][i]
                if not seen[w]:
                    seen[w] = True
                    stack.append((w, 0))
            else:
                order.append(v)
    comp, best = [-1] * e_count, 0
    for root in reversed(order):
        if comp[root] >= 0:
            continue
        comp[root], todo, size = root, [root], 1
        while todo:
            for w in pred[todo.pop()]:
                if comp[w] < 0:
                    comp[w] = root
                    todo.append(w)
                    size += 1
        best = max(best, size)
    return best / max(1, sum(ok))


def check_real(folder, tmp_path, squares, core_share):
    g = sg.junctions(folder)
    size = sg.write_junctions(g, tmp_path / "city.vjg")
    n, e = len(g["ids"]), len(g["frm"])
    assert g["squares"] == squares
    # Compact: a junction-only graph keeps a fraction of the street graph's nodes and segments, in a few bytes each.
    assert n * 4 < g["nodes"], f"{n} junctions from {g['nodes']} nodes"
    assert e * 3 < g["segments"], f"{e} edges from {g['segments']} segments"
    assert size < g["segments"] * 28, f"{size} bytes for {g['segments']} segments"
    source = sum(p.stat().st_size for p in folder.glob("*.json"))
    assert size * 15 < source, f"{size} bytes against {source} of street graph"
    # Connected: nearly every drivable edge can reach every other with turn restrictions obeyed.
    share = strong_core(g)
    assert share >= core_share, f"core holds {share:.3f} of road edges"
    # Every edge names the street-graph road it starts with, and every turn joins edges that meet.
    first = {f"{g['first_way'][i]}/{g['ids'][g['frm'][i]]}/{g['first_b'][i]}" for i in range(e)}
    roads = set()
    for path in folder.glob("*.json"):
        roads.update(r["id"] for r in json.loads(path.read_text())["roads"])
    road_edges = [i for i in range(e) if not g["flags"][i] & sg.J_SHORTCUT]
    assert all(f"{g['first_way'][i]}/{g['ids'][g['frm'][i]]}/{g['first_b'][i]}" in roads for i in road_edges)
    assert len(first) == e
    for i in range(e):
        for f in g["turn_to"][g["turn_start"][i]:g["turn_start"][i + 1]]:
            assert g["frm"][f] == g["to"][i]
    return g, size


def test_pilot_squares(tmp_path):
    g, size = check_real(PILOT, tmp_path, 6, 0.9)
    print(f"pilot: {len(g['ids'])} junctions, {len(g['frm'])} edges from {g['segments']} segments; {size} bytes")


@pytest.mark.skipif(not released_graphs().is_dir(), reason="the pinned SF release is not staged under ~/.village")
def test_whole_city(tmp_path):
    g, size = check_real(released_graphs(), tmp_path, 155, 0.95)
    print(f"SF: {len(g['ids'])} junctions, {len(g['frm'])} edges from {g['segments']} segments; {size} bytes")
