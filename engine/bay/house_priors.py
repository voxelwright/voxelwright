"""Which building rules the city's open records suggest for each front, and rules learned from photographs on top (#2580).

Two sources that never mix:

    prior     `predict_prior` turns a building's records and measured outline into rules by fixed statements about how San
              Francisco was built. No photograph, and nothing counted from photographs, is read.
    learned   `fit_rule_predictor` counts what the fused observations (`house_observe.py`) say of buildings with like
              records. `predict_rules` uses a count where enough buildings stand behind it and most of them agree, and
              the prior everywhere else. It needs no photograph of the building itself.

The Noe Valley block is kept for judging. The fit refuses its buildings by key, and `evaluate_holdout` says how much
better than the priors the rules do there. The learned rules go on only at +10 percentage points.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/house_priors.py --manifest ~/.village/ws4/census/pilot-manifest.json --out ~/.village/ws4/priors/priors-pilot.json
    $PY engine/bay/house_priors.py ... --observations ~/.village/ws4/priors/observations/clay_powell/observations.json --truth labels.json

The output names real buildings, so it stays out of git: the program refuses to write inside a repository.
"""

import argparse
import json
from collections import Counter, defaultdict
from pathlib import Path

import house_census as hc
import house_observe as ho
import house_views as hv

AXES = {"ground": ho.GROUNDS, "bay": ho.BAYS, "roofEdge": ho.ROOF_EDGES, "windows": ho.WINDOWS, "skin": ho.SKINS, "sockets": ho.SOCKETS}
JOINT = ("ground", "bay", "windows")  # what the pilot is decided on
FITTING = hc.SPLITS[:2]
HOLDOUT = hc.SPLITS[2]

HOMES = ("house", "flats", "apartments")
# Trades that need a display window: shops, food and drink, hair and laundry. Most registrations at a home are its landlord.
SHOPFRONT_TRADES = ("44", "45", "722", "8121", "8123")
# Non-storefront NAICS prefixes: wholesale distributors (42*) and online/mail-order sellers (454110).
WHOLESALE_TRADES = ("42",)
NON_STOREFRONT_RETAIL_TRADES = ("454110",)
RETAIL_FOOD_TRADES = ("44", "45", "722")
# Personal-care NAICS codes (e.g., beauty/nail/skin salons) commonly registered by a resident inside a multi-unit apartment.
HOME_SERVICE_TRADES = ("8121",)
AWNINGS = {"bakery", "burger", "coffee", "corner_store", "florist", "grocery", "ice_cream", "pizza", "restaurant", "salon"}
BLADES = {"bar", "cinema", "pharmacy", "hardware"}
# When most of a neighbourhood was built, for a building whose year nobody recorded. Written from the city's history (the
# fire of 1906 stopped at Van Ness; the Sunset was filled in the thirties), not counted from the sample, which takes the
# same number of every age.
COHORT = {
    "to-1906": ("Castro/Upper Market", "Haight Ashbury", "Hayes Valley", "Mission", "Noe Valley", "Pacific Heights", "Western Addition"),
    "1930-1945": ("Excelsior", "Lakeshore", "Outer Mission", "Outer Richmond", "Portola", "Sunset/Parkside", "Visitacion Valley", "West of Twin Peaks"),
    "1946-1979": ("Japantown", "McLaren Park", "Twin Peaks"),
    "1980-on": ("Mission Bay",),
}
COHORT = {name: era for era, names in COHORT.items() for name in names}
USUAL_ERA = "1907-1929"
NARROW_M, WIDE_M = 9.0, 16.0  # one 25-foot lot, and two


# ── Records
NARROW_CORNER_FRONT_MIN_M = 6.0
NARROW_CORNER_FRONT_MAX_M = 10.0
NARROW_CORNER_ASPECT_MIN = 1.5


def _front_length_m(front):
    """Street-front length in meters from either a manifest front (`length_m`) or raw `hc.fronts_of` (`length` in cells)."""
    if "length_m" in front and front["length_m"] is not None:
        return float(front["length_m"])
    if "length" in front and front["length"] is not None:
        return float(front["length"]) * 0.1
    return 0.0


def primary_front_index(building, fronts=None):
    """Architectural primary street front index (`0` or `1`) in `fronts` without reordering physical wall indices (#2580).

    `house_census.fronts_of` orders street walls longest-first, so on narrow SF corner residential lots (`house`/`flats`,
    orthogonal secondary front in `6.0..10.0 m`, `long/short >= 1.5`), `fronts[0]` is the long side flank and `fronts[1]`
    is the true 20–33 ft entrance/bay front. Broadside houses (`> 10 m`), ultra-narrow alleys (`< 6 m`), three-street
    freestanding houses (`fronts[1] > 10 m`), apartments, and mixed/commercial lots stay on `0`.
    """
    if building is None:
        return 0
    parcel = (building.get("parcel") or {}).get("status")
    facts = building.get("facts") or {}
    if parcel != "single" or facts.get("use") not in ("house", "flats"):
        return 0
    if fronts is None and not building.get("corner"):
        return 0
    frs = fronts if fronts is not None else (building.get("fronts") or ())
    if len(frs) < 2:
        return 0
    f0, f1 = frs[0], frs[1]
    if (int(f1["turn"]) - int(f0["turn"])) % 2 != 1:
        return 0
    l0 = _front_length_m(f0)
    l1 = _front_length_m(f1)
    if NARROW_CORNER_FRONT_MIN_M <= l1 <= NARROW_CORNER_FRONT_MAX_M and l0 >= NARROW_CORNER_ASPECT_MIN * l1:
        return 1
    return 0


