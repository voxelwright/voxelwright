//! One engine, simulated twice for every sample heard: gas in each cylinder, waves in each pipe, a crank that
//! the burns push round. The sound is the pressure that leaves the tailpipe, the air inlet and the block.
//!
//! The game says how fast the engine turns; the crank is tied to that speed by a driveline that gives, so each
//! burn still speeds it up a little and an idle still wanders.
use crate::dsp::{Band, Delay, OnePole, Rng, pole};
use crate::spec::Spec;
use std::f64::consts::PI;

const PATM: f64 = 101_325.0;
const RGAS: f64 = 287.0;
/// Heat capacity ratio of hot gas.
const GAM: f64 = 1.33;
/// Nothing decays below this: slower-than-normal numbers stall the audio thread.
const TINY: f64 = 1e-12;

/// A pipe: a pressure wave running away from the engine and one running back.
struct Pipe {
    fwd: Delay,
    bwd: Delay,
    loss_f: OnePole,
    loss_b: OnePole,
    /// Travel time, samples.
    d: f64,
    z: f64,
    y: f64,
    g: f64,
    steep: f64,
    shift: f64,
    /// What arrives at the far end, and back at the engine's.
    out_f: f64,
    out_b: f64,
}
impl Pipe {
    #[allow(clippy::too_many_arguments)]
    fn new(sr: f64, len: f64, area: f64, c: f64, rho: f64, loss_hz: f64, g: f64, steep: f64) -> Self {
        let z = rho * c / area;
        let d = (len / c * sr).max(3.0);
        Pipe {
            fwd: Delay::new(d * 1.5 + 8.0),
            bwd: Delay::new(d * 1.5 + 8.0),
            loss_f: OnePole::new(loss_hz, sr),
            loss_b: OnePole::new(loss_hz, sr),
            d,
            z,
            y: 1.0 / z,
            g,
            steep,
            shift: 0.0,
            out_f: 0.0,
            out_b: 0.0,
        }
    }
    /// `speed`: of sound, against the pipe's own. Loud crests run faster still and catch the troughs: the rasp.
    fn arrive(&mut self, speed: f64) {
        let d = self.d / speed;
        let k = (self.out_f * 8.9e-6 * self.steep).clamp(-0.14, 0.14);
        self.shift += 0.25 * (k - self.shift);
        self.out_f = self.loss_f.lp(self.fwd.read((d * (1.0 - self.shift)).max(1.0))) * self.g;
        self.out_b = self.loss_b.lp(self.bwd.read(d.max(1.0))) * self.g;
    }
    fn send(&mut self, f: f64, b: f64) {
        self.fwd.write(f);
        self.bwd.write(b);
    }
}

/// Gas through a valve of area `a` between a volume (`pc`, `tc`, `v`) and a pipe's end (`pp`, `tp`, `z`). Solved
/// implicitly, so it is steady however far the valve is open. Mass leaving the volume (kg/s), and the flow into the pipe.
#[allow(clippy::too_many_arguments)]
fn valve_flow(dt: f64, pc: f64, tc: f64, v: f64, pp: f64, tp: f64, z: f64, a: f64) -> (f64, f64) {
    let pp = pp.max(0.1 * PATM);
    let d = pc - pp;
    let out = d >= 0.0;
    let (pu, pd, tu) = if out { (pc, pp, tc) } else { (pp, pc, tp) };
    let rho = pu / (RGAS * tu);
    let rat = (pu / pd).min(6.0) * if out { tp / tc } else { 1.0 };
    let comp = GAM * pc * dt / v;
    let zt = if out { z * rat + comp } else { z + comp * rat };
    let k = 2.0 * a * a / rho;
    let u = 0.5 * (-k * zt + (k * k * zt * zt + 4.0 * k * d.abs()).sqrt());
    let u = u.min(0.67 * a * (RGAS * tu).sqrt());
    if out { (u * rho, u * rat) } else { (-u * (pp - z * u).max(0.1 * PATM) / (RGAS * tp), -u) }
}

struct Cylinder {
    fire: f64,
    /// Sine and cosine of `fire`, so the crank's own sine serves every cylinder.
    sf: f64,
    cf: f64,
    bank: usize,
    v: f64,
    p: f64,
    t: f64,
    m: f64,
    /// Of `m`, what has not burnt yet.
    fresh: f64,
    /// Burnt gas pushed back up the intake.
    back: f64,
    heat: f64,
    burnt: f64,
    burn_start: f64,
    burn_dur: f64,
    burning: bool,
    /// Each cylinder is a little different.
    trim: f64,
    last_ph: f64,
    runner: Pipe,
    header: Pipe,
    /// Flow into the header now.
    u: f64,
}

struct Bank {
    pipes: Vec<Pipe>,
    tip: OnePole,
    n1: OnePole,
    n2: OnePole,
    air: OnePole,
    fuel: f64,
    pop_env: f64,
    pop_tail: f64,
    pop_amp: f64,
    pop_rise: f64,
    pop_tau: f64,
    pan: [f64; 2],
    pj: f64,
    f_in: f64,
}

