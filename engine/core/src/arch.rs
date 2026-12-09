//! Shared 10 cm architectural grammar for Victorian and classical San Francisco facades.
//!
//! Used by both `bay.rs` (every residential building across all 155 squares) and `heroes.rs`
//! (the Painted Ladies and Victorian landmarks) so raising architectural detail raises the
//! quality floor city-wide with one owner per molding, window, and trim rule.

use crate::hash::hash;
use crate::kinds::*;
use crate::tree::Kind;

/// Five-tone heritage Victorian facade palette derived from a building's body and trim or
/// authored directly for named landmarks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VictorianPalette {
    /// Main siding / clapboard / shingle wall.
    pub body: Kind,
    /// Primary moldings, cornices, window casings, columns, and balustrades.
    pub trim: Kind,
    /// Contrasting heritage color for friezes, spandrel panels, gable insets, and porch risers.
    pub accent: Kind,
    /// Window sash & muntin tone (contrasting bronze/espresso/charcoal or crisp cream).
    pub sash: Kind,
    /// Ornamental highlight (gilded ochre capitals, corbel drops, sunbursts, finial tips).
    pub highlight: Kind,
}

impl VictorianPalette {
    /// Build a custom 5-tone heritage Victorian palette directly from palette colour indices.
    #[inline]
    pub const fn new(body_c: u8, trim_c: u8, accent_c: u8, sash_c: u8, highlight_c: u8) -> Self {
        Self {
            body: kind(PLASTER, body_c),
            trim: kind(PLASTER, trim_c),
            accent: kind(PLASTER, accent_c),
            sash: kind(WOOD, sash_c),
            highlight: kind(PLASTER, highlight_c),
        }
    }

    /// Deterministically derive a tasteful, muted heritage Victorian 5-tone palette from any
    /// surveyed SF building's `wall`, `trim`, and `seed` (`bay.rs`).
    #[inline]
    pub fn from_building(wall: Kind, trim: Kind, seed: u32) -> Self {
        let trim_clean = kind(PLASTER, ((trim >> 8) as u8).max(WHITE));
        let wc = (wall >> 8) as u8;
        let (accent_c, sash_c, hi_c) = if wc < 16 {
            // Neutral / cream / white / grey walls: pair with classic SF heritage accents.
            match seed % 6 {
                0 => (colour(7, 8), grey(12), colour(3, 2)),  // dusty sage + espresso sash + antique brass
                1 => (colour(15, 8), grey(12), colour(3, 7)), // slate blue + espresso sash + warm buff
                2 => (colour(1, 8), grey(11), colour(3, 2)),  // muted terracotta + charcoal + antique brass
                3 => (colour(3, 8), grey(12), colour(3, 2)),  // warm olive-taupe + dark sash + antique brass
                4 => (colour(0, 8), grey(12), colour(3, 1)),  // dusty oxblood + espresso + warm cream
                _ => (colour(16, 8), grey(11), colour(3, 0)), // muted periwinkle-slate + charcoal + ivory
            }
        } else {
            let hue = (wc - 16) / 10;
            let tone = (wc - 16) % 10;
            // Choose an analogous deeper tone or tasteful heritage complement without neon saturation.
            let acc = match hue {
                0..=2 => match seed % 3 {
                    // Warm terracotta / rose / rust bodies
                    0 => colour(hue, 9),
                    1 => colour(3, 8),
                    _ => colour(15, 8),
                },
                3..=4 => match seed % 3 {
                    // Butter cream / ochre / gold bodies
                    0 => colour(1, 8), // muted terracotta accent
                    1 => colour(6, 8), // heritage olive-sage
                    _ => colour(2, 9), // warm umber
                },
                5..=10 => match seed % 3 {
                    // Sage / olive / forest / teal greens
                    0 => colour(0, 8), // heritage oxblood-rose
                    1 => colour(3, 8), // warm khaki-taupe
                    _ => colour(hue, 9),
                },
                11..=15 => match seed % 3 {
                    // Powder blue / aqua / slate blue
                    0 => colour(15, 8), // deeper slate-blue
                    1 => colour(2, 8),  // warm sandstone
                    _ => colour(hue, 9),
                },
                _ => match seed % 3 {
                    // Lavender / periwinkle / plum
                    0 => colour(16, 8), // dusty slate-lavender
                    1 => colour(3, 8),  // warm taupe-gold
                    _ => colour(hue, 9),
                },
            };
            let sash = if tone == 6 || tone == 9 {
                colour(3, 0) // light cream sash on dark heritage bodies
            } else if seed % 4 == 0 {
                colour(2, 9) // warm dark bronze sash
            } else {
                grey(12) // deep charcoal-espresso sash
            };
            let hi = colour(3, 2); // refined antique brass-buff highlight (never neon yellow)
            (acc, sash, hi)
        };
        Self {
            body: wall,
            trim: trim_clean,
            accent: kind(PLASTER, accent_c),
            sash: kind(WOOD, sash_c),
            highlight: kind(PLASTER, hi_c),
        }
    }
}