def primary_width_m(building, fronts=None):
    """Street-front width in meters along `primary_front_index(building)` (unchanged `facts['width_m']` when not flipped)."""
    facts = building["facts"]
    pidx = primary_front_index(building, fronts)
    if pidx != 0:
        frs = fronts if fronts is not None else (building.get("fronts") or ())
        if pidx < len(frs):
            return round(_front_length_m(frs[pidx]), 1)
    return facts["width_m"]


def features(building):
    """What the records and the measured outline say of a census building, and nothing about its photographs.

    The year, units, storeys, use and trades belong to a parcel. Where the parcel holds other buildings, or its outline does not
    match this one, they may be another building's, and count as unknown. A shop placed at the wall is this building's.
    """
    facts, parcel = building["facts"], building["parcel"]["status"]
    own = parcel == "single"
    dated = own and facts["year_status"] == "known"
    era = hc.era_of(facts["year_built"]) if dated else "unknown"
    units, use = (facts["units"], facts["use"]) if own else (None, "unknown")
    floors, told = facts["storeys_measured"], facts["storeys_assessor"] if own else None
    # The measured count divides the eave by a usual storey, so a recorded one that fits under the eave is better.
    if told and (floors is None or ho.check_height(told, building)):
        floors = told
    width = primary_width_m(building)
    if use == "unknown" and (width or 99) <= NARROW_M and (floors or 1) <= 4:
        use = "assumed_flats"
    naics = [str(code) for code in facts["registered_naics"]] if own else []
    matching_trades = [
        code for code in naics if code.startswith(SHOPFRONT_TRADES) and not code.startswith(NON_STOREFRONT_RETAIL_TRADES)
    ]
    retail_food_trades = [
        code for code in naics if code.startswith(RETAIL_FOOD_TRADES) and not code.startswith(NON_STOREFRONT_RETAIL_TRADES)
    ]
    wholesale_only = bool(naics) and any(code.startswith(WHOLESALE_TRADES) for code in naics) and not retail_food_trades
    places = facts["place_categories"]
    # A single resident-registered personal-service NAICS (8121) on a multi-unit apartment (>=8 units) without
    # street-level place categories is a home business, not a retail shopfront (#2580).
    home_service_only = (
        use == "apartments"
        and (units or 0) >= 8
        and not places
        and len(matching_trades) == 1
        and matching_trades[0].startswith(HOME_SERVICE_TRADES)
    )
    trades = bool(matching_trades) and not home_service_only
    period = era if dated else COHORT.get(building["neighbourhood"], USUAL_ERA)
    small_modern_mixed = use == "mixed" and period in ("1946-1979", "1980-on") and (units is not None and units <= 4)
    # On pure residential houses with zero storefront NAICS trades (judgement call: catches empty-NAICS parcels such as
    # bd671e96), or flats where parcel NAICS exist with zero storefront trades, a single map pin is treated as drifted (#2580).
    drifted_residential_pin = (
        len(places) == 1
        and not matching_trades
        and (use == "house" or (use == "flats" and bool(naics)))
    )
    # Commercial/mixed land-use labels with NEITHER street map pins NOR any registered NAICS business are typically
    # residential garages or closed/converted storefronts, not active trading shops (#2580).
    uncorroborated_land_use = use in ("shops", "mixed") and not places and not naics
    if use == "shops" and wholesale_only:
        shopfront = "none"
    elif places and not drifted_residential_pin:
        shopfront = "place"
    elif (use == "shops" or (use == "mixed" and not small_modern_mixed)) and not uncorroborated_land_use:
        shopfront = "land_use"
    else:
        # Round 6K: NAICS business registration alone (without map pins or commercial `shops`/`mixed` land-use)
        # had 0/9 real street shopfronts across flats, apartments, industry, office, and unknown buildings (#2580).
        shopfront = "none"
    return {
        "era": era, "year_status": facts["year_status"] if own else f"parcel_{parcel}", "period": period,
        "use": use, "home": use in HOMES or use in ("mixed", "assumed_flats"), "units": units, "storeys": floors,
        "width": "unknown" if width is None else "narrow" if width < NARROW_M else "medium" if width < WIDE_M else "wide",
        "steep": (facts["front_slope"] or 0) >= 0.1, "shopfront": shopfront, "places": places, "neighbourhood": building["neighbourhood"], "corner": building["corner"],
        "wholesale_only": wholesale_only,
    }


