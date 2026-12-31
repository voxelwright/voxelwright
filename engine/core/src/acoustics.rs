//! Real-time deterministic voxel-raytraced acoustics over Voxelwright's live 10 cm cell world (#601).
//!
//! Computes two zero-allocation, zero-panic acoustic queries directly against `Ground` (including
//! live blasts, carved holes, and dynamic edits) or any [`VoxelQuery`] world:
//!
//! 1. **Listener room signature (`probe_room`)**: casts 32–64 deterministic Fibonacci-sphere rays
//!    using precomputed direction & reciprocal-step tables (no per-ray trig or divisions in Wasm)
//!    to measure architectural enclosure, mean free path, Sabine/Eyring RT60, material HF damping,
//!    opposing-wall slap-echo index, and up to 4 spatialized early-reflection delay taps
//!    `(delay_s, gain, pan)`.
//! 2. **Source-to-listener occlusion & breach diffraction (`probe_path`)**: traces exact
//!    Amanatides-Woo DDA transmission weighted by `perception::MATERIAL_ATTENUATION`, then probes
//!    deterministic perpendicular rings around any blocking wall to detect real carved holes,
//!    doorways, and windows so blasting an opening immediately floods outside sound into a room
//!    and bends its apparent arrival direction toward the breach.
//!
//! Units and frame (`game-math`): fine cells (`10 cm` per cell, `10.0` cells/m), right-handed
//! (`+x` east, `+y` up, `+z` south). Camera/listener yaw `0` faces north (`-z`), `+` turns
//! clockwise (`north -> east`), so `ahead = (sin yaw, 0, -cos yaw)` and `right = (cos yaw, 0, sin yaw)`.

use crate::perception::{MATERIAL_ATTENUATION, VoxelQuery};
use std::cell::RefCell;

/// Fine cells per metre (`10 cm` voxel grid).
pub const CELLS_PER_METER: f32 = 10.0;
/// Metres per fine cell.
pub const METERS_PER_CELL: f32 = 0.1;
/// Speed of sound in air at ~20 °C (metres per second).
pub const SPEED_OF_SOUND: f32 = 343.0;

/// Number of `f32` values written by [`probe_room`] into the zero-copy room output buffer.
///
/// Layout:
/// - `[0]`: `enclosure` (`0.0..=1.0`, sky + horizontal wall closure, excluding flat ground)
/// - `[1]`: `mean_free_path_m` (`0.5..=64.0`, metres)
/// - `[2]`: `rt60_s` (`0.15..=6.5`, seconds)
/// - `[3]`: `hf_damping` (`0.05..=0.95`, `0` = bright concrete/metal, `1` = dark foliage/earth)
/// - `[4]`: `wet_gain` (`0.04..=0.85`, suggested FDN reverb wet return gain)
/// - `[5]`: `er_gain` (`0.0..=1.0`, master early-reflection return gain)
/// - `[6]`: `avg_absorption` (`0.04..=1.0`, effective Sabine absorption including open-sky escape)
/// - `[7]`: `slap_echo` (`0.0..=1.0`, opposing hard-wall slap/canyon flutter strength)
/// - `[8..20]`: 4 early-reflection taps × 3 floats `[delay_s, gain, pan]`
pub const ROOM_FLOATS: usize = 20;

/// Number of `f32` values written by [`probe_path`] into the zero-copy path output buffer.
///
/// Layout:
/// - `[0]`: `transmission` (`0.0..=1.0`, combined direct + diffracted energy gain)
/// - `[1]`: `occlusion` (`0.0..=1.0`, `1.0 - transmission`)
/// - `[2]`: `diffraction` (`0.0..=1.0`, additional energy arriving via carved doorway/window/breach)
/// - `[3]`: `cutoff_hz` (`240.0..=20000.0`, acoustic low-pass filter cutoff)
/// - `[4]`: `direct_transmission` (`0.0..=1.0`, straight-line wall transmission without diffraction)
/// - `[5]`: `apparent_dx` (unit X from listener toward apparent arrival direction)
/// - `[6]`: `apparent_dy` (unit Y)
/// - `[7]`: `apparent_dz` (unit Z)
pub const PATH_FLOATS: usize = 8;

/// Maximum ray count supported by the precomputed Fibonacci tables.
pub const MAX_RAYS: usize = 64;
/// Default listener room ray count.
pub const DEFAULT_RAYS: u32 = 48;
/// Default maximum room probe distance in fine cells (32 m).
pub const DEFAULT_ROOM_RANGE: f32 = 320.0;
/// Maximum early-reflection delay tap supported by `dsp.ts` (seconds).
const MAX_ER_DELAY_S: f32 = 0.24;
const MIN_ER_DELAY_S: f32 = 0.004;
/// Coordinate clamp before `floor() as i32` to avoid `i32` overflow/saturation UB on extreme floats.
const COORD_LIMIT: f32 = 10_000_000.0;
/// What a detour's leg from the source may meet, and the whole detour: more, and it is a wall and no opening.
const SOURCE_LEG_ABSORPTION: f32 = 0.30;
const DETOUR_ABSORPTION: f32 = 0.35;
/// Cumulative absorption cap for straight-line transmission (`exp(-6.0) ~= 0.00248`).
const MAX_PATH_ABSORPTION: f32 = 6.0;
/// Hard DDA step ceiling per ray to guarantee bounded Wasm execution time.
const MAX_DDA_STEPS: i32 = 2048;

/// Broadband acoustic surface absorption coefficient α (`0.0..1.0`, fraction absorbed per bounce)
/// indexed by engine material id (`kind & 15`, matching `kinds.rs` and `perception.rs`).
pub const SURFACE_ABSORPTION: [f32; 16] = [
    1.00, // 0: air (escapes)
    0.55, // 1: earth
    0.06, // 2: rock
    0.62, // 3: grass
    0.58, // 4: sand
    0.04, // 5: water (acoustically reflective boundary)
    0.10, // 6: asphalt
    0.05, // 7: concrete (strong slap-echo, long RT60)
    0.08, // 8: brick
    0.12, // 9: plaster
    0.22, // 10: wood (warmer absorption)
    0.08, // 11: glass
    0.04, // 12: steel (metal, very reflective)
    0.72, // 13: leaves (foliage, scatters and absorbs heavily)
    0.18, // 14: roofing
    0.10, // 15: lamp
];

/// Surface high-frequency damping factor (`0.0..1.0`: `0` = crisp/bright, `1` = heavily damped HF)
/// indexed by engine material id (`kind & 15`).
pub const SURFACE_HF_DAMP: [f32; 16] = [
    0.50, // 0: air
    0.78, // 1: earth
    0.18, // 2: rock
    0.85, // 3: grass
    0.80, // 4: sand
    0.12, // 5: water
    0.25, // 6: asphalt
    0.15, // 7: concrete
    0.24, // 8: brick
    0.32, // 9: plaster
    0.52, // 10: wood
    0.16, // 11: glass
    0.10, // 12: steel
    0.90, // 13: leaves (foliage)
    0.42, // 14: roofing
    0.20, // 15: lamp
];

/// Per-cell (10 cm) high-frequency transmission loss when sound punches through a solid wall,
/// indexed by engine material id (`kind & 15`). Used to compute realistic muffled cutoff frequencies.
pub const TRANSMISSION_HF_LOSS: [f32; 16] = [
    0.00, // 0: air
    0.42, // 1: earth
    0.55, // 2: rock
    0.35, // 3: grass
    0.40, // 4: sand
    0.12, // 5: water
    0.48, // 6: asphalt
    0.58, // 7: concrete
    0.48, // 8: brick
    0.34, // 9: plaster
    0.32, // 10: wood
    0.22, // 11: glass (transmits more mids/highs than concrete)
    0.56, // 12: steel
    0.09, // 13: leaves (foliage lets most sound through)
    0.34, // 14: roofing
    0.24, // 15: lamp
];

/// Precomputed ray template: unit direction + DDA step sign & reciprocal delta per axis.
/// Eliminates all trig and float divisions from the per-ray hot loop in `wasm32`.
#[derive(Clone, Copy)]
struct RayDir {
    dx: f32,
    dy: f32,
    dz: f32,
    step_x: i32,
    step_y: i32,
    step_z: i32,
    t_delta_x: f32,
    t_delta_y: f32,
    t_delta_z: f32,
}

const fn make_ray_dir(d: [f32; 3]) -> RayDir {
    let (dx, dy, dz) = (d[0], d[1], d[2]);
    let (step_x, t_delta_x) = if dx > 1e-6 {
        (1, 1.0 / dx)
    } else if dx < -1e-6 {
        (-1, -1.0 / dx)
    } else {
        (0, f32::INFINITY)
    };
    let (step_y, t_delta_y) = if dy > 1e-6 {
        (1, 1.0 / dy)
    } else if dy < -1e-6 {
        (-1, -1.0 / dy)
    } else {
        (0, f32::INFINITY)
    };
    let (step_z, t_delta_z) = if dz > 1e-6 {
        (1, 1.0 / dz)
    } else if dz < -1e-6 {
        (-1, -1.0 / dz)
    } else {
        (0, f32::INFINITY)
    };
    RayDir {
        dx,
        dy,
        dz,
        step_x,
        step_y,
        step_z,
        t_delta_x,
        t_delta_y,
        t_delta_z,
    }
}

const fn make_ray_table<const N: usize>(raw: [[f32; 3]; N]) -> [RayDir; N] {
    let mut out = [make_ray_dir([1.0, 0.0, 0.0]); N];
    let mut i = 0;
    while i < N {
        out[i] = make_ray_dir(raw[i]);
        i += 1;
    }
    out
}