/// Interior window dressing style rendered 1-2 cells behind `GLASS` for genuine 3D parallax.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InteriorStyle {
    /// Sheer pale pleated curtains framing left & right edges over shadowed room depth.
    Curtains,
    /// Lower-half ivory plantation shutters with subtle louvres (classic SF Victorian look).
    LowerShutters,
    /// Pulled warm amber/parchment roller shade in upper half of the window.
    WarmShade,
    /// Full softly pleated sheer cream/white drapery.
    SheerDrapes,
    /// Deep shadowed Victorian room interior.
    ShadowedRoom,
}

impl InteriorStyle {
    #[inline]
    pub fn for_window(seed: u32, side: u32, floor: i32, bay: i32) -> Self {
        match hash(bay + floor * 13, side as i32, seed ^ 0x51a7) % 7 {
            0 | 1 => Self::Curtains,
            2 => Self::LowerShutters,
            3 => Self::WarmShade,
            4 => Self::SheerDrapes,
            _ => Self::ShadowedRoom,
        }
    }
}

/// 3D interior backing placed 1-2 cells behind glass (`u_rel` in `[-1, 1]`, `v_rel` in `[0, 1]`).
/// Gives residential windows lived-in parallax depth (curtains, plantation shutters, pulled shades,
/// subtle warm interior rooms) instead of uniform pitch-black voids.
#[inline]
pub fn window_interior(
    style: InteriorStyle,
    seed: u32,
    floor: i32,
    bay: i32,
    u_rel: f32,
    v_rel: f32,
    shade_tint: Option<u8>,
) -> Kind {
    let dark = kind(PLASTER, grey(13));
    let room_warm = kind(PLASTER, colour(2, 9));
    let h = hash(bay + floor * 17, 19, seed ^ 0x3c91);
    match style {
        InteriorStyle::Curtains => {
            // Drapery panels hanging along both jambs, parting gently toward the center.
            let edge = 0.56 + 0.14 * (1.0 - v_rel);
            if u_rel.abs() > edge {
                let pleat = ((u_rel * 7.0).floor() as i32) & 1;
                let c = shade_tint.unwrap_or(if pleat == 0 { colour(3, 0) } else { grey(2) });
                return kind(PLASTER, c);
            }
            if v_rel < 0.24 && h % 5 == 0 && u_rel.abs() < 0.35 {
                return kind(PLASTER, colour(3, 8)); // warm interior furniture/table glow
            }
            dark
        }
        InteriorStyle::LowerShutters => {
            // Crisp painted plantation shutters across lower half of the window.
            if v_rel < 0.48 {
                let slat = ((v_rel * 16.0).floor() as i32) & 1;
                if u_rel.abs() < 0.08 {
                    return kind(PLASTER, grey(3)); // center shutter stile
                }
                return kind(PLASTER, if slat == 0 { colour(3, 0) } else { grey(2) });
            }
            // Subtle warm interior table lamp silhouette occasionally visible above shutters.
            if h % 4 == 0 && (u_rel - 0.22).abs() < 0.20 && (0.50..0.68).contains(&v_rel) {
                return kind(PLASTER, colour(3, 3));
            }
            dark
        }
        InteriorStyle::WarmShade => {
            // Pulled roller shade covering top 45%-65% of the window (e.g. 714 Steiner's warm ochre shades).
            let pull = 0.38 + (h % 3) as f32 * 0.10;
            if v_rel > pull {
                let c = shade_tint.unwrap_or_else(|| match h % 3 {
                    0 => colour(2, 2), // warm honey-ochre shade
                    1 => colour(3, 1), // warm parchment linen
                    _ => colour(2, 7), // soft warm taupe
                });
                return kind(PLASTER, if (v_rel - pull) < 0.06 { grey(3) } else { c });
            }
            dark
        }
        InteriorStyle::SheerDrapes => {
            // Soft shaded indoor drapery behind reflective glass (muted so sunlit windows never glow flat white).
            let pleat = ((u_rel * 8.0).floor() as i32) & 1;
            let c = shade_tint.unwrap_or(if pleat == 0 { grey(4) } else { grey(6) });
            kind(PLASTER, c)
        }
        InteriorStyle::ShadowedRoom => {
            if v_rel < 0.30 && h % 3 == 0 {
                room_warm
            } else {
                dark
            }
        }
    }
}

