"""A better mean cannot promote a release that regresses one pinned camera."""

import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from panel_gate import HERE

sys.path.insert(0, str(HERE.parent / "sf"))
from release import encode, generate, restock, shown


class PanelPromotion(unittest.TestCase):
    def test_cars_restock_carries_a_hero_cars_sidecars(self):
        # #712: a baked hero car (the Caliber Interceptor) is drawn from files named beside its record.
        with TemporaryDirectory() as folder:
            root = Path(folder)
            manifest = encode({"cars": {"index": {}, "objects": {}}})
            base = hashlib.sha256(manifest).hexdigest()
            (root / "releases" / base).mkdir(parents=True)
            (root / "releases" / base / "manifest.json").write_bytes(manifest)
            cars = root / "cars"
            cars.mkdir()
            mesh = b"hero mesh"
            name = hashlib.sha256(mesh).hexdigest() + ".hms"
            (cars / name).write_bytes(mesh)
            car = encode({"name": "Caliber Interceptor", "heroMesh": {"url": name, "sha256": name[:64], "byteLength": len(mesh)}})
            (cars / "patrol.json").write_bytes(car)
            row = dict(id="patrol", path="patrol.json", sha256=hashlib.sha256(car).hexdigest(), bytes=len(car))
            (cars / "index.json").write_bytes(encode(dict(version=1, cars=[row])))
            digest = restock(root, cars=cars, base=base)
            staged = root / "releases" / digest
            objects = json.loads((staged / "manifest.json").read_text())["cars"]["objects"]
            self.assertEqual(objects[name]["path"], "cars/" + name)
            self.assertEqual((staged / "cars" / name).read_bytes(), mesh)
            # A sidecar whose bytes are not its name is refused.
            (cars / name).write_bytes(b"changed")
            with self.assertRaises(ValueError):
                restock(root, cars=cars, base=base)

    def test_landing_restock_leaves_shared_far_library_intact(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            original = root / "shared" / "landing" / "1_2.far"
            original.parent.mkdir(parents=True)
            original.write_bytes(b"old faces")
            manifest = encode({"far": {"tiles": {"1_2": [None, None, None]}}})
            base = hashlib.sha256(manifest).hexdigest()
            old = root / "releases" / base
            old.mkdir(parents=True)
            (old / "manifest.json").write_bytes(manifest)
            (old / "far").symlink_to("../../shared")
            cut = root / "cut"
            path = "far/landing/1_2.far"
            (cut / path).parent.mkdir(parents=True)
            body = b"new faces"
            (cut / path).write_bytes(body)
            row = dict(path=path, sha256=hashlib.sha256(body).hexdigest(), bytes=len(body))
            of = lambda *tile: (cut / "landing.json").write_bytes(encode(dict(version=1, of=shown({"1_2": tile}), eye=[0, 0, 0], tiles={"1_2": row})))
            of(None, None, None)
            digest = restock(root, landing=cut, base=base)
            self.assertEqual((root / "releases" / digest / path).read_bytes(), body)
            self.assertEqual((old / path).read_bytes(), b"old faces")
            # Faces of another city's tiles are not this one's first view (#2844).
            of(None, dict(sha256="0" * 64), None)
            with self.assertRaisesRegex(ValueError, "cut from other far tiles"):
                restock(root, landing=cut, base=base)
            # A tile the cut has nothing of can stand in front of what it has.
            far = {"version": 1, "size": 5000, "bands": [4, 1, 0], "lods": [16], "tiles": {"1_2": [None, None, None], "1_3": [None, None, None]}}
            manifest = encode({"far": {**far, "landing": dict(version=1, eye=[0, 0, 0], tiles={"1_2": row})}})
            base = hashlib.sha256(manifest).hexdigest()
            (root / "releases" / base).mkdir()
            (root / "releases" / base / "manifest.json").write_bytes(manifest)
            path = root / "far/0/1_3.far"
            path.parent.mkdir(parents=True)
            path.write_bytes(body)
            (root / "far.json").write_bytes(encode({**far, "tiles": {"1_3": [{**row, "path": "far/0/1_3.far"}, None, None]}}))
            digest = restock(root, far=root / "far.json", base=base)
            self.assertNotIn("landing", json.loads((root / "releases" / digest / "manifest.json").read_text())["far"])

    def test_far_restock_carries_the_landmarks_only_tiles(self):
        # Without them page/far.ts hands the Golden Gate's Marin tiles over and their ground is drawn as sea (#60).
        with TemporaryDirectory() as folder:
            root = Path(folder)
            far = {"version": 1, "size": 5000, "bands": [4, 1, 0], "lods": [16],
                   "tiles": {k: [None, None, None] for k in ("91_125", "91_126")},
                   "landmarks": ["91_126"]}
            manifest = encode({"far": {**far, "credit": "original survey"}, "credits": ["street data", "original survey"]})
            base = hashlib.sha256(manifest).hexdigest()
            old = root / "releases" / base
            old.mkdir(parents=True)
            (old / "manifest.json").write_bytes(manifest)
            packed = root / "packed"
            path = "far/0/91_125.far"
            (packed / path).parent.mkdir(parents=True)
            body = b"bridge faces"
            (packed / path).write_bytes(body)
            row = dict(path=path, sha256=hashlib.sha256(body).hexdigest(), bytes=len(body))
            (packed / "far.json").write_bytes(encode({**far, "tiles": {"91_125": [row, None, None]}, "landmarks": ["91_125"], "credit": "original survey; OSM inland water"}))
            digest = restock(root, far=packed / "far.json", base=base)
            staged = json.loads((root / "releases" / digest / "manifest.json").read_text())
            self.assertEqual(staged["far"]["landmarks"], ["91_125", "91_126"])
            self.assertEqual(staged["far"]["tiles"]["91_125"][0], row)
            self.assertEqual(staged["credits"], ["street data", "original survey; OSM inland water"])
            self.assertEqual(staged["far"]["credit"], "original survey; OSM inland water")
            # Repacking identical old bands alongside a new key cannot turn a known bridge into surveyed ground.
            legacy = {k: v for k, v in far.items() if k != "landmarks"}
            legacy["credit"] = "older survey"
            (packed / "far.json").write_bytes(encode({**legacy, "tiles": {"91_125": [row, None, None]}}))
            same = restock(root, far=packed / "far.json", base=digest)
            kept = json.loads((root / "releases" / same / "manifest.json").read_text())
            self.assertEqual(kept["far"]["landmarks"], ["91_125", "91_126"])
            # A later survey replaces the bridge-only tile with real ground. The other key was never restocked.
            (packed / path).write_bytes(b"survey ground")
            row.update(sha256=hashlib.sha256(b"survey ground").hexdigest(), bytes=len(b"survey ground"))
            grounded = {k: v for k, v in far.items() if k != "landmarks"}
            (packed / "far.json").write_bytes(encode({**grounded, "tiles": {"91_125": [row, None, None]}}))
            next_digest = restock(root, far=packed / "far.json", base=digest)
            changed = json.loads((root / "releases" / next_digest / "manifest.json").read_text())
            self.assertEqual(changed["far"]["landmarks"], ["91_126"])

    def test_partial_restock_replaces_only_the_supplied_ground_coverage(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            spec = dict(version=1, size=5000, bands=[4, 1, 0], lods=[16])
            keys = {k: [None, None, None] for k in ("91_125", "97_131", "98_131")}
            path = "far/0/91_125.far"
            body = b"packed faces"
            (root / path).parent.mkdir(parents=True)
            (root / path).write_bytes(body)
            keys["91_125"][0] = dict(path=path, bytes=len(body), sha256=hashlib.sha256(body).hexdigest())
            far = {**spec, "tiles": keys, "ground": ["97_131", "98_131"], "landmarks": ["91_125"]}
            manifest = encode({"far": far})
            base = hashlib.sha256(manifest).hexdigest()
            old = root / "releases" / base
            old.mkdir(parents=True)
            (old / "manifest.json").write_bytes(manifest)
            incoming = root / "far.json"
            replacement = {**spec, "tiles": {k: keys[k] for k in ("91_125", "97_131")}}
            incoming.write_bytes(encode({**replacement, "ground": ["91_125"]}))
            digest = restock(root, far=incoming, base=base)
            result = json.loads((root / "releases" / digest / "manifest.json").read_bytes())["far"]
            self.assertEqual(result["ground"], ["91_125", "98_131"])
            self.assertNotIn("91_125", result.get("landmarks", []))
            incoming.write_bytes(encode({**replacement, "ground": ["90_125"]}))
            with self.assertRaisesRegex(ValueError, "ground"):
                restock(root, far=incoming, base=base)

    def test_a_generated_city_goes_in_whole(self):
        # Near, coarse and far show one city, or the release is refused (#2844).
        with TemporaryDirectory() as folder:
            root = Path(folder)
            digest = lambda body: hashlib.sha256(body).hexdigest()

            def put(at, path, body):
                (at / path).parent.mkdir(parents=True, exist_ok=True)
                (at / path).write_bytes(body)
                return dict(path=path, sha256=digest(body), bytes=len(body))

            library = root / "library"  # an older release shares its tiles with others
            level = lambda n, *keys: dict(level=n, size=2500, tiles={k: put(library, f"tiles/{n}/{k}.bay", f"old {n} {k}".encode()) for k in keys})
            old = root / "releases" / "old"
            far = dict(version=1, size=5000, bands=[4, 1, 0], lods=[16], ground=["1_2", "1_3"],
                       tiles={k: [put(old, f"far/0/{k}.far", f"old far {k}".encode()), None, None] for k in ("1_2", "1_3")},
                       landing=dict(version=1, eye=[0, 0, 0], tiles={"1_2": put(old, "far/landing/1_2.far", b"old cut")}))
            survey = dict(levels=[level(0, "0_0"), level(1, "0_0", "0_1"), level(2, "0_0")], far=far, credits=["survey \u2014 1"])
            # The ground's own baker wrote the survey's manifest, and spells a dash its way: the bytes are what is pinned.
            written = json.dumps(survey, sort_keys=True).encode()
            base = digest(written)
            old = old.rename(root / "releases" / base)
            (old / "manifest.json").write_bytes(written)
            (old / "tiles").symlink_to("../../library/tiles")

            baked = root / "baked"
            pack = b"HSE1 a house for every building"
            put(baked, "city.hse", pack)
            told = dict(version=1, whole=True, survey=base, sha256=digest(pack), houses=9, buildings=8)
            note = lambda **other: (baked / "city.json").write_bytes(encode({**told, **other}))
            # A baker lists every tile and writes the ones it changed.
            tiles = {**far["tiles"], "1_2": [put(baked, "far/0/1_2.far", b"new far"), None, None]}
            faces = {**{k: v for k, v in far.items() if k != "landing"}, "tiles": tiles, "houses": digest(pack)}
            (baked / "far.json").write_bytes(encode(faces))
            near = json.loads(encode(survey))["levels"][1:]
            near[0]["tiles"]["0_1"] = put(baked, "tiles/1/0_1.bay", b"new coarse")
            coarse = lambda sha: (baked / "coarse.json").write_bytes(encode(dict(version=1, levels=near, houses=sha)))
            coarse(digest(pack))
            whole = dict(houses=baked / "city.hse", far=baked / "far.json", coarse=baked, base=base)

            for other, why in ((dict(whole=False), "whole city"), (dict(sha256="0" * 64), "whole city"), (dict(survey="0" * 64), "survey")):
                note(**other)
                with self.assertRaisesRegex(ValueError, why):
                    restock(root, **whole)
            note()
            for left in ("far", "coarse"):
                with self.assertRaisesRegex(ValueError, "--far and --coarse"):
                    restock(root, **{**whole, left: None})
            coarse("0" * 64)
            with self.assertRaisesRegex(ValueError, "other buildings"):
                restock(root, **whole)
            with self.assertRaisesRegex(ValueError, "other buildings"):
                restock(root, far=baked / "far.json", base=base)  # new towers far off, the old ones near
            coarse(digest(pack))
            (baked / "far.json").write_bytes(encode({**faces, "tiles": {"1_2": tiles["1_2"]}}))
            with self.assertRaisesRegex(ValueError, "a part of the far model"):
                restock(root, **whole)
            (baked / "far.json").write_bytes(encode(faces))

            first = restock(root, **whole)
            made = json.loads((root / "releases" / first / "manifest.json").read_text())
            self.assertEqual(made["houses"], dict(path="houses/city.hse", sha256=digest(pack), bytes=len(pack), whole=True, survey=base, houses=9, buildings=8))
            self.assertEqual((made["far"]["tiles"], made["levels"][1:], made["levels"][0]), (tiles, near, survey["levels"][0]))
            self.assertNotIn("houses", made["far"])
            self.assertNotIn("landing", made["far"])  # it was cut from the old faces
            self.assertFalse((root / "releases" / first / "far/landing").exists())
            self.assertIn("Dead.rabbit", made["credits"][-1] + made["credits"][-2])
            for row in [made["houses"], *(r for v in made["levels"] for r in v["tiles"].values()), *(b[0] for b in tiles.values())]:
                self.assertEqual(digest((root / "releases" / first / row["path"]).read_bytes()), row["sha256"])
            self.assertEqual((library / "tiles/1/0_1.bay").read_bytes(), b"old 1 0_1")

            # Baked again from the same survey, it takes the first one's place, down to a tile that is the survey's again.
            pack = b"HSE1 better houses"
            put(baked, "city.hse", pack)
            note(sha256=digest(pack))
            (baked / "far/0/1_2.far").unlink()
            (baked / "far.json").write_bytes(encode({**faces, "tiles": far["tiles"], "houses": digest(pack)}))
            coarse(digest(pack))
            # (Its folder of buildings may be a link to one that others share.)
            shared = root / "library/houses"
            (root / "releases" / first / "houses").rename(shared)
            (root / "releases" / first / "houses").symlink_to("../../library/houses")
            again = root / "releases" / restock(root, **{**whole, "base": first})
            self.assertEqual((shared / "city.hse").read_bytes(), b"HSE1 a house for every building")
            self.assertEqual((again / "far/0/1_2.far").read_bytes(), b"old far 1_2")
            self.assertEqual((again / "houses/city.hse").read_bytes(), pack)
            self.assertEqual(json.loads((again / "manifest.json").read_text())["houses"]["survey"], base)
            # An old far tile would put an old tower back.
            (baked / "far.json").write_bytes(encode({k: v for k, v in faces.items() if k != "houses"}))
            with self.assertRaisesRegex(ValueError, "other buildings"):
                restock(root, far=baked / "far.json", base=again.name)

    def test_one_lower_view_or_an_unscored_core_preserves_the_pin(self):
        scores = json.loads((HERE / "panel-floors.json").read_text())
        with TemporaryDirectory() as folder:
            root = Path(folder)
            tiles = root / "packs/tiles"
            tiles.mkdir(parents=True)
            (tiles / "index.json").write_text(
                json.dumps(dict(levels=[], tiles=[], sea=[], squares=[]))
            )
            (root / "state.json").write_text('{"done":{}}')
            core = root / "core.wasm"
            core.write_bytes(b"test renderer")
            out = root / "sf"
            (root / "far.json").write_text(json.dumps(dict(version=1, size=5000, bands=[4, 1, 0], tiles={}, houses="0" * 64)))
            with self.assertRaisesRegex(ValueError, "generated buildings"):
                generate(root, out, far_index=root / "far.json")
            digest = generate(root, out)
            pointer = out / "current.json"
            self.assertFalse(pointer.exists())
            panel = root / "panel.json"
            data = dict(
                release=digest,
                previousRelease=None,
                scores=scores,
                coreSha256=hashlib.sha256(core.read_bytes()).hexdigest(),
                panelSpecSha256=hashlib.sha256(
                    (HERE / "neighbourhoods.json").read_bytes()
                ).hexdigest(),
            )
            panel.write_text(json.dumps(data))
            generate(root, out, panel=panel, core=core)
            original = pointer.read_bytes()
            data["previousRelease"] = digest
            for view in (0, 1):
                with self.subTest(view=view):
                    old = scores["Dogpatch"][view]
                    scores["Dogpatch"][view] = old - 0.5
                    panel.write_text(json.dumps(data))
                    with self.assertRaisesRegex(ValueError, "Dogpatch"):
                        generate(root, out, panel=panel, core=core)
                    self.assertEqual(pointer.read_bytes(), original)
                    scores["Dogpatch"][view] = old
            panel.write_text(json.dumps(data))
            core.write_bytes(b"new renderer")
            with self.assertRaisesRegex(ValueError, "coreSha256"):
                generate(root, out, panel=panel, core=core)
            self.assertEqual(pointer.read_bytes(), original)


class PixelGate(unittest.TestCase):
    """Synthetic pictures only: no reference photograph enters the repository."""

    def street(self, folder, name, posts=0):
        import numpy as np
        from PIL import Image

        rgb = np.zeros((540, 960, 3), np.uint8)
        rgb[:300] = (90, 140, 210)  # sky
        rgb[300:] = (120, 115, 105)  # walls and street
        for k in range(posts):
            x = 80 + 110 * k
            rgb[120:300, x : x + 6] = (150, 140, 120)
        path = Path(folder) / name
        Image.fromarray(rgb).save(path)
        return path

    def inspect(self, folder, render, photo, view=0, reply=None):
        import panel_gate
        import render_checks

        refs = Path(folder) / "refs"
        refs.mkdir(exist_ok=True)
        place = "Nob Hill"
        (refs / (place + ("" if view == 0 else " 100 m") + ".jpg")).write_bytes(photo.read_bytes())
        with patch.object(panel_gate, "REFERENCES", refs), patch.object(render_checks.subprocess, "run", side_effect=reply or OSError("no model here")):
            return panel_gate.inspect(place, view, render, Path(folder) / "cache", judge=reply is not None)

    def test_pillars_with_no_counterpart_fail_and_a_clean_street_passes(self):
        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            bad = self.inspect(folder, self.street(folder, "posts.png", posts=6), photo)
            self.assertFalse(bad["passed"])
            self.assertEqual(bad["checks"]["pillars"]["excess"], 6)
            good = self.inspect(folder, self.street(folder, "clean.png"), photo)
            self.assertTrue(good["passed"], good["defects"])

    def test_a_street_shaded_navy_fails_and_one_shaded_grey_passes(self):
        import numpy as np
        from PIL import Image

        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            for colour, passes in (((45, 58, 92), False), ((62, 64, 66), True)):
                with self.subTest(colour=colour):
                    rgb = np.asarray(Image.open(self.street(folder, "shade.png"))).copy()
                    rgb[320:420, 100:860] = colour  # a shadow across the road
                    path = Path(folder) / f"shade-{passes}.png"
                    Image.fromarray(rgb).save(path)
                    record = self.inspect(folder, path, photo)
                    self.assertEqual(record["passed"], passes, record["defects"])
                    self.assertEqual(record["checks"]["shade"]["render"], colour[2] - colour[0])

    def test_a_judge_naming_battlements_twice_fails_the_view(self):
        from types import SimpleNamespace

        answer = json.dumps(dict(result=json.dumps(dict(defects=[dict(name="battlements", clear=True, where="roofs")], notes="")), is_error=False))
        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            record = self.inspect(folder, self.street(folder, "clean.png"), photo,
                                  reply=lambda *a, **k: SimpleNamespace(stdout=answer, stderr="", returncode=0))
            self.assertEqual(record["defects"], ["judge: battlements (roofs)"])

    def test_a_judge_that_cannot_answer_fails_the_view(self):
        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            record = self.inspect(folder, self.street(folder, "clean.png"), photo, reply=OSError("offline"))
            self.assertFalse(record["passed"])
            self.assertIn("judge", record["defects"][0])

    def test_a_judge_naming_a_clear_defect_fails_the_view(self):
        from types import SimpleNamespace

        answer = json.dumps(dict(result=json.dumps(dict(defects=[dict(name="banding", clear=True, where="left walls")], notes="")), is_error=False))
        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            record = self.inspect(folder, self.street(folder, "clean.png"), photo,
                                  reply=lambda *a, **k: SimpleNamespace(stdout=answer, stderr="", returncode=0))
            self.assertFalse(record["passed"])
            self.assertIn("banding", record["defects"][0])

    def test_a_defect_named_once_and_not_again_does_not_fail_the_view(self):
        from types import SimpleNamespace

        said = [dict(defects=[dict(name="pillars", clear=True, where="left")], notes=""), dict(defects=[], notes="")]
        answers = iter(json.dumps(dict(result=json.dumps(x), is_error=False)) for x in said)
        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            record = self.inspect(folder, self.street(folder, "clean.png"), photo,
                                  reply=lambda *a, **k: SimpleNamespace(stdout=next(answers), stderr="", returncode=0))
            self.assertTrue(record["passed"], record["defects"])
            self.assertEqual(len(record["judge"]), 2)

    def test_a_view_from_100_m_says_its_street_checks_do_not_apply(self):
        with TemporaryDirectory() as folder:
            photo = self.street(folder, "photo.png")
            record = self.inspect(folder, self.street(folder, "posts.png", posts=6), photo, view=1)
            self.assertTrue(all(isinstance(v, str) and "not applicable" in v for v in record["checks"].values()))

    def test_a_score_floor_holds_only_where_the_earlier_render_passed(self):
        from panel_gate import check

        floors = json.loads((HERE / "panel-floors.json").read_text())
        lower = {k: [max(v[0] - 1, 0), v[1]] for k, v in floors.items()}
        self.assertEqual(check(lower, floors, judged=set()), 32)
        with self.assertRaisesRegex(ValueError, "Dogpatch street"):
            check(lower, floors, judged={("Dogpatch", 0)})
        with self.assertRaisesRegex(ValueError, "regression"):
            check(lower, floors)


class Acceptance(unittest.TestCase):
    """accept() with the gate stubbed: scores optional, carried, and a floor that survives carrying."""

    def test_scored_then_carried_then_lower_is_refused_and_receipts_verify(self):
        import city_panel
        from full_run import save

        floors = json.loads((HERE / "panel-floors.json").read_text())
        with TemporaryDirectory() as folder:
            root, pilot = Path(folder) / "root", Path(folder) / "pilot"
            (root / "pending/shots").mkdir(parents=True)
            pilot.mkdir()
            (pilot / "final-scores.json").write_text(json.dumps(floors))
            views = {}
            for place in floors:
                pair = []
                for i in (0, 1):
                    shot = root / "pending/shots" / f"{place}-{i}.png"
                    shot.write_bytes(f"{place} {i}".encode())
                    pair.append(hashlib.sha256(shot.read_bytes()).hexdigest())
                views[place] = pair
            passed = lambda shots, cache: {p: [dict(passed=True), dict(passed=True)] for p in shots}

            def stage(previous):
                e = dict(previous=previous, renderer="r", members={}, seeds={}, views=views, tileFiles={})
                batch = city_panel.fingerprint(e)
                save(root / "pending/evidence.json", dict(e, batch=batch))
                return batch

            with (
                patch.object(city_panel, "PILOT", pilot),
                patch.object(city_panel, "renderer", lambda: "r"),
                patch.object(city_panel, "gate", passed),
                patch.object(city_panel, "bundles", lambda root, members: []),
                patch.object(city_panel, "finish", lambda root, batch: None),
                patch("paint_batch_tiles.measure", lambda *a: {}),
            ):
                a = stage(None)
                city_panel.accept(root, a, floors)
                b = stage(a)
                city_panel.accept(root, b, None)
                receipt = json.loads((root / "accepted" / (b + ".json")).read_text())
                self.assertTrue(receipt["scoresCarried"])
                self.assertEqual(receipt["scores"], floors)
                self.assertEqual(len(receipt["measured"]), 32)
                for batch in (a, b):
                    city_panel.accepted_faces(root / "accepted" / (batch + ".json"))
                c = stage(b)
                lower = {k: [v[0] - 0.5, v[1]] for k, v in floors.items()}
                with self.assertRaisesRegex(ValueError, "regression"):
                    city_panel.accept(root, c, lower)