/// 32-direction deterministic golden-angle Fibonacci sphere (unit vectors).
const FIB_32: [RayDir; 32] = make_ray_table([
    [0.2480392, 0.9687500, 0.0000000], [-0.3117169, 0.9062500, 0.2855582],
    [0.0469246, 0.8437500, -0.5346812], [0.3797986, 0.7812500, 0.4953801],
    [-0.6846404, 0.7187500, -0.1211032], [0.6366501, 0.6562500, -0.4049847],
    [-0.2088905, 0.5937500, 0.7770622], [-0.3904874, 0.5312500, -0.7518597],
    [0.8297315, 0.4687500, 0.3030166], [-0.8446318, 0.4062500, 0.3486517],
    [0.3980173, 0.3437500, -0.8505399], [0.2872031, 0.2812500, 0.9156488],
    [-0.8442566, 0.2187500, -0.4892640], [0.9646798, 0.1562500, -0.2120821],
    [-0.5725964, 0.0937500, 0.8144595], [-0.1284479, 0.0312500, -0.9912238],
    [0.7642755, -0.0312500, 0.6441322], [-0.9947456, -0.0937500, 0.0411359],
    [0.7001232, -0.1562500, -0.6967161], [-0.0450727, -0.2187500, 0.9747394],
    [-0.6148466, -0.2812500, -0.7367917], [0.9306748, -0.3437500, 0.1252210],
    [-0.7500691, -0.4062500, 0.5218786], [0.1938747, -0.4687500, -0.8617923],
    [0.4212191, -0.5312500, 0.7350836], [-0.7665838, -0.5937500, -0.2445612],
    [0.6849679, -0.6562500, -0.3164726], [-0.2684162, -0.7187500, 0.6413667],
    [-0.2112681, -0.7812500, -0.5873791], [0.4751134, -0.8437500, 0.2497063],
    [-0.4087790, -0.9062500, 0.1077528], [0.1341490, -0.9687500, -0.2086324],
]);

/// 48-direction deterministic golden-angle Fibonacci sphere (unit vectors).
const FIB_48: [RayDir; 48] = make_ray_table([
    [0.2030582, 0.9791667, 0.0000000], [-0.2565935, 0.9375000, 0.2350607],
    [0.0388511, 0.8958333, -0.4426886], [0.3163878, 0.8541667, 0.4126719],
    [-0.5740497, 0.8125000, -0.1015413], [0.5375032, 0.7708333, -0.3419156],
    [-0.1776566, 0.7291667, 0.6608737], [-0.3347035, 0.6875000, -0.6444512],
    [0.7171515, 0.6458333, 0.2619026], [-0.7365721, 0.6041667, 0.3040463],
    [0.3504347, 0.5625000, -0.7488586], [0.2554862, 0.5208333, 0.8145302],
    [-0.7594166, 0.4791667, -0.4400974], [0.8782448, 0.4375000, -0.1930797],
    [-0.5281542, 0.3958333, 0.7512450], [-0.1201809, 0.3541667, -0.9274279],
    [0.7263537, 0.3125000, 0.6121716], [-0.9618042, 0.2708333, 0.0397736],
    [0.6899655, 0.2291667, -0.6866078], [-0.0453722, 0.1875000, 0.9812161],
    [-0.6338594, 0.1458333, -0.7595754], [0.9856779, 0.1041667, 0.1326216],
    [-0.8192535, 0.0625000, 0.5700153], [0.2194337, 0.0208333, -0.9754049],
    [0.4970730, -0.0208333, 0.8674586], [-0.9508302, -0.0625000, -0.3033408],
    [0.9028526, -0.1041667, -0.4171408], [-0.3819338, -0.1458333, 0.9126112],
    [-0.3324497, -0.1875000, -0.9242948], [0.8616321, -0.2291667, 0.4528497],
    [-0.9308307, -0.2708333, 0.2453640], [0.5137514, -0.3125000, -0.7990014],
    [0.1583976, -0.3541667, 0.9216703], [-0.7260469, -0.3958333, -0.5622916],
    [0.8961482, -0.4375000, -0.0742440], [-0.5960442, -0.4791667, 0.6443063],
    [0.0041644, -0.5208333, -0.8536482], [0.5555128, -0.5625000, 0.6123718],
    [-0.7934575, -0.6041667, -0.0735375], [0.6081559, -0.6458333, -0.4615687],
    [-0.1299751, -0.6875000, 0.7144580], [-0.3644813, -0.7291667, -0.5791972],
    [0.6143820, -0.7708333, 0.1683766], [-0.5186526, -0.8125000, 0.2661639],
    [0.1807605, -0.8541667, -0.4875704], [0.1675541, -0.8958333, 0.4115924],
    [-0.3144589, -0.9375000, -0.1490280], [0.1940450, -0.9791667, -0.0598262],
]);

/// 64-direction deterministic golden-angle Fibonacci sphere (unit vectors).
const FIB_64: [RayDir; 64] = make_ray_table([
    [0.1760848, 0.9843750, 0.0000000], [-0.2231107, 0.9531250, 0.2043877],
    [0.0338764, 0.9218750, -0.3860037], [0.2766806, 0.8906250, 0.3608808],
    [-0.5035292, 0.8593750, -0.0890672], [0.4729615, 0.8281250, -0.3008594],
    [-0.1568384, 0.7968750, 0.5834312], [-0.2964956, 0.7656250, -0.5708842],
    [0.6375587, 0.7343750, 0.2328354], [-0.6572709, 0.7031250, 0.2713119],
    [0.3139277, 0.6718750, -0.6708453], [0.2298063, 0.6406250, 0.7326586],
    [-0.6860105, 0.6093750, -0.3975571], [0.7969169, 0.5781250, -0.1751999],
    [-0.4815066, 0.5468750, 0.6848935], [-0.1101098, 0.5156250, -0.8497098],
    [0.6689612, 0.4843750, 0.5638012], [-0.8906857, 0.4531250, 0.0368327],
    [0.6426630, 0.4218750, -0.6395355], [-0.0425215, 0.3906250, 0.9195673],
    [-0.5979054, 0.3593750, -0.7164905], [0.9361982, 0.3281250, 0.1259641],
    [-0.7838510, 0.2968750, 0.5453831], [0.2115968, 0.2656250, -0.9405691],
    [0.4833325, 0.2343750, 0.8434797], [-0.9328318, 0.2031250, -0.2975988],
    [0.8942821, 0.1718750, -0.4131810], [-0.3822248, 0.1406250, 0.9133065],
    [-0.3364218, 0.1093750, -0.9353382], [0.8824839, 0.0781250, 0.4638088],
    [-0.9659071, 0.0468750, 0.2546100], [0.5407717, 0.0156250, -0.8410243],
    [0.1693555, -0.0156250, 0.9854312], [-0.7897541, -0.0468750, -0.6116300],
    [0.9935397, -0.0781250, -0.0823127], [-0.6750052, -0.1093750, 0.7296609],
    [0.0048298, -0.1406250, -0.9900512], [0.6618867, -0.1718750, 0.7296335],
    [-0.9749745, -0.2031250, -0.0903604], [0.7743723, -0.2343750, -0.5877210],
    [-0.1725539, -0.2656250, 0.9485086], [-0.5085938, -0.2968750, -0.8082064],
    [0.9110404, -0.3281250, 0.2496784], [-0.8302492, -0.3593750, 0.4260702],
    [0.3199986, -0.3906250, -0.8631413], [0.3418472, -0.4218750, 0.8397392],
    [-0.8055613, -0.4531250, -0.3817705], [0.8360278, -0.4843750, -0.2577563],
    [-0.4332245, -0.5156250, 0.7392208], [-0.1757751, -0.5468750, -0.8185541],
    [0.6651994, -0.5781250, 0.4725265], [-0.7867954, -0.6093750, 0.0980568],
    [0.4976995, -0.6406250, -0.5847178], [0.0269922, -0.6718750, 0.7401726],
    [-0.4991071, -0.7031250, -0.5064655], [0.6778585, -0.7343750, 0.0346594],
    [-0.4959101, -0.7656250, 0.4097456], [0.0834807, -0.7968750, -0.5983487],
    [0.3178958, -0.8281250, 0.4616831], [-0.4983241, -0.8593750, -0.1146632],
    [0.3956507, -0.8906250, -0.2241599], [-0.1195704, -0.9218750, 0.3685775],
    [-0.1255661, -0.9531250, -0.2752924], [0.1621000, -0.9843750, 0.0687711],
]);

/// Precomputed 8-direction ring offsets `(cos, sin)` for doorway/breach diffraction probing.
const DIFFRACT_RING: [[f32; 2]; 8] = [
    [1.0, 0.0],
    [core::f32::consts::FRAC_1_SQRT_2, core::f32::consts::FRAC_1_SQRT_2],
    [0.0, 1.0],
    [-core::f32::consts::FRAC_1_SQRT_2, core::f32::consts::FRAC_1_SQRT_2],
    [-1.0, 0.0],
    [-core::f32::consts::FRAC_1_SQRT_2, -core::f32::consts::FRAC_1_SQRT_2],
    [0.0, -1.0],
    [core::f32::consts::FRAC_1_SQRT_2, -core::f32::consts::FRAC_1_SQRT_2],
];

/// Concentric search radii (in fine 10 cm cells) around a blocking wall midpoint to locate
/// real carved breaches, windows, or doorways (`0.8 m` .. `6.4 m`).
const DIFFRACT_RADII: [f32; 5] = [8.0, 16.0, 28.0, 44.0, 64.0];

/// One early-reflection delay tap returned in [`RoomSignature`].
#[derive(Clone, Copy, Debug, Default)]
pub struct EarlyTap {
    pub delay_s: f32,
    pub gain: f32,
    pub pan: f32,
}

/// Acoustic signature of the space around the listener.
#[derive(Clone, Copy, Debug)]
pub struct RoomSignature {
    pub enclosure: f32,
    pub mean_free_path_m: f32,
    pub rt60_s: f32,
    pub hf_damping: f32,
    pub wet_gain: f32,
    pub er_gain: f32,
    pub avg_absorption: f32,
    pub slap_echo: f32,
    pub taps: [EarlyTap; 4],
}

impl Default for RoomSignature {
    fn default() -> Self {
        Self::open_air()
    }
}

