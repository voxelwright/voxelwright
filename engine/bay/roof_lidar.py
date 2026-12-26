"""Post-1930 Sunset/Parkside lidar roof classifier (`HipBand` / `Hipped`, #2580).

Scoped strictly to `Sunset/Parkside` residential homes (`use in ("house", "flats")`,
own recorded year >= 1930 on a single-building parcel, `1 <= est_floors <= 3`).
Validated blind on 60 fresh natural-rate Sunset houses (`89.7%` precision, `76.5%`
recall, `24.1%` gable/tile shape rate):
  - `Hipped` (`RoofExtra::Hipped = 4`) emits ONLY when BOTH the v2 and v1 full-hip
    predicates agree; houses called `hipped` by v2 alone become `flat` (no second
    try at `HipBand`) because fewer than 4 `Hipped` roofs appeared in the fresh 60.
  - `HipBand` (`RoofExtra::HipBand = 8`) emits from the v2 front/side skirt detector,
    capping crest `cr80` at `cr50 + 0.5 m` against chimney/turret spikes while keeping
    steep mansard fronts intact.
  - When a `GarageStoop` house loses stoop steps from a lowered gutter, up to `0.4 m`
    (`2` wire steps) trades from `rise` back into `eave2dm`, keeping the drawn roof
    crest (`gutter + rise`) invariant and `rise >= 0.8 m`.
"""

from __future__ import annotations

import math

import numpy as np
import shapely

import house_census as hc
import house_priors as hp

SUNSET_HOOD = "Sunset/Parkside"
POST30_ERAS = ("1930-1945", "1946-1979", "1980-on")
ELIGIBLE_USES = ("house", "flats")
ROOF_EXTRA_HIPPED = 4
ROOF_EXTRA_HIP_BAND = 8
MIN_UPPER_Q = 108
EPS = 1e-6


def _js_round(value: float) -> int:
    return int(math.floor(value + 0.5))


def _round_2dm(meters: float) -> float:
    return round(round(meters / 0.2) * 0.2, 1)


def is_eligible_post1930_sunset(building: dict) -> tuple[bool, dict]:
    """Check whether `building` matches the validated Sunset/Parkside post-1930 roof scope."""
    hood = building.get("neighbourhood")
    feat = hp.features(building)
    fl = hp.estimate_floors(building)
    facts = building.get("facts") or {}
    era = feat.get("era")
    use = feat.get("use")
    ok = (
        hood == SUNSET_HOOD
        and era in POST30_ERAS
        and use in ELIGIBLE_USES
        and fl is not None
        and 1 <= int(fl) <= 3
    )
    return ok, {
        "neighbourhood": hood,
        "era": era,
        "year_built": facts.get("year_built"),
        "use": use,
        "est_floors": int(fl) if fl is not None else None,
        "eave_m": facts.get("eave_m"),
    }


