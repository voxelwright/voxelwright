//! What is drawn on a front was laid out before its real door was cut. The door has to be clear of it, and
//! everything the door did not touch has to stay exactly where it was (#2580).
use super::*;
use crate::fittings::{self, POS_SCALE, PlacedFitting, Sort};
use building_rules::{PlanRecord, encode_plans, outline};
use frontage::Doorway;
use street_faces::StreetFace;

const LONG: i32 = 200;
const STOOP: i32 = 20;

/// A house on a level street. The street front is the first edge, either square to the map or turned by a 3-4-5
/// triangle, and its ring can run either way round. One flank faces a street too.
#[derive(Clone, Copy)]
struct Lot {
    turned: bool,
    reversed: bool,
    detail: i32,
    seed: i32,
    eave: i32,
    /// The ground floor and the door's distance along the street front.
    floor: i32,
    door: i32,
}

const HOUSE: Lot = Lot { turned: false, reversed: false, detail: 8 | 32, seed: 6, eave: 290, floor: 140, door: 100 };

impl Lot {
    fn world(&self, [u, d]: [i32; 2]) -> [i32; 2] {
        let u = if self.reversed { LONG - u } else { u };
        if self.turned { [300 + (4 * u - 3 * d) / 5, 160 + (3 * u + 4 * d) / 5] } else { [220 + u, 240 + d] }
    }

    fn raw(&self) -> Vec<u8> {
        let (gw, tw) = (65, 128);
        let mut raw = Vec::new();
        for v in [0x3159_4142, 0, 0, 640, 10, gw, 0, 0, 5, tw, 0, 0, 1, 4, 0, 0] {
            raw.extend(i32::to_le_bytes(v));
        }
        raw.extend((0..gw * gw).flat_map(|_| 140i16.to_le_bytes()));
        let [o, a, b] = [[0, 0], [LONG, 0], [0, 160]].map(|p| self.world(p).map(f64::from));
        let cells = || (0..tw * tw).map(|k| {
            let v = [f64::from(k % tw * 5 + 2) - o[0], f64::from(k / tw * 5 + 2) - o[1]];
            let on = |e: [f64; 2]| {
                let e = [e[0] - o[0], e[1] - o[1]];
                (v[0] * e[0] + v[1] * e[1]) / (e[0] * e[0] + e[1] * e[1])
            };
            [on(a), on(b)]
        });
        for [u, d] in cells() {
            let inside = (0.0..1.0).contains(&u) && (0.0..1.0).contains(&d);
            raw.extend(if inside { self.eave as i16 } else { NONE }.to_le_bytes());
        }
        raw.extend(cells().map(|[_, d]| if d < -0.4 { ROAD } else { PAVEMENT }));
        raw.extend(std::iter::repeat_n(3u8, (tw * tw) as usize));
        let style = 32 | 30 << 8 | 1 << 16 | self.seed << 24;
        for v in [0, 4, kind(PLASTER, WHITE) as i32, kind(PLASTER, grey(3)) as i32, style, 140] {
            raw.extend(i32::to_le_bytes(v));
        }
        let level = 128 | self.eave << 8;
        for (p, looks) in [([0, 0], 3 | self.detail << 24), ([LONG, 0], 3), ([LONG, 160], 1), ([0, 160], 1 | 4)] {
            let [x, z] = self.world(p);
            for v in [x, z, looks | level] {
                raw.extend(i32::to_le_bytes(v));
            }
        }
        raw
    }

    fn rules(&self, open: bool) -> Vec<u8> {
        let mut p = pack::read(&self.raw()).unwrap();
        p.apply_placement(&[]);
        let b = &p.buildings[0];
        let row = PlanRecord {
            key: crate::houses::record::key(b.low, b.high),
            outline: outline(&p.verts[b.first..b.first + b.count]),
            floor: self.floor,
            roof: self.eave,
            core: Some(self.world([self.door, 70])),
        };
        let mut rules = PlaceRules::default().encode_wrl1();
        if open {
            rules.extend(encode_plans(&[row]).unwrap());
        }
        rules
    }

