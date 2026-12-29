//! The pane in the wall of an occupied building and the bay in front of it have to agree on where the bay
//! starts, wherever the surveyed kerb, the grade and the tiles really run under it (#2580).
use super::*;
use building_rules::{PlanRecord, encode_plans, outline};

/// The street front is at z 200 with the street on its low side. The room is in x and z from here up.
const LEFT: i32 = 540;
const FRONT: i32 = 200;
const EAVE: i32 = 260;
const FORMS: [BayForm; 5] = [BayForm::Inherit, BayForm::Canted, BayForm::Square, BayForm::Round, BayForm::Turret];

struct Street {
    /// The first row of the bake's pavement, and what its road is.
    raster: fn(i32) -> i32,
    road: u8,
    kerb: Option<[[i32; 2]; 2]>,
    /// Whether loading may first pave the road it finds close to a wall.
    repaired: bool,
    ground: fn(i32, i32) -> i32,
    /// The last row of the floor plan's ground slab and the first of its roof.
    plan: [i32; 2],
    /// The eave at a column, which no survey has levelled.
    top: fn(i32) -> i32,
}

const LEVEL: Street = Street { raster: |_| 100, road: ROAD, kerb: None, repaired: false, ground: |_, _| 140, plan: [140, EAVE], top: |_| EAVE };

impl Street {
    fn samples(x0: i32) -> impl Iterator<Item = [i32; 2]> {
        (0..128).flat_map(move |z| (0..128).map(move |x| [x0 + x * 5, z * 5]))
    }

    fn class(&self, [x, z]: [i32; 2]) -> u8 {
        if z < (self.raster)(x) { self.road } else if z < FRONT { PAVEMENT } else { YARD }
    }

    fn tile(&self, x0: i32) -> Vec<u8> {
        let (gw, tw) = (65, 128);
        let mut raw = Vec::new();
        for v in [0x3159_4142, x0, 0, 640, 10, gw, x0, 0, 5, tw, x0, 0, 1, 4, 0, 0] {
            raw.extend(i32::to_le_bytes(v));
        }
        for (z, x) in (0..gw).flat_map(|z| (0..gw).map(move |x| (z * 10, x0 + x * 10))) {
            raw.extend(((self.ground)(x, z) as i16).to_le_bytes());
        }
        let cells = || Self::samples(x0);
        let inside = |[x, z]: [i32; 2]| (LEFT..LEFT + 200).contains(&x) && (FRONT..400).contains(&z);
        for at in cells() {
            raw.extend((if inside(at) { (self.top)(at[0]) as i16 } else { NONE }).to_le_bytes());
        }
        raw.extend(cells().map(|at| self.class(at)));
        raw.extend(cells().map(|_| 3u8));
        for v in [0, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, 32 | 30 << 8 | 1 << 16 | 7 << 24, 140] {
            raw.extend(v.to_le_bytes());
        }
        // A corner lot: a turret goes round from the front to the flank.
        for v in [[LEFT, FRONT, 3], [LEFT + 200, FRONT, 1], [LEFT + 200, 400, 1], [LEFT, 400, 3 | 4]] {
            for n in v {
                raw.extend(i32::to_le_bytes(n));
            }
        }
        raw
    }

    fn load(&self, tiles: &[i32], form: BayForm) {
        reset();
        if let Some(k) = self.kerb {
            assert_eq!(take_kerbs(&[(false, k.to_vec())]), 1);
        }
        let mut row = None;
        for &x0 in tiles {
            STATE.with(|st| *st.room.borrow_mut() = self.tile(x0));
            assert!(load() > 0);
            row.get_or_insert_with(|| STATE.with(|st| {
                let p = &st.packs.borrow()[0];
                let b = &p.buildings[0];
                PlanRecord { key: crate::houses::record::key(b.low, b.high), outline: outline(&p.verts[..4]), floor: self.plan[0], roof: self.plan[1], core: None }
            }));
        }
        let rules = [PlaceRules::default().encode_wrl1(), encode_plans(&[row.unwrap()]).unwrap()].concat();
        STATE.with(|st| *st.room.borrow_mut() = rules);
        assert_eq!(load_rules(), 0);
        STATE.with(|st| {
            let mut packs = st.packs.borrow_mut();
            assert_eq!(packs.len(), tiles.len());
            for p in packs.iter_mut() {
                if !self.repaired {
                    p.class = Self::samples(p.tx0).map(|at| self.class(at)).collect();
                    p.restored_sidewalk.fill(0);
                }
                let b = &mut p.buildings[0];
                assert!(b.has_rooms());
                b.traits.bay_form = form;
                b.traits.bay_count = u8::from(form != BayForm::Inherit);
            }
        });
        bump_gen();
    }
}

