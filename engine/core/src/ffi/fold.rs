//! What a world's file is made short with (#2447, engine/serve/fold.mjs): `crate::fold`, asked from outside.

use super::INSTANCE;
use crate::fold::LastWords;
use std::cell::RefCell;

thread_local! {
    static FOLD: RefCell<(LastWords, Vec<i32>)> = RefCell::new((LastWords::default(), Vec::new()));
}

/// Rows of cells, in the order they were done: `words` whole numbers in the edits' room (`edits_room`), x0, x1, y, z
/// and kind for each. Of each cell the last word is held until it is taken.
#[unsafe(no_mangle)]
pub extern "C" fn fold_put(words: usize) {
    INSTANCE.with_borrow(|i| {
        FOLD.with_borrow_mut(|(held, _)| {
            for &[x0, x1, y, z, kind] in i.edits.get(..words).unwrap_or(&i.edits).as_chunks::<5>().0 {
                held.put(x0, x1, y, z, kind);
            }
        });
    });
}

/// Takes out what is held of the cells of a box, as `EDIT` records at `fold_words`. Returns how many words they are.
#[unsafe(no_mangle)]
pub extern "C" fn fold_take(x0: i32, y0: i32, z0: i32, x1: i32, y1: i32, z1: i32) -> usize {
    FOLD.with_borrow_mut(|(held, out)| {
        out.clear();
        held.take([x0, y0, z0], [x1, y1, z1], out);
        out.len()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn fold_words() -> *const i32 {
    FOLD.with_borrow(|(_, out)| out.as_ptr())
}