pub struct Engine {
    pub spec: &'static Spec,
    dt: f64,
    cyls: Vec<Cylinder>,
    banks: Vec<Bank>,
    duct: Pipe,
    duct_tip: OnePole,
    in_noise: OnePole,
    rng: Rng,
    vd: f64,
    vc: f64,
    crank: f64,
    rod: f64,
    piston: f64,
    a_ex: f64,
    a_in: f64,
    a_thr: f64,
    v_pl: f64,
    /// Crank speed (rad/s) and angle (degrees of 720).
    pub omega: f64,
    theta: f64,
    // What the game asks for.
    pub target: f64,
    pub pedal: f64,
    held: bool,
    twist: f64,
    steady_torque: f64,
    pub thr: f64,
    /// The throttle or, in a diesel, the share of a full load of fuel.
    gas: f64,
    k_open: f64,
    k_close: f64,
    idle_trim: f64,
    idle_air: f64,
    idle_spark: f64,
    rate: f64,
    last_rpm: f64,
    p_plenum: f64,
    pub boost: f64,
    turbo: f64,
    ex_flow: f64,
    ex_flow_ref: f64,
    heat: f64,
    fuel_cut: f64,
    overrun: bool,
    limiting: bool,
    limit_hold: f64,
    spark: bool,
    bov_t: f64,
    bov_amp: f64,
    /// Times the blow-off valve has opened (for the checks).
    pub bov_count: u32,
    last_thr: f64,
    ph_turbo: f64,
    wob: f64,
    bov_lp: OnePole,
    bov_hp: OnePole,
    rush: OnePole,
    clunk: f64,
    tick: f64,
    tick_lp: OnePole,
    knock_hp: OnePole,
    mech_lp: OnePole,
    res: [Band; 3],
    bay: [Band; 2],
    bay_lp: OnePole,
    gains: [f64; 3],
}

/// What each microphone hears in one step.
#[derive(Clone, Copy, Default)]
pub struct Heard {
    pub ex: [f64; 2],
    pub intake: f64,
    pub mech: f64,
}

