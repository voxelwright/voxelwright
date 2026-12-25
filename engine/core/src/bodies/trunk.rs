//! Street trees a car drives into (#2590).
//!
//! A tree is cells and no thing of the street's (`knock.rs`), so a car met it as it meets a wall: a sapling 4 m high took
//! all of its speed at 90 km/h, and then came down on it. Here a car that has come to a standing stem is asked first
//! whether it has the energy to break it, as it is of a pole. If it has, it pays for the stem and goes on, and the crown
//! comes down behind it. If not the tree stands, unhurt, and the car can back off: the crash emptied its foot, and the car
//! lay under what fell.
use super::breach::Breach;
use super::*;

/// What a stem as thick as a wooden pole takes (joules, `knock.rs`), and how thick that is (cells).
const POLE: f32 = 160_000.0;
const POLE_THICK: f32 = 3.2;
/// How many times as tall as it is thick a street's tree is. The thinnest stem that can be drawn is 0.3 m, and one of 4 m
/// is a sapling a hand thick: it breaks as thick as a tree of its height is.
const SLENDER: f32 = 25.0;
/// The widest a stem is (cells): more than that of wood is a wall, a stack or a pier.
const WIDEST: i32 = 10;
/// How far over the place it was met a stem goes on (cells), or it is a post, a fence or a bench.
const TALL: i32 = 14;
/// How high a tree is looked for (cells).
const HIGHEST: i32 = 320;
/// Of the weight of a tree what a push at its foot moves at once: a quarter of a rod's.
const AT_ITS_FOOT: f32 = 0.25;

/// The slowest a car looks for a stem in its way (cells a second), and how far apart it looks: the thinnest is three cells.
const SLOWEST: f32 = 6.0;
const EACH: f32 = 2.0;

/// How fast the middle of a cut crown starts over (cells a second), and for how long after the cut it is waited for (seconds).
const TIPS: f32 = 14.0;
const WAITED: f32 = 0.5;

/// A crown that is about to come loose over a cut stem: over which column, above what height, from which body on, which way
/// it is to go over, and how much longer it is waited for.
#[derive(Clone, Copy)]
pub(super) struct Crown { at: [i32; 3], from: u32, way: V, left: f32 }

impl Crown {
    /// Whether it is the crown over a stem with this foot, `near` cells round it.
    pub(super) fn over(&self, foot: [i32; 3], near: i32) -> bool {
        [0, 2].iter().all(|&a| (self.at[a] - foot[a]).abs() <= near)
    }
}

/// A stem that stands.
#[derive(Clone, Copy)]
pub(super) struct Trunk {
    /// The middle of it where it was met, and the pavement's top cell beside it.
    middle: [i32; 3],
    foot: i32,
    /// How far from its middle its cells go, and how thick it is (cells).
    reach: i32,
    thick: f32,
    /// How high over its foot its crown goes (cells).
    high: i32,
}

impl Trunk {
    /// What it takes to break it, in the solver's units.
    fn takes(&self) -> f32 {
        let d = self.thick.min(self.high as f32 / SLENDER) / POLE_THICK;
        POLE * d * d * d * super::knock::JOULE
    }

    /// What of it a car sets moving (kg): some 0.6 of a round bar of its height, wet wood nearly as heavy as water.
    fn weight(&self) -> f32 {
        let d = self.thick.min(self.high as f32 / SLENDER);
        0.5 * d * d * self.high as f32 * 0.6 * AT_ITS_FOOT
    }
}