    /// Everything drawn on the building, seen from the street by the door. Once the tile is there it stays, and only
    /// the rules change.
    fn drawn(&self, open: bool) -> (Vec<StreetFace>, Vec<PlacedFitting>) {
        STATE.with(|st| *st.room.borrow_mut() = self.rules(open));
        assert_eq!(load_rules(), 0);
        if STATE.with(|st| st.packs.borrow().is_empty()) {
            STATE.with(|st| *st.room.borrow_mut() = self.raw());
            assert_eq!(load(), 1);
        }
        assert_eq!(STATE.with(|st| st.packs.borrow()[0].buildings[0].has_rooms()), open, "wrong plan");
        let [x, z] = self.eye();
        let ptr = street_faces::bay_street_faces_local(x, z);
        // SAFETY: copied before any other call into the world.
        let faces = unsafe { std::slice::from_raw_parts(ptr, street_faces::bay_street_face_count()) }.to_vec();
        let n = fittings::tell(0, 0, 640);
        // SAFETY: as above, for the records `tell` just packed.
        let (words, text) = unsafe {
            (std::slice::from_raw_parts(fittings::told(), n * fittings::FITTING_STRIDE),
             std::slice::from_raw_parts(fittings::text_ptr(), fittings::text_len()))
        };
        let hung = words.as_chunks::<{ fittings::FITTING_STRIDE }>().0.iter()
            .map(|w| PlacedFitting::unpack_wire(&fittings::FittingWire::from_words(w), text).unwrap());
        (faces, hung.collect())
    }

    fn eye(&self) -> [i32; 2] {
        self.world([self.door, -60])
    }

    /// Distance along the street front and out from it.
    fn along(&self, x: f64, z: f64) -> [f64; 2] {
        let [o, a, b] = [[0, 0], [LONG, 0], [0, 100]].map(|p| self.world(p).map(f64::from));
        let on = |e: [f64; 2]| {
            let e = [e[0] - o[0], e[1] - o[1]];
            ((x - o[0]) * e[0] + (z - o[1]) * e[1]) / e[0].hypot(e[1])
        };
        [on(a), -on(b)]
    }

    /// Along, half width, foot and head of a face on the street front. None on another wall.
    fn span(&self, f: &StreetFace) -> Option<[f64; 4]> {
        let [x, z] = self.eye();
        let at = [f64::from(f.x) + f64::from(x), f64::from(f.z) + f64::from(z)];
        let [u, d] = self.along(at[0], at[1]);
        let [v, e] = self.along(at[0] + f64::from(f.nx), at[1] + f64::from(f.nz));
        let facing = e - d;
        (facing > 0.5 && (-1.0..12.0).contains(&d)).then(|| {
            let half = f64::from(f.width) * 0.5 * (1.0 - (v - u).powi(2)).sqrt();
            [u, half, f64::from(f.ground), f64::from(f.ground + f.height)]
        })
    }

    /// Whether a span reaches the middle 12 cells of the door between its floor and 21 cells over it.
    fn in_the_way(&self, [u, half, foot, head]: [f64; 4]) -> bool {
        let floor = f64::from(self.floor);
        (u - f64::from(self.door)).abs() < half + 6.0 && foot < floor + 22.0 && head > floor + 1.0
    }

    /// The solver's cells round the fire escape and the wall behind it, with their distance out from the wall.
    fn cells(&self) -> Vec<([i32; 3], f64, Kind)> {
        let ends = [[80, -12], [120, -12], [120, 1], [80, 1]].map(|p| self.world(p));
        let range = |i: usize| ends.iter().map(|p| p[i]).min().unwrap()..=ends.iter().map(|p| p[i]).max().unwrap();
        let mut cells = Vec::new();
        for (x, z) in range(1).flat_map(|z| range(0).map(move |x| (x, z))) {
            let [u, out] = self.along(f64::from(x) + 0.5, f64::from(z) + 0.5);
            if (82.0..118.0).contains(&u) && (-1.0..11.5).contains(&out) {
                cells.extend((160..216).map(|y| ([x, y, z], out, kind_single(x, y, z))));
            }
        }
        cells
    }

    fn hung_span(&self, f: &PlacedFitting) -> [f64; 4] {
        let [x, y, z] = f.pos32.map(|v| f64::from(v) / f64::from(POS_SCALE));
        let drop = match f.sort {
            // The balcony alone, or with the stair to the landing below.
            Sort::FireEscape => if f.form == 1 { 12.0 } else { 10.0 + f64::from(f.size[1]) / 4.0 },
            _ => f64::from(f.size[1]) / 4.0,
        };
        [self.along(x, z)[0], f64::from(f.size[0]) / 8.0, y - drop, y]
    }
}

fn row(f: &StreetFace) -> [u32; 12] {
    // Compare the physical trim. Its pane changes from painted to real
    // wherever the plan opens a room, including on the other walls.
    let edited = if matches!(f.form as i32, 10 | 11 | 26) { (f.edited as u8 & !4) as f32 } else { f.edited };
    [f.x, f.ground, f.z, f.width, f.nx, f.nz, f.seed, f.canopy, edited, f.form, f.height, f.glass].map(f32::to_bits)
}

