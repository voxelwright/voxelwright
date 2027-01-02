//! The tear round an opening (#2969): what more of a wall comes down when someone strong runs through it.
//!
//! The opening is as wide as they are and is all they pay for. Cut out alone it looked like a doorway. So once it is broken
//! and paid for, plates of the same wall go with it: the wall is cracked into plates by where it stands in the world, and
//! those that reach near enough to the opening come out whole. A few fly off as slabs and stay lying, the rest is dust.
//! Only what would have let them through by itself goes (the rule of a row in `breach`), so the tear ends at a pier, a stud,
//! steel, or what somebody built.
use super::*;
use crate::hash::hash3;

/// How far apart the plates' middles are (cells), and how far each is moved from its place, in tenths of that.
const PLATE: i32 = 6;
const JITTER: f32 = 0.8;
/// How near to the opening a plate's middle is for the plate to go (cells): from, and how much more. Beside it, and over it.
const NEAR: [f32; 2] = [2.6, 3.0];
const NEAR_OVER: [f32; 2] = [3.0, 3.8];
/// No cell farther from the opening than this is torn out, beside it and over it.
const MOST_ASIDE: i32 = 8;
const MOST_OVER: i32 = 9;
/// How far along the way a wall at a slant is followed (cells).
const ALONG: i32 = 9;
/// Wood no wider than this that goes up at least so far is a stud (cells).
const STUD: i32 = 3;
const STUD_HIGH: i32 = 12;
/// What hangs together with no more cells than this, and with nothing else, is an island in the tear.
const ISLAND: usize = 160;
/// A slab is of so many cells at least; so many fly from one opening, and so many of anybody's are about at once.
const SLAB: usize = 20;
const SLABS: usize = 6;
pub(in crate::bodies) const SLABS_IN_ALL: usize = 18;
/// A slab over their head is out of the camera's sight in a fifth of a second: how fast it goes aside (cells a second).
const CLEARS: f32 = 48.0;

/// The wall of an opening: which way it is thin (0: along x, 2: along z), and the cells of it that are paid for.
pub(super) struct Wall {
    pub thin: usize,
    pub cells: Vec<[i32; 3]>,
}

/// What is torn out of it: the cells, what is only drawn on them, and the plates they came in.
#[derive(Default)]
pub(super) struct Tear {
    pub cells: Vec<([i32; 3], Kind)>,
    pub drawn: Vec<[i32; 3]>,
    pub plates: Vec<Vec<([i32; 3], Kind)>>,
}

fn share(seed: u32) -> f32 {
    (seed >> 8) as f32 / 16_777_216.0
}

/// The plate of a wall that a place on it is of, and where that plate's middle is. `salt`: which wall it is.
fn plate([u, y]: [i32; 2], salt: i32) -> ([i32; 2], [f32; 2]) {
    let mut best = ([0; 2], [0.0; 2], f32::MAX);
    for k in 0..9 {
        let id = [u.div_euclid(PLATE) + k % 3 - 1, y.div_euclid(PLATE) + k / 3 - 1];
        let off = |seed| 0.5 + JITTER * (share(hash3(id[0], id[1], salt, seed)) - 0.5);
        let middle = [(id[0] as f32 + off(1)) * PLATE as f32, (id[1] as f32 + off(2)) * PLATE as f32];
        let (du, dy) = (u as f32 + 0.5 - middle[0], y as f32 + 0.5 - middle[1]);
        let far = du * du + dy * dy;
        if far < best.2 {
            best = (id, middle, far);
        }
    }
    (best.0, best.1)
}