impl Bodies {
    /// The tree whose stem the cell `at` is of: wood no wider than a stem, open all round, that goes up to leaves.
    pub(super) fn trunk(&mut self, at: [i32; 3]) -> Option<Trunk> {
        let wood = |g: &mut Ground, x: i32, y: i32, z: i32| material(g.kind(x, y, z)) == WOOD;
        if !wood(&mut self.ground, at[0], at[1], at[2]) {
            return None;
        }
        // Its middle at that height: half way along x, then along z, and once more.
        let mut m = at;
        let (mut wide, mut span) = ([0i32; 2], [0i32; 2]);
        for turn in 0..4 {
            let a = if turn % 2 == 0 { 0 } else { 2 };
            let mut end = [m[a]; 2];
            for (e, way) in end.iter_mut().zip([-1, 1]) {
                loop {
                    let mut c = m;
                    c[a] = *e + way;
                    if !wood(&mut self.ground, c[0], c[1], c[2]) {
                        break;
                    }
                    *e = c[a];
                    if (*e - m[a]).abs() > WIDEST {
                        return None;
                    }
                }
            }
            (wide[a / 2], span[a / 2]) = (end[1] - end[0] + 1, end[0]);
            m[a] = (end[0] + end[1]).div_euclid(2);
        }
        let [w, d] = wide;
        if w.max(d) > WIDEST || w.max(d) > 2 * w.min(d) + 1 {
            return None;
        }
        let reach = w.max(d) / 2 + 1;
        // Nothing but the tree itself round it there: wood in a wall or a fence is that wall's.
        let ring = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(|[x, z]| [m[0] + x * (reach + 1), m[2] + z * (reach + 1)]);
        let open = ring.iter().filter(|r| !self.ground.stops(r[0], m[1], r[1])).count();
        if open < 3 || !(1..=TALL).all(|up| (-1..=1).any(|x| (-1..=1).any(|z| wood(&mut self.ground, m[0] + x, m[1] + up, m[2] + z)))) {
            return None;
        }
        // Up through its wood to its leaves, and to their top.
        let (mut top, mut leaves) = (m[1] + TALL, false);
        for y in m[1] + TALL..m[1] + HIGHEST {
            let what = [[0, 0], [reach + 3, 0], [-reach - 3, 0], [0, reach + 3], [0, -reach - 3]].map(|[x, z]| material(self.ground.kind(m[0] + x, y, m[2] + z)));
            leaves |= what.contains(&LEAVES);
            if what.contains(&LEAVES) || what[0] == WOOD {
                top = y;
            } else if y > top + 12 {
                break;
            }
        }
        if !leaves {
            return None;
        }
        // The pavement beside it, on the side where that is highest.
        let paved = |g: &mut Ground, r: &[i32; 2], y: i32| g.stops(r[0], y, r[1]) && !wood(g, r[0], y, r[1]);
        let foot = ring.iter().filter_map(|r| {
            let y = (m[1] - 24..=m[1]).rev().find(|&y| paved(&mut self.ground, r, y))?;
            (y < m[1]).then_some(y)
        }).max().unwrap_or(m[1] - 3);
        // (Its two widths, as a round stem's one.)
        Some(Trunk { middle: m, foot, reach, thick: ((w * d) as f32).sqrt(), high: top - foot })
    }

    /// Before the solver meets anything in a step, as `knock_down`: each car against the stems its box has come to. A car's
    /// points are some cells apart and a stem may be three across: it went between them. Those it has not the energy for
    /// are kept, for `held_off` to hold it off.
    pub(super) fn meet_trunks(&mut self, h: f32) {
        self.tip_crowns(h);
        let mut met = std::mem::take(&mut self.stems);
        met.retain(|&(id, tree)| {
            let near = self.list.iter().find(|b| b.id == id).is_some_and(|b| {
                let at = self.origin.told(b.pos);
                !b.asleep && crate::math::fast_hypot(tree.middle[0] as f32 - at[0], tree.middle[2] as f32 - at[2]) < b.radius + 6.0
            });
            near && material(self.ground.kind(tree.middle[0], tree.middle[1], tree.middle[2])) == WOOD
        });
        for i in 0..self.list.len() {
            let b = &self.list[i];
            if b.asleep || crate::math::fast_hypot(b.vel[0], b.vel[2]) < SLOWEST || !b.live.as_ref().is_some_and(|l| l.breaks_through()) {
                continue;
            }
            let id = b.id;
            if !met.iter().any(|m| m.0 == id) {
                let Some(at) = self.stem_ahead(i, h) else { continue };
                let Some(tree) = self.trunk(at) else { continue };
                met.push((id, tree));
            }
            let Some(k) = met.iter().position(|m| m.0 == id) else { continue };
            if let Some(gap) = self.break_trunk(i, &met[k].1, h) {
                let tree = met.remove(k).1;
                // Over to the side it stood on of the car's way, and a little on with it.
                let (b, at) = (&self.list[i], self.origin.corner(tree.middle));
                let on = unit([b.vel[0], 0.0, b.vel[2]]);
                let side = [-on[2], 0.0, on[0]];
                let side = if dot(sub(at, b.pos), side) < 0.0 { scale(side, -1.0) } else { side };
                self.crowns.push(Crown { at: tree.middle, from: self.next, way: unit(add(side, scale(on, 0.4))), left: WAITED });
                self.open_breaches(vec![gap]);
            }
        }
        self.stems = met;
    }

    /// Starts what came loose over a cut stem over about its foot. Let go as it stood, it dropped straight down where the
    /// stem had been and stood there again, or lay on the car.
    fn tip_crowns(&mut self, h: f32) {
        let mut crowns = std::mem::take(&mut self.crowns);
        crowns.retain_mut(|c| {
            c.left -= h;
            for b in self.list.iter_mut().filter(|b| b.id >= c.from && b.live.is_none() && b.count >= 60) {
                let off = [0, 1, 2].map(|a| c.at[a] - b.born[a]);
                if off[1] > 0 || [0, 2].iter().any(|&a| off[a] < 0 || off[a] >= b.size[a] as i32) {
                    continue;
                }
                let foot = [off[0] as f32 + 0.5 - b.com[0], -b.com[1], off[2] as f32 + 0.5 - b.com[2]];
                b.spin = scale([c.way[2], 0.0, -c.way[0]], TIPS / foot[1].abs().max(8.0));
                b.vel = cross(b.spin, scale(foot, -1.0));
                b.rouse();
                return false;
            }
            c.left > 0.0
        });
        self.crowns = crowns;
    }

