//! The raw Rust↔TypeScript FFI layouts, written down once and read back by `test/ffi-abi.mjs` (#653 follow-up).
//!
//! The page reads `core.wasm` memory through typed-array views and uploads structs to the GPU by hand-written byte
//! constants (`ROOM_FLOATS`, `DEFORM_BYTES`, `BVH_INSTANCE_BYTES`, …). Nothing used to tie a constant on one side to the
//! struct on the other, so a field added in one language shifted every later one silently. This module is that tie:
//!
//! * [`RoomSignature`] and [`PathSignature`] are real Rust structs the core writes out through `write_to`. Rust
//!   reorders the fields of its own structs, so `offset_of!` says nothing about the wire: their offsets are measured by
//!   writing distinct marker values through `write_to` and finding where each lands. Their sizes are checked at compile
//!   time against the float counts of the wire form.
//! * `Deform`, `BvhTlasNode`, `BvhInstance` and `ClusterLight` live in WGSL and in TypeScript only. Their `#[repr(C)]`
//!   mirrors here carry the std140/storage layout the shaders declare, so the one table holds every shared layout.
//!
//! The table is exported as JSON (`abi_layout_json_ptr` / `abi_layout_json_len`, read-only, built once) and the test
//! compares every size, float count and offset with the TypeScript constants and with the WGSL struct text itself.
//! `CrashImpact` is the crash field's impact record, measured by reading markers through `Impact::read`; `CrashWheel`
//! its wheel envelope record, through `Wheel::read`; `CrashRig` the float counts and lanes of `Field::rig`.
//! HeroInstance and TubeLights are not here: this tree has no such struct on either side, so there is nothing to lock.

use crate::acoustics::{EarlyTap, PATH_FLOATS, PathSignature, ROOM_FLOATS, RoomSignature};
use core::mem::{offset_of, size_of};
use std::fmt::Write as _;
use std::sync::OnceLock;

/// `Deform` in `page/deform.ts` (`DEFORM_STRUCT`): `status`, then six `posR` and six `dirD` vec4s.
#[repr(C)]
pub struct Deform {
    pub status: [f32; 4],
    pub pos_r: [[f32; 4]; 6],
    pub dir_d: [[f32; 4]; 6],
}

/// `TlasNode` in `page/voxel-bvh.ts`: a vec3 and a u32 share each 16 bytes.
#[repr(C)]
pub struct BvhTlasNode {
    pub bmin: [f32; 3],
    pub miss_next: u32,
    pub bmax: [f32; 3],
    pub leaf_word: u32,
}

/// `BvhInstance` in `page/voxel-bvh.ts`.
#[repr(C)]
pub struct BvhInstance {
    pub pos_scale: [f32; 4],
    pub rot: [f32; 4],
    pub prev_pos_has: [f32; 4],
    pub prev_rot: [f32; 4],
    pub com_inv_scale: [f32; 4],
    pub instance_info: [u32; 4],
}

/// `ClusterLight` in `page/lights-cluster.ts` (and `restir.ts`, which reads the same records).
#[repr(C)]
pub struct ClusterLight {
    pub pos_range: [f32; 4],
    pub color_type: [f32; 4],
    pub dir_inner: [f32; 4],
    pub extra: [f32; 4],
}

// The wire forms the core writes by hand: one f32 per float, no padding. A field added to either struct without the
// matching `write_to` and `*_FLOATS` change stops the build here.
const _: () = assert!(size_of::<EarlyTap>() == 12);
const _: () = assert!(size_of::<RoomSignature>() == ROOM_FLOATS * 4);
const _: () = assert!(size_of::<PathSignature>() == PATH_FLOATS * 4);
// The layouts the shaders declare (WGSL storage/uniform rules: vec4 is 16 bytes, vec3 + u32 packs to 16).
const _: () = assert!(size_of::<Deform>() == 13 * 16);
const _: () = assert!(size_of::<BvhTlasNode>() == 32);
const _: () = assert!(size_of::<BvhInstance>() == 96);
const _: () = assert!(size_of::<ClusterLight>() == 64);

