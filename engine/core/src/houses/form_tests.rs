//! The plan for any outline and any number of storeys (`general`), and the section its measures come in (`form`).

use super::form::{self, Corner, Form, Look, Ring, Use, Volume};
use super::fittings::DARK;
use super::record::{HouseStyle, HouseTrade, Site};
use super::*;
use crate::kinds::{CONCRETE, GLASS, ROOFING, STEEL, WATER, grey, kind, material};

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

/// The same with a whole block to itself on a hill: streets on all four sides, and square corners.
fn blocks() -> impl Iterator<Item = (HouseStyle, u8, Site)> {
    STYLES.into_iter().flat_map(|style| (1..=3).map(move |variant| {
        let mut site = super::tests::corner();
        site.style = style as u8;
        let at = [[0, 0], [1400, 0], [1400, 1100], [0, 1100]];
        let lot = at.iter().zip([40, 130, 200, 110]).map(|(&at, ground)| Corner { at, ground, blind: 0, street: true }).collect();
        let volumes = vec![Volume { ring: 0, usage: Use::Rooms, top: 1310 }];
        site.form = Form::new(Look { variant, ..Look::default() }, vec![Ring::new(vec![lot]).unwrap()], volumes).map(Into::into);
        assert!(site.form.is_some());
        (style, variant, site)
    }))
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
/// A base of three storeys on a mass of one went on over its roof: 7 m of bare wall before the windows behind it.
#[test]
fn a_low_mass_has_nothing_over_its_roof_but_its_parapet() {
    for (style, variant, mut site) in all() {
        let mut form = site.form.as_ref().unwrap().as_ref().clone();
        form.volumes[0].top = 62;
        site.form = Some(form.into());
        let h = make(&site);
        let edges = Ring::new(vec![crooked()]).unwrap().edges();
        let over = |e: &form::Edge, t: f32, deep: f32| {
            let [a, o] = e.at(e.long * t);
            let place = ((a + e.inward[0] * deep) / Q + h.origin[0], (o + e.inward[1] * deep) / Q + h.origin[1]);
            (0..200).rev().map(|k| 0.05 + k as f32 * 0.1).find(|&y| h.kind_at(place, y, 0.1) != 0).unwrap_or(0.0)
        };
        let spots = || edges.iter().filter(|e| e.long > 100.0).flat_map(|e| [0.21, 0.37, 0.5, 0.63, 0.79].map(|t| (e, t)));
        // (The lowest: a fan or a stair's head may stand at some.)
        let deck = spots().map(|(e, t)| over(e, t, 100.0)).fold(f32::MAX, f32::min);
        let edge = spots().map(|(e, t)| over(e, t, 5.0)).fold(0.0, f32::max);
        assert!(deck > 4.0 && edge <= deck + 1.3, "{style:?} {variant}: a wall {edge} m high round a roof at {deck}");
    }
}

/// The page draws a turned wall flat as far as it is told of one: over that, a parapet was a flight of steps.
#[test]
fn a_wall_is_told_to_its_very_top() {
    let mut seen = 0;
    for (style, variant, site) in all().chain(blocks()) {
        let h = make(&site);
        let mut worst: Option<String> = None;
        for f in h.faces.iter().filter(|f| !f.indoors) {
            let long = (f.to[0] - f.from[0]).hypot(f.to[1] - f.from[1]);
            // (Not a shop's glass, in under the wall.)
            let mid = [(f.from[0] + f.to[0]) * 0.5, (f.from[1] + f.to[1]) * 0.5];
            let outer = site.form.as_ref().unwrap().rings.iter().any(|r| r.deep(mid[0], mid[1]).abs() < 1.0);
            if long < 80.0 || !outer { continue; }
            for t in [0.23, 0.41, 0.59, 0.77] {
                let at = [0, 1].map(|k| f.from[k] + (f.to[k] - f.from[k]) * t - f.n[k] * 4.0);
                let place = (at[0] / Q + h.origin[0], at[1] / Q + h.origin[1]);
                let y = f.y[1] + 9.0;
                let higher = h.faces.iter().any(|g| {
                    let d = [at[0] - g.from[0], at[1] - g.from[1]];
                    let way = [(g.to[0] - g.from[0]), (g.to[1] - g.from[1])];
                    let l = way[0].hypot(way[1]);
                    let u = (d[0] * way[0] + d[1] * way[1]) / l;
                    let out = d[0] * g.n[0] + d[1] * g.n[1];
                    g.n[0] * f.n[0] + g.n[1] * f.n[1] > 0.9 && (-24.0..1.0).contains(&out) && (-24.0..l + 24.0).contains(&u) && g.y[0] < y && g.y[1] > y
                });
                seen += 1;
                // (A roof that climbs round it is no wall.)
                let over = h.kind_at(place, y / Q, 0.1);
                if !higher && over != 0 && material(over) != ROOFING {
                    worst = Some(format!("{f:?} goes on at {t}"));
                }
            }
        }
        assert!(worst.is_none(), "{style:?} {variant}: {}", worst.unwrap());
    }
    assert!(seen > 1000);
}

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
            // Where each run begins, or has its middle, in half cells: one a hair over a cell wide takes two where it lies across a join.
            let runs: Vec<[usize; 2]> = (1..best.len()).filter(|&i| !best[i] && best[i - 1])
                .filter_map(|i| (i..best.len()).find(|&k| best[k]).map(|end| [2 * i, i + end])).collect();
            // A bay is no whole number of cells, so one more or less; where windows go in pairs, two sorts of gap by turns.
            let gaps = [0, 1].map(|by| runs.windows(2).map(|w| w[1][by] - w[0][by]).collect::<Vec<_>>());
            let even = gaps.iter().any(|g| {
                g.iter().max().zip(g.iter().min()).is_none_or(|(most, least)| most - least <= 2) || g.windows(3).all(|w| w[0].abs_diff(w[2]) <= 2)
            });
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

/// The scan often tells one tower as two masses, the second as high as the first and a hand's width inside it. Its body then
/// stood behind the first one's glass, and one wall of 31 m by 190 m was bare. No mass hides the windows of another.
#[test]
fn a_mass_inside_another_leaves_it_its_windows() {
    for (style, variant, site) in blocks() {
        let one = site.form.as_ref().unwrap();
        let windows = |rings: Vec<Ring>, volumes: Vec<Volume>, s: f32| {
            let mut site = site.clone();
            site.form = Form::new(one.look, rings, volumes).map(Into::into);
            let h = make(&site);
            let rows = (12.0 / s) as i32..(30.0 / s) as i32;
            rows.map(|k| (2..(1400.0 / (s * Q)) as i32 - 2).filter(|&i| is_window(face(&h, (i as f32 + 0.5) * s * Q, (k as f32 + 0.5) * s, s))).count()).sum::<usize>()
        };
        let block = one.rings[0].clone();
        let inner = Ring::new(vec![outline(&[[12, 12], [1388, 12], [1388, 800], [12, 800]], &[])]).unwrap();
        // One as high, and one that also comes out at the back and goes on up.
        let out = Ring::new(vec![outline(&[[14, 14], [1100, 14], [1100, 1300], [14, 1300]], &[])]).unwrap();
        for s in [0.4f32, 0.8, 1.6] {
            let alone = windows(vec![block.clone()], one.volumes.clone(), s);
            for (ring, top) in [(&inner, 1310), (&out, 1900)] {
                let volumes = vec![Volume { ring: 0, usage: Use::Rooms, top: 1310 }, Volume { ring: 1, usage: Use::Rooms, top }];
                let both = windows(vec![block.clone(), ring.clone()], volumes, s);
                // (The bays are laid anew where a second wall stands in the line of the first, so great cells may show some fewer.)
                assert!(both * 3 >= alone * 2, "{style:?} {variant} in cells of {s}: {both} of {alone} windows are left beside a mass {top} high");
            }
        }
    }
}

/// The page takes the clear glass of a shop for a mirror in all but the finest cells: a street of shops was white from 30 m.
#[test]
fn shop_glass_is_told_in_the_finest_cells_only() {
    let mut told = 0;
    for (style, variant, site) in all() {
        for solid in make(&site).solids.iter().filter(|s| s.kind == super::fittings::SHOP_PANE) {
            told += 1;
            assert_eq!(solid.flags & super::ALL, super::NEAREST, "{style:?} {variant}");
        }
    }
    assert!(told > 20, "only {told}");
}

/// Behind posts the glass stands a walk's width in, and from afar the building is a solid body: a whole ground floor of shops
/// was bare stone from 100 m. What is met first where a shop is let is its glass, in every size of cell.
#[test]
fn a_front_to_let_is_glass_from_afar_too() {
    let mut walks = 0;
    for (style, variant, site) in all().chain(blocks()) {
        let h = make(&site);
        for f in h.fronts.iter().map(|f| f.glass) {
            let long = (f.to[0] - f.from[0]).hypot(f.to[1] - f.from[1]);
            if long < 120.0 || f.y[1] - f.y[0] < 100.0 {
                continue;
            }
            for s in [0.4f32, 0.8] {
                // (At the height of who looks in: over that is the board with its name.)
                let y = ((f.y[0] / Q + 1.3) / s).floor() * s + s * 0.5;
                let met = |t: f32| {
                    let at = [0, 1].map(|k| (f.from[k] + (f.to[k] - f.from[k]) * t) / Q + h.origin[k]);
                    let kind = |d: f32| h.kind_at((at[0] - f.n[0] * d, at[1] - f.n[1] * d), y, s);
                    // (From over the pavement to a cell behind the glass; read a hair within the face, not on it.)
                    (-45..20).map(|d| d as f32 * 0.1).find(|&d| kind(d) != 0).map(|d| (kind(d + 0.05), d))
                };
                let first: Vec<_> = (1..20).map(|i| met(i as f32 / 20.0)).collect();
                walks += usize::from(first.iter().flatten().any(|m| m.1 < -2.0));
                let glass = first.iter().flatten().filter(|m| is_window(m.0)).count();
                assert!(glass >= 10, "{style:?} {variant} in cells of {s}: {glass} of 19 places of a front {} m long are glass", long / Q);
            }
        }
    }
    assert!(walks > 10, "only {walks} fronts were behind posts");
}

/// A shop's sign hung in the open where the walk goes on round a corner, and between a row's posts its glass was in every
/// other cell of 10 cm: a body went through it, and the page took the front for a hole. Each front to let has glass all
/// the way across but for its door, which stands open.
#[test]
fn a_front_to_let_has_glass_behind_every_part_of_it() {
    let mut met = 0;
    for (style, variant, site) in all() {
        let h = make(&site);
        assert!(h.fronts.len() > 2, "{style:?} {variant}: {} fronts to let", h.fronts.len());
        for f in h.fronts.iter().map(|f| f.glass) {
            let long = (f.to[0] - f.from[0]).hypot(f.to[1] - f.from[1]);
            let y = f.y[0] / Q + 1.55;
            let mut open = Vec::new();
            for t in (8..long as i32 - 8).step_by(3).map(|t| t as f32 / long) {
                // Along the line a sign is fixed on, through every cell of 10 cm it crosses.
                let mut cells: Vec<[i32; 2]> = (-400..750).map(|d| {
                    [0, 1].map(|k| ((f.from[k] + (f.to[k] - f.from[k]) * t) / Q * 10.0 - f.n[k] * d as f32 * 0.01).floor() as i32)
                }).collect();
                cells.dedup();
                // (Past a corner by less than the step: through the cell beside it.)
                let beside: Vec<[i32; 2]> = cells.windows(2).filter(|w| w[0][0] != w[1][0] && w[0][1] != w[1][1]).map(|w| [w[0][0], w[1][1]]).collect();
                let glazed = cells.iter().chain(&beside).any(|c| h.kind_at((c[0] as f32 * 0.1 + 0.05 + h.origin[0], c[1] as f32 * 0.1 + 0.05 + h.origin[1]), y, 0.1) != 0);
                if !glazed {
                    open.push(t * long / Q);
                }
                met += 1;
            }
            let wide = open.last().unwrap_or(&0.0) - open.first().unwrap_or(&0.0);
            assert!(wide < 1.3, "{style:?} {variant}: nothing at {open:?} along a front of {} m that looks {:?}", long / Q, f.n);
        }
    }
    assert!(met > 1000, "only {met} places were tried");
}

/// The sides of a tower's lot, and each of its fronts with the one it is on, its middle along that, and how far in.
fn fronts_on(site: &Site, h: &House) -> Vec<(super::form::Edge, f32, f32, Front)> {
    let edges = site.form.as_ref().unwrap().rings[0].edges();
    h.fronts.iter().map(|f| {
        let at = [0, 1].map(|k| (f.glass.from[k] + f.glass.to[k]) * 0.5);
        let (e, t, o) = edges.iter().filter(|e| e.inward[0] * f.glass.n[0] + e.inward[1] * f.glass.n[1] < -0.99).map(|e| {
            let d = [0, 1].map(|k| at[k] - e.from[k]);
            (*e, d[0] * e.way[0] + d[1] * e.way[1], d[0] * e.inward[0] + d[1] * e.inward[1])
        }).filter(|(e, t, _)| (0.0..e.long).contains(t)).min_by(|a, b| a.2.abs().total_cmp(&b.2.abs())).unwrap();
        (e, t, o, *f)
    }).collect()
}

/// The shops at the foot of a tower were glass from post to post: nobody could go in, and on a hill their floors were up to
/// two metres over the pavement or under it. Each has a door, open, with a floor behind it no more than a step from the
/// street, and something in the shop for whoever looks in.
#[test]
fn a_shop_at_the_foot_of_a_tower_is_walked_into_and_is_not_empty() {
    let (mut met, mut shut) = (0, 0);
    for (style, variant, site) in all().chain(blocks()) {
        let h = make(&site);
        for (e, mid, o, f) in fronts_on(&site, &h) {
            let half = (f.glass.to[0] - f.glass.from[0]).hypot(f.glass.to[1] - f.glass.from[1]) * 0.5;
            let floor = f.glass.y[0];
            let at = |t: f32, d: f32| { let p = e.at(t); [0, 1].map(|k| (p[k] + e.inward[k] * (o + d)) / Q + h.origin[k]) };
            let kind = |t: f32, d: f32, y: f32| { let p = at(t, d); h.kind_at((p[0], p[1]), (floor + y) / Q, 0.1) };
            // From the pavement to an arm's length inside, with head room, on a floor.
            let through = |t: f32| (-2..12).all(|d| (2..18).all(|y| kind(t, d as f32 * 4.0, y as f32 * 4.0 + 2.0) == 0));
            let held = |t: f32| (5..12).all(|d| kind(t, d as f32 * 4.0, -2.0) != 0);
            let ways: Vec<f32> = (-(half as i32)..half as i32).step_by(4).map(|t| mid + t as f32).filter(|&t| through(t) && held(t)).collect();
            let name = format!("{style:?} {variant}: a front of {:.1} m that looks {:?}", half * 2.0 / Q, f.glass.n);
            met += 1;
            let goods = (-(half as i32) - 12..half as i32 + 12).step_by(4).flat_map(|t| (4..60).map(move |d| (t, d)))
                .filter(|&(t, d)| (2..18).any(|y| h.light_built({ let p = at(mid + t as f32, d as f32 * 4.0); (p[0], p[1]) }, (floor + y as f32 * 4.0) / Q) != 0)).count();
            assert!(goods > 25, "{name} is empty: {goods}");
            // (Where the building's corner is too sharp for a room there is a window, and so there is on a corner shop's other street.)
            if ways.len() < 6 {
                shut += 1;
                continue;
            }
            let door = ways[ways.len() / 2];
            // (In a walk under the building the floor is one from post to post.)
            let step = floor - e.ground_at(door);
            assert!(step.abs() <= if o < 20.0 { 8.0 } else { 20.0 }, "{name}: {step} from the pavement");
        }
    }
    assert!(met > 200 && shut * 5 < met, "{shut} of {met} fronts have no door");
}

/// Two shops wanted the corner of a building, each as deep as the other was wide, so neither had it and both were dark. One
/// room looks out on both streets: from the pavement of each, what is in it is seen, and there is no wall in between.
#[test]
fn a_shop_at_a_corner_looks_out_on_both_streets() {
    let mut met = 0;
    for (_, _, site) in blocks() {
        let h = make(&site);
        let edges = site.form.as_ref().unwrap().rings[0].edges();
        for (i, e) in edges.iter().enumerate() {
            // Down the diagonal from the corner: floor and air, past where a wall of either shop would be.
            let last = edges[(i + 3) % 4];
            let y = (e.ground[0].max(0.0) + 60.0) / Q;
            let clear = (4..9).all(|k| {
                let d = 112.0 + k as f32 * 6.0;
                let at = [0, 1].map(|n| (e.from[n] + (e.inward[n] + last.inward[n]) * d) / Q + h.origin[n]);
                h.kind_at((at[0], at[1]), y + 0.9, 0.1) == 0
            });
            met += usize::from(clear);
        }
    }
    assert!(met * 10 > blocks().count() * 4 * 8, "{met} corners are open to both streets");
}

/// Where a tower stands on posts, the shops' names were on their glass a walk's width behind these, and most of each was
/// hidden from the street. A name hangs out in front of whatever holds the building up, over the heads of who walks under.
#[test]
fn a_shops_name_is_not_behind_the_posts() {
    let (mut walks, mut met) = (0, 0);
    for (style, variant, site) in all().chain(blocks()) {
        let h = make(&site);
        for (e, _, o, f) in fronts_on(&site, &h) {
            let Some([a, y, w]) = f.board else { continue };
            met += 1;
            walks += usize::from(o > 20.0);
            let t = (a - e.from[0]) * e.way[0] + (w - e.from[1]) * e.way[1];
            assert!(y - 16.0 - f.glass.y[0] >= 88.0, "{style:?} {variant}: a name {} over the floor", y - f.glass.y[0]);
            for d in 1..16 {
                for off in [-30.0, 0.0, 30.0] {
                    let (p, out) = (e.at(t + off), (a - e.from[0]) * e.inward[0] + (w - e.from[1]) * e.inward[1] - 4.0 * d as f32);
                    let at = [0, 1].map(|k| (p[k] + e.inward[k] * out) / Q + h.origin[k]);
                    assert_eq!(h.kind_at((at[0], at[1]), (y - 6.0) / Q, 0.1), 0, "{style:?} {variant}: {d} before a name on a front {o} in");
                }
            }
        }
    }
    assert!(met > 60 && walks > 5, "{met} names, {walks} of them over a walk");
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
            // Its street storey is more wall than glass, and somewhere in it a door stands back in its porch. (That of a
            // workshop is of steel, and in the wall.)
            let (mut glass, mut wall, mut deepest) = (0, 0, 0);
            for t in (4..600).step_by(4) {
                let met = (0..12).map(|n| (n, h.kind_at((t as f32 / Q + h.origin[0], n as f32 * 0.1 + 0.05 + h.origin[1]), 2.1, 0.1))).find(|&(_, k)| k != 0);
                *(if met.is_some_and(|(_, k)| is_window(k)) { &mut glass } else { &mut wall }) += 1;
                deepest = deepest.max(met.map_or(12, |(n, _)| n));
            }
            let least = if style == HouseStyle::Works { 1 } else { 6 };
            assert!((least..12).contains(&deepest), "{style:?} {trade:?} has no door: {deepest}");
            // (A ribbon window is as long as the wall beside it.)
            assert!(wall * 4 > glass * 3, "{style:?} {trade:?}: {glass} of glass, {wall} of wall");
        }
    }
}

