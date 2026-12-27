//! The street wall of one fitted shop and its staff room.
use super::*;

/// Keep the full corner pier and the line of the stock partition. Only the two
/// outside rooms can own a return, in the builder's frame before mirroring.
pub(super) fn build(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, side: usize, cap: i16) -> bool {
    let (zone, x, turn) = if side == LEFT {
        (gp.zones.first(), 0.0, 6)
    } else {
        (gp.zones.last(), f32::from(plan.w), 2)
    };
    let Some(&GroundZone { usage: ZoneUse::Fitted(usage), floor, .. }) = zone else { return false };
    let back = plan.shop_back();
    // Grouped sash heads project 8 q up, 2 q more than the iron shop
    // lintel. Keep their trim clear of the moulded belt.
    let sash_cap = cap - 4;
    for (staff, start, end) in [(false, 96, back - 20), (true, back + PARTITION + 20, plan.d - 32)] {
        let span = end - start;
        let bays = if staff { ((span + 72) / 106).max(1) } else { ((span + 18) / 94).clamp(2, 3) };
        let pitch = (span + 18) / bays;
        let width = (pitch - 18) & !1;
        let centre = (start + end) / 2;
        let mut counter = None;
        for i in 0..bays {
            let o = start + pitch * i + width / 2;
            // Include every grade break under the projecting sill and canopy.
            let half = f32::from(width / 2 + 4);
            let mid = f32::from(o);
            let mut low = f32::INFINITY;
            let mut high = f32::NEG_INFINITY;
            for k in 0..KNOTS {
                let t = f32::from(plan.d) * k as f32 / (KNOTS - 1) as f32;
                let grade = site.ground(side, t.clamp(mid - half, mid + half));
                low = low.min(grade);
                high = high.max(grade);
            }
            let grade = high.ceil() as i16;
            let sill = (floor + 22).max(grade + 16);
            let head = cap.min(floor + 112);
            // Follow a rising street when it lifts the first storey. At a
            // short eave allow one sash to use the space between the bands.
            let upper = (floor + 140).max(grade + 16);
            let light = (sash_cap - upper).min(64);
            b.at(x, 0.0, mid, turn, |b| {
                // Only low retail glass gets a shade. Fix its mesh to the iron
                // lintel and leave at least 2.2 m below the hem along the slope.
                // A fitted return shades its displays even when the site's
                // optional front awnings are off. Both use the same cloth.
                if !staff && sill <= floor + 48 && f32::from(sill) - low <= 84.0 && head - sill >= 56 {
                    let display = commercial_shopfront(b, p, width, floor - 8, sill, head - 26, head);
                    b.stand(display, 0.0, 0.0, 0.0, 0, false);
                    if head + 6 - DROP - grade >= 88 {
                        b.at(0.0, f32::from(head + 6), 0.0, 0, |b| {
                            awning(b, p, width + 4, site.seed ^ o as u32);
                        });
                    }
                } else {
                    // Above the drop keep a metre of solid wall. A folding
                    // counter belongs only under a usable staff outlook.
                    let sill = (floor + 40).max(grade + 16);
                    let head = if light >= 28 { floor + 120 } else { (floor + 120).max(sill + 64) };
                    let top = sash_cap.min(head);
                    if top - sill >= 28 {
                        sash(b, p, width, sill, top);
                        if staff && sill <= floor + 48 && counter.is_none_or(|at: i16| o.abs_diff(centre) < at.abs_diff(centre)) {
                            counter = Some(o);
                        }
                    }
                }
                // Separate high lights above the shade and a continuous masonry
                // band. Leave the belt and the first suspended slab intact.
                if light >= 28 {
                    sash(b, p, width, upper, upper + light);
                }
            });
        }
        if let Some(o) = counter {
            b.at(x, 0.0, f32::from(o), turn, |b| folding_counter(b, usage, floor, width));
        }
    }
    true
}

fn sash(b: &mut Builder, p: &Paint, width: i16, sill: i16, top: i16) {
    // Clear three-light casement without a blind behind the glass.
    let part = grouped_window(b, p, width, top - sill, 3, 6);
    b.stand(part, 0.0, f32::from(sill), 0.0, 0, false);
}

/// A 90 cm worktop on base cupboards, with a stack from the rear linen rack.
fn folding_counter(b: &mut Builder, usage: ShopUse, floor: i16, width: i16) {
    let cloth = kind(PLASTER, match usage { ShopUse::Salon => WHITE, ShopUse::Boutique => colour(14, 3) });
    let part = b.thing(format!("folding counter {width} {cloth}"), |b| {
        let s = width / 2;
        let oak = kind(WOOD, colour(2, 7));
        b.put(Solid::new(oak, [2 - s, s - 2], [0, 32], [0, 24]).fine().seen(NEAR));
        b.put(Solid::new(kind(STEEL, grey(2)), [-s, s], [32, 36], [0, 26]).fine().seen(NEAR));
        b.put(Solid::new(cloth, [s - 24, s - 4], [36, 44], [4, 20]).fine().seen(NEAR));
    });
    b.stand(part, 0.0, f32::from(floor), f32::from(WALL), 0, false);
}