/// `"Name":{"size":N,"floats":F,"offsets":{"field":N,…}}`, one per `#[repr(C)]` mirror. `floats` is `size / 4`, the count of
/// 32-bit lanes the other side reads, which is what the TypeScript `*_FLOATS` constants say.
macro_rules! layout {
    ($out:expr, $ty:ty, $($field:ident),+ $(,)?) => {{
        let _ = write!($out, "\"{}\":{{\"size\":{},\"floats\":{},\"offsets\":{{", stringify!($ty), size_of::<$ty>(), size_of::<$ty>() / 4);
        let mut first = true;
        $(
            if !first { $out.push(','); }
            first = false;
            let _ = write!($out, "\"{}\":{}", stringify!($field), offset_of!($ty, $field));
        )+
        let _ = first;
        $out.push_str("}},");
    }};
}

/// The byte offset in `out` of the lane holding `marker` (markers are distinct whole numbers, so exact equality is safe).
fn wire_offset(out: &[f32], marker: f32) -> usize {
    out.iter().position(|v| *v == marker).expect("marker not written by write_to") * 4
}

/// `RoomSignature` as `write_to` lays it out: distinct markers in, the lane each one comes out at.
fn room_json(s: &mut String) {
    let mut sig = RoomSignature::open_air();
    sig.enclosure = 1.0;
    sig.mean_free_path_m = 2.0;
    sig.rt60_s = 3.0;
    sig.hf_damping = 4.0;
    sig.wet_gain = 5.0;
    sig.er_gain = 6.0;
    sig.avg_absorption = 7.0;
    sig.slap_echo = 8.0;
    for (i, tap) in sig.taps.iter_mut().enumerate() {
        let base = 10.0 + 10.0 * i as f32;
        *tap = EarlyTap { delay_s: base, gain: base + 1.0, pan: base + 2.0 };
    }
    let mut out = [0.0f32; ROOM_FLOATS];
    sig.write_to(&mut out);
    let tap0 = [10.0, 11.0, 12.0].iter().map(|m| wire_offset(&out, *m)).min().unwrap_or(0);
    let _ = write!(
        s,
        "\"RoomSignature\":{{\"size\":{},\"floats\":{},\"offsets\":{{\"enclosure\":{},\"mean_free_path_m\":{},\"rt60_s\":{},\"hf_damping\":{},\"wet_gain\":{},\"er_gain\":{},\"avg_absorption\":{},\"slap_echo\":{},\"taps\":{},\"tap_delay_s\":{},\"tap_gain\":{},\"tap_pan\":{},\"tap_stride\":{},\"tap_count\":{}}}}},",
        size_of::<RoomSignature>(),
        size_of::<RoomSignature>() / 4,
        wire_offset(&out, 1.0),
        wire_offset(&out, 2.0),
        wire_offset(&out, 3.0),
        wire_offset(&out, 4.0),
        wire_offset(&out, 5.0),
        wire_offset(&out, 6.0),
        wire_offset(&out, 7.0),
        wire_offset(&out, 8.0),
        tap0,
        wire_offset(&out, 10.0) - tap0,
        wire_offset(&out, 11.0) - tap0,
        wire_offset(&out, 12.0) - tap0,
        wire_offset(&out, 20.0) - wire_offset(&out, 10.0),
        sig.taps.len(),
    );
}

/// `PathSignature` as `write_to` lays it out.
/// The crash field's impact record (`crash_field.rs` `Impact::read`): where each field lands, found by reading a record
/// of distinct markers, against the page's `CRASH_IMPACT_LANES` (`deform.ts`).
fn crash_impact_json(s: &mut String) {
    use crate::crash_field::{IMPACT_FLOATS, Impact};
    let mut record = [0.0f32; IMPACT_FLOATS];
    for (i, v) in record.iter_mut().enumerate() {
        *v = 1.0 + i as f32;
    }
    let hit = Impact::read(&record);
    let lane = |v: f32| record.iter().position(|r| *r == v).map_or(usize::MAX, |i| i * 4);
    let _ = write!(
        s,
        "\"CrashImpact\":{{\"size\":{},\"floats\":{},\"offsets\":{{\"point\":{},\"inward\":{},\"closing_speed\":{},\"impulse\":{}}}}},",
        IMPACT_FLOATS * 4,
        IMPACT_FLOATS,
        lane(hit.point[0]),
        lane(hit.inward[0]),
        lane(hit.closing_speed),
        lane(hit.impulse),
    );
}