impl RoomSignature {
    pub const fn open_air() -> Self {
        Self {
            enclosure: 0.0,
            mean_free_path_m: 32.0,
            rt60_s: 0.18,
            hf_damping: 0.45,
            wet_gain: 0.05,
            er_gain: 0.0,
            avg_absorption: 0.95,
            slap_echo: 0.0,
            taps: [
                EarlyTap { delay_s: 0.018, gain: 0.0, pan: -0.7 },
                EarlyTap { delay_s: 0.029, gain: 0.0, pan: 0.7 },
                EarlyTap { delay_s: 0.043, gain: 0.0, pan: -0.35 },
                EarlyTap { delay_s: 0.061, gain: 0.0, pan: 0.35 },
            ],
        }
    }

    pub fn write_to(&self, out: &mut [f32; ROOM_FLOATS]) {
        out[0] = self.enclosure;
        out[1] = self.mean_free_path_m;
        out[2] = self.rt60_s;
        out[3] = self.hf_damping;
        out[4] = self.wet_gain;
        out[5] = self.er_gain;
        out[6] = self.avg_absorption;
        out[7] = self.slap_echo;
        for (i, tap) in self.taps.iter().enumerate() {
            let base = 8 + i * 3;
            out[base] = tap.delay_s;
            out[base + 1] = tap.gain;
            out[base + 2] = tap.pan;
        }
    }
}

/// Source-to-listener acoustic path result (direct wall transmission + doorway/breach diffraction).
#[derive(Clone, Copy, Debug)]
pub struct PathSignature {
    pub transmission: f32,
    pub occlusion: f32,
    pub diffraction: f32,
    pub cutoff_hz: f32,
    pub direct_transmission: f32,
    pub apparent_dir: [f32; 3],
}

impl Default for PathSignature {
    fn default() -> Self {
        Self::clear([0.0, 0.0, -1.0])
    }
}

impl PathSignature {
    pub const fn clear(dir: [f32; 3]) -> Self {
        Self {
            transmission: 1.0,
            occlusion: 0.0,
            diffraction: 0.0,
            cutoff_hz: 20_000.0,
            direct_transmission: 1.0,
            apparent_dir: dir,
        }
    }

    pub fn write_to(&self, out: &mut [f32; PATH_FLOATS]) {
        out[0] = self.transmission;
        out[1] = self.occlusion;
        out[2] = self.diffraction;
        out[3] = self.cutoff_hz;
        out[4] = self.direct_transmission;
        out[5] = self.apparent_dir[0];
        out[6] = self.apparent_dir[1];
        out[7] = self.apparent_dir[2];
    }
}

/// Per-ray hit scratch entry reused inside [`AcousticsState`].
#[derive(Clone, Copy, Default)]
struct RayHit {
    hit: bool,
    is_floor: bool,
    dist_cells: f32,
    mat: u8,
    dx: f32,
    dy: f32,
    dz: f32,
    normal_axis: u8, // 0 = X, 1 = Y, 2 = Z
}

/// Reusable zero-allocation scratch and output state stored in `thread_local!`.
struct AcousticsState {
    room_out: [f32; ROOM_FLOATS],
    path_out: [f32; PATH_FLOATS],
    hits: [RayHit; MAX_RAYS],
    /// The look at the room and the way to the ear that are being found over several frames, if any.
    room_job: Option<RoomJob>,
    path_job: Option<PathJob>,
}

impl AcousticsState {
    const fn new() -> Self {
        Self {
            room_out: [0.0; ROOM_FLOATS],
            path_out: [0.0; PATH_FLOATS],
            hits: [RayHit {
                hit: false,
                is_floor: false,
                dist_cells: 0.0,
                mat: 0,
                dx: 0.0,
                dy: 0.0,
                dz: 0.0,
                normal_axis: 0,
            }; MAX_RAYS],
            room_job: None,
            path_job: None,
        }
    }
}

thread_local! {
    static ACOUSTICS: RefCell<AcousticsState> = const { RefCell::new(AcousticsState::new()) };
}

#[inline]
fn clamp_coord(v: f32) -> f32 {
    v.clamp(-COORD_LIMIT, COORD_LIMIT)
}

#[inline]
fn finite3(p: [f32; 3]) -> bool {
    p[0].is_finite() && p[1].is_finite() && p[2].is_finite()
}

/// Casts one unit-direction DDA ray from `origin` up to `max_dist` cells using precomputed steps.
#[inline]
fn trace_room_ray<W: VoxelQuery>(
    world: &mut W,
    ox: f32,
    oy: f32,
    oz: f32,
    sx0: i32,
    sy0: i32,
    sz0: i32,
    ray: &RayDir,
    max_dist: f32,
    max_steps: i32,
) -> RayHit {
    let mut ix = sx0;
    let mut iy = sy0;
    let mut iz = sz0;

    let mut t_max_x = if ray.step_x > 0 {
        ((ix + 1) as f32 - ox).max(0.0) * ray.t_delta_x
    } else if ray.step_x < 0 {
        (ox - ix as f32).max(0.0) * ray.t_delta_x
    } else {
        f32::INFINITY
    };
    let mut t_max_y = if ray.step_y > 0 {
        ((iy + 1) as f32 - oy).max(0.0) * ray.t_delta_y
    } else if ray.step_y < 0 {
        (oy - iy as f32).max(0.0) * ray.t_delta_y
    } else {
        f32::INFINITY
    };
    let mut t_max_z = if ray.step_z > 0 {
        ((iz + 1) as f32 - oz).max(0.0) * ray.t_delta_z
    } else if ray.step_z < 0 {
        (oz - iz as f32).max(0.0) * ray.t_delta_z
    } else {
        f32::INFINITY
    };

    let mut air_key = [i32::MIN; 3];
    let mut air_sector = false;
    let mut span_cache = (i32::MIN, i32::MIN, 0i32, -1i32);
    let mut last_air = (i32::MIN, i32::MIN, i32::MAX);

    for _ in 0..max_steps {
        let t_enter;
        
        
        let (axis, nsign) = if t_max_x <= t_max_y && t_max_x <= t_max_z {
            t_enter = t_max_x;
            ix += ray.step_x;
            t_max_x += ray.t_delta_x;
            (0u8, -(ray.step_x as i8))
        } else if t_max_y <= t_max_z {
            t_enter = t_max_y;
            iy += ray.step_y;
            t_max_y += ray.t_delta_y;
            (1u8, -(ray.step_y as i8))
        } else {
            t_enter = t_max_z;
            iz += ray.step_z;
            t_max_z += ray.t_delta_z;
            (2u8, -(ray.step_z as i8))
        };

        if t_enter >= max_dist {
            break;
        }

        let key = [ix >> 6, iy >> 6, iz >> 6];
        if key != air_key {
            air_key = key;
            air_sector = world.as_ground_mut().is_some_and(|g| g.is_sector_air(key, &mut span_cache));
        }
        if air_sector {
            continue;
        }
        if ray.step_y >= 0 && ix == last_air.0 && iz == last_air.1 && iy > last_air.2 {
            continue;
        }

        // Acoustic room rays never trigger synchronous `House::build`; built houses & edits remain exact (#2855).
        let k = world.voxel_kind_distant(ix, iy, iz);
        if k == 0 && ray.step_y >= 0 && (ix != last_air.0 || iz != last_air.1) {
            if let Some(a) = world.as_ground_mut().and_then(|g| g.unedited_air_above(key, ix, iz)) {
                last_air = (ix, iz, a);
            }
        }
        if k != 0 {
            let mat = (k & 15) as u8;
            if mat != 0 {
                // Upward-facing horizontal surface or steep downward ground below the listener's head
                // counts as floor/ground rather than an enclosing wall so standing on an open plain
                // or flying over rooftops reads as open air.
                let is_floor = (axis == 1 && nsign > 0 && (iy as f32) <= oy - 3.0)
                    || (ray.dy < -0.35 && (iy as f32) <= oy - 12.0);
                return RayHit {
                    hit: true,
                    is_floor,
                    dist_cells: t_enter.max(0.5),
                    mat,
                    dx: ray.dx,
                    dy: ray.dy,
                    dz: ray.dz,
                    normal_axis: axis,
                };
            }
        }
    }

    RayHit {
        hit: false,
        is_floor: false,
        dist_cells: max_dist,
        mat: 0,
        dx: ray.dx,
        dy: ray.dy,
        dz: ray.dz,
        normal_axis: 0,
    }
}

/// One look at the room round the listener, cast a few rays at a time (`cast`) and then read (`read_room`).
#[derive(Clone, Copy)]
struct RoomJob {
    origin: [f32; 3],
    yaw: f32,
    table: &'static [RayDir],
    max_dist: f32,
    max_steps: i32,
    done: usize,
}

impl RoomJob {
    /// `None` where the listener is nowhere (a coordinate that is no number).
    fn new(origin: [f32; 3], yaw: f32, ray_count: u32, max_dist_cells: f32) -> Option<Self> {
        if !finite3(origin) || !yaw.is_finite() {
            return None;
        }
        let max_dist = if max_dist_cells.is_finite() {
            max_dist_cells.clamp(40.0, 640.0)
        } else {
            DEFAULT_ROOM_RANGE
        };
        Some(Self {
            origin: [clamp_coord(origin[0]), clamp_coord(origin[1]), clamp_coord(origin[2])],
            yaw,
            table: if ray_count <= 32 {
                &FIB_32
            } else if ray_count <= 48 {
                &FIB_48
            } else {
                &FIB_64
            },
            max_dist,
            // Exact step bound along a unit ray of length `max_dist`: at most `sqrt(3) * max_dist + 4`.
            max_steps: ((max_dist * 1.75) as i32 + 4).clamp(16, MAX_DDA_STEPS),
            done: 0,
        })
    }

    /// Casts up to `rays` more; true when all are cast.
    fn cast<W: VoxelQuery>(&mut self, world: &mut W, hits: &mut [RayHit; MAX_RAYS], rays: usize) -> bool {
        let [ox, oy, oz] = self.origin;
        let (sx0, sy0, sz0) = (ox.floor() as i32, oy.floor() as i32, oz.floor() as i32);
        let to = self.table.len().min(self.done.saturating_add(rays));
        for i in self.done..to {
            hits[i] = trace_room_ray(world, ox, oy, oz, sx0, sy0, sz0, &self.table[i], self.max_dist, self.max_steps);
        }
        self.done = to;
        to == self.table.len()
    }
}

