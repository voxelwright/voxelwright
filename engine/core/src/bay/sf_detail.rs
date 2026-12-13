//! San Francisco procedural facade/bay/stoop/cornice detailing, palm trees, skyscraper tower bases,
//! and Broadway Tunnel landmark coordinates/geometry (#1499).
//!
//! Isolated on the SF-specific side of the `bay/` seam so Wave 3C (#1505) can extract SF rules
//! and hardcoded landmark hooks out of `core.wasm` without re-splitting `bay/`.

use super::*;

/// A street front surveyed as a chain of bays is many short edges, and the bake (street_detail.py `facades`) gives
/// its details only to edges of 0.7 m or more. The cornice stood on the long edges and not on the short ones between
/// them: blocks with gaps, battlements along every bayed roofline (#450). An edge under 0.7 m whose nearest long
/// edges on either side both face the street with a cornice is part of that front: it takes their facing, their
/// cornice and, where both were surveyed, the mean of their eaves.
pub(super) fn join_cornices(ring_verts: &mut [[i32; 3]]) {
    const SHORT: f32 = 7.0;
    const CORNICE: i32 = 2 << 24;
    const EAVE: i32 = 0xff_ff00;
    let mut start = 0;
    while start < ring_verts.len() {
        let end = (start..ring_verts.len()).find(|&i| ring_verts[i][2] & 4 != 0).unwrap_or(ring_verts.len() - 1) + 1;
        let ring = &mut ring_verts[start..end];
        let n = ring.len();
        let long: Vec<bool> = (0..n).map(|i| {
            let (a, c) = (ring[i], ring[(i + 1) % n]);
            (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt() >= SHORT
        }).collect();
        if long.iter().any(|&l| l) {
            let looks: Vec<i32> = ring.iter().map(|v| v[2]).collect();
            let corniced = |i: usize| long[i] && looks[i] & 3 == 3 && looks[i] & CORNICE != 0;
            for i in (0..n).filter(|&i| !long[i]) {
                let before = (1..n).map(|k| (i + n - k) % n).find(|&k| long[k]).unwrap();
                let after = (1..n).map(|k| (i + k) % n).find(|&k| long[k]).unwrap();
                if !(corniced(before) && corniced(after)) {
                    continue;
                }
                let mut v = looks[i] | 3 | CORNICE;
                if v & 128 == 0 && looks[before] & looks[after] & 128 != 0 {
                    let eave = |l: i32| (l >> 8) as i16 as i32;
                    v = (v & !EAVE) | 128 | (((eave(looks[before]) + eave(looks[after])) / 2) & 0xffff) << 8;
                }
                ring[i][2] = v;
            }
        }
        start = end;
    }
}

/// Propagates street-facing and open-air flags across recessed porches and faceted bay-window segments that erosion or
/// setback distance left unmarked, and ensures no standalone building outer ring is completely windowless (#60).
pub(super) fn propagate_fronts(ring_verts: &mut [[i32; 3]]) {
    const FACET_MAX: f32 = 22.0; // 2.2 m (bay facets & recessed porch jogs, never 3+ m side party walls)
    let mut start = 0;
    let mut outer = true;
    while start < ring_verts.len() {
        let end = (start..ring_verts.len()).find(|&i| ring_verts[i][2] & 4 != 0).unwrap_or(ring_verts.len() - 1) + 1;
        let ring = &mut ring_verts[start..end];
        let n = ring.len();
        if n >= 3 {
            let lens: Vec<f32> = (0..n).map(|i| {
                let (a, c) = (ring[i], ring[(i + 1) % n]);
                (((c[0] - a[0]) as f32).powi(2) + ((c[1] - a[1]) as f32).powi(2)).sqrt()
            }).collect();
            let orig: Vec<i32> = ring.iter().map(|v| v[2]).collect();
            // Fill short unmarked chains (<= 6 edges, <= 12 m) bounded on both sides by street-facing edges (bit 1).
            for i in 0..n {
                if orig[i] & 3 == 3 || lens[i] >= FACET_MAX {
                    continue;
                }
                let mut steps_b = 0usize;
                let mut len_sum = lens[i];
                let mut before_street = false;
                for k in 1..=6.min(n - 1) {
                    let j = (i + n - k) % n;
                    if orig[j] & 2 != 0 {
                        before_street = true;
                        break;
                    }
                    if lens[j] >= FACET_MAX {
                        break;
                    }
                    steps_b += 1;
                    len_sum += lens[j];
                }
                if !before_street {
                    continue;
                }
                let mut after_street = false;
                for k in 1..=6.min(n - 1) {
                    let j = (i + k) % n;
                    if orig[j] & 2 != 0 {
                        after_street = true;
                        break;
                    }
                    if lens[j] >= FACET_MAX || steps_b + k > 6 {
                        break;
                    }
                    len_sum += lens[j];
                }
                if after_street && len_sum <= 120.0 {
                    ring[i][2] |= 3;
                }
            }
            // Fallback: if an outer ring has zero open-air edges (erosion swallowed every face), open its longest
            // fronts (>= 2.0 m, or at least its longest edge) so the building is never a blind blank box.
            if outer && !ring.iter().any(|v| v[2] & 1 != 0) {
                let longest = lens.iter().copied().fold(0.0f32, f32::max);
                let thresh = (longest * 0.6).max(20.0).min(longest);
                for (i, &l) in lens.iter().enumerate() {
                    if l >= thresh - 0.1 {
                        ring[i][2] |= 1;
                    }
                }
            }
        }
        outer = false;
        start = end;
    }
}

/// True when a building's outer ring already traces bay windows or stepped/angled street projections, so `What::By`
/// does not glue a second synthetic bay box on top of surveyed bay geometry (#60).
pub(super) fn ring_has_surveyed_bays(ring_verts: &[[i32; 3]]) -> bool {
    let end = (0..ring_verts.len()).find(|&i| ring_verts[i][2] & 4 != 0).unwrap_or(ring_verts.len().saturating_sub(1)) + 1;
    let ring = &ring_verts[..end.min(ring_verts.len())];
    let n = ring.len();
    if n < 7 {
        return false;
    }
    let mut faceted_street = 0usize;
    let mut angled_bends = 0usize;
    for i in 0..n {
        let (a, b, c) = (ring[i], ring[(i + 1) % n], ring[(i + 2) % n]);
        let (dx1, dz1) = ((b[0] - a[0]) as f32, (b[1] - a[1]) as f32);
        let len1 = (dx1 * dx1 + dz1 * dz1).sqrt();
        if a[2] & 2 != 0 && (5.0..=45.0).contains(&len1) {
            faceted_street += 1;
            let (dx2, dz2) = ((c[0] - b[0]) as f32, (c[1] - b[1]) as f32);
            let len2 = (dx2 * dx2 + dz2 * dz2).sqrt();
            if len1 > 0.5 && len2 > 0.5 {
                let cos_a = (dx1 * dx2 + dz1 * dz2) / (len1 * len2);
                if cos_a.abs() < 0.92 {
                    angled_bends += 1;
                }
            }
        }
    }
    faceted_street >= 3 || (faceted_street >= 2 && angled_bends >= 1)
}

#[derive(Clone, Copy, Default)]
pub(super) struct Probe {
    pub(super) shop: Option<frontage::Shop>,
    pub(super) escape_min: i32,
    pub(super) house: frontage::House,
    pub(super) inside: bool,
    pub(super) far: f32,
    pub(super) along: f32,
    /// How far round its ring from the ring's first corner.
    pub(super) round: f32,
    pub(super) long: f32,
    pub(super) looks: i32,
    pub(super) side: u32,
    pub(super) on: [f32; 2],
}

/// Per-window night lighting state encoded in `GLASS` colour indices `248..=255` (#352).
/// Daytime `paint()` and `glassTint()` treat `ci >= 248` on `GLASS` identically to `OWN`, while
/// nighttime shading (`windowGlow()` in `march-shade.ts` and `gi-world.ts`) lights or darkens
/// every cell of the same `(building, side, floor, bay)` coherently instead of slicing windows
/// across an arbitrary world grid.
pub(super) const WINDOW_UNLIT: u8 = 248;

#[inline]
pub(super) fn window_glass(seed: u32, side: u32, floor: i32, bay: i32, storefront: bool) -> Kind {
    let h = hash3(bay, floor, side as i32, seed ^ 0x517c_c1b7);
    let pct = h % 100;
    let lit_chance = if storefront { 48 } else { 32 };
    if pct >= lit_chance {
        return kind(GLASS, WINDOW_UNLIT);
    }
    let style = (h >> 8) % 100;
    let ci = if storefront {
        if style < 55 { 254 } else { 255 }
    } else if style < 28 {
        249 // dim warm amber
    } else if style < 62 {
        250 // mid warm tungsten
    } else if style < 82 {
        251 // bright warm gold
    } else if style < 93 {
        252 // soft warm white
    } else {
        253 // cool blue-white (TV / daylight lamp)
    };
    kind(GLASS, ci)
}

/// Geometry of a 1-storey recessed residential entry stoop alcove on a street front (#834).
#[derive(Clone, Copy)]
pub(super) struct StoopSpec {
    pub(super) center: f32,
    pub(super) half_w: f32,
    pub(super) depth: f32,
    pub(super) portal_h: i32,
    pub(super) landing_y: i32,
}

/// Computes the Voronoi-safe recessed entry stoop geometry for a residential `detail & 8` street front.
/// Keeping `depth < min(left_margin, right_margin) - 0.5` ensures every carved cell inside `What::In`
/// still probes to this street edge rather than clipping an adjacent party wall or garage bay.
#[inline]
pub(super) fn stoop_spec(b: &Building, p: &Probe, wall_h_over_ground: i32) -> Option<StoopSpec> {
    let detail = p.looks >> 24;
    if !b.home || b.special != 0 || p.looks & 2 == 0 || detail & 8 == 0 || p.long < 25.0 || b.storey < 26 || wall_h_over_ground < frontage::STOOP_CLEARANCE {
        return None;
    }
    let has_garage = detail & 4 != 0;
    let center = if has_garage {
        frontage::paired_entry(p.long)
    } else if p.long < 40.0 {
        p.long * 0.5
    } else {
        (p.long * 0.28).clamp(11.0, 20.0)
    };
    let half_w = if is_style_c() && p.long >= 52.0 && !has_garage { 7.5f32 } else if !has_garage && p.long >= 26.0 { 5.5f32 } else { 5.0f32 };
    let gar_left = if has_garage {
        let (u, half) = frontage::garage_span(p.long);
        u - half - 2.0
    } else {
        p.long
    };
    let left_margin = center - half_w;
    let right_margin = (gar_left - (center + half_w)).min(p.long - (center + half_w));
    // Cap alcove depth at 5.0 cells (50 cm) for a classic ~2:1 SF vestibule aspect ratio so oblique street views
    // (35–55°) keep the dark recessed door clearly visible instead of looking into a narrow 1:1 wall tunnel.
    let safe_depth = (left_margin.min(right_margin) - 0.5).clamp(0.0, 5.0);
    let depth = safe_depth.clamp(2.5, if is_style_c() { 4.0 } else { 5.0 });
    let portal_h = (b.storey - 4).clamp(26, 29);
    let landing_y = if p.house.steps.is_some() { 8 } else if depth >= 4.0 { 4 } else { 2 };
    Some(StoopSpec { center, half_w, depth, portal_h, landing_y })
}

/// Dark heritage Victorian front door palette keyed by building seed (always high-contrast dark wood/paint
/// so recessed doors never blend into sunlit yellow or cream walls).
#[inline]
pub(super) fn victorian_door_kind(seed: u32) -> Kind {
    match seed % 6 {
        0 => kind(WOOD, colour(1, 9)),  // deep walnut
        1 => kind(WOOD, colour(0, 9)),  // deep oxblood mahogany
        2 => kind(WOOD, colour(8, 9)),  // dark heritage forest
        3 => kind(WOOD, colour(14, 9)), // deep Victorian navy
        4 => kind(WOOD, grey(11)),      // dark espresso wood
        _ => kind(WOOD, grey(10)),      // charcoal painted wood
    }
}

/// Interior recessed entry alcove and stepped stoop carved inside `What::In` so terraced SF residential
/// fronts gain deep shadow-casting entries without intruding into sidewalks or road carriageways (#834).
pub(super) fn stoop_alcove(b: &Building, p: &Probe, wall_h_over_ground: i32, over_ground: i32, deep: f32, size: i32) -> Option<Kind> {
    if size > 2 || over_ground < 0 || over_ground > 32 {
        return None;
    }
    let spec = stoop_spec(b, p, wall_h_over_ground)?;
    if over_ground > spec.portal_h + 2 || deep >= spec.depth + 2.5 {
        return None;
    }
    let dx = (p.along - spec.center).abs();
    if dx > spec.half_w + 1.8 {
        return None;
    }
    // Outer portal trim frame (flanking pilasters + entablature lintel).
    if deep < 1.5 {
        if over_ground >= spec.portal_h && over_ground <= spec.portal_h + 2 {
            return Some(b.trim);
        }
        if dx >= spec.half_w - 0.5 && dx <= spec.half_w + 1.5 && over_ground >= 1 && over_ground < spec.portal_h {
            return Some(b.trim);
        }
    }
    if dx > spec.half_w + 0.8 || over_ground >= spec.portal_h {
        return None;
    }
    // Interior side wall lining of the recessed alcove: dark panelled vestibule wood so oblique sunlight never
    // washes an inner cheek out into the exterior facade wall colour.
    if dx >= spec.half_w - 0.5 {
        if deep < spec.depth + 1.0 {
            return Some(if over_ground <= spec.landing_y + 1 { b.trim } else { kind(WOOD, grey(11)) });
        }
        return None;
    }
    // Stepped concrete stoop treads rising inward to the raised landing before the recessed door.
    let n_steps = (spec.landing_y / 2).max(1);
    let tread_top = if p.house.steps.is_some() { spec.landing_y } else if spec.depth >= 4.0 {
        let step_span = (spec.depth - 1.8).max(2.0);
        let step_idx = ((deep / step_span) * n_steps as f32).floor() as i32;
        ((step_idx + 1).clamp(1, n_steps) * 2).min(spec.landing_y)
    } else {
        spec.landing_y
    };
    if over_ground <= tread_top {
        let on_top_landing = deep >= spec.depth - 1.8;
        return Some(kind(CONCRETE, if on_top_landing { grey(3) } else { grey(4) }));
    }
    // Low stepped cheek trim hugging the inside walls beside the stoop steps.
    if dx >= spec.half_w - 1.2 && over_ground <= tread_top + 2 && deep < spec.depth - 0.2 {
        return Some(b.trim);
    }
    // Carved open-air porch chamber in front of the recessed door.
    if deep < spec.depth - 0.2 {
        return Some(0);
    }
    // Recessed front door & transom window at the back of the alcove.
    let door_half = (spec.half_w - 1.4).max(3.0);
    let transom_bar = spec.portal_h - 6;
    if dx >= door_half || over_ground == spec.portal_h - 1 {
        return Some(b.trim);
    }
    if over_ground == transom_bar {
        return Some(b.trim);
    }
    if over_ground > transom_bar {
        if deep < spec.depth + 0.9 {
            return Some(if size == 1 && dx < 0.55 { b.trim } else { window_glass(b.seed, p.side, 0, -1, false) });
        }
        return Some(kind(PLASTER, grey(13)));
    }
    let door_k = if is_style_c() { kind(WOOD, colour([1, 9, 14, 0][b.seed as usize % 4], 3)) } else { victorian_door_kind(b.seed) };
    if size == 1 && deep < spec.depth + 0.8 {
        // Subtle panelled door stile/rail relief.
        let panel_x = (dx - 1.5).abs() < 0.8;
        let panel_y = (over_ground >= spec.landing_y + 3 && over_ground <= spec.landing_y + 7)
            || (over_ground >= spec.landing_y + 10 && over_ground <= transom_bar - 3);
        if panel_x && panel_y {
            return Some(kind(WOOD, grey(11)));
        }
    }
    Some(door_k)
}

/// Shared window-bay layout read by both `front()` (`What::In`) and `window_surround_at()` (`What::By`)
/// so interior recessed glazing and exterior 3D trim mouldings share one owner and stay aligned (#834).
#[derive(Clone, Copy)]
pub(super) struct WindowBay {
    pub(super) floor: i32,
    pub(super) fy: i32,
    pub(super) bay: i32,
    pub(super) mu: f32,
    pub(super) half: f32,
    pub(super) bay_half_cap: f32,
    pub(super) eff_foot: i32,
    pub(super) eff_head: i32,
    pub(super) door: u8,
    pub(super) window_side: u32,
    pub(super) has_opening: bool,
}

/// Half the width of the slimmest window Style C cuts, on a narrow surveyed facet. The fitted joinery
/// (`street_faces.rs`) covers every window from here up: one it skips shows its stepped voxel trim (#1440).
pub(super) const SLIMMEST_SASH: f32 = 2.0;

#[inline]
pub(super) fn bay_window_layout(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32) -> Option<WindowBay> {
    let (storey, module) = (b.storey, b.module as f32);
    if p.looks & 1 == 0 || (p.long < module && p.looks & 2 == 0) {
        return None;
    }
    let (floor, fy) = (up.div_euclid(storey), up.rem_euclid(storey));
    // A surveyed faceted bay edge (0.8 m to 1 module wide on a street front) centers one sash window cleanly on that
    // facet rather than risking falling entirely inside a solid pier between continuous ring bays (#60).
    // Very short returns separate the windows of a surveyed bay. A sash
    // squeezed onto the return is almost entirely casing.
    if is_style_c() && p.looks & 2 != 0 && p.long < 10.0 && b.special == 0 && b.storey <= 60 {
        return None;
    }
    let facet = p.looks & 2 != 0 && p.long >= 8.0 && p.long < module;
    let count = (p.long / module).floor().max(1.0);
    let (bay, mu, bay_half_cap, window_side) = if facet {
        (0, p.along - p.long * 0.5, (p.long * 0.5 - 2.0).max(2.0), p.side)
    } else if p.long < module {
        // A curved wall made of tiny < 0.8 m chords continues its spacing around the ring; key window lighting
        // by ring-bay index with a shared side id so chord seams never split a single window (#352).
        let within = p.round.rem_euclid(module);
        (p.round.div_euclid(module) as i32, within - module / 2.0, module / 2.0 - 2.0, 0)
    } else {
        let within = p.along - (p.long - count * module) / 2.0;
        if within < 0.0 || within >= count * module {
            return None;
        }
        ((within / module) as i32, within % module - module / 2.0, module / 2.0 - 2.0, p.side)
    };
    let window_side = if floor > 0 && p.looks & 2 != 0 {
        p.house.family.light_side(b, window_side)
    } else {
        window_side
    };
    let chance = hash(bay, window_side as i32, b.seed);
    let (half, foot, head, door) = if floor == 0 && p.looks & 2 != 0 && over_ground < storey && storey <= 60 {
        if b.ground_floor == 2 || b.ground_floor == 3 {
            (module / 2.0 - 2.0, 0, if b.ground_floor == 3 { storey - 3 } else { 24 }, 2u8)
        } else if b.ground_floor == 4 {
            (module / 2.0 - 4.0, 0, storey - 4, 3)
        } else if b.ground_floor == 5 {
            (module / 2.0 - 2.0, 0, storey - 3, 4)
        } else if b.ground_floor == 1 || !b.home {
            (module / 2.0 - 3.0, 5, storey - 7, 0) // a shop's window
        } else if facet {
            (bay_half_cap, 9, storey - 6, 0) // ground-level bay facet gets a clean window, not a cut-off garage
        } else if chance % 3 == 0 {
            (module / 2.0 - 4.0, 0, 23, 2) // a garage
        } else if chance % 3 == 1 {
            (5.0, 0, 22, 1) // the way in
        } else {
            (6.0, 10, storey - 6, 0)
        }
    } else if b.home {
        // A home's front is mostly glass: its window spans the bay but for a pier of 0.6 m, in sashes (#450).
        (measured_half(b, 8, storey - 5).unwrap_or((module / 2.0 - 3.0).max(6.0)), 8, storey - 5, 0)
    } else if storey > 60 {
        (4.5, 14, storey - 12, 0) // a church's windows: tall and narrow
    } else {
        (measured_half(b, 8, storey - 6).unwrap_or((module / 2.0 - 5.0).min(8.0)), 8, storey - 6, 0)
    };
    let (mut half, foot, head, door) = if floor > 0 && p.looks & 2 != 0
        && let Some((width, sill, lintel)) = p.house.family.opening(b, bay_half_cap)
    {
        (width, sill, lintel, 0)
    } else { (half, foot, head, door) };
    // Where the grade leaves too little headroom for a generated door,
    // fit a garden-level light above the high end of the same module.
    let (foot, head, door) = if p.house.family != Family::Legacy && b.home
        && b.ground_floor == 0 && door != 0 && p.house.sill > 0
        && head < p.house.sill - 5 + 18
    {
        half = bay_half_cap.min(7.);
        (p.house.sill, storey - 5, 0)
    } else { (foot, head, door) };
    if p.house.family == Family::Legacy && is_style_c() && floor > 0 && b.special == 0 && p.looks & 2 != 0 && b.glass.is_none() && storey <= 60 {
        // One tall sash on a narrow facet, a pair on a wider front. Leave painted
        // piers between openings and preserve measured glass shares.
        half = if facet {
            (bay_half_cap - 0.5).clamp(SLIMMEST_SASH, 6.0)
        } else if b.home && module >= 32.0 && (b.seed + bay as u32) % 3 == 0 {
            10.0
        } else {
            6.0
        };
    }
    if facet {
        half = half.min(bay_half_cap);
    }
    // Clamp the top floor's window head cleanly below the cornice instead of deleting the entire floor of windows
    // whenever a 2-story house sits slightly under `2 * storey` tall (#60: fixed blank 2nd floors across Outer Sunset).
    // On an unsurveyed/dipping roofline (`looks & 128 == 0`), refuse to force-shift the sill down and carve a
    // half-sliced partial window under a dropping parapet (#868).
    let max_fy = top - 4 - floor * storey;
    // Spend part of the header on daylight above a raised shop fascia,
    // leaving at least three cells for the lintel and the floor above.
    // A trial fascia can cross a module boundary. Only the storey whose
    // opening it actually shortens needs extra headroom, across the whole bay.
    let lintel = p.house.lintel.filter(|_| floor > 0).or_else(|| p.shop.map(|shop| shop.belt));
    let raised = if p.house.lintel.is_some() {
        lintel.is_some_and(|belt| belt + 4 > floor * storey + foot)
    } else {
        p.shop.is_some()
    };
    let eff_head = if raised && floor > 0 && head - foot >= 12 && b.glass.is_none() {
        (storey - 3).min(max_fy)
    } else { head.min(max_fy) };
    let eff_foot = if door == 0 && floor > 0 && eff_head < foot + 10 {
        if p.looks & 128 != 0 {
            (eff_head - 14).max(3)
        } else {
            foot
        }
    } else {
        foot
    };
    let eff_foot = lintel.map_or(eff_foot, |belt| eff_foot.max(belt + 4 - floor * storey));
    let eff_foot = if door == 0 && p.house.sill > 0 {
        eff_foot.max(p.house.sill - floor * storey)
    } else { eff_foot };
    if raised && floor > 0 && b.glass.is_none() && eff_head - eff_foot < 15 {
        // A raised display cuts into this storey. Use one upright sash, not a
        // double-length rail squeezed into the gap over a shop sign.
        half = half.min(((eff_head - eff_foot) as f32 * 0.36).max(3.0));
    }
    // A basement cut into a hill is not an entrance if less than 1.8 m
    // of door clears the uphill edge. The house sill is five cells above it.
    if door != 0 && b.ground_floor == 0 && p.house.sill > 0 && eff_head < p.house.sill - 5 + 18 {
        return None;
    }
    let has_opening = eff_head - eff_foot >= if door == 0 {
        if p.looks & 128 == 0 && floor > 0 { 10 } else { 8 }
    } else {
        14
    } && !(door == 0 && floor > 0 && p.looks & 128 == 0 && (eff_head - eff_foot < 12 || (p.looks & 2 == 0 && eff_head < head - 4)));
    Some(WindowBay { floor, fy, bay, mu, half, bay_half_cap, eff_foot, eff_head, door, window_side, has_opening })
}

/// Multi-step roofline cornice and eave trim in `What::By` (#834), preserving all #60 guards against
/// floating mid-wall slabs on pitched gables, stepped garages, unsurveyed eaves, and uneven parapet jogs.
/// Residential corniced fronts use `arch::ornate_cornice` for 10 cm dentil teeth, paired corbel brackets,
/// and contrasting heritage frieze bands across San Francisco.
#[inline]
pub(super) fn cornice_at(b: &Building, p: &Probe, up: i32, top: i32, stepped: bool, size: i32) -> Option<Kind> {
    if stepped || up < top - 4 || up > top + 1 {
        return None;
    }
    let detail = p.looks >> 24;
    let flat_eave = p.looks & 128 != 0;
    let eave_level = flat_eave && ((p.looks >> 8) as i16 as i32 - b.eave_med).abs() <= 2;
    let min_len = if b.has_surveyed_bays && eave_level { 7.0 } else { 18.0 };
    if p.house.family != Family::Legacy {
        if !flat_eave || p.long < min_len || top < 44 { return None; }
        return p.house.family.coping(b, p, top - up);
    }
    if is_style_c() && flat_eave && p.long >= min_len && top >= 50 && b.special == 0
        && (b.home || p.shop.is_some()) && b.storey <= 60
    {
        return frontage::cornice(b, p, top - up);
    }
    if detail & 2 != 0 && flat_eave && p.long >= min_len && top >= 44 {
        if (b.home || p.shop.is_some()) && b.special == 0 {
            let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
            return arch::ornate_cornice(up - top, p.along, p.far, pal, b.seed, size);
        }
        let dy = up - top;
        let reach = match dy {
            1 => 3.6,
            0 => 3.2,
            -1 => 2.2,
            -2 => 1.4,
            _ => 0.0,
        };
        if reach > 0.0 && p.far <= reach {
            return Some(kind(PLASTER, (b.trim >> 8) as u8));
        }
        return None;
    }
    // Slim stepped eave trim on non-corniced flat fronts (never protrude on stepped mid-wall garage/porch eaves).
    let dy = up - top;
    if (-2..=0).contains(&dy) {
        let reach = if dy == 0 {
            if flat_eave && top >= 44 { 2.0 } else { 1.5 }
        } else {
            1.2
        };
        if p.far < reach {
            return Some(b.trim);
        }
    }
    None
}

pub(super) fn projected_module(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32) -> Option<(i32, f32, f32, bool, bool)> {
    let detail = p.looks >> 24;
    let base = p.shop.map_or(b.storey.max(p.house.bay_base), |shop| shop.bay_base);
    // An outline can have bay facets on one side and a long, flat wall on
    // another. Only use that wall if there is room for complete modules.
    if !matches!(p.house.family, Family::Legacy | Family::Victorian)
        || (p.house.family == Family::Victorian && (b.has_surveyed_bays || b.module < 25 || b.glass.is_some()))
    {
        return None;
    }
    let canted = is_style_c() && b.glass.is_none() && b.module >= 25 && b.storey <= 60;
    let long_wall = canted && p.long >= (if b.ground_floor == 0 { 2.0 } else { 3.0 }) * b.module as f32;
    if (b.has_surveyed_bays && !long_wall)
        || b.special != 0
        || !b.home
        || p.looks & 2 == 0
        || up < base
        || ((canted || p.shop.is_some()) && !frontage::fits_sash(b.storey, base, top, canted))
        || up > top - 3
        || street_y < 26
    {
        return None;
    }
    // Avoid colliding with centered exterior fire-escape balconies.
    if !canted && detail & 32 != 0 && (p.along - p.long * 0.5).abs() <= 13.0 {
        return None;
    }
    let module = b.module as f32;
    let wide_front = p.long >= (module * 1.4).max(40.0);
    let eligible = if p.house.family == Family::Victorian {
        p.long >= b.module as f32 && p.long >= 32.0
    } else if detail != 0 {
        detail & 1 != 0 || (!wide_front && p.long >= 26.0 && b.ground_floor != 1)
    } else {
        b.seed % 5 != 0 && p.long >= 26.0
    };
    if !eligible && !(long_wall && detail & 2 != 0) {
        return None;
    }
    let (bay, centre, half) = frontage::bay_module(b, p)?;
    if canted {
        if detail & 32 != 0 && (centre - p.long * 0.5).abs() < 15.0 + half.min(18.0) {
            return None;
        }
    }
    Some((bay, centre, half, canted, wide_front))
}

/// Synthetic 3D Victorian bay-window projection in `What::By` for flat-fronted residential street walls
/// (#834, #1407). Style C uses deep canted bays on long flat walls. The original 36–40 cm bays have a stepped base,
/// projecting sill/header trim, dentil crown cap, framed spandrel aprons, stained transoms, slim sash mullions,
/// and 3D interior curtains/shutters behind glass.
pub(super) fn synthetic_bay_at(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32, size: i32) -> Option<Kind> {
    let (bay, centre, half, canted, wide_front) = projected_module(b, p, up, top, street_y)?;
    let base = p.shop.map_or(b.storey.max(p.house.bay_base), |shop| shop.bay_base);
    let mu = p.along - centre;
    if canted {
        return frontage::bay(b, p, up, top, size, bay, mu, half);
    }
    let bay_half_w = if wide_front { (half - 2.5).clamp(7.5, 11.5) } else { (half - 3.5).clamp(7.0, 11.0) };
    let (proj, front_half) = (4.0f32, (bay_half_w - 3.8).clamp(4.5, 6.5));
    let base_out = (proj - (mu.abs() - front_half).max(0.0)).max(0.0);
    if base_out <= 0.1 {
        return None;
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    let fy = up.rem_euclid(b.storey);
    let floor = up.div_euclid(b.storey);
    // Stepped corbel support at the foot of the lowest bay storey so the bay never floats flat off the wall.
    let corbel_sub = if up == base { 2.0 } else if up == base + 1 { 1.0 } else { 0.0 };
    let eff_foot = 8.max(base + 3 - floor * b.storey);
    let max_fy = top - 5 - floor * b.storey;
    let eff_head = (b.storey - 5).min(max_fy);
    let has_win = eff_head - eff_foot >= 8;
    // Stepped bay crown cap with dentils/frieze at top of bay and projecting window sill/header mouldings.
    let (out, trim_band) = if up >= top - 4 {
        let add = if up == top - 3 { 0.8 } else { 0.3 };
        (base_out + add, true)
    } else if up == base + 2 {
        (base_out + 0.3, true)
    } else if has_win && fy == eff_head {
        (base_out + 0.6, true)
    } else if has_win && fy == eff_foot - 1 {
        (base_out + 0.5, true)
    } else {
        ((base_out - corbel_sub).max(0.0), false)
    };
    if out <= 0.1 || p.far >= out {
        return None;
    }
    if up == top - 4 {
        let dentil = (p.along.floor() as i32).rem_euclid(2) == 0;
        return Some(if dentil && p.far >= base_out - 0.5 { pal.trim } else { pal.accent });
    }
    if trim_band || up < base + 2 {
        return Some(if up == base { b.wall } else if up == base + 1 { pal.accent } else { pal.trim });
    }
    // Framed spandrel apron panel beneath each bay window sill.
    if has_win && fy >= 2 && fy < eff_foot - 1 && p.far >= out - 1.2 {
        if let Some(k) = arch::spandrel_panel(mu, front_half - 0.4, eff_foot - 1 - fy, eff_foot - 3, pal) {
            return Some(k);
        }
    }
    // Window opening with 1-cell recessed glazing, stained transom, slim sash mullions, and 3D interior backing.
    if has_win && fy >= eff_foot && fy < eff_head {
        let on_front_pane = mu.abs() < front_half - 0.8;
        let on_cheek_pane = mu.abs() > front_half + 0.6 && base_out >= 1.6;
        if on_front_pane || on_cheek_pane {
            let recess = if size == 1 { 1.0 } else { 0.0 };
            let glass_depth = if size == 1 { 2.0 } else { 1.9 };
            if recess > 0.0 && p.far >= out - recess {
                return Some(0);
            }
            let win_h = (eff_head - eff_foot).max(1) as f32;
            let v_rel = (fy - eff_foot) as f32 / win_h;
            let u_rel = if on_front_pane {
                (mu / (front_half - 0.8).max(1.0)).clamp(-1.0, 1.0)
            } else {
                0.0
            };
            if p.far >= out - glass_depth {
                let mid_y = (eff_head - eff_foot) / 2;
                let meeting_rail = size == 1 && (fy - eff_foot) == mid_y;
                let center_mullion = size == 1 && on_front_pane && front_half >= 4.8 && mu.abs() < 0.55;
                let transom_bar = size == 1 && b.seed % 3 == 0 && (fy - eff_foot) == ((eff_head - eff_foot) * 4) / 5;
                if meeting_rail || center_mullion || transom_bar {
                    return Some(b.trim);
                }
                if size == 1 && b.seed % 3 == 0 && v_rel > 0.82 {
                    return Some(arch::stained_transom_glass(b.seed, u_rel, v_rel));
                }
                return Some(window_glass(b.seed, p.side, floor, bay, false));
            }
            let style = arch::InteriorStyle::for_window(b.seed, p.side, floor, bay);
            return Some(arch::window_interior(style, b.seed, floor, bay, u_rel, v_rel, None));
        }
    }
    Some(b.wall)
}

/// 3D projecting window hood, sill ledge, corner capitals, and ground-to-upper floor-belt stringcourse
/// in `What::By` for surveyed-bay and non-bay residential street windows (#834).
pub(super) fn window_surround_at(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32, _size: i32) -> Option<Kind> {
    let detail = p.looks >> 24;
    if matches!(p.house.family, Family::Masonry | Family::Modern) {
        if p.looks & 3 != 3 || up < b.storey || up >= top - 4 || street_y < 26
            || p.far >= 2.5 || p.house.lintel.is_some_and(|h| up <= h + 2) { return None; }
        let w = bay_window_layout(b, p, up, top, street_y)?;
        if p.house.family == Family::Modern {
            return (w.fy <= 1 && p.far < 1.6).then_some(kind(CONCRETE, grey(4)));
        }
        if w.mu.abs() >= w.bay_half_cap - 0.5 { return Some(b.wall); }
        return (w.has_opening && (w.fy == w.eff_head || w.fy == w.eff_foot - 1) && p.far < 1.5)
            .then_some(kind(CONCRETE, grey(4)));
    }
    if (!b.home && p.shop.is_none()) || b.special != 0 || p.looks & 2 == 0 || p.long < 8.0 || up >= top - 3 || street_y < 24 || p.far >= 3.0 {
        return None;
    }
    if detail & 16 != 0 && street_y < 36 {
        return None;
    }
    if up < b.storey && detail & 12 != 0 {
        return None;
    }
    if is_style_c() && b.storey <= 60 && up >= b.storey && up < top - 6 && p.shop.is_none_or(|shop| up > shop.belt + 5) {
        // Run the stringcourse even through the margins left at each end of a wall.
        let fy = up.rem_euclid(b.storey);
        if (fy == 0 && p.far <= 2.4) || (fy == 1 && p.far <= 1.4) {
            return Some(b.trim);
        }
    }
    if p.house.garage.is_some_and(|g| up < g + 28) { return None; }
    let wb = bay_window_layout(b, p, up, top, street_y)?;
    if is_style_c() && street_y < b.storey && detail & 8 != 0 {
        if let Some(spec) = stoop_spec(b, p, top - up + street_y) {
            if (p.along - wb.mu - spec.center).abs() < spec.half_w + wb.half + 3.5 {
                return None;
            }
        }
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    // Classic SF water-table / belt stringcourse with heritage frieze band dividing Floor 0 from upper storeys.
    if p.shop.is_none() && wb.fy == 0 && wb.floor == 1 && up < top - 5 && p.far < 1.8 {
        return Some(pal.trim);
    }
    if p.shop.is_none() && wb.floor == 0 && wb.fy == b.storey - 1 && up < top - 6 && p.far < 1.1 {
        return Some(pal.accent);
    }
    if !wb.has_opening || wb.door != 0 || (street_y - (wb.fy - wb.eff_foot) < 3) {
        return None;
    }
    if is_style_c() && wb.floor > 0 && street_y - (wb.fy - wb.eff_foot) >= 24 && p.far < 0.85 && wb.fy >= wb.eff_foot && wb.fy < wb.eff_head
        && (wb.half..wb.half + 1.65).contains(&wb.mu.abs())
    {
        return Some(pal.trim);
    }
    // Projecting window header / cornice hood with corner capital ears.
    if !is_style_c() && wb.fy == wb.eff_head + 1 && b.storey >= 34 && wb.mu.abs() <= wb.half + 1.5 && p.far < 2.8 {
        return Some(pal.trim);
    }
    if wb.fy == wb.eff_head && wb.mu.abs() <= wb.half + 1.3 && p.far < (if is_style_c() { 1.25 } else { 2.4 }) {
        let ear = !is_style_c() && b.seed % 2 == 0 && wb.mu.abs() >= wb.half + 0.3 && p.far >= 1.3;
        return Some(if ear { pal.highlight } else { pal.trim });
    }
    // Projecting window sill ledge casting shadow beneath each bay/window opening.
    if wb.fy == wb.eff_foot - 1 && wb.mu.abs() <= wb.half + 1.1 && p.far < (if is_style_c() { 1.25 } else { 2.0 }) {
        return Some(pal.trim);
    }
    None
}

/// What a front is at one place on it: how its storeys, windows and doors go. `up` is cells above the building's
/// base, `top` where its wall ends, `deep` how many cells in from the outline, `size` the cell's size.
pub(super) fn front(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32, deep: f32, size: i32, pitched: bool) -> Kind {
    let dark = kind(PLASTER, grey(13));
    let storey = b.storey;
    if b.special == 1 {
        // The tower: flutes up its shaft, and under its top an arcade of open arches with the dark behind.
        let round = p.round as i32;
        return if up > top - 62 && up < top - 24 && round % 21 < 11 && (up < top - 30 || (round % 21 - 5).abs() < top - 24 - up) {
            if deep < 3.0 * size as f32 { 0 } else { kind(PLASTER, grey(13)) }
        } else if size == 1 && deep < 1.0 && up < top - 70 && up > 60 && round % 9 < 2 {
            0
        } else {
            b.wall
        };
    }
    if let Some(shop) = p.shop {
        if up <= shop.belt && up < top - 3 {
            return shop.front(b, p, up, over_ground, deep, size);
        }
    }
    let detail = p.looks >> 24;
    if let Some(grade) = p.house.garage {
        let dy = up - grade;
        let dx = (p.along - frontage::garage_center(b, p)).abs();
        if dy <= 24 {
            if dx > 14.0 || dy >= 23 { return b.trim; }
            if dy < 1 { return kind(CONCRETE, grey(6)); }
            if deep < 0.85 && size == 1 { return 0; }
            if (18..21).contains(&dy) && dx % 7.0 > 0.9 && dx % 7.0 < 6.1 {
                return window_glass(b.seed, p.side, 0, -2, false);
            }
            return if dy % 5 == 1 { kind(WOOD, grey(10)) } else { victorian_door_kind(b.seed) };
        }
        if dy < 28 { return b.wall; }
    }
    let over_ground = p.house.threshold.map_or(over_ground, |g| up - g);
    let wall_h_over_ground = top - up + over_ground;
    if let Some(k) = stoop_alcove(b, p, wall_h_over_ground, over_ground, deep, size) {
        return k;
    }
    // Place the entry beside the garage, recessed cleanly inside trim jambs & lintels; never fall through to cut a
    // Floor-0 window straight across the top of a garage door or front entry door (#60).
    if detail != 0 && over_ground < storey {
        let spec = stoop_spec(b, p, wall_h_over_ground);
        let entry = spec.map_or_else(|| frontage::paired_entry(p.long), |s| s.center);
        let entry_half = spec.map_or(5.0, |s| s.half_w);
        let entry_top = spec.map_or(27, |s| s.portal_h);
        if detail & 8 != 0 && (p.along - entry).abs() <= frontage::ENTRY_HALF {
            if (4..=entry_top).contains(&over_ground) && (size > 2 || spec.is_none()) {
                let jamb = (p.along - entry).abs() > entry_half - 0.8;
                if over_ground >= entry_top - 1 || jamb {
                    return b.trim;
                }
                if deep < 1.1 && size == 1 {
                    return 0;
                }
                return if over_ground > entry_top - 6 { window_glass(b.seed, p.side, 0, -1, false) } else { victorian_door_kind(b.seed) };
            }
            return b.wall;
        }
        let (garage, half_g) = frontage::garage_span(p.long);
        if detail & 4 != 0 && (p.along - garage).abs() <= half_g {
            if over_ground <= 23 {
                let jamb = (p.along - garage).abs() > half_g - 1.2;
                if over_ground == 23 || jamb {
                    return b.trim;
                }
                if deep < 1.0 && size == 1 {
                    return 0;
                }
                return if over_ground % 5 == 0 { b.trim } else { kind(WOOD, grey(5)) };
            }
            return b.wall;
        }
        // On a residential garage+entry ground floor, never squeeze a broken narrow window sliver into the small
        // pier between the entry door and garage door (or beside them when < 1.2 m of wall remains) (#60).
        if detail & 12 == 12 {
            let lo = (entry - 6.8).min(garage - half_g) - 4.0;
            let hi = (entry + 6.8).max(garage + half_g) + 4.0;
            if p.along >= lo && p.along <= hi {
                return b.wall;
            }
        }
    }
    // The cornice: the wall's last cells are trim (slim 1-cell verge on pitched gables so gable slopes stay clean).
    if size <= 2 && up >= top - if pitched { 1 } else { 3 } {
        return b.trim;
    }
    let Some(wb) = bay_window_layout(b, p, up, top, over_ground) else {
        return b.wall;
    };
    let chance = hash(wb.bay, wb.window_side as i32, b.seed);
    let crafted = is_style_c() && b.special == 0 && p.looks & 2 != 0 && p.long >= 8.0 && storey <= 60;
    if crafted && detail & 8 != 0 && over_ground < storey && wb.door == 0 {
        if let Some(spec) = stoop_spec(b, p, wall_h_over_ground) {
            if (p.along - wb.mu - spec.center).abs() < spec.half_w + wb.half + 3.5 {
                return b.wall;
            }
        }
    }
    let pal = if b.home && b.special == 0 {
        Some(arch::VictorianPalette::from_building(b.wall, b.trim, b.seed))
    } else {
        None
    };
    // Floor belt, sill, header lintel, framed spandrel apron, and flush jamb casing on the outer wall skin.
    // Preserved at size <= 2 (20 cm) so residential houses retain crisp architectural trim from 50-100 m away.
    if size <= 2 && deep < size as f32 {
        if wb.fy == 0 && wb.floor > 0 && (crafted || !b.home || (wb.floor == 1 && p.looks & 2 != 0 && p.long >= 8.0))
            && p.shop.is_none_or(|shop| up > shop.belt + 5)
        {
            return b.trim;
        }
        if wb.has_opening && wb.door == 0 && over_ground - (wb.fy - wb.eff_foot) >= 3 {
            if wb.fy == wb.eff_foot - 1 && wb.mu.abs() < wb.half + 1.0 {
                return b.trim;
            }
            if let Some(pal) = pal {
                if !crafted && size == 1 && p.looks & 2 != 0 && p.long >= 8.0 && wb.fy >= 2 && wb.fy < wb.eff_foot - 1 {
                    if let Some(sp) = arch::spandrel_panel(wb.mu, wb.half, wb.eff_foot - 1 - wb.fy, wb.eff_foot - 3, pal) {
                        return sp;
                    }
                }
            }
            if (b.home || crafted) && p.looks & 2 != 0 && p.long >= 8.0 {
                if wb.fy == wb.eff_head && wb.mu.abs() < wb.half + 1.2 {
                    return b.trim;
                }
                if size == 1
                    && wb.fy >= wb.eff_foot
                    && wb.fy < wb.eff_head
                    && wb.mu.abs() >= wb.half
                    && wb.mu.abs() < wb.half + 1.0
                    && wb.half + 1.0 <= wb.bay_half_cap + 1.2
                {
                    return b.trim;
                }
            }
        }
    }
    if !wb.has_opening || wb.mu.abs() >= wb.half || wb.fy < wb.eff_foot || wb.fy >= wb.eff_head || (over_ground - (wb.fy - wb.eff_foot) < 3 && wb.door == 0) {
        return b.wall;
    }
    let storefront = wb.floor == 0 && p.looks & 2 != 0 && over_ground < storey && (b.ground_floor == 1 || b.ground_floor == 4 || !b.home);
    let glass = window_glass(b.seed, wb.window_side, wb.floor, wb.bay, storefront);
    let win_h = (wb.eff_head - wb.eff_foot).max(1) as f32;
    let v_rel = (wb.fy - wb.eff_foot) as f32 / win_h;
    let u_rel = (wb.mu / wb.half.max(1.0)).clamp(-1.0, 1.0);
    let room_backing = if b.home && !storefront {
        let style = arch::InteriorStyle::for_window(b.seed, wb.window_side, wb.floor, wb.bay);
        arch::window_interior(style, b.seed, wb.floor, wb.bay, u_rel, v_rel, None)
    } else {
        dark
    };
    let sash_kind = b.trim;
    match wb.door {
        4 => if deep < 2.0 * size as f32 { 0 } else { dark },
        3 => if deep < 1.0 { 0 } else { glass },
        2 => if deep < 1.0 && size == 1 { 0 } else { kind(WOOD, grey(4 + (chance >> 4) as u8 % 6)) },
        1 => if deep < 1.0 && size == 1 { 0 } else if wb.fy >= wb.eff_head - 4 { glass } else { kind(WOOD, colour((chance >> 6) as u8 % 24, 5 + (chance >> 12) as u8 % 2)) },
        // A window sits a cell back in its wall, with 3D curtains/shutters or dark interior behind it.
        _ if size > 1 => if deep < size as f32 { glass } else { room_backing },
        _ => if deep < 1.0 { 0 } else if deep < 2.0 {
            if wb.floor > 0 && p.looks & 2 != 0
                && let Some(pane) = p.house.family.glazing(&wb, glass, sash_kind) {
                return pane;
            }
            // Sashes of about 0.9 m: a narrow window is two, divided in the middle.
            let sashes = if crafted {
                (2.0 * wb.half / 11.0).round().max(1.0)
            } else {
                (2.0 * wb.half / 9.0).round().max(2.0)
            };
            let across = (wb.mu + wb.half) / (2.0 * wb.half) * sashes;
            let mullion = (across - across.round()).abs() * 2.0 * wb.half / sashes < 0.6 && across.round() > 0.0 && across.round() < sashes;
            let transom_y = ((wb.eff_head - wb.eff_foot) * 4) / 5;
            let has_transom = !crafted && b.home && !storefront && b.seed % 3 == 0 && wb.eff_head - wb.eff_foot >= 16;
            if mullion || (wb.fy - wb.eff_foot) == (wb.eff_head - wb.eff_foot) / 2 || (has_transom && (wb.fy - wb.eff_foot) == transom_y) {
                sash_kind
            } else if has_transom && v_rel > 0.82 {
                arch::stained_transom_glass(b.seed, u_rel, v_rel)
            } else {
                glass
            }
        } else { room_backing },
    }
}

/// An upper window's half width where the photographs measured the building's glass share: the bay's glass over a
/// storey of `foot` to `head` is that share of the bay's wall, with a pier of at least 0.3 m either side.
pub(super) fn measured_half(b: &Building, foot: i32, head: i32) -> Option<f32> {
    let share = b.glass?;
    let module = b.module as f32;
    Some((share * module * b.storey as f32 / (2.0 * (head - foot).max(1) as f32)).clamp(SLIMMEST_SASH, module / 2.0 - 3.0))
}

/// Pure-arithmetic `(cos, sin)` of `turns` (where `1.0` = 2pi), deterministic across wasm32 and native.
#[inline]
pub(super) fn cos_sin_turns(turns: f32) -> (f32, f32) {
    let f = turns.rem_euclid(1.0) * 4.0;
    let q = f.round() as i32;
    let x = (f - q as f32) * std::f32::consts::FRAC_PI_2;
    let x2 = x * x;
    let s = x * (1.0 + x2 * (-1.0 / 6.0 + x2 * (1.0 / 120.0 - x2 / 5040.0)));
    let c = 1.0 + x2 * (-0.5 + x2 * (1.0 / 24.0 - x2 / 720.0));
    match q & 3 {
        0 => (c, s),
        1 => (-s, c),
        2 => (-c, -s),
        _ => (s, -c),
    }
}

/// Horizontal frond reach in 10 cm cells for a palm trunk `[tx, tz, top_y, flags]`.
#[inline]
pub(super) fn palm_reach(trunk: [i32; 4], base_g: i32) -> i32 {
    let tall = (trunk[2] - base_g).max(28) as f32;
    let measured = ((trunk[3] >> 8) & 255) as f32;
    let is_fan = trunk[3] & TRUNK_PALM_FAN != 0;
    let base_r = if is_fan {
        (tall * 0.24).clamp(24.0, 36.0)
    } else {
        (tall * 0.34).clamp(32.0, 48.0)
    };
    let r = if measured > 0.0 {
        let cap = if is_fan { 36.0 } else { 48.0 };
        base_r * 0.68 + measured.clamp(20.0, cap) * 0.32
    } else {
        base_r
    };
    r.round() as i32
}

/// Build the palm trunk, crownshaft, and radiating arched frond spans at `(x, z)` for `size`-cell voxels.
pub(super) fn palm_column(
    trunk: [i32; 4],
    base_g: i32,
    x: i32,
    z: i32,
    g: i32,
    size: i32,
    on_road: bool,
    tint: u8,
) -> Option<PalmColumn> {
    let tall = (trunk[2] - base_g).max(28);
    let is_fan = trunk[3] & TRUNK_PALM_FAN != 0;
    let bud_rise = if is_fan {
        (tall as f32 * 0.11).clamp(9.0, 16.0)
    } else {
        (tall as f32 * 0.14).clamp(11.0, 22.0)
    };
    let head_y = (trunk[2] - bud_rise.round() as i32).max(base_g + 22);
    let reach = palm_reach(trunk, base_g) as f32;
    let h0 = hash(trunk[0], trunk[1], 837);
    let (lx, lz) = cos_sin_turns((h0 & 255) as f32 / 256.0);
    let lean_mag = (1.2 + ((h0 >> 8) & 7) as f32 * 0.35) * (tall as f32 / 120.0).clamp(0.5, 1.35);
    let tx0 = trunk[0] as f32 + 0.5;
    let tz0 = trunk[1] as f32 + 0.5;
    let (cx, cz) = (tx0 + lx * lean_mag, tz0 + lz * lean_mag);

    let fx = x as f32 + if size == 1 { 0.5 } else { 0.0 };
    let fz = z as f32 + if size == 1 { 0.5 } else { 0.0 };
    let min_clear = if on_road { g + 32 } else { g + 18 };

    // 1. Slightly curved, tapered trunk + crownshaft collar near the bud.
    let mut trunk_lo = i32::MAX;
    let mut trunk_hi = i32::MIN;
    let half_cell = size as f32 * 0.49;
    let trunk_pad = if size == 1 { 0.0 } else { size as f32 * 0.5 };
    let max_lean_dist = lean_mag + 3.0 + trunk_pad + 0.5;
    if (fx - tx0).abs() <= max_lean_dist && (fz - tz0).abs() <= max_lean_dist {
        let r_base = if is_fan { 1.45 } else { 1.70 };
        let r_top = if is_fan { 1.10 } else { 1.25 };
        let y_start = base_g;
        let y_end = head_y;
        let span = (y_end - y_start).max(1) as f32;
        let step = if size >= 4 { 4 } else { 2 };
        let mut y = y_start;
        while y <= y_end {
            let u = ((y - y_start) as f32 / span).clamp(0.0, 1.0);
            let px = tx0 + lx * lean_mag * u * u;
            let pz = tz0 + lz * lean_mag * u * u;
            let mut rad = r_base + (r_top - r_base) * u;
            if y >= head_y - 6 {
                let su = ((y - (head_y - 6)) as f32 / 7.0).clamp(0.0, 1.0);
                rad += 0.50 * 4.0 * su * (1.0 - su);
            }
            // Box-circle overlap ensures coarse columns (`size >= 2`) never miss a leaning trunk between cell centers.
            let dx = ((fx - px).abs() - trunk_pad).max(0.0);
            let dz = ((fz - pz).abs() - trunk_pad).max(0.0);
            if dx * dx + dz * dz <= rad * rad {
                trunk_lo = trunk_lo.min(y);
                trunk_hi = trunk_hi.max((y + step - 1).min(y_end));
            }
            if y == y_end {
                break;
            }
            y = (y + step).min(y_end);
        }
        if trunk_lo <= base_g + 2 && !on_road {
            trunk_lo = trunk_lo.min(g);
        }
    }
    let shaft_lo = (head_y - 6).max(trunk_lo);

    // 2. Radiating arching frond arcs (upper upright whorl + main sweeping whorl).
    let mut fronds = [PalmFrondHit { lo: 0, hi: -1, colour: 0 }; 3];
    let mut frond_n = 0u8;
    let mut top = if trunk_hi >= trunk_lo { trunk_hi } else { i32::MIN };

    let mut push_frond = |lo: i32, hi: i32, col: u8| {
        if lo > hi {
            return;
        }
        top = top.max(hi);
        let hit = PalmFrondHit {
            lo: lo.clamp(-32767, 32767) as i16,
            hi: hi.clamp(-32767, 32767) as i16,
            colour: col,
        };
        if (frond_n as usize) < fronds.len() {
            fronds[frond_n as usize] = hit;
            frond_n += 1;
        } else {
            let mut min_idx = 0usize;
            for idx in 1..fronds.len() {
                if fronds[idx].hi < fronds[min_idx].hi {
                    min_idx = idx;
                }
            }
            if hit.hi > fronds[min_idx].hi {
                fronds[min_idx] = hit;
            }
        }
    };

    let (dcx, dcz) = (fx - cx, fz - cz);
    let r2 = dcx * dcx + dcz * dcz;
    let r_lim = reach * 1.16 + 2.0 + half_cell;
    if r2 <= r_lim * r_lim {
        if size >= 8 {
            // Coarse LOD (>=0.8 m): widened palm crown (~0.92 * reach) with a stepped arch profile matching L2's canopy.
            let r_coarse = reach * 0.92 + half_cell;
            if r2 <= r_coarse * r_coarse {
                let u = (r2.sqrt() / r_coarse.max(1.0)).clamp(0.0, 1.0);
                let lo = (head_y - 2 - (bud_rise * 0.25 * u).round() as i32).max(min_clear);
                let hi = (head_y + (bud_rise * (0.98 - 0.48 * u * u)).round() as i32).max(lo + size / 2);
                let col = if measured_foliage(tint) { foliage_tint(tint, u >= 0.5) } else if u < 0.5 { colour(6, 5) } else { colour(6, 6) };
                push_frond(lo, hi, col);
            }
        } else {
            let base_turn = ((h0 >> 12) & 255) as f32 / 256.0;
            let main_count = if is_fan { 9usize } else { 11usize };
            let drop_main = if is_fan { bud_rise * 0.92 } else { bud_rise * 1.13 };
            // Upright spears, arching live leaves, then shorter old fronds hanging
            // below the bud. Stagger them so daylight separates the three tiers.
            let whorls = [
                (0usize, 6usize, 0.60f32, bud_rise * 1.25, bud_rise * 0.32, 0.0f32),
                (1usize, main_count, 1.06f32, bud_rise * 0.82, drop_main, 0.5 / main_count as f32),
                (2usize, 7usize, 0.67f32, bud_rise * 0.24, bud_rise * 1.02, 0.073),
            ];
            let droop = if is_fan { 0.18 } else { 0.28 };
            // Spine half-width >= 0.85 (> 1/sqrt(2)) and overlapping spans keep arching fronds 6-connected at L0+.
            let min_half_w = if size == 1 { 1.02 } else { size as f32 * 0.74 };
            let spine_thick = 1.05 + 0.55 * (size as f32 - 1.0).max(0.0);

            for &(whorl, count, r_mul, lift, drop, phase) in &whorls {
                for k in 0..count {
                    let hk = hash(trunk[0] ^ (k as i32 * 37), trunk[1] ^ (whorl as i32 * 91), 837);
                    let jitter = (((hk & 15) as f32 / 15.0) - 0.5) * (0.20 / count as f32);
                    let ang = base_turn + phase + k as f32 / count as f32 + jitter;
                    let (ux, uz) = cos_sin_turns(ang);
                    let along = dcx * ux + dcz * uz;
                    let len_mul = 0.90 + ((hk >> 4) & 7) as f32 * 0.026;
                    let frond_len = reach * r_mul * len_mul;
                    if along < -0.5 || along > frond_len {
                        continue;
                    }
                    let across = (dcx * (-uz) + dcz * ux).abs();
                    let t = (along.max(0.0) / frond_len).clamp(0.0, 1.0);
                    let on_spine = across <= min_half_w;
                    let midrib = head_y as f32 + lift * (2.0 * t - t * t) - drop * t * t * (0.35 + 0.65 * t);

                    let (lo, hi, col) = if on_spine {
                        let y_center = midrib - droop * across;
                        let lo = ((y_center - spine_thick).floor() as i32).max(min_clear);
                        let hi = (y_center + spine_thick).ceil() as i32;
                        let col = if t < 0.22 { colour(7, 5) } else if whorl == 0 || t > 0.52 { colour(6, 5) } else { colour(7, 3) };
                        (lo, hi, col)
                    } else if !is_fan && size <= 2 {
                        // Anchor each comb leaflet cleanly onto a discrete spine node L_m with full face contact.
                        let pitch = 3.2f32;
                        let l_m = (along / pitch).round() * pitch;
                        let tm = (l_m / frond_len).clamp(0.0, 1.0);
                        if !(0.22..=0.90).contains(&tm) || (along - l_m).abs() > 1.25 {
                            continue;
                        }
                        let leaf_w = (min_half_w + 1.65 * (4.0 * tm * (1.0 - tm))).max(min_half_w);
                        if across > leaf_w {
                            continue;
                        }
                        let hang = 1.45 * (across / leaf_w);
                        let mid_m = head_y as f32 + lift * (2.0 * tm - tm * tm) - drop * tm * tm * (0.35 + 0.65 * tm);
                        let y_center = mid_m - droop * across;
                        let spine_edge = midrib - droop * across;
                        let lo = ((y_center - spine_thick - hang).min(spine_edge - spine_thick).floor() as i32).max(min_clear);
                        let hi = (y_center + spine_thick).max(spine_edge + spine_thick).ceil() as i32;
                        let col = if whorl == 0 || tm > 0.52 { colour(6, 5) } else { colour(6, 3) };
                        (lo, hi, col)
                    } else {
                        if t < 0.36 || t > 0.90 {
                            continue;
                        }
                        let leaf_w = if is_fan {
                            let ft = (t - 0.36) / 0.54;
                            min_half_w + 4.2 * ft * (1.15 - 0.35 * ft)
                        } else {
                            min_half_w + 1.50 * (4.0 * t * (1.0 - t))
                        };
                        if across > leaf_w {
                            continue;
                        }
                        let y_center = midrib - droop * across;
                        let lo = ((y_center - spine_thick).floor() as i32).max(min_clear);
                        let hi = (y_center + spine_thick).ceil() as i32;
                        let col = if whorl == 0 || t > 0.52 { colour(6, 5) } else { colour(7, 3) };
                        (lo, hi, col)
                    };
                    let shade = if whorl == 2 { colour(6, 5) }
                        else if whorl == 1 && hk & 1 == 0 { colour(7, 5) }
                        else { col };
                    push_frond(lo, hi, shade);
                }
            }
        }
    }

    if trunk_hi < trunk_lo && frond_n == 0 {
        return None;
    }
    Some(PalmColumn {
        top,
        base_g,
        trunk_lo: if trunk_hi >= trunk_lo { trunk_lo.clamp(-32767, 32767) as i16 } else { 1 },
        trunk_hi: if trunk_hi >= trunk_lo { trunk_hi.clamp(-32767, 32767) as i16 } else { 0 },
        shaft_lo: shaft_lo.clamp(-32767, 32767) as i16,
        fronds,
        frond_n,
        is_fan,
    })
}

/// Open loggias have depth. Keep glass and doors on their inner plane. The
/// Pyramid's perimeter truss sits between its second and fifth floors (USGS).
pub(super) fn tower_base(b: &Building, p: &Probe, rise: i32, size: i32) -> Option<Kind> {
    if size > 8 || !(2..=3).contains(&b.special) { return None; }
    let pyramid = b.special == 2;
    let (height, recess, spacing) = if pyramid { (163, 42.0, 109.0) } else { (55, 22.0, 56.0) };
    if rise < 0 || rise > height || p.far >= recess + 6.0 || (!pyramid && p.looks & 2 == 0) {
        return None;
    }
    let along = p.round.rem_euclid(spacing);
    let edge = along.min(spacing - along);
    let stone = if pyramid { kind(CONCRETE, grey(2)) } else { b.trim };
    if p.far < 8.0 {
        let diagonal = ((rise - 32) as f32 / 125.0 * spacing * 0.5).clamp(0.0, spacing*0.5);
        if rise > height-5 || (pyramid && ((rise - 36).abs() < 4 || (edge-diagonal).abs() < 4.0))
            || (!pyramid && edge < 2.8) {
            return Some(stone);
        }
    }
    if p.far < recess { return Some(0); }
    let jamb = along.rem_euclid(18.0);
    Some(if jamb < 1.6 || (rise-24).abs() < 2 { kind(STEEL, grey(10)) }
        else { kind(GLASS, colour(13,9)) })
}

/// Full 583.8 m twin-bore Robert C. Levy Broadway Tunnel beneath Russian Hill (#352).
/// Connects the East Portal under 1490 Mason St (Chinatown Public Health Center, 0/207_266) to the
/// West Portal under 1200 Broadway (0/205_266) with a C1 piecewise Hermite roadbed keeping positive
/// cover under Mason St and Russian Hill, glazed ceramic tile dado, structural concrete arch ribs,
/// raised pedestrian service walkways with galvanized handrails, overhead linear luminaires,
/// emergency cross-passage doors, and 1952 architectural concrete portals.
pub(super) const BW_PX_I: i32 = 518_304;
pub(super) const BW_PZ_I: i32 = 665_182;
pub(super) const BW_PX_F: f32 = 0.0;
pub(super) const BW_PZ_F: f32 = 0.6;
pub(super) const BW_UX: f32 = -0.985_988_7; // East -> West unit axis
pub(super) const BW_UZ: f32 = 0.166_812_2;
pub(super) const BW_VX: f32 = 0.166_812_2;  // North (-w) -> South (+w) unit lateral
pub(super) const BW_VZ: f32 = 0.985_988_7;
pub(super) const BW_LEN: f32 = 5_838.302;
pub(super) const BW_CROWN: i32 = 48;  // 4.8 m clear arch/ceiling height above floor_g
pub(super) const BW_EAST_H: i32 = 69; // 395 + 69 = 464 (1490 Mason St 2nd-floor cornice beltline)
pub(super) const BW_WEST_H: i32 = 87; // 545 + 87 = 632 (1200 Broadway 2nd-floor cornice beltline)
// World-space bounding box of the full corridor + East/West approach plazas for O(1) rejection across SF.
pub(super) const BW_X0: i32 = 512_180;
pub(super) const BW_X1: i32 = 518_600;
pub(super) const BW_Z0: i32 = 664_935;
pub(super) const BW_Z1: i32 = 666_435;

#[inline]
pub(super) fn broadway_local_f(xf: f32, zf: f32) -> (f32, f32) {
    let dx = xf - BW_PX_F;
    let dz = zf - BW_PZ_F;
    (dx * BW_UX + dz * BW_UZ, dx * BW_VX + dz * BW_VZ)
}

#[inline]
pub(super) fn broadway_local(x: i32, z: i32) -> (f32, f32) {
    broadway_local_f((x - BW_PX_I) as f32 + 0.5, (z - BW_PZ_I) as f32 + 0.5)
}

#[inline]
pub(super) fn hermite(t: f32, y0: f32, y1: f32, m0: f32, m1: f32, span: f32) -> f32 {
    let t2 = t * t;
    let t3 = t2 * t;
    (2.0 * t3 - 3.0 * t2 + 1.0) * y0
        + (t3 - 2.0 * t2 + t) * (m0 * span)
        + (-2.0 * t3 + 3.0 * t2) * y1
        + (t3 - t2) * (m1 * span)
}

/// Continuous roadbed height in 10 cm cells along the Broadway Tunnel axis `d` (0 = East Portal, `BW_LEN` = West Portal).
/// C1 smooth with <= 3.17% grade, flush with East (395) and West (545) Broadway approaches, and keeping
/// >= 0.68 m solid deck cover beneath Mason St (d = 45..65 m, elevation 45.2 m) and up to 39 m under Russian Hill.
#[inline]
pub(super) fn broadway_floor_y(d: f32) -> f32 {
    if d <= 0.0 {
        395.0
    } else if d < 550.0 {
        hermite(d / 550.0, 395.0, 393.0, 0.0, 0.0, 550.0)
    } else if d < 1100.0 {
        hermite((d - 550.0) / 550.0, 393.0, 405.0, 0.0, 0.0315, 550.0)
    } else if d < 5250.0 {
        405.0 + (d - 1100.0) * 0.0315
    } else if d < BW_LEN {
        let span = BW_LEN - 5250.0;
        hermite((d - 5250.0) / span, 535.725, 545.0, 0.0315, 0.0, span)
    } else {
        545.0
    }
}

#[inline]
pub(super) fn broadway_bore_dims(d: f32) -> (f32, f32) {
    let t = (d / BW_LEN).clamp(0.0, 1.0);
    // Real SF Broadway Tunnel scale: 8.0 m East / 7.8 m West wall-to-wall bores over a 1.6 m central pier,
    // yielding 7.0 m / 6.8 m curb-to-curb roadways (~3.4-3.5 m / 11+ ft per lane) cleanly inside both portal buildings.
    (48.0 - 1.0 * t, 40.0 - 1.0 * t)
}

#[inline]
pub(super) fn near_broadway_tunnel(x: i32, z: i32) -> bool {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return false;
    }
    let (d, w) = broadway_local(x, z);
    (-210.0..=BW_LEN + 260.0).contains(&d) && (-122.0..=138.0).contains(&w)
}

#[inline]
pub(super) fn sector_near_broadway_tunnel(x_min: i32, z_min: i32, x_max: i32, z_max: i32) -> bool {
    if x_max < BW_X0 || x_min > BW_X1 || z_max < BW_Z0 || z_min > BW_Z1 {
        return false;
    }
    let (mut d_lo, mut d_hi) = (f32::INFINITY, f32::NEG_INFINITY);
    let (mut w_lo, mut w_hi) = (f32::INFINITY, f32::NEG_INFINITY);
    for (cx, cz) in [(x_min, z_min), (x_max, z_min), (x_min, z_max), (x_max, z_max)] {
        let (d, w) = broadway_local(cx, cz);
        d_lo = d_lo.min(d);
        d_hi = d_hi.max(d);
        w_lo = w_lo.min(w);
        w_hi = w_hi.max(w);
    }
    d_hi >= -210.0 && d_lo <= BW_LEN + 260.0 && w_hi >= -122.0 && w_lo <= 138.0
}

/// Half-width of the raised concrete central median island extending 13.5 m outside each Broadway portal.
#[inline]
pub(super) fn broadway_median_half(dist_out: f32, base_half: f32) -> f32 {
    if dist_out < 0.0 || dist_out > 135.0 {
        return -1.0;
    }
    if dist_out <= 110.0 {
        base_half
    } else {
        base_half * ((135.0 - dist_out) / 25.0).sqrt()
    }
}

#[inline]
pub(super) fn broadway_tunnel_surface_y(x: i32, z: i32) -> i32 {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return i32::MIN;
    }
    let (d, w) = broadway_local(x, z);
    if !(-2.0..=BW_LEN + 2.0).contains(&d) {
        return i32::MIN;
    }
    let (bore_off, bore_half) = broadway_bore_dims(d);
    let lw = (w.abs() - bore_off).abs();
    if lw >= bore_half {
        return i32::MIN;
    }
    (broadway_floor_y(d) + 0.5).floor() as i32 + 1
}

/// Bare dark concrete roadbed inside the Broadway Tunnel (immune to 2D surface `marks.ts` bleed; crisp
/// anti-aliased lane markings, yellow/white edge stripes, and tire tracks are shaded analytically in `march-shade.ts`).
#[inline]
pub(super) fn broadway_road_kind(d: f32, u_bore: f32, bore_half: f32, size: i32) -> Kind {
    if size == 1 && (4.0..=BW_LEN - 4.0).contains(&d)
        && u_bore >= bore_half - 8.0 && u_bore < bore_half - 6.8
        && (d as i32).rem_euclid(120) < 6
    {
        return kind(STEEL, grey(11));
    }
    kind(CONCRETE, grey(10))
}

/// Smooth blended roadway elevation across the Broadway Tunnel and both approach plazas:
/// flush at 395 / 545 near the portals and C1-blended into the continuous bilinear street height `ground_f`
/// at the outer East (-200..-30) and West (+170..+245, road only) edges so there is never a cliff step.
#[inline]
pub(super) fn broadway_approach_y(d: f32, w: f32, ground_f: Option<f32>) -> f32 {
    if d < 0.0 {
        if let Some(g) = ground_f {
            let t = ((-d - 30.0) / 170.0).clamp(0.0, 1.0);
            let s = t * t * (3.0 - 2.0 * t);
            return 395.0 * (1.0 - s) + g * s;
        }
        return 395.0;
    }
    if d > BW_LEN {
        if w.abs() < 79.0 {
            if let Some(g) = ground_f {
                let t = (((d - BW_LEN) - 170.0) / 75.0).clamp(0.0, 1.0);
                let s = t * t * (3.0 - 2.0 * t);
                return 545.0 * (1.0 - s) + g * s;
            }
        }
        return 545.0;
    }
    broadway_floor_y(d)
}

/// Quarter-cell (2.5 cm) smooth roadbed & curb grading + razor-straight diagonal curbs, walls, cornice haunches,
/// transverse ceiling beams, overhead luminaires, portal arches, approach medians, wing-walls, and retaining walls (#352).
pub(super) fn tunnel_fine_rows(x: i32, z: i32, low_y: i32, ground_f: f32, rows: &mut Vec<Run>) {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return;
    }
    let (d, w) = broadway_local(x, z);
    if !(-205.0..=BW_LEN + 250.0).contains(&d) || !(-116.0..=132.0).contains(&w) {
        return;
    }
    let y_hi = low_y + SIDE as i32;
    let fy = broadway_approach_y(d, w, Some(ground_f));
    let floor_g = (fy + 0.5).floor() as i32;
    if floor_g - 2 >= y_hi || floor_g + 112 < low_y {
        return;
    }
    let (bore_off, bore_half) = broadway_bore_dims(d);
    let u_bore = w.abs() - bore_off;
    let lw = u_bore.abs();
    let bx = (x - BW_PX_I) as f32;
    let bz = (z - BW_PZ_I) as f32;

    // Helper: emit a quarter-cell (2.5 cm) vertical ramp cell so sloped roadbeds, curbs, and walkways climb smoothly without 10 cm jumps.
    let emit_ramp = |rows: &mut Vec<Run>, top_f: f32, coarse_top: i32, surf_kind: Kind| {
        let top4 = ((top_f + 1.0) * 4.0).round() as i32;
        let y = top4.div_euclid(4);
        let fill = top4.rem_euclid(4);
        if fill != 0 && y >= low_y && y < y_hi {
            let (lo, hi, k) = if y <= coarse_top { (fill, 4, 0) } else { (0, fill, surf_kind) };
            for sy in lo..hi {
                for sz in 0..4 {
                    rows.push(Run { x0: x * 4, x1: x * 4 + 4, y: y * 4 + sy, z: z * 4 + sz, kind: k });
                }
            }
        }
    };

    // 1. Quarter-cell vertical roadbed & curb/walkway ramps (2.5 cm continuous grade inside bores & on blended approaches).
    let in_bore_road = (0.0..=BW_LEN).contains(&d) && u_bore > -bore_half + 3.0 && u_bore < bore_half - 7.0;
    let in_east_road = (-205.0..-3.0).contains(&d) && w.abs() < 88.0 && w.abs() > broadway_median_half(-d, 8.0) + 0.5;
    let in_west_road = (BW_LEN + 3.0..=BW_LEN + 250.0).contains(&d) && w.abs() < 79.0 && w.abs() > broadway_median_half(d - BW_LEN, 8.0) + 0.5;
    if in_bore_road {
        emit_ramp(rows, fy, floor_g, broadway_road_kind(d, u_bore, bore_half, 1));
    } else if in_east_road || in_west_road {
        emit_ramp(rows, fy, floor_g, kind(ASPHALT, OWN));
    } else if (14.5..=BW_LEN - 14.5).contains(&d) {
        if u_bore > -bore_half + 0.8 && u_bore <= -bore_half + 2.2 {
            let k = if u_bore >= -bore_half + 1.8 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(4)) };
            emit_ramp(rows, fy + 3.0, floor_g + 3, k);
        } else if u_bore >= bore_half - 6.2 && u_bore < bore_half - 0.8 {
            let k = if u_bore <= bore_half - 5.6 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(3)) };
            emit_ramp(rows, fy + 5.0, floor_g + 5, k);
        }
    }

    // Helper: emit 4x4 XZ sub-cell column runs over y_a..=y_b where mask bit selects kind_in vs kind_out.
    let emit_xz_mask = |rows: &mut Vec<Run>, mask: [u8; 4], y_a: i32, y_b: i32, kind_at_y: &dyn Fn(i32) -> (Kind, Kind, Kind)| {
        let ya = y_a.max(low_y);
        let yb = y_b.min(y_hi - 1);
        if ya > yb {
            return;
        }
        let all0 = mask.iter().all(|&m| m == 0);
        let all1 = mask.iter().all(|&m| m == 0x0f);
        if all0 || all1 {
            return;
        }
        for y in ya..=yb {
            let (k_in, k_out, coarse) = kind_at_y(y);
            if k_in == k_out {
                continue;
            }
            for sz in 0..4usize {
                let bits = mask[sz];
                let mut sx = 0usize;
                while sx < 4 {
                    let inside = (bits >> sx) & 1 != 0;
                    let want = if inside { k_in } else { k_out };
                    let start = sx;
                    sx += 1;
                    while sx < 4 && (((bits >> sx) & 1 != 0) == inside) {
                        sx += 1;
                    }
                    if want == coarse {
                        continue;
                    }
                    for sy in 0..4 {
                        rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: want });
                    }
                }
            }
        }
    };

    // 2. Interior diagonal boundaries at 2.5 cm precision (inner curb, outer walkway, walls, cornice haunch, beams, luminaires).
    if (14.5..=BW_LEN - 14.5).contains(&d) {
        let on_inner_curb = (u_bore - (-bore_half + 3.0)).abs() < 0.78;
        let on_outer_walk = (u_bore - (bore_half - 7.0)).abs() < 0.78;
        let on_wall = (lw - bore_half).abs() < 0.78;
        let on_cornice = (lw - (bore_half - 4.0)).abs() < 0.78;
        let dm60 = d.rem_euclid(60.0);
        let on_beam = (24.0..=BW_LEN - 24.0).contains(&d) && lw < bore_half - 4.5 && (dm60 < 1.2 || (dm60 - 4.0).abs() < 1.0 || dm60 > 59.0);
        let threshold = d <= 360.0 || d >= BW_LEN - 360.0;
        let (l_per, l_a, l_b) = if threshold { (36.0f32, 0.0f32, 24.0f32) } else { (60.0f32, 18.0f32, 42.0f32) };
        let ldm = d.rem_euclid(l_per);
        let on_lamp_d = (ldm >= l_a - 0.9 && ldm <= l_b + 0.9) || (l_a == 0.0 && ldm >= l_per - 0.9);
        let on_lamp = on_lamp_d && lw <= 4.3 && ((lw - 2.2).abs() < 0.78 || (lw - 3.4).abs() < 0.78 || (ldm - l_a).abs() < 0.9 || (ldm - l_b).abs() < 0.9 || (l_a == 0.0 && ldm >= l_per - 0.9));

        if on_inner_curb || on_outer_walk || on_wall || on_cornice {
            let mut m_ic = [0u8; 4];
            let mut m_ow = [0u8; 4];
            let mut m_wl = [0u8; 4];
            let mut m_cn = [0u8; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, ws) = broadway_local_f(xf, zf);
                    let (bo, bh) = broadway_bore_dims(ds);
                    let ub = ws.abs() - bo;
                    if ub <= -bh + 3.0 { m_ic[sz] |= 1 << sx; }
                    if ub >= bh - 7.0 { m_ow[sz] |= 1 << sx; }
                    if ub.abs() >= bh { m_wl[sz] |= 1 << sx; }
                    if ub.abs() >= bh - 4.0 { m_cn[sz] |= 1 << sx; }
                }
            }
            if on_inner_curb {
                // Continuous 2.5 cm vertical curb top + crisp 2.5 cm diagonal curb face.
                let top4 = ((fy + 4.0) * 4.0).round() as i32;
                let y_top = (top4 - 1).div_euclid(4);
                let ya = (floor_g + 1).max(low_y);
                let yb = y_top.max(floor_g + 3).min(y_hi - 1);
                for y in ya..=yb {
                    let coarse = broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                    let top_sub = (top4 - y * 4).clamp(0, 4);
                    for sy in 0..4i32 {
                        let k_in = if sy >= top_sub {
                            0
                        } else if y * 4 + sy >= top4 - 4 {
                            kind(CONCRETE, colour(4, 3))
                        } else {
                            kind(CONCRETE, grey(6))
                        };
                        for sz in 0..4usize {
                            let bits = m_ic[sz];
                            let mut sx = 0usize;
                            while sx < 4 {
                                let inside = (bits >> sx) & 1 != 0;
                                let want = if inside { k_in } else { 0 };
                                let start = sx;
                                sx += 1;
                                while sx < 4 && (((bits >> sx) & 1 != 0) == inside) { sx += 1; }
                                if want == coarse { continue; }
                                rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: want });
                            }
                        }
                    }
                }
            }
            if on_outer_walk {
                let top4 = ((fy + 6.0) * 4.0).round() as i32;
                let y_top = (top4 - 1).div_euclid(4);
                let ya = (floor_g + 1).max(low_y);
                let yb = y_top.max(floor_g + 5).min(y_hi - 1);
                for y in ya..=yb {
                    let coarse = broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
                    let top_sub = (top4 - y * 4).clamp(0, 4);
                    for sy in 0..4i32 {
                        let k_in = if sy >= top_sub {
                            0
                        } else if y * 4 + sy >= top4 - 4 {
                            kind(CONCRETE, colour(4, 3))
                        } else {
                            kind(CONCRETE, grey(6))
                        };
                        for sz in 0..4usize {
                            let bits = m_ow[sz];
                            let mut sx = 0usize;
                            while sx < 4 {
                                let inside = (bits >> sx) & 1 != 0;
                                let want = if inside { k_in } else { 0 };
                                let start = sx;
                                sx += 1;
                                while sx < 4 && (((bits >> sx) & 1 != 0) == inside) { sx += 1; }
                                if want == coarse { continue; }
                                rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: want });
                            }
                        }
                    }
                }
            }
            if on_wall {
                let cd = ((d + 450.0) / 900.0).floor() * 900.0;
                let near_door = (600.0..=BW_LEN - 600.0).contains(&d) && u_bore < 0.0 && (d - cd).abs() <= 13.5;
                if !near_door {
                    let seam = (d as i32).rem_euclid(60) == 0;
                    let dy_lo = if u_bore > 0.0 { 5 } else { 3 };
                    emit_xz_mask(rows, m_wl, floor_g + dy_lo, floor_g + 43, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy <= 36 {
                            if seam && dy >= 5 { kind(CONCRETE, grey(6)) }
                            else if dy == 35 || dy == 36 { kind(CONCRETE, grey(7)) }
                            else if (u_bore > 0.0 && dy <= 6) || (u_bore <= 0.0 && dy <= 4) { kind(CONCRETE, grey(9)) }
                            else { kind(PLASTER, colour(3, 0)) }
                        } else {
                            kind(CONCRETE, grey(3))
                        };
                        (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
            }
            if on_cornice {
                let beam = (24.0..=BW_LEN - 24.0).contains(&d) && (d as i32).rem_euclid(60) < 4;
                let dy_top = if beam { 45 } else { 47 };
                emit_xz_mask(rows, m_cn, floor_g + 44, floor_g + dy_top, &|y| {
                    (kind(CONCRETE, grey(5)), 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                });
            }
        }

        // Crisp 2.5 cm straight transverse 6 m concrete ceiling beams perpendicular to the tunnel axis.
        if on_beam {
            let mut m_bm = [0u8; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, _) = broadway_local_f(xf, zf);
                    if ds.rem_euclid(60.0) < 4.0 { m_bm[sz] |= 1 << sx; }
                }
            }
            emit_xz_mask(rows, m_bm, floor_g + BW_CROWN - 2, floor_g + BW_CROWN - 1, &|y| {
                (kind(CONCRETE, grey(5)), 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
            });
        }

        // Laser-straight 2.5 cm overhead linear luminaire tubes & anodized bezels (both lateral edges & start/end caps).
        let y_lamp = floor_g + BW_CROWN - 1;
        if on_lamp && y_lamp >= low_y && y_lamp < y_hi {
            let coarse = broadway_tunnel_at(x, y_lamp, z, 1, Some(ground_f)).unwrap_or(0);
            let mut any_diff = false;
            let mut grid = [[0u16; 4]; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, ws) = broadway_local_f(xf, zf);
                    let (bo, _) = broadway_bore_dims(ds);
                    let lws = (ws.abs() - bo).abs();
                    let dms = ds.rem_euclid(l_per);
                    let in_f = dms >= l_a && dms < l_b;
                    let k = if in_f && lws <= 2.2 {
                        kind(LAMP, 46)
                    } else if in_f && lws <= 3.4 {
                        kind(STEEL, grey(11))
                    } else {
                        0
                    };
                    grid[sz][sx] = k;
                    if k != coarse { any_diff = true; }
                }
            }
            if any_diff {
                for sz in 0..4usize {
                    let mut sx = 0usize;
                    while sx < 4 {
                        let k = grid[sz][sx];
                        let start = sx;
                        sx += 1;
                        while sx < 4 && grid[sz][sx] == k { sx += 1; }
                        if k == coarse { continue; }
                        for sy in 0..4 {
                            rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y_lamp * 4 + sy, z: z * 4 + sz as i32, kind: k });
                        }
                    }
                }
            }
        }
    }

    // 3. Smooth 2.5 cm curved portal arch rings on East & West portal openings (d_face in -2.2..14).
    let in_east_arch = (-2.4..=14.0).contains(&d);
    let in_west_arch = (BW_LEN - 14.0..=BW_LEN + 2.4).contains(&d);
    if in_east_arch || in_west_arch {
        for y in (floor_g + 26).max(low_y)..=(floor_g + 54).min(y_hi - 1) {
            let dy = y - floor_g;
            let rx = lw / bore_half;
            let ry = ((dy - 28).max(0)) as f32 / 20.0;
            let r2 = rx * rx + ry * ry;
            if !(0.76..=1.36).contains(&r2) {
                continue;
            }
            let coarse = broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0);
            for sy in 0..4i32 {
                let dyf = (dy as f32) + (sy as f32 + 0.5) * 0.25 - 0.5;
                let rys = (dyf - 28.0).max(0.0) / 20.0;
                let rys2 = rys * rys;
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    let mut row_k = [0u16; 4];
                    let mut diff = false;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = broadway_local_f(xf, zf);
                        let df_s = if in_east_arch { ds } else { BW_LEN - ds };
                        let (bo, bh) = broadway_bore_dims(ds);
                        let rxs = ((ws.abs() - bo).abs()) / bh;
                        let r2s = rxs * rxs + rys2;
                        let k = if r2s < 1.0 {
                            0
                        } else if r2s <= 1.24 && dyf < 54.0 && df_s >= -2.0 {
                            if df_s <= 4.0 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) }
                        } else if df_s >= -1.2 {
                            kind(CONCRETE, grey(4))
                        } else {
                            0
                        };
                        row_k[sx] = k;
                        if k != coarse { diff = true; }
                    }
                    if !diff { continue; }
                    let mut sx = 0usize;
                    while sx < 4 {
                        let k = row_k[sx];
                        let start = sx;
                        sx += 1;
                        while sx < 4 && row_k[sx] == k { sx += 1; }
                        if k == coarse { continue; }
                        rows.push(Run { x0: x * 4 + start as i32, x1: x * 4 + sx as i32, y: y * 4 + sy, z: z * 4 + sz as i32, kind: k });
                    }
                }
            }
        }
    }

    // 4. Smooth 2.5 cm exterior median island edges, East Portal stepped wing-walls, & West Portal concrete retaining walls.
    if d < 0.0 || d > BW_LEN {
        let dist_out = if d < 0.0 { -d } else { d - BW_LEN };
        let med_base = 8.0;
        let med_h = broadway_median_half(dist_out, med_base);
        if med_h > 0.0 && (w.abs() - med_h).abs() < 0.9 {
            let mut m = [0u8; 4];
            for sz in 0..4usize {
                let zf = bz + (sz as f32 + 0.5) * 0.25;
                for sx in 0..4usize {
                    let xf = bx + (sx as f32 + 0.5) * 0.25;
                    let (ds, ws) = broadway_local_f(xf, zf);
                    let do_s = if ds < 0.0 { -ds } else { ds - BW_LEN };
                    let mh = broadway_median_half(do_s, med_base);
                    if mh > 0.0 && ws.abs() <= mh { m[sz] |= 1 << sx; }
                }
            }
            emit_xz_mask(rows, m, floor_g + 1, floor_g + 3, &|y| {
                let dy = y - floor_g;
                let k_in = if dy == 3 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(6)) };
                (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
            });
        }
        // Smooth 2.5 cm East Portal concrete wing-walls & outer sidewalk curbs.
        if d < -3.0 && dist_out <= 116.0 && (87.0..=107.0).contains(&w.abs()) {
            let wall_h_f = 5.0 + (1.0 - dist_out / 115.0).clamp(0.0, 1.0) * 13.0;
            let on_curb_edge = (w.abs() - 88.0).abs() < 0.8;
            let on_wall_in = (w.abs() - 96.0).abs() < 0.8;
            let on_wall_out = (w.abs() - 106.0).abs() < 0.8;
            if on_curb_edge || on_wall_in || on_wall_out {
                let mut m_c = [0u8; 4];
                let mut m_w = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (ds, ws) = broadway_local_f(xf, zf);
                        if -ds <= 115.0 {
                            if ws.abs() >= 88.0 && ws.abs() < 96.0 { m_c[sz] |= 1 << sx; }
                            if ws.abs() >= 96.0 && ws.abs() <= 106.0 { m_w[sz] |= 1 << sx; }
                        }
                    }
                }
                if on_curb_edge {
                    emit_xz_mask(rows, m_c, floor_g + 1, floor_g + 5, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy == 5 { kind(CONCRETE, colour(4, 3)) } else { kind(CONCRETE, grey(6)) };
                        (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
                if on_wall_in || on_wall_out {
                    let wh = wall_h_f.floor() as i32;
                    emit_xz_mask(rows, m_w, floor_g + 6, floor_g + wh, &|y| {
                        let dy = y - floor_g;
                        let k_in = if dy >= wh - 1 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) };
                        (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                    });
                }
            }
            // Smooth 2.5 cm sloped coping top along the wing-wall balustrade.
            if (96.0..=106.0).contains(&w.abs()) && dist_out <= 115.0 {
                let wh = wall_h_f.floor() as i32;
                emit_ramp(rows, fy + wall_h_f, floor_g + wh, kind(CONCRETE, grey(2)));
            }
        }
        // Smooth 2.5 cm West Portal concrete retaining walls (skip pilasters so fine runs never carve behind pilasters).
        if d > BW_LEN + 3.0 && d <= BW_LEN + 245.0 && (w.abs() - 86.0).abs() < 0.8 {
            let dw = d - BW_LEN;
            let pilaster = dw <= 210.0 && (dw as i32).rem_euclid(60) < 5;
            if !pilaster {
                let wall_top = if dw <= 190.0 { 108 } else { 108 - (((dw - 190.0) / 55.0) * 60.0) as i32 };
                let mut m = [0u8; 4];
                for sz in 0..4usize {
                    let zf = bz + (sz as f32 + 0.5) * 0.25;
                    for sx in 0..4usize {
                        let xf = bx + (sx as f32 + 0.5) * 0.25;
                        let (_, ws) = broadway_local_f(xf, zf);
                        if ws.abs() >= 86.0 { m[sz] |= 1 << sx; }
                    }
                }
                emit_xz_mask(rows, m, floor_g + 6, floor_g + wall_top, &|y| {
                    let dy = y - floor_g;
                    let k_in = if dy >= wall_top - 4 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) };
                    (k_in, 0, broadway_tunnel_at(x, y, z, 1, Some(ground_f)).unwrap_or(0))
                });
            }
        }
    }
}

