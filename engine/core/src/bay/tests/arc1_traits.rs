//! Automated tests for WS4 Slice 1 (#2580): `ARC1` binary trailer loading, `BAYC` v3
//! serialization, and decoupled 6-axis compositional facade generation.

use super::*;
use crate::fittings::{self, FITTING_STRIDE, POS_SCALE, Sort};
use crate::houses::record::{self, HOUSE_BYTES};
use crate::place_rules::{
    BayForm, BuildingTrait, GroundStyle, PlaceRules, RoofEdge, WindowStyle, encode_arc1,
    trait_sockets,
};

struct RawBuildingSpec {
    bx0: i32,
    bx1: i32,
    bz0: i32,
    bz1: i32,
    eave: i32,
    wall: Kind,
    trim: Kind,
    home: bool,
    ground_floor: u32,
    storey: u32,
    module: u32,
    seed: u32,
    /// Per-edge `[flags | detail << 24]` for `[north, east, south, west]`.
    edge_looks: [i32; 4],
}

/// Builds a synthetic single-building `BAY1` pack with customisable ground slope function `ground_fn(x, z)`.
fn make_bay1_pack(spec: &RawBuildingSpec, ground_fn: impl Fn(i32, i32) -> i16) -> Vec<u8> {
    let gstep = 10i32;
    let gw = 65i32;
    let gx0 = 0i32;
    let gz0 = 0i32;
    let tstep = 5i32;
    let tw = 128i32;
    let tx0 = 0i32;
    let tz0 = 0i32;

    let mut ground = vec![100i16; (gw * gw) as usize];
    let mut min_base = i32::MAX;
    for j in 0..gw {
        for i in 0..gw {
            let x = gx0 + i * gstep;
            let z = gz0 + j * gstep;
            let g = ground_fn(x, z);
            ground[(j * gw + i) as usize] = g;
            if x >= spec.bx0 && x <= spec.bx1 && z >= spec.bz0 && z <= spec.bz1 {
                min_base = min_base.min(i32::from(g));
            }
        }
    }
    if min_base == i32::MAX {
        min_base = i32::from(ground_fn(spec.bx0, spec.bz0));
    }

    let mut top = vec![NONE; (tw * tw) as usize];
    let mut class = vec![PAVEMENT; (tw * tw) as usize];
    let tint = vec![7u8; (tw * tw) as usize];
    for j in 0..tw {
        for i in 0..tw {
            let x = tx0 + i * tstep + tstep / 2;
            let z = tz0 + j * tstep + tstep / 2;
            let k = (j * tw + i) as usize;
            if x >= spec.bx0 && x <= spec.bx1 && z >= spec.bz0 && z <= spec.bz1 {
                top[k] = spec.eave as i16;
                class[k] = BUILT | PAVEMENT;
            } else if z < spec.bz0 - 16 {
                class[k] = ROAD;
            }
        }
    }

    let eave_bits = ((spec.eave & 0xffff) << 8) | 128;
    let verts: [[i32; 3]; 4] = [
        [spec.bx0, spec.bz0, (spec.edge_looks[0] & !0xff_ff80) | eave_bits],
        [spec.bx1, spec.bz0, (spec.edge_looks[1] & !0xff_ff80) | eave_bits],
        [spec.bx1, spec.bz1, (spec.edge_looks[2] & !0xff_ff80) | eave_bits],
        [spec.bx0, spec.bz1, ((spec.edge_looks[3] & !0xff_ff80) | eave_bits) | 4],
    ];
    let trim_word = spec.trim as u32;
    let style_word = (spec.storey & 0xff)
        | ((spec.module & 0xff) << 8)
        | (u32::from(spec.home) << 16)
        | ((spec.ground_floor & 7) << 20)
        | ((spec.seed & 0xff) << 24);
    let bldg_row: [i32; 6] = [
        0,
        4,
        spec.wall as i32,
        trim_word as i32,
        style_word as i32,
        min_base,
    ];

    let head: [i32; 16] = [
        MAGIC_BAY1 as i32, 0, 0, 0,
        gstep, gw, gx0, gz0,
        tstep, tw, tx0, tz0,
        1, 4, 0, 0,
    ];
    let mut raw = Vec::new();
    for w in head { raw.extend_from_slice(&w.to_le_bytes()); }
    for g in ground { raw.extend_from_slice(&g.to_le_bytes()); }
    for t in top { raw.extend_from_slice(&t.to_le_bytes()); }
    raw.extend_from_slice(&class);
    raw.extend_from_slice(&tint);
    for w in bldg_row { raw.extend_from_slice(&w.to_le_bytes()); }
    for v in verts { for w in v { raw.extend_from_slice(&w.to_le_bytes()); } }
    raw
}

fn install_rules_and_pack(rules_bytes: &[u8], raw_bay1: &[u8], cooked: bool) {
    reset();
    fittings::clear();
    fittings::set_drawn(false);
    roofs(false);
    STATE.with(|s| state_with_mut(&s.room, |r| *r = rules_bytes.to_vec()));
    assert!(load_rules() >= 0, "rules pack must load cleanly");

    STATE.with(|s| state_with_mut(&s.room, |r| *r = raw_bay1.to_vec()));
    if cooked {
        assert!(cook(true) > 0, "BAY1 must cook to BAYC v3");
        let bayc = STATE.with(|s| s.cooked.borrow().clone());
        STATE.with(|s| state_with_mut(&s.room, |r| *r = bayc));
    }
    assert_eq!(load(), 1, "pack must load");
}

fn street_faces_near(x: i32, z: i32) -> Vec<street_faces::StreetFace> {
    let ptr = street_faces::bay_street_faces_local(x, z);
    // SAFETY: copy out immediately before any further face query.
    unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec()
}

/// Queries told fittings in `[x..x+size, z..z+size]` returning `(id, sort, x32, y32, z32)`.
fn fittings_in_box(x: i32, z: i32, size: i32) -> Vec<(i32, Option<Sort>, i32, i32, i32)> {
    let n = fittings::tell(x, z, size);
    if n == 0 {
        return Vec::new();
    }
    // SAFETY: `fittings::told()` points to `n * FITTING_STRIDE` valid `i32` words from the immediately preceding `tell`.
    let words = unsafe { std::slice::from_raw_parts(fittings::told(), n * FITTING_STRIDE) };
    words
        .as_chunks::<FITTING_STRIDE>()
        .0
        .iter()
        .map(|w| (w[0], Sort::from_u8((w[1] & 0xff) as u8), w[2], w[3], w[4]))
        .collect()
}

fn test_building(traits: BuildingTraits) -> Building {
    Building {
        first: 0,
        count: 4,
        wall: kind(PLASTER, colour(3, 2)),
        trim: kind(PLASTER, WHITE),
        glass: None,
        storey: 32,
        module: 34,
        home: true,
        special: 0,
        ground_floor: 0,
        seed: 17,
        base: 100,
        has_surveyed_bays: false,
        guessed_wall: false,
        eave_med: 260,
        low: [200, 200],
        high: [360, 300],
       
        traits,
    }
}

fn test_probe(long: f32, along: f32, far: f32, looks: i32) -> Probe {
    Probe {
        shop: None,
        escape_min: i32::MAX,
        house: Default::default(),
        inside: true,
        far,
        along,
        round: along,
        long,
        looks,
        side: 0,
        on: [200.0 + along, 200.0],
    }
}

/// Builds a valid 1-house `HSE1` binary section matching `houses::record::decode_prefix`.
fn sample_hse1_bytes() -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + HOUSE_BYTES);
    out.extend_from_slice(b"HSE1");
    out.extend_from_slice(&1u32.to_le_bytes());
    let mut rec = [0u8; HOUSE_BYTES];
    let key = record::key([1000, 2000], [1180, 2210]);
    rec[0..8].copy_from_slice(&key.to_le_bytes());
    rec[8..12].copy_from_slice(&10_000i32.to_le_bytes()); // corner x (cm)
    rec[12..16].copy_from_slice(&20_000i32.to_le_bytes()); // corner z (cm)
    rec[16..20].copy_from_slice(&0i32.to_le_bytes()); // turn
    rec[20..24].copy_from_slice(&100i32.to_le_bytes()); // foot (cells)
    rec[24..26].copy_from_slice(&1800u16.to_le_bytes()); // width (cm) -> 720 quarter-cells
    rec[26..28].copy_from_slice(&2100u16.to_le_bytes()); // depth (cm) -> 840 quarter-cells
    rec[28] = 0; // style (Edwardian)
    rec[29] = 3; // floors
    rec[30] = 0b11; // streets (front + left)
    rec[31] = 0; // trade (grocery)
    rec[32] = 255; // scheme
    rec[36..40].copy_from_slice(&1909u32.to_le_bytes()); // seed
    out.extend_from_slice(&rec);
    out
}

#[test]
fn measured_gable_rejects_an_incompatible_plan_before_replacing_the_live_house() {
    use crate::houses::{HouseStyle, HouseTrade, RoofExtra, Site};
    use crate::landmarks::{HOUSES, house_lot};

    reset();
    let mut house = Site::level([0, 0], 0, 0);
    house.style = HouseStyle::ModernFlat.as_u8();
    house.trade = HouseTrade::Garages.as_u8();
    house.floors = 1;
    house.streets = 1;
    house.width = 344;
    house.depth = 700;
    house.eave_2dm = 31;
    house.detail_flags = 37;
    house.extras.roof_extra = RoofExtra::GablePeak as u8;
    house.extras.gable_rise_dm = 18;
    let install = |sites: &[Site]| {
        let mut rules = PlaceRules::default().encode_wrl1();
        rules.extend(record::encode(sites));
        rules.extend(record::encode_extras(&sites.iter().map(|s| s.extras).collect::<Vec<_>>()));
        STATE.with(|s| *s.room.borrow_mut() = rules);
        load_rules()
    };
    assert_eq!(install(&[house.clone()]), 0);
    for change in [
        |s: &mut Site| s.style = HouseStyle::VictorianFlat.as_u8(),
        |s: &mut Site| s.trade = HouseTrade::Grocery.as_u8(),
        |s: &mut Site| s.streets = 3,
        |s: &mut Site| s.floors = 2,
        |s: &mut Site| s.eave_2dm = 0,
        |s: &mut Site| s.eave_2dm = 18,
        |s: &mut Site| s.eave_2dm = 90,
        |s: &mut Site| s.extras.wing_seams = 2,
        |s: &mut Site| s.extras.ornament = record::ORN_SECONDARY_WING,
        |s: &mut Site| s.detail_flags = 2,
    ] {
        let mut invalid = house.clone();
        invalid.width = 370;
        change(&mut invalid);
        assert_eq!(install(&[invalid]), -1);
        assert_eq!(house_lot(HOUSES), Some([86.0, 175.0]));
    }
    assert_eq!(install(&[house.clone(), house]), -1, "split property");
    assert!(house_lot(HOUSES + 1).is_none());
    reset();
}

#[test]
fn shallow_side_garage_wing_loads_with_its_sibling() {
    use crate::houses::{HouseExtras, HouseStyle, SideGround, Site};
    use crate::landmarks::{HOUSES, house_lot};

    reset();
    let main = Site::level([0, 0], 0, 0);
    let mut wing = Site::level([0, 2100], 0, 0);
    wing.style = HouseStyle::StuccoApartment.as_u8();
    wing.depth = 160; // Minimum valid depth, 4 m.
    let garage = HouseExtras { side_ground: SideGround::Garages as u8, ..HouseExtras::DEFAULT };
    let mut rules = PlaceRules::default().encode_wrl1();
    rules.extend(record::encode(&[main, wing]));
    rules.extend(record::encode_extras(&[HouseExtras::DEFAULT, garage]));
    STATE.with(|s| *s.room.borrow_mut() = rules);
    assert_eq!(load_rules(), 0);
    assert_eq!(house_lot(HOUSES), Some([180.0, 210.0]));
    assert_eq!(house_lot(HOUSES + 1), Some([180.0, 40.0]));
    reset();
}