/// Evaluates the listener's acoustic room signature by casting 32, 48, or 64 deterministic rays.
///
/// Works with any [`VoxelQuery`] (live `Ground` or synthetic test worlds) with zero heap
/// allocations. All non-finite inputs fall back cleanly to [`RoomSignature::open_air`].
pub fn probe_room_with<W: VoxelQuery>(
    world: &mut W,
    origin: [f32; 3],
    yaw: f32,
    ray_count: u32,
    max_dist_cells: f32,
) -> RoomSignature {
    let Some(mut job) = RoomJob::new(origin, yaw, ray_count, max_dist_cells) else {
        return RoomSignature::open_air();
    };
    ACOUSTICS.with_borrow_mut(|state| job.cast(world, &mut state.hits, MAX_RAYS));
    read_room(&job)
}

/// Begins a look at the room that is cast over several frames with [`room_step_with`]. A look under way is dropped.
pub fn room_begin(origin: [f32; 3], yaw: f32, ray_count: u32, max_dist_cells: f32) {
    let job = RoomJob::new(origin, yaw, ray_count, max_dist_cells);
    ACOUSTICS.with_borrow_mut(|state| state.room_job = job);
}

/// Casts up to `rays` more of the look under way. True when it is finished and written out as `probe_room_with` writes
/// it, ray for ray the same; false while there is more to cast, or when none is under way.
pub fn room_step_with<W: VoxelQuery>(world: &mut W, rays: u32) -> bool {
    let finished = ACOUSTICS.with_borrow_mut(|state| {
        let mut job = state.room_job.take()?;
        if job.cast(world, &mut state.hits, rays.max(1) as usize) {
            Some(job)
        } else {
            state.room_job = Some(job);
            None
        }
    });
    if let Some(job) = &finished {
        read_room(job);
    }
    finished.is_some()
}

/// Reads the room from the rays that were cast and writes it out.
fn read_room(job: &RoomJob) -> RoomSignature {
    let n = job.table.len();
    let max_dist = job.max_dist;

    // Camera yaw convention (`game-math` / `sound.ts`): yaw 0 faces north (-z), + turns clockwise.
    let sin_y = job.yaw.sin();
    let cos_y = job.yaw.cos();
    let right_x = cos_y;
    let right_z = sin_y;
    let ahead_x = sin_y;
    let ahead_z = -cos_y;

    ACOUSTICS.with_borrow_mut(|state| {
        let hits = &state.hits;
        let mut sky_total = 0u32;
        let mut sky_hits = 0u32;
        let mut wall_total = 0u32;
        let mut wall_hits = 0u32;

        let mut non_floor_hits = 0u32;
        let mut non_floor_dist_sum = 0.0f32;
        let mut all_hits = 0u32;
        let mut all_dist_sum = 0.0f32;

        let mut mat_alpha_sum = 0.0f32;
        let mut mat_hf_sum = 0.0f32;
        let mut mat_weight_sum = 0.0f32;

        // Track closest hard reflective walls along ±X and ±Z for slap-echo / canyon flutter.
        let mut hard_pos_x = f32::INFINITY;
        let mut hard_neg_x = f32::INFINITY;
        let mut hard_pos_z = f32::INFINITY;
        let mut hard_neg_z = f32::INFINITY;
        let mut hard_ref_sum = 0.0f32;
        let mut hard_wall_count = 0u32;

        // 4 spatial early-reflection buckets relative to listener yaw:
        // 0: Left, 1: Right, 2: Front/Ceiling, 3: Back
        let mut tap_score = [0.0f32; 4];
        let mut taps = [
            EarlyTap { delay_s: 0.018, gain: 0.0, pan: -0.7 },
            EarlyTap { delay_s: 0.029, gain: 0.0, pan: 0.7 },
            EarlyTap { delay_s: 0.043, gain: 0.0, pan: -0.35 },
            EarlyTap { delay_s: 0.061, gain: 0.0, pan: 0.35 },
        ];

        for i in 0..n {
            let h = hits[i];
            if h.dy > 0.15 {
                sky_total += 1;
                if h.hit && !h.is_floor {
                    sky_hits += 1;
                }
            } else if h.dy >= -0.25 {
                wall_total += 1;
                if h.hit && !h.is_floor {
                    wall_hits += 1;
                }
            }

            if !h.hit {
                continue;
            }

            all_hits += 1;
            let dist_m = h.dist_cells * METERS_PER_CELL;
            all_dist_sum += dist_m;

            let mat = (h.mat as usize) & 15;
            let alpha = SURFACE_ABSORPTION[mat];
            let hf = SURFACE_HF_DAMP[mat];
            let refl = (1.0 - alpha).max(0.0);

            // Weight material properties higher on non-floor surfaces (walls/ceilings dominate reverb colour).
            let w = if h.is_floor { 0.35 } else { 1.0 };
            mat_alpha_sum += alpha * w;
            mat_hf_sum += hf * w;
            mat_weight_sum += w;

            if h.is_floor {
                continue;
            }

            non_floor_hits += 1;
            non_floor_dist_sum += dist_m;

            // Detect hard vertical walls for parallel-wall slap-echo / tunnel / canyon flutter.
            if h.normal_axis != 1 && alpha <= 0.25 && dist_m >= 0.8 && dist_m <= 28.0 {
                hard_wall_count += 1;
                hard_ref_sum += refl;
                if h.normal_axis == 0 {
                    if h.dx > 0.35 && dist_m < hard_pos_x {
                        hard_pos_x = dist_m;
                    } else if h.dx < -0.35 && dist_m < hard_neg_x {
                        hard_neg_x = dist_m;
                    }
                } else if h.normal_axis == 2 {
                    if h.dz > 0.35 && dist_m < hard_pos_z {
                        hard_pos_z = dist_m;
                    } else if h.dz < -0.35 && dist_m < hard_neg_z {
                        hard_neg_z = dist_m;
                    }
                }
            }

            // Project hit direction into listener head frame for spatialized early-reflection taps.
            let side = (h.dx * right_x + h.dz * right_z).clamp(-1.0, 1.0);
            let fwd = (h.dx * ahead_x + h.dz * ahead_z).clamp(-1.0, 1.0);
            let bucket = if side.abs() >= fwd.abs() {
                if side < 0.0 { 0 } else { 1 }
            } else if fwd >= 0.0 || h.dy > 0.35 {
                2
            } else {
                3
            };

            // Round-trip reflection time `2 * d / c` and inverse-distance reflective gain.
            let delay_s = (2.0 * dist_m / SPEED_OF_SOUND).clamp(MIN_ER_DELAY_S, MAX_ER_DELAY_S);
            let gain = (refl / (1.0 + dist_m * 0.16)).clamp(0.0, 0.95);
            // Score favors strong, distinct early reflections (peaking around 1.5–12 m walls).
            let score = gain * (0.55 + 0.45 * (1.0 - h.dy.abs()).max(0.0));
            if score > tap_score[bucket] {
                tap_score[bucket] = score;
                taps[bucket] = EarlyTap {
                    delay_s,
                    gain,
                    pan: (side * 0.9).clamp(-0.95, 0.95),
                };
            }
        }

        let sky_ratio = if sky_total > 0 {
            sky_hits as f32 / sky_total as f32
        } else {
            0.0
        };
        let wall_ratio = if wall_total > 0 {
            wall_hits as f32 / wall_total as f32
        } else {
            0.0
        };
        // Enclosure blends overhead ceiling closure (55%) and surrounding wall closure (45%).
        let enclosure = (0.55 * sky_ratio + 0.45 * wall_ratio).clamp(0.0, 1.0);

        // Mean free path in metres: average chord length is ~1.5x mean interior ray distance.
        let mean_ray_m = if non_floor_hits > 0 {
            non_floor_dist_sum / non_floor_hits as f32
        } else if all_hits > 0 {
            (all_dist_sum / all_hits as f32).max(16.0)
        } else {
            max_dist * METERS_PER_CELL
        };
        let mean_free_path_m = (mean_ray_m * 1.45).clamp(0.5, 64.0);

        // Surface-only material properties (for damping & colour).
        let surface_alpha = if mat_weight_sum > 0.0 {
            (mat_alpha_sum / mat_weight_sum).clamp(0.04, 0.95)
        } else {
            0.95
        };
        let hf_damping = if mat_weight_sum > 0.0 {
            (mat_hf_sum / mat_weight_sum).clamp(0.05, 0.95)
        } else {
            0.45
        };

        // Sabine/Eyring open-window absorption: escaping non-floor rays act as alpha = 1.0 openings.
        let non_floor_total = (sky_total + wall_total).max(1) as f32;
        let escape_share = (1.0 - (non_floor_hits as f32 / non_floor_total)).clamp(0.0, 1.0);
        let avg_absorption = (surface_alpha * (1.0 - escape_share) + escape_share).clamp(0.04, 0.98);

        // Eyring equation: RT60 = 0.04025 * L / (-ln(1 - alpha_eff)), scaled smoothly in open air.
        let neg_ln = -((1.0 - avg_absorption).max(0.02)).ln();
        let raw_rt60 = (0.04025 * mean_free_path_m) / neg_ln.max(0.03);
        let rt60_s = if enclosure < 0.05 {
            0.18
        } else {
            (0.18 + (raw_rt60 - 0.18).max(0.0) * (0.25 + 0.75 * enclosure)).clamp(0.15, 6.5)
        };

        // Opposing hard-wall slap-echo detection (tunnels, underpasses, urban street canyons).
        let mut slap_echo = 0.0f32;
        let avg_hard_ref = if hard_wall_count > 0 {
            hard_ref_sum / hard_wall_count as f32
        } else {
            0.0
        };
        if hard_pos_x.is_finite() && hard_neg_x.is_finite() {
            let span = hard_pos_x + hard_neg_x;
            let s = (avg_hard_ref * (1.0 / (1.0 + span * 0.04))).clamp(0.0, 1.0);
            if s > slap_echo {
                slap_echo = s;
            }
        }
        if hard_pos_z.is_finite() && hard_neg_z.is_finite() {
            let span = hard_pos_z + hard_neg_z;
            let s = (avg_hard_ref * (1.0 / (1.0 + span * 0.04))).clamp(0.0, 1.0);
            if s > slap_echo {
                slap_echo = s;
            }
        }
        // Boost the 4th tap into a distinct flutter slap-echo when standing between opposing hard walls
        // and the back/front quadrant is open (classic concrete tunnel / street canyon signature!).
        if slap_echo > 0.35 {
            let span_x = if hard_pos_x.is_finite() && hard_neg_x.is_finite() {
                hard_pos_x + hard_neg_x
            } else {
                f32::INFINITY
            };
            let span_z = if hard_pos_z.is_finite() && hard_neg_z.is_finite() {
                hard_pos_z + hard_neg_z
            } else {
                f32::INFINITY
            };
            let span = span_x.min(span_z);
            if span.is_finite() && span >= 1.5 {
                let slap_delay = (2.0 * span / SPEED_OF_SOUND).clamp(0.012, MAX_ER_DELAY_S);
                let slap_gain = (slap_echo * 0.65).clamp(0.0, 0.75);
                // Place slap echo into whichever front/back tap is weaker so L/R first walls stay intact.
                let slot = if taps[3].gain <= taps[2].gain { 3 } else { 2 };
                if slap_gain > taps[slot].gain {
                    taps[slot] = EarlyTap {
                        delay_s: slap_delay,
                        gain: slap_gain,
                        pan: if slot == 3 { 0.25 } else { -0.25 },
                    };
                }
            }
        }

        // Master wet reverb return & early-reflection return levels.
        let reflectivity = (1.0 - surface_alpha).clamp(0.05, 0.96);
        let wet_gain = (0.05 + enclosure * reflectivity * 0.62 + slap_echo * 0.14).clamp(0.04, 0.85);
        let mut tap_peak = 0.0f32;
        for tap in &taps {
            if tap.gain > tap_peak {
                tap_peak = tap.gain;
            }
        }
        let er_gain = if non_floor_hits == 0 || (enclosure < 0.03 && slap_echo < 0.05) {
            0.0
        } else {
            (tap_peak * (0.20 + 0.80 * enclosure.max(slap_echo))).clamp(0.0, 1.0)
        };

        let sig = RoomSignature {
            enclosure,
            mean_free_path_m,
            rt60_s,
            hf_damping,
            wet_gain,
            er_gain,
            avg_absorption,
            slap_echo,
            taps,
        };
        sig.write_to(&mut state.room_out);
        sig
    })
}

