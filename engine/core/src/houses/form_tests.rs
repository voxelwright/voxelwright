//! The plan for any outline and any number of storeys (`general`), and the section its measures come in (`form`).

use super::form::{self, Corner, Form, Look, Ring, Use, Volume};
use super::fittings::DARK;
use super::record::{HouseStyle, HouseTrade, Site};
use super::*;
use crate::kinds::{GLASS, STEEL, grey, kind, material};

fn outline(at: &[[i16; 2]], blind: &[u16]) -> Vec<Corner> {
    at.iter().enumerate().map(|(i, &at)| {
        let blind = blind.get(i).copied().unwrap_or(0);
        Corner { at, ground: (i as i16 % 3) * 20, blind, street: blind == 0 }
    }).collect()
}

/// A lot no plan of the plain ones takes: its walls at five bearings, one of them a neighbour's.
fn crooked() -> Vec<Corner> {
    outline(&[[0, 0], [1200, 0], [1500, 300], [1500, 900], [700, 1300], [0, 900]], &[0, 0, 0, 0, 0, 300])
}

fn tower(style: HouseStyle, variant: u8) -> Site {
    let mut site = super::tests::corner();
    let rings = vec![
        Ring::new(vec![crooked()]).unwrap(),
        Ring::new(vec![outline(&[[200, 200], [1100, 200], [1300, 400], [1300, 800], [700, 1100], [200, 800]], &[])]).unwrap(),
        Ring::new(vec![outline(&[[500, 400], [900, 400], [900, 700], [500, 700]], &[])]).unwrap(),
    ];
    let volumes = vec![
        Volume { ring: 0, usage: Use::Rooms, top: 420 },
        Volume { ring: 1, usage: Use::Rooms, top: 1310 },
        Volume { ring: 2, usage: Use::Plant, top: 1360 },
    ];
    site.style = style as u8;
    site.form = Form::new(Look { variant, ..Look::default() }, rings, volumes).map(Into::into);
    assert!(site.form.is_some());
    site
}

const STYLES: [HouseStyle; 6] = [
    HouseStyle::SteppedMasonry, HouseStyle::PostwarGrid, HouseStyle::DarkOffice, HouseStyle::PostmodernStone, HouseStyle::GlassCurtain, HouseStyle::ResidentialSlab,
];

fn all() -> impl Iterator<Item = (HouseStyle, u8, Site)> {
    STYLES.into_iter().flat_map(|style| (1..=3).map(move |v| (style, v, tower(style, v))))
}

#[test]
fn a_form_comes_back_as_it_was_told_and_a_broken_one_not_at_all() {
    let site = tower(HouseStyle::PostwarGrid, 2);
    let one = site.form.as_ref().unwrap();
    let mut yard = one.as_ref().clone();
    let hole = outline(&[[600, 500], [600, 700], [800, 700], [800, 500]], &[]);
    yard.rings[0] = Ring::new(vec![crooked(), hole]).unwrap();
    yard.look = Look { storeys: 12, storey: 390, street: 610, bay: 250, glass: 141, frame: 9, accent: 30, variant: 2 };
    let bytes = form::encode([(3u32, one.as_ref()), (9, &yard)].into_iter());
    let mut long = bytes.clone();
    long.extend_from_slice(b"ARC1");
    let (back, rest) = form::decode_prefix(&long).unwrap();
    assert_eq!(rest, b"ARC1");
    assert_eq!(back, vec![(3, one.as_ref().clone()), (9, yard.clone())]);
    for cut in 0..bytes.len() {
        assert!(form::decode_prefix(&bytes[..cut]).is_none(), "cut at {cut}");
    }
    // Out of order: a house has one form.
    assert!(form::decode_prefix(&form::encode([(9u32, one.as_ref()), (3, &yard)].into_iter())).is_none());
    // A volume of a ring there is none of, and a use there is none of.
    let n = bytes.len();
    for (at, v) in [(n - 4, 7), (n - 3, 9)] {
        let mut bad = bytes.clone();
        bad[at] = v;
        assert!(form::decode_prefix(&bad).is_none());
    }
}