def _is_small_residential(f):
    return f["use"] in ("house", "flats", "assumed_flats") or (f["use"] == "mixed" and (f["units"] or 0) <= 4)


def _has_shopfront_ground(f):
    """True when open records support a street-level shopfront (map pins alone never create shops on
    apartments, civic, office, or industrial buildings)."""
    return f["shopfront"] != "none" and (
        f["shopfront"] != "place" or f["use"] not in ("apartments", "civic", "office", "industry")
    )


def _is_gable_prior(f):
    return f["period"] == "to-1906" and f["use"] == "house"


def _has_garage_ground_at_2f(f):
    """True when a 2-storey residential building's ground prior is `garage` or `garage_stoop`."""
    if _has_shopfront_ground(f) or f["use"] not in ("house", "flats", "apartments"):
        return False
    if f["period"] not in ("to-1906", "1907-1929"):
        return True
    return f["period"] == "1907-1929" and _is_small_residential(f)


def estimate_floors(building, *, street_eave_min_m=None):
    """Single authoritative storey count from open records (`assessor2025` + measured eave), consumed by both
    `predict_prior` and the drawn building packers (cycle-free: never calls `predict_prior`).

    When `street_eave_min_m` (or `facts['street_eave_min_m']`) provides the true street-facing eave height above the
    lowest front-street knot (`H`), guards against hidden rear-drop inflation, omits the drop discount on trusted
    single-storey shops/industry (`assessor == 1`), counts missing-assessor hidden-drop lots directly from `H`,
    restores omitted garage storeys on post-1906 `assessor == 3` apartments (`H / 3 >= 4.25 m`), and uses 5.0 m/floor
    on stale-assessor tall commercial shops (`usable >= 16 m` and `usable / assessor > 6.0`). Falls back cleanly to
    `eff_eave` whenever front knots are absent (#2580)."""
    f = features(building)
    facts = building["facts"]
    own = building["parcel"]["status"] == "single"
    assessor = facts["storeys_assessor"] if own else None
    measured = facts["storeys_measured"]
    eave = facts["eave_m"]
    floors = f["storeys"]
    if not eave or not measured:
        return floors

    relief = float(facts["site_relief_m"] if facts.get("site_relief_m") is not None else (facts.get("front_rise_m") or 0.0))
    eff_eave = eave - min(max(relief, 0.0), 4.5) * 0.5
    eave_source = facts.get("eave_source") or "street"
    is_shop = _has_shopfront_ground(f)
    # Confirmed street shopfronts (`place` or corroborated commercial `land_use`) have taller ~3.8 m ground floors;
    # a NAICS-only `trade` guess on a residential/non-commercial building must never lower census storey counts (#2580).
    confirmed_shop = is_shop and f["shopfront"] != "trade"
    ground_h = 3.8 if confirmed_shop else 3.0
    is_gable = _is_gable_prior(f)
    is_canted_shop = (
        is_shop
        and f["home"]
        and f["period"] in ("to-1906", "1907-1929")
        and _is_small_residential(f)
        and f["width"] != "wide"
        and floors != 1
    )
    is_pitched_fallback = (eave_source != "street") and (is_gable or is_canted_shop)

    # Non-street/top fallback eaves on pitched gable or canted Victorian fronts without a trusted single-parcel
    # assessor count often sample side/gable ridge heights: return None (`floors=0` inherit) rather than stretching
    # upper stories into the roof triangle (#2580).
    if is_pitched_fallback and assessor is None:
        return None

    raw_street_h = street_eave_min_m if street_eave_min_m is not None else facts.get("street_eave_min_m")
    has_street_h = raw_street_h is not None and float(raw_street_h) > 0.0
    street_h = float(raw_street_h) if has_street_h else None
    hidden_drop = (float(eave) - street_h) if has_street_h else 0.0

    # Round 5C rule 1 & 2: when front-street knots expose a hidden rear drop (`street_h < eff_eave`), clamp
    # effective eave to `min(eff_eave, street_h)` except when `assessor == 1` on shops/industry (which already
    # relies on `eff_eave` to separate 1f bays from 2f industrial loft buildings such as `be8b5694`).
    if has_street_h and not (assessor == 1 and f["use"] in ("shops", "industry")):
        base_eave = min(eff_eave, street_h)
    else:
        base_eave = eff_eave

    # Discount gable attic pitch (1.8 m) when assessor does not already confirm >= 3 storeys.
    usable = (base_eave - 1.8) if (is_gable and (not assessor or assessor < 3)) else base_eave

    # Round 5C rule 3: when assessor is missing and hidden rear drop >= 2.5 m inflated `storeys_measured`,
    # count directly from street-facing `usable` height without letting the shop cap cut valid 3f fronts to 2.
    if assessor is None and has_street_h and hidden_drop >= 2.5:
        if usable < ground_h + 2.0:
            return 1
        return max(1, min(measured, 1 + round((usable - ground_h) / 3.2)))

    # Civic halls, churches, schools, and community centers have high-ceiling storeys (up to ~6.0 m for sanctuaries/
    # auditoriums): respect confirmed multi-storey assessor counts (`assessor >= 2`) and single-storey pavilions
    # (`usable < 7.5 m`), while allowing stale `assessor == 1` records on tall (`>= 7.5 m`) multi-storey halls to
    # promote normally via measured eave height (#2580).
    if f["use"] == "civic" and assessor:
        if assessor == 1 and usable < 7.5:
            return 1
        if assessor >= 2:
            if measured > assessor:
                if (usable / assessor) > 6.0:
                    return min(measured, max(assessor + 1, round(usable / 4.5)))
                return assessor
            return floors

    # Round 5C rule 5: stale assessor under-counts on tall multi-storey commercial shops (`usable >= 16 m` and
    # `usable / assessor > 6.0`, e.g. `bfa39e95`) have tall ~5.0 m commercial floor-to-floor heights rather than
    # standard 3.2 m residential storeys.
    if f["use"] == "shops" and assessor and measured > assessor and usable >= 16.0 and (usable / assessor) > 6.0:
        return min(measured, max(assessor + 1, round(usable / 5.0)))

    # High-bay 1-storey commercial/industrial/mixed retail strips (6.0..7.2 m roof/parapet) exceed the generic 6.0 m
    # single-storey check_height cap in features(), so restore the trusted single-parcel assessor count (#2580).
    if assessor == 1 and f["use"] in ("shops", "industry", "mixed") and usable < 7.2:
        floors = 1

    # Round 5C rule 1 (use `street_h` in 8.4 m garage check) & rule 4 (post-1906 `assessor == 3` apartments with
    # `street_h / 3 >= 4.25 m` carry an assessor-omitted ground garage storey; pre-1906 pre-auto blocks stay 3f).
    garage_h = street_h if has_street_h else eave
    if assessor and measured > assessor:
        if f["use"] in ("house", "flats") and (usable / assessor) >= 4.4:
            floors = min(measured, assessor + 1)
        elif f["use"] in ("house", "flats", "apartments") and assessor == 2 and garage_h >= 8.4:
            if _has_garage_ground_at_2f(f):
                floors = min(measured, assessor + 1)
        elif (
            f["use"] == "apartments"
            and assessor == 3
            and has_street_h
            and f["period"] != "to-1906"
            and (street_h / 3.0) >= 4.25
        ):
            floors = min(measured, assessor + 1)

    if floors and measured > floors:
        est = 1 + round((usable - ground_h) / 3.2)
        min_upper_2f = 5.8 if confirmed_shop else 5.6
        min_1f_promote = 7.2 if (assessor == 1 and f["use"] in ("shops", "industry", "mixed")) else (ground_h + 2.7)
        if floors == 1 and usable >= min_1f_promote and measured >= 2:
            floors = max(2, min(measured, est))
        elif floors == 2 and (usable - ground_h) >= min_upper_2f:
            floors = min(measured, max(floors + 1, est))
        elif floors >= 3 and (usable / floors) > 5.2:
            floors = min(measured, max(floors + 1, est))
        elif floors >= 3 and not confirmed_shop and (usable / floors) >= 4.75:
            floors = min(measured, floors + 1)

    # Cap unconfirmed measured-only overcounts on confirmed shops where street-adjusted height cannot fit 2 upper
    # storeys over a 3.8 m shopfront (`eff_eave < 9.6 m`). Never lower storeys from a NAICS-only `trade` guess.
    if floors and floors >= 3 and (not assessor or floors > assessor):
        if confirmed_shop and (usable - ground_h) < 5.8:
            floors = 2 if base_eave >= ground_h + 2.7 else 1

    return floors


