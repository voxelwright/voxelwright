"""Run in headless Blender, see fit.md."""
import json
from pathlib import Path
import sys
import tempfile
import unittest

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fit


def triangle(name, points, location=(0, 0, 0)):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(points, [], [(0, 1, 2)] if points else [])
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    return obj


class Fit(unittest.TestCase):
    def check_pair(self, a, b, **options):
        with tempfile.TemporaryDirectory() as out:
            report = fit.run({"pairs": [dict(a=a, b=b, **options)]}, Path(out))
        json.dumps(report, allow_nan=False)
        return report["issues"], report["measurements"]

    def test_skew_edges(self):
        triangle("Rail", [(-1, 0, 0), (1, 0, 0), (0, -1, -1)])
        triangle("Bar", [(0, -1, 0), (0, 1, 0), (1, 0, 1)], (0, 0, 0.002))
        issues, (m,) = self.check_pair("Rail", "Bar", clearance_m=0.0019)
        self.assertEqual(issues, [])
        self.assertAlmostEqual(m["distance_m"], 0.002)
        self.assertEqual([round(x, 6) for x in m["location_m"]], [0, 0, 0.001])
        self.assertTrue(self.check_pair("Bar", "Rail", clearance_m=0.0021)[0])

    def test_evaluated_face_gap_and_coplanar_contact(self):
        triangle("Floor", [(-2, -2, 0), (2, -2, 0), (0, 2, 0)])
        tab = triangle("Tab", [(0, 0, 0), (0.1, 0, 0), (0, 0.1, 0)], (0, 0, 0.025))
        tab.scale.z = 2
        tab.modifiers.new("Backing", 'SOLIDIFY').thickness = 0.01
        issues, (m,) = self.check_pair("Tab", "Floor")
        self.assertEqual(issues, [])
        self.assertAlmostEqual(m["distance_m"], 0.005)
        triangle("Plate", [(-2, 2, 0), (2, 2, 0), (0, -2, 0)])
        issues, (m,) = self.check_pair("Floor", "Plate")
        self.assertEqual((len(issues), m["intersections"], m["distance_m"]), (1, 1, 0))

    def test_assembly_pierces_face_only_mid_sweep(self):
        blade = triangle("Blade", [(-0.1, 0, -0.2), (0.1, 0, -0.2), (0, 0, 0.2)], (2, 1, 0))
        plate = [(-0.4, -0.4, 0), (0.4, -0.4, 0), (0, 0.4, 0)]
        triangle("Stop", plate, (1, 2, 0))
        triangle("Top", plate, (2, 1, 1))
        triangle("Handle", plate, (2, 1, -2))
        bpy.context.view_layer.update()
        before = blade.matrix_world.copy()
        for b, motion in (("Stop", dict(degrees=[0, 180], pivot=[1, 1, 0])),
                          ("Top", dict(translation_m=[0, 2]))):
            issues, rows = self.check_pair(["Blade", "Handle"], b, sweep=dict(axis=[0, 0, 2], samples=3, **motion))
            self.assertEqual([m["intersections"] for m in rows], [0, 1, 0, 0, 0, 0])
            self.assertEqual(len(issues), 1)
            self.assertIn("Blade", issues[0])
            self.assertIn(b, issues[0])
            self.assertEqual(blade.matrix_world, before)

    def test_contact_on_thin_face_in_either_order(self):
        plate = triangle("Thin", [])
        plate.data.from_pydata([(0, 0, 0), (1, 0, 0), (.5, .001, 0),
                                (0, 0, -.0001), (1, 0, -.0001), (0, 1, -.0001)],
                               [], [(0, 1, 2), (3, 4, 5)])
        triangle("Tip", [(.4, .0004, 0), (.4, .0004, .0001), (.4001, .0004, .0001)])
        for a, b in [("Tip", "Thin"), ("Thin", "Tip")]:
            issues, (m,) = self.check_pair(a, b)
            self.assertEqual((len(issues), m["intersections"], m["distance_m"]), (1, 1, 0))

    def test_invalid(self):
        triangle("EmptyMesh", [])
        points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        triangle("Other", points)
        triangle("Disabled", points).hide_viewport = True
        motion = dict(axis=[0, 0, 1], translation_m=[0, 1], samples=3)
        for a, b, options in [
            ("Cube", "Absent", {}), ("Camera", "Cube", {}), ([], "Cube", {}),
            ("Cube", "EmptyMesh", {}), ("Cube", "Disabled", {}), ("Cube", "Cube", {}),
            (["Cube", "Cube"], "Other", {}), ("Cube", "Other", {"clearance_m": -1}),
            ("Cube", "Other", {"sweep": dict(motion, axis=[0, 0, 0])}),
            ("Cube", "Other", {"sweep": dict(motion, samples=1)}),
            ("Cube", "Other", {"sweep": dict(motion, pivot=[0, 0, 0])}),
        ]:
            with self.subTest(a=a, b=b, options=options), self.assertRaises(ValueError):
                self.check_pair(a, b, **options)


if __name__ == "__main__":
    unittest.main(argv=[__file__])
