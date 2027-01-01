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
    /// How many times they broke through something.
    broke: u32,
    /// The furniture they are in the middle of that has nothing left to break: it is not laid out again in every step.
    spent: Vec<crate::bay::Piece>,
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
}

impl Live {
    /// Whether it runs on its own legs: no ghost, nor one who swims, flies, walks on walls, lies limp, reels from a blow, is
    /// told nothing or stands on what drives.
    fn runs(&self) -> bool {
        let Archetype::Walker(wk) = &self.archetype else { return false };
        self.figure
            && !self.ghost
            && self.steer == 0.0
            && self.upright > 0.0
            && self.power > 0.0
            && !self.feet.is_empty()
            && self.heard < HOLD
            && (self.go != 0.0 || self.side != 0.0)
            && wk.reel <= 0.0
            && !self.aloft()
            && !wk.sea.swims()
            && !self.feet.iter().any(|f| f.deck.is_some_and(|d| dot(d.vel, d.vel) > RIDES * RIDES))
    }
}

impl Bodies {
    /// Gives a walking figure the strength of `mass` kilograms against what is thin: what breaking it costs is taken from
    /// that mass. 0: none. Its own weight and all its pushes stay as they are. False, and nothing changed, if it is no
    /// walking figure or that is no such mass.
    pub fn smash(&mut self, id: u32, mass: f32) -> bool {
        if !(0.0..=MOST).contains(&mass) || !self.walks(id) {
            return false;
        }
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.mass = mass;
        } else if mass > 0.0 {
            // (Who is gone is forgotten here: an id is given once, so nobody is taken for them till then.)
            let list = &self.list;
            self.strength.given.retain(|s| list.iter().any(|b| b.id == s.id && b.live.is_some()));
            self.strength.given.push(Strong { id, mass, broke: 0, spent: Vec::new() });
        }
        true
    }

    /// How many times a walking figure has broken through something with its strength since it was made. 0 for all others.
    pub fn smashed(&self, id: u32) -> u32 {
        self.strength.given.iter().find(|s| s.id == id && self.walks(id)).map_or(0, |s| s.broke)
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

    /// It has strength no more: it was put somewhere else.
    pub(super) fn weakens(&mut self, id: u32) {
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.mass = 0.0;
        }
    }

    /// It has broken through something.
    pub(in crate::bodies) fn breaks_once(&mut self, id: u32) {
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.broke = one.broke.saturating_add(1);
        }
    }

    /// Nothing is left of this furniture, for as long as they are in it.
    pub(in crate::bodies) fn spends(&mut self, id: u32, pieces: &[crate::bay::Piece]) {
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.spent.extend_from_slice(pieces);
        }
    }

    /// Takes out of the furniture that someone is in what has nothing left to break, and forgets what they are out of.
    pub(in crate::bodies) fn unspent(&mut self, id: u32, found: &mut Vec<crate::bay::Piece>) {
        if let Some(one) = self.strength.given.iter_mut().find(|s| s.id == id) {
            one.spent.retain(|p| found.contains(p));
            found.retain(|p| !one.spent.contains(p));
        }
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
