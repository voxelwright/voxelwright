"""Run in headless Blender, see fit.md."""
import json
import math
from pathlib import Path
import sys
import tempfile
import time
import unittest

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fit


def triangle(name, points, location=(0, 0, 0)):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(points, [], [(0, 1, 2)] if points else [])
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    return obj


def _numpy_mesh(name, verts, faces, location=(0, 0, 0)):
    verts = np.asarray(verts, dtype=np.float32)
    faces = np.asarray(faces, dtype=np.int32)
    n_tris = len(faces)
    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(len(verts))
    mesh.vertices.foreach_set("co", verts.ravel())
    mesh.loops.add(n_tris * 3)
    mesh.loops.foreach_set("vertex_index", faces.ravel())
    mesh.polygons.add(n_tris)
    mesh.polygons.foreach_set("loop_start", np.arange(0, n_tris * 3, 3, dtype=np.int32))
    mesh.polygons.foreach_set("loop_total", np.full(n_tris, 3, dtype=np.int32))
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location
    return obj


def _remove_object(obj):
    mesh = obj.data
    bpy.data.objects.remove(obj, do_unlink=True)
    if mesh.users == 0:
        bpy.data.meshes.remove(mesh)


def _grid_patch(nx, ny, x0, x1, y0, y1, z=0.0):
    xs = np.linspace(x0, x1, nx + 1, dtype=np.float32)
    ys = np.linspace(y0, y1, ny + 1, dtype=np.float32)
    gx, gy = np.meshgrid(xs, ys, indexing="ij")
    verts = np.stack([gx.ravel(), gy.ravel(), np.full(gx.size, z, dtype=np.float32)], axis=1)
    i = np.arange(nx, dtype=np.int32)[:, None]
    j = np.arange(ny, dtype=np.int32)[None, :]
    v00 = (i * (ny + 1) + j).ravel()
    v10 = ((i + 1) * (ny + 1) + j).ravel()
    v01 = (i * (ny + 1) + (j + 1)).ravel()
    v11 = ((i + 1) * (ny + 1) + (j + 1)).ravel()
    t1 = np.stack([v00, v10, v11], axis=1)
    t2 = np.stack([v00, v11, v01], axis=1)
    return verts, np.concatenate([t1, t2], axis=0)


def _cylinder_shell(n_theta, n_z, radius, width, center):
    thetas = np.linspace(0.0, 2.0 * math.pi, n_theta, endpoint=False, dtype=np.float32)
    ys = np.linspace(-width * 0.5, width * 0.5, n_z + 1, dtype=np.float32)
    th, yy = np.meshgrid(thetas, ys, indexing="ij")
    cx, cy, cz = center
    vx = cx + radius * np.cos(th)
    vy = cy + yy
    vz = cz + radius * np.sin(th)
    verts = np.stack([vx.ravel(), vy.ravel(), vz.ravel()], axis=1)
    i = np.arange(n_theta, dtype=np.int32)[:, None]
    i_next = ((i + 1) % n_theta)
    j = np.arange(n_z, dtype=np.int32)[None, :]
    stride = n_z + 1
    v00 = (i * stride + j).ravel()
    v10 = (i_next * stride + j).ravel()
    v01 = (i * stride + (j + 1)).ravel()
    v11 = (i_next * stride + (j + 1)).ravel()
    t1 = np.stack([v00, v10, v11], axis=1)
    t2 = np.stack([v00, v11, v01], axis=1)
    return verts, np.concatenate([t1, t2], axis=0)