#[test]
fn load_rules_parses_wrl1_hse1_arc1_trailers_in_any_order_and_rejects_corrupt() {
    reset();
    let wrl1 = PlaceRules::default().encode_wrl1();
    let trait_a = BuildingTrait {
        key: record::key([200, 200], [360, 300]),
        wall: kind(BRICK, colour(1, 7)),
        trim: kind(PLASTER, colour(3, 1)),
        floors: 3,
        bay_form_count: (BayForm::Recessed as u8) | (4 << 4),
        ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Parapet as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::FIRE_ESCAPE,
        base_kind: kind(PLASTER, colour(2, 9)),
        win_flags: WindowStyle::Sash as u16,
    };
    let arc1 = encode_arc1(&[trait_a]);
    let hse1 = sample_hse1_bytes();

    // 1. WRL1 alone remains backward-compatible with empty building_traits.
    STATE.with(|s| state_with_mut(&s.room, |r| *r = wrl1.clone()));
    assert_eq!(load_rules(), 0);
    assert!(STATE.with(|s| s.rules.borrow().building_traits.is_empty()));

    // 2. WRL1 + ARC1.
    let mut wrl_arc = wrl1.clone();
    wrl_arc.extend_from_slice(&arc1);
    STATE.with(|s| state_with_mut(&s.room, |r| *r = wrl_arc));
    assert_eq!(load_rules(), 0);
    assert_eq!(STATE.with(|s| s.rules.borrow().building_traits.clone()), vec![trait_a]);

    // 3. WRL1 + HSE1 + ARC1 and WRL1 + ARC1 + HSE1 (order-independent!).
    for order in [(&hse1, &arc1), (&arc1, &hse1)] {
        let mut combined = wrl1.clone();
        combined.extend_from_slice(order.0);
        combined.extend_from_slice(order.1);
        STATE.with(|s| state_with_mut(&s.room, |r| *r = combined));
        assert_eq!(load_rules(), 0, "order-independent trailer loop must accept both HSE1/ARC1 orders");
        assert_eq!(STATE.with(|s| s.rules.borrow().building_traits.clone()), vec![trait_a]);
    }

    // 4. Reject duplicate ARC1, duplicate HSE1, unknown trailing magic, and truncated ARC1.
    let mut dup_arc = wrl1.clone();
    dup_arc.extend_from_slice(&arc1);
    dup_arc.extend_from_slice(&arc1);
    STATE.with(|s| state_with_mut(&s.room, |r| *r = dup_arc));
    assert_eq!(load_rules(), -1, "duplicate ARC1 section must be rejected");

    let mut dup_hse = wrl1.clone();
    dup_hse.extend_from_slice(&hse1);
    dup_hse.extend_from_slice(&hse1);
    STATE.with(|s| state_with_mut(&s.room, |r| *r = dup_hse));
    assert_eq!(load_rules(), -1, "duplicate HSE1 section must be rejected");

    let mut unknown = wrl1.clone();
    unknown.extend_from_slice(b"NOPE\x00\x00\x00\x00");
    STATE.with(|s| state_with_mut(&s.room, |r| *r = unknown));
    assert_eq!(load_rules(), -1, "unknown trailing magic must be rejected");

    let mut truncated = wrl1.clone();
    truncated.extend_from_slice(&arc1[..arc1.len() - 4]);
    STATE.with(|s| state_with_mut(&s.room, |r| *r = truncated));
    assert_eq!(load_rules(), -1, "truncated ARC1 trailer must be rejected");

    reset();
}

#[test]
fn parking_lot_pkl1_paves_asphalt_with_stall_lines_while_preserving_trees_islands_and_hedges() {
    reset();
    let gw = 64i32;
    let tw = 128i32;
    let mut raw = Vec::new();
    let header: [i32; 16] = [
        0x3159_4142, 0, 0, 640,
        10, gw, 0, 0,
        5, tw, 0, 0,
        0, 0, 2, 0,
    ];
    for w in header {
        raw.extend_from_slice(&w.to_le_bytes());
    }
    // Flat ground at y = 100 cells.
    for _ in 0..(gw * gw) {
        raw.extend_from_slice(&100i16.to_le_bytes());
    }
    let mut tops = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![PAVEMENT; (tw * tw) as usize];
    let mut tint = vec![grey(5); (tw * tw) as usize];
    // Parking lot covers x in [100..300], z in [100..300] (samples i,j in 20..60).
    // Include: false flat grass (i in 20..40), paved aisle/stalls (i in 40..60),
    // perimeter street hedge along south border (j in 57..59, height 114 -> tall=14),
    // interior planted island hole around [240..280] x [160..220] (i in 48..56, j in 32..44),
    // and a real lidar-surveyed tree + planted well around (200, 200) (i=40, j=40, top=180).
    for j in 20..60usize {
        for i in 20..60usize {
            let k = j * tw as usize + i;
            if i < 40 {
                cls[k] = GRASS_HERE;
                tint[k] = colour(6, 5);
            } else if i < 50 {
                cls[k] = PAVEMENT;
                tint[k] = grey(5);
            } else {
                cls[k] = YARD;
                tint[k] = grey(6);
            }
        }
    }
    // Perimeter landscaped street hedge along the south border (j in 57..=58, z = 285..295, within 2.5 m of z=300 edge).
    for j in 57..=58usize {
        for i in 25..35usize {
            let k = j * tw as usize + i;
            cls[k] = GRASS_HERE | CANOPY;
            tops[k] = 114;
            tint[k] = colour(6, 5);
        }
    }
    // Planted island inside the lot hole: x in [240..280], z in [160..220] (i in 48..56, j in 32..44).
    for j in 32..44usize {
        for i in 48..56usize {
            let k = j * tw as usize + i;
            cls[k] = GRASS_HERE | CANOPY;
            tops[k] = 116;
            tint[k] = colour(6, 5);
        }
    }
    // Realistic lidar-surveyed tree crown + planted tree well inside the lot around (200, 200) -> (i=40, j=40).
    for j in 36..=44usize {
        for i in 36..=44usize {
            let k = j * tw as usize + i;
            cls[k] = GRASS_HERE | CANOPY;
            tops[k] = 180;
            tint[k] = colour(6, 5);
        }
    }
    // Park patch + lidar tree crown outside the parking lot at x in [350..450], z in [100..200].
    for j in 20..40usize {
        for i in 70..90usize {
            let k = j * tw as usize + i;
            cls[k] = GRASS_HERE | CANOPY;
            tops[k] = 180;
            tint[k] = colour(6, 5);
        }
    }
    for &t in &tops {
        raw.extend_from_slice(&t.to_le_bytes());
    }
    raw.extend_from_slice(&cls);
    raw.extend_from_slice(&tint);
    // Two lidar-surveyed trunks: #0 inside the parking lot (200, 200), #1 in the park outside (400, 150).
    for tr in [[200i32, 200, 180, 2 | (25 << 8)], [400, 150, 180, 2 | (25 << 8)]] {
        for w in tr {
            raw.extend_from_slice(&w.to_le_bytes());
        }
    }

    let lot = crate::place_rules::ParkingLot {
        low: [100, 100],
        high: [300, 300],
        verts: vec![[100, 100], [300, 100], [300, 300], [100, 300]],
        holes: vec![vec![[240, 160], [280, 160], [280, 220], [240, 220]]],
        aisles: vec![([150, 110], [150, 290])],
    };
    let mut rules_bytes = PlaceRules::default().encode_wrl1();
    rules_bytes.extend_from_slice(&crate::place_rules::encode_pkl1(&[lot]));
    STATE.with(|s| state_with_mut(&s.room, |r| *r = rules_bytes));
    assert_eq!(load_rules(), 0);

    let (pack, _) = pack::read_placed(&raw).expect("tile reads with PKL1");
    // 1. False flat grass on open paved stalls (e.g. x=120, z=150 -> i=24, j=30) is cleared to paved lot YARD.
    let stall_k = 30 * tw as usize + 24;
    assert_eq!(pack.class[stall_k], YARD, "false flat grass on open paved stall must be cleared to YARD");
    // 2. Surveyed in-lot tree trunk, its planted tree well, and its overhead crown ALL survive!
    assert!(
        pack.trunks.iter().any(|t| t[0] == 200 && t[1] == 200 && t[2] == 180),
        "lidar-surveyed in-lot tree trunk must be preserved"
    );
    let well_k = 40 * tw as usize + 40;
    assert_eq!(pack.class[well_k], GRASS_HERE | CANOPY, "planted well around surveyed trunk must survive");
    assert_eq!(pack.top[well_k], 180, "surveyed tree canopy height must survive");
    // Outer canopy overhang (20 cells = 2.0 m from trunk) keeps overhead CANOPY + height while clearing ground grass.
    let overhang_k = 36 * tw as usize + 40;
    assert_eq!(pack.class[overhang_k], YARD | CANOPY, "outer tree overhang must keep CANOPY over paved stalls");
    assert_eq!(pack.top[overhang_k], 180, "outer tree overhang height must stay intact");
    // 3. Interior planted island hole survives completely untouched!
    let island_k = 38 * tw as usize + 52;
    assert_eq!(pack.class[island_k], GRASS_HERE | CANOPY, "interior planted island hole must survive");
    assert_eq!(pack.top[island_k], 116, "interior planted island shrub height must survive");
    // 4. Perimeter landscaped street hedge survives!
    let hedge_k = 58 * tw as usize + 30;
    assert_eq!(pack.class[hedge_k], GRASS_HERE | CANOPY, "perimeter street hedge must survive");
    assert_eq!(pack.top[hedge_k], 114, "perimeter street hedge height must survive");
    // 5. Paved parking lot surface renders as dark ASPHALT on drive aisles + stalls with painted white stall stripes!
    let drive_kind = pack.yard_kind(150, 150, repair::YARD_GREYS[1], 1);
    assert_eq!(drive_kind, kind(ASPHALT, MEASURED_ASPHALT), "parking drive aisle must render as dark ASPHALT");
    let mut asphalt_cells = 0usize;
    let mut stripe_cells = 0usize;
    for z in 120..260 {
        let k = pack.yard_kind(115, z, repair::YARD_GREYS[1], 1);
        if k == kind(ASPHALT, MEASURED_ASPHALT) {
            asphalt_cells += 1;
        } else if k == kind(CONCRETE, grey(1)) {
            stripe_cells += 1;
        }
    }
    assert!(asphalt_cells > 100 && stripe_cells >= 4, "stall row must render dark ASPHALT ({asphalt_cells}) with painted white stall lines ({stripe_cells})");
    // 6. Outside park & sidewalk remain completely untouched.
    assert!(pack.trunks.iter().any(|t| t[0] == 400 && t[1] == 150 && t[2] == 180));
    let park_k = 30 * tw as usize + 80;
    assert_eq!(pack.class[park_k], GRASS_HERE | CANOPY);
    let walk_k = 10 * tw as usize + 30;
    assert_eq!(pack.class[walk_k], PAVEMENT);
    reset();
}