struct Seen {
    /// Lowest and highest row of glass in front of the wall.
    out: Option<[i32; 2]>,
    /// How many lines of sight meet their pane in the wall itself.
    flat: usize,
}

/// Every cell round the upper front, from single reads, the worker's reads and whole sectors alike.
fn look(form: BayForm, x: std::ops::Range<i32>, road: Option<i32>) -> Seen {
    let low = [x.start, 172, FRONT - 14];
    let high = [x.end, EAVE - 6, FRONT + if form == BayForm::Turret { 16 } else { 4 }];
    let [w, h, d] = [0, 1, 2].map(|i| (high[i] - low[i]) as usize);
    let index = |[x, y, z]: [i32; 3]| ((x - low[0]) as usize * d + (z - low[2]) as usize) * h + (y - low[1]) as usize;
    let mut cells = vec![0; w * h * d];
    for x in low[0]..high[0] {
        for z in low[2]..high[2] {
            for y in low[1]..high[1] {
                let k = kind_single(x, y, z);
                assert_eq!(kind_single_paged(x, y, z), k, "{form:?}: worker at {x} {y} {z}");
                cells[index([x, y, z])] = k;
            }
        }
    }
    let mut s = Scratch::new();
    let side = SIDE as i32;
    let sectors = [0, 1, 2].map(|i| low[i].div_euclid(side)..=(high[i] - 1).div_euclid(side));
    for sx in sectors[0].clone() {
        for sz in sectors[2].clone() {
            for sy in sectors[1].clone() {
                s.start(sx, sy, sz, 0);
                make_base(&mut s);
                let from = [sx, sy, sz].map(|v| v * side);
                for x in low[0].max(from[0])..high[0].min(from[0] + side) {
                    for z in low[2].max(from[2])..high[2].min(from[2] + side) {
                        for y in low[1].max(from[1])..high[1].min(from[1] + side) {
                            let drawn = s.cells[at((x - from[0]) as usize, (y - from[1]) as usize, (z - from[2]) as usize)];
                            assert_eq!(drawn, cells[index([x, y, z])], "{form:?}: sector at {x} {y} {z}");
                        }
                    }
                }
            }
        }
    }
    let mut seen = Seen { out: None, flat: 0 };
    for x in low[0]..high[0] {
        for y in low[1]..high[1] {
            let glass = |z| material(cells[index([x, y, z])]) == GLASS;
            let front = (low[2]..FRONT).any(glass);
            if front {
                let [a, b] = seen.out.unwrap_or([y; 2]);
                seen.out = Some([a.min(y), b.max(y)]);
            }
            seen.flat += usize::from(x >= LEFT + 3 && (FRONT..FRONT + 3).any(glass));
            assert!(x < LEFT + 3 || !front || !(FRONT..FRONT + 3).any(glass), "{form:?}: two panes at {x} {y}");
        }
        for z in low[2]..FRONT {
            // What the street there is really made of, whatever the bake said.
            let (g, on_road) = STATE.with(|st| {
                let packs = st.packs.borrow();
                let c = column(&packs, x, z, 1);
                let p = pick(&packs, x, z, 1).unwrap();
                let sdf = p.resolve_kerb_global(&st.kerbs.borrow(), x, z);
                (c.g, p.surface_with_kerbs(x, z, sdf).0 & 7 == ROAD)
            });
            assert!(road.is_none_or(|edge| on_road == (z < edge) || (z - edge).abs() < 3), "{form:?}: the fixture's street at {x} {z}");
            if on_road {
                for y in low[1]..g + SKYBRIDGE_CLEAR {
                    assert_eq!(cells[index([x, y, z])], 0, "{form:?}: over the road at {x} {y} {z}");
                }
            }
        }
    }
    // No way through the air from the room, not even up under a bay.
    let mut been = vec![false; cells.len()];
    let mut from = std::collections::HashMap::new();
    let mut next = Vec::new();
    for x in low[0].max(LEFT + 3)..high[0] {
        for y in low[1]..high[1] {
            for z in FRONT + 3..high[2] {
                // The sky over a lower wing is no room.
                if STATE.with(|st| st.packs.borrow().iter().find_map(|p| p.top(x, z))).is_some_and(|top| y >= top) {
                    continue;
                }
                next.push(([x, y, z], [x, y, z]));
            }
        }
    }
    while let Some((c, before)) = next.pop() {
        if (0..3).any(|i| c[i] < low[i] || c[i] >= high[i]) || been[index(c)] || cells[index(c)] != 0 {
            continue;
        }
        been[index(c)] = true;
        from.insert(c, before);
        if c[2] == low[2] || c[0] == LEFT - 14 {
            let mut way = vec![c];
            while from[way.last().unwrap()] != *way.last().unwrap() { way.push(from[way.last().unwrap()]); }
            way.retain(|c| c[2] > FRONT - 12);
            way.reverse();
            way.truncate(40);
            panic!("{form:?}: daylight along {way:?}");
        }
        // The flank further back has other windows. Only the front and the corner are in question.
        if c[0] < LEFT && c[2] >= high[2] - 1 {
            panic!("{form:?}: daylight round the corner at {c:?}");
        }
        for (i, step) in [(0, 1), (0, -1), (1, 1), (1, -1), (2, 1), (2, -1)] {
            let mut n = c;
            n[i] += step;
            next.push((n, c));
        }
    }
    seen
}

