"""Automatic blind-generalization scorecard for SF whole-building priors and wall colours (#2580).

One command reporting:
  - Storeys accuracy (+ MAE) vs always-commonest baseline
  - Ground-floor accuracy (+ fictional-storefront count) vs always-commonest baseline
  - Bay-window accuracy vs always-commonest baseline
  - Roof-edge accuracy vs always-commonest baseline
  - Wall colour Lab dE (median & mean) for holdout blind (leave-one-neighbourhood-out) and non-holdout
    (leave-one-building-out neighbourhood + citywide fallback) vs constant-colour and raw tile-wall baselines
  - Per-neighbourhood breakdown and optional out-of-sample split (`--exclude-hood ...`)

Data hygiene:
  - `doubtful` views and occluded/disagreeing fields are treated as unscored (`house_observe.fuse_observations`).
  - Unsettled captures (`settled == False` or `status == "timeout"` in `--captures`) are treated as unscored.
  - Measured wall colours filter strictly to `trust >= 1` (`--min-trust`), never peeking at the scored building or
    (in blind LONO mode) its neighbourhood.

    PY=~/.village/engine/bay/venv/bin/python
    PYTHONPATH=engine/bay $PY engine/bay/score_blind.py --exclude-hood "Outer Richmond"
    PYTHONPATH=engine/bay $PY engine/bay/score_blind.py --bay-dir /path/to/old/engine/bay --exclude-hood "Outer Richmond"
"""

import argparse
import importlib.util
import json
import struct
import sys
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

import bake_houses as bh
import bake_traits as bt
import house_census as hc
import house_observe as ho
import house_priors as hp

DEFAULT_MANIFEST = Path.home() / ".village/ws4/census/pilot-manifest.json"
DEFAULT_OBSERVATIONS = (
    Path.home() / ".village/ws4/priors/observations/clay_powell_gemma4_31b/observations.json",
    Path.home() / ".village/ws4/priors/observations/multi_unmarked_gemma4_31b/observations.json",
)
DEFAULT_COLOURS = bh.DEFAULT_MEASURED_COLOURS
DEFAULT_PHOTO_STOREYS_CORRECTIONS = Path(__file__).resolve().parent / "photo_storeys_corrections.json"
# Untouched confirmation neighbourhoods excluded from default practice scoring and measured colour pools (#2580).
# Portola (`2f5912a59`), Japantown (`9c9bacf65`), and Russian Hill (`33af64fbf`) were confirmed and moved to practice.
RESERVED_CONFIRMATION_HOODS = bh.RESERVED_CONFIRMATION_HOODS
DEFAULT_RESERVED_HOODS = bh.DEFAULT_PROTECTED_HOODS
# StuccoApartment fallback body palette bytes (`stucco_apartment.rs:22-25`: colour(3,0), colour(2,1), colour(3,1), colour(1,2))
LEGACY_SCHEME_FALLBACK_CIS = (46, 37, 47, 28)


def load_bay_modules(bay_dir=None):
    """Load `(house_priors, bake_houses)` from `bay_dir` (for apples-to-apples before/after scoring) or current repo."""
    if bay_dir is None:
        return hp, bh
    root = Path(bay_dir).expanduser().resolve()

    def _load(mod_name, filename):
        path = root / filename
        if not path.is_file():
            raise FileNotFoundError(f"expected {path} inside --bay-dir {root}")
        spec = importlib.util.spec_from_file_location(mod_name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    # Isolate sibling bay module cache while importing from `bay_dir` so old `bake_houses` / `bake_traits`
    # never accidentally bind to the current repo's `sys.modules["house_priors"]`.
    root_str = str(root)
    sibling_names = ("house_census", "house_views", "house_observe", "house_priors", "bake_traits", "bake_houses")
    saved_mods = {name: sys.modules.pop(name) for name in sibling_names if name in sys.modules}
    sys.path.insert(0, root_str)
    try:
        hp_mod = _load("_score_bay_house_priors", "house_priors.py")
        sys.modules["house_priors"] = hp_mod
        if (root / "bake_traits.py").is_file():
            sys.modules["bake_traits"] = _load("_score_bay_bake_traits", "bake_traits.py")
        bh_mod = _load("_score_bay_bake_houses", "bake_houses.py")
    finally:
        if sys.path and sys.path[0] == root_str:
            sys.path.pop(0)
        for name in sibling_names:
            sys.modules.pop(name, None)
        sys.modules.update(saved_mods)
    return hp_mod, bh_mod


def load_unsettled_capture_ids(paths):
    """Read capture logs (JSON or JSONL) and return canonical building keys whose capture did not settle."""
    unsettled = set()
    for raw_path in paths or ():
        path = Path(raw_path).expanduser()
        text = path.read_text().strip()
        if not text:
            continue
        rows = []
        if text.startswith("{") or text.startswith("["):
            doc = json.loads(text)
            if isinstance(doc, list):
                rows = doc
            elif isinstance(doc, dict):
                if isinstance(doc.get("captures"), list):
                    rows = doc["captures"]
                elif isinstance(doc.get("shots"), list):
                    rows = doc["shots"]
                elif isinstance(doc.get("buildings"), list):
                    rows = doc["buildings"]
                else:
                    for k, v in doc.items():
                        if isinstance(v, dict):
                            rows.append({"id": k, **v})
        else:
            for line in text.splitlines():
                s = line.strip()
                if s:
                    rows.append(json.loads(s))
        for r in rows:
            if not isinstance(r, dict):
                continue
            bid = r.get("id") or r.get("building_id") or r.get("key")
            if not bid:
                continue
            settled = r.get("settled")
            status = str(r.get("status") or "").strip().lower()
            is_unsettled = (settled is False) or (status in ("timeout", "unsettled", "cancelled", "failed", "error"))
            if is_unsettled:
                unsettled.add(hp.key_of(bid))
    return unsettled


def _read_observations_rows(paths, buildings_by_id, unsettled_ids=()):
    """Fuse every photographed building's primary front (`min_views=1`), skipping doubtful views and unsettled captures."""
    unsettled = {hp.key_of(v) for v in (unsettled_ids or ())}
    fused_by_id = {}
    stats = {
        "photographed_buildings": 0,
        "scored_buildings": 0,
        "skipped_doubtful_buildings": 0,
        "skipped_unsettled_buildings": 0,
        "skipped_missing_census": 0,
    }
    seen_ids = set()
    for raw_path in paths:
        doc = json.loads(Path(raw_path).expanduser().read_text())
        if doc.get("synthetic"):
            raise ValueError(f"{raw_path} is synthetic and cannot be scored")
        for b in doc.get("buildings") or ():
            bk = hp.key_of(b["id"])
            if bk in seen_ids:
                continue
            seen_ids.add(bk)
            census_b = buildings_by_id.get(bk)
            if census_b is None:
                stats["skipped_missing_census"] += 1
                continue
            fronts = b.get("fronts") or ()
            if not any(fr.get("views") for fr in fronts):
                continue
            stats["photographed_buildings"] += 1
            if bk in unsettled:
                stats["skipped_unsettled_buildings"] += 1
                continue
            fused, _views = bt.select_front_observation(b, census_b, min_views=1)
            if not fused or not fused.get("fields"):
                stats["skipped_doubtful_buildings"] += 1
                continue
            stats["scored_buildings"] += 1
            fused_by_id[bk] = (census_b, fused)
    return fused_by_id, stats


def _read_tile_wall_bytes_for_keys(colour_rows, release_root, pin_path):
    """Read raw `BAY1` L0 tile `wall_ci` bytes for every building in `colour_rows` (if the release exists on disk)."""
    root = Path(release_root).expanduser()
    pin = Path(pin_path).expanduser()
    if not (root.is_dir() and pin.is_file()):
        return {}
    manifest_path = root / json.loads(pin.read_text())["manifest"]
    if not manifest_path.is_file():
        return {}
    level0 = next(v for v in json.loads(manifest_path.read_text())["levels"] if v["level"] == 0)
    tiles_map = level0["tiles"]

    wanted_keys = {}
    tiles_needed = set()
    for r in colour_rows:
        quad = r.get("key_quad")
        if quad is None:
            continue
        x, z, w, d = quad
        wanted_keys[r["bk"]] = True
        tx, tz = (x + x + w) // 2 // hc.TILE, (z + z + d) // 2 // hc.TILE
        for dx in (-1, 0, 1):
            for dz in (-1, 0, 1):
                name = f"{tx + dx}_{tz + dz}"
                if name in tiles_map:
                    tiles_needed.add(name)

    found = {}
    for name in sorted(tiles_needed):
        data = (manifest_path.parent / tiles_map[name]["path"]).read_bytes()
        h = struct.unpack_from("<16i", data)
        if h[0] != 0x31594142 or not h[12]:
            continue
        at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
        rows = np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6)
        verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
        for start, count, wall, _trim, _style, _base in rows.tolist():
            if count < 3:
                continue
            vs = verts[start : start + count]
            bounds = (int(vs[:, 0].min()), int(vs[:, 1].min()), int(vs[:, 0].max()), int(vs[:, 1].max()))
            bk = f"{hc.pack_key(bounds):016x}"
            if bk in wanted_keys and bk not in found:
                found[bk] = (int(wall) >> 8) & 0xFF
    return found