/// 1.25 cm (8x8x8, shift 3) continuous sloped 5 cm galvanized tubular steel pedestrian handrails along both tunnel walkways (#352).
pub(super) fn tunnel_rail_rows(x: i32, z: i32, low_y: i32, rows: &mut Vec<Run>) {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return;
    }
    let (d, w) = broadway_local(x, z);
    if !(6.0..=BW_LEN - 6.0).contains(&d) {
        return;
    }
    let (bore_off, bore_half) = broadway_bore_dims(d);
    let u_bore = w.abs() - bore_off;
    let target = bore_half - 6.45;
    if (u_bore - target).abs() > 0.85 {
        return;
    }
    let fy = broadway_floor_y(d);
    let fy8 = ((fy + 1.0) * 8.0).round() as i32;
    let y8_lo = low_y * 8;
    let y8_hi = (low_y + SIDE as i32) * 8;
    let post_lo = (fy8 + 40).max(y8_lo);
    let top_hi = (fy8 + 112).min(y8_hi);
    if post_lo >= top_hi {
        return;
    }
    let bx = (x - BW_PX_I) as f32;
    let bz = (z - BW_PZ_I) as f32;
    let rail_k = kind(STEEL, grey(3));
    let mut rail_mask = [0u8; 8];
    let mut post_mask = [0u8; 8];
    let mut any_rail = false;
    let mut any_post = false;
    for sz in 0..8usize {
        let zf = bz + (sz as f32 + 0.5) * 0.125;
        for sx in 0..8usize {
            let xf = bx + (sx as f32 + 0.5) * 0.125;
            let (ds, ws) = broadway_local_f(xf, zf);
            let (bo, bh) = broadway_bore_dims(ds);
            let ub = ws.abs() - bo;
            if (ub - (bh - 6.45)).abs() <= 0.26 {
                rail_mask[sz] |= 1 << sx;
                any_rail = true;
                if ds.rem_euclid(24.0) <= 0.65 {
                    post_mask[sz] |= 1 << sx;
                    any_post = true;
                }
            }
        }
    }
    if !any_rail && !any_post {
        return;
    }
    let emit_span = |rows: &mut Vec<Run>, mask: [u8; 8], a8: i32, b8: i32| {
        let lo = a8.max(y8_lo);
        let hi = b8.min(y8_hi);
        if lo >= hi { return; }
        for sz in 0..8usize {
            let bits = mask[sz];
            if bits == 0 { continue; }
            let mut sx = 0usize;
            while sx < 8 {
                if (bits >> sx) & 1 == 0 { sx += 1; continue; }
                let start = sx;
                sx += 1;
                while sx < 8 && (bits >> sx) & 1 != 0 { sx += 1; }
                for y8 in lo..hi {
                    rows.push(Run { x0: x * 8 + start as i32, x1: x * 8 + sx as i32, y: y8, z: z * 8 + sz as i32, kind: rail_k });
                }
            }
        }
    };
    if any_rail {
        // Continuous 5 cm top rail & mid rail smoothly following the 3.15% tunnel slope at 1.25 cm vertical resolution.
        emit_span(rows, rail_mask, fy8 + 107, fy8 + 111);
        emit_span(rows, rail_mask, fy8 + 75, fy8 + 79);
    }
    if any_post {
        emit_span(rows, post_mask, fy8 + 40, fy8 + 111);
    }
}