fn span(form: BayForm) -> std::ops::Range<i32> {
    if form == BayForm::Turret { LEFT - 14..LEFT + 20 } else { LEFT + 8..LEFT + 100 }
}

#[test]
fn a_kerb_past_the_raster_edge_lifts_the_whole_bay_and_its_pane() {
    // The bake says pavement under the glass. The survey says road, first under the deep bays and then under all.
    let deep = Street { raster: |_| 190, kerb: Some([[0, 194], [1200, 194]]), ..LEVEL };
    let near = Street { raster: |_| 195, kerb: Some([[0, 198], [1200, 198]]), ..LEVEL };
    for form in FORMS {
        for (street, edge) in [(&deep, 194), (&near, 198)] {
            street.load(&[0, 640], form);
            let seen = look(form, span(form), Some(edge)).out.unwrap_or_else(|| panic!("{form:?} is gone"));
            // Square and round bays end just short of the first kerb, so they stay.
            let over = edge == 198 || !matches!(form, BayForm::Square | BayForm::Round);
            assert_eq!(seen[0] >= 140 + SKYBRIDGE_CLEAR, over, "{form:?} {seen:?} at {edge}");
        }
        Street { repaired: true, ..deep }.load(&[0, 640], form);
        look(form, span(form), None);
    }
    reset();
}

#[test]
fn the_painted_faces_of_a_bay_stand_on_the_foot_its_cells_have() {
    let kerb = Street { raster: |_| 190, kerb: Some([[0, 194], [1200, 194]]), ..LEVEL };
    for (street, foot) in [(&LEVEL, 140 + 32), (&kerb, 140 + 64)] {
        street.load(&[0, 640], BayForm::Canted);
        let first = street_faces::bay_street_faces_local(LEFT + 60, FRONT - 60);
        // SAFETY: the pointer and the count come from the same thread's last query, and nothing asks again before the copy.
        let faces = unsafe { std::slice::from_raw_parts(first, street_faces::bay_street_face_count()) }.to_vec();
        let feet: Vec<i32> = faces.iter().filter(|f| f.form == 26.0).map(|f| f.ground as i32).collect();
        assert!(!feet.is_empty() && feet.iter().all(|&y| y == foot), "{feet:?} for {foot}");
        assert!(faces.iter().filter(|f| f.form == 11.0).all(|f| f.ground as i32 > foot));
    }
    reset();
}

#[test]
fn road_paint_past_the_kerb_leaves_the_bay_where_it_was() {
    for form in FORMS {
        LEVEL.load(&[0, 640], form);
        let plain = look(form, span(form), None).out.unwrap();
        assert!(plain[0] < 140 + SKYBRIDGE_CLEAR);
        // The bake says road under the glass. The survey says pavement.
        let street = Street { raster: |_| 195, kerb: Some([[0, 186], [1200, 186]]), ..LEVEL };
        street.load(&[0, 640], form);
        let seen = look(form, span(form), Some(186)).out;
        assert_eq!(seen, Some(plain), "{form:?}");
    }
    reset();
}

