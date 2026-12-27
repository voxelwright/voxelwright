//! Low pitched roof over an occupied flat. The surveyed eave can be below
//! the minimum stack of rooms. Keep the ridge at its surveyed height when
//! raising the deck, and leave the living room ceiling intact.

use super::build::Builder;
use super::fittings::{Paint, WALL};
use super::{Kind, SLOPE_A, Solid};

#[derive(Clone, Copy)]
pub(super) struct Gable {
    pub width: i16,
    pub deck: i16,
    pub ridge: i16,
}

impl Gable {
    /// Each plane runs to the lot line, even against a party wall. Partial
    /// spans (light court returns) meet the very same planes as the end walls.
    fn plane(&self, b: &mut Builder, kind: Kind, a: [i16; 2], o: [i16; 2], drop: i16, thickness: i16) {
        let mid = self.width / 2;
        let top = |x: i16| {
            let (run, span) = if x < mid { (x, mid) } else { (self.width - x, self.width - mid) };
            let rise = i32::from(self.ridge - self.deck - 6) * i32::from(run);
            self.deck + 4 + ((rise + i32::from(span / 2)) / i32::from(span)) as i16 - drop
        };
        for [lo, hi] in [[a[0], mid.min(a[1])], [mid.max(a[0]), a[1]]] {
            if lo < hi {
                b.put(Solid::new(kind, [lo, hi], [self.deck, top(lo)], o).form(SLOPE_A, top(hi) - top(lo), thickness));
            }
        }
    }

    pub fn build(&self, b: &mut Builder, p: &Paint, depth: i16) {
        let (w, mid, a) = (self.width, self.width / 2, [0, self.width]);
        for end in [[0, WALL], [depth - WALL, depth]] {
            self.plane(b, p.body, a, end, 2, 0);
        }
        // The inclined boards return under the projecting front rake. The
        // rear and sides end flush so the roof never cuts into the next lot.
        self.plane(b, p.roof, a, [-12, depth], 0, 8);
        self.plane(b, p.trim, a, [-12, -9], 2, 10);
        self.plane(b, p.shade, a, [-9, 0], 7, 3);
        b.put(Solid::new(p.trim, a, [self.deck - 5, self.deck + 1], [-6, 1]));
        b.put(Solid::new(p.roof, [mid - 5, mid + 5], [self.ridge - 7, self.ridge], [-12, depth]));
        for side in [[0, 4], [w - 4, w]] {
            b.put(Solid::new(p.trim, side, [self.deck - 5, self.deck + 2], [-12, depth]));
        }
    }

    /// Line the court all the way through the attic before opening it to the sky.
    pub fn line_court(&self, b: &mut Builder, kind: Kind, a: [i16; 2], o: [i16; 2]) {
        self.plane(b, kind, [a[0], self.width], o, 2, 0);
    }
}
