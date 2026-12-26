"""The observation form, its fusion over views, and the rules from records on made-up buildings (#2580).

No model runs, and nothing outside the repository is read."""

import contextlib
import copy
import io
import json
import os
import re
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import house_census as hc
import house_observe as ho
import house_priors as hp

RUST = Path(__file__).resolve().parents[1] / "core/src/fittings.rs"
FORM = {"v": 1, "floors": 3, "ground": "garage_stoop", "bay": "round", "count": 1, "centres": [420], "roofEdge": "gable", "windows": "grouped",
        "skin": "clapboard", "trim": "light", "sockets": ["railing"], "occluded": ["door"]}


def form(**over):
    return {**copy.deepcopy(FORM), **over}


def view(name, doubtful=False, independent=False, role="fit", **over):
    return {"name": name, "doubtful": doubtful, "independent_pass": independent, "role": role, "observation": ho.check_observation(form(**over))}


def building(n, parcel="single", hood="Mission", **facts):
    """A census row (`house_census.row_of`) with only what the rules read, and a pose they must not."""
    base = {"year_built": 1912, "year_status": "known", "era": "1907-1929", "use": "flats", "units": 2, "storeys_assessor": 3, "storeys_measured": 3, "eave_m": 9.5,
            "registered_naics": [], "place_categories": [], "osm": {}, "width_m": 7.6, "depth_m": 18.0, "front_rise_m": 0.2, "front_slope": 0.02, "site_relief_m": 0.4}
    return {"id": f"{n:016x}", "neighbourhood": hood, "corner": False, "parcel": {"status": parcel}, "facts": {**base, **facts}, "ring": "r",
            "fronts": [{"length_m": 7.6, "poses": [{"id": f"p{n}", "square": "s"}]}]}


class Form(unittest.TestCase):
    def refused(self, says, **over):
        with self.assertRaisesRegex(ho.Refused, says):
            ho.check_observation(form(**over))

    def test_the_form_of_the_specification_passes_and_every_scalar_may_be_null(self):
        self.assertEqual(ho.parse_observation(json.dumps(FORM)), FORM)
        empty = {**dict.fromkeys(FORM), "v": 1, "centres": [], "sockets": [], "occluded": []}
        self.assertEqual(ho.check_observation(empty), empty)

    def test_the_sockets_are_the_fittings_the_core_draws(self):
        body = re.search(r"pub enum Sort \{(.*?)\}", RUST.read_text(), re.S)[1]
        names = [n for n, _ in sorted(re.findall(r"(\w+) = (\d+)", body), key=lambda m: int(m[1]))]
        self.assertEqual(ho.SOCKETS, tuple(re.sub(r"(?<!^)([A-Z])", r"_\1", n).lower() for n in names))

    def test_only_one_bare_object_is_read(self):
        text = json.dumps(FORM)
        for bad in ("", "null", "[]", f"```json\n{text}\n```", f"Here it is: {text}", text + " Done.", text[:-9], text + text, text.replace('"v": 1', '"v": 1, "v": 1'),
                    text.replace("[420]", "[NaN]"), text.replace("[420]", "[" + "9" * 5000 + "]"), "[" * 100_000):
            with self.assertRaises(ho.Refused, msg=bad[:40]):
                ho.parse_observation(bad)

    def test_fields_words_and_numbers_outside_the_form_are_refused(self):
        self.refused("extra", address="here")
        with self.assertRaisesRegex(ho.Refused, "missing"):
            ho.check_observation({k: v for k, v in FORM.items() if k != "trim"})
        for over in ({"v": 2}, {"v": True}, {"floors": 0}, {"floors": 9}, {"floors": 3.0}, {"floors": True}, {"floors": "3"}, {"count": 7}, {"count": -1},
                     {"ground": "Shop"}, {"bay": "bow"}, {"roofEdge": ["flat"]}, {"windows": ""}, {"skin": "vinyl"}, {"trim": 1}):
            self.refused(next(iter(over)), **over)

    def test_lists_are_bounded_ordered_and_without_repeats(self):
        for centres in ([700, 300], [300, 300], [-1], [1001], [1.5], [True], list(range(13)), None, "420"):
            self.refused("centres", centres=centres)
        self.assertEqual(len(ho.check_observation(form(centres=list(range(12))))["centres"]), 12)
        for sockets in (["rail"], ["escape"], ["railing", "railing"], [["railing"]], "railing", None):
            self.refused("sockets", sockets=sockets)
        self.refused("occluded", occluded=["tree"])
        self.assertEqual(ho.check_observation(form(sockets=["plant", "awning"]))["sockets"], ["awning", "plant"])

    def test_a_flat_wall_has_no_bays_and_a_bay_front_has_one(self):
        self.refused("bay none with a count of 2", bay="none", count=2)
        self.refused("bay canted with a count of 0", bay="canted", count=0)
        for bay, count in (("none", 0), ("none", None), (None, 2), (None, 0), ("turret", None)):
            ho.check_observation(form(bay=bay, count=count))

    def test_a_floor_count_must_fit_under_the_measured_eave(self):
        low = building(1, eave_m=6.0)
        ho.check_observation(form(floors=2), low)
        for floors, eave in ((5, 6.0), (1, 9.0)):
            with self.assertRaisesRegex(ho.Refused, "under an eave"):
                ho.check_observation(form(floors=floors), building(1, eave_m=eave))
        # A street that climbs four metres along the front can show one storey more, and an unmeasured eave says nothing.
        ho.check_observation(form(floors=4), building(1, eave_m=6.0, front_rise_m=4.0))
        ho.check_observation(form(floors=8), building(1, eave_m=None))

    def test_the_schema_for_the_decoder_and_the_check_name_the_same_fields_and_words(self):
        told = ho.OBSERVATION_SCHEMA
        self.assertFalse(told["additionalProperties"])
        self.assertEqual(list(told["properties"]), list(FORM))
        self.assertEqual(told["required"], list(FORM))
        for name, words in ho.WORDS.items():
            self.assertEqual(told["properties"][name]["enum"], [*words, None])
            for word in words:
                self.assertRegex(ho.PROMPT, rf"(?m)^{name}: .*\b{word}\b")
        for name, words in (("sockets", ho.SOCKETS), ("occluded", ho.PARTS)):
            for word in words:
                self.assertRegex(ho.PROMPT, rf"(?m)^{name}: .*\b{word}\b")
        self.assertEqual(re.findall(r"(?m)^(\w+):", ho.PROMPT), list(FORM))
        self.assertNotIn("uniqueItems", json.dumps(told))  # xgrammar has no such rule, and vllm would change decoder

    def test_prompt_specifies_flat_wall_centres_and_empty_occluded(self):
        lines = dict(re.findall(r"(?m)^(\w+): (.+)$", ho.PROMPT))
        self.assertRegex(lines["centres"], r"0 to 1000")
        self.assertRegex(lines["centres"], r"flat-wall windows when bay is none")
        self.assertRegex(lines["centres"], r"one bay = one column")
        self.assertRegex(lines["occluded"], r"\[\] when the front is visible")
        self.assertRegex(lines["occluded"], r"only include")
        for word in ("trees", "vehicles", "scaffolding", "framing"):
            self.assertRegex(lines["occluded"], rf"\b{word}\b")


