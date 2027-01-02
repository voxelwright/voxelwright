//! What a car goes through: a fence, a pane, a thin wall (#2017).
//!
//! A crash is solved first, and what it broke is emptied after (`crush`). So 10 cm of fence took everything a car had,
//! as a metre of concrete does, and then had a hole in it. Here a car that has come to something thin is asked, before
//! the two are pushed apart, whether it has the energy to break what is in its way. If it has, the car pays for those
//! cells and for setting them moving, nothing touches them any more, and it goes on. If not, or if what is there is
//! thick, or of concrete, steel or stone, nothing is changed and it is the crash it always was.
//!
//! Someone who runs with the strength of a given mass (`smash`, #2969) goes through the same things by the same rule: that
//! mass is what the cost is taken from, and nothing else of them is heavier. Who was given none is not asked.
//!
//! A motor boat (#2542) goes through boards, panes and the wooden piles of a pier the same way, and through no masonry.
//!
//! Every car of a step is asked of the same world, before any of it is changed. The world is opened after the solver
//! (`open_breaches`), where a crash's own damage is done too: until then the touches go by their places in the list.
use super::*;

mod tear;
#[cfg(test)]
pub(super) use tear::SLABS_IN_ALL;

/// How a thin thing of some stuff gives way to a car.
struct Thin {
    /// What it takes to break one cell out of it (joules).
    takes: f32,
    /// The share of a whole cell's weight that is there: a cell is 10 cm thick, and a board or a pane is not.
    weighs: f32,
    /// The most cells of it, one behind the other, that are thin.
    deep: u32,
}

/// None is for what no car goes through. A panel of boards as wide as a car gives at about 15 km/h and a garden wall
/// half a brick thick at 40. A wall of whole bricks holds, and the car is what breaks.
fn thin(material: u8) -> Option<Thin> {
    let (takes, weighs, deep) = match material {
        GLASS => (10.0, 0.1, 3),
        WOOD => (60.0, 0.3, 3),
        crate::kinds::PLASTER => (120.0, 0.3, 2),
        BRICK => (350.0, 1.0, 1),
        _ => return None,
    };
    Some(Thin { takes, weighs, deep })
}

/// The same for a cell of a shop's goods, a room's furniture or a window's joinery (`bay::light_built`): tins on a shelf, a
/// hollow counter. There is as much of it as there is, and a car goes as far into it as its speed takes it.
fn light(material: u8) -> Thin {
    let (takes, weighs) = match material {
        GLASS | crate::kinds::LAMP | LEAVES => (10.0, 0.1),
        WOOD => (60.0, 0.3),
        crate::kinds::STEEL => (60.0, 0.05),
        _ => (30.0, 0.15),
    };
    Thin { takes, weighs, deep: u32::MAX }
}

/// The same for a boat, which no masonry gives way to, however thin.
fn thin_to(boat: bool, material: u8) -> Option<Thin> {
    if boat && !matches!(material, WOOD | GLASS) { None } else { thin(material) }
}

/// One joule in the solver's units (kg·cell²/s², a cell 0.1 m).
const JOULE: f32 = 100.0;
/// The slowest a car breaks anything (cells a second: 7 km/h).
const SLOWEST: f32 = 20.0;
/// The slowest someone on foot does, between a walk and a jog (cells a second).
const RUNS: f32 = 30.0;
/// From here on a boat that has not the energy for a pile bumps it (cells a second): its whole blow is taken up by the
/// pile, which stands. As a crash (from 15) it was emptied like a blast's hole at walking pace.
const BUMPS: f32 = 10.0;
/// A fence's foot under the car's floor is no more than this through (cells), or it is a kerb or a floor.
const FOOT: i32 = 3;
/// How far over the car's roof is cleared (cells): it rises and dips on its springs while it goes through.
const HEADROOM: i32 = 2;
/// And beside it: the middles of the cells so far past its sides go too, or it would rub through a hole of its own size.
const BESIDE: f32 = 1.0;
/// The same beside someone on foot, who has to find the way back through it: a body 3 cells wide leaves 6.
const BESIDE_RUNNER: f32 = 1.5;
/// How much open room there has to be behind it (cells).
const ROOM: f32 = 8.0;
/// How far ahead of the car's nose is emptied (cells), and in steps of its travel: a fence met at a slant is not asked of
/// in every step. No further than `FURTHEST` for that, however fast it goes.
const AHEAD: f32 = 4.0;
const STEPS_AHEAD: f32 = 6.0;
/// And how far back from where it was met is looked (cells).
const BEHIND: f32 = 4.0;
const FURTHEST: f32 = 20.0;
/// Wood that stands so far over the car's roof (cells) is a trunk or a pole, which has rules of its own (`trunk.rs`, `knock.rs`). (Not for a boat:
/// what stands in the water is a pile, as tall as it may be.)
const TRUNK: i32 = 20;
/// To someone on foot, who meets a house's front at its door, wood that tall is a wall if it is wider than this (cells).
const WIDEST_POLE: i32 = 10;
/// Leaves no higher over the floor than this are a hedge's or a pot plant's, and how high a tree's are looked for (cells).
const HEDGE: i32 = 14;
const TREE_TOP: i32 = 320;
/// How far ahead of their nose someone on foot runs into furniture (cells): a little more than they go in a step.
const TOUCHING: f32 = 1.5;
/// How far under the car's floor a fence's foot is cleared, so that no stub is left as a kerb (cells).
const UNDER: i32 = 5;
/// How fast its pieces go up, and aside at the car's edges (cells a second), so that they do not ride on the bumper
/// into what comes next. And what that takes of the car for a kilogram of them, at the most.
const UP: f32 = 45.0;
const ASIDE: f32 = 40.0;
const TOSS: f32 = (UP * UP + ASIDE * ASIDE) / 2.0;
const HALF_CAR: f32 = 9.0;
/// The same for what someone on foot breaks, which the camera behind them sees them through: pieces no longer than `CRUMB`
/// cells, off to the sides. It takes no more than `TOSS`, which is what is paid for a kilogram of them.
const CRUMB: i32 = 3;
const RUNNER_UP: f32 = 30.0;
const RUNNER_ASIDE: f32 = 52.0;
const _: () = assert!((RUNNER_UP * RUNNER_UP + RUNNER_ASIDE * RUNNER_ASIDE) / 2.0 <= TOSS);
/// How far round and over what was cut is looked at for what it held up (cells).
const ROUND: i32 = 8;
const OVER: i32 = 40;