#[test]
fn a_painted_road_is_a_road_on_both_sides_of_the_pane() {
    for form in FORMS {
        for road in [ROAD | 32, ROAD | 64, ROAD] {
            let street = Street { raster: |_| 195, road, ..LEVEL };
            street.load(&[0, 640], form);
            let seen = look(form, span(form), Some(195)).out.unwrap_or_else(|| panic!("{form:?} is gone"));
            assert!(seen[0] >= 140 + SKYBRIDGE_CLEAR, "{form:?} {seen:?}");
        }
    }
    reset();
}

#[test]
fn a_kerb_or_a_hill_across_a_bay_gives_it_one_foot() {
    // Steeper than a street in one direction and across it in the other.
    let hills: [fn(i32, i32) -> i32; 3] = [|_, _| 140, |x, _| 140 + (x - LEFT).clamp(0, 200) / 8, |x, z| 146 - (x - LEFT).clamp(0, 200) / 20 + (200 - z).clamp(0, 40) / 10];
    for form in FORMS {
        for ground in hills {
            let skew = Street { raster: |x| 184 + (x - LEFT).clamp(0, 100) / 10, kerb: Some([[LEFT - 100, 178], [LEFT + 100, 198]]), ground, ..LEVEL };
            let hill = Street { ground, ..LEVEL };
            for street in [&skew, &hill] {
                street.load(&[0, 640], form);
                look(form, span(form), None);
            }
        }
    }
    reset();
}

#[test]
fn a_bay_over_the_edge_of_a_tile_has_one_foot_in_either_order() {
    // The road is only in the second tile, under one end of the bay the edge cuts.
    let street = Street { raster: |x| if x >= 645 { 195 } else { 100 }, ground: |x, _| 140 + (x - 600).clamp(0, 60) / 12, ..LEVEL };
    for form in &FORMS[..4] {
        let mut first = None;
        for tiles in [[0, 640], [640, 0]] {
            street.load(&tiles, *form);
            let seen = look(*form, 600..690, None).out;
            assert_eq!(seen, *first.get_or_insert(seen), "{form:?}");
        }
    }
    reset();
}

#[test]
fn a_building_without_rooms_keeps_its_old_front() {
    let street = Street { raster: |_| 190, kerb: Some([[0, 194], [1200, 194]]), ..LEVEL };
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for form in FORMS {
        street.load(&[0, 640], form);
        STATE.with(|st| *st.room.borrow_mut() = PlaceRules::default().encode_wrl1());
        assert_eq!(load_rules(), 0);
        STATE.with(|st| st.packs.borrow_mut().iter_mut().for_each(|p| {
            assert!(!p.buildings[0].has_rooms());
            p.buildings[0].traits.bay_form = form;
            p.buildings[0].traits.bay_count = u8::from(form != BayForm::Inherit);
        }));
        bump_gen();
        for x in span(form) {
            for z in FRONT - 14..FRONT + 4 {
                for y in 142..EAVE + 6 {
                    hash = (hash ^ u64::from(kind_single(x, y, z))).wrapping_mul(0x100_0000_01b3);
                }
            }
        }
    }
    assert_eq!(hash, OLD_FRONT);
    reset();
}

/// The cells before the two sides shared a foot, over the ground's own.
const OLD_FRONT: u64 = 17_810_490_823_743_490_788;