/// The crash field's wheel envelope record (`crash_field.rs` `Wheel::read`), against the page's `CRASH_WHEEL_LANES`.
fn crash_wheel_json(s: &mut String) {
    use crate::crash_field::{WHEEL_FLOATS, Wheel};
    // Distinct markers, with the axis lane (which must read 0, 1 or 2) found by trying each lane as the axis.
    let mut lanes = [usize::MAX; 4];
    for axis_lane in 0..WHEEL_FLOATS {
        let mut record = [0.0f32; WHEEL_FLOATS];
        for (i, v) in record.iter_mut().enumerate() {
            *v = if i == axis_lane { 2.0 } else { 10.0 + i as f32 };
        }
        let Some(w) = Wheel::read(&record) else { continue };
        if w.axis != 2 {
            continue;
        }
        let lane = |v: f32| record.iter().position(|r| *r == v).map_or(usize::MAX, |i| i * 4);
        lanes = [lane(w.centre[0]), lane(w.radius), lane(w.half_width), axis_lane * 4];
        break;
    }
    let _ = write!(
        s,
        "\"CrashWheel\":{{\"size\":{},\"floats\":{},\"offsets\":{{\"center\":{},\"radius\":{},\"half_width\":{},\"axis\":{}}}}},",
        WHEEL_FLOATS * 4,
        WHEEL_FLOATS,
        lanes[0],
        lanes[1],
        lanes[2],
        lanes[3],
    );
}

/// The crash field's rig (`crash_field.rs` `Field::rig`): its input and output float counts and where the hood, the
/// seams and the half extents sit in the output, against the page's `CRASH_RIG_*` and the hero shader's `rig` array.
fn crash_rig_json(s: &mut String) {
    use crate::crash_field::{RIG_FENDER_OUT, RIG_GROUP_IN, RIG_GROUPS, RIG_HALF_OUT, RIG_HOOD_OUT, RIG_IN_FLOATS, RIG_OUT_FLOATS, RIG_SEAM_OUT};
    let _ = write!(
        s,
        "\"CrashRig\":{{\"size\":{},\"floats\":{},\"in_floats\":{},\"groups\":{},\"group_in\":{},\"offsets\":{{\"hood\":{},\"seam\":{},\"fender\":{},\"half\":{}}}}},",
        RIG_OUT_FLOATS * 4,
        RIG_OUT_FLOATS,
        RIG_IN_FLOATS,
        RIG_GROUPS,
        RIG_GROUP_IN,
        RIG_HOOD_OUT * 4,
        RIG_SEAM_OUT * 4,
        RIG_FENDER_OUT * 4,
        RIG_HALF_OUT * 4,
    );
}

fn path_json(s: &mut String) {
    let mut sig = PathSignature::clear([6.0, 7.0, 8.0]);
    sig.transmission = 1.0;
    sig.occlusion = 2.0;
    sig.diffraction = 3.0;
    sig.cutoff_hz = 4.0;
    sig.direct_transmission = 5.0;
    let mut out = [0.0f32; PATH_FLOATS];
    sig.write_to(&mut out);
    let _ = write!(
        s,
        "\"PathSignature\":{{\"size\":{},\"floats\":{},\"offsets\":{{\"transmission\":{},\"occlusion\":{},\"diffraction\":{},\"cutoff_hz\":{},\"direct_transmission\":{},\"apparent_dir\":{}}}}},",
        size_of::<PathSignature>(),
        size_of::<PathSignature>() / 4,
        wire_offset(&out, 1.0),
        wire_offset(&out, 2.0),
        wire_offset(&out, 3.0),
        wire_offset(&out, 4.0),
        wire_offset(&out, 5.0),
        wire_offset(&out, 6.0),
    );
}