# ── The prior
def predict_prior(building):
    """{"rules": a value for each of AXES, "why": the statements behind each, "uncertain": what the records left open}."""
    f = features(building)
    floors = estimate_floors(building)
    period, use, home = f["period"], f["use"], f["home"]
    when = f"built:{period}" if f["era"] != "unknown" else f"usual_here:{period}"
    small = _is_small_residential(f)
    rules, why = {}, {}

    def say(axis, value, *tags):
        rules[axis], why[axis] = value, list(tags)

    own = building["parcel"]["status"] == "single"
    facts = building["facts"]
    assessor = facts["storeys_assessor"] if own else None
    year_built = facts.get("year_built") if (own and facts.get("year_status") == "known") else None
    # 1920s SF single-family stucco tract houses (Marina / Spanish Revival / Mediterranean) are predominantly
    # flat-fronted with grouped windows and shaped parapets rather than 1907-1919 Edwardian canted wood bays.
    is_1920s_stucco_house = use == "house" and year_built is not None and 1920 <= int(year_built) <= 1929
    # When `estimate_floors` promoted a pre-1906 house/flat above its assessor storey count (`floors > assessor`),
    # the uncounted ground level is almost always a dug-out street-level garage beside a raised stoop.
    promoted_garage_storey = bool(assessor and floors and floors > assessor)

    if _has_shopfront_ground(f):
        say("ground", "shop", f"shopfront:{f['shopfront']}")
    elif use == "industry" or (use == "shops" and f.get("wholesale_only")):
        say("ground", "garage", f"use:{use}", "loading_and_service_bays")
    elif not home:
        say("ground", "plain", f"use:{use}")
    elif period in ("to-1906", "1907-1929"):
        if not small:
            say("ground", "plain", when, "apartments_have_a_lobby")
        elif floors == 1 or (period == "to-1906" and not promoted_garage_storey):
            say("ground", "stoop", when, "older_than_the_car")
        else:
            say("ground", "garage_stoop", when, "garage_beside_the_stair")
    elif use == "apartments" and ((floors or 0) >= 5 or (f["units"] or 0) >= 45):
        # Tall (>= 5 storeys) or large (>= 45 units) multi-family apartment blocks have a formal masonry/stucco
        # lobby frontage rather than a street row of residential garage doors (#2580).
        say("ground", "plain", when, "apartments_have_a_lobby")
    else:
        say("ground", "garage", when, "parking_at_the_street")

    width_m = primary_width_m(building) or 99.0
    if not home:
        say("bay", "none", f"use:{use}")
    elif floors == 1:
        say("bay", "none", "one_storey")
    elif is_1920s_stucco_house:
        say("bay", "none", when, "1920s_stucco_house")
    elif period in ("to-1906", "1907-1929") and (
        (small and f["width"] != "wide")
        or (
            use in ("apartments", "mixed")
            and (floors or 3) <= 4
            and (
                (f["width"] != "wide" and (f["units"] or 0) <= 12)
                or (period == "to-1906" and width_m <= 20.0 and (f["units"] or 0) <= 8)
            )
        )
    ):
        say("bay", "canted", when, "pre_1930_sf_bays")
    else:
        say("bay", "none", when)

    if period == "to-1906" and use == "house":
        say("roofEdge", "gable", when, f"use:{use}")
    elif is_1920s_stucco_house:
        say("roofEdge", "flat", when, "1920s_stucco_house")
    elif floors == 1 and rules["ground"] == "shop":
        # Open-area photo sheet audit (#2580): pre-1930 single-storey commercial storefronts carry flat/stepped
        # parapets rather than deep multi-storey projecting Victorian/Edwardian bracketed cornices.
        say("roofEdge", "flat", when, "one_storey_shop")
    elif period in ("to-1906", "1907-1929") and use != "industry":
        say("roofEdge", "cornice", when)
    else:
        say("roofEdge", "flat", when, f"use:{use}")

    if use == "industry" or is_1920s_stucco_house:
        say("windows", "grouped", when, f"use:{use}")
    elif period == "to-1906" and use == "civic":
        say("windows", "arched", when, f"use:{use}")
    elif period in ("to-1906", "1907-1929"):
        say("windows", "sash", when)
    else:
        say("windows", "grouped", when, f"use:{use}")

    if use == "industry" and (period == "1980-on" or (period == "1946-1979" and (floors or 1) >= 2)):
        say("skin", "concrete", when, f"use:{use}")
    elif f["era"] == "to-1906" and use in HOMES and (floors or 2) <= 4:
        # Direct 15-photo audit (#2580): known-era pre-1906 house/flats/apartments remain mostly wood siding/shingle,
        # whereas pre-1906 `mixed` and cohort-guessed unknown-era fronts are mostly smooth stucco.
        say("skin", "clapboard", when, "wood_frame")
    elif (period == "1907-1929" and use in ("hotel", "mixed") and not small) or (period == "to-1906" and use == "hotel"):
        say("skin", "brick", when, f"use:{use}")
    else:
        say("skin", "stucco", when)

    fixed = {}
    if rules["ground"] == "shop":
        fixed["fascia"] = f"shopfront:{f['shopfront']}"
        if kinds := AWNINGS & set(f["places"]):
            fixed["awning"] = "place:" + min(kinds)
        if kinds := BLADES & set(f["places"]):
            fixed["blade"] = "place:" + min(kinds)
    if home and not small and (floors or 0) >= 3 and period in ("to-1906", "1907-1929"):
        fixed["fire_escape"] = "apartments_before_1930"
    if rules["ground"] in ("stoop", "garage_stoop"):
        fixed["railing"] = f"ground:{rules['ground']}"
    if rules["roofEdge"] == "cornice" and period == "to-1906":
        fixed["bracket"] = when
    say("sockets", [s for s in ho.SOCKETS if s in fixed], *(f"{s}<{fixed[s]}" for s in ho.SOCKETS if s in fixed))

    open_ = {"year": f["era"] == "unknown" and f["year_status"], "use": use in ("unknown", "assumed_flats"), "storeys": floors is None, "units": f["units"] is None}
    return {"rules": rules, "why": why, "uncertain": [f"{k}:{v}" if isinstance(v, str) else k for k, v in open_.items() if v]}


