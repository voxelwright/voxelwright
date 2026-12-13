//! The source gate's raster (#584): a generated car's body drawn into the five orthographic views the bake uses
//! (`bake::view_layout`, `right, left, top, front, rear`), keeping per pixel what the gate reads and the bake's own
//! raster throws away: the depth, the vertex normals interpolated across the triangle (the field a renderer shades,
//! where a generator's crumple lives) in f32, and the texture coordinate. `engine/sf/source-gate.mjs` judges the
//! views; this module only draws them, over meshes of 3-4M triangles.

use crate::bake::{sample_triangle_views, view_layout};
use std::cell::RefCell;

/// Largest pixels-per-cell the export accepts: a 190-cell car at 16 is 3,040 pixels long.
const MAX_SCALE: usize = 16;
/// Largest view side, in cells.
const MAX_CELLS: usize = 1024;

/// The drawn views, one entry per pixel of the concatenated `[right, left, top, front, rear]` layout.
#[derive(Default)]
pub struct GateViews {
    /// Distance from each view's near face, in pixels (cells × scale); `f32::INFINITY` where nothing is drawn.
    pub depth: Vec<f32>,
    /// Unit interpolated vertex normal, xyz (zeros where nothing is drawn).
    pub normal: Vec<f32>,
    /// Interpolated texture coordinate, uv.
    pub uv: Vec<f32>,
    /// Width and height of each view, in pixels.
    pub dims: [usize; 10],
}

/// Why a raster was refused, as the code the export returns.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum RasterRefusal {
    /// Sizes or scale outside the limits above, or array lengths that do not match the vertex count.
    BadInput = 2,
    /// An index past the vertex count.
    BadIndex = 3,
    /// A position that is NaN or infinite.
    NotFinite = 4,
}

/// Draws the triangles into the five views at `scale` pixels per cell; `positions` are in cells inside `size`.
/// `uvs` may be empty (the uv planes then stay zero).
pub fn raster_views(
    positions: &[f32],
    normals: &[f32],
    uvs: &[f32],
    indices: &[u32],
    size: [usize; 3],
    scale: usize,
    out: &mut GateViews,
) -> Result<(), RasterRefusal> {
    let n = positions.len() / 3;
    if positions.len() % 3 != 0
        || normals.len() != positions.len()
        || !(uvs.is_empty() || uvs.len() == n * 2)
        || indices.len() % 3 != 0
        || scale == 0
        || scale > MAX_SCALE
        || size.iter().any(|&s| s == 0 || s > MAX_CELLS)
    {
        return Err(RasterRefusal::BadInput);
    }
    if indices.iter().any(|&i| i as usize >= n) {
        return Err(RasterRefusal::BadIndex);
    }
    if positions.iter().any(|v| !v.is_finite()) {
        return Err(RasterRefusal::NotFinite);
    }
    let (dims, offsets, len) = view_layout(size, scale);
    for (k, &(w, h)) in dims.iter().enumerate() {
        out.dims[k * 2] = w;
        out.dims[k * 2 + 1] = h;
    }
    out.depth.clear();
    out.depth.resize(len, f32::INFINITY);
    out.normal.clear();
    out.normal.resize(len * 3, 0.0);
    out.uv.clear();
    out.uv.resize(len * 2, 0.0);
    let sizef = size.map(|s| s as f32);
    let sf = scale as f32;
    let has_uv = !uvs.is_empty();
    let GateViews { depth, normal, uv, .. } = out;
    for tri in indices.as_chunks::<3>().0 {
        let [a, b, c] = [tri[0] as usize, tri[1] as usize, tri[2] as usize];
        let p = |i: usize| [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
        let nrm = |i: usize| [normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]];
        let (na, nb, nc) = (nrm(a), nrm(b), nrm(c));
        sample_triangle_views([p(a), p(b), p(c)], sizef, sf, &dims, &offsets, |px, z, [w0, w1, w2]| {
            // Depth is in cells along the view; scale it so it reads in the same pixels as the image axes.
            let z = z * sf;
            if z >= depth[px] {
                return;
            }
            depth[px] = z;
            let m = [0, 1, 2].map(|k| w0 * na[k] + w1 * nb[k] + w2 * nc[k]);
            let l = (m[0] * m[0] + m[1] * m[1] + m[2] * m[2]).sqrt();
            let m = if l > 1e-12 { m.map(|v| v / l) } else { [0.0; 3] };
            normal[px * 3..px * 3 + 3].copy_from_slice(&m);
            if has_uv {
                uv[px * 2] = w0 * uvs[a * 2] + w1 * uvs[b * 2] + w2 * uvs[c * 2];
                uv[px * 2 + 1] = w0 * uvs[a * 2 + 1] + w1 * uvs[b * 2 + 1] + w2 * uvs[c * 2 + 1];
            }
        });
    }
    Ok(())
}

