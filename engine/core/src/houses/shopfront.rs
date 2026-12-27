//! The front and side of an explicitly furnished shop share the room and the grade under its openings.
use super::*;

/// Include the ends and every grade break. A narrow crest between the ends
/// can be the closest point to the hem of the shade.
fn grade(site: &Site, side: usize, mid: f32, half: f32) -> [f32; 2] {
    let len = if side == FRONT { site.width } else { site.depth };
    let mut low = f32::INFINITY;
    let mut high = f32::NEG_INFINITY;
    for k in 0..KNOTS {
        let t = f32::from(len) * k as f32 / (KNOTS - 1) as f32;
        let y = site.ground(side, t.clamp(mid - half, mid + half));
        low = low.min(y);
        high = high.max(y);
    }
    [low, high]
}

fn paint(p: &Paint, usage: ShopUse, idx: usize) -> Paint {
    // Carry the leather or the folded cloth in the room out to the street.
    let hue = usage.hue(idx);
    Paint {
        shop: kind(WOOD, colour(hue, 8)),
        shop_light: p.trim,
        cloth: [kind(PLASTER, colour(hue, 5)), kind(PLASTER, colour(3, 0))],
        ..*p
    }
}

/// The shop doors and displays already stand on their own floor. Span those
/// openings together without crossing a partition or borrowing the stair hall.
pub(super) struct Front {
    pub usage: ShopUse,
    pub span: [i16; 2],
    pub head: i16,
    pub windows: Vec<(i16, i16)>,
}

/// Emit these in room order after the three signs. The available clearance
/// over the first door must not change the fitting IDs of the other signs.
pub(super) struct Shade {
    mid: i16,
    rail: i16,
    width: i16,
    cloth: [Kind; 2],
    seed: u32,
}

impl Shade {
    pub fn hang(self, b: &mut Builder, p: &Paint) {
        let p = Paint { cloth: self.cloth, ..*p };
        b.at(f32::from(self.mid), f32::from(self.rail), 0.0, 0, |b| awning(b, &p, self.width, self.seed));
    }
}

impl Front {
    pub fn finish(self, b: &mut Builder, p: &Paint, site: &Site, idx: usize, cap: i16) -> Option<Shade> {
        let p = paint(p, self.usage, idx);
        let [a, z] = self.span;
        let mid = (a + z) / 2;
        // Whole-cell ends keep the anchors behind the entire shade. Leave
        // at least 20 cm of each return pier bare.
        let half = ((z - a) / 8 + 1) * 4;
        let [_, high] = grade(site, FRONT, f32::from(mid), f32::from(half));
        let rail = (self.head + 6).max(high.ceil() as i16 + 88 + DROP);
        let top = rail + 28;
        let name = match self.usage {
            ShopUse::Salon => "SALON",
            ShopUse::Boutique => "BOUTIQUE",
        };
        let seed = site.seed ^ (idx as u32 * 3 + 17);
        let covered = top <= cap + 6 && !self.windows.is_empty();
        let y = if covered {
            shop_cornice(b, &p, [mid - half, mid + half], top, 18);
            top - 10
        } else {
            // Tight below the belt. Keep the board and the original head clearance.
            let y = (self.head + 20).min(cap + 16);
            b.put(Solid::new(p.shop, [a, z], [y - 16, y], [-2, INTO]).fine().seen(ALL));
            y
        };
        let width = board_width(name, 12).min(z - a - 20);
        // Seat the board halfway into 5 cm of backing. On diagonal walls
        // a separate board can leave the quantised fixing line in air.
        if covered {
            let backing = width / 2 + 4;
            b.put(Solid::new(p.shop, [mid - backing, mid + backing], [y - 16, y], [-2, INTO]).fine());
        }
        name_board(b, [mid, y, -1], [width, 12], [p.shop, kind(PLASTER, WHITE), p.trim], name, [false, true], seed);
        if !covered { return None; }

        // Tall downhill shops get daylight above the canvas, directly over the
        // same display bays. The masonry piers continue to the first slab.
        let sill = top + 8;
        let height = (cap - 4 - sill).min(64);
        if height >= 28 {
            for (x, w) in self.windows {
                let part = grouped_window(b, &p, w, height, 2, 6);
                b.stand(part, f32::from(x), f32::from(sill), 0.0, 0, false);
            }
        }
        Some(Shade { mid, rail, width: 2 * half, cloth: p.cloth, seed: site.seed ^ mid as u32 })
    }
}

/// Keep the full corner pier and the line of the stock partition. Only the two
/// outside rooms can own a return, in the builder's frame before mirroring.
pub(super) fn side(b: &mut Builder, p: &Paint, plan: &Plan, gp: &GroundPlan, site: &Site, side: usize, cap: i16) -> bool {
    let (zone, x, turn) = if side == LEFT {
        (gp.zones.first(), 0.0, 6)
    } else {
        (gp.zones.last(), f32::from(plan.w), 2)
    };
    let Some(&GroundZone { usage: ZoneUse::Fitted(usage), floor, .. }) = zone else { return false };
    let paint = paint(p, usage, if side == LEFT { 0 } else { gp.zones.len() - 1 });
    let p = &paint;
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
            let [low, high] = grade(site, side, mid, half);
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
                // The front and return of this room use the same cloth.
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
