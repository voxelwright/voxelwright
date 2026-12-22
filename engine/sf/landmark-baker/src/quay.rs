//! The slip between Piers 17 and 19 (#2347). Local metres along the
//! Embarcadero to the NW (u), out into the bay (w), up from sea level (y).
//! The 1 m shoreline samples in 552.7_4183.5 fall through the deck at its
//! lip. Use the straight runs between the two chamfered shed corners.
use crate::kinds::*;
use crate::tree::Kind;

pub const REACH: [f32; 6] = [0., -3., 12., 112., 4., 262.];
const DECK: f32 = 2.8;

// Signed distance into the slip, and station along the nearest face.
// The two long sides run nearly parallel to the warehouse footprints.
// Clip the corners along the sloping lines in the survey, keeping the
// broad end of the slip open and the truck apron continuous.
fn edge(u: f32, w: f32) -> (f32, f32) {
    let south = u - 42.4 - (50. - w).max(0.) * 0.34;
    let north = 103.2 - u - (44. - w).max(0.) * 0.32;
    let back = w - 27.2;
    if back <= south.min(north) {
        (back, u)
    } else {
        (south.min(north), w)
    }
}

// 20 cm surface and tread samples share the same edge. On the wet side
// restore the missing water below the projecting cap and between piles.
// Leave street grades, both buildings and the open bay to the survey.
pub fn height(u: f32, w: f32) -> Option<f32> {
    let (d, _) = edge(u, w);
    if d >= 0. {
        return (d < 2.4).then_some(-2.9);
    }
    if w < REACH[2] || (w >= 28. && !(37.6..109.4).contains(&u)) {
        return None;
    }
    // The sidewalk meets the surveyed curb at 2.5–2.6 m. Keep the long
    // flat pour at the bay edge, picking up the rise across the walk.
    Some(if w < 14. && u < 50. {
        2.5
    } else if w < 16. {
        2.6
    } else if w < 19. {
        2.7
    } else {
        DECK
    })
}

pub fn surface(u: f32, w: f32) -> Option<Kind> {
    let (d, station) = edge(u, w);
    if d >= 0. {
        return (d < 2.4).then_some(kind(SAND, OWN));
    }
    height(u, w)?;
    let paint = if w < 12.4 || d > -0.4 {
        grey(4)
    } else if d > -0.6 {
        colour(3, 3)
    } else if (16.4..18.4).contains(&w) && u < 102. {
        // The light concrete Embarcadero Ribbon, with inset glass.
        if (w - 17.4).abs() < 0.2 {
            colour(11, 9)
        } else {
            grey(3)
        }
    } else if station.rem_euclid(4.) < 0.2 || w < 27.2 && (w - 12.4).rem_euclid(3.6) < 0.2 {
        grey(6)
    } else {
        grey(5)
    };
    Some(kind(CONCRETE, paint))
}

pub fn structure(u: f32, y: f32, w: f32) -> Kind {
    let (d, station) = edge(u, w);
    if d < 0. {
        // Short concrete seats on the promenade. Leave the working
        // entrance and the centre of the apron open to the water.
        if (w - 17.4).abs() < 0.6
            && (2.6..3.2).contains(&y)
            && [31., 39., 47., 91., 99.]
                .iter()
                .any(|p| (u - p).abs() < 1.2)
        {
            return kind(CONCRETE, grey(3));
        }
        if y < DECK {
            return 0;
        }
        // Cast mooring bitts on a rectangular base with a wider head.
        let along = if w < 28. {
            (u - 84.).abs().min((u - 96.).abs())
        } else {
            ((w + 8.).rem_euclid(16.) - 8.).abs()
        };
        let across = (d + 0.8).abs();
        if y < 3.4
            && ((y < 3. && across < 0.4 && along < 0.6)
                || (across < 0.2 && along < 0.2)
                || (y >= 3.2 && across < 0.4 && along < 0.4))
        {
            return kind(STEEL, grey(12));
        }
        return 0;
    }
    if d >= 1.2 || y >= DECK {
        return 0;
    }
    // Concrete cap on a tide-stained stem. The outer fenders descend
    // to the mud, with a dark iron band and a light end-grain cap.
    let pile = (station.rem_euclid(4.) - 2.).abs();
    if pile < 0.4 && (0.4..1.).contains(&d) {
        if (1.6..1.8).contains(&y) {
            return kind(STEEL, grey(12));
        }
        return kind(
            WOOD,
            if y >= 2.6 {
                grey(6)
            } else if y < 0.6 {
                grey(12)
            } else {
                colour(2, 9)
            },
        );
    }
    if d < 0.4 || d < 0.6 && y >= 2.2 {
        let paint = if y >= 2.6 {
            grey(4)
        } else if y >= 2.2 {
            grey(6)
        } else if y < 0.6 {
            colour(8, 9)
        } else if pile < 0.8 {
            grey(9)
        } else {
            grey(8)
        };
        return kind(CONCRETE, paint);
    }
    0
}