#[test]
fn every_style_builds_on_a_crooked_lot_within_its_limits() {
    for (style, variant, site) in all() {
        let h = make(&site);
        let [solids, parts, places] = h.counts();
        assert!(places < 4096 && solids < 12_288 && h.heap_bytes() < 512 * 1024, "{style:?} {variant}: {solids} solids, {parts} parts, {places} places, {} bytes", h.heap_bytes());
        assert!(h.glass != 0, "{style:?} {variant} has no glass of its own");
        assert!(h.let_out, "{style:?} {variant} turns the shops the city has there out of their signs");
        // Built up to its roof, and nowhere much past its walls.
        let ring = Ring::new(vec![crooked()]).unwrap();
        for (a, o) in (-200..1700).step_by(50).flat_map(|a| (-200..1500).step_by(50).map(move |o| (a as f32 + 3.0, o as f32 + 3.0))) {
            let place = (a / Q + h.origin[0], o / Q + h.origin[1]);
            let made = |y: f32, s: f32| h.kind_at(place, y, s) != 0;
            let deep = ring.deep(a, o);
            if deep < -90.0 {
                assert!(!(0..60).any(|k| made(k as f32 * 2.0 + 0.9, 0.4)), "{style:?} {variant} hangs {deep} over at {a}, {o}");
            }
            if deep > 60.0 {
                for s in [0.4, 0.8, 1.6] {
                    assert!(made(20.0, s), "{style:?} {variant} is hollow in cells of {s} at {a}, {o}");
                }
            }
        }
    }
}

/// The rows of a wall as great cells have it, read a hair behind its face: `t` along the front side at height `y`.
fn face(h: &House, t: f32, y: f32, s: f32) -> Kind {
    h.kind_at((t / Q + h.origin[0], s * 0.5 + h.origin[1]), y, s)
}

fn is_window(k: Kind) -> bool {
    material(k) == GLASS || k == DARK
}

/// A roof 80 cm thick had the dark behind the highest windows for a hem of boxes all round it.
#[test]
fn no_window_shows_through_a_roof() {
    for (style, variant, site) in all() {
        let h = make(&site);
        let rings = &site.form.as_ref().unwrap().rings;
        for s in [0.4f32, 0.8, 1.6] {
            for (a, o) in (60..1500).step_by(23).flat_map(|a| (60..1300).step_by(29).map(move |o| (a as f32, o as f32))) {
                // (A cell at a wall may be that wall's own window.)
                if rings[0].deep(a, o) < s * Q * 1.5 || rings.iter().any(|r| r.deep(a, o).abs() < s * Q * 1.5) {
                    continue;
                }
                let place = (a / Q + h.origin[0], o / Q + h.origin[1]);
                // The first thing met from the sky.
                let top = (0..(150.0 / s) as i32).rev().map(|k| h.kind_at(place, (k as f32 + 0.5) * s, s)).find(|&k| k != 0);
                assert!(top.is_some_and(|k| !is_window(k)), "{style:?} {variant}: {top:?} on the roof in cells of {s} at {a}, {o}");
            }
        }
    }
}

/// Thin uprights came out of great cells as a comb with teeth gone: every bay has its own, or none has.
#[test]
fn a_front_is_as_regular_from_afar_as_near() {
    for (style, variant, site) in all() {
        let h = make(&site);
        for s in [0.4f32, 0.8] {
            // Runs of what is no window along the front, at mid height of each cell row of two storeys.
            let rows = (30.0 / s) as i32..(38.0 / s) as i32;
            let best = rows.map(|k| {
                let y = (k as f32 + 0.5) * s;
                let cells: Vec<bool> = (0..(1200.0 / (s * Q)) as i32).map(|i| is_window(face(&h, (i as f32 + 0.5) * s * Q, y, s))).collect();
                let panes = cells.iter().filter(|&&w| w).count();
                (panes, cells)
            }).max_by_key(|(n, _)| *n).unwrap().1;
            let starts: Vec<usize> = (1..best.len()).filter(|&i| !best[i] && best[i - 1]).collect();
            let gaps: Vec<usize> = starts.windows(2).map(|w| w[1] - w[0]).collect();
            let (Some(&least), Some(&most)) = (gaps.iter().min(), gaps.iter().max()) else { continue };
            // A bay is no whole number of cells, so one more or less; where windows go in pairs, two sorts of gap by turns.
            let even = most - least <= 1 || gaps.windows(3).all(|w| w[0].abs_diff(w[2]) <= 1);
            assert!(even, "{style:?} {variant} in cells of {s}: {gaps:?}");
        }
    }
}

#[test]
fn a_ground_floor_behind_posts_tells_the_page_of_its_glass() {
    let site = tower(HouseStyle::DarkOffice, 1);
    let h = make(&site);
    // (The front runs along `a` from 0: the glass is a walk's width in, and as true as the wall over it.)
    let back = h.faces.iter().filter(|f| f.n[1] < -0.99 && f.from[1] > 80.0 && f.from[1] < 140.0 && f.y[0] < 40.0).count();
    assert!(back > 2, "{back} of its fronts are known");
}

