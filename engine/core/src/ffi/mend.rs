//! What a world's process asks when it puts holes back (#2447, engine/mends.mjs).

use super::{INSTANCE, begin_out, moving};

/// Rows that put a box's cells back to what the ground's tiles (or the town's rules) made there, as whole numbers at
/// `world_mend_words`: x0, x1, y, z, kind for each. Only what of the box lies in the 64³ sector of its low corner is
/// looked at. Returns how many numbers there are.
#[unsafe(no_mangle)]
pub extern "C" fn world_mend_rows(x0: i32, y0: i32, z0: i32, x1: i32, y1: i32, z1: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let mut out = std::mem::take(&mut i.mended);
        out.clear();
        moving(i).ground.mend_rows([x0, y0, z0], [x1, y1, z1], &mut out);
        i.mended = out;
        i.mended.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn world_mend_words() -> *const i32 {
    INSTANCE.with_borrow(|i| i.mended.as_ptr())
}

/// `world_edit(-1)` for rows of `world_mend_rows`, some at a time: a street lamp of which only half is back is not one
/// that was cut, and one that lies about goes once it stands again.
#[unsafe(no_mangle)]
pub extern "C" fn world_give_back() {
    super::bodies::tell_world_edit(-1, None, false, true);
}

/// How many bodies reach into a box of cells that keep it as it is: a car, someone lying down, a piece that moves.
#[unsafe(no_mangle)]
pub extern "C" fn world_bodies_in(x0: i32, y0: i32, z0: i32, x1: i32, y1: i32, z1: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).bodies_in([x0, y0, z0], [x1, y1, z1]))
}

/// How many cells burn in a box of cells, the world's and those of what lies or flies there.
#[unsafe(no_mangle)]
pub extern "C" fn world_burning_in(x0: i32, y0: i32, z0: i32, x1: i32, y1: i32, z1: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| moving(i).burning_in([x0, y0, z0], [x1, y1, z1]))
}

/// Takes away the loose pieces that lie at rest in a box of cells. Returns how many words tell it, at `bodies_words`.
#[unsafe(no_mangle)]
pub extern "C" fn world_clear_ruins(x0: i32, y0: i32, z0: i32, x1: i32, y1: i32, z1: i32) -> usize {
    INSTANCE.with_borrow_mut(|i| {
        let b = begin_out(i);
        b.clear_ruins([x0, y0, z0], [x1, y1, z1]);
        b.out.len()
    })
}
