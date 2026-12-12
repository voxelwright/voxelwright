//! The two street faces of George Sterling Park. The metre terrain grid
//! interpolates through the retaining wall. Keep the road and upper park
//! survey, and reconstruct the narrow shelf between them before cooking.
//!
//! Stations are in 10 cm cells in the Bay frame. The axis intersection and
//! directions follow the straight returns of DataSF curb 2149. Heights are
//! from the released terrain 2.5 m into the carriageway every 5 m. Sharing
//! these stations across tiles avoids sampling a bank at a tile boundary.
//! Wall and planting proportions are estimated from street panorama
//! 2237767480017322. The western stairs and southern entrance stay open.
use super::{BUILT, CANOPY, GRASS_HERE, NONE, PAVEMENT, Pack, ROAD, STEPS, WATER_HERE};
use crate::hash::hash;
use crate::kinds::{CONCRETE, colour, grey, kind};

const LOMBARD: &[i32] = &[
    848, 847, 845, 843, 841, 838, 836, 834, 832, 830, 828, 826, 823, 820, 818, 812, 806, 799, 792,
    788, 778, 771, 764, 757, 751, 743, 738,
];
const HYDE: &[i32] = &[
    848, 850, 852, 855, 858, 861, 863, 866, 869, 872, 875, 878, 881, 884, 886, 889, 892, 895,
];
// Both frontages are recorded as 15 feet (4.572 m) in DataSF 4g86-grxu,
// CNNs 7144000 and 8450000. The wall centre follows that back line.
const WALL: f32 = 46.0;

fn axes(x: i32, z: i32) -> (f32, f32) {
    let x = x as f32 - 510880.0;
    let z = z as f32 - 660018.0;
    (-0.987 * x + 0.163 * z, 0.161 * x + 0.987 * z)
}

fn point(u: f32, v: f32) -> (i32, i32) {
    (
        510880 + (-0.987 * u + 0.163 * v).round() as i32,
        660018 + (0.161 * u + 0.987 * v).round() as i32,
    )
}

fn level(profile: &[i32], station: f32) -> f32 {
    let t = (station * 0.02).clamp(0.0, (profile.len() - 1) as f32);
    let i = (t as usize).min(profile.len() - 2);
    profile[i] as f32 + (profile[i + 1] - profile[i]) as f32 * (t - i as f32)
}

// The two streets slope in opposite directions. Join their grades across
// the corner apron. A nearest-side switch would leave a diagonal step.
fn grade(u: f32, v: f32) -> f32 {
    let apron = (1.0 - (u - v).abs() / 70.0).max(0.0);
    let along = if u > v {
        level(LOMBARD, u)
    } else {
        level(HYDE, v)
    };
    let joint = level(LOMBARD, u) + level(HYDE, v) - HYDE[0] as f32;
    along + (joint - along) * apron
}