/// Glass took the sky and the houses across the street from the cells round it, and on a wall at an angle the picture in it
/// came out in waves. Every pane tells the wall it is in.
#[test]
fn every_pane_looks_the_way_its_wall_does() {
    let mut told = 0;
    for (style, variant, site) in all() {
        let h = make(&site);
        for f in h.faces.iter().filter(|f| f.y[0] >= 100.0 && f.y[1] - f.y[0] > 200.0) {
            let way = [-f.n[1], f.n[0]];
            for t in [0.3f32, 0.5, 0.7] {
                let at = [0, 1].map(|k| f.from[k] + (f.to[k] - f.from[k]) * t - f.n[k] * 4.0);
                let mut rows = [None; 64];
                let foot = (f.y[0] / Q) + 6.0;
                h.coats((at[0] / Q + h.origin[0], at[1] / Q + h.origin[1]), foot, 0.1, &mut rows);
                for (_, n) in rows.into_iter().flatten() {
                    told += 1;
                    let off = (n[0] * way[0] + n[1] * way[1]).abs();
                    assert!(off < 0.02, "{style:?} {variant}: a pane {off} off its wall's {:?}", f.n);
                }
            }
        }
    }
    assert!(told > 2000, "only {told} panes were met");
}

/// A shop's sign hung in the open where the walk goes on round a corner, and between a row's posts its glass was in every
/// other cell of 10 cm: a body went through it, and the page took the front for a hole. Each front to let has glass all
/// the way across.
#[test]
fn a_front_to_let_has_glass_behind_every_part_of_it() {
    let mut met = 0;
    for (style, variant, site) in all() {
        let h = make(&site);
        assert!(h.fronts.len() > 2, "{style:?} {variant}: {} fronts to let", h.fronts.len());
        for f in &h.fronts {
            let long = (f.to[0] - f.from[0]).hypot(f.to[1] - f.from[1]);
            let y = f.y[0] / Q + 1.55;
            for t in (8..long as i32 - 8).step_by(3).map(|t| t as f32 / long) {
                // Along the line a sign is fixed on, through every cell of 10 cm it crosses.
                let mut cells: Vec<[i32; 2]> = (-400..750).map(|d| {
                    [0, 1].map(|k| ((f.from[k] + (f.to[k] - f.from[k]) * t) / Q * 10.0 - f.n[k] * d as f32 * 0.01).floor() as i32)
                }).collect();
                cells.dedup();
                // (Past a corner by less than the step: through the cell beside it.)
                let beside: Vec<[i32; 2]> = cells.windows(2).filter(|w| w[0][0] != w[1][0] && w[0][1] != w[1][1]).map(|w| [w[0][0], w[1][1]]).collect();
                let glazed = cells.iter().chain(&beside).any(|c| h.kind_at((c[0] as f32 * 0.1 + 0.05 + h.origin[0], c[1] as f32 * 0.1 + 0.05 + h.origin[1]), y, 0.1) != 0);
                assert!(glazed, "{style:?} {variant}: nothing {t} along a front of {} m that looks {:?}", long / Q, f.n);
                met += 1;
            }
        }
    }
    assert!(met > 1000, "only {met} places were tried");
}

/// The scan had a tower's upper floors 15 cm inside its lowest three, and the bay at each corner was given up for a post of
/// 3 m, all the way up.
#[test]
fn a_wall_a_hair_inside_the_one_below_keeps_its_last_bay() {
    let square = |by: i16| Ring::new(vec![outline(&[[by, by], [1691 - by, by], [1691 - by, 1691 - by], [by, 1691 - by]], &[])]).unwrap();
    for by in 0..8 {
        let mut site = super::tests::corner();
        site.style = HouseStyle::GlassCurtain as u8;
        let volumes = [(0, 600), (1, 2400)].map(|(ring, top)| Volume { ring, usage: Use::Rooms, top }).into();
        site.form = Form::new(Look { variant: 1, ..Look::default() }, vec![square(0), square(by)], volumes).map(Into::into);
        let h = make(&site);
        let glass = |t: f32, y: f32| (0..12).any(|k| material(h.kind_at((t / Q + h.origin[0], (k as f32 + 0.5) * 0.1 + h.origin[1]), y, 0.1)) == GLASS);
        for from in [0, 1691 - 80] {
            assert!((90..110).any(|k| (from..from + 80).step_by(4).any(|t| glass(t as f32, k as f32))), "{by} in, there is no window at {from}");
        }
    }
}