impl Engine {
    pub fn new(spec: &'static Spec, sr: f64, seed: u32) -> Self {
        let dt = 1.0 / sr;
        let mut rng = Rng::new(seed);
        let n = spec.cyl.len() as f64;
        let vd = spec.litres * 1e-3 / n;
        let vc = vd / (spec.compression - 1.0);
        let bore = (4.0 * vd * spec.bore_stroke / PI).cbrt();
        let piston = PI * bore * bore / 4.0;
        let crank = vd / piston / 2.0;
        // Few cylinders share a throttle poorly (their intake strokes do not overlap), so it is larger.
        let a_thr = 0.085 * piston * n * spec.breath * (4.0 / n).max(1.0).powf(0.7);
        let (c_ex, rho_ex, c_in, rho_in) = (575.0, 0.40, 345.0, 1.19);
        let header_area = PI * spec.header_dia * spec.header_dia / 4.0;
        let mut cyls: Vec<Cylinder> = Vec::with_capacity(spec.cyl.len());
        for c in spec.cyl {
            let trim = 1.0 + 0.012 * rng.bi();
            let runner = Pipe::new(sr, spec.runner_len * (1.0 + 0.008 * rng.bi()), 0.28 * piston * spec.breath, c_in, rho_in, 6500.0, 1.0, 0.0);
            let header = Pipe::new(sr, c.header * (1.0 + 0.004 * rng.bi()), header_area, c_ex * 1.06, rho_ex, 14000.0, 0.985, spec.steep);
            let (sf, cf) = c.fire.to_radians().sin_cos();
            cyls.push(Cylinder {
                fire: c.fire,
                sf,
                cf,
                bank: c.bank,
                v: vc,
                p: PATM,
                t: 400.0,
                m: PATM * vc / (RGAS * 400.0),
                fresh: 0.0,
                back: 0.0,
                heat: 0.0,
                burnt: 0.0,
                burn_start: 0.0,
                burn_dur: 50.0,
                burning: false,
                trim,
                last_ph: 0.0,
                runner,
                header,
                u: 0.0,
            });
        }
        let nb = spec.cyl.iter().map(|c| c.bank + 1).max().unwrap_or(1);
        let banks = (0..nb)
            .map(|b| {
                // The banks differ a little in length, or the two tips sound cloned.
                let long = 1.0 + 0.035 * b as f64 / nb as f64;
                let tube = |p: &crate::spec::Tube| Pipe::new(sr, p.len * long, PI * p.dia * p.dia / 4.0, c_ex * 0.95, rho_ex, p.loss_hz, p.gain, spec.steep);
                let tip = spec.exhaust.last().map_or(0.03, |p| p.dia / 2.0);
                let pan = if nb == 1 { 0.0 } else { (2.0 * b as f64 / (nb - 1) as f64 - 1.0) * 0.55 };
                Bank {
                    pipes: spec.exhaust.iter().map(tube).collect(),
                    tip: OnePole::new((0.18 * c_ex / tip).clamp(800.0, 9000.0), sr),
                    n1: OnePole::new(3200.0, sr),
                    n2: OnePole::new(260.0, sr),
                    air: OnePole::new(11000.0, sr),
                    fuel: 0.0,
                    pop_env: 0.0,
                    pop_tail: 0.0,
                    pop_amp: 0.0,
                    pop_rise: 0.0,
                    pop_tau: 0.002,
                    pan: [((pan + 1.0) * PI / 4.0).cos(), ((pan + 1.0) * PI / 4.0).sin()],
                    pj: 0.0,
                    f_in: 0.0,
                }
            })
            .collect();
        let duct_area = a_thr * 1.7;
        let omega = spec.idle * 2.0 * PI / 60.0;
        Engine {
            spec,
            dt,
            cyls,
            banks,
            duct: Pipe::new(sr, spec.duct_len, duct_area, c_in, rho_in, 7000.0, 0.97, 0.0),
            duct_tip: OnePole::new((0.18 * c_in / (duct_area / PI).sqrt()).clamp(500.0, 6000.0), sr),
            in_noise: OnePole::new(3500.0, sr),
            rng,
            vd,
            vc,
            crank,
            rod: crank * 2.0 * spec.rod_ratio,
            piston,
            a_ex: 0.120 * piston * spec.breath,
            a_in: 0.155 * piston * spec.breath,
            a_thr,
            v_pl: spec.plenum * 1e-3,
            omega,
            theta: 0.0,
            target: omega,
            pedal: 0.0,
            held: false,
            twist: 0.0,
            steady_torque: 0.0,
            thr: 0.0,
            gas: 0.0,
            k_open: pole(25.0, sr),
            k_close: pole(11.0, sr),
            idle_trim: 0.02,
            idle_air: 0.0,
            idle_spark: 1.0,
            rate: 0.0,
            last_rpm: spec.idle,
            p_plenum: PATM,
            boost: 0.0,
            turbo: 0.0,
            ex_flow: 0.0,
            ex_flow_ref: spec.litres * 1e-3 * 1.1 * spec.redline / 120.0 * 0.42,
            heat: 0.4,
            fuel_cut: 0.0,
            overrun: false,
            limiting: false,
            limit_hold: 0.0,
            spark: true,
            bov_t: 0.0,
            bov_amp: 0.0,
            bov_count: 0,
            last_thr: 0.0,
            ph_turbo: 0.0,
            wob: 0.0,
            bov_lp: OnePole::new(5200.0, sr),
            bov_hp: OnePole::new(900.0, sr),
            rush: OnePole::new(9000.0, sr),
            clunk: 0.0,
            tick: 0.0,
            tick_lp: OnePole::new(5500.0, sr),
            knock_hp: OnePole::new(700.0, sr),
            mech_lp: OnePole::new(9000.0, sr),
            res: [Band::new(spec.block[0], 2.2, sr), Band::new(spec.block[1], 3.0, sr), Band::new(spec.block[2], 3.0, sr)],
            bay: [Band::new(480.0, 0.7, sr), Band::new(1050.0, 0.8, sr)],
            bay_lp: OnePole::new(1800.0, sr),
            gains: spec.gains,
        }
    }

    pub fn rpm(&self) -> f64 {
        self.omega * 60.0 / (2.0 * PI)
    }

    /// The gear went in: the driveline knocks.
    pub fn shift(&mut self) {
        self.clunk = 10.0;
    }

    /// The game shows flame at the tips now: unburnt mixture lights in the exhaust.
    pub fn pop(&mut self) {
        for b in &mut self.banks {
            b.fuel = b.fuel.max(self.vd * 1.2 * 3.0);
            b.start_pop(self.vd * 1.2, &mut self.rng);
        }
    }

    pub fn step(&mut self) -> Heard {
        self.controls();
        self.theta += (self.omega * self.dt).to_degrees();
        if self.theta >= 720.0 {
            self.theta -= 720.0;
        }
        let gas_speed = 0.86 + 0.18 * self.heat;
        for b in &mut self.banks {
            for p in &mut b.pipes {
                p.arrive(gas_speed);
            }
        }
        let (st, ct) = self.theta.to_radians().sin_cos();
        let (mut torque, mut knock, mut runner_flow) = (0.0, 0.0, 0.0);
        for i in 0..self.cyls.len() {
            self.cylinder(i, st, ct, gas_speed, &mut torque, &mut knock, &mut runner_flow);
        }
        let intake = self.intake(runner_flow);
        let ex = self.exhaust();
        self.turn(torque);
        let mech = self.valve_gear(knock);
        let lv = self.spec.levels;
        Heard { ex: [ex[0] * self.gains[0] * lv[0], ex[1] * self.gains[0] * lv[0]], intake: intake * self.gains[1] * lv[1] + self.turbo_sound(), mech }
    }