# ── Rules learned from the observations
# Buildings are alike in all of these records, or failing enough of those, in the next line's. `prior` is what the prior
# says for the axis, so the last line learns where that statement is usually wrong.
CONTEXTS = (("neighbourhood", "period", "use"), ("period", "use", "storeys", "width"), ("period", "use", "shopfront"), ("period", "use"), ("period", "home", "shopfront"), ("prior",))
MIN_SUPPORT = 5  # buildings alike before a count is used
MIN_SHARE = 0.6  # of those buildings and one imagined dissenter

LEARNED = tuple(a for a in AXES if a != "sockets") + tuple(f"sockets.{s}" for s in ho.SOCKETS)


def key_of(building_id):
    """A building's key however it is spelled, so that no spelling slips a held-out building past the check."""
    return str(building_id).strip().lower().removeprefix("0x").zfill(16)


def refuse_holdout(building_ids, holdout_ids, doing="fit"):
    """Raise where a held-out building is among these, or where nobody said which buildings are held out."""
    held = {key_of(i) for i in holdout_ids}
    if not held:
        raise ValueError(f"cannot {doing} without the keys of {HOLDOUT}: nothing would keep them out")
    if both := sorted(held & {key_of(i) for i in building_ids}):
        raise ValueError(f"{len(both)} buildings of {HOLDOUT} would reach the {doing}: {both[:3]}")