/// Subtle leaded / stained-glass transom band at the top of tall Victorian windows (`v_rel > 0.80`).
/// Keeps pure translucent jewel-toned `GLASS` (no opaque black wood blocks that alias into chunky teeth).
#[inline]
pub fn stained_transom_glass(seed: u32, u_rel: f32, _v_rel: f32) -> Kind {
    let jewel = match seed % 5 {
        0 => colour(2, 5),  // warm amber-gold glass
        1 => colour(15, 5), // deep cobalt glass
        2 => colour(0, 5),  // Victorian ruby glass
        3 => colour(8, 5),  // heritage emerald glass
        _ => colour(18, 5), // amethyst glass
    };
    let mid = match seed % 5 {
        0 => colour(3, 7),
        1 => colour(14, 8),
        2 => colour(1, 8),
        3 => colour(7, 8),
        _ => colour(17, 8),
    };
    if u_rel.abs() > 0.60 {
        kind(GLASS, jewel)
    } else {
        kind(GLASS, mid)
    }
}

/// Multi-tiered sculpted 10 cm Victorian roofline cornice with crown cap, fascia, paired corbel
/// brackets, alternating dentil teeth, bed molding, and contrasting ornamental frieze band.
///
/// Coordinates are in 10 cm cells: `dy = up - top` (`-3..=1`), `along` runs along the facade edge,
/// `far` is outward projection distance from the wall plane.
#[inline]
pub fn ornate_cornice(
    dy: i32,
    along: f32,
    far: f32,
    pal: VictorianPalette,
    seed: u32,
    size: i32,
) -> Option<Kind> {
    if !(-3..=1).contains(&dy) || far > 4.0 {
        return None;
    }
    let a = along.floor() as i32;
    let bracket_pitch = if seed % 2 == 0 { 8 } else { 6 };
    let bm = a.rem_euclid(bracket_pitch);
    let is_bracket = bm == 0 || (size == 1 && bm == 1);
    let is_dentil = if size <= 1 { a.rem_euclid(2) == 0 } else { (a >> 1).rem_euclid(2) == 0 };

    match dy {
        // Projecting crown cap overhang.
        1 => (far <= 3.7).then_some(pal.trim),
        // Main ogee fascia molding.
        0 => (far <= 3.2).then_some(pal.trim),
        // Carved corbel brackets + alternating 10 cm dentil teeth over recessed accent frieze.
        -1 => {
            if is_bracket && far <= 2.4 {
                Some(if far > 1.9 && seed % 3 == 0 { pal.highlight } else { pal.trim })
            } else if is_dentil && far <= 2.2 {
                Some(pal.trim)
            } else if far <= 1.3 {
                Some(pal.accent)
            } else {
                None
            }
        }
        // Lower bed molding rail (monotonically tapered to 1.4 cells).
        -2 => (far <= 1.4).then_some(pal.trim),
        // Ornamental frieze band directly below the cornice with rhythmic boss accents.
        -3 => {
            if far <= 1.0 {
                let boss = a.rem_euclid(4) == 0;
                Some(if boss && far > 0.3 { pal.highlight } else { pal.accent })
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Framed Victorian spandrel apron panel beneath a window sill (in 10 cm cells).
/// `dy_below_sill` is cells downward from the sill (`1..=panel_h`).
#[inline]
pub fn spandrel_panel(
    mu: f32,
    half: f32,
    dy_below_sill: i32,
    panel_h: i32,
    pal: VictorianPalette,
) -> Option<Kind> {
    if dy_below_sill < 1 || dy_below_sill > panel_h || mu.abs() > half + 0.8 {
        return None;
    }
    let border_y = dy_below_sill == 1 || dy_below_sill == panel_h;
    let border_x = mu.abs() >= (half - 0.8).max(1.0);
    if border_y || border_x {
        Some(pal.trim)
    } else if panel_h >= 4 && dy_below_sill == (panel_h + 1) / 2 && mu.abs() < 1.1 {
        Some(pal.highlight)
    } else {
        Some(pal.accent)
    }
}

/// Hanging Queen Anne spindlework valance beneath porch headers and upper loggia beams.
/// Coordinates are in 10 cm cells (`dy_from_top` = `0..height` downward from the beam).
#[inline]
pub fn spindle_valance(
    along: f32,
    dy_from_top: i32,
    height: i32,
    pal: VictorianPalette,
    size: i32,
) -> Option<Kind> {
    if dy_from_top < 0 || dy_from_top >= height {
        return None;
    }
    if dy_from_top == 0 || dy_from_top == height - 1 {
        return Some(pal.trim);
    }
    let a = along.floor() as i32;
    let step = size.max(1) * 2;
    if a.rem_euclid(step) < size.max(1) {
        Some(pal.trim)
    } else {
        None
    }
}

/// Sculpted Victorian balustrade with bottom shoe rail, alternating turned balusters,
/// end newel posts, and molded handrail cap (coordinates in 10 cm cells).
#[inline]
pub fn balustrade_cell(
    along: f32,
    span: f32,
    dy: i32,
    height: i32,
    pal: VictorianPalette,
    size: i32,
) -> Option<Kind> {
    if dy < 0 || dy > height || along < 0.0 || along > span {
        return None;
    }
    let end_post = along <= 1.6 || along >= span - 1.6;
    if dy == height {
        return end_post.then_some(pal.trim);
    }
    if dy == 0 || dy == height - 1 || end_post {
        return Some(pal.trim);
    }
    let a = along.floor() as i32;
    let step = size.max(1) * 2;
    if a.rem_euclid(step) < size.max(1) {
        Some(pal.trim)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ornate_cornice_has_dentil_relief_and_accent_frieze() {
        let pal = VictorianPalette::from_building(kind(PLASTER, colour(14, 1)), kind(PLASTER, WHITE), 7);
        assert_ne!(pal.accent, pal.body);
        assert_ne!(pal.accent, pal.trim);
        // Crown cap reaches past 3.5 cells.
        assert_eq!(ornate_cornice(1, 3.0, 3.6, pal, 7, 1), Some(pal.trim));
        // Dentil course at dy=-1 alternates solid teeth and open gaps at far=1.8.
        let tooth = ornate_cornice(-1, 2.0, 1.8, pal, 7, 1);
        let gap = ornate_cornice(-1, 3.0, 1.8, pal, 7, 1);
        assert_eq!(tooth, Some(pal.trim));
        assert_eq!(gap, None);
        // Recessed frieze at dy=-3 carries accent or highlight color.
        let frieze = ornate_cornice(-3, 2.0, 0.5, pal, 7, 1);
        assert_eq!(frieze, Some(pal.accent));
    }

    #[test]
    fn window_interior_varies_across_curtains_shutters_and_shades() {
        let dark = kind(PLASTER, grey(13));
        let curtain_edge = window_interior(InteriorStyle::Curtains, 1, 1, 0, 0.85, 0.5, None);
        let shutter_low = window_interior(InteriorStyle::LowerShutters, 1, 1, 0, 0.3, 0.2, None);
        let shade_top = window_interior(InteriorStyle::WarmShade, 1, 1, 0, 0.0, 0.85, None);
        assert_ne!(curtain_edge, dark);
        assert_ne!(shutter_low, dark);
        assert_ne!(shade_top, dark);
    }

    #[test]
    fn spindle_valance_and_balustrade_alternate_solid_and_open() {
        let pal = VictorianPalette::new(colour(14, 1), WHITE, colour(15, 8), grey(12), colour(3, 4));
        assert!(spindle_valance(0.0, 2, 5, pal, 1).is_some());
        assert!(spindle_valance(1.0, 2, 5, pal, 1).is_none());
        assert!(balustrade_cell(4.0, 20.0, 4, 8, pal, 1).is_some());
        assert!(balustrade_cell(5.0, 20.0, 4, 8, pal, 1).is_none());
    }

    #[test]
    fn stained_transom_glass_is_always_translucent_glass_never_opaque_wood() {
        for seed in 0..10u32 {
            for i in -10..=10 {
                let k = stained_transom_glass(seed, i as f32 * 0.1, 0.90);
                assert_eq!(material(k), GLASS, "stained transom must remain translucent GLASS");
            }
        }
    }
}