    // ── The pedal, the idle, the limiter and the turbo ──
    fn controls(&mut self) {
        let (s, dt) = (self.spec, self.dt);
        let (r, red) = (self.rpm(), s.redline);
        let red_w = red * 2.0 * PI / 60.0;
        // A lower gear asks for more revs with the pedal up: a driver blips the throttle to meet it.
        let short = (self.target - self.omega) / red_w;
        let want = if self.held || self.pedal > 0.1 || short < 0.03 || r < s.idle * 1.3 { self.pedal } else { (9.0 * short).min(0.95) };
        self.thr += (if want > self.thr { self.k_open } else { self.k_close }) * (want - self.thr);

        // The idle governor lets in just the air that keeps the engine turning.
        let err = ((s.idle - r) / s.idle).clamp(-1.0, 1.0);
        self.rate += ((r - self.last_rpm) / (dt * s.idle) - self.rate) * dt * 12.0;
        self.last_rpm = r;
        if !self.held && r < s.idle * 2.2 && self.thr < 0.03 && self.at_idle() {
            let (rate, most) = if s.diesel { (0.35, 0.45) } else { (0.014, 0.08) };
            self.idle_trim = (self.idle_trim + err.clamp(-0.3, 0.4) * dt * rate).clamp(0.0005, most);
        }
        self.idle_air = (self.idle_trim + 0.012 * err - 0.002 * self.rate).clamp(0.0, 0.12);
        self.gas = self.thr;
        if s.diesel {
            // A diesel breathes freely, and is held by its fuel instead.
            self.idle_air = 0.0;
            self.gas = self.thr.max((self.idle_trim + 0.30 * err).clamp(0.0, 0.5)).min(1.0);
        }
        self.idle_spark = if r < s.idle * 1.5 && self.thr < 0.05 { (1.0 + 2.5 * err).clamp(0.45, 1.25) } else { 1.0 };

        // The limiter cuts the spark until the revs have dropped a little. The game holds the needle at the redline.
        if self.limiting {
            self.limit_hold -= dt;
            if self.limit_hold <= 0.0 && r < red * 0.982 {
                self.limiting = false;
            }
        } else if r > red * 0.996 && !self.held && want > 0.3 {
            self.limiting = true;
            self.limit_hold = 0.012;
        }

        // Most engines stop fuelling when the pedal is let go, and ease it back in near idle.
        self.overrun = !s.diesel && want < 0.02 && self.thr < 0.08 && r > s.idle * if self.overrun { 1.5 } else { 2.0 };
        let ease = if self.overrun { 7.0 } else if want > 0.02 { -40.0 } else { -4.0 };
        self.fuel_cut = (self.fuel_cut + dt * ease).clamp(0.0, 1.0);
        self.spark = !self.limiting;

        let flow = self.ex_flow / self.ex_flow_ref;
        if s.blower {
            // Rotors on the crank: the boost is there as soon as the pedal is.
            let x = (self.thr * 1.3).clamp(0.0, 1.0);
            self.boost = s.boost * 1e5 * x * x * (3.0 - 2.0 * x) * (r / red * 1.8).clamp(0.0, 1.0);
        } else if s.boost > 0.0 {
            let target = (flow.clamp(0.0, 1.6).powf(0.8) * (0.25 + 0.75 * self.gas)).min(1.0);
            let tau = if target > self.turbo { 0.55 } else { 0.85 } * s.spool;
            self.turbo += (target - self.turbo) * dt / tau;
            self.boost = s.boost * 1e5 * self.turbo * self.turbo;
            if s.blow_off && self.last_thr - self.thr > 0.35 && self.boost > 0.22e5 && self.bov_t <= 0.0 {
                self.bov_t = 0.55;
                self.bov_amp = (self.boost / (s.boost * 1e5)).clamp(0.0, 1.0);
                self.bov_count += 1;
                self.turbo *= 0.8;
            }
            self.last_thr += (self.thr - self.last_thr) * dt * 9.0;
        }
        self.heat += (flow.clamp(0.0, 1.0) - self.heat) * dt * 1.2;
    }

    /// Whether the game leaves the engine to idle by itself.
    fn at_idle(&self) -> bool {
        self.target * 60.0 / (2.0 * PI) < self.spec.idle * 1.04 && self.pedal < 0.03
    }

