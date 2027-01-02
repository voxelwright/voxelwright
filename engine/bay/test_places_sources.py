"""Unit tests for open-data storefront classification, facade snapping and plaza extraction (#93)."""

import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import places_sources as ps


class PlacesSourcesTests(unittest.TestCase):
    def test_classify_overture_keeps_neighborhood_storefronts(self):
        self.assertEqual(ps.classify_overture("pizza_restaurant", ["eat_and_drink"], "restaurant", "Haystack Pizza"), "pizza")
        self.assertEqual(ps.classify_overture("burger_restaurant", ["eat_and_drink"], "restaurant", "Hi-Way Burger"), "burger")
        self.assertEqual(ps.classify_overture("ice_cream_shop", ["eat_and_drink"], "dessert", "Banán"), "ice_cream")
        self.assertEqual(ps.classify_overture("coffee_shop", ["eat_and_drink"], "cafe", "Martha & Bros"), "coffee")
        self.assertEqual(ps.classify_overture("book_store", ["shopping"], "retail", "Noe Valley Books"), "books")
        self.assertEqual(ps.classify_overture("florist", ["shopping"], "retail", "French Tulip"), "florist")
        self.assertEqual(ps.classify_overture("supermarket", ["shopping"], "grocery", "Whole Foods Market"), "supermarket")

    def test_classify_overture_keeps_urgent_care_clinics(self):
        self.assertEqual(
            ps.classify_overture(
                "urgent_care_clinic",
                ["health_care", "emergency_or_urgent_care_facility", "urgent_care_clinic"],
                "urgent_care_clinic",
                "Carbon Health Urgent Care San Francisco - Castro",
            ),
            "urgent_care",
        )
        self.assertEqual(
            ps.classify_overture(
                "outpatient_care_facility",
                ["health_care", "outpatient_care_facility"],
                "outpatient_care_facility",
                "Dignity Health GoHealth Urgent Care",
            ),
            "urgent_care",
        )
        self.assertEqual(
            ps.classify_overture(
                "walk_in_clinic",
                ["health_care", "emergency_or_urgent_care_facility", "walk_in_clinic"],
                "walk_in_clinic",
                "Sutter Walk-in Care - San Francisco",
            ),
            "urgent_care",
        )
        self.assertEqual(
            ps.classify_overture("health_care", ["health_care"], "health_care", "Golden Gate Urgent Care"),
            "urgent_care",
        )

    def test_classify_overture_filters_offices_and_non_urgent_clinics(self):
        self.assertIsNone(ps.classify_overture("dental_clinic", ["health_care"], "dental_clinic", "Dr. Smith DDS"))
        self.assertIsNone(ps.classify_overture("internal_medicine", ["health_care", "outpatient_care_facility"], "specialized_health_care", "Chelsea Joy Thomsen, Md | Carbon Health"))
        self.assertIsNone(ps.classify_overture("emergency_or_urgent_care_facility", ["health_care", "emergency_or_urgent_care_facility"], "emergency_or_urgent_care_facility", "Dr. Ritik S. Chandra, Md"))
        self.assertIsNone(ps.classify_overture("ambulance_or_ems_service", ["health_care", "emergency_or_urgent_care_facility"], "emergency_or_urgent_care_facility", "American Medical Response"))
        self.assertIsNone(ps.classify_overture("walk_in_clinic", ["health_care", "emergency_or_urgent_care_facility"], "walk_in_clinic", "Pacific Laparoscopy"))
        self.assertIsNone(ps.classify_overture("tax_law", ["services_and_business", "legal_service"], "attorney_or_law_firm", "Urgent Tax Help"))
        self.assertIsNone(ps.classify_overture("real_estate_agent", ["services_and_business"], "real_estate_service", "Vivre Real Estate"))
        self.assertIsNone(ps.classify_overture("food_delivery_service", ["lifestyle_services"], "food_service", "Ghost Delivery"))
        self.assertIsNone(ps.classify_overture("lawyer", ["professional_services"], "legal", "Acme Law"))

    def test_classify_osm_urgent_care_clinics(self):
        self.assertEqual(
            ps.classify_osm({"name": "Carbon Health", "brand": "Carbon Health", "amenity": "clinic", "healthcare": "clinic"}),
            "urgent_care",
        )
        self.assertEqual(
            ps.classify_osm({"name": "GoHealth Urgent Care", "amenity": "clinic", "healthcare:speciality": "urgent"}),
            "urgent_care",
        )
        self.assertEqual(
            ps.classify_osm({"name": "Mission Walk-In Clinic", "healthcare": "urgent_care"}),
            "urgent_care",
        )
        # Disused or non-urgent specialty clinics must remain excluded
        self.assertIsNone(ps.classify_osm({"name": "GoHealth Urgent Care", "amenity": "disused:clinic", "healthcare": "clinic"}))
        self.assertIsNone(ps.classify_osm({"name": "DaVita Dialysis", "amenity": "clinic", "healthcare": "dialysis"}))
        self.assertIsNone(ps.classify_osm({"name": "Spring Fertility", "amenity": "clinic", "healthcare": "clinic"}))

    def test_classify_overture_filters_transit_stops_and_substring_traps(self):
        # Transit stops previously matched "pub" inside "public_transportation" -> emitted as "bar" storefronts (#3236)
        self.assertIsNone(ps.classify_overture("public_transportation", ["travel", "public_transportation"], "public_transportation", "MUNI Bus Stop - Castro & 24th"))
        self.assertIsNone(ps.classify_overture("bus_station", ["travel", "public_transport"], "bus_station", "MUNI Bus Stop - 33rd & Geary"))
        self.assertIsNone(ps.classify_overture("light_rail_station", ["travel", "public_transportation"], "light_rail_station", "MUNI Metro Stop - 9th & Irving"))
        self.assertIsNone(ps.classify_overture("subway_station", ["travel", "transit_station"], "subway_station", "Chinatown-Rose Pak MUNI Metro Station"))
        self.assertIsNone(ps.classify_overture("train_station", ["travel", "public_transport"], "train_station", "24th St Mission BART Station"))
        self.assertIsNone(ps.classify_overture("transit_station", ["travel"], "transit_station", "Salesforce Transit Center"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "SF MUNI - 44 O'Shaughnessy"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "MUNI stop - Arguello & Geary - 33 OUTBOUND"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "MUNI Bus Stop - Market & 3rd"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "Church and Market Transit Stop"))
        self.assertIsNone(ps.classify_overture("public_transportation", ["public_service"], "government", "San Francisco Municipal Transportation Agency"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "Bauer's Intelligent Transportation"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "Mv Transportation"))
        self.assertIsNone(ps.classify_overture("bar", ["eat_and_drink"], "bar", "GOGO Charters San Francisco"))
        # Other bare-substring traps: "pub" in public_relations/publishing, "bar" in barber/barbecue/bart, "spa" in coworking_space
        self.assertIsNone(ps.classify_overture("public_relations", ["services_and_business"], "public_relations", "Rivera Public Relations"))
        self.assertIsNone(ps.classify_overture("publisher", ["services_and_business", "publishing"], "publisher", "No Starch Press"))
        self.assertIsNone(ps.classify_overture("coworking_space", ["services_and_business"], "coworking_space", "Acme Workspace"))
        self.assertIsNone(ps.classify_overture("blood_bank", ["health_care"], "blood_bank", "Bay Area Blood Bank"))
        # Wholesalers must remain excluded, while valid plural/specific categories and compound shop names survive
        self.assertIsNone(ps.classify_overture("seafood_wholesaler", ["wholesale"], "seafood_wholesaler", "Bay Seafood Supply"))
        self.assertIsNone(ps.classify_overture("produce_wholesaler", ["business"], "produce_wholesaler", "Valley Produce Wholesale"))
        self.assertIsNone(ps.classify_overture("industrial_facility", ["business"], "industrial", "Concrete Plant"))
        self.assertIsNone(ps.classify_overture("contractor", ["services_and_business"], "contractor", "Plant Construction Co"))
        self.assertEqual(ps.classify_overture("specialty_foods", ["shopping"], "specialty_foods", "Rainbow Specialty Foods"), "grocery")
        self.assertEqual(ps.classify_overture("gymnastics_center", ["active_life"], "gymnastics_center", "SF Gymnastics"), "fitness")
        self.assertEqual(ps.classify_overture("cabaret", ["arts_and_entertainment"], "cabaret", "Oasis Cabaret"), "bar")
        self.assertEqual(ps.classify_overture("eat_and_drink", [], "", "Smashburger"), "burger")
        self.assertEqual(ps.classify_overture("retail", [], "", "The Booksmith"), "books")
        self.assertEqual(ps.classify_overture("eat_and_drink", [], "", "Pizzalicious"), "pizza")
        self.assertEqual(ps.classify_overture("retail", ["shopping"], "retail", "The Plant Lady SF"), "florist")
        self.assertEqual(ps.classify_overture("nursery_and_gardening_store", ["shopping"], "nursery_and_gardening_store", "Flowercraft"), "florist")
        self.assertEqual(ps.classify_overture("retail", ["shopping"], "retail", "Pinelli's Flowerland"), "florist")
        self.assertEqual(ps.classify_overture("barber_shop", ["beauty_and_spa"], "barber", "People's Barber and Shop"), "salon")
        self.assertEqual(ps.classify_overture("barber", ["beauty_and_spa"], "barber", "The Bus Stop Barbershop"), "salon")
        self.assertEqual(ps.classify_overture("barbecue_restaurant", ["eat_and_drink"], "barbecue", "Memphis Minnie's BBQ"), "restaurant")
        self.assertGreaterEqual(ps.CACHE_VERSION, 3)
        # Real bars, pubs, spas, and transit-named shops must remain classified cleanly
        self.assertEqual(ps.classify_overture("pub", ["eat_and_drink"], "bar", "The Irish Bank"), "bar")
        self.assertEqual(ps.classify_overture("gastropub", ["eat_and_drink"], "bar", "Magnolia Brewpub"), "bar")
        self.assertEqual(ps.classify_overture("bar", ["eat_and_drink"], "bar", "The Peaks"), "bar")
        self.assertEqual(ps.classify_overture("bar", ["eat_and_drink"], "bar", "Bus Stop"), "bar")
        self.assertEqual(ps.classify_overture("bar", ["eat_and_drink"], "bar", "Woods Polk Station"), "bar")
        self.assertEqual(ps.classify_overture("day_spa", ["beauty_and_spa"], "spa", "Kabuki Springs & Spa"), "salon")
        self.assertEqual(ps.classify_overture("grocery_store", ["shopping"], "grocery", "Gus's Community Market"), "grocery")
        self.assertEqual(ps.classify_overture("chinese_restaurant", ["eat_and_drink"], "restaurant", "Wok Station"), "restaurant")
        self.assertEqual(ps.classify_overture("cafe", ["eat_and_drink"], "cafe", "SFSU Station Cafe"), "coffee")
        self.assertEqual(ps.classify_overture("pizza_restaurant", ["eat_and_drink"], "pizza", "Bus Stop Pizza"), "pizza")

    def test_classify_osm_filters_transit_stops(self):
        self.assertIsNone(ps.classify_osm({"name": "MUNI Bus Stop - Castro & 24th", "highway": "bus_stop", "public_transport": "platform"}))
        self.assertIsNone(ps.classify_osm({"name": "MUNI Bus Stop - Market & 3rd", "public_transport": "stop_position"}))
        self.assertIsNone(ps.classify_osm({"name": "MUNI Metro Stop - 9th & Irving", "railway": "tram_stop"}))
        self.assertIsNone(ps.classify_osm({"name": "Bus Stop Books Transit", "highway": "bus_stop"}))
        self.assertIsNone(ps.classify_osm({"name": "SF MUNI - 44 O'Shaughnessy", "amenity": "bar"}))
        self.assertEqual(ps.classify_osm({"name": "Bus Stop Pizza", "amenity": "restaurant", "cuisine": "pizza"}), "pizza")
        self.assertEqual(ps.classify_osm({"name": "Wok Station", "amenity": "restaurant"}), "restaurant")
        self.assertEqual(ps.classify_osm({"name": "The Peaks", "amenity": "bar"}), "bar")

    def test_snap_poi_to_street_facing_facade(self):
        # 20 m x 10 m building from x=0..20, z=10..20; street runs east-west at z=0
        ring = [(0.0, 10.0), (20.0, 10.0), (20.0, 20.0), (0.0, 20.0)]
        bldgs = [{"ring": ring, "bbox": (0.0, 10.0, 20.0, 20.0), "cx": 10.0, "cz": 15.0, "r": 10.0, "h": 9.5}]
        bldg_grid = {(0, 0): [0]}
        roads = [(-10.0, 0.0, 30.0, 0.0, "24th Street", 2)]
        road_grid = {(0, 0): [0], (-1, 0): [0]}
        snap = ps.snap_poi_to_facade(10.0, 14.0, bldgs, bldg_grid, roads, road_grid, 50.0)
        self.assertIsNotNone(snap)
        # Must snap to the north wall (z=10) facing the street at z=0 with normal (0, -1)!
        self.assertAlmostEqual(snap["z"], 10.0, places=1)
        self.assertAlmostEqual(snap["nx"], 0.0, places=2)
        self.assertAlmostEqual(snap["nz"], -1.0, places=2)
        self.assertGreater(snap["sw"], 3.0)
        self.assertEqual(snap["st"], "24th Street")

    def test_fuse_storefronts_deduplicates_osm_and_overture(self):
        ring = [(0.0, 10.0), (20.0, 10.0), (20.0, 20.0), (0.0, 20.0)]
        bldgs = [{"ring": ring, "bbox": (0.0, 10.0, 20.0, 20.0), "cx": 10.0, "cz": 15.0, "r": 10.0, "h": 9.0}]
        bldg_grid = {(0, 0): [0]}
        roads = [(-10.0, 0.0, 30.0, 0.0, "24th Street", 2)]
        road_grid = {(0, 0): [0], (-1, 0): [0]}
        lon1, lat1 = ps.FROM_UTM.transform(500_005.0, 4_249_986.0)
        lon2, lat2 = ps.FROM_UTM.transform(500_014.0, 4_249_986.0)
        osm_pois = [{"type": "node", "lon": lon1, "lat": lat1, "tags": {"name": "Haystack Pizza", "amenity": "restaurant", "cuisine": "pizza", "outdoor_seating": "yes"}}]
        overture = [
            {"src": "ov", "name": "Haystack Pizza", "brand": "", "cat": "pizza", "conf": 0.9, "addr": "3881 24th St", "lon": lon1, "lat": lat1},
            {"src": "ov", "name": "Hi-Way Burger", "brand": "", "cat": "burger", "conf": 0.92, "addr": "3853 24th St", "lon": lon2, "lat": lat2},
        ]
        kept = ps.fuse_storefronts(overture, osm_pois, bldgs, bldg_grid, roads, road_grid, 50.0)
        names = [k["n"] for k in kept]
        self.assertEqual(names.count("Haystack Pizza"), 1)
        self.assertIn("Hi-Way Burger", names)
        haystack = next(k for k in kept if k["n"] == "Haystack Pizza")
        self.assertEqual(haystack.get("out"), 1)

    def test_fuse_storefronts_deduplicates_colocated_urgent_care_rebrands(self):
        ring = [(0.0, 10.0), (24.0, 10.0), (24.0, 20.0), (0.0, 20.0)]
        bldgs = [{"ring": ring, "bbox": (0.0, 10.0, 24.0, 20.0), "cx": 12.0, "cz": 15.0, "r": 12.0, "h": 12.0}]
        bldg_grid = {(0, 0): [0]}
        roads = [(-10.0, 0.0, 34.0, 0.0, "Market Street", 4)]
        road_grid = {(0, 0): [0], (-1, 0): [0]}
        lon1, lat1 = ps.FROM_UTM.transform(500_010.0, 4_249_986.0)
        lon2, lat2 = ps.FROM_UTM.transform(500_016.0, 4_249_986.0)
        osm_pois = [
            {"type": "node", "lon": lon1, "lat": lat1, "tags": {"name": "Carbon Health", "brand": "Carbon Health", "amenity": "clinic", "healthcare": "clinic", "addr:housenumber": "1998", "addr:street": "Market Street"}}
        ]
        overture = [
            {"src": "ov", "name": "Carbon Health Urgent Care San Francisco - Castro", "brand": "", "cat": "urgent_care", "conf": 0.99, "addr": "1998 Market St", "lon": lon2, "lat": lat2},
            {"src": "ov", "name": "Dignity Health-GoHealth Urgent Care", "brand": "Dignity Health", "cat": "urgent_care", "conf": 0.95, "addr": "1998 Market St", "lon": lon2, "lat": lat2},
        ]
        kept = ps.fuse_storefronts(overture, osm_pois, bldgs, bldg_grid, roads, road_grid, 50.0)
        clinics = [k for k in kept if k["c"] == "urgent_care"]
        self.assertEqual(len(clinics), 1)
        self.assertEqual(clinics[0]["n"], "Carbon Health")

    def test_snap_poi_prefers_addressed_bay_window_corner_facade(self):
        # Corner building with bay-window segments (< 2.4 m each) along 24th Street (north wall, z~10)
        # and a long smooth side wall (> 10 m) along Sanchez Street (east wall, x~10), matching 3901-3903 24th St (#3231).
        ring = [
            (1.0, 10.6), (1.7, 9.8), (3.7, 9.7), (4.5, 10.4),
            (6.2, 10.2), (6.8, 9.3), (8.7, 9.3), (9.9, 10.5),
            (10.2, 24.0), (1.0, 24.0),
        ]
        if ps.poly_signed_area(ring) < 0:
            ring.reverse()
        bldgs = [{"ring": ring, "bbox": (1.0, 9.3, 10.2, 24.0), "cx": 5.6, "cz": 16.6, "r": 7.5, "h": 9.7}]
        bldg_grid = {(0, 0): [0]}
        roads = [
            (-10.0, 1.0, 30.0, 1.0, "24th Street", 2),
            (20.0, -10.0, 20.0, 40.0, "Sanchez Street", 2),
        ]
        road_grid = {(0, 0): [0, 1], (-1, 0): [0], (0, -1): [1]}
        # Exercise the end-to-end fuse_storefronts path (same signature on main: fails behaviorally on main by snapping to Sanchez St).
        lon, lat = ps.FROM_UTM.transform(500_005.0, 4_249_988.5)
        overture = [{"src": "ov", "name": "Trad Bone Broth", "brand": "", "cat": "grocery", "conf": 0.95, "addr": "3903 24th Street", "lon": lon, "lat": lat}]
        kept = ps.fuse_storefronts(overture, [], bldgs, bldg_grid, roads, road_grid, 50.0)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["st"], "24th Street")
        self.assertLess(kept[0]["nz"], -0.9)
        self.assertGreaterEqual(kept[0]["w"], 2.4)

    def test_snap_poi_prefers_addressed_street_over_longer_cross_street(self):
        # Rectangular corner building (8 m on Judah St, 24 m on 46th Ave) where 46th Ave is closer/longer.
        ring = [(0.0, 10.0), (8.0, 10.0), (8.0, 34.0), (0.0, 34.0)]
        if ps.poly_signed_area(ring) < 0:
            ring.reverse()
        bldgs = [{"ring": ring, "bbox": (0.0, 10.0, 8.0, 34.0), "cx": 4.0, "cz": 22.0, "r": 12.0, "h": 9.0}]
        bldg_grid = {(0, 0): [0]}
        roads = [
            (-10.0, 0.0, 30.0, 0.0, "Judah Street", 2),
            (16.0, -10.0, 16.0, 50.0, "46th Avenue", 2),
        ]
        road_grid = {(0, 0): [0, 1], (-1, 0): [0], (0, -1): [1]}
        lon, lat = ps.FROM_UTM.transform(500_006.5, 4_249_987.0)
        overture = [{"src": "ov", "name": "Outer Corner Market", "brand": "", "cat": "grocery", "conf": 0.92, "addr": "4099 Judah Street", "lon": lon, "lat": lat}]
        kept = ps.fuse_storefronts(overture, [], bldgs, bldg_grid, roads, road_grid, 50.0)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["st"], "Judah Street")
        self.assertLess(kept[0]["nz"], -0.9)


if __name__ == "__main__":
    unittest.main()
