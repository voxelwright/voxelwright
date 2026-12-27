//! Whether something the page is about to cut or lay would reach a building whose own rooms stand in the world (#2580).
//!
//! The page fits shops, shopfronts and garages by roof height alone, so a room can run through a party wall into the
//! building next door. This answers for one turned rectangle of columns, at every height, before a cell is written.
//! Selected buildings are found by the survey boxes in their plans and then read column by column: standing beside one,
//! even inside its box, is no reason to refuse.
use super::envelope::Rooms;
use super::*;

/// Nothing here belongs to a building with rooms. Always the answer in a world with no floor plans.
pub const FREE: i32 = 0;
/// A column lies inside such a building, or on the landing and steps of its street door.
pub const TAKEN: i32 = 1;
/// A selected building may stand here, but the 10 cm tile that would say so is not held. Lay nothing and ask again.
pub const UNKNOWN: i32 = 2;

/// No room of the page is near this wide. A larger question is a mistake, and it is not walked.
const WIDEST: f64 = 1024.0;
/// Rounding in the page's own sums may not free a column that it would write.
const SLACK: f64 = 1e-3;

/// A rectangle in pack cells, turned to face `out`. `across` grows to the left of someone facing the front from the
/// street, `inward` away from them, as in `walkin-interiors.ts`.
struct Cut {
    at: [f64; 2],
    out: [f64; 2],
    across: [f64; 2],
    inward: [f64; 2],
}

impl Cut {
    fn sound(&self) -> bool {
        let [nx, nz] = self.out;
        self.at.iter().all(|v| v.abs() < f64::from(1 << 24))
            && (nx.hypot(nz) - 1.0).abs() < 1e-3
            && [self.across, self.inward].iter().all(|[lo, hi]| lo <= hi && lo.abs() <= WIDEST && hi.abs() <= WIDEST)
    }

    /// The rectangle's own box in columns, both ends included.
    fn bounds(&self) -> [[i32; 2]; 2] {
        let ([nx, nz], mut low, mut high) = (self.out, [f64::MAX; 2], [f64::MIN; 2]);
        for u in self.across {
            for v in self.inward {
                let p = [self.at[0] - u * nz - v * nx, self.at[1] + u * nx - v * nz];
                low = [low[0].min(p[0]), low[1].min(p[1])];
                high = [high[0].max(p[0]), high[1].max(p[1])];
            }
        }
        [low.map(|v| (v - 0.5 - SLACK).floor() as i32), high.map(|v| (v - 0.5 + SLACK).ceil() as i32)]
    }

    /// Whether the page would write in this column: a cell counts by its middle, as in both of its shell writers.
    fn has(&self, x: i32, z: i32) -> bool {
        let (dx, dz) = (f64::from(x) + 0.5 - self.at[0], f64::from(z) + 0.5 - self.at[1]);
        let [nx, nz] = self.out;
        let within = |v: f64, [lo, hi]: [f64; 2]| (lo - SLACK..=hi + SLACK).contains(&v);
        within(dz * nx - dx * nz, self.across) && within(-(dx * nx + dz * nz), self.inward)
    }
}

/// Whether a building with rooms has this column, or None where no 10 cm tile holds it.
fn column_taken(packs: &[Pack], x: i32, z: i32) -> Option<bool> {
    let p = packs.iter().find(|p| p.gstep < least_step(16) && p.holds(x, z))?;
    let patch = ((z - p.gz0) >> PATCH).clamp(0, p.pw - 1) * p.pw + ((x - p.gx0) >> PATCH).clamp(0, p.pw - 1);
    Some(p.near.get(patch as usize).iter().any(|&i| {
        let b = &p.buildings[i as usize];
        let on_steps = |r: &Rooms| r.door.porch(x, z);
        b.stands() && b.rooms().is_some_and(|r| p.point_inside(b, x, z) || on_steps(r))
    }))
}

fn ask(cut: &Cut) -> i32 {
    STATE.with(|st| {
        let forms = st.forms.borrow();
        if forms.plans.is_empty() {
            return FREE;
        }
        if !cut.sound() {
            return TAKEN;
        }
        let [low, high] = cut.bounds();
        state_with_ref(&st.packs, |packs| {
            let mut answer = FREE;
            for [west, east] in forms.planned(low, high) {
                for z in low[1].max(west[1])..=high[1].min(east[1]) {
                    for x in low[0].max(west[0])..=high[0].min(east[0]) {
                        if !cut.has(x, z) {
                            continue;
                        }
                        match column_taken(packs, x, z) {
                            Some(true) => return TAKEN,
                            Some(false) => (),
                            None => answer = UNKNOWN,
                        }
                    }
                }
            }
            answer
        })
    })
}

/// Asks for the rectangle from `left` to `right` and `front` to `back` about (`x`, `z`), all in cells of the page's
/// world, facing the street along the unit (`nx`, `nz`). A cell's middle is half a cell past its number.
/// 0 free, 1 taken, 2 not known yet. Only 0 allows a cut.
#[unsafe(no_mangle)]
pub extern "C" fn bay_rooms_at(x: f64, z: f64, nx: f64, nz: f64, left: f64, right: f64, front: f64, back: f64) -> i32 {
    let [ox, _, oz] = crate::world_source::origin().origin_cells;
    ask(&Cut { at: [x + f64::from(ox), z + f64::from(oz)], out: [nx, nz], across: [left, right], inward: [front, back] })
}