    // ── Burning ──
    /// Once a cycle: how much heat this charge will give, and when.
    fn arm(&mut self, i: usize) {
        let s = self.spec;
        let n = (self.rpm() / s.redline).clamp(0.0, 1.0);
        let vacuum = (self.p_plenum / PATM).clamp(0.0, 1.0);
        let (rng, c) = (&mut self.rng, &mut self.cyls[i]);
        let fuel = &mut self.banks[c.bank].fuel;
        let residual = 1.0 - (c.fresh / c.m.max(1e-9)).clamp(0.0, 1.0);
        c.burning = false;
        if s.diesel {
            if self.spark {
                let full = c.fresh * 1.75e6;
                c.heat = full * self.gas * (1.0 + s.burn_var * rng.gauss()) * c.trim;
                c.burn_start = -9.0 - 7.0 * n;
                c.burn_dur = 62.0;
                c.burning = c.heat > 0.0;
                c.burnt = 0.0;
                c.fresh *= 1.0 - 0.9 * (c.heat / full.max(1e-9)).clamp(0.0, 1.0);
            }
            return;
        }
        // Exhaust left in the cylinder slows the burn and now and then kills it: a lumpy idle.
        let dil = ((residual - 0.16) / 0.40).clamp(0.0, 1.0);
        let steady = 1.0 - 0.65 * vacuum;
        let mut eff = 1.0 - 0.45 * dil + (s.burn_var * steady * 1.4 + 0.16 * dil) * rng.gauss();
        let mut late = 0.0;
        if !self.spark || rng.uni() < (dil - 0.62) * 0.9 {
            *fuel += c.fresh * (0.25 + s.crackle);
            return;
        }
        if self.fuel_cut > 0.0 {
            // Off the pedal a few cylinders fire very late, straight into the exhaust.
            if rng.uni() < s.crackle * 0.45 * self.fuel_cut {
                late = 48.0 + 25.0 * rng.uni();
                eff *= 0.95;
            } else if rng.uni() < self.fuel_cut {
                *fuel += c.fresh * s.crackle * 0.6;
                return;
            }
        }
        c.heat = c.fresh * 2.55e6 * eff.clamp(0.1, 1.25) * c.trim * self.idle_spark;
        let mut advance = 9.0 + 17.0 * n + 6.0 * (1.0 - vacuum) - 6.0 * dil;
        if s.boost > 0.0 {
            advance -= 5.0 * self.boost / (s.boost * 1e5);
        }
        c.burn_start = late - advance;
        c.burn_dur = s.burn_dur * (1.0 + 0.55 * dil) * (1.0 + 0.08 * steady * rng.gauss());
        c.burning = true;
        c.burnt = 0.0;
        c.fresh *= 0.02;
    }

    /// Fraction a cam holds its valve open at `ph` degrees.
    fn lift(ph: f64, open: f64, close: f64) -> f64 {
        let u = (ph - open) / (close - open);
        if u <= 0.0 || u >= 1.0 {
            return 0.0;
        }
        let s = (PI * u).sin();
        s * s * (1.35 - 0.35 * s * s)
    }