def _load_trusted_colour_rows(
    colours_path,
    *,
    nhoods_path=None,
    quality_path=None,
    exclusions_path=bh.DEFAULT_COLOUR_AUDIT_EXCLUSIONS,
    require_quality=True,
    min_trust=1,
    unsettled_ids=(),
):
    """Load `trust >= min_trust` rows from `colours.jsonl` with resolved neighbourhood, quality sidecar, and audit exclusions."""
    src_path = Path(colours_path).expanduser()
    unsettled = {hp.key_of(v) for v in (unsettled_ids or ())}
    quality_rows = None
    resolved_quality = None
    if require_quality or quality_path is not None:
        resolved_quality = Path(quality_path).expanduser() if quality_path is not None else src_path.with_name("quality.json")
        quality_rows = bh.load_colour_quality_sidecar(resolved_quality)
    audit_exclusions = bh.load_colour_audit_exclusions(exclusions_path)
    resolved_nhoods = Path(nhoods_path).expanduser() if nhoods_path is not None else (src_path.parent / "nhoods.geojson")
    if not resolved_nhoods.is_file():
        resolved_nhoods = None
    nhoods_index = None

    rows = []
    skipped_unsettled = 0
    for raw_line in src_path.read_text().splitlines():
        line = raw_line.strip()
        if not line:
            continue
        row = json.loads(line)
        body = row.get("body")
        if not isinstance(body, dict) or int(body.get("trust") or 0) < int(min_trust):
            continue
        raw_lab = body.get("lab")
        if not isinstance(raw_lab, (list, tuple)) or len(raw_lab) != 3:
            continue
        lab = np.asarray(raw_lab, dtype="f4")
        if not np.all(np.isfinite(lab)):
            continue
        quad = row.get("key")
        if isinstance(quad, (list, tuple)) and len(quad) == 4:
            x, z, w, d = (int(v) for v in quad)
            key_int = hc.pack_key((x, z, x + w, z + d))
            bk = f"{key_int:016x}"
            key_quad = (x, z, w, d)
        elif row.get("id") is not None:
            bk = hp.key_of(row["id"])
            key_int = int(bk, 16)
            key_quad = None
        else:
            continue
        if bk in unsettled:
            skipped_unsettled += 1
            continue
        if quality_rows is not None:
            qentry = quality_rows.get(bk)
            if qentry is None:
                raise ValueError(f"measured colour row {bk} missing from quality sidecar {resolved_quality}")
            if qentry.get("distrust"):
                continue
        if bk in audit_exclusions:
            continue
        hood = row.get("neighbourhood")
        if hood is None and key_quad is not None and resolved_nhoods is not None:
            if nhoods_index is None:
                nhoods_index = bh._load_nhoods_index(resolved_nhoods)
            hood = bh._lookup_nhood_for_key(key_quad, nhoods_index)
        ci = int(bt.match_photo_palette_index(lab, max_index=bh.MAX_WALL_CI))
        rows.append(
            {
                "bk": bk,
                "key_int": key_int,
                "key_quad": key_quad,
                "neighbourhood": hood or "Unknown",
                "lab": lab,
                "truth_ci": ci,
            }
        )
    return rows, skipped_unsettled


def _most_common_accuracy(truth_values):
    """Always-commonest baseline accuracy over `truth_values`: `(correct, total, label)`."""
    if not truth_values:
        return 0, 0, None
    counts = Counter(truth_values)
    best_label, best_count = max(counts.items(), key=lambda kv: (kv[1], str(kv[0])))
    return best_count, len(truth_values), best_label


def _pct(ok, n):
    return round(100.0 * ok / n, 1) if n else None


