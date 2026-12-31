//! Street lamps, stop signs and wooden poles a car knocks down (#1450).
//!
//! As cells they could not fall. A lamp's mast is steel, which the crush rule leaves alone at a glance and cuts a hole
//! in at a blow, its box far too short for a mast 8 m high; and a sign's post is thinner than the gap between a
//! car's points of contact, so a car drove through it. Here a thing is met by its post and the car's box, and goes
//! whole: its cells leave the world as one body, with what a real one weighs.
//!
//! What it takes is an energy, not a speed. A street lamp stands on a base made to break away: the test is a car of
//! 1,800 lb (817 kg) at 20 mph, whose momentum may change by 1,100 lb·s (4,893 N·s) at the most and 750 (3,336 N·s)
//! at best (AASHTO 1985, as Texas DOT's breakaway pole guide has it). The best of these is 24 kJ, of which the base
//! is given 15 and the pole's own weight takes the rest. A sign's thin post gives to a push. A wooden pole is not made
//! to break: 160 kJ is a car of 1.4 t at 54 km/h, and a steel one stands whatever meets it.
use super::*;
use crate::bay::furniture::{self, Whole};
use crate::fittings::Sort;

#[derive(Clone, Copy)]
pub(super) struct Felled {
    at: [i32; 3],
    pub(super) fitting: Option<Sort>,
}

/// What a thing takes to come down (joules), and what it weighs (kg).
fn takes(what: u32) -> Option<(f32, f32)> {
    match what {
        furniture::LAMP => Some((15_000.0, 150.0)),
        furniture::STOP => Some((300.0, 16.0)),
        furniture::POLE => Some((160_000.0, 320.0)),
        // No car's, but a blast's or a saw's.
        furniture::STEEL_POLE => Some((f32::INFINITY, 420.0)),
        _ => None,
    }
}

/// One joule in the solver's units (kg·cell²/s², a cell 0.1 m).
pub(super) const JOULE: f32 = 100.0;
/// What a vehicle on the road weighs for the box it fills (kg a cell of 10 cm): a saloon 1.4 t, a bus 11 t.
const ON_THE_ROAD: f32 = 0.125;
/// The slowest a car knocks at all (cells a second).
const SLOWEST: f32 = 6.0;
/// How far past its radius a post's cells may reach (cells).
const PAST: f32 = 1.0;
/// Of its cells, how many must still stand for what is left to be the thing: less is loose steel.
const WHOLE_FROM: f32 = 0.6;

/// How many fallen things lie about at once: each is a body that stays, and is drawn. The page has room for the most of
/// these (`FALLEN`, page/street-furniture-view.ts).
fn lie_about(tier: Tier) -> usize {
    match tier {
        Tier::Phone => 10,
        Tier::Tablet => 24,
        Tier::Desktop => 48,
    }
}

/// How far from a thing's foot its cells reach, for who asks what an edit cut.
const CUT_NEAR: i32 = 20;
/// How a thing came down, in `FELLED`.
pub(super) const BY_CAR: u32 = 1;
const BY_BLAST: u32 = 2;
pub(super) const CUT: u32 = 4;

/// A car's box against a post, and what came of it.
pub(super) struct Knock {
    car: usize,
    /// The way out of the car's face, level, and where on it the post is (the world's, as bodies are counted).
    pub out: V,
    pub on: V,
    pub closing: f32,
}

/// What a car weighs as a car: what its maker told, or no more than one of its size does.
fn road_weight(b: &Body) -> f32 {
    if b.ballast.as_ref().is_some_and(|w| w.weighed) {
        return 1.0 / b.inv_mass;
    }
    (b.size.iter().product::<usize>() as f32 * ON_THE_ROAD).min(1.0 / b.inv_mass)
}

/// How fast the middle of what was cut starts over (cells a second): a mast of 8 m is down in about 3 s, a sign in one.
const TIPS: f32 = 7.5;

/// How far from a post's middle line its shaft reaches (cells): past that it is an arm, a lamp's head or a sign's face.
const SHAFT: f32 = 3.0;

impl Body {
    pub(super) fn weigh_felled(&mut self, at: [i32; 3], weight: f32, fitting: Option<Sort>) {
        let spec = ballast::MassSpec { mass: Some(weight), ..Default::default() };
        self.ballast = ballast::fit(&self.cells, self.size, self.born, spec).map(Box::new);
        carve::reweigh(self);
        // Vehicle ballast clamps very small weights. Thin fittings can be
        // lighter. A uniform change of density scales both inverse tensors.
        if fitting.is_some() {
            let scale = 1.0 / (weight * self.inv_mass);
            self.inv_mass = 1.0 / weight;
            self.inv_inertia = self.inv_inertia.map(|row| row.map(|v| v * scale));
        }
        self.felled = Some(Felled { at, fitting });
    }

    /// Where a push on a fallen post's shaft is taken: on its middle line, which a round post is pushed towards from any
    /// side. `r` is from its middle of mass, as is the answer. Its cells make it square, and a push at one corner of that
    /// spun a sign up to 76 rad/s, so that it stood on the bonnet of the car like a top.
    pub(super) fn on_its_line(&self, r: V) -> V {
        let Some(Felled { at, fitting: None }) = self.felled else { return r };
        let p = back(self.rot, r);
        let [x, z] = [0, 2].map(|a| (at[a] - self.born[a]) as f32 - self.com[a] - p[a]);
        if crate::math::fast_hypot(x, z) > SHAFT { r } else { add(r, turn(self.rot, [x, 0.0, z])) }
    }

    /// Starts a thing over about its foot, the way it hangs over already or, if it is straight, one of its own. What was
    /// cut stands on its end with nothing to push it, and would go to sleep so.
    pub(super) fn tip(&mut self, at: [i32; 3]) {
        let foot = [(at[0] - self.born[0]) as f32 - self.com[0], -self.com[1], (at[2] - self.born[2]) as f32 - self.com[2]];
        let mut way = [-foot[0], 0.0, -foot[2]];
        if crate::math::fast_hypot(way[0], way[2]) < 0.5 {
            let own = at[0].wrapping_mul(73) ^ at[2].wrapping_mul(179);
            way = [[1.0, 0.0, 0.3], [-0.3, 0.0, 1.0], [-1.0, 0.0, -0.3], [0.3, 0.0, -1.0]][(own >> 2 & 3) as usize];
        }
        let way = unit(way);
        self.spin = scale([way[2], 0.0, -way[0]], TIPS / foot[1].abs().max(8.0));
        self.vel = cross(self.spin, scale(foot, -1.0));
        self.rouse();
    }
}

/// The columns in which a thing has its foot that has cells in this box. An edit is any numbers.
fn near(lo: [i32; 3], hi: [i32; 3]) -> ([i32; 2], [i32; 2]) {
    ([lo[0], lo[2]].map(|v| v.saturating_sub(CUT_NEAR)), [hi[0], hi[2]].map(|v| v.saturating_add(CUT_NEAR)))
}

/// Whether an edit puts cells into a box, and does not only take some there or put others round it.
fn puts(e: &Edit, low: [i32; 3], high: [i32; 3]) -> bool {
    let meets = |a: [i32; 3], b: [i32; 3]| (0..3).all(|i| a[i] < high[i] && b[i] > low[i]);
    match e {
        Edit::Ball { kind, .. } => *kind != 0 && { let (a, b) = reach(e); meets(a, b) },
        Edit::Boxes(boxes) => boxes.iter().any(|b| b.kind != 0 && meets([b.x0, b.y0, b.z0], [b.x1, b.y1, b.z1])),
        Edit::Runs(rows) | Edit::Rows(rows) => rows.iter().any(|r| r.kind != 0 && meets([r.x0, r.y, r.z], [r.x1, r.y.saturating_add(1), r.z.saturating_add(1)])),
        // (In finer cells than these, and no lamp is built of them.)
        Edit::Fine(..) => false,
    }
}

