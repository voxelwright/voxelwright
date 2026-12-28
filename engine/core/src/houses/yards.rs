//! What a plain house shows to the yards: its back, and a flank that stands free. Nobody designed these walls. They have
//! windows where the rooms want them, a door, and the wooden stairs most flats of this city have up the back.

use super::build::Builder;
use super::common::{Plan, window_centers_in};
use super::fittings::*;
use super::record::*;
use super::*;
use crate::kinds::*;

/// The stairs: how far they stand out, how wide they are, and the platform at each door.
const OUT: i16 = 52;
const STAIRS: i16 = 190;
const PLATFORM: i16 = 60;
/// The highest one flight of them climbs.
const CLIMB: i16 = 8;

/// The cladding of a wall on the yard: the front's paint goes round the house, or the cheap one was used.
pub fn skin(p: &Paint, site: &Site) -> Kind {
    let mat = material(p.body);
    if mat == BRICK || site.choice(610) < 0.55 {
        return p.body;
    }
    let plain = [grey(2), grey(3), colour(3, 1), colour(2, 1), colour(3, 2), WHITE];
    kind(mat, plain[(site.choice(611) * plain.len() as f32) as usize % plain.len()])
}

/// The windows, doors and stairs of every side that looks on a yard.
pub fn sides(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site) {
    let (w, d) = (plan.w, plan.d);
    for (side, at, turn, long, street) in [(BACK, (w, d), 4, w, plan.back_street), (LEFT, (0, d), 6, d, plan.corner), (RIGHT, (w, 0), 2, d, plan.right_street)] {
        if !street && plan.yard_on(side) && plan.gable.is_none_or(|_| side == BACK) {
            b.at(f32::from(at.0), 0.0, f32::from(at.1), turn, |b| wall(b, p, plan, site, side, long));
        }
    }
}

/// The ground along a wall of the yard: from `a - half` to `a + half` of its own frame, lowest and highest.
fn grade(site: &Site, side: usize, long: i16, a: i16, half: i16) -> [i16; 2] {
    let t = if side == RIGHT { a } else { long - a };
    let [low, high] = site.opening_grade(side, t, half);
    [low.floor() as i16, high.ceil() as i16]
}

fn wall(b: &mut Builder, p: &Paint, plan: &Plan, site: &Site, side: usize, long: i16) {
    let say = |what: usize| site.choice(620 + (side * 64 + what) as u32);
    let upper = &plan.floors[..plan.floors.len() - 1];
    let first = plan.first();
    let home = site.house_style() != HouseStyle::BrickCommercial;
    let stairs = (side == BACK && home && !upper.is_empty() && long >= STAIRS + 40 && say(0) < 0.75)
        .then(|| if say(1) < 0.5 { 10 } else { long - STAIRS - 10 })
        .filter(|&a| (40..=260).contains(&(first - grade(site, side, long, a + STAIRS / 2, STAIRS / 2)[0])));
    let door = stairs.map(|a| a + PLATFORM / 2);
    let leaf = yard_door(b, p);
    let every = if side == BACK { 118 + (say(2) * 40.0) as i16 } else { 170 + (say(2) * 60.0) as i16 };
    let columns: Vec<i16> = window_centers_in(8, long - 8, every).into_iter().filter(|&a| door.is_none_or(|d| (a - d).abs() >= 46)).collect();
    // Everything over one another has one plumbing: a column is of bathrooms, or of bedrooms and kitchens.
    for (k, &a) in columns.iter().enumerate() {
        let (w, h, sill) = if say(8 + k) < 0.28 { (22, 38, 50) } else if say(24 + k) < 0.5 { (36, 60, 30) } else { (30, 54, 34) };
        let [_, high] = grade(site, side, long, a, w / 2 + 6);
        for (n, &floor) in upper.iter().enumerate() {
            let y = floor + sill;
            if y >= high + 14 && y + h + 14 <= plan.floors[n + 1] {
                let part = pane(b, p, site, w, h, (n + 3 * k) as u8);
                b.stand(part, f32::from(a), f32::from(y), 0.0, 0, false);
            }
        }
        // The street storey has what fits between the yard and the floor over it.
        let y = first - 26 - h;
        if y >= high + 22 {
            let part = pane(b, p, site, w, h, 9 + k as u8);
            b.stand(part, f32::from(a), f32::from(y), 0.0, 0, false);
        }
    }
    // A door to the yard is by the stairs, or beside a window.
    let at_grade = door.or_else(|| (say(3) < 0.8).then(|| columns.get(1).or(columns.first()).map_or(long / 2, |a| a + 44))).filter(|a| (24..long - 24).contains(a));
    if let Some(a) = at_grade {
        let [_, high] = grade(site, side, long, a, 20);
        if first - high >= 100 {
            b.stand(leaf, f32::from(a), f32::from(high), 0.0, 0, false);
        }
    }
    if let Some(a) = stairs {
        for &floor in upper {
            b.stand(leaf, f32::from(a + PLATFORM / 2), f32::from(floor), 0.0, 0, false);
        }
        let grade = grade(site, side, long, a + STAIRS / 2, STAIRS / 2)[0];
        b.at(f32::from(a), 0.0, 0.0, 0, |b| back_stairs(b, site, upper, grade));
    }
    let [low, _] = grade(site, side, long, long - 10, 8);
    b.put(Solid::new(p.shade, [long - 9, long - 6], [low, plan.roof()], [-3, 0]).fine().seen(NEAR));
}

