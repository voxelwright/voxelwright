"""City-wide deterministic ARC1 compositional building-trait baker (#2580).

Scales the Gemma 4 31B + DataSF/lidar `ARC1` compositional building-trait baker (`bake_traits.py`) from the
pilot manifest to ALL ~184K buildings across the entire pinned San Francisco release on CPU.

Reads only local offline data already on disk (zero network fetches, zero GPU/Chromium work):
    - Pinned SF near tiles (`house_census.read_tiles`)
    - DataSF parcels, assessor2025, footprints, streets, businesses, and OSM tags (`house_census.read_records`)
    - SF neighbourhood polygons (`nhoods.geojson`)
    - Storefront categories (`engine/sf/places-raw.json.br`, `house_census.read_shops`)
    - Optional learned cross-neighbourhood priors model (`--priors-model`)
    - In `calibrated` mode only: verified non-doubtful Gemma 4 31B observations (`--observations`) and rectified
      views (`--views-dir`) for calibrated colour sampling on non-holdout buildings.

Strict holdout isolation is enforced unconditionally: `Noe Valley` (and every `--holdout-neighbourhood`) can
never enter `--priors-model` `trained_on`, `--observations`, or `--views-dir`. Even in `--mode calibrated`,
buildings inside held-out neighbourhoods receive strictly open-data `priors-only` traits (or are omitted when
`--omit-holdouts` is set). Outputs inside a git repository are always refused.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/city_traits.py --mode priors-only \
        --priors-model ~/.village/ws4/priors/learned-gemma4-31b.json \
        --out ~/.village/ws4/traits/sf_city_priors_v1.arc1 \
        --summary ~/.village/ws4/traits/sf_city_priors_v1_summary.json

    $PY engine/bay/city_traits.py --mode calibrated \
        --priors-model ~/.village/ws4/priors/learned-gemma4-31b.json \
        --observations ~/.village/ws4/priors/observations/clay_powell_gemma4_31b/observations.json \
                       ~/.village/ws4/priors/observations/multi_unmarked_gemma4_31b/observations.json \
        --views-dir ~/.village/ws4/views/clay_powell \
                    ~/.village/ws4/views/multi_neighbourhood_sample \
        --out ~/.village/ws4/traits/sf_city_calibrated_v1.arc1 \
        --summary ~/.village/ws4/traits/sf_city_calibrated_v1_summary.json
"""

import argparse
import json
import struct
import time
from collections import Counter
from pathlib import Path

import numpy as np
import shapely
from shapely.strtree import STRtree

import bake_traits as bt
import house_census as hc
import house_observe as ho
import house_priors as hp

DEFAULT_RELEASE = hc.BAY / "450-city-paint/sf"
DEFAULT_INPUTS = hc.BAY / "sf-450-city/inputs"
DEFAULT_NHOODS = hc.BAY / "facade-colours/nhoods.geojson"


def load_neighbourhoods(path):
    """Read neighbourhood polygons GeoJSON and project into world cells as `[(name, geometry), ...]`."""
    areas = json.loads(Path(path).expanduser().read_text())["features"]
    names = [f["properties"]["nhood"] for f in areas]
    geoms = hc.cell_shapes([f["geometry"] for f in areas])
    return list(zip(names, geoms))