#[test]
fn warmed_bay_height_follows_the_arrival_and_departure_of_its_neighbour() {
    // A 4 m module centred at x 640 crosses into the next tile. Only the
    // right half sees road. Reuse the left tile through a full round trip.
    let street = Street { raster: |x| if x >= 645 { 195 } else { 100 }, ..LEVEL };
    let form = BayForm::Canted;
    let set_width = || STATE.with(|st| {
        for p in st.packs.borrow_mut().iter_mut() {
            p.buildings[0].module = 40;
        }
    });
    let left = || {
        (624..640).flat_map(|x| {
            (188..204).flat_map(move |z| (172..206).map(move |y| kind_single(x, y, z)))
        }).collect::<Vec<_>>()
    };
    street.load(&[640, 0], form);
    set_width();
    let whole = left();
    assert_eq!(pack::drop(640, 0, 10), 1);
    let alone = left();
    assert!(whole != alone, "the second tile did not affect the tested bay");

    // Warm the cached foot with only the left tile present. Loading the
    // road must invalidate it, even without replacing that first tile.
    assert!(left() == alone);
    STATE.with(|st| *st.room.borrow_mut() = street.tile(640));
    assert_eq!(load(), 2);
    STATE.with(|st| {
        let mut packs = st.packs.borrow_mut();
        let p = packs.iter_mut().find(|p| p.tx0 == 640).unwrap();
        p.class = Street::samples(p.tx0).map(|at| street.class(at)).collect();
        p.restored_sidewalk.fill(0);
        p.buildings[0].traits.bay_form = form;
        p.buildings[0].traits.bay_count = 1;
    });
    set_width();
    assert!(left() == whole);
    assert_eq!(pack::drop(640, 0, 10), 1);
    assert!(left() == alone);
    reset();
}

#[test]
fn a_plan_that_ends_inside_a_sash_cannot_open_the_bay_to_the_sky_or_the_street() {
    // Sashes stand 8 to 27 rows over 172, 204 and 236. The rows are the lowest and highest glass the plan leaves.
    let cuts = [
        ([140, 232], [180, 230]),
        ([140, 226], [180, 225]),
        // Too little is left of the last sash, so the bay stops under it.
        ([140, 215], [180, 198]),
        ([140, 199], [180, 198]),
        ([140, 193], [180, 192]),
        ([178, 232], [180, 230]),
        // The floor behind takes part of the first sash, so the bay starts above it.
        ([181, 232], [212, 230]),
        ([185, 232], [212, 230]),
        ([190, 226], [212, 225]),
    ];
    for form in FORMS {
        for (plan, want) in cuts {
            Street { plan, ..LEVEL }.load(&[0, 640], form);
            // A raised floor has a raised door in the middle of the front, an open way out of its own.
            let x = if plan[0] > 140 && form != BayForm::Turret { LEFT + 8..LEFT + 70 } else { span(form) };
            let seen = look(form, x, None);
            assert_eq!(seen.out, Some(want), "{form:?} {plan:?}");
        }
    }
    reset();
}

#[test]
fn the_painted_faces_end_with_the_bay_and_frame_every_pane() {
    for (plan, ends, sashes) in [([140, 226], [172, 231], [[180, 199], [212, 226]]), ([185, 260], [204, 260], [[212, 231], [244, 255]]), ([140, 199], [172, 204], [[180, 199]; 2])] {
        Street { plan, ..LEVEL }.load(&[0, 640], BayForm::Canted);
        let first = street_faces::bay_street_faces_local(LEFT + 60, FRONT - 60);
        // SAFETY: the pointer and the count come from the same thread's last query, and nothing asks again before the copy.
        let faces = unsafe { std::slice::from_raw_parts(first, street_faces::bay_street_face_count()) }.to_vec();
        let of = |form: f32| faces.iter().filter(move |f| f.form == form).map(|f| [f.ground as i32, (f.ground + f.height) as i32]).collect::<Vec<_>>();
        let (paint, frames) = (of(26.0), of(11.0));
        // The bays beside a raised door start over its lintel.
        assert!(paint.contains(&ends) && paint.iter().all(|v| v[0] >= ends[0] && v[1] == ends[1]), "{paint:?} for {plan:?}");
        for [sill, head] in sashes {
            // Under the crown a frame stops two rows early for its soffit.
            assert!(frames.iter().any(|&[a, b]| a == sill && (head - 2..=head).contains(&b)), "{frames:?} for {plan:?}");
        }
        assert!(frames.iter().all(|f| sashes.iter().any(|s| s[0] == f[0])), "{frames:?} for {plan:?}");
        assert!(of(10.0).iter().all(|&[a, b]| plan[0] < a && b <= plan[1]), "a frame without a pane");
    }
    reset();
}

