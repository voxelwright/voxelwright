//! Google Bayfront & The Gemini Neon Monument — Pier 30–32, San Francisco.
//!
//! Two paired waterfront landmarks spanning Pier 30–32 along The Embarcadero,
//! just south of the Bay Bridge and 400 m from Google's 345 Spear Street office:
//! - `GOOGLE_BAYFRONT` (sort 20): terraced biophilic Google waterfront campus with
//!   continuous sweeping dragonscale titanium-and-solar canopies, walk-in glass-and-timber
//!   Grand Atrium, interior TPU Neon Core Gallery, rooftop Bay amphitheater,
//!   and illuminated 3D Google arrival & rooftop wordmarks on a raised travertine terrace.
//! - `GEMINI_MONUMENT` (sort 21): ceremonial Mirror Reflecting Pool promenade and
//!   walk-through liquid-chrome cathedral plinth with unobstructed GEMINI / NEON
//!   inscription supporting a soaring 110 m 3D faceted Gemini 4-pointed Neon crystal
//!   star, orbiting twin companion sparkle, and twin interlocking luminous orbital rings.
//!
//! Both share Pier 30–32's exact heading axis (`+u` East-Northeast along the pier
//! toward San Francisco Bay, `+w` South-Southeast across the pier, `y` up from
//! `foot = 2.8 m`) and meet cleanly along the promenade seam at `u_pier = +30 m`.

use crate::hash::hash3;
use crate::kinds::*;
use crate::tree::Kind;

pub const GOOGLE_BAYFRONT: u32 = 20;
pub const GEMINI_MONUMENT: u32 = 21;

/// Raised architectural travertine terrace height above `foot = 2.8 m`.
/// Sits cleanly proud of Pier 30–32's 2.8–2.9 m surveyed concrete deck so the entire
/// waterfront plaza, boardwalks, lawns, and Mirror Reflecting Pool render seamlessly.
const DECK_Y: f32 = 0.55;

// ── Shared Palette Helpers ───────────────────────────────────────────────────

// Architectural materials
const TRAVERTINE: Kind = kind(CONCRETE, colour(3, 0));
const TRAVERTINE_ALT: Kind = kind(CONCRETE, grey(2));
const PLAZA_DARK: Kind = kind(ROCK, grey(12)) | POLISHED;
const OBSIDIAN: Kind = kind(ROCK, grey(14)) | POLISHED;
const CHROME: Kind = kind(STEEL, grey(1)) | POLISHED;
const TITANIUM: Kind = kind(STEEL, grey(3)) | POLISHED;
const DARK_STEEL: Kind = kind(STEEL, grey(12)) | POLISHED;
const WHITE_WALL: Kind = kind(PLASTER, WHITE);
const WARM_TIMBER: Kind = kind(WOOD, colour(2, 3));
const DECK_WOOD: Kind = kind(WOOD, colour(2, 5));
const GLASS_SKY: Kind = kind(GLASS, colour(14, 2));
const GLASS_CLEAR: Kind = kind(GLASS, colour(14, 1));
const GLASS_SOLAR: Kind = kind(GLASS, colour(15, 6));
const GLASS_GEMINI_DEEP: Kind = kind(GLASS, colour(16, 5));
const GLASS_GEMINI_MID: Kind = kind(GLASS, colour(15, 3));
const GLASS_GEMINI_TOP: Kind = kind(GLASS, colour(14, 2));
const GLASS_VIOLET: Kind = kind(GLASS, colour(18, 4));
const LEAF_LIGHT: Kind = kind(LEAVES, colour(7, 5));
const LEAF_DARK: Kind = kind(LEAVES, colour(8, 5));
const LEAF_OLIVE: Kind = kind(LEAVES, colour(6, 5));
const LAWN: Kind = kind(GRASS, colour(8, 5));
const POOL_WATER: Kind = kind(WATER, OWN);

// Google 4-color signature materials (polished metal + refined ~60%-dimmer HDR LAMP signage)
const G_BLUE_METAL: Kind = kind(STEEL, colour(14, 4)) | POLISHED;
const G_RED_METAL: Kind = kind(STEEL, colour(0, 4)) | POLISHED;
const G_YELLOW_METAL: Kind = kind(STEEL, colour(4, 4)) | POLISHED;
const G_GREEN_METAL: Kind = kind(STEEL, colour(9, 4)) | POLISHED;

// Tone 5 (~63% less HDR radiance than tone 4) keeps the Google logos vividly lit without bloom blowout
const G_BLUE_LAMP: Kind = kind(LAMP, colour(14, 5));
const G_RED_LAMP: Kind = kind(LAMP, colour(0, 5));
const G_YELLOW_LAMP: Kind = kind(LAMP, colour(4, 5));
const G_GREEN_LAMP: Kind = kind(LAMP, colour(9, 5));

// Tone 6 soft backlit accents for ground inlays, umbrella rims, and facade fins
const G_BLUE_LAMP_SOFT: Kind = kind(LAMP, colour(14, 6));
const G_RED_LAMP_SOFT: Kind = kind(LAMP, colour(0, 6));
const G_YELLOW_LAMP_SOFT: Kind = kind(LAMP, colour(4, 6));
const G_GREEN_LAMP_SOFT: Kind = kind(LAMP, colour(9, 6));

// Restrained architectural cove lights for Google Bayfront canopies, fascia, and plinth (~70% dimmer)
const WARM_COVE: Kind = kind(LAMP, grey(8));
const ICE_COVE: Kind = kind(LAMP, colour(14, 9));

// Authentic Gemini Neon radiant palette (emissive HDR LAMP: electric azure/sky/indigo/violet/ice-white)
const NEON_WHITE: Kind = kind(LAMP, WHITE);
const NEON_ICE: Kind = kind(LAMP, colour(14, 0));
const NEON_SKY: Kind = kind(LAMP, colour(13, 4));
const NEON_AZURE: Kind = kind(LAMP, colour(14, 4));
const NEON_SAPPHIRE: Kind = kind(LAMP, colour(15, 4));
const NEON_INDIGO: Kind = kind(LAMP, colour(17, 4));
const NEON_VIOLET: Kind = kind(LAMP, colour(18, 4));

// ── Geometry & Font Helpers ──────────────────────────────────────────────────

#[inline]
fn line_at(at: f32, every: f32, first: f32, wide: f32, s: f32) -> bool {
    let mut off = (at - first).rem_euclid(every);
    if off > every * 0.5 {
        off -= every;
    }
    let half = (wide * 0.5).max(s * 0.52);
    off >= -half && off < half
}

#[inline]
fn sd_rounded_box(x: f32, z: f32, hx: f32, hz: f32, r: f32) -> f32 {
    let qx = x.abs() - (hx - r);
    let qz = z.abs() - (hz - r);
    (qx.max(0.0).hypot(qz.max(0.0))) + qx.max(qz).min(0.0) - r
}