impl Bodies {
    /// Cells left the world in this box, or came into it: whether they were part of a thing is asked as the world next moves.
    pub(crate) fn was_cut(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        // (Only where a thing stands: a world replayed tells hundreds of edits at once, and every one counts. The page's
        // own core is told of them too and never moves: it keeps no more than these.)
        let (a, b) = near(lo, hi);
        if !crate::bay::on() || self.cut_boxes.len() >= 4096 || !furniture::any(a, b) {
            return;
        }
        // (What reaches over half a kilometre asks of every thing there: however many such come, that is asked once.)
        let wide = |lo: [i32; 3], hi: [i32; 3]| hi[0].saturating_sub(lo[0]).max(hi[2].saturating_sub(lo[2])) > 4096;
        match self.cut_boxes.iter_mut().find(|c| wide(lo, hi) && wide(c.0, c.1)) {
            Some(c) => *c = ([0, 1, 2].map(|i| c.0[i].min(lo[i])), [0, 1, 2].map(|i| c.1[i].max(hi[i]))),
            None => self.cut_boxes.push((lo, hi)),
        }
    }

    /// Cells are back in the world in these boxes: whether a thing that lies about stands again there is asked as the world
    /// next moves. Only where one lies: the page's own core is told of these too, and never moves.
    pub(crate) fn gave_back(&mut self, boxes: Vec<([i32; 3], [i32; 3])>) {
        if self.list.iter().any(|b| b.felled.is_some() || !b.timber.is_empty()) {
            self.given_back.extend(boxes);
        }
    }

    /// Once a call, whether or not anything in the world moves: brings down what was cut, and takes away what lies where
    /// it stands again and what there is no more room for, the farthest from the last one first.
    pub(super) fn tend_the_fallen(&mut self) {
        self.check_fittings();
        let cut = std::mem::take(&mut self.cut_boxes);
        for &(lo, hi) in &cut {
            self.fell_cut(lo, hi);
        }
        let back = std::mem::take(&mut self.given_back);
        self.tend_timber(&back);
        let mut lie: Vec<(u32, Felled)> = self.list.iter().filter_map(|b| b.felled.map(|f| (b.id, f))).collect();
        let Some(&(_, Felled { at, .. })) = lie.iter().max_by_key(|l| l.0) else { return };
        if !back.is_empty() || !cut.is_empty() {
            lie.retain(|&(id, Felled { at: [x, y, z], fitting })| {
                if fitting.is_some() { return true; }
                let post = [x, y + 10, z];
                let within = |boxes: &[([i32; 3], [i32; 3])]| boxes.iter().any(|(lo, hi)| (0..3).all(|k| post[k] >= lo[k] && post[k] < hi[k]));
                // (Built there again or given back, it is of what it was made of; a wall someone puts there is not it.)
                let again = if crate::bay::has_fine_pack(x, z) {
                    (within(&back) || within(&cut)) && {
                        let kind = self.ground.kind(x, y + 10, z);
                        furniture::standing([x, z], [x + 1, z + 1]).iter().any(|f| f.at[1] == y && f.rods[0][7] as Kind == kind)
                    }
                } else {
                    within(&back)
                };
                if again {
                    self.clear_away(id);
                }
                !again
            });
        }
        let room = lie_about(self.tier);
        if lie.len() > room {
            lie.sort_by_key(|&(id, Felled { at: f, .. })| (std::cmp::Reverse((f[0] - at[0]).unsigned_abs().max((f[2] - at[2]).unsigned_abs())), id));
            let over = lie.len() - room;
            for (id, _) in lie.into_iter().filter(|&(id, _)| !self.held(id) && !self.jointed(id)).take(over).collect::<Vec<_>>() {
                self.clear_away(id);
            }
        }
    }

    /// A fallen thing leaves the world, told as gone.
    pub(super) fn clear_away(&mut self, id: u32) {
        let Some(i) = self.list.iter().position(|b| b.id == id) else { return };
        let old = if self.list[i].asleep { self.take_out_retired_sleeper(i, true) } else { self.take_out(i, true) };
        self.detach_removed_body(id);
        let words = self.origin.placed(&old);
        self.record(GONE, &words);
        self.broadphase_stale = true;
    }