/// SoMa was a street of blank walls with a door each: a front of 25 feet was one bay, and no van got into most of the wider.
#[test]
fn a_workshop_takes_a_van_and_has_a_window_beside_its_door() {
    for wide in [305i16, 400, 600, 900] {
        let (mut vans, mut seen) = (0, 0);
        for seed in 0..40 {
            let mut site = low(HouseStyle::Works, HouseTrade::Garages, false);
            site.seed = seed;
            site.width = wide;
            let ring = Ring::new(vec![outline(&[[0, 0], [wide, 0], [wide, 600], [0, 600]], &[0, 400, 400, 400])]).unwrap();
            site.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 60 }]).map(Into::into);
            let h = make(&site);
            vans += usize::from(!h.garage_sills.is_empty());
            seen += usize::from(!h.garage_sills.is_empty() || h.solids.iter().any(|s| is_window(s.kind) && s.hi[0] - s.lo[0] > 40));
        }
        assert!(vans >= 25, "{wide}: a van gets into {vans} of 40");
        assert!(seen == 40, "{wide}: {} of 40 are a wall with a door", 40 - seen);
    }
}

/// A column a moulding only comes into with its edge was not the building's own where two more of them reached over it.
#[test]
fn what_a_column_has_in_quarters_it_has_a_building_for() {
    let (mut near, mut quarters) = (Vec::new(), Box::new([[0; 256]; 16]));
    let axis = [std::f32::consts::FRAC_1_SQRT_2; 2];
    let mut met = 0;
    for style in HOMES.into_iter().chain([HouseStyle::Works]) {
        let h = make(&low(style, HouseTrade::Garages, false));
        let r = h.reach();
        for past in [0.01, 0.03, 0.05, 0.065] {
            let along = |from: f32, to: f32| (0..((to - from) / 0.071) as u16).map(move |i| f32::from(i).mul_add(0.071, from));
            let sides = along(r[0], r[3]).flat_map(|u| [(u, r[2] - past), (u, r[5] + past)]);
            for (u, w) in sides.chain(along(r[2], r[5]).flat_map(|w| [(r[0] - past, w), (r[3] + past, w)])) {
                if h.quarters((u, w), axis, 0.0, 0.1, &mut near, &mut quarters) != 0 && quarters.iter().any(|c| c.iter().any(|&k| k != 0)) {
                    met += 1;
                    assert!(store::house_column_presence(&h, u, w, 0.1) != 0, "{style:?}: nothing is known of {u} {w}");
                }
            }
        }
    }
    assert!(met > 100, "{met}");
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

/// The digesters of Bayview were sheds with sash windows all round, and from afar rings of teeth.
#[test]
fn a_round_works_is_a_tank() {
    for (sides, round) in [(24usize, true), (4, false)] {
        let mut site = tower(HouseStyle::Works, 1);
        let ring: Vec<Corner> = (0..sides).map(|i| {
            let (s, c) = (std::f32::consts::TAU * (i as f32 + 0.5) / sides as f32).sin_cos();
            Corner { at: [(640.0 + 620.0 * c) as i16, (640.0 + 620.0 * s) as i16], ground: 0, blind: 0, street: false }
        }).collect();
        site.form = Form::new(Look::default(), vec![Ring::new(vec![ring]).unwrap()], vec![Volume { ring: 0, usage: Use::Rooms, top: 65 }]).map(Into::into);
        let h = make(&site);
        let glass = h.solids.iter().filter(|s| is_window(s.kind)).count();
        assert_eq!(glass == 0, round, "{sides} sides: {glass} panes");
    }
}

/// Bayview's clarifiers were houses with windows in a wall half a metre thick: twenty rings of dark teeth.
#[test]
fn an_outline_too_thin_to_stand_in_is_a_wall() {
    let circle = |r: f32, back: bool| -> Vec<Corner> {
        let mut ring: Vec<Corner> = (0..30).map(|i| {
            let (s, c) = (std::f32::consts::TAU * (i as f32 + 0.5) / 30.0).sin_cos();
            Corner { at: [(800.0 + r * c) as i16, (800.0 + r * s) as i16], ground: 0, blind: 0, street: false }
        }).collect();
        if back {
            // The bridge to its middle is of one outline with it.
            let (side, end) = ([ring[14].at[0], 824], [800, 824]);
            ring.splice(15..15, [side, end, [800, 776], [side[0], 776]].map(|at| Corner { at, ..ring[0] }));
            ring.reverse();
        }
        ring
    };
    for style in STYLES {
        let mut site = tower(style, 1);
        site.form = Form::new(Look::default(), vec![Ring::new(vec![circle(780.0, false), circle(760.0, true)]).unwrap()],
            vec![Volume { ring: 0, usage: Use::Rooms, top: 30 }]).map(Into::into);
        let h = make(&site);
        assert!(h.solids.iter().all(|s| !is_window(s.kind)), "{style:?}: a window in half a metre of wall");
        let at = |a: f32, y: f32, o: f32, s: f32| h.kind_at((a / Q + h.origin[0], o / Q + h.origin[1]), y / Q, s);
        for s in [0.1, 0.2, 0.4, 0.8] {
            // Seen from above, all round, whichever cells it falls in.
            let round = (0..360).filter(|&i| {
                let (y, x) = (i as f32).to_radians().sin_cos();
                (740..784).step_by(4).any(|r| {
                    let [a, o] = [800.0 + r as f32 * x, 800.0 + r as f32 * y].map(|v| ((v / Q / s).floor() + 0.5) * s * Q);
                    material(at(a, 100.0, o, s)) == CONCRETE
                })
            }).count();
            assert_eq!(round, 360, "{style:?}: gaps in the wall in cells of {s}");
            assert_eq!(material(at(800.0, 40.0, 400.0, s)), WATER, "{style:?}: a dry basin in cells of {s}");
        }
    }
}

/// In cells of 80 cm a window took the coat of every cell it came into, the darker field over each floor with them, and a
/// tower of glass was one blank sheet from 115 m. Each storey shows its band of darker glass in cells of every size.
#[test]
fn a_skin_of_glass_shows_its_storeys_from_afar() {
    for variant in 1..4u8 {
        let site = tower(HouseStyle::GlassCurtain, variant);
        let h = make(&site);
        assert_ne!(h.glass, h.board);
        for s in [0.2f32, 0.4, 0.8, 1.6] {
            let mut uprights = 0;
            let across = (900.0 / (s * Q)) as i32;
            let n = ((18.0 / s) as usize).min(64);
            let mut bands = Vec::new();
            for i in 0..across {
                let mut rows = [None; 64];
                h.coats(((300.0 / Q + i as f32 * s) + h.origin[0], 0.5 * s + h.origin[1]), 12.0, s, &mut rows);
                let dark: Vec<bool> = rows[..n].iter().map(|r| r.is_some_and(|(c, _)| c == h.board)).collect();
                if dark.iter().all(|&d| d) {
                    uprights += 1;
                } else {
                    bands.push((1..dark.len()).filter(|&k| dark[k] && !dark[k - 1]).count());
                }
            }
            // (Storeys are 4 m here: a band to each, less one that the span may begin in.)
            let want = ((n as f32 * s) / 4.0) as usize - 1;
            assert!(bands.iter().all(|&b| b >= want), "variant {variant} in cells of {s}: {bands:?} bands where {want} storeys are");
            assert!(uprights * 3 <= across, "variant {variant} in cells of {s}: {uprights} of {across} columns are uprights");
            // (Its thin uprights are the page's to draw there: `the_page_draws_the_lines_of_a_front_where_they_stand`.)
            if s == 0.4 {
                assert_eq!(uprights, 0, "variant {variant} in cells of {s} has uprights a whole cell wide");
            }
        }
    }
}

/// The world's cells are no finer from afar than the uprights of a front, and a wall that lies at half a right angle to their
/// grid shows only every other row of them: three in ten uprights of the towers south of Market Street were missing. Looked at
/// square on, from any bearing and in cells of any size, they stand as evenly as the cells let them.
#[test]
fn no_upright_of_a_front_is_missing_from_afar() {
    let mut told = 0;
    for (style, variant, mut site) in blocks() {
        let d = towers::design(&site, &site.form.as_ref().unwrap().look);
        let Some((.., k)) = d.shaft.fin else { continue };
        for degrees in [0.0f32, 9.4, 30.0, -45.0] {
            site.turn = (degrees.to_radians() * 1e6) as i32;
            let h = make(&site);
            let (sin, cos) = (degrees.to_radians().sin(), degrees.to_radians().cos());
            for s in [0.2f32, 0.4, 0.8, 1.6] {
                // (Near by its piers and the bars of its windows are seen for themselves, and may be of the same stuff.)
                if s < 0.3 && [d.frame, d.body].contains(&k) { continue; }
                // The first cell met by a ray straight at the front, 80 m up.
                let mid = (80.0 / s).floor() * s + 0.5 * s;
                let seen = |a: f32| (0..80).find_map(|i| {
                    let o = i as f32 * 0.1 * s - 3.0 * s;
                    let world = [a * cos - o * sin, a * sin + o * cos].map(|v| ((v / s).floor() + 0.5) * s);
                    let at = (world[0] * cos + world[1] * sin + h.origin[0], world[1] * cos - world[0] * sin + h.origin[1]);
                    Some(h.kind_at(at, mid, s)).filter(|k| *k != 0)
                });
                let (from, step) = (2.0f32, 0.02f32);
                let line: Vec<bool> = (0..((35.0 - 2.0 * from) / step) as usize).map(|i| seen(from + i as f32 * step) == Some(k)).collect();
                let mut starts: Vec<usize> = (1..line.len()).filter(|&i| line[i] && !line[i - 1]).collect();
                // (Of one upright two cells may be seen with a glimpse of the wall between them.)
                starts.dedup_by(|b, a| ((*b - *a) as f32 * step) < 0.45 * f32::from(d.bay) / Q);
                if starts.len() < 3 { continue; }
                let mut gaps: Vec<f32> = starts.windows(2).map(|w| (w[1] - w[0]) as f32 * step).collect();
                gaps.sort_by(f32::total_cmp);
                // (Two uprights and the bay between them are told in whole cells: half as far again is as even as those are.)
                let (most, usual) = (gaps[gaps.len() - 1], gaps[gaps.len() / 2]);
                assert!(most <= usual * 1.6, "{style:?} {variant} at {degrees} degrees in cells of {s}: {most} m without an upright where one stands every {usual}");
                told += 1;
            }
        }
    }
    assert!(told > 20, "{told} fronts looked at");
}

/// In great cells a pier of 65 cm and a fin of 30 were 80 cm wide, and a tower turned paler wherever its cells grew: the page is told
/// where each of them stands and how wide it is, and it has to be where the building has it.
#[test]
fn the_page_knows_where_the_uprights_of_a_front_stand() {
    let mut told = 0;
    for (style, variant, site) in blocks() {
        let h = make(&site);
        let bars = general::Bars::of(&site).expect("a tower of rooms has a rhythm");
        let Some(code) = bars.code([0.0, 0.0], [1400.0, 0.0], false) else { panic!("{style:?} {variant}: no uprights on its front") };
        assert!(code <= -4.0 && code.trunc() == code && code > -16_777_216.0, "{code} is no whole number an f32 holds");
        let code = -code as u32 - 4;
        let (first, bay, wide) = ((code >> 2 & 255) as f32 / 256.0, (code >> 10 & 511) as f32 * 2.0, (code >> 19) as f32 * 2.0);
        // On a storey half way up, at the height with the most window in it.
        let row = |y: f32| (0..1400).map(|t| is_window(h.kind_at((t as f32 / Q + h.origin[0], 0.13 + h.origin[1]), y, 0.1))).collect::<Vec<_>>();
        let best = (0..40).map(|k| row(80.05 + k as f32 * 0.1)).max_by_key(|r| r.iter().filter(|w| **w).count()).unwrap();
        if best.iter().filter(|w| **w).count() < 300 { continue; }
        let (mut on, mut all) = (0, 0);
        for k in -40..40 {
            // (Told from the wall's middle, against the way it runs.)
            let mid = 700.0 - (first + k as f32) * bay;
            if mid < 60.0 || mid > 1340.0 { continue; }
            all += 1;
            on += i32::from(!best[mid.round() as usize]);
            // (Windows may go in pairs, with a post between them half a bay on.)
            let between = &best[(mid - bay * 0.75) as usize..(mid - bay * 0.25) as usize];
            assert!(between.iter().filter(|w| **w).count() * 2 > between.len(), "{style:?} {variant}: little window between two uprights");
        }
        assert!(all > 2 && on == all, "{style:?} {variant}: {on} of {all} uprights stand where they are told, {bay} apart and {wide} wide");
        told += 1;
    }
    assert!(told >= 10, "{told} fronts looked at");
}

/// A fin of 8 cm is 20 cm wide in cells of 20 and gone in cells of 40: a tower's front changed at every step away from it. The page
/// draws such lines itself, at any distance, and draws them where near by they are cells: fins, posts, and the frames of windows.
#[test]
fn the_page_draws_the_lines_of_a_front_where_they_stand() {
    let (mut fins, mut frames) = (0, 0);
    for (style, variant, site) in blocks() {
        let d = towers::design(&site, &site.form.as_ref().unwrap().look);
        let h = make(&site);
        let bars = general::Bars::of(&site).expect("a tower of rooms has a rhythm");
        let lines = bars.told(0);
        assert_eq!(lines.is_some(), d.lined(), "{style:?} {variant}");
        let Some([kinds, shape, storey, first, tall, _]) = lines else { continue };
        assert!([kinds, shape, storey].iter().all(|v| v.trunc() == *v && *v < 16_777_216.0), "{style:?} {variant}: no whole numbers an f32 holds");
        let [kinds, shape, storey] = [kinds, shape, storey].map(|v| v as u32);
        let kind_of = |v: u32| ((v & 15) | (v >> 4 & 255) << 8) as Kind;
        let (post, bar) = (kind_of(kinds & 4095), kind_of(kinds >> 12));
        let bays = -bars.code([0.0, 0.0], [1400.0, 0.0], false).unwrap() as u32 - 4;
        let (phase, bay) = ((bays >> 2 & 255) as f32 / 256.0, (bays >> 10 & 511) as f32 * 2.0);
        // The first cell met by a look straight at the front (quarter cells along, metres up).
        let seen = |t: f32, y: f32| (-24..12).map(|o| (o as f32 + 0.5) / Q).find_map(|o| {
            Some(h.kind_at((t / Q + h.origin[0], o + h.origin[1]), y, 0.025)).filter(|k| *k != 0).map(|k| (k, o * Q))
        });
        let (wide, out) = ((shape & 31) as f32, (shape >> 5 & 31) as f32);
        let floor = (first + tall * 14.0) * 0.1;
        for k in -8..8 {
            let mid = 700.0 - (phase + k as f32) * bay;
            if !(60.0..1340.0).contains(&mid) { continue; }
            if wide > 0.0 {
                let (k, o) = seen(mid, floor + 1.7).expect("a front");
                assert_eq!((k, (o + out).abs() <= 1.0), (post, true), "{style:?} {variant}: a fin {out} out is {k:#x} at {o}");
                for side in [-1.0, 1.0] {
                    assert!(seen(mid + side * (wide * 0.5 + 1.0), floor + 1.7).is_none_or(|(_, o)| o > 1.0 - out), "{style:?} {variant}: a fin wider than {wide}");
                }
                fins += 1;
            }
            if storey & 1 << 17 != 0 {
                // Under the window's glass and over it, a quarter of the way to the first bar.
                let (sill, head, sash) = ((storey & 127) as f32, (storey >> 7 & 127) as f32, (shape >> 22 & 3) as f32);
                let (pier, count) = ((shape >> 16 & 63) as f32, (shape >> 10 & 7) as f32);
                let at = mid - pier * 0.5 - (bay - pier) / (count + 1.0) * 0.5;
                for y in [sill + sash * 0.5, tall * 4.0 - head - sash * 0.5] {
                    let (k, _) = seen(at, floor + y / Q).expect("a front");
                    assert_eq!(k, bar, "{style:?} {variant}: no frame {y} over a floor");
                    frames += 1;
                }
            }
        }
    }
    assert!(fins > 20 && frames > 20, "{fins} fins and {frames} frames looked at");
}

/// The dark behind the windows went 3 m into a building, and through the first upright round the corner: of the fin next to a
/// tower's edge only its floors were left, a dashed line down the whole of it.
#[test]
fn the_first_upright_round_a_corner_is_whole_in_great_cells() {
    let mut told = 0;
    // (Bays of 2.6 m: the first upright stands within 3 m of the corner.)
    for (style, variant, mut site) in blocks() {
        let mut form = site.form.as_deref().unwrap().clone();
        form.look.bay = 260;
        site.form = Some(form.into());
        let h = make(&site);
        let Some(code) = general::Bars::of(&site).and_then(|bars| bars.code([0.0, 0.0], [1400.0, 0.0], false)) else { continue };
        let code = -code as u32 - 4;
        let (first, bay) = ((code >> 2 & 255) as f32 / 256.0, (code >> 10 & 511) as f32 * 2.0);
        for s in [0.4f32, 0.8] {
            // At the line of each upright, as far in as it goes: 80 m up to 92.
            let whole = |k: i32| {
                let mid = 700.0 - (first + k as f32) * bay;
                let mut rows = (0..24).flat_map(|i| [0.05, 0.7, 1.4].map(|o| (80.0 + i as f32 * 0.5, o * s)));
                (mid > bay * 0.75 && mid < 1400.0 - bay * 0.75)
                    .then(|| rows.all(|(y, o)| !is_window(h.kind_at((mid / Q + h.origin[0], o + h.origin[1]), y, s))))
            };
            let all: Vec<bool> = (-40..40).filter_map(whole).collect();
            let on = all.iter().filter(|w| **w).count();
            // (Where bays are too narrow for an upright each there are none, or every third: those are not told of.)
            if all.len() < 3 || on * 3 < all.len() * 2 { continue; }
            assert_eq!(on, all.len(), "{style:?} {variant} in cells of {s}: {all:?}");
            told += 1;
        }
    }
    assert!(told > 10, "{told} fronts looked at");
}

/// Regression for #3104 (Vermont St, sf/2101_2848): when a building's longest street front sits downhill
/// and a sloped side street climbs much higher (2.8..3.6 m above foot), uphill storefront bays must clear
/// the local uphill sidewalk surface (bare-earth ground + 2-cell / 8 q pavement kerb top) with a full
/// stall riser/kickplate and walkable doorway headroom while keeping the building's floor datum and
/// styled 2nd-floor windows intact.
#[test]
fn sloped_side_street_storefronts_clear_uphill_sidewalk() {
    let mut site = super::tests::corner();
    site.style = HouseStyle::SteppedMasonry as u8;
    site.trade = HouseTrade::Lobby as u8;
    site.seed = 3_457_482_746;
    let ring = Ring::new(vec![vec![
        Corner { at: [4155, 1264], ground: 20, blind: 0, street: false },
        Corner { at: [1, 1264], ground: 360, blind: 0, street: true },
        Corner { at: [0, 124], ground: 282, blind: 0, street: false },
        Corner { at: [574, 124], ground: 279, blind: 0, street: true },
        Corner { at: [576, 0], ground: 206, blind: 0, street: true },
        Corner { at: [4302, 0], ground: -1, blind: 0, street: true },
        Corner { at: [4299, 891], ground: 37, blind: 0, street: true },
        Corner { at: [4154, 891], ground: 40, blind: 0, street: true },
    ]])
    .expect("valid Vermont St outer ring");
    site.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 243 }]).map(Into::into);
    let h = make(&site);
    assert_eq!(h.glass_from, 252, "building-wide floor datum must not shift off the downhill front");
    assert_eq!(h.fronts.len(), 26, "Vermont St building must keep all 26 storefronts");
    assert!(
        h.fronts.iter().all(|f| f.board.is_some()),
        "every storefront on Vermont St building 168990 must keep its fascia signboard ({}/{})",
        h.fronts.iter().filter(|f| f.board.is_some()).count(),
        h.fronts.len()
    );
    let fascia_fittings: Vec<_> = h.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia).collect();
    assert_eq!(
        fascia_fittings.len(),
        h.fronts.len(),
        "every Vermont St storefront must emit a Fascia fitting"
    );
    let mut uphill_fronts = 0usize;
    for (e, mid, o, f) in fronts_on(&site, &h) {
        // Focus on the uphill Vermont St edge (ground 282..360 cm = 112.8..144 q).
        if e.ground[0].max(e.ground[1]) < 120.0 {
            continue;
        }
        uphill_fronts += 1;
        assert!(f.board.is_some(), "uphill Vermont St storefront at mid={mid:.1} must retain its signboard");
        let mid_pt = e.at(mid);
        let fas = fascia_fittings
            .iter()
            .min_by(|a, b| {
                let da = (a.at[0] - mid_pt[0]).hypot(a.at[2] - mid_pt[1]);
                let db = (b.at[0] - mid_pt[0]).hypot(b.at[2] - mid_pt[1]);
                da.total_cmp(&db)
            })
            .expect("matching uphill fascia fitting");
        assert!(
            fas.at[1] <= f32::from(h.glass_from),
            "uphill signboard top {:.1} q must stay beneath 2nd-floor datum {} q",
            fas.at[1],
            h.glass_from
        );
        // Signboard face must sit clear of the projecting stone belt course (air in front, solid behind).
        let board_mid_y = (fas.at[1] - f32::from(fas.size[1]) * 0.5) / Q;
        let in_front = [(fas.at[0] - e.inward[0] * 3.0) / Q + h.origin[0], (fas.at[2] - e.inward[1] * 3.0) / Q + h.origin[1]];
        let behind = [(fas.at[0] + e.inward[0] * 2.0) / Q + h.origin[0], (fas.at[2] + e.inward[1] * 2.0) / Q + h.origin[1]];
        assert_eq!(
            h.kind_at((in_front[0], in_front[1]), board_mid_y, 0.025),
            0,
            "uphill Vermont St signboard at mid={mid:.1} is buried behind the belt course (at={:?})",
            fas.at
        );
        let back_k = h.kind_at((behind[0], behind[1]), board_mid_y, 0.025);
        assert!(
            back_k != 0 && !is_window(back_k),
            "uphill Vermont St signboard at mid={mid:.1} must be backed by solid fascia/wall, got kind {back_k}"
        );
        let half = (f.glass.to[0] - f.glass.from[0]).hypot(f.glass.to[1] - f.glass.from[1]) * 0.5;
        let bay_high = e.ground_at(mid - half).max(e.ground_at(mid + half));
        // Walkable sidewalk surface sits 2 cells (8 q: bare-earth cell top + 1-cell pavement kerb) over DEM ground.
        let sidewalk_high = bay_high + 8.0;
        let floor = f.glass.y[0];
        let over = f.glass.y[1];
        assert!(
            floor >= bay_high + 1.0 && (sidewalk_high - floor).abs() <= 8.0,
            "storefront floor {floor} q must track uphill sidewalk {sidewalk_high:.1} q (bay_high={bay_high:.1} q)"
        );
        assert!(
            over - floor >= 92.0,
            "uphill storefront headroom {:.1} q < WAY_IN (92 q) at mid={mid:.1}",
            over - floor
        );
        assert!(
            over <= f32::from(h.glass_from - 16),
            "uphill storefront top {over} q must stay beneath the 2nd-floor belt course ({} q)",
            h.glass_from - 16
        );
        // Display window glass must stay at least 20 cm (8 q) above the uphill sidewalk across the entire bay.
        for step in (-(half as i32) + 8..half as i32 - 8).step_by(8) {
            let t = mid + step as f32;
            let p = e.at(t);
            let at = [0, 1].map(|k| (p[k] + e.inward[k] * (o + 7.0)) / Q + h.origin[k]);
            for dy in [4.0, 8.0] {
                let k_at_sw = h.kind_at((at[0], at[1]), (sidewalk_high + dy) / Q, 0.025);
                assert!(
                    !is_window(k_at_sw),
                    "storefront glass dips within {dy:.0} q of uphill sidewalk at t={t:.1} (y={:.1} q, sidewalk={sidewalk_high:.1} q)",
                    sidewalk_high + dy
                );
            }
        }
    }
    assert!(uphill_fronts >= 5, "expected all 5 uphill Vermont St storefront bays, got {uphill_fronts}");
}