    /// The first wood on the sides of a car's box that it goes towards, at the height of its middle.
    fn stem_ahead(&mut self, i: usize, h: f32) -> Option<[i32; 3]> {
        let b = &self.list[i];
        let (lo, hi) = match b.live.as_ref().and_then(|l| l.hull.as_deref()) {
            Some(h) => h.bounds(),
            None => (scale(b.com, -1.0), sub(b.size.map(|s| s as f32), b.com)),
        };
        let (vel, pos, rot) = (back(b.rot, b.vel), b.pos, b.rot);
        for (a, u) in [(0, 2), (2, 0)] {
            if vel[a].abs() < SLOWEST {
                continue;
            }
            let mut p = [0.0f32; 3];
            p[a] = if vel[a] > 0.0 { hi[a] + 1.0 } else { lo[a] - 1.0 } + vel[a] * h;
            let many = ((hi[u] - lo[u]) / EACH).ceil() as i32;
            for k in 0..=many {
                p[u] = (lo[u] + EACH * k as f32).min(hi[u]);
                let c = self.origin.cell(add(pos, turn(rot, p)));
                // (Asked what it is only where something is: for that the ground keeps the cells there.)
                if self.ground.stops(c[0], c[1], c[2]) && material(self.ground.kind(c[0], c[1], c[2])) == WOOD {
                    return Some(c);
                }
            }
        }
        None
    }

    /// Holds a car off the stem it has come to, as `held_off` does off a post.
    pub(super) fn off_a_trunk(&self, i: usize, found: &mut Vec<(V, V, V, f32)>) {
        let b = &self.list[i];
        let Some(hull) = b.live.as_ref().and_then(|l| l.hull.as_deref()) else { return };
        for (_, tree) in self.stems.iter().filter(|m| m.0 == b.id) {
            let foot = self.origin.corner([tree.middle[0], tree.foot, tree.middle[2]]);
            let foot = add(foot, [0.5, 0.0, 0.5]);
            super::hull::meet_standing(b, hull, foot, tree.high as f32, tree.thick * 0.5, found);
        }
    }

    /// Whether a car breaks the tree it has come to in this step. It pays for it here and goes on.
    fn break_trunk(&mut self, car: usize, tree: &Trunk, h: f32) -> Option<Breach> {
        let whole = crate::bay::furniture::Whole {
            what: 0,
            at: [tree.middle[0], tree.foot, tree.middle[2]],
            high: tree.high,
            thick: tree.thick * 0.5,
            toward: [1.0, 0.0],
            rods: Vec::new(),
        };
        let k = self.knocks(car, &whole, h)?;
        let (all, heavy, lever) = self.weight_at(&k);
        let left = k.closing * k.closing - 2.0 * tree.takes() / heavy;
        if left <= 0.0 {
            return None;
        }
        let weight = tree.weight();
        let after = left.sqrt() * heavy / (heavy + weight);
        let push = all * (k.closing - after);
        let b = &mut self.list[car];
        b.vel = sub(b.vel, scale(k.out, push * b.inv_mass));
        b.spin = sub(b.spin, b.turn_resist(scale(lever, push)));
        let (id, took, roof) = (b.id, push * b.inv_mass, self.origin.told(b.pos)[1] + b.size[1] as f32 - b.com[1]);
        let way = scale(k.out, -1.0);
        let again = if self.feels(car, took, 0, way, k.on) { living::STRUCK_AGAIN[0] } else { 0 };
        let [x, _, z] = tree.middle;
        let mut cells = Vec::new();
        for y in tree.foot + 1..=(roof.ceil() as i32 + 4).max(tree.middle[1] + 2) {
            for dz in -tree.reach..=tree.reach {
                for dx in -tree.reach..=tree.reach {
                    let c = [x + dx, y, z + dz];
                    let kind = self.ground.kind(c[0], c[1], c[2]);
                    if material(kind) == WOOD {
                        cells.push((c, kind));
                    }
                }
            }
        }
        let face = cells.first()?.1;
        self.struck.push(living::Struck {
            a: id,
            b: 0,
            at: k.on,
            speed: (k.closing * k.closing - after * after).max(0.0).sqrt(),
            push,
            kinds: [crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN), face],
            flags: 1 | 4 | again,
            took: [took, 0.0],
            way,
        });
        Some(Breach::of_a_tree(car, cells, k.on, face, scale(k.out, after)))
    }
}