class Fusion(unittest.TestCase):
    def test_two_views_that_agree_fill_every_field(self):
        got = ho.fuse_observations([view("a", centres=[400]), view("b", independent=True, role="evaluation", centres=[441])], building(1))
        self.assertEqual((got["status"], got["abstained"], got["seen"]), ("full", {}, {}))
        self.assertEqual(set(got["fields"]), set(ho.FIELDS))
        self.assertEqual(got["fields"]["centres"], [421])
        self.assertEqual((got["independent"], got["roles"]), (True, ["evaluation", "fit"]))

    def test_columns_agree_up_to_eight_hundredths_of_the_width(self):
        for other, agrees in (([280, 580], True), ([281, 500], False), ([200], False), ([120, 420], True)):
            got = ho.fuse_observations([view("a", centres=[200, 500]), view("b", centres=other)])
            self.assertEqual("centres" in got["fields"], agrees, other)
            if not agrees:
                self.assertEqual(got["abstained"]["centres"], "disagreed")

    def test_one_field_in_dispute_costs_only_itself(self):
        got = ho.fuse_observations([view("a", ground="stoop"), view("b", ground="garage")])
        self.assertEqual((got["status"], got["abstained"]), ("partial", {"ground": "disagreed"}))
        self.assertEqual(got["seen"], {"ground": {"a": "stoop", "b": "garage"}})
        self.assertEqual(got["fields"]["skin"], "clapboard")

    def test_one_view_moves_nothing(self):
        got = ho.fuse_observations([view("a")])
        self.assertEqual((got["status"], got["fields"], set(got["abstained"].values())), ("abstained", {}, {"single_view"}))
        self.assertEqual(got["seen"]["floors"], {"a": 3})
        self.assertEqual(set(ho.fuse_observations([])["abstained"].values()), {"no_view"})

    def test_a_doubtful_view_neither_confirms_nor_contradicts(self):
        got = ho.fuse_observations([view("a"), view("b", doubtful=True)])
        self.assertEqual((got["fields"], set(got["abstained"].values())), ({}, {"doubtful_pose"}))
        got = ho.fuse_observations([view("a"), view("b", doubtful=True, floors=2, skin="brick"), view("c")])
        self.assertEqual((got["status"], got["fields"]["floors"], got["support"]["floors"]), ("full", 3, ["a", "c"]))

    def test_a_refused_answer_is_a_view_that_said_nothing(self):
        got = ho.fuse_observations([view("a"), {**view("b"), "observation": None}])
        self.assertEqual((got["fields"], set(got["abstained"].values())), ({}, {"schema_invalid"}))

    def test_a_hidden_or_unseen_part_costs_the_fields_that_need_it(self):
        got = ho.fuse_observations([view("a"), view("b", occluded=["ground"], windows=None, sockets=[])])
        self.assertEqual(got["abstained"], {"floors": "occluded", "ground": "occluded", "windows": "unseen", "sockets": "occluded"})
        self.assertIn("ground", ho.fuse_observations([view("a"), view("b")])["fields"])  # both have a hidden door

    def test_a_count_the_eave_rules_out_is_dropped_alone(self):
        got = ho.fuse_observations([view("a", floors=6), view("b", floors=6)], building(1, eave_m=6.0))
        self.assertEqual(got["abstained"], {"floors": "height_mismatch"})

    def test_a_front_has_a_column_for_each_bay(self):
        got = ho.fuse_observations([view("a", count=2, centres=[500]), view("b", count=2, centres=[500])])
        self.assertEqual((got["abstained"], got["fields"]["count"]), ({"centres": "schema_invalid"}, 2))

    def test_sockets_are_judged_one_by_one(self):
        got = ho.fuse_observations([view("a", sockets=["awning", "fascia"]), view("b", sockets=["fascia", "plant"])])
        self.assertEqual(got["fields"]["sockets"], ["fascia"])
        self.assertEqual(got["abstained"], {"sockets.awning": "disagreed", "sockets.plant": "disagreed"})
        self.assertEqual(ho.fuse_observations([view("a", sockets=[]), view("b", sockets=[])])["fields"]["sockets"], [])
        self.assertNotIn("sockets", ho.fuse_observations([view("a", sockets=["awning"]), view("b", sockets=[])])["fields"])

    def test_two_pairs_cannot_build_a_contradiction_or_outvote_each_other(self):
        flat, bays = {"bay": "none", "count": None}, {"bay": None, "count": 2, "centres": [200, 800]}
        got = ho.fuse_observations([view("a", **flat), view("b", **flat), view("c", **bays), view("d", **bays)])
        self.assertEqual((got["abstained"]["bay"], got["abstained"]["count"]), ("disagreed", "disagreed"))
        tied = ho.fuse_observations([view(n, skin=s) for n, s in zip("abcd", ("brick", "brick", "stone", "stone"))])
        self.assertEqual(tied["abstained"], {"skin": "disagreed"})

    def test_the_order_of_the_views_does_not_matter(self):
        views = [view("a", centres=[400]), view("b", centres=[430], skin="brick"), view("c", centres=[470], sockets=[])]
        self.assertEqual(json.dumps(ho.fuse_observations(views)), json.dumps(ho.fuse_observations(views[::-1])))

    def test_min_views_one_accepts_single_clean_view_while_keeping_all_safety_rejections(self):
        one = [view("a", floors=3, ground="shop", bay="none", count=0, centres=[250, 750], sockets=["fire_escape"])]
        # Default min_views=2 still abstains strictly.
        strict = ho.fuse_observations(one, building(1, eave_m=10.5))
        self.assertEqual((strict["status"], strict["fields"], set(strict["abstained"].values())), ("abstained", {}, {"single_view"}))

        # Opt-in min_views=1 accepts clean non-doubtful, non-occluded, height-checked fields.
        tier_b = ho.fuse_observations(one, building(1, eave_m=10.5), min_views=1)
        self.assertEqual((tier_b["status"], tier_b["abstained"]), ("full", {}))
        self.assertEqual(tier_b["fields"]["floors"], 3)
        self.assertEqual(tier_b["fields"]["bay"], "none")
        self.assertEqual(tier_b["fields"]["sockets"], ["fire_escape"])
        self.assertEqual(tier_b["support"]["skin"], ["a"])

        # Doubtful pose, refused schema, occluded parts, and height mismatch are STILL rejected under min_views=1.
        self.assertEqual(set(ho.fuse_observations([view("a", doubtful=True)], min_views=1)["abstained"].values()), {"doubtful_pose"})
        self.assertEqual(set(ho.fuse_observations([{**view("a"), "observation": None}], min_views=1)["abstained"].values()), {"schema_invalid"})
        occ = ho.fuse_observations([view("a", occluded=["ground"], sockets=[])], building(1, eave_m=9.5), min_views=1)
        self.assertEqual((occ["abstained"]["floors"], occ["abstained"]["ground"], occ["abstained"]["sockets"]), ("occluded", "occluded", "occluded"))
        self.assertIn("bay", occ["fields"])
        hm = ho.fuse_observations([view("a", floors=6)], building(1, eave_m=6.0), min_views=1)
        self.assertEqual(hm["abstained"], {"floors": "height_mismatch"})

        # Multi-view disagreements STILL abstain under min_views=1 (never weaken multi-view rigor).
        dis = ho.fuse_observations([view("a", ground="stoop", centres=[200], sockets=["awning"]), view("b", ground="garage", centres=[600], sockets=[])], min_views=1)
        self.assertEqual((dis["abstained"]["ground"], dis["abstained"]["centres"], dis["abstained"]["sockets.awning"]), ("disagreed", "disagreed", "disagreed"))
        self.assertNotIn("sockets", dis["fields"])
        self.assertEqual(dis["fields"]["skin"], "clapboard")

        for bad in (0, -1, True, 1.5):
            with self.assertRaises(ValueError):
                ho.fuse_observations(one, min_views=bad)


