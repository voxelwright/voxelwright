//! Flyer / hovercraft / broom / helicopter archetype and upright attitude helper (#1497).
use super::super::*;
use super::surface::{about, qmul, ray};
use super::{FRONTS, HOLD, Live};

mod rotorcraft;

/// State unique to flying or hovering living bodies (brooms, helicopters, boats/hovercraft, flying walkers).
#[derive(Clone, Copy, Debug, Default)]
pub struct FlyerState {
    /// Target height over ground or sea when told nothing (cells); `0` for pure lift aircraft.
    pub hover: f32,
    /// Maximum vertical climb/sink speed when commanded (cells/s); `0` for hover-only hulls.
    pub lift: f32,
    /// Whether the flyer is airborne, including an unpowered descent.
    pub aloft: bool,
    /// Explicitly enabled on a pure flyer. Motor retunes keep the running rotor.
    rotorcraft: Option<rotorcraft::Rotorcraft>,
    /// Remaining barrel-roll angle to turn through (radians).
    pub(super) rolling: f32,
    /// Accumulated barrel-roll angle turned so far (radians).
    pub(super) rolled: f32,
}

impl FlyerState {
    #[inline]
    pub fn new(hover: f32, lift: f32) -> Self {
        Self { hover, lift, ..Self::default() }
    }

    /// Updates flight capabilities in place while preserving live `aloft`/`rolling`/`rolled` state (#1497).
    #[inline]
    pub fn retune_opt(prev: Option<Self>, hover: f32, lift: f32) -> Option<Self> {
        (hover > 0.0 || lift > 0.0).then(|| match prev {
            Some(mut fl) => {
                fl.hover = hover;
                fl.lift = lift;
                fl
            }
            None => Self::new(hover, lift),
        })
    }

    /// Whether this flyer has any flight/hover capability.
    #[inline]
    pub fn can_fly(&self) -> bool {
        self.lift > 0.0 || self.hover > 0.0
    }

    /// Whether this flyer holds itself up in the air when idle (sleeping mid-air).
    #[inline]
    pub fn holds_itself_up(&self) -> bool {
        self.can_fly() && self.aloft && !self.rotorcraft.as_ref().is_some_and(rotorcraft::Rotorcraft::damaged)
    }

    /// Triggers a single barrel roll if not already rolling.
    #[inline]
    pub fn trigger_roll(&mut self) {
        if self.rolling == 0.0 {
            self.rolling = std::f32::consts::TAU;
        }
    }
}

/// Shared upright/heading/banking attitude controller for flyers, walkers, and hopping creatures.
#[allow(clippy::too_many_arguments)]
pub(super) fn step_upright_attitude(
    b: &mut Body,
    front: u8,
    upright: f32,
    turns: f32,
    steer: f32,
    has_feet: bool,
    heading: &mut f32,
    flat: V,
    go: f32,
    turning: f32,
    flight: Option<&mut FlyerState>,
    h: f32,
) {
    if upright <= 0.0 {
        return;
    }
    let (aloft, has_lift, rolled) = if let Some(fl) = flight {
        if fl.rolling > 0.0 {
            let d = (std::f32::consts::TAU / 0.8 * h).min(fl.rolling);
            fl.rolling -= d;
            fl.rolled = if fl.rolling > 0.0 { fl.rolled + d } else { 0.0 };
        }
        (fl.aloft, fl.lift > 0.0, fl.rolled)
    } else {
        (false, false, 0.0)
    };
    if steer == 0.0 || !has_feet || aloft {
        *heading += turning * turns * h;
    } else {
        *heading = flat[2].atan2(flat[0]);
    }
    // What flies leans into its way; what only rides over the ground and the water (no lift) stays level: a hull that
    // dipped its bow a sixth of a turn dug it into the beach.
    let (nose, bank) = if aloft && has_lift { (-go * 0.18, turning * 0.3) } else { (0.0, 0.0) };
    let first = [
        about(1, 0.0),
        about(1, std::f32::consts::PI),
        about(1, std::f32::consts::FRAC_PI_2),
        about(1, -std::f32::consts::FRAC_PI_2),
    ][front as usize];
    let want = qmul(qmul(qmul(about(1, -*heading), about(2, nose)), about(0, bank + rolled)), first);
    let mut e = qmul(want, [-b.rot[0], -b.rot[1], -b.rot[2], b.rot[3]]);
    if e[3] < 0.0 {
        e = e.map(|v| -v);
    }
    // The turn still to make, as a spin: all of it in a tenth of a second, no faster than two turns a second.
    let mut spin = scale([e[0], e[1], e[2]], 20.0);
    let fast = dot(spin, spin).sqrt();
    if fast > 12.0 {
        spin = scale(spin, 12.0 / fast);
    }
    b.spin = add(b.spin, scale(sub(spin, b.spin), (upright * h).min(1.0)));
}