def sample_lot_grid(
    outline_row: dict | None,
    lot: dict | None,
    top_tiles: dict | None,
    *,
    step_m: float = 0.5,
) -> dict | None:
    """Sample a 0.5 m lidar `top_grid` onto `lot`'s oriented `(a, o)` frame with a 1.0 m eroded interior mask."""
    if outline_row is None or lot is None or not top_tiles or not outline_row.get("verts"):
        return None
    c0x, c0z = float(lot["corner"][0]), float(lot["corner"][1])
    w_m, d_m = float(lot["width_m"]), float(lot["depth_m"])
    ax, az = float(lot["along"][0]), float(lot["along"][1])
    bx, bz = float(lot["back"][0]), float(lot["back"][1])
    cx = c0x + 0.5 * w_m * 10.0 * ax + 0.5 * d_m * 10.0 * bx
    cz = c0z + 0.5 * w_m * 10.0 * az + 0.5 * d_m * 10.0 * bz
    tname = f"{int(cx // hc.TILE)}_{int(cz // hc.TILE)}"
    tile = top_tiles.get(tname)
    if tile is None:
        return None
    tstep, tw, tx0, tz0, tg = tile
    if tw <= 0 or tstep <= 0:
        return None

    base_m = float(outline_row["base"]) / 10.0
    poly = hc.polygon(outline_row["verts"])
    eroded = poly.buffer(-10.0)
    if eroded.is_empty or eroded.area < 400:
        eroded = poly.buffer(-5.0)

    a_vals = np.arange(-1.0, w_m + 1.01, step_m)
    o_vals = np.arange(-1.5, d_m + 1.01, step_m)
    aa, oo = np.meshgrid(a_vals, o_vals)
    px = c0x + aa * 10.0 * ax + oo * 10.0 * bx
    pz = c0z + aa * 10.0 * az + oo * 10.0 * bz
    pts = shapely.points(px.ravel(), pz.ravel())
    inside = shapely.contains(poly, pts).reshape(aa.shape)
    in_eroded = shapely.contains(eroded, pts).reshape(aa.shape) if not eroded.is_empty else inside

    gi = np.floor((px - tx0) / tstep).astype(np.int32)
    gj = np.floor((pz - tz0) / tstep).astype(np.int32)
    in_tile = inside & (gi >= 0) & (gi < tw) & (gj >= 0) & (gj < tw)
    z_grid = np.full(aa.shape, np.nan, dtype=np.float64)
    if in_tile.any():
        raw_z = tg[gj[in_tile], gi[in_tile]].astype(np.float64) / 10.0 - base_m
        valid = raw_z > 1.5
        idx = np.argwhere(in_tile)
        for k, ok in enumerate(valid):
            if ok:
                z_grid[idx[k, 0], idx[k, 1]] = raw_z[k]
    rok = np.isfinite(z_grid).any(axis=1)
    cok = np.isfinite(z_grid).any(axis=0)
    if not rok.any() or not cok.any():
        return None
    j0, j1 = int(np.argmax(rok)), int(len(rok) - 1 - np.argmax(rok[::-1]))
    i0, i1 = int(np.argmax(cok)), int(len(cok) - 1 - np.argmax(cok[::-1]))
    z_grid = z_grid[j0 : j1 + 1, i0 : i1 + 1]
    in_eroded = in_eroded[j0 : j1 + 1, i0 : i1 + 1]
    a_rel = a_vals[i0 : i1 + 1] - float(a_vals[i0])
    o_rel = o_vals[j0 : j1 + 1] - float(o_vals[j0])
    return {
        "a": a_rel,
        "o": o_rel,
        "Z": z_grid,
        "eroded": in_eroded,
        "W": float(a_rel[-1] + step_m),
        "D": float(o_rel[-1] + step_m),
        "streets": set(lot.get("streets") or ("front",)),
        "base_cells": int(outline_row["base"]),
    }


def _check_skirt_v2(z_mat, d_axis, w_axis, eave_m):
    """Detect a sloping front/corner hip-band skirt (including steep/partial-width/low Sunset bands)."""
    n_d, n_w = z_mat.shape
    if n_d < 8 or n_w < 5:
        return None
    rear_rows = [j for j, dv in enumerate(d_axis) if 4.0 <= dv <= min(float(d_axis[-1]) - 0.5, 9.5)]
    if not rear_rows:
        return None
    rear_vals = z_mat[rear_rows, :]
    rear_vals = rear_vals[np.isfinite(rear_vals)]
    if len(rear_vals) < 6:
        return None
    rear_ref = float(np.median(rear_vals))
    rear_iqr = float(np.percentile(rear_vals, 75) - np.percentile(rear_vals, 25))

    if eave_m is not None and rear_ref > float(eave_m) + 1.5:
        return None

    w_slice = slice(1, max(2, n_w - 1))
    best_med = 0.0
    best_p30 = 0.0
    best_d = 0.0
    best_cr50 = rear_ref
    best_cr80 = rear_ref
    n_raised = 0
    for j, dv in enumerate(d_axis):
        if 1.0 <= dv <= 3.5:
            rv = z_mat[j, w_slice]
            rv = rv[np.isfinite(rv)]
            if len(rv) >= max(3, int((n_w - 2) * 0.45)):
                cr50 = float(np.median(rv))
                dm = cr50 - rear_ref
                dp30 = float(np.percentile(rv, 30)) - rear_ref
                if dm >= 0.28 - EPS and dp30 >= 0.10 - EPS:
                    n_raised += 1
                if dm > best_med:
                    best_med = dm
                    best_p30 = dp30
                    best_d = float(dv)
                    best_cr50 = cr50
                    best_cr80 = float(np.percentile(rv, 80))

    edge_rows = [j for j, dv in enumerate(d_axis) if dv <= 0.6]
    edge_v = z_mat[edge_rows, w_slice] if edge_rows else np.array([])
    edge_v = edge_v[np.isfinite(edge_v)] if edge_v.size else np.array([])
    edge_rel = (float(np.median(edge_v)) - rear_ref) if len(edge_v) >= 2 else 0.0

    f_idx = [j for j, dv in enumerate(d_axis) if 0.5 <= dv <= 3.5]
    if len(f_idx) >= 3:
        sub = z_mat[min(f_idx) : max(f_idx) + 1, w_slice]
        gd = (sub[2:, :] - sub[:-2, :]) / 1.0
        gdv = gd[np.isfinite(gd)]
        f_sloped = float(((np.abs(gdv) >= 0.15) & (np.abs(gdv) <= 2.50)).mean()) if len(gdv) >= 4 else 0.0
    else:
        f_sloped = 0.0

    not_parapet = (
        best_med >= edge_rel + 0.10 - EPS
        or best_d >= 1.5 - EPS
        or (best_med >= 1.0 - EPS and f_sloped >= 0.40 - EPS)
    )
    ok = (
        best_med >= 0.30 - EPS
        and best_p30 >= 0.10 - EPS
        and n_raised >= 1
        and rear_iqr <= 1.25 + EPS
        and f_sloped >= 0.25 - EPS
        and not_parapet
    )
    return {
        "ok": ok,
        "rear_ref": round(rear_ref, 3),
        "rear_iqr": round(rear_iqr, 3),
        "best_med": round(best_med, 3),
        "best_p30": round(best_p30, 3),
        "best_d": round(best_d, 2),
        "edge_rel": round(edge_rel, 3),
        "f_sloped": round(f_sloped, 3),
        "n_raised": int(n_raised),
        "cr50": round(best_cr50, 3),
        "cr80": round(best_cr80, 3),
    }


