//! The strength someone on foot was given against what is thin (#2969, `breach.rs`).
//!
//! Few have any, so it is kept beside the bodies and not in each of them: where nobody has it, a step asks whether two
//! lists are empty and no more, and no body is a byte bigger for it.
use super::*;

/// The most strength a walking figure is given (kg): a loaded lorry's.
const MOST: f32 = 100_000.0;
/// For how long what they broke out does not meet them (solver steps: 1.25 s). Thrown up at `UP` it is down again in 0.9 s,
/// and by then they have run past it.
const AMONG: u16 = 150;
/// And for how long at the most, if they still stand in it then (2 s).
const AT_MOST: u16 = 240;
/// On a thing that goes faster than this they ride (cells a second).
const RIDES: f32 = 5.0;

/// What someone was given, and what they did with it.
struct Strong {
    id: u32,
    /// Kilograms; 0: none any more.
    mass: f32,
    /// Whether more of a wall comes down than they pay for (`breach/tear.rs`).
    tears: bool,
    /// How many times they broke through something.
    broke: u32,
    /// The furniture they are in the middle of that has nothing left to break: it is not laid out again in every step.
    spent: Vec<Spent>,
    /// For how many steps in a row they have had no foot on anything, and the longest such stretch that reached into this
    /// call of `advance`. Who asks sees only how a call ended, and one of a tenth of a second can hide or double a step down.
    air: u32,
    longest: u32,
}

/// A piece of furniture with nothing left to break, where it stood, and how much had been done to the world when it was so.
struct Spent {
    piece: crate::bay::Piece,
    cells: Vec<[i32; 3]>,
    since: u64,
}

/// A piece, who broke it out, and how many steps ago.
struct Piece {
    id: u32,
    by: u32,
    age: u16,
}

#[derive(Default)]
pub(in crate::bodies) struct Strength {
    given: Vec<Strong>,
    pieces: Vec<Piece>,
    /// The slabs that were torn out of walls and still move.
    slabs: Vec<u32>,
}

impl Strength {
    /// Whether a body was broken out of something by someone on foot, a moment ago.
    pub(in crate::bodies) fn is_piece(&self, id: u32) -> bool {
        self.pieces.iter().any(|p| p.id == id)
    }
}

impl Live {
    /// Whether it may have strength at all: one that goes on its own legs, and is no ghost, nor one who swims, flies, walks on
    /// walls or lies limp.
    fn may_be_strong(&self) -> bool {
        let Archetype::Walker(wk) = &self.archetype else { return false };
        self.figure && !self.ghost && self.upright > 0.0 && self.power > 0.0 && !self.feet.is_empty() && !self.aloft() && !wk.sea.swims()
    }

    /// Whether it runs so now: with a foot on something that does not drive, told to go, and not reeling from a blow.
    fn runs(&self) -> bool {
        self.may_be_strong()
            && self.on > 0
            && self.walker().is_some_and(|wk| wk.reel <= 0.0)
            && self.steer == 0.0
            && self.heard < HOLD
            && (self.go != 0.0 || self.side != 0.0)
            && !self.feet.iter().any(|f| f.deck.is_some_and(|d| dot(d.vel, d.vel) > RIDES * RIDES))
    }
}