#[test]
fn parking_lot_pkl1_respects_steep_banks_retaining_walls_and_stall_slope_limit() {
    reset();
    let gw = 64i32;
    let tw = 128i32;
    let mut raw = Vec::new();
    let header: [i32; 16] = [
        0x3159_4142, 0, 0, 640,
        10, gw, 0, 0,
        5, tw, 0, 0,
        0, 0, 0, 0,
    ];
    for w in header {
        raw.extend_from_slice(&w.to_le_bytes());
    }
    // Ground profile across x (grid column gx, 10-cell spacing):
    // - gx in 0..28  (x in 0..280):   gentle 5% grade (flat/drivable parking stalls)
    // - gx in 28..38 (x in 280..380): 35% hillside bank (must keep turf, zero asphalt/stripes)
    // - gx in 38..46 (x in 380..460): 60% motorway cut-slope (must keep retaining wall under motorway)
    // - gx in 46..64 (x in 460..640): 130% sheer cliff (must keep rock, zero asphalt/stripes)
    let height_at_gx = |gx: i32| -> i16 {
        let mut h = 100.0f32;
        if gx <= 28 {
            h += gx as f32 * 0.5; // 5% slope
        } else if gx <= 38 {
            h += 28.0 * 0.5 + (gx - 28) as f32 * 3.5; // 35% slope
        } else if gx <= 46 {
            h += 28.0 * 0.5 + 10.0 * 3.5 + (gx - 38) as f32 * 6.0; // 60% slope
        } else {
            h += 28.0 * 0.5 + 10.0 * 3.5 + 8.0 * 6.0 + (gx - 46) as f32 * 13.0; // 130% slope
        }
        h.round() as i16
    };
    for _gz in 0..gw {
        for gx in 0..gw {
            raw.extend_from_slice(&height_at_gx(gx).to_le_bytes());
        }
    }
    let tops = vec![NONE; (tw * tw) as usize];
    let mut cls = vec![GRASS_HERE; (tw * tw) as usize];
    let mut tint = vec![colour(6, 5); (tw * tw) as usize];
    // Mark a YARD band on the steep slopes too so we verify `apply_steep_slope` / `yard_kind` directly.
    for j in 45..60usize {
        for i in 20..110usize {
            cls[j * tw as usize + i] = YARD;
            tint[j * tw as usize + i] = grey(6);
        }
    }
    for &t in &tops {
        raw.extend_from_slice(&t.to_le_bytes());
    }
    raw.extend_from_slice(&cls);
    raw.extend_from_slice(&tint);

    // One PKL1 lot spanning the gentle parking pad AND the adjacent steep hillside/cut-slope/cliff.
    let lot = crate::place_rules::ParkingLot {
        low: [100, 100],
        high: [560, 320],
        verts: vec![[100, 100], [560, 100], [560, 320], [100, 320]],
        holes: Vec::new(),
        aisles: vec![([150, 110], [150, 310]), ([330, 110], [330, 310]), ([420, 110], [420, 310])],
    };
    let mut rules_bytes = PlaceRules::default().encode_wrl1();
    rules_bytes.extend_from_slice(&crate::place_rules::encode_pkl1(&[lot]));
    STATE.with(|s| state_with_mut(&s.room, |r| *r = rules_bytes));
    assert_eq!(load_rules(), 0);

    let (pack, _) = pack::read_placed(&raw).expect("sloped tile reads with PKL1");

    // 1. Gentle parking grade (x=190, 5% slope): false grass clears to YARD, renders ASPHALT + stall stripes,
    //    and survives motorway shoulder-concrete overwrite.
    let gentle_k = 30 * tw as usize + 38; // x=190, z=150
    assert_eq!(pack.class[gentle_k], YARD, "gentle parking grade must clear false flat grass to YARD");
    let mut gentle_asphalt = 0usize;
    let mut gentle_stripes = 0usize;
    for z in 120..290 {
        let k = pack.yard_kind(195, z, repair::YARD_GREYS[1], 1);
        if k == kind(ASPHALT, MEASURED_ASPHALT) {
            gentle_asphalt += 1;
        } else if k == kind(CONCRETE, grey(1)) {
            gentle_stripes += 1;
        }
    }
    assert!(
        gentle_asphalt > 120 && gentle_stripes >= 4,
        "gentle parking grade must render asphalt ({gentle_asphalt}) + stall stripes ({gentle_stripes})"
    );
    let mut mw_flat = kind(ASPHALT, MEASURED_ASPHALT);
    let mut mw_kerb = 0;
    query::apply_steep_slope(&pack, 195, 250, YARD, None, true, &mut mw_flat, &mut mw_kerb);
    assert_eq!(mw_flat, kind(ASPHALT, MEASURED_ASPHALT), "flat parking lot under motorway must keep ASPHALT");

    // 2. 35% hillside bank (x=330): GRASS_HERE stays untouched (never paved), YARD gets zero stall stripes
    //    and reclassifies to hillside turf GRASS (#868).
    let bank_k = 30 * tw as usize + 66; // x=330, z=150
    assert_eq!(pack.class[bank_k], GRASS_HERE, "35% hillside bank must keep natural GRASS_HERE");
    for z in 120..290 {
        let k = pack.yard_kind(365, z, repair::YARD_GREYS[1], 1);
        assert_ne!(k, kind(CONCRETE, grey(1)), "35% hillside bank must never receive painted stall stripes at z={z}");
        assert_ne!(k, kind(ASPHALT, MEASURED_ASPHALT), "35% hillside bank must never receive parking asphalt at z={z}");
    }
    let mut bank_ground = pack.yard_kind(330, 250, repair::YARD_GREYS[1], 1);
    let mut bank_kerb = 0;
    query::apply_steep_slope(&pack, 330, 250, YARD, None, false, &mut bank_ground, &mut bank_kerb);
    assert_eq!(material(bank_ground), GRASS, "35% hillside bank must keep hillside turf (#868)");

    // 3. 60% motorway cut-slope (x=420): keeps concrete retaining wall (#228) and gets zero stall stripes.
    let mut wall_ground = pack.yard_kind(420, 250, repair::YARD_GREYS[1], 1);
    let mut wall_kerb = 0;
    query::apply_steep_slope(&pack, 420, 250, YARD, None, true, &mut wall_ground, &mut wall_kerb);
    assert_eq!(wall_ground, kind(CONCRETE, grey(6)), "60% motorway cut-slope must keep concrete retaining wall (#228)");

    // 4. 130% sheer cliff (x=510): keeps natural ROCK (#868) and gets zero stall stripes.
    let mut cliff_ground = pack.yard_kind(510, 250, repair::YARD_GREYS[1], 1);
    let mut cliff_kerb = 0;
    query::apply_steep_slope(&pack, 510, 250, YARD, None, false, &mut cliff_ground, &mut cliff_kerb);
    assert_eq!(cliff_ground, kind(ROCK, grey(9)), "130% sheer cliff must keep natural ROCK (#868)");

    reset();
}

#[test]
fn bayc_v3_roundtrips_building_traits_and_rejects_v2() {
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 360,
        bz0: 200,
        bz1: 300,
        eave: 240,
        wall: kind(PLASTER, colour(3, 2)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 1,
        storey: 32,
        module: 30,
        seed: 42,
        edge_looks: [3 | ((1 | 2 | 16) << 24), 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |_, _| 120);
    let mut pack = read_bay1(&raw, true).expect("raw BAY1 reads");
    pack.buildings[0].traits = BuildingTraits {
        bay_form: BayForm::Recessed,
        bay_count: 4,
        ground: GroundStyle::LobbyPortal,
        roof_edge: RoofEdge::Parapet,
        window_style: WindowStyle::Arched,
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::CENTRAL_PORTAL | trait_sockets::TWO_FIRE_ESCAPES,
        base_kind: kind(PLASTER, grey(12)),
        floors: 4,
        upper_base: 58,
    };

    let mut cooked = Vec::new();
    write_bayc(&pack, &mut cooked);
    let decoded = read(&cooked).expect("BAYC v3 decodes");
    assert_eq!(decoded.buildings[0].traits, pack.buildings[0].traits);

    // BAYC v2 header must be rejected after bumping BAYC_VERSION to 3.
    let mut stale_v2 = cooked.clone();
    stale_v2[4..8].copy_from_slice(&2u32.to_le_bytes());
    assert!(read(&stale_v2).is_none(), "BAYC v2 buffer must be rejected");
}

#[test]
fn clay_965_fixture_flat_recessed_brick_shop_no_awning_both_raw_and_cooked() {
    let brick_wall = kind(BRICK, colour(1, 7));
    let cream_trim = kind(PLASTER, colour(3, 1));
    let dark_brown_base = kind(PLASTER, colour(2, 9));

    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 360, // 160 cells = 16 m street front -> 4 bays of module 40
        bz0: 200,
        bz1: 300,
        eave: 240, // ground 120 -> 120 cells tall -> 3 floors of storey 40
        // Guessed pale plaster originally + baked bay (1) + baked awning (16) + cornice (2)
        wall: kind(PLASTER, colour(5, 1)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 1,
        storey: 32,
        module: 30,
        seed: 965,
        edge_looks: [3 | ((1 | 2 | 16) << 24), 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |_, _| 120);

    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: brick_wall,
        trim: cream_trim,
        floors: 3,
        bay_form_count: (BayForm::Recessed as u8) | (4 << 4),
        ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Parapet as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::FIRE_ESCAPE,
        base_kind: dark_brown_base,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut rules_wire = PlaceRules::default().encode_wrl1();
    rules_wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&rules_wire, &raw, cooked);

        // 1. Verify ingested Building state & authoritative vertex detail bits.
        STATE.with(|s| {
            let packs = s.packs.borrow();
            let p = &packs[0];
            let b = &p.buildings[0];
            assert!(!b.guessed_wall, "cooked={cooked}: explicit ARC1 wall clears guessed_wall");
            assert_eq!(b.wall, brick_wall, "cooked={cooked}: exact brick wall preserved");
            assert_eq!(b.trim, cream_trim, "cooked={cooked}: cream trim applied");
            assert_eq!(b.storey, 40, "cooked={cooked}: 3 floors across 120 cells -> storey 40");
            assert_eq!(b.module, 40, "cooked={cooked}: 4 bays across 160 cells -> module 40");
            assert_eq!(b.ground_floor, 1, "cooked={cooked}: shop ground floor preserved");
            assert_eq!(b.traits.bay_form, BayForm::Recessed);
            assert_eq!(b.traits.effective_base_kind(), Some(dark_brown_base));
            let north_detail = (p.verts[b.first][2] >> 24) & 0xff;
            assert_eq!(north_detail & 1, 0, "cooked={cooked}: bay bit cleared for Recessed");
            assert_eq!(north_detail & 2, 0, "cooked={cooked}: cornice bit cleared for Parapet");
            assert_eq!(north_detail & 16, 0, "cooked={cooked}: awning bit cleared under SOCKETS_AUTHORITATIVE");
            assert_ne!(north_detail & 32, 0, "cooked={cooked}: fire escape bit set");
        });

        // 2. Zero canted bays extruded outside north wall on upper storeys (sample bays 0 & 3 away from centered fire escape).
        let bay_proj_cells = (205..245)
            .chain(315..355)
            .flat_map(|x| (165..232).map(move |y| (x, y)))
            .flat_map(|(x, y)| (193..200).map(move |z| kind_single(x, y, z)))
            .filter(|&k| k == brick_wall || material(k) == GLASS)
            .count();
        assert_eq!(bay_proj_cells, 0, "cooked={cooked}: BayForm::Recessed must extrude 0 canted bay cells");

        // 3. Zero synthetic awnings emitted in voxels (beyond the 2-cell shop fascia trim at z=198..199) or street faces!
        let awning_voxels = (205..355)
            .flat_map(|x| (142..156).map(move |y| (x, y)))
            .flat_map(|(x, y)| (188..197).map(move |z| kind_single(x, y, z)))
            .filter(|&k| k != 0 && material(k) != STEEL)
            .count();
        assert_eq!(awning_voxels, 0, "cooked={cooked}: SOCKETS_AUTHORITATIVE without AWNING must emit 0 awning voxels");
        let awning_soffit = (205..355)
            .flat_map(|x| (142..156).map(move |y| (x, y)))
            .flat_map(|(x, y)| (188..200).map(move |z| kind_single(x, y, z)))
            .filter(|&k| k == kind(PLASTER, grey(10)))
            .count();
        assert_eq!(awning_soffit, 0, "cooked={cooked}: 0 awning soffit cells may exist anywhere along shopfront");
        let faces = street_faces_near(280, 195);
        for f in faces.iter().filter(|f| f.form == 0.0) {
            assert_eq!(f.canopy, 0.0, "cooked={cooked}: shop street face must have canopy == 0.0");
        }

        // 4. Recessed window reveal (2 cells deep air, glass at z=202) + cream pilasters + exact brick piers on 2nd floor!
        // With length 160 and module 40, bay 0 spans x=[200..240] (center x=220, boundary x=200/240).
        // 2nd floor (floor=1, y=160..200) -> sample left sash pane at x=217, y=180 (and center mullion at x=220).
        assert_eq!(kind_single(217, 180, 200), 0, "cooked={cooked}: recessed window outer cell (deep 0.5) must be air");
        assert_eq!(kind_single(217, 180, 201), 0, "cooked={cooked}: recessed window second cell (deep 1.5) must be air");
        assert_eq!(material(kind_single(217, 180, 202)), GLASS, "cooked={cooked}: recessed window glass sits at deep 2.5");
        assert_eq!(kind_single(220, 180, 202), cream_trim, "cooked={cooked}: recessed sash center mullion at deep 2.5");
        assert_eq!(kind_single(239, 180, 200), cream_trim, "cooked={cooked}: cream trim pilaster frames recessed bay");
        assert_eq!(kind_single(232, 180, 200), brick_wall, "cooked={cooked}: exact brick wall preserved between window and pilaster");

        // 5. Dark brown plinth/shop base painted on ground storey (`over_ground < storey`).
        let dark_base_cells = (202..358)
            .flat_map(|x| (121..155).map(move |y| kind_single(x, y, 200)))
            .filter(|&k| k == dark_brown_base)
            .count();
        assert!(dark_base_cells > 50, "cooked={cooked}: expected dark brown base_kind cells on ground shop piers, got {dark_base_cells}");

        // 6. Fire escape emitted in voxels and fittings store.
        let fe_steel = (264..296)
            .flat_map(|x| (160..235).map(move |y| (x, y)))
            .flat_map(|(x, y)| (189..200).map(move |z| kind_single(x, y, z)))
            .filter(|&k| material(k) == STEEL)
            .count();
        assert!(fe_steel > 20, "cooked={cooked}: expected fire escape steel voxels, got {fe_steel}");
        let fe_fittings: Vec<_> = fittings_in_box(120, 40, 320)
            .into_iter()
            .filter(|f| f.1 == Some(Sort::FireEscape))
            .collect();
        assert!(!fe_fittings.is_empty(), "cooked={cooked}: expected FireEscape fittings emitted");
    }

    reset();
    fittings::clear();
}