/// Internal segment attenuation result for `a -> b`.
struct SegmentTrace {
    absorption: f32,
    hf_absorption: f32,
    first_hit_t: f32,
    last_hit_t: f32,
    first_hit_axis: u8,
    hit_any: bool,
}

#[inline]
fn dda_axis_seg(origin: f32, delta: f32, cell: i32) -> (i32, f32, f32) {
    if delta.abs() < 1e-8 {
        return (0, f32::INFINITY, f32::INFINITY);
    }
    let inv = 1.0 / delta.abs();
    if delta > 0.0 {
        (1, inv, ((cell + 1) as f32 - origin).max(0.0) * inv)
    } else {
        (-1, inv, (origin - cell as f32).max(0.0) * inv)
    }
}

/// Traces exact 3D Amanatides-Woo DDA absorption along segment `a -> b` (cells), as far as `cap`:
/// past it the caller has no use for the segment, and most of a city's detours meet a wall early.
fn trace_segment_absorption<W: VoxelQuery>(
    world: &mut W,
    a: [f32; 3],
    b: [f32; 3],
    dist: f32,
    cap: f32,
) -> SegmentTrace {
    let mut ix = a[0].floor() as i32;
    let mut iy = a[1].floor() as i32;
    let mut iz = a[2].floor() as i32;
    let ex = b[0].floor() as i32;
    let ey = b[1].floor() as i32;
    let ez = b[2].floor() as i32;
    if ix == ex && iy == ey && iz == ez {
        return SegmentTrace {
            absorption: 0.0,
            hf_absorption: 0.0,
            first_hit_t: 0.5,
            last_hit_t: 0.5,
            first_hit_axis: 0,
            hit_any: false,
        };
    }

    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let dz = b[2] - a[2];
    let (step_x, t_delta_x, mut t_max_x) = dda_axis_seg(a[0], dx, ix);
    let (step_y, t_delta_y, mut t_max_y) = dda_axis_seg(a[1], dy, iy);
    let (step_z, t_delta_z, mut t_max_z) = dda_axis_seg(a[2], dz, iz);

    let max_steps = ((ex - ix).abs() + (ey - iy).abs() + (ez - iz).abs()).clamp(1, MAX_DDA_STEPS);
    let mut absorption = 0.0f32;
    let mut hf_absorption = 0.0f32;
    let mut first_hit_t = 1.0f32;
    let mut last_hit_t = 0.0f32;
    let mut first_hit_axis = 0u8;
    let mut hit_any = false;

    let mut air_key = [i32::MIN; 3];
    let mut air_sector = false;
    let mut span_cache = (i32::MIN, i32::MIN, 0i32, -1i32);
    let mut last_air = (i32::MIN, i32::MIN, i32::MAX);

    for _ in 0..max_steps {
        let t_enter;
        
        let axis = if t_max_x <= t_max_y && t_max_x <= t_max_z {
            t_enter = t_max_x;
            ix += step_x;
            t_max_x += t_delta_x;
            0u8
        } else if t_max_y <= t_max_z {
            t_enter = t_max_y;
            iy += step_y;
            t_max_y += t_delta_y;
            1u8
        } else {
            t_enter = t_max_z;
            iz += step_z;
            t_max_z += t_delta_z;
            2u8
        };

        if t_enter >= 1.0 || (ix == ex && iy == ey && iz == ez) {
            break;
        }

        let key = [ix >> 6, iy >> 6, iz >> 6];
        if key != air_key {
            air_key = key;
            air_sector = world.as_ground_mut().is_some_and(|g| g.is_sector_air(key, &mut span_cache));
        }
        if air_sector {
            continue;
        }
        if step_y >= 0 && ix == last_air.0 && iz == last_air.1 && iy > last_air.2 {
            continue;
        }

        // Acoustic absorption rays never trigger synchronous `House::build`; built houses & edits remain exact (#2855).
        let k = world.voxel_kind_distant(ix, iy, iz);
        if k == 0 && step_y >= 0 && (ix != last_air.0 || iz != last_air.1) {
            if let Some(a) = world.as_ground_mut().and_then(|g| g.unedited_air_above(key, ix, iz)) {
                last_air = (ix, iz, a);
            }
        }
        if k != 0 {
            let mat = (k & 15) as usize;
            let att = MATERIAL_ATTENUATION[mat];
            if att > 0.0 {
                let t_exit = t_max_x.min(t_max_y).min(t_max_z).min(1.0);
                let seg_len = ((t_exit - t_enter) * dist).max(0.0);
                if !hit_any {
                    first_hit_t = t_enter;
                    first_hit_axis = axis;
                    hit_any = true;
                }
                last_hit_t = t_exit;
                absorption += att * seg_len;
                hf_absorption += TRANSMISSION_HF_LOSS[mat] * seg_len;
                if absorption >= cap {
                    absorption = absorption.min(MAX_PATH_ABSORPTION);
                    break;
                }
            }
        }
    }

    SegmentTrace {
        absorption,
        hf_absorption,
        first_hit_t,
        last_hit_t,
        first_hit_axis,
        hit_any,
    }
}

/// One search for the way from a source to the listener: the straight line first (`begin`), then the openings beside
/// the wall it meets, a few at a time (`look`).
#[derive(Clone, Copy)]
struct PathJob {
    s: [f32; 3],
    l: [f32; 3],
    dist: f32,
    /// Direction from the listener toward the source.
    dir_ls: [f32; 3],
    direct_trans: f32,
    direct_lp: f32,
    wall_mid: [f32; 3],
    /// The blocking wall face's own plane, so the rings sweep squarely along the wall at any angle.
    u: [f32; 3],
    v: [f32; 3],
    best_diff_trans: f32,
    best_diff_lp: f32,
    best_portal: [f32; 3],
    open_hits: u32,
    /// How many of the openings (`DIFFRACT_RADII` rings of `DIFFRACT_RING`) were looked at.
    looked: usize,
}

/// A search's beginning: over already, or with openings to look at.
enum PathStart {
    Known(PathSignature),
    Search(PathJob),
}