/// Regression for #3104 review Blocker 1: raising street floors for the sidewalk kerb must never blank
/// low 1-storey flat (`189732`, 100 q) or sloped (`6854`, 116 q) shop buildings, nor exceed `conservative_reach`
/// (`166775`, 128 q).
#[test]
fn low_flat_and_sloped_shops_keep_openings_and_reach() {
    // House 189732: flat 1-storey building (roof clamped to ground + 100 q, 0 cm relief).
    let mut flat = super::tests::corner();
    flat.style = HouseStyle::SteppedMasonry as u8;
    flat.trade = HouseTrade::Grocery as u8;
    flat.seed = 2_360_484_816;
    let ring = Ring::new(vec![vec![
        Corner { at: [1575, 754], ground: 0, blind: 0, street: false },
        Corner { at: [1523, 1144], ground: 0, blind: 0, street: false },
        Corner { at: [1243, 1137], ground: 0, blind: 0, street: false },
        Corner { at: [1248, 900], ground: 0, blind: 0, street: false },
        Corner { at: [1067, 899], ground: 0, blind: 0, street: false },
        Corner { at: [1075, 502], ground: 0, blind: 0, street: false },
        Corner { at: [819, 503], ground: 0, blind: 0, street: false },
        Corner { at: [817, 563], ground: 0, blind: 0, street: false },
        Corner { at: [201, 566], ground: 0, blind: 0, street: false },
        Corner { at: [212, 348], ground: 0, blind: 0, street: false },
        Corner { at: [15, 352], ground: 0, blind: 0, street: false },
        Corner { at: [0, 0], ground: 0, blind: 0, street: true },
        Corner { at: [1570, 0], ground: 0, blind: 0, street: false },
    ]])
    .expect("valid flat low ring");
    flat.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 10 }]).map(Into::into);
    let h_flat = make(&flat);
    assert_eq!(h_flat.fronts.len(), 9, "flat 100 q building must keep all 9 let storefronts");
    assert!(h_flat.fronts.iter().all(|f| f.board.is_some()), "flat 100 q storefronts must keep their signboards");

    // House 6854: sloped low 1-storey building (116 q high, 0..141 cm relief).
    let mut sloped = super::tests::corner();
    sloped.style = HouseStyle::BrickCommercial as u8;
    sloped.trade = HouseTrade::Grocery as u8;
    sloped.seed = 632_879_323;
    let ring = Ring::new(vec![vec![
        Corner { at: [244, 0], ground: 30, blind: 0, street: true },
        Corner { at: [229, 197], ground: 141, blind: 0, street: true },
        Corner { at: [6, 193], ground: 30, blind: 0, street: true },
        Corner { at: [0, 0], ground: 0, blind: 0, street: true },
    ]])
    .expect("valid sloped low ring");
    sloped.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 29 }]).map(Into::into);
    let h_sloped = make(&sloped);
    assert!(!h_sloped.fronts.is_empty(), "sloped low 116 q building must keep its storefront");

    // House 166775: sloped 128 q building reclaiming frieze room must stay within conservative_reach.
    let mut reach_site = super::tests::corner();
    reach_site.style = HouseStyle::SteppedMasonry as u8;
    reach_site.trade = HouseTrade::Grocery as u8;
    reach_site.seed = 3_139_983_102;
    let ring = Ring::new(vec![vec![
        Corner { at: [88, 424], ground: 10, blind: 0, street: true },
        Corner { at: [91, 339], ground: 17, blind: 0, street: true },
        Corner { at: [142, 338], ground: 18, blind: 0, street: true },
        Corner { at: [143, 239], ground: 29, blind: 0, street: true },
        Corner { at: [0, 247], ground: 0, blind: 0, street: true },
        Corner { at: [0, 0], ground: 20, blind: 0, street: true },
        Corner { at: [392, 0], ground: 80, blind: 0, street: true },
        Corner { at: [389, 338], ground: 60, blind: 0, street: true },
        Corner { at: [719, 337], ground: 100, blind: 0, street: true },
        Corner { at: [711, 442], ground: 94, blind: 59, street: false },
    ]])
    .expect("valid reach ring");
    reach_site.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 32 }]).map(Into::into);
    let h_reach = make(&reach_site);
    let r = h_reach.reach();
    let c = reach_site.conservative_reach(h_reach.origin, super::tuning::HouseTuning::DEFAULT);
    assert!(
        (0..3).all(|k| c[k] <= r[k] + 1e-3 && c[k + 3] >= r[k + 3] - 1e-3),
        "reclaimed low storefronts exceeded conservative_reach: reach={r:?} conservative={c:?}"
    );
}

