//! Rotor flight. The body solver owns gravity, contacts and pose integration.
use super::*;
use crate::bodies::living::Archetype;
use crate::math::clamp_len3;

mod failure;
mod landing;
mod sweep;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Rotorcraft {
    /// Current rotor thrust per unit mass along body up (cells/s²).
    thrust: f32,
    landing: landing::Landing,
    hub: sweep::Hub,
    /// Blade angle in body space, in radians.
    phase: f32,
    rpm: f32,
    /// The first stopping world cell struck. Damage persists across retunes.
    strike: Option<[i32; 3]>,
}

impl Bodies {
    /// RPM, blade angle (radians), damage, clearance (cells) and the landing controller's grounded flag.
    pub(crate) fn rotorcraft_telemetry(&mut self, id: u32) -> Option<[f32; 5]> {
        let b = self.list.iter().find(|b| b.id == id)?;
        let Archetype::Flyer(fl) = &b.live.as_ref()?.archetype else { return None };
        let rotor = fl.rotorcraft.as_ref()?;
        // Measure from the skid plane below the mass centre. A missing surface is
        // distinct from zero height, and proximity alone never counts as a landing.
        let sole = carve::local_to_world(b, [b.com[0], 0.0, b.com[2]]);
        let [x, y, z] = self.origin.cell(sole);
        let top = self.ground.under(x, y, z, 1024);
        let clearance = if top == i32::MIN { -1.0 } else { (sole[1] - top as f32).max(0.0) };
        Some([rotor.rpm, rotor.phase, rotor.damaged() as u8 as f32, clearance, !fl.aloft as u8 as f32])
    }

    /// Opt a footless lift aircraft into rotor flight after fitting its motor.
    pub fn enable_rotorcraft(&mut self, id: u32) -> bool {
        let o = self.origin;
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_ref().unwrap();
        let Archetype::Flyer(fl) = &live.archetype else { return false };
        if fl.lift <= 0.0 {
            return false;
        }
        if fl.rotorcraft.is_none() {
            let landing = landing::Landing::new(b, live.front);
            let hub = sweep::Hub::new(b, o);
            let live = b.live.as_mut().unwrap();
            live.flight_mut().unwrap().rotorcraft = Some(Rotorcraft { landing, hub, ..Default::default() });
            live.heard = HOLD;
        }
        true
    }

    /// Replace all four axes together. Positive cyclic moves forward/right; positive yaw turns right.
    pub fn drive_rotorcraft(&mut self, id: u32, collective: f32, forward: f32, lateral: f32, yaw: f32) -> bool {
        let Some(b) = self.living(id) else { return false };
        let live = b.live.as_mut().unwrap();
        if !matches!(&live.archetype, Archetype::Flyer(fl) if fl.rotorcraft.is_some()) {
            return false;
        }
        let clean = |v: f32| if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 };
        [live.rise, live.go, live.side, live.turn] = [collective, forward, lateral, yaw].map(clean);
        live.heard = 0.0;
        if !live.idle() {
            b.rouse();
        }
        true
    }
}

impl Rotorcraft {
    pub(super) fn damaged(&self) -> bool {
        self.strike.is_some()
    }

    pub(super) fn step(
        &mut self,
        b: &mut Body,
        live: &Live,
        flat: V,
        lift: f32,
        aloft: &mut bool,
        ground: &mut Ground,
        o: Origin,
        h: f32,
    ) {
        let up = turn(b.rot, [0.0, 1.0, 0.0]);
        let takeoff = if self.damaged() { 0.0 } else { live.rise };
        self.landing.step(b, ground, o, up[1], takeoff, aloft, h);
        self.sweep(b, ground, o, *aloft, h);
        if !*aloft {
            self.thrust = 0.0;
            return;
        }
        // Check after the sweep so even this step cannot apply powered trim on a strike.
        let authority = if self.damaged() {
            self.autorotate(-dot(b.vel, up), live.rise, h)
        } else {
            // Trim vertical speed through the rotor alone. A bank needs more thrust for the same climb.
            let climb = live.rise * lift;
            let requested = ((G + 3.0 * (climb - b.vel[1])) / up[1].max(0.5)).clamp(0.0, 1.8 * G);
            self.thrust += (requested - self.thrust) * (12.0 * h);
            1.0
        };

        // Cap the whole stick at a 30° cone, including diagonal input. At trim, tan(tilt) = acceleration / G.
        let right = [-flat[2], 0.0, flat[0]];
        let cyclic = clamp_len3(add(scale(flat, live.go), scale(right, live.side)), 1.0);
        let accel = live.power.min(G / 3.0_f32.sqrt());
        let target = unit(add([0.0, 1.0, 0.0], scale(cyclic, authority * accel / G)));

        // Damped tilt servo (8 rad/s natural frequency). World yaw is independent of cyclic:
        // positive heading from +X towards +Z is negative spin about Y.
        let mut angular = sub(scale(cross(up, target), 64.0), scale(b.spin, 16.0));
        angular[1] = 8.0 * (-live.turn * live.turns.min(2.0) * authority - b.spin[1]);
        b.spin = add(b.spin, scale(clamp_len3(angular, 16.0), authority * h));

        let mut acceleration = scale(up, self.thrust);
        // Air resistance balances full cyclic at top speed. Only powered flight damps hover drift.
        let hover = if self.damaged() { 0.0 } else { 2.0 * (1.0 - dot(cyclic, cyclic)).max(0.0) };
        let drag = accel / live.top.max(1.0) + hover;
        acceleration[0] -= drag * b.vel[0];
        acceleration[2] -= drag * b.vel[2];
        b.vel = add(b.vel, scale(acceleration, h));
    }
}
