//! Place-agnostic procedural facade/bay/stoop/cornice detailing, palm trees, and tower bases (#1499, #1505).
//! Hardcoded place tunnels have been extracted to streamed TUN1 packs (crate::tunnels).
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

/// Per-window night lighting state encoded in `GLASS` colour indices `242..=255` (#352, #1562).
/// Daytime `paint()` and `glassTint()` treat `ci >= 242` on `GLASS` identically to `OWN`, while
/// nighttime shading (`windowGlow()` in `march-shade.ts` and `gi-world.ts`) lights or darkens
/// every cell of the same `(building, side, floor, bay)` coherently instead of slicing windows
/// across an arbitrary world grid.
///
/// Strict `#1443` eligibility split (`#1562`):
/// - `242..=247`: sealed upper-story tower/building windows (`floor >= 1`, strictly above street
///   grade and any shopfront belt, never a door/walk-in/storefront). Eligible for the GPU parallax
///   ray-box shader and lazy deterministic voxel-room materialization on impact/breach.
/// - `248..=253`: ground-floor / non-eligible windows (and surviving panes of breached/materialized
///   upper-story bays). NEVER enter the parallax shader.
/// - `254..=255`: lit street-level storefront windows (`#1443`). NEVER enter the parallax shader.
pub(super) const WINDOW_UPPER_UNLIT: u8 = 242;
pub(super) const WINDOW_UNLIT: u8 = 248;
/// Minimum elevation in 10 cm cells above sidewalk grade (3.6 m) for upper-story parallax eligibility.
pub(super) const UPPER_WINDOW_MIN_OVER_GROUND: i32 = 36;

/// Hard `#1443` eligibility predicate for sealed upper-story parallax windows (`#1562`).
/// Street-level shopfronts, ground-floor windows, doors, stoops, garages, and landmarks are
/// unconditionally excluded so they remain 100% real breakable voxels at all times.
#[inline]
pub(super) fn is_upper_parallax_eligible(
    b: &Building,
    p: &Probe,
    floor: i32,
    up: i32,
    over_ground: i32,
    door: u8,
    storefront: bool,
) -> bool {
    b.special == 0
        // The glass palette itself selects printed rooms in the shader.
        // Real floors keep the same light style in the clear glass range.
        && !b.has_rooms()
        && !storefront
        && door == 0
        && floor >= 1
        && p.long >= b.module as f32
        && over_ground >= b.storey.max(UPPER_WINDOW_MIN_OVER_GROUND)
        && p.shop.is_none_or(|shop| up > shop.belt + 4)
}

#[inline]
pub(super) fn window_glass_style(seed: u32, side: u32, floor: i32, bay: i32, storefront: bool) -> u8 {
    let h = hash3(bay, floor, side as i32, seed ^ 0x517c_c1b7);
    let pct = h % 100;
    let lit_chance = if storefront { 48 } else { 32 };
    if pct >= lit_chance {
        return 0;
    }
    let style = (h >> 8) % 100;
    if storefront {
        if style < 55 { 6 } else { 7 }
    } else if style < 28 {
        1 // dim warm amber
    } else if style < 62 {
        2 // mid warm tungsten
    } else if style < 82 {
        3 // bright warm gold
    } else if style < 93 {
        4 // soft warm white
    } else {
        5 // cool blue-white (TV / daylight lamp)
    }
}

#[inline]
pub(super) fn window_glass(seed: u32, side: u32, floor: i32, bay: i32, storefront: bool) -> Kind {
    kind(GLASS, WINDOW_UNLIT + window_glass_style(seed, side, floor, bay, storefront))
}

#[inline]
pub(super) fn window_glass_upper(seed: u32, side: u32, floor: i32, bay: i32) -> Kind {
    let style = window_glass_style(seed, side, floor, bay, false).min(5);
    kind(GLASS, WINDOW_UPPER_UNLIT + style)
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

/// Ground-storey plinth/shop base paint override (`base_kind` or `DARK_BASE` when `over_ground < b.storey`).
#[inline]
pub(super) fn wall_at(b: &Building, over_ground: i32) -> Kind {
    if over_ground < b.storey {
        b.traits.effective_base_kind().unwrap_or(b.wall)
    } else {
        b.wall
    }
}

/// Computes the Voronoi-safe recessed entry stoop geometry for a residential `detail & 8` street front,
/// or a centered grand masonry/arched lobby portal when `CENTRAL_PORTAL` / `GroundStyle::LobbyPortal` is set.
/// Keeping `depth < min(left_margin, right_margin) - 0.5` ensures every carved cell inside `What::In`
/// still probes to this street edge rather than clipping an adjacent party wall or garage bay.
#[inline]
pub(super) fn stoop_spec(b: &Building, p: &Probe, wall_h_over_ground: i32) -> Option<StoopSpec> {
    let detail = p.looks >> 24;
    let central_portal = b.traits.has_central_portal();
    let eligible = b.home
        || central_portal
        || matches!(b.traits.ground, GroundStyle::Stoop | GroundStyle::GarageStoop);
    let min_storey = if central_portal { 24 } else { 26 };
    if !eligible
        || b.special != 0
        || p.looks & 2 == 0
        || detail & 8 == 0
        || p.long < 25.0
        || b.storey < min_storey
        || wall_h_over_ground < frontage::STOOP_CLEARANCE
    {
        return None;
    }
    if central_portal {
        let center = p.long * 0.5;
        let half_w = if p.long >= 80.0 {
            9.0f32
        } else if p.long >= 50.0 {
            7.5f32
        } else {
            6.0f32
        };
        let margin = (center - half_w).min(p.long - (center + half_w));
        let safe_depth = (margin - 0.5).clamp(0.0, 5.0);
        let depth = safe_depth.clamp(2.5, 4.0);
        let portal_h = (b.storey - 4).clamp(22, 29);
        return Some(StoopSpec { center, half_w, depth, portal_h, landing_y: 2 });
    }
    let has_garage = detail & 4 != 0;
    let center = if has_garage {
        frontage::paired_entry(p.long)
    } else if p.long < 40.0 {
        p.long * 0.5
    } else {
        (p.long * 0.28).clamp(11.0, 20.0)
    };
    let half_w = if p.long >= 52.0 && !has_garage { 7.5f32 } else if !has_garage && p.long >= 26.0 { 5.5f32 } else { 5.0f32 };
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
    let depth = safe_depth.clamp(2.5, 4.0);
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
    // The lintel only spans the front of the recess. A real room
    // behind the old vestibule needs the rest of its ceiling too.
    if size == 1 && b.has_rooms() && dx <= spec.half_w + 0.8 && deep >= 1.8 && deep < spec.depth + 1.0
        && over_ground == spec.portal_h
    {
        return Some(b.trim);
    }
    if b.traits.has_central_portal() {
        if dx > spec.half_w + 2.4 {
            return None;
        }
        let arch_r = (spec.half_w - 0.9).max(3.5);
        let arch_spring = (spec.portal_h - (arch_r.round() as i32).min(7)).max(spec.landing_y + 12);
        // Outer masonry pilasters & arched entablature surround.
        if deep < 1.8 {
            if over_ground >= spec.portal_h && over_ground <= spec.portal_h + 2 {
                return Some(b.trim);
            }
            if dx >= spec.half_w - 0.6 && dx <= spec.half_w + 2.2 && over_ground >= 0 && over_ground < spec.portal_h {
                return Some(b.trim);
            }
        }
        if dx > spec.half_w + 0.8 || over_ground >= spec.portal_h {
            return None;
        }
        // Semicircular arched masonry spandrel at the crown of the lobby opening.
        if over_ground > arch_spring {
            let dy = (over_ground - arch_spring) as f32;
            if dx * dx + dy * dy >= arch_r * arch_r {
                return Some(b.trim);
            }
        }
        // Stone/masonry vestibule side cheeks.
        if dx >= spec.half_w - 0.8 {
            return (deep < spec.depth + 1.0).then_some(b.trim);
        }
        // Granite/concrete lobby threshold.
        if over_ground <= spec.landing_y {
            return Some(kind(CONCRETE, if deep >= spec.depth - 1.5 { grey(3) } else { grey(4) }));
        }
        // Open-air recessed vestibule chamber.
        if deep < spec.depth - 0.2 {
            return Some(0);
        }
        // Double glazed steel-framed apartment lobby doors & arched fanlight.
        let frame = kind(STEEL, grey(11));
        if dx < 0.65 || over_ground <= spec.landing_y + 3 || over_ground == arch_spring {
            return Some(frame);
        }
        if deep < spec.depth + 1.0 {
            return Some(window_glass(b.seed, b.pane_side(p.side), 0, -1, true));
        }
        return Some(kind(PLASTER, grey(13)));
    }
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
            return Some(if size == 1 && dx < 0.55 { b.trim } else { window_glass(b.seed, b.pane_side(p.side), 0, -1, false) });
        }
        return Some(kind(PLASTER, grey(13)));
    }
    let door_k = kind(WOOD, colour([1, 9, 14, 0][b.seed as usize % 4], 3));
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
    /// Offset within the current storey band (`0..band_storey`), matching `fy` on legacy buildings and
    /// staying aligned to the equal-height upper-storey slab lines on `ARC1` `floors` buildings (#2580).
    pub(super) band_fy: i32,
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

