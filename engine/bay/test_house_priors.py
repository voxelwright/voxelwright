"""Focused tests for Tier-B observation reading, holdout isolation, and improved SF architectural priors (#2580).

No model runs, and nothing outside the repository is read."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import house_census as hc
import house_observe as ho
import house_priors as hp
from test_house_observe import building, fused, street, view


class ImprovedPriors(unittest.TestCase):
    def test_bay_overprediction_is_removed_on_wide_commercial_modern_and_1930s_buildings(self):
        # Wide pre-1930 apartments/mixed blocks, hotels, 1930-1945 flats/mixed, and 1980-on buildings stay flat unless observed otherwise.
        flat_cases = (
            building(1, year_built=1915, use="apartments", units=18, width_m=22.0),
            building(101, year_built=1915, use="mixed", units=18, width_m=22.0),
            building(2, year_built=1902, use="hotel", units=40, width_m=15.0),
            building(3, year_built=1936, use="mixed", units=4, width_m=10.0),
            building(4, year_built=1938, use="flats", units=2, width_m=8.0),
            building(5, year_built=1992, use="apartments", units=12, width_m=18.0),
            building(6, year_built=1998, use="house", units=1, width_m=7.6),
        )
        for row in flat_cases:
            self.assertEqual(hp.predict_prior(row)["rules"]["bay"], "none", row["facts"])
        # Narrow pre-1930 small homes/flats still predict canted bays.
        self.assertEqual(hp.predict_prior(building(7, year_built=1912, use="flats", units=2, width_m=7.6))["rules"]["bay"], "canted")
        self.assertEqual(hp.predict_prior(building(8, year_built=1895, use="house", units=1, width_m=7.6))["rules"]["bay"], "canted")

    def test_home_service_naics_and_industrial_map_pins_do_not_create_fake_shops(self):
        # Single home-based personal-service NAICS (8121) on a multi-unit apartment (units >= 8) with no place categories
        # must not force a fake street-level shopfront or fascia sign.
        apt_1929 = building(
            40, year_built=1929, use="apartments", units=21, storeys_assessor=3, storeys_measured=5,
            eave_m=17.2, width_m=35.2, front_rise_m=3.1, site_relief_m=5.0,
            registered_naics=["236116", "53", "812112"], place_categories=[],
        )
        self.assertEqual(hp.features(apt_1929)["shopfront"], "none")
        prior_1929 = hp.predict_prior(apt_1929)["rules"]
        self.assertEqual(prior_1929["ground"], "plain")
        self.assertEqual(prior_1929["bay"], "none")
        self.assertNotIn("fascia", prior_1929["sockets"])

        # Apartments and flats with trade-only NAICS and zero street map pins do not invent street storefronts
        # (Round 4 + Round 6K), while mixed-use parcels with storefront NAICS still keep shopfronts.
        apt_food = building(42, year_built=1925, use="apartments", units=12, registered_naics=["531110", "722513"], place_categories=[])
        apt_multi = building(43, year_built=1925, use="apartments", units=12, registered_naics=["812112", "445110"], place_categories=[])
        small_apt = building(44, year_built=1925, use="apartments", units=6, registered_naics=["812112"], place_categories=[])
        flats_food = building(46, year_built=1925, use="flats", units=2, registered_naics=["722513"], place_categories=[])
        for row in (apt_food, apt_multi, small_apt, flats_food):
            self.assertNotEqual(hp.predict_prior(row)["rules"]["ground"], "shop", row["facts"])
        mixed_salon = building(45, year_built=1925, use="mixed", units=12, registered_naics=["812112"], place_categories=[])
        self.assertEqual(hp.predict_prior(mixed_salon)["rules"]["ground"], "shop", mixed_salon["facts"])

        # Map pins alone on industrial buildings must never manufacture fictional street storefronts.
        ind_pin_lab = building(
            52, year_built=1950, use="industry", units=0, storeys_assessor=2, storeys_measured=2,
            eave_m=8.0, width_m=30.0, registered_naics=["54", "541700"], place_categories=["grocery", "restaurant"],
        )
        ind_pin_only = building(
            53, year_built=1925, use="industry", units=0, storeys_assessor=2, storeys_measured=2,
            eave_m=8.5, width_m=22.0, registered_naics=[], place_categories=["boutique"],
        )
        for row in (ind_pin_lab, ind_pin_only):
            rules = hp.predict_prior(row)["rules"]
            self.assertEqual(rules["ground"], "garage", row["facts"])
            self.assertNotIn("fascia", rules["sockets"])

    def test_single_storey_count_shared_by_estimate_floors_predict_prior_and_contexts_without_cycle(self):
        # estimate_floors must never recurse into predict_prior.
        house_1915 = building(
            54, year_built=1915, use="house", units=1, storeys_assessor=1, storeys_measured=2,
            eave_m=5.6, site_relief_m=0.8, width_m=8.1,
        )
        with mock.patch.object(hp, "predict_prior", side_effect=AssertionError("cycle in estimate_floors")):
            floors = hp.estimate_floors(house_1915)
        self.assertEqual(floors, 2)
        self.assertEqual(hp.features(house_1915)["storeys"], 1)  # raw record contract preserved

        # predict_prior and contexts() both consume estimate_floors (2), not stale features()["storeys"] (1).
        prior = hp.predict_prior(house_1915)["rules"]
        self.assertEqual(prior["ground"], "garage_stoop")
        self.assertEqual(prior["bay"], "canted")
        ctx = hp.contexts(house_1915, prior["ground"])
        self.assertEqual(json.loads(ctx[1]), ["1907-1929", "house", 2, "narrow"])

        # 1920s SF single-family stucco tract house (1920-1929): garage_stoop, flat front (no Edwardian twin bays), grouped windows, flat/parapet roof.
        house_1923 = building(
            57, year_built=1923, use="house", units=1, storeys_assessor=1, storeys_measured=2,
            eave_m=5.6, site_relief_m=0.8, width_m=8.1,
        )
        prior_1923 = hp.predict_prior(house_1923)["rules"]
        self.assertEqual(prior_1923["ground"], "garage_stoop")
        self.assertEqual(prior_1923["bay"], "none")
        self.assertEqual(prior_1923["windows"], "grouped")
        self.assertEqual(prior_1923["roofEdge"], "flat")

        # Pre-1906 2-unit flat promoted 2 -> 3 storeys for an uncounted ground garage gets garage_stoop, not stoop.
        pre1906_garage_flat = building(
            58, hood="Mission", year_built=None, year_status="unknown", use="flats", units=2,
            storeys_assessor=2, storeys_measured=3, eave_m=9.7, site_relief_m=0.3, width_m=7.8,
        )
        self.assertEqual(hp.estimate_floors(pre1906_garage_flat), 3)
        self.assertEqual(hp.predict_prior(pre1906_garage_flat)["rules"]["ground"], "garage_stoop")

        # Wholesale NAICS 42* warehouse with no retail/food NAICS gets garage, not grocery shop; drifted residential pin
        # on flats with non-retail NAICS (811110) does not invent a shop; e-commerce 454110 does not create a shop.
        wholesale = building(
            59, hood="South of Market", year_built=1979, use="shops", units=1, storeys_assessor=1, storeys_measured=2,
            eave_m=6.5, width_m=23.1, registered_naics=["423830"], place_categories=["hardware"],
        )
        self.assertEqual(hp.predict_prior(wholesale)["rules"]["ground"], "garage")
        drifted_flat = building(
            60, hood="Tenderloin", year_built=1922, use="flats", units=2, storeys_assessor=2, storeys_measured=2,
            eave_m=7.5, width_m=14.9, registered_naics=["811110"], place_categories=["boutique"],
        )
        self.assertEqual(hp.predict_prior(drifted_flat)["rules"]["ground"], "garage_stoop")
        ecom_apt = building(
            61, hood="Twin Peaks", year_built=1965, use="apartments", units=8, storeys_assessor=3, storeys_measured=3,
            eave_m=9.5, width_m=14.0, registered_naics=["454110"], place_categories=[],
        )
        self.assertEqual(hp.predict_prior(ecom_apt)["rules"]["ground"], "garage")

        # 1920s apartment promoted from assessor=2 to 3 storeys gets fire_escape from the same unified count.
        apt_3f = building(
            55, year_built=1922, use="apartments", units=12, storeys_assessor=2, storeys_measured=3,
            eave_m=10.4, site_relief_m=0.4, width_m=15.0,
        )
        self.assertEqual(hp.estimate_floors(apt_3f), 3)
        self.assertIn("fire_escape", hp.predict_prior(apt_3f)["rules"]["sockets"])

        # Map pin on a 1953 apartment must not fool estimate_floors into capping it as a shopfront.
        apt_1953 = building(
            56, year_built=1953, use="apartments", units=6, storeys_assessor=2, storeys_measured=3,
            eave_m=10.0, site_relief_m=3.0, width_m=19.2, place_categories=["fitness"],
        )
        self.assertEqual(hp.estimate_floors(apt_1953), 3)

    def test_windows_roof_edge_ground_and_skin_match_sf_census_patterns(self):
        # Post-1930 buildings default to grouped windows and flat roof edges (no systematic parapet/ribbon/full_height error).
        post_war = hp.predict_prior(building(10, year_built=1962, use="apartments", units=12, width_m=18.0))["rules"]
        self.assertEqual((post_war["windows"], post_war["roofEdge"], post_war["skin"]), ("grouped", "flat", "stucco"))
        modern = hp.predict_prior(building(11, year_built=1995, use="office", units=0, width_m=24.0))["rules"]
        self.assertEqual((modern["windows"], modern["roofEdge"], modern["ground"]), ("grouped", "flat", "plain"))

        # Civic to-1906 predicts arched windows; industry without shopfront predicts garage ground and flat roof.
        civic = hp.predict_prior(building(12, year_built=1898, use="civic", units=0, width_m=20.0))["rules"]
        self.assertEqual((civic["windows"], civic["roofEdge"]), ("arched", "cornice"))
        ind = hp.predict_prior(building(13, year_built=1955, use="industry", units=0, width_m=20.0))["rules"]
        self.assertEqual((ind["ground"], ind["roofEdge"], ind["windows"], ind["skin"]), ("garage", "flat", "grouped", "concrete"))
        ind_1f = hp.predict_prior(building(130, year_built=1957, use="industry", units=1, storeys_assessor=1, storeys_measured=1, eave_m=4.3, width_m=18.0))["rules"]
        self.assertEqual(ind_1f["skin"], "stucco")

        # Overture place pins on apartment/office/civic/industry footprints do not force fake shopfronts, while retail/mixed/flats keep shop.
        for year, use, expected in ((1915, "apartments", "plain"), (1965, "apartments", "garage"), (1965, "civic", "plain"), (1965, "office", "plain"), (1955, "industry", "garage")):
            got = hp.predict_prior(building(14, year_built=year, use=use, units=20 if use == "apartments" else 0, place_categories=["fitness"]))["rules"]
            self.assertEqual(got["ground"], expected, (year, use))
        self.assertEqual(hp.predict_prior(building(15, year_built=1925, use="shops", units=0, place_categories=["coffee"]))["rules"]["ground"], "shop")

        # Tall (>= 5 storeys) or large (>= 45 units) post-1930 apartment blocks get a formal lobby (`plain`), not residential garages.
        tall_apt = hp.predict_prior(
            building(16, year_built=1932, use="apartments", units=97, storeys_assessor=8, storeys_measured=10, eave_m=34.5, width_m=42.0)
        )["rules"]
        self.assertEqual(tall_apt["ground"], "plain")
        tall_6f = hp.predict_prior(
            building(17, year_built=1986, use="apartments", units=11, storeys_assessor=6, storeys_measured=6, eave_m=19.0, width_m=16.0)
        )["rules"]
        self.assertEqual(tall_6f["ground"], "plain")
        large_4f = hp.predict_prior(
            building(18, year_built=1988, use="apartments", units=104, storeys_assessor=4, storeys_measured=4, eave_m=15.0, width_m=30.0)
        )["rules"]
        self.assertEqual(large_4f["ground"], "plain")

    def test_estimate_floors_accounts_for_sf_assessor_uncounted_residential_garage_storey(self):
        # SF assessor omits the ground-level garage on small flats/houses (2 assessor storeys under a 9.5 m eave -> 3 visible storeys).
        flat_over_garage = building(20, use="flats", storeys_assessor=2, storeys_measured=3, eave_m=9.5)
        self.assertEqual(hp.features(flat_over_garage)["storeys"], 2)  # features() keeps original contract
        self.assertEqual(hp.estimate_floors(flat_over_garage), 3)

        # Midcentury 2-story-over-garage apartments (assessor=2 living stories under >= 8.4 m eave -> 3 physical stories).
        midcentury_over_garage = building(23, year_built=1963, use="apartments", units=6, storeys_assessor=2, storeys_measured=3, eave_m=9.9, width_m=7.8)
        self.assertEqual(hp.predict_prior(midcentury_over_garage)["rules"]["ground"], "garage")
        self.assertEqual(hp.estimate_floors(midcentury_over_garage), 3)

        # Low-eave 2-story over-garage apartment (< 8.4 m) and taller multi-story apartments (assessor >= 3) stay at assessor count.
        low_two_story = building(24, year_built=1963, use="apartments", units=6, storeys_assessor=2, storeys_measured=3, eave_m=8.0, width_m=7.8)
        self.assertEqual(hp.estimate_floors(low_two_story), 2)
        tall_four_story = building(25, year_built=1965, use="apartments", units=18, storeys_assessor=4, storeys_measured=6, eave_m=18.2, width_m=20.0)
        self.assertEqual(hp.estimate_floors(tall_four_story), 4)

        # Commercial tall ground storeys keep the assessor storey count (1 tall shop storey at 6.1 m stays 1).
        tall_shop = building(21, use="shops", storeys_assessor=1, storeys_measured=2, eave_m=6.1)
        self.assertEqual(hp.estimate_floors(tall_shop), 1)

        # Shared parcels ignore assessor storeys and keep lidar measured storeys.
        shared = building(22, parcel="multi_building", use="flats", storeys_assessor=1, storeys_measured=4, eave_m=12.5)
        self.assertEqual(hp.estimate_floors(shared), 4)

    def test_estimate_floors_corrects_stale_assessor_undercounts_across_all_uses(self):
        # 11.0 m mixed-use corner and 11.2 m commercial shop with stale assessor=2 must resolve to 3 storeys (not 5.2 m mega-windows).
        broadway_corner = building(26, year_built=1907, use="mixed", units=5, storeys_assessor=2, storeys_measured=3, eave_m=11.0, width_m=24.9, place_categories=["books"])
        self.assertEqual(hp.estimate_floors(broadway_corner), 3)

        noe_shop = building(27, year_built=1938, use="shops", units=0, storeys_assessor=2, storeys_measured=3, eave_m=11.2, width_m=7.4)
        self.assertEqual(hp.estimate_floors(noe_shop), 3)

        # 8.0 m mixed shop with stale assessor=1 (even on a steep slope where check_height allows 1) resolves to 2 storeys.
        noe_gifts = building(28, year_built=None, year_status="uncertain_1900", use="mixed", units=3, storeys_assessor=1, storeys_measured=2, eave_m=8.0, front_rise_m=2.5, width_m=7.3, place_categories=["florist"])
        self.assertEqual(hp.estimate_floors(noe_gifts), 2)

        # 14.2 m mixed building with stale assessor=2 resolves to 4 storeys.
        noe_tall_tan = building(29, year_built=2018, use="mixed", units=5, storeys_assessor=2, storeys_measured=4, eave_m=14.2, width_m=7.8)
        self.assertEqual(hp.estimate_floors(noe_tall_tan), 4)

        # Non-shop 6.0 m office with assessor=1 (>= 3.0 + 2.7 m) resolves to 2; 22 m office with assessor=3 (> 5.2 m/storey) rises.
        office_2f = building(30, year_built=1950, use="office", units=0, storeys_assessor=1, storeys_measured=2, eave_m=6.0, width_m=12.0)
        self.assertEqual(hp.estimate_floors(office_2f), 2)
        office_tall = building(31, year_built=1960, use="office", units=0, storeys_assessor=3, storeys_measured=6, eave_m=22.0, width_m=18.0)
        self.assertEqual(hp.estimate_floors(office_tall), 6)

        # Missing both assessor and measured storeys returns None safely.
        unknown_h = building(32, use="unknown", storeys_assessor=None, storeys_measured=None, eave_m=None)
        self.assertIsNone(hp.estimate_floors(unknown_h))

    def test_estimate_floors_avoids_sloped_victorian_shop_and_gable_fallback_overpromotions(self):
        # Sloped 2-storey Victorian mixed shopfront (Salon Mio Mio: eave=10.2 m over downhill base, relief=1.5 m -> eff_eave=9.45 m < 9.6 m) stays 2.
        salon_shop = building(
            33, hood=hc.HELD_OUT, year_built=None, year_status="uncertain_1900", use="mixed", units=8,
            storeys_assessor=2, storeys_measured=3, eave_m=10.2, front_rise_m=1.3, site_relief_m=1.5,
            width_m=26.1, place_categories=["salon"],
        )
        self.assertEqual(hp.estimate_floors(salon_shop), 2)

        # Flat-eave 3-storey commercial buildings (11.0-11.2 m) still promote 2 -> 3 even with hillside relief.
        broadway_sloped = building(
            34, year_built=1907, use="mixed", units=5, storeys_assessor=2, storeys_measured=3,
            eave_m=11.0, front_rise_m=1.5, site_relief_m=1.7, width_m=24.9, place_categories=["books"],
        )
        self.assertEqual(hp.estimate_floors(broadway_sloped), 3)
        noe_blue_sloped = building(
            35, hood=hc.HELD_OUT, year_built=1938, use="shops", units=0, storeys_assessor=2, storeys_measured=3,
            eave_m=11.2, front_rise_m=0.5, site_relief_m=2.5, width_m=7.4,
        )
        self.assertEqual(hp.estimate_floors(noe_blue_sloped), 3)

        # Pitched-gable / canted Victorian shopfront on a multi_building parcel whose eave came from non-street ring fallback
        # (Toastry Kitchen: eave=10.5 m, eave_source='ring', no single-parcel assessor) returns None (floors=0 inherit), NOT 3!
        toastry = building(
            36, hood=hc.HELD_OUT, parcel="multi_building", year_built=1903, use="shops", units=1,
            storeys_assessor=1, storeys_measured=3, eave_m=10.5, front_rise_m=0.6, site_relief_m=0.9,
            width_m=7.7, place_categories=["restaurant"], eave_source="ring",
        )
        self.assertIsNone(hp.estimate_floors(toastry))

        # Single-parcel pre-1906 gable house discounts 1.8 m attic pitch so a 10.0 m 2-storey house does not become 3 storeys,
        # and a 5.3 m 1-storey sloped gable house does not become 2 storeys.
        gable_2f = building(
            37, hood=hc.HELD_OUT, year_built=1900, year_status="uncertain_1900", use="house", units=1,
            storeys_assessor=2, storeys_measured=3, eave_m=10.0, site_relief_m=0.6, width_m=7.6, eave_source="ring",
        )
        self.assertEqual(hp.estimate_floors(gable_2f), 2)
        gable_1f = building(
            38, hood=hc.HELD_OUT, year_built=1902, use="house", units=1,
            storeys_assessor=1, storeys_measured=2, eave_m=5.3, front_rise_m=0.8, site_relief_m=2.2,
            width_m=7.8, eave_source="ring",
        )
        self.assertEqual(hp.estimate_floors(gable_1f), 1)

        # Unconfirmed measured-only shop with eave=8.5 m (< 9.6 m) never over-promotes to 3 storeys.
        short_multi_shop = building(
            39, hood="Mission", parcel="multi_building", year_built=1950, use="shops", units=0,
            storeys_assessor=None, storeys_measured=3, eave_m=8.5, site_relief_m=0.5,
            width_m=14.0, place_categories=["coffee"], eave_source="street",
        )
        self.assertEqual(hp.estimate_floors(short_multi_shop), 2)

    def test_estimate_floors_steep_hillside_3_to_4_promotion_and_tall_civic_halls(self):
        # Steep-hillside 4-storey 1929 corner apartment with assessor=3 (usable=14.95 -> 4.98 m/storey >= 4.75) promotes 3 -> 4 (not 3, not 5).
        hillside_apt_4f = building(
            46, year_built=1929, use="apartments", units=21, storeys_assessor=3, storeys_measured=5,
            eave_m=17.2, front_rise_m=3.1, site_relief_m=5.0, width_m=35.2,
            registered_naics=["236116", "53", "812112"], place_categories=[],
        )
        self.assertEqual(hp.estimate_floors(hillside_apt_4f), 4)

        # Steep-hillside 4-storey apartment at ratio 4.77 (14.30 / 3) also promotes 3 -> 4, while 4.33 stays 3.
        nb_apt_4f = building(
            47, year_built=1929, use="apartments", units=10, storeys_assessor=3, storeys_measured=5,
            eave_m=16.4, site_relief_m=4.2, width_m=11.1,
        )
        self.assertEqual(hp.estimate_floors(nb_apt_4f), 4)
        normal_apt_3f = building(
            48, year_built=1910, use="apartments", units=12, storeys_assessor=3, storeys_measured=4,
            eave_m=13.4, site_relief_m=0.8, width_m=17.1,
        )
        self.assertEqual(hp.estimate_floors(normal_apt_3f), 3)

        # Stale assessor=1 on a tall 12.0 m 3-storey civic hall promotes cleanly to 3 storeys (matching photo).
        civic_hall_3f = building(
            49, year_built=1947, use="civic", units=2, storeys_assessor=1, storeys_measured=3,
            eave_m=12.0, front_rise_m=2.0, site_relief_m=3.7, width_m=37.6,
        )
        self.assertEqual(hp.estimate_floors(civic_hall_3f), 3)

        # Tall 1-storey civic sanctuary (<7.5 m usable) stays 1, and high-ceiling 2-storey civic hall (assessor=2, 8.9 m usable) stays 2.
        civic_1f = building(
            50, year_built=1961, use="civic", units=0, storeys_assessor=1, storeys_measured=2,
            eave_m=7.7, site_relief_m=4.8, width_m=40.0,
        )
        self.assertEqual(hp.estimate_floors(civic_1f), 1)
        civic_2f_tall = building(
            51, year_built=1902, use="civic", units=0, storeys_assessor=2, storeys_measured=3,
            eave_m=9.6, site_relief_m=1.4, width_m=11.1,
        )
        self.assertEqual(hp.estimate_floors(civic_2f_tall), 2)

    def test_round5c_hidden_rear_drop_counts_from_street_height(self):
        # Missing assessor + rear drop >= 2.5 m (`bd4e6ed1`-like mixed shopfront: eave 13.9 m, street H 9.3 m)
        # must count directly from street height (3 storeys), neither inflating to 4 nor getting cut to 2 by shop cap.
        mixed_drop = building(
            60, year_built=None, year_status="missing", use="mixed", units=3,
            storeys_assessor=None, storeys_measured=4, eave_m=13.9, site_relief_m=5.3, width_m=8.0,
        )
        self.assertEqual(hp.estimate_floors(mixed_drop), 4)
        self.assertEqual(hp.estimate_floors(mixed_drop, street_eave_min_m=9.3), 3)
        self.assertEqual(hp.estimate_floors(mixed_drop, street_eave_min_m=8.8), 3)

        # Assessor=2 house with rear hillside drop (`bbe7d6ac`-like: eave 9.7 m, street H 6.88 m) uses H in the
        # 8.4 m garage test and drops from 3 to 2, while `bbf7deb6`-like (eave 10.5 m, H 5.55 m) also drops to 2.
        hill_house = building(
            61, year_built=1946, use="house", units=1, storeys_assessor=2, storeys_measured=3,
            eave_m=9.7, site_relief_m=2.5, width_m=7.6,
        )
        self.assertEqual(hp.estimate_floors(hill_house), 3)
        self.assertEqual(hp.estimate_floors(hill_house, street_eave_min_m=6.88), 2)
        steep_house = building(
            62, year_built=1935, use="house", units=1, storeys_assessor=2, storeys_measured=4,
            eave_m=10.5, site_relief_m=5.9, width_m=7.6,
        )
        self.assertEqual(hp.estimate_floors(steep_house, street_eave_min_m=5.55), 2)

    def test_round5c_downhill_front_preserves_full_street_height(self):
        # Downhill street front (`bec31687`-like: 1931 apartments, assessor 3, eave 13.4 m, min front knot ~ 0 -> H 13.6 m):
        # full street height is preserved and the assessor-omitted garage storey restores 4 storeys.
        downhill_apt = building(
            63, year_built=1931, use="apartments", units=6, storeys_assessor=3, storeys_measured=4,
            eave_m=13.4, site_relief_m=4.6, width_m=16.0,
        )
        self.assertEqual(hp.estimate_floors(downhill_apt, street_eave_min_m=13.6), 4)

    def test_round5c_missing_front_knots_falls_back_to_eff_eave(self):
        # When front knots are absent (`street_eave_min_m=None`), legacy `eff_eave` behaviour is unchanged.
        b = building(
            64, year_built=1961, use="flats", units=3, storeys_assessor=2, storeys_measured=6,
            eave_m=16.9, site_relief_m=7.5, width_m=8.0,
        )
        self.assertEqual(hp.estimate_floors(b), 4)
        self.assertEqual(hp.estimate_floors(b, street_eave_min_m=None), 4)
        self.assertEqual(hp.estimate_floors(b, street_eave_min_m=9.0), 3)

    def test_round5c_assessor_one_shops_and_industry_protected(self):
        # Rule 2: `assessor == 1` on industry/shops (`be8b5694`-like: eave 8.7 m, H 6.5 m) must NOT collapse 2 -> 1.
        ind = building(
            65, year_built=1914, use="industry", units=1, storeys_assessor=1, storeys_measured=2,
            eave_m=8.7, site_relief_m=1.3, width_m=12.0,
        )
        self.assertEqual(hp.estimate_floors(ind), 2)
        self.assertEqual(hp.estimate_floors(ind, street_eave_min_m=6.5), 2)
        shop = building(
            66, year_built=1925, use="shops", units=1, storeys_assessor=1, storeys_measured=3,
            eave_m=9.7, site_relief_m=3.3, width_m=10.0, place_categories=["shop"],
        )
        self.assertEqual(hp.estimate_floors(shop, street_eave_min_m=6.7), 2)

    def test_round5c_apartments_assessor_three_vs_four_pre1906_and_tall_shop(self):
        # Rule 4: post-1906 apartments with assessor==3 and H/3 >= 4.25 add omitted garage storey (3 -> 4).
        apt_1930 = building(
            67, year_built=1930, use="apartments", units=12, storeys_assessor=3, storeys_measured=4,
            eave_m=13.4, site_relief_m=0.5, width_m=14.0,
        )
        self.assertEqual(hp.estimate_floors(apt_1930, street_eave_min_m=13.5), 4)

        # Pre-1906 pre-auto apartments (`bccfe695`-like: 1906, assessor==3, H 12.8 m) keep 3 residential floors over raised base.
        apt_1906 = building(
            68, year_built=1906, use="apartments", units=12, storeys_assessor=3, storeys_measured=4,
            eave_m=13.4, site_relief_m=0.8, width_m=14.0,
        )
        self.assertEqual(hp.estimate_floors(apt_1906, street_eave_min_m=12.8), 3)

        # Assessor==4 apartments (`bff2ce8a`-like: 2005, assessor==4, H 17.92 m, H/4=4.48) must stay 4 (NOT promote to 5).
        apt_4f = building(
            69, year_built=2005, use="apartments", units=104, storeys_assessor=4, storeys_measured=7,
            eave_m=20.2, site_relief_m=4.1, width_m=30.0, place_categories=["restaurant"],
        )
        self.assertEqual(hp.estimate_floors(apt_4f, street_eave_min_m=17.92), 4)

        # Rule 5: stale assessor on tall commercial shops (`bfa39e95`-like: 1995, assessor==2, eave 24.8 m, H 22.3 m -> 4).
        tall_shop = building(
            70, year_built=1995, use="shops", units=45, storeys_assessor=2, storeys_measured=8,
            eave_m=24.8, site_relief_m=5.1, width_m=30.0, place_categories=["shop"],
        )
        self.assertEqual(hp.estimate_floors(tall_shop, street_eave_min_m=22.3), 4)


class TierBAndHoldoutGuards(unittest.TestCase):
    def setUp(self):
        self.rows, self.seen = street(24)
        self.cp = self.rows[:4]
        self.multi = self.rows[4:]
        self.noe = [building(n, hood=hc.HELD_OUT) for n in range(1, 10)]
        self.census = {
            "release": "r1",
            "splits": {
                "clay_powell": {"buildings": self.cp},
                "multi_neighbourhood_sample": {"buildings": self.multi},
                "noe_holdout": {"buildings": self.noe},
            },
        }

    def test_read_observations_min_views_one_refuses_doubtful_and_enforces_exclude_split_and_holdout_hood(self):
        obs_rows = []
        for i, b in enumerate(self.multi[:4]):
            v_ok = view(f"{b['id']}-0-0", doubtful=(i == 0), bay="round", count=1, centres=[500], skin="brick")
            obs_rows.append(
                {
                    "id": b["id"],
                    "neighbourhood": b["neighbourhood"],
                    "fronts": [{"front": 0, "primary": True, "views": [v_ok], "fused": ho.fuse_observations([v_ok], b, min_views=2)}],
                }
            )
        payload = {"version": 1, "split": "multi_neighbourhood_sample", "release": "r1", "synthetic": False, "buildings": obs_rows}

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "obs.json"
            path.write_text(json.dumps(payload))

            # Default min_views=2 keeps all single-view fronts abstained.
            strict = hp.read_observations([path], self.census, min_views=2)
            self.assertTrue(all(f["status"] == "abstained" for f in strict.values()))

            # min_views=1 accepts the 3 clean single-view fronts and still rejects the doubtful one.
            tier_b = hp.read_observations([path], self.census, min_views=1)
            self.assertEqual(tier_b[self.multi[0]["id"]]["status"], "abstained")
            self.assertEqual(set(tier_b[self.multi[0]["id"]]["abstained"].values()), {"doubtful_pose"})
            for b in self.multi[1:4]:
                self.assertEqual(tier_b[b["id"]]["fields"]["bay"], "round")
                self.assertEqual(tier_b[b["id"]]["fields"]["skin"], "brick")

            # Excluding clay_powell refuses a clay_powell observations file.
            cp_path = Path(folder) / "cp.json"
            cp_path.write_text(json.dumps({**payload, "split": "clay_powell", "buildings": []}))
            with self.assertRaisesRegex(ValueError, "clay_powell"):
                hp.read_observations([cp_path], self.census, min_views=1, exclude_splits=("clay_powell",))

            # Holding out a custom neighbourhood refuses observations containing buildings in that neighbourhood.
            with self.assertRaisesRegex(ValueError, "Mission"):
                hp.read_observations([path], self.census, min_views=1, holdout_neighbourhoods=("Mission",))

    def test_fit_rule_predictor_and_pilot_refuse_excluded_splits_and_custom_holdout_neighbourhoods(self):
        # Fitting with exclude_splits=('clay_powell',) refuses any clay_powell observation.
        with self.assertRaisesRegex(ValueError, "noe_holdout"):
            hp.pilot(self.census, self.seen, exclude_splits=("clay_powell",))

        # Fitting cleanly on multi_neighbourhood_sample only excludes all clay_powell and noe_holdout keys.
        multi_obs = {b["id"]: self.seen[b["id"]] for b in self.multi}
        got = hp.pilot(self.census, multi_obs, exclude_splits=("clay_powell",))
        trained = set(got["model"]["trained_on"])
        self.assertEqual(len(trained), len(self.multi))
        self.assertFalse(trained & {b["id"] for b in self.cp})
        self.assertFalse(trained & {b["id"] for b in self.noe})

        # Custom holdout neighbourhood refuses buildings from that neighbourhood in fit_rule_predictor.
        sunset = building(500, hood="Sunset/Parkside")
        with self.assertRaisesRegex(ValueError, "Sunset/Parkside"):
            hp.fit_rule_predictor([sunset], {}, [self.noe[0]["id"]], holdout_neighbourhoods=("Sunset/Parkside",))

    def test_cli_supports_min_views_exclude_split_and_refuses_git_repo_output(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            man_path = root / "manifest.json"
            man_path.write_text(json.dumps(self.census))
            obs_rows = []
            for b in self.multi:
                v_ok = view(f"{b['id']}-0-0", bay="round", count=1, centres=[500])
                obs_rows.append(
                    {
                        "id": b["id"],
                        "neighbourhood": b["neighbourhood"],
                        "fronts": [{"front": 0, "primary": True, "views": [v_ok], "fused": ho.fuse_observations([v_ok], b, min_views=2)}],
                    }
                )
            obs_path = root / "obs.json"
            obs_path.write_text(json.dumps({"version": 1, "split": "multi_neighbourhood_sample", "release": "r1", "synthetic": False, "buildings": obs_rows}))
            out_path = root / "learned.json"

            argv = [
                "house_priors.py",
                "--manifest", str(man_path),
                "--observations", str(obs_path),
                "--min-views", "1",
                "--exclude-split", "clay_powell",
                "--out", str(out_path),
            ]
            with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(io.StringIO()):
                hp.main()

            written = json.loads(out_path.read_text())
            self.assertEqual(written["counts"]["learned"]["trained_on"], len(self.multi))
            self.assertFalse(set(written["model"]["trained_on"]) & {b["id"] for b in self.cp})

            with mock.patch.object(sys, "argv", [*argv[:-1], str(Path(__file__).parent / "leak.json")]):
                with self.assertRaisesRegex(SystemExit, "git repository"):
                    hp.main()

    def test_round4_fake_shop_guards(self):
        # 1. Apartments with resident-registered retail NAICS and zero street map pins must not get shops.
        apt_trade = building(801, hood="Western Addition", year_built=1964, use="apartments", units=39,
                             storeys_assessor=4, storeys_measured=4, eave_m=13.0, width_m=36.9,
                             registered_naics=["455000", "53110"], place_categories=[])
        self.assertNotEqual(hp.predict_prior(apt_trade)["rules"]["ground"], "shop")

        # Round 6K: flats with NAICS registration alone and zero street map pins also stay non-shop.
        flats_trade = building(802, hood="Mission", year_built=1925, use="flats", units=2,
                               storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=8.0,
                               registered_naics=["722511"], place_categories=[])
        self.assertNotEqual(hp.predict_prior(flats_trade)["rules"]["ground"], "shop")

        # 2. `shops` and `mixed` parcels with BOTH empty places and empty NAICS must not get shops.
        empty_shops = building(803, hood="Hayes Valley", year_built=1932, use="shops", units=4,
                               storeys_assessor=3, storeys_measured=3, eave_m=10.5, width_m=14.9,
                               registered_naics=[], place_categories=[])
        empty_mixed = building(804, hood="South of Market", year_built=1906, use="mixed", units=2,
                               storeys_assessor=2, storeys_measured=2, eave_m=7.5, width_m=11.0,
                               registered_naics=[], place_categories=[])
        self.assertNotEqual(hp.predict_prior(empty_shops)["rules"]["ground"], "shop")
        self.assertNotEqual(hp.predict_prior(empty_mixed)["rules"]["ground"], "shop")

        # Control: `shops`/`mixed` with registered NAICS (even without map pins) keeps its shopfront.
        corroborated_mixed = building(805, hood="Portola", year_built=1978, use="mixed", units=15,
                                      storeys_assessor=3, storeys_measured=3, eave_m=10.5, width_m=22.0,
                                      registered_naics=["531110"], place_categories=[])
        self.assertEqual(hp.predict_prior(corroborated_mixed)["rules"]["ground"], "shop")

        # 3. Single uncorroborated map pin on pure house/flats with empty NAICS (judgement call: bd671e96).
        drifted_empty = building(806, hood="Japantown", year_built=1971, use="house", units=1,
                                 storeys_assessor=1, storeys_measured=3, eave_m=8.4, width_m=31.7,
                                 registered_naics=[], place_categories=["restaurant"])
        self.assertNotEqual(hp.predict_prior(drifted_empty)["rules"]["ground"], "shop")

    def test_round4_to1906_cladding_and_learned_guard(self):
        # Mixed pre-1906 and cohort-guessed unknown-era flats default to stucco.
        mix_1906 = building(811, hood="Outer Richmond", year_built=1905, use="mixed", units=2,
                            storeys_assessor=2, storeys_measured=2, eave_m=7.2, width_m=8.8)
        unk_miss = building(812, hood="Mission", year_built=None, year_status="uncertain_1900", use="flats", units=2,
                            storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=7.8)
        self.assertEqual(hp.predict_prior(mix_1906)["rules"]["skin"], "stucco")
        self.assertEqual(hp.predict_prior(unk_miss)["rules"]["skin"], "stucco")

        # Known-era to-1906 house/flats/apartments keep clapboard.
        known_house = building(813, hood="Visitacion Valley", year_built=1904, use="house", units=1,
                               storeys_assessor=2, storeys_measured=2, eave_m=6.6, width_m=8.1)
        known_flats = building(814, hood="Nob Hill", year_built=1905, use="flats", units=3,
                               storeys_assessor=3, storeys_measured=3, eave_m=12.9, width_m=8.3)
        known_apt = building(815, hood="Inner Sunset", year_built=1904, use="apartments", units=8,
                             storeys_assessor=3, storeys_measured=3, eave_m=11.0, width_m=14.0)
        for b in (known_house, known_flats, known_apt):
            self.assertEqual(hp.predict_prior(b)["rules"]["skin"], "clapboard")

        # Noisy machine `skin` reads must NOT feed the learned table for `prior == "clapboard"` or outvote it.
        train = [building(820 + i, hood="Mission", year_built=1904, use="flats", units=2,
                          storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=8.0) for i in range(6)]
        obs = {b["id"]: {"fields": {"skin": "stucco", "roofEdge": "cornice"}, "abstained": {}, "status": "ok"} for b in train}
        model = hp.fit_rule_predictor(train, obs, [self.noe[0]["id"]])
        self.assertEqual(hp.predict_rules(model, known_flats)["rules"]["skin"], "clapboard")
        self.assertEqual(hp.predict_rules(model, known_flats)["source"]["skin"], "prior")

    def test_round4_corner_primary_front_choice_and_counterexamples(self):
        def with_fronts(b, lengths_turns):
            b = json.loads(json.dumps(b))
            b["corner"] = len(lengths_turns) >= 2
            b["fronts"] = [{"length_m": L, "turn": t, "normal": [1.0, 0.0]} for L, t in lengths_turns]
            return b

        # Narrow orthogonal house/flats corner (20.9 x 8.3 m) flips to front 1 and unlocks pre-1930 canted bays.
        narrow_flats = with_fronts(
            building(831, hood="Nob Hill", year_built=1905, use="flats", units=3,
                     storeys_assessor=3, storeys_measured=3, eave_m=12.9, width_m=20.9),
            [(20.9, 0), (8.3, 1)],
        )
        self.assertEqual(hp.primary_front_index(narrow_flats), 1)
        self.assertEqual(hp.features(narrow_flats)["width"], "narrow")
        self.assertEqual(hp.predict_prior(narrow_flats)["rules"]["bay"], "canted")

        # Counter-examples MUST NOT flip:
        # 1. Broadside house (27.5 x 10.8 m, like bfc26edd)
        broad_house = with_fronts(
            building(832, hood="McLaren Park", year_built=1965, use="house", units=1,
                     storeys_assessor=2, storeys_measured=2, eave_m=11.3, width_m=27.5),
            [(27.5, 0), (10.8, 1)],
        )
        # 2. Very narrow side flats (13.3 x 5.3 m, like c07a36de)
        tiny_side = with_fronts(
            building(833, hood="Visitacion Valley", year_built=1965, use="flats", units=4,
                     storeys_assessor=2, storeys_measured=2, eave_m=9.6, width_m=13.3),
            [(13.3, 0), (5.3, 1)],
        )
        # 3. Apartments & mixed corners (like bbdac6d9, be446691)
        apt_corner = with_fronts(
            building(834, hood="Outer Mission", year_built=1960, use="apartments", units=8,
                     storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=23.6),
            [(23.6, 0), (8.6, 1)],
        )
        mix_corner = with_fronts(
            building(835, hood="Nob Hill", year_built=1914, use="mixed", units=4,
                     storeys_assessor=3, storeys_measured=3, eave_m=10.0, width_m=23.0),
            [(23.0, 0), (6.2, 1)],
        )
        # 4. Three-street freestanding house (17.1 x 17.0 x 11.8 m, like bb5dc68f)
        three_st = with_fronts(
            building(836, hood="Presidio", year_built=1905, use="house", units=1,
                     storeys_assessor=2, storeys_measured=2, eave_m=9.5, width_m=17.1),
            [(17.1, 0), (17.0, 2), (11.8, 1)],
        )
        for counter in (broad_house, tiny_side, apt_corner, mix_corner, three_st):
            self.assertEqual(hp.primary_front_index(counter), 0, f"counter-example {counter['id']} must not flip")

        # Observations must follow physical wall index (`front == 1`) on flipped corners.
        census = {
            "version": 1,
            "release": "r1",
            "splits": {
                "clay_powell": {"buildings": [narrow_flats]},
                "multi_neighbourhood_sample": {"buildings": []},
                "noe_holdout": {"buildings": [self.noe[0]]},
            },
        }
        v0 = view(f"{narrow_flats['id']}-0-0", bay="none", count=0, centres=[])
        v1 = view(f"{narrow_flats['id']}-1-0", bay="canted", count=1, centres=[500])
        obs_payload = {
            "version": 1,
            "split": "clay_powell",
            "release": "r1",
            "synthetic": False,
            "buildings": [
                {
                    "id": narrow_flats["id"],
                    "neighbourhood": "Nob Hill",
                    "fronts": [
                        {"front": 0, "primary": True, "views": [v0], "fused": ho.fuse_observations([v0], narrow_flats, min_views=1)},
                        {"front": 1, "primary": False, "views": [v1], "fused": ho.fuse_observations([v1], narrow_flats, min_views=1)},
                    ],
                }
            ],
        }
        with tempfile.TemporaryDirectory() as folder:
            p = Path(folder) / "obs.json"
            p.write_text(json.dumps(obs_payload))
            got = hp.read_observations([p], census, min_views=1)
            self.assertEqual(got[narrow_flats["id"]]["fields"]["bay"], "canted")

    def test_round6c_guessed_shop_does_not_lower_census_storeys(self):
        # 1. Exact `b4f4fec0` geometry: 1963 4-unit residential flats, no assessor storeys, measured=3, eave=9.5 m,
        #    no street map pins, only NAICS `4445`. Registration alone neither invents a shop (6K) nor cuts 3 -> 2 (6C)!
        guessed_flat = building(
            840, year_built=1963, use="flats", units=4,
            storeys_assessor=None, storeys_measured=3, eave_m=9.5, site_relief_m=0.1,
            width_m=7.8, place_categories=[], registered_naics=["4445"],
        )
        self.assertEqual(hp.features(guessed_flat)["shopfront"], "none")
        self.assertEqual(hp.estimate_floors(guessed_flat), 3)

        # 2. Same guessed trade shop with hidden rear drop: must use 3.0 m residential ground height, not 3.8 m commercial!
        guessed_flat_drop = building(
            841, year_built=1963, use="flats", units=4,
            storeys_assessor=None, storeys_measured=4, eave_m=12.5, site_relief_m=3.2,
            width_m=7.8, place_categories=[], registered_naics=["4445"],
        )
        self.assertEqual(hp.estimate_floors(guessed_flat_drop, street_eave_min_m=9.0), 3)

        # 3. Positive controls: confirmed commercial shopfronts (`place` or corroborated `land_use`) keep the 2f shop cap.
        confirmed_place_shop = building(
            842, year_built=1950, use="shops", units=0,
            storeys_assessor=1, storeys_measured=3, eave_m=9.6, site_relief_m=4.5,
            width_m=12.0, place_categories=["salon"], registered_naics=["812112"],
        )
        self.assertEqual(hp.features(confirmed_place_shop)["shopfront"], "place")
        self.assertEqual(hp.estimate_floors(confirmed_place_shop), 2)

        confirmed_landuse_shop = building(
            843, year_built=1950, use="shops", units=0,
            storeys_assessor=None, storeys_measured=3, eave_m=8.5, site_relief_m=0.5,
            width_m=12.0, place_categories=[], registered_naics=["722511"],
        )
        self.assertEqual(hp.features(confirmed_landuse_shop)["shopfront"], "land_use")
        self.assertEqual(hp.estimate_floors(confirmed_landuse_shop), 2)

    def test_round6k_no_shopfront_from_naics_registration_alone_outside_shops_mixed(self):
        # Round 6K: 0/9 readable trade-only non-shops/mixed buildings show a street shopfront
        # (flats b4f4fec0, R4 apartments, industry/office/unknown). NAICS registration alone never invents a shop.
        for idx, (use, naics) in enumerate([
            ("flats", ["4445"]),
            ("flats", ["531110", "722513"]),
            ("industry", ["202253", "44"]),
            ("office", ["449110"]),
            ("unknown", ["722515"]),
            ("apartments", ["722511"]),
            ("house", ["4445"]),
        ]):
            b = building(
                850 + idx, year_built=1961, use=use, units=4 if use == "flats" else 1,
                storeys_assessor=2, storeys_measured=2, eave_m=7.5, width_m=8.0,
                place_categories=[], registered_naics=naics,
            )
            f = hp.features(b)
            self.assertEqual(f["shopfront"], "none", f"trade-only {use} ({naics}) must not invent shopfront (got {f['shopfront']})")
            self.assertFalse(hp._has_shopfront_ground(f), f"trade-only {use} must not force shop ground")

        # Positive control: commercial `shops` and `mixed` corroborated by NAICS keep `shopfront == "land_use"`.
        for idx, use in enumerate(("shops", "mixed")):
            b = building(
                860 + idx, year_built=1935, use=use, units=6,
                storeys_assessor=2, storeys_measured=2, eave_m=7.5, width_m=14.0,
                place_categories=[], registered_naics=["722511"],
            )
            f = hp.features(b)
            self.assertEqual(f["shopfront"], "land_use", f"{use} corroborated by NAICS must keep shopfront='land_use'")
            self.assertTrue(hp._has_shopfront_ground(f))


if __name__ == "__main__":
    unittest.main()