#[test]
fn ne_corner_sloped_fixture_hillside_ground_portal_garages_twin_fire_escapes() {
    let slate_wall = kind(PLASTER, colour(14, 7));
    let pale_trim = kind(PLASTER, grey(2));
    let dark_charcoal = kind(PLASTER, grey(12));

    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 380, // 180 cells >= 140 -> supports twin fire escapes + centered portal + flanking garages
        bz0: 200,
        bz1: 310,
        eave: 356,
        wall: kind(PLASTER, colour(3, 1)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 0,
        storey: 32,
        module: 30,
        seed: 2580,
        // Initially baked without portal/garages/fire-escapes; ARC1 sockets turn them on!
        edge_looks: [3 | ((1 | 2) << 24), 1, 1, 1],
    };
    // Steep street slope rising eastward along Clay St: x=200 -> ground 100, x=380 -> ground 172 (40% grade).
    let raw = make_bay1_pack(&spec, |x, _| {
        let t = (x - 200).clamp(0, 180);
        (100 + (t * 72) / 180) as i16
    });

    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: slate_wall,
        trim: pale_trim,
        floors: 6,
        bay_form_count: (BayForm::Canted as u8) | (3 << 4),
        ground_roof: (GroundStyle::LobbyPortal as u8) | ((RoofEdge::Cornice as u8) << 4),
        sockets: trait_sockets::CENTRAL_PORTAL
            | trait_sockets::GARAGES
            | trait_sockets::TWO_FIRE_ESCAPES
            | trait_sockets::DARK_BASE,
        base_kind: dark_charcoal,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut rules_wire = PlaceRules::default().encode_wrl1();
    rules_wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&rules_wire, &raw, cooked);

        // 1. Truthful storey count from street-edge median ground (~136), NOT footprint min `b.base` (~100).
        let storey = STATE.with(|s| {
            let b = &s.packs.borrow()[0].buildings[0];
            assert_eq!(b.wall, slate_wall);
            assert!(!b.guessed_wall);
            assert_eq!(b.ground_floor, 4);
            assert_eq!(b.traits.bay_form, BayForm::Canted);
            let from_min_base = (b.eave_med - b.base) / 6;
            assert!(
                b.storey < from_min_base,
                "cooked={cooked}: storey ({}) must use median street grade, not footprint min base (would give {from_min_base})",
                b.storey
            );
            assert!((34..=39).contains(&b.storey), "cooked={cooked}: expected storey ~36, got {}", b.storey);
            b.storey
        });

        // 2. Hillside ground-floor fix: on the uphill east stretch (x in 358..376, clear of right garage & portal),
        //    local ground is ~164..170 (`over_base > storey`), yet NO upper-floor sash windows may leak onto the
        //    ground storey (`over_ground` in 6..storey-4)!
        let mut uphill_glass = 0usize;
        let mut uphill_dark_plinth = 0usize;
        for x in 358..376 {
            let g = ground(x, 200);
            assert!(g - 100 > storey, "precondition: uphill ground {g} must exceed b.base + storey");
            for og in 6..(storey - 4) {
                let y = g + og;
                for z in 200..203 {
                    let k = kind_single(x, y, z);
                    if material(k) == GLASS {
                        uphill_glass += 1;
                    }
                    if z == 200 && k == dark_charcoal {
                        uphill_dark_plinth += 1;
                    }
                }
            }
        }
        assert_eq!(uphill_glass, 0, "cooked={cooked}: 0 sash windows may leak onto uphill sloped ground storey");
        assert!(uphill_dark_plinth > 50, "cooked={cooked}: dark charcoal plinth must cover uphill ground storey, got {uphill_dark_plinth}");

        // Also check local street faces: zero `form == 10.0` sash window faces with sill inside `[0..storey)` of grade!
        let faces = street_faces_near(290, 195);
        for f in faces.iter().filter(|f| f.form == 10.0) {
            let gx = f.x.round() as i32;
            let gz = f.z.round() as i32;
            let g = ground(gx, gz);
            assert!(
                f.ground >= (g + storey - 2) as f32,
                "cooked={cooked}: street_face sash window at x={} sill={} leaked onto ground storey (grade={g}, storey={storey})",
                f.x, f.ground
            );
        }

        // 3. Centered apartment portal at 0.5 * long (x = 290) with masonry trim surround + glazed lobby doors
        //    (and NOT a wooden corner door at 0.28 * long = x = 250).
        let g_mid = ground(290, 200);
        assert_eq!(kind_single(290, g_mid + 12, 201), 0, "cooked={cooked}: centered portal vestibule must be carved open");
        let portal_glass = (284..297)
            .flat_map(|x| (g_mid + 6..g_mid + 22).map(move |y| kind_single(x, y, 204)))
            .filter(|&k| material(k) == GLASS)
            .count();
        assert!(portal_glass > 20, "cooked={cooked}: centered portal must have glazed lobby doors, got {portal_glass}");
        let portal_trim = (279..302)
            .flat_map(|x| (g_mid + 1..g_mid + 31).map(move |y| kind_single(x, y, 200)))
            .filter(|&k| k == pale_trim)
            .count();
        assert!(portal_trim > 40, "cooked={cooked}: centered portal must have masonry/arched trim surround, got {portal_trim}");

        // 4. Flanking dark garages on both left and right sides of the centered portal!
        //    Left garage center ~ 200 + 0.195 * 180 ≈ 235; right garage center ~ 200 + 0.805 * 180 ≈ 345.
        for (side_label, gx_lo, gx_hi) in [("left", 224, 246), ("right", 334, 356)] {
            let g_gar = ground((gx_lo + gx_hi) / 2, 200);
            let dark_garage_cells = (gx_lo..gx_hi)
                .flat_map(|x| (g_gar + 2..g_gar + 21).map(move |y| kind_single(x, y, 201)))
                .filter(|&k| k == kind(WOOD, grey(12)) || k == kind(STEEL, grey(11)))
                .count();
            assert!(
                dark_garage_cells > 40,
                "cooked={cooked}: expected dark garage door on {side_label} flank, got {dark_garage_cells}"
            );
        }

        // 5. Twin fire escape stacks at ~0.28 * long (x ≈ 250) and ~0.72 * long (x ≈ 330), NONE at center (x = 290)!
        let fe_fittings: Vec<_> = fittings_in_box(100, 40, 400)
            .into_iter()
            .filter(|f| f.1 == Some(Sort::FireEscape))
            .collect();
        let mut stack_xs: Vec<i32> = fe_fittings
            .iter()
            .map(|f| (f.2 as f32 / POS_SCALE as f32).round() as i32)
            .collect();
        stack_xs.sort_unstable();
        stack_xs.dedup();
        assert_eq!(
            stack_xs.len(),
            2,
            "cooked={cooked}: TWO_FIRE_ESCAPES on wide front must emit 2 distinct stacks, got x={stack_xs:?}"
        );
        assert!((stack_xs[0] - 250).abs() <= 4, "cooked={cooked}: left fire escape expected near x=250, got {}", stack_xs[0]);
        assert!((stack_xs[1] - 330).abs() <= 4, "cooked={cooked}: right fire escape expected near x=330, got {}", stack_xs[1]);

        let mut ids: Vec<i32> = fe_fittings.iter().map(|f| f.0).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), fe_fittings.len(), "cooked={cooked}: every twin fire escape storey must have a unique fitting ID");

        let center_fe_steel = (284..297)
            .flat_map(|x| (210..330).map(move |y| (x, y)))
            .flat_map(|(x, y)| (188..198).map(move |z| kind_single(x, y, z)))
            .filter(|&k| material(k) == STEEL)
            .count();
        assert_eq!(center_fe_steel, 0, "cooked={cooked}: twin fire escapes must not emit a stack at 0.5*long center");

        for &sx in &stack_xs {
            let stack_steel = (sx - 10..=sx + 10)
                .flat_map(|x| (210..330).map(move |y| (x, y)))
                .flat_map(|(x, y)| (189..199).map(move |z| kind_single(x, y, z)))
                .filter(|&k| material(k) == STEEL)
                .count();
            assert!(stack_steel > 20, "cooked={cooked}: expected steel voxels for fire escape stack at x={sx}, got {stack_steel}");
        }
    }

    reset();
    fittings::clear();
}