/// Equal-height upper-storey vertical allocation `[y0 .. y0 + count * storey)` relative to `b.base`
/// when `ARC1` specifies `floors >= 2` (#2580).
#[derive(Clone, Copy)]
pub(super) struct UpperBand {
    pub(super) y0: i32,
    pub(super) storey: i32,
    pub(super) count: i32,
}

impl UpperBand {
    /// Resolves `up` inside `[y0, y0 + count * storey)` to `(logical_floor >= 1, band_fy, band_y0)`.
    #[inline]
    pub(super) fn resolve(self, up: i32) -> Option<(i32, i32, i32)> {
        if up < self.y0 || up >= self.y0 + self.count * self.storey {
            return None;
        }
        let k = (up - self.y0) / self.storey;
        let band_y0 = self.y0 + k * self.storey;
        Some((k + 1, up - band_y0, band_y0))
    }
}

/// Computes the equal-height upper-storey band for an `ARC1` multi-storey building (`floors >= 2`)
/// above the ground floor / highest sloped shopfront lintel and cleanly below the cornice/eave cap (#2580).
///
/// Anchors to the edge's constant eave datum (`p.looks` surveyed eave, else `b.eave_med`), never per-column
/// `*roof` (`top`), so a fitted flat-roof parapet lip (`deep < 1.0`) never shifts the outer wall's window
/// openings above the recessed glazing/mullion columns (`deep >= 1.0`).
#[inline]
pub(super) fn upper_storey_band(b: &Building, p: &Probe, top: i32) -> Option<UpperBand> {
    if b.traits.floors < 2 || b.special != 0 || b.storey > 60 {
        return None;
    }
    let want_upper = i32::from(b.traits.floors) - 1;
    let top_margin = match b.traits.roof_edge {
        RoofEdge::Cornice | RoofEdge::Mansard => 2,
        RoofEdge::Inherit | RoofEdge::Flat | RoofEdge::Parapet | RoofEdge::Gable => 0,
    };
    let ref_top = if p.looks & 128 != 0 {
        ((p.looks >> 8) as i16 as i32) - b.base
    } else if b.eave_med > b.base {
        b.eave_med - b.base
    } else {
        top
    };
    let upper_y1 = ref_top - top_margin;
    let mut y0 = if b.traits.upper_base > 0 {
        i32::from(b.traits.upper_base)
    } else {
        b.storey
    };
    if let Some(shop) = p.shop {
        y0 = y0.max(shop.max_belt + 1);
    }
    if let Some(lintel) = p.house.lintel {
        y0 = y0.max(lintel + 1);
    }
    let span = upper_y1 - y0;
    if span < 24 {
        return None;
    }
    let eff_upper = want_upper.min((span / 24).max(1));
    // Prefer `pack.rs`'s precomputed `b.storey` when it fits cleanly so `street_faces.rs` steps in exact lockstep.
    let storey_h = if b.traits.upper_base > 0
        && b.storey >= 24
        && b.storey * eff_upper <= span
        && span - b.storey * eff_upper < eff_upper + 4
    {
        b.storey
    } else {
        (span / eff_upper).clamp(24, 52)
    };
    let aligned_y0 = (upper_y1 - storey_h * eff_upper).max(y0);
    Some(UpperBand { y0: aligned_y0, storey: storey_h, count: eff_upper })
}

/// True for blank/clean flat-roofed non-bayed `ARC1` walls that should never carry Victorian stringcourse belts.
#[inline]
pub(super) fn suppresses_floor_belts(b: &Building) -> bool {
    b.traits.roof_edge == RoofEdge::Flat && b.traits.bay_form == BayForm::None
}

/// Half the width of the slimmest window Style C cuts, on a narrow surveyed facet. The fitted joinery
/// (`street_faces.rs`) covers every window from here up: one it skips shows its stepped voxel trim (#1440).
pub(super) const SLIMMEST_SASH: f32 = 2.0;

impl Building {
    // The street probe uses the tile's vertex table. Only a wall's
    // position within this outline is stable across copies of a plan.
    #[inline]
    pub(super) fn pane_side(&self, side: u32) -> u32 {
        if self.has_rooms() { side.saturating_sub(self.first as u32) } else { side }
    }
}

