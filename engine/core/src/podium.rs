//! Pure Studio Podium world mode (#630): an infinite flat studio floor at `y = 255`
//! (standing height `y = 256` = `25.6 m`, exact power-of-2 boundary across LOD 0..8)
//! centered on a flush 13 m diameter studio turntable with a brushed-steel perimeter ring
//! and minimal 1 m scale crosshairs — zero buildings, roads, trees, or poles.
use std::cell::Cell;

use crate::kinds::*;
use crate::scratch::Scratch;
use crate::tree::{Kind, SIDE, at};

/// Top solid cell of the flat studio floor (`256 = 1 << 8` top plane: zero LOD seam from LOD 0 to LOD 8).
pub const FLOOR_Y: i32 = 255;
/// Outer radius of the circular studio turntable in 10 cm cells (`6.5 m` radius / `13 m` diameter).
pub const TURNTABLE_R: i32 = 65;
/// Inner radius of the brushed-steel turntable perimeter ring (`6.2 m`).
pub const RING_INNER_R: i32 = 62;

const SUBSURFACE_KIND: Kind = kind(CONCRETE, grey(12));
const OUTER_FLOOR_KIND: Kind = kind(PLASTER, grey(10));
const TURNTABLE_KIND: Kind = kind(PLASTER, grey(11));
const RING_KIND: Kind = kind(STEEL, grey(5)) | POLISHED;
const TICK_KIND: Kind = kind(PLASTER, grey(8));

thread_local! {
    static ON: Cell<bool> = const { Cell::new(false) };
}

#[inline]
pub fn on() -> bool {
    ON.with(Cell::get)
}

pub fn set(enabled: bool) {
    ON.with(|c| c.set(enabled));
}

#[inline]
pub const fn ground(_x: i32, _z: i32) -> i32 {
    FLOOR_Y
}

#[inline]
pub const fn surface(x: i32, z: i32) -> Kind {
    let r2 = (x as i64) * (x as i64) + (z as i64) * (z as i64);
    if r2 > (TURNTABLE_R as i64) * (TURNTABLE_R as i64) {
        return OUTER_FLOOR_KIND;
    }
    if r2 >= (RING_INNER_R as i64) * (RING_INNER_R as i64) {
        return RING_KIND;
    }
    // Minimal 1 m scale calibration ticks along the cardinal axes + origin cross.
    if (x == 0 && z.rem_euclid(10) == 0) || (z == 0 && x.rem_euclid(10) == 0) || (x.abs() <= 1 && z.abs() <= 1) {
        return TICK_KIND;
    }
    TURNTABLE_KIND
}

#[inline]
pub const fn kind_single(x: i32, y: i32, z: i32) -> Kind {
    if y > FLOOR_Y { 0 } else if y == FLOOR_Y { surface(x, z) } else { SUBSURFACE_KIND }
}

#[inline]
pub const fn footing(_x: i32, _z: i32) -> (i32, bool, i32) {
    (FLOOR_Y + 1, true, 5)
}

#[inline]
pub const fn top(x: i32, z: i32) -> Kind {
    surface(x, z)
}

#[inline]
pub const fn span(_sx: i32, _sz: i32, lod: u32) -> (i32, i32) {
    let shift = 6 + lod;
    if shift >= 31 {
        return (0, 0);
    }
    let sy = FLOOR_Y >> shift;
    (sy, sy)
}

pub fn make(s: &mut Scratch) {
    let k = s.lod;
    let side = SIDE as i32;
    let y_min = (s.low[1] as i64) << k;
    let y_max = ((s.low[1] as i64) + side as i64) << k;
    if y_min > FLOOR_Y as i64 {
        return;
    }
    if y_max - 1 < FLOOR_Y as i64 {
        s.cells.fill(SUBSURFACE_KIND);
        return;
    }
    let step = 1i64 << k;
    let half = step >> 1;
    let x_min = (s.low[0] as i64) << k;
    let x_max = ((s.low[0] as i64) + side as i64) << k;
    let z_min = (s.low[2] as i64) << k;
    let z_max = ((s.low[2] as i64) + side as i64) << k;
    let pad = (TURNTABLE_R as i64) + step;
    let hits_turntable = x_min <= pad && x_max >= -pad && z_min <= pad && z_max >= -pad;

    for cy in 0..SIDE {
        let cell_lo = ((s.low[1] as i64) + cy as i64) << k;
        let cell_hi = cell_lo + step - 1;
        if cell_lo > FLOOR_Y as i64 {
            break;
        }
        let is_surface = cell_hi >= FLOOR_Y as i64;
        if !is_surface {
            let base = cy * SIDE * SIDE;
            s.cells[base..base + SIDE * SIDE].fill(SUBSURFACE_KIND);
            continue;
        }
        if !hits_turntable {
            let base = cy * SIDE * SIDE;
            s.cells[base..base + SIDE * SIDE].fill(OUTER_FLOOR_KIND);
            continue;
        }
        for cz in 0..SIDE {
            let wz = (((s.low[2] as i64) + cz as i64) << k) + half;
            for cx in 0..SIDE {
                let wx = (((s.low[0] as i64) + cx as i64) << k) + half;
                s.cells[at(cx, cy, cz)] = surface(wx as i32, wz as i32);
            }
        }
    }
}

pub(crate) fn rubble_tile_cols(x0: i32, z0: i32, step: i32, n: usize, out: &mut [crate::RubbleCol]) {
    for j in 0..n {
        let z = z0 + (j as i32) * step;
        let row = j * n;
        for i in 0..n {
            let x = x0 + (i as i32) * step;
            out[row + i] = crate::RubbleCol {
                ground_top: FLOOR_Y,
                ground_kind: surface(x, z),
                build_lo: 0,
                build_hi: 0,
                build_kind: 0,
                deck_lo: 0,
                deck_hi: 0,
            };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{feet_at, ground_at, make_sector, sector_span, top_at, world_podium};

    struct ResetPodium;
    impl Drop for ResetPodium {
        fn drop(&mut self) {
            world_podium(0);
        }
    }

    #[test]
    fn podium_flat_floor_turntable_and_empty_sky() {
        let _guard = ResetPodium;
        world_podium(1);
        assert!(on());
        assert_eq!(ground_at(0, 0), FLOOR_Y);
        assert_eq!(ground_at(5000, -3000), FLOOR_Y);
        assert_eq!(feet_at(0, 0), FLOOR_Y + 1);
        assert_eq!(top_at(0, 0), TICK_KIND as u32);
        assert_eq!(top_at(20, 15), TURNTABLE_KIND as u32);
        assert_eq!(top_at(63, 0), RING_KIND as u32);
        assert_eq!(top_at(200, 200), OUTER_FLOOR_KIND as u32);

        // Sky above floor is completely empty (0 words) at every LOD 0..8
        for lod in 0..=8u32 {
            let (lo, hi) = span(0, 0, lod);
            assert_eq!(lo, hi);
            let span_ptr = sector_span(0, 0, lod);
            let sp = unsafe { std::slice::from_raw_parts(span_ptr, 2) };
            assert_eq!(sp, &[lo, hi]);
            assert_eq!(make_sector(0, hi + 1, 0, lod), 0, "sky sector above floor must be empty at lod={lod}");
            assert!(make_sector(0, hi, 0, lod) > 0, "floor sector must be non-empty at lod={lod}");
        }
        world_podium(0);
        assert!(!on());
    }
}