// ── Exports: the host fills the rooms, calls `gate_raster`, then reads the views at the pointers ──

#[derive(Default)]
struct Room {
    positions: Vec<f32>,
    normals: Vec<f32>,
    uvs: Vec<f32>,
    indices: Vec<u32>,
    views: GateViews,
}

thread_local! {
    static ROOM: RefCell<Room> = RefCell::new(Room::default());
}

/// Room for `floats` position floats; also sizes the normals to match. Returns the positions' address.
#[unsafe(no_mangle)]
pub extern "C" fn gate_positions_room(floats: usize) -> *mut f32 {
    ROOM.with_borrow_mut(|r| {
        r.positions.resize(floats, 0.0);
        r.normals.resize(floats, 0.0);
        r.positions.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn gate_normals_ptr() -> *mut f32 {
    ROOM.with_borrow_mut(|r| r.normals.as_mut_ptr())
}

/// Room for `floats` uv floats (0 for none).
#[unsafe(no_mangle)]
pub extern "C" fn gate_uvs_room(floats: usize) -> *mut f32 {
    ROOM.with_borrow_mut(|r| {
        r.uvs.resize(floats, 0.0);
        r.uvs.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn gate_indices_room(count: usize) -> *mut u32 {
    ROOM.with_borrow_mut(|r| {
        r.indices.resize(count, 0);
        r.indices.as_mut_ptr()
    })
}

/// Draws the room's mesh: 1 on success, else a `RasterRefusal` code.
#[unsafe(no_mangle)]
pub extern "C" fn gate_raster(w: usize, h: usize, d: usize, scale: usize) -> u32 {
    ROOM.with_borrow_mut(|r| {
        let Room { positions, normals, uvs, indices, views } = r;
        match raster_views(positions, normals, uvs, indices, [w, h, d], scale, views) {
            Ok(()) => 1,
            Err(e) => e as u32,
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn gate_depth_ptr() -> *const f32 {
    ROOM.with_borrow(|r| r.views.depth.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn gate_normal_ptr() -> *const f32 {
    ROOM.with_borrow(|r| r.views.normal.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn gate_uv_ptr() -> *const f32 {
    ROOM.with_borrow(|r| r.views.uv.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn gate_dims_ptr() -> *const usize {
    ROOM.with_borrow(|r| r.views.dims.as_ptr())
}

/// Frees the room's buffers (a car's views hold about 100 MB).
#[unsafe(no_mangle)]
pub extern "C" fn gate_release() {
    ROOM.with_borrow_mut(|r| *r = Room::default());
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One quad facing +z at depth z, spanning x 2..8, y 1..5, with normals tilted by `tilt` in x on its right half.
    fn quad(z: f32, tilt: f32) -> (Vec<f32>, Vec<f32>, Vec<f32>, Vec<u32>) {
        let positions = vec![2.0, 1.0, z, 8.0, 1.0, z, 8.0, 5.0, z, 2.0, 5.0, z];
        let t = (tilt * tilt + 1.0).sqrt();
        let normals = vec![0.0, 0.0, 1.0, tilt / t, 0.0, 1.0 / t, tilt / t, 0.0, 1.0 / t, 0.0, 0.0, 1.0];
        let uvs = vec![0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0];
        (positions, normals, uvs, vec![0, 1, 2, 0, 2, 3])
    }

    #[test]
    fn draws_depth_normals_and_uvs_in_the_bake_layout() {
        let (p, n, uv, idx) = quad(7.0, 1.0);
        let mut v = GateViews::default();
        raster_views(&p, &n, &uv, &idx, [10, 6, 10], 2, &mut v).expect("raster");
        let (rw, _) = (v.dims[0], v.dims[1]);
        assert_eq!((v.dims[0], v.dims[1]), (20, 12));
        // Right view (+z): depth = (d - z) * scale = 6; pixel at x 5.25, y 3.25 cells.
        let px = 6 * rw + 10;
        assert!((v.depth[px] - 6.0).abs() < 1e-4, "depth {}", v.depth[px]);
        // Interpolated normal: unit length, tilted towards +x part-way across.
        let m = &v.normal[px * 3..px * 3 + 3];
        assert!(((m[0] * m[0] + m[1] * m[1] + m[2] * m[2]).sqrt() - 1.0).abs() < 1e-5);
        assert!(m[0] > 0.1 && m[0] < 0.7, "nx {}", m[0]);
        // uv runs with x: x 5.25 of 2..8 is u ≈ .54.
        assert!((v.uv[px * 2] - 0.5417).abs() < 0.01, "u {}", v.uv[px * 2]);
        // Outside the quad nothing is drawn.
        assert!(v.depth[0].is_infinite());
        // Left view (-z) sees the same quad at depth z * scale = 14.
        let left = v.dims[0] * v.dims[1];
        assert!((v.depth[left + px] - 14.0).abs() < 1e-4);
    }

    #[test]
    fn nearer_triangle_wins() {
        let (mut p, mut n, mut uv, mut idx) = quad(3.0, 0.0);
        let (p2, n2, uv2, idx2) = quad(8.0, 0.0);
        p.extend(p2);
        n.extend(n2);
        uv.extend(uv2);
        idx.extend(idx2.iter().map(|i| i + 4));
        let mut v = GateViews::default();
        raster_views(&p, &n, &uv, &idx, [10, 6, 10], 1, &mut v).expect("raster");
        // From +z the z = 8 quad is nearer: depth 2.
        assert!((v.depth[3 * v.dims[0] + 5] - 2.0).abs() < 1e-4);
    }

    #[test]
    fn refuses_bad_host_input() {
        let (p, n, uv, idx) = quad(3.0, 0.0);
        let mut v = GateViews::default();
        assert_eq!(raster_views(&p, &n, &uv, &[0, 1, 9], [10, 6, 10], 1, &mut v), Err(RasterRefusal::BadIndex));
        assert_eq!(raster_views(&p, &n[..3], &uv, &idx, [10, 6, 10], 1, &mut v), Err(RasterRefusal::BadInput));
        assert_eq!(raster_views(&p, &n, &uv, &idx, [10, 6, 10], 0, &mut v), Err(RasterRefusal::BadInput));
        assert_eq!(raster_views(&p, &n, &uv, &idx, [0, 6, 10], 1, &mut v), Err(RasterRefusal::BadInput));
        let mut bad = p.clone();
        bad[0] = f32::NAN;
        assert_eq!(raster_views(&bad, &n, &uv, &idx, [10, 6, 10], 1, &mut v), Err(RasterRefusal::NotFinite));
        // No uvs is allowed.
        assert_eq!(raster_views(&p, &n, &[], &idx, [10, 6, 10], 1, &mut v), Ok(()));
    }
}
