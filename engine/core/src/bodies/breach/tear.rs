//! The tear round an opening (#2969): what more of a wall comes down when someone strong runs through it.
//!
//! The opening is as wide as they are and is all they pay for. Cut out alone it looked like a doorway. So once it is broken
//! and paid for, plates of the same wall go with it: the wall is cracked into plates by where it stands in the world, and
//! those that reach near enough to the opening come out whole. A few fly off as slabs and stay lying, the rest is dust.
//! Only what would have let them through by itself goes (the rule of a row in `breach`), so the tear ends at a pier, a stud,
//! steel, or what somebody built.
use super::*;
use crate::hash::hash3;

#[cfg(test)]
mod tests;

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
/// How much farther along the way than the opening's own cells a wall goes that is the same and not at a slant (cells): a
/// front's frames and panes. Another wall is farther off.
const DEPTH: f32 = 2.0;
/// Wood no wider than this that goes up at least so far is a stud (cells).
const STUD: i32 = 3;
const STUD_HIGH: i32 = 12;
/// What hangs together with no more cells than this, and with nothing else, is an island in the tear.
const ISLAND: usize = 160;
/// What hangs on nothing and does not come out is followed this far: an awning. One is some 35 cells for each across it, with the
/// wall left behind it, and no more than 34 across are looked at (an opening 6 wide, and `MOST_ASIDE` and `BESIDE` on either side).
const LOOSE: usize = 1200;
/// And it reaches no farther than this past where the tear may be (cells).
const BESIDE: i32 = 6;
/// A slab is of so many cells at least; so many fly from one opening, and so many of anybody's are about at once.
const SLAB: usize = 20;
const SLABS: usize = 6;
pub(in crate::bodies) const SLABS_IN_ALL: usize = 18;
/// How thick somebody who lies there is about each bone (cells).
const BONE: f32 = 1.5;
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
    /// What is left hanging on nothing and is no wall of this kind: an awning. It falls, and nothing else is asked about for it.
    pub loose: Vec<[i32; 3]>,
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

/// How many cells a wall goes along the way for each across it, and to which side, going by some of its cells. 0: as good as none.
fn slant(cells: &[[i32; 3]], a: usize) -> f32 {
    let u = 2 - a;
    let (n, from) = (cells.len() as f32, cells[0]);
    let off = |c: &[i32; 3], k: usize| (c[k] - from[k]) as f32;
    let (along, across) = (cells.iter().map(|c| off(c, a)).sum::<f32>() / n, cells.iter().map(|c| off(c, u)).sum::<f32>() / n);
    let (both, own) = cells.iter().fold((0.0, 0.0), |(b, o), c| (b + (off(c, a) - along) * (off(c, u) - across), o + (off(c, u) - across) * (off(c, u) - across)));
    let slant = if own > 0.0 { both / own } else { 0.0 };
    if slant.abs() < 0.15 { 0.0 } else { slant }
}

/// Whose wall the opening is in: the lots it is in, and the whole buildings its cells are of. A lot that only reaches out to it is
/// not taken for its own: it is the next building's as often, and a porch or a fence beside that let the tear into its wall.
struct Owners<'a> {
    opening: &'a [[i32; 3]],
    lots: Vec<u64>,
    /// The houses of the first so many cells of the opening. No more are asked than it takes: that lays out a house to the last moulding.
    houses: Vec<Option<u32>>,
    asked: usize,
    /// The lot each column asked about is in, and of those in none, the one that reaches out to it.
    inside: Map<[i32; 2], Option<u64>>,
    reaching: Map<[i32; 2], Option<u64>>,
}

impl<'a> Owners<'a> {
    fn of(opening: &'a [[i32; 3]]) -> Self {
        let mut one = Self { opening, lots: Vec::new(), houses: Vec::new(), asked: 0, inside: Map::default(), reaching: Map::default() };
        one.lots = opening.iter().filter_map(|&c| one.lot(c)).collect();
        one.lots.sort_unstable();
        one.lots.dedup();
        one
    }

