//! A Brotli decoder for the page (#1113, engine/page/brotli.ts). The stored `.br` copies of the city's files are free
//! static assets, but Chromium has no `DecompressionStream('brotli')`; this decodes them in wasm instead.
//!
//! The caller writes the input at `input(n)`, calls `decode(n)` and reads the result at `output()`, of the length it
//! returned. One buffer each, reused: a context decodes one file at a time.
use std::io::Read;
mod far;

/// The most one file may decode to: about 20 times the largest release file (13 MB), so a corrupt or hostile stream
/// is refused with -1 instead of growing memory until the instance traps.
pub const MOST: usize = 256 << 20;

thread_local! {
    static INPUT: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
    static OUTPUT: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Where to write `n` bytes of input (valid until the next call here).
#[no_mangle]
pub extern "C" fn input(n: usize) -> *mut u8 {
    INPUT.with_borrow_mut(|v| {
        v.clear();
        v.resize(n, 0);
        v.as_mut_ptr()
    })
}

/// Decodes the `n` bytes written at `input(n)`. Returns the decoded length, or -1 when the stream is not valid Brotli
/// or would decode to more than `MOST` bytes.
#[no_mangle]
pub extern "C" fn decode(n: usize) -> isize {
    INPUT.with_borrow(|input| {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            let reader = brotli_decompressor::Decompressor::new(&input[..n.min(input.len())], 1 << 16);
            match reader.take(MOST as u64 + 1).read_to_end(out) {
                Ok(_) if out.len() <= MOST => out.len() as isize,
                _ => {
                    *out = Vec::new();
                    -1
                }
            }
        })
    })
}

/// The decoded bytes of the last `decode` (valid until the next call here).
#[no_mangle]
pub extern "C" fn output() -> *const u8 {
    OUTPUT.with_borrow(|v| v.as_ptr())
}

/// Drops oversized scratch allocations (> 256 KiB) after the caller has copied the decoded bytes out (#544).
#[no_mangle]
pub extern "C" fn trim() {
    const KEEP_CAP: usize = 256 << 10;
    INPUT.with_borrow_mut(|v| {
        v.clear();
        if v.capacity() > KEEP_CAP {
            v.shrink_to(0);
        }
    });
    OUTPUT.with_borrow_mut(|v| {
        v.clear();
        if v.capacity() > KEEP_CAP {
            v.shrink_to(0);
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_garbage() {
        let p = super::input(4);
        unsafe { std::ptr::copy_nonoverlapping([0xffu8, 0xff, 0xff, 0xff].as_ptr(), p, 4) };
        assert_eq!(super::decode(4), -1);
    }

    #[test]
    fn decodes_a_known_stream() {
        // "hello" as one uncompressed meta-block.
        let enc = [0x0bu8, 0x02, 0x80, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x03];
        let p = super::input(enc.len());
        unsafe { std::ptr::copy_nonoverlapping(enc.as_ptr(), p, enc.len()) };
        assert_eq!(super::decode(enc.len()), 5);
        assert_eq!(unsafe { std::slice::from_raw_parts(super::output(), 5) }, b"hello");
    }

    #[test]
    fn trim_releases_oversized_buffers() {
        let _ = super::input(512 << 10);
        super::OUTPUT.with_borrow_mut(|v| v.resize(512 << 10, 1));
        super::trim();
        super::INPUT.with_borrow(|v| assert_eq!(v.capacity(), 0));
        super::OUTPUT.with_borrow(|v| assert_eq!(v.capacity(), 0));
    }
}