impl PathJob {
    fn begin<W: VoxelQuery>(world: &mut W, source: [f32; 3], listener: [f32; 3], max_dist_cells: f32) -> PathStart {
        if !finite3(source) || !finite3(listener) {
            return PathStart::Known(PathSignature::default());
        }

        let s = [clamp_coord(source[0]), clamp_coord(source[1]), clamp_coord(source[2])];
        let l = [clamp_coord(listener[0]), clamp_coord(listener[1]), clamp_coord(listener[2])];

        let dx = s[0] - l[0];
        let dy = s[1] - l[1];
        let dz = s[2] - l[2];
        let dist_sq = dx * dx + dy * dy + dz * dz;
        if !dist_sq.is_finite() || dist_sq < 1e-4 {
            return PathStart::Known(PathSignature::clear([0.0, 0.0, -1.0]));
        }

        let dist = dist_sq.sqrt();
        let inv_dist = 1.0 / dist;
        let dir_ls = [dx * inv_dist, dy * inv_dist, dz * inv_dist];

        let limit = if max_dist_cells.is_finite() && max_dist_cells > 0.0 {
            max_dist_cells.clamp(20.0, 2400.0)
        } else {
            1200.0
        };
        if dist > limit {
            return PathStart::Known(PathSignature {
                transmission: 0.0,
                occlusion: 1.0,
                diffraction: 0.0,
                cutoff_hz: 240.0,
                direct_transmission: 0.0,
                apparent_dir: dir_ls,
            });
        }

        // 1. Direct straight-line wall transmission (`source -> listener`).
        let direct = trace_segment_absorption(world, s, l, dist, MAX_PATH_ABSORPTION);
        let direct_trans = if direct.hit_any {
            (-direct.absorption).exp().clamp(0.0, 1.0)
        } else {
            1.0
        };
        let direct_lp = if direct.hit_any {
            // Exponential octave rolloff: 40 cm concrete -> ~670 Hz, 40 cm glass -> ~4.8 kHz, clear -> 20 kHz.
            (240.0 + 19_760.0 * (-direct.hf_absorption * 1.65).exp()).clamp(240.0, 20_000.0)
        } else {
            20_000.0
        };

        // Fast path: clear or nearly clear direct LOS needs no diffraction search.
        if direct_trans >= 0.94 {
            return PathStart::Known(PathSignature {
                transmission: direct_trans,
                occlusion: (1.0 - direct_trans).clamp(0.0, 1.0),
                diffraction: 0.0,
                cutoff_hz: direct_lp,
                direct_transmission: direct_trans,
                apparent_dir: dir_ls,
            });
        }

        // 2. Occluded direct path: probe concentric rings on the blocking wall plane to find real
        //    carved holes, windows, or doorways for diffracted sound propagation.
        let t_wall = (0.5 * (direct.first_hit_t + direct.last_hit_t)).clamp(0.08, 0.92);
        let wall_mid = [
            s[0] + (l[0] - s[0]) * t_wall,
            s[1] + (l[1] - s[1]) * t_wall,
            s[2] + (l[2] - s[2]) * t_wall,
        ];
        let (u, v) = match direct.first_hit_axis {
            0 => ([0.0f32, 0.0, 1.0], [0.0f32, 1.0, 0.0]),
            1 => ([1.0f32, 0.0, 0.0], [0.0f32, 0.0, 1.0]),
            _ => ([1.0f32, 0.0, 0.0], [0.0f32, 1.0, 0.0]),
        };
        PathStart::Search(Self {
            s,
            l,
            dist,
            dir_ls,
            direct_trans,
            direct_lp,
            wall_mid,
            u,
            v,
            best_diff_trans: 0.0,
            best_diff_lp: 240.0,
            best_portal: wall_mid,
            open_hits: 0,
            looked: 0,
        })
    }

    /// Looks at up to `openings` more; true when there are no more to look at.
    fn look<W: VoxelQuery>(&mut self, world: &mut W, openings: usize) -> bool {
        let all = DIFFRACT_RADII.len() * DIFFRACT_RING.len();
        let to = all.min(self.looked.saturating_add(openings));
        while self.looked < to {
            let radius = DIFFRACT_RADII[self.looked / DIFFRACT_RING.len()];
            // Don't search wildly wider than the source-listener distance.
            if radius > self.dist * 1.15 + 24.0 {
                self.looked = all;
                break;
            }
            // Exact branch-and-bound: once aperture_boost is saturated (open_hits >= 9), no opening on this
            // or any wider ring can beat `best_diff_trans` if even a zero-absorption, zero-bend detour falls short.
            if self.open_hits >= 9 && self.best_diff_trans > 0.0 {
                let min_total = 2.0 * (self.dist * 0.5).hypot(radius);
                let min_detour_m = (min_total - self.dist).max(0.0) * METERS_PER_CELL;
                let max_ring_trans = ((self.dist / min_total).clamp(0.15, 1.0) * (-min_detour_m * 0.14).exp()).clamp(0.0, 0.96);
                if max_ring_trans <= self.best_diff_trans {
                    self.looked = all;
                    break;
                }
            }
            let around = DIFFRACT_RING[self.looked % DIFFRACT_RING.len()];
            self.looked += 1;
            self.opening(world, radius, around);
        }
        self.looked == all
    }

    /// One place beside the wall: keeps it if sound comes through it better than through those before.
    fn opening<W: VoxelQuery>(&mut self, world: &mut W, radius: f32, [ca, sa]: [f32; 2]) {
        let (s, l) = (self.s, self.l);
        let wx = self.wall_mid[0] + (self.u[0] * ca + self.v[0] * sa) * radius;
        let wy = self.wall_mid[1] + (self.u[1] * ca + self.v[1] * sa) * radius;
        let wz = self.wall_mid[2] + (self.u[2] * ca + self.v[2] * sa) * radius;

        let w = [wx, wy, wz];
        let d_sw2 = (w[0] - s[0]).powi(2) + (w[1] - s[1]).powi(2) + (w[2] - s[2]).powi(2);
        let d_wl2 = (l[0] - w[0]).powi(2) + (l[1] - w[1]).powi(2) + (l[2] - w[2]).powi(2);
        if d_sw2 < 0.25 || d_wl2 < 0.25 {
            return;
        }
        // O(1) air pre-filter: skip solid wall probes immediately without casting DDA rays or building houses (#2855).
        let wix = wx.floor() as i32;
        let wiy = wy.floor() as i32;
        let wiz = wz.floor() as i32;
        let wk = world.voxel_kind_distant(wix, wiy, wiz);
        if (wk & 15) != 0 {
            return;
        }
        let d_sw = d_sw2.sqrt();
        let d_wl = d_wl2.sqrt();

        // A true doorway/window/breach diffraction path must pass through open air (or light
        // glass/foliage), never punch through another solid masonry wall or sealed roof. The
        // shorter leg is asked first: it is the cheaper way to learn that there is no path.
        let near_ear = d_wl < d_sw;
        let first = if near_ear {
            trace_segment_absorption(world, w, l, d_wl, DETOUR_ABSORPTION)
        } else {
            trace_segment_absorption(world, s, w, d_sw, SOURCE_LEG_ABSORPTION)
        };
        if first.absorption >= if near_ear { DETOUR_ABSORPTION } else { SOURCE_LEG_ABSORPTION } {
            return;
        }
        let second = if near_ear {
            trace_segment_absorption(world, s, w, d_sw, SOURCE_LEG_ABSORPTION)
        } else {
            trace_segment_absorption(world, w, l, d_wl, DETOUR_ABSORPTION)
        };
        let (seg_sw, seg_wl) = if near_ear { (second, first) } else { (first, second) };
        if seg_sw.absorption >= SOURCE_LEG_ABSORPTION {
            return;
        }
        let total_abs = seg_sw.absorption + seg_wl.absorption;
        if total_abs >= DETOUR_ABSORPTION {
            return;
        }

        self.open_hits += 1;

        // Physical knife-edge diffraction loss: detour length + bend angle around the opening.
        let total_path = d_sw + d_wl;
        let detour_m = (total_path - self.dist).max(0.0) * METERS_PER_CELL;
        let dist_ratio = (self.dist / total_path).clamp(0.15, 1.0);
        let sw_dir = [(w[0] - s[0]) / d_sw, (w[1] - s[1]) / d_sw, (w[2] - s[2]) / d_sw];
        let wl_dir = [(l[0] - w[0]) / d_wl, (l[1] - w[1]) / d_wl, (l[2] - w[2]) / d_wl];
        let cos_turn = (sw_dir[0] * wl_dir[0] + sw_dir[1] * wl_dir[1] + sw_dir[2] * wl_dir[2]).clamp(-1.0, 1.0);
        let bend_factor = 0.42 + 0.58 * cos_turn.max(0.0);

        let path_trans = ((-total_abs).exp()
            * dist_ratio
            * bend_factor
            * (-detour_m * 0.14).exp())
        .clamp(0.0, 0.96);

        // Diffraction filters high frequencies proportional to bend/detour (wide hole near line = bright).
        let hf_loss = seg_sw.hf_absorption + seg_wl.hf_absorption + detour_m * 0.28 + (1.0 - cos_turn.max(0.0)) * 1.1;
        let path_lp = (320.0 + 19_680.0 * (-hf_loss * 0.75).exp()).clamp(320.0, 19_500.0);

        if path_trans > self.best_diff_trans {
            self.best_diff_trans = path_trans;
            self.best_diff_lp = path_lp;
            self.best_portal = w;
        }
    }

    /// What is known so far, of the straight line and the openings looked at.
    fn read(&self) -> PathSignature {
        // Multiple open probes mean a larger breach/wide doorway, letting slightly more energy flood in.
        let aperture_boost = if self.open_hits > 1 {
            1.0 + ((self.open_hits - 1).min(8) as f32) * 0.025
        } else {
            1.0
        };
        let diff_trans = (self.best_diff_trans * aperture_boost).clamp(0.0, 0.98);

        // Combine direct wall transmission and diffracted breach path monotonically without exceeding 1.0.
        let transmission = (self.direct_trans + diff_trans * (1.0 - self.direct_trans)).clamp(0.0, 1.0);
        let occlusion = (1.0 - transmission).clamp(0.0, 1.0);
        let diffraction = (diff_trans - self.direct_trans).max(0.0).clamp(0.0, 1.0);

        // Energy-weighted cutoff frequency and apparent arrival direction (bends toward the breach/doorway).
        let w_dir = self.direct_trans + 1e-4;
        let w_diff = diff_trans * (1.0 - self.direct_trans);
        let cutoff_hz = ((self.direct_lp * w_dir + self.best_diff_lp * w_diff) / (w_dir + w_diff)).clamp(240.0, 20_000.0);

        let apparent_dir = if diffraction > 0.08 {
            let px = self.best_portal[0] - self.l[0];
            let py = self.best_portal[1] - self.l[1];
            let pz = self.best_portal[2] - self.l[2];
            let plen = (px * px + py * py + pz * pz).sqrt();
            if plen > 1e-4 {
                let pdir = [px / plen, py / plen, pz / plen];
                let blend = (w_diff / (w_dir + w_diff)).clamp(0.0, 1.0);
                let bx = self.dir_ls[0] * (1.0 - blend) + pdir[0] * blend;
                let by = self.dir_ls[1] * (1.0 - blend) + pdir[1] * blend;
                let bz = self.dir_ls[2] * (1.0 - blend) + pdir[2] * blend;
                let blen = (bx * bx + by * by + bz * bz).sqrt().max(1e-6);
                [bx / blen, by / blen, bz / blen]
            } else {
                self.dir_ls
            }
        } else {
            self.dir_ls
        };

        PathSignature {
            transmission,
            occlusion,
            diffraction,
            cutoff_hz,
            direct_transmission: self.direct_trans,
            apparent_dir,
        }
    }
}