fn living_damage_json(s: &mut String) {
    use crate::bodies::{
        LIVING_DAMAGE_CARVED_WHEELS, LIVING_DAMAGE_DETACHED_PANELS, LIVING_DAMAGE_DETACHED_WHEELS,
        LIVING_DAMAGE_FLAGS, LIVING_DAMAGE_HULL_CRUSH, LIVING_DAMAGE_PANEL_HEALTH, LIVING_DAMAGE_WEAR,
        LIVING_DAMAGE_WHEEL_HEALTH, LIVING_DAMAGE_WORDS,
    };
    let _ = write!(
        s,
        "\"LivingDamage\":{{\"size\":{},\"floats\":{},\"offsets\":{{\"wear\":{},\"flags\":{},\"detached_wheels\":{},\"carved_wheels\":{},\"detached_panels\":{},\"wheel_health\":{},\"panel_health\":{},\"hull_crush\":{}}}}},",
        LIVING_DAMAGE_WORDS * 4,
        LIVING_DAMAGE_WORDS,
        LIVING_DAMAGE_WEAR * 4,
        LIVING_DAMAGE_FLAGS * 4,
        LIVING_DAMAGE_DETACHED_WHEELS * 4,
        LIVING_DAMAGE_CARVED_WHEELS * 4,
        LIVING_DAMAGE_DETACHED_PANELS * 4,
        LIVING_DAMAGE_WHEEL_HEALTH * 4,
        LIVING_DAMAGE_PANEL_HEALTH * 4,
        LIVING_DAMAGE_HULL_CRUSH * 4,
    );
}

/// The whole table as JSON text.
pub fn layout_json() -> String {
    let mut s = String::from("{\"version\":1,\"structs\":{");
    room_json(&mut s);
    path_json(&mut s);
    crash_impact_json(&mut s);
    crash_wheel_json(&mut s);
    crash_rig_json(&mut s);
    living_damage_json(&mut s);
    layout!(s, Deform, status, pos_r, dir_d);
    layout!(s, BvhTlasNode, bmin, miss_next, bmax, leaf_word);
    layout!(s, BvhInstance, pos_scale, rot, prev_pos_has, prev_rot, com_inv_scale, instance_info);
    layout!(s, ClusterLight, pos_range, color_type, dir_inner, extra);
    s.pop(); // the last comma
    s.push_str("}}");
    s
}

static JSON: OnceLock<String> = OnceLock::new();

/// Address of the read-only layout table (UTF-8 JSON) in the instance's memory. Read `abi_layout_json_len()` bytes.
#[unsafe(no_mangle)]
pub extern "C" fn abi_layout_json_ptr() -> usize {
    JSON.get_or_init(layout_json).as_ptr() as usize
}

/// Byte length of the layout table.
#[unsafe(no_mangle)]
pub extern "C" fn abi_layout_json_len() -> usize {
    JSON.get_or_init(layout_json).len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_names_every_shared_struct_with_exact_sizes() {
        let j = layout_json();
        for needle in [
            "\"RoomSignature\":{\"size\":80,\"floats\":20,",
            "\"PathSignature\":{\"size\":32,\"floats\":8,",
            "\"Deform\":{\"size\":208,",
            "\"BvhTlasNode\":{\"size\":32,",
            "\"BvhInstance\":{\"size\":96,",
            "\"ClusterLight\":{\"size\":64,",
            "\"CrashImpact\":{\"size\":32,\"floats\":8,\"offsets\":{\"point\":0,\"inward\":12,\"closing_speed\":24,\"impulse\":28}}",
        ] {
            assert!(j.contains(needle), "{needle} missing from {j}");
        }
        assert!(j.contains("\"taps\":32"), "{j}");
        assert!(j.contains("\"tap_stride\":12"), "{j}");
        assert!(j.contains("\"enclosure\":0,"), "{j}");
        assert!(j.contains("\"apparent_dir\":20"), "{j}");
        assert!(j.contains("\"instance_info\":80"), "{j}");
    }

    #[test]
    fn table_is_well_formed() {
        let j = layout_json();
        assert!(j.starts_with("{\"version\":1,\"structs\":{") && j.ends_with("}}}"), "{j}");
        assert_eq!(j.matches('{').count(), j.matches('}').count());
        assert!(!j.contains(",}") && !j.contains(",,"), "{j}");
    }
}