def flat_window_count_for_width(w_q, total_floors, *, win_mode="grouped", arched=False, brick=False):
    """Exact mirror of `engine/core/src/houses/common.rs::plan_upper_layout` flat-front upper window count.

    Verified bit-for-bit against Rust `plan_upper_layout` across widths, styles, and floor counts in both
    `engine/core/src/houses/tests.rs` and `engine/bay/test_score_blind.py`.
    """
    min_sym_w = 140 if arched else 160
    if int(total_floors or 0) < 2 or int(w_q) < min_sym_w:
        return None
    # WALL (8) + 18 on each side => lo = 26, hi = w - 26 => span = max(40, w - 52).
    span = max(40, int(w_q) - 52)
    rust_round = lambda v: int(v + 0.5)  # f32::round() for positive spans
    if arched:
        if int(total_floors) >= 3 and span >= 96:
            return max(1, min(6, rust_round(span / 160.0))) * 2
        return max(1, min(8, rust_round(span / 124.0)))
    wide_t = max(0.0, min(1.0, (span - 260.0) / 340.0))
    if brick:
        pitch = 132.0 + 60.0 * wide_t
    elif win_mode == "ribbon":
        pitch = 168.0 + 28.0 * wide_t
    elif win_mode == "sash":
        pitch = 120.0 + 48.0 * wide_t
    else:
        pitch = 132.0 + 52.0 * wide_t
    return max(1, min(10, rust_round(span / pitch)))


def predict_flat_window_count(building, pred_rules, pred_floors):
    """Mirror `engine/core/src/houses/common.rs::plan_upper_layout` flat-front upper window count for supporting score."""
    if (pred_floors or 0) < 2 or pred_rules.get("bay") not in ("none", None):
        return None
    w_m = (
        (building.get("measured") or {}).get("width_m")
        or (building.get("facts") or {}).get("width_m")
        or building.get("width_m")
    )
    if not w_m:
        frs = building.get("fronts") or ()
        if frs:
            w_m = frs[0].get("length_m")
    if not w_m:
        return None
    w_q = int(float(w_m) * 40.0 + 0.5)
    f = hp.features(building)
    arched = f["use"] == "civic" and f["period"] in ("to-1906", "1907-1929")
    return flat_window_count_for_width(
        w_q,
        pred_floors,
        win_mode=pred_rules.get("windows") or "grouped",
        arched=arched,
        brick=(pred_rules.get("skin") == "brick"),
    )


def load_photo_storeys_corrections(path=None, *, reserved_hoods=DEFAULT_RESERVED_HOODS):
    """Load optional photo-checked storey corrections without ever mutating raw machine reads.

    Any entry belonging to a reserved neighbourhood raises `ValueError` so holdout isolation is enforced."""
    src = DEFAULT_PHOTO_STOREYS_CORRECTIONS if path is None else Path(path).expanduser()
    if src is None or not Path(src).is_file():
        return {}
    doc = json.loads(Path(src).read_text())
    reserved = set(reserved_hoods or ())
    out = {}
    for raw_id, entry in (doc.get("buildings") or {}).items():
        hood = str(entry.get("neighbourhood") or "")
        if hood in reserved:
            raise ValueError(f"photo_storeys_corrections entry {raw_id} belongs to reserved neighbourhood {hood!r}")
        out[hp.key_of(raw_id)] = {
            "floors": int(entry["floors"]),
            "neighbourhood": hood,
            "reason": str(entry.get("reason") or ""),
        }
    return out


def _summarize_structural(records):
    """Aggregate storeys (raw machine reads + optional photo-checked), ground-floor (with fake_shops), bay-window, and roof-edge accuracy."""
    fl_truth, fl_ok, fl_abs_err = [], 0, []
    fl_pc_truth, fl_pc_ok, fl_pc_abs_err = [], 0, []
    gr_truth, gr_ok, fake_shops = [], 0, 0
    bay_truth, bay_ok = [], 0
    bay_any_tp, bay_any_fp, bay_any_fn, bay_any_tn = 0, 0, 0, 0
    rf_truth, rf_ok = [], 0
    win_abs_err, win_signed_err, win_exact, win_within1 = [], [], 0, 0

    for r in records:
        if r["truth_floors"] is not None:
            fl_truth.append(r["truth_floors"])
            if r["pred_floors"] == r["truth_floors"]:
                fl_ok += 1
            if r["pred_floors"] is not None:
                fl_abs_err.append(abs(int(r["pred_floors"]) - int(r["truth_floors"])))
        if r.get("truth_floors_photo_checked") is not None:
            fl_pc_truth.append(r["truth_floors_photo_checked"])
            if r["pred_floors"] == r["truth_floors_photo_checked"]:
                fl_pc_ok += 1
            if r["pred_floors"] is not None:
                fl_pc_abs_err.append(abs(int(r["pred_floors"]) - int(r["truth_floors_photo_checked"])))
        if r["truth_ground"] is not None:
            gr_truth.append(r["truth_ground"])
            if r["pred_ground"] == r["truth_ground"]:
                gr_ok += 1
            if r["pred_ground"] == "shop" and r["truth_ground"] != "shop":
                fake_shops += 1
        if r["truth_bay"] is not None:
            bay_truth.append(r["truth_bay"])
            if r["pred_bay"] == r["truth_bay"]:
                bay_ok += 1
            t_has = r["truth_bay"] != "none"
            p_has = r["pred_bay"] not in ("none", None)
            if t_has and p_has:
                bay_any_tp += 1
            elif (not t_has) and p_has:
                bay_any_fp += 1
            elif t_has and (not p_has):
                bay_any_fn += 1
            else:
                bay_any_tn += 1
        if r["truth_roof"] is not None:
            rf_truth.append(r["truth_roof"])
            if r["pred_roof"] == r["truth_roof"]:
                rf_ok += 1
        if r.get("truth_win_count") is not None and r.get("pred_win_count") is not None:
            diff = int(r["pred_win_count"]) - int(r["truth_win_count"])
            win_signed_err.append(diff)
            win_abs_err.append(abs(diff))
            if diff == 0:
                win_exact += 1
            if abs(diff) <= 1:
                win_within1 += 1

    fl_base_ok, fl_n, fl_mode = _most_common_accuracy(fl_truth)
    fl_pc_base_ok, fl_pc_n, fl_pc_mode = _most_common_accuracy(fl_pc_truth)
    gr_base_ok, gr_n, gr_mode = _most_common_accuracy(gr_truth)
    bay_base_ok, bay_n, bay_mode = _most_common_accuracy(bay_truth)
    rf_base_ok, rf_n, rf_mode = _most_common_accuracy(rf_truth)
    return {
        "storeys": {
            "correct": fl_ok,
            "total": fl_n,
            "pct": _pct(fl_ok, fl_n),
            "mae": round(float(np.mean(fl_abs_err)), 3) if fl_abs_err else None,
            "baseline_correct": fl_base_ok,
            "baseline_pct": _pct(fl_base_ok, fl_n),
            "baseline_label": fl_mode,
        },
        "storeys_photo_checked": {
            "correct": fl_pc_ok,
            "total": fl_pc_n,
            "pct": _pct(fl_pc_ok, fl_pc_n),
            "mae": round(float(np.mean(fl_pc_abs_err)), 3) if fl_pc_abs_err else None,
            "baseline_correct": fl_pc_base_ok,
            "baseline_pct": _pct(fl_pc_base_ok, fl_pc_n),
            "baseline_label": fl_pc_mode,
        },
        "ground": {
            "correct": gr_ok,
            "total": gr_n,
            "pct": _pct(gr_ok, gr_n),
            "fake_shops": fake_shops,
            "baseline_correct": gr_base_ok,
            "baseline_pct": _pct(gr_base_ok, gr_n),
            "baseline_label": gr_mode,
        },
        "bay": {
            "correct": bay_ok,
            "total": bay_n,
            "pct": _pct(bay_ok, bay_n),
            "baseline_correct": bay_base_ok,
            "baseline_pct": _pct(bay_base_ok, bay_n),
            "baseline_label": bay_mode,
        },
        "bay_any": {
            "tp": bay_any_tp,
            "fp": bay_any_fp,
            "fn": bay_any_fn,
            "tn": bay_any_tn,
            "actual_bays": bay_any_tp + bay_any_fn,
            "correct": bay_any_tp + bay_any_tn,
            "total": bay_n,
            "pct": _pct(bay_any_tp + bay_any_tn, bay_n),
        },
        "roofEdge": {
            "correct": rf_ok,
            "total": rf_n,
            "pct": _pct(rf_ok, rf_n),
            "baseline_correct": rf_base_ok,
            "baseline_pct": _pct(rf_base_ok, rf_n),
            "baseline_label": rf_mode,
        },
        "windows": {
            "exact": win_exact,
            "within1": win_within1,
            "total": len(win_abs_err),
            "bias": round(float(np.mean(win_signed_err)), 2) if win_signed_err else None,
            "mae": round(float(np.mean(win_abs_err)), 2) if win_abs_err else None,
        },
    }