def join_city_outlines(
    raw,
    parcels,
    segments,
    hoods,
    ground,
    *,
    shops=(),
    osm=(),
    holdout_neighbourhoods=(hc.HELD_OUT,),
):
    """Join every raw near-tile outline to its parcel, streets, neighbourhood, shops, and OSM tags.

    Pure and deterministic: identical inputs in any order produce identical building records. Reuses
    `house_census` audit/geometry/parcel/block/describe logic with vectorized STRtree joins and skips
    panorama pose matching so the entire SF city completes in well under a minute on CPU.
    """
    outlines, key_report = hc.audit(raw)
    for o in outlines:
        o["shape"] = hc.polygon(o["verts"])
        o["walls"] = hc.street_walls(o["verts"])
        o["special"] = bool(o["style"] >> 17 & 3)
        o["fronts"] = hc.fronts_of(o["walls"])
        o["categories"] = []
        o["osm"] = {}

    shapes = [o["shape"] for o in outlines]
    # Run parcel & block joins across ALL audited outlines (including saturated/special) so parcel
    # `multi_building` counts and street-visibility ray blocks stay identical to `house_census.py`.
    hc.join_parcels(outlines, parcels)

    if osm and shapes:
        osm_sorted = sorted(osm, key=lambda t: json.dumps(t[0], sort_keys=True))
        for o, row in zip(outlines, hc.overlap_join(shapes, [t[1] for t in osm_sorted], list(range(len(osm_sorted))))):
            o["osm"] = osm_sorted[row[0][1]][0] if row and row[0][0] >= 0.5 else {}

    if shops and shapes:
        s_idx, b_idx = STRtree(shapes).query(
            shapely.points([(x, z) for _, x, z in shops]),
            predicate="dwithin",
            distance=hc.ON_WALL,
        )
        for a, b in zip(s_idx.tolist(), b_idx.tolist()):
            outlines[b]["categories"].append(shops[a][0])
        for o in outlines:
            if o["categories"]:
                o["categories"] = sorted(set(o["categories"]))

    hoods_sorted = sorted(hoods, key=lambda h: h[0])
    if hoods_sorted and shapes:
        middle = shapely.point_on_surface(np.array(shapes, object))
        tree = STRtree([h[1] for h in hoods_sorted])
        inside = dict(zip(*map(np.ndarray.tolist, tree.query(middle, predicate="within")[:, ::-1])))
        nearest = []
        for idx, pt in enumerate(middle):
            if idx in inside:
                nearest.append(inside[idx])
            else:
                hit = tree.nearest(pt)
                nearest.append(int(hit) if hit is not None else None)
    else:
        nearest = [None] * len(outlines)

    blocks = hc.blocks_of(segments)
    hc.join_blocks(outlines, blocks)

    prot_hoods = sorted({hc.HELD_OUT, *(holdout_neighbourhoods or ())})
    prot_hood_set = set(prot_hoods)
    # Match `house_census.py`: both `nhoods.geojson` and DataSF street `areas` protect held-out neighbourhoods.
    also_held = {bid for blk in blocks if prot_hood_set.intersection(blk["areas"]) for bid in blk["fronts"]}
    for o, h_idx in zip(outlines, nearest):
        hood = hoods_sorted[h_idx][0] if h_idx is not None else "unknown"
        o["neighbourhood"] = hood
        o["held_out"] = (hood in prot_hood_set) or (o["id"] in also_held)
        o["facts"] = hc.describe(o, ground)

    return outlines, key_report, prot_hoods


def _is_held_out(building, prot_hood_set):
    return bool(building.get("held_out")) or (building.get("neighbourhood") in prot_hood_set)


