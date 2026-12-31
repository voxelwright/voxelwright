//! After a strike only air moving up through the disk can drive the rotor.
use super::*;

#[cfg(test)]
mod tests;

const FREE_RPM: f32 = 300.0; // windmilling speed limit, below the powered governor
const REFERENCE_SINK: f32 = 100.0; // cells/s

impl Rotorcraft {
    /// Replace powered thrust and return the remaining fraction of attitude control.
    pub(super) fn autorotate(&mut self, sink: f32, collective: f32, h: f32) -> f32 {
        let load = (collective + 1.0) * 0.5;
        let flow = (sink / REFERENCE_SINK).clamp(-2.0, 2.0);
        let inflow = flow.max(0.0);
        let spin = self.rpm / FREE_RPM;
        // Torque per unit inertia in fractions of free RPM per second. Driving torque
        // follows dynamic pressure, drag follows through-flow, blade speed and pitch.
        let drive = 1.8 * inflow * inflow;
        let drag = (1.35 + 2.25 * load) * flow.abs() * spin;
        let spin = (spin + (drive - drag) * h).clamp(0.0, 1.0);
        self.rpm = spin * FREE_RPM;

        // A pull spends stored spin for a flare. Fade the lift out below 30 cells/s
        // of upflow so even a fully wound disk cannot hover. Disk drag limits sink.
        let lift = (0.42 + 1.46 * load) * spin * spin * (inflow / 0.3).min(1.0);
        self.thrust = G * (lift + 0.45 * inflow * inflow);
        0.55 * spin
    }
}