def _summarize_colour_errors(records):
    """Aggregate median and mean Lab dE for model blind/non-holdout colours vs constant-colour and tile baselines."""
    if not records:
        return None

    def _stats(key):
        vals = [r[key] for r in records if r.get(key) is not None]
        if not vals:
            return None
        return {"n": len(vals), "median_de": round(float(np.median(vals)), 2), "mean_de": round(float(np.mean(vals)), 2)}

    return {
        "n": len(records),
        "blind_lono": _stats("de_blind_lono"),
        "hood_loo": _stats("de_hood_loo"),
        "constant_baseline": _stats("de_constant"),
        "tile_baseline": _stats("de_tile"),
    }


def score_blind(
    census,
    observation_paths,
    *,
    colours_path=None,
    nhoods_path=None,
    colour_traits_path=None,
    release_root=bh.DEFAULT_RELEASE,
    pin_path=hc.PIN,
    captures_paths=(),
    exclude_hoods=(),
    reserved_hoods=DEFAULT_RESERVED_HOODS,
    unlock_hoods=(),
    bay_dir=None,
    min_trust=bh.DEFAULT_MIN_COLOUR_TRUST,
    min_hood_support=bh.DEFAULT_MIN_HOOD_COLOUR_SUPPORT,
    core_fraction=None,
):
    """Compute full blind generalization scorecard (overall, out-of-sample, and per-neighbourhood).

    Reserved confirmation neighbourhoods (`reserved_hoods`, defaulting to `DEFAULT_RESERVED_HOODS`) are excluded
    from BOTH structural scoring and measured colour pools so unseen neighbourhoods never leak into totals or pools.
    """
    if unlock_hoods:
        unlock_set = set(unlock_hoods)
        if hc.HELD_OUT in unlock_set:
            raise ValueError(f"cannot unlock permanent holdout neighbourhood {hc.HELD_OUT!r}")
        reserved_hoods = tuple(h for h in reserved_hoods if h not in unlock_set)
    hp_mod, bh_mod = load_bay_modules(bay_dir)
    if core_fraction is None:
        core_fraction = float(getattr(bh_mod, "DEFAULT_COLOUR_CORE_FRACTION", bh.DEFAULT_COLOUR_CORE_FRACTION))
    reserved_set = set(reserved_hoods or ())
    all_splits = bt.manifest_splits(census)
    buildings_by_id = {hp.key_of(b["id"]): b for rows in all_splits.values() for b in rows}
    unsettled_ids = load_unsettled_capture_ids(captures_paths)
    raw_fused_by_id, obs_stats = _read_observations_rows(observation_paths, buildings_by_id, unsettled_ids=unsettled_ids)
    fused_by_id = {}
    skipped_reserved_obs = 0
    for bk, item in raw_fused_by_id.items():
        b = item[0]
        if (b.get("neighbourhood") or "") in reserved_set:
            skipped_reserved_obs += 1
            continue
        fused_by_id[bk] = item
    obs_stats["skipped_reserved_buildings"] = skipped_reserved_obs
    obs_stats["scored_buildings"] = len(fused_by_id)
    obs_stats["reserved_neighbourhoods"] = sorted(reserved_set)

    photo_corrections = load_photo_storeys_corrections(reserved_hoods=reserved_set)
    # Include photo-checked open buildings that have no clean fused machine read (strictly non-reserved).
    extra_pc_ids = {
        bk: buildings_by_id[bk]
        for bk in photo_corrections
        if bk in buildings_by_id
        and bk not in fused_by_id
        and bk not in unsettled_ids
        and (buildings_by_id[bk].get("neighbourhood") or "") not in reserved_set
    }

    outline_bay_fn = getattr(bh_mod, "outline_bay_form_for_building", None)
    street_h_fn = getattr(bh_mod, "street_eave_min_m_for_building", None)
    scored_outlines = {}
    scored_ground_grids = None
    if (outline_bay_fn is not None or street_h_fn is not None) and release_root is not None and pin_path is not None:
        r_root = Path(release_root).expanduser()
        p_path = Path(pin_path).expanduser()
        if r_root.is_dir() and p_path.is_file():
            targets = [item[0]["bounds"] for item in fused_by_id.values() if item[0].get("bounds")]
            targets.extend(b["bounds"] for b in extra_pc_ids.values() if b.get("bounds"))
            if targets:
                scored_outlines, scored_ground_grids, _ = bh_mod.read_tile_outlines(r_root, p_path, target_bounds=targets)

    structural_rows = []
    all_eval_keys = sorted(set(fused_by_id) | set(extra_pc_ids))
    for bk in all_eval_keys:
        if bk in fused_by_id:
            b, fused = fused_by_id[bk]
            fields = fused["fields"]
        else:
            b = extra_pc_ids[bk]
            fields = {}
        b_eval = b
        if street_h_fn is not None and bk in scored_outlines and scored_ground_grids is not None:
            b_eval, _ = street_h_fn(b, scored_outlines[bk], scored_ground_grids)
        pred_floors = hp_mod.estimate_floors(b_eval)
        pred_rules = hp_mod.predict_prior(b_eval)["rules"]
        pred_bay = pred_rules.get("bay")
        if outline_bay_fn is not None and bk in scored_outlines:
            ob = outline_bay_fn(b_eval, scored_outlines[bk], total_floors=pred_floors)
            if ob is not None:
                pred_bay = ob
        centres = fields.get("centres")
        truth_win_count = len(centres) if isinstance(centres, list) and len(centres) > 0 else None
        pred_win_count = predict_flat_window_count(b_eval, pred_rules, pred_floors) if truth_win_count is not None else None
        raw_truth_floors = fields.get("floors")
        pc_entry = photo_corrections.get(bk)
        pc_truth_floors = pc_entry["floors"] if pc_entry is not None else raw_truth_floors
        structural_rows.append(
            {
                "id": bk,
                "neighbourhood": b.get("neighbourhood") or "Unknown",
                "truth_floors": raw_truth_floors,
                "truth_floors_photo_checked": pc_truth_floors,
                "pred_floors": pred_floors,
                "truth_ground": fields.get("ground"),
                "pred_ground": pred_rules.get("ground"),
                "truth_bay": fields.get("bay"),
                "pred_bay": pred_bay,
                "truth_roof": fields.get("roofEdge"),
                "pred_roof": pred_rules.get("roofEdge"),
                "truth_win_count": truth_win_count,
                "pred_win_count": pred_win_count,
            }
        )

    # Colour evaluation on measured `colours.jsonl` (trust >= min_trust), excluding `reserved_set` from pools & totals.
    colour_eval_rows = []
    colour_meta = {
        "method": None,
        "trusted_rows": 0,
        "skipped_unsettled": 0,
        "skipped_reserved": 0,
        "tile_matched": 0,
        "core_fraction": float(core_fraction),
        "raw_dark_pct": None,
        "raw_sat_pct": None,
        "pred_dark_pct": None,
        "pred_sat_pct": None,
    }
    if colours_path is not None and Path(colours_path).expanduser().is_file():
        all_crows, c_unsettled = _load_trusted_colour_rows(
            colours_path, nhoods_path=nhoods_path, min_trust=min_trust, unsettled_ids=unsettled_ids
        )
        crows = [r for r in all_crows if r["neighbourhood"] not in reserved_set]
        colour_meta["skipped_reserved"] = len(all_crows) - len(crows)
        colour_meta["trusted_rows"] = len(crows)
        colour_meta["skipped_unsettled"] = c_unsettled
        tile_walls = _read_tile_wall_bytes_for_keys(crows, release_root, pin_path)
        colour_meta["tile_matched"] = len(tile_walls)
        pal_lab = bt.engine_palette_lab()
        # Compare stored palette entries after applying our measured 4-condition midpoint rendering light shift
        # (`RENDER_LIGHT_SHIFT_LAB`) against the exposure-normalized photo Lab, so model, constant, and tile
        # baselines are evaluated in the rendered appearance space the player actually sees.
        rend_shift = np.asarray(bt.RENDER_LIGHT_SHIFT_LAB, dtype="f4")
        rend_pal_lab = pal_lab + rend_shift
        uses_measured = hasattr(bh_mod, "select_measured_wall_ci") and hasattr(bh_mod, "_trim_colour_pool")
        colour_meta["method"] = "measured_pools" if uses_measured else "legacy_tile_sanitizer"
        if crows:
            raw_labs = np.stack([r["lab"] for r in crows], axis=0)
            colour_meta["raw_dark_pct"] = round(float(np.mean(raw_labs[:, 0] < 50.0)) * 100.0, 1)
            colour_meta["raw_sat_pct"] = round(float(np.mean(np.hypot(raw_labs[:, 1], raw_labs[:, 2]) > 15.0)) * 100.0, 1)

        by_hood = defaultdict(list)
        for r in crows:
            by_hood[r["neighbourhood"]].append(r)

        supports_cladding = False
        supports_group = False
        colour_groups = {}
        if uses_measured:
            import inspect
            sig_params = inspect.signature(bh_mod.select_measured_wall_ci).parameters
            supports_cladding = "cladding" in sig_params
            supports_group = "colour_group" in sig_params and hasattr(bh_mod, "load_colour_groups_from_arc1")
            if supports_group:
                ct_path = colour_traits_path
                if ct_path is None and Path(colours_path).expanduser().resolve() == bh.DEFAULT_MEASURED_COLOURS.expanduser().resolve():
                    ct_path = bh.default_colour_traits_path() if hasattr(bh, "default_colour_traits_path") else (
                        bh.DEFAULT_COLOUR_TRAITS if bh.DEFAULT_COLOUR_TRAITS.is_file() else None
                    )
                if ct_path is not None and Path(ct_path).expanduser().is_file():
                    colour_groups = bh_mod.load_colour_groups_from_arc1(ct_path)

        # Precompute per-neighbourhood holdout-excluded citywide pools (and group pools) & LOO constant colour.
        min_grp_support = getattr(bh_mod, "DEFAULT_MIN_GROUP_COLOUR_SUPPORT", 12)
        fb_tone_spec = (
            bh_mod.load_fallback_wall_tones()
            if hasattr(bh_mod, "load_fallback_wall_tones") and hasattr(bh_mod, "_reweight_fallback_pool")
            and Path(colours_path).expanduser().resolve() == bh.DEFAULT_MEASURED_COLOURS.expanduser().resolve()
            else None
        )
        lono_city_pool = {}
        lono_group_pools = {}
        lono_fb_city_pool = {}
        lono_fb_group_pools = {}
        lono_const_ci = {}
        for hood in sorted(by_hood):
            outside = [r for r in crows if r["neighbourhood"] != hood]
            if not outside:
                outside = crows
            outside_items = [(r["key_int"], r["lab"], r["truth_ci"]) for r in outside]
            med_lab = np.median(np.stack([r["lab"] for r in outside], axis=0), axis=0)
            lono_const_ci[hood] = int(bt.match_photo_palette_index(med_lab, max_index=bh.MAX_WALL_CI))
            if uses_measured:
                lono_city_pool[hood] = bh_mod._trim_colour_pool(outside_items, core_fraction)
                if fb_tone_spec is not None:
                    lono_fb_city_pool[hood] = bh_mod._reweight_fallback_pool(lono_city_pool[hood], fb_tone_spec)
                if supports_group and colour_groups:
                    by_g = defaultdict(list)
                    for x in outside:
                        g = colour_groups.get(x["bk"])
                        if g:
                            by_g[g].append((x["key_int"], x["lab"], x["truth_ci"]))
                    lono_group_pools[hood] = {
                        g: bh_mod._trim_colour_pool(rs, core_fraction)
                        for g, rs in by_g.items()
                        if len(rs) >= int(min_grp_support)
                    }
                    if fb_tone_spec is not None:
                        lono_fb_group_pools[hood] = {
                            g: bh_mod._reweight_fallback_pool(rs, fb_tone_spec)
                            for g, rs in lono_group_pools[hood].items()
                        }

        pred_loo_cis = []
        for r in crows:
            hood = r["neighbourhood"]
            truth_lab = r["lab"]
            de_const = float(np.linalg.norm(rend_pal_lab[lono_const_ci[hood]] - truth_lab))

            raw_tile_ci = tile_walls.get(r["bk"])
            de_tile = (
                float(np.linalg.norm(rend_pal_lab[raw_tile_ci] - truth_lab))
                if raw_tile_ci is not None and 1 <= raw_tile_ci <= bh.MAX_WALL_CI
                else None
            )

            extra_kw = {}
            if supports_cladding and r["bk"] in buildings_by_id:
                extra_kw["cladding"] = hp_mod.predict_prior(buildings_by_id[r["bk"]])["rules"].get("skin")
            row_grp = colour_groups.get(r["bk"]) if (supports_group and colour_groups) else None
            if supports_group and row_grp:
                extra_kw["colour_group"] = row_grp

            if uses_measured:
                # 1. Strict blind holdout (LONO): neighbourhood excluded completely from hood, group, and citywide pools.
                table_lono = {
                    "by_key": {},
                    "by_hood": {},
                    "by_hood_group": {},
                    "by_group": lono_group_pools.get(hood, {}),
                    "citywide": lono_city_pool[hood],
                    "fallback_by_group": lono_fb_group_pools.get(hood),
                    "fallback_citywide": lono_fb_city_pool.get(hood),
                }
                ci_blind, _ = bh_mod.select_measured_wall_ci(
                    r["key_int"], hood, table_lono, allow_direct_photo=False, is_protected=True, **extra_kw
                )
                de_blind = float(np.linalg.norm(rend_pal_lab[ci_blind] - truth_lab)) if ci_blind else None

                # 2. Non-holdout leave-one-building-out: neighbourhood(+group) pool if supported else citywide(+group).
                same_hood_other = [(x["key_int"], x["lab"], x["truth_ci"]) for x in by_hood[hood] if x["bk"] != r["bk"]]
                hood_group_pools = {}
                if supports_group and row_grp and colour_groups:
                    same_hg = [
                        (x["key_int"], x["lab"], x["truth_ci"])
                        for x in by_hood[hood]
                        if x["bk"] != r["bk"] and colour_groups.get(x["bk"]) == row_grp
                    ]
                    if len(same_hg) >= int(min_grp_support):
                        hood_group_pools[(hood, row_grp)] = bh_mod._trim_colour_pool(same_hg, core_fraction)
                if len(same_hood_other) >= int(min_hood_support):
                    hood_pool = bh_mod._trim_colour_pool(same_hood_other, core_fraction)
                    table_loo = {
                        "by_key": {},
                        "by_hood": {hood: hood_pool},
                        "by_hood_group": hood_group_pools,
                        "by_group": lono_group_pools.get(hood, {}),
                        "citywide": lono_city_pool[hood],
                        "fallback_by_group": lono_fb_group_pools.get(hood),
                        "fallback_citywide": lono_fb_city_pool.get(hood),
                    }
                else:
                    table_loo = {
                        "by_key": {},
                        "by_hood": {},
                        "by_hood_group": hood_group_pools,
                        "by_group": lono_group_pools.get(hood, {}),
                        "citywide": lono_city_pool[hood],
                        "fallback_by_group": lono_fb_group_pools.get(hood),
                        "fallback_citywide": lono_fb_city_pool.get(hood),
                    }
                ci_loo, _ = bh_mod.select_measured_wall_ci(
                    r["key_int"], hood, table_loo, allow_direct_photo=False, is_protected=False, **extra_kw
                )
                de_loo = float(np.linalg.norm(rend_pal_lab[ci_loo] - truth_lab)) if ci_loo else None
                if ci_loo:
                    pred_loo_cis.append(ci_loo)
            else:
                # Legacy baseline (`68d55febd`): tile wall byte passed through `_sanitize_tile_wall_ci`, with 0 -> scheme body.
                if raw_tile_ci is not None:
                    clean_ci = bh_mod._sanitize_tile_wall_ci(raw_tile_ci, "StuccoApartment", cladding="stucco")
                    eff_ci = clean_ci if clean_ci > 0 else LEGACY_SCHEME_FALLBACK_CIS[bh_mod.deterministic_seed(r["key_int"]) % len(LEGACY_SCHEME_FALLBACK_CIS)]
                    de_blind = float(np.linalg.norm(rend_pal_lab[eff_ci] - truth_lab))
                    de_loo = de_blind
                    pred_loo_cis.append(eff_ci)
                else:
                    de_blind = de_loo = None

            colour_eval_rows.append(
                {
                    "id": r["bk"],
                    "neighbourhood": hood,
                    "de_blind_lono": de_blind,
                    "de_hood_loo": de_loo,
                    "de_constant": de_const,
                    "de_tile": de_tile,
                }
            )
        if pred_loo_cis:
            pred_labs = rend_pal_lab[pred_loo_cis]
            colour_meta["pred_dark_pct"] = round(float(np.mean(pred_labs[:, 0] < 50.0)) * 100.0, 1)
            colour_meta["pred_sat_pct"] = round(float(np.mean(np.hypot(pred_labs[:, 1], pred_labs[:, 2]) > 15.0)) * 100.0, 1)

    all_hoods = sorted({r["neighbourhood"] for r in structural_rows} | {r["neighbourhood"] for r in colour_eval_rows})
    by_neighbourhood = {}
    for hood in all_hoods:
        s_sub = [r for r in structural_rows if r["neighbourhood"] == hood]
        c_sub = [r for r in colour_eval_rows if r["neighbourhood"] == hood]
        by_neighbourhood[hood] = {
            "structural": _summarize_structural(s_sub),
            "colour": _summarize_colour_errors(c_sub),
        }

    excluded = sorted(set(exclude_hoods or ()))
    out_of_sample = None
    if excluded:
        exc_set = set(excluded)
        out_of_sample = {
            "excluded_neighbourhoods": excluded,
            "structural": _summarize_structural([r for r in structural_rows if r["neighbourhood"] not in exc_set]),
            "colour": _summarize_colour_errors([r for r in colour_eval_rows if r["neighbourhood"] not in exc_set]),
        }

    return {
        "version": 1,
        "bay_dir": str(Path(bay_dir).expanduser().resolve()) if bay_dir else str(Path(__file__).resolve().parent),
        "observations": obs_stats,
        "colour_meta": colour_meta,
        "overall": {
            "structural": _summarize_structural(structural_rows),
            "colour": _summarize_colour_errors(colour_eval_rows),
        },
        "out_of_sample": out_of_sample,
        "by_neighbourhood": by_neighbourhood,
    }