pub(super) fn fit(p: &mut Pack) {
    let wide = (p.gw - 1) * p.gstep;
    if p.gstep > 20
        || p.tstep <= 0
        || p.tstep > 10
        || p.gx0 > 511050
        || p.gz0 > 660860
        || p.gx0 + wide < 509580
        || p.gz0 + wide < 659990
    {
        return;
    }
    for (j, row) in p.ground.chunks_exact_mut(p.gw as usize).enumerate() {
        let z = p.gz0 + j as i32 * p.gstep;
        if !(659990..=660860).contains(&z) {
            continue;
        }
        for (i, g) in row.iter_mut().enumerate() {
            let x = p.gx0 + i as i32 * p.gstep;
            let (u, v) = axes(x, z);
            let d = u.min(v);
            if !(-24.0..=175.0).contains(&d) || u >= 1300.0 || v >= 820.0 {
                continue;
            }
            // The raster smears as much as 7 m of bank over the kerb.
            // Limit the uphill grade beyond the walk, fading back into
            // the survey at both entrances and below the upper courts.
            let weight = ((d + 24.0) / 10.0)
                .min((175.0 - d) / 30.0)
                .min((1300.0 - u) / 65.0)
                .min((820.0 - v) / 35.0)
                .min(1.0);
            // Round the inside of the planted bank instead of leaving
            // a knife edge along the diagonal between the street grades.
            let blend = (60.0 - (u - v).abs()).max(0.0);
            let bank = (d - WALL - 6.0 - blend * blend / 240.0).max(0.0);
            let ceiling = grade(u, v) + (d * 0.02).max(0.0) + bank * 1.12;
            let excess = (*g as f32 - ceiling).max(0.0);
            *g -= (weight * excess).round() as i16;
        }
    }

    // Some lidar stems are at the outside of the crown, in the middle
    // of the sidewalk. Root them on the bank and retain their measured tops.
    for tr in &mut p.trunks {
        let (u, v) = axes(tr[0], tr[1]);
        if u.min(v) >= 0.0 && u.min(v) < WALL + 6.0 && u < 1270.0 && v < 810.0 {
            (tr[0], tr[1]) = point(u.max(WALL + 14.0), v.max(WALL + 14.0));
        }
    }
    for j in 0..p.tw {
        let z = (p.tz0 + j * p.tstep).saturating_add(p.tstep / 2);
        if !(660000..=660860).contains(&z) {
            continue;
        }
        for i in 0..p.tw {
            let x = (p.tx0 + i * p.tstep).saturating_add(p.tstep / 2);
            let (u, v) = axes(x, z);
            let d = u.min(v);
            if d < 0.0 || d >= WALL + 102.0 || u >= 1270.0 || v >= 810.0 {
                continue;
            }
            let k = (j * p.tw + i) as usize;
            let c = p.class[k];
            if c & BUILT != 0
                || matches!(c & 7, WATER_HERE | ROAD)
                || c & (STEPS | 7) == STEPS | PAVEMENT
            {
                continue;
            }
            if d < WALL {
                p.class[k] = PAVEMENT;
                p.top[k] = NONE;
            } else {
                // Keep measured tree crowns above the bank. Low plants
                // follow the corrected slope in broad, irregular drifts.
                let ground = p.ground(x, z);
                let patch = hash(x >> 5, z >> 5, 1430);
                let edge = WALL + 45.0 + (patch % 57) as f32;
                // The top raster stores only one layer. Keep the trunks
                // and interior crowns, but use the low planting visible
                // at the very front of the bed below overhanging leaves.
                let front = d < WALL + 19.0
                    && !p
                        .trunks
                        .iter()
                        .any(|tr| tr[0].abs_diff(x) <= 6 && tr[1].abs_diff(z) <= 6);
                if d < edge && (front || c & CANOPY == 0 || i32::from(p.top[k]) < ground + 28) {
                    let height = 17 + (patch % 6) as i32 + (hash(x >> 3, z >> 3, 1) % 3) as i32;
                    p.class[k] = GRASS_HERE | CANOPY;
                    p.top[k] = (ground + height) as i16;
                    p.tint[k] = colour(6 + (patch % 3) as u8, 5 + (patch % 2) as u8);
                } else if d < WALL + 30.0 {
                    p.class[k] = GRASS_HERE | (c & CANOPY);
                }
            }
        }
    }

    // Horizontal courses use the ordinary solid fixture index. They get
    // the same collision, edits, sector bounds and cooked representation
    // as other street fixtures. A wider coping projects over the face.
    for (hyde, end) in [(true, 790), (false, 1240)] {
        let mut a = WALL as i32;
        while a < end {
            let b = (a + 40).min(end);
            let location = |s: i32| {
                let (x, z) = if hyde {
                    point(WALL, s as f32)
                } else {
                    point(s as f32, WALL)
                };
                let (u, v) = axes(x, z);
                let h = grade(u, v);
                (x, h.round() as i32, z)
            };
            let (x, y, z) = location(a);
            let (ex, ey, ez) = location(b);
            if x.min(ex) <= p.gx0 + wide + 4
                && x.max(ex) >= p.gx0 - 4
                && z.min(ez) <= p.gz0 + wide + 4
                && z.max(ez) >= p.gz0 - 4
            {
                let face = colour(3, 8);
                for (dy, radius, tint) in [
                    (12, 23, grey(5)),
                    (9, 20, face),
                    (5, 20, face),
                    (1, 20, face),
                ] {
                    p.fixtures.push([
                        x,
                        y + dy,
                        z,
                        ex,
                        ey + dy,
                        ez,
                        radius,
                        kind(CONCRETE, tint) as i32,
                    ]);
                }
            }
            a = b;
        }
    }
}
