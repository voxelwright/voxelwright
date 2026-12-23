//! The engines, as numbers: what each is made of. Add a car's engine here, then set its `gains` from what
//! `cargo test gains -- --nocapture` prints.

/// One cylinder: when it fires (crank degrees), which exhaust bank it blows into, its header's length (m).
pub struct Cyl {
    pub fire: f64,
    pub bank: usize,
    pub header: f64,
}

/// One length of exhaust (m), its bore (m), how high it carries (Hz) and how much of the wave it keeps.
pub struct Tube {
    pub len: f64,
    pub dia: f64,
    pub loss_hz: f64,
    pub gain: f64,
}

pub struct Spec {
    /// The name the page asks for it by (`ENGINE_KINDS` in page/sound/live-engine.ts, in the same order).
    #[cfg_attr(not(test), allow(dead_code))]
    pub id: &'static str,
    pub cyl: &'static [Cyl],
    /// From the collector to the tip, the same for each bank.
    pub exhaust: &'static [Tube],
    /// The banks mix this much after this length of exhaust.
    pub cross: Option<(usize, f64)>,
    pub litres: f64,
    pub bore_stroke: f64,
    pub compression: f64,
    pub rod_ratio: f64,
    pub idle: f64,
    pub redline: f64,
    pub inertia: f64,
    /// Valve area against a common engine's.
    pub breath: f64,
    /// Exhaust opens and closes, intake opens and closes: degrees after the firing top.
    pub valves: [f64; 4],
    pub burn_var: f64,
    pub burn_dur: f64,
    pub friction: f64,
    pub header_dia: f64,
    /// How fast loud waves steepen into a rasp.
    pub steep: f64,
    pub hiss: f64,
    pub runner_len: f64,
    pub plenum: f64,
    pub duct_len: f64,
    /// Bar of boost; 0 has no turbo.
    pub boost: f64,
    pub spool: f64,
    pub whistle: f64,
    pub blow_off: bool,
    /// Pops when the pedal is let go, 0 to 1.
    pub crackle: f64,
    /// Exhaust, intake and valve gear in the mix.
    pub levels: [f64; 3],
    /// The engine bay's steady noise: belts, chain, pumps and air, heard at idle and lost under load.
    pub bay: f64,
    pub block: [f64; 3],
    /// Bring exhaust, intake and valve gear to the same level at 70% of redline on full throttle.
    pub gains: [f64; 3],
}

const fn cyl(fire: f64, bank: usize, header: f64) -> Cyl {
    Cyl { fire, bank, header }
}
const fn tube(len: f64, dia: f64, loss_hz: f64, gain: f64) -> Tube {
    Tube { len, dia, loss_hz, gain }
}

/// A common four-stroke: what an engine below leaves unsaid.
const COMMON: Spec = Spec {
    id: "",
    cyl: &[],
    exhaust: &[],
    cross: None,
    litres: 2.0,
    bore_stroke: 1.0,
    compression: 10.5,
    rod_ratio: 1.7,
    idle: 850.0,
    redline: 6500.0,
    inertia: 0.12,
    breath: 1.0,
    valves: [128.0, 374.0, 346.0, 588.0],
    burn_var: 0.03,
    burn_dur: 52.0,
    friction: 1.0,
    header_dia: 0.042,
    steep: 1.0,
    hiss: 1.0,
    runner_len: 0.32,
    plenum: 3.0,
    duct_len: 0.45,
    boost: 0.0,
    spool: 1.0,
    whistle: 1.0,
    blow_off: false,
    crackle: 0.0,
    levels: [1.0, 0.35, 0.18],
    bay: 1.0,
    block: [850.0, 1900.0, 3600.0],
    gains: [1.0; 3],
};