    #[allow(clippy::too_many_arguments)]
    fn cylinder(&mut self, i: usize, st: f64, ct: f64, gas_speed: f64, torque: &mut f64, knock: &mut f64, runner_flow: &mut f64) {
        let (dt, omega, plenum) = (self.dt, self.omega, self.p_plenum - PATM);
        let valves = self.spec.valves;
        // How much of a diesel's fuel goes off at once, the clack; the rest burns as it is sprayed.
        let clack = if self.spec.diesel { 0.34 - 0.20 * self.gas } else { 0.0 };
        let mut a = self.theta - self.cyls[i].fire;
        if a < 0.0 {
            a += 720.0;
        }
        let ph = if a > 360.0 { a - 720.0 } else { a };
        let last = self.cyls[i].last_ph;
        if last < -75.0 && ph >= -75.0 {
            self.arm(i);
        }
        // Valves closing tick.
        let prev = if last < 0.0 { last + 720.0 } else { last };
        let n = 0.25 + self.rpm() / self.spec.redline;
        if prev < valves[3] && a >= valves[3] {
            self.tick += n * n * (0.7 + 0.5 * self.rng.uni());
        }
        if prev < valves[1] && a >= valves[1] && prev > 90.0 {
            self.tick += n * n * (0.5 + 0.5 * self.rng.uni());
        }
        let (crank, rod, piston) = (self.crank, self.rod, self.piston);
        let c = &mut self.cyls[i];
        c.last_ph = ph;

        // Squeezed or stretched by the piston, heated by the burn, cooled by the walls.
        let (sin, cos) = (st * c.cf - ct * c.sf, ct * c.cf + st * c.sf);
        let throw = crank * sin;
        let vn = self.vc + piston * (crank + rod - crank * cos - (rod * rod - throw * throw).sqrt());
        let p0 = c.p;
        let r = (vn - c.v) / vn;
        c.p *= 1.0 - GAM * r + 0.5 * GAM * (GAM - 1.0) * r * r;
        let mut dq = 0.0;
        if c.burning && ph >= c.burn_start {
            let u = (ph - c.burn_start) / c.burn_dur;
            let x = if u >= 1.0 {
                1.0
            } else if clack > 0.0 {
                let p = (u / 0.085).min(1.0);
                clack * p * p * (3.0 - 2.0 * p) + (1.0 - clack) * (1.0 - (-4.6 * u).exp())
            } else {
                1.0 - (-6.0 * u * u * u).exp()
            };
            c.burning = u < 1.0;
            dq = c.heat * (x - c.burnt).max(0.0);
            c.burnt = c.burnt.max(x);
        }
        c.t = c.p * vn / (c.m * RGAS);
        dq -= 1500.0 * piston * (0.25 + c.p * 4e-7) * (0.4 + omega * 2.2e-3) * (c.t - 460.0) * dt * 2.2;
        c.p = (c.p + (GAM - 1.0) * dq / vn).max(3000.0);
        let turned = omega * dt;
        if turned > 1e-7 {
            *torque += (0.5 * (p0 + c.p) - PATM) * (vn - c.v) / turned;
        }
        *knock += c.p - p0;
        c.v = vn;

        c.header.arrive(gas_speed);
        c.u = 0.0;
        let open = self.a_ex * Self::lift(a, valves[0], valves[1]);
        if open > 1e-9 {
            let pp = PATM + 2.0 * c.header.out_b;
            let (md, u) = valve_flow(dt, c.p, c.t, c.v, pp, 850.0, c.header.z, open);
            c.gas(md * dt, 850.0, 0.0);
            c.u = u * (1.0 + 0.04 * self.spec.hiss * self.rng.bi());
            self.ex_flow += md.max(0.0) * dt * 6.0;
        }

        c.runner.arrive(1.0);
        let mut up = 0.0;
        let open = self.a_in * Self::lift(a, valves[2], valves[3]);
        if open > 1e-9 {
            let pp = PATM + 2.0 * c.runner.out_b;
            let (md, u) = valve_flow(dt, c.p, c.t, c.v, pp, 315.0, c.runner.z, open);
            up = u;
            let dm = md * dt;
            if dm >= 0.0 {
                c.back += dm * (1.0 - c.fresh / c.m);
                c.gas(dm, 315.0, 1.0);
            } else {
                // It breathes its own exhaust back in first.
                let burnt = c.back.min(-dm);
                c.back -= burnt;
                let share = burnt / (-dm).max(1e-12);
                c.gas(dm, 315.0 + 250.0 * share, 1.0 - share);
            }
        }
        let f = c.runner.out_b + c.runner.z * up;
        let b = plenum - c.runner.out_f;
        *runner_flow += (c.runner.out_f - b) * c.runner.y;
        c.runner.send(f, b);
    }

    // ── Pipes ──
    /// The manifold, the throttle and the open inlet, which is what is heard.
    fn intake(&mut self, runner_flow: f64) -> f64 {
        let dt = self.dt;
        self.duct.arrive(1.0);
        let open = if self.spec.diesel { 1.0 } else { (0.0004 + self.idle_air + self.thr.max(0.0).powf(1.7)).min(1.0) };
        let up = PATM + self.boost + 2.0 * self.duct.out_b;
        let (md, ud) = valve_flow(dt, self.p_plenum, 320.0, self.v_pl, up, 310.0, self.duct.z, self.a_thr * open);
        self.p_plenum += 1.4 * dt / self.v_pl * (runner_flow * self.p_plenum - md * RGAS * 312.0);
        self.p_plenum = self.p_plenum.clamp(0.12 * PATM, 6.0 * PATM);
        let hiss = self.in_noise.lp(self.rng.bi()) * ud.abs() * self.duct.z * 0.05 * self.spec.draw;
        let back = -self.duct_tip.lp(self.duct.out_f) * 0.96;
        let heard = self.duct.out_f + back + hiss;
        self.duct.send(self.duct.out_b + self.duct.z * ud, back);
        heard
    }

    /// Headers into collectors, collectors into silencers, and out of the tips.
    fn exhaust(&mut self) -> [f64; 2] {
        let mut heard = [0.0; 2];
        self.ex_flow -= self.ex_flow * self.dt * 6.0;
        let unit = self.vd * 1.2;
        for (k, b) in self.banks.iter_mut().enumerate() {
            let p = &b.pipes[0];
            let (mut num, mut den) = (p.y * p.out_b, p.y);
            for c in self.cyls.iter().filter(|c| c.bank == k) {
                num += c.header.y * c.header.out_f;
                den += c.header.y;
            }
            b.pj = (2.0 * num + b.afterfire(unit, self.heat, self.spec.crackle, self.dt, &mut self.rng)) / den;
            b.f_in = b.pj - b.pipes[0].out_b;
        }
        for c in &mut self.cyls {
            let (f, b) = (c.header.out_b + c.header.z * c.u, self.banks[c.bank].pj - c.header.out_f);
            c.header.send(f, b);
        }
        let np = self.spec.exhaust.len();
        for k in 0..np - 1 {
            let mut all = 0.0;
            for b in &mut self.banks {
                let (p, q) = (&b.pipes[k], &b.pipes[k + 1]);
                b.pj = 2.0 * (p.y * p.out_f + q.y * q.out_b) / (p.y + q.y);
                all += b.pj;
            }
            let avg = all / self.banks.len() as f64;
            let mix = self.spec.cross.map_or(0.0, |(at, mix)| if at == k { mix } else { 0.0 });
            for b in &mut self.banks {
                let pj = b.pj + mix * (avg - b.pj);
                let next = pj - b.pipes[k + 1].out_b;
                let f = b.f_in;
                let p = &mut b.pipes[k];
                p.send(f, pj - p.out_f);
                b.f_in = next;
            }
        }
        for b in &mut self.banks {
            let f = b.f_in;
            let p = &mut b.pipes[np - 1];
            let back = -b.tip.lp(p.out_f) * 0.88;
            let flow = (p.out_f - back).abs();
            let mut hiss = b.n1.lp(self.rng.bi());
            hiss -= b.n2.lp(hiss);
            let rad = b.air.lp(p.out_f + back + hiss * flow * 0.022 * self.spec.hiss);
            p.send(f, back);
            heard[0] += rad * b.pan[0];
            heard[1] += rad * b.pan[1];
        }
        heard
    }