impl Bodies {
    /// What of a wall comes down with the opening `gap`, which still stands. Nothing of it is changed here.
    pub(super) fn tear(&mut self, gap: &Breach, wall: &Wall) -> Tear {
        let mut torn = Tear::default();
        if wall.cells.is_empty() {
            return torn;
        }
        let (a, u) = (wall.thin, 2 - wall.thin);
        let (lo, hi) = bounds(wall.cells.iter().copied());
        let salt = ((lo[a] + hi[a]) / 2).div_euclid(32);
        let at = |along: i32, across: i32, y: i32| {
            let mut c = [0, y, 0];
            (c[a], c[u]) = (along, across);
            c
        };
        let changed = self.changed(at(lo[a] - ALONG - 2 * FOOT, lo[u] - MOST_ASIDE - 1, lo[1] - 1), at(hi[a] + ALONG + 2 * FOOT + 1, hi[u] + MOST_ASIDE + 2, hi[1] + MOST_OVER + 2));
        let mut opening: Vec<[i32; 3]> = gap.cells.iter().map(|c| c.0).collect();
        opening.sort_unstable();
        let goes = |across: i32, y: i32| {
            if across < lo[u] - MOST_ASIDE || across > hi[u] + MOST_ASIDE || y < lo[1] || y > hi[1] + MOST_OVER {
                return None;
            }
            let (id, middle) = plate([across, y], salt);
            let aside = (lo[u] as f32 - middle[0]).max(middle[0] - hi[u] as f32 - 1.0).max(0.0);
            let over = (middle[1] - hi[1] as f32 - 1.0).max(0.0);
            let near = |of: [f32; 2], seed| of[0] + of[1] * share(hash3(id[0], id[1], salt, seed));
            let (x, y) = (aside / near(NEAR, 3), over / near(NEAR_OVER, 4));
            (x * x + y * y < 1.0).then_some(id)
        };
        // From the opening's own cells on, from row to row: what does not hang together with it is another wall.
        let mut plates: Map<[i32; 2], Vec<([i32; 3], Kind)>> = Map::default();
        let mut seen: std::collections::HashSet<[i32; 3]> = std::collections::HashSet::default();
        let mut next: Vec<[i32; 4]> = wall.cells.iter().map(|c| [c[u], c[1], c[a], c[a] + 1]).collect();
        while let Some([across, y, from, to]) = next.pop() {
            for (across, y) in [(across - 1, y), (across + 1, y), (across, y - 1), (across, y + 1)] {
                let Some(id) = goes(across, y) else { continue };
                let mut along = from - 1;
                while along <= to {
                    let c = at(along, across, y);
                    along += 1;
                    if !(lo[a] - ALONG..=hi[a] + ALONG).contains(&c[a]) || seen.contains(&c) || opening.binary_search(&c).is_ok() || !self.stands(c) {
                        continue;
                    }
                    let (mut first, mut last) = (c[a], c[a] + 1);
                    while last - first <= FOOT && self.stands(at(first - 1, across, y)) {
                        first -= 1;
                    }
                    while last - first <= FOOT && self.stands(at(last, across, y)) {
                        last += 1;
                    }
                    seen.extend((first..last).map(|k| at(k, across, y)));
                    along = along.max(last);
                    let row: Vec<([i32; 3], Kind)> = (first..last).map(|k| { let c = at(k, across, y); (c, self.ground.kind(c[0], c[1], c[2])) }).collect();
                    if !self.comes_out(&row, &changed, u) {
                        continue;
                    }
                    // What is on its face and is drawn only goes with it. What hangs there or stands against it is furniture, and keeps its wall.
                    let faces = [at(first - 1, across, y), at(last, across, y)];
                    let on = |bodies: &mut Bodies, c: [i32; 3]| opening.binary_search(&c).is_err() && (furnished(c) || changed.by(c) == ground::BUILT && bodies.ground.kind(c[0], c[1], c[2]) != 0);
                    if faces.into_iter().any(|c| on(self, c)) {
                        continue;
                    }
                    torn.drawn.extend(faces.into_iter().filter(|c| !self.ground.stops(c[0], c[1], c[2]) && self.ground.kind(c[0], c[1], c[2]) != 0));
                    plates.entry(id).or_default().extend(row.iter().filter(|(c, _)| opening.binary_search(c).is_err()));
                    next.push([across, y, first, last]);
                }
            }
        }
        let mut keys: Vec<[i32; 2]> = plates.keys().copied().collect();
        keys.sort_unstable();
        for key in keys {
            let mut cells = plates.remove(&key).unwrap_or_default();
            cells.sort_unstable();
            torn.cells.extend(cells.iter().copied());
            torn.plates.extend(apart(cells));
        }
        self.take_islands(&mut torn, &opening, &changed, u);
        let wood: Vec<([i32; 3], Kind, bool)> = torn.cells.iter().map(|&(c, kind)| (c, kind, false)).collect();
        if self.of_trees(&wood, lo[1]) {
            return Tear::default();
        }
        torn
    }