#[test]
fn bay_form_variants_none_square_round_and_turret() {
    let looks = 3 | (1 << 24) | 128 | ((260 & 0xffff) << 8);

    // 1. BayForm::None suppresses bay extrusion even when detail bit 1 is set.
    let b_none = test_building(BuildingTraits { bay_form: BayForm::None, ..Default::default() });
    let p_mid = test_probe(102.0, 51.0, 2.0, looks);
    assert!(projected_module(&b_none, &p_mid, 70, 160, 70).is_none());
    assert!(synthetic_bay_at(&b_none, &p_mid, 70, 160, 70, 1).is_none());

    // 2. BayForm::Square vs BayForm::Round: both project (`canted == false`), but Square fills its outer corner
    //    (`far = 4.6`, `mu = bw - 0.5`) whereas Round tapers smoothly away from sharp corners.
    let b_sq = test_building(BuildingTraits { bay_form: BayForm::Square, ..Default::default() });
    let b_rd = test_building(BuildingTraits { bay_form: BayForm::Round, ..Default::default() });
    let (_, sq_centre, sq_half, sq_canted, _) = projected_module(&b_sq, &p_mid, 70, 160, 70).expect("Square projects");
    let (_, rd_centre, _, rd_canted, _) = projected_module(&b_rd, &p_mid, 70, 160, 70).expect("Round projects");
    assert!(!sq_canted && !rd_canted);
    let sq_bw = (sq_half - 2.5).clamp(7.0, 12.0);
    let p_corner = test_probe(102.0, sq_centre + (sq_bw - 0.5), 4.6, looks);
    assert!(
        synthetic_bay_at(&b_sq, &p_corner, 70, 160, 70, 1).is_some(),
        "Square bay must fill its sharp outer corner at far=4.6"
    );
    assert!(
        synthetic_bay_at(&b_rd, &p_corner, 70, 160, 70, 1).is_none(),
        "Round bay must bevel away its sharp outer corner at far=4.6"
    );
    // At its centerline (`mu = 0`), Round projects all the way to `far = 5.2` (past Square's 5.0!).
    let p_center = test_probe(102.0, rd_centre, 5.2, looks);
    assert!(
        synthetic_bay_at(&b_rd, &p_center, 70, 160, 70, 1).is_some(),
        "Round bay must curve past 5.0 at its centerline"
    );
    assert!(
        synthetic_bay_at(&b_sq, &p_center, 70, 160, 70, 1).is_none(),
        "Square bay stops cleanly at depth 5.0"
    );

    // 3. BayForm::Turret projects at a street-street corner (`turret_corners` bit 1) and stays flat on a non-street end!
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 320,
        bz0: 200,
        bz1: 300,
        eave: 240,
        wall: kind(PLASTER, colour(2, 2)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 0,
        storey: 32,
        module: 30,
        seed: 77,
        // North (0) and West (3) face streets -> corner at (bx0, bz0) is a street corner; East (1) is non-street!
        edge_looks: [3 | (1 << 24), 1, 1, 3 | (1 << 24)],
    };
    let raw = make_bay1_pack(&spec, |_, _| 120);
    let turret_trait = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: 0,
        trim: 0,
        floors: 0,
        bay_form_count: BayForm::Turret as u8,
        ground_roof: 0,
        sockets: 0,
        base_kind: 0,
        win_flags: 0,
    };
    let mut rules_wire = PlaceRules::default().encode_wrl1();
    rules_wire.extend_from_slice(&encode_arc1(&[turret_trait]));
    install_rules_and_pack(&rules_wire, &raw, false);

    // Upper floor outside north wall beyond stringcourse (`z = 194..197`, far 3.5..6.5) near NW street corner
    // must project turret cells (`base_out = 7.5`), while NE non-street corner must emit zero projection!
    let nw_turret_cells = (200..210)
        .flat_map(|x| (160..230).map(move |y| (x, y)))
        .flat_map(|(x, y)| (194..197).map(move |z| kind_single(x, y, z)))
        .filter(|&k| k != 0)
        .count();
    assert!(nw_turret_cells > 40, "BayForm::Turret must project at the NW street corner, got {nw_turret_cells}");

    let ne_non_street_cells = (310..320)
        .flat_map(|x| (160..230).map(move |y| (x, y)))
        .flat_map(|(x, y)| (194..197).map(move |z| kind_single(x, y, z)))
        .filter(|&k| k != 0)
        .count();
    assert_eq!(ne_non_street_cells, 0, "BayForm::Turret must not project at a non-street corner");

    reset();
    fittings::clear();
}

#[test]
fn roof_edge_flat_and_parapet_suppress_heavy_cornice_vs_cornice() {
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 320,
        bz0: 200,
        bz1: 300,
        eave: 240,
        wall: kind(PLASTER, colour(3, 2)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 0,
        storey: 32,
        module: 30,
        seed: 55,
        edge_looks: [3 | (2 << 24), 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |_, _| 120);
    let key = record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]);

    let run_edge = |roof_edge: RoofEdge| {
        let t = BuildingTrait {
            key,
            wall: 0,
            trim: 0,
            floors: 0,
            bay_form_count: BayForm::None as u8,
            ground_roof: (roof_edge as u8) << 4,
            sockets: 0,
            base_kind: 0,
            win_flags: 0,
        };
        let mut wire = PlaceRules::default().encode_wrl1();
        wire.extend_from_slice(&encode_arc1(&[t]));
        install_rules_and_pack(&wire, &raw, false);

        // Deep projecting cornice cells (`z = 197..=198`, i.e., far 1.5..3.5 cells outside the north wall at roofline).
        let deep_proj = (210..310)
            .flat_map(|x| (236..=241).map(move |y| (x, y)))
            .flat_map(|(x, y)| (197..=198).map(move |z| kind_single(x, y, z)))
            .filter(|&k| k != 0)
            .count();
        let shallow_cap = (210..310)
            .flat_map(|x| (239..=240).map(move |y| kind_single(x, y, 199)))
            .filter(|&k| k != 0)
            .count();
        let brackets = fittings_in_box(100, 40, 320)
            .into_iter()
            .filter(|f| f.1 == Some(Sort::Bracket))
            .count();
        let cornice_faces = street_faces_near(260, 195)
            .into_iter()
            .filter(|f| f.form == 13.0)
            .count();
        (deep_proj, shallow_cap, brackets, cornice_faces)
    };

    let (flat_deep, flat_shallow, flat_brackets, flat_faces) = run_edge(RoofEdge::Flat);
    assert_eq!(flat_deep, 0, "RoofEdge::Flat must emit 0 projecting cornice voxels");
    assert_eq!(flat_shallow, 0, "RoofEdge::Flat must emit 0 projecting cap voxels");
    assert_eq!(flat_brackets, 0, "RoofEdge::Flat must emit 0 cornice brackets");
    assert_eq!(flat_faces, 0, "RoofEdge::Flat must emit 0 heavy cornice street faces");

    let (para_deep, para_shallow, para_brackets, para_faces) = run_edge(RoofEdge::Parapet);
    assert_eq!(para_deep, 0, "RoofEdge::Parapet must suppress deep projecting cornice");
    assert!(para_shallow > 50, "RoofEdge::Parapet should emit slim parapet coping, got {para_shallow}");
    assert_eq!(para_brackets, 0, "RoofEdge::Parapet must emit 0 cornice brackets");
    assert_eq!(para_faces, 0, "RoofEdge::Parapet must emit 0 heavy cornice street faces");

    let (corn_deep, _, _, corn_faces) = run_edge(RoofEdge::Cornice);
    assert!(corn_deep > 50, "RoofEdge::Cornice must emit projecting cornice overhang, got {corn_deep}");
    assert!(corn_faces > 0, "RoofEdge::Cornice must emit cornice street face (form == 13.0)");

    reset();
    fittings::clear();
}

#[test]
fn window_styles_sash_grouped_arched_ribbon_and_full_height() {
    let looks = 3 | 128 | ((260 & 0xffff) << 8);
    let up_mid = 32 + 16; // floor 1, fy 16

    // Sash vs Grouped: Grouped spans wider and inserts interior vertical trim mullions.
    let b_sash = test_building(BuildingTraits { window_style: WindowStyle::Sash, ..Default::default() });
    let b_grp = test_building(BuildingTraits { window_style: WindowStyle::Grouped, ..Default::default() });
    let p_bay_center = test_probe(102.0, 51.0, 1.5, looks);
    let wb_sash = bay_window_layout(&b_sash, &p_bay_center, up_mid, 160, up_mid).expect("sash layout");
    let wb_grp = bay_window_layout(&b_grp, &p_bay_center, up_mid, 160, up_mid).expect("grouped layout");
    assert!(
        wb_grp.half > wb_sash.half + 2.0,
        "Grouped window half-width ({}) must exceed Sash ({})",
        wb_grp.half, wb_sash.half
    );
    let grp_mullions = (-12..=12)
        .filter(|&du| {
            let p = test_probe(102.0, 51.0 + du as f32 * 0.5, 1.5, looks);
            front(&b_grp, &p, up_mid, 160, up_mid, 1.5, 1, false) == b_grp.trim
        })
        .count();
    assert!(grp_mullions > 0, "Grouped window must render internal vertical trim mullions");

    // Arched: top corner of bounding box is wall/trim while crown center is glass.
    let b_arch = test_building(BuildingTraits { window_style: WindowStyle::Arched, ..Default::default() });
    let wb_arch = bay_window_layout(&b_arch, &p_bay_center, up_mid, 160, up_mid).expect("arched layout");
    let crown_y = 32 + wb_arch.eff_head - 1;
    let p_crown_center = test_probe(102.0, 51.0, 1.5, looks);
    let p_crown_corner = test_probe(102.0, 51.0 + (wb_arch.half - 0.5), 1.5, looks);
    let center_k = front(&b_arch, &p_crown_center, crown_y, 160, crown_y, 1.5, 1, false);
    let corner_k = front(&b_arch, &p_crown_corner, crown_y, 160, crown_y, 1.5, 1, false);
    assert_ne!(corner_k, center_k, "Arched window top corner must mask differently from crown center");
    assert!(
        corner_k == b_arch.wall || corner_k == b_arch.trim,
        "Arched window top corner must be wall or trim, got {corner_k}"
    );

    // Ribbon: continuous horizontal band spanning the bay edge with dark steel mullions.
    let b_rib = test_building(BuildingTraits { window_style: WindowStyle::Ribbon, ..Default::default() });
    let p_bay_seam = test_probe(102.0, 34.0, 1.5, looks); // boundary between bay 0 and bay 1
    let wb_rib = bay_window_layout(&b_rib, &p_bay_seam, up_mid, 160, up_mid).expect("ribbon layout");
    assert!(wb_rib.half > wb_rib.bay_half_cap, "Ribbon must bridge across normal bay piers");
    let rib_steel = (34..68)
        .filter(|&a| {
            let p = test_probe(102.0, a as f32 + 0.3, 1.5, looks);
            material(front(&b_rib, &p, up_mid, 160, up_mid, 1.5, 1, false)) == STEEL
        })
        .count();
    let rib_glass = (34..68)
        .filter(|&a| {
            let p = test_probe(102.0, a as f32 + 0.3, 1.5, looks);
            material(front(&b_rib, &p, up_mid, 160, up_mid, 1.5, 1, false)) == GLASS
        })
        .count();
    assert!(rib_steel >= 2 && rib_glass >= 20, "Ribbon needs steel mullions ({rib_steel}) and wide glass ({rib_glass})");

    // FullHeight: glazing reaches down near floor slab (fy = 3) and up near ceiling (fy = storey - 3).
    let b_full = test_building(BuildingTraits { window_style: WindowStyle::FullHeight, ..Default::default() });
    let wb_full = bay_window_layout(&b_full, &p_bay_center, 32 + 3, 160, 32 + 3).expect("full-height layout");
    assert_eq!(wb_full.eff_foot, 2);
    assert_eq!(wb_full.eff_head, b_full.storey - 2);
    assert_eq!(
        material(front(&b_full, &p_bay_center, 32 + 3, 160, 32 + 3, 1.5, 1, false)),
        GLASS,
        "FullHeight window must glaze near the floor slab (fy=3)"
    );
    assert_eq!(
        material(front(&b_full, &p_bay_center, 32 + b_full.storey - 3, 160, 32 + b_full.storey - 3, 1.5, 1, false)),
        GLASS,
        "FullHeight window must glaze near the ceiling slab (fy=storey-3)"
    );
}