#[cfg(test)]
thread_local! {
    /// How many cells have been looked at for a way through.
    pub(super) static LOOKED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What is in a car's way and can be broken.
pub(super) struct Breach {
    /// The car's id: by the time it is opened, the list may have moved on.
    car: u32,
    /// Whether that is a boat, and whether it is someone on foot.
    boat: bool,
    runner: bool,
    /// The cells, and whether each is light built.
    cells: Vec<([i32; 3], Kind, bool)>,
    /// What is drawn of a broken piece of furniture and stands in no cell: the top of a table. It is emptied too.
    drawn: Vec<([i32; 3], Kind)>,
    /// Whether all of it is furniture.
    furniture: bool,
    /// The pieces of furniture in it, and where each of them stood.
    pieces: Vec<(crate::bay::Piece, Vec<[i32; 3]>)>,
    /// What they take (the solver's units) and what they weigh.
    energy: f32,
    weight: f32,
    /// Their middle.
    middle: V,
    /// What the car came to first of it.
    face: Kind,
    /// How the car, and they with it, goes on.
    vel: V,
    /// Whether it is a tree's stem (`trunk.rs`), whose crown comes down.
    tree: bool,
    /// The wall in it, if more of that is to come down with it (`tear.rs`).
    wall: Option<tear::Wall>,
}

/// Who changed the cells of a box of the world (`Ground::changed_by`).
struct Changed {
    lo: [i32; 3],
    size: [i32; 3],
    who: Option<Vec<u8>>,
}

impl Changed {
    /// Whether a cell is in it.
    fn asked(&self, c: [i32; 3]) -> bool {
        (0..3).all(|a| (0..self.size[a]).contains(&(c[a] - self.lo[a])))
    }

    /// Of a cell in it.
    fn by(&self, c: [i32; 3]) -> u8 {
        let Some(who) = &self.who else { return 0 };
        let [x, y, z] = [0, 1, 2].map(|a| c[a] - self.lo[a]);
        debug_assert!(self.asked(c), "a cell out of what was asked for");
        who[((y * self.size[2] + z) * self.size[0] + x) as usize]
    }
}

impl Breach {
    /// A tree's stem that a car has broken, met at `middle` (`trunk.rs`): it has paid for it.
    pub(super) fn of_a_tree(car: u32, cells: Vec<([i32; 3], Kind)>, middle: V, face: Kind, vel: V) -> Breach {
        let cells = cells.into_iter().map(|(at, kind)| (at, kind, false)).collect();
        Breach { car, boat: false, runner: false, cells, drawn: Vec::new(), furniture: false, pieces: Vec::new(), energy: 0.0, weight: 0.0, middle, face, vel, tree: true, wall: None }
    }
}

impl Bodies {
    /// Once a step, when it is known what touches what and before any of it is pushed. What it gives is gone for the cars
    /// that broke it in this step, and for the rest when it is opened, after the step.
    pub(super) fn break_through(&mut self, h: f32) -> Vec<Breach> {
        self.feel_bows();
        self.age_pieces();
        self.end_strength();
        // The hardest each vehicle meets the standing world in a level way, and no glance.
        let mut meets: Vec<(usize, V, V, f32, Option<V>)> = Vec::new();
        for t in &self.touches {
            if t.b != NONE || t.n[1].abs() > 0.5 {
                continue;
            }
            let b = &self.list[t.a];
            let fast = crate::math::fast_hypot(b.vel[0], b.vel[2]);
            let strong = self.strength_of(t.a).is_some();
            let Some(live) = b.live.as_ref().filter(|l| l.breaks_through() || !l.ghost && l.boat().is_some() || strong) else { continue };
            let slowest = if live.boat().is_some() { BUMPS } else if strong { RUNS } else { SLOWEST };
            if b.asleep || fast < slowest {
                continue;
            }
            let n = unit([t.n[0], 0.0, t.n[2]]);
            let closing = -dot(b.speed_at(t.ra), n);
            if closing <= slowest.max(GLANCE_SIN * fast) {
                continue;
            }
            let p = sub(add(b.pos, t.ra), scale(t.n, (-t.depth).max(0.0)));
            match meets.iter_mut().find(|m| m.0 == t.a) {
                Some(m) if closing <= m.3 => {}
                Some(m) => *m = (t.a, p, n, closing, t.ahead),
                None => meets.push((t.a, p, n, closing, t.ahead)),
            }
        }
        let mut gaps: Vec<Breach> = Vec::new();
        for (i, p, n, _, ahead) in meets {
            let Some(at) = self.touched(i, p, n, ahead) else { continue };
            // A tree has had its turn (`meet_trunks`).
            let strength = self.strength_of(i);
            if (strength.is_some() || self.list[i].live.as_ref().is_some_and(|l| l.breaks_through())) && self.trunk(at).is_some() {
                continue;
            }
            let Some(gap) = self.breach(i, at, n, h) else { continue };
            self.pay(i, p, n, gap, &mut gaps);
        }
        if !self.any_strong() {
            if !gaps.is_empty() {
                self.let_go(&gaps);
            }
            return gaps;
        }
        // What is drawn thinner than a cell touches nobody: a table's top is broken by who runs into it all the same.
        for i in 0..self.list.len() {
            if self.strength_of(i).is_none() || self.list[i].asleep || gaps.iter().any(|g| g.car == self.list[i].id) {
                continue;
            }
            let vel = self.list[i].vel;
            let fast = crate::math::fast_hypot(vel[0], vel[2]);
            if fast < RUNS {
                continue;
            }
            let n = [-vel[0] / fast, 0.0, -vel[2] / fast];
            let Some(gap) = self.brushed(i, n) else { continue };
            self.pay(i, self.list[i].pos, n, gap, &mut gaps);
        }
        if !gaps.is_empty() {
            self.let_go(&gaps);
        }
        gaps
    }

    /// Takes from who came to something what it costs to break it, and adds it to what is broken, if they have that.
    /// `p`: where they met it, `n`: the way its face looks, level.
    fn pay(&mut self, i: usize, p: V, n: V, mut gap: Breach, gaps: &mut Vec<Breach>) {
        let strength = self.strength_of(i);
        let out = scale(n, -1.0);
        // The car is pushed where the middle of it is, at its own height: what it breaks does not pitch it.
        let b = &self.list[i];
        let side = [out[2], 0.0, -out[0]];
        let arm = add(scale(out, dot(sub(p, b.pos), out)), scale(side, dot(sub(gap.middle, b.pos), side)));
        // (Nor does it turn someone on foot, whose legs hold them up: they are pushed in their middle.)
        let arm = if strength.is_some() { [0.0; 3] } else { arm };
        // (How fast it closes there, and not where it was met: pushed back by what another corner of a turning car
        // did, it came out with more than it went in with.)
        let closing = dot(b.speed_at(arm), out);
        let lever = cross(arm, out);
        let heavy = strength.unwrap_or_else(|| 1.0 / (b.inv_mass + dot(lever, b.turn_resist(lever))));
        let left = closing * closing - 2.0 * gap.energy / heavy;
        let breaks = closing > if strength.is_some() { RUNS } else { SLOWEST } && left > 0.0;
        if !breaks && (closing <= BUMPS || b.live.as_ref().is_none_or(|l| l.boat().is_none())) {
            return;
        }
        // What it broke goes on with it. A boat that only bumps is stopped there.
        let after = if breaks { left.sqrt() * heavy / (heavy + gap.weight) } else { 0.0 };
        // (What someone on foot is pushed with is what slows their own weight so much.)
        let push = if strength.is_some() { 1.0 / b.inv_mass } else { heavy } * (closing - after);
        let car = &mut self.list[i];
        car.vel = sub(car.vel, scale(out, push * car.inv_mass));
        car.spin = sub(car.spin, car.turn_resist(scale(lever, push)));
        if let Some(live) = car.live.as_mut().filter(|_| strength.is_some()) {
            // What they broke through is no blow to them (`jolt`).
            live.was = sub(live.was, scale(out, push * car.inv_mass));
        }
        let (id, on, took) = (car.id, add(car.pos, arm), push * car.inv_mass);
        let again = if self.feels(i, took, 0, n, on) { living::STRUCK_AGAIN[0] } else { 0 };
        self.struck.push(living::Struck {
            a: id,
            b: 0,
            at: on,
            // Told as the wall that would have cost it as much: a panel of boards at 50 km/h is no crash at 50.
            speed: (closing * closing - after * after).max(0.0).sqrt(),
            push,
            kinds: [crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN), gap.face],
            flags: 1 | if breaks { 4 } else { 0 } | if strength.is_some() { 8 } else { 0 } | again,
            took: [took, 0.0],
            way: n,
        });
        if breaks {
            if strength.is_some() {
                self.breaks_once(id);
                for (piece, cells) in gap.pieces.drain(..) {
                    self.spends(id, piece, cells);
                }
            }
            gap.vel = scale(out, after);
            gaps.push(gap);
        }
    }

    /// Who changed the cells from `lo` up to `hi`.
    fn changed(&self, lo: [i32; 3], hi: [i32; 3]) -> Changed {
        Changed { lo, size: [0, 1, 2].map(|a| hi[a] - lo[a]), who: self.ground.changed_by(lo, hi) }
    }

    /// Whether what stands in a cell is light built and the building's own to someone on foot: what anyone put there since
    /// is not, be it of the same stuff. What the world put back is, if it is the very same.
    fn own(&mut self, changed: &Changed, c: [i32; 3]) -> bool {
        match changed.by(c) {
            0 => self.light_built(false, c),
            ground::GIVEN => crate::bay::light_built(c[0], c[1], c[2]) == self.ground.kind(c[0], c[1], c[2]) && self.light_built(false, c),
            _ => false,
        }
    }

    /// The pieces of furniture that someone on foot runs into in this step (`bay::piece_at`), one of them perhaps met at
    /// `at`: what of them is drawn where their body is, and a little ahead of it. Nothing over their head, nothing they stand on,
    /// and nothing behind what stands in front of them and is not broken with it (`with`).
    /// Answers how far to each side their body reaches, too.
    fn furniture(&mut self, who: usize, dir: V, at: Option<[i32; 3]>, with: &[([i32; 3], Kind, bool)]) -> (Vec<crate::bay::Piece>, f32) {
        let sole = self.sole(who);
        let b = &self.list[who];
        let (lo, hi, pos) = (scale(b.com, -1.0), sub(b.size.map(|v| v as f32), b.com), self.origin.told(b.pos));
        let side = [-dir[2], 0.0, dir[0]];
        let (mut wide, mut nose, mut low, mut top) = (0.0f32, 0.0f32, f32::MAX, f32::MIN);
        for k in 0..8 {
            let r = turn(b.rot, [0, 1, 2].map(|a| if k >> a & 1 == 0 { lo[a] } else { hi[a] }));
            (wide, nose, low, top) = (wide.max(dot(r, side).abs()), nose.max(dot(r, dir)), low.min(pos[1] + r[1]), top.max(pos[1] + r[1]));
        }
        let mut found: Vec<crate::bay::Piece> = Vec::new();
        if let Some(c) = at
            && let Some(piece) = crate::bay::piece_at(c)
        {
            let changed = self.changed(c, c.map(|v| v + 1));
            if self.own(&changed, c) {
                found.push(piece);
            }
        }
        let met = found.len();
        let reach = (wide + nose).ceil() as i32 + 2;
        let (x, z) = (pos[0].floor() as i32, pos[2].floor() as i32);
        let mut columns: Vec<(f32, f32, i32, i32)> = Vec::new();
        for (cx, cz) in (-reach..=reach).flat_map(|dx| (-reach..=reach).map(move |dz| (x + dx, z + dz))) {
            let r = [cx as f32 + 0.5 - pos[0], 0.0, cz as f32 + 0.5 - pos[2]];
            let (ahead, aside) = (dot(r, dir), dot(r, side).abs());
            if (0.0..nose + TOUCHING).contains(&ahead) && aside <= wide + 0.5 {
                columns.push((ahead, aside, cx, cz));
            }
        }
        let high = [sole, top.ceil() as i32];
        for &(.., cx, cz) in &columns {
            crate::bay::pieces_in(cx, cz, high, &mut found);
        }
        if found.len() > met {
            // How far they get: to the first thing that stands at the height of their body (they step over the rest).
            columns.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
            let low = low.floor() as i32;
            let changed = self.changed([x - reach, low, z - reach], [x + reach + 1, high[1], z + reach + 1]);
            let holds = columns.iter().find(|&&(_, aside, cx, cz)| {
                aside < wide + 0.3
                    && (low..high[1]).any(|y| {
                        let c = [cx, y, cz];
                        self.stands(c) && !with.iter().any(|w| w.0 == c) && !(crate::bay::piece_at(c).is_some() && self.own(&changed, c))
                    })
            });
            if let Some(&(far, ..)) = holds {
                found.truncate(met);
                for &(.., cx, cz) in columns.iter().take_while(|c| c.0 < far - 0.5) {
                    crate::bay::pieces_in(cx, cz, high, &mut found);
                }
            }
        }
        self.unspent(self.list[who].id, &mut found);
        (found, wide)
    }

    /// Adds the furniture that `who` runs into to what is broken, each piece whole: what stands of it, and what is drawn and
    /// stands in no cell, all of the stuff it is drawn in. What is in their way takes what it takes to break, and the
    /// rest of it, which comes apart with that, to be moved. A cell that is a wall's as well is the wall's, and one that
    /// someone built there is theirs.
    fn take_pieces(&mut self, who: usize, dir: V, at: Option<[i32; 3]>, found: &mut Breach) {
        let (pieces, wide) = self.furniture(who, dir, at, &found.cells);
        let pos = self.origin.told(self.list[who].pos);
        for piece in pieces {
            let (had, drawn, energy, weighed) = (found.cells.len(), found.drawn.len(), found.energy, found.weight);
            #[cfg(test)]
            LAID_OUT.with(|n| n.set(n.get() + 1));
            let cells = crate::bay::piece_cells(piece);
            if cells.is_empty() {
                continue;
            }
            let (lo, hi) = bounds(cells.iter().map(|c| c.0));
            let changed = self.changed(lo, hi.map(|v| v + 1));
            // Where it stood: what of it goes now, and what is gone.
            let mut stood: Vec<[i32; 3]> = Vec::new();
            for (c, cell) in cells {
                if cell.shared && !cell.stands {
                    continue;
                }
                let there = self.ground.kind(c[0], c[1], c[2]);
                if cell.stands && there == 0 {
                    stood.push(c);
                }
                // A cell that only some of it is in weighs so much less.
                let share = if cell.stands && there != 0 && self.own(&changed, c) && !charged(there) {
                    stood.push(c);
                    found.cells.push((c, cell.kind, true));
                    1.0
                } else if !cell.stands && there == 0 {
                    found.drawn.push((c, cell.kind));
                    cell.share
                } else {
                    continue;
                };
                let gives = light(material(cell.kind));
                let weight = share * gives.weighs * crate::kinds::weighs(material(cell.kind));
                let aside = (c[2] as f32 + 0.5 - pos[2]) * dir[0] - (c[0] as f32 + 0.5 - pos[0]) * dir[2];
                let takes = if aside.abs() <= wide + 0.5 { share * gives.takes * JOULE } else { 0.0 };
                found.energy += takes + weight * TOSS;
                found.weight += weight;
            }
            if found.cells.len() > had {
                found.pieces.push((piece, stood));
            } else {
                // What is left of one that was broken before is no piece, and costs nothing again.
                found.drawn.truncate(drawn);
                (found.energy, found.weight) = (energy, weighed);
                self.spends(self.list[who].id, piece, stood);
            }
        }
    }

    /// The furniture that someone on foot runs into without touching it, if that is all there is to break.
    fn brushed(&mut self, who: usize, n: V) -> Option<Breach> {
        let mut found = Breach { car: self.list[who].id, boat: false, runner: true, cells: Vec::new(), drawn: Vec::new(), furniture: true, pieces: Vec::new(), energy: 0.0, weight: 0.0, middle: [0.0; 3], face: 0, vel: [0.0; 3], tree: false, wall: None };
        self.take_pieces(who, scale(n, -1.0), None, &mut found);
        let &(at, face, _) = found.cells.first()?;
        found.face = face;
        self.middle_of(&mut found, at);
        Some(found)
    }

    /// Where the middle of what was found is. `at`: a cell of it, or near it.
    fn middle_of(&self, found: &mut Breach, at: [i32; 3]) {
        let cells = || found.cells.iter().map(|c| c.0).chain(found.drawn.iter().map(|c| c.0));
        let middle = cells().fold([0.0f32; 3], |m, c| add(m, [(c[0] - at[0]) as f32, (c[1] - at[1]) as f32, (c[2] - at[2]) as f32]));
        found.middle = add(add(self.origin.corner(at), [0.5; 3]), scale(middle, 1.0 / cells().count() as f32));
    }

    /// The cars that broke something touch none of what was broken any more: of two side by side, the second met what the
    /// first had broken. Whatever else lies against it has met it as it stood, and is let go when it is opened: a thing
    /// thrown at it, let through in the middle of a step, would be past what stands behind.
    fn let_go(&mut self, gaps: &[Breach]) {
        let mut gone: Vec<[i32; 3]> = gaps.iter().flat_map(|g| g.cells.iter().map(|c| c.0)).collect();
        gone.sort_unstable();
        let mut touches = std::mem::take(&mut self.touches);
        touches.retain(|t| {
            if t.b != NONE || !gaps.iter().any(|g| g.car == self.list[t.a].id) {
                return true;
            }
            let p = sub(add(self.list[t.a].pos, t.ra), scale(t.n, (-t.depth).max(0.0)));
            self.touched(t.a, p, t.n, t.ahead).is_none_or(|c| gone.binary_search(&c).is_err())
        });
        self.touches = touches;
    }

    /// The world's cell that a body's touch is with. `p`: where it is met, going straight back from its face. One that is
    /// still ahead is known, and is not there for a body that goes past at a slant.
    fn touched(&mut self, body: usize, p: V, n: V, ahead: Option<V>) -> Option<[i32; 3]> {
        match ahead {
            Some(to) => Some(self.origin.cell(add(self.list[body].pos, to))),
            None => self.met(p, n).or_else(|| self.beside(p)),
        }
    }

    /// The cell nearest to a place that has one beside it. (The face of a fence that stands at a slant is a staircase, and
    /// a car that meets it may touch between two of the steps.)
    fn beside(&mut self, p: V) -> Option<[i32; 3]> {
        let at = self.origin.cell(p);
        let mut best: Option<([i32; 3], f32)> = None;
        for k in 0..27 {
            let c = [at[0] + k % 3 - 1, at[1] + k / 3 % 3 - 1, at[2] + k / 9 - 1];
            let off = sub(add(self.origin.corner(c), [0.5; 3]), p);
            let far = dot(off, off);
            if best.is_none_or(|b| far < b.1) && self.ground.stops(c[0], c[1], c[2]) {
                best = Some((c, far));
            }
        }
        best.map(|b| b.0)
    }

    /// Whether something stands in a cell that a car does not simply plough (`gather_step_contacts`).
    fn stands(&mut self, c: [i32; 3]) -> bool {
        #[cfg(test)]
        LOOKED.with(|n| n.set(n.get() + 1));
        self.ground.stops(c[0], c[1], c[2]) && !rubble(self.ground.kind(c[0], c[1], c[2]))
    }

    /// Whether what goes up from a cell is a wall of boards, and no post or trunk: wider along `u` than any of those is, all
    /// the way up to where that matters. (With its panes and frames: a front's piers between two windows are of it.)
    fn boarded(&mut self, c: [i32; 3], u: usize) -> bool {
        (0..=TRUNK).all(|up| {
            let mut wide = 1;
            for way in [-1, 1] {
                let goes_on = |k: &i32| {
                    let mut c = [c[0], c[1] + up, c[2]];
                    c[u] += k * way;
                    self.ground.stops(c[0], c[1], c[2])
                };
                wide += (1..=WIDEST_POLE).take_while(goes_on).count() as i32;
            }
            wide > WIDEST_POLE
        })
    }

    /// Whether any wood among these is a tree's: followed up from cell to cell it comes among leaves, higher than a hedge is.
    /// What is nailed to a stem, and what a crown lies on, counts as the tree: it cannot be told from it.
    fn of_trees(&mut self, cells: &[([i32; 3], Kind, bool)], sole: i32) -> bool {
        let mut tops: Vec<[i32; 3]> = cells.iter().filter(|(_, kind, light)| !light && material(*kind) == WOOD).map(|c| c.0).collect();
        tops.sort_unstable_by_key(|c| (c[0], c[2], -c[1]));
        tops.dedup_by_key(|c| (c[0], c[2]));
        tops.into_iter().any(|mut c| {
            while c[1] < sole + TREE_TOP {
                // (A stem that stands free there is known by its shape, wherever its leaves are.)
                if (c[1] - sole) % 8 == 0 && self.trunk(c).is_some() {
                    return true;
                }
                let mut is = |x: i32, y: i32, z: i32| material(self.ground.kind(c[0] + x, c[1] + y, c[2] + z));
                if c[1] >= sole + HEDGE && [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]].iter().any(|d| is(d[0], d[1], d[2]) == LEAVES) {
                    return true;
                }
                // Straight up, or a stem that leans.
                let Some([x, z]) = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]].into_iter().find(|d| is(d[0], 1, d[1]) == WOOD) else { return false };
                c = [c[0] + x, c[1] + 1, c[2] + z];
            }
            false
        })
    }

    /// Whether what stands in a cell is light built, and still what the building has there. No boat is asked.
    fn light_built(&mut self, boat: bool, c: [i32; 3]) -> bool {
        !boat && match crate::bay::light_built(c[0], c[1], c[2]) {
            0 => false,
            kind => material(kind) == material(self.ground.kind(c[0], c[1], c[2])),
        }
    }

    /// Whether what stands in a cell gives way to someone on foot as light built things do. Steel, stone and concrete do so
    /// only as part of a piece of furniture: in a counter, a lift or a front that is built in they stand.
    fn gives_to_a_runner(&mut self, changed: &Changed, c: [i32; 3]) -> bool {
        self.own(changed, c) && (!matches!(material(self.ground.kind(c[0], c[1], c[2])), crate::kinds::STEEL | crate::kinds::ROCK | crate::kinds::CONCRETE) || crate::bay::piece_at(c).is_some())
    }

    /// What stands in this car's way round the cell it met, if all of it is thin and of what breaks. `n`: the way the face
    /// it met looks, level.
    fn breach(&mut self, car: usize, at: [i32; 3], n: V, h: f32) -> Option<Breach> {
        let b = &self.list[car];
        let live = b.live.as_ref()?;
        let boat = live.boat().is_some();
        // (A boat has no hull of a car's kind: its cells fill their box.)
        let runner = self.strength_of(car).is_some();
        if thin_to(boat, material(self.ground.kind(at[0], at[1], at[2]))).is_none() {
            let gives = if runner { let changed = self.changed(at, at.map(|v| v + 1)); self.gives_to_a_runner(&changed, at) } else { self.light_built(boat, at) };
            if !gives {
                return None;
            }
        }
        let b = &self.list[car];
        let live = b.live.as_ref()?;
        // (Nor has someone on foot.)
        let (lo, hi) = if boat || runner { (scale(b.com, -1.0), sub(b.size.map(|v| v as f32), b.com)) } else { live.hull.as_deref()?.bounds() };
        let fast = crate::math::fast_hypot(b.vel[0], b.vel[2]);
        let (dir, pos) = ([b.vel[0] / fast, 0.0, b.vel[2] / fast], self.origin.told(b.pos));
        let side = [-dir[2], 0.0, dir[0]];
        // How wide the car is across its way, how far its nose is, and from where to where it is high there.
        let (mut wide, mut nose, mut high) = ([f32::MAX, f32::MIN], f32::MIN, [f32::MAX, f32::MIN]);
        for k in 0..8 {
            let r = turn(b.rot, [0, 1, 2].map(|a| if k >> a & 1 == 0 { lo[a] } else { hi[a] }));
            let (across, along) = (dot(r, side), dot(r, dir));
            wide = [wide[0].min(across), wide[1].max(across)];
            nose = nose.max(along);
            if along > 0.0 {
                high = [high[0].min(pos[1] + r[1]), high[1].max(pos[1] + r[1])];
            }
        }
        let beside = if runner { BESIDE_RUNNER } else { BESIDE };
        let wide = [wide[0] - beside, wide[1] + beside];
        // From where it was met: what the car has beside it or behind that is met when it is met.
        let met = dot([at[0] as f32 + 0.5 - pos[0], 0.0, at[2] as f32 + 0.5 - pos[2]], dir) - BEHIND;
        let empties = nose + AHEAD + (fast * h * STEPS_AHEAD).min(FURTHEST);
        let sees = empties + ROOM;
        // How far through a thing is, is asked the way its face looks, whichever way the car comes at it: along the way the
        // car went, a pane met at more than 45 degrees was as deep as it is long.
        let a = if n[0].abs() >= n[2].abs() { 0 } else { 2 };
        let u = 2 - a;
        let corners = [(met, wide[0]), (met, wide[1]), (sees, wide[0]), (sees, wide[1])].map(|(f, s)| [pos[a] + dir[a] * f + side[a] * s, pos[u] + dir[u] * f + side[u] * s]);
        let span = |k: usize| {
            let (low, top) = corners.iter().fold((f32::MAX, f32::MIN), |(l, t), c| (l.min(c[k]), t.max(c[k])));
            (low.floor() as i32, top.ceil() as i32)
        };
        let ((a0, a1), (u0, u1)) = (span(0), span(1));
        let (floor, roof) = (high[0].floor() as i32, high[1].ceil() as i32 + HEADROOM);
        // (Someone on foot has their legs under that: to where they stand, and nothing of what they stand on.)
        let under = if runner { self.sole(car).max(floor - UNDER) } else { floor - UNDER };
        // How far ahead of the car's middle a cell is, and how far to its side.
        let off = |c: [i32; 3]| {
            let r = [c[0] as f32 + 0.5 - pos[0], 0.0, c[2] as f32 + 0.5 - pos[2]];
            (dot(r, dir), dot(r, side))
        };
        // (A fast car is in the second layer of a wall before it is known to have met the first.)
        let mut face = at;
        let out = if n[a] > 0.0 { 1 } else { -1 };
        for _ in 0..FOOT {
            let next = [0, 1, 2].map(|k| face[k] + if k == a { out } else { 0 });
            if !self.stands(next) {
                break;
            }
            face = next;
        }
        let face = self.ground.kind(face[0], face[1], face[2]);
        // (As far beyond that as a row is followed.)
        let changed = runner.then(|| {
            let (mut lo, mut hi) = ([0, under, 0], [0, roof, 0]);
            (lo[a], hi[a], lo[u], hi[u]) = (a0 - FOOT - 2, a1 + FOOT + 2, u0, u1);
            self.changed(lo, hi)
        });
        let is_light = |bodies: &mut Bodies, c: [i32; 3]| match &changed {
            Some(changed) => bodies.gives_to_a_runner(changed, c),
            None => bodies.light_built(boat, c),
        };
        let mut found = Breach { car: self.list[car].id, boat, runner, cells: Vec::new(), drawn: Vec::new(), furniture: false, pieces: Vec::new(), energy: 0.0, weight: 0.0, middle: [0.0; 3], face, vel: [0.0; 3], tree: false, wall: None };
        for across in u0..u1 {
            // What was cut in the row over this one: under the car's floor only the foot of that goes, and no kerb.
            let mut over: Vec<[i32; 2]> = Vec::new();
            for y in (under..roof).rev() {
                if y < floor && over.is_empty() {
                    break;
                }
                let cell = |along: i32| {
                    let mut c = [0, y, 0];
                    (c[a], c[u]) = (along, across);
                    c
                };
                let (held, mut done) = (std::mem::take(&mut over), a0);
                for along in a0..a1 {
                    let (f, s) = off(cell(along));
                    if along < done || !(met..sees).contains(&f) || s < wide[0] || s > wide[1] {
                        continue;
                    }
                    if y < floor && !held.iter().any(|h| (h[0]..h[1]).contains(&along)) || !self.stands(cell(along)) {
                        continue;
                    }
                    if is_light(self, cell(along)) {
                        let c = cell(along);
                        let kind = self.ground.kind(c[0], c[1], c[2]);
                        if charged(kind) {
                            return None;
                        }
                        if f < empties {
                            found.cells.push((c, kind, true));
                            over.push([along, along + 1]);
                        }
                        continue;
                    }
                    // All of what stands here, one cell behind the other, as far as anything thin goes: it goes whole or not
                    // at all, and which way round it is built is the same.
                    let (mut from, mut to) = (along, along + 1);
                    while along - from <= FOOT && self.stands(cell(from - 1)) && !is_light(self, cell(from - 1)) {
                        from -= 1;
                    }
                    while to - along <= FOOT && self.stands(cell(to)) && !is_light(self, cell(to)) {
                        to += 1;
                    }
                    done = to;
                    let (mut most, mut live) = (FOOT, false);
                    let row: Vec<([i32; 3], Kind, bool)> = (from..to).map(|k| { let c = cell(k); (c, self.ground.kind(c[0], c[1], c[2]), false) }).collect();
                    for &(_, kind, _) in &row {
                        most = most.min(thin_to(boat, material(kind)).map_or(0, |g| g.deep as i32));
                        live |= charged(kind);
                    }
                    let gives = to - from <= most;
                    if y < floor && !gives {
                        // Under the car, the road or a floor.
                        continue;
                    }
                    if !gives || live {
                        return None;
                    }
                    if !boat && y == roof - 1 && row.iter().any(|&(c, kind, _)| material(kind) == WOOD && (1..=TRUNK).all(|up| material(self.ground.kind(c[0], y + up, c[2])) == WOOD) && !(runner && self.boarded(c, u))) {
                        return None;
                    }
                    if off(cell(from)).0.min(off(cell(to - 1)).0) < empties {
                        found.cells.extend(row);
                        over.push([from, to]);
                    }
                }
            }
        }
        if runner {
            // Furniture goes whole if they run into it, and is left whole if they do not.
            found.cells.retain(|&(c, _, is_light)| !is_light || crate::bay::piece_at(c).is_none());
        }
        for &(_, kind, is_light) in &found.cells {
            let Some(gives) = (if is_light { Some(light(material(kind))) } else { thin(material(kind)) }) else { continue };
            let weight = gives.weighs * crate::kinds::weighs(material(kind));
            found.energy += gives.takes * JOULE + weight * TOSS;
            found.weight += weight;
        }
        if runner {
            found.furniture = found.cells.is_empty();
            if self.tears(car) {
                found.wall = Some(tear::Wall { thin: a, cells: found.cells.iter().map(|c| c.0).collect() });
            }
            self.take_pieces(car, dir, Some(at), &mut found);
        }
        if found.cells.is_empty() || runner && self.of_trees(&found.cells, under) {
            return None;
        }
        self.middle_of(&mut found, at);
        // A lamp or a pole that it had not the energy for still stands (`knock_down`).
        (!self.by_a_thing(at, found.energy)).then_some(found)
    }

    /// When the step is done: empties what was broken through in it. A few pieces fly up and aside on the way the car
    /// goes, the rest is dust, and what it leaves unheld comes loose.
    pub(super) fn open_breaches(&mut self, gaps: Vec<Breach>) {
        for mut gap in gaps {
            // (Two cars may have broken the same, or a crash emptied some of it since.)
            // (A plant's leaves stop nobody, and go with the pot.)
            let runner = gap.runner;
            gap.cells.retain(|&(c, _, is_light)| self.ground.stops(c[0], c[1], c[2]) || runner && is_light && self.ground.kind(c[0], c[1], c[2]) != 0);
            if gap.cells.is_empty() {
                continue;
            }
            // (The picture is told in the same rows: in what is air to a body they change nothing else.)
            gap.drawn.retain(|&(c, _)| self.ground.kind(c[0], c[1], c[2]) == 0);
            gap.cells.extend(std::mem::take(&mut gap.drawn).into_iter().map(|(c, kind)| (c, kind, true)));
            let way = gap.wall.as_ref().map_or(0, |w| w.thin);
            let torn = gap.wall.take().map(|wall| self.tear(&gap, &wall)).filter(|t| !t.cells.is_empty());
            let more = torn.iter().flat_map(|t| t.cells.iter().map(|c| c.0).chain(t.drawn.iter().copied()));
            let mut runs: Vec<Run> = gap.cells.iter().map(|c| c.0).chain(more).map(|c| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect();
            runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
            // (A cell of the picture may be told twice: it lies on two plates of a tear.)
            runs.dedup_by(|b, a| a.y == b.y && a.z == b.z && a.x1 >= b.x0 && { a.x1 = a.x1.max(b.x1); true });
            self.change(runs);
            self.crushes += 1;
            let _cause = anomalies::scope_cause(anomalies::CAUSE_POST_SOLVE_CRUSH, gap.car, u32::from(material(gap.face)));
            let (lo, hi) = bounds(gap.cells.iter().map(|c| c.0));
            let (before, speed) = (self.next, dot(gap.vel, gap.vel).sqrt().max(1.0));
            let at = [0, 1, 2].map(|a| (lo[a] + hi[a]) / 2);
            let topped = gap.cells.iter().any(|&(c, ..)| c[1] == hi[1] && self.ground.solid(c[0], c[1] + 1, c[2]));
            // What a pile held up comes down whole: with every piece of the budget spent on the pile, it went as dust.
            let most = if (gap.boat || gap.tree) && topped { CRASH_LUMPS.saturating_sub(1) } else { CRASH_LUMPS };
            // A board is not as thick as its cell: it weighs what the car paid to move. So what is of another share is
            // another piece, or a piece of brick and plaster would weigh as all brick does.
            let share = |kind: Kind, is_light: bool| if is_light { light(material(kind)).weighs } else { thin(material(kind)).map_or(1.0, |gives| gives.weighs) };
            let mut shares: Vec<f32> = gap.cells.iter().filter(|(_, kind, _)| material(*kind) != GLASS).map(|&(_, kind, is_light)| share(kind, is_light)).collect();
            shares.sort_unstable_by(f32::total_cmp);
            shares.dedup();
            if gap.furniture {
                // The pieces of a table are of its top, and not of the iron under it.
                let cells = |weighs: f32| gap.cells.iter().filter(|&&(_, kind, is_light)| material(kind) != GLASS && share(kind, is_light) == weighs).count();
                shares.sort_by_key(|&weighs| std::cmp::Reverse(cells(weighs)));
            }
            for weighs in shares {
                let mut lumps = Lumps::default();
                let grid = if gap.runner { [CRUMB; 3] } else { [7, 6, 7] };
                for &(c, kind, _) in gap.cells.iter().filter(|(_, kind, is_light)| material(*kind) != GLASS && share(*kind, *is_light) == weighs) {
                    lumps.entry([0, 1, 2].map(|a| c[a].div_euclid(grid[a]))).or_default().push((c, kind));
                }
                let first = self.next;
                let most = most.saturating_sub((first - before) as usize);
                if gap.runner {
                    // The rest of it is dust where it was.
                    let (pieces, rest) = at_the_edges(lumps, &gap, most);
                    self.lumps_from_map(pieces, Vec::new(), at, 0, most);
                    self.broken_out(first, gap.car);
                    self.lumps_from_map(rest, Vec::new(), at, 0, 0);
                } else {
                    self.lumps_from_map(lumps, Vec::new(), at, 0, most);
                }
                for b in self.list.iter_mut().filter(|b| b.id >= first) {
                    b.inv_mass /= weighs;
                    b.inv_inertia = b.inv_inertia.map(|row| scale(row, 1.0 / weighs));
                    let off = sub(b.pos, gap.middle);
                    let across = (off[0] * gap.vel[2] - off[2] * gap.vel[0]) / speed;
                    if gap.runner {
                        // Out of the hole at its far side, or it hung on the edge of that and fell in their way back; and off
                        // to its own side at once, so that it does not fly along with them.
                        let out = scale(gap.vel, 1.0 / speed);
                        let far = gap.cells.iter().map(|(c, ..)| dot(sub(add(self.origin.corner(*c), [0.5; 3]), b.pos), out)).fold(0.0, f32::max);
                        b.pos = add(b.pos, scale(out, far + 0.5 * CRUMB as f32 + 0.5));
                        let aside = scale([gap.vel[2], 0.0, -gap.vel[0]], RUNNER_ASIDE * if across < 0.0 { -1.0 } else { 1.0 } / speed);
                        b.vel = add(add(gap.vel, aside), [0.0, RUNNER_UP, 0.0]);
                        continue;
                    }
                    let aside = scale([gap.vel[2], 0.0, -gap.vel[0]], ASIDE * (across / HALF_CAR).clamp(-1.0, 1.0) / speed);
                    b.vel = add(add(gap.vel, aside), [0.0, UP, 0.0]);
                }
            }
            if gap.tree {
                let foot = [at[0], hi[1], at[2]];
                let (top, crown) = self.tree_over(foot).unwrap_or((foot[1] + 128, i32::MAX));
                self.release_tree(foot, 2, top, crown, before, CRASH_LUMPS, material(gap.face));
                continue;
            }
            // What the opening and the tear held up, and not what the slabs are taken from.
            let spent = (self.next - before) as usize;
            let (mut lo, mut hi, mut topped) = (lo, hi, topped);
            if let Some(torn) = &torn {
                self.slabs(&gap, torn, way);
                let (low, high) = bounds(torn.cells.iter().map(|c| c.0));
                (lo, hi) = ([0, 1, 2].map(|a| lo[a].min(low[a])), [0, 1, 2].map(|a| hi[a].max(high[a])));
                topped |= torn.cells.iter().any(|(c, _)| self.ground.solid(c[0], c[1] + 1, c[2]));
            }
            // Nothing stood on it: a lamp over it hangs on a wire thinner than a cell, and would be taken for loose.
            if gap.furniture && !topped {
                continue;
            }
            // What the whole of it held up, and not only what was over the place the car met: the top of a wide pane hung there.
            let left = CRASH_LUMPS.saturating_sub(spent);
            // (As far up as that may be, if anything stands on it.)
            let over = if topped { OVER } else { ROUND };
            if let Some(loose) = torn.as_ref().map(|t| t.loose) {
                // As far round it as round an opening, and no farther in front of the wall and behind it: a box as deep as a tear is
                // wide let a table's top go that had hung there on its own. Under it only the floor is in the box, and stays: what
                // is lowest in a box counts as held, and hangs on for good if it is no floor. A floor looked at from farther under
                // and so far to all sides was found to carry less than it does.
                // (Farther only round what the tear left on nothing: an awning reaches out over the pavement.)
                let (mut low, mut high) = ([lo[0] - ROUND, lo[1] - 1, lo[2] - ROUND], [hi[0] + ROUND, hi[1] + over, hi[2] + ROUND]);
                if let Some((from, to)) = loose {
                    (low, high) = ([0, 1, 2].map(|a| low[a].min(from[a] - 1)), [0, 1, 2].map(|a| high[a].max(to[a] + 1)));
                }
                let size = [0, 1, 2].map(|a| (high[a] - low[a] + 1) as usize);
                self.release_within(low, size, ([(lo[0] + hi[0]) / 2, hi[1] + 1, (lo[2] + hi[2]) / 2], 0), left, 0);
                continue;
            }
            let (wide, below) = ((hi[0] - lo[0]).max(hi[2] - lo[2]) + 1 + 2 * ROUND, hi[1] - lo[1] + 1 + ROUND);
            let size = [wide, (below + over).max(2 * below), wide].map(|s| s as usize);
            self.release_box_below_tagged([(lo[0] + hi[0]) / 2, hi[1] + 1, (lo[2] + hi[2]) / 2], 0, size, below, left, 0);
        }
    }
}