def bake_city_traits(
    outlines,
    *,
    release=None,
    mode="priors-only",
    priors_model=None,
    observations_paths=(),
    views_dirs=(),
    holdout_neighbourhoods=(hc.HELD_OUT,),
    omit_holdouts=False,
    min_views=1,
    trait_baker=None,
):
    """Bake city-wide sorted deterministic `ARC1` traits with strict holdout isolation and no-op pruning."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}, expected 'priors-only' or 'calibrated'")
    if mode == "priors-only" and (observations_paths or views_dirs):
        raise ValueError("priors-only mode refuses --observations and --views-dir")

    prot_hoods = sorted({hc.HELD_OUT, *(holdout_neighbourhoods or ())})
    prot_hood_set = set(prot_hoods)

    by_key = {}
    prot_ids_set = set()
    for o in outlines:
        bk = hp.key_of(o["id"])
        if bk in by_key:
            raise ValueError(f"duplicate building key in city outlines: {o['id']}")
        by_key[bk] = o
        if _is_held_out(o, prot_hood_set):
            prot_ids_set.add(bk)
    prot_ids = sorted(prot_ids_set)

    # Verify the learned priors model never trained on any held-out building or neighbourhood.
    if priors_model is not None:
        trained = priors_model.get("trained_on") or []
        for tid in trained:
            tb = by_key.get(hp.key_of(tid))
            if tb is not None and _is_held_out(tb, prot_hood_set):
                raise ValueError(
                    f"priors model trained_on includes {tid} in held-out neighbourhood {tb.get('neighbourhood')!r}"
                )
        if trained and prot_ids:
            hp.refuse_holdout(trained, prot_ids, doing="city trait baking")

    obs_by_key = {}
    view_files = {}
    if mode == "calibrated":
        obs_by_key = bt.load_calibrated_observations(
            observations_paths,
            release=release,
            protected_splits=(hp.HOLDOUT,),
            protected_ids=prot_ids,
            protected_hoods=prot_hoods,
        )
        view_files = bt.load_views_index(
            views_dirs,
            release=release,
            protected_splits=(hp.HOLDOUT,),
            protected_ids=prot_ids,
            protected_hoods=prot_hoods,
        )

    baker = trait_baker or bt.bake_building_trait
    records = []
    skipped_saturated = 0
    skipped_special = 0
    skipped_zero_area = 0
    holdout_candidates = 0
    omitted_holdouts = 0
    holdout_emitted = 0
    holdout_photo_hits = 0
    pruned_noop = 0
    calibrated_buildings = 0
    priors_only_buildings = 0
    crop_coloured_buildings = 0
    survey_colour_preserved = 0

    axis_counts = {
        "bayForm": Counter(),
        "bayCount": Counter(),
        "ground": Counter(),
        "roofEdge": Counter(),
        "windowStyle": Counter(),
        "skin": Counter(),
        "floors": Counter(),
        "sockets": Counter(),
    }
    hood_counts = {}

    for bk in sorted(by_key, key=lambda h: int(h, 16)):
        o = by_key[bk]
        if o.get("saturated"):
            skipped_saturated += 1
            continue
        if o.get("special"):
            skipped_special += 1
            continue
        if "shape" in o and not o["shape"].area:
            skipped_zero_area += 1
            continue

        held = bk in prot_ids_set
        if held:
            holdout_candidates += 1
            if omit_holdouts:
                omitted_holdouts += 1
                continue

        b_mode = "priors-only" if (mode == "priors-only" or held) else "calibrated"
        rec, meta = baker(
            o,
            priors_model=priors_model,
            obs_row=obs_by_key.get(bk) if b_mode == "calibrated" else None,
            view_files=view_files if b_mode == "calibrated" else None,
            mode=b_mode,
            min_views=min_views,
        )
        if held and (meta.get("calibrated_fields") or meta.get("colour_source") == "crop"):
            raise RuntimeError(f"holdout isolation invariant violated on {o['id']}")

        if bt.is_noop_trait(rec):
            pruned_noop += 1
            continue

        records.append(rec)
        is_cal = bool(meta.get("calibrated_fields"))
        if is_cal:
            calibrated_buildings += 1
        else:
            priors_only_buildings += 1
        if meta.get("colour_source") == "crop":
            crop_coloured_buildings += 1
        if (int(rec.get("wall", 0)) >> 8) == 0:
            survey_colour_preserved += 1
        if held:
            holdout_emitted += 1
            if is_cal or meta.get("colour_source") == "crop":
                holdout_photo_hits += 1

        for k in ("bayForm", "ground", "roofEdge", "windowStyle"):
            axis_counts[k][rec[k]] += 1
        axis_counts["bayCount"][str(rec["bayCount"])] += 1
        axis_counts["floors"][str(rec["floors"])] += 1
        axis_counts["skin"][meta.get("skin", "unknown")] += 1
        socks = rec.get("sockets") or ()
        if socks:
            for s in socks:
                axis_counts["sockets"][s] += 1
        else:
            axis_counts["sockets"]["(none)"] += 1

        hood = o.get("neighbourhood") or "unknown"
        hc_entry = hood_counts.setdefault(hood, {"emitted": 0, "calibrated": 0, "holdout": hood in prot_hood_set})
        hc_entry["emitted"] += 1
        if is_cal:
            hc_entry["calibrated"] += 1

    records.sort(key=lambda r: int(r["key"], 16))
    arc1_bytes = bt.encode_arc1_bytes(records)
    sorted_dist = lambda c: dict(sorted(c.items(), key=lambda kv: (-kv[1], kv[0])))

    counts = {
        "unique_outlines": len(by_key),
        "skipped_saturated": skipped_saturated,
        "skipped_special": skipped_special,
        "skipped_zero_area": skipped_zero_area,
        "holdout_candidates": holdout_candidates,
        "omitted_holdouts": omitted_holdouts,
        "holdout_emitted": holdout_emitted,
        "holdout_photo_hits": holdout_photo_hits,
        "pruned_noop": pruned_noop,
        "emitted": len(records),
        "calibrated_buildings": calibrated_buildings,
        "priors_only_buildings": priors_only_buildings,
        "crop_coloured_buildings": crop_coloured_buildings,
        "survey_colour_preserved": survey_colour_preserved,
        "arc1_bytes": len(arc1_bytes),
        **{k: sorted_dist(axis_counts[k]) for k in ("bayForm", "bayCount", "ground", "roofEdge", "windowStyle", "skin", "floors", "sockets")},
        "neighbourhoods": dict(sorted(hood_counts.items())),
    }
    payload = {
        "version": 1,
        "release": release,
        "mode": mode,
        "holdout_neighbourhoods": prot_hoods,
        "omit_holdouts": bool(omit_holdouts),
        "counts": counts,
        "traits": records,
    }
    summary = {
        "version": 1,
        "release": release,
        "mode": mode,
        "holdout_neighbourhoods": prot_hoods,
        "omit_holdouts": bool(omit_holdouts),
        "counts": counts,
    }
    return payload, arc1_bytes, summary


def write_atomic(path, data):
    """Write bytes atomically via a `.part` sibling and replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(path.suffix + ".part")
    part.write_bytes(data)
    part.replace(path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--release", type=Path, default=DEFAULT_RELEASE, help="folder holding releases/<pin>/tiles")
    parser.add_argument("--pin", type=Path, default=hc.PIN, help="pinned release pointer JSON")
    parser.add_argument("--inputs", type=Path, default=DEFAULT_INPUTS, help="folder with DataSF/OSM/assessor square archives")
    parser.add_argument("--nhoods", type=Path, default=DEFAULT_NHOODS, help="SF neighbourhood polygons GeoJSON")
    parser.add_argument("--places", type=Path, default=hc.PLACES, help="storefront categories brotli JSON")
    parser.add_argument("--mode", choices=("priors-only", "calibrated"), default="priors-only")
    parser.add_argument("--priors-model", type=Path, help="learned priors JSON from house_priors.py")
    parser.add_argument("--observations", type=Path, nargs="+", action="extend", default=[], help="house_observe.py observations.json files (calibrated mode only)")
    parser.add_argument("--views-dir", type=Path, nargs="+", action="extend", default=[], help="house_views.py view directories or manifests (calibrated mode only)")
    parser.add_argument("--min-views", type=int, choices=(1, 2), default=1, help="minimum clean views per field in calibrated mode (default: 1)")
    parser.add_argument("--holdout-neighbourhood", action="append", default=[], help="additional neighbourhood to hold out (repeatable; Noe Valley is always protected)")
    parser.add_argument("--omit-holdouts", action="store_true", help="omit buildings in held-out neighbourhoods instead of emitting priors-only traits for them")
    parser.add_argument("--out", type=Path, required=True, help="output .arc1/.bin or .json file outside git")
    parser.add_argument("--summary", type=Path, help="optional companion aggregate summary JSON outside git (zero addresses/photos/PII)")
    args = parser.parse_args(argv)

    try:
        out = bt.outside_git(args.out)
        summary_out = bt.outside_git(args.summary) if args.summary else None
    except ValueError as e:
        raise SystemExit(str(e)) from None

    if args.mode == "priors-only" and (args.observations or args.views_dir):
        raise SystemExit("priors-only mode refuses --observations and --views-dir")

    t0 = time.perf_counter()
    pin_data = json.loads(args.pin.expanduser().read_text())
    release = pin_data["release"]

    raw, ground = hc.read_tiles(args.release.expanduser(), args.pin.expanduser())
    t_tiles = time.perf_counter()

    parcels, _surveys, segments, osm, conflicts = hc.read_records(args.inputs.expanduser())
    t_records = time.perf_counter()

    shops = hc.read_shops(args.places.expanduser())
    hoods = load_neighbourhoods(args.nhoods)
    outlines, key_report, _ = join_city_outlines(
        raw,
        parcels,
        segments,
        hoods,
        ground,
        shops=shops,
        osm=osm,
        holdout_neighbourhoods=[hc.HELD_OUT, *args.holdout_neighbourhood],
    )
    t_join = time.perf_counter()

    model = bt.load_priors_model(args.priors_model) if args.priors_model else None
    payload, arc1_bytes, summary = bake_city_traits(
        outlines,
        release=release,
        mode=args.mode,
        priors_model=model,
        observations_paths=args.observations,
        views_dirs=args.views_dir,
        holdout_neighbourhoods=[hc.HELD_OUT, *args.holdout_neighbourhood],
        omit_holdouts=args.omit_holdouts,
        min_views=args.min_views,
    )
    t_bake = time.perf_counter()

    if out.suffix.lower() in (".arc1", ".bin"):
        out_bytes = arc1_bytes if arc1_bytes else struct.pack("<II", bt.ARC1_MAGIC, 0)
    else:
        out_bytes = hc.encoded(payload)
    write_atomic(out, out_bytes)
    out_sha = ho.digest(out_bytes)
    t_write = time.perf_counter()

    # Keep only aggregate counts in summary (strip raw collision/saturated key lists).
    clean_keys = {k: v for k, v in key_report.items() if not k.endswith("_list")}
    summary.update(
        {
            "out_format": "arc1" if out.suffix.lower() in (".arc1", ".bin") else "json",
            "out_bytes": len(out_bytes),
            "out_sha256": out_sha,
            "keys": clean_keys,
            "inputs": {
                "parcels": len(parcels),
                "street_segments": len(segments),
                "shops": len(shops),
                "neighbourhoods": len(hoods),
                "osm_tagged_buildings": len(osm),
                "assessor_conflicts_between_squares": conflicts,
            },
            "runtime_s": {
                "read_tiles": round(t_tiles - t0, 2),
                "read_records": round(t_records - t_tiles, 2),
                "join": round(t_join - t_records, 2),
                "bake": round(t_bake - t_join, 2),
                "write": round(t_write - t_bake, 2),
                "total": round(t_write - t0, 2),
            },
        }
    )
    if summary_out is not None:
        write_atomic(summary_out, hc.encoded(summary))

    brief = {
        "mode": summary["mode"],
        "release": release[:12],
        "keys": clean_keys,
        "emitted": summary["counts"]["emitted"],
        "pruned_noop": summary["counts"]["pruned_noop"],
        "calibrated_buildings": summary["counts"]["calibrated_buildings"],
        "priors_only_buildings": summary["counts"]["priors_only_buildings"],
        "crop_coloured_buildings": summary["counts"]["crop_coloured_buildings"],
        "survey_colour_preserved": summary["counts"]["survey_colour_preserved"],
        "holdout_emitted": summary["counts"]["holdout_emitted"],
        "holdout_photo_hits": summary["counts"]["holdout_photo_hits"],
        "arc1_bytes": summary["counts"]["arc1_bytes"],
        "runtime_s": summary["runtime_s"],
    }
    print(json.dumps(brief, indent=1))
    print(f"{out}  sha256 {out_sha[:16]}")
    if summary_out is not None:
        print(f"{summary_out}  sha256 {ho.digest(hc.encoded(summary))[:16]}")


if __name__ == "__main__":
    main()