#[inline]
pub(super) fn bay_window_layout(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32) -> Option<WindowBay> {
    let rooms = b.rooms();
    let mut w = opening_layout(b, p, up, top, over_ground, rooms.is_some())?;
    if let Some(r) = rooms && w.door == 0 && w.has_opening {
        // Keep a whole sash together, including the separate trim pass.
        let bottom = b.base + up - w.fy;
        let [foot, head] = r.plan.window_span(bottom + w.eff_foot, bottom + w.eff_head)?;
        w.eff_foot = foot - bottom;
        w.eff_head = head - bottom;
    }
    Some(w)
}

/// The fitter checks for overlapping windows before the building owns
/// its rooms. Use the same local bay index then and when drawing them.
#[inline]
pub(super) fn opening_layout(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32, planned: bool) -> Option<WindowBay> {
    let (storey, module) = (b.storey, b.module as f32);
    if p.looks & 1 == 0 || (p.long < module && p.looks & 2 == 0) {
        return None;
    }
    let (raw_floor, raw_fy) = (up.div_euclid(storey), up.rem_euclid(storey));
    // Hillside ground-floor fix (#2580): detect street-level ground storey relative to bay-level uphill
    // street grade (`bay_over < storey - 1` so an intact upper bay's sill row at `win_y0 - 1 == bay_g + storey - 1`
    // is never clipped) rather than per-column `over_ground`. Cells above a shopfront lintel are already upper storeys.
    let bay_g = p.house.bay_ground.unwrap_or(up - over_ground);
    let bay_over = up - bay_g;
    let above_shop = p.shop.is_some_and(|shop| up > shop.belt)
        || p.house.lintel.is_some_and(|belt| up > belt);
    let on_ground_storey = !above_shop && p.looks & 2 != 0 && over_ground >= 0 && bay_over < storey - 1 && storey <= 60;
    if on_ground_storey && b.traits.suppresses_ground_sashes() {
        return None;
    }
    let use_grade_ground = on_ground_storey
        && (raw_floor == 0 || b.ground_floor != 0 || b.traits.ground != GroundStyle::Inherit);
    let shifted_ground = use_grade_ground && raw_floor > 0;

    // Equal-height upper-storey vertical allocation when `ARC1` specifies `floors` (#2580).
    // Divides `[upper_y0, upper_y1)` above the ground/shopfront band and below the cornice into
    // `floors - 1` uniform upper stories so sloped facades never stretch floor 2 or squish floor 3.
    let equal_upper = if !use_grade_ground && b.traits.floors > 0 && b.special == 0 && storey <= 60 {
        if b.traits.floors == 1 {
            return None;
        }
        let band = upper_storey_band(b, p, top)?;
        let band_top = band.y0 + band.count * band.storey;
        let (logical_floor, band_fy, band_y0) = band.resolve(up)?;
        Some((logical_floor, band_fy, band_y0, band.storey, band_top))
    } else {
        None
    };

    let (floor, fy, band_fy, eff_storey) = if let Some((lf, bfy, _, b_storey, _)) = equal_upper {
        (lf, raw_fy, bfy, b_storey)
    } else if shifted_ground {
        (0, over_ground, over_ground, storey)
    } else {
        (raw_floor, raw_fy, raw_fy, storey)
    };
    // A surveyed faceted bay edge (0.8 m to 1 module wide on a street front) centers one sash window cleanly on that
    // facet rather than risking falling entirely inside a solid pier between continuous ring bays (#60).
    // Very short returns separate the windows of a surveyed bay. A sash
    // squeezed onto the return is almost entirely casing.
    if p.looks & 2 != 0 && p.long < 10.0 && b.special == 0 && b.storey <= 60 {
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
    let window_side = if planned {
        window_side.saturating_sub(b.first as u32)
    } else if !use_grade_ground && floor > 0 && p.looks & 2 != 0 {
        p.house.family.light_side(b, window_side)
    } else {
        window_side
    };
    let chance = hash(bay, window_side as i32, b.seed);
    let (half, foot, head, door) = if use_grade_ground {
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
        (measured_half(b, 8, eff_storey - 5).unwrap_or((module / 2.0 - 3.0).max(6.0)), 8, eff_storey - 5, 0)
    } else if eff_storey > 60 {
        (4.5, 14, eff_storey - 12, 0) // a church's windows: tall and narrow
    } else {
        (measured_half(b, 8, eff_storey - 6).unwrap_or((module / 2.0 - 5.0).min(8.0)), 8, eff_storey - 6, 0)
    };
    let (mut half, mut foot, mut head, door) = if !use_grade_ground && floor > 0 && p.looks & 2 != 0
        && let Some((width, sill, lintel)) = p.house.family.opening(b, bay_half_cap)
    {
        (width, sill, lintel.min(eff_storey - 3), 0)
    } else { (half, foot, head, door) };
    // Authoritative compositional `WindowStyle` proportions on upper storeys (`ARC1`, #2580).
    let authored_window = !use_grade_ground && floor > 0 && door == 0 && b.traits.window_style != WindowStyle::Inherit;
    if authored_window {
        match b.traits.window_style {
            WindowStyle::Inherit => {}
            WindowStyle::Sash => {
                half = (bay_half_cap * 0.60).clamp(SLIMMEST_SASH, 7.0);
                foot = 8;
                head = eff_storey - 5;
            }
            WindowStyle::Grouped => {
                half = (bay_half_cap - 0.5).clamp(7.0, (module * 0.5 - 2.0).max(7.0));
                foot = 7;
                head = eff_storey - 5;
            }
            WindowStyle::Arched => {
                half = (bay_half_cap * 0.65).clamp(4.5, 8.0);
                foot = 7;
                head = eff_storey - 4;
            }
            WindowStyle::Ribbon => {
                half = if facet { bay_half_cap } else { (module * 0.5).max(bay_half_cap + 2.0) };
                foot = (eff_storey * 3 / 8).max(9);
                head = (eff_storey * 4 / 5).min(eff_storey - 4);
            }
            WindowStyle::FullHeight => {
                half = if facet { bay_half_cap } else { (module * 0.5 - 1.0).max(bay_half_cap) };
                foot = 2;
                head = eff_storey - 2;
            }
        }
    }
    // Where the grade leaves too little headroom for a generated door,
    // fit a garden-level light above the high end of the same module.
    let (foot, head, door) = if p.house.family != Family::Legacy && b.home
        && b.ground_floor == 0 && door != 0 && p.house.sill > 0
        && head < p.house.sill - 5 + 18
    {
        half = bay_half_cap.min(7.);
        (p.house.sill, storey - 5, 0)
    } else { (foot, head, door) };
    if !authored_window && p.house.family == Family::Legacy && !use_grade_ground && floor > 0 && b.special == 0 && p.looks & 2 != 0 && b.glass.is_none() && storey <= 60 {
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
    if let Some((_, _, band_y0, _, band_top)) = equal_upper {
        // Uniform window sill and head heights across all equal-height upper stories (#2580),
        // expressed relative to `grid_bottom = raw_floor * storey` so `front()`, `window_surround_at()`,
        // and `street_faces.rs` (`sill = bottom + wb.eff_foot`) share one exact vertical frame.
        // Clamp `win_y1` against the edge-constant `band_top` (never per-column `top`) so a fitted
        // parapet lip at `deep < 1.0` never shifts outer openings above recessed glass/mullions.
        let grid_bottom = raw_floor * storey;
        let mut win_y0 = band_y0 + foot;
        let top_pad = if b.traits.window_style == WindowStyle::FullHeight { 2 } else { 4 };
        let win_y1 = (band_y0 + head).min(band_top - top_pad);
        if let Some(belt) = p.house.lintel.or_else(|| p.shop.map(|shop| shop.belt)) {
            win_y0 = win_y0.max(belt + 4);
        }
        if door == 0 && p.house.sill > 0 {
            win_y0 = win_y0.max(p.house.sill);
        }
        let eff_foot = win_y0 - grid_bottom;
        let eff_head = win_y1 - grid_bottom;
        let min_sill = if above_shop {
            storey.min(36)
        } else if b.ground_floor != 0
            || b.traits.suppresses_ground_sashes()
            || b.traits.effective_base_kind().is_some()
        {
            storey
        } else {
            3
        };
        let sill_clear = win_y0 - bay_g >= min_sill;
        let has_opening = eff_head - eff_foot >= 8 && sill_clear;
        return Some(WindowBay {
            floor,
            fy,
            band_fy,
            bay,
            mu,
            half,
            bay_half_cap,
            eff_foot,
            eff_head,
            door,
            window_side,
            has_opening,
        });
    }
    // Clamp the top floor's window head cleanly below the cornice instead of deleting the entire floor of windows
    // whenever a 2-story house sits slightly under `2 * storey` tall (#60: fixed blank 2nd floors across Outer Sunset).
    // On an unsurveyed/dipping roofline (`looks & 128 == 0`), refuse to force-shift the sill down and carve a
    // half-sliced partial window under a dropping parapet (#868).
    let max_fy = if shifted_ground {
        (top - up + over_ground) - 4
    } else {
        top - 4 - floor * storey
    };
    // Spend part of the header on daylight above a raised shop fascia,
    // leaving at least three cells for the lintel and the floor above.
    // A trial fascia can cross a module boundary. Only the storey whose
    // opening it actually shortens needs extra headroom, across the whole bay.
    let lintel = if shifted_ground {
        None
    } else {
        p.house.lintel.filter(|_| floor > 0).or_else(|| p.shop.map(|shop| shop.belt))
    };
    let raised = if shifted_ground {
        false
    } else if p.house.lintel.is_some() {
        lintel.is_some_and(|belt| belt + 4 > floor * storey + foot)
    } else {
        p.shop.is_some()
    };
    let eff_head = if raised && floor > 0 && head - foot >= 12 && b.glass.is_none() {
        (storey - 3).min(max_fy)
    } else { head.min(max_fy) };
    let eff_foot = if door == 0 && !use_grade_ground && floor > 0 && eff_head < foot + 10 {
        if p.looks & 128 != 0 {
            (eff_head - 14).max(3)
        } else {
            foot
        }
    } else {
        foot
    };
    let eff_foot = lintel.map_or(eff_foot, |belt| eff_foot.max(belt + 4 - floor * storey));
    let eff_foot = if !shifted_ground && door == 0 && p.house.sill > 0 {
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
    let upper_min_sill = if above_shop {
        storey.min(36)
    } else if b.ground_floor != 0
        || b.traits.suppresses_ground_sashes()
        || b.traits.effective_base_kind().is_some()
    {
        storey
    } else {
        3
    };
    let upper_sill_clear = door != 0 || floor <= 0 || ((floor * storey + eff_foot) - bay_g >= upper_min_sill);
    let has_opening = upper_sill_clear
        && eff_head - eff_foot >= if door == 0 {
            if p.looks & 128 == 0 && floor > 0 { 10 } else { 8 }
        } else {
            14
        }
        && !(door == 0 && floor > 0 && p.looks & 128 == 0 && (eff_head - eff_foot < 12 || (p.looks & 2 == 0 && eff_head < head - 4)));
    Some(WindowBay { floor, fy, band_fy, bay, mu, half, bay_half_cap, eff_foot, eff_head, door, window_side, has_opening })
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
    match b.traits.roof_edge {
        RoofEdge::Flat | RoofEdge::Gable => return None,
        RoofEdge::Parapet => {
            if !flat_eave || p.long < min_len || top < 44 {
                return None;
            }
            let dy = up - top;
            return ((-1..=0).contains(&dy) && p.far < 1.5).then_some(b.trim);
        }
        RoofEdge::Mansard => {
            if !flat_eave || p.long < min_len || top < 44 {
                return None;
            }
            return match up - top {
                1 if p.far < 1.5 => Some(kind(ROOFING, grey(11))),
                -1 | 0 if p.far < 2.8 => Some(b.trim),
                _ => None,
            };
        }
        RoofEdge::Cornice => {
            if p.looks & 2 == 0 || !flat_eave || p.long < min_len || top < 44 {
                return None;
            }
            if b.special == 0 && b.storey <= 60 {
                return frontage::cornice(b, p, top - up, size);
            }
            let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
            return arch::ornate_cornice(up - top, p.along, p.far, pal, b.seed, size);
        }
        RoofEdge::Inherit => {}
    }
    if p.house.family != Family::Legacy {
        if !flat_eave || p.long < min_len || top < 44 { return None; }
        return p.house.family.coping(b, p, top - up, size);
    }
    if flat_eave && p.long >= min_len && top >= 50 && b.special == 0
        && (b.home || p.shop.is_some()) && b.storey <= 60
    {
        return frontage::cornice(b, p, top - up, size);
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

pub(super) fn canted_bays(b: &Building) -> bool {
    match b.traits.bay_form {
        BayForm::Canted => b.module >= 18 && b.storey <= 60,
        BayForm::Inherit => b.glass.is_none() && b.module >= 25 && b.storey <= 60,
        _ => false,
    }
}

/// The air a standard bay keeps between its foot and the ground.
pub(super) fn bay_headroom(b: &Building) -> i32 {
    if b.traits.bay_form != BayForm::Inherit || b.traits.effective_base_kind().is_some() || b.traits.suppresses_ground_sashes() {
        b.storey
    } else {
        26
    }
}

pub(super) fn wide_front(b: &Building, long: f32) -> bool {
    long >= (b.module as f32 * 1.4).max(40.0)
}

/// How far a bay without 45-degree cheeks stands out `mu` from its centre,
/// the half width of its front, and whether it is round.
pub(super) fn bay_outline(b: &Building, mu: f32, half: f32, wide_front: bool) -> (f32, f32, bool) {
    match b.traits.bay_form {
        BayForm::Square => {
            let bw = (half - 2.5).clamp(7.0, 12.0);
            let out = if mu.abs() <= bw { 5.0 } else { 0.0 };
            (out, (bw - 1.5).max(4.5), false)
        }
        BayForm::Round => {
            let bw = (half - 2.0).clamp(7.5, 13.0);
            let u = (mu.abs() / bw).min(1.0);
            let out = 5.5 * (1.0 - u * u).max(0.0).sqrt();
            (out, (bw * 0.78).max(4.5), true)
        }
        _ => {
            let bay_half_w = if wide_front { (half - 2.5).clamp(7.5, 11.5) } else { (half - 3.5).clamp(7.0, 11.0) };
            let (proj, fh) = (4.0f32, (bay_half_w - 3.8).clamp(4.5, 6.5));
            ((proj - (mu.abs() - fh).max(0.0)).max(0.0), fh, false)
        }
    }
}

pub(super) const TURRET_HALF: f32 = 12.0;

/// How far a corner turret stands out `u` from its corner.
pub(super) fn turret_reach(u: f32) -> f32 {
    let frac = (u / TURRET_HALF).clamp(0.0, 1.0);
    7.5 * (1.0 - frac * frac).max(0.0).sqrt()
}

pub(super) fn projected_module(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32) -> Option<(i32, f32, f32, bool, bool)> {
    // Decoupled bay-form control (`ARC1`, #2580): `None`, `Recessed`, and `Turret` (handled separately at corners)
    // never emit standard bay extrusions.
    match b.traits.bay_form {
        BayForm::None | BayForm::Recessed | BayForm::Turret => return None,
        BayForm::Inherit | BayForm::Canted | BayForm::Round | BayForm::Square => {}
    }
    let detail = p.looks >> 24;
    let base = frontage::bay_foot(b, p);
    let authored = b.traits.bay_form != BayForm::Inherit;
    if !authored
        && (!matches!(p.house.family, Family::Legacy | Family::Victorian)
            || (p.house.family == Family::Victorian && (b.has_surveyed_bays || b.module < 25 || b.glass.is_some())))
    {
        return None;
    }
    let canted = canted_bays(b);
    let long_wall = canted && p.long >= (if b.ground_floor == 0 { 2.0 } else { 3.0 }) * b.module as f32;
    let min_street_y = bay_headroom(b);
    let fits_upper_bay = if b.traits.floors > 0 && b.special == 0 && b.storey <= 60 {
        upper_storey_band(b, p, top).is_some_and(|band| {
            let min_height = if canted { 10 } else { 8 };
            // Above a road the foot of an occupied bay can be a floor or
            // more up. The storeys over it still take their sashes.
            (0..if b.has_rooms() { band.count } else { 1 }).any(|k| {
                let bottom = band.y0 + k * band.storey;
                let head = (bottom + band.storey).min(top) - 5;
                let sill = (bottom + 8).max(base + 3);
                head - sill >= min_height
            })
        })
    } else {
        frontage::fits_sash(b.storey, base, top, canted)
    };
    if (!authored && b.has_surveyed_bays && !long_wall)
        || b.special != 0
        || (!b.home && !authored)
        || p.looks & 2 == 0
        || up < base
        || ((canted || p.shop.is_some()) && !fits_upper_bay)
        || up > top - 3
        || street_y < min_street_y
    {
        return None;
    }
    let (esc_stacks, esc_n) = frontage::fire_escape_stacks(b, p.long);
    // Avoid colliding with exterior fire-escape balconies.
    if !canted && detail & 32 != 0 {
        for &(ec, eh) in esc_stacks[..esc_n].iter().flatten() {
            let guard = if b.traits.has_two_fire_escapes() && p.long >= 140.0 { eh + 1.0 } else { 13.0 };
            if (p.along - ec).abs() <= guard {
                return None;
            }
        }
    }
    let module = b.module as f32;
    let wide_front = wide_front(b, p.long);
    let eligible = if authored {
        p.long >= module.min(26.0)
    } else if p.house.family == Family::Victorian {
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
    if canted && detail & 32 != 0 {
        let two_esc = b.traits.has_two_fire_escapes() && p.long >= 140.0;
        for &(ec, eh) in esc_stacks[..esc_n].iter().flatten() {
            let clear = if two_esc { eh + 4.0 } else { 15.0 + half.min(18.0) };
            if (centre - ec).abs() < clear {
                return None;
            }
        }
    }
    Some((bay, centre, half, canted, wide_front))
}

/// Corner turret projection (`BayForm::Turret`, #2580) where a street edge meets another street corner.
fn corner_turret_at(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32, size: i32) -> Option<Kind> {
    if b.traits.bay_form != BayForm::Turret || b.special != 0 || p.looks & 2 == 0 || p.long < 24.0 || b.storey > 60 {
        return None;
    }
    let base = frontage::bay_foot(b, p);
    if up < base || up > top + 4 || street_y < b.storey {
        return None;
    }
    let r = TURRET_HALF;
    let corners = p.house.turret_corners;
    let u = if (corners & 1 != 0 || corners == 0) && p.along <= r {
        p.along
    } else if corners & 2 != 0 && p.long - p.along <= r {
        p.long - p.along
    } else {
        return None;
    };
    let base_out = turret_reach(u);
    if base_out <= 0.1 {
        return None;
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    if up > top - 2 {
        // Stepped conical slate turret cap rising slightly above the eave.
        let cone_frac = ((up - (top - 2)) as f32 / 7.0).clamp(0.0, 1.0);
        let cap_out = base_out * (1.0 - cone_frac * 0.75);
        return (p.far < cap_out).then_some(if up == top - 1 { pal.trim } else { kind(ROOFING, grey(11)) });
    }
    let corbel_sub = if up == base { 2.5 } else if up == base + 1 { 1.2 } else { 0.0 };
    let out = (base_out - corbel_sub).max(0.0);
    if out <= 0.1 || p.far >= out {
        return None;
    }
    if up < base + 2 {
        return Some(if up == base { pal.accent } else { pal.trim });
    }
    let fy = up.rem_euclid(b.storey);
    let floor = up.div_euclid(b.storey);
    if fy == 0 || fy == b.storey - 5 {
        return Some(pal.trim);
    }
    if fy >= 8 && fy < b.storey - 5 && u < r * 0.72 {
        let recess = if size == 1 { 1.0 } else { 0.0 };
        if recess > 0.0 && p.far >= out - recess {
            return Some(0);
        }
        if p.far >= out - 2.0 {
            if size == 1 && (fy == (8 + b.storey - 5) / 2 || (u - r * 0.36).abs() < 0.6) {
                return Some(b.trim);
            }
            return Some(window_glass(b.seed, b.pane_side(p.side), floor, -3, false));
        }
        return Some(if size == 1 && b.has_rooms() { 0 } else { kind(PLASTER, grey(13)) });
    }
    Some(b.wall)
}

/// Synthetic 3D bay-window projection in `What::By` for flat-fronted street walls (#834, #1407, #2580).
/// Dispatches cleanly across `Canted`, `Square`, `Round`, and `Turret` bay forms.
pub(super) fn synthetic_bay_at(b: &Building, p: &Probe, up: i32, top: i32, street_y: i32, size: i32) -> Option<Kind> {
    if b.rooms().is_some_and(|r| !r.plan.occupied_at(b.base + up)) {
        return None;
    }
    if b.traits.bay_form == BayForm::Turret {
        return corner_turret_at(b, p, up, top, street_y, size);
    }
    let (bay, centre, half, canted, wide_front) = projected_module(b, p, up, top, street_y)?;
    let base = frontage::bay_foot(b, p);
    let mu = p.along - centre;
    if canted {
        return frontage::bay(b, p, up, top, size, bay, mu, half);
    }
    let (base_out, front_half, is_round) = bay_outline(b, mu, half, wide_front);
    if base_out <= 0.1 {
        return None;
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    let (floor, fy, band_storey, band_y0) = if let Some(band) = upper_storey_band(b, p, top)
        && let Some((lf, bfy, by0)) = band.resolve(up)
    {
        (lf, bfy, band.storey, by0)
    } else {
        let f = up.div_euclid(b.storey);
        (f, up.rem_euclid(b.storey), b.storey, f * b.storey)
    };
    // Stepped corbel support at the foot of the lowest bay storey so the bay never floats flat off the wall.
    let corbel_sub = if up == base { 2.0 } else if up == base + 1 { 1.0 } else { 0.0 };
    let eff_foot = 8.max(base + 3 - band_y0);
    let max_fy = top - 5 - band_y0;
    let eff_head = (band_storey - 5).min(max_fy);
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
        let on_cheek_pane = !is_round && b.traits.bay_form != BayForm::Square && mu.abs() > front_half + 0.6 && base_out >= 1.6;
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
                return Some(window_glass(b.seed, b.pane_side(p.side), floor, bay, false));
            }
            if size == 1 && b.has_rooms() {
                return Some(0);
            }
            let style = arch::InteriorStyle::for_window(b.seed, b.pane_side(p.side), floor, bay);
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
    if b.traits.bay_form == BayForm::Recessed {
        if b.special != 0 || p.looks & 2 == 0 || p.long < 8.0 || up >= top - 3 || street_y < b.storey || p.far >= 2.2 {
            return None;
        }
        if p.shop.is_some_and(|shop| up <= shop.belt + 2) {
            return None;
        }
        let wb = bay_window_layout(b, p, up, top, street_y)?;
        let pilaster_u = (b.module as f32 * 0.5 - 2.2).max(wb.half + 1.0);
        if p.far < 1.4 && wb.mu.abs() >= pilaster_u {
            return Some(b.trim);
        }
        if wb.band_fy == 0 && wb.floor > 0 && p.far < 1.6 {
            return Some(b.trim);
        }
        if wb.has_opening && wb.door == 0 && street_y - (wb.fy - wb.eff_foot) >= b.storey {
            if (wb.fy == wb.eff_head || wb.fy == wb.eff_foot - 1) && wb.mu.abs() <= wb.half + 1.1 && p.far < 1.4 {
                return Some(b.trim);
            }
        }
        return None;
    }
    if (!b.home && p.shop.is_none()) || b.special != 0 || p.looks & 2 == 0 || p.long < 8.0 || up >= top - 3 || street_y < 24 || p.far >= 3.0 {
        return None;
    }
    if detail & 16 != 0 && street_y < 36 {
        return None;
    }
    let above_shop = p.shop.is_some_and(|shop| up > shop.belt)
        || p.house.lintel.is_some_and(|belt| up > belt);
    let bay_street_y = p.house.bay_ground.map_or(street_y, |g| up - g);
    if !above_shop && (up < b.storey || bay_street_y < b.storey - 1) && (detail & 12 != 0 || b.traits.suppresses_ground_sashes()) {
        return None;
    }
    let min_sill_street = if above_shop {
        b.storey.min(36)
    } else if b.ground_floor != 0 || b.traits.suppresses_ground_sashes() || b.traits.effective_base_kind().is_some() {
        b.storey
    } else {
        3
    };
    if !suppresses_floor_belts(b) && b.storey <= 60 && up >= b.storey && street_y >= min_sill_street && up < top - 6 && p.shop.is_none_or(|shop| up > shop.belt + 5) {
        // Run the stringcourse even through the margins left at each end of a wall,
        // aligned to equal-height upper-storey slab lines when `ARC1` `floors` is set (#2580).
        let belt_fy = if let Some(band) = upper_storey_band(b, p, top) {
            band.resolve(up).map(|(_, bfy, _)| bfy)
        } else if b.traits.floors > 0 {
            None
        } else {
            Some(up.rem_euclid(b.storey))
        };
        if let Some(fy) = belt_fy && ((fy == 0 && p.far <= 2.4) || (fy == 1 && p.far <= 1.4)) {
            return Some(b.trim);
        }
    }
    if p.house.garage.is_some_and(|g| up < g + 28) { return None; }
    let wb = bay_window_layout(b, p, up, top, street_y)?;
    if street_y < b.storey && detail & 8 != 0 {
        if let Some(spec) = stoop_spec(b, p, top - up + street_y) {
            if (p.along - wb.mu - spec.center).abs() < spec.half_w + wb.half + 3.5 {
                return None;
            }
        }
    }
    let pal = arch::VictorianPalette::from_building(b.wall, b.trim, b.seed);
    // Classic SF water-table / belt stringcourse with heritage frieze band dividing Floor 0 from upper storeys.
    if !suppresses_floor_belts(b) && p.shop.is_none() && wb.band_fy == 0 && wb.floor == 1 && street_y >= min_sill_street && up < top - 5 && p.far < 1.8 {
        return Some(pal.trim);
    }
    if !suppresses_floor_belts(b) && p.shop.is_none() && wb.floor == 0 && wb.band_fy == b.storey - 1 && up < top - 6 && p.far < 1.1 {
        return Some(pal.accent);
    }
    let sill_street = bay_street_y - (wb.fy - wb.eff_foot);
    if !wb.has_opening || wb.door != 0 || sill_street < min_sill_street {
        return None;
    }
    if wb.floor > 0 && bay_street_y - (wb.fy - wb.eff_foot) >= 24 && p.far < 0.85 && wb.fy >= wb.eff_foot && wb.fy < wb.eff_head
        && (wb.half..wb.half + 1.65).contains(&wb.mu.abs())
    {
        return Some(pal.trim);
    }
    // Projecting window header / cornice hood.
    if wb.fy == wb.eff_head && wb.mu.abs() <= wb.half + 1.3 && p.far < 1.25 {
        return Some(pal.trim);
    }
    // Projecting window sill ledge casting shadow beneath each bay/window opening.
    if wb.fy == wb.eff_foot - 1 && wb.mu.abs() <= wb.half + 1.1 && p.far < 1.25 {
        return Some(pal.trim);
    }
    None
}

/// What a front is at one place on it: how its storeys, windows and doors go. `up` is cells above the building's
/// base, `top` where its wall ends, `deep` how many cells in from the outline, `size` the cell's size.
pub(super) fn front(b: &Building, p: &Probe, up: i32, top: i32, over_ground: i32, deep: f32, size: i32, pitched: bool) -> Kind {
    let dark = kind(PLASTER, grey(13));
    let storey = b.storey;
    let wall = wall_at(b, over_ground);
    if b.rooms().is_some_and(|r| !r.plan.occupied_at(b.base + up)) {
        return wall;
    }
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
                return window_glass(b.seed, b.pane_side(p.side), 0, -2, false);
            }
            return if dy % 5 == 1 { kind(WOOD, grey(10)) } else { victorian_door_kind(b.seed) };
        }
        if dy < 28 { return wall; }
    }
    // A projecting sash replaces the flat one. Ask the very same bay
    // at its back edge, where only the open space behind a pane is air.
    // Keep its posts, apron and corner walls closed.
    if size == 1 && let Some([clear, eave]) = p.house.projection
        && up >= clear
        && synthetic_bay_at(b, &Probe { far: 0.0, ..*p }, up, eave, storey.max(26), 1) == Some(0)
    {
        return 0;
    }
    let over_ground = p.house.threshold.map_or(over_ground, |g| up - g);
    let wall = wall_at(b, over_ground);
    let wall_h_over_ground = top - up + over_ground;
    if let Some(k) = stoop_alcove(b, p, wall_h_over_ground, over_ground, deep, size) {
        return k;
    }
    // Place the entry beside (or centered between) garage bays, recessed cleanly inside trim jambs & lintels;
    // never fall through to cut a ground-storey window straight across the top of a garage or entry door (#60, #2580).
    if detail != 0 && over_ground >= 0 && over_ground < storey {
        let spec = stoop_spec(b, p, wall_h_over_ground);
        let central_portal = b.traits.has_central_portal();
        let entry = spec.map_or_else(
            || if central_portal { p.long * 0.5 } else { frontage::paired_entry(p.long) },
            |s| s.center,
        );
        let entry_half = spec.map_or(if central_portal { 7.5 } else { 5.0 }, |s| s.half_w);
        let entry_guard = if central_portal { entry_half + 2.4 } else { frontage::ENTRY_HALF };
        let entry_top = spec.map_or(27, |s| s.portal_h);
        if detail & 8 != 0 && (p.along - entry).abs() <= entry_guard {
            if (if central_portal { 0 } else { 4 }..=entry_top).contains(&over_ground) && (size > 2 || spec.is_none()) {
                let jamb = (p.along - entry).abs() > entry_half - 0.8;
                if over_ground >= entry_top - 1 || jamb {
                    return b.trim;
                }
                if deep < 1.1 && size == 1 {
                    return 0;
                }
                if central_portal {
                    return if over_ground <= 3 || (p.along - entry).abs() < 0.7 {
                        kind(STEEL, grey(11))
                    } else {
                        window_glass(b.seed, b.pane_side(p.side), 0, -1, true)
                    };
                }
                return if over_ground > entry_top - 6 { window_glass(b.seed, b.pane_side(p.side), 0, -1, false) } else { victorian_door_kind(b.seed) };
            }
            return wall;
        }
        if detail & 4 != 0 {
            let dark_garages = b.traits.has_garages() || central_portal;
            let (gspans, gn) = frontage::garage_spans(b, p);
            for &(garage, half_g) in gspans[..gn].iter().flatten() {
                if (p.along - garage).abs() <= half_g {
                    if over_ground <= 23 {
                        let jamb = (p.along - garage).abs() > half_g - 1.2;
                        if over_ground == 23 || jamb {
                            return b.trim;
                        }
                        if deep < (if dark_garages { 1.2 } else { 1.0 }) && size == 1 {
                            return 0;
                        }
                        if dark_garages {
                            return if over_ground % 5 == 0 { kind(STEEL, grey(11)) } else { kind(WOOD, grey(12)) };
                        }
                        return if over_ground % 5 == 0 { b.trim } else { kind(WOOD, grey(5)) };
                    }
                    return wall;
                }
            }
            // On a residential garage+entry ground floor, never squeeze a broken narrow window sliver into the small
            // pier between the entry door and garage door (or beside them when < 1.2 m of wall remains) (#60).
            if detail & 12 == 12 && !central_portal {
                let (garage, half_g) = frontage::garage_span(p.long);
                let lo = (entry - 6.8).min(garage - half_g) - 4.0;
                let hi = (entry + 6.8).max(garage + half_g) + 4.0;
                if p.along >= lo && p.along <= hi {
                    return wall;
                }
            }
        }
    }
    // The cornice / roof cap: flush wall on flat roofs (0-cell trim), 1-cell gable verge, 2-cell parapet coping, 3-cell cornice band.
    let cap_h = match b.traits.roof_edge {
        RoofEdge::Flat => 0,
        RoofEdge::Gable => 1,
        RoofEdge::Parapet => 2,
        RoofEdge::Inherit | RoofEdge::Cornice | RoofEdge::Mansard => if pitched { 1 } else { 3 },
    };
    if size <= 2 && cap_h > 0 && up >= top - cap_h {
        return b.trim;
    }
    let Some(wb) = bay_window_layout(b, p, up, top, over_ground) else {
        return wall;
    };
    let chance = hash(wb.bay, wb.window_side as i32, b.seed);
    let crafted = b.special == 0 && p.looks & 2 != 0 && p.long >= 8.0 && storey <= 60;
    if crafted && detail & 8 != 0 && over_ground < storey && wb.door == 0 {
        if let Some(spec) = stoop_spec(b, p, wall_h_over_ground) {
            if (p.along - wb.mu - spec.center).abs() < spec.half_w + wb.half + 3.5 {
                return wall;
            }
        }
    }
    let pal = if b.home && b.special == 0 {
        Some(arch::VictorianPalette::from_building(b.wall, b.trim, b.seed))
    } else {
        None
    };
    let above_shop = p.shop.is_some_and(|shop| up > shop.belt)
        || p.house.lintel.is_some_and(|belt| up > belt);
    let min_sill = if wb.floor > 0 && above_shop {
        storey.min(36)
    } else if wb.floor > 0
        && (b.ground_floor != 0 || b.traits.suppresses_ground_sashes() || b.traits.effective_base_kind().is_some())
    {
        storey
    } else {
        3
    };
    // Recessed-bay vertical trim pilasters on the outer wall skin (`BayForm::Recessed`, #2580).
    if b.traits.bay_form == BayForm::Recessed
        && size <= 2
        && deep < size as f32
        && p.looks & 2 != 0
        && over_ground >= storey
        && p.shop.is_none_or(|shop| up > shop.belt + 2)
    {
        let pilaster_u = (b.module as f32 * 0.5 - 2.0).max(wb.half + 1.0);
        if wb.mu.abs() >= pilaster_u {
            return b.trim;
        }
    }
    let bay_over = p.house.bay_ground.map_or(over_ground, |g| up - g);
    let sill_over = bay_over - (wb.fy - wb.eff_foot);
    // Floor belt, sill, header lintel, framed spandrel apron, and flush jamb casing on the outer wall skin.
    // Preserved at size <= 2 (20 cm) so residential houses retain crisp architectural trim from 50-100 m away.
    if size <= 2 && deep < size as f32 {
        if !suppresses_floor_belts(b)
            && wb.band_fy == 0
            && wb.floor > 0
            && over_ground >= storey
            && (crafted || !b.home || (wb.floor == 1 && p.looks & 2 != 0 && p.long >= 8.0))
            && p.shop.is_none_or(|shop| up > shop.belt + 5)
        {
            return b.trim;
        }
        if wb.has_opening && wb.door == 0 && sill_over >= min_sill {
            if wb.fy == wb.eff_foot - 1 && wb.mu.abs() < wb.half + 1.0 {
                return b.trim;
            }
            if let Some(pal) = pal {
                if !crafted && b.traits.floors == 0 && size == 1 && p.looks & 2 != 0 && p.long >= 8.0 && wb.fy >= 2 && wb.fy < wb.eff_foot - 1 {
                    if let Some(sp) = arch::spandrel_panel(wb.mu, wb.half, wb.eff_foot - 1 - wb.fy, wb.eff_foot - 3, pal) {
                        return sp;
                    }
                }
            }
            if (b.home || crafted || b.traits.bay_form == BayForm::Recessed) && p.looks & 2 != 0 && p.long >= 8.0 {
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
    if !wb.has_opening || wb.mu.abs() >= wb.half || wb.fy < wb.eff_foot || wb.fy >= wb.eff_head || (sill_over < min_sill && wb.door == 0) {
        return wall;
    }
    // Semicircular arched head mask for `WindowStyle::Arched` (#2580).
    let arch_spring = if b.traits.window_style == WindowStyle::Arched && wb.door == 0 && wb.floor > 0 {
        let arch_r = wb.half.max(2.0);
        let spring = (wb.eff_head - (arch_r.round() as i32).min((wb.eff_head - wb.eff_foot) / 3)).max(wb.eff_foot + 4);
        if wb.fy > spring {
            let dy = (wb.fy - spring) as f32;
            let r2 = wb.mu * wb.mu + dy * dy;
            if r2 >= (arch_r + 1.0) * (arch_r + 1.0) {
                return wall;
            }
            if r2 >= (arch_r - 0.35) * (arch_r - 0.35) {
                return b.trim;
            }
        }
        Some(spring)
    } else {
        None
    };
    let storefront = wb.floor == 0 && p.looks & 2 != 0 && over_ground >= 0 && over_ground < storey && (b.ground_floor == 1 || b.ground_floor == 4 || !b.home);
    let upper_eligible = is_upper_parallax_eligible(b, p, wb.floor, up, over_ground, wb.door, storefront);
    let glass = if upper_eligible {
        window_glass_upper(b.seed, wb.window_side, wb.floor, wb.bay)
    } else {
        window_glass(b.seed, wb.window_side, wb.floor, wb.bay, storefront)
    };
    let win_h = (wb.eff_head - wb.eff_foot).max(1) as f32;
    let v_rel = (wb.fy - wb.eff_foot) as f32 / win_h;
    let u_rel = (wb.mu / wb.half.max(1.0)).clamp(-1.0, 1.0);
    // Only a sealed shell needs a back to the opening. Keep the actual pane
    // and sash. Looking or breaking through it must reach the floor plan.
    let room_backing = if size == 1 && b.has_rooms() {
        0
    } else if b.home && !storefront {
        let style = arch::InteriorStyle::for_window(b.seed, wb.window_side, wb.floor, wb.bay);
        arch::window_interior(style, b.seed, wb.floor, wb.bay, u_rel, v_rel, None)
    } else {
        dark
    };
    let sash_kind = b.trim;
    let recessed_air = if b.traits.bay_form == BayForm::Recessed { 1.8 } else { 1.0 };
    let recessed_glass = if b.traits.bay_form == BayForm::Recessed { 2.8 } else { 2.0 };
    match wb.door {
        // An arcade is a blind recess, not a window or a second door.
        4 => if deep < 2.0 * size as f32 { 0 } else if size == 1 && b.has_rooms() { wall } else { dark },
        3 => if deep < 1.0 { 0 } else { glass },
        2 => if deep < 1.0 && size == 1 { 0 } else { kind(WOOD, grey(4 + (chance >> 4) as u8 % 6)) },
        1 => if deep < 1.0 && size == 1 { 0 } else if wb.fy >= wb.eff_head - 4 { glass } else { kind(WOOD, colour((chance >> 6) as u8 % 24, 5 + (chance >> 12) as u8 % 2)) },
        // A window sits a cell back in its wall (deeper on `BayForm::Recessed`), with 3D curtains/shutters or dark interior behind it.
        _ if size > 1 => if deep < size as f32 { glass } else { room_backing },
        _ => if deep < recessed_air { 0 } else if deep < recessed_glass {
            if wb.floor > 0 && b.traits.window_style != WindowStyle::Inherit {
                let rel_y = wb.fy - wb.eff_foot;
                let height = wb.eff_head - wb.eff_foot;
                let steel = kind(STEEL, grey(11));
                return match b.traits.window_style {
                    WindowStyle::Inherit => unreachable!(),
                    WindowStyle::Sash => {
                        let center_m = wb.half >= 6.5 && wb.mu.abs() < 0.6;
                        if center_m || rel_y == height / 2 { sash_kind } else { glass }
                    }
                    WindowStyle::Grouped => {
                        let lights = if 2.0 * wb.half >= 18.0 { 3.0 } else { 2.0 };
                        let across = (wb.mu + wb.half) / (2.0 * wb.half) * lights;
                        let mullion = (across - across.round()).abs() * 2.0 * wb.half / lights < 0.7
                            && across.round() > 0.0
                            && across.round() < lights;
                        if mullion || rel_y == (height * 3) / 5 { sash_kind } else { glass }
                    }
                    WindowStyle::Arched => {
                        let spring = arch_spring.unwrap_or(wb.eff_head);
                        let mid = (spring - wb.eff_foot) / 2;
                        if wb.fy == spring || rel_y == mid { sash_kind } else { glass }
                    }
                    WindowStyle::Ribbon => {
                        if p.along.rem_euclid(12.0) < 0.9 { steel } else { glass }
                    }
                    WindowStyle::FullHeight => {
                        if p.along.rem_euclid(12.0) < 0.9 || rel_y == height / 3 { steel } else { glass }
                    }
                };
            }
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