    /// The lot a cell's column is in.
    fn lot(&mut self, c: [i32; 3]) -> Option<u64> {
        *self.inside.entry([c[0], c[2]]).or_insert_with(|| breakup::building_of(c[0], c[2]))
    }

    /// Whether any of the opening is of this house, or with none, of no house.
    fn of_house(&mut self, house: Option<u32>) -> bool {
        while !self.houses.contains(&house) {
            let Some(&c) = self.opening.get(self.asked) else { return false };
            self.asked += 1;
            let found = crate::bay::house_at(c);
            if !self.houses.contains(&found) {
                self.houses.push(found);
            }
        }
        true
    }

    /// Whether what stands in a cell is of the same building. (Another's wall is not theirs, however it touches this one.)
    fn same(&mut self, c: [i32; 3]) -> bool {
        if let Some(lot) = self.lot(c) {
            return self.lots.contains(&lot);
        }
        let house = crate::bay::house_at(c);
        // (Of no house and in no lot: nobody's, as the opening's own cells are, or what a building has over the pavement.)
        if house.is_some() || self.lots.is_empty() {
            return self.of_house(house);
        }
        let reaching = *self.reaching.entry([c[0], c[2]]).or_insert_with(|| breakup::building_out_to(c[0], c[2]));
        reaching.is_some_and(|lot| self.lots.contains(&lot))
    }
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
        let changed = self.changed(at(lo[a] - ALONG - 2 * FOOT, lo[u] - MOST_ASIDE - BESIDE, lo[1] - 1), at(hi[a] + ALONG + 2 * FOOT + 1, hi[u] + MOST_ASIDE + BESIDE + 1, hi[1] + MOST_OVER + BESIDE + 1));
        let mut owners = Owners::of(&wall.cells);
        let slant = slant(&wall.cells, a);
        let same_wall = |across: i32, first: i32, last: i32| {
            let on = slant * (across - across.clamp(lo[u], hi[u])) as f32;
            first as f32 >= lo[a] as f32 - DEPTH + on.min(0.0).floor() && last as f32 <= hi[a] as f32 + 1.0 + DEPTH + on.max(0.0).ceil()
        };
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
                    if !same_wall(across, first, last) || !(first..last).all(|k| owners.same(at(k, across, y))) {
                        continue;
                    }
                    let row: Vec<([i32; 3], Kind)> = (first..last).map(|k| { let c = at(k, across, y); (c, self.ground.kind(c[0], c[1], c[2])) }).collect();
                    if !self.comes_out(&row, &changed, u) {
                        continue;
                    }
                    let faces = [at(first - 1, across, y), at(last, across, y)];
                    let Some(drawn) = self.bare(faces, &changed, |c| opening.binary_search(&c).is_ok()) else { continue };
                    torn.drawn.extend(drawn);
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
        self.take_islands(&mut torn, &opening, &changed, &mut owners, u);
        let wood: Vec<([i32; 3], Kind, bool)> = torn.cells.iter().map(|&(c, kind)| (c, kind, false)).collect();
        if self.of_trees(&wood, lo[1]) {
            return Tear::default();
        }
        torn
    }

    /// What is on the two faces of a row and is drawn only, which goes with it. None: something hangs there or stands against it that
    /// is furniture, or that somebody put there, and it keeps its wall. `gone`: what is no more.
    fn bare(&mut self, faces: [[i32; 3]; 2], changed: &Changed, gone: impl Fn([i32; 3]) -> bool) -> Option<Vec<[i32; 3]>> {
        let mut drawn = Vec::new();
        for c in faces {
            let kind = self.ground.kind(c[0], c[1], c[2]);
            if !gone(c) && (furnished(c) || changed.by(c) == ground::BUILT && kind != 0) {
                return None;
            }
            if kind != 0 && !self.ground.stops(c[0], c[1], c[2]) {
                drawn.push(c);
            }
        }
        Some(drawn)
    }

    /// What the tear leaves hanging on nothing goes with it: a plate between others that went. Left to the support, it fell
    /// on who ran under it. What would not come out as the rest of the wall does is left to that all the same.
    fn take_islands(&mut self, torn: &mut Tear, opening: &[[i32; 3]], changed: &Changed, owners: &mut Owners, u: usize) {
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
            // (What reaches out of where the tear can be is no island, and is not followed: that may be a long way off.)
            let (mut k, mut holds) = (0, false);
            while k < island.len() && !holds {
                holds = island.len() > LOOSE || beside(island[k]).any(|c| !changed.asked(c));
                for c in beside(island[k]) {
                    if !holds && !gone.contains(&c) && self.ground.stops(c[0], c[1], c[2]) && met.insert(c) {
                        island.push(c);
                        holds |= held.contains(&c);
                    }
                }
                k += 1;
            }
            let Some((cells, drawn)) = (if holds || island.len() > ISLAND { None } else { self.island(&mut island, &gone, changed, owners, u) }) else {
                if !holds {
                    torn.loose.extend(island.iter().copied());
                }
                held.extend(island);
                continue;
            };
            gone.extend(island);
            torn.drawn.extend(drawn);
            torn.cells.extend(cells.iter().copied());
            torn.plates.push(cells);
        }
    }

    /// An island's cells and what is only drawn on them, if all of it comes out: row by row, as the wall does.
    #[allow(clippy::type_complexity)]
    fn island(&mut self, island: &mut [[i32; 3]], gone: &std::collections::HashSet<[i32; 3]>, changed: &Changed, owners: &mut Owners, u: usize) -> Option<(Vec<([i32; 3], Kind)>, Vec<[i32; 3]>)> {
        let a = 2 - u;
        island.sort_unstable_by_key(|c| (c[1], c[u], c[a]));
        let (mut cells, mut drawn) = (Vec::new(), Vec::new());
        for row in island.chunk_by(|p, q| (p[1], p[u], p[a] + 1) == (q[1], q[u], q[a])) {
            if !row.iter().all(|&c| self.stands(c) && owners.same(c)) {
                return None;
            }
            let row: Vec<([i32; 3], Kind)> = row.iter().map(|&c| (c, self.ground.kind(c[0], c[1], c[2]))).collect();
            let mut faces = [row[0].0, row[row.len() - 1].0];
            (faces[0][a], faces[1][a]) = (faces[0][a] - 1, faces[1][a] + 1);
            if !self.comes_out(&row, changed, u) {
                return None;
            }
            drawn.extend(self.bare(faces, changed, |c| gone.contains(&c))?);
            cells.extend(row);
        }
        Some((cells, drawn))
    }

    /// Whether a row of a wall, from its one face to the other, comes out with what is beside it: thin for all that is in it,
    /// as it is for who runs into it, nothing that somebody put there, and no stud. What the world gave back is its own again.
    fn comes_out(&mut self, row: &[([i32; 3], Kind)], changed: &Changed, u: usize) -> bool {
        let thin_enough = |kind: Kind| thin(material(kind)).is_some_and(|gives| row.len() as u32 <= gives.deep) && !charged(kind);
        row.iter().all(|&(c, kind)| {
            thin_enough(kind) && changed.by(c) != ground::BUILT && crate::bay::piece_at(c).is_none() && !(material(kind) == WOOD && self.stud(c, u))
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
    pub(super) fn slabs(&mut self, gap: &Breach, torn: &Tear, a: usize) {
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
            let (first, mut told) = (self.next, false);
            let solid: Vec<([i32; 3], Kind)> = cells.iter().copied().filter(|(_, kind)| material(*kind) != GLASS).collect();
            // (Not past the far side of its own wall by more than it needs to turn.)
            let place = if order.iter().any(|o| o.0 == k) { self.room_for(&solid, a, if out[a] < 0.0 { -1 } else { 1 }) } else { None };
            if let Some(far) = place {
                let born = solid[0].0;
                // A board is not as thick as its cell: it weighs what one weighs (`thin`).
                let weight = |full: bool| solid.iter().map(|(_, kind)| crate::kinds::weighs(material(*kind)) * if full { 1.0 } else { thin(material(*kind)).map_or(1.0, |g| g.weighs) }).sum::<f32>();
                let weighs = weight(false) / weight(true);
                let high = solid.iter().map(|c| c.0[1] as f32).sum::<f32>() / solid.len() as f32;
                // (Either makes the slab of it or tells of its dust.)
                told = true;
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
                    b.pos[a] += far as f32;
                    let overhead = high > top as f32;
                    let aside = if overhead { CLEARS } else { 11.0 + 10.0 * chance(5) };
                    b.vel = add(add(scale(out, speed * (0.2 + 0.25 * chance(6))), scale(side, aside * to)), [0.0, if overhead { 4.0 } else { 8.0 + 12.0 * chance(7) }, 0.0]);
                    // It tips over the way they went, and turns a little.
                    b.spin = add(scale(side, 2.0 + 3.0 * chance(8)), [0.0, 2.0 * chance(9) - 1.0, 0.0]);
                }
                self.broken_out(first, gap.car);
                self.lies_about(first);
            }
            if !told {
                let (c, kind) = cells[cells.len() / 2];
                self.record(DUST, &[(c[0] as f32).to_bits(), (c[1] as f32).to_bits(), (c[2] as f32).to_bits(), kind as u32, cells.len() as u32]);
            }
        }
    }

    /// How far along `a` a slab of these cells can be put out of its wall, to the side of `way`, and be in nothing: as far as it needs to be clear of
    /// it, or up to what stands there. None: not even where it was.
    fn room_for(&mut self, cells: &[([i32; 3], Kind)], a: usize, way: i32) -> Option<i32> {
        let (lo, hi) = bounds(cells.iter().map(|c| c.0));
        let most = hi[a] - lo[a] + 2;
        let corner = self.origin;
        // Whoever is about, and every loose thing that is not broken out of the wall itself.
        let (mut low, mut high) = (corner.corner(lo), corner.corner(hi.map(|v| v + 1)));
        if way > 0 { high[a] += most as f32 } else { low[a] -= most as f32 }
        let meets = |lo: V, hi: V, of: V, to: V| (0..3).all(|k| lo[k] < to[k] && hi[k] > of[k]);
        let mut others: Vec<(V, V)> = self.list.iter().filter(|b| b.count > 0 && !self.strength.is_piece(b.id)).map(|b| b.aabb()).map(|b| (b.min, b.max)).filter(|o| meets(low, high, o.0, o.1)).collect();
        let bones = self.ragdolls.iter().flat_map(|r| r.ragdoll.bones.iter()).map(|b| ([0, 1, 2].map(|k| b.pos[k] - BONE), [0, 1, 2].map(|k| b.pos[k] + BONE)));
        others.extend(bones.filter(|o| meets(low, high, o.0, o.1)));
        let cars: Vec<usize> = self.drawn_alone.iter().copied().filter(|&k| self.drawn.may_meet(k, low, high)).collect();
        let mut best = None;
        for far in 0..=most {
            let free = cells.iter().all(|&(mut c, _)| {
                c[a] += way * far;
                let (of, to) = (corner.corner(c), corner.corner(c.map(|v| v + 1)));
                !self.ground.stops(c[0], c[1], c[2]) && !others.iter().any(|o| meets(of, to, o.0, o.1)) && !cars.iter().any(|&k| self.drawn.may_meet(k, of, to))
            });
            if !free {
                break;
            }
            best = Some(way * far);
        }
        best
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