def as_labels(rules):
    """Rules or observed fields as one plain label for each of LEARNED that they speak of. A socket is there or not."""
    out = {a: rules[a] for a in AXES if a != "sockets" and rules.get(a) is not None}
    if rules.get("sockets") is not None:
        out |= {f"sockets.{s}": "yes" if s in rules["sockets"] else "no" for s in ho.SOCKETS}
    return out


def contexts(building, prior_label):
    f = {**features(building), "storeys": estimate_floors(building), "prior": prior_label}
    return [json.dumps([f[k] for k in names]) for names in CONTEXTS]


def fit_rule_predictor(buildings, observations, holdout_ids, min_support=MIN_SUPPORT, min_share=MIN_SHARE, holdout_neighbourhoods=(hc.HELD_OUT,)):
    """Count what the photographs show for each kind of record. The result is plain JSON.

    buildings               census rows, none of them held out
    observations            {building id: `fuse_observations` of its main front}. Only accepted fields are counted.
    holdout_ids             the keys of `noe_holdout` (plus any extra excluded splits). A row with one of them, or from
                            a held-out neighbourhood, is an error, not skipped.
    holdout_neighbourhoods  neighbourhoods refused during fitting (always includes `Noe Valley`).
    """
    refuse_holdout([b["id"] for b in buildings], holdout_ids)
    refuse_holdout(observations, holdout_ids)
    held_hoods = {hc.HELD_OUT, *(holdout_neighbourhoods or ())}
    if near := [b["id"] for b in buildings if b["neighbourhood"] in held_hoods]:
        bad_hoods = sorted({b["neighbourhood"] for b in buildings if b["neighbourhood"] in held_hoods})
        raise ValueError(f"{near[:3]} are in {', '.join(bad_hoods)}, which is held out")
    by_id = {b["id"]: b for b in buildings}
    if strange := sorted(set(observations) - set(by_id)):
        raise ValueError(f"observations of buildings without records: {strange[:3]}")
    tables = {a: [defaultdict(Counter) for _ in CONTEXTS] for a in LEARNED}
    used = []
    for id in sorted(observations):
        seen = {a: v for a, v in as_labels(observations[id]["fields"]).items() if a not in observations[id]["abstained"]}
        prior = as_labels(predict_prior(by_id[id])["rules"])
        for axis, label in seen.items():
            # Machine skin reads miss wood siding/clapboard on known-era pre-1906 homes (#2580); do not feed them
            # into the learned `skin` table for `prior == "clapboard"` until reads are visually verified.
            if axis == "skin" and prior.get("skin") == "clapboard":
                continue
            for table, context in zip(tables[axis], contexts(by_id[id], prior[axis])):
                table[context][label] += 1
        if seen:
            used.append(id)
    return {"version": 1, "min_support": min_support, "min_share": min_share, "contexts": [list(c) for c in CONTEXTS], "trained_on": used,
            "holdout_neighbourhoods": sorted(held_hoods), "holdout_sha256": ho.digest(sorted(map(key_of, holdout_ids))),
            "tables": {a: [{k: dict(sorted(c.items())) for k, c in sorted(t.items())} for t in rows] for a, rows in tables.items()}}


def predict_rules(model, building):
    """The learned rules for a building, photographed or not: {"rules", "why", "source"}, where `source` is `learned` or `prior`
    for each axis. The nearest kind of record with enough support and agreement decides."""
    prior = predict_prior(building)
    labels = as_labels(prior["rules"])
    why, source = {}, {}
    for axis in LEARNED:
        source[axis], why[axis] = "prior", prior["why"][axis.partition(".")[0]]
        for names, table, context in zip(model["contexts"], model["tables"][axis], contexts(building, labels[axis])):
            seen = table.get(context, {})
            total, best = sum(seen.values()), max(sorted(seen), key=seen.get, default=None)
            if total >= model["min_support"] and seen[best] / (total + 1) >= model["min_share"]:
                labels[axis], source[axis], why[axis] = best, "learned", [f"{seen[best]}_of_{total}_alike_in:{'+'.join(names)}"]
                break
    rules = {a: labels[a] for a in AXES if a != "sockets"}
    return {"rules": {**rules, "sockets": [s for s in ho.SOCKETS if labels[f"sockets.{s}"] == "yes"]}, "why": why, "source": source}