/// Regression for #3104 review Blocker 2: a steep uphill street behind a downhill facade (`113133`, 21.9 m relief)
/// must not shift the building's floor datum or restyle downhill upper-floor windows into stacked plain bands.
#[test]
fn steep_hillside_does_not_restyle_downhill_upper_storeys() {
    let mut site = super::tests::corner();
    site.style = HouseStyle::SteppedMasonry as u8;
    site.trade = HouseTrade::Lobby as u8;
    site.seed = 4_199_860_607;
    let ring0 = Ring::new(vec![vec![
        Corner { at: [0, 28], ground: 0, blind: 0, street: true },
        Corner { at: [223, 28], ground: 52, blind: 0, street: true },
        Corner { at: [227, 0], ground: 10, blind: 0, street: true },
        Corner { at: [1561, 0], ground: 53, blind: 0, street: true },
        Corner { at: [1569, 26], ground: 47, blind: 0, street: true },
        Corner { at: [1788, 25], ground: 80, blind: 0, street: false },
        Corner { at: [1794, 633], ground: 793, blind: 145, street: false },
        Corner { at: [1800, 1309], ground: 1514, blind: 0, street: false },
        Corner { at: [1801, 1373], ground: 1628, blind: 145, street: false },
        Corner { at: [1805, 1848], ground: 2191, blind: 0, street: false },
        Corner { at: [1444, 1849], ground: 2190, blind: 0, street: false },
        Corner { at: [1424, 1874], ground: 2190, blind: 0, street: false },
        Corner { at: [1006, 1851], ground: 2199, blind: 0, street: false },
        Corner { at: [1006, 2394], ground: 2275, blind: 0, street: false },
        Corner { at: [1391, 2392], ground: 2209, blind: 0, street: false },
        Corner { at: [1392, 2931], ground: 2191, blind: 0, street: true },
        Corner { at: [127, 2934], ground: 2010, blind: 0, street: false },
        Corner { at: [94, 2021], ground: 1866, blind: 0, street: false },
        Corner { at: [9, 2023], ground: 1860, blind: 0, street: false },
        Corner { at: [2, 407], ground: 390, blind: 0, street: false },
    ]])
    .expect("valid steep ring0");
    let ring1 = Ring::new(vec![vec![
        Corner { at: [9, 2023], ground: 1860, blind: 0, street: false },
        Corner { at: [5, 1214], ground: 1011, blind: 0, street: false },
        Corner { at: [1799, 1200], ground: 1137, blind: 145, street: false },
        Corner { at: [1800, 1312], ground: 1526, blind: 0, street: false },
        Corner { at: [1801, 1372], ground: 1627, blind: 145, street: false },
        Corner { at: [1805, 1848], ground: 2191, blind: 0, street: false },
        Corner { at: [1444, 1849], ground: 2190, blind: 0, street: false },
        Corner { at: [1068, 1854], ground: 2214, blind: 0, street: false },
        Corner { at: [1006, 1851], ground: 2199, blind: 0, street: false },
        Corner { at: [1006, 2394], ground: 2257, blind: 0, street: false },
        Corner { at: [1021, 2932], ground: 2160, blind: 0, street: true },
        Corner { at: [127, 2934], ground: 2010, blind: 0, street: false },
        Corner { at: [94, 2021], ground: 1866, blind: 0, street: false },
    ]])
    .expect("valid steep ring1");
    site.form = Form::new(
        Look::default(),
        vec![ring0, ring1],
        vec![Volume { ring: 0, usage: Use::Rooms, top: 132 }, Volume { ring: 1, usage: Use::Rooms, top: 382 }],
    )
    .map(Into::into);
    let h = make(&site);
    assert_eq!(h.glass_from, 232, "downhill floor datum must stay at 232 q, not lift toward the 21.9 m uphill street");
    assert_eq!(h.fronts.len(), 8, "downhill storefronts must remain intact without stacked extra bands");
}