    // ── The crank ──
    fn turn(&mut self, gas: f64) {
        if self.held {
            return;
        }
        let (s, dt) = (self.spec, self.dt);
        let n = self.rpm() / s.redline;
        let mut drag = (0.55 + 0.45 * n + 0.75 * n * n) * 1e5 * s.friction * s.litres * 1e-3 / (4.0 * PI);
        if s.blower {
            drag += 0.40 * self.boost * s.litres * 1e-3 / (4.0 * PI);
        }
        let t = gas - if self.omega > 0.5 { drag } else { drag * self.omega * 2.0 };
        // The driveline: a spring and damper to the speed the game asks for. At idle it is all but let go, and the
        // engine holds itself up. Against the limiter it gives, so the cut and the burns throw the revs about.
        let free = self.at_idle() && self.rpm() < s.idle * 1.25;
        let bouncing = self.pedal > 0.3 && self.target > s.redline * 2.0 * PI / 60.0 * 0.985 && self.omega > self.target * 0.95;
        let w = 2.0 * PI * if free { 0.15 } else if bouncing { 0.0 } else { 6.0 };
        let d = self.omega - self.target;
        self.twist = (self.twist + d * dt).clamp(-3.0, 3.0);
        if self.at_idle() || bouncing {
            self.twist -= self.twist * dt * 4.0;
        }
        if !bouncing || !self.limiting {
            self.steady_torque += (t - self.steady_torque) * dt * 6.0;
        }
        let carried = if free { 0.0 } else if bouncing { self.steady_torque * 0.6 } else { self.steady_torque };
        let load = s.inertia * (w * w * self.twist + 1.1 * w * d) + carried;
        self.omega = (self.omega + (t - load) / s.inertia * dt).max(5.0);
    }

    // ── What is not gas ──
    fn valve_gear(&mut self, knock: f64) -> f64 {
        let dt = self.dt;
        let k = self.knock_hp.hp(knock) * 2.2e-4;
        self.clunk = if self.clunk < TINY { 0.0 } else { self.clunk * (1.0 - dt * 420.0) };
        let x = k + self.tick_lp.lp(self.tick * (0.6 + self.rng.bi())) * 2.0 + self.clunk * (0.7 + 0.6 * self.rng.bi());
        self.tick -= self.tick * dt * 2600.0;
        let y = self.res[0].run(x) * 1.2 + self.res[1].run(x) + self.res[2].run(x) * 0.8;
        let heard = self.mech_lp.lp(y) * self.gains[2] * self.spec.levels[2];
        if self.held {
            return heard;
        }
        // Belts, chain, pumps and moving air: a steady body under the burns, lost under a full throttle.
        let w = self.bay_lp.lp(self.rng.bi());
        let hum = self.bay[0].run(w) + self.bay[1].run(w);
        heard + hum * self.spec.bay * BAY * (0.5 + 3.0 * self.rpm() / self.spec.redline) * (1.0 - 0.5 * self.gas)
    }

