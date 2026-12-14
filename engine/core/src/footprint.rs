//! Whether anything solid stands in a car's footprint (#1740): the parked-car clearance walk, in the core so a slot
//! costs one call and no per-cell crossing of the wasm boundary.

/// Whether any cell in the oriented rectangle (centre `x`, `z` in cells, `yaw` in radians, `long` along the heading and
/// `wide` across it, each grown by `margin` all round) is solid at any height from `lo` to `hi` cells above the ground
/// of its column (`band(x, z, lo, hi)` says whether the column holds any solid cell from `lo` to `hi` cells above its own ground). Every world cell of the rectangle's axis-aligned bounding box is turned back into the car's frame
/// and kept if it lies inside, and every height of the band is read: rotating a grid of unit steps and rounding leaves
/// holes. Stops at the first solid cell. No allocation, and `sin`/`cos` once.
pub fn footprint_solid(
    mut band: impl FnMut(i32, i32, i32, i32) -> bool,
    x: f64, z: f64, yaw: f64, long: f64, wide: f64, margin: f64, lo: i32, hi: i32,
) -> bool {
    let (fz, fx) = yaw.sin_cos();
    let (hl, hw) = (long / 2.0 + margin, wide / 2.0 + margin);
    let (ex, ez) = (fx.abs() * hl + fz.abs() * hw, fz.abs() * hl + fx.abs() * hw);
    let eps = 1e-9;
    let (z0, z1) = ((z - ez).ceil() as i32, (z + ez).floor() as i32);
    let (x0, x1) = ((x - ex).ceil() as i32, (x + ex).floor() as i32);
    for pz in z0..=z1 {
        let dz = pz as f64 - z;
        for px in x0..=x1 {
            let dx = px as f64 - x;
            if (dx * fx + dz * fz).abs() > hl + eps || (-dx * fz + dz * fx).abs() > hw + eps {
                continue;
            }
            if band(px, pz, lo, hi) {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The reference: every cell of a box far wider than the car, in the car's frame, nothing derived from the walk.
    fn brute(post: [i32; 3], x: f64, z: f64, yaw: f64, long: f64, wide: f64, margin: f64, lo: i32, hi: i32) -> bool {
        if post[1] < lo || post[1] > hi {
            return false;
        }
        let (dx, dz) = (post[0] as f64 - x, post[2] as f64 - z);
        let (along, across) = (dx * yaw.cos() + dz * yaw.sin(), -dx * yaw.sin() + dz * yaw.cos());
        along.abs() <= long / 2.0 + margin + 1e-9 && across.abs() <= wide / 2.0 + margin + 1e-9
    }

    #[test]
    fn one_post_is_found_exactly_when_it_is_in_the_margin_at_any_yaw_and_height() {
        let (x, z, long, wide, margin) = (5000.0, 5000.0, 46.0, 19.0, 5.0);
        let (mut asked, mut inside) = (0, 0);
        let mut yaw = 0.0f64;
        while yaw < 6.3 {
            for h in [3, 4, 8, 13, 14, 2] {
                for (da, db) in [(0.0, 0.0), (1.0, 1.0), (-1.0, 1.0), (28.0, 0.0), (29.0, 0.0), (0.0, 14.0), (0.0, 15.0), (20.0, 13.0), (-22.0, -11.0), (28.0, 14.0)] {
                    let (c, s) = (yaw.cos(), yaw.sin());
                    let post = [(x + c * da - s * db).round() as i32, h, (z + s * da + c * db).round() as i32];
                    let got = footprint_solid(|px, pz, a, b| px == post[0] && pz == post[2] && (a..=b).contains(&post[1]), x, z, yaw, long, wide, margin, 3, 13);
                    let want = brute(post, x, z, yaw, long, wide, margin, 3, 13);
                    asked += 1;
                    inside += want as i32;
                    assert_eq!(got, want, "yaw {yaw:.2}, post at {da}, {db} (cell {post:?})");
                }
            }
            yaw += 0.13;
        }
        assert_eq!(asked, 2940);
        assert!(inside > 1000 && inside < asked, "the cases hold posts in and out: {inside} of {asked}");
    }

    #[test]
    fn the_band_follows_each_columns_own_ground_and_open_air_is_clear() {
        // A slope: ground rises a cell per cell along x. A post 2 cells above the ground (below the band) is not
        // found, one 4 cells above it is; no solid anywhere is clear.
        let ground = |px: i32| px - 5000;
        assert!(!footprint_solid(|_, _, _, _| false, 5000.0, 5000.0, 0.4, 46.0, 19.0, 5.0, 3, 13));
        assert!(!footprint_solid(|px, pz, a, b| (px, pz) == (5003, 5001) && (ground(px) + a..=ground(px) + b).contains(&(ground(px) + 2)), 5000.0, 5000.0, 0.0, 46.0, 19.0, 5.0, 3, 13));
        assert!(footprint_solid(|px, pz, a, b| (px, pz) == (5003, 5001) && (ground(px) + a..=ground(px) + b).contains(&(ground(px) + 4)), 5000.0, 5000.0, 0.0, 46.0, 19.0, 5.0, 3, 13));
    }
}