#[test]
fn sloped_three_story_shopfront_allocates_equal_height_upper_floors() {
    let brick_wall = kind(BRICK, colour(2, 9));
    let cream_trim = kind(PLASTER, colour(3, 0));

    // 16 m facade sloping ~18% grade eastward: ground 100 at x=200 -> 129 at x=360.
    // Eave at 250 (15.0 m above footprint min base 100; 12.1 m above uphill corner).
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 360,
        bz0: 200,
        bz1: 300,
        eave: 250,
        wall: kind(PLASTER, colour(3, 1)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 1,
        storey: 32,
        module: 32,
        seed: 965,
        edge_looks: [3 | ((2 | 32) << 24), 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |x, _| {
        let t = (x - 200).clamp(0, 160);
        (100 + (t * 29) / 160) as i16
    });
    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: brick_wall,
        trim: cream_trim,
        floors: 3,
        bay_form_count: (BayForm::None as u8) | (4 << 4),
        ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Cornice as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::FIRE_ESCAPE,
        base_kind: 0,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut rules_wire = PlaceRules::default().encode_wrl1();
    rules_wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&rules_wire, &raw, cooked);

        // Measure contiguous vertical GLASS spans along both downhill (bay 0, x=220) and uphill (bay 3, x=340) columns.
        // Glass sits at deep 1.5 (z=201) for non-recessed windows.
        let measure_upper_spans = |x: i32| -> Vec<(i32, i32)> {
            let mut spans = Vec::new();
            let mut start: Option<i32> = None;
            // Start above the highest shopfront belt (uphill ground ~124 + 36 = 160).
            for y in 162..spec.eave {
                let is_win = material(kind_single(x, y, 201)) == GLASS
                    || (kind_single(x, y, 200) == 0 && kind_single(x, y, 201) == cream_trim);
                match (start, is_win) {
                    (None, true) => start = Some(y),
                    (Some(s), false) => {
                        spans.push((s, y));
                        start = None;
                    }
                    _ => {}
                }
            }
            if let Some(s) = start {
                spans.push((s, spec.eave));
            }
            spans
        };

        for (label, bx) in [("downhill bay 0", 218), ("uphill bay 3", 338)] {
            let spans = measure_upper_spans(bx);
            assert_eq!(
                spans.len(),
                2,
                "cooked={cooked} {label}: expected exactly 2 upper-floor window bands above shopfront, got {spans:?}"
            );
            let h2 = spans[0].1 - spans[0].0;
            let h3 = spans[1].1 - spans[1].0;
            assert!(
                h2 >= 18 && h3 >= 18,
                "cooked={cooked} {label}: neither upper storey may be a squished clerestory (h2={h2}, h3={h3}, spans={spans:?})"
            );
            assert!(
                (h2 - h3).abs() <= 2,
                "cooked={cooked} {label}: upper floors 2 and 3 must have equal window vertical span (|h2-h3|<=2), got h2={h2}, h3={h3} ({spans:?})"
            );
        }

        // Street-face sash frames (form == 10.0) must also match both upper floors with equal heights across all 4 bays.
        let faces = street_faces_near(280, 195);
        let sashes: Vec<&street_faces::StreetFace> = faces.iter().filter(|f| f.form == 10.0).collect();
        assert_eq!(
            sashes.len(),
            8,
            "cooked={cooked}: expected 4 bays x 2 equal upper floors = 8 sash street faces, got {}",
            sashes.len()
        );
        let heights: Vec<i32> = sashes.iter().map(|f| f.height.round() as i32).collect();
        let min_h = *heights.iter().min().unwrap();
        let max_h = *heights.iter().max().unwrap();
        assert!(
            max_h - min_h <= 2,
            "cooked={cooked}: all upper sash street faces must share equal height, got {heights:?}"
        );
    }

    // Graceful clamping: when span above ground is physically too short for `floors: 5`, clamp cleanly without squishing.
    let short_spec = RawBuildingSpec { eave: 196, ..spec };
    let short_raw = make_bay1_pack(&short_spec, |x, _| (100 + ((x - 200).clamp(0, 160) * 16) / 160) as i16);
    let short_trait = BuildingTrait {
        key: record::key([short_spec.bx0, short_spec.bz0], [short_spec.bx1, short_spec.bz1]),
        floors: 5,
        ..trait_rec
    };
    let mut short_wire = PlaceRules::default().encode_wrl1();
    short_wire.extend_from_slice(&encode_arc1(&[short_trait]));
    install_rules_and_pack(&short_wire, &short_raw, false);
    STATE.with(|s| {
        let b = &s.packs.borrow()[0].buildings[0];
        assert!(b.storey >= 24, "clamped storey must stay >= 24 cells, got {}", b.storey);
        assert!(b.traits.floors <= 3, "physically short wall must clamp effective floor count, got {}", b.traits.floors);
    });

    reset();
    fittings::clear();
}

#[test]
fn blank_flat_roofed_wall_emits_zero_stray_edge_trim_bars() {
    let stucco_wall = kind(PLASTER, colour(3, 7));
    let contrast_trim = kind(PLASTER, WHITE);

    // Sloped low windowless wall (like a hillside flat-roofed stucco wall): ground 120..146, eave 158 (1.2..3.8 m tall).
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 360,
        bz0: 200,
        bz1: 300,
        eave: 158,
        wall: kind(PLASTER, colour(16, 7)),
        trim: contrast_trim,
        home: false,
        ground_floor: 0,
        storey: 38,
        module: 35,
        seed: 72,
        edge_looks: [3, 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |x, _| {
        let t = (x - 200).clamp(0, 160);
        (146 - (t * 26) / 160) as i16
    });
    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: stucco_wall,
        trim: contrast_trim,
        floors: 3, // open-data prior overestimated floors from footprint min base
        bay_form_count: BayForm::None as u8,
        ground_roof: (GroundStyle::Plain as u8) | ((RoofEdge::Flat as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE,
        base_kind: 0,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut wire = PlaceRules::default().encode_wrl1();
    wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&wire, &raw, cooked);

        // Zero stray projecting trim/belt voxels outside the north wall (z = 197..200) and zero trim bars on the wall face (z = 200).
        let mut stray_proj = 0usize;
        let mut stray_face_trim = 0usize;
        let mut stray_glass = 0usize;
        for x in 201..359 {
            let g = ground(x, 200);
            for y in (g + 2)..spec.eave {
                for z in 197..200 {
                    if kind_single(x, y, z) != 0 {
                        stray_proj += 1;
                    }
                }
                let face_k = kind_single(x, y, 200);
                if face_k == contrast_trim {
                    stray_face_trim += 1;
                }
                if material(kind_single(x, y, 201)) == GLASS {
                    stray_glass += 1;
                }
            }
        }
        assert_eq!(stray_proj, 0, "cooked={cooked}: blank flat-roofed wall must emit 0 projecting trim voxels");
        assert_eq!(stray_face_trim, 0, "cooked={cooked}: blank flat-roofed wall must emit 0 flush trim bars");
        assert_eq!(stray_glass, 0, "cooked={cooked}: blank 1-storey plain wall must emit 0 stray openings");

        // Zero street-face stringcourse belts (form == 19.0) or heavy cornices (form == 13.0).
        let faces = street_faces_near(280, 195);
        let belt_or_cornice = faces.iter().filter(|f| f.form == 19.0 || f.form == 13.0).count();
        assert_eq!(
            belt_or_cornice, 0,
            "cooked={cooked}: blank flat-roofed wall must emit 0 street-face stringcourse/cornice bars"
        );
    }

    reset();
    fittings::clear();
}

