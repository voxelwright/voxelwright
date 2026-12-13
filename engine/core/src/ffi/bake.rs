//! Offline true-surface mesh baker and 5-view rasterizer FFI exports (`offline-tools`, #1499).

use super::INSTANCE;
use crate::*;

// ── True-surface mesh baker (bake.rs, #262) ──────────────────────────────────

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_verts_room(floats: usize) -> *mut f32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.verts.resize(floats, 0.0);
        i.bake_buf.verts.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_indices_room(count: usize) -> *mut u32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.indices.resize(count, 0);
        i.bake_buf.indices.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_tri_kinds_room(count: usize) -> *mut u16 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.tri_kinds.resize(count, 0);
        i.bake_buf.tri_kinds.as_mut_ptr()
    })
}

/// Poses and fits `bake_buf.verts` + `bake_buf.indices` into the fine rest coordinate frame
/// without rasterizing 2.5 cm fine voxels (#1213).
/// `flags`: bit 0 = flip_front, bit 1 = symmetrize, bit 2 = largest_component_only.
/// Writes `posed_verts`, `normal_axes`, `size`, and `metrics`. Returns `1` on success, `0` on failure.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_pose(
    long: usize,
    pad: usize,
    up_axis: usize,
    flags: u32,
    fit_tall: f64,
    fit_wide: f64,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.error.clear();
        if let Some(why) = bake::source_size_error(i.bake_buf.verts.len() / 3, i.bake_buf.indices.len() / 3) {
            i.bake_buf.error = why;
            return 0;
        }
        let spec = bake::BakeSpec {
            long,
            pad,
            up_axis,
            flip_front: (flags & 1) != 0,
            symmetrize: (flags & 2) != 0,
            fit_tall,
            fit_wide,
            bilateral_iters: 0,
            crease_cos: 0.72,
            paint_kind: 0,
        };
        let Some(out) = bake::pose_selected_mesh(&i.bake_buf.verts, &i.bake_buf.indices, &spec, (flags & 4) != 0) else {
            return 0;
        };
        i.bake_buf.size = out.size;
        i.bake_buf.posed_verts = out.posed_verts;
        i.bake_buf.normal_axes = out.normal_axes;
        let m = out.metrics;
        i.bake_buf.metrics = [
            out.size[0] as f64,
            out.size[1] as f64,
            out.size[2] as f64,
            m.raw_tall_ratio,
            m.raw_wide_ratio,
            m.final_tall_ratio,
            m.final_wide_ratio,
            m.yaw_deg,
            if m.front_was_plus { 1.0 } else { 0.0 },
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            1.0,
            m.dropped_slivers as f64,
            m.bad_edges as f64,
            0.0,
        ];
        1
    })
}

/// Directly voxelizes `bake_buf.verts` + `bake_buf.indices` (with optional `bake_buf.tri_kinds`)
/// onto a 10 cm coarse core grid `[cw, ch, cd]` (`Body.cells`, #1213).
/// Each vertex maps to coarse coordinates via `v * scale + [ox, oy, oz]`.
/// `flags`: bit 0 = symmetrize across Z, bit 1 = keep single largest 6-connected component.
/// Writes cells into `fine_buf.out_cells`, `fine_buf.out_size`, and coarse metrics into `bake_buf.metrics[0..8]`.
/// Returns `1` on success, `0` on invalid input.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_coarse_core(
    cw: usize,
    ch: usize,
    cd: usize,
    scale: f32,
    ox: f32,
    oy: f32,
    oz: f32,
    mirror_z: f32,
    flags: u32,
    paint_kind: u32,
    interior_kind: u32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.error.clear();
        let Some(out) = bake::voxelize_coarse_mesh(
            &i.bake_buf.verts,
            &i.bake_buf.indices,
            &i.bake_buf.tri_kinds,
            [cw, ch, cd],
            scale,
            [ox, oy, oz],
            mirror_z,
            (flags & 1) != 0,
            (flags & 2) != 0,
            (flags & 4) != 0,
            paint_kind as u16,
            interior_kind as u16,
        ) else {
            i.bake_buf.error = "coarse core voxelization failed (empty or invalid mesh/grid)".to_string();
            return 0;
        };
        i.fine_buf.out_size = out.size;
        i.fine_buf.out_cells = out.cells;
        i.fine_buf.filled = out.filled;
        i.bake_buf.metrics[0] = out.size[0] as f64;
        i.bake_buf.metrics[1] = out.size[1] as f64;
        i.bake_buf.metrics[2] = out.size[2] as f64;
        i.bake_buf.metrics[3] = out.filled as f64;
        i.bake_buf.metrics[4] = if out.leaky { 1.0 } else { 0.0 };
        i.bake_buf.metrics[5] = out.components_before as f64;
        i.bake_buf.metrics[6] = out.components_after as f64;
        i.bake_buf.metrics[7] = out.dropped_cells as f64;
        1
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_uvs_room(floats: usize) -> *mut f32 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.uvs.resize(floats, 0.0);
        i.bake_buf.uvs.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_tex_room(bytes: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.tex_rgba.resize(bytes, 0);
        i.bake_buf.tex_rgba.as_mut_ptr()
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_mr_room(bytes: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.mr_rgba.resize(bytes, 0);
        i.bake_buf.mr_rgba.as_mut_ptr()
    })
}