pub const ENGINES: &[Spec] = &[
    // The Richter K3: a 3.0 L turbo straight six. One big turbo, a blow-off valve and pops on the overrun.
    Spec {
        id: "turbo_six",
        cyl: &[
            cyl(0.0, 0, 0.45),
            cyl(120.0, 0, 0.42),
            cyl(240.0, 0, 0.50),
            cyl(360.0, 0, 0.44),
            cyl(480.0, 0, 0.52),
            cyl(600.0, 0, 0.47),
        ],
        exhaust: &[tube(0.18, 0.055, 3500.0, 0.82), tube(1.8, 0.089, 7000.0, 0.97), tube(0.45, 0.170, 3000.0, 0.94), tube(0.55, 0.089, 8000.0, 0.97)],
        litres: 3.0,
        compression: 8.8,
        idle: 820.0,
        redline: 7800.0,
        inertia: 0.2,
        header_dia: 0.044,
        hiss: 1.2,
        boost: 1.4,
        spool: 1.35,
        whistle: 1.2,
        blow_off: true,
        crackle: 0.7,
        levels: [1.0, 0.40, 0.18],
        gains: [2.1858e-3, 7.7658e-3, 1.5162e-1],
        ..COMMON
    },
    // The sports coupe: a 4.5 L flat-plane V8. Even pulses in each bank and nearly equal headers: a hard, clean scream.
    Spec {
        id: "flat_v8",
        cyl: &[
            cyl(0.0, 0, 0.620),
            cyl(90.0, 1, 0.624),
            cyl(180.0, 0, 0.628),
            cyl(270.0, 1, 0.618),
            cyl(360.0, 0, 0.622),
            cyl(450.0, 1, 0.630),
            cyl(540.0, 0, 0.625),
            cyl(630.0, 1, 0.619),
        ],
        exhaust: &[tube(0.85, 0.064, 11000.0, 0.98), tube(0.30, 0.115, 5500.0, 0.95), tube(0.45, 0.058, 11000.0, 0.98)],
        cross: Some((0, 0.25)),
        litres: 4.5,
        bore_stroke: 1.16,
        compression: 12.5,
        idle: 950.0,
        redline: 9000.0,
        inertia: 0.17,
        breath: 1.2,
        valves: [122.0, 380.0, 340.0, 600.0],
        header_dia: 0.044,
        steep: 1.15,
        runner_len: 0.24,
        crackle: 0.45,
        levels: [1.0, 0.42, 0.18],
        bay: 1.4,
        gains: [9.9943e-4, 5.0126e-3, 1.2278e-1],
        ..COMMON
    },
    // The Apex Courier RS: a 2.5 L turbo flat four. One side's headers are nearly a metre longer: the off-beat rumble.
    Spec {
        id: "turbo_boxer",
        cyl: &[cyl(0.0, 0, 0.50), cyl(180.0, 0, 0.58), cyl(360.0, 0, 1.35), cyl(540.0, 0, 1.48)],
        exhaust: &[tube(0.22, 0.055, 3500.0, 0.88), tube(1.9, 0.076, 6500.0, 0.97), tube(0.45, 0.165, 2600.0, 0.94), tube(0.45, 0.076, 7000.0, 0.97)],
        litres: 2.5,
        bore_stroke: 1.26,
        compression: 8.2,
        idle: 800.0,
        redline: 7200.0,
        inertia: 0.165,
        burn_var: 0.06,
        header_dia: 0.044,
        steep: 0.9,
        boost: 1.0,
        spool: 0.9,
        blow_off: true,
        crackle: 0.6,
        levels: [1.0, 0.32, 0.18],
        gains: [4.0656e-4, 3.8039e-3, 2.8558e-1],
        ..COMMON
    },
    // The blue saloon, and any car with no engine of its own: an everyday 2.0 L four behind a proper silencer.
    Spec {
        id: "inline_four",
        cyl: &[cyl(0.0, 0, 0.60), cyl(180.0, 0, 0.64), cyl(360.0, 0, 0.62), cyl(540.0, 0, 0.66)],
        exhaust: &[tube(1.9, 0.054, 6500.0, 0.97), tube(0.45, 0.150, 2600.0, 0.93), tube(0.45, 0.050, 7000.0, 0.97)],
        litres: 2.0,
        bore_stroke: 1.05,
        compression: 10.0,
        idle: 780.0,
        redline: 6800.0,
        inertia: 0.13,
        header_dia: 0.040,
        steep: 0.9,
        crackle: 0.05,
        levels: [1.0, 0.50, 0.18],
        bay: 1.8,
        gains: [9.8566e-4, 4.9790e-3, 4.6079e-1],
        ..COMMON
    },
    // The delivery van: a 3.5 L V6, both banks into one quiet pipe. The far bank's way to it is a little longer.
    Spec {
        id: "van_v6",
        cyl: &[
            cyl(0.0, 0, 0.42),
            cyl(120.0, 0, 0.60),
            cyl(240.0, 0, 0.46),
            cyl(360.0, 0, 0.64),
            cyl(480.0, 0, 0.44),
            cyl(600.0, 0, 0.62),
        ],
        exhaust: &[tube(0.5, 0.060, 5500.0, 0.95), tube(1.8, 0.064, 5500.0, 0.97), tube(0.60, 0.180, 2200.0, 0.93), tube(0.60, 0.060, 6000.0, 0.97)],
        litres: 3.5,
        bore_stroke: 1.17,
        compression: 10.3,
        idle: 680.0,
        redline: 6200.0,
        inertia: 0.26,
        steep: 0.8,
        crackle: 0.05,
        levels: [1.0, 0.38, 0.20],
        bay: 1.5,
        gains: [1.6335e-3, 1.0388e-2, 4.2216e-1],
        ..COMMON
    },
    // The box truck: a 7.4 L cross-plane V8, 1-8-4-3-6-5-7-2. Each bank fires unevenly into its own long pipe: a burble.
    Spec {
        id: "truck_v8",
        cyl: &[
            cyl(0.0, 0, 0.42),
            cyl(90.0, 1, 0.58),
            cyl(180.0, 1, 0.36),
            cyl(270.0, 0, 0.64),
            cyl(360.0, 1, 0.50),
            cyl(450.0, 0, 0.40),
            cyl(540.0, 0, 0.68),
            cyl(630.0, 1, 0.46),
        ],
        exhaust: &[tube(1.8, 0.064, 6000.0, 0.97), tube(0.9, 0.064, 6000.0, 0.97), tube(0.60, 0.180, 2300.0, 0.93), tube(1.2, 0.064, 6000.0, 0.97)],
        litres: 7.4,
        bore_stroke: 1.06,
        compression: 9.0,
        idle: 620.0,
        redline: 4800.0,
        inertia: 0.6,
        valves: [120.0, 382.0, 340.0, 592.0],
        burn_var: 0.06,
        header_dia: 0.046,
        steep: 0.8,
        crackle: 0.15,
        block: [620.0, 1400.0, 2700.0],
        levels: [1.0, 0.28, 0.20],
        bay: 0.7,
        hiss: 0.5,
        gains: [5.6312e-4, 1.0569e-2, 6.3096e-1],
        ..COMMON
    },
    // The kart: a 206 cc air-cooled single with a short pipe into a small can, and an open carburettor.
    Spec {
        id: "kart_single",
        cyl: &[cyl(0.0, 0, 0.22)],
        exhaust: &[tube(0.12, 0.030, 10000.0, 0.98), tube(0.16, 0.070, 5000.0, 0.94), tube(0.05, 0.028, 10000.0, 0.98)],
        litres: 0.206,
        bore_stroke: 1.22,
        compression: 8.5,
        idle: 1650.0,
        redline: 6100.0,
        inertia: 0.018,
        burn_var: 0.07,
        friction: 1.3,
        header_dia: 0.028,
        steep: 1.2,
        runner_len: 0.10,
        plenum: 0.5,
        duct_len: 0.15,
        crackle: 0.25,
        levels: [1.0, 0.45, 0.28],
        block: [1200.0, 2600.0, 4800.0],
        gains: [4.3485e-4, 6.4011e-3, 2.1635e0],
        ..COMMON
    },
    // The FogRunner 150 moped: a 150 cc air-cooled single, a thin downpipe and a small can. A nasal drone.
    Spec {
        id: "moped_single",
        cyl: &[cyl(0.0, 0, 0.30)],
        exhaust: &[tube(0.35, 0.026, 8000.0, 0.97), tube(0.26, 0.080, 3500.0, 0.93), tube(0.10, 0.020, 8000.0, 0.97)],
        litres: 0.15,
        compression: 9.2,
        idle: 1700.0,
        redline: 8500.0,
        inertia: 0.011,
        burn_var: 0.06,
        friction: 1.3,
        header_dia: 0.025,
        runner_len: 0.13,
        plenum: 0.8,
        duct_len: 0.20,
        crackle: 0.05,
        levels: [1.0, 0.40, 0.26],
        block: [1300.0, 2800.0, 5000.0],
        gains: [2.8394e-4, 4.4899e-3, 8.9462e-1],
        ..COMMON
    },
];