/// The window of a room at the back is of the house's age, without the dress of the front.
fn pane(b: &mut Builder, p: &Paint, site: &Site, w: i16, h: i16, dress: u8) -> u16 {
    match site.house_style() {
        HouseStyle::StuccoApartment | HouseStyle::ModernFlat | HouseStyle::BrickCommercial => recessed_sash_window(b, p, w, h, false, dress),
        _ => window(b, p, w, h, dress),
    }
}

/// A plain door with a light in it, shut.
fn yard_door(b: &mut Builder, p: &Paint) -> u16 {
    let p = *p;
    b.part(format!("yard door {} {}", p.trim, p.door), |b| {
        b.cut([-17, 17], [0, 82], [-1, 4]);
        for a in [[-21, -17], [17, 21]] {
            b.put(Solid::new(p.trim, a, [0, 86], [-2, 1]).fine().seen(NEAR));
        }
        b.put(Solid::new(p.trim, [-21, 21], [82, 87], [-3, 1]).fine().seen(NEAR));
        b.put(Solid::new(p.door, [-17, 17], [0, 82], [2, WALL]));
        b.put(Solid::new(0, [-11, 11], [42, 75], [2, 5]).fine().seen(NEAR));
        b.put(Solid::new(DARK, [-11, 11], [42, 75], [4, 5]).fine().seen(NEAR));
        b.put(Solid::new(p.gold, [11, 13], [38, 40], [0, 2]).fine().seen(NEAREST));
    })
}