impl Bodies {
    /// Gives a walking figure the strength of `mass` kilograms against what is thin: what breaking it costs is taken from
    /// that mass. 0: none. Its own weight and all its pushes stay as they are. False, and nothing changed, if it is no
    /// walking figure, that is no such mass, or they are in a state that takes it away (`may_be_strong`).
    pub fn smash(&mut self, id: u32, mass: f32) -> bool {
        if !(0.0..=MOST).contains(&mass) || !self.walks(id) {
            return false;
        }
        if mass > 0.0 && !self.list.iter().any(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.may_be_strong())) {
            self.weakens(id);
            return false;
        }
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            (one.mass, one.tears) = (mass, false);
        } else if mass > 0.0 {
            // (Who is gone is forgotten here: an id is given once, so nobody is taken for them till then.)
            let list = &self.list;
            self.strength.given.retain(|s| list.iter().any(|b| b.id == s.id && b.live.is_some()));
            self.strength.given.push(Strong { id, mass, tears: false, broke: 0, spent: Vec::new(), air: 0, longest: 0 });
        }
        true
    }

    /// Whether the walls they break through with the strength they have now tear open round them: more of the wall comes down,
    /// some of it in slabs, and it costs them nothing more. `smash` takes it back. False, and nothing changed, if they have
    /// no strength.
    pub fn rupture(&mut self, id: u32, on: bool) -> bool {
        let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id && s.mass > 0.0) else { return false };
        one.tears = on;
        true
    }

    /// Whether the walls that the body at `i` breaks tear open.
    pub(in crate::bodies) fn tears(&self, i: usize) -> bool {
        self.strength.given.iter().any(|s| s.id == self.list[i].id && s.tears)
    }

    /// How many slabs out of walls still move, and the bodies made from `first` on are some more.
    pub(in crate::bodies) fn slabs_about(&mut self) -> usize {
        let list = &self.list;
        self.strength.slabs.retain(|id| list.iter().any(|b| b.id == *id));
        self.strength.slabs.len()
    }
    pub(in crate::bodies) fn lies_about(&mut self, first: u32) {
        self.strength.slabs.extend(self.list.iter().filter(|b| b.id >= first).map(|b| b.id));
    }

    /// How many times a walking figure has broken through something with its strength since it was made. 0 for all others.
    pub fn smashed(&self, id: u32) -> u32 {
        self.strength.given.iter().find(|s| s.id == id && self.walks(id)).map_or(0, |s| s.broke)
    }

    /// The longest stretch without a foot on anything (solver steps) that reached into the last `advance`, whole: with what
    /// of it came before. Counted from when they were first given strength, and 0 for all others.
    pub fn footless(&self, id: u32) -> u32 {
        self.strength.given.iter().find(|s| s.id == id && self.walks(id)).map_or(0, |s| s.longest)
    }

    /// Before the steps of an `advance`: a stretch that goes on reaches into it.
    pub(in crate::bodies) fn footing_told(&mut self) {
        for one in &mut self.strength.given {
            one.longest = one.air;
        }
    }

    /// Once a step: who has a foot on something.
    fn count_footing(&mut self) {
        let list = &self.list;
        for one in &mut self.strength.given {
            let off = list.iter().any(|b| b.id == one.id && !b.asleep && b.live.as_ref().is_some_and(|l| l.on == 0));
            one.air = if off { one.air.saturating_add(1) } else { 0 };
            one.longest = one.longest.max(one.air);
        }
    }

    fn walks(&self, id: u32) -> bool {
        self.list.iter().any(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.figure && !l.ghost && l.walker().is_some()))
    }

    /// The mass whose strength the body at `i` has as it goes now, if it has any.
    #[inline]
    pub(in crate::bodies) fn strength_of(&self, i: usize) -> Option<f32> {
        if self.strength.given.is_empty() {
            return None;
        }
        let b = &self.list[i];
        let mass = self.strength.given.iter().find(|s| s.id == b.id)?.mass;
        (mass > 0.0 && b.live.as_ref().is_some_and(|l| l.runs())).then_some(mass)
    }

    /// Whether anyone has any.
    #[inline]
    pub(in crate::bodies) fn any_strong(&self) -> bool {
        self.strength.given.iter().any(|s| s.mass > 0.0)
    }

    /// Once a step: who is in a state that takes the strength away has none from then on, until they are given it again. To
    /// have no foot on the ground for a moment is no such state.
    pub(in crate::bodies) fn end_strength(&mut self) {
        self.count_footing();
        let list = &self.list;
        for one in self.strength.given.iter_mut().filter(|s| s.mass > 0.0) {
            if !list.iter().any(|b| b.id == one.id && b.live.as_ref().is_some_and(|l| l.may_be_strong())) {
                (one.mass, one.tears) = (0.0, false);
            }
        }
    }

    /// It has strength no more: it was put somewhere else, or up a wall.
    pub(super) fn weakens(&mut self, id: u32) {
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            (one.mass, one.tears) = (0.0, false);
        }
    }

    /// It has broken through something.
    pub(in crate::bodies) fn breaks_once(&mut self, id: u32) {
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.broke = one.broke.saturating_add(1);
        }
    }

    /// Nothing is left of this furniture, for as long as they are in it and it does not come back. `cells`: where it stood.
    pub(in crate::bodies) fn spends(&mut self, id: u32, piece: crate::bay::Piece, cells: Vec<[i32; 3]>) {
        let since = self.ground.edit_gen;
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.spent.push(Spent { piece, cells, since });
        }
    }

    /// Takes out of the furniture that someone is in what has nothing left to break, and forgets what they are out of and
    /// what stands again.
    pub(in crate::bodies) fn unspent(&mut self, id: u32, found: &mut Vec<crate::bay::Piece>) {
        let ground = &mut self.ground;
        let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) else { return };
        one.spent.retain_mut(|p| {
            if !found.contains(&p.piece) {
                return false;
            }
            let (lo, hi) = crate::bodies::breach::bounds(p.cells.iter().copied());
            if !p.cells.is_empty() && ground.filled_since(p.since, lo, hi.map(|v| v + 1)) {
                p.since = ground.edit_gen;
                return !p.cells.iter().any(|c| ground.kind(c[0], c[1], c[2]) != 0);
            }
            true
        });
        found.retain(|p| !one.spent.iter().any(|s| s.piece == *p));
    }

    /// The bodies made from `first` on are pieces that `by` has broken out.
    pub(in crate::bodies) fn broken_out(&mut self, first: u32, by: u32) {
        let made = self.list.iter().filter(|b| b.id >= first).map(|b| Piece { id: b.id, by, age: 0 });
        self.strength.pieces.extend(made);
    }

    /// Whether anyone is among pieces of their own.
    #[inline]
    pub(in crate::bodies) fn among_pieces(&self) -> bool {
        !self.strength.pieces.is_empty()
    }

    /// Whether one of the two is a piece that the other broke out a moment ago.
    pub(in crate::bodies) fn own_piece(&self, a: u32, b: u32) -> bool {
        self.strength.pieces.iter().any(|p| p.id == a && p.by == b || p.id == b && p.by == a)
    }

    /// Once a step: pieces that have had their time, and are out of who broke them out, meet them as anything does.
    pub(in crate::bodies) fn age_pieces(&mut self) {
        if self.strength.pieces.is_empty() {
            return;
        }
        let list = &self.list;
        let find = |id: u32| list.iter().find(|b| b.id == id);
        self.strength.pieces.retain_mut(|p| {
            p.age += 1;
            let (Some(piece), Some(by)) = (find(p.id), find(p.by)) else { return false };
            p.age < AMONG || p.age < AT_MOST && piece.amid(by)
        });
    }

    /// The lowest cell over the soles of someone's feet: nothing under it is in their way. That is over what they stand on, and
    /// no lower than their legs reach as they stand: over a gap in a floor they go on at its height.
    pub(in crate::bodies) fn sole(&mut self, i: usize) -> i32 {
        let b = &self.list[i];
        let mut sole = i32::MIN;
        for foot in b.live.iter().flat_map(|l| &l.feet) {
            let from = add(b.pos, turn(b.rot, sub(foot.at, b.com)));
            let stands = (self.origin.told(from)[1] - foot.reach * (1.0 - SAG)).round() as i32;
            let under = surface::ray_hit(&mut self.ground, self.origin, from, [0.0, -1.0, 0.0], foot.reach);
            sole = sole.max(under.map_or(stands, |(_, cell)| stands.max(cell[1] + 1)));
        }
        sole
    }
}
