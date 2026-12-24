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
];