def _random_mesh(rng, n_tris, center, spread=0.25, tri_scale=0.08):
    centers = rng.uniform(-spread, spread, size=(n_tris, 1, 3)) + np.asarray(center, dtype=np.float64)
    # Build guaranteed non-degenerate random triangles via two orthogonal-ish edges.
    e1 = rng.normal(size=(n_tris, 3))
    e1 /= np.linalg.norm(e1, axis=1, keepdims=True).clip(1e-3)
    e2 = rng.normal(size=(n_tris, 3))
    e2 -= (e2 * e1).sum(axis=1, keepdims=True) * e1
    e2_norm = np.linalg.norm(e2, axis=1, keepdims=True)
    bad = e2_norm[:, 0] < 1e-3
    if bad.any():
        e2[bad] = np.roll(e1[bad], 1, axis=1)
        e2[bad] -= (e2[bad] * e1[bad]).sum(axis=1, keepdims=True) * e1[bad]
        e2_norm = np.linalg.norm(e2, axis=1, keepdims=True)
    e2 /= e2_norm
    s1 = rng.uniform(0.25 * tri_scale, tri_scale, size=(n_tris, 1))
    s2 = rng.uniform(0.25 * tri_scale, tri_scale, size=(n_tris, 1))
    v0 = centers[:, 0]
    v1 = v0 + e1 * s1
    v2 = v0 + e2 * s2
    verts = np.stack([v0, v1, v2], axis=1).reshape(-1, 3).astype(np.float32)
    faces = np.arange(n_tris * 3, dtype=np.int32).reshape(n_tris, 3)
    return verts, faces


def _point_to_mesh_distance(point, triangles):
    pt = np.broadcast_to(np.asarray(point, dtype=np.float64), (len(triangles), 3, 3))
    d2, _ = fit._closest(pt, triangles)
    return math.sqrt(float(d2.min()))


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