    fn turbo_sound(&mut self) -> f64 {
        if self.held || self.spec.boost <= 0.0 {
            return 0.0;
        }
        let (dt, wh) = (self.dt, self.spec.whistle);
        self.wob += 0.0006 * (self.rng.bi() - self.wob);
        if self.spec.blower {
            // Meshing rotors: the pitch is the crank's, the loudness the boost's.
            self.ph_turbo += self.omega / (2.0 * PI) * 2.15 * 6.0 * (1.0 + 0.004 * self.wob) * dt;
            self.ph_turbo -= self.ph_turbo.floor();
            let p = 2.0 * PI * self.ph_turbo;
            let level = (0.10 + 0.9 * self.boost / (self.spec.boost * 1e5)) * (self.rpm() / self.spec.redline * 1.5).clamp(0.0, 1.0);
            return (p.sin() + 0.55 * (2.0 * p + 0.7).sin() + 0.32 * (3.0 * p + 1.9).sin() + 0.15 * (4.0 * p).sin()) * level * 0.13 * wh;
        }
        self.ph_turbo += (250.0 + 2150.0 * self.turbo) / self.spec.spool.sqrt() * (1.0 + 0.05 * self.wob) * dt;
        self.ph_turbo -= self.ph_turbo.floor();
        let (sin, cos) = (2.0 * PI * self.ph_turbo).sin_cos();
        let level = self.turbo.max(0.0).powf(1.6) * (0.35 + 0.65 * self.gas);
        let mut y = (sin * 0.55 + 0.60 * sin * cos) * level * 0.075 * wh;
        y += self.rush.lp(self.rng.bi()) * level * self.turbo * 0.045 * wh;
        if self.bov_t > 0.0 {
            self.bov_t -= dt;
            let t = 0.55 - self.bov_t;
            let x = self.bov_lp.lp(self.rng.bi());
            y += self.bov_hp.hp(x) * self.bov_amp * (-t * 8.5).exp() * (1.0 - (-t * 220.0).exp()) * 0.95;
        }
        y
    }

    /// Runs on a dyno at 70% of redline, full throttle, and says the gains that bring exhaust, intake and valve gear
    /// to the same level, so an engine's `levels` mean the same for every engine.
    #[cfg(test)]
    pub fn measure_gains(spec: &'static Spec, sr: f64) -> [f64; 3] {
        let mut e = Engine::new(spec, sr, 0);
        e.held = true;
        e.gains = [1.0; 3];
        e.pedal = 1.0;
        e.heat = 1.0;
        e.turbo = 1.0;
        e.omega = spec.redline * 0.7 * 2.0 * PI / 60.0;
        let mut hp = [OnePole::new(35.0, sr); 3];
        let (warm, total) = ((sr * 0.45) as usize, (sr * 0.85) as usize);
        let mut sum = [0.0; 3];
        for i in 0..total {
            let h = e.step();
            let (l, r, n) = (hp[0].hp(h.ex[0]), hp[1].hp(h.ex[1]), hp[2].hp(h.intake));
            if i > warm {
                sum[0] += l * l + r * r;
                sum[1] += n * n;
                sum[2] += h.mech * h.mech;
            }
        }
        let k = (total - warm - 1) as f64;
        std::array::from_fn(|i| spec.levels[i] / (sum[i] / k + 1e-12).sqrt())
    }
}

/// The engine bay's noise against the rest, set beside recordings of real idles (#2503).
const BAY: f64 = 0.15;

impl Cylinder {
    /// `dm` kg leaves (or, below 0, comes in at `tin` with a share `fresh` that can burn).
    fn gas(&mut self, dm: f64, tin: f64, fresh: f64) {
        if dm >= 0.0 {
            let f = (dm / self.m).min(0.5);
            self.p -= GAM * RGAS * self.t * dm / self.v;
            self.m *= 1.0 - f;
            self.fresh = (self.fresh * (1.0 - f)).min(self.m * 0.97);
        } else {
            self.p -= GAM * RGAS * tin * dm / self.v;
            self.m -= dm;
            self.fresh -= dm * fresh;
        }
        self.p = self.p.max(3000.0);
        self.t = self.p * self.v / (self.m * RGAS);
    }
}

impl Bank {
    fn start_pop(&mut self, unit: f64, rng: &mut Rng) {
        self.pop_amp = (self.fuel / unit).min(4.0) * (0.25 + rng.uni()) * unit * 55_000.0;
        self.pop_env = 1.0;
        self.pop_tail = 1.0;
        self.pop_rise = 0.0;
        self.pop_tau = 0.0010 + 0.0022 * rng.uni();
        self.fuel *= 0.35;
    }
    /// Unburnt mixture lighting in the hot exhaust: a pocket that swells, then shrinks as it cools. A crack, not a thud.
    fn afterfire(&mut self, unit: f64, heat: f64, crackle: f64, dt: f64, rng: &mut Rng) -> f64 {
        self.fuel -= self.fuel * dt * 1.6;
        if self.pop_env < 0.02 {
            let f = self.fuel / unit;
            if f > 0.15 && heat > 0.12 && rng.uni() < dt * f.min(6.0) * 7.0 * (0.15 + crackle) {
                self.start_pop(unit, rng);
            }
        }
        if self.pop_tail <= 1e-4 {
            self.pop_env = 0.0;
            return 0.0;
        }
        self.pop_env -= self.pop_env * dt / self.pop_tau;
        self.pop_tail -= self.pop_tail * dt / (self.pop_tau * 4.0);
        self.pop_rise += (1.0 - self.pop_rise) * dt / 0.00012;
        let swell = (self.pop_env - 0.25 * self.pop_tail) * self.pop_rise;
        (self.pop_amp * 1.25 * swell).clamp(-0.25, 0.60) * (1.0 + 0.5 * rng.bi())
    }
}