/// The rows of `a` that are not in `b`.
fn less(a: &[StreetFace], b: &[StreetFace]) -> Vec<StreetFace> {
    let b: std::collections::HashSet<_> = b.iter().map(row).collect();
    a.iter().filter(|f| !b.contains(&row(f))).copied().collect()
}

fn count(faces: &[StreetFace], form: f32) -> usize {
    faces.iter().filter(|f| f.form == form).count()
}

fn fresh() {
    reset();
    fittings::clear();
}

fn every_way_round(lot: Lot) -> [Lot; 4] {
    [(false, false), (false, true), (true, false), (true, true)].map(|(turned, reversed)| Lot { turned, reversed, ..lot })
}

#[test]
fn a_door_in_the_old_stoop_takes_its_trim_and_nothing_else() {
    // Straight through the old stoop, then well to one side of it so that only its casing meets the door.
    let doors = [STOOP + 2, STOOP + 16].map(|door| every_way_round(Lot { door, ..HOUSE }));
    for lot in doors.into_iter().flatten() {
        fresh();
        let (was, iron) = lot.drawn(false);
        let hoods = |list: &[PlacedFitting]| list.iter().filter(|f| f.sort == Sort::Bracket && f.form == 1).count();
        assert_eq!((count(&was, 17.0), hoods(&iron)), (1, 2), "no painted stoop to replace");
        assert!(was.iter().filter_map(|f| lot.span(f)).any(|s| lot.in_the_way(s)), "nothing in the way before");
        let (now, kept) = lot.drawn(true);
        for f in &now {
            assert!(!lot.span(f).is_some_and(|s| lot.in_the_way(s)), "form {} hangs in the door", f.form);
        }
        assert_eq!((count(&now, 17.0), hoods(&kept)), (0, 0), "trim of a stoop that is gone");
        // Only the stoop and the stonework beside it changed.
        for f in less(&was, &now).iter().chain(&less(&now, &was)) {
            let [u, half, ..] = lot.span(f).expect("another wall changed");
            assert!(matches!(f.form as i32, 10 | 17 | 24), "form {} changed", f.form);
            assert!(f.ground < 172.0 && u - half < f64::from(lot.door + 12), "form {} at {u} changed", f.form);
        }
        // The wall where the stoop was is whole, so its stone runs right up to the casing.
        let stone: Vec<_> = now.iter().filter(|f| f.form == 24.0).filter_map(|f| lot.span(f)).collect();
        for side in [-10.5, 10.5] {
            let at = f64::from(lot.door) + side;
            assert!(stone.iter().any(|[u, half, ..]| (u - at).abs() < *half), "bare wall at {side}");
        }
        assert!(kept.iter().all(|f| iron.contains(f)));
        assert_eq!(kept.len() + 2, iron.len(), "other ironwork went with the stoop");
        assert!(less(&was, &lot.drawn(false).0).is_empty(), "closing the building lost trim");
    }
    fresh();
}

#[test]
fn a_door_elsewhere_leaves_the_stoop_the_windows_and_the_ironwork() {
    for lot in every_way_round(HOUSE) {
        fresh();
        let (was, iron) = lot.drawn(false);
        let (now, kept) = lot.drawn(true);
        assert!(was.iter().filter_map(|f| lot.span(f)).any(|s| lot.in_the_way(s)), "nothing in the way before");
        assert!(now.iter().filter_map(|f| lot.span(f)).all(|s| !lot.in_the_way(s)));
        assert_eq!(count(&now, 17.0), 1, "lost the entry beside the door");
        for f in less(&was, &now) {
            let [u, half, ..] = lot.span(&f).expect("another wall changed");
            assert!(f.ground < 172.0 && (u - 100.0).abs() < half + 24.0, "lost form {} at {u}", f.form);
        }
        // The lowest landing hangs over the lintel of a level door.
        assert!(iron.iter().any(|f| f.sort == Sort::FireEscape));
        assert_eq!(kept, iron);
    }
    fresh();
}

#[test]
fn a_raised_door_loses_the_landing_in_front_of_it_but_not_those_above() {
    let lot = Lot { floor: 148, ..HOUSE };
    fresh();
    let escapes = |list: Vec<PlacedFitting>| {
        let mut list: Vec<_> = list.into_iter().filter(|f| f.sort == Sort::FireEscape).collect();
        list.sort_by_key(|f| f.pos32[1]);
        list
    };
    let (iron, kept) = (escapes(lot.drawn(false).1), escapes(lot.drawn(true).1));
    assert!(iron.len() >= 3 && lot.in_the_way(lot.hung_span(&iron[0])));
    assert_eq!(kept.len(), iron.len() - 1);
    assert!(kept.iter().all(|f| !lot.in_the_way(lot.hung_span(f))));
    // The next one up is the lowest now, so its stair no longer leads to a landing that is gone.
    assert_eq!((iron[1].form, kept[0].form), (0, 1));
    assert_eq!(kept[0].id, iron[1].id);
    assert_eq!(kept[1..], iron[2..]);
    fresh();
}