/// Evaluates source-to-listener acoustic occlusion, material-weighted wall transmission, and
/// doorway/window/breach diffraction through real carved holes in the voxel grid.
pub fn probe_path_with<W: VoxelQuery>(
    world: &mut W,
    source: [f32; 3],
    listener: [f32; 3],
    max_dist_cells: f32,
) -> PathSignature {
    let sig = match PathJob::begin(world, source, listener, max_dist_cells) {
        PathStart::Known(sig) => sig,
        PathStart::Search(mut job) => {
            job.look(world, usize::MAX);
            job.read()
        }
    };
    ACOUSTICS.with_borrow_mut(|st| sig.write_to(&mut st.path_out));
    sig
}

/// Begins a search whose openings are looked at over several frames with [`path_step_with`]. The straight line is
/// written out at once. True when that is all there is to know. A search under way is dropped.
pub fn path_begin_with<W: VoxelQuery>(
    world: &mut W,
    source: [f32; 3],
    listener: [f32; 3],
    max_dist_cells: f32,
) -> bool {
    let (sig, job) = match PathJob::begin(world, source, listener, max_dist_cells) {
        PathStart::Known(sig) => (sig, None),
        PathStart::Search(job) => (job.read(), Some(job)),
    };
    ACOUSTICS.with_borrow_mut(|st| {
        sig.write_to(&mut st.path_out);
        st.path_job = job;
    });
    job.is_none()
}

/// Looks at up to `openings` more of the search under way and writes out what is known. True when it is finished
/// (what `probe_path_with` would have answered) or none is under way.
pub fn path_step_with<W: VoxelQuery>(world: &mut W, openings: u32) -> bool {
    let Some(mut job) = ACOUSTICS.with_borrow_mut(|st| st.path_job.take()) else {
        return true;
    };
    let done = job.look(world, openings.max(1) as usize);
    ACOUSTICS.with_borrow_mut(|st| {
        job.read().write_to(&mut st.path_out);
        st.path_job = if done { None } else { Some(job) };
    });
    done
}

/// Pointer to the reusable 20-float room acoustics output buffer.
pub fn room_results_ptr() -> *const f32 {
    ACOUSTICS.with_borrow(|s| s.room_out.as_ptr())
}

