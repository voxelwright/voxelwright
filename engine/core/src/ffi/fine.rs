//! Fine-voxel meshing, RLE codec, coarsening, and vehicle sculptor FFI exports (#1499).

use super::INSTANCE;
use crate::*;

// ── Fine-voxel geometry, RLE and vehicle sculptors (fine.rs, #139) ──────────

#[unsafe(no_mangle)]
pub extern "C" fn fine_cells_room(n: usize) -> *mut u16 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.prepare_cells(n)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_cells_ptr() -> *const u16 {
    INSTANCE.with_borrow(|i| i.fine_buf.cells.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_out_cells_ptr() -> *const u16 {
    INSTANCE.with_borrow(|i| i.fine_buf.out_cells.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_bytes_room(n: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.bytes.resize(n, 0);
        i.fine_buf.bytes.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_bytes_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.fine_buf.bytes.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_bytes_len() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.bytes.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_palette_room(n: usize) -> *mut u16 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.palette.resize(n, 0);
        i.fine_buf.palette.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_palette_ptr() -> *const u16 {
    INSTANCE.with_borrow(|i| i.fine_buf.palette.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_palette_len() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.palette.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_params_room(n: usize) -> *mut f64 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.params.resize(n, 0.0);
        i.fine_buf.params.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.fine_buf.faces.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_smooth_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.fine_buf.smooth.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_filled() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.filled)
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_swap_out_to_cells() {
    INSTANCE.with_borrow_mut(|i| {
        std::mem::swap(&mut i.fine_buf.cells, &mut i.fine_buf.out_cells);
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_unrun_b64(n: usize) -> i32 {
    INSTANCE.with_borrow_mut(|i| fine::unrun_b64(&mut i.fine_buf, n))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_encode_runs(n: usize, from_out: u32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let fb = &mut i.fine_buf;
        let src = if from_out != 0 {
            &fb.out_cells[..n.min(fb.out_cells.len())]
        } else {
            &fb.cells[..n.min(fb.cells.len())]
        };
        fine::encode_runs(src, &mut fb.palette, &mut fb.raw_bytes, &mut fb.bytes);
        fb.bytes.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces(w: usize, h: usize, d: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::faces_square(&mut i.fine_buf, w, h, d))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces_smooth(w: usize, h: usize, d: usize, reach: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::faces_with_smooth(&mut i.fine_buf, w, h, d, reach))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_surface_room(n: usize) -> *mut u32 {
    INSTANCE.with_borrow_mut(|i| {
        i.fine_buf.surface.resize(n, 0);
        i.fine_buf.surface.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_surface_ptr() -> *const u32 {
    INSTANCE.with_borrow(|i| i.fine_buf.surface.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_surface_len() -> usize {
    INSTANCE.with_borrow(|i| i.fine_buf.surface.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_faces_smooth_baked(w: usize, h: usize, d: usize, reach: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::faces_with_smooth_baked(&mut i.fine_buf, w, h, d, reach))
}

/// Releases phone-tier `FineBuf` input/output capacity after JS copies results out (#544).
#[unsafe(no_mangle)]
pub extern "C" fn fine_trim() {
    INSTANCE.with_borrow_mut(|i| i.fine_buf.trim_phone());
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_outside_air(w: usize, h: usize, d: usize) -> usize {
    INSTANCE.with_borrow_mut(|i| fine::outside_air(&mut i.fine_buf, w, h, d))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_out_air_ptr() -> *const u8 {
    INSTANCE.with_borrow(|i| i.fine_buf.out_air.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_decode_surface_b64() -> i32 {
    INSTANCE.with_borrow_mut(|i| fine::decode_surface_b64(&mut i.fine_buf))
}

#[unsafe(no_mangle)]
pub extern "C" fn fine_encode_surface_b64() -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let fb = &mut i.fine_buf;
        fine::encode_surface_b64(&fb.surface, &mut fb.raw_bytes, &mut fb.bytes);
        fb.bytes.len()
    })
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

