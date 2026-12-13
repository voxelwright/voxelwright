//! Real-time voxel-raytraced destructible acoustics FFI exports (#1499).

use super::{INSTANCE, moving};
use crate::*;

// ── Real-time voxel-raytraced destructible acoustics (acoustics.rs, #601) ──

/// Pointer to the reusable 20-float listener room acoustics output buffer (`acoustics_room_len()` floats).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_room_ptr() -> *const f32 {
    acoustics::room_results_ptr()
}

/// Number of `f32` values written by `acoustics_probe_room` (`20`).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_room_len() -> usize {
    acoustics::ROOM_FLOATS
}

/// Casts `32..=64` deterministic Fibonacci rays from listener `(lx, ly, lz)` (fine cells) with
/// camera `yaw` (radians, `0` = north `-z`, `+` clockwise) up to `max_dist` cells through live `Ground`.
/// Writes `[enclosure, mfp_m, rt60_s, hf_damping, wet_gain, er_gain, avg_absorption, slap_echo,
/// tap0..3(delay_s, gain, pan)]` into `acoustics_room_ptr()` and returns `20`.
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_probe_room(
    lx: f32,
    ly: f32,
    lz: f32,
    yaw: f32,
    rays: u32,
    max_dist: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let _ = acoustics::probe_room_with(&mut moving(i).ground, [lx, ly, lz], yaw, rays, max_dist);
    });
    acoustics::ROOM_FLOATS
}

/// Pointer to the reusable 8-float source-to-listener acoustic path output buffer (`acoustics_path_len()` floats).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_path_ptr() -> *const f32 {
    acoustics::path_results_ptr()
}

/// Number of `f32` values written by `acoustics_probe_path` (`8`).
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_path_len() -> usize {
    acoustics::PATH_FLOATS
}

/// Evaluates source `(sx, sy, sz)` to listener `(lx, ly, lz)` direct material-weighted voxel
/// transmission and doorway/window/breach diffraction through live `Ground` up to `max_dist` cells.
/// Writes `[transmission, occlusion, diffraction, cutoff_hz, direct_transmission, dir_x, dir_y, dir_z]`
/// into `acoustics_path_ptr()` and returns `8`.
#[unsafe(no_mangle)]
pub extern "C" fn acoustics_probe_path(
    sx: f32,
    sy: f32,
    sz: f32,
    lx: f32,
    ly: f32,
    lz: f32,
    max_dist: f32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let _ = acoustics::probe_path_with(
            &mut moving(i).ground,
            [sx, sy, sz],
            [lx, ly, lz],
            max_dist,
        );
    });
    acoustics::PATH_FLOATS
}