def classify_post1930_roof(
    g: dict | None,
    *,
    est_floors: int,
    eave_m: float | None = None,
    foot: int | None = None,
    cap_crest_spike: bool = True,
) -> dict:
    """Classify one eligible post-1930 Sunset roof into `hipped`, `hip_band`, or `flat`.

    `Hipped` emits ONLY when BOTH the v2 and v1 full-hip predicates match; a v2-only `Hipped`
    hit returns `flat` with no fallback to `HipBand`.
    """
    if g is None:
        return {"cls": "flat", "source": "flat", "why": "no_grid", "gutter_m": None, "rise_m": None, "roof_extra": 0}
    z_grid, a, o, er, w_m, d_m = g["Z"], g["a"], g["o"], g["eroded"], g["W"], g["D"]
    valid = np.isfinite(z_grid)
    inner = valid & er
    if int(inner.sum()) < 10:
        inner = valid
    if int(inner.sum()) < 10:
        return {"cls": "flat", "source": "flat", "why": "few_pts", "gutter_m": None, "rise_m": None, "roof_extra": 0}

    zv = z_grid[inner]
    p10, p20, _p50, p80, p90, p95 = [float(x) for x in np.percentile(zv, [10, 20, 50, 80, 90, 95])]
    no, na = z_grid.shape
    da = float(a[1] - a[0]) if na > 1 else 0.5
    do = float(o[1] - o[0]) if no > 1 else 0.5
    ga = np.full_like(z_grid, np.nan)
    go = np.full_like(z_grid, np.nan)
    if na >= 3:
        ga[:, 1:-1] = (z_grid[:, 2:] - z_grid[:, :-2]) / (2.0 * da)
    if no >= 3:
        go[1:-1, :] = (z_grid[2:, :] - z_grid[:-2, :]) / (2.0 * do)
    gmag = np.hypot(ga, go)
    gok = inner & np.isfinite(gmag) & (z_grid >= p10 - 1.5) & (z_grid <= p90 + 1.5)
    if int(gok.sum()) < 6:
        return {"cls": "flat", "source": "flat", "why": "few_grad", "gutter_m": None, "rise_m": None, "roof_extra": 0}

    gm = gmag[gok]
    flat_f = float((gm < 0.12).mean())
    pitch_f = float(((gm >= 0.15) & (gm <= 1.15)).mean())
    a_sloped_f = float(((np.abs(ga[gok]) >= 0.15) & (np.abs(ga[gok]) <= 1.15)).mean())
    o_sloped_f = float(((np.abs(go[gok]) >= 0.15) & (np.abs(go[gok]) <= 1.15)).mean())

    aa, oo = np.meshgrid(a, o)
    hi_mask = inner & (z_grid >= p80)
    pk_a = float(np.median(aa[hi_mask])) if hi_mask.any() else w_m * 0.5
    pk_o = float(np.median(oo[hi_mask])) if hi_mask.any() else d_m * 0.5
    pitched = gok & (gmag >= 0.15) & (gmag <= 1.15)
    if int(pitched.sum()) >= 4:
        va = pk_a - aa[pitched]
        vo = pk_o - oo[pitched]
        cos_to_pk = (va * ga[pitched] + vo * go[pitched]) / (
            (np.hypot(va, vo) + 1e-6) * (gmag[pitched] + 1e-6)
        )
        coh_pk = float((cos_to_pk > 0.25).mean())
    else:
        coh_pk = 0.0

    def two_sided(coord, grad, center):
        m_lo = pitched & (coord < center - 0.5)
        m_hi = pitched & (coord > center + 0.5)
        if int(m_lo.sum()) < 3 or int(m_hi.sum()) < 3:
            return False
        return (
            float(np.median(grad[m_lo])) >= 0.14
            and float(np.median(grad[m_hi])) <= -0.14
            and float((grad[m_lo] > 0.10).mean()) >= 0.60
            and float((grad[m_hi] < -0.10).mean()) >= 0.60
        )

    fg2 = two_sided(aa, ga, pk_a)
    sg2 = two_sided(oo, go, pk_o)

    w_sl = slice(1, max(2, na - 1))
    e_rows = [j for j, dv in enumerate(o) if dv <= 1.0]
    ev = z_grid[e_rows, w_sl] if e_rows else np.array([])
    ev = ev[np.isfinite(ev)] if ev.size else np.array([])
    front_edge_med = float(np.median(ev)) if len(ev) >= 2 else p20
    front_edge_drop = p90 - front_edge_med

    is_hipped_v2 = (
        int(est_floors) <= 2
        and pitch_f >= 0.55 - EPS
        and flat_f <= 0.25 + EPS
        and (p90 - p20) >= 0.80 - EPS
        and coh_pk >= 0.60 - EPS
        and a_sloped_f >= 0.22 - EPS
        and o_sloped_f >= 0.22 - EPS
        and front_edge_drop >= 0.60 - EPS
    )
    is_hipped_v1 = (
        int(est_floors) <= 2
        and pitch_f >= 0.55 - EPS
        and flat_f <= 0.35 + EPS
        and (p90 - p20) >= 0.80 - EPS
        and coh_pk >= 0.60 - EPS
        and (fg2 or sg2)
        and a_sloped_f >= 0.25 - EPS
        and o_sloped_f >= 0.25 - EPS
        and front_edge_drop >= 0.60 - EPS
    )

    front_sk = _check_skirt_v2(z_grid, o, a, eave_m)
    side_sk = None
    side_which = None
    if not (front_sk and front_sk["ok"]):
        if "left" in g["streets"]:
            cand = _check_skirt_v2(z_grid.T, a, o, eave_m)
            if cand and cand["ok"]:
                side_sk, side_which = cand, "left"
        if side_sk is None and "right" in g["streets"]:
            cand = _check_skirt_v2(z_grid[:, ::-1].T, a, o, eave_m)
            if cand and cand["ok"]:
                side_sk, side_which = cand, "right"

    base_metrics = {
        "pf": round(pitch_f, 3),
        "ff": round(flat_f, 3),
        "asl": round(a_sloped_f, 3),
        "osl": round(o_sloped_f, 3),
        "coh": round(coh_pk, 3),
        "p90_20": round(p90 - p20, 2),
        "edge_drop": round(front_edge_drop, 2),
        "p10": round(p10, 2),
        "p90": round(p90, 2),
        "p95": round(p95, 2),
        "front_med": round(front_sk["best_med"], 2) if front_sk else None,
        "front_p30": round(front_sk["best_p30"], 2) if front_sk else None,
        "front_sl": round(front_sk["f_sloped"], 2) if front_sk else None,
    }

    if is_hipped_v2:
        if is_hipped_v1:
            gutter_m = max(2.6, p10)
            if eave_m is not None:
                gutter_m = min(gutter_m, float(eave_m))
                gutter_m = max(gutter_m, float(eave_m) - 2.4)
            rise_m = max(0.8, min(3.0, _round_2dm(p90 - gutter_m)))
            rise_2dm = max(4, min(15, int(round(rise_m / 0.2))))
            roof_extra = ROOF_EXTRA_HIPPED | (rise_2dm << 4)
            out = {
                "cls": "hipped",
                "source": "full_hip",
                "why": f"hipped(pf={pitch_f:.2f},ff={flat_f:.2f},asl={a_sloped_f:.2f},osl={o_sloped_f:.2f},coh={coh_pk:.2f})",
                "gutter_m": round(gutter_m, 2),
                "rise_m": round(rise_2dm * 0.2, 1),
                "roof_extra": roof_extra,
                **base_metrics,
            }
        else:
            # v2-only Hipped calls become flat (no second try at HipBand; small-N validation rule).
            out = {
                "cls": "flat",
                "source": "hipped_v2_only_dropped",
                "why": f"hipped_v2_only_dropped(pf={pitch_f:.2f},ff={flat_f:.2f},fg2={fg2},sg2={sg2})",
                "gutter_m": None,
                "rise_m": None,
                "roof_extra": 0,
                **base_metrics,
            }
    elif front_sk and front_sk["ok"]:
        gutter_m = max(2.6, front_sk["rear_ref"])
        if eave_m is not None:
            gutter_m = min(gutter_m, float(eave_m))
            gutter_m = max(gutter_m, float(eave_m) - 2.4)
        cr_eff = min(front_sk["cr80"], front_sk["cr50"] + 0.5) if cap_crest_spike else front_sk["cr80"]
        rise_m = max(0.8, min(2.4, _round_2dm(cr_eff - gutter_m)))
        rise_2dm = max(4, min(12, int(round(rise_m / 0.2))))
        roof_extra = ROOF_EXTRA_HIP_BAND | (rise_2dm << 4)
        out = {
            "cls": "hip_band",
            "source": "front_band",
            "why": f"front_band(+{front_sk['best_med']:.2f}/p30={front_sk['best_p30']:.2f}/sl={front_sk['f_sloped']:.2f})",
            "gutter_m": round(gutter_m, 2),
            "rise_m": round(rise_2dm * 0.2, 1),
            "roof_extra": roof_extra,
            **base_metrics,
        }
    elif side_sk and side_sk["ok"]:
        gutter_m = max(2.6, side_sk["rear_ref"])
        if eave_m is not None:
            gutter_m = min(gutter_m, float(eave_m))
            gutter_m = max(gutter_m, float(eave_m) - 2.4)
        cr_eff = min(side_sk["cr80"], side_sk["cr50"] + 0.5) if cap_crest_spike else side_sk["cr80"]
        rise_m = max(0.8, min(2.4, _round_2dm(cr_eff - gutter_m)))
        rise_2dm = max(4, min(12, int(round(rise_m / 0.2))))
        roof_extra = ROOF_EXTRA_HIP_BAND | (rise_2dm << 4)
        out = {
            "cls": "hip_band",
            "source": f"side_band_{side_which}",
            "why": f"side_band_{side_which}(+{side_sk['best_med']:.2f}/p30={side_sk['best_p30']:.2f}/sl={side_sk['f_sloped']:.2f})",
            "gutter_m": round(gutter_m, 2),
            "rise_m": round(rise_2dm * 0.2, 1),
            "roof_extra": roof_extra,
            **base_metrics,
        }
    else:
        out = {
            "cls": "flat",
            "source": "flat",
            "why": f"flat(pf={pitch_f:.2f},fb={front_sk['best_med'] if front_sk else 0.0:+.2f})",
            "gutter_m": None,
            "rise_m": None,
            "roof_extra": 0,
            **base_metrics,
        }

    if out["gutter_m"] is not None and foot is not None:
        gutter_abs_cells = int(g["base_cells"]) + _js_round(out["gutter_m"] * 10.0)
        out["eave2dm"] = max(1, min(255, _js_round((gutter_abs_cells - int(foot)) / 2.0)))
    return out


