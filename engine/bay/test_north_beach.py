"""#1437. Set NORTH_BEACH_DIST to check the actual game tiles as well."""

import gzip
import hashlib
import json
import os
import shutil
import struct
import subprocess
import tempfile
import unittest
import zipfile
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from shapely.geometry import LineString, box

import street_detail
from coverage import bounds
from evidence_tile import WALL_BIT
from frontage_segments import Building as SurveyBuilding
from frontage_trial import Segment, decode, encode, fixture
from full_run import digest, save
from north_beach import (
    NAME,
    PLASTER,
    bake,
    checkpoint_source,
    cut_vertices,
    divide,
    edges,
    fit_floors,
    front,
    module_width,
    paint,
    prepare,
    roof_step,
    run,
    sash_edges,
    section,
)
from north_beach_stage import (
    Refit,
    combine,
    outline_key,
    protected,
    remap,
    replace,
    snapshot,
    stage,
    tile_keys,
    tree_digest,
    unpack,
)


class Building(unittest.TestCase):
    def setUp(self):
        self.shape = box(10, 10, 162, 140)
        self.lots = [box(0, 0, 86, 150), box(86, 0, 170, 150)]
        self.grid = np.full((30, 35), 120, np.int16)
        self.grid[:, 17:] = 156
        self.origin = np.zeros(2)
        self.outline = [[10, 10, 3], [162, 10, 0], [162, 140, 0], [10, 140, 4]]

    def parts(self):
        return divide(self.shape, self.lots, self.grid, self.origin, Counter())

    def test_stepped_roofs_split_without_opening_party_walls(self):
        parts = self.parts()
        self.assertEqual(len(parts), 2)
        self.assertTrue(parts[0].union(parts[1]).equals(self.shape))
        self.assertEqual(sorted(section(p, self.grid, self.origin) for p in parts), [120, 156])
        for p in parts:
            vertices = cut_vertices(p, self.outline)
            self.assertEqual(front(vertices)[2], 76)
            shared = [a[2] & 3 for a, b in edges(vertices) if a[0] == b[0] == 86]
            self.assertEqual(shared, [0])

    def test_common_roof_ramp_void_and_narrow_strip_stay_whole(self):
        self.grid[:] = 156
        self.assertEqual(self.parts(), [self.shape])
        self.grid[:] = 120 + np.arange(35) * 4
        self.assertEqual(self.parts(), [self.shape])
        self.grid[:, 17:] = -32768
        self.assertEqual(self.parts(), [self.shape])
        self.grid[:] = 120
        self.grid[:, 7:] = 156
        self.lots = [box(0, 0, 35, 150), box(35, 0, 175, 150)]
        self.assertEqual(self.parts(), [self.shape])

    def test_unfit_child_reverts_the_whole_cut(self):
        # Front at 140 makes the higher child's rise only 16 cells. The
        # parent has a valid entrance and must keep all of its edges.
        stats = Counter()
        sq = SimpleNamespace(h=[0, 0, 0, 0, 10, 21, 0, 0], ground=np.zeros((21, 21)))
        sq.ground[:, 10:] = 140
        self.outline[0][2] |= 128 | 123 << 8 | 8 << 24
        fits = prepare(
            sq, self.shape, self.outline, 0, self.parts(), self.grid, self.origin, stats, simplify=True
        )
        self.assertEqual(stats["invalidChild"], 1)
        self.assertEqual(stats["split"], 0)
        self.assertEqual(len(fits), 1)
        self.assertIs(fits[0][1], self.outline)
        self.assertEqual(fits[0][1][0][2] >> 24, 8)

    def test_missing_front_does_not_make_a_rear_house(self):
        stats = Counter()
        self.outline[0][2] = 0
        self.outline[1][2] = 3
        sq = SimpleNamespace(h=[0, 0, 0, 0, 10, 21, 0, 0], ground=np.zeros((21, 21)))
        fits = prepare(
            sq, self.shape, self.outline, 0, self.parts(), self.grid, self.origin, stats, simplify=False
        )
        self.assertEqual(stats["noSeparateFront"], 1)
        self.assertEqual(fits[0][0], self.shape)

    def test_no_diagonal_cut_across_a_bent_lot_line(self):
        seam = LineString([(86, 10), (86, 60), (105, 60), (105, 90), (86, 90), (86, 140)])
        self.assertFalse(roof_step(self.shape, seam, self.grid, self.origin))

    def test_pitched_child_keeps_unsurveyed_edges(self):
        sq = object.__new__(street_detail.Square)
        sq.h = [0, 0, 0, 0, 10, 21, 0, 0, 5, 35, 0, 0]
        sq.ground = np.zeros((21, 21))
        sq.g2 = np.zeros_like(self.grid)
        self.grid[:, :17] = (np.arange(30) * 2 + 65)[:, None]
        fits = prepare(
            sq,
            self.shape,
            self.outline,
            0,
            self.parts(),
            self.grid,
            self.origin,
            Counter(),
            simplify=False,
        )
        self.assertEqual(len(fits), 2)
        left, right = sorted(fits, key=lambda fit: fit[0].centroid.x)
        self.assertTrue(any(not f & 128 for _, _, f in left[1]))
        self.assertTrue(any(f & 128 and f >> 8 == 156 for _, _, f in right[1]))

    def test_record_is_plausible_for_the_period_or_lidar_wins(self):
        self.assertEqual(fit_floors(124, 1910, 3), (3, 41, True))
        self.assertEqual(fit_floors(124, 1980, 3), (4, 31, False))
        for count in [0, 1]:
            self.assertEqual(fit_floors(105, 1910, count), (3, 35, False))

    def test_one_door_and_one_bay_per_25_feet(self):
        self.assertEqual([w // module_width(w) for w in (76, 152)], [2, 4])
        self.assertEqual(front(self.outline)[2], 152)

    def test_chords_allow_sashes_without_moving_a_party_wall(self):
        outline = [[i, 0, 3] for i in range(0, 41, 5)] + [[45, 0, 0], [45, 50, 0], [0, 50, 4]]
        self.assertEqual(sash_edges(outline), [[45, 0, 0], [45, 50, 0], [0, 50, 0], [0, 0, 7]])

    def test_palette_yields_to_the_photo_and_avoids_a_touching_repeat(self):
        houses = [
            (box(i * 76, 0, i * 76 + 76, 100), [0, 4, PLASTER | 48 << 8], 1908, i == 1) for i in range(3)
        ]
        paint(houses)
        a, b, c = [row[2] >> 8 for _, row, _, _ in houses]
        self.assertEqual(b, 48)
        self.assertNotIn(b, (a, c))

    def test_keep_a_margin_neighbours_hue_even_when_its_tone_differs(self):
        # The Vallejo podium's tone 107 gets nudged if a neighbour takes 108.
        margin = [0, 4, PLASTER | 107 << 8]
        inside = [0, 4, PLASTER]
        paint([(box(0, 0, 76, 76), margin, 0, True), (box(85, 0, 161, 76), inside, 1908, False)])
        self.assertNotIn(inside[2] >> 8, range(106, 116))
        self.assertEqual(margin[2] >> 8, 107)

    def test_paint_index_tracks_an_earlier_split(self):
        head = struct.pack("<16i", 0x31594142, 0, 0, 0, 10, 1, 0, 0, 5, 1, 0, 0, 2, 8, 0, 0)
        rows = struct.pack("<12i", 0, 4, 9, 265, 42, 0, 4, 4, 521, 265 | WALL_BIT, 32, 0)
        other = [[x + 200, z, f] for x, z, f in self.outline]
        verts = b"".join(struct.pack("<3i", *v) for v in self.outline + other)
        record = struct.pack("<IiHHB", 6, 20, 1, 1, 123)
        tile = head + bytes(6) + rows + verts + struct.pack("<4sI", b"SFPT", 1) + record
        pieces = [cut_vertices(p, self.outline) for p in self.parts()]
        # Two survey squares meet in one tile. Both use local vertex zero.
        first = Refit({outline_key(self.outline): [[0, 4, 9, 265, 38, 0], [4, 4, 9, 265, 39, 0]]},
                      pieces[0] + pieces[1], {})
        shop = Segment(0, 117, 10, 60, 35, 100, 1, 8, 1910, 2, 120, 1)
        second = Refit({outline_key(other): [[0, 4, 9, 265, 40, 0]]}, other, {outline_key(other): [shop]})
        model = combine([first, second])
        blob = replace(tile, model, set())
        _, _, buildings, _, records = unpack(blob)
        self.assertEqual(buildings[-1][1], [521, 265 | WALL_BIT, 40, 0])
        self.assertEqual(records, [struct.pack("<I", 10) + record[4:]])
        self.assertEqual(decode(encode(remap(blob, model.segments, set()))), [shop._replace(edge=8)])
        self.assertEqual(replace(tile, combine([second, first]), set()), blob)
        with self.assertRaisesRegex(ValueError, "outline"):
            combine([first, first])
        with self.assertRaisesRegex(ValueError, "parent"):
            combine([first._replace(segments={outline_key(pieces[0]): [shop]}), second])

    def painted_tile(self, width):
        head = struct.pack("<16i", 0x31594142, 0, 0, 0, 10, 1, 0, 0, 5, 1, 0, 0, 1, 4, 0, 0)
        row = struct.pack("<6i", 0, 4, 8 | 2 << 8, 265, 42, 0)
        verts = b"".join(struct.pack("<3i", *v) for v in self.outline)
        bare = head + bytes(6) + row + verts
        if not width:
            return bare
        paint = struct.pack("<4sIIiHH", b"SFPT", 1, 0, 20, width, 5) + bytes([108]) * (width * 5)
        return bare + paint

    def test_edge_majority_and_reviewed_material_survive_pilot_replay(self):
        key = outline_key(self.outline)
        with tempfile.TemporaryDirectory() as tmp:
            tile = Path(tmp) / "tile.bay"
            tile.write_bytes(self.painted_tile(5))
            self.assertEqual(protected([tile])[key], 8 | 108 << 8)
        changes = {key: [[0, 4, 9 | 38 << 8, 265, 38, 0]]}
        for width, expected in [(0, 8 | 38 << 8), (5, 8 | 2 << 8)]:
            blob = self.painted_tile(width)
            result = replace(blob, Refit(changes, self.outline), set())
            self.assertEqual(unpack(result)[2][0][1][0], expected)

    def test_sparse_paint_keeps_indices_without_overriding_stronger_evidence(self):
        key = outline_key(self.outline)
        blob = self.painted_tile(1)
        with tempfile.TemporaryDirectory() as tmp:
            sparse, full = Path(tmp) / "sparse.bay", Path(tmp) / "full.bay"
            sparse.write_bytes(blob)
            full.write_bytes(self.painted_tile(5))
            self.assertIsNone(protected([sparse])[key])
            for copies in ([sparse, full], [full, sparse]):
                self.assertEqual(protected(copies)[key], 8 | 108 << 8)
        for bit, expected in [(0, 2), (WALL_BIT, 38)]:
            changes = {key: [[0, 4, 9 | 38 << 8, 265 | bit, 38, 0]]}
            result = replace(blob, Refit(changes, self.outline), set())
            _, _, buildings, _, records = unpack(result)
            self.assertEqual(buildings[0][1][:2], [8 | expected << 8, 265 | bit])
            self.assertEqual(records, unpack(blob)[4])


class SourceBuild(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dist = Path(tmp.name) / "control"
        self.output = Path(tmp.name) / "side"
        self.engine = Path(tmp.name) / "engine"
        for folder in ("page", "make", "kit/src", "blocks", "probe"):
            (self.engine / folder).mkdir(parents=True)
        (self.engine / "page/core.wasm").write_bytes(b"original core")
        self.enterContext(patch("north_beach_stage.HERE", self.engine / "bay"))
        for folder in ("assets", "bay", "kit", "page"):
            (self.dist / folder).mkdir(parents=True)
        manifest = b'{"levels":[{"tiles":{}}]}'
        self.pin = hashlib.sha256(manifest).hexdigest()
        release = self.dist / "sf/releases" / self.pin
        release.mkdir(parents=True)
        (release / "manifest.json").write_bytes(manifest)
        (release / "panel-approved.json").write_bytes(b"{}")
        (self.dist / "sf/CREDITS.txt").write_text("complete")
        self.page = self.dist / "sf/index.html"
        self.page.write_text(f"releases/{self.pin}/life/")
        pointer = {
            "release": self.pin,
            "manifest": f"releases/{self.pin}/manifest.json",
            "panelSha256": "old",
        }
        (self.dist / "sf/current.json").write_text(json.dumps(pointer))

    def test_copy_drops_panel_and_requires_one_pin(self):
        old, candidate = snapshot(self.dist, self.output)
        self.assertEqual(old, self.pin)
        self.assertFalse((candidate / "panel-approved.json").exists())
        self.page.write_text(self.page.read_text() + " releases/" + "0" * 64 + "/cars/")
        with self.assertRaisesRegex(ValueError, "single release"):
            snapshot(self.dist, self.output.parent / "other")

    def test_same_terrain_rebuild_cannot_change_the_control_or_renderer(self):
        marks = self.dist / "bay/marks.bin"
        marks.write_bytes(b"first graph")
        client = self.engine.parent / "games/voxels-world/places/sf/client.ts"
        client.parent.mkdir(parents=True)
        client.write_text("original client")
        kit = self.engine.parent / "kits/vehicles/drive-cam.ts"
        kit.parent.mkdir(parents=True)
        kit.write_text("original kit")
        snapshot(self.dist, self.output)
        marks.write_bytes(b"later graph")
        client.write_text("later client")
        kit.write_text("later kit")
        renderer = self.output.parent / "renderer"
        self.assertEqual((renderer / "games/voxels-world/places/sf/client.ts").read_text(), "original client")
        self.assertEqual((renderer / "kits/vehicles/drive-cam.ts").read_text(), "original kit")
        (self.engine / "page/core.wasm").write_bytes(b"later core")
        study = self.output.parent
        control = study / "baseline"
        self.assertEqual((control / "bay/marks.bin").read_bytes(), b"first graph")
        self.assertEqual((self.output / "bay/marks.bin").read_bytes(), b"first graph")
        self.assertEqual((study / "renderer/page/core.wasm").read_bytes(), b"original core")
        self.assertTrue((control / "sf/releases" / self.pin / "manifest.json").is_file())

    def test_optional_resident_manifest_and_packs_travel_together(self):
        roster = self.dist / "characters"
        roster.mkdir()
        (roster / "manifest.json").write_bytes(b"{}")
        (roster / "resident.chr").write_bytes(b"pack")
        snapshot(self.dist, self.output)
        for build in (self.output, self.output.parent / "baseline"):
            self.assertEqual((build / "characters/manifest.json").read_bytes(), b"{}")
            self.assertEqual((build / "characters/resident.chr").read_bytes(), b"pack")

    def test_reject_partial_build(self):
        (self.dist / "sf/CREDITS.txt").unlink()
        with self.assertRaisesRegex(ValueError, "incomplete"):
            snapshot(self.dist, self.output)

    def test_missing_pilot_seed_cannot_silently_reconstruct_a_different_control(self):
        seed = self.engine / "missing.bay"
        with self.assertRaisesRegex(ValueError, "incorrect pilot seed"):
            bake(self.dist, seed, self.output)

    def test_unbundled_build_needs_no_assets_but_bundled_build_does(self):
        (self.dist / "assets").rmdir()
        page = self.page.read_text()
        self.page.write_text(page + " ../assets/main.js")
        with self.assertRaisesRegex(ValueError, "missing bundled assets"):
            snapshot(self.dist, self.output)
        self.page.write_text(page + " ../page/main.js")
        for module in ("sf-walks.js", "text.js"):
            (self.dist / module).write_text(module)
        snapshot(self.dist, self.output)
        self.assertTrue((self.output / "page").is_dir())
        for module in ("sf-walks.js", "text.js"):
            self.assertEqual((self.output / module).read_text(), module)

    def test_comparison_can_freeze_a_separately_built_reader(self):
        reader = self.engine.parent / "reader"
        shutil.copytree(self.engine, reader)
        core = reader / "page/core.wasm"
        core.unlink()
        with self.assertRaisesRegex(ValueError, "selected renderer core"):
            snapshot(self.dist, self.output, renderer_engine=reader)
        core.write_bytes(b"reader")
        snapshot(self.dist, self.output, renderer_engine=reader)
        core.write_bytes(b"next build")
        self.assertEqual((self.output.parent / "renderer/page/core.wasm").read_bytes(), b"reader")

    def test_incompatible_segment_core_fails_before_copy_or_refit(self):
        # An existing core path alone cannot establish SFF1 support.
        (self.engine / "page/core.wasm").write_bytes(b"\0asm\x01\0\0\0")
        with patch("north_beach.stage") as stage_pair:
            with self.assertRaisesRegex(ValueError, "SFF1"):
                run(self.output, self.dist, self.dist, experiment="segments", renderer_engine=self.engine)
            stage_pair.assert_not_called()
            run(self.output, self.dist, self.dist, experiment="whole", renderer_engine=self.engine)
            stage_pair.assert_called_once()

    def test_invalid_checkpoint_does_not_stage_a_partial_set(self):
        with patch("north_beach.stage") as stage_pair:
            with self.assertRaisesRegex(ValueError, "one checkout"):
                run(self.output, self.dist, self.dist, experiment="checkpoint", renderer_engine=self.engine)
            with patch("north_beach.check_reader", return_value="other-build"):
                (self.dist / "page/core.wasm").write_bytes(b"old core")
                with self.assertRaisesRegex(ValueError, "no-bundle"):
                    run(self.output, self.dist, self.dist, experiment="checkpoint")
            for experiment, square in (("checkpoint", NAME), ("checkpoint", "../invalid"), ("segments", NAME)):
                with self.assertRaisesRegex(ValueError, "square"):
                    run(self.output, self.dist, self.dist, experiment=experiment, extra=[square])
            stage_pair.assert_not_called()

    def test_checkpoint_keeps_publication_and_stages_two_squares(self):
        # Replace the survey and Wasm preflight, keeping projection, assignment,
        # both copies, the manifest writer and the SFF1 reader on their real paths.
        names = [NAME, "550.7_4183.5"]
        commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=Path(__file__).parent, text=True).strip()
        core = self.dist / "page/core.wasm"
        shutil.copyfile(self.engine / "page/core.wasm", core)
        for path in ("page/main.js", "sf-walks.js", "text.js"):
            (self.dist / path).touch()
        with self.assertRaisesRegex(ValueError, "expected the SF page"):
            checkpoint_source(self.dist, digest(core))
        save(self.dist / "bay/places.json", {"shops": []})
        release = self.dist / "sf/releases" / self.pin
        (release / "tiles/0").mkdir(parents=True)
        tiles, samples = {}, {}
        for name in names:
            west, north, _, _ = bounds(name)
            tx, tz = (west + 500) // 250, (north + 500) // 250
            x, z = tx * 2500, tz * 2500
            sample = bytearray(fixture()["legacy"])
            for i in range(len(sample) - 48, len(sample), 12):
                a, b = struct.unpack_from("<2i", sample, i)
                struct.pack_into("<2i", sample, i, x + a, z + b)
            samples[name] = sample
            head = struct.pack("<16i", 0x31594142, x, z, 2500, 10, 251, x, z, 5, 532, x - 80, z - 80, 1, 4, 0, 0)
            path = release / f"tiles/0/{tx}_{tz}.bay"
            path.write_bytes(head + bytes(2 * 251**2 + 4 * 532**2) + sample[-72:])
            tiles[f"{tx}_{tz}"] = dict(path=str(path.relative_to(release)), sha256=digest(path))
            with zipfile.ZipFile(self.dist / f"{name}.zip", "w"):
                pass
            with gzip.open(self.dist / f"{name}.detail.json.gz", "wt") as f:
                json.dump({"assessor2025": []}, f)
        save(release / "manifest.json", {"levels": [{"tiles": tiles}]})
        pin = digest(release / "manifest.json")
        release.rename(release.with_name(pin))
        save(self.dist / "sf/current.json", dict(release=pin, manifest=f"releases/{pin}/manifest.json"))
        realm = json.dumps({"commit": commit[:12]})
        self.page.write_text(f'releases/{pin}/<script type="application/json" id="realm">{realm}</script>')
        with self.assertRaisesRegex(ValueError, "different core"):
            checkpoint_source(self.dist, "other-core")

        def bake_sample(inputs, seed, base, name):
            (base / f"{name}.bay").write_bytes(samples[name])
            save(base / "photos.json", [])

        def fit_sample(sq, *args, catalog, **kwargs):
            key = outline_key(sq.verts)
            catalog[key] = SurveyBuilding(sq.rows[0], 1921, 2, 96, True)
            return {key: sq.rows}, {}

        with (
            patch("north_beach.check_reader", return_value=digest(core)),
            patch("north_beach.bake", bake_sample),
            patch("north_beach.check_square"),  # 32 m survey fixture
            patch("north_beach.refit", fit_sample),
        ):
            run(self.output, self.dist, self.dist, experiment="checkpoint", name=names[0], extra=names[1:])
        result = json.loads((self.output / "comparison.json").read_text())
        self.assertEqual(result["before"], pin)
        self.assertNotEqual(result["after"], pin)
        self.assertEqual(result["study"]["commit"], commit)
        self.assertEqual(result["study"]["trialTiles"]["tiles"], 2)
        self.assertEqual(result["study"]["buildSha256"],
                         {"before": tree_digest(self.output / "baseline"), "after": tree_digest(self.output / "dist")})
        for name in names:
            report = result["study"]["squares"][name]
            self.assertFalse(report["manualPhotoNotes"])
            self.assertEqual(report["after"]["sha256"], digest(self.output / name / "after-frontages.json"))
            self.assertGreater(report["after"]["segments"], 0)

    def test_interrupted_replay_does_not_publish_the_control_as_a_refit(self):
        def stop(_):
            raise InterruptedError("replay stopped")

        with self.assertRaises(InterruptedError):
            stage(NAME, self.dist, self.output, stop)
        self.assertFalse(self.output.exists())
        self.assertFalse((self.output.parent / "comparison.json").exists())

    def test_reject_overwrite_in_linked_release_directory(self):
        life = self.dist.parent / "life"
        life.mkdir()
        (self.dist / "sf/releases" / self.pin / "life").symlink_to(life, target_is_directory=True)
        payload = life / "index.json"
        payload.write_bytes(b"initial")
        self.reject_change_during_copy(payload)

    def test_linked_release_cycle_stops_before_copy(self):
        release = self.dist / "sf/releases" / self.pin
        (release / "loop").symlink_to(release, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "directory cycle"):
            snapshot(self.dist, self.output)
        self.assertFalse((self.output.parent / "baseline").exists())

    def test_reject_same_pin_graph_rebuild_during_copy(self):
        marks = self.dist / "bay/marks.bin"
        marks.write_bytes(b"first")
        self.reject_change_during_copy(marks)

    def test_reject_renderer_rebuild_during_copy(self):
        self.reject_change_during_copy(self.engine / "page/core.wasm")

    def test_reject_replaced_page_during_copy(self):
        self.reject_change_during_copy(self.page)

    def reject_change_during_copy(self, path):
        copytree = shutil.copytree

        def change_file(src, dst, *args, **kwargs):
            result = copytree(src, dst, *args, **kwargs)
            if Path(dst).name == self.pin:
                path.write_bytes(b"changed")
            return result

        with (
            patch("north_beach_stage.shutil.copytree", change_file),
            self.assertRaisesRegex(ValueError, "changed during copy"),
        ):
            snapshot(self.dist, self.output)


@unittest.skipUnless(os.getenv("NORTH_BEACH_DIST"), "requires a staged San Francisco release")
class ReleasedFronts(unittest.TestCase):
    """Read every seam copy from the release, independently of the bake's counts."""

    @classmethod
    def setUpClass(cls):
        sf = Path(os.environ["NORTH_BEACH_DIST"]) / "sf"
        manifest = sf / json.loads((sf / "current.json").read_text())["manifest"]
        cls.rows = {}
        for level, x, z in tile_keys(NAME, (8, 0, 0)):
            if level:
                continue
            path = manifest.parent / f"tiles/0/{x}_{z}.bay"
            for _, row, vertices in unpack(path.read_bytes())[2]:
                cls.rows.setdefault(vertices[0][:2], []).append((row, vertices))

    def copies(self, x, z):
        self.assertIn((x, z), self.rows, f"missing front at {x}, {z}")
        return self.rows[x, z]

    def test_columbus_two_upper_floors_over_a_shop(self):
        for (_, _, style, base), _ in self.copies(519576, 661783):
            self.assertEqual((base, style & 255, style >> 20 & 7), (240, 38, 1))

    def test_columbus_sparse_edge_paint_does_not_hide_the_observed_white_shop(self):
        for (wall, trim, style, _), _ in self.copies(519638, 661930):
            self.assertEqual((wall >> 8, bool(trim & WALL_BIT), style >> 20 & 7), (2, True, 1))

    def test_union_green_casings_paired_windows_and_no_false_escape(self):
        for (wall, trim, style, _), vertices in self.copies(521766, 661174):
            self.assertTrue(trim & WALL_BIT)
            self.assertEqual((wall >> 8, trim >> 8 & 255), (3, 95))
            self.assertEqual((style & 255, style >> 8 & 255, style >> 20 & 7), (36, 16, 1))
            self.assertFalse(any(f >> 24 & (32 | 1) for _, _, f in vertices))

    def test_round_bay_has_room_for_sashes(self):
        for (wall, _, _, _), vertices in self.copies(521777, 661237):
            self.assertEqual(wall >> 8, 48)
            self.assertGreaterEqual(
                sum(
                    a[1] > 661200 and a[2] & 2 != 0 and abs(b[0] - a[0]) >= 10
                    for a, b in edges(vertices)
                ),
                2,
            )

    def test_white_wedge_is_one_measured_wall_over_shops(self):
        for (wall, trim, style, _), _ in self.copies(521817, 663550):
            self.assertEqual((wall >> 8, bool(trim & WALL_BIT), style >> 20 & 7), (2, True, 1))

    def test_each_side_of_a_real_parcel_cut_has_its_own_eaves(self):
        for x, z, roof in [(521135, 657315, 486), (521163, 657479, 575)]:
            for _, vertices in self.copies(x, z):
                eaves = {f >> 8 & 65535 for _, _, f in vertices if f & 128}
                self.assertIn(roof, eaves)
                if roof == 486:
                    self.assertIn(445, eaves)  # recessed wing keeps its lower eave
        self.assertNotIn((521146, 662927), self.rows)  # frontless rear section
