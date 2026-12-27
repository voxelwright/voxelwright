//! A parking room under flats has one slab, even on a hill.
//! Frontage knots describe grade only. They cannot certify a driveable street.
use super::build::Builder;
use super::common::{Garage, garage_partition};
use super::fittings::{Paint, WALL, grouped_window};
use super::record::{FRONT, Site};
use super::rooms::step_intrusion;

pub(super) const DOUBLE_GARAGE: i16 = 340;

pub(super) fn pair([lo, hi]: [i16; 2]) -> [(i16, i16); 2] {
    let span = hi - lo;
    let width = ((span - 44) / 2).clamp(112, 180) & !1;
    [(lo + span / 4, width), (hi - span / 4, width)]
}

#[derive(Clone)]
pub(super) struct GarageFront {
    pub span: [i16; 2],
    /// The optional store must fit behind a parked car and its wheel stop.
    pub partition: Option<i16>,
    /// Use only rear storage when side fittings would pinch the drive.
    pub rear_only: bool,
    /// Centres and widths at the room floor. Empty means daylight only.
    pub bays: Vec<(i16, i16)>,
}

impl GarageFront {
    pub fn plan(site: &Site, garage: &Garage, lobby: i16) -> Self {
        let [lo, hi] = garage.a;
        let mut front = Self { span: garage.a, partition: garage_partition(site.depth), rear_only: false, bays: Vec::new() };
        // A 2 m wide, 4.7 m deep path before the wheel stop or rear storage.
        let min_back = WALL + 188 + 36;
        if site.depth - WALL < min_back {
            return front;
        }
        // Use one straight interval through the opening and the room. A
        // car can sit off centre, but cannot change lanes at the threshold.
        let wide = hi - lo >= DOUBLE_GARAGE;
        let steps = step_intrusion(lobby - garage.floor, hi - lo);
        let fits = |(mid, width): (i16, i16), outer: i16| {
            // Open hall leaf (32 q) also covers the bench and breaker.
            let inner = steps.max(32);
            let (left, right) = if lo == WALL { (outer, inner) } else { (inner, outer) };
            (hi - right).min(mid + width / 2) - (lo + left).max(mid - width / 2) >= 80
                && matches_grade(site, FRONT, mid, width, garage.floor)
        };
        // Quarter points round outwards. Leave the same 12 q pier as
        // for a single opening, even on an odd-width flank.
        let both = pair(garage.a).map(|(mid, w)| (mid, w.min(2 * ((hi - lo) / 4 - 12))));
        if wide && both.into_iter().all(|bay| fits(bay, 32)) {
            front.bays.extend(both);
        } else {
            // Leave a pier at either end. Keep the requested width where
            // possible, down to the same 2.2 m minimum as a side bay.
            let centre = (lo + hi + i16::from(!wide)) / 2;
            let max_width = if wide { 116 } else { garage.door[0] };
            let outer = if wide || front.partition.is_none_or(|back| back < min_back) { 32 } else { 16 };
            for width in (88..=max_width).rev().step_by(2) {
                if wide && !matches!(width, 116 | 104 | 96 | 88) {
                    continue;
                }
                let inset = width / 2 + 12;
                let centres = lo + inset..=hi - inset;
                let reserve = if wide { outer } else { 0 };
                if let Some(mid) = centres.filter(|&mid| fits((mid, width), reserve)).min_by_key(|&mid| (mid - centre).abs()) {
                    front.rear_only = !fits((mid, width), outer);
                    front.bays.push((mid, width));
                    break;
                }
            }
        }
        if !front.bays.is_empty() {
            front.partition = front.partition.filter(|&back| back >= min_back);
        }
        front
    }

    pub fn windows(&self, b: &mut Builder, p: &Paint, site: &Site, floor: i16, belt_top: i16) {
        let [lo, hi] = self.span;
        let count = ((hi - lo) / 108).max(1);
        for i in 0..count {
            let mid = lo + (i32::from(hi - lo) * i32::from(2 * i + 1) / i32::from(2 * count)) as i16;
            let high = grade_range(site, FRONT, mid, 72)[1].ceil() as i16;
            let sill = (floor + 36).max(high + 20);
            let height = (belt_top - 30 - sill).min(56);
            if height >= 28 {
                let win = grouped_window(b, p, 64, height, 2, 2);
                b.stand(win, f32::from(mid), f32::from(sill), 0.0, 0, false);
            }
        }
    }
}

pub(super) fn matches_grade(site: &Site, side: usize, mid: i16, width: i16, floor: i16) -> bool {
    let [low, high] = grade_range(site, side, mid, width);
    low >= f32::from(floor - 4) && high <= f32::from(floor + 4)
}

// A linear segment has extrema at its ends. Include every interior knot,
// even a sharp change between the usual evenly spaced samples.
pub(super) fn grade_range(site: &Site, side: usize, mid: i16, width: i16) -> [f32; 2] {
    let (lo, hi) = (f32::from(mid - width / 2), f32::from(mid + width / 2));
    let length = if side == FRONT { site.width } else { site.depth };
    let a = site.ground(side, lo);
    let b = site.ground(side, hi);
    let mut range = [a.min(b), a.max(b)];
    for i in 1..8 {
        let x = f32::from(length) * i as f32 / 8.0;
        if lo < x && x < hi {
            let y = site.ground(side, x);
            range = [range[0].min(y), range[1].max(y)];
        }
    }
    range
}