/// A platform at every floor and two flights from each to the one under it, on posts, by the wall at o = 0.
fn back_stairs(b: &mut Builder, site: &Site, floors: &[i16], grade: i16) {
    let wood = kind(WOOD, [grey(4), colour(2, 6), colour(2, 8), grey(8)][(site.choice(612) * 4.0) as usize % 4]);
    let turn = STAIRS - 42;
    let Some(&top) = floors.last() else { return };
    let mut low = grade;
    let mut landing = grade;
    for &high in floors {
        let steps = ((high - low) / 2 / CLIMB).max(1);
        let run = ((turn - PLATFORM) / steps).max(5);
        landing = high - steps * CLIMB;
        // Down along the outer edge to the landing, and back along the wall.
        let under = ((landing - low) / CLIMB).max(1);
        let back = ((turn - PLATFORM) / under).max(5);
        let foot = [turn - under * back, landing - under * CLIMB];
        for (levels, thick) in [(NEAREST, 3), (0b10, 8)] {
            b.put(Solid::new(wood, [PLATFORM, PLATFORM + run], [high - CLIMB - thick, high - CLIMB], [-OUT + 2, -27]).seen(levels).row(steps, run, -CLIMB));
            b.put(Solid::new(wood, [foot[0] + back, foot[0] + 2 * back], [foot[1] + CLIMB - thick, foot[1] + CLIMB], [-25, 0]).seen(levels).row(under - 1, back, CLIMB));
        }
        // The boards the treads are let into, and the rails over them.
        for (a, y, climb, edges) in [([PLATFORM, turn], high, landing - high, [-OUT, -28]), ([foot[0], turn], foot[1], landing - foot[1], [-27, -2])] {
            for o in edges {
                b.put(Solid::new(wood, a, [y - 10, y], [o, o + 2]).form(SLOPE_A, climb, 10).fine().seen(NEAR));
            }
            b.put(Solid::new(wood, a, [y + 31, y + 34], [edges[0], edges[0] + 2]).form(SLOPE_A, climb, 3).fine().seen(NEAR));
        }
        b.put(Solid::new(wood, [PLATFORM + run / 2, PLATFORM + run / 2 + 1], [high - CLIMB, high - CLIMB + 34], [-OUT, -OUT + 1]).fine().seen(NEAREST).row(steps, run, -CLIMB));
        for (y, a) in [(high, [0, PLATFORM]), (landing, [turn, STAIRS])] {
            b.put(Solid::new(wood, a, [y - 4, y], [-OUT, 0]).seen(NEAR));
            b.put(Solid::new(wood, a, [y - 12, y], [-OUT, 0]).seen(0b100));
            let end = if a[0] == 0 { [0, 2] } else { [STAIRS - 2, STAIRS] };
            b.put(Solid::new(wood, a, [y + 32, y + 35], [-OUT, -OUT + 2]).fine().seen(NEAR));
            b.put(Solid::new(wood, end, [y + 32, y + 35], [-OUT, 0]).fine().seen(NEAR));
            b.put(Solid::new(wood, [a[0], a[0] + 1], [y, y + 32], [-OUT, -OUT + 1]).fine().seen(NEAREST).row((a[1] - a[0]) / 5, 5, 0));
        }
        low = high;
    }
    for (a, to) in [(0, top + 35), (PLATFORM - 4, top + 35), (STAIRS - 4, landing + 35)] {
        b.put(Solid::new(wood, [a, a + 4], [grade - 8, to], [-OUT, -OUT + 4]).seen(NEAR));
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{data_site, level_ground};
    use super::*;

    const PLAIN: [HouseStyle; 5] = [HouseStyle::Edwardian, HouseStyle::BrickCommercial, HouseStyle::StuccoApartment, HouseStyle::VictorianFlat, HouseStyle::ModernFlat];
    const LOT: [u16; 2] = [1000, 1800];

    /// A lot of 10 by 18 metres with three storeys over the street, and yards on some of its sides.
    fn lot(style: HouseStyle, seed: u32, yards: u8) -> Site {
        let mut site = data_site(style, LOT, 3, 1, HouseTrade::Garages, 0, 36, 0, 0, seed, level_ground(40));
        site.extras.yards = yards;
        site
    }

    /// The place `a` along a side of the lot and `out` from it, in metres of the house's frame.
    fn beside(side: usize, a: f32, out: f32) -> (f32, f32) {
        let [w, d] = LOT.map(|v| f32::from(v) * 0.01);
        match side {
            LEFT => (-out, d - a),
            RIGHT => (w + out, a),
            _ => (w - a, d + out),
        }
    }

    /// The outermost ten centimetres of a wall over the street storey: how much of it is something else than its cladding.
    fn openings(h: &House, side: usize, long: f32) -> f32 {
        let (mut all, mut open) = (0, 0);
        let skin = |a: f32, y: f32| {
            let (x, z) = beside(side, a, -0.05);
            h.kind_at((h.origin[0] + x, h.origin[1] + z), y, 0.1)
        };
        let mut seen = std::collections::HashMap::new();
        for i in 5..(long * 10.0) as i32 - 5 {
            for j in 45..100 {
                *seen.entry(skin(i as f32 * 0.1 + 0.05, j as f32 * 0.1 + 0.05)).or_insert(0) += 1;
                all += 1;
            }
        }
        let wall = seen.iter().max_by_key(|(_, n)| **n).map(|(k, _)| *k);
        for (k, n) in seen {
            open += if Some(k) == wall { 0 } else { n };
        }
        open as f32 / all as f32
    }

    #[test]
    fn a_side_on_a_yard_has_windows_and_one_on_a_neighbour_has_none() {
        for style in PLAIN {
            for seed in 0..6 {
                let (free, built) = (make(&lot(style, seed, 0b1110)), make(&lot(style, seed, 0)));
                for (side, long) in [(BACK, 10.0), (LEFT, 18.0), (RIGHT, 18.0)] {
                    let (yard, party) = (openings(&free, side, long), openings(&built, side, long));
                    assert!(party < 0.001, "{style:?} {seed}: side {side} against a neighbour is open over {party}");
                    assert!((0.03..0.5).contains(&yard), "{style:?} {seed}: side {side} on a yard is open over {yard}");
                }
            }
        }
    }

    #[test]
    fn a_yard_on_the_left_is_the_right_one_in_a_mirror() {
        let site = lot(HouseStyle::Edwardian, 3, 0b0010);
        assert_eq!(site.mirrored().extras.yards, 0b0100);
        assert!(openings(&make(&site), RIGHT, 18.0) < 0.001);
        assert!(openings(&make(&site.mirrored()), RIGHT, 18.0) > 0.03);
    }

    /// The wooden stairs at a back wall, from the yard to the highest flat: a tread in every step of the climb, and all
    /// of them inside the box the game looks a building up by.
    #[test]
    fn the_back_stairs_have_every_tread_and_stay_in_the_told_box() {
        let mut with = 0;
        for style in PLAIN {
            for seed in 0..12 {
                let site = lot(style, seed, 0b1000);
                let h = make(&site);
                let (told, real) = (site.conservative_reach(h.origin, HouseTuning::DEFAULT), h.reach());
                assert!((0..3).all(|i| told[i] <= real[i] + 1e-3 && told[i + 3] >= real[i + 3] - 1e-3), "{style:?} {seed}: {told:?} for {real:?}");
                // Cells of the yard within the stairs' depth, by height. Nothing else on the wall stands a metre out.
                let (mut treads, mut top) = (std::collections::BTreeMap::new(), 0);
                for a in 1..99 {
                    for out in 1..12 {
                        let (x, z) = beside(BACK, a as f32 * 0.1 + 0.05, out as f32 * 0.1 + 0.05);
                        for j in 4..120 {
                            if h.kind_at((h.origin[0] + x, h.origin[1] + z), j as f32 * 0.1 + 0.05, 0.1) != 0 {
                                *treads.entry(j).or_insert(0) += 1;
                                top = if out >= 10 { top.max(j) } else { top };
                            }
                        }
                    }
                }
                if top == 0 {
                    continue;
                }
                with += 1;
                // Each 20 cm of the climb has at least the 60 cm of a tread by the 20 cm it goes in. The rail is over the last.
                for j in (6..top - 10).step_by(2) {
                    let n: i32 = (j..j + 2).filter_map(|j| treads.get(&j)).sum();
                    assert!(n >= 10, "{style:?} {seed}: {n} cells of stairs at {j} of {top}");
                }
            }
        }
        assert!(with >= 20, "{with}");
    }

    /// A wall seen from far off, turned against the cells: one colour, not stripes of what is behind its skin.
    #[test]
    fn a_plain_wall_is_one_colour_from_any_distance() {
        for style in PLAIN {
            let h = make(&lot(style, 7, 0));
            for size in [0.4f32, 0.8, 1.6] {
                for degrees in [0.0f32, 9.0, 31.0] {
                    let (sin, cos) = degrees.to_radians().sin_cos();
                    let place = |i: i32, j: i32| {
                        let (i, j) = ((i as f32 + 0.5) * size, (j as f32 + 0.5) * size);
                        (5.0 + i * cos - j * sin, 9.0 + i * sin + j * cos)
                    };
                    let column = |i: i32, j: i32| {
                        let ((x, z), mut out) = (place(i, j), [0; 64]);
                        h.column((h.origin[0] + x, h.origin[1] + z), size * 0.5, size, 0..64, &mut out);
                        out
                    };
                    let n = (12.0 / size) as i32;
                    let rows = (1.6 / size).ceil() as usize..(8.0 / size) as usize;
                    let mut seen = std::collections::HashMap::new();
                    for i in -n..n {
                        for j in -n..n {
                            let (x, z) = place(i, j);
                            // The two flanks, clear of the front's returns and of the back's corner.
                            if !(4.0..15.0).contains(&z) || (1.7..8.3).contains(&x) {
                                continue;
                            }
                            // Only what is seen from off the lot: a light court has a lining of its own.
                            let off: Vec<_> = [(1, 0), (-1, 0), (0, 1), (0, -1)].iter().map(|(a, b)| (i + a, j + b)).filter(|&(i, j)| !(0.0..10.0).contains(&place(i, j).0)).map(|(i, j)| column(i, j)).collect();
                            let own = column(i, j);
                            for y in rows.clone() {
                                if own[y] != 0 && off.iter().any(|c| c[y] == 0) {
                                    *seen.entry(own[y]).or_insert(0) += 1;
                                }
                            }
                        }
                    }
                    assert_eq!(seen.len(), 1, "{style:?} at {size} m, {degrees} degrees: {seen:?}");
                }
            }
        }
    }
}