# ── Judging
GAIN_PP, MIN_FRONTS = 10, 12  # the pilot's own bar (#2580)


def check_labels(rules, name):
    """Rules as given by hand: known axes, known words, null for what could not be told."""
    for axis, value in rules.items():
        if axis not in AXES:
            raise ValueError(f"{name} has no axis {axis!r}")
        if value is not None and not (set(value) <= set(ho.SOCKETS) if type(value) is list and axis == "sockets" else axis != "sockets" and value in AXES[axis]):
            raise ValueError(f"{name}: {axis} is {value!r}, not of {AXES[axis]}")


def evaluate_holdout(predictions, ground_truth, prior_predictions, trained_on=()):
    """How the predictions and the priors do on the same held-out fronts, and whether the gain is worth going on.

    All three are {building id: {axis: value, or None}}. In the truth None is a field nobody could tell, and that front does
    not count for the axis. In a prediction None is an abstention: it counts as a front and not as a right answer, so
    saying nothing cannot raise the accuracy. `precision` is over the answers alone. Differences are in percentage points.
    """
    if trained_on:
        refuse_holdout(trained_on, ground_truth, "judging")
    for name, given in (("predictions", predictions), ("prior_predictions", prior_predictions)):
        if missing := sorted(set(ground_truth) - set(given)):
            raise ValueError(f"{name} leave out {missing[:3]}: both must be judged on the same fronts")
    for id, rules in ground_truth.items():
        check_labels(rules, id)
    norm = lambda v: sorted(v) if isinstance(v, list) else v
    answer = lambda given, id, axes: [norm(given[id].get(a)) for a in axes]
    rate = lambda n, of: round(100 * n / of, 2) if of else None

    def score(axes):
        ids = [i for i in sorted(ground_truth) if None not in answer(ground_truth, i, axes)]
        out = {"fronts": len(ids)}
        for name, given in (("learned", predictions), ("prior", prior_predictions)):
            told = [i for i in ids if None not in answer(given, i, axes)]
            right = sum(answer(given, i, axes) == answer(ground_truth, i, axes) for i in told)
            out[name] = {"correct": right, "answered": len(told), "accuracy_pct": rate(right, len(ids)), "precision_pct": rate(right, len(told)),
                         "abstention_pct": rate(len(ids) - len(told), len(ids))}
        return {**out, "delta_pp": rate(out["learned"]["correct"] - out["prior"]["correct"], len(ids))}

    joint = score(JOINT)
    gain, n = joint["learned"]["correct"] - joint["prior"]["correct"], joint["fronts"]
    return {"axes": {a: score((a,)) for a in AXES}, "joint": {"axes": list(JOINT), **joint},
            "gate": {"needs_pp": GAIN_PP, "needs_fronts": MIN_FRONTS, "decision": "too_few_fronts" if n < MIN_FRONTS else "go" if 100 * gain >= GAIN_PP * n else "no_go"}}


# ── The pilot
def distribution(rows):
    """How often each value was given on each axis."""
    out = {a: Counter(r["rules"][a] for r in rows) for a in AXES if a != "sockets"}
    out["sockets"] = Counter(s for r in rows for s in r["rules"]["sockets"] or ["(none)"])
    return {a: dict(sorted(c.items(), key=lambda v: (-v[1], v[0]))) for a, c in out.items()}


def read_observations(paths, census, min_views=2, exclude_splits=(), holdout_neighbourhoods=(hc.HELD_OUT,)):
    """{building id: the fused main front} of the fitting splits' runs. Refuses answers that no model gave, holdouts,
    excluded splits, and held-out neighbourhoods. When `min_views != 2`, re-fuses raw views with `house_observe.fuse_observations`."""
    if type(min_views) is not int or min_views < 1:
        raise ValueError(f"min_views must be an integer >= 1, not {min_views!r}")
    excluded = {HOLDOUT, *(exclude_splits or ())}
    allowed = tuple(s for s in FITTING if s not in excluded)
    held_hoods = {hc.HELD_OUT, *(holdout_neighbourhoods or ())}
    by_id = {b["id"]: b for s in census.get("splits", {}).values() for b in s.get("buildings", ())}
    out = {}
    for path in paths:
        told = json.loads(path.expanduser().read_text())
        if told["split"] in excluded or told["split"] not in allowed:
            raise ValueError(f"{path} is of {told['split']}: only {allowed} may be fitted on")
        if told["synthetic"]:
            raise ValueError(f"{path} was made by the mock backend: it says nothing about any building")
        if told["release"] != census["release"]:
            raise ValueError(f"{path} is of another release than the census")
        for b in told["buildings"]:
            hood = b.get("neighbourhood") or (by_id.get(b["id"]) or {}).get("neighbourhood")
            if hood in held_hoods:
                raise ValueError(f"{path} contains building {b['id']} in held-out neighbourhood {hood}")
            census_b = by_id.get(b["id"])
            target_front = primary_front_index(census_b)
            chosen = None
            for f in b["fronts"]:
                if f.get("front") == target_front:
                    chosen = f
                    break
            if chosen is None:
                for f in b["fronts"]:
                    if f.get("primary"):
                        chosen = f
                        break
            if chosen is not None:
                if min_views != 2 and "views" in chosen:
                    out[b["id"]] = ho.fuse_observations(chosen["views"], census_b, min_views=min_views)
                else:
                    out[b["id"]] = chosen["fused"]
    return out