#[inline]
fn smooth01(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// 5x7 crisp bitmap glyphs for "Google" (with per-letter Google color index: 0=Blue, 1=Red, 2=Yellow, 3=Green).
const GOOGLE_GLYPHS: [([u8; 7], u8, u8); 6] = [
    // G (Blue)
    ([0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0E], 5, 0),
    // o (Red)
    ([0x00, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E], 5, 1),
    // o (Yellow)
    ([0x00, 0x00, 0x0E, 0x11, 0x11, 0x11, 0x0E], 5, 2),
    // g (Blue)
    ([0x00, 0x0E, 0x11, 0x11, 0x0F, 0x01, 0x0E], 5, 0),
    // l (Green)
    ([0x06, 0x02, 0x02, 0x02, 0x02, 0x02, 0x07], 3, 3),
    // e (Red)
    ([0x00, 0x00, 0x0E, 0x11, 0x1F, 0x10, 0x0E], 5, 1),
];

/// Returns `Some(color_idx)` (0=Blue, 1=Red, 2=Yellow, 3=Green) if `(a, y)` lies on a pixel of "Google".
/// `a` increases left-to-right as viewed by the reader; `y` increases upward from letter baseline.
pub fn google_wordmark_pixel(a: f32, y: f32, dot: f32) -> Option<u8> {
    let total_cols: i32 = GOOGLE_GLYPHS.iter().map(|g| g.1 as i32 + 2).sum::<i32>() - 2;
    let col = (a / dot + total_cols as f32 * 0.5).floor() as i32;
    let row = 6 - (y / dot).floor() as i32;
    if !(0..7).contains(&row) || col < 0 || col >= total_cols {
        return None;
    }
    let mut cursor = 0;
    for (rows, w, col_idx) in GOOGLE_GLYPHS {
        let w = w as i32;
        if col < cursor + w {
            let bit = (rows[row as usize] >> (w - 1 - (col - cursor))) & 1;
            return (bit == 1).then_some(col_idx);
        }
        cursor += w + 2;
    }
    None
}

/// 5x7 crisp bitmap glyphs for "GEMINI".
const GEMINI_GLYPHS: [([u8; 7], u8); 6] = [
    ([0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0E], 5), // G
    ([0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F], 5), // E
    ([0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11], 5), // M
    ([0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E], 5), // I
    ([0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11], 5), // N
    ([0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E], 5), // I
];

/// 5x7 crisp bitmap glyphs for "NEON".
const NEON_GLYPHS: [([u8; 7], u8); 4] = [
    ([0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11], 5), // N
    ([0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F], 5), // E
    ([0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E], 5), // O
    ([0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11], 5), // N
];

pub fn text_pixel(glyphs: &[([u8; 7], u8)], a: f32, y: f32, dot: f32) -> bool {
    let total_cols: i32 = glyphs.iter().map(|g| g.1 as i32 + 2).sum::<i32>() - 2;
    let col = (a / dot + total_cols as f32 * 0.5).floor() as i32;
    let row = 6 - (y / dot).floor() as i32;
    if !(0..7).contains(&row) || col < 0 || col >= total_cols {
        return false;
    }
    let mut cursor = 0;
    for &(rows, w) in glyphs {
        let w = w as i32;
        if col < cursor + w {
            return ((rows[row as usize] >> (w - 1 - (col - cursor))) & 1) == 1;
        }
        cursor += w + 2;
    }
    false
}

#[inline]
fn google_color_metal(idx: u8) -> Kind {
    match idx & 3 {
        0 => G_BLUE_METAL,
        1 => G_RED_METAL,
        2 => G_YELLOW_METAL,
        _ => G_GREEN_METAL,
    }
}

#[inline]
fn google_color_lamp(idx: u8) -> Kind {
    match idx & 3 {
        0 => G_BLUE_LAMP,
        1 => G_RED_LAMP,
        2 => G_YELLOW_LAMP,
        _ => G_GREEN_LAMP,
    }
}

#[inline]
fn google_color_lamp_soft(idx: u8) -> Kind {
    match idx & 3 {
        0 => G_BLUE_LAMP_SOFT,
        1 => G_RED_LAMP_SOFT,
        2 => G_YELLOW_LAMP_SOFT,
        _ => G_GREEN_LAMP_SOFT,
    }
}

/// Organic multi-lobe California Coastal Live Oak / Olive tree: forked trunk + 4 sculpted irregular foliage lobes.
fn courtyard_tree(dx: f32, dy: f32, dz: f32, trunk_h: f32, crown_r: f32, crown_h: f32, seed: i32) -> Kind {
    if dy < 0.0 || dy > trunk_h + crown_h + 1.2 {
        return 0;
    }
    let r = dx.hypot(dz);
    let lean_x = ((seed * 19 % 11) as f32 - 5.0) * 0.04 * (dy / trunk_h).min(1.0);
    let lean_z = ((seed * 23 % 11) as f32 - 5.0) * 0.04 * (dy / trunk_h).min(1.0);
    if dy < trunk_h + crown_h * 0.3 {
        let tr = (0.38 - dy * 0.035 + (1.0 - (dy / 1.2).min(1.0)) * 0.14).max(0.18);
        if (dx - lean_x).hypot(dz - lean_z) <= tr {
            return kind(WOOD, colour(2, 8));
        }
        if dy > trunk_h * 0.62 && dy < trunk_h + crown_h * 0.25 {
            let t = ((dy - trunk_h * 0.62) / (crown_h * 0.45)).clamp(0.0, 1.0);
            let rot = (seed as f32) * 0.85;
            for k in 0..3 {
                let ang = rot + k as f32 * 2.094;
                let bx = lean_x + ang.cos() * t * crown_r * 0.52;
                let bz = lean_z + ang.sin() * t * crown_r * 0.52;
                if (dx - bx).hypot(dz - bz) <= 0.17 * (1.0 - 0.3 * t) {
                    return kind(WOOD, colour(2, 8));
                }
            }
        }
    }
    if dy >= trunk_h * 0.78 && r <= crown_r * 1.45 {
        let rot = (seed as f32) * 1.13;
        let lobes: [(f32, f32, f32, f32, f32); 4] = [
            (lean_x, trunk_h + crown_h * 0.56, lean_z, crown_r * 0.85, crown_h * 0.44),
            (lean_x + rot.cos() * crown_r * 0.48, trunk_h + crown_h * 0.38, lean_z + rot.sin() * crown_r * 0.48, crown_r * 0.66, crown_h * 0.34),
            (lean_x + (rot + 2.1).cos() * crown_r * 0.46, trunk_h + crown_h * 0.44, lean_z + (rot + 2.1).sin() * crown_r * 0.46, crown_r * 0.64, crown_h * 0.36),
            (lean_x + (rot + 4.3).cos() * crown_r * 0.42, trunk_h + crown_h * 0.32, lean_z + (rot + 4.3).sin() * crown_r * 0.42, crown_r * 0.60, crown_h * 0.30),
        ];
        let mut min_q = 2.0_f32;
        for (lx, ly, lz, lr, lh) in lobes {
            let q = ((dx - lx) / lr).powi(2) + ((dy - ly) / lh).powi(2) + ((dz - lz) / lr).powi(2);
            min_q = min_q.min(q);
        }
        if min_q <= 1.25 {
            let h = hash3(
                (dx * 2.4).floor() as i32,
                (dy * 2.4).floor() as i32,
                (dz * 2.4).floor() as i32,
                seed as u32,
            );
            let wobble = ((h & 255) as f32 / 255.0 - 0.5) * 0.36;
            if min_q + wobble <= 1.0 && (h >> 8) & 7 != 0 {
                return match (h >> 12) % 3 {
                    0 => LEAF_LIGHT,
                    1 => LEAF_OLIVE,
                    _ => LEAF_DARK,
                };
            }
        }
    }
    0
}

// ═════════════════════════════════════════════════════════════════════════════
// LANDMARK 20: GOOGLE BAYFRONT — Google's Flagship San Francisco Waterfront Office
// ═════════════════════════════════════════════════════════════════════════════

/// Local frame: centered at Pier 30–32 west/central campus (`u_pier = -44 m`).
/// `u`: -72..+74 m (`u_pier = -116..+30 m`), `w`: -94..+94 m, `y`: -1.8..+54 m.
pub const fn google_bayfront_reach() -> [f32; 6] {
    [-72.0, -1.8, -94.0, 74.0, 54.0, 94.0]
}

pub fn google_bayfront_owns(u: f32, _y: f32, w: f32) -> bool {
    (-72.0..=74.0).contains(&u) && w.abs() <= 92.0
}

/// Clears stray Pier 30–32 lidar poles across the full deck width.
pub fn google_bayfront_erase_poles(u: f32, w: f32) -> bool {
    (-72.0..=74.0).contains(&u) && w.abs() <= 93.0
}

/// Google Bayfront lights itself purely through its real glowing HDR LAMP clerestories,
/// fully illuminated 3D 4-color Google logos, and warm interior ceiling bands.
pub const fn google_bayfront_night() -> [f32; 12] {
    [0.0; 12]
}

/// Smooth continuous catenary wave height for the crowning Sky-Hub dragonscale canopy.
#[inline]
fn hub_canopy_y(cu: f32, w: f32) -> f32 {
    let arch_w = (1.0 - (w / 34.0).powi(2)).max(0.0) * 3.8;
    let wave_u = (cu * 0.14).cos() * 1.45;
    let scale = (cu / 6.0).rem_euclid(1.0) * 0.65;
    40.8 + arch_w + wave_u + scale
}

/// Smooth continuous sculptural catenary dragonscale canopy over North & South wings.
#[inline]
fn wing_canopy_y(uc: f32, aw: f32) -> f32 {
    let inner_t = smooth01((64.0 - aw) / 48.0);
    let along_t = 1.0 - (uc / 48.0).powi(2).min(1.0);
    let wave = (uc * 0.13).cos() * 0.95;
    let scale = (uc / 6.0).rem_euclid(1.0) * 0.55;
    15.8 + inner_t * 5.6 + along_t * 1.8 + wave + scale
}

/// Shared raised Pier 30–32 waterfront travertine plaza, cedar boardwalk, and railings.
/// Only emits structural bridge columns below `y = -0.25` over Pier 30–32's sunken central pit
/// (`w = -34..+26 m`) to stay lean on bricks while remaining 100% solid and gap-free.
fn pier_promenade_deck(u: f32, y: f32, w: f32, s: f32, west_ramp: bool, east_bay_edge: bool) -> Kind {
    let top_y = if west_ramp && u < -67.5 {
        DECK_Y * ((u + 70.5) / 3.0).clamp(0.0, 1.0)
    } else {
        DECK_Y
    };

    if y < top_y {
        let in_pit = (-34.0..=26.0).contains(&w);
        let slab_bottom = if in_pit { -0.40 } else { -0.15 };
        if y >= slab_bottom {
            let board = w.abs() >= 76.0 || (east_bay_edge && u >= 32.0);
            if y >= top_y - 0.30 {
                if board {
                    return if line_at(u, 0.8, 0.0, 0.14, s) { DECK_WOOD } else { WARM_TIMBER };
                }
                if line_at(u, 4.0, 0.0, 0.16, s) || line_at(w, 4.0, 0.0, 0.16, s) {
                    return TRAVERTINE_ALT;
                }
                return TRAVERTINE;
            }
            if (w.abs() - 76.0).abs() <= 0.35 && y >= 0.0 {
                return PLAZA_DARK;
            }
            return kind(CONCRETE, grey(7));
        }
        // Solid perimeter skirt walls & structural piers bridging Pier 30–32's 1.7 m central pit
        if in_pit && y >= -1.55 {
            let pit_edge = (w + 34.0).abs() <= 0.8 || (w - 26.0).abs() <= 0.8;
            let pier_col = line_at(u, 10.0, 0.0, 1.0, s) && line_at(w, 10.0, 0.0, 1.0, s);
            if pit_edge || pier_col {
                return kind(CONCRETE, grey(7));
            }
        }
        return 0;
    }

    // Waterfront boardwalk guardrails & glowing bollard lanterns along North, South, and East bay edges
    let on_ns_rail = (w.abs() - 83.2).abs() <= 0.35f32.max(s * 0.55);
    let on_east_rail = east_bay_edge && (u - 39.2).abs() <= 0.35f32.max(s * 0.55) && w.abs() <= 83.6;
    if (on_ns_rail || on_east_rail) && y >= DECK_Y && y <= DECK_Y + 1.25 {
        let ry = y - DECK_Y;
        let at_post = if on_ns_rail {
            line_at(u, 12.0, 0.0, 0.45, s)
        } else {
            line_at(w, 12.0, 0.0, 0.45, s)
        };
        if at_post {
            if ry >= 0.72 && ry <= 1.12 {
                return WARM_COVE;
            }
            return DARK_STEEL;
        }
        if (ry - 1.06).abs() <= 0.14f32.max(s * 0.45) {
            return CHROME;
        }
        if ry >= 0.12 && ry <= 0.94 && s <= 0.45 {
            return GLASS_CLEAR;
        }
        if ry < 0.16 {
            return PLAZA_DARK;
        }
    }
    0
}

pub fn google_bayfront(u: f32, y: f32, w: f32, s: f32) -> Kind {
    if !(-70.5..=74.0).contains(&u) || w.abs() > 84.5 || y < -1.6 || y > 52.0 {
        return 0;
    }

    // ── 1. Raised Waterfront Travertine Plaza, Boardwalk & Luminous Wayfinding Inlays ──
    if y < DECK_Y {
        if y >= DECK_Y - 0.30 {
            // Inlaid Google 4-color softly backlit arrival mosaic strips leading from Embarcadero into Grand Atrium
            if (-67.5..=-40.0).contains(&u) && w.abs() <= 8.0 {
                let band = ((w + 8.0) / 4.0).floor() as i32;
                if (0..4).contains(&band) && ((w + 8.0).rem_euclid(4.0) - 2.0).abs() <= 0.35 {
                    return google_color_lamp_soft(band as u8);
                }
            }
            // Subtle cool guideway spine running straight through the Atrium to the Monument
            if u >= -38.0 && w.abs() <= 0.42f32.max(s * 0.5) {
                return ICE_COVE;
            }
            // Emerald turf lawn strips framing the waterfront flanks
            if (-42.0..=54.0).contains(&u) && (64.5..=74.5).contains(&w.abs()) {
                if (w.abs() - 64.5).abs() <= 0.35 || (w.abs() - 74.5).abs() <= 0.35 {
                    return WHITE_WALL;
                }
                return LAWN;
            }
        }
        return pier_promenade_deck(u, y, w, s, true, false);
    }

    if w.abs() >= 82.4 && y <= DECK_Y + 1.3 {
        let rail = pier_promenade_deck(u, y, w, s, true, false);
        if rail != 0 {
            return rail;
        }
    }

    let ay = y - DECK_Y;

    // ── 2. Embarcadero Arrival Forecourt: Full-Glow 3D "Google" Wordmark, Parasols & Live Oaks ──
    if u < -42.0 {
        // Freestanding sculptural 3D "Google" Wordmark Monument at u = -57.1..-55.3, w = -13..+13
        // Channel-letter construction: tone-5 backlit acrylic front & back faces + polished metal returns
        // for crisp, ~63%-dimmer night readability with zero glare bleed between letters.
        if (-58.2..=-54.2).contains(&u) && w.abs() <= 14.5 && ay <= 7.2 {
            if ay < 1.2 {
                let d = sd_rounded_box(u + 56.2, w, 1.8, 13.8, 0.8);
                if d <= 0.0 {
                    // Subtle cool uplight cove rimming the obsidian plinth lip
                    if ay >= 0.92 && ay < 1.15 && d > -0.30 {
                        return ICE_COVE;
                    }
                    if ay >= 1.0 {
                        return CHROME;
                    }
                    return OBSIDIAN;
                }
            }
            if ay >= 1.2 && ay <= 6.2 && (-57.1..=-55.3).contains(&u) {
                if let Some(col_idx) = google_wordmark_pixel(w, ay - 1.3, 0.62) {
                    if u <= -56.55 || u >= -55.85 {
                        return google_color_lamp(col_idx);
                    }
                    return google_color_metal(col_idx);
                }
            }
        }

        // Four sculptural Google 4-color Bayfront Umbrella Pavilions
        for &(pu, pw, col_idx) in &[
            (-56.0_f32, -36.0_f32, 0u8),
            (-56.0, -48.0, 1),
            (-56.0, 36.0, 2),
            (-56.0, 48.0, 3),
        ] {
            let du = u - pu;
            let dw = w - pw;
            let r = du.hypot(dw);
            if r <= 4.6 && ay <= 5.4 {
                if r <= 0.25f32.max(s * 0.45) && ay < 4.5 {
                    return CHROME;
                }
                let canopy_y = 4.2 + r * 0.16 + du * 0.06;
                if r <= 4.4 && (ay - canopy_y).abs() <= 0.26f32.max(s * 0.5) {
                    return if r > 4.15 { google_color_lamp_soft(col_idx) } else { google_color_metal(col_idx) };
                }
                if (1.1..=2.2).contains(&r) && ay >= 0.35 && ay <= 0.65 {
                    return WARM_TIMBER;
                }
                if (1.3..=2.0).contains(&r) && ay < 0.35 && (du.abs() < 0.3 || dw.abs() < 0.3) {
                    return DARK_STEEL;
                }
            }
        }

        // Sculpted coastal planter beds & organic multi-lobe Live Oaks framing the forecourt
        for &(tu, tw, seed) in &[
            (-62.0_f32, -24.0_f32, 11i32),
            (-62.0, 24.0, 17),
            (-50.0, -64.0, 23),
            (-50.0, 64.0, 29),
            (-64.0, -64.0, 37),
            (-64.0, 64.0, 41),
        ] {
            let du = u - tu;
            let dw = w - tw;
            let r = du.hypot(dw);
            if r <= 6.2 && ay <= 12.0 {
                if ay < 0.65 && r <= 4.2 {
                    if r >= 3.6 {
                        return if ay >= 0.48 { WARM_TIMBER } else { WHITE_WALL };
                    }
                    return if ay >= 0.42 { LAWN } else { kind(EARTH, OWN) };
                }
                let tree = courtyard_tree(du, ay - 0.5, dw, 3.1, 4.4, 6.2, seed);
                if tree != 0 {
                    return tree;
                }
            }
        }
    }

    // ── 3. East Waterfront Terraced Amphitheater ──
    if (45.0..=68.0).contains(&u) && w.abs() <= 72.0 && ay <= 12.0 {
        if w.abs() >= 12.5 && w.abs() <= 44.0 && ay <= 6.0 {
            let step_t = ((66.5 - u) / 21.5).clamp(0.0, 1.0);
            let tier_h = (step_t * 6.0).floor() * 0.65;
            if ay < tier_h {
                if w.abs() > 40.5 {
                    return if ay >= tier_h - 0.55 { LEAF_OLIVE } else { WHITE_WALL };
                }
                return if ay >= tier_h - 0.25 { WARM_TIMBER } else { TRAVERTINE };
            }
        }
        for &(tu, tw, seed) in &[
            (58.0_f32, -56.0_f32, 53i32),
            (58.0, 56.0, 59),
            (66.0, -68.0, 61),
            (66.0, 68.0, 67),
        ] {
            let du = u - tu;
            let dw = w - tw;
            let r = du.hypot(dw);
            if r <= 6.2 && ay <= 11.5 {
                if ay < 0.6 && r <= 3.8 {
                    return if r >= 3.3 { WHITE_WALL } else { LAWN };
                }
                let tree = courtyard_tree(du, ay - 0.5, dw, 3.0, 4.2, 5.8, seed);
                if tree != 0 {
                    return tree;
                }
            }
        }
    }

    // ── 4. Waterfront Flank Garden Groves ──
    if (-40.0..=50.0).contains(&u) && (64.0..=75.0).contains(&w.abs()) && ay <= 11.5 {
        let local_u = (u + 36.0).rem_euclid(20.0) - 10.0;
        let dw = w.abs() - 69.5;
        let seed = ((u + 40.0) / 20.0).floor() as i32 * 13 + if w > 0.0 { 7 } else { 3 };
        let tree = courtyard_tree(local_u, ay, dw, 2.8, 4.0, 5.6, seed);
        if tree != 0 {
            return tree;
        }
    }

    // ── 5. THE MAIN GOOGLE BAYFRONT ARCHITECTURAL CAMPUS ──

    // 5A. CROWNING CANTILEVERED BAYFRONT SKY-HUB & DRAGONSCALE VAULT (ay = 22.0 .. 49.0 m)
    if (-20.0..=38.0).contains(&u) && w.abs() <= 33.0 && ay >= 21.5 && ay <= 49.5 {
        let cu = u - 9.0;
        let d_hub = sd_rounded_box(cu, w, 26.5, 29.0, 9.0);
        let canopy_y = hub_canopy_y(cu, w);
        let d_canopy = sd_rounded_box(cu, w, 30.0, 32.5, 10.5);

        if d_canopy <= 0.0 && ay >= canopy_y - 1.25 && ay <= canopy_y + 0.65 {
            let scale_phase = (cu / 6.0).rem_euclid(1.0);
            if d_canopy > -0.9 {
                if (ay - (canopy_y - 0.35)).abs() <= 0.24 {
                    return ICE_COVE;
                }
                return CHROME;
            }
            if scale_phase < 0.14 && ay >= canopy_y - 0.55 {
                return WARM_COVE;
            }
            if line_at(w, 4.5, 0.0, 0.48, s) || scale_phase > 0.88 {
                return CHROME;
            }
            return if ay >= canopy_y - 0.25 { GLASS_SOLAR } else { WARM_TIMBER };
        }

        if d_hub <= 0.95 && ay >= 22.0 && ay < canopy_y - 0.8 {
            // Dedicated clean architectural rooftop sign fascia band (ay = 34.0 .. 39.8 m)
            // hosting proud 3D backlit channel-letter West & East "Google" logos.
            if ay >= 34.0 && ay <= 39.8 {
                if d_hub >= -1.0 && d_hub <= 0.72 {
                    // West-facing logo (facing Embarcadero & downtown SF, reader looks +u: left=-w, right=+w)
                    // Full 0.72 m relief uses tone-5 LAMP so rooftop signage stays crisp at 0.8 m far LOD too.
                    if cu <= -25.8 && w.abs() <= 14.5 {
                        if let Some(col_idx) = google_wordmark_pixel(w, ay - 34.7, 0.62) {
                            return google_color_lamp(col_idx);
                        }
                    }
                    // East-facing logo (facing Gemini Monument & Bay Bridge, reader looks -u: left=+w, right=-w)
                    if cu >= 25.8 && w.abs() <= 14.5 {
                        if let Some(col_idx) = google_wordmark_pixel(-w, ay - 34.7, 0.62) {
                            return google_color_lamp(col_idx);
                        }
                    }
                    // Clean white curved parapet fascia rimmed with subtle architectural coves
                    if d_hub <= 0.0 {
                        if ay >= 39.50 || ay <= 34.28 {
                            return if d_hub > -0.28 { ICE_COVE } else { CHROME };
                        }
                        return WHITE_WALL;
                    }
                }
                if d_hub < -1.0 && ay >= 35.5 && ay <= 39.2 && line_at(cu, 9.0, 0.0, 0.75, s) && line_at(w, 9.0, 0.0, 0.75, s) {
                    return WARM_TIMBER;
                }
                return 0;
            }

            let fy = (ay - 22.0).rem_euclid(4.5);
            if fy < 0.55 {
                if d_hub > -0.35 {
                    return WHITE_WALL;
                }
                if d_hub > -1.6 {
                    return TRAVERTINE;
                }
                return kind(CONCRETE, grey(6));
            }
            if d_hub > -0.25 && d_hub <= 0.55 {
                if fy >= 0.55 && fy <= 1.25 {
                    let bay = ((cu + w) * 0.25).rem_euclid(4.0);
                    if fy <= 0.95 && bay < 1.3 {
                        return LEAF_LIGHT;
                    }
                    if (fy - 1.2).abs() <= 0.12 {
                        return CHROME;
                    }
                    return GLASS_CLEAR;
                }
                let along = if cu.abs() > w.abs() { w } else { cu };
                if line_at(along, 3.6, 0.0, 0.35, s) {
                    let fin_idx = ((along / 3.6).round() as i32).rem_euclid(12);
                    if fin_idx < 4 && (ay - 22.0) >= 4.5 && (ay - 22.0) < 12.0 {
                        return if d_hub > 0.28 { google_color_lamp_soft(fin_idx as u8) } else { google_color_metal(fin_idx as u8) };
                    }
                    return WHITE_WALL;
                }
                return 0;
            }
            if d_hub <= -0.8 && d_hub > -1.8 {
                if line_at(cu, 9.0, 0.0, 0.8, s) && line_at(w, 9.0, 0.0, 0.8, s) {
                    return WARM_TIMBER;
                }
                if fy >= 3.85 && fy < 4.35 {
                    return if d_hub < -1.35 { WARM_COVE } else { GLASS_SKY };
                }
                return GLASS_SKY;
            }
            if d_hub <= -1.8 {
                if sd_rounded_box(cu, w, 6.0, 5.5, 1.5) <= 0.0 {
                    return if fy < 0.7 || fy > 3.9 { CHROME } else { PLAZA_DARK };
                }
                if line_at(cu, 9.0, 0.0, 0.75, s) && line_at(w, 9.0, 0.0, 0.75, s) {
                    return WARM_TIMBER;
                }
                if fy >= 4.15 {
                    return if line_at(w, 4.5, 0.0, 0.5, s) { WARM_COVE } else { WHITE_WALL };
                }
                return 0;
            }
        }
    }

    // 5B. NORTH & SOUTH TERRACED BIOPHILIC OFFICE WINGS WITH CONTINUOUS SWEEPING CANOPIES
    if (-43.0..=51.0).contains(&u) && w.abs() >= 15.0 && w.abs() <= 64.5 && ay <= 26.5 {
        let aw = w.abs();
        let wc = aw - 38.5;
        let uc = u - 4.0;
        let canopy_y = wing_canopy_y(uc, aw);
        let d_wing = sd_rounded_box(uc, wc, 44.0, 21.5, 7.5);
        let d_canopy = sd_rounded_box(uc, wc, 46.5, 24.5, 9.0);

        if d_canopy <= 0.0 && ay >= canopy_y - 1.15 && ay <= canopy_y + 0.55 {
            let scale_phase = (uc / 6.0).rem_euclid(1.0);
            if d_canopy > -0.9 {
                if (ay - (canopy_y - 0.32)).abs() <= 0.22 {
                    return WARM_COVE;
                }
                return CHROME;
            }
            if scale_phase < 0.13 && ay >= canopy_y - 0.50 {
                return WARM_COVE;
            }
            if line_at(uc, 6.0, 0.0, 0.50, s) || line_at(wc, 10.0, 0.0, 0.40, s) {
                return CHROME;
            }
            return if ay >= canopy_y - 0.22 { GLASS_SOLAR } else { WARM_TIMBER };
        }

        let wing_top = if aw <= 42.0 && uc.abs() <= 32.0 { 18.0 } else { 13.5 };

        if d_wing <= 0.2 && ay >= wing_top && ay < canopy_y - 1.15 {
            if line_at(uc, 12.0, 0.0, 0.65, s) && line_at(wc, 12.0, 0.0, 0.65, s) {
                return WARM_TIMBER;
            }
            if d_wing > -1.4 && ay <= wing_top + 1.1 {
                if ay <= wing_top + 0.75 && d_wing < -0.35 {
                    return LEAF_LIGHT;
                }
                if (ay - (wing_top + 1.05)).abs() <= 0.14 && d_wing > -0.35 {
                    return CHROME;
                }
                if d_wing > -0.35 {
                    return GLASS_CLEAR;
                }
            }
            return 0;
        }

        if d_wing <= 0.7 && ay < wing_top {
            let floor_idx = (ay / 4.5).floor() as i32;
            let fy = ay - floor_idx as f32 * 4.5;

            if floor_idx == 0 && w < 0.0 && aw <= 23.0 && (-26.0..=26.0).contains(&u) {
                if aw <= 17.6 {
                    if fy < 0.35 || fy > 4.2 {
                        return CHROME;
                    }
                    if line_at(u, 4.5, 0.0, 0.25, s) {
                        return DARK_STEEL;
                    }
                    return GLASS_CLEAR;
                }
                if aw >= 18.8 && aw <= 22.2 && fy >= 0.2 && fy <= 3.6 {
                    let rack_u = (u + 26.0).rem_euclid(3.2);
                    if rack_u >= 0.6 && rack_u <= 2.3 {
                        let rack_id = ((u + 26.0) / 3.2).floor() as i32;
                        if aw <= 19.3 && (rack_u - 1.45).abs() <= 0.22 && fy >= 0.6 && fy <= 3.2 {
                            return match rack_id.rem_euclid(3) {
                                0 => NEON_SKY,
                                1 => NEON_SAPPHIRE,
                                _ => NEON_VIOLET,
                            };
                        }
                        return OBSIDIAN;
                    }
                }
            }

            if fy < 0.48 && d_wing <= 0.6 {
                return if d_wing > -0.3 { WHITE_WALL } else { kind(CONCRETE, grey(5)) };
            }

            if d_wing > -0.3 && d_wing <= 0.65 {
                if fy >= 0.48 && fy <= 1.22 {
                    let planter = ((uc + wc) * 0.22).rem_euclid(3.5) < 1.2;
                    if planter && fy <= 0.92 {
                        return if floor_idx % 2 == 0 { LEAF_LIGHT } else { LEAF_OLIVE };
                    }
                    if (fy - 1.15).abs() <= 0.12 {
                        return CHROME;
                    }
                    return GLASS_CLEAR;
                }
                let along = if uc.abs() > wc.abs() { wc } else { uc };
                if line_at(along, 4.0, 0.0, 0.35, s) {
                    let slot = ((along / 4.0).round() as i32).rem_euclid(10);
                    if slot < 4 && floor_idx >= 1 && floor_idx <= 2 {
                        return if d_wing > 0.35 { google_color_lamp_soft(slot as u8) } else { google_color_metal(slot as u8) };
                    }
                    return WHITE_WALL;
                }
                return 0;
            }

            if d_wing <= -0.3 && d_wing > -1.5 {
                if line_at(uc, 8.0, 0.0, 0.5, s) && (aw > 59.0 || uc.abs() > 41.5) {
                    return TITANIUM;
                }
                if fy >= 3.85 && fy < 4.35 && d_wing < -0.95 {
                    return WARM_COVE;
                }
                return GLASS_SKY;
            }

            if d_wing <= -1.5 {
                if line_at(uc, 10.0, 0.0, 0.7, s) && line_at(wc, 10.0, 0.0, 0.7, s) {
                    return WARM_TIMBER;
                }
                if fy >= 4.2 {
                    return WHITE_WALL;
                }
                return 0;
            }
        }
    }

    // ── 6. WALK-IN SUNLIT GRAND CATHEDRAL ATRIUM ──
    if (-42.5..=46.5).contains(&u) && w.abs() <= 16.5 && ay <= 22.8 {
        let arch_y = 21.8 - (w / 16.5).powi(2) * 2.2 + (u * 0.14).cos() * 0.45;
        if ay >= arch_y - 0.55 && ay <= arch_y + 0.45 {
            if line_at(u, 6.0, 0.0, 0.6, s) || w.abs() <= 0.45 {
                return if w.abs() <= 0.35 && ay < arch_y { WARM_COVE } else { WARM_TIMBER };
            }
            if line_at(u + w * 1.2, 6.0, 0.0, 0.35, s) || line_at(u - w * 1.2, 6.0, 0.0, 0.35, s) {
                return CHROME;
            }
            return GLASS_CLEAR;
        }

        if (u + 41.8).abs() <= 0.65 || (u - 45.8).abs() <= 0.65 {
            if w.abs() <= 9.5 && ay < 10.5 {
                if ay >= 10.0 && ay < 10.5 {
                    return if (u + 41.8).abs() <= 0.28 || (u - 45.8).abs() <= 0.28 { ICE_COVE } else { CHROME };
                }
                if (w.abs() - 9.3).abs() <= 0.3 {
                    return CHROME;
                }
                return 0;
            }
            if ay < arch_y - 0.4 {
                if line_at(w, 3.2, 0.0, 0.28, s) || line_at(ay, 4.5, 0.0, 0.32, s) {
                    return CHROME;
                }
                return GLASS_CLEAR;
            }
        }

        if (-36.0..=36.0).contains(&u) && ay < arch_y - 0.3 {
            let local_u = (u + 36.0).rem_euclid(12.0) - 6.0;
            let stem_w = w.abs() - 13.2;
            if ay < 11.0 {
                if local_u.hypot(stem_w) <= 0.65 {
                    return WARM_TIMBER;
                }
            } else {
                let t = ((ay - 11.0) / 9.5).clamp(0.0, 1.0);
                for &(du_dir, dw_dir) in &[(-2.8_f32, 0.0_f32), (2.8, 0.0), (0.0, -2.6), (0.0, 2.2)] {
                    if (local_u - du_dir * t).hypot(stem_w - dw_dir * t) <= 0.45 {
                        return WARM_TIMBER;
                    }
                }
            }
        }

        for &(bridge_u, bridge_y, bridge_hw, col_idx) in &[
            (-14.0_f32, 7.5_f32, 3.2_f32, 0u8),
            (18.0, 7.5, 3.2, 2),
            (2.0, 14.5, 3.6, 3),
        ] {
            if (u - bridge_u).abs() <= bridge_hw && ay >= bridge_y - 0.5 && ay <= bridge_y + 1.2 {
                if ay < bridge_y {
                    if (u - bridge_u).abs() >= bridge_hw - 0.35 && ay >= bridge_y - 0.28 {
                        return google_color_lamp_soft(col_idx);
                    }
                    return WARM_TIMBER;
                }
                if (u - bridge_u).abs() >= bridge_hw - 0.25 {
                    return if ay >= bridge_y + 1.0 { CHROME } else { GLASS_CLEAR };
                }
            }
        }

        if (-28.5..=-14.0).contains(&u) && (8.4..=12.2).contains(&w) && ay <= 8.8 {
            let progress = ((u + 28.5) / 14.5).clamp(0.0, 1.0);
            let stair_y = (progress * 30.0).floor() * 0.25;
            if ay <= stair_y && ay >= stair_y - 0.8 {
                return if ay >= stair_y - 0.22 { WARM_TIMBER } else { WHITE_WALL };
            }
            if (w - 8.55).abs() <= 0.18 && ay > stair_y && ay <= stair_y + 1.05 {
                return if ay >= stair_y + 0.9 { CHROME } else { GLASS_CLEAR };
            }
        }

        if (2.0..=14.0).contains(&u) && (11.5..=15.2).contains(&w) && ay <= 3.5 {
            if (11.5..=12.6).contains(&w) && ay <= 1.05 {
                return if ay >= 0.88 { WHITE_WALL } else { WARM_TIMBER };
            }
            if w >= 14.4 && ay <= 3.2 {
                if (1.4..=2.5).contains(&ay) && (3.5..=12.5).contains(&u) {
                    return WARM_COVE;
                }
                return WARM_TIMBER;
            }
            if ay >= 3.1 && ay <= 3.45 {
                return WARM_TIMBER;
            }
        }

        for &(tu, col_idx) in &[(-6.0_f32, 0u8), (6.0, 1), (28.0, 3)] {
            let du = u - tu;
            let dw = w + 10.5;
            if du.hypot(dw) <= 1.3 && ay <= 3.6 {
                if ay < 0.9 {
                    return OBSIDIAN;
                }
                if du.hypot(dw) <= 0.45 && ay <= 3.2 {
                    return google_color_lamp_soft(col_idx);
                }
                if du.hypot(dw) <= 0.72 && ay <= 3.4 {
                    return GLASS_CLEAR;
                }
            }
        }

        for &(tu, tw, seed) in &[(-26.0_f32, -8.5_f32, 71i32), (28.0, 8.5, 79)] {
            let du = u - tu;
            let dw = w - tw;
            if du.hypot(dw) <= 4.5 && ay <= 9.8 {
                if ay < 0.65 && du.hypot(dw) <= 2.4 {
                    return if du.hypot(dw) >= 1.95 { WHITE_WALL } else { LAWN };
                }
                let tree = courtyard_tree(du, ay - 0.5, dw, 2.7, 3.2, 5.0, seed);
                if tree != 0 {
                    return tree;
                }
            }
        }
    }

    0
}

// ═════════════════════════════════════════════════════════════════════════════
// LANDMARK 21: THE GEMINI NEON MONUMENT — Monument to Gemini Neon (XHigh)
// ═════════════════════════════════════════════════════════════════════════════

/// Local frame: centered on the dramatic Pier 30–32 eastern bayfront prow (`u_pier = +76 m`).
/// `u`: -46..+44 m (`u_pier = +30..+120 m`), `w`: -94..+94 m, `y`: -1.8..+118 m.
pub const fn gemini_monument_reach() -> [f32; 6] {
    [-46.0, -1.8, -94.0, 44.0, 118.0, 94.0]
}

pub fn gemini_monument_owns(u: f32, _y: f32, w: f32) -> bool {
    (-46.0..=44.0).contains(&u) && w.abs() <= 92.0
}

pub fn gemini_monument_erase_poles(u: f32, w: f32) -> bool {
    (-46.0..=44.0).contains(&u) && w.abs() <= 93.0
}

/// Electric Gemini Azure-Sky animated upward pulse climbing the soaring star (`y = 26..111 m`),
/// keeping the cathedral arches crisp chrome below `26 m`, and crowned by a blazing 7.5x HDR apex beacon.
pub const fn gemini_monument_night() -> [f32; 12] {
    [26.0, 111.0, 27.0, 7.5, 0.24, 0.64, 1.0, 1.05, 5.5, 6.5, 0.0, 0.0]
}

#[inline]
fn gemini_star_metric(du: f32, dy: f32, dw: f32, au: f32, ay_up: f32, ay_dn: f32, aw: f32) -> f32 {
    let ay = if dy >= 0.0 { ay_up } else { ay_dn };
    const P: f32 = 0.56;
    (du.abs() / au).powf(P) + (dy.abs() / ay).powf(P) + (dw.abs() / aw).powf(P)
}

#[inline]
fn gemini_neon_gradient(t_height: f32, is_core: bool) -> Kind {
    if is_core && t_height > 0.78 {
        return NEON_WHITE;
    }
    if t_height > 0.84 {
        NEON_ICE
    } else if t_height > 0.62 {
        NEON_SKY
    } else if t_height > 0.42 {
        NEON_AZURE
    } else if t_height > 0.24 {
        NEON_SAPPHIRE
    } else if t_height > 0.11 {
        NEON_INDIGO
    } else {
        NEON_VIOLET
    }
}

fn orbital_ring(
    u: f32,
    y: f32,
    w: f32,
    y_c: f32,
    radius: f32,
    tilt_x: f32,
    yaw_z: f32,
    tube_r: f32,
    s: f32,
    frame_kind: Kind,
    neon_kind: Kind,
    with_google_nodes: bool,
) -> Kind {
    let dy = y - y_c;
    let (sy, cy) = yaw_z.sin_cos();
    let u1 = u * cy + w * sy;
    let w1 = -u * sy + w * cy;

    let (st, ct) = tilt_x.sin_cos();
    let w2 = w1 * ct + dy * st;
    let y2 = -w1 * st + dy * ct;

    let r_plane = u1.hypot(w2);
    let dr = r_plane - radius;
    let eff_r = tube_r.max(s * 0.62);

    if with_google_nodes {
        for (idx, target_ang) in [0.45_f32, 2.02, -2.69, -1.12].into_iter().enumerate() {
            let gu = radius * target_ang.cos();
            let gw = radius * target_ang.sin();
            let l1 = (u1 - gu).abs() + (w2 - gw).abs() + y2.abs();
            if l1 <= 2.45f32.max(s * 1.15) {
                if l1 >= 1.85 {
                    return CHROME;
                }
                return google_color_lamp(idx as u8);
            }
        }
    }

    let d_tube = dr.hypot(y2);
    if d_tube <= eff_r {
        if dr < -eff_r * 0.10 || y2.abs() <= eff_r * 0.36 {
            return if dr < -eff_r * 0.45 && y2.abs() <= eff_r * 0.25 { NEON_ICE } else { neon_kind };
        }
        return frame_kind;
    }
    0
}

#[inline]
fn in_reflecting_pool(u: f32, w: f32) -> bool {
    let west_pool = (-43.5..=-23.2).contains(&u) && w.abs() <= 13.5 && w.abs() >= 3.4;
    let r = u.hypot(w);
    let moat = (22.0..=28.5).contains(&r) && u.abs() > 4.6 && w.abs() > 4.6;
    west_pool || moat
}

pub fn gemini_monument(u: f32, y: f32, w: f32, s: f32) -> Kind {
    if !(-46.0..=42.5).contains(&u) || w.abs() > 84.5 || y < -1.6 || y > 116.0 {
        return 0;
    }

    let r = u.hypot(w);

    // ── 1. Raised Travertine Terrace, Mirror Reflecting Pool & Bay Point Overlook ──
    if y < DECK_Y {
        if in_reflecting_pool(u, w) {
            let on_west_edge = (-43.5..=-23.2).contains(&u)
                && ((u + 43.5).abs() < 0.45
                    || (u + 23.2).abs() < 0.45
                    || (w.abs() - 13.5).abs() < 0.45
                    || (w.abs() - 3.4).abs() < 0.45);
            let on_moat_edge = (22.0..=28.5).contains(&r)
                && ((r - 22.0).abs() < 0.45 || (r - 28.5).abs() < 0.45);
            if y >= DECK_Y - 0.10 {
                return if on_west_edge || on_moat_edge { CHROME } else { 0 };
            }
            if y >= DECK_Y - 0.42 {
                if on_west_edge || on_moat_edge {
                    return NEON_SKY;
                }
                return POOL_WATER;
            }
            if y >= -0.40 {
                return OBSIDIAN;
            }
            return 0;
        }

        if y >= DECK_Y - 0.30 {
            if u <= -21.5 && w.abs() <= 0.42f32.max(s * 0.5) {
                return NEON_SKY;
            }
            if r >= 28.5 && r <= 39.0 {
                let ang = w.atan2(u);
                if ((ang * 4.0 / std::f32::consts::PI).rem_euclid(1.0) - 0.5).abs() < 0.028 {
                    return NEON_ICE;
                }
            }
            if (-38.0..=22.0).contains(&u) && (46.0..=72.0).contains(&w.abs()) {
                let d_lawn = sd_rounded_box(u + 8.0, w.abs() - 59.0, 29.0, 12.5, 5.0);
                if d_lawn <= 0.0 {
                    return if d_lawn > -0.45 { WHITE_WALL } else { LAWN };
                }
            }
        }
        return pier_promenade_deck(u, y, w, s, false, true);
    }

    if (w.abs() >= 82.4 || u >= 38.4) && y <= DECK_Y + 1.3 {
        let rail = pier_promenade_deck(u, y, w, s, false, true);
        if rail != 0 {
            return rail;
        }
    }

    let ay = y - DECK_Y;

    // ── 2. Six Sculptural Prismatic Neon Light Pylons ──
    for &pu in &[-40.5_f32, -32.5, -24.5] {
        for &pw in &[-16.5_f32, 16.5] {
            let du = u - pu;
            let dw = w - pw;
            if du.abs() <= 1.0 && dw.abs() <= 1.0 && ay <= 9.4 {
                let taper = (1.0 - ay / 14.5).clamp(0.45, 1.0);
                if du.abs() <= 0.44 * taper && dw.abs() <= 0.85 * taper {
                    if dw.abs() <= 0.25 && ay >= 0.8 && ay <= 8.8 {
                        return gemini_neon_gradient((ay - 0.8) / 8.0, true);
                    }
                    return if ay < 0.8 { OBSIDIAN } else { CHROME };
                }
            }
        }
    }

    // Organic Multi-Lobe California Coastal Live Oaks
    for &(tu, tw, seed) in &[
        (-30.0_f32, -56.0_f32, 83i32),
        (-30.0, 56.0, 89),
        (-8.0, -61.0, 97),
        (-8.0, 61.0, 101),
        (14.0, -56.0, 107),
        (14.0, 56.0, 109),
    ] {
        let du = u - tu;
        let dw = w - tw;
        if du.hypot(dw) <= 6.2 && ay <= 11.5 {
            let tree = courtyard_tree(du, ay, dw, 3.0, 4.3, 5.8, seed);
            if tree != 0 {
                return tree;
            }
        }
    }

    // ── 3. Stepped Octagonal Star Plinth, Unobstructed "GEMINI / NEON" Tablet & Glowing Oculus ──
    let oct = u.abs().max(w.abs()).max((u.abs() + w.abs()) * std::f32::consts::FRAC_1_SQRT_2);
    if oct <= 22.2 && ay <= 5.6 {
        if (-21.8..=-19.8).contains(&u) && w.abs() <= 9.2 && ay <= 4.3 {
            if u <= -21.2 && ay >= 0.2 && ay <= 4.15 {
                if ay >= 2.30 && ay <= 3.82 && text_pixel(&GEMINI_GLYPHS, w, ay - 2.34, 0.20) {
                    return NEON_WHITE;
                }
                if ay >= 0.70 && ay <= 2.02 && text_pixel(&NEON_GLYPHS, w, ay - 0.74, 0.175) {
                    return NEON_SKY;
                }
                if (w.abs() - 8.9).abs() <= 0.24 || (ay - 4.02).abs() <= 0.18 || (ay - 0.34).abs() <= 0.18 {
                    return CHROME;
                }
                if (ay - 2.15).abs() <= 0.10 && w.abs() <= 6.0 {
                    return NEON_VIOLET;
                }
                return OBSIDIAN;
            }
            if ay >= 4.05 {
                return CHROME;
            }
            return OBSIDIAN;
        }

        if ay < 4.0 {
            let step_idx = (ay / 0.25).floor();
            let deck_oct = 21.2 - step_idx * 0.32;
            if oct <= deck_oct {
                // Hollow deep interior inside the plinth below the deck slab to keep bricks compact
                if oct < 13.5 && ay < 3.4 {
                    return 0;
                }
                if (step_idx as i32) % 4 == 3 && (deck_oct - oct) <= 0.26 {
                    return NEON_SKY;
                }
                if ay >= 3.72 && oct <= 16.2 {
                    if r <= 6.4 {
                        if r <= 1.5 {
                            return NEON_WHITE;
                        }
                        if (r - 2.7).abs() <= 0.35 {
                            return NEON_SKY;
                        }
                        if (r - 4.3).abs() <= 0.35 {
                            return NEON_SAPPHIRE;
                        }
                        if (r - 5.9).abs() <= 0.35 {
                            return NEON_VIOLET;
                        }
                        if u.abs() <= 0.28 || w.abs() <= 0.28 {
                            return NEON_ICE;
                        }
                        return OBSIDIAN;
                    }
                    if oct >= 15.5 {
                        return CHROME;
                    }
                    return if line_at(u, 3.0, 0.0, 0.14, s) || line_at(w, 3.0, 0.0, 0.14, s) {
                        TRAVERTINE_ALT
                    } else {
                        TRAVERTINE
                    };
                }
                return if (step_idx as i32) % 2 == 0 { TRAVERTINE } else { TRAVERTINE_ALT };
            }
        }
        if ay >= 4.0 && ay <= 5.15 && (oct - 15.8).abs() <= 0.28 {
            let is_open_entry = (u >= 0.0 && w.abs() <= 4.2) || (u.abs() <= 4.2) || (u < -12.0 && w.abs() > 9.4);
            if !is_open_entry {
                return if ay >= 4.95 { CHROME } else { GLASS_CLEAR };
            }
        }
    }

    // ── 4. Four Sweeping Liquid-Chrome Cathedral Buttress Arches & Structural Cradle Ring ──
    if ay >= 3.8 && ay <= 27.5 && r >= 1.2 && r <= 17.0 {
        if (ay - 24.5).abs() <= 0.95f32.max(s * 0.6) {
            if (r - 4.4).abs() <= 0.85f32.max(s * 0.6) {
                return if (ay - 24.5).abs() <= 0.30 { NEON_SKY } else { CHROME };
            }
            let au = u.abs();
            let aw = w.abs();
            let diag_perp = (au - aw).abs() * std::f32::consts::FRAC_1_SQRT_2;
            if r <= 4.8 && diag_perp <= 0.55f32.max(s * 0.55) {
                return CHROME;
            }
        }

        let t = ((ay - 4.0) / 20.5).clamp(0.0, 1.0);
        if ay <= 25.0 {
            let arch_r = 14.2 * (1.0 - t).powf(0.72) + 4.4 * t;
            let arch_half = (1.35 - 0.45 * t).max(0.78f32.max(s * 0.62));
            let au = u.abs();
            let aw = w.abs();
            let diag_along = (au + aw) * std::f32::consts::FRAC_1_SQRT_2;
            let diag_perp = (au - aw).abs() * std::f32::consts::FRAC_1_SQRT_2;
            if (diag_along - arch_r).abs() <= arch_half && diag_perp <= arch_half * 0.82 {
                if diag_along < arch_r - arch_half * 0.32 && diag_perp <= arch_half * 0.34 {
                    return gemini_neon_gradient(t * 0.48, false);
                }
                if diag_along > arch_r + arch_half * 0.45 {
                    return DARK_STEEL;
                }
                return CHROME;
            }
        }
    }

    // ── 5. THE SOARING 3D FACETED GEMINI NEON 4-POINTED SPARKLE MONOLITH ──
    const STAR_YC: f32 = 60.0;
    const STAR_AU: f32 = 23.5;
    const STAR_AW: f32 = 31.5;
    const STAR_AY_UP: f32 = 50.5;
    const STAR_AY_DN: f32 = 42.0;

    if ay >= 17.5 && ay <= 111.5 && u.abs() <= STAR_AU + 1.2 && w.abs() <= STAR_AW + 1.2 {
        let dy = ay - STAR_YC;
        let m = gemini_star_metric(u, dy, w, STAR_AU, STAR_AY_UP, STAR_AY_DN, STAR_AW);
        let m_limit = 1.0 + (s * 0.045).min(0.07);
        if m <= m_limit {
            let t_h = ((ay - 18.0) / 92.5).clamp(0.0, 1.0);
            let shell_t = (m_limit - m).max(0.0);

            let inner_hollow_cut = 0.62 - (s * 0.08).min(0.18);
            if m < inner_hollow_cut && s <= 0.45 {
                if r <= 1.2 {
                    return NEON_WHITE;
                }
                return 0;
            }

            let tip_y = dy.abs() / (if dy >= 0.0 { STAR_AY_UP } else { STAR_AY_DN });
            let tip_w = w.abs() / STAR_AW;
            let tip_u = u.abs() / STAR_AU;
            if tip_y > 0.86 || tip_w > 0.84 || tip_u > 0.84 {
                return if tip_y > 0.89 && dy > 0.0 {
                    NEON_WHITE
                } else {
                    gemini_neon_gradient(t_h.max(0.68), true)
                };
            }

            let rib_w = 0.62f32.max(s * 0.72);
            let on_u_spine = u.abs() <= rib_w;
            let on_w_spine = w.abs() <= rib_w;
            let on_eq_spine = dy.abs() <= rib_w;
            let on_diag_seam = ((u.abs() / STAR_AU) - (w.abs() / STAR_AW)).abs() <= 0.032f32.max(s * 0.025);
            let neon_w = rib_w + 0.82f32.max(s * 0.65);
            let on_neon_rib = u.abs() <= neon_w || w.abs() <= neon_w || dy.abs() <= neon_w;

            if shell_t <= 0.085f32.max(s * 0.06) {
                if on_u_spine || on_w_spine || on_eq_spine {
                    if (u.abs() <= rib_w * 0.38 && (w.abs() > 2.0 || dy.abs() > 2.0))
                        || (w.abs() <= rib_w * 0.38 && (u.abs() > 2.0 || dy.abs() > 2.0))
                    {
                        return gemini_neon_gradient(t_h, true);
                    }
                    return CHROME;
                }
                if on_neon_rib || on_diag_seam {
                    return gemini_neon_gradient(t_h, false);
                }
                if line_at(dy, 6.5, 0.0, 0.32, s) {
                    return TITANIUM;
                }
                return if t_h > 0.70 {
                    GLASS_GEMINI_TOP
                } else if t_h > 0.42 {
                    GLASS_GEMINI_MID
                } else if t_h > 0.20 {
                    GLASS_GEMINI_DEEP
                } else {
                    GLASS_VIOLET
                };
            }

            return gemini_neon_gradient(t_h, true);
        }
    }

    // ── 6. THE TWIN COMPANION GEMINI SPARKLE ──
    {
        let cu = u + 16.0;
        let cy = ay - 84.0;
        let cw = w + 25.0;
        if cu.abs() <= 7.5 && cw.abs() <= 10.0 && cy.abs() <= 13.5 {
            let m2 = gemini_star_metric(cu, cy, cw, 6.2, 12.0, 11.0, 8.6);
            let lim2 = 1.0 + (s * 0.07).min(0.11);
            if m2 <= lim2 {
                let t2 = ((cy + 11.0) / 23.0).clamp(0.0, 1.0);
                if (cu.abs() <= 0.35f32.max(s * 0.5) || cw.abs() <= 0.35f32.max(s * 0.5)) && m2 > 0.72 {
                    return CHROME;
                }
                return if t2 > 0.68 { NEON_WHITE } else if t2 > 0.34 { NEON_SKY } else { NEON_VIOLET };
            }
        }
    }

    // ── 7. TWIN INTERLOCKING LUMINOUS ORBITAL HALO RINGS ──
    if ay >= 24.0 && ay <= 98.0 && r <= 39.0 {
        let r1 = orbital_ring(
            u, ay, w, STAR_YC, 25.5, 0.52, 0.22, 0.88, s,
            CHROME, NEON_SKY, false,
        );
        if r1 != 0 {
            return r1;
        }
        let r2 = orbital_ring(
            u, ay, w, STAR_YC + 2.0, 34.0, -0.46, -0.34, 0.96, s,
            DARK_STEEL, NEON_VIOLET, true,
        );
        if r2 != 0 {
            return r2;
        }
    }

    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_wordmark_reads_left_to_right_with_true_four_color_order() {
        let dot = 0.62;
        let mut seen = Vec::new();
        for i in -120..=120 {
            let a = i as f32 * 0.1;
            let hit = (0..35).find_map(|j| google_wordmark_pixel(a, j as f32 * 0.15, dot));
            if let Some(c) = hit {
                if seen.last().copied() != Some(c) {
                    seen.push(c);
                }
            }
        }
        assert_eq!(seen, vec![0, 1, 2, 0, 3, 1], "Google letter color sequence must be Blue-Red-Yellow-Blue-Green-Red");
    }

    #[test]
    fn google_bayfront_atrium_and_glowing_logos_verified() {
        for iu in -67..=73 {
            let u = iu as f32;
            assert_ne!(google_bayfront(u, DECK_Y - 0.15, 0.0, 0.2), 0, "missing raised plaza deck at u={u}");
            for dy in [0.4, 1.5, 3.0, 5.5] {
                if (-58.5..=-54.0).contains(&u) {
                    continue;
                }
                assert_eq!(google_bayfront(u, DECK_Y + dy, 0.0, 0.2), 0, "blocked atrium walkway at u={u}, dy={dy}");
            }
        }
        // Arrival 3D Google sign uses tone-5 backlit LAMP on front & back faces with metal channel returns;
        // rooftop West/East Google logos use tone-5 backlit LAMP on their proud front faces.
        for depth_u in [-56.9, -55.5] {
            let left_blue = (-120..=-85).any(|iw| (15..=55).any(|iy| google_bayfront(depth_u, DECK_Y + iy as f32 * 0.1, iw as f32 * 0.1, 0.2) == G_BLUE_LAMP));
            let right_red = (85..=120).any(|iw| (15..=45).any(|iy| google_bayfront(depth_u, DECK_Y + iy as f32 * 0.1, iw as f32 * 0.1, 0.2) == G_RED_LAMP));
            assert!(left_blue && right_red, "Arrival 3D Google sign must glow tone-5 LAMP on face u={depth_u}");
        }
        let return_blue = (-120..=-85).any(|iw| (15..=55).any(|iy| google_bayfront(-56.2, DECK_Y + iy as f32 * 0.1, iw as f32 * 0.1, 0.2) == G_BLUE_METAL));
        assert!(return_blue, "Arrival 3D Google sign must have polished metal channel returns at u=-56.2");
        let west_roof_glow = (-120..=-85).any(|iw| (348..=392).any(|iy| google_bayfront(-17.85, DECK_Y + iy as f32 * 0.1, iw as f32 * 0.1, 0.2) == G_BLUE_LAMP));
        let east_roof_glow = (85..=120).any(|iw| (348..=392).any(|iy| google_bayfront(35.85, DECK_Y + iy as f32 * 0.1, iw as f32 * 0.1, 0.2) == G_BLUE_LAMP));
        assert!(west_roof_glow, "West rooftop Google logo must glow tone-5 LAMP on outer face");
        assert!(east_roof_glow, "East rooftop Google logo must glow tone-5 LAMP on outer face");

        let mut prev_y = wing_canopy_y(0.0, 16.0);
        for iaw in 17..=62 {
            let cur = wing_canopy_y(0.0, iaw as f32);
            assert!((cur - prev_y).abs() < 0.5, "wing canopy must sweep smoothly across w={iaw}");
            prev_y = cur;
        }
    }

    #[test]
    fn gemini_monument_has_walk_through_archway_raised_reflecting_pool_unobstructed_tablet_and_110m_star() {
        assert_eq!(gemini_monument(0.0, DECK_Y + 3.85, 0.0, 0.2), NEON_WHITE, "glowing Neon Oculus at deck center");
        for dy in [4.6, 8.0, 12.0, 16.5] {
            assert_eq!(gemini_monument(0.0, DECK_Y + dy, 0.0, 0.2), 0, "archway must stay open at dy={dy}");
        }
        assert_ne!(gemini_monument(3.1, DECK_Y + 24.5, 3.1, 0.2), 0, "cradle collar must unite arches with star");
        assert_ne!(gemini_monument(0.0, DECK_Y + 19.0, 0.0, 0.2), 0, "lower star point");
        assert_eq!(gemini_monument(0.0, DECK_Y + 109.5, 0.0, 0.2), NEON_WHITE, "blazing white apex");
        assert_ne!(gemini_monument(0.0, DECK_Y + 60.0, 29.5, 0.2), 0, "north/south star wing");
        assert_eq!(gemini_monument(0.0, DECK_Y + 85.0, 20.5, 0.2), 0, "astroid cusp must stay concave & open");
        assert_eq!(material(gemini_monument(-32.0, 0.25, 7.0, 0.2)), WATER);
        assert_eq!(gemini_monument(-32.0, DECK_Y + 0.1, 7.0, 0.2), 0, "reflecting pool surface open to sky");
        let gemini_lit = (-40..=40).filter(|&iw| gemini_monument(-21.4, DECK_Y + 3.0, iw as f32 * 0.2, 0.2) == NEON_WHITE).count();
        let neon_lit = (-30..=30).filter(|&iw| gemini_monument(-21.4, DECK_Y + 1.3, iw as f32 * 0.2, 0.2) == NEON_SKY).count();
        assert!(gemini_lit >= 10, "GEMINI inscription should glow white-ice, got {gemini_lit}");
        assert!(neon_lit >= 6, "NEON inscription should glow sky-blue, got {neon_lit}");
        assert_eq!(gemini_monument(-22.2, DECK_Y + 2.0, 0.0, 0.2), 0, "air in front of GEMINI tablet must be clear");
        for s in [0.4_f32, 0.8, 1.6] {
            assert_ne!(gemini_monument(0.0, DECK_Y + 106.0, 0.0, s), 0, "star apex must survive at step {s} m");
            assert_ne!(gemini_monument(0.0, DECK_Y + 60.0, 28.5, s), 0, "star wing must survive at step {s} m");
        }
    }
}