#[test]
fn a_bay_over_a_raised_door_starts_above_its_lintel() {
    for lot in every_way_round(Lot { floor: 150, door: 85, detail: 1 | 8, ..HOUSE }) {
        fresh();
        let (was, _) = lot.drawn(false);
        let (now, _) = lot.drawn(true);
        assert!(now.iter().filter_map(|f| lot.span(f)).all(|s| !lot.in_the_way(s)));
        let bays = |faces: &[StreetFace], here: bool| {
            faces.iter().filter(|f| f.form == 26.0)
                .filter(|f| lot.span(f).is_some_and(|[u, ..]| ((u - 85.0).abs() < 15.0) == here))
                .copied().collect::<Vec<_>>()
        };
        let (before, after) = (bays(&was, true), bays(&now, true));
        assert_eq!((before.len(), after.len()), (3, 3), "the whole bay went");
        for (f, g) in before.iter().zip(&after) {
            assert_eq!(f.ground, 172.0);
            assert_eq!(g.ground, 174.0, "the three faces of a bay start together");
            assert_eq!(f.ground + f.height, g.ground + g.height);
        }
        assert!(bays(&was, false).len() >= 3);
        assert!(less(&bays(&was, false), &now).is_empty(), "another bay moved");
        // Every sash of the upper storeys is where it was.
        assert_eq!(count(&was, 11.0), count(&now, 11.0));
    }
    fresh();
}

#[test]
fn courses_stop_at_the_jambs_and_signs_across_the_door_go() {
    for lot in every_way_round(HOUSE) {
        fresh();
        lot.drawn(true);
        let eye = lot.eye();
        STATE.with(|st| {
            let packs = st.packs.borrow();
            let door = Doorway::of(&packs[0], &packs[0].buildings[0]).expect("no door");
            let face = |form: f32, u: f64, ground: f32, width: f32, height: f32| {
                let [o, a, b] = [[0, 0], [100, 0], [0, 100]].map(|p| lot.world(p).map(f64::from));
                let on = |i: usize| (o[i] + (a[i] - o[i]) * u / 100.0 - f64::from(eye[i])) as f32;
                let n = [0, 1].map(|i| ((o[i] - b[i]) / 100.0) as f32);
                StreetFace { x: on(0), z: on(1), nx: n[0], nz: n[1], ground, width, height, form,
                    seed: 1.0, canopy: 0.5, glass: 0.25, edited: 0.0 }
            };
            let cleared = |f: StreetFace| {
                // The row ahead belongs to another building.
                let mut faces = vec![face(0.0, 100.0, 140.0, 40.0, 39.0), f];
                street_faces::clear_way(&door, eye, &mut faces, 1);
                assert_eq!(row(&faces[0]), row(&face(0.0, 100.0, 140.0, 40.0, 39.0)));
                faces.split_off(1)
            };
            for form in [13.0, 19.0] {
                let whole = face(form, 100.0, 158.0, 200.0, 2.0);
                let mut parts = cleared(whole);
                parts.sort_by(|a, b| lot.span(a).unwrap()[0].total_cmp(&lot.span(b).unwrap()[0]));
                let [low, high] = parts[..] else { panic!("{} parts of form {form}", parts.len()) };
                let ends = |f: &StreetFace| { let [u, half, ..] = lot.span(f).unwrap(); [u - half, u + half] };
                let ([a, b], [c, d]) = (ends(&low), ends(&high));
                assert!(a.abs() < 0.1 && (d - 200.0).abs() < 0.1, "the far ends moved: {a} {d}");
                assert!((89.0..93.5).contains(&b) && (106.5..111.0).contains(&c), "cut from {b} to {c}");
                // One mitre each, at the end that still meets a corner.
                let mitres = [low, high].map(|f| [f.canopy, f.glass]);
                assert!([[[0.5, 0.0], [0.0, 0.25]], [[0.0, 0.25], [0.5, 0.0]]].contains(&mitres));
                // The page draws the left end at minus half the width along (nz, -nx).
                let left = |f: &StreetFace| [f.x - f.nz * f.width * 0.5, f.z + f.nx * f.width * 0.5];
                let part = if low.canopy == 0.5 { &low } else { &high };
                assert!(left(part).iter().zip(left(&whole)).all(|(a, b)| (a - b).abs() < 0.1));
            }
            // A shopfront, a carriage door or a sash across the door, against one beside it or over it.
            for (form, width, height) in [(0.0, 40.0, 39.0), (25.0, 31.6, 24.0), (10.0, 14.0, 18.0)] {
                assert!(cleared(face(form, 110.0, 141.0, width, height)).is_empty(), "form {form} across the door");
                for f in [face(form, 145.0, 141.0, width, height), face(form, 100.0, 180.0, width, height)] {
                    assert_eq!(cleared(f).len(), 1, "form {form} is clear of the door");
                }
            }
            // The same place on the wall behind is not this wall.
            let mut back = face(10.0, 100.0, 150.0, 14.0, 18.0);
            (back.nx, back.nz) = (-back.nx, -back.nz);
            assert_eq!(cleared(back).len(), 1);
        });
    }
    fresh();
}

