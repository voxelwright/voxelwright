//! The industrial shed: corrugated metal or block, high strip windows, the roller door the survey placed, and a low
//! gable or a sawtooth drawn in the parapet.

use super::parts;
use super::commercial_row::over_shop;
use super::*;

pub(super) const FRONT: Option<&'static dyn Front> = Some(&IndustrialShed);

struct IndustrialShed;

const CROWN: i32 = 3;
const TOOTH: f32 = 32.0;

impl IndustrialShed {
    fn sawtooth(b: &Building) -> bool {
        b.arch.variant & 1 != 0
    }

    /// Ribbed metal where the scheme's body is steel or wood, coursed block otherwise.
    fn ribbed(w: &Wall) -> bool {
        matches!((w.s.body & 0xff) as u8, STEEL | WOOD) || w.b.arch.variant & 2 != 0
    }
}

impl Front for IndustrialShed {
    fn opening(&self, w: &Wall) -> Option<Opening> {
        if w.floor() == 0 && (w.garage() || w.p.shop.is_some()) {
            return None;
        }
        // A long strip high in each storey, broken only where the frame stands.
        let lot = w.lot(64.0);
        let storey = w.storey();
        Some(Opening { index: lot.index + 16 * w.floor().min(1), mu: lot.u - lot.wide * 0.5, half: lot.wide * 0.5 - 3.0, foot: storey - 14, head: storey - 4, curve: Curve::Flat })
    }

    fn bar(&self, _w: &Wall, o: &WindowBay) -> bool {
        parts::grid(o, 8.0, 999.0)
    }

    fn skin(&self, w: &Wall) -> Option<Kind> {
        let s = w.s;
        let d = w.down();
        if d < 0 && d <= -self.parapet(w.b, w.along(), w.long()) + 1 {
            return Some(s.trim);
        }
        if (0..CROWN).contains(&d) {
            return Some(s.trim);
        }
        if w.street <= 3 && w.p.shop.is_none() {
            return Some(s.base);
        }
        if Self::ribbed(w) {
            // The corrugation: a groove every third cell.
            return ((w.along() as i32).rem_euclid(3) == 0 && w.far < 1.0 && w.size == 1).then_some(0);
        }
        // Concrete block: a joint every course and every other block.
        let course = w.up.div_euclid(2);
        let joint = w.up.rem_euclid(2) == 0 || (w.along() as i32 + course * 2).rem_euclid(4) == 0;
        (joint && w.size == 1).then_some(s.base)
    }

    fn relief(&self, w: &Wall) -> Option<Kind> {
        if !w.clear() || over_shop(w) {
            return None;
        }
        let s = w.s;
        let d = w.down();
        let top = -self.parapet(w.b, w.along(), w.long());
        if d < top {
            return None;
        }
        // Flashing over the outline, and a steel frame between the bays.
        if d <= top + 1 {
            return (w.far < 1.3).then_some(s.trim);
        }
        let lot = w.lot(64.0);
        let x = lot.u.min(lot.wide - lot.u);
        if x < 1.5 && w.long() >= 40.0 && d >= 0 {
            return (w.far < 1.2).then_some(s.trim);
        }
        if let Some(o) = layout(self, w) {
            if o.has_opening && (o.fy == o.eff_foot - 1 || o.fy == o.eff_head) && o.mu.abs() < o.half + 1.0 {
                return (w.far < 1.3).then_some(s.trim);
            }
        }
        None
    }

    fn crown(&self) -> i32 {
        CROWN
    }

    fn parapet(&self, b: &Building, u: f32, long: f32) -> i32 {
        if long < 40.0 {
            return 2;
        }
        if Self::sawtooth(b) {
            // Each tooth rises slowly and drops sheer.
            let t = u.rem_euclid(TOOTH) / TOOTH;
            return 2 + (t * 9.0) as i32;
        }
        let x = (u / long * 2.0 - 1.0).abs();
        2 + ((1.0 - x) * (long * 0.1).min(18.0)) as i32
    }

    fn tallest_parapet(&self) -> i32 {
        20
    }
}