#[test]
fn material_only_wall_override_preserves_survey_palette_colour() {
    let survey_wall = kind(PLASTER, grey(10)); // dark surveyed wall colour
    let survey_trim = kind(PLASTER, WHITE);
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 300,
        bz0: 200,
        bz1: 280,
        eave: 220,
        wall: survey_wall,
        trim: survey_trim,
        home: true,
        ground_floor: 0,
        storey: 32,
        module: 30,
        seed: 19,
        edge_looks: [3, 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |_, _| 120);
    let key = record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]);

    // 1. Material-only override `kind(WOOD, 0)` applies clapboard material while keeping `grey(10)` colour byte.
    let mat_only = BuildingTrait {
        key,
        wall: kind(WOOD, 0),
        trim: 0,
        floors: 3,
        bay_form_count: BayForm::None as u8,
        ground_roof: (GroundStyle::Garage as u8) | ((RoofEdge::Flat as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::GARAGES,
        base_kind: 0,
        win_flags: WindowStyle::Grouped as u16,
    };
    let mut wire = PlaceRules::default().encode_wrl1();
    wire.extend_from_slice(&encode_arc1(&[mat_only]));
    install_rules_and_pack(&wire, &raw, false);
    STATE.with(|s| {
        let b = &s.packs.borrow()[0].buildings[0];
        assert_eq!(b.wall, kind(WOOD, grey(10)), "material-only wall must change cladding to WOOD while preserving survey grey(10)");
        assert_eq!(b.trim, survey_trim, "trim == 0 must preserve tile trim");
        assert!(!b.guessed_wall, "material-only override must clear guessed_wall");
    });

    // 2. `wall == 0` keeps both original material and colour intact.
    let keep_both = BuildingTrait { wall: 0, ..mat_only };
    let mut wire0 = PlaceRules::default().encode_wrl1();
    wire0.extend_from_slice(&encode_arc1(&[keep_both]));
    install_rules_and_pack(&wire0, &raw, false);
    STATE.with(|s| {
        let b = &s.packs.borrow()[0].buildings[0];
        assert_eq!(b.wall, survey_wall, "wall == 0 must preserve exact baked wall material and colour");
    });

    // 3. When the tile wall has `ci == 0` (bare material tone), `kind(BRICK, 0)` keeps bare brick (`ci == 0`)
    //    while `kind(WOOD, 0)` upgrades to `grey(2)` so painted clapboard never renders as raw unpainted planks.
    let bare_spec = RawBuildingSpec { wall: kind(BRICK, 0), ..spec };
    let bare_raw = make_bay1_pack(&bare_spec, |_, _| 120);
    let mut wire_brick = PlaceRules::default().encode_wrl1();
    wire_brick.extend_from_slice(&encode_arc1(&[BuildingTrait { wall: kind(BRICK, 0), ..mat_only }]));
    install_rules_and_pack(&wire_brick, &bare_raw, false);
    STATE.with(|s| {
        let b = &s.packs.borrow()[0].buildings[0];
        assert_eq!(b.wall, kind(BRICK, 0), "bare brick tile must keep ci == 0 under material-only BRICK override");
    });
    install_rules_and_pack(&wire, &bare_raw, false);
    STATE.with(|s| {
        let b = &s.packs.borrow()[0].buildings[0];
        assert_eq!(b.wall, kind(WOOD, grey(2)), "WOOD material-only override on ci == 0 must pick painted clapboard grey(2)");
    });

    reset();
    fittings::clear();
}

#[test]
fn ribbon_and_grouped_windows_align_under_rooftop_parapet_with_zero_dangling_mullions() {
    // Regression for #2580 (WS4 Slice 3): fitted flat-roof parapets raise `*roof` (`top`) by ~6-8 cells
    // on the outer wall column (`deep < 1.0`) relative to the recessed glazing column (`deep = 1..2`).
    // `upper_storey_band` must anchor to the edge's constant eave datum (`p.looks` / `b.eave_med`), never
    // per-column `top`, so outer recessed air and inner glazing/mullions stay in exact lockstep with zero
    // glass/mullion cells leaking below `win_y0` (or below `upper_base`) behind solid wall.
    for style in [WindowStyle::Ribbon, WindowStyle::Grouped] {
        let base = 414;
        let eave = 595; // top_inner = 181 = 46 + 5 * 27
        let top_inner = eave - base;
        let top_outer = top_inner + 8; // 8-cell parapet wall at deep < 1.0
        let b = Building {
            first: 0,
            count: 4,
            wall: kind(PLASTER, colour(2, 7)),
            trim: kind(PLASTER, colour(2, 9)),
            glass: None,
            storey: 27,
            module: 34,
            home: false,
            has_surveyed_bays: false,
            guessed_wall: false,
            special: 0,
            ground_floor: 4,
            seed: 237,
            base,
            eave_med: eave,
            low: [0, 0],
            high: [240, 180],
           
            traits: BuildingTraits {
                bay_form: BayForm::None,
                bay_count: 0,
                ground: GroundStyle::LobbyPortal,
                roof_edge: RoofEdge::Flat,
                window_style: style,
                sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::CENTRAL_PORTAL,
                base_kind: 0,
                floors: 6,
                upper_base: 46,
            },
        };
        let looks = 3 | 128 | ((eave & 0xffff) << 8);
        let p_glass = Probe { inside: true, far: 0.5, along: 60.0, round: 60.0, long: 211.0, looks, side: 1, ..Probe::default() };
        let p_mullion = Probe {
            along: if style == WindowStyle::Ribbon { 60.2 } else { 57.5 },
            ..p_glass
        };
        let band = upper_storey_band(&b, &p_glass, top_inner).expect("upper band");
        assert_eq!(band.y0, 46, "{style:?}: band.y0 must match upper_base");
        assert_eq!(
            upper_storey_band(&b, &p_glass, top_outer).map(|u| (u.y0, u.storey, u.count)),
            Some((band.y0, band.storey, band.count)),
            "{style:?}: parapet lip must not shift upper_storey_band between outer and inner columns"
        );

        let mut opening_cells = 0usize;
        for up in 30..top_outer {
            let over_ground = up;
            for p in [&p_glass, &p_mullion] {
                let outer = front(&b, p, up, top_outer, over_ground, 0.5, 1, false);
                let inner = front(&b, p, up, top_inner, over_ground, 1.5, 1, false);
                if outer == 0 {
                    opening_cells += 1;
                    assert_ne!(
                        inner, b.wall,
                        "{style:?} at up={up} along={}: recessed outer air must back onto glass/mullion, never solid wall",
                        p.along
                    );
                } else {
                    assert_eq!(
                        inner, b.wall,
                        "{style:?} at up={up} along={}: non-opening outer cell (outer={outer}) must never hide dangling inner glass/mullion (inner={inner})",
                        p.along
                    );
                }
            }
            if up < band.y0 {
                let inner = front(&b, &p_mullion, up, top_inner, over_ground, 1.5, 1, false);
                assert_eq!(
                    inner, b.wall,
                    "{style:?} at up={up} < upper_base={}: zero mullions/glass may extend below upper_base",
                    band.y0
                );
            }
            if up >= top_inner {
                let outer = front(&b, &p_glass, up, top_outer, over_ground, 0.5, 1, false);
                assert_eq!(outer, b.wall, "{style:?} at up={up}: parapet above eave must stay solid wall");
            }
        }
        assert!(opening_cells >= 40, "{style:?}: expected multi-storey upper window openings, got {opening_cells}");
    }
}

#[test]
fn sloped_lobby_portal_grouped_windows_never_slice_mid_pane() {
    // Regression for #2580 (WS4 Slice 3): on a steep ~16% hillside `GroundStyle::LobbyPortal` facade with
    // wide `WindowStyle::Grouped` bays, per-column `over_ground < storey` / `min_sill` checks previously
    // guillotined an uphill floor-1 window mid-pane, leaving unframed glass touching masonry and a clipped sill.
    // Uphill clearance must be evaluated per whole bay so every bay is either 100% intact (both jambs, full
    // sill, full lintel) or cleanly omitted as solid wall.
    let wall_k = kind(PLASTER, colour(2, 7));
    let trim_k = kind(PLASTER, colour(2, 9));
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 410,
        bz0: 200,
        bz1: 320,
        eave: 595,
        wall: wall_k,
        trim: trim_k,
        home: false,
        ground_floor: 4,
        storey: 32,
        module: 34,
        seed: 237,
        edge_looks: [3, 1, 1, 1],
    };
    // Steep ~16% hill rising toward x=200 (`g=444`) and falling toward x=410 (`g=410`): `g + storey(27)`
    // crosses the lowest upper-storey sill (`y ~ 467`) right inside the uphill-most window bay!
    let raw = make_bay1_pack(&spec, |x, _z| {
        let clamped = x.clamp(200, 410);
        (444 - ((clamped - 200) * 34) / 210) as i16
    });
    let key = record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]);
    let tr = BuildingTrait {
        key,
        wall: wall_k,
        trim: trim_k,
        floors: 6,
        bay_form_count: BayForm::None as u8,
        ground_roof: (GroundStyle::LobbyPortal as u8) | ((RoofEdge::Flat as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE | trait_sockets::CENTRAL_PORTAL,
        base_kind: 0,
        win_flags: WindowStyle::Grouped as u16,
    };
    let mut wire = PlaceRules::default().encode_wrl1();
    wire.extend_from_slice(&encode_arc1(&[tr]));

    for cooked in [false, true] {
        install_rules_and_pack(&wire, &raw, cooked);

        // Scan every upper-storey height `y = 458..592` along the north street face (`z = 200` outer, `z = 201` glass).
        let mut floor1_open_bays = 0usize;
        let mut floor2_open_bays = 0usize;
        for (band_idx, y_lo, y_hi) in [(1, 460, 487), (2, 487, 514)] {
            // Find the vertical glass span `[win_lo..=win_hi]` on a downhill bay (x = 350..405) first.
            let mut runs_at_mid: Vec<(i32, i32)> = Vec::new();
            let mut win_lo = i32::MAX;
            let mut win_hi = i32::MIN;
            for y in y_lo..y_hi {
                for x in 340..408 {
                    if kind_single(x, y, 200) == 0 && material(kind_single(x, y, 201)) == GLASS {
                        win_lo = win_lo.min(y);
                        win_hi = win_hi.max(y);
                    }
                }
            }
            assert!(win_hi > win_lo + 8, "cooked={cooked} band={band_idx}: expected downhill window opening");
            let y_mid = (win_lo + win_hi) / 2;

            // Collect every horizontal opening run across the entire front at `y_mid`.
            let mut x = 201;
            while x < 409 {
                if kind_single(x, y_mid, 200) == 0 {
                    let start = x;
                    while x < 409 && kind_single(x, y_mid, 200) == 0 {
                        x += 1;
                    }
                    runs_at_mid.push((start, x - 1));
                } else {
                    x += 1;
                }
            }
            if band_idx == 1 {
                floor1_open_bays = runs_at_mid.len();
            } else {
                floor2_open_bays = runs_at_mid.len();
            }
            let expected_w = runs_at_mid.last().map(|&(a, b)| b - a + 1).unwrap_or(0);
            assert!(expected_w >= 20, "cooked={cooked} band={band_idx}: downhill grouped bay width {expected_w}");

            // Every rendered bay on this floor must be 100% intact: full width, both vertical jambs, full sill, full lintel.
            for &(rx0, rx1) in &runs_at_mid {
                let w = rx1 - rx0 + 1;
                assert!(
                    (w - expected_w).abs() <= 1,
                    "cooked={cooked} band={band_idx}: bay [{rx0}..={rx1}] width {w} sliced vs full width {expected_w}"
                );
                for y in win_lo..=win_hi {
                    assert_eq!(
                        kind_single(rx0 - 1, y, 200), trim_k,
                        "cooked={cooked} band={band_idx}: bay [{rx0}..={rx1}] missing left jamb at y={y}"
                    );
                    assert_eq!(
                        kind_single(rx1 + 1, y, 200), trim_k,
                        "cooked={cooked} band={band_idx}: bay [{rx0}..={rx1}] missing right jamb at y={y}"
                    );
                    for gx in rx0..=rx1 {
                        assert_eq!(
                            kind_single(gx, y, 200), 0,
                            "cooked={cooked} band={band_idx}: bay [{rx0}..={rx1}] partial outer cut at ({gx},{y})"
                        );
                    }
                }
                for gx in rx0..=rx1 {
                    assert_eq!(
                        kind_single(gx, win_lo - 1, 200), trim_k,
                        "cooked={cooked} band={band_idx}: bay [{rx0}..={rx1}] clipped sill at ({gx},{})",
                        win_lo - 1
                    );
                    assert_eq!(
                        kind_single(gx, win_hi + 1, 200), trim_k,
                        "cooked={cooked} band={band_idx}: bay [{rx0}..={rx1}] clipped lintel at ({gx},{})",
                        win_hi + 1
                    );
                }
            }
        }
        assert!(floor1_open_bays >= 4, "cooked={cooked}: downhill floor-1 bays must remain intact, got {floor1_open_bays}");
        assert!(floor2_open_bays >= 5, "cooked={cooked}: all floor-2 bays must remain intact, got {floor2_open_bays}");
    }

    reset();
    fittings::clear();
}

#[test]
fn hillside_shopfront_through_lot_preserves_downhill_upper_floors_and_clears_uphill_belt() {
    // Regression for #2580 (0xbfcd8e884247b9b9 on Broadway/Telegraph Hill):
    // A 4-storey (13 m) hillside `ground=shop` through-lot/corner building has a flat downhill front
    // (`ground = base = 100`, `eave = 230`) and an uphill rear street `+8 m` higher (`ground = 180`).
    // Taking `max_shop_belt` globally across all street edges previously pushed `raw_upper_y0` to `117`,
    // leaving `upper_span = 13 < 24` and collapsing `b.traits.floors` to `1` globally — wiping all
    // upper-floor windows on the 13 m downhill facade.
    let brick_wall = kind(BRICK, colour(2, 7));
    let cream_trim = kind(PLASTER, colour(3, 1));
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 360, // 16 m wide downhill North front (z=200) & uphill South rear (z=320)
        bz0: 200,
        bz1: 320, // 12 m deep East/West sides
        eave: 230, // 13.0 m above downhill Broadway front, 5.0 m above uphill rear street
        wall: kind(PLASTER, colour(3, 1)),
        trim: kind(PLASTER, WHITE),
        home: true,
        ground_floor: 1,
        storey: 32,
        module: 40,
        seed: 2580,
        // North (downhill), East (sloping side street), and South (uphill rear street) are street edges.
        edge_looks: [3 | (2 << 24), 3 | (2 << 24), 3 | (2 << 24), 1],
    };
    // Ground rises smoothly southward from 100 at z=200 (downhill Broadway) to 180 at z=320 (uphill rear street).
    let raw = make_bay1_pack(&spec, |_, z| {
        let t = (z - 200).clamp(0, 120);
        (100 + (t * 80) / 120) as i16
    });
    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: brick_wall,
        trim: cream_trim,
        floors: 4,
        bay_form_count: (BayForm::None as u8) | (4 << 4),
        ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Cornice as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE,
        base_kind: 0,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut wire = PlaceRules::default().encode_wrl1();
    wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&wire, &raw, cooked);

        STATE.with(|s| {
            let b = &s.packs.borrow()[0].buildings[0];
            assert_eq!(
                b.traits.floors, 4,
                "cooked={cooked}: uphill rear street must not collapse downhill 4-storey shop building (got floors={}, storey={}, upper_base={})",
                b.traits.floors, b.storey, b.traits.upper_base
            );
            assert!(
                (28..=34).contains(&b.storey),
                "cooked={cooked}: expected downhill upper storey ~30 cells, got {}",
                b.storey
            );
            assert!(
                b.traits.upper_base >= 37 && b.traits.upper_base <= 42,
                "cooked={cooked}: expected upper_base just above downhill shop belt (~38), got {}",
                b.traits.upper_base
            );
        });

        // 1. Downhill North front (z=200 outer, z=201 glass) must render 3 equal-height upper-floor window bands above shop belt (y=136).
        for (label, bx) in [("bay 0", 220), ("bay 3", 340)] {
            let mut spans = Vec::new();
            let mut start: Option<i32> = None;
            for y in 138..spec.eave {
                let is_win = material(kind_single(bx, y, 201)) == GLASS
                    || (kind_single(bx, y, 200) == 0 && kind_single(bx, y, 201) == cream_trim);
                match (start, is_win) {
                    (None, true) => start = Some(y),
                    (Some(s), false) => {
                        spans.push((s, y));
                        start = None;
                    }
                    _ => {}
                }
            }
            if let Some(s) = start {
                spans.push((s, spec.eave));
            }
            assert_eq!(
                spans.len(),
                3,
                "cooked={cooked} downhill {label}: expected 3 equal-height upper-floor window bands above shopfront, got {spans:?}"
            );
            let heights: Vec<i32> = spans.iter().map(|&(a, b)| b - a).collect();
            let min_h = *heights.iter().min().unwrap();
            let max_h = *heights.iter().max().unwrap();
            assert!(
                min_h >= 14 && max_h - min_h <= 2,
                "cooked={cooked} downhill {label}: upper window heights must be full and equal, got {heights:?} ({spans:?})"
            );
        }

        // Downhill North StreetFace sashes (form == 10.0): 4 bays x 3 upper storeys = 12 frames.
        let north_faces = street_faces_near(280, 195);
        let north_sashes: Vec<&street_faces::StreetFace> = north_faces
            .iter()
            .filter(|f| f.form == 10.0 && f.nz < -0.5)
            .collect();
        assert_eq!(
            north_sashes.len(),
            12,
            "cooked={cooked}: expected 4 bays x 3 upper floors = 12 downhill sash StreetFaces, got {}",
            north_sashes.len()
        );

        // 2. Uphill South rear street (z=319 outer wall, z=318 glass, ground=180, shop belt y=216):
        //    0 buried/clipped upper windows below or above the uphill shopfront belt (`eave - belt = 14 < 24`).
        let mut uphill_above_belt_glass = 0usize;
        let mut uphill_stray_proj_belt = 0usize;
        for x in 204..356 {
            for y in 217..(spec.eave - 3) {
                if material(kind_single(x, y, 318)) == GLASS {
                    uphill_above_belt_glass += 1;
                }
                // Strictly below the `top - 4` cornice overhang (`RoofEdge::Cornice`).
                if y < spec.eave - 4 && (kind_single(x, y, 320) == cream_trim || kind_single(x, y, 321) == cream_trim) {
                    uphill_stray_proj_belt += 1;
                }
            }
        }
        assert_eq!(
            uphill_above_belt_glass, 0,
            "cooked={cooked}: uphill rear street (only 1.4 m above shop belt) must emit 0 clipped upper windows"
        );
        assert_eq!(
            uphill_stray_proj_belt, 0,
            "cooked={cooked}: uphill rear street with no upper band must emit 0 stray projecting floor belts"
        );
        let south_faces = street_faces_near(280, 325);
        let south_sashes = south_faces
            .iter()
            .filter(|f| f.form == 10.0 && f.nz > 0.5)
            .count();
        assert_eq!(
            south_sashes, 0,
            "cooked={cooked}: uphill rear street must emit 0 sash StreetFaces above/below its shop belt"
        );

        // 3. Sloping East side street (x=359 outer, x=358 glass): 0 upper-window glass clipped below its
        //    section shopfront belt (each section anchors horizontally to its midpoint grade, `frontage.rs`).
        let east_secs = frontage::sections((spec.bz1 - spec.bz0) as f32);
        let east_sec_w = (spec.bz1 - spec.bz0) as f32 / east_secs;
        let east_max_belt = (0..east_secs as i32)
            .map(|sec| {
                let mid_z = spec.bz0 + (((sec as f32 + 0.5) * east_sec_w).round() as i32);
                ground(359, mid_z) + 36
            })
            .max()
            .unwrap();
        let mut east_clipped_glass = 0usize;
        for z in 204..316 {
            let sec = (((z - spec.bz0) as f32 / east_sec_w).floor() as i32).clamp(0, east_secs as i32 - 1);
            let mid_z = spec.bz0 + (((sec as f32 + 0.5) * east_sec_w).round() as i32);
            let sec_belt = ground(359, mid_z) + 36;
            for y in (sec_belt + 1)..=(east_max_belt + 3).min(spec.eave - 1) {
                if material(kind_single(358, y, z)) == GLASS {
                    east_clipped_glass += 1;
                }
            }
        }
        assert_eq!(
            east_clipped_glass, 0,
            "cooked={cooked}: sloping East side street must emit 0 upper glass clipped against or below its shopfront belts"
        );
    }

    reset();
    fittings::clear();
}

