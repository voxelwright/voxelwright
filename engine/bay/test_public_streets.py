"""Which roads end a walk from a door (#2580)."""

import ast
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import public_streets as ps


def road(highway, line, lanes=1, **levels):
    return {"highway": highway, "line": line, "lanes": lanes, "bridge": "no", "tunnel": "no", "layer": "0", **levels}


def graph(*roads, closed=()):
    return {"square": "a", "roads": list(roads), "closed": list(closed)}


class PublicStreets(unittest.TestCase):
    def test_an_aisle_and_a_ramp_are_not_public(self):
        kinds = ["residential", "service", "motorway_link", "tertiary", "busway", "living_street"]
        text = ps.streets([graph(*(road(k, [[0, i], [9, i]]) for i, k in enumerate(kinds)))])
        self.assertEqual([line.split()[0] for line in text.splitlines()[1:]],
                         ["public", "private", "private", "public", "private", "public"])

    def test_both_directions_and_both_squares_give_one_line(self):
        there, back = road("residential", [[0, 0], [90, 0]]), road("residential", [[90, 0], [0, 0]], 3)
        self.assertEqual(ps.streets([graph(there, back), graph(there)]), "STREETS 1 1\npublic 0 0 90 0 83 133\n")

    def test_a_road_off_the_ground_is_left_out(self):
        text = ps.streets([graph(road("primary", [[0, 0], [9, 0]], bridge="yes"), road("primary", [[0, 0], [9, 0]], tunnel="yes"),
                                 road("motorway", [[0, 0], [9, 0]], layer="1"), closed=[road("tertiary", [[0, 5], [9, 5]])])])
        self.assertEqual(text, "STREETS 1 1\nprivate 0 5 9 5 48 115\n")

    def test_a_closed_road_may_be_private_even_when_its_level_is_known(self):
        street = road("residential", [[0, 0], [10, 0]])
        self.assertEqual(ps.streets([graph(closed=[street])]), "STREETS 1 1\nprivate 0 0 10 0 48 115\n")

    def test_a_road_of_unknown_level_is_not_public(self):
        unknown = {"highway": "tertiary", "line": [[0, 0], [9, 0]], "lanes": 1}
        self.assertEqual(ps.streets([graph(closed=[unknown])]).split()[3], "private")

    def test_the_graph_has_to_be_the_one_of_the_release(self):
        with tempfile.TemporaryDirectory() as folder:
            data = json.dumps(graph()).encode()
            Path(folder, "a.json").write_bytes(data)
            manifest = Path(folder, "manifest.json")
            for sha, ok in [(hashlib.sha256(data).hexdigest(), True), ("0" * 64, False)]:
                manifest.write_text(json.dumps({"graph": {"a": {"path": "a.json", "sha256": sha}}}))
                if ok:
                    self.assertEqual(ps.streets(ps.load(manifest)), "STREETS 1 0\n")
                else:
                    with self.assertRaises(ValueError):
                        ps.streets(ps.load(manifest))

    def test_the_widths_are_those_of_the_ground_bake(self):
        # Read from the source, since the bake itself needs packages that this does not.
        bake = {}
        for name, wanted in [("street_detail.py", ("half_width", "furthest")), ("ground_stage.py", ("SERVICE",))]:
            tree = ast.parse(Path(ps.__file__).with_name(name).read_text())
            tree.body = [n for n in tree.body if getattr(n, "name", None) in wanted
                         or isinstance(n, ast.Assign) and getattr(n.targets[0], "id", None) in wanted]
            exec(compile(tree, name, "exec"), bake)
        self.assertEqual(ps.SERVICE, bake["SERVICE"])
        for lanes in range(1, 9):
            self.assertEqual((ps.half_width(lanes), ps.furthest(lanes)), (bake["half_width"](lanes), bake["furthest"](lanes)))


if __name__ == "__main__":
    unittest.main()