/// Runs the true-surface mesh baker on `bake_buf.verts` and `bake_buf.indices`.
/// `flags`: bit 0 = flip_front, bit 1 = symmetrize, bit 2 = bake only the largest closed component.
/// Writes cells into `fine_buf.out_cells`, surface `[idx, word]` pairs into `fine_buf.surface`,
/// posed vertices into `bake_buf.posed_verts`, and metrics into `bake_buf.metrics`.
/// Returns `1` on success or `0` on invalid input.
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_mesh(
    long: usize,
    pad: usize,
    up_axis: usize,
    flags: u32,
    fit_tall: f64,
    fit_wide: f64,
    bilateral_iters: usize,
    crease_cos: f32,
    paint_kind: u32,
) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        i.bake_buf.error.clear();
        if let Some(why) = bake::source_size_error(i.bake_buf.verts.len() / 3, i.bake_buf.indices.len() / 3) {
            i.bake_buf.error = why;
            return 0;
        }
        let spec = bake::BakeSpec {
            long,
            pad,
            up_axis,
            flip_front: (flags & 1) != 0,
            symmetrize: (flags & 2) != 0,
            fit_tall,
            fit_wide,
            bilateral_iters,
            crease_cos,
            paint_kind: paint_kind as u16,
        };
        let Some(out) = bake::bake_selected_mesh(&i.bake_buf.verts, &i.bake_buf.indices, &spec, (flags & 4) != 0) else {
            return 0;
        };
        i.bake_buf.size = out.size;
        i.bake_buf.posed_verts = out.posed_verts;
        i.bake_buf.normal_axes = out.normal_axes;
        i.fine_buf.out_size = out.size;
        i.fine_buf.out_cells = out.cells;
        i.fine_buf.surface = out.surface;
        i.fine_buf.filled = out.metrics.filled;
        let m = out.metrics;
        i.bake_buf.metrics = [
            out.size[0] as f64,
            out.size[1] as f64,
            out.size[2] as f64,
            m.raw_tall_ratio,
            m.raw_wide_ratio,
            m.final_tall_ratio,
            m.final_wide_ratio,
            m.yaw_deg,
            if m.front_was_plus { 1.0 } else { 0.0 },
            if m.leaky { 1.0 } else { 0.0 },
            m.filled as f64,
            m.surface_corners as f64,
            m.median_off,
            m.p95_off,
            m.sides_alike,
            m.dropped_slivers as f64,
            m.bad_edges as f64,
            0.0,
        ];
        1
    })
}

/// UTF-8 bytes of why the last `bake_mesh` returned 0 (`bake_error_len` long; 0 when the bake gave no reason).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_error_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.error.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_error_len() -> usize {
    INSTANCE.with_borrow(|i| i.bake_buf.error.len())
}

/// The largest source mesh `bake_mesh` and `hero_topology_room` take (vertices, then triangles below).
#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn source_max_vertices() -> usize {
    bake::MAX_SOURCE_VERTS
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn source_max_triangles() -> usize {
    bake::MAX_SOURCE_TRIS
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_posed_verts_ptr() -> *const f32 {
    INSTANCE.with_borrow(|i| i.bake_buf.posed_verts.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_normal_axes_ptr() -> *const [f32; 3] {
    INSTANCE.with_borrow(|i| i.bake_buf.normal_axes.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_metrics_ptr() -> *const f64 {
    INSTANCE.with_borrow(|i| i.bake_buf.metrics.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_raster_views(tex_w: usize, tex_h: usize, mr_w: usize, mr_h: usize, scale: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let bb = &mut i.bake_buf;
        let ok = bake::rasterize_five_views(
            &bb.posed_verts,
            &bb.indices,
            &bb.uvs,
            &bb.tex_rgba,
            tex_w,
            tex_h,
            &bb.mr_rgba,
            mr_w,
            mr_h,
            bb.size,
            scale,
            &mut bb.views_rgba,
            &mut bb.views_mr,
            &mut bb.views_norm,
            &mut bb.view_dims,
        );
        if ok { 1 } else { 0 }
    })
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_views_rgba_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.views_rgba.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_views_mr_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.views_mr.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_views_norm_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.bake_buf.views_norm.as_ptr())
}

#[cfg(feature = "offline-tools")]
#[unsafe(no_mangle)]
pub extern "C" fn bake_view_dims_ptr() -> *const usize {
    INSTANCE.with_borrow(|i| i.bake_buf.view_dims.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_coarser(w: usize, h: usize, d: usize, by: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::coarser(&mut i.fine_buf, w, h, d, by))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_sculpt_coupe() -> usize {
    INSTANCE.with_borrow_mut(|i| fine::sculpt_coupe(&mut i.fine_buf))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_sculpt_kart(paint: u32, per: f64) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::sculpt_kart(&mut i.fine_buf, paint as u16, per))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_sculpt_ojai() -> usize {
    INSTANCE.with_borrow_mut(|i| fine::sculpt_ojai(&mut i.fine_buf))
}