/// Regression for #3104 review Finding 3: a lobby entrance on a sloped street (`23866`, 0.03..0.84 m across
/// the bay) must take its threshold from the pavement at its own door (`mid`) rather than the bay's uphill end.
#[test]
fn sloped_lobby_entrance_sits_at_door_grade() {
    let mut site = super::tests::corner();
    site.style = HouseStyle::Edwardian as u8;
    site.trade = HouseTrade::Grocery as u8;
    site.seed = 4_154_671_067;
    let ring = Ring::new(vec![vec![
        Corner { at: [0, 0], ground: 3, blind: 0, street: true },
        Corner { at: [308, 0], ground: 84, blind: 0, street: false },
        Corner { at: [323, 192], ground: 105, blind: 0, street: false },
        Corner { at: [19, 216], ground: 18, blind: 0, street: false },
    ]])
    .expect("valid sloped entrance ring");
    site.form = Form::new(Look { storeys: 3, ..Look::default() }, vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 37 }]).map(Into::into);
    let h = make(&site);
    let e = site.form.as_ref().unwrap().rings[0].edges()[0];
    let mut walkable = 0usize;
    for t in (8..e.long as i32 - 8).step_by(8).map(|t| t as f32) {
        let sw = e.ground_at(t) + 8.0;
        let kd = |d: f32, y: f32| {
            let p = e.at(t);
            let p = [0, 1].map(|k| (p[k] + e.inward[k] * d) / Q + h.origin[k]);
            h.kind_at((p[0], p[1]), y / Q, 0.05)
        };
        if (0..10).all(|d| (3..17).all(|y| kd(d as f32 * 4.0, sw + y as f32 * 4.0) == 0)) {
            walkable += 1;
        }
    }
    assert!(walkable >= 4, "sloped lobby entrance must remain walkable from door sidewalk grade, got {walkable} columns");
}