#[test]
fn a_low_cornice_opens_over_a_door_right_under_the_eave() {
    // Fifty cells of wall over the base, and a floor high up the hill.
    let lot = Lot { eave: 190, floor: 165, detail: 8, ..HOUSE };
    fresh();
    let brackets = |list: &[PlacedFitting]| {
        list.iter().filter(|f| f.sort == Sort::Bracket && f.form == 0).cloned().collect::<Vec<_>>()
    };
    let (was, iron) = lot.drawn(false);
    let (now, kept) = lot.drawn(true);
    let (iron, kept) = (brackets(&iron), brackets(&kept));
    let stand = |f: &&PlacedFitting| !lot.in_the_way(lot.hung_span(f));
    assert!(iron.iter().any(|f| !stand(&f)), "no bracket meets the door");
    assert!(kept.iter().all(|f| stand(&f)));
    assert!(kept.len() + 2 >= iron.len() && kept.iter().all(|f| iron.contains(f)));
    let front = |faces: &[StreetFace]| faces.iter().filter(|f| f.form == 13.0 && lot.span(f).is_some()).count();
    assert_eq!((front(&was), front(&now)), (1, 2));
    fresh();
}

#[test]
fn a_resident_tile_moves_the_landing_and_its_solid_cells_together() {
    // Landings are at 170 and 202. A level door has its head at 162, a raised one at 170.
    let turned = Lot { turned: true, reversed: true, ..HOUSE };
    for (lot, lost) in [HOUSE, turned].into_iter().flat_map(|l| [(l, false), (Lot { floor: 148, ..l }, true)]) {
        fresh();
        let (faces, iron) = lot.drawn(false);
        let was = lot.cells();
        let steel = |cells: &[([i32; 3], f64, Kind)], low: bool| {
            cells.iter().filter(|(at, _, k)| material(*k) == STEEL && (at[1] < 202) == low).count()
        };
        assert!(steel(&was, true) > 100 && steel(&was, false) > 100, "no solid fire escape");
        let (_, open_iron) = lot.drawn(true);
        let now = lot.cells();
        assert_eq!(open_iron.len(), iron.len() - usize::from(lost), "ironwork is not the open building's");
        assert_eq!(steel(&now, true) == 0, lost, "solid landing without its drawing, or the other way round");
        for (&(at, out, a), &(_, _, b)) in was.iter().zip(&now) {
            if at[1] < 174 {
                continue; // The door and its lintel.
            }
            if out > 0.0 && material(a) == STEEL && at[1] < 202 && lost {
                // Behind the iron there are still sills and belts, in relief on the wall.
                assert!(b == 0 || out < 3.5 && material(b) != STEEL, "{b} was left at {at:?}");
            } else {
                // Panes turn clear where there are rooms behind them.
                assert!(a == b || material(a) == GLASS && material(b) == GLASS, "{at:?} changed from {a} to {b}");
            }
        }
        // Back again on the same tile, and once more for rules that change nothing.
        let (back, all) = lot.drawn(false);
        assert_eq!(all, iron, "rollback kept the open building's ironwork");
        assert!(back.len() == faces.len() && less(&faces, &back).is_empty());
        assert_eq!(lot.cells(), was);
        let revision = fittings::revision();
        assert_eq!(lot.drawn(false).1, iron);
        assert_eq!(fittings::revision(), revision);
        // A tile that streams in after the rules agrees with the one that was there.
        fresh();
        assert_eq!(lot.drawn(true).1, open_iron);
    }
    fresh();
}