#[cfg(test)]
thread_local! {
    /// How many times a piece of furniture was laid out, which is most of what one costs.
    pub(super) static LAID_OUT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Cells by the piece they make.
type Lumps = Map<[i32; 3], Vec<([i32; 3], Kind)>>;

/// The lowest and the highest of some cells.
pub(super) fn bounds(cells: impl Iterator<Item = [i32; 3]>) -> ([i32; 3], [i32; 3]) {
    cells.fold(([i32::MAX; 3], [i32::MIN; 3]), |(lo, hi), c| ([0, 1, 2].map(|a| lo[a].min(c[a])), [0, 1, 2].map(|a| hi[a].max(c[a]))))
}

/// Of what someone on foot broke, the `most` pieces nearest the sides of the hole, from all over its height; and the rest.
fn at_the_edges(lumps: Lumps, gap: &Breach, most: usize) -> (Lumps, Lumps) {
    let across = |cells: &[([i32; 3], Kind)]| {
        let c = cells[0].0;
        ((c[0] - gap.cells[0].0[0]) as f32 * gap.vel[2] - (c[2] - gap.cells[0].0[2]) as f32 * gap.vel[0]) / dot(gap.vel, gap.vel).sqrt().max(1.0)
    };
    let (low, top) = lumps.values().map(|c| across(c)).fold((f32::MAX, f32::MIN), |(l, t), v| (l.min(v), t.max(v)));
    let whole = |cells: &[([i32; 3], Kind)]| cells.len() >= CRUMB as usize;
    let mut edge: Vec<[i32; 3]> = lumps.iter().filter(|(_, c)| whole(c) && (across(c) - low).min(top - across(c)) < 1.0).map(|(k, _)| *k).collect();
    edge.sort_unstable_by_key(|k| (k[1], k[0], k[2]));
    let chosen: Vec<[i32; 3]> = (0..most.min(edge.len())).map(|k| edge[(2 * k + 1) * edge.len() / (2 * most.min(edge.len()))]).collect();
    lumps.into_iter().partition(|(key, _)| chosen.contains(key))
}