#[test]
fn three_storey_sloped_corner_shopfront_keeps_two_upper_rows_not_one_stretched() {
    // Regression for #2580 (0xbfcc7688ed44389f on Broadway):
    // A 3-storey `9.0 m` corner `ground=shop` building (`eave - gs_front = 90` cells, e.g. `gs = 207`,
    // `eave = 297`, `RoofEdge::Cornice`) has an uphill side street `+15` cells higher (`gs = 222`).
    // Previously the side edge's `max_shop_belt` ate `upper_span` from `50` down to `< 48`, clamping
    // `eff_upper` from `2 -> 1` and stretching a single giant ~4.7 m upper window across Broadway.
    let stucco_wall = kind(PLASTER, colour(3, 2));
    let cream_trim = kind(PLASTER, colour(3, 0));
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 360, // 16 m Broadway front (North, z=200)
        bz0: 200,
        bz1: 320, // 12 m side street (East, x=360)
        eave: 297, // 9.0 m above Broadway gs=207
        wall: stucco_wall,
        trim: cream_trim,
        home: true,
        ground_floor: 1,
        storey: 30,
        module: 40,
        seed: 389,
        // North (Broadway downhill front) and East (side street rising +15 cells uphill).
        edge_looks: [3 | (2 << 24), 3 | (2 << 24), 1, 1],
    };
    let raw = make_bay1_pack(&spec, |_, z| {
        // Broadway north edge (z=200) sits flat at gs=207; east side rises +15 cells southward to 222.
        let t = (z - 200).clamp(0, 120);
        (207 + (t * 15) / 120) as i16
    });
    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: stucco_wall,
        trim: cream_trim,
        floors: 3,
        bay_form_count: (BayForm::None as u8) | (4 << 4),
        ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Cornice as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE,
        base_kind: 0,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut wire = PlaceRules::default().encode_wrl1();
    wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&wire, &raw, cooked);

        STATE.with(|s| {
            let b = &s.packs.borrow()[0].buildings[0];
            assert_eq!(
                b.traits.floors, 3,
                "cooked={cooked}: 9 m 3-storey corner shop must keep floors=3 (not clamp 2->1 upper row), got floors={}, storey={}, upper_base={}",
                b.traits.floors, b.storey, b.traits.upper_base
            );
            assert!(
                (24..=28).contains(&b.storey),
                "cooked={cooked}: upper storey height must be ~25 cells (not a stretched 36-47 cell storey), got {}",
                b.storey
            );
        });

        // Broadway North front (z=200 outer, z=201 glass): must render 2 distinct equal-height upper window rows.
        for (label, bx) in [("bay 0", 220), ("bay 3", 340)] {
            let mut spans = Vec::new();
            let mut start: Option<i32> = None;
            for y in 245..spec.eave {
                let is_win = material(kind_single(bx, y, 201)) == GLASS
                    || (kind_single(bx, y, 200) == 0 && kind_single(bx, y, 201) == cream_trim);
                match (start, is_win) {
                    (None, true) => start = Some(y),
                    (Some(s), false) => {
                        spans.push((s, y));
                        start = None;
                    }
                    _ => {}
                }
            }
            if let Some(s) = start {
                spans.push((s, spec.eave));
            }
            assert_eq!(
                spans.len(),
                2,
                "cooked={cooked} Broadway {label}: expected 2 distinct upper-storey window rows (not 1 giant stretched window), got {spans:?}"
            );
            let h1 = spans[0].1 - spans[0].0;
            let h2 = spans[1].1 - spans[1].0;
            assert!(
                h1 >= 10 && h2 >= 10 && (h1 - h2).abs() <= 2,
                "cooked={cooked} Broadway {label}: both upper rows must be equal-height (~12 cells), got h1={h1}, h2={h2} ({spans:?})"
            );
        }

        // Broadway North StreetFace sashes (form == 10.0): 4 bays x 2 upper storeys = 8 frames.
        let north_faces = street_faces_near(280, 195);
        let north_sashes: Vec<&street_faces::StreetFace> = north_faces
            .iter()
            .filter(|f| f.form == 10.0 && f.nz < -0.5)
            .collect();
        assert_eq!(
            north_sashes.len(),
            8,
            "cooked={cooked}: expected 4 bays x 2 upper storeys = 8 Broadway sash StreetFaces, got {}",
            north_sashes.len()
        );
    }

    reset();
    fittings::clear();
}

#[test]
fn shifted_arc1_canted_bay_emits_aligned_street_face_sash_frames() {
    // Regression for #2580 (bcb5bebb5742809c Toastry Kitchen):
    // When `ARC1` sets `floors` + shifted `upper_base` (`upper_base % b.storey != 0`) on a canted-bay
    // shopfront building, `frontage::bay` renders the 3D bay windows on `upper_storey_band`, so
    // `street_faces.rs` must anchor its `form == 11.0 / 26.0` frames to the exact same `upper_storey_band`
    // rather than looping unshifted `floor * b.storey` (which previously skipped or misaligned frames).
    let wall_k = kind(PLASTER, colour(3, 2));
    let trim_k = kind(PLASTER, WHITE);
    // Single sloped street front rising 20 cells eastward (100..120) with eave=218 (top=118, upper_y1=116):
    // max_shop_belt ≈ 53 -> raw_upper_y0 = 54, upper_span = 62 -> eff_upper = 2, storey = 31, upper_base = 54!
    // Notice `54 % 31 = 23 != 0`: unshifted `floor = 1` (`bottom = 31`) gave `head = 57 < sill = 58`, skipping row 1!
    let spec = RawBuildingSpec {
        bx0: 200,
        bx1: 320, // 12 m wide -> 3 bays of module 40
        bz0: 200,
        bz1: 300,
        eave: 218,
        wall: wall_k,
        trim: trim_k,
        home: true,
        ground_floor: 1,
        storey: 32,
        module: 40,
        seed: 742,
        edge_looks: [3 | ((1 | 2) << 24), 1, 1, 1],
    };
    let raw = make_bay1_pack(&spec, |x, _| {
        let t = (x - 200).clamp(0, 120);
        (100 + (t * 20) / 120) as i16
    });
    let trait_rec = BuildingTrait {
        key: record::key([spec.bx0, spec.bz0], [spec.bx1, spec.bz1]),
        wall: wall_k,
        trim: trim_k,
        floors: 3,
        bay_form_count: (BayForm::Canted as u8) | (3 << 4),
        ground_roof: (GroundStyle::Shop as u8) | ((RoofEdge::Cornice as u8) << 4),
        sockets: trait_sockets::SOCKETS_AUTHORITATIVE,
        base_kind: 0,
        win_flags: WindowStyle::Sash as u16,
    };
    let mut wire = PlaceRules::default().encode_wrl1();
    wire.extend_from_slice(&encode_arc1(&[trait_rec]));

    for cooked in [false, true] {
        install_rules_and_pack(&wire, &raw, cooked);

        let (base, storey, upper_base) = STATE.with(|s| {
            let b = &s.packs.borrow()[0].buildings[0];
            assert_eq!(b.traits.floors, 3, "cooked={cooked}: expected 3 floors");
            assert!(
                b.traits.upper_base > 0 && i32::from(b.traits.upper_base) % b.storey != 0,
                "cooked={cooked}: precondition requires shifted upper_base (upper_base={}, storey={})",
                b.traits.upper_base, b.storey
            );
            (b.base, b.storey, i32::from(b.traits.upper_base))
        });

        let faces = street_faces_near(260, 195);
        let bay_clad: Vec<&street_faces::StreetFace> = faces.iter().filter(|f| f.form == 26.0).collect();
        let bay_sashes: Vec<&street_faces::StreetFace> = faces.iter().filter(|f| f.form == 11.0).collect();
        // 3 authored canted bays x 3 facets each = 9 clad planes, and 2 upper storeys x 9 facets = 18 bay sashes.
        assert_eq!(
            bay_clad.len(),
            9,
            "cooked={cooked}: expected 3 canted bays x 3 clad facets = 9 form 26.0 faces, got {}",
            bay_clad.len()
        );
        assert_eq!(
            bay_sashes.len(),
            18,
            "cooked={cooked}: expected 3 canted bays x 3 facets x 2 upper storeys = 18 form 11.0 sash frames, got {}",
            bay_sashes.len()
        );

        let mut sill_ys: Vec<i32> = bay_sashes.iter().map(|f| f.ground.round() as i32).collect();
        sill_ys.sort_unstable();
        sill_ys.dedup();
        let expected_sill_1 = base + upper_base + 8;
        let expected_sill_2 = base + upper_base + storey + 8;
        assert_eq!(
            sill_ys,
            vec![expected_sill_1, expected_sill_2],
            "cooked={cooked}: canted bay StreetFace sills must align exactly to upper_storey_band ({expected_sill_1}, {expected_sill_2}), got {sill_ys:?}"
        );
    }

    reset();
    fittings::clear();
}