def pilot(census, observations=None, truth=None, exclude_splits=(), holdout_neighbourhoods=(hc.HELD_OUT,)):
    """The value written to --out: a prior for every building of the census, the learned rules where there are observations, and
    how both do where there is truth."""
    splits = {name: hv.check_isolated(census, name) for name in hc.SPLITS}
    excluded = {HOLDOUT, *(exclude_splits or ())}
    held_hoods = {hc.HELD_OUT, *(holdout_neighbourhoods or ())}
    held = [b["id"] for b in splits[HOLDOUT]]
    fit_holdout_ids = sorted({b["id"] for name in hc.SPLITS for b in splits[name] if name in excluded or b["neighbourhood"] in held_hoods})
    rows = [{"id": b["id"], "split": name, **predict_prior(b)} for name in hc.SPLITS for b in splits[name]]
    out = {"version": 1, "release": census["release"], "counts": {"buildings": len(rows), "all": distribution(rows)}, "buildings": rows}
    for name in hc.SPLITS:
        own = [r for r in rows if r["split"] == name]
        out["counts"][name] = {"buildings": len(own), **distribution(own)}
    out["counts"]["uncertain"] = dict(sorted(Counter(u for r in rows for u in r["uncertain"]).items()))
    if observations is None:
        return out
    fit_buildings = [b for name in FITTING if name not in excluded for b in splits[name] if b["neighbourhood"] not in held_hoods]
    model = fit_rule_predictor(fit_buildings, observations, fit_holdout_ids, holdout_neighbourhoods=held_hoods)
    learned = {b["id"]: predict_rules(model, b) for own in splits.values() for b in own}
    out["model"] = model
    out["learned"] = learned
    out["counts"]["learned"] = {"trained_on": len(model["trained_on"]), "from_photographs": {a: sum(r["source"][a] == "learned" for r in learned.values()) for a in LEARNED}}
    if truth is not None:
        if strange := sorted(set(truth) - set(held)):
            raise ValueError(f"the truth has buildings outside {HOLDOUT}: {strange[:3]}")
        out["evaluation"] = evaluate_holdout({i: r["rules"] for i, r in learned.items()}, truth, {r["id"]: r["rules"] for r in rows}, model["trained_on"])
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    home = Path.home() / ".village/ws4"
    parser.add_argument("--manifest", type=Path, default=home / "census/pilot-manifest.json", help="what house_census.py wrote")
    parser.add_argument("--out", type=Path, default=home / "priors/priors-pilot.json", help="a file outside git")
    parser.add_argument("--observations", type=Path, nargs="+", help="what house_observe.py wrote for the fitting splits, to learn rules from")
    parser.add_argument("--min-views", type=int, choices=(1, 2), default=2, help="minimum clean views per field when reading observations (default: 2; 1 enables Tier-B single-view fitting)")
    parser.add_argument("--exclude-split", action="append", default=[], help="split to exclude from fitting (repeatable, e.g. clay_powell for blind Clay & Powell tests)")
    parser.add_argument("--holdout-neighbourhood", action="append", default=[], help="additional neighbourhood to hold out from fitting (repeatable; Noe Valley is always held out)")
    parser.add_argument("--truth", type=Path, help="hand labels of the held-out block, {id: {axis: value or null}}, to judge the learned rules by")
    args = parser.parse_args()
    if args.truth and not args.observations:
        parser.error("--truth judges the learned rules: give --observations too")
    out = hc.outside_git(args.out)
    census = json.loads(args.manifest.expanduser().read_text())
    held_hoods = tuple(dict.fromkeys([hc.HELD_OUT, *args.holdout_neighbourhood]))
    obs = args.observations and read_observations(args.observations, census, min_views=args.min_views, exclude_splits=args.exclude_split, holdout_neighbourhoods=held_hoods)
    value = pilot(census, obs, args.truth and json.loads(args.truth.expanduser().read_text()), exclude_splits=args.exclude_split, holdout_neighbourhoods=held_hoods)
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_suffix(".part")
    part.write_bytes(hc.encoded(value))
    part.replace(out)
    print(json.dumps({"counts": value["counts"], **({"evaluation": value["evaluation"]} if "evaluation" in value else {})}, indent=1))
    print(f"{out}  sha256 {ho.digest(hc.encoded(value))[:16]}")


if __name__ == "__main__":
    main()