pub(super) fn broadway_tunnel_at(x: i32, mid: i32, z: i32, size: i32, ground_f: Option<f32>) -> Option<Kind> {
    if x < BW_X0 || x > BW_X1 || z < BW_Z0 || z > BW_Z1 {
        return None;
    }
    let (d, w) = broadway_local(x, z);
    if !(-205.0..=BW_LEN + 250.0).contains(&d) {
        return None;
    }
    if !(-116.0..=132.0).contains(&w) {
        return None;
    }

    let fy = broadway_approach_y(d, w, ground_f);
    let floor_g = (fy + 0.5).floor() as i32;
    let dy = mid - floor_g;

    // Exterior East Portal approach plaza (d in -205..-3): C1-blended elevation into real Broadway/Stockton,
    // raised central median island leading into the dividing pier, architectural concrete wing-walls, and clean asphalt.
    if d < -3.0 {
        let dist_out = -d;
        if dy < -3 || dy > 22 {
            return None;
        }
        let med_h = broadway_median_half(dist_out, 8.0);
        if med_h > 0.0 && w.abs() <= med_h {
            if dy <= 0 {
                return Some(kind(CONCRETE, grey(8)));
            }
            if dy <= 3 {
                if dy == 3 && w.abs() >= med_h - 1.3 {
                    return Some(kind(CONCRETE, colour(4, 3)));
                }
                return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
            }
            if dist_out >= 122.0 && dist_out <= 134.0 && w.abs() <= (med_h - 1.0).max(1.2) && dy <= 8 {
                return Some(if dy == 6 { kind(STEEL, grey(12)) } else { kind(CONCRETE, colour(4, 4)) });
            }
            if dist_out >= 117.0 && dist_out <= 121.0 && w.abs() <= 1.2 && dy <= 14 {
                return Some(if dy >= 11 { kind(CONCRETE, colour(4, 4)) } else { kind(STEEL, grey(3)) });
            }
            return None;
        }
        // Architectural stepped concrete portal wing-walls & outer sidewalks framing the widened tunnel approach.
        if dist_out <= 115.0 && (88.0..=106.0).contains(&w.abs()) {
            let wall_h = 5 + ((1.0 - dist_out / 115.0).clamp(0.0, 1.0) * 13.0) as i32;
            if w.abs() < 96.0 {
                if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                if dy <= 5 {
                    if dy == 5 && w.abs() <= 89.4 { return Some(kind(CONCRETE, colour(4, 3))); }
                    return Some(if dy == 5 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                }
                return Some(0);
            }
            if dy <= 0 { return Some(kind(CONCRETE, grey(6))); }
            if dy <= wall_h {
                return Some(if dy >= wall_h - 1 { kind(CONCRETE, grey(2)) } else { kind(CONCRETE, grey(4)) });
            }
            return None;
        }
        // Clean gently-blended asphalt approach plaza across both lanes (2-cell asphalt depth so ramp steps never expose dark sub-slab).
        if w.abs() < 88.0 {
            if (-1..=0).contains(&dy) { return Some(kind(ASPHALT, OWN)); }
            if (-3..-1).contains(&dy) { return Some(kind(CONCRETE, grey(8))); }
            if (1..=4).contains(&dy) { return Some(0); }
        }
        return None;
    }

    // Exterior West Portal open cut (d in BW_LEN+3..BW_LEN+250): C1-blended elevation, raised central median island,
    // clean full-width asphalt roadway, and 1952 poured-concrete cut retaining walls.
    if d > BW_LEN + 3.0 {
        let dw = d - BW_LEN;
        if dy < -3 || dy > 112 {
            return None;
        }
        let med_h = broadway_median_half(dw, 8.0);
        if med_h > 0.0 && w.abs() <= med_h {
            if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
            if dy <= 3 {
                if dy == 3 && w.abs() >= med_h - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
                return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
            }
            if dw >= 122.0 && dw <= 134.0 && w.abs() <= (med_h - 1.0).max(1.2) && dy <= 8 {
                return Some(if dy == 6 { kind(STEEL, grey(12)) } else { kind(CONCRETE, colour(4, 4)) });
            }
            if dw >= 117.0 && dw <= 121.0 && w.abs() <= 1.2 && dy <= 14 {
                return Some(if dy >= 11 { kind(CONCRETE, colour(4, 4)) } else { kind(STEEL, grey(3)) });
            }
            return None;
        }
        if w.abs() < 79.0 {
            if (-1..=0).contains(&dy) { return Some(kind(ASPHALT, OWN)); }
            if (-3..-1).contains(&dy) { return Some(kind(CONCRETE, grey(8))); }
            if (1..=14).contains(&dy) { return Some(0); }
            return None;
        }
        if (79.0..=108.0).contains(&w.abs()) {
            let wall_top = if dw <= 190.0 { 108 } else { 108 - (((dw - 190.0) / 55.0) * 60.0) as i32 };
            let pilaster = dw <= 210.0 && (dw as i32).rem_euclid(60) < 5;
            let wall_inner = if pilaster { 83.5 } else { 86.0 };
            if w.abs() < wall_inner {
                if dy <= 0 { return Some(kind(CONCRETE, grey(8))); }
                if dy <= 5 {
                    if dy == 5 && w.abs() <= 80.4 { return Some(kind(CONCRETE, colour(4, 3))); }
                    return Some(if dy == 5 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
                }
                if dy <= wall_top { return Some(0); }
                return None;
            }
            if dy <= 0 { return Some(kind(CONCRETE, grey(6))); }
            if dy <= wall_top {
                if dy >= wall_top - 4 { return Some(kind(CONCRETE, grey(2))); }
                if pilaster { return Some(kind(CONCRETE, grey(3))); }
                return Some(kind(CONCRETE, grey(4)));
            }
        }
        return None;
    }

    let in_east_portal = d <= 14.0;
    let in_west_portal = d >= BW_LEN - 14.0;
    let in_portal = in_east_portal || in_west_portal;
    if in_west_portal && !(-108.0..=108.0).contains(&w) {
        return None;
    }

    let (bore_off, bore_half) = broadway_bore_dims(d);
    let outer_limit = bore_off + bore_half + 10.0;
    if !in_portal && w.abs() > outer_limit {
        return None;
    }

    let p_h = if in_east_portal { BW_EAST_H } else { BW_WEST_H };
    let max_dy = if in_portal { p_h } else { BW_CROWN + 3 };
    if dy < -4 || dy > max_dy {
        return None;
    }

    let u_bore = w.abs() - bore_off;
    let lw = u_bore.abs();
    let d_face = if in_east_portal { d } else { BW_LEN - d };

    // Portal arches (d_face <= 14) use classic semi-elliptical 1952 concrete arches;
    // the 584 m interior uses the real Broadway Tunnel flat suspended ventilation ceiling + crisp 40 cm cornice haunch.
    let arch_r2 = if dy <= 28 {
        let rx = lw / bore_half;
        rx * rx
    } else {
        let rx = lw / bore_half;
        let ry = (dy - 28) as f32 / 20.0;
        rx * rx + ry * ry
    };
    let in_bore = if d_face <= 14.0 {
        dy >= 1 && dy <= BW_CROWN && arch_r2 < 1.0
    } else {
        let clear_half = if dy <= 43 { bore_half } else { bore_half - 4.0 };
        dy >= 1 && dy < BW_CROWN && lw < clear_half
    };

    // Proud architectural portal relief just outside the East (d in -3..0) or West (d in BW_LEN..BW_LEN+3) face.
    if in_portal && d_face < 0.0 {
        if dy <= 0 {
            if u_bore > -bore_half + 3.0 && u_bore < bore_half - 7.0 && dy == 0 {
                return Some(kind(ASPHALT, OWN));
            }
            if (-3..0).contains(&dy) && w.abs() <= outer_limit {
                return Some(kind(CONCRETE, grey(8)));
            }
            return None;
        }
        // Central median curb runs right up to the central dividing pier face.
        let med_base = 8.0;
        if w.abs() <= med_base && dy <= 3 && d_face < -1.2 {
            if dy == 3 && w.abs() >= med_base - 1.3 { return Some(kind(CONCRETE, colour(4, 3))); }
            return Some(if dy == 3 { kind(CONCRETE, grey(3)) } else { kind(CONCRETE, grey(6)) });
        }
        // Explicitly clear any protruding facade bay/wall (`What::By`) across the arched portal mouths.
        if in_bore {
            return Some(0);
        }
        if dy >= p_h - 6 && d_face >= -2.5 {
            return Some(kind(CONCRETE, grey(2)));
        }
        if dy < 54 && arch_r2 >= 1.0 && arch_r2 <= 1.24 && d_face >= -2.0 {
            return Some(kind(CONCRETE, grey(2)));
        }
        // Centered highway green portal sign over the twin bores (crisp `BROADWAY TUNNEL` lettering shaded in march-shade.ts).
        if w.abs() <= 26.0 && (53..=60).contains(&dy) && d_face >= -1.8 {
            return Some(kind(STEEL, colour(9, 5)));
        }
        // East Portal patinated-bronze frieze band flanking the sign (smooth sculptural relief shaded in march-shade.ts).
        if in_east_portal && (31.0..=90.0).contains(&w.abs()) && (55..=60).contains(&dy) && d_face >= -1.6 {
            return Some(kind(CONCRETE, colour(3, 6)));
        }
        // West Portal proud concrete louver fins on the 1952 ventilation headhouse.
        if in_west_portal && w.abs() <= 86.0 && (64..=77).contains(&dy) && d_face >= -1.4
            && !(26.0..=30.0).contains(&w.abs())
        {
            return Some(if dy % 3 == 0 { kind(STEEL, grey(12)) } else { kind(CONCRETE, grey(3)) });
        }
        // Solid concrete portal skin to -1.2 so slightly skewed straddling building faces never poke through.
        if d_face >= -1.2 {
            if size == 1 && dy % 8 == 0 {
                return Some(kind(CONCRETE, grey(6)));
            }
            return Some(kind(CONCRETE, grey(4)));
        }
        // Clear any protruding building bay windows or facade skins directly in front of the portal sign, frieze, and arch face.
        if w.abs() <= 88.0 && dy > 3 && dy < p_h - 6 {
            return Some(0);
        }
        return None;
    }

    // Watertight concrete roadbed and sub-slab across both bores and tunnel walls.
    if dy <= 0 {
        if lw < bore_half {
            return Some(if dy == 0 {
                broadway_road_kind(d, u_bore, bore_half, size)
            } else {
                kind(CONCRETE, grey(8))
            });
        }
        if w.abs() <= outer_limit || in_portal {
            return Some(kind(CONCRETE, grey(6)));
        }
        return None;
    }

    // Open tunnel bores with pedestrian walkways, transverse ceiling beams, and overhead luminaires.
    // (Galvanized steel tubular handrails are carved at 1.25 cm via `tunnel_rail_rows` at L0 so they stay sleek and straight.)
    if in_bore {
        // Raised outer pedestrian service walkway (70 cm wide, 50 cm high) with yellow safety curb lip.
        if u_bore >= bore_half - 7.0 && dy <= 5 {
            if dy == 5 {
                return Some(if u_bore <= bore_half - 5.6 {
                    kind(CONCRETE, colour(4, 3))
                } else {
                    kind(CONCRETE, grey(3))
                });
            }
            return Some(kind(CONCRETE, grey(6)));
        }
        // Raised inner safety curb along the central dividing pier (30 cm wide, 30 cm high).
        if u_bore <= -bore_half + 3.0 && dy <= 3 {
            if dy == 3 {
                return Some(if u_bore >= -bore_half + 1.8 {
                    kind(CONCRETE, colour(4, 3))
                } else {
                    kind(CONCRETE, grey(4))
                });
            }
            return Some(kind(CONCRETE, grey(6)));
        }
        // Overhead linear luminaires mounted along the flat ceiling center (denser threshold zone inside first/last 36 m).
        if (10.0..=BW_LEN - 10.0).contains(&d) && lw <= 3.6 && dy >= BW_CROWN - 2 {
            let di = d as i32;
            let threshold = d <= 360.0 || d >= BW_LEN - 360.0;
            let in_fixture = if threshold {
                di.rem_euclid(36) < 24
            } else {
                let dm = di.rem_euclid(60);
                (18..42).contains(&dm)
            };
            if in_fixture {
                if lw <= 2.2 && dy == BW_CROWN - 1 {
                    return Some(kind(LAMP, 46));
                }
                if dy == BW_CROWN - 1 {
                    return Some(kind(STEEL, grey(11)));
                }
            }
        }
        // Crisp transverse concrete ceiling beams every 6.0 m across the flat ceiling for clean depth & speed rhythm.
        if (24.0..=BW_LEN - 24.0).contains(&d) && dy >= BW_CROWN - 2 && (d as i32).rem_euclid(60) < 4 {
            return Some(kind(CONCRETE, grey(6)));
        }
        return Some(0);
    }

    // 1952 architectural concrete portal facades beneath 1490 Mason St and 1200 Broadway.
    if in_portal && d_face <= 8.0 {
        if dy >= p_h - 6 {
            return Some(kind(CONCRETE, grey(2)));
        }
        if dy < 54 && arch_r2 >= 1.0 && arch_r2 <= 1.24 && d_face <= 4.0 {
            return Some(kind(CONCRETE, grey(2)));
        }
        if in_west_portal && d_face <= 3.0 && w.abs() <= 78.0 && (64..=77).contains(&dy)
            && !(26.0..=30.0).contains(&w.abs())
        {
            return Some(if dy % 3 == 0 { kind(STEEL, grey(12)) } else { kind(CONCRETE, grey(3)) });
        }
        if size == 1 && d_face < 1.2 && dy % 8 == 0 {
            return Some(kind(CONCRETE, grey(6)));
        }
        return Some(kind(CONCRETE, grey(4)));
    }

    // Tunnel lining: classic warm cream ceramic tile lower walls, coved concrete haunches, flat ventilation ceiling.
    let in_central_pier = w.abs() <= bore_off - bore_half + 1.0;
    let in_vault_shell = in_central_pier
        || (d_face <= 14.0 && arch_r2 <= 1.35)
        || (d_face > 14.0 && dy <= BW_CROWN + 3 && w.abs() <= outer_limit);
    if !in_vault_shell {
        return None;
    }

    // Emergency cross-passage steel doors, illuminated green EXIT signs, and single red fire cabinet every 90 m.
    if (600.0..=BW_LEN - 600.0).contains(&d) && in_central_pier && u_bore >= -bore_half - 3.0 {
        let cd = ((d + 450.0) / 900.0).floor() * 900.0;
        let ds = d - cd;
        let dd = ds.abs();
        if dd <= 13.0 {
            if dd <= 5.2 && (4..=24).contains(&dy) {
                if u_bore >= -bore_half - 1.2 {
                    return Some(0);
                }
                if dy == 13 && dd <= 4.2 {
                    return Some(kind(STEEL, colour(4, 3)));
                }
                return Some(kind(STEEL, colour(10, 8)));
            }
            if ((dd > 5.2 && dd <= 6.8 && (4..=25).contains(&dy)) || (dd <= 6.8 && dy == 25))
                && u_bore >= -bore_half - 1.5
            {
                return Some(kind(STEEL, grey(11)));
            }
            if dd <= 3.2 && (dy == 26 || dy == 27) && u_bore >= -bore_half - 1.2 {
                return Some(kind(LAMP, colour(8, 3)));
            }
            if (8.0..=12.2).contains(&ds) && (8..=18).contains(&dy) && u_bore >= -bore_half - 1.2 {
                return Some(kind(STEEL, colour(0, 4)));
            }
        }
    }

    // Classic warm cream ceramic tile dado (dy = 4..36) on exposed bore walls (matte satin, no mirror sky-bleed).
    let near_wall_face = lw <= bore_half + 3.0 || (in_central_pier && u_bore >= -bore_half - 2.5);
    if dy <= 36 && near_wall_face {
        if size == 1 && (d as i32).rem_euclid(60) == 0 && dy >= 5 {
            return Some(kind(CONCRETE, grey(6)));
        }
        if dy == 35 || dy == 36 {
            return Some(kind(CONCRETE, grey(7)));
        }
        if (u_bore > 0.0 && dy == 6) || (u_bore <= 0.0 && dy == 4) {
            return Some(kind(CONCRETE, grey(9)));
        }
        if dy >= 4 {
            return Some(kind(PLASTER, colour(3, 0)));
        }
        return Some(kind(CONCRETE, grey(5)));
    }

    // Smooth flat suspended concrete ventilation ceiling (dy >= 48), concrete upper frieze (dy = 37..43), and cornice haunch (dy = 44..47).
    if dy >= BW_CROWN {
        if lw <= 2.2 && (10.0..=BW_LEN - 10.0).contains(&d) {
            let di = d as i32;
            let threshold = d <= 360.0 || d >= BW_LEN - 360.0;
            let in_fixture = if threshold { di.rem_euclid(36) < 24 } else { (18..42).contains(&di.rem_euclid(60)) };
            if in_fixture && dy == BW_CROWN {
                return Some(kind(STEEL, grey(11)));
            }
        }
        if lw < 12.0 && dy == BW_CROWN {
            return Some(kind(CONCRETE, grey(5)));
        }
        return Some(kind(CONCRETE, grey(4)));
    }
    if dy >= 44 {
        return Some(kind(CONCRETE, grey(5)));
    }
    Some(kind(CONCRETE, grey(3)))
}