    /// Before the solver meets anything in a step: each car against the posts its box has come to. What has the
    /// energy takes the thing down and goes on with what is left of its speed; what has not is stopped by its cells.
    pub(super) fn knock_down(&mut self, h: f32) {
        self.check_fittings();
        let bay = crate::bay::on();
        let fittings = crate::fittings::revision().is_some();
        for i in 0..self.list.len() {
            let b = &self.list[i];
            if !b.asleep && b.felled.is_some_and(|f| f.fitting == Some(Sort::Awning)) {
                // Open cloth has strong linear drag (4/s, terminal fall about 2.5 m/s).
                self.list[i].vel = scale(b.vel, 1.0 / (1.0 + 4.0 * h));
                continue;
            }
            if !bay && !fittings { continue; }
            let fast = crate::math::fast_hypot(b.vel[0], b.vel[2]);
            if b.asleep || fast < SLOWEST || !b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost) {
                continue;
            }
            let (pos, reach) = (self.origin.told(b.pos), b.radius + fast * h + 4.0);
            let lo = [(pos[0] - reach).floor() as i32, (pos[2] - reach).floor() as i32];
            let hi = [(pos[0] + reach).ceil() as i32, (pos[2] + reach).ceil() as i32];
            if fittings { self.knock_fittings(i, h, lo, hi); }
            if !bay || !furniture::any(lo, hi) {
                continue;
            }
            for f in furniture::standing(lo, hi) {
                if !furniture::is_visually_ready(f.at[0], f.at[2]) {
                    continue;
                }
                let Some((energy, weight)) = takes(f.what) else { continue };
                let Some(k) = self.knocks(i, &f, h) else { continue };
                self.strike(k, energy, f.rods[0][7] as Kind, |s| s.fell(&f, weight, BY_CAR));
            }
        }
    }

    /// A fitting's fixings take the same energy per kg as a sign's post (joules).
    pub(super) fn strike_fitting(&mut self, k: Knock, mass: f32, kind: Kind, fell: impl FnOnce(&mut Self) -> Option<u32>) {
        let (energy, weight) = takes(furniture::STOP).unwrap();
        self.strike(k, energy * mass / weight, kind, fell);
    }

    fn strike(&mut self, k: Knock, energy: f32, kind: Kind, fell: impl FnOnce(&mut Self) -> Option<u32>) {
        let (all, heavy, lever) = self.weight_at(&k);
        if 0.5 * heavy * k.closing * k.closing < energy * JOULE { return; }
        let Some(id) = fell(self) else { return };
        let left = (k.closing * k.closing - 2.0 * energy * JOULE / heavy).max(0.0).sqrt();
        let Some(n) = self.list.iter().position(|b| b.id == id) else { return };
        let post = &self.list[n];
        let at = sub(k.on, post.pos);
        let bar = cross(at, k.out);
        let light = 1.0 / (post.inv_mass + dot(bar, post.turn_resist(bar)));
        // The two go on together where they met.
        let after = left * heavy / (heavy + light);
        let post = &mut self.list[n];
        post.vel = add(post.vel, scale(k.out, light * after * post.inv_mass));
        post.spin = add(post.spin, post.turn_resist(scale(bar, light * after)));
        let push = all * (k.closing - after);
        let car = &mut self.list[k.car];
        car.vel = sub(car.vel, scale(k.out, push * car.inv_mass));
        car.spin = sub(car.spin, car.turn_resist(scale(lever, push)));
        let a = car.id;
        // Told as the wall that would have cost it as much: a sign at 50 km/h is a tap, and not a crash at 50.
        let felt = (k.closing * k.closing - after * after).max(0.0).sqrt();
        let took = push * self.list[k.car].inv_mass;
        let again = if self.feels(k.car, took, id, scale(k.out, -1.0), k.on) { living::STRUCK_AGAIN[0] } else { 0 };
        self.struck.push(living::Struck {
            a,
            b: 0,
            at: k.on,
            speed: felt,
            push,
            kinds: [crate::kinds::kind(crate::kinds::STEEL, crate::kinds::OWN), kind],
            flags: 1 | 4 | living::STRUCK_POST | again,
            took: [took, 0.0],
            way: scale(k.out, -1.0),
        });
    }

    /// Where a vehicle's hull meets the posts that stand (`hull::meet_standing`): those it had not the energy to take down.
    pub(super) fn held_off(&mut self, i: usize, found: &mut Vec<(V, V, V, f32)>) {
        let b = &self.list[i];
        if !crate::bay::on() || !b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost && l.hull.is_some()) {
            return;
        }
        let (pos, reach) = (self.origin.told(b.pos), b.radius + 2.0);
        let lo = [(pos[0] - reach).floor() as i32, (pos[2] - reach).floor() as i32];
        let hi = [(pos[0] + reach).ceil() as i32, (pos[2] + reach).ceil() as i32];
        for (at, high, thick) in furniture::posts(lo, hi) {
            if !furniture::is_visually_ready(at[0], at[2]) {
                continue;
            }
            if self.ground.kind(at[0], at[1] + 10, at[2]) == 0 {
                continue;
            }
            let b = &self.list[i];
            let Some(hull) = b.live.as_ref().and_then(|l| l.hull.as_deref()) else { return };
            let foot = self.origin.corner(at);
            super::hull::meet_standing(b, hull, foot, high as f32, thick, found);
        }
    }

    /// How heavy a car is to a push where a post meets it: all of it through its middle, less at a corner, which turns it.
    /// As the solver has it, as a car of its size is, and what turns it by such a push.
    pub(super) fn weight_at(&self, k: &Knock) -> (f32, f32, V) {
        let b = &self.list[k.car];
        let lever = cross(sub(k.on, b.pos), k.out);
        let all = 1.0 / (b.inv_mass + dot(lever, b.turn_resist(lever)));
        // A car's cells are solid steel: a coupe of them is 15 t, and took a lamp down at walking pace.
        (all, all * (road_weight(b) * b.inv_mass).min(1.0), lever)
    }

    /// Whether a car's box has come to a thing's post, and how fast it closes on it.
    pub(super) fn knocks(&self, car: usize, f: &Whole, h: f32) -> Option<Knock> {
        self.knock_column(car, self.origin.corner(f.at), f.high as f32, f.thick, h)
    }

    pub(super) fn knock_column(&self, car: usize, foot: V, high: f32, thick: f32, h: f32) -> Option<Knock> {
        let b = &self.list[car];
        let (lo, hi) = match b.live.as_ref().and_then(|l| l.hull.as_deref()) {
            Some(h) => h.bounds(),
            None => (scale(b.com, -1.0), sub(b.size.map(|s| s as f32), b.com)),
        };
        let (mid, half) = (scale(add(lo, hi), 0.5), scale(sub(hi, lo), 0.5));
        // The post where the car's middle is in height: its foot and its head may be under and over the car.
        let at = [foot[0], b.pos[1].max(foot[1]).min(foot[1] + high), foot[2]];
        if b.pos[1] - half[1] > foot[1] + high || b.pos[1] + half[1] < foot[1] {
            return None;
        }
        let p = sub(back(b.rot, sub(at, b.pos)), mid);
        let vel = back(b.rot, add(b.vel, cross(b.spin, sub(at, b.pos))));
        // Met a step before its cells are: they reach a cell past its radius, and would have stopped the car.
        let deep = [0, 2].map(|a| half[a] + thick + PAST + (vel[a] * p[a].signum()).max(0.0) * h - p[a].abs());
        if deep[0] <= 0.0 || deep[1] <= 0.0 {
            return None;
        }
        // It came in by the face it has been inside of for the least time, of those it moves towards.
        let since = |k: usize, a: usize| {
            let v = vel[a] * p[a].signum();
            (v > SLOWEST).then(|| deep[k] / v)
        };
        let a = match (since(0, 0), since(1, 2)) {
            (Some(x), Some(z)) => if x <= z { 0 } else { 2 },
            (Some(_), None) => 0,
            (None, Some(_)) => 2,
            (None, None) => return None,
        };
        let mut n = [0.0; 3];
        n[a] = p[a].signum();
        let mut on = add(p, mid);
        on[a] = mid[a] + n[a] * half[a];
        let out = turn(b.rot, n);
        Some(Knock { car, out: unit([out[0], 0.0, out[2]]), on: add(b.pos, turn(b.rot, on)), closing: vel[a].abs() })
    }

    /// Takes a thing out of the world as one body, told as born and then as what it was. None if too little of it
    /// still stands.
    fn fell(&mut self, f: &Whole, weight: f32, how: u32) -> Option<u32> {
        let cells = f.cells();
        let mut runs: Vec<Run> = Vec::new();
        let mut all = 0usize;
        for c in &cells {
            // Its foot is in the pavement, and what was built over it is not it.
            let kind = self.ground.kind(c[0], c[1], c[2]);
            if c[1] <= f.at[1] || !f.rods.iter().any(|r| r[7] as Kind == kind) {
                all += (c[1] > f.at[1] + 2) as usize;
                continue;
            }
            all += (c[1] > f.at[1] + 2) as usize;
            match runs.last_mut() {
                Some(r) if r.y == c[1] && r.z == c[2] && r.x1 == c[0] && r.kind == kind => r.x1 += 1,
                _ => runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind }),
            }
        }
        let count: usize = runs.iter().map(|r| (r.x1 - r.x0) as usize).sum();
        if count < 8 {
            return None;
        }
        let (mut low, mut high) = ([i32::MAX; 3], [i32::MIN; 3]);
        for r in &runs {
            low = [low[0].min(r.x0), low[1].min(r.y), low[2].min(r.z)];
            high = [high[0].max(r.x1), high[1].max(r.y + 1), high[2].max(r.z + 1)];
        }
        let size = [0, 1, 2].map(|a| (high[a] - low[a]) as usize);
        self.aim(low);
        let mut body = Body::new(self.next, support::grid_of(&runs, low, size), size, low).seat(self.origin);
        let whole = count as f32 >= all as f32 * WHOLE_FROM;
        if whole {
            body.weigh_felled(f.at, weight, None);
        }
        self.next += 1;
        body.limit_points(64);
        body.persist_sleep = true;
        self.change(runs.into_iter().map(|r| Run { kind: 0, ..r }).collect());
        self.born(&body);
        if whole {
            self.record(FELLED, &[
                body.id, f.what, f.at[0] as u32, f.at[1] as u32, f.at[2] as u32,
                f.toward[0].to_bits(), f.toward[1].to_bits(), how,
            ]);
        }
        let id = body.id;
        self.list.push(body);
        self.broadphase_stale = true;
        Some(id)
    }

    /// Whether a thing that a blow of so much energy (the solver's units) does not take down stands within a crash's reach
    /// of this cell (`crush` empties 6 cells round it).
    pub(super) fn by_a_thing(&mut self, at: [i32; 3], energy: f32) -> bool {
        const REACH: i32 = 6;
        /// What a falling building needs for a steel pole, which no car takes down (joules).
        const BURIED: f32 = 2_000_000.0;
        if !crate::bay::on() {
            return false;
        }
        let far = REACH.max(furniture::ARM) + 2;
        let (lo, hi) = ([at[0] - far, at[2] - far], [at[0] + far + 1, at[2] + far + 1]);
        furniture::any(lo, hi) && furniture::standing(lo, hi).iter().any(|f| {
            let away = crate::math::fast_hypot((f.at[0] - at[0]) as f32, (f.at[2] - at[2]) as f32);
            takes(f.what).is_some_and(|(needs, _)| energy < needs.min(BURIED) * JOULE)
                && (away <= REACH as f32 + f.thick && at[1] < f.at[1] + f.high || f.has(at))
                && self.ground.kind(f.at[0], f.at[1] + 10, f.at[2]) != 0
        })
    }

    /// A blast takes down whole what stands in its reach, and throws it. `later` is the first edit that is newer than the
    /// blast: what one of those put up again it leaves, as it leaves their other cells.
    pub(super) fn fell_round(&mut self, at: [i32; 3], radius: i32, later: usize) {
        if !crate::bay::on() {
            return;
        }
        let lo = [at[0] - radius - 2, at[2] - radius - 2];
        let hi = [at[0] + radius + 3, at[2] + radius + 3];
        if !furniture::any(lo, hi) {
            return;
        }
        for f in furniture::standing(lo, hi) {
            let Some((_, weight)) = takes(f.what) else { continue };
            let near = at[1].clamp(f.at[1], f.at[1] + f.high);
            let d = [(f.at[0] - at[0]) as f32, (near - at[1]) as f32, (f.at[2] - at[2]) as f32];
            if dot(d, d).sqrt() > radius as f32 + f.thick {
                continue;
            }
            let (low, high) = ([f.at[0] - 1, f.at[1] + 1, f.at[2] - 1], [f.at[0] + 2, f.at[1] + f.high, f.at[2] + 2]);
            if self.ground.edits[later..].iter().any(|e| puts(e, low, high)) {
                continue;
            }
            if let Some(id) = self.fell(&f, weight, BY_BLAST) {
                if let Some(k) = self.list.iter().position(|b| b.id == id) {
                    let mut body = self.list.remove(k);
                    self.throw(&mut body, at, radius);
                    self.list.insert(k, body);
                }
            }
        }
    }

    /// What else took cells out of a thing (a saw, a spade, a falling wall) brings the rest of it down.
    pub(super) fn fell_cut(&mut self, lo: [i32; 3], hi: [i32; 3]) {
        let (a, b) = near(lo, hi);
        for f in furniture::standing(a, b) {
            let Some((_, weight)) = takes(f.what) else { continue };
            if lo[1] > f.at[1] + f.high + 8 || hi[1] <= f.at[1] + 1 {
                continue;
            }
            let cut = f.cells().into_iter().any(|c| {
                c[1] > f.at[1] + 1 && (0..3).all(|k| c[k] >= lo[k] && c[k] < hi[k]) && self.ground.kind(c[0], c[1], c[2]) == 0
            });
            if cut && let Some(id) = self.fell(&f, weight, CUT) && let Some(b) = self.list.iter_mut().find(|b| b.id == id) {
                b.tip(f.at);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::living::tests::{car, records, run, the};
    use super::*;
    use crate::kinds::{LAMP, STEEL, WOOD, kind};

    struct Street;
    impl Drop for Street {
        fn drop(&mut self) {
            crate::bay::clear();
        }
    }

    /// Where a thing stands, and the kerb's line: road at z under `KERB`, pavement past it.
    const AT: [i32; 3] = [500, 20, 500];
    const KERB: usize = 480;

    fn lamp() -> Vec<[i32; 8]> {
        let (steel, [x, y, z]) = (kind(STEEL, 9) as i32, AT);
        vec![
            [x, y, z, x, y + 83, z, 12, steel],
            [x, y + 79, z, x, y + 85, z - 13, 5, steel],
            [x, y + 85, z - 13, x, y + 85, z - 18, 12, kind(LAMP, 46) as i32],
        ]
    }

    /// A stop sign for who drives along +x, as bay/street_furniture.py bakes it: its plate across the road.
    fn stop() -> Vec<[i32; 8]> {
        let (steel, [x, y, z]) = (kind(STEEL, 9) as i32, AT);
        let mut rods = vec![[x, y, z, x, y + 27, z, 5, steel]];
        for (k, w) in [2, 3, 4, 4, 4, 3, 2].into_iter().enumerate() {
            let y = y + 22 + k as i32;
            rods.push([x, y, z - w, x, y, z + w, 5, (if k == 0 || k == 6 { kind(7, 1) } else { kind(STEEL, 20) }) as i32]);
        }
        rods
    }

    fn pole(stuff: u8) -> Vec<[i32; 8]> {
        let [x, y, z] = AT;
        vec![[x, y, z, x, y + 96, z, 16, kind(stuff, 46) as i32], [x - 8, y + 88, z, x + 8, y + 88, z, 8, kind(WOOD, 46) as i32]]
    }

    fn street(rods: &[[i32; 8]]) -> Street {
        hill(rods, 0.0)
    }

    /// The street going up along x by `grade`, the thing's foot where it was.
    fn hill(rods: &[[i32; 8]], grade: f32) -> Street {
        crate::bay::clear();
        let street = Street;
        let mut bytes = Vec::new();
        for w in [0x3159_4142i32, 0, 0, 1000, 10, 101, 0, 0, 5, 201, 0, 0, 0, 0, 0, 0] {
            bytes.extend(w.to_le_bytes());
        }
        for (wide, step) in [(101, 10), (201, 5)] {
            for i in 0..wide * wide {
                bytes.extend(((AT[1] as f32 + ((i % wide * step) as f32 - AT[0] as f32) * grade).round() as i16).to_le_bytes());
            }
        }
        bytes.extend((0..201 * 201).map(|i| (i / 201 * 5 >= KERB) as u8)); // class: road, then pavement
        bytes.resize(bytes.len() + 201 * 201, 0); // no tint
        bytes.extend(b"SFST");
        bytes.extend((rods.len() as u32).to_le_bytes());
        for n in rods.iter().flatten() {
            bytes.extend(n.to_le_bytes());
        }
        let ptr = crate::bay::room(bytes.len());
        // SAFETY: room reserves this many writable bytes in the thread-local input.
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len()) };
        assert!(crate::bay::load() > 0);
        street
    }

    /// A car going along +x at the thing at `speed` cells a second, its middle `aside` cells off the post.
    fn drive_at(speed: f32, aside: f32, seconds: f32) -> (Bodies, u32, Vec<u32>) {
        let mut bodies = Bodies::new();
        let (id, out) = drive(&mut bodies, speed, aside, seconds);
        (bodies, id, out)
    }

    fn drive(bodies: &mut Bodies, speed: f32, aside: f32, seconds: f32) -> (u32, Vec<u32>) {
        let id = car(bodies, [AT[0] - 70, AT[1] + 6, AT[2] - 9]);
        assert!(bodies.set_mass_spec(id, ballast::MassSpec { mass: Some(1400.0), ..Default::default() }));
        run(bodies, 0.6, id, [0.0; 3]);
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.pos[2] += aside;
        b.rouse();
        b.vel[0] = speed;
        bodies.out.clear();
        let out = run(bodies, seconds, id, [0.0; 3]);
        (id, out)
    }

    fn standing_cells(bodies: &mut Bodies) -> usize {
        let f = furniture::standing([AT[0] - 1, AT[2] - 1], [AT[0] + 2, AT[2] + 2]).remove(0);
        f.cells().into_iter().filter(|c| c[1] > AT[1] + 1 && bodies.ground.kind(c[0], c[1], c[2]) != 0).count()
    }

    const KMH: f32 = 10.0 / 3.6;

    #[test]
    fn a_thing_is_its_rods_and_a_sign_looks_at_who_it_stops() {
        let _s = street(&stop());
        let all = furniture::standing([0, 0], [1000, 1000]);
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].what, all[0].at, all[0].high, all[0].rods.len()), (furniture::STOP, AT, 27, 8));
        // The road is on its -z side. At its right kerb, with that side to one's left, one drives along +x: it looks along -x.
        assert_eq!(all[0].toward, [-1.0, 0.0]);
        drop(_s);
        let _s = street(&lamp());
        let l = furniture::standing([0, 0], [1000, 1000]).remove(0);
        assert_eq!((l.what, l.rods.len(), l.toward), (furniture::LAMP, 3, [0.0, -1.0]));
        assert!(furniture::at([500, 103, 490]).is_some(), "its arm is a part of it");
        // Its cells are the world's, and a core that draws is given none of them.
        let mut ground = Bodies::new().ground;
        assert!(l.cells().iter().filter(|c| c[1] > AT[1] + 2).all(|c| ground.kind(c[0], c[1], c[2]) != 0));
        furniture::set_drawn(false);
        let mut ground = Bodies::new().ground;
        let left = l.cells().iter().filter(|c| c[1] > AT[1] + 2 && ground.kind(c[0], c[1], c[2]) != 0).count();
        furniture::set_drawn(true);
        assert_eq!(left, 0);
    }

    #[test]
    fn a_street_lamp_hit_at_fifty_falls_whole_and_the_car_goes_on() {
        let _s = street(&lamp());
        let (mut bodies, id, out) = drive_at(50.0 * KMH, 2.0, 5.0);
        let felled = records(&out, FELLED);
        assert_eq!(felled.len(), 1, "one thing fell");
        assert_eq!(records(&out, STRUCK).iter().filter(|s| s[0] == id && s[9] & living::STRUCK_POST != 0).count(), 1);
        assert_eq!((felled[0][1], [felled[0][2] as i32, felled[0][3] as i32, felled[0][4] as i32], felled[0][7]), (furniture::LAMP, AT, BY_CAR));
        assert_eq!(standing_cells(&mut bodies), 0, "nothing of it hangs in the air");
        let post = the(&bodies, felled[0][0]);
        assert!((1.0 / post.inv_mass - 150.0).abs() < 1.0);
        let up = turn(post.rot, [0.0, 1.0, 0.0])[1];
        assert!(up.abs() < 0.35, "it lies down: {up}");
        assert!(the(&bodies, id).pos[0] > bodies.origin.corner(AT)[0] + 30.0, "the car went through");
        assert!(the(&bodies, id).live.is_some());
        let hit = records(&out, STRUCK).into_iter().find(|s| s[9] & 4 != 0).expect("the blow is told");
        assert!((15.0 * KMH..35.0 * KMH).contains(&f32::from_bits(hit[5])), "felt as a wall at {} km/h", f32::from_bits(hit[5]) / KMH);
    }

    #[test]
    fn a_street_lamp_stands_against_a_nudge() {
        let _s = street(&lamp());
        let (mut bodies, _, out) = drive_at(13.0 * KMH, 2.0, 3.0);
        assert!(records(&out, FELLED).is_empty());
        assert!(standing_cells(&mut bodies) > 300);
    }

    #[test]
    fn a_stop_sign_falls_to_a_slow_car_wherever_its_bumper_meets_it() {
        for aside in [-7.0, -3.5, 0.0, 3.5, 7.0] {
            let _s = street(&stop());
            let (mut bodies, id, out) = drive_at(30.0 * KMH, aside, 3.0);
            assert_eq!(records(&out, FELLED).len(), 1, "{aside} off its middle");
            assert_eq!(standing_cells(&mut bodies), 0);
            let car = the(&bodies, id);
            assert!(car.pos[0] > bodies.origin.corner(AT)[0], "it hardly slows the car");
        }
    }

    #[test]
    fn a_stop_sign_takes_next_to_nothing_of_a_cars_speed() {
        let left = |rods: &[[i32; 8]]| {
            let _s = street(rods);
            let (bodies, id, out) = drive_at(50.0 * KMH, 2.0, 1.2);
            // As it is met, and as it rides up the bonnet and bounces there: neither is a crash, with its flash and dents.
            let felt = records(&out, STRUCK).into_iter().filter(|s| s[9] & 4 != 0 || s[1] != 0).map(|s| f32::from_bits(s[5])).fold(0.0, f32::max);
            assert!(felt < 10.0 * KMH, "whoever drives feels a wall at {} km/h", felt / KMH);
            the(&bodies, id).vel[0]
        };
        // Beside the same car on the same street with no sign there, or its own rolling to a stop would be blamed on it.
        let (free, met) = (left(&[]), left(&stop()));
        assert!(met > free * 0.95, "{met} cells a second of {free}");
    }

    #[test]
    fn a_wooden_pole_stands_at_forty_and_goes_at_eighty_and_a_steel_one_never() {
        for (stuff, kmh, falls) in [(WOOD, 40.0, false), (WOOD, 80.0, true), (STEEL, 80.0, false)] {
            let _s = street(&pole(stuff));
            let (mut bodies, _, out) = drive_at(kmh * KMH, 0.0, 3.0);
            assert_eq!(records(&out, FELLED).len(), falls as usize, "{stuff} at {kmh}");
            if falls {
                assert_eq!(standing_cells(&mut bodies), 0);
            } else {
                let f = furniture::standing([0, 0], [1000, 1000]).remove(0);
                let whole = f.cells().iter().filter(|c| c[1] > AT[1] + 1).count();
                assert_eq!(standing_cells(&mut bodies), whole, "not a cell of {stuff} is gone at {kmh}");
            }
        }
    }

    /// The car a player is brought weighs 15 t, its cells being solid: it took a lamp down at 5 km/h and a pole at 17.
    #[test]
    fn a_car_knocks_as_what_a_car_of_its_size_weighs() {
        for (name, rods, kmh, falls) in [("lamp", lamp(), 10.0, false), ("lamp", lamp(), 30.0, true), ("pole", pole(WOOD), 35.0, false), ("pole", pole(WOOD), 60.0, true)] {
            let _s = street(&rods);
            let mut bodies = Bodies::new();
            let id = super::living::tests::fast_car(&mut bodies, [AT[0] - 62, AT[1] + 4, AT[2] - 11], 2);
            run(&mut bodies, 0.6, id, [0.0; 3]);
            let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
            assert!(1.0 / b.inv_mass > 5000.0 && (1500.0..2500.0).contains(&road_weight(b)), "{} kg, {} on the road", 1.0 / b.inv_mass, road_weight(b));
            b.rouse();
            b.vel[0] = kmh * KMH;
            bodies.out.clear();
            let out = run(&mut bodies, 2.0, id, [0.0; 3]);
            assert_eq!(!records(&out, FELLED).is_empty(), falls, "a {name} at {kmh}");
        }
        // One told only where its weight is has not been told how much.
        let _s = street(&lamp());
        let mut bodies = Bodies::new();
        let id = super::living::tests::fast_car(&mut bodies, [AT[0] - 62, AT[1] + 4, AT[2] - 11], 2);
        let com = the(&bodies, id).com;
        assert!(bodies.set_mass_spec(id, ballast::MassSpec { com: Some(com), ..Default::default() }));
        assert!((1500.0..2500.0).contains(&road_weight(the(&bodies, id))), "{} on the road", road_weight(the(&bodies, id)));
        assert!(bodies.set_mass_spec(id, ballast::MassSpec { mass: Some(3000.0), ..Default::default() }));
        assert!((2990.0..3010.0).contains(&road_weight(the(&bodies, id))), "{} on the road", road_weight(the(&bodies, id)));
    }

    /// Wherever its bumper meets it, and whatever stands at its side: a car that has not the energy breaks what is round
    /// a pole, and once took the pole with it.
    #[test]
    fn a_pole_stands_against_a_slow_car_beside_a_wall() {
        let mut fell = Vec::new();
        for wall in [false, true] {
            for kmh in [20.0, 30.0, 35.0, 45.0] {
                for aside in [-9.0, -6.0, -3.0, 0.0, 3.0, 6.0, 9.0] {
                    let _s = street(&pole(WOOD));
                    let mut bodies = Bodies::new();
                    if wall {
                        // A garden's, of brick, a hand from the pole on the side away from the car's middle.
                        let brick = crate::kinds::kind(crate::kinds::BRICK, crate::kinds::OWN);
                        bodies.change((0..12).flat_map(|y| (3..5).map(move |z| Run { x0: AT[0] - 1, x1: AT[0] + 30, y: AT[1] + y, z: AT[2] + z, kind: brick })).collect());
                    }
                    let out = drive(&mut bodies, kmh * KMH, aside, 3.0).1;
                    if !records(&out, FELLED).is_empty() {
                        fell.push((wall, kmh, aside, records(&out, FELLED)[0][7]));
                    }
                }
            }
        }
        assert!(fell.is_empty(), "(wall, km/h, aside, how) {fell:?}");
    }

    #[test]
    fn a_blast_and_a_cut_bring_a_lamp_down_too() {
        let _s = street(&lamp());
        let mut bodies = Bodies::new();
        bodies.blast([AT[0] + 10, AT[1] + 4, AT[2]], 14, None, false);
        assert_eq!(records(&bodies.out, FELLED).first().map(|f| f[7]), Some(BY_BLAST));
        drop(_s);
        let _s = street(&lamp());
        let mut bodies = Bodies::new();
        let cut = (0..4).flat_map(|dy| (-2..3).map(move |dz| Run { x0: AT[0] - 3, x1: AT[0] + 3, y: AT[1] + 12 + dy, z: AT[2] + dz, kind: 0 })).collect();
        bodies.change(cut);
        let id = car(&mut bodies, [100, AT[1] + 6, 100]);
        let out = run(&mut bodies, 0.2, id, [0.0; 3]);
        assert_eq!(records(&out, FELLED).first().map(|f| f[7]), Some(CUT));
        assert_eq!(standing_cells(&mut bodies), 0);
    }

    /// How far into a car's hull a point is (cells, along the car's own axes to the nearest way out), 0 outside it.
    fn inside(car: &Body, at: V) -> f32 {
        let hull = car.live.as_ref().and_then(|l| l.hull.as_deref()).expect("it meets others as a hull");
        let p = back(car.rot, sub(at, car.pos));
        let ways = [[1.0, 0.0, 0.0], [-1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0], [0.0, 0.0, -1.0]];
        if !hull.holds(car, p) {
            return 0.0;
        }
        ways.iter().map(|w| (1..80).map(|k| k as f32 * 0.5).find(|&d| !hull.holds(car, add(p, scale(*w, d)))).unwrap_or(40.0)).fold(40.0, f32::min)
    }

    /// Follows a thing as it falls on and round the car that felled it: the longest it was well inside the car (seconds),
    /// how deep it was there at the most, and how far under the pavement any of it went.
    fn watch(rods: &[[i32; 8]], kmh: f32, aside: f32) -> (f32, f32, f32) {
        let _s = street(rods);
        let mut bodies = Bodies::new();
        let (id, _) = drive(&mut bodies, kmh * KMH, aside, 0.0);
        let (mut held, mut longest, mut deepest, mut under) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
        for _ in 0..60 * 6 {
            run(&mut bodies, 1.0 / 60.0, id, [0.0; 3]);
            let Some(post) = bodies.list.iter().find(|b| b.felled.is_some()) else { continue };
            let car = the(&bodies, id);
            let (mut deep, mut low) = (0.0f32, f32::MAX);
            for y in 0..post.size[1] {
                for z in 0..post.size[2] {
                    for x in 0..post.size[0] {
                        if post.cells[post.at(x, y, z)] != 0 {
                            let p = add(post.pos, turn(post.rot, sub([x as f32 + 0.5, y as f32 + 0.5, z as f32 + 0.5], post.com)));
                            deep = deep.max(inside(car, p));
                            low = low.min(bodies.origin.told(p)[1]);
                        }
                    }
                }
            }
            held = if deep > 2.0 { held + 1.0 / 60.0 } else { 0.0 };
            (longest, deepest) = (longest.max(held), deepest.max(deep));
            // (the pavement's top is a kerb over the road's)
            under = under.max(AT[1] as f32 + 1.0 - low);
        }
        (longest, deepest, under)
    }

    /// The stop sign that stood on the bonnet like a top: on a street that rises its foot caught on the next step of it, and
    /// a push at one corner of its square post spun it (76 rad/s at the most, and 2 s before it leaned). Hit low by a car at
    /// speed, a thing goes over the car at once and turns about no line of its own, on any street and wherever it is met.
    /// (A mast of 8 m let go at 10 degrees takes 1.8 s to topple: one that was struck is quicker.)
    #[test]
    fn what_a_car_sweeps_off_its_foot_goes_over_and_does_not_spin() {
        let mut bad = Vec::new();
        for (name, rods, kmh) in [("sign", stop(), 50.0), ("lamp", lamp(), 50.0), ("pole", pole(WOOD), 80.0)] {
            for grade in [0.0, 0.1, 0.2, -0.1] {
                for aside in [-6.0, -3.0, 0.3, 2.0, 5.0] {
                    let _s = hill(&rods, grade);
                    let mut bodies = Bodies::new();
                    let id = car(&mut bodies, [AT[0] - 70, AT[1] + 6 - (70.0 * grade) as i32, AT[2] - 9]);
                    run(&mut bodies, 0.6, id, [0.0; 3]);
                    let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
                    b.pos[2] += aside;
                    b.rouse();
                    b.vel[0] = kmh * KMH;
                    let (mut up, mut spun, mut fell) = (0, 0.0f32, false);
                    for _ in 0..60 * 5 {
                        run(&mut bodies, 1.0 / 60.0, id, [0.0; 3]);
                        let Some(post) = bodies.list.iter().find(|b| b.felled.is_some()) else { continue };
                        let line = turn(post.rot, [0.0, 1.0, 0.0]);
                        if line[1] < 0.5 {
                            fell = true;
                            break;
                        }
                        up += 1;
                        // (A lamp's arm does turn it.)
                        spun = spun.max(if name == "lamp" { 0.0 } else { dot(line, post.spin).abs() });
                    }
                    if !fell || up > 90 || spun > 3.0 {
                        bad.push(format!("{name}, {aside} aside, up {grade}: {:.2} s on its end, {spun:.0} rad/s about its own line", up as f32 / 60.0));
                    }
                }
            }
        }
        assert!(bad.is_empty(), "{} of 60\n{}", bad.len(), bad.join("\n"));
    }

    /// The lamp that lay through the car it had fallen on, and drove off with it.
    #[test]
    fn what_falls_on_a_car_lies_on_it_and_not_in_it() {
        let mut bad = Vec::new();
        for (name, rods) in [("lamp", lamp()), ("sign", stop()), ("pole", pole(WOOD))] {
            for kmh in [35.0, 50.0, 75.0, 100.0] {
                for aside in [-6.0, 0.0, 2.0, 6.0] {
                    if name == "pole" && kmh < 70.0 {
                        continue;
                    }
                    let (longest, deepest, under) = watch(&rods, kmh, aside);
                    if longest > 0.1 || under > 1.5 {
                        bad.push(format!("{name} at {kmh}, {aside} aside: {longest:.2} s in the car, {deepest:.1} cells deep; {under:.1} cells in the road"));
                    }
                }
            }
        }
        assert!(bad.is_empty(), "\n{}", bad.join("\n"));
    }

    /// How long, and how deep, a post that stands is in the middle of the car that ran into it (seconds, cells), and
    /// whether the car came to it at all: it is kept at its speed until then, or a slow one rolls back down a hill.
    fn stuck(rods: &[[i32; 8]], kmh: f32, aside: f32, yaw: f32, grade: f32) -> (f32, f32, bool) {
        let _s = hill(rods, grade);
        let mut bodies = Bodies::new();
        let id = car(&mut bodies, [AT[0] - 70, AT[1] + 6 - (70.0 * grade) as i32, AT[2] - 9]);
        assert!(bodies.set_mass_spec(id, ballast::MassSpec { mass: Some(1400.0), ..Default::default() }));
        run(&mut bodies, 0.6, id, [0.0; 3]);
        let post = bodies.origin.heard([AT[0] as f32 + 0.5, 0.0, AT[2] as f32 + 0.5]);
        let b = bodies.list.iter_mut().find(|b| b.id == id).unwrap();
        b.rot = [0.0, (yaw / 2.0).sin(), 0.0, (yaw / 2.0).cos()];
        // It goes the way it points, and `aside` of the post.
        let ahead = turn(b.rot, [1.0, 0.0, 0.0]);
        let from = (post[0] - b.pos[0]) / ahead[0];
        b.pos[2] = post[2] - ahead[2] * from + aside;
        b.rouse();
        (b.vel[0], b.vel[2]) = (ahead[0] * kmh * KMH, ahead[2] * kmh * KMH);
        let (mut held, mut deepest, mut met) = (0.0f32, 0.0f32, false);
        for _ in 0..60 * 5 {
            run(&mut bodies, 1.0 / 60.0, id, [0.0; 3]);
            // (The solver counts from somewhere else once what moves has gone far.)
            let post = bodies.origin.heard([AT[0] as f32 + 0.5, 0.0, AT[2] as f32 + 0.5]);
            // (one that breaks up on it is no car any more)
            let Some(car) = bodies.list.iter_mut().find(|b| b.id == id) else { break };
            if !met {
                let hull = car.live.as_ref().and_then(|l| l.hull.as_deref()).unwrap();
                // (As near as it goes in a frame: at speed it is stopped and off again within one.)
                let near = 2 + (kmh * KMH / 60.0).ceil() as i32;
                met = (-12..13).any(|up| (0..=near).any(|k| hull.holds(car, back(car.rot, sub([post[0] - ahead[0] * k as f32, car.pos[1] + up as f32, post[2] - ahead[2] * k as f32], car.pos)))));
                if !met {
                    car.rouse();
                    (car.vel[0], car.vel[2]) = (ahead[0] * kmh * KMH, ahead[2] * kmh * KMH);
                }
            }
            // (its nose is metres lower than its middle on a steep street)
            let deep = (-12..13).map(|up| inside(car, [post[0], car.pos[1] + up as f32, post[2]])).fold(0.0, f32::max);
            held += if deep > 0.0 { 1.0 / 60.0 } else { 0.0 };
            deepest = deepest.max(deep);
        }
        (held, deepest, met)
    }

    /// The pole that stood up out of the bonnet of the car it had stopped: a car's points are some cells apart, and a
    /// post goes between them into the hollow behind.
    #[test]
    fn what_stops_a_car_stands_before_it_and_not_in_it() {
        let mut bad = Vec::new();
        for (name, rods, speeds) in [("lamp", lamp(), [5.0, 8.0, 12.0]), ("wooden pole", pole(WOOD), [10.0, 30.0, 45.0]), ("steel pole", pole(STEEL), [30.0, 60.0, 110.0])] {
            for kmh in speeds {
                for aside in [-8.0, -5.0, -2.0, 0.0, 1.0, 3.0, 6.0, 8.0] {
                    for (yaw, grade) in [(0.0, 0.0), (0.4, 0.0), (0.0, 0.12), (0.0, -0.12), (0.0, 0.32), (0.0, -0.32)] {
                        let (held, deepest, met) = stuck(&rods, kmh, aside, yaw, grade);
                        if held > 0.1 || !met {
                            bad.push(format!("{name} at {kmh}, {aside} aside, turned {yaw}, up {grade}: {held:.2} s in the car, {deepest:.1} cells deep, came to it: {met}"));
                        }
                    }
                }
            }
        }
        assert!(bad.is_empty(), "{} of them\n{}", bad.len(), bad.join("\n"));
    }

    #[test]
    fn what_is_cut_falls_in_a_world_where_nothing_moves() {
        let _s = street(&pole(STEEL));
        let mut bodies = Bodies::new();
        bodies.change((-3..4).flat_map(|z| (-3..4).map(move |x| Run { x0: AT[0] + x, x1: AT[0] + x + 1, y: AT[1] + 12, z: AT[2] + z, kind: 0 })).collect());
        bodies.out.clear();
        // Whoever steps the world only while something moves in it is told to (CodeRabbit on #1454: the rest of a pole
        // stood on over its cut foot until something else moved).
        assert!(bodies.busy_now() > 0, "nobody is told there is anything to do");
        // (a call shorter than a step of the solver: a 240 Hz screen's)
        bodies.advance(1.0 / 240.0);
        assert_eq!(records(&bodies.out, FELLED).first().map(|f| f[7]), Some(CUT));
        assert_eq!(standing_cells(&mut bodies), 0);
        // And cells cut anywhere else are looked at once, and keep nobody busy.
        let mut bodies = Bodies::new();
        bodies.change(vec![Run { x0: AT[0] + 90, x1: AT[0] + 91, y: AT[1], z: AT[2], kind: 0 }]);
        bodies.advance(1.0 / 60.0);
        assert!(bodies.cut_boxes.is_empty() && bodies.given_back.is_empty());
    }

    /// The lamp that stood on as it had stood, whole and asleep, on the foot it had been cut from: nothing had pushed it.
    #[test]
    fn what_is_cut_does_not_go_to_sleep_on_its_end() {
        let mut bad = Vec::new();
        for (name, rods) in [("sign", stop()), ("lamp", lamp()), ("wooden pole", pole(WOOD)), ("steel pole", pole(STEEL))] {
            for grade in [0.0, 0.1, 0.25, -0.15] {
                let _s = hill(&rods, grade);
                let mut bodies = Bodies::new();
                bodies.change((-3..4).flat_map(|z| (-3..4).map(move |x| Run { x0: AT[0] + x, x1: AT[0] + x + 1, y: AT[1] + 12, z: AT[2] + z, kind: 0 })).collect());
                let mut lies = None;
                for k in 0..60 * 6 {
                    bodies.advance(1.0 / 60.0);
                    let up = bodies.list.iter().find(|b| b.felled.is_some()).map(|b| turn(b.rot, [0.0, 1.0, 0.0])[1]);
                    lies = lies.or(up.filter(|&up| up < 0.5).map(|_| k as f32 / 60.0));
                }
                // (Nor all at once: it is a tall thing that goes over.)
                if !lies.is_some_and(|t| (0.8..5.0).contains(&t)) {
                    bad.push(format!("{name}, up {grade}: over at {lies:?} s"));
                }
            }
        }
        assert!(bad.is_empty(), "{} of 16\n{}", bad.len(), bad.join("\n"));
    }

    #[test]
    fn a_lamp_that_stands_again_does_not_lie_there_too() {
        let _s = street(&lamp());
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 64, 48, 1200);
        bodies.blast([AT[0] + 10, AT[1] + 4, AT[2]], 14, None, false);
        let id = records(&bodies.out, FELLED)[0][0];
        bodies.out.clear();
        // Something else a phone let go of, and then the edit that took the lamp.
        bodies.gave_back(vec![([0; 3], [10; 3])]);
        assert_eq!(bodies.given_back.len(), 1, "it hears where cells are back");
        bodies.advance(1.0 / 60.0);
        assert!(bodies.list.iter().any(|b| b.id == id));
        for at in 0..bodies.ground.edits.len() {
            if let Some(back) = bodies.ground.clear_edit(at) {
                bodies.gave_back(vec![back]);
            }
        }
        bodies.ground.compact_edits();
        assert!(standing_cells(&mut bodies) > 300, "it stands again");
        bodies.advance(1.0 / 60.0);
        assert!(bodies.list.iter().all(|b| b.felled.is_none()), "and lies there too");
        assert!(records(&bodies.out, GONE).iter().any(|g| g[0] == id), "the page is told");
    }

    /// #2447: a mended street comes back some rows at a time, and the world moves between.
    #[test]
    fn a_lamp_given_back_in_halves_stands_and_is_not_cut() {
        let _s = street(&lamp());
        for back in [true, false] {
            let mut bodies = Bodies::new();
            let f = furniture::standing([AT[0], AT[2]], [AT[0] + 1, AT[2] + 1]).remove(0);
            let cells: Vec<Run> = f.cells().into_iter().map(|[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: bodies.ground.kind(x, y, z) }).collect();
            bodies.blast([AT[0] + 10, AT[1] + 4, AT[2]], 14, None, false);
            bodies.advance(1.0 / 60.0);
            let was = records(&bodies.out, FELLED).len();
            assert!(standing_cells(&mut bodies) == 0);
            bodies.out.clear();
            let mut felled = 0;
            for half in [true, false] {
                let some: Vec<Run> = cells.iter().filter(|r| (r.y < AT[1] + 40) == half).map(|r| Run { ..*r }).collect();
                let edit = Edit::Runs(some);
                // (The box round the rows of a whole street has all of the lamp in it.)
                let (lo, hi) = (AT.map(|v| v - 30), AT.map(|v| v + 120));
                bodies.ground.push(edit, false, None);
                if back { bodies.gave_back(vec![(lo, hi)]) } else { bodies.was_cut(lo, hi) }
                bodies.advance(1.0 / 60.0);
                felled += records(&bodies.out, FELLED).len() + records(&bodies.out, BORN).len();
                bodies.out.clear();
            }
            if back {
                assert!(felled == 0 && standing_cells(&mut bodies) > 300, "it stands, all of it ({felled} came down of {was})");
                assert!(bodies.list.iter().all(|b| b.felled.is_none()), "and does not lie there too");
            } else {
                assert!(felled > 0, "told as any edit, its half is taken for a lamp that was cut");
            }
        }
    }

    /// CodeRabbit on #1454: its cells filled in again, and it stood and lay there at once.
    #[test]
    fn a_lamp_built_again_cell_by_cell_does_not_lie_there_too() {
        let _s = street(&lamp());
        let mut bodies = Bodies::new();
        let f = furniture::standing([AT[0], AT[2]], [AT[0] + 1, AT[2] + 1]).remove(0);
        let cells: Vec<Run> = f.cells().into_iter().map(|[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: bodies.ground.kind(x, y, z) }).collect();
        bodies.blast([AT[0] + 10, AT[1] + 4, AT[2]], 14, None, false);
        bodies.advance(1.0 / 60.0);
        let lies = |b: &Bodies| b.list.iter().any(|b| b.felled.is_some());
        assert!(lies(&bodies) && standing_cells(&mut bodies) == 0);
        // A wall put up where it stood is not the lamp.
        let at = Run { x0: AT[0] - 2, x1: AT[0] + 3, y: AT[1] + 10, z: AT[2], kind: kind(WOOD, 3) };
        bodies.change(vec![at]);
        bodies.advance(1.0 / 60.0);
        assert!(lies(&bodies), "a plank took the lamp off the street");
        bodies.change(vec![Run { kind: 0, ..at }]);
        bodies.advance(1.0 / 60.0);
        bodies.change(cells);
        bodies.advance(1.0 / 60.0);
        assert!(standing_cells(&mut bodies) > 300 && !lies(&bodies), "it stands again, and lies there too");
    }

    /// CodeRabbit on #1454: the 65th edit of a step was not looked at, nor one told with something far off.
    #[test]
    fn a_cut_is_seen_among_many_and_beside_one_far_away() {
        let cut = |x: i32| Run { x0: x - 3, x1: x + 4, y: AT[1] + 12, z: AT[2], kind: 0 };
        for far in [false, true] {
            let _s = street(&lamp());
            let mut bodies = Bodies::new();
            if far {
                bodies.change(vec![cut(AT[0]), cut(AT[0] + 9000)]);
            } else {
                (1..=80).for_each(|k| bodies.change(vec![Run { x0: AT[0] + k % 10 + 8, x1: AT[0] + k % 10 + 9, y: AT[1] + 30, z: AT[2] + k / 10, kind: 0 }]));
                bodies.change(vec![cut(AT[0])]);
            }
            // (From another player: any numbers.)
            let far_off = Run { x0: i32::MIN, x1: i32::MIN + 1, y: 32, z: AT[2], kind: 0 };
            bodies.change(vec![far_off, Run { x0: i32::MAX - 1, x1: i32::MAX, ..far_off }]);
            assert!(bodies.cut_boxes.iter().filter(|c| c.1[0] as i64 - c.0[0] as i64 > 4096).count() == 1);
            bodies.advance(1.0 / 60.0);
            assert_eq!(records(&bodies.out, FELLED).len(), 1, "far {far}: it hangs over its cut foot");
        }
    }

    /// CodeRabbit on #1454: a blast heard late took a lamp that had been built again since.
    #[test]
    fn a_blast_heard_late_leaves_a_lamp_built_since() {
        // (The third: cells put to both sides of its post, which are not the lamp.)
        for (after, built, stands) in [(Some(0), true, true), (None, true, false), (Some(0), false, false)] {
            let _s = street(&lamp());
            let mut bodies = Bodies::new();
            let f = furniture::standing([AT[0], AT[2]], [AT[0] + 1, AT[2] + 1]).remove(0);
            let cells: Vec<Run> = f.cells().into_iter().map(|[x, y, z]| Run { x0: x, x1: x + 1, y, z, kind: bodies.ground.kind(x, y, z) }).collect();
            let beside = |dx: i32| Run { x0: AT[0] + dx, x1: AT[0] + dx + 1, y: AT[1] + 70, z: AT[2] + dx, kind: kind(WOOD, 3) };
            bodies.change(if built { cells } else { vec![beside(-10), beside(10)] });
            bodies.out.clear();
            bodies.blast([AT[0] + 10, AT[1] + 4, AT[2]], 14, after, false);
            assert_eq!(records(&bodies.out, FELLED).is_empty(), stands, "after {after:?}, built {built}");
        }
    }

    #[test]
    fn only_so_many_lie_about_and_the_farthest_goes_first() {
        let most = lie_about(Tier::Phone);
        let signs = most as i32 + 5;
        let rods: Vec<[i32; 8]> = (0..signs).flat_map(|k| stop().into_iter().map(move |mut r| {
            let [dx, dz] = [(k % 7) * 60 - 200, (k / 7) * 60 + 20];
            for (i, d) in [(0, dx), (2, dz), (3, dx), (5, dz)] {
                r[i] += d;
            }
            r
        })).collect();
        let _s = street(&rods);
        let mut bodies = Bodies::new();
        bodies.set_budget(Tier::Phone, 64, 48, 1200);
        let mut fell = Vec::new();
        for f in furniture::standing([0, 0], [1000, 1000]) {
            fell.push((bodies.fell(&f, 16.0, BY_CAR).expect("it falls"), f.at));
            bodies.advance(1.0 / 60.0);
            assert!(bodies.list.iter().filter(|b| b.felled.is_some()).count() <= most);
        }
        assert_eq!(fell.len(), signs as usize);
        let last = fell.last().unwrap().1;
        let lies = |id: u32| bodies.list.iter().any(|b| b.id == id);
        let off = |at: [i32; 3]| (at[0] - last[0]).abs().max((at[2] - last[2]).abs());
        assert!(lies(fell.last().unwrap().0), "the one that just fell is kept");
        assert_eq!(fell.iter().filter(|f| lies(f.0)).count(), most);
        let nearest_gone = fell.iter().filter(|f| !lies(f.0)).map(|f| off(f.1)).min().unwrap();
        assert!(nearest_gone >= 120, "one {nearest_gone} cells off went");
    }

    #[test]
    fn the_page_is_told_each_thing_once_and_a_core_that_draws_has_none_of_its_cells() {
        let _s = street(&[lamp(), stop().into_iter().map(|mut r| { r[0] += 100; r[3] += 100; r }).collect()].concat());
        let there = || Bodies::new().ground.kind(AT[0], AT[1] + 40, AT[2]);
        assert_ne!(there(), 0);
        furniture::set_drawn(false);
        let (n, gone) = (furniture::tell(0, 0, 1000), there());
        furniture::set_drawn(true);
        assert_eq!((n, gone), (2, 0));
        // SAFETY: `told` is `n` things of `WORDS` numbers until the next `tell`.
        let told = unsafe { std::slice::from_raw_parts(furniture::told(), n * furniture::WORDS) };
        let [x, y, z] = AT;
        assert_eq!(told[..8], [furniture::LAMP as i32, x, y, z, 83, 0, -1000, (y + 2) * 10], "its arm over the road, its foot on a pavement a kerb high");
        assert_eq!(told[8..15], [furniture::STOP as i32, x + 100, y, z, 27, -1000, 0], "a sign looks back at who drives along +x");
        assert_eq!(furniture::tell(0, 0, 400), 0);
    }
}