/// Pointer to the reusable 8-float path acoustics output buffer.
pub fn path_results_ptr() -> *const f32 {
    ACOUSTICS.with_borrow(|s| s.path_out.as_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bodies::Ground;
    use crate::kinds::{BRICK, CONCRETE, GLASS, LEAVES, OWN, WOOD, kind};
    use crate::tree::Kind;
    use crate::Edit;

    /// Simple boxed voxel grid for deterministic acoustic unit tests.
    struct TestWorld {
        x0: i32,
        y0: i32,
        z0: i32,
        sx: usize,
        sy: usize,
        sz: usize,
        cells: Vec<Kind>,
        floor_y: Option<i32>,
        floor_kind: Kind,
    }

    impl TestWorld {
        fn new(x0: i32, y0: i32, z0: i32, sx: usize, sy: usize, sz: usize) -> Self {
            Self {
                x0,
                y0,
                z0,
                sx,
                sy,
                sz,
                cells: vec![0; sx * sy * sz],
                floor_y: None,
                floor_kind: 0,
            }
        }

        fn with_infinite_floor(mut self, y: i32, k: Kind) -> Self {
            self.floor_y = Some(y);
            self.floor_kind = k;
            self
        }

        fn fill_box(&mut self, lo: [i32; 3], hi: [i32; 3], k: Kind) {
            for y in lo[1]..hi[1] {
                for z in lo[2]..hi[2] {
                    for x in lo[0]..hi[0] {
                        if x >= self.x0
                            && x < self.x0 + self.sx as i32
                            && y >= self.y0
                            && y < self.y0 + self.sy as i32
                            && z >= self.z0
                            && z < self.z0 + self.sz as i32
                        {
                            let idx = ((y - self.y0) as usize * self.sz + (z - self.z0) as usize) * self.sx
                                + (x - self.x0) as usize;
                            self.cells[idx] = k;
                        }
                    }
                }
            }
        }

        fn carve_sphere(&mut self, c: [i32; 3], r: i32) {
            let r2 = r * r;
            for y in (c[1] - r)..=(c[1] + r) {
                for z in (c[2] - r)..=(c[2] + r) {
                    for x in (c[0] - r)..=(c[0] + r) {
                        let d2 = (x - c[0]).pow(2) + (y - c[1]).pow(2) + (z - c[2]).pow(2);
                        if d2 <= r2
                            && x >= self.x0
                            && x < self.x0 + self.sx as i32
                            && y >= self.y0
                            && y < self.y0 + self.sy as i32
                            && z >= self.z0
                            && z < self.z0 + self.sz as i32
                        {
                            let idx = ((y - self.y0) as usize * self.sz + (z - self.z0) as usize) * self.sx
                                + (x - self.x0) as usize;
                            self.cells[idx] = 0;
                        }
                    }
                }
            }
        }
    }

    impl VoxelQuery for TestWorld {
        fn voxel_kind(&mut self, x: i32, y: i32, z: i32) -> Kind {
            if let Some(fy) = self.floor_y {
                if y <= fy {
                    return self.floor_kind;
                }
            }
            if x < self.x0
                || x >= self.x0 + self.sx as i32
                || y < self.y0
                || y >= self.y0 + self.sy as i32
                || z < self.z0
                || z >= self.z0 + self.sz as i32
            {
                return 0;
            }
            let idx = ((y - self.y0) as usize * self.sz + (z - self.z0) as usize) * self.sx
                + (x - self.x0) as usize;
            self.cells[idx]
        }
    }

    /// Builds a hollow box room from `[0..w, 0..h, 0..d]` with `thick`-cell walls of material `k`.
    fn make_room(w: i32, h: i32, d: i32, thick: i32, k: Kind) -> TestWorld {
        let mut world = TestWorld::new(-64, -16, -64, 224, 96, 224);
        world.fill_box([0, 0, 0], [w, h, d], k);
        world.fill_box([thick, thick, thick], [w - thick, h - thick, d - thick], 0);
        world
    }

    #[test]
    fn fibonacci_ray_tables_are_unit_length_and_balanced() {
        for table in [&FIB_32[..], &FIB_48[..], &FIB_64[..]] {
            let mut sum = [0.0f32; 3];
            let mut upper = 0;
            let mut lower = 0;
            for r in table {
                let len = (r.dx * r.dx + r.dy * r.dy + r.dz * r.dz).sqrt();
                assert!((len - 1.0).abs() < 1e-4, "ray dir not unit length: {len}");
                sum[0] += r.dx;
                sum[1] += r.dy;
                sum[2] += r.dz;
                if r.dy > 0.0 {
                    upper += 1;
                } else {
                    lower += 1;
                }
            }
            let n = table.len() as f32;
            assert_eq!(upper, lower, "hemispheres must be balanced");
            assert!(sum[0].abs() / n < 0.08 && sum[1].abs() / n < 0.08 && sum[2].abs() / n < 0.08);
        }
    }

    #[test]
    fn open_sky_is_dry_with_zero_wall_enclosure() {
        let mut world = TestWorld::new(-32, -8, -32, 64, 32, 64)
            .with_infinite_floor(0, kind(CONCRETE, OWN));
        let open = probe_room_with(&mut world, [0.5, 16.5, 0.5], 0.0, 48, 320.0);
        assert!(
            open.enclosure < 0.05,
            "open plain should have near-zero enclosure, got {}",
            open.enclosure
        );
        assert!(
            open.rt60_s <= 0.25,
            "open plain should have short dry RT60, got {}",
            open.rt60_s
        );
        assert!(
            open.er_gain < 0.05 && open.slap_echo < 0.05,
            "open plain should have no slap echo or wall early reflections (er={}, slap={})",
            open.er_gain,
            open.slap_echo
        );
    }

    #[test]
    fn concrete_tunnel_has_strong_slap_echo_and_long_bright_reverb() {
        let mut open_world = TestWorld::new(-32, -8, -32, 64, 32, 64)
            .with_infinite_floor(0, kind(CONCRETE, OWN));
        let open = probe_room_with(&mut open_world, [0.5, 16.5, 0.5], 0.0, 64, 320.0);

        // Concrete tunnel: 6 m wide (x in -30..30), 5 m high (y in 0..50), 36 m long (z in -180..180), open ends.
        let mut tunnel = TestWorld::new(-40, -4, -190, 80, 64, 380);
        let c = kind(CONCRETE, OWN);
        tunnel.fill_box([-34, 0, -180], [-30, 54, 180], c); // left wall at x = -30
        tunnel.fill_box([30, 0, -180], [34, 54, 180], c);   // right wall at x = +30
        tunnel.fill_box([-34, 0, -180], [34, 2, 180], c);   // floor
        tunnel.fill_box([-34, 50, -180], [34, 54, 180], c); // ceiling

        let sig = probe_room_with(&mut tunnel, [0.5, 16.5, 0.5], 0.0, 64, 320.0);
        assert!(
            sig.enclosure > 0.70,
            "concrete tunnel should have high enclosure, got {}",
            sig.enclosure
        );
        assert!(
            sig.slap_echo > 0.50,
            "concrete tunnel must detect strong opposing-wall slap echo, got {}",
            sig.slap_echo
        );
        assert!(
            sig.rt60_s > open.rt60_s * 4.0,
            "concrete tunnel RT60 ({}) must greatly exceed open sky ({})",
            sig.rt60_s,
            open.rt60_s
        );
        assert!(
            sig.hf_damping < 0.25,
            "concrete tunnel must stay acoustically bright (low HF damping), got {}",
            sig.hf_damping
        );
        // Left & right early reflection taps should reflect the 3 m walls (~17.5 ms round trip).
        assert!(
            sig.taps[0].gain > 0.35 && sig.taps[1].gain > 0.35,
            "tunnel L/R early taps must be strong: L={:?} R={:?}",
            sig.taps[0],
            sig.taps[1]
        );
        assert!(
            sig.taps[0].pan < -0.3 && sig.taps[1].pan > 0.3,
            "tunnel L/R taps must pan to opposite sides: L={} R={}",
            sig.taps[0].pan,
            sig.taps[1].pan
        );
    }

    #[test]
    fn material_absorption_separates_concrete_vs_wood_vs_foliage_rooms() {
        let mut concrete_room = make_room(100, 48, 100, 3, kind(CONCRETE, OWN));
        let mut wood_room = make_room(100, 48, 100, 3, kind(WOOD, OWN));
        let mut foliage_room = make_room(100, 48, 100, 3, kind(LEAVES, OWN));

        let c_sig = probe_room_with(&mut concrete_room, [50.5, 16.5, 50.5], 0.0, 48, 320.0);
        let w_sig = probe_room_with(&mut wood_room, [50.5, 16.5, 50.5], 0.0, 48, 320.0);
        let f_sig = probe_room_with(&mut foliage_room, [50.5, 16.5, 50.5], 0.0, 48, 320.0);

        assert!(c_sig.enclosure > 0.92 && w_sig.enclosure > 0.92);
        assert!(
            c_sig.rt60_s > w_sig.rt60_s * 1.8 && w_sig.rt60_s > f_sig.rt60_s * 1.5,
            "RT60 must order concrete ({}) > wood ({}) > foliage ({})",
            c_sig.rt60_s,
            w_sig.rt60_s,
            f_sig.rt60_s
        );
        assert!(
            c_sig.hf_damping < w_sig.hf_damping && w_sig.hf_damping < f_sig.hf_damping,
            "HF damping must order concrete ({}) < wood ({}) < foliage ({})",
            c_sig.hf_damping,
            w_sig.hf_damping,
            f_sig.hf_damping
        );
    }

    #[test]
    fn blowing_hole_in_wall_floods_outside_sound_into_room() {
        // Sealed 8 m x 4.4 m x 8 m concrete room (40 cm thick walls: 4 cells).
        let mut room = make_room(80, 44, 80, 4, kind(CONCRETE, OWN));
        let listener = [40.5, 16.5, 40.5];
        let outside_direct = [-28.5, 16.5, 40.5];
        // Offset source whose straight line crosses the x=0 wall at z ~= 59.5 (still solid concrete
        // even after carving an r=10 breach at z=40), proving real doorway/breach diffraction.
        let outside_offset = [-28.5, 16.5, 74.5];

        let room_sealed = probe_room_with(&mut room, listener, 0.0, 64, 320.0);
        let path_direct_sealed = probe_path_with(&mut room, outside_direct, listener, 400.0);
        let path_offset_sealed = probe_path_with(&mut room, outside_offset, listener, 400.0);

        // Before the blast: both outside sources are heavily occluded and muffled.
        assert!(
            path_direct_sealed.transmission < 0.45 && path_direct_sealed.cutoff_hz < 3500.0,
            "sealed wall must muffle direct outside sound: trans={}, lp={}",
            path_direct_sealed.transmission,
            path_direct_sealed.cutoff_hz
        );
        assert!(
            path_offset_sealed.transmission < 0.45 && path_offset_sealed.diffraction < 0.05,
            "sealed room must have no doorway diffraction: trans={}, diff={}",
            path_offset_sealed.transmission,
            path_offset_sealed.diffraction
        );

        // Blow a 1.0 m radius hole (10 cells) in the x=0 wall centered at (2, 16, 40)!
        room.carve_sphere([2, 16, 40], 10);

        let room_breached = probe_room_with(&mut room, listener, 0.0, 64, 320.0);
        let path_direct_open = probe_path_with(&mut room, outside_direct, listener, 400.0);
        let path_offset_open = probe_path_with(&mut room, outside_offset, listener, 400.0);

        // 1. Direct outside sound floods straight through the breach at full clarity.
        assert!(
            path_direct_open.transmission > 0.95 && path_direct_open.cutoff_hz > 18_000.0,
            "breached wall must flood direct outside sound in: trans={}, lp={}",
            path_direct_open.transmission,
            path_direct_open.cutoff_hz
        );
        // 2. Offset outside sound (whose straight line still hits solid concrete!) now diffracts
        //    through the newly blasted hole, dramatically raising transmission & brightness.
        assert!(
            path_offset_open.transmission > path_offset_sealed.transmission + 0.25,
            "offset outside sound must diffract through blasted breach: sealed={} -> open={}",
            path_offset_sealed.transmission,
            path_offset_open.transmission
        );
        assert!(
            path_offset_open.diffraction > 0.20,
            "offset sound must report active breach diffraction, got {}",
            path_offset_open.diffraction
        );
        assert!(
            path_offset_open.cutoff_hz > path_offset_sealed.cutoff_hz * 1.8,
            "breach diffraction must open up HF cutoff: sealed={} Hz -> open={} Hz",
            path_offset_sealed.cutoff_hz,
            path_offset_open.cutoff_hz
        );
        // 3. Room acoustics itself opens up (enclosure drops, RT60 shortens as sound escapes).
        assert!(
            room_breached.enclosure < room_sealed.enclosure - 0.02
                && room_breached.rt60_s < room_sealed.rt60_s,
            "blasted hole must lower room enclosure and RT60: sealed=({}, {}) -> breached=({}, {})",
            room_sealed.enclosure,
            room_sealed.rt60_s,
            room_breached.enclosure,
            room_breached.rt60_s
        );
    }

    #[test]
    fn glass_window_transmits_more_than_brick_wall_of_same_thickness() {
        let mut glass_world = TestWorld::new(-32, -8, -32, 64, 48, 64);
        glass_world.fill_box([0, 0, -24], [4, 36, 24], kind(GLASS, OWN));
        let mut brick_world = TestWorld::new(-32, -8, -32, 64, 48, 64);
        brick_world.fill_box([0, 0, -24], [4, 36, 24], kind(BRICK, OWN));

        let g = probe_path_with(&mut glass_world, [-16.5, 16.5, 0.5], [16.5, 16.5, 0.5], 200.0);
        let b = probe_path_with(&mut brick_world, [-16.5, 16.5, 0.5], [16.5, 16.5, 0.5], 200.0);

        assert!(
            g.direct_transmission > b.direct_transmission * 1.4,
            "glass ({}) must transmit more direct sound than brick ({})",
            g.direct_transmission,
            b.direct_transmission
        );
    }

    #[test]
    fn non_finite_and_city_scale_inputs_never_panic_or_emit_nan() {
        let mut world = TestWorld::new(0, 0, 0, 8, 8, 8);
        let bad_coords = [
            [f32::NAN, 0.0, 0.0],
            [f32::INFINITY, -f32::INFINITY, 10.0],
            [516_466.6, 859.8, 664_022.6],
            [-1.0e12, 1.0e12, -1.0e12],
        ];
        for p in bad_coords {
            for &rays in &[0u32, 1, 32, 48, 64, 9999] {
                let r = probe_room_with(&mut world, p, f32::NAN, rays, f32::NAN);
                let mut rbuf = [0.0f32; ROOM_FLOATS];
                r.write_to(&mut rbuf);
                assert!(rbuf.iter().all(|v| v.is_finite()), "room NaN for {p:?}");

                let r2 = probe_room_with(&mut world, p, 1.25, rays, -50.0);
                r2.write_to(&mut rbuf);
                assert!(rbuf.iter().all(|v| v.is_finite()), "room NaN for {p:?}");

                let path = probe_path_with(&mut world, p, [0.5, 0.5, 0.5], f32::NAN);
                let mut pbuf = [0.0f32; PATH_FLOATS];
                path.write_to(&mut pbuf);
                assert!(pbuf.iter().all(|v| v.is_finite()), "path NaN for {p:?}");
            }
        }
    }

    #[test]
    fn live_ground_with_edit_blast_updates_acoustics() {
        let mut ground = Ground::new();
        // Build a concrete wall directly in Ground using Edit::Boxes above the street.
        let cx = 60;
        let cz = 1820;
        let gy = crate::city::ground(cx, cz) + 4;
        let wall = Edit::Boxes(vec![crate::scratch::BoxRun {
            x0: cx - 2,
            x1: cx + 3,
            y0: gy,
            y1: gy + 40,
            z0: cz - 30,
            z1: cz + 30,
            kind: kind(CONCRETE, OWN),
        }]);
        ground.push(wall, false, None);

        let src = [(cx - 18) as f32 + 0.5, (gy + 16) as f32 + 0.5, cz as f32 + 0.5];
        let ear = [(cx + 18) as f32 + 0.5, (gy + 16) as f32 + 0.5, cz as f32 + 0.5];
        let before = probe_path_with(&mut ground, src, ear, 300.0);
        assert!(
            before.direct_transmission < 0.40,
            "live Ground wall must occlude direct sound, got {}",
            before.direct_transmission
        );

        // Blast a hole right through the wall in live Ground.
        ground.push(
            Edit::Ball {
                centre: [cx, gy + 16, cz],
                radius: 12,
                kind: 0,
            },
            false,
            None,
        );
        let after = probe_path_with(&mut ground, src, ear, 300.0);
        assert!(
            after.direct_transmission > 0.95 && after.cutoff_hz > 18_000.0,
            "live Ground blast must open direct acoustic path: trans={}, lp={}",
            after.direct_transmission,
            after.cutoff_hz
        );
    }
}