#[test]
fn the_pane_over_a_floor_is_never_the_colour_of_a_window() {
    for c in 1..=241u8 {
        let d = super::towers::darker(c);
        assert!((1..=241).contains(&d) && (d != c || c == 15), "{c} has board of {d}");
    }
}

/// A home or a workshop of three storeys on a plain lot, between two lower neighbours. `flush` has a high wall over a
/// part of its front, as a false front is.
fn low(style: HouseStyle, trade: HouseTrade, flush: bool) -> Site {
    let mut site = super::tests::corner();
    (site.style, site.trade) = (style as u8, trade as u8);
    let lot = outline(&[[0, 0], [600, 0], [600, 1000], [0, 1000]], &[0, 60, 0, 60]);
    let mut rings = vec![Ring::new(vec![lot]).unwrap()];
    let mut volumes = vec![Volume { ring: 0, usage: Use::Rooms, top: 95 }];
    if flush {
        rings.push(Ring::new(vec![outline(&[[0, 0], [600, 0], [600, 300], [0, 300]], &[])]).unwrap());
        volumes.push(Volume { ring: 1, usage: Use::Plant, top: 125 });
    }
    site.form = Form::new(Look::default(), rings, volumes).map(Into::into);
    site
}

const HOMES: [HouseStyle; 5] = [HouseStyle::VictorianFlat, HouseStyle::Edwardian, HouseStyle::StuccoApartment, HouseStyle::ModernFlat, HouseStyle::Works];

/// A home had the glass front of a shop, and the city hung a shop's sign on it.
#[test]
fn a_home_has_a_door_and_windows_at_the_street_and_nothing_to_let() {
    for style in HOMES {
        for trade in [HouseTrade::Garages, HouseTrade::Stoop] {
            let h = make(&low(style, trade, false));
            assert!(!h.let_out && h.fronts.is_empty(), "{style:?} {trade:?} is let to a shop");
            // Its street storey is more wall than glass, and somewhere in it a door stands back in its porch.
            let (mut glass, mut wall, mut deepest) = (0, 0, 0);
            for t in (4..600).step_by(4) {
                let met = (0..12).map(|n| (n, h.kind_at((t as f32 / Q + h.origin[0], n as f32 * 0.1 + 0.05 + h.origin[1]), 2.1, 0.1))).find(|&(_, k)| k != 0);
                *(if met.is_some_and(|(_, k)| is_window(k)) { &mut glass } else { &mut wall }) += 1;
                deepest = deepest.max(met.map_or(12, |(n, _)| n));
            }
            assert!((6..12).contains(&deepest), "{style:?} {trade:?} has no door: {deepest}");
            // (A ribbon window is as long as the wall beside it.)
            assert!(wall * 4 > glass * 3, "{style:?} {trade:?}: {glass} of glass, {wall} of wall");
        }
    }
}

/// A high wall over a shop's front was told as a room for machines, and had slats over the street.
#[test]
fn only_what_stands_back_on_a_roof_has_slats() {
    let slats = |h: &House| (100..124).flat_map(|y| (20..580).step_by(6).map(move |t| (t as f32, y as f32 * 0.1 + 0.05)))
        .any(|(t, y)| h.kind_at((t / Q + h.origin[0], 0.05 + h.origin[1]), y, 0.025) == kind(STEEL, grey(11)));
    for style in HOMES {
        assert!(!slats(&make(&low(style, HouseTrade::Lobby, true))), "{style:?}");
    }
}

/// What the survey has as a strip of its own, a metre or two wide, is a building like the rest: solid, and as high as told.
#[test]
fn a_strip_of_wall_stands_as_high_as_it_is_told() {
    for wide in [32, 60, 120, 176] {
        for style in STYLES.into_iter().chain(HOMES) {
            let mut site = low(style, HouseTrade::Stoop, false);
            let ring = Ring::new(vec![outline(&[[0, 0], [1200, 0], [1200, wide], [0, wide]], &[0, 0, 400, 0])]).unwrap();
            site.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 300 }]).map(Into::into);
            let h = make(&site);
            let at = |y: f32, s: f32| (0..wide / 4).any(|o| h.kind_at((9.0 + h.origin[0], f32::from(o) * 0.1 + 0.05 + h.origin[1]), y, s) != 0);
            assert!((4..28).all(|y| at(y as f32 + 0.5, 0.1)), "{style:?} {wide} wide is open to the wall behind it");
            assert!(!at(38.0, 0.1), "{style:?} {wide} wide is far too high");
        }
    }
}