    /// What the tear leaves hanging on nothing goes with it: a plate between others that went. Left to the support, it fell
    /// on who ran under it. What is no wall of this kind is left to that all the same.
    fn take_islands(&mut self, torn: &mut Tear, opening: &[[i32; 3]], changed: &Changed, u: usize) {
        let mut gone: std::collections::HashSet<[i32; 3]> = torn.cells.iter().map(|c| c.0).chain(opening.iter().copied()).collect();
        let mut held: std::collections::HashSet<[i32; 3]> = std::collections::HashSet::default();
        let beside = |c: [i32; 3]| (0..6).map(move |k| { let mut c = c; c[k / 2] += if k % 2 == 0 { 1 } else { -1 }; c });
        let edge: Vec<[i32; 3]> = torn.cells.iter().flat_map(|c| beside(c.0)).collect();
        for from in edge {
            if gone.contains(&from) || held.contains(&from) || !self.ground.stops(from[0], from[1], from[2]) {
                continue;
            }
            let mut island = vec![from];
            let mut met = std::collections::HashSet::from([from]);
            let (mut k, mut holds) = (0, false);
            while k < island.len() && !holds {
                for c in beside(island[k]) {
                    if !gone.contains(&c) && self.ground.stops(c[0], c[1], c[2]) && met.insert(c) {
                        island.push(c);
                        holds |= held.contains(&c);
                    }
                }
                holds |= island.len() > ISLAND;
                k += 1;
            }
            let cells: Vec<([i32; 3], Kind)> = island.iter().map(|&c| (c, self.ground.kind(c[0], c[1], c[2]))).collect();
            if holds || !cells.iter().all(|&(c, kind)| changed.asked(c) && self.comes_out(&[(c, kind)], changed, u) && !beside(c).any(|c| !gone.contains(&c) && furnished(c))) {
                held.extend(island);
                continue;
            }
            gone.extend(island);
            torn.cells.extend(cells.iter().copied());
            torn.plates.push(cells);
        }
    }

    /// Whether a row of a wall, from its one face to the other, comes out with what is beside it: thin for all that is in it,
    /// as it is for who runs into it, the building's own, and no stud.
    fn comes_out(&mut self, row: &[([i32; 3], Kind)], changed: &Changed, u: usize) -> bool {
        let thin_enough = |kind: Kind| thin(material(kind)).is_some_and(|gives| row.len() as u32 <= gives.deep) && !charged(kind);
        row.iter().all(|&(c, kind)| {
            thin_enough(kind) && (changed.by(c) == 0 || self.own(changed, c)) && crate::bay::piece_at(c).is_none() && !(material(kind) == WOOD && self.stud(c, u))
        })
    }

    /// Whether wood in a wall is a stud: narrow, and tall. (A window's joinery is none.)
    fn stud(&mut self, c: [i32; 3], u: usize) -> bool {
        if self.light_built(false, c) {
            return false;
        }
        let mut runs = |axis: usize, most: i32| {
            let mut long = 1;
            for way in [-1, 1] {
                long += (1..=most).take_while(|k| { let mut c = c; c[axis] += k * way; material(self.ground.kind(c[0], c[1], c[2])) == WOOD }).count() as i32;
            }
            long
        };
        runs(u, STUD) <= STUD && runs(1, STUD_HIGH) >= STUD_HIGH
    }