class FitNear(unittest.TestCase):
    def add_mesh(self, name, verts, faces, location=(0, 0, 0)):
        obj = _numpy_mesh(name, verts, faces, location)
        self.addCleanup(_remove_object, obj)
        return obj

    def add_tri(self, name, points, location=(0, 0, 0)):
        obj = triangle(name, points, location)
        self.addCleanup(_remove_object, obj)
        return obj

    def run_pairs(self, pairs):
        with tempfile.TemporaryDirectory() as out:
            report = fit.run({"pairs": pairs}, Path(out))
        json.dumps(report, allow_nan=False)
        return report

    def test_near_invalid_and_legacy_shape(self):
        self.add_tri("NearValidA", [(0, 0, 0), (1, 0, 0), (0, 1, 0)])
        self.add_tri("NearValidB", [(0, 0, 0.5), (1, 0, 0.5), (0, 1, 0.5)])
        bpy.context.view_layer.update()

        legacy = self.run_pairs([dict(a="NearValidA", b="NearValidB")])
        self.assertEqual(set(legacy), {"issues", "measurements"})

        for bad in (-1, -1e-9, "bad", float("nan"), float("inf"), float("-inf"), True, None):
            with self.subTest(near_m=bad), self.assertRaises(ValueError):
                self.run_pairs([dict(a="NearValidA", b="NearValidB", near_m=bad)])

    def test_near_thin_coplanar_and_mid_sweep_with_swap(self):
        # 1) Thin triangle contact in both orders (swap=False and swap=True).
        thin = self.add_tri("NearThin", [])
        thin.data.from_pydata([(0, 0, 0), (1, 0, 0), (.5, .001, 0),
                               (0, 0, -.0001), (1, 0, -.0001), (0, 1, -.0001)],
                              [], [(0, 1, 2), (3, 4, 5)])
        self.add_tri("NearTip", [(.4, .0004, 0), (.4, .0004, .0001), (.4001, .0004, .0001)])
        bpy.context.view_layer.update()
        for a, b in [("NearTip", "NearThin"), ("NearThin", "NearTip")]:
            ref = self.run_pairs([dict(a=a, b=b)])
            got = self.run_pairs([dict(a=a, b=b, near_m=0.001)])
            self.assertEqual(got["issues"], ref["issues"])
            self.assertEqual(len(got["measurements"]), 1)
            m, r = got["measurements"][0], ref["measurements"][0]
            self.assertEqual((m["intersections"], m["distance_m"]), (1, 0.0))
            self.assertLessEqual(np.linalg.norm(np.array(m["location_m"]) - np.array(r["location_m"])), 1e-10)

        # 2) Coplanar contact + evaluated modifier gap (Solidify gives Tab > 1 tri vs Floor 1 tri -> swap=True).
        self.add_tri("NearFloor", [(-2, -2, 0), (2, -2, 0), (0, 2, 0)])
        tab = self.add_tri("NearTab", [(0, 0, 0), (0.1, 0, 0), (0, 0.1, 0)], (0, 0, 0.025))
        tab.scale.z = 2
        tab.modifiers.new("Backing", 'SOLIDIFY').thickness = 0.01
        self.add_tri("NearPlate", [(-2, 2, 0), (2, 2, 0), (0, -2, 0)])
        bpy.context.view_layer.update()

        ref_gap = self.run_pairs([dict(a="NearTab", b="NearFloor", clearance_m=0.004)])
        got_gap = self.run_pairs([dict(a="NearTab", b="NearFloor", clearance_m=0.004, near_m=0.01)])
        self.assertEqual(got_gap["issues"], [])
        self.assertEqual(len(got_gap["measurements"]), 1)
        self.assertAlmostEqual(got_gap["measurements"][0]["distance_m"], 0.005)
        self.assertAlmostEqual(
            got_gap["measurements"][0]["distance_m"],
            ref_gap["measurements"][0]["distance_m"],
            delta=1e-12,
        )
        self.assertLessEqual(
            np.linalg.norm(
                np.array(got_gap["measurements"][0]["location_m"])
                - np.array(ref_gap["measurements"][0]["location_m"])
            ),
            1e-10,
        )

        got_cop = self.run_pairs([dict(a="NearFloor", b="NearPlate", near_m=0.001)])
        self.assertEqual(len(got_cop["issues"]), 1)
        self.assertEqual((got_cop["measurements"][0]["intersections"], got_cop["measurements"][0]["distance_m"]), (1, 0.0))

        # 3) Mid-sweep rotation & translation with swap=True (dense moving blade vs 1-tri Stop/Top).
        # Build a 32-tri dense blade around (2, 1, 0) plus a clear handle.
        bv, bf = _grid_patch(4, 4, -0.05, 0.05, -0.05, 0.05, z=0.0)
        # Stand the patch vertically in X-Z so it sweeps through Stop and Top cleanly.
        bv_vert = np.stack([bv[:, 0], bv[:, 2], bv[:, 1] * 2.0], axis=1)
        blade = self.add_mesh("NearDenseBlade", bv_vert, bf, (2, 1, 0))
        plate = [(-0.4, -0.4, 0), (0.4, -0.4, 0), (0, 0.4, 0)]
        self.add_tri("NearStop", plate, (1, 2, 0))
        self.add_tri("NearTop", plate, (2, 1, 1))
        self.add_tri("NearHandle", plate, (2, 1, -3))
        # Also add a near-miss target for world-space location_m check under swap=True (no contact, gap = 0.02 m).
        self.add_tri("NearStopGap", plate, (1, 2, 0.12))
        self.add_tri("NearTopGap", plate, (2, 1, 1.12))
        bpy.context.view_layer.update()
        before = blade.matrix_world.copy()

        for b, motion in (("NearStop", dict(degrees=[0, 180], pivot=[1, 1, 0])),
                          ("NearTop", dict(translation_m=[0, 2]))):
            pair = dict(a=["NearDenseBlade", "NearHandle"], b=b,
                        sweep=dict(axis=[0, 0, 2], samples=3, **motion))
            ref = self.run_pairs([pair])
            got = self.run_pairs([dict(pair, near_m=0.05)])
            self.assertEqual(got["issues"], ref["issues"])
            self.assertEqual(len(got["issues"]), 1)
            self.assertEqual(len(got["measurements"]), 1)
            self.assertEqual(got["measurements"][0]["a"], "NearDenseBlade")
            self.assertEqual(got["measurements"][0]["b"], b)
            self.assertGreaterEqual(got["measurements"][0]["intersections"], 1)
            self.assertEqual(got["measurements"][0]["distance_m"], 0.0)
            self.assertEqual(blade.matrix_world, before)

        # Explicitly verify world-space location_m round-trip on swap=True for both rotation and translation gaps.
        for b, motion in (("NearStopGap", dict(degrees=[0, 180], pivot=[1, 1, 0])),
                          ("NearTopGap", dict(translation_m=[0, 2]))):
            pair = dict(a="NearDenseBlade", b=b, clearance_m=0.05,
                        sweep=dict(axis=[0, 0, 1], samples=3, **motion))
            ref = self.run_pairs([pair])
            got = self.run_pairs([dict(pair, near_m=0.05)])
            self.assertEqual(got["issues"], ref["issues"])
            self.assertEqual(len(got["measurements"]), 1)
            mid_ref = [m for m in ref["measurements"] if m["distance_m"] < 0.05][0]
            mid_got = got["measurements"][0]
            self.assertEqual(mid_got["intersections"], 0)
            self.assertAlmostEqual(mid_got["distance_m"], mid_ref["distance_m"], places=12)
            self.assertLessEqual(
                np.linalg.norm(np.array(mid_got["location_m"]) - np.array(mid_ref["location_m"])),
                1e-10,
            )

    def test_near_random_equivalence_oracle_200_scenes(self):
        rng = np.random.default_rng(2223)
        swap_true_count = 0
        swap_false_count = 0
        near_rows_checked = 0
        contact_rows_checked = 0
        pruned_poses_checked = 0

        for scene in range(200):
            multi = (scene % 5 == 0)
            force_swap = (scene % 2 == 1)
            if force_swap:
                na = int(rng.integers(150, 501))
                nb = int(rng.integers(50, na))
                swap_true_count += 1
            else:
                nb = int(rng.integers(150, 501))
                na = int(rng.integers(50, nb + 1))
                swap_false_count += 1

            # Engineer separation so gaps straddle r (contacts, near gaps, boundary, far).
            r_choice = float(rng.choice([0.0, 0.005, 0.02, 0.06, 0.15]))
            clearance = float(rng.choice([0.0, 0.01, 0.04]))
            r_eff = max(r_choice, clearance, fit.CONTACT_M)

            direction = rng.normal(size=3)
            direction /= np.linalg.norm(direction)
            mode = scene % 4
            if mode == 0:
                offset = direction * rng.uniform(0.0, 0.25)  # likely contact / close
            elif mode == 1:
                offset = direction * rng.uniform(0.35, 0.55)  # straddling gap
            elif mode == 2:
                offset = direction * (0.45 + r_eff * rng.uniform(0.5, 1.5))
            else:
                offset = direction * (0.7 + r_eff * 2.0)  # likely clear

            base_center = rng.uniform(-2.0, 2.0, size=3)
            created = []
            try:
                if multi:
                    na1 = na // 2
                    na2 = na - na1
                    nb1 = nb // 2
                    nb2 = nb - nb1
                    a_names = [f"OrA0_{scene}", f"OrA1_{scene}"]
                    b_names = [f"OrB0_{scene}", f"OrB1_{scene}"]
                    for nm, cnt, jitter in ((a_names[0], na1, -0.05), (a_names[1], na2, 0.05)):
                        v, f = _random_mesh(rng, cnt, base_center + jitter * direction)
                        created.append(_numpy_mesh(nm, v, f))
                    for nm, cnt, jitter in ((b_names[0], nb1, -0.05), (b_names[1], nb2, 0.05)):
                        v, f = _random_mesh(rng, cnt, base_center + offset + jitter * direction)
                        created.append(_numpy_mesh(nm, v, f))
                else:
                    a_names = [f"OrA_{scene}"]
                    b_names = [f"OrB_{scene}"]
                    va, fa = _random_mesh(rng, na, base_center)
                    vb, fb = _random_mesh(rng, nb, base_center + offset)
                    created.append(_numpy_mesh(a_names[0], va, fa))
                    created.append(_numpy_mesh(b_names[0], vb, fb))

                bpy.context.view_layer.update()
                pair = dict(a=a_names if multi else a_names[0],
                            b=b_names if multi else b_names[0],
                            clearance_m=clearance)
                motion_kind = scene % 3
                if motion_kind == 1:
                    axis = rng.normal(size=3)
                    pivot = (base_center + rng.uniform(-0.5, 0.5, size=3)).tolist()
                    deg = float(rng.uniform(-40.0, 40.0))
                    pair["sweep"] = dict(axis=axis.tolist(), pivot=pivot, degrees=[0.0, deg], samples=3)
                elif motion_kind == 2:
                    axis = rng.normal(size=3)
                    dist_t = float(rng.uniform(-0.25, 0.25))
                    pair["sweep"] = dict(axis=axis.tolist(), translation_m=[0.0, dist_t], samples=3)

                ref = self.run_pairs([pair])
                got = self.run_pairs([dict(pair, near_m=r_choice)])

                # Index reference rows by (pose_key, b, a).
                def pose_key(row):
                    if "degrees" in row:
                        return ("degrees", row["degrees"])
                    if "translation_m" in row:
                        return ("translation_m", row["translation_m"])
                    return ("installed", 0.0)

                ref_map = {(pose_key(m), m["b"], m["a"]): m for m in ref["measurements"]}
                got_map = {(pose_key(m), m["b"], m["a"]): m for m in got["measurements"]}

                # Verify deterministic (b_index, a_index) order within each pose in got["measurements"].
                b_ord = {n: i for i, n in enumerate(b_names)}
                a_ord = {n: i for i, n in enumerate(a_names)}
                by_pose = {}
                for m in got["measurements"]:
                    by_pose.setdefault(pose_key(m), []).append((b_ord[m["b"]], a_ord[m["a"]]))
                for pk, seq in by_pose.items():
                    self.assertEqual(seq, sorted(seq), f"scene {scene} pose {pk} out of order")

                # Check every reference row against near_m output.
                graph = bpy.context.evaluated_depsgraph_get()
                mesh_tris = None
                for key, rm in ref_map.items():
                    is_near = rm["intersections"] > 0 or rm["distance_m"] < r_eff
                    if is_near:
                        self.assertIn(key, got_map, f"scene {scene} missed near row {key}: ref={rm}")
                        gm = got_map[key]
                        self.assertEqual(gm["intersections"], rm["intersections"], f"scene {scene} {key}")
                        self.assertAlmostEqual(gm["distance_m"], rm["distance_m"], delta=1e-12,
                                               msg=f"scene {scene} {key}")
                        near_rows_checked += 1
                        if rm["intersections"] <= 1:
                            err = np.linalg.norm(np.array(gm["location_m"]) - np.array(rm["location_m"]))
                            self.assertLessEqual(err, 1e-10, f"scene {scene} {key} loc err={err}")
                        else:
                            contact_rows_checked += 1
                            # Multiple simultaneous contact witnesses: verify near_m witness lies on both surfaces.
                            if mesh_tris is None:
                                mesh_tris = {n: fit._mesh(n, graph) for n in a_names + b_names}
                            pk_kind, pk_val = key[0]
                            ta = mesh_tris[rm["a"]]
                            if pk_kind == "degrees":
                                sw = pair["sweep"]
                                ax = np.array(sw["axis"], float)
                                ax /= np.linalg.norm(ax)
                                piv = np.array(sw["pivot"], float)
                                R = fit._rotation(ax, pk_val)
                                ta = (ta - piv) @ R.T + piv
                            elif pk_kind == "translation_m":
                                sw = pair["sweep"]
                                ax = np.array(sw["axis"], float)
                                ax /= np.linalg.norm(ax)
                                ta = ta + pk_val * ax
                            tb = mesh_tris[rm["b"]]
                            da = _point_to_mesh_distance(gm["location_m"], ta)
                            db = _point_to_mesh_distance(gm["location_m"], tb)
                            self.assertLessEqual(da, fit.CONTACT_M + 1e-10, f"scene {scene} {key} da={da}")
                            self.assertLessEqual(db, fit.CONTACT_M + 1e-10, f"scene {scene} {key} db={db}")
                    elif rm["distance_m"] > r_eff + 1e-12:
                        self.assertNotIn(key, got_map, f"scene {scene} leaked far row {key}: ref={rm}")

                # Exact issues match (order may differ across poses because legacy loops (b, a, pose)).
                self.assertEqual(sorted(got["issues"]), sorted(ref["issues"]), f"scene {scene} issues mismatch")

                # Summary checks.
                n_poses = pair["sweep"]["samples"] if "sweep" in pair else 1
                self.assertEqual(len(got["summary"]), n_poses)
                for s in got["summary"]:
                    self.assertEqual(s["checked"], len(a_names) * len(b_names))
                    if s["near"] == 0:
                        pruned_poses_checked += 1
                        self.assertAlmostEqual(s["beyond_m"], r_eff, delta=1e-15)
            finally:
                for obj in created:
                    _remove_object(obj)

        self.assertGreater(swap_true_count, 50)
        self.assertGreater(swap_false_count, 50)
        self.assertGreater(near_rows_checked, 50)
        self.assertGreater(contact_rows_checked, 10)
        self.assertGreater(pruned_poses_checked, 50)

    def test_near_oversized_triangle(self):
        # 100,000 small (~2 mm) triangles in [0, 0.5] x [0, 0.4] at z=0.
        sv, sf = _grid_patch(250, 200, 0.0, 0.5, 0.0, 0.4, z=0.0)
        self.assertEqual(len(sf), 100_000)
        self.add_mesh("Small100k", sv, sf)
        # One huge 4 m triangle at z=0.004 (spanning x in [-1, 3], y in [-1, 3]).
        self.add_tri("Huge4m", [(-1.0, -1.0, 0.004), (3.0, -1.0, 0.004), (-1.0, 3.0, 0.004)])
        # Small probe near the 4 m triangle far away from the 100k small cluster (at x=2.0, y=-0.5).
        self.add_tri("FarProbe", [(2.0, -0.5, 0.007), (2.01, -0.5, 0.007), (2.0, -0.49, 0.007)])
        bpy.context.view_layer.update()

        # Verify Grid overflow & bounded cell table directly.
        graph = bpy.context.evaluated_depsgraph_get()
        t_small = fit._mesh("Small100k", graph)
        t_huge = fit._mesh("Huge4m", graph)
        grid = fit.Grid(np.concatenate([t_small, t_huge]), max_cells_per_tri=64)
        self.assertEqual(len(grid.overflow), 1)
        self.assertEqual(int(grid.overflow[0]), 100_000)
        self.assertLessEqual(len(grid.keys), 64 * 100_000)

        # Case A: static = [Small100k, Huge4m], query = FarProbe (hits overflow static triangle!).
        rep_a = self.run_pairs([dict(a="FarProbe", b=["Small100k", "Huge4m"], clearance_m=0.005, near_m=0.01)])
        self.assertEqual(len(rep_a["measurements"]), 1)
        self.assertEqual(rep_a["measurements"][0]["b"], "Huge4m")
        self.assertAlmostEqual(rep_a["measurements"][0]["distance_m"], 0.003, places=6)
        self.assertEqual(len(rep_a["issues"]), 1)

        # Case B: static = Small100k, query = Huge4m (oversized query triangle).
        rep_b = self.run_pairs([dict(a="Huge4m", b="Small100k", clearance_m=0.005, near_m=0.01)])
        self.assertEqual(len(rep_b["measurements"]), 1)
        self.assertAlmostEqual(rep_b["measurements"][0]["distance_m"], 0.004, places=6)
        self.assertEqual(len(rep_b["issues"]), 1)

        # Case C: huge 4 m query spanning > query_cell_cap cells triggers direct AABB fallback.
        rep_c = self.run_pairs([dict(a="Huge4m", b="Small100k", clearance_m=0.005, near_m=0.0005)])
        # With r=0.005, min_cell_size=0.01 -> 50x40=2000 <= 4096; test smaller r=0.001 where span > 4096.
        self.assertEqual(len(rep_c["measurements"]), 1)
        self.assertAlmostEqual(rep_c["measurements"][0]["distance_m"], 0.004, places=6)
        grid_small = fit.Grid(t_small, max_cells_per_tri=64)
        qa, sb = grid_small.query(t_huge, 0.005)
        self.assertEqual(grid_small.last_fallback_queries, 1)
        self.assertEqual(len(qa), 100_000)
        self.assertEqual(len(sb), 100_000)

    def test_near_shared_grid_option_f(self):
        # Two doors sharing the exact same {Body, DoorL, DoorR} union with Body larger than each door.
        bv, bf = _grid_patch(5, 4, -1.0, 1.0, -0.5, 0.5, z=0.0)  # 40 tris
        self.add_mesh("OptFBody", bv, bf)
        dlv, dlf = _grid_patch(2, 2, -0.4, 0.4, 0.51, 0.8, z=0.003)  # 8 tris
        dlv[:, 2] += 0.002 * (dlv[:, 0] + 0.4)  # slight tilt for unique closest witness
        self.add_mesh("OptFDoorL", dlv, dlf)
        drv, drf = _grid_patch(2, 2, -0.4, 0.4, -0.8, -0.51, z=0.003)  # 8 tris
        drv[:, 2] += 0.002 * (drv[:, 0] + 0.4)
        self.add_mesh("OptFDoorR", drv, drf)
        bpy.context.view_layer.update()

        pairs = [
            dict(a="OptFDoorL", b=["OptFBody", "OptFDoorR"], clearance_m=0.005,
                 sweep=dict(axis=[0, 0, 1], pivot=[0.4, 0.51, 0.0], degrees=[0, -45], samples=5)),
            dict(a="OptFDoorR", b=["OptFBody", "OptFDoorL"], clearance_m=0.005,
                 sweep=dict(axis=[0, 0, 1], pivot=[0.4, -0.51, 0.0], degrees=[0, 45], samples=5)),
        ]
        ref = self.run_pairs(pairs)
        got = self.run_pairs([dict(p, near_m=0.02) for p in pairs])

        self.assertEqual(got["stats"]["grid_builds"], 1)
        self.assertEqual(got["stats"]["rows_checked"], 20)
        self.assertEqual(sorted(got["issues"]), sorted(ref["issues"]))
        # Verify no self-contact rows exist.
        for m in got["measurements"]:
            self.assertNotEqual(m["a"], m["b"])
        # Verify exact match for every < 0.02 reference row.
        ref_near = {(m["a"], m["b"], m["degrees"]): m for m in ref["measurements"] if m["distance_m"] < 0.02}
        got_near = {(m["a"], m["b"], m["degrees"]): m for m in got["measurements"]}
        self.assertEqual(set(got_near), set(ref_near))
        for k, rm in ref_near.items():
            gm = got_near[k]
            self.assertEqual(gm["intersections"], rm["intersections"])
            self.assertAlmostEqual(gm["distance_m"], rm["distance_m"], delta=1e-12)
            self.assertLessEqual(np.linalg.norm(np.array(gm["location_m"]) - np.array(rm["location_m"])), 1e-10)

    def test_near_stress_regression(self):
        # 200k-tri clustered badge 2 m from a 10-part door (27 poses)
        # + 230k-tri wheel rolling in a 4k-tri arch (25 poses).
        badge_v, badge_f = _grid_patch(400, 250, -0.1, 0.1, 1.9, 2.1, z=0.5)
        self.assertEqual(len(badge_f), 200_000)
        self.add_mesh("StressBadge", badge_v, badge_f)

        door_parts = []
        for idx in range(10):
            dv, df = _grid_patch(5, 2, -0.4 + 0.08 * idx, -0.33 + 0.08 * idx, -0.1, 0.1, z=0.5)
            name = f"StressDoor.{idx}"
            self.add_mesh(name, dv, df)
            door_parts.append(name)

        wheel_center = (3.0, 0.0, 0.35)
        wheel_v, wheel_f = _cylinder_shell(500, 230, 0.32, 0.24, wheel_center)
        self.assertEqual(len(wheel_f), 230_000)
        self.add_mesh("StressWheel", wheel_v, wheel_f)

        arch_v, arch_f = _cylinder_shell(100, 20, 0.36, 0.30, wheel_center)
        self.assertEqual(len(arch_f), 4_000)
        self.add_mesh("StressArch", arch_v, arch_f)
        # Also test a denser 16k-tri arch to verify grid scaling without brute-force fallback.
        arch16_v, arch16_f = _cylinder_shell(200, 40, 0.36, 0.30, wheel_center)
        self.assertEqual(len(arch16_f), 16_000)
        self.add_mesh("StressArch16k", arch16_v, arch16_f)
        bpy.context.view_layer.update()

        pairs = [
            dict(a=door_parts, b="StressBadge", clearance_m=0.002, near_m=0.002,
                 sweep=dict(axis=[0, 0, 1], pivot=[-0.4, 0.0, 0.5], degrees=[0, 65], samples=27)),
            dict(a="StressWheel", b="StressArch", clearance_m=0.005, near_m=0.005,
                 sweep=dict(axis=[0, 1, 0], pivot=list(wheel_center), degrees=[0, 360], samples=25)),
        ]
        t0 = time.perf_counter()
        report = self.run_pairs(pairs)
        elapsed = time.perf_counter() - t0

        self.assertLessEqual(report["stats"]["grid_builds"], 2)
        self.assertEqual(report["stats"]["fallback_queries"], 0)
        self.assertEqual(report["stats"]["candidate_pairs"], 0)
        self.assertEqual(report["issues"], [])
        self.assertEqual(report["measurements"], [])
        self.assertEqual(len(report["summary"]), 52)
        self.assertLess(elapsed, 5.0, f"stress clear took {elapsed:.2f}s")

        # Denser 16k-tri arch against 230k-tri wheel must also stay on the grid with zero fallbacks.
        t16 = time.perf_counter()
        rep16 = self.run_pairs([dict(pairs[1], b="StressArch16k")])
        elapsed16 = time.perf_counter() - t16
        self.assertEqual(rep16["stats"]["grid_builds"], 1)
        self.assertEqual(rep16["stats"]["fallback_queries"], 0)
        self.assertEqual(rep16["stats"]["candidate_pairs"], 0)
        self.assertLess(elapsed16, 5.0, f"16k arch stress took {elapsed16:.2f}s")

        # Verify contact detection also fires on the stress scene when a lug intersects the wheel.
        self.add_tri(
            "StressLug",
            [(3.30, -0.02, 0.35), (3.34, -0.02, 0.35), (3.32, 0.02, 0.35)],
        )
        bpy.context.view_layer.update()
        pairs_hit = [
            pairs[0],
            dict(pairs[1], b=["StressArch", "StressLug"]),
        ]
        t1 = time.perf_counter()
        hit_report = self.run_pairs(pairs_hit)
        elapsed_hit = time.perf_counter() - t1

        self.assertLessEqual(hit_report["stats"]["grid_builds"], 2)
        self.assertEqual(hit_report["stats"]["fallback_queries"], 0)
        self.assertGreater(len(hit_report["issues"]), 0)
        self.assertTrue(any(
            m["a"] == "StressWheel" and m["b"] == "StressLug"
            and m["intersections"] > 0 and m["distance_m"] == 0.0
            for m in hit_report["measurements"]
        ))
        self.assertLess(elapsed_hit, 5.0, f"stress hit took {elapsed_hit:.2f}s")


if __name__ == "__main__":
    unittest.main(argv=[__file__])