/// Regression for #3104 Round 2 review: clamping `cap` to `f.at(top_k + 1) - SLAB` dropped signboards on
/// below-grade (`top_k < 0`) and merged (`top_k >= 1`) storeys (whose `under(top_k)` leaves a 14 q beam) as well
/// as reclaimed fronts whose headers climb into the frieze. Every let storefront must retain a valid fascia
/// signboard beneath the floor/deck above.
#[test]
fn below_grade_and_merged_storefronts_keep_signboards() {
    // 1. Below-grade storefronts (`top_k == -1`, `high <= 130`): front street sits uphill (`ground = 550 cm = 220 q`),
    // while a lower street edge drops below `f.ground - 80 q` (`ground = 200..220 cm = 80..88 q`), opening storey
    // `k = -1` (`over = f.at(0) - SLAB - 14 = 194 q`, `high ~= 102 q <= 130 q`).
    let mut below = super::tests::corner();
    below.style = HouseStyle::PostwarGrid as u8;
    below.trade = HouseTrade::Grocery as u8;
    below.seed = 1_412_239_126;
    let ring = Ring::new(vec![vec![
        Corner { at: [0, 0], ground: 550, blind: 0, street: true },
        Corner { at: [1440, 0], ground: 550, blind: 0, street: true },
        Corner { at: [1420, 900], ground: 220, blind: 0, street: true },
        Corner { at: [20, 900], ground: 200, blind: 0, street: true },
    ]])
    .expect("valid below-grade ring");
    below.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 180 }]).map(Into::into);
    let h_below = make(&below);
    let below_fronts: Vec<_> = fronts_on(&below, &h_below)
        .into_iter()
        .filter(|(_, _, _, f)| f.glass.y[1] < f32::from(h_below.glass_from) - 160.0 && f.glass.y[1] - f.glass.y[0] <= 130.0)
        .collect();
    assert!(!below_fronts.is_empty(), "expected below-grade storefronts with high <= 130 q");
    for (_, _, _, f) in &below_fronts {
        assert!(
            f.board.is_some(),
            "below-grade storefront y={:.0}..{:.0} lost its fascia signboard",
            f.glass.y[0],
            f.glass.y[1]
        );
    }
    assert_eq!(
        h_below.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia).count(),
        h_below.fronts.len(),
        "every storefront on below-grade sloped building must emit a Fascia fitting"
    );

    // 2. Merged uphill storeys (`top_k >= 1`, `high <= 130`): front street is downhill (`ground = 0`), while the
    // uphill street climbs to `510..550 cm` (`204..220 q`) so `first` advances to `2` (`f.at(2) = 350 q`,
    // `under(1) = 324 q`, `high ~= 100 q <= 130 q`).
    let mut merged = super::tests::corner();
    merged.style = HouseStyle::SteppedMasonry as u8;
    merged.trade = HouseTrade::Lobby as u8;
    merged.seed = 2_080_948_962;
    let ring = Ring::new(vec![vec![
        Corner { at: [0, 0], ground: 0, blind: 0, street: true },
        Corner { at: [1440, 0], ground: 0, blind: 0, street: true },
        Corner { at: [1420, 900], ground: 550, blind: 0, street: true },
        Corner { at: [20, 900], ground: 510, blind: 0, street: true },
    ]])
    .expect("valid merged-storey ring");
    merged.form = Form::new(Look::default(), vec![ring], vec![Volume { ring: 0, usage: Use::Rooms, top: 260 }]).map(Into::into);
    let h_merged = make(&merged);
    let merged_fronts: Vec<_> = fronts_on(&merged, &h_merged)
        .into_iter()
        .filter(|(_, _, _, f)| f.glass.y[1] > f32::from(h_merged.glass_from) && f.glass.y[1] - f.glass.y[0] <= 130.0)
        .collect();
    assert!(!merged_fronts.is_empty(), "expected merged uphill storefronts with high <= 130 q");
    for (_, _, _, f) in &merged_fronts {
        assert!(
            f.board.is_some(),
            "merged uphill storefront y={:.0}..{:.0} lost its fascia signboard",
            f.glass.y[0],
            f.glass.y[1]
        );
    }
    assert_eq!(
        h_merged.fittings.iter().filter(|f| f.sort == crate::fittings::Sort::Fascia).count(),
        h_merged.fronts.len(),
        "every storefront on merged-storey sloped building must emit a Fascia fitting"
    );
}