def _sample_front_ground_q(front_knots, width_q: int, a_q: float) -> float:
    if not front_knots:
        return 0.0
    n = len(front_knots)
    if n == 1:
        return float(front_knots[0]) * 0.4
    f = max(0.0, min(1.0, float(a_q) / max(1.0, float(width_q)))) * (n - 1)
    i = min(n - 2, int(f))
    return (float(front_knots[i]) + (float(front_knots[i + 1]) - float(front_knots[i])) * (f - i)) * 0.4


def _round4(v: float) -> int:
    return int(round(v / 4.0) * 4)


def garage_stoop_door_and_rise_q(
    *,
    hse_floors: int,
    width_m: float,
    eave_2dm: int,
    front_knots,
    outline_bays=(),
) -> tuple[int, int, int]:
    """Return `(door_q, avail_gh, stoop_rise_q)` matching `common::layout_stair_for` + `common::plan_ground`
    for `HouseTrade::Garages` + `GroundPattern::GarageStoop` (guarded by the shared Rust/Python parity matrix).
    """
    w_q = max(1, int(round(float(width_m) * 40.0)))
    door_q = min(52, w_q // 2) if w_q < 350 else (w_q // 2)
    # Match `common::layout_stair_for` single-bay handedness on narrow garage houses (`w <= 12 m`).
    if w_q <= 480 and outline_bays:
        front_bays = [b for b in outline_bays if b.get("side") == "front"]
        if len(front_bays) == 1:
            bay_at_q = float(front_bays[0]["at"]) * 4.0
            mid_q = w_q / 2.0
            if abs(bay_at_q - mid_q) >= 24.0:
                door_q = max(w_q - 52, w_q // 2) if bay_at_q < mid_q else min(52, w_q // 2)

    street_y = _round4(_sample_front_ground_q(front_knots, w_q, door_q) + 1.0)
    avail_gh = int(eave_2dm) * 8 - int(hse_floors) * MIN_UPPER_Q - street_y
    if avail_gh >= 136:
        stoop_rise = 32
    elif avail_gh >= 128:
        stoop_rise = 24
    elif avail_gh >= 120:
        stoop_rise = 16
    else:
        stoop_rise = 0
    return door_q, avail_gh, stoop_rise


def adjust_gutter_for_stoop(
    roof_extra: int,
    eave_2dm: int,
    flat_eave_2dm: int,
    *,
    trade: str,
    ground_pattern: str,
    hse_floors: int,
    width_m: float,
    front_knots,
    outline_bays=(),
) -> tuple[int, int, int]:
    """Trade up to 0.4 m (2 wire steps) from pitched `rise` into `eave_2dm` to preserve raised `GarageStoop` steps.

    Keeps the drawn crest (`eave_2dm + rise_2dm`) invariant, never exceeds `flat_eave_2dm`,
    and never shrinks `rise` below `0.8 m` (`4` wire steps).
    """
    kind_nib = roof_extra & 0x0F
    rise_2dm = (roof_extra >> 4) & 0x0F
    if (
        kind_nib not in (ROOF_EXTRA_HIPPED, ROOF_EXTRA_HIP_BAND)
        or trade != "garages"
        or ground_pattern != "garage_stoop"
        or hse_floors < 1
        or flat_eave_2dm <= eave_2dm
        or rise_2dm <= 4
    ):
        return roof_extra, eave_2dm, 0

    _door_q, avail_gh, _rise_q = garage_stoop_door_and_rise_q(
        hse_floors=hse_floors,
        width_m=width_m,
        eave_2dm=eave_2dm,
        front_knots=front_knots,
        outline_bays=outline_bays,
    )
    _door_f, flat_avail_gh, _rise_f = garage_stoop_door_and_rise_q(
        hse_floors=hse_floors,
        width_m=width_m,
        eave_2dm=flat_eave_2dm,
        front_knots=front_knots,
        outline_bays=outline_bays,
    )
    if avail_gh >= 136 or flat_avail_gh <= avail_gh:
        return roof_extra, eave_2dm, 0

    target_avail = min(136, flat_avail_gh)
    need_2dm = (target_avail - avail_gh + 7) // 8
    bump_2dm = min(2, flat_eave_2dm - eave_2dm, rise_2dm - 4, max(0, need_2dm))
    if bump_2dm <= 0:
        return roof_extra, eave_2dm, 0
    new_extra = kind_nib | ((rise_2dm - bump_2dm) << 4)
    return new_extra, eave_2dm + bump_2dm, bump_2dm