/// Stands a blank house on `low..high` in every loaded tile.
fn beside(low: [i32; 2], high: [i32; 2]) {
    use crate::roofs::{FittedRoof, RoofKind};
    let raw = LEVEL.tile(0);
    STATE.with(|st| {
        for p in st.packs.borrow_mut().iter_mut() {
            let mut other = pack::read(&raw).unwrap().buildings.remove(0);
            (other.first, other.low, other.high) = (p.verts.len(), low, high);
            p.verts.extend([[low[0], low[1], 0], [high[0], low[1], 0], [high[0], high[1], 0], [low[0], high[1], 4]]);
            let [w, d] = [0, 1].map(|i| (high[i] - low[i]) as f32);
            p.edge_len.extend([w, d, w, d]);
            p.buildings.push(other);
            p.roofs = (0..2).map(|_| FittedRoof { kind: RoofKind::Flat { height: EAVE as i16, parapet_h: 0 }, max_h: EAVE as i16, ..FittedRoof::SCAN }).collect();
            let n = (p.pw * p.pw) as usize;
            p.near = pack::PatchIndex::build(n, |put| (0..n).for_each(|i| [0, 1].into_iter().for_each(|b| put(i, b))));
        }
    });
    bump_gen();
}

#[test]
fn a_house_in_the_way_of_a_bay_leaves_one_pane() {
    for form in &FORMS[..4] {
        LEVEL.load(&[0, 640], *form);
        let bay = LEFT + 8..LEFT + 41;
        let plain = look(*form, bay.clone(), None);
        // One stands against the end of the bay and takes some of its columns.
        beside([577, 150], [600, FRONT]);
        let seen = look(*form, LEFT + 8..LEFT + 36, None);
        assert!(seen.out.is_none_or(|v| Some(v) == plain.out), "{form:?} {:?}", seen.out);
        assert!(seen.out.is_some() || seen.flat > 100, "{form:?} has no window");
        if *form == BayForm::Canted {
            assert_eq!(seen.out, None, "half a bay");
        }
        // One stands opposite, past the front of the shallow bays.
        LEVEL.load(&[0, 640], *form);
        beside([555, 150], [620, 190]);
        let seen = look(*form, LEFT + 1..LEFT + 41, None);
        assert!(seen.out.is_some() || seen.flat > 100, "{form:?} has no window");
        if matches!(form, BayForm::Square | BayForm::Round) {
            assert_eq!(seen.out, plain.out, "{form:?} fits before the house opposite");
        }
    }
    reset();
}

#[test]
fn a_step_in_the_roof_over_a_bay_gives_it_one_top() {
    // Past the flat window, which has no say in this, but behind a cheek of the bay.
    let street = Street { top: |x| if x < 573 { EAVE } else { 232 }, ..LEVEL };
    for form in &FORMS[..4] {
        street.load(&[0, 640], *form);
        look(*form, LEFT + 8..LEFT + 41, None);
    }
    reset();
}

#[test]
fn a_bay_on_a_skew_street_still_stands_out() {
    for form in &FORMS[1..4] {
        for turn in [0, 17, 60, 100, 160] {
            LEVEL.load(&[0, 640], *form);
            STATE.with(|st| for p in st.packs.borrow_mut().iter_mut() {
                p.verts[1][1] += turn;
                p.edge_len[0] = 200f32.hypot(turn as f32);
                p.edge_len[1] = (200 - turn) as f32;
            });
            bump_gen();
            let out = |x: i32| {
                let z = FRONT + (x - LEFT) * turn / 200;
                (z - 14..z).any(|z| material(kind_single(x, 185, z)) == GLASS)
            };
            let n = (LEFT + 8..LEFT + 100).filter(|&x| out(x)).count();
            assert!(n > 20, "{form:?} turned {turn}: {n}");
        }
    }
    reset();
}

#[test]
fn a_bay_beside_a_raised_door_clears_it_on_both_sides_of_the_wall() {
    for form in &FORMS[1..4] {
        // The door takes rows 178 to 199 in the middle of the front, past the end of the bay round x 625.
        Street { plan: [178, 232], ..LEVEL }.load(&[0, 640], *form);
        let glass = |z: std::ops::Range<i32>, y: i32| (612..633).any(|x| z.clone().any(|z| material(kind_single(x, y, z)) == GLASS));
        for y in 172..232 {
            let (out, flat) = (glass(FRONT - 14..FRONT, y), glass(FRONT..FRONT + 3, y));
            assert!(!out || (212..231).contains(&y), "{form:?}: a sash over the door at {y}");
            assert!(!(out && flat), "{form:?}: two panes at {y}");
        }
        assert!(glass(FRONT - 14..FRONT, 215), "{form:?} is gone");
    }
    reset();
}
