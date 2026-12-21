//! Load sensitivity, combined-slip envelope and friction ellipse projection.

/// Load-sensitive friction multiplier `mu(Fz) / mu(Fz_nom)` (Milliken/Michelin: ~−10% μ when load doubles).
/// Normalized to `1.0` at nominal static corner load `load_ratio == 1.0`, bounded to `[0.75, 1.10]`.
/// Because `Fz * load_sensitivity(Fz / Fz_nom)` is strictly concave in `Fz`, lateral/longitudinal load
/// transfer reduces total axle grip, so front/rear ARB balance and `living_mass` COM physically tune
/// understeer vs oversteer.
#[inline]
pub(crate) fn load_sensitivity(load_ratio: f32) -> f32 {
    if !load_ratio.is_finite() || load_ratio <= 0.0 {
        return 1.0;
    }
    (1.0 - 0.10 * (load_ratio - 1.0)).clamp(0.75, 1.10)
}

/// Combined-slip Brush / Pacejka tyre friction envelope `phi(sigma)` in `[0, 1]` (#1497):
/// - `sigma <= 1.0`: cubic Brush adhesion curve `1 - (1 - sigma)^3` (initial slope 3, C1-smooth peak `phi(1) = 1`, `phi'(1) = 0`).
/// - `sigma > 1.0`: progressive breakaway from peak friction `1.0` toward sliding friction `slide_ratio`
///   (`~0.86` dry asphalt, Wong peak/slide 1.07–1.20; lower on wet road, wet paint, curb, and off-road).
///
/// Zero `sin`/`atan`/`exp`/`pow` calls for hot-loop Wasm speed.
#[inline]
pub(crate) fn brush_tyre_envelope(sigma: f32, slide_ratio: f32) -> f32 {
    if !sigma.is_finite() || sigma <= 0.0 {
        return 0.0;
    }
    if sigma <= 1.0 {
        let u = 1.0 - sigma;
        1.0 - u * u * u
    } else {
        let e = sigma - 1.0;
        let sr = slide_ratio.clamp(0.45, 0.98);
        sr + (1.0 - sr) / (1.0 + 0.65 * e * e)
    }
}

/// Continuous Gershgorin-bounded lateral effective mass for simultaneous Jacobi wheel-grip updates.
/// Keeps `lat_mass * row_sum <= 1.0` for upright two-wheelers (zero oscillation) and `<= 1.85 < 2.0`
/// for cars (guaranteed `rho(I - D*G) < 1`, untouched below `share * row_sum <= 1.85`, continuous at `1.85`).
#[inline]
pub(crate) fn lateral_effective_mass(share: f32, row_sum: f32, upright: f32) -> f32 {
    if row_sum > 1e-8 {
        let cap = if upright > 0.0 { 1.0 } else { 1.85 };
        (cap / row_sum).min(share)
    } else {
        share
    }
}

/// Projects desired `(want_long, want_lat)` tyre impulses onto the combined-slip friction ellipse
/// `(j_long / long_cap)^2 + (j_lat / lat_cap)^2 <= 1.0` (#307 box 13).
/// Inside the ellipse both demands are met exactly, and the mapping is C0-continuous everywhere
/// (including across the ellipse boundary and across `want_long == 0`). When saturated:
/// - Braking/opposing demand (`braking == true`) weights `(1.5, 1.0)` so full braking mid-corner keeps
///   ~55% lateral grip and ~83% braking (Michelin ABS regime), visibly widening turn radius.
/// - Drive demand (`braking == false`) weights `(1.0, 1.8)` so cornering under throttle shares the
///   ellipse smoothly (~90–96% lateral grip) without starving steering or rear stability.
#[inline]
pub(crate) fn project_friction_ellipse(
    want_long: f32,
    want_lat: f32,
    long_cap: f32,
    lat_cap: f32,
    braking: bool,
) -> (f32, f32) {
    let has_long = long_cap > 1e-9;
    let has_lat = lat_cap > 1e-9;
    if !has_long && !has_lat {
        return (0.0, 0.0);
    }
    if !has_long {
        return (0.0, want_lat.clamp(-lat_cap, lat_cap));
    }
    if !has_lat {
        return (want_long.clamp(-long_cap, long_cap), 0.0);
    }
    let ux = want_long / long_cap;
    let uy = want_lat / lat_cap;
    if ux * ux + uy * uy <= 1.0 {
        return (want_long, want_lat);
    }
    let (long_w, lat_w) = if braking { (1.5, 1.0) } else { (1.0, 1.8) };
    let dx = ux.clamp(-long_w, long_w);
    let dy = uy.clamp(-lat_w, lat_w);
    let inv = 1.0 / (dx * dx + dy * dy).sqrt();
    (long_cap * dx * inv, lat_cap * dy * inv)
}