class Runs(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.houses = [building(n) for n in range(1, 5)]
        rows = []
        for n, b in enumerate(self.houses):
            views = []
            for k in range(2 if n else 0):
                name = f"{b['id']}-0-{k}"
                (self.root / f"{name}.png").write_bytes(name.encode())  # never opened as a picture here
                views.append({"name": name, "files": {"rectified": f"{name}.png"}, "doubtful": False, "independent_pass": False, "role": "fit"})
            skipped = {"front": 1, "primary": False, "status": "skipped", "views": []}
            rows.append({"id": b["id"], "neighbourhood": "Mission", "fronts": [{"front": 0, "primary": True, "status": "usable" if views else "rejected", "views": views}, skipped]})
        self.views = {"version": 1, "split": "clay_powell", "release": "r1", "credit": "c", "buildings": rows}
        self.census = {"release": "r1", "splits": {"clay_powell": {"buildings": self.houses}, "multi_neighbourhood_sample": {"buildings": []},
                                                   "noe_holdout": {"buildings": [building(99, hood=hc.HELD_OUT)]}}}

    def run_(self, backend, **how):
        return ho.observe(self.views, self.census, self.root, backend, ho.Answers(self.root / "answers", backend.model_id), **how)

    def test_a_replay_gives_the_same_bytes_and_asks_nothing(self):
        model = ho.MockVlmBackend()
        first = hc.encoded(self.run_(model))
        self.assertEqual(model.asked, 6)
        model.generate = lambda pictures: self.fail("asked again") if pictures else []
        self.views["buildings"].reverse()
        self.assertEqual(hc.encoded(self.run_(model)), first)

    def test_an_answer_belongs_to_its_picture_model_prompt_and_schema_and_the_first_one_stays(self):
        a, b = ho.Answers(self.root, "m1"), ho.Answers(self.root, "m2")
        self.assertEqual(len({a.key("x"), a.key("y"), b.key("x")}), 3)
        for name in ("PROMPT_SHA256", "SCHEMA_SHA256"):
            before = a.key("x")
            with mock.patch.object(ho, name, "other"):
                self.assertNotEqual(a.key("x"), before)
        a.put("x", "first")
        a.put("x", "second")
        self.assertEqual((a.get("x"), b.get("x")), ("first", None))
        self.assertEqual([p.suffix for p in self.root.rglob("*") if p.is_file() and p.parent != self.root], [".json"])
        a.path("x").write_text(json.dumps({**a.parts("y"), "text": "first"}))
        with self.assertRaisesRegex(ValueError, "not the answer"):
            a.get("x")

    def test_short_runs_add_up_to_the_whole_one(self):
        whole = hc.encoded(self.run_(ho.MockVlmBackend()))
        self.setUp()
        left = []
        for _ in range(3):
            got = self.run_(ho.MockVlmBackend(), limit=1, batch=1)
            left.append(got["counts"]["buildings_left"])
        self.assertEqual((left, hc.encoded(got)), ([2, 1, 0], whole))
        shards = [self.run_(ho.MockVlmBackend(), shard=(i, 3)) for i in range(3)]
        self.assertEqual(sorted(b["id"] for s in shards for b in s["buildings"]), [b["id"] for b in self.houses])

    def test_what_the_model_says_reaches_the_front_and_nonsense_is_named(self):
        id = self.houses[1]["id"]
        told = {ho.digest(f"{id}-0-{k}"): form(floors=f) for k, f in ((0, 3), (1, 2))}
        told[ho.digest(f"{self.houses[2]['id']}-0-0")] = "I see a lovely house."
        got = self.run_(ho.MockVlmBackend(told))
        rows = {b["id"]: b["fronts"] for b in got["buildings"]}
        self.assertEqual(rows[id][0]["fused"]["abstained"], {"floors": "disagreed"})
        self.assertIn("not one JSON object", rows[self.houses[2]["id"]][0]["views"][0]["refused"])
        self.assertEqual((got["synthetic"], got["counts"]["views_refused"], got["counts"]["primary_left_out"]["skin"]["no_view"]), (True, 1, 1))
        self.assertEqual([len(f) for f in rows.values()], [1] * 4)  # the skipped front is left out, the unseen building is not

    def test_views_of_another_release_or_split_are_refused(self):
        with self.assertRaisesRegex(ValueError, "different releases"):
            ho.observe({**self.views, "release": "r2"}, self.census, self.root, ho.MockVlmBackend(), None)
        self.views["buildings"][0]["id"] = "f" * 16
        with self.assertRaisesRegex(ValueError, "the census has no"):
            self.run_(ho.MockVlmBackend())

    def test_every_invented_answer_is_well_formed(self):
        for text in ho.MockVlmBackend().generate([bytes([n]) for n in range(200)]):
            ho.parse_observation(text)

    def command(self, out, *more):
        for name, value in (("views", self.views), ("census", self.census)):
            (self.root / f"{name}.json").write_text(json.dumps(value))
        args = ["house_observe.py", "--views-manifest", str(self.root / "views.json"), "--census", str(self.root / "census.json"), "--out", str(out), *more]
        with mock.patch.object(sys, "argv", args), contextlib.redirect_stdout(io.StringIO()):
            ho.main()

    def test_the_command_goes_on_only_when_told_and_never_writes_into_a_repository(self):
        out = self.root / "out"
        self.command(out, "--limit", "1")
        with self.assertRaisesRegex(SystemExit, "--resume"):
            self.command(out)
        self.command(out, "--resume")
        self.assertEqual(json.loads((out / "observations.json").read_text())["counts"]["buildings_left"], 0)
        with mock.patch.object(ho, "PROMPT_SHA256", "other"), self.assertRaisesRegex(SystemExit, "another prompt_sha256"):
            self.command(out, "--resume")
        with self.assertRaisesRegex(SystemExit, "git repository"):
            self.command(Path(__file__).parent / "crops")

    def test_vllm_is_asked_with_the_schema_offline_and_without_chance(self):
        # Stands in for the two libraries as their documentation has them. It shows what is passed, not that they take it.
        calls = {}
        keep = lambda name, result=None: lambda *a, **k: calls.setdefault(name, (a, k)) and result
        vllm, params, hub = (types.ModuleType(n) for n in ("vllm", "vllm.sampling_params", "huggingface_hub"))
        chat = lambda talks, sampling_params: calls.setdefault("chat", talks) and [types.SimpleNamespace(outputs=[types.SimpleNamespace(text="{}")]) for _ in talks]
        vllm.__version__, vllm.LLM, vllm.SamplingParams = "9", keep("LLM", types.SimpleNamespace(chat=chat)), keep("sampling", "how")
        params.StructuredOutputsParams, hub.snapshot_download = keep("held", "schema"), keep("store", "/store/snapshots/abc123")
        picture = io.BytesIO()
        from PIL import Image

        Image.new("RGB", (4, 4)).save(picture, "PNG")
        with mock.patch.dict(sys.modules, {"vllm": vllm, "vllm.sampling_params": params, "huggingface_hub": hub}), mock.patch.dict("os.environ"):
            model = ho.LocalVlmBackend("vllm")
            self.assertEqual((os.environ.get("HF_HUB_OFFLINE"), os.environ.get("USE_HUB_KERNELS")), ("1", "0"))
            self.assertEqual(model.generate([picture.getvalue()] * 2), ["{}", "{}"])
        self.assertEqual((model.model_id, model.synthetic), (f"{ho.MODEL}@abc123+vllm-9", False))
        self.assertTrue(calls["store"][1]["local_files_only"])
        self.assertIs(calls["held"][1]["json"], ho.OBSERVATION_SCHEMA)
        self.assertEqual((calls["sampling"][1]["temperature"], calls["sampling"][1]["max_tokens"]), (0, 192))
        self.assertEqual(calls["chat"][0][0]["content"][1]["text"], ho.PROMPT)

    def _fake_transformers_env(self, *, config=None, tokenizer="tok", chat_template=None, apply_chat_template=None, snapshot="/store/snapshots/def456"):
        calls, env_seen = {}, {}
        transformers, xgrammar, hub = (types.ModuleType(n) for n in ("transformers", "xgrammar", "huggingface_hub"))
        transformers.__version__ = "5.27.0"

        class Inputs(dict):
            def to(self, device):
                calls["to_device"] = device
                return self

        class FakeTokens:
            shape = (1, 3)

            def __getitem__(self, item):
                calls["slice"] = item
                return [[10, 11]]

        def default_apply(talk, **k):
            calls["talk"] = talk
            calls.setdefault("template_kwargs", []).append(k)
            return Inputs(input_ids=FakeTokens(), token_type_ids="drop")

        fake_config = config if config is not None else types.SimpleNamespace(text_config=types.SimpleNamespace(vocab_size=32000))
        fake_model = types.SimpleNamespace(
            device="cuda:0",
            config=fake_config,
            generate=lambda **k: calls.setdefault("generate", k) and FakeTokens(),
        )
        proc_fields = {"tokenizer": tokenizer, "apply_chat_template": apply_chat_template or default_apply, "batch_decode": lambda out, **k: [json.dumps(FORM)]}
        if chat_template is not None:
            proc_fields["chat_template"] = chat_template
        fake_processor = types.SimpleNamespace(**proc_fields)

        def download(*a, **k):
            env_seen["download"] = (os.environ.get("HF_HUB_OFFLINE"), os.environ.get("USE_HUB_KERNELS"))
            calls["store"] = (a, k)
            return snapshot

        def load_config(*a, **k):
            env_seen["config"] = (os.environ.get("HF_HUB_OFFLINE"), os.environ.get("USE_HUB_KERNELS"))
            calls["config"] = (a, k)
            return fake_config

        def load_model(*a, **k):
            env_seen["from_pretrained"] = (os.environ.get("HF_HUB_OFFLINE"), os.environ.get("USE_HUB_KERNELS"))
            calls["model"] = (a, k)
            return fake_model

        def load_processor(*a, **k):
            calls["processor"] = (a, k)
            return fake_processor

        def tok_info(tok, **k):
            calls["tok_info"] = (tok, k)
            return ("info", tok, k)

        hub.snapshot_download = download
        transformers.AutoConfig = types.SimpleNamespace(from_pretrained=load_config)
        transformers.AutoModelForImageTextToText = types.SimpleNamespace(from_pretrained=load_model)
        transformers.AutoProcessor = types.SimpleNamespace(from_pretrained=load_processor)
        xgrammar.TokenizerInfo = types.SimpleNamespace(from_huggingface=tok_info)
        xgrammar.GrammarCompiler = lambda info: types.SimpleNamespace(compile_json_schema=lambda schema, **k: calls.setdefault("schema", (schema, k)) and "gram")
        xgrammar.contrib = types.SimpleNamespace(hf=types.SimpleNamespace(LogitsProcessor=lambda g: ("lp", g)))
        return {"transformers": transformers, "xgrammar": xgrammar, "huggingface_hub": hub}, calls, env_seen, Inputs, FakeTokens

    @staticmethod
    def _png_bytes():
        from PIL import Image

        picture = io.BytesIO()
        Image.new("RGB", (4, 4)).save(picture, "PNG")
        return picture.getvalue()

    def test_transformers_runs_offline_without_hub_kernels(self):
        self.assertEqual(ho.MODEL, "unsloth/gemma-4-31B-it-unsloth-bnb-4bit")
        modules, calls, env_seen, _, _ = self._fake_transformers_env()
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ", {"USE_HUB_KERNELS": "1"}):
            model = ho.LocalVlmBackend("transformers")
            self.assertEqual(model.generate([self._png_bytes()]), [json.dumps(FORM)])
        self.assertEqual(env_seen["download"], ("1", "0"))
        self.assertEqual(env_seen["from_pretrained"], ("1", "0"))
        self.assertEqual(calls["store"][0], ("unsloth/gemma-4-31B-it-unsloth-bnb-4bit",))
        self.assertEqual(model.model_id, f"{ho.MODEL}@def456+transformers-5.27.0")
        self.assertEqual((calls["model"][1]["dtype"], calls["model"][1]["device_map"]), ("auto", "cuda"))
        self.assertTrue(calls["model"][1]["local_files_only"])
        self.assertIs(calls["model"][1]["use_kernels"], False)
        self.assertTrue(calls["processor"][1]["local_files_only"])
        self.assertEqual(calls["tok_info"][1]["vocab_size"], 32000)
        self.assertIs(calls["template_kwargs"][0]["enable_thinking"], False)
        self.assertEqual((calls["generate"]["do_sample"], calls["generate"]["max_new_tokens"]), (False, ho.MAX_TOKENS))
        self.assertNotIn("token_type_ids", calls["generate"])
        self.assertEqual(calls["talk"][0]["content"][1]["text"], ho.PROMPT)

    def test_model_override_propagates_to_snapshot_download_and_model_id(self):
        custom = "org/custom-vlm-4bit"
        png = self._png_bytes()
        for p in self.root.glob("*.png"):
            p.write_bytes(png)
        modules, calls, _, _, _ = self._fake_transformers_env(snapshot="/store/snapshots/fed789")
        out = self.root / "out-custom"
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
            self.command(out, "--backend", "transformers", "--model", custom, "--limit", "1")
        self.assertEqual(calls["store"][0], (custom,))
        self.assertTrue(calls["store"][1]["local_files_only"])
        manifest = json.loads((out / "observations.json").read_text())
        self.assertEqual(manifest["model_id"], f"{custom}@fed789+transformers-5.27.0")
        hub = types.ModuleType("huggingface_hub")
        hub.snapshot_download = mock.Mock(side_effect=FileNotFoundError)
        with mock.patch.dict(sys.modules, {"huggingface_hub": hub, "vllm": types.ModuleType("vllm")}), mock.patch.dict("os.environ"), self.assertRaisesRegex(SystemExit, custom):
            ho.LocalVlmBackend("vllm", model=custom)

    def test_transformers_vocab_size_handles_nested_flat_and_tokenizer_fallback(self):
        cases = (
            (types.SimpleNamespace(text_config=types.SimpleNamespace(vocab_size=262144)), [0] * 10, 262144),
            (types.SimpleNamespace(vocab_size=151936), [0] * 10, 151936),
            (types.SimpleNamespace(), [0] * 4096, 4096),
        )
        for config, tokenizer, expected in cases:
            modules, calls, _, _, _ = self._fake_transformers_env(config=config, tokenizer=tokenizer)
            with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
                ho.LocalVlmBackend("transformers")
            self.assertEqual(calls["tok_info"][1]["vocab_size"], expected)

    def test_transformers_enable_thinking_passed_when_supported_and_falls_back_when_rejected(self):
        png = self._png_bytes()
        # Supported template variable: passes enable_thinking=False.
        modules, calls, _, _, _ = self._fake_transformers_env(chat_template="{% if enable_thinking %}<think>{% endif %}")
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
            ho.LocalVlmBackend("transformers").generate([png])
        self.assertIs(calls["template_kwargs"][0]["enable_thinking"], False)

        # Template without enable_thinking: omits kwarg cleanly without tripping processor kwargs warnings.
        modules, calls, _, _, _ = self._fake_transformers_env(chat_template="{% for m in messages %}{{ m }}{% endfor %}")
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
            ho.LocalVlmBackend("transformers").generate([png])
        self.assertNotIn("enable_thinking", calls["template_kwargs"][0])

        # Processor without exposed chat_template whose apply_chat_template rejects enable_thinking with TypeError.
        seen = []
        modules, _, _, Inputs, FakeTokens = self._fake_transformers_env()

        def strict_apply(talk, *, tokenize=False, add_generation_prompt=False, return_dict=False, return_tensors=None):
            seen.append((tokenize, add_generation_prompt, return_dict, return_tensors))
            return Inputs(input_ids=FakeTokens())

        modules, _, _, _, _ = self._fake_transformers_env(apply_chat_template=strict_apply)
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
            got = ho.LocalVlmBackend("transformers").generate([png, png])
        self.assertEqual(got, [json.dumps(FORM), json.dumps(FORM)])
        self.assertEqual(len(seen), 2)

    def test_transformers_expands_llm_int8_skip_modules_and_preserves_non_quantized_configs(self):
        clean_cfg = types.SimpleNamespace(
            text_config=types.SimpleNamespace(vocab_size=32000),
            quantization_config={"quant_method": "bitsandbytes", "llm_int8_skip_modules": ["vision_tower", "patch_embedder"]},
        )
        modules, calls, env_seen, _, _ = self._fake_transformers_env(config=clean_cfg)
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
            ho.LocalVlmBackend("transformers")
        self.assertEqual(env_seen["config"], ("1", "0"))
        self.assertEqual(calls["config"], (("/store/snapshots/def456",), {"local_files_only": True}))
        self.assertIs(calls["model"][1]["config"], clean_cfg)
        self.assertEqual(
            clean_cfg.quantization_config["llm_int8_skip_modules"],
            ["vision_tower", "patch_embedder", r".*\.vision_tower", r".*\.patch_embedder"],
        )
        self.assertEqual(clean_cfg.quantization_config["quant_method"], "bitsandbytes")

        # Preserves first-seen order, deduplicates repeats, and regex-escapes dots.
        dedup_cfg = types.SimpleNamespace(
            text_config=types.SimpleNamespace(vocab_size=32000),
            quantization_config={"llm_int8_skip_modules": ["vision_tower", "patch_embedder", "vision_tower", "vision_tower.proj"]},
        )
        modules, calls, _, _, _ = self._fake_transformers_env(config=dedup_cfg)
        with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
            ho.LocalVlmBackend("transformers")
        self.assertIs(calls["model"][1]["config"], dedup_cfg)
        self.assertEqual(
            dedup_cfg.quantization_config["llm_int8_skip_modules"],
            ["vision_tower", "patch_embedder", "vision_tower.proj", r".*\.vision_tower", r".*\.patch_embedder", r".*\.vision_tower\.proj"],
        )

        # Non-quantized configs stay untouched while still passing config=config.
        bare_cfg = types.SimpleNamespace(text_config=types.SimpleNamespace(vocab_size=32000))
        none_cfg = types.SimpleNamespace(text_config=types.SimpleNamespace(vocab_size=32000), quantization_config=None)
        no_skip_cfg = types.SimpleNamespace(text_config=types.SimpleNamespace(vocab_size=32000), quantization_config={"quant_method": "bitsandbytes"})
        for untouched in (bare_cfg, none_cfg, no_skip_cfg):
            modules, calls, _, _, _ = self._fake_transformers_env(config=untouched)
            with mock.patch.dict(sys.modules, modules), mock.patch.dict("os.environ"):
                ho.LocalVlmBackend("transformers")
            self.assertEqual(calls["config"], (("/store/snapshots/def456",), {"local_files_only": True}))
            self.assertIs(calls["model"][1]["config"], untouched)
        self.assertFalse(hasattr(bare_cfg, "quantization_config"))
        self.assertIsNone(none_cfg.quantization_config)
        self.assertEqual(no_skip_cfg.quantization_config, {"quant_method": "bitsandbytes"})

    def test_a_machine_without_the_runtime_or_the_weights_is_told_so(self):
        with mock.patch.dict(sys.modules, {"huggingface_hub": None}), mock.patch.dict("os.environ"), self.assertRaisesRegex(SystemExit, "no model runtime"):
            ho.LocalVlmBackend("vllm")
        hub = types.ModuleType("huggingface_hub")
        hub.snapshot_download = mock.Mock(side_effect=FileNotFoundError)
        with mock.patch.dict(sys.modules, {"huggingface_hub": hub, "vllm": types.ModuleType("vllm")}), mock.patch.dict("os.environ"), self.assertRaisesRegex(SystemExit, "does not download"):
            ho.LocalVlmBackend("vllm")


class Priors(unittest.TestCase):
    def test_every_kind_of_record_gets_known_words_and_a_reason_for_each(self):
        years = [(1890, "known"), (1912, "known"), (1938, "known"), (1960, "known"), (2005, "known"), (None, "missing"), (None, "uncertain_1900")]
        for year, status in years:
            for use in ("house", "flats", "apartments", "mixed", "shops", "office", "industry", "civic", "hotel", "unknown"):
                for floors in (1, 3, None):
                    got = hp.predict_prior(building(1, year_built=year, year_status=status, use=use, storeys_measured=floors, storeys_assessor=None, eave_m=None))
                    self.assertEqual(set(got["rules"]), set(hp.AXES))
                    self.assertNotIn(None, got["rules"].values())
                    hp.check_labels(got["rules"], "prior")
                    self.assertTrue(all(got["why"][a] or a == "sockets" for a in hp.AXES))

    def test_a_year_nobody_knew_is_taken_from_the_neighbourhood_and_said_to_be(self):
        known = hp.predict_prior(building(1, year_built=1938, hood="Sunset/Parkside"))
        for status in ("missing", "uncertain_1900", "out_of_range"):
            # A year that came along with such a status must not be used either.
            for year in (None, 1900):
                got = hp.predict_prior(building(1, year_built=year, year_status=status, hood="Sunset/Parkside"))
                self.assertEqual(got["rules"], known["rules"])
                self.assertIn(f"year:{status}", got["uncertain"])
                self.assertIn("usual_here:1930-1945", got["why"]["windows"])
        self.assertEqual(known["uncertain"], [])

    def test_a_shared_parcel_does_not_speak_for_one_of_its_buildings(self):
        for status in ("multi_building", "ambiguous", "missing"):
            told = hp.features(building(1, parcel=status, year_built=2005, use="office", units=90, storeys_assessor=9, registered_naics=["722511"]))
            self.assertEqual((told["era"], told["units"], told["use"], told["storeys"], told["shopfront"]), ("unknown", None, "assumed_flats", 3, "none"))
            self.assertIn(f"year:parcel_{status}", hp.predict_prior(building(1, parcel=status))["uncertain"])
        self.assertEqual(hp.features(building(1, parcel="multi_building", place_categories=["bakery"]))["shopfront"], "place")

    def test_shops_come_from_places_floor_area_or_trades_but_not_from_landlords(self):
        for facts, ground in (
            ({"place_categories": ["coffee"]}, "shop"),
            ({"use": "mixed", "registered_naics": ["531110"]}, "shop"),
            ({"use": "shops", "registered_naics": ["722511"]}, "shop"),
            ({"registered_naics": ["722511"]}, "garage_stoop"),
            ({"registered_naics": ["531110"]}, "garage_stoop"),
            ({"use": "house", "registered_naics": ["445110"]}, "garage_stoop"),
        ):
            self.assertEqual(hp.predict_prior(building(1, **facts))["rules"]["ground"], ground, facts)
        self.assertEqual(hp.predict_prior(building(1, place_categories=["bar", "coffee"]))["rules"]["sockets"], ["awning", "fascia", "blade"])

    def test_the_recorded_storeys_count_only_where_they_fit_under_the_eave(self):
        self.assertEqual(hp.features(building(1, storeys_assessor=2, storeys_measured=3, eave_m=9.5))["storeys"], 2)
        self.assertEqual(hp.features(building(1, storeys_assessor=1, storeys_measured=4, eave_m=12.5))["storeys"], 4)

    def test_nothing_about_the_photographs_reaches_the_prior(self):
        class Blind(dict):
            def __getitem__(self, key):
                if key in ("fronts", "poses_facing", "poses_within_radius", "survey_id"):
                    raise AssertionError(f"the prior read {key}")
                return super().__getitem__(key)

            def get(self, key, other=None):
                return self[key] if key in self else other

        hp.predict_prior(Blind(building(1)))


def fused(**fields):
    return {"v": 1, "status": "partial", "fields": fields, "abstained": {}}


def street(n, wrong=0):
    """`n` buildings of two kinds whose photographs differ from the prior in a way the records can tell: flats of the
    twenties have garages and round bays, houses of the sixties stay as the prior has them. Every `wrong`th is an exception."""
    rows, seen = [], {}
    for i in range(n):
        flats = i % 2 == 0
        b = building(1000 + i) if flats else building(1000 + i, year_built=1960, use="house", units=1, storeys_assessor=2, storeys_measured=2, eave_m=6.2)
        prior = hp.predict_prior(b)["rules"]
        truth = {**prior, "ground": "garage", "bay": "round", "sockets": ["plant"]} if flats else prior
        if wrong and i % wrong == 0:
            truth = {**truth, "ground": "court"}
        rows.append(b)
        seen[b["id"]] = fused(**truth)
    return rows, seen


class Learned(unittest.TestCase):
    HELD = [f"{n:016x}" for n in range(1, 4)]

    def test_what_photographs_show_beats_the_prior_on_buildings_not_fitted(self):
        rows, seen = street(80, wrong=9)
        model = hp.fit_rule_predictor(rows[:40], {b["id"]: seen[b["id"]] for b in rows[:40]}, self.HELD)
        self.assertEqual(len(model["trained_on"]), 40)
        judged = rows[40:]
        report = hp.evaluate_holdout({b["id"]: hp.predict_rules(model, b)["rules"] for b in judged}, {b["id"]: seen[b["id"]]["fields"] for b in judged},
                                     {b["id"]: hp.predict_prior(b)["rules"] for b in judged}, model["trained_on"])
        self.assertEqual(report["joint"]["fronts"], 40)
        self.assertGreater(report["joint"]["learned"]["accuracy_pct"], 80)
        self.assertGreater(report["axes"]["bay"]["delta_pp"], 40)
        self.assertEqual((report["axes"]["skin"]["delta_pp"], report["gate"]["decision"]), (0.0, "go"))

    def test_the_result_is_plain_json_and_does_not_hang_on_the_order(self):
        rows, seen = street(30)
        model = hp.fit_rule_predictor(rows, seen, self.HELD)
        again = hp.fit_rule_predictor(rows[::-1], dict(reversed(seen.items())), self.HELD[::-1])
        self.assertEqual(hc.encoded(model), hc.encoded(again))
        back = json.loads(json.dumps(model))
        self.assertEqual(hp.predict_rules(back, rows[0]), hp.predict_rules(model, rows[0]))

    def test_little_support_or_little_agreement_leaves_the_prior(self):
        rows, seen = street(8)  # four of each kind
        got = hp.predict_rules(hp.fit_rule_predictor(rows, seen, self.HELD), rows[0])
        self.assertEqual(got["source"]["bay"], "prior")
        self.assertEqual(got["rules"], hp.predict_prior(rows[0])["rules"])
        flats = [building(100 + i) for i in range(20)]
        split = {b["id"]: fused(bay=("round", "square")[i % 2]) for i, b in enumerate(flats)}
        got = hp.predict_rules(hp.fit_rule_predictor(flats, split, self.HELD), flats[0])
        self.assertEqual((got["rules"]["bay"], got["source"]["bay"]), ("canted", "prior"))
        even = hp.predict_rules(hp.fit_rule_predictor([], {}, self.HELD), flats[0])
        self.assertEqual((even["rules"], set(even["source"].values())), (hp.predict_prior(flats[0])["rules"], {"prior"}))

    def test_a_field_the_views_left_out_teaches_nothing(self):
        rows, seen = street(20)
        for row in seen.values():
            del row["fields"]["bay"]
            row["abstained"] = {"bay": "single_view", "sockets.plant": "disagreed"}
        model = hp.fit_rule_predictor(rows, seen, self.HELD)
        self.assertEqual((model["tables"]["bay"], model["tables"]["sockets.plant"]), ([{}] * len(hp.CONTEXTS),) * 2)
        self.assertTrue(model["tables"]["sockets.awning"][0])

    def test_a_held_out_building_stops_the_fit_however_it_gets_in(self):
        rows, seen = street(12)
        id = rows[3]["id"]
        for held in ([id], [id.upper()], ["0x" + id.lstrip("0")]):
            with self.assertRaisesRegex(ValueError, "noe_holdout"):
                hp.fit_rule_predictor(rows, seen, held)
            with self.assertRaisesRegex(ValueError, "noe_holdout"):  # its observation alone
                hp.fit_rule_predictor([b for b in rows if b["id"] != id], seen, held)
            with self.assertRaisesRegex(ValueError, "noe_holdout"):  # its records alone
                hp.fit_rule_predictor(rows, {}, held)
        with self.assertRaisesRegex(ValueError, "without the keys"):
            hp.fit_rule_predictor(rows, seen, [])
        with self.assertRaisesRegex(ValueError, hc.HELD_OUT):
            hp.fit_rule_predictor([*rows, building(5000, hood=hc.HELD_OUT)], seen, self.HELD)

    def test_only_a_models_observations_of_the_fitting_splits_are_read(self):
        good = {"split": "clay_powell", "synthetic": False, "release": "r", "buildings": [{"id": "a", "fronts": [{"primary": False, "fused": 1}, {"primary": True, "fused": 2}]}]}
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "o.json"
            for over, says in (({}, None), ({"split": "noe_holdout"}, "noe_holdout"), ({"synthetic": True}, "mock"), ({"release": "s"}, "release")):
                path.write_text(json.dumps({**good, **over}))
                if says is None:
                    self.assertEqual(hp.read_observations([path], {"release": "r"}), {"a": 2})
                else:
                    with self.assertRaisesRegex(ValueError, says):
                        hp.read_observations([path], {"release": "r"})


class Judging(unittest.TestCase):
    @staticmethod
    def fronts(n, right, **over):
        """`n` fronts of which the first `right` are answered as the truth has them."""
        truth = {"ground": "shop", "bay": "none", "windows": "sash", **over}
        return {str(i): truth if i < right else {**truth, "bay": "round"} for i in range(n)}

    def test_the_gate_is_ten_points_of_the_same_fronts(self):
        truth = self.fronts(20, 20)
        for learned, prior, points, decision in ((12, 10, 10.0, "go"), (11, 10, 5.0, "no_go"), (10, 12, -10.0, "no_go")):
            got = hp.evaluate_holdout(self.fronts(20, learned), truth, self.fronts(20, prior))
            self.assertEqual((got["joint"]["delta_pp"], got["gate"]["decision"]), (points, decision))
            self.assertEqual(got["axes"]["ground"]["learned"]["accuracy_pct"], 100.0)
        # 3 of 29 is 10.3 points, 3 of 31 is 9.7: the counts decide, not the rounded figure.
        for n, decision in ((29, "go"), (31, "no_go"), (11, "too_few_fronts")):
            self.assertEqual(hp.evaluate_holdout(self.fronts(n, 8), self.fronts(n, n), self.fronts(n, 5))["gate"]["decision"], decision)

    def test_saying_nothing_is_not_being_right(self):
        truth = self.fronts(4, 4, sockets=["awning", "blade"])
        said = {i: {**truth[i], "sockets": ["blade", "awning"], **({"bay": None} if i == "0" else {})} for i in truth}
        got = hp.evaluate_holdout(said, truth, truth)
        self.assertEqual(got["axes"]["bay"]["learned"], {"correct": 3, "answered": 3, "accuracy_pct": 75.0, "precision_pct": 100.0, "abstention_pct": 25.0})
        self.assertEqual((got["joint"]["delta_pp"], got["axes"]["sockets"]["learned"]["correct"]), (-25.0, 4))

    def test_a_field_nobody_could_tell_is_not_counted(self):
        truth = {**self.fronts(4, 4), "0": {"ground": "shop", "bay": None, "windows": "sash"}}
        got = hp.evaluate_holdout(self.fronts(4, 4), truth, self.fronts(4, 4))
        self.assertEqual((got["axes"]["ground"]["fronts"], got["axes"]["bay"]["fronts"], got["joint"]["fronts"], got["axes"]["skin"]["fronts"]), (4, 3, 3, 0))
        self.assertIsNone(got["axes"]["skin"]["delta_pp"])

    def test_unlike_fronts_unknown_words_and_fitted_buildings_are_refused(self):
        full, short = self.fronts(4, 4), self.fronts(3, 3)
        for args in ((short, full, full), (full, full, short)):
            with self.assertRaisesRegex(ValueError, "same fronts"):
                hp.evaluate_holdout(*args)
        for bad in ({"bay": "bow"}, {"door": "red"}, {"sockets": ["rail"]}, {"sockets": "awning"}):
            with self.assertRaises(ValueError):
                hp.evaluate_holdout({"0": {}}, {"0": bad}, {"0": {}})
        with self.assertRaisesRegex(ValueError, "judging"):
            hp.evaluate_holdout(full, full, full, trained_on=["2"])


class Pilot(unittest.TestCase):
    def setUp(self):
        self.rows, self.seen = street(24)
        self.noe = [building(n, hood=hc.HELD_OUT) for n in range(1, 14)]
        self.census = {"release": "r", "splits": {"clay_powell": {"buildings": self.rows[:4]}, "multi_neighbourhood_sample": {"buildings": self.rows[4:]}, "noe_holdout": {"buildings": self.noe}}}

    def test_every_building_is_accounted_for_and_the_held_out_block_is_only_predicted(self):
        plain = hp.pilot(self.census)
        self.assertEqual((plain["counts"]["buildings"], len(plain["buildings"]), "learned" in plain), (37, 37, False))
        for axis in ("ground", "bay", "roofEdge", "windows", "skin"):
            self.assertEqual(sum(plain["counts"]["all"][axis].values()), 37)
        truth = {b["id"]: {"ground": "garage", "bay": "round", "windows": "sash"} for b in self.noe}
        got = hp.pilot(self.census, self.seen, truth)
        self.assertEqual(got["buildings"], plain["buildings"])  # the priors do not move when photographs come
        self.assertFalse(set(got["model"]["trained_on"]) & set(truth))
        self.assertEqual((got["evaluation"]["joint"]["delta_pp"], got["evaluation"]["gate"]["decision"]), (100.0, "go"))

    def test_a_census_or_a_truth_that_mixes_the_splits_is_refused(self):
        with self.assertRaisesRegex(ValueError, "outside noe_holdout"):
            hp.pilot(self.census, self.seen, {self.rows[0]["id"]: {}})
        with self.assertRaisesRegex(ValueError, "noe_holdout"):
            hp.pilot(self.census, {**self.seen, self.noe[0]["id"]: fused(bay="round")})
        self.census["splits"]["clay_powell"]["buildings"].append(self.noe[0])
        with self.assertRaisesRegex(ValueError, "share buildings"):
            hp.pilot(self.census)

    def test_view_audit_doubtful_rejects_audited_off_target_views(self):
        audited = ho.load_view_audit_doubtful()
        self.assertIn("b4df669bba02a895-0-0", audited)
        self.assertEqual(len(audited), 11)
        # Even when a raw manifest marks an audited off-target view `doubtful=False`, `fuse_observations` refuses it!
        view = {"name": "b4df669bba02a895-0-0", "doubtful": False, "observation": dict(FORM), "independent_pass": False, "role": "main"}
        got = ho.fuse_observations([view], min_views=1)
        self.assertEqual(got["status"], "abstained")
        self.assertEqual(got["fields"], {})
        self.assertEqual(got["abstained"]["ground"], "doubtful_pose")


if __name__ == "__main__":
    unittest.main()