/// Updates `aloft` state and applies hover/lift propulsion when airborne.
#[allow(clippy::too_many_arguments)]
pub(super) fn step_flight_lift(
    fl: &mut FlyerState,
    b: &mut Body,
    ground: &mut Ground,
    o: Origin,
    frame: Option<Q>,
    heading: f32,
    power: f32,
    top: f32,
    go: f32,
    side: f32,
    rise: f32,
    touching: bool,
    h: f32,
) {
    if !fl.can_fly() {
        return;
    }
    let w = |v: V| frame.map_or(v, |q| turn(q, v));
    // What only flies (a helicopter) sits on the ground until told to rise, and sits again when it is set down.
    if fl.hover > 0.0 || rise > 0.0 {
        fl.aloft = true;
    } else if rise < 0.0 && touching {
        fl.aloft = false;
    }
    if !fl.aloft {
        return;
    }
    let ahead = [heading.cos(), 0.0, heading.sin()];
    // The air carries it.
    b.vel[1] += G * h;
    let fastest = if fl.lift > 0.0 { fl.lift } else { fl.hover * 2.0 };
    let mut climb = rise * fastest;
    if fl.hover > 0.0 && rise == 0.0 {
        // Told nothing, near the ground, it settles at its height over it; far above, it stays where it is.
        let under = b.com[1];
        // The still sea is a plane and no cells (city.rs): what hovers rides its top as it rides the ground, so a
        // hull crosses water and comes up a beach.
        let reach = under + fl.hover * 3.0;
        let sea = b.pos[1] - (crate::city::SEA + 1) as f32;
        // The ground under its middle, or under its bow if that is nearer.
        let bow = add(
            b.pos,
            w(scale(ahead, b.radius * 0.7 * if go < 0.0 { -1.0 } else { 1.0 })),
        );
        let land = match (
            ray(ground, o, b.pos, w([0.0, -1.0, 0.0]), reach),
            ray(ground, o, bow, w([0.0, -1.0, 0.0]), reach),
        ) {
            (Some(m), Some(f)) => Some(m.min(f)),
            (m, f) => m.or(f),
        };
        let far = if frame.is_none() && sea >= 0.0 && sea <= reach {
            Some(land.map_or(sea, |l| l.min(sea)))
        } else {
            land
        };
        if let Some(far) = far {
            climb = ((fl.hover + under - far) * 4.0).clamp(-fastest, fastest);
        }
    }
    b.vel[1] += (climb - b.vel[1]) * (h * 6.0).min(1.0);
    let want = add(scale(ahead, go * top), scale([-ahead[2], 0.0, ahead[0]], side * top));
    let mut more = [want[0] - b.vel[0], 0.0, want[2] - b.vel[2]];
    let (long, most) = (dot(more, more).sqrt(), power * h);
    if long > most {
        more = scale(more, most / long);
    }
    b.vel = add(b.vel, more);
}

/// Full motor step for a pure `Archetype::Flyer` (broom, helicopter, boat, hovercraft).
pub(super) fn step_flyer(live: &mut Live, fl: &mut FlyerState, b: &mut Body, ground: &mut Ground, o: Origin, h: f32) {
    live.heard += h;
    let told = live.heard < HOLD;
    let (go, turning, raw_rise) = if told { (live.go, live.turn, live.rise) } else { (0.0, 0.0, 0.0) };
    let side = if told { live.side } else { 0.0 };
    // What only rides over the ground and the water (it hovers and has no lift) cannot be told to rise: it is no aircraft.
    let rise = if fl.hover > 0.0 && fl.lift == 0.0 { 0.0 } else { raw_rise };
    live.on = 0;

    let front = turn(b.rot, FRONTS[live.front as usize]);
    let flat = if front[0] * front[0] + front[2] * front[2] > 1e-3 {
        unit([front[0], 0.0, front[2]])
    } else {
        [live.heading.cos(), 0.0, live.heading.sin()]
    };
    if let Some(rotor) = &mut fl.rotorcraft {
        live.hop = false;
        fl.rolling = 0.0;
        fl.rolled = 0.0;
        live.heading = flat[2].atan2(flat[0]);
        // Discard expired axes together so a later three-axis drive cannot revive stale lateral input.
        [live.rise, live.go, live.side, live.turn] = [rise, go, side, turning];
        rotor.step(b, live, flat, fl.lift, &mut fl.aloft, ground, o, h);
        return;
    }
    let touching = b.apart < 0.05;
    // Update aloft flag before upright attitude so nose/bank and heading match.
    if fl.can_fly() {
        if fl.hover > 0.0 || rise > 0.0 {
            fl.aloft = true;
        } else if rise < 0.0 && touching {
            fl.aloft = false;
        }
    }
    step_upright_attitude(
        b,
        live.front,
        live.upright,
        live.turns,
        live.steer,
        false,
        &mut live.heading,
        flat,
        go,
        turning,
        Some(fl),
        h,
    );
    step_flight_lift(fl, b, ground, o, None, live.heading, live.power, live.top, go, side, rise, touching, h);
    if live.fall != 1.0 && !fl.aloft {
        b.vel[1] += G * h * (1.0 - live.fall);
    }
    if live.hop {
        live.hop = false;
        if live.jump > 0.0 && touching && !fl.aloft {
            let ahead = [live.heading.cos(), 0.0, live.heading.sin()];
            let way = if live.upright > 0.0 { ahead } else { flat };
            b.vel = add(scale(way, go * live.top), [0.0, b.vel[1].max(0.0) + live.jump, 0.0]);
        }
    }
}