def format_report(report):
    """Format a compact, scannable plain-text scorecard comparing model metrics against baselines."""
    lines = []
    obs = report["observations"]
    cm = report["colour_meta"]
    lines.append(f"Blind Scorecard  ({report['bay_dir']})")
    lines.append(
        f"  Observations : {obs['scored_buildings']} scored / {obs['photographed_buildings']} photographed "
        f"(unscored: {obs['skipped_doubtful_buildings']} all-doubtful, {obs['skipped_unsettled_buildings']} unsettled, "
        f"{obs.get('skipped_reserved_buildings', 0)} reserved)"
    )
    if cm["trusted_rows"]:
        lines.append(
            f"  Colour rows  : {cm['trusted_rows']} trust>=1 ({cm['tile_matched']} matched in BAY1 tiles, "
            f"unscored: {cm['skipped_unsettled']} unsettled, {cm.get('skipped_reserved', 0)} reserved, "
            f"method: {cm['method']}, core={cm.get('core_fraction', 1.0):.2f})"
        )
        if cm.get("raw_dark_pct") is not None and cm.get("pred_dark_pct") is not None:
            lines.append(
                f"  Colour gamut : raw dark(L<50)={cm['raw_dark_pct']:.1f}% sat(C>15)={cm['raw_sat_pct']:.1f}%  |  "
                f"pred dark={cm['pred_dark_pct']:.1f}% sat={cm['pred_sat_pct']:.1f}%"
            )

    def _fmt_block(title, block):
        lines.append(f"\n{title}")
        s = block["structural"]
        fl, fl_pc, gr, ba, rf = s["storeys"], s.get("storeys_photo_checked"), s["ground"], s["bay"], s["roofEdge"]
        lines.append(
            f"  Storeys : {fl['correct']:2d}/{fl['total']:2d} ({fl['pct'] or 0:5.1f}%, MAE={fl['mae']})  "
            f"vs always-commonest ({fl['baseline_label']}): {fl['baseline_correct']}/{fl['total']} ({fl['baseline_pct'] or 0:5.1f}%) [machine reads]"
        )
        if fl_pc and fl_pc.get("total"):
            lines.append(
                f"  Storeys*: {fl_pc['correct']:2d}/{fl_pc['total']:2d} ({fl_pc['pct'] or 0:5.1f}%, MAE={fl_pc['mae']})  "
                f"vs always-commonest ({fl_pc['baseline_label']}): {fl_pc['baseline_correct']}/{fl_pc['total']} ({fl_pc['baseline_pct'] or 0:5.1f}%) [photo-checked]"
            )
        lines.append(
            f"  Ground  : {gr['correct']:2d}/{gr['total']:2d} ({gr['pct'] or 0:5.1f}%, fake_shops={gr['fake_shops']})  "
            f"vs always-commonest ({gr['baseline_label']}): {gr['baseline_correct']}/{gr['total']} ({gr['baseline_pct'] or 0:5.1f}%)"
        )
        lines.append(
            f"  Bays    : {ba['correct']:2d}/{ba['total']:2d} ({ba['pct'] or 0:5.1f}%)  "
            f"vs always-commonest ({ba['baseline_label']}): {ba['baseline_correct']}/{ba['total']} ({ba['baseline_pct'] or 0:5.1f}%)"
        )
        ba_any = s.get("bay_any") or {}
        if ba_any.get("total"):
            lines.append(
                f"  BaysAny : found {ba_any['tp']}/{ba_any['actual_bays']} bay buildings, "
                f"{ba_any['fp']} false positives ({ba_any['correct']}/{ba_any['total']} = {ba_any['pct'] or 0:5.1f}% binary)"
            )
        lines.append(
            f"  RoofEdge: {rf['correct']:2d}/{rf['total']:2d} ({rf['pct'] or 0:5.1f}%)  "
            f"vs always-commonest ({rf['baseline_label']}): {rf['baseline_correct']}/{rf['total']} ({rf['baseline_pct'] or 0:5.1f}%)"
        )
        wc = s.get("windows") or {}
        if wc.get("total"):
            lines.append(
                f"  WinCount: exact {wc['exact']:2d}/{wc['total']:2d}, within-1 {wc['within1']:2d}/{wc['total']:2d} "
                f"(bias={wc['bias']:+.2f}, MAE={wc['mae']:.2f}; flat 2f+ fronts)"
            )
        col = block["colour"]
        if col:
            b = col["blind_lono"]
            h = col["hood_loo"]
            c = col["constant_baseline"]
            t = col["tile_baseline"]
            b_s = f"med={b['median_de']:.2f} mean={b['mean_de']:.2f}" if b else "n/a"
            h_s = f"med={h['median_de']:.2f} mean={h['mean_de']:.2f}" if h else "n/a"
            c_s = f"med={c['median_de']:.2f} mean={c['mean_de']:.2f}" if c else "n/a"
            t_s = f"med={t['median_de']:.2f} mean={t['mean_de']:.2f}" if t else "n/a"
            lines.append(f"  Colour  : n={col['n']}  blind-LONO {b_s} | hood-LOO {h_s}")
            lines.append(f"            baselines: constant {c_s} | raw-tile {t_s}")

    _fmt_block("Overall (clean non-doubtful views)", report["overall"])
    if report["out_of_sample"] is not None:
        exc = ", ".join(report["out_of_sample"]["excluded_neighbourhoods"])
        _fmt_block(f"Out-of-sample (excluding {exc})", report["out_of_sample"])

    lines.append("\nPer-neighbourhood breakdown:")
    header = (
        f"  {'Neighbourhood':30s}  {'Storeys':>11s}  {'Ground (fs)':>15s}  {'Bays':>11s}  {'Roof':>11s}  "
        f"{'Col n':>5s}  {'LONO':>5s}  {'Hood':>5s}  {'Const':>5s}  {'Tile':>5s}"
    )
    lines.append(header)
    lines.append("  " + "-" * (len(header) - 2))
    for hood, data in sorted(report["by_neighbourhood"].items()):
        s = data["structural"]
        fl, gr, ba, rf = s["storeys"], s["ground"], s["bay"], s["roofEdge"]
        fl_s = f"{fl['correct']}/{fl['total']} ({fl['baseline_correct']})" if fl["total"] else "-"
        gr_s = f"{gr['correct']}/{gr['total']} fs={gr['fake_shops']} ({gr['baseline_correct']})" if gr["total"] else "-"
        ba_s = f"{ba['correct']}/{ba['total']} ({ba['baseline_correct']})" if ba["total"] else "-"
        rf_s = f"{rf['correct']}/{rf['total']} ({rf['baseline_correct']})" if rf["total"] else "-"
        col = data["colour"]
        if col:
            cn = str(col["n"])
            bl = f"{col['blind_lono']['median_de']:.1f}" if col["blind_lono"] else "-"
            hl = f"{col['hood_loo']['median_de']:.1f}" if col["hood_loo"] else "-"
            cb = f"{col['constant_baseline']['median_de']:.1f}" if col["constant_baseline"] else "-"
            tb = f"{col['tile_baseline']['median_de']:.1f}" if col["tile_baseline"] else "-"
        else:
            cn = bl = hl = cb = tb = "-"
        lines.append(
            f"  {hood[:30]:30s}  {fl_s:>11s}  {gr_s:>15s}  {ba_s:>11s}  {rf_s:>11s}  {cn:>5s}  {bl:>5s}  {hl:>5s}  {cb:>5s}  {tb:>5s}"
        )
    lines.append("  (parentheses show always-commonest baseline count; fs = fake shops; colour columns = median Lab dE)")
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST, help="census manifest JSON")
    parser.add_argument("--observations", type=Path, nargs="+", action="extend", default=[], help="observations.json files (default: clay_powell + multi_unmarked Gemma reads)")
    parser.add_argument("--colours", type=Path, default=DEFAULT_COLOURS, help="measured facade colours JSONL (default: ~/.village/engine/bay/facade-colours/colours.jsonl)")
    parser.add_argument("--nhoods", type=Path, default=None, help="neighbourhood GeoJSON (default: sibling nhoods.geojson)")
    parser.add_argument("--release", type=Path, default=bh.DEFAULT_RELEASE, help="BAY1 tile release folder for tile-hash baseline")
    parser.add_argument("--pin", type=Path, default=hc.PIN, help="BAY1 release pin JSON")
    parser.add_argument("--captures", type=Path, nargs="+", action="extend", default=[], help="optional capture logs whose unsettled/timeout buildings are excluded as unscored")
    parser.add_argument("--exclude-hood", action="append", default=[], help="neighbourhood(s) to exclude in the out-of-sample summary (repeatable)")
    parser.add_argument("--reserved-hood", action="append", default=None, help="override reserved confirmation neighbourhoods excluded from pools and totals (repeatable)")
    parser.add_argument("--unlock-hood", action="append", default=[], help="unlock one named confirmation neighbourhood while keeping all other reserved hoods excluded (repeatable; refuses Noe Valley)")
    parser.add_argument("--bay-dir", type=Path, default=None, help="alternate engine/bay directory to score (e.g. a baseline commit copy)")
    parser.add_argument("--min-trust", type=int, default=bh.DEFAULT_MIN_COLOUR_TRUST, help="minimum trust level in colours.jsonl (default: 1)")
    parser.add_argument("--min-hood-support", type=int, default=bh.DEFAULT_MIN_HOOD_COLOUR_SUPPORT, help="minimum trusted rows per neighbourhood pool (default: 10)")
    parser.add_argument("--core-fraction", type=float, default=None, help="central Lab core fraction for measured pools (default: bay module default, 1.0)")
    parser.add_argument("--json-out", type=Path, default=None, help="optional JSON report output path outside git")
    args = parser.parse_args(argv)

    json_out = None
    if args.json_out is not None:
        try:
            json_out = hc.outside_git(args.json_out)
        except ValueError as e:
            raise SystemExit(str(e)) from None

    obs_paths = args.observations or [p for p in DEFAULT_OBSERVATIONS if p.is_file()]
    if not obs_paths:
        raise SystemExit("no observations.json files found; pass --observations")
    census = json.loads(args.manifest.expanduser().read_text())
    reserved_hoods = tuple(args.reserved_hood) if args.reserved_hood is not None else DEFAULT_RESERVED_HOODS
    report = score_blind(
        census,
        obs_paths,
        colours_path=args.colours if args.colours and args.colours.expanduser().is_file() else None,
        nhoods_path=args.nhoods,
        release_root=args.release,
        pin_path=args.pin,
        captures_paths=args.captures,
        exclude_hoods=args.exclude_hood,
        reserved_hoods=reserved_hoods,
        unlock_hoods=tuple(args.unlock_hood),
        bay_dir=args.bay_dir,
        min_trust=args.min_trust,
        min_hood_support=args.min_hood_support,
        core_fraction=args.core_fraction,
    )
    print(format_report(report))
    if json_out is not None:
        bh.write_atomic(json_out, hc.encoded(report))
        print(f"\nWrote {json_out}")


if __name__ == "__main__":
    main()