    /// The plates of a tear that fly: whole slabs from its edges, the biggest first. The rest is dust where it was.
    pub(super) fn slabs(&mut self, gap: &Breach, torn: &Tear) {
        let speed = dot(gap.vel, gap.vel).sqrt().max(1.0);
        let (out, side) = (scale(gap.vel, 1.0 / speed), scale([gap.vel[2], 0.0, -gap.vel[0]], 1.0 / speed));
        let corner = self.origin;
        let middle = |cells: &[([i32; 3], Kind)]| scale(cells.iter().fold([0.0; 3], |m, c| add(m, add(corner.corner(c.0), [0.5; 3]))), 1.0 / cells.len() as f32);
        // Of a wall with a hollow in it the far side flies: the near one would fly into that.
        let far = torn.plates.iter().map(|p| dot(sub(middle(p), gap.middle), out)).fold(f32::MIN, f32::max);
        let mut order: Vec<(usize, usize)> = torn.plates.iter().enumerate()
            .map(|(k, p)| (k, p.iter().filter(|(_, kind)| material(*kind) != GLASS).count()))
            .filter(|&(k, solid)| solid >= SLAB && 2 * solid > torn.plates[k].len() && dot(sub(middle(&torn.plates[k]), gap.middle), out) > far - 3.0)
            .collect();
        order.sort_by_key(|&(k, solid)| (std::cmp::Reverse(solid), k));
        order.truncate(SLABS.min(SLABS_IN_ALL.saturating_sub(self.slabs_about())));
        let top = gap.cells.iter().map(|c| c.0[1]).max().unwrap_or(i32::MAX);
        for (k, cells) in torn.plates.iter().enumerate() {
            let first = self.next;
            if order.iter().any(|o| o.0 == k) {
                let solid: Vec<([i32; 3], Kind)> = cells.iter().copied().filter(|(_, kind)| material(*kind) != GLASS).collect();
                let born = solid[0].0;
                // A board is not as thick as its cell: it weighs what one weighs (`thin`).
                let weight = |full: bool| solid.iter().map(|(_, kind)| crate::kinds::weighs(material(*kind)) * if full { 1.0 } else { thin(material(*kind)).map_or(1.0, |g| g.weighs) }).sum::<f32>();
                let weighs = weight(false) / weight(true);
                self.lumps_from_map(Lumps::from_iter([(born, solid)]), Vec::new(), born, 0, 1);
                let chance = |seed| share(hash3(born[0], born[1], born[2], seed));
                for b in self.list.iter_mut().filter(|b| b.id >= first) {
                    b.passing = false;
                    // (A piece of something already, or one that touched the wall it came from broke a crater into it.)
                    b.broken = 1;
                    b.inv_mass /= weighs;
                    b.inv_inertia = b.inv_inertia.map(|row| scale(row, 1.0 / weighs));
                    let across = dot(sub(b.pos, gap.middle), side);
                    let to = if across < 0.0 { -1.0 } else { 1.0 };
                    // Out at the far side of its own wall, and clear of it.
                    let thick = cells.iter().map(|(c, _)| dot(sub(add(corner.corner(*c), [0.5; 3]), b.pos), out).abs()).fold(0.0, f32::max);
                    b.pos = add(b.pos, scale(out, 2.0 * thick + 2.0));
                    let overhead = born[1] + PLATE / 2 > top;
                    let aside = if overhead { CLEARS } else { 11.0 + 10.0 * chance(5) };
                    b.vel = add(add(scale(out, speed * (0.2 + 0.25 * chance(6))), scale(side, aside * to)), [0.0, if overhead { 4.0 } else { 8.0 + 12.0 * chance(7) }, 0.0]);
                    // It tips over the way they went, and turns a little.
                    b.spin = add(scale(side, 2.0 + 3.0 * chance(8)), [0.0, 2.0 * chance(9) - 1.0, 0.0]);
                }
                self.broken_out(first, gap.car);
                self.lies_about(first);
            }
            if self.next == first {
                let (c, kind) = cells[cells.len() / 2];
                self.record(DUST, &[(c[0] as f32).to_bits(), (c[1] as f32).to_bits(), (c[2] as f32).to_bits(), kind as u32, cells.len() as u32]);
            }
        }
    }
}

/// Whether any furniture is drawn in a cell, be it thinner than that.
fn furnished(c: [i32; 3]) -> bool {
    let mut found = Vec::new();
    crate::bay::pieces_in(c[0], c[2], [c[1], c[1] + 1], &mut found);
    !found.is_empty()
}

/// Cells by what hangs together.
fn apart(mut cells: Vec<([i32; 3], Kind)>) -> Vec<Vec<([i32; 3], Kind)>> {
    let mut all = Vec::new();
    while let Some(first) = cells.pop() {
        let (mut one, mut k) = (vec![first], 0);
        while k < one.len() {
            let at = one[k].0;
            let (near, rest) = cells.into_iter().partition(|(c, _)| (0..3).map(|a| (c[a] - at[a]).abs()).sum::<i32>() == 1);
            cells = rest;
            let near: Vec<([i32; 3], Kind)> = near;
            one.extend(near);
            k += 1;
        }
        one.sort_unstable();
        all.push(one);
    }
    all
}
