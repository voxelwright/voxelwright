#include "../include/combustion_chamber.h"

#include "../include/constants.h"
#include "../include/units.h"
#include "../include/piston.h"
#include "../include/connecting_rod.h"
#include "../include/utilities.h"
#include "../include/exhaust_system.h"
#include "../include/cylinder_bank.h"
#include "../include/engine.h"

#include <cmath>

CombustionChamber::CombustionChamber() {
    m_crankcasePressure = 0.0;
    m_piston = nullptr;
    m_head = nullptr;
    m_engine = nullptr;
    m_pistonSpeed = nullptr;
    m_pressure = nullptr;
    m_lit = false;
    m_litLastFrame = false;
    m_peakTemperature = 0;

    m_meanPistonSpeedToTurbulence = nullptr;
    m_nBurntFuel = 0;

    m_manifoldToRunnerFlowRate = 0;
    m_primaryToCollectorFlowRate = 0;
    m_cylinderWidthApproximation = 0;
    m_cylinderCrossSectionSurfaceArea = 0;

    m_lastTimestepTotalExhaustFlow = 0;
    m_lastTimestepTotalIntakeFlow = 0;
    m_exhaustFlow = 0;
    m_exhaustFlowRate = 0;
    m_intakeFlowRate = 0;

    m_fuel = nullptr;

    m_cycleWork = 0;
    m_cyclePeakPressure = 0;
    m_lastVolume = 0;
    m_valveNoiseEnergy = 0;
}

CombustionChamber::~CombustionChamber() {
    assert(m_pistonSpeed == nullptr);
    assert(m_pressure == nullptr);
}

void CombustionChamber::initialize(const Parameters &params) {
    m_piston = params.Piston;
    m_head = params.Head;
    m_fuel = params.Fuel;
    m_crankcasePressure = params.CrankcasePressure;
    m_meanPistonSpeedToTurbulence = params.MeanPistonSpeedToTurbulence;

    m_pistonSpeed = new double[StateSamples];
    m_pressure = new double[StateSamples];
    for (int i = 0; i < StateSamples; ++i) {
        m_pistonSpeed[i] = 0;
        m_pressure[i] = 0;
    }

    Intake *intake = m_head->getIntake(m_piston->getCylinderIndex());
    ExhaustSystem *exhaust = m_head->getExhaustSystem(m_piston->getCylinderIndex());

    m_manifoldToRunnerFlowRate = intake->getRunnerFlowRate();
    m_primaryToCollectorFlowRate = exhaust->getPrimaryFlowRate();

    const double bore_r = m_head->getCylinderBank()->getBore() / 2.0;
    m_cylinderCrossSectionSurfaceArea = constants::pi * bore_r * bore_r;
    m_cylinderWidthApproximation = std::sqrt(m_cylinderCrossSectionSurfaceArea);

    const double height = getVolume() / m_cylinderCrossSectionSurfaceArea;
    m_system.setGeometry(
        m_cylinderWidthApproximation,
        height,
        1.0,
        0.0);

    const double intakeRunnerCrossSection = m_head->getIntakeRunnerCrossSectionArea();
    const double intakeRunnerWidth = std::sqrt(intakeRunnerCrossSection);
    const double manifoldRunnerLength = intake->getRunnerLength();
    const double manifoldRunnerVolume = intakeRunnerCrossSection * manifoldRunnerLength;
    const double totalIntakeRunnerVolume = m_head->getIntakeRunnerVolume() + manifoldRunnerVolume;
    const double overallIntakeRunnerLength = totalIntakeRunnerVolume / intakeRunnerCrossSection;
    m_intakeRunnerAndManifold.initialize(
        units::pressure(1.0, units::atm),
        totalIntakeRunnerVolume,
        units::celcius(25.0));
    m_intakeRunnerAndManifold.setGeometry(
        overallIntakeRunnerLength,
        intakeRunnerWidth,
        1.0,
        0.0);

    const double exhaustRunnerCrossSection = m_head->getExhaustRunnerCrossSectionArea();
    const double exhaustRunnerWidth = std::sqrt(exhaustRunnerCrossSection);
    const double exhaustTubeLength =
        exhaust->getPrimaryTubeLength() + m_head->getHeaderPrimaryLength(m_piston->getCylinderIndex());
    const double exhaustTubeVolume = exhaustRunnerCrossSection * exhaustTubeLength;
    const double totalExhaustRunnerVolume = m_head->getExhaustRunnerVolume() + exhaustTubeVolume;
    const double overallExhaustRunnerLength = totalExhaustRunnerVolume / exhaustRunnerCrossSection;
    m_exhaustRunnerAndPrimary.initialize(
        units::pressure(1.0, units::atm),
        totalExhaustRunnerVolume,
        units::celcius(25.0));
    m_exhaustRunnerAndPrimary.setGeometry(
        overallExhaustRunnerLength,
        exhaustRunnerWidth,
        1.0,
        0.0);
}

void CombustionChamber::destroy() {
    if (m_pistonSpeed != nullptr) delete[] m_pistonSpeed;
    if (m_pressure != nullptr) delete[] m_pressure;

    m_pistonSpeed = nullptr;
    m_pressure = nullptr;
}

double CombustionChamber::getVolume() const {
    const double combustionPortVolume = m_head->getCombustionChamberVolume();
    const CylinderBank *bank = m_head->getCylinderBank();

    const double area = bank->boreSurfaceArea();
    const double s =
        m_piston->relativeX() * bank->getDx()
        + m_piston->relativeY() * bank->getDy();
    const double sweep =
        area * (bank->getDeckHeight() - s - m_piston->getCompressionHeight());

    return sweep + combustionPortVolume - m_piston->getDisplacement();
}

double CombustionChamber::pistonSpeed() const {
    const CylinderBank *bank = m_head->getCylinderBank();
    return
        m_piston->m_body.v_x * bank->getDx()
        + m_piston->m_body.v_y * bank->getDy();
}

double CombustionChamber::calculateMeanPistonSpeed() const {
    double avg = 0;
    for (int i = 0; i < StateSamples; ++i) {
        avg += m_pistonSpeed[i];
    }

    avg /= StateSamples;
    return avg;
}

double CombustionChamber::calculateFiringPressure() const {
    double firingPressure = 0;
    for (int i = 0; i < StateSamples; ++i) {
        if (m_pressure[i] > firingPressure) {
            firingPressure = m_pressure[i];
        }
    }

    return firingPressure;
}

bool CombustionChamber::popLitLastFrame() {
    const bool lit = m_litLastFrame;
    m_litLastFrame = false;

    return lit;
}

void CombustionChamber::ignite() {
    if (!m_lit) {
        if (m_system.mix().p_fuel == 0) return;

        const double afr = m_system.mix().p_o2 / m_system.mix().p_fuel;
        const double equivalenceRatio = afr / m_fuel->getMolecularAfr();
        if (equivalenceRatio < 0.5) return;
        else if (equivalenceRatio > 1.9) return;

        const double idealInert = m_system.mix().p_o2 / 0.7;
        const double dilution = (m_system.mix().p_inert / idealInert) - 1;

        // Voxelwright: no two burns are alike (#715). Upstream drew only the burn's efficiency, and
        // let turbulence cancel the draw above about 1,400 rpm, so every cycle of a held engine was
        // the same cycle and the sound a perfectly periodic wave. What varies in a real spark-ignition
        // engine (Heywood, Internal Combustion Engine Fundamentals, 9.4) is mostly how fast the flame
        // gets going: the kernel at the plug meets different gas motion and mixture every cycle, and
        // the more burned gas is left in the charge (idle, a closed throttle, overlap) the slower the
        // laminar flame and the wider the scatter; at the far end the flame goes out before the
        // charge is burned (a partial burn) or never starts (a misfire). Measured coefficients of
        // variation of indicated mean effective pressure run about 1 to 3% under load and 5 to 15%
        // or more at idle, and peak pressure varies several times more than that.
        //
        // residual: the share of the charge that is burned gas. A fresh charge is one part oxygen to
        // three inert (intake.cpp); anything inert beyond that came from the last burn.
        // instability: 0 for a clean charge, 1 at RESIDUAL_HIGH, the edge of the misfire range.
        const GasSystem::Mix &mix = m_system.mix();
        constexpr double RESIDUAL_LOW = 0.10, RESIDUAL_HIGH = 0.80;
        const double residual = clamp(mix.p_inert - 3.0 * mix.p_o2);
        const double instability = clamp((residual - RESIDUAL_LOW) / (RESIDUAL_HIGH - RESIDUAL_LOW));
        const double variation = m_fuel->getCyclicVariation();

        m_cycle.count += 1;
        m_cycle.residual = residual;
        m_cycle.instability = instability;
        m_cycle.lastWork = m_cycleWork;
        m_cycle.lastPeakPressure = m_cyclePeakPressure;
        m_cycle.speedFactor = 1.0;
        m_cycle.kernelDelay = 0.0;
        m_cycle.efficiency = 0.0;
        m_cycle.partial = false;
        m_cycle.misfire = false;
        m_cycleWork = 0;
        m_cyclePeakPressure = 0;

        // Always the same number of draws a spark, so one burn's outcome never shifts the next one's.
        const double z_speed = m_random.normal();
        const double z_kernel = m_random.normal();
        const double u_efficiency = m_random.uniform();
        const double u_misfire = m_random.uniform();
        const double u_partial = m_random.uniform();
        const double u_quench = m_random.uniform();

        // No kernel: the mixture goes out of the exhaust valve unburned and the next charge is richer in
        // fresh gas, so the cycle after a misfire burns hard, as in an engine.
        const double p_misfire = m_fuel->getMisfire() * variation
            * MISFIRE_AT_LIMIT * instability * instability * instability;
        if (u_misfire < p_misfire) {
            m_cycle.misfire = true;
            return;
        }

        m_flameEvent.lastVolume = getVolume();
        m_flameEvent.travel_x = 0;
        m_flameEvent.travel_y = 0;
        m_flameEvent.lit_n = 0;
        m_flameEvent.total_n = m_system.n();
        m_flameEvent.percentageLit = 0;
        m_flameEvent.globalMix = m_system.mix();
        m_lit = true;
        m_litLastFrame = true;

        const double randomness =
            m_fuel->getBurningEfficiencyRandomness();
        const double lowEfficiencyAttenuation =
            m_fuel->getLowEfficiencyAttenuation();
        const double maxBurningEfficiency =
            m_fuel->getMaxBurningEfficiency();
        const double maxTurbulenceEffect =
            m_fuel->getMaxTurbulenceEffect();
        const double maxDilutionEffect =
            m_fuel->getMaxDilutionEffect();

        const double turbulence =
            m_meanPistonSpeedToTurbulence->sampleTriangle(
                calculateMeanPistonSpeed());
        const double mixingFactor =
            1.0 - (
                clamp(turbulence / maxTurbulenceEffect)
                * clamp(1 - dilution / maxDilutionEffect));
        const double rand_s =
            lowEfficiencyAttenuation
            * ((1 - randomness) + randomness * (0.5 + (u_efficiency - 0.5) * EFFICIENCY_SHARE));
        const double efficiencyAttenuation =
            (mixingFactor * rand_s + (1 - mixingFactor));
        m_flameEvent.efficiency =
            efficiencyAttenuation * maxBurningEfficiency;
        m_flameEvent.flameSpeed = m_fuel->flameSpeed(
            turbulence,
            afr,
            m_system.temperature(),
            m_system.pressure(),
            calculateFiringPressure(),
            units::pressure(160, units::psi));

        // The burn rate: log-normal about the mean, a few percent wide on a clean charge and several
        // times that when it is mostly residual.
        const double sigma = variation * (SPEED_SIGMA_CLEAN + (SPEED_SIGMA_DILUTE - SPEED_SIGMA_CLEAN) * instability);
        // exp() without libm so the draw is the same on every machine: (1 + x/8)^8, within 0.5% for |x| < 0.8.
        double e = 1.0 + clamp(sigma * z_speed, -1.5, 1.5) / 8.0;
        e *= e; e *= e; e *= e;
        m_flameEvent.flameSpeed *= e;
        // The kernel: a wait at the plug before the flame travels, a half-normal draw.
        m_flameEvent.kernelDelay = variation
            * (KERNEL_DELAY_CLEAN + (KERNEL_DELAY_DILUTE - KERNEL_DELAY_CLEAN) * instability) * std::abs(z_kernel);
        // A partial burn: the flame goes out with some of the charge still unburned.
        m_flameEvent.quenchAt = 2.0;
        const double p_partial = variation * (PARTIAL_CLEAN + (PARTIAL_AT_LIMIT - PARTIAL_CLEAN) * instability * instability);
        if (u_partial < p_partial) {
            m_flameEvent.quenchAt = 0.25 + 0.6 * u_quench;
            m_cycle.partial = true;
        }

        m_cycle.speedFactor = e;
        m_cycle.kernelDelay = m_flameEvent.kernelDelay;
        m_cycle.efficiency = m_flameEvent.efficiency;
    }
}

void CombustionChamber::update(double dt) {
    // Voxelwright: the gas's work on the piston over the cycle (sum of p dV), for the trace.
    const double volume = getVolume();
    const double pressure = m_system.pressure();
    if (m_lastVolume > 0) m_cycleWork += pressure * (volume - m_lastVolume);
    m_lastVolume = volume;
    if (pressure > m_cyclePeakPressure) m_cyclePeakPressure = pressure;

    m_system.setVolume(volume);

    updateCycleStates();

    m_intakeFlowRate = m_intakeTrim * m_head->intakeFlowRate(m_piston->getCylinderIndex());
    m_exhaustFlowRate = m_exhaustTrim * m_head->exhaustFlowRate(m_piston->getCylinderIndex());
}

void CombustionChamber::setTolerance(double spread, int cylinder) {
    SeededRandom random;
    random.seed(0xB02E, (uint64_t)cylinder + 1);
    const double z_intake = random.normal(), z_exhaust = random.normal();
    m_intakeTrim = 1.0 + spread * clamp(z_intake, -2.5, 2.5);
    m_exhaustTrim = 1.0 + spread * clamp(z_exhaust, -2.5, 2.5);
}

void CombustionChamber::mechanics(double dt) {
    // Voxelwright (#715): the engine's own noise starts here. An engine heard from outside is not only
    // its tailpipe: its block, sump and covers ring from being struck and rubbed, and at idle that is
    // most of what is heard above a few hundred hertz. Three things the simulator already knows:
    //
    // 1. Piston slap. The piston sits in its bore with a little clearance, pressed against one wall by
    //    the side force of the angled rod. When that force changes sign the piston crosses the gap and
    //    strikes the other wall. With the force growing at F' newtons a second it arrives with the
    //    momentum J = 1.65 (F' m^2 c^2)^(1/3) (Ungar and Ross, 1965: a mass m driven across a gap c by a
    //    force that grows linearly) and the energy J^2 / 2m. The side force is the cylinder wall
    //    constraint's own, so slap follows load and speed as the engine's forces do.
    // 2. Valves seating. A cam's closing ramp sets each valve down at a speed that grows with the
    //    engine's: VALVE_RAMP x the camshaft's speed. Its energy is m v^2 / 2 for each valve.
    // 3. Rubbing. Rings on the bore: the friction force the simulator applies to the piston times its
    //    speed, as power.
    //
    // Each impact's energy is scattered (IMPACT_SCATTER): the oil film a piston lands on and the lash
    // a valve closes through are never the same twice. PistonEngineSimulator::writeBodyToSynthesizer
    // turns the energy into sound.
    m_impactEnergy = 0;
    m_mechanicsTime += dt;

    const double side = m_piston->calculateCylinderWallSideForce();
    const int now = side > SLAP_FORCE ? 1 : side < -SLAP_FORCE ? -1 : 0;
    if (now == 0) {
        if (m_wallSide != 0 && m_wallLeft < 0) m_wallLeft = m_mechanicsTime;
    }
    else if (m_wallSide == 0) m_wallSide = now, m_wallLeft = -1;
    else if (now == m_wallSide) m_wallLeft = -1;
    else {
        // Crossed: the force went from -SLAP_FORCE to +SLAP_FORCE (or back) since it left the old wall.
        const double took = std::fmax(dt, m_wallLeft < 0 ? dt : m_mechanicsTime - m_wallLeft);
        const double rate = 2 * SLAP_FORCE / took;
        const double mass = m_piston->getMass() + m_piston->getRod()->getMass() / 3;
        const double gap = SLAP_CLEARANCE * m_head->getCylinderBank()->getBore();
        const double momentum = 1.65 * std::cbrt(rate * mass * mass * gap * gap);
        m_impactEnergy += scatter() * momentum * momentum / (2 * mass);
        m_wallSide = now;
        m_wallLeft = -1;
    }

    const double camSpeed = std::abs(m_engine->getOutputCrankshaft()->m_body.v_theta) / 2;
    const double seat = VALVE_RAMP * camSpeed;
    const double intakeLift = m_head->intakeValveLift(m_piston->getCylinderIndex());
    const double exhaustLift = m_head->exhaustValveLift(m_piston->getCylinderIndex());
    // Two valves land together: 2 x m v^2 / 2.
    constexpr double SHUT = 1e-5;
    if (m_lastIntakeLift > SHUT && intakeLift <= SHUT) m_impactEnergy += scatter() * VALVE_MASS * seat * seat;
    if (m_lastExhaustLift > SHUT && exhaustLift <= SHUT) m_impactEnergy += scatter() * VALVE_MASS * seat * seat;
    m_lastIntakeLift = intakeLift;
    m_lastExhaustLift = exhaustLift;

    m_frictionPower = std::abs(getFrictionForce() * pistonSpeed());
}

double CombustionChamber::scatter() {
    // exp(IMPACT_SCATTER z - IMPACT_SCATTER^2 / 2), mean 1, without libm: (1 + x/16)^16.
    const double x = IMPACT_SCATTER * clamp(m_impactRandom.normal(), -3.0, 3.0) - 0.5 * IMPACT_SCATTER * IMPACT_SCATTER;
    double e = 1.0 + x / 16.0;
    e *= e; e *= e; e *= e; e *= e;
    return e;
}

void CombustionChamber::flow(double dt) {
    if (m_system.temperature() > m_peakTemperature) {
        m_peakTemperature = m_system.temperature();
    }

    const double volume = getVolume();
    const double cylinderHeight = volume / m_cylinderCrossSectionSurfaceArea;
    const double cylinderSurfaceArea =
        cylinderHeight * constants::pi * m_head->getCylinderBank()->getBore()
        + m_cylinderCrossSectionSurfaceArea * 2;

    const double dT = units::celcius(90.0) - m_system.temperature();

    m_system.changeEnergy(dT * cylinderSurfaceArea * 100 * dt);
    m_system.flow(m_piston->getBlowbyK(), dt, m_crankcasePressure, units::celcius(25.0));

    Intake *intake = m_head->getIntake(m_piston->getCylinderIndex());
    ExhaustSystem *exhaust = m_head->getExhaustSystem(m_piston->getCylinderIndex());

    const double start_n = m_system.n();

    GasSystem::FlowParameters flowParams;
    flowParams.dt = dt;

    flowParams.k_flow = m_manifoldToRunnerFlowRate;
    flowParams.crossSectionArea_0 = intake->getPlenumCrossSectionArea();
    flowParams.crossSectionArea_1 = m_head->getIntakeRunnerCrossSectionArea();
    flowParams.direction_x = 1.0;
    flowParams.direction_y = 0.0;
    flowParams.system_0 = &intake->m_system;
    flowParams.system_1 = &m_intakeRunnerAndManifold;
    GasSystem::flow(flowParams);

    m_intakeRunnerAndManifold.dissipateExcessVelocity();

    flowParams.k_flow = m_intakeFlowRate;
    flowParams.crossSectionArea_0 = m_head->getIntakeRunnerCrossSectionArea();
    flowParams.crossSectionArea_1 = volume / cylinderHeight;
    flowParams.direction_x = 1.0;
    flowParams.direction_y = 0.0;
    flowParams.system_0 = &m_intakeRunnerAndManifold;
    flowParams.system_1 = &m_system;
    const double intakeFlow = GasSystem::flow(flowParams);

    m_intakeRunnerAndManifold.dissipateExcessVelocity();
    m_system.dissipateExcessVelocity();

    flowParams.k_flow = m_exhaustFlowRate;
    flowParams.crossSectionArea_0 = volume / cylinderHeight;
    flowParams.crossSectionArea_1 = m_head->getExhaustRunnerCrossSectionArea();
    flowParams.direction_x = 1.0;
    flowParams.direction_y = 0.0;
    flowParams.system_0 = &m_system;
    flowParams.system_1 = &m_exhaustRunnerAndPrimary;
    // Voxelwright: the jet through the exhaust valve is where an exhaust's hiss is made (#715). A jet
    // turns a share of its kinetic power into broadband noise that rises steeply with its Mach number
    // (Lighthill: the eighth power of speed, so the efficiency goes as Mach^5). The Mach number is the
    // one the gas reaches expanding from one side of the valve to the other (isentropic). At idle the
    // cylinder is barely above the pipe when the valve opens and the jet is slow; under load it opens
    // on several atmospheres, the jet is supersonic and its noise many times stronger. That is why a
    // real engine's noise comes in a burst with each firing, grows with load faster than the firings
    // themselves and almost vanishes at idle. Capped at JET_MACH_LIMIT.
    const double p_cylinder = m_system.pressure(), p_runner = m_exhaustRunnerAndPrimary.pressure();
    const GasSystem &upstream = p_cylinder >= p_runner ? m_system : m_exhaustRunnerAndPrimary;
    const double p_ratio = p_cylinder >= p_runner ? p_runner / p_cylinder : p_cylinder / p_runner;
    const double hcr = upstream.heatCapacityRatio();
    const double c_upstream = upstream.c();
    const double molarMass = upstream.n() > 0 ? upstream.mass() / upstream.n() : 0.0;

    const double exhaustFlow = GasSystem::flow(flowParams);

    if (exhaustFlow != 0 && p_ratio > 0 && p_ratio < 1) {
        const double mach_2 = std::fmin(JET_MACH_LIMIT * JET_MACH_LIMIT, (2 / (hcr - 1)) * (std::pow(p_ratio, -(hcr - 1) / hcr) - 1));
        const double mach = std::sqrt(mach_2);
        const double speed_2 = mach_2 * c_upstream * c_upstream / (1 + 0.5 * (hcr - 1) * mach_2);
        const double kinetic = 0.5 * std::abs(exhaustFlow) * molarMass * speed_2;   // J this step
        m_valveNoiseEnergy += JET_ACOUSTIC_EFFICIENCY * mach_2 * mach_2 * mach * kinetic;
    }

    m_system.dissipateExcessVelocity();
    m_exhaustRunnerAndPrimary.dissipateExcessVelocity();

    flowParams.k_flow = m_primaryToCollectorFlowRate;
    flowParams.crossSectionArea_0 = m_head->getExhaustRunnerCrossSectionArea();
    flowParams.crossSectionArea_1 = exhaust->getCollectorCrossSectionArea();
    flowParams.direction_x = 1.0;
    flowParams.direction_y = 0.0;
    flowParams.system_0 = &m_exhaustRunnerAndPrimary;
    flowParams.system_1 = exhaust->getSystem();
    GasSystem::flow(flowParams);

    m_intakeRunnerAndManifold.updateVelocity(dt, intake->getVelocityDecay());
    m_system.updateVelocity(dt, 0.5);
    m_exhaustRunnerAndPrimary.updateVelocity(dt, exhaust->getVelocityDecay());

    if (std::abs(intakeFlow) > 1E-9 && m_lit) {
        m_lit = false;
    }

    m_exhaustFlow = exhaustFlow;
    m_lastTimestepTotalExhaustFlow += exhaustFlow;
    m_lastTimestepTotalIntakeFlow += intakeFlow;

    if (m_lit && m_flameEvent.kernelDelay > 0) {
        // Voxelwright: the kernel is still forming at the plug.
        m_flameEvent.kernelDelay -= dt;
        m_flameEvent.lastVolume = volume;
    }
    else if (m_lit) {
        CylinderBank *bank = m_head->getCylinderBank();
        const double totalTravel_x = bank->getBore() / 2;
        const double totalTravel_y = volume / bank->boreSurfaceArea();
        const double expansion = volume / m_flameEvent.lastVolume;
        const double lastTravel_x = m_flameEvent.travel_x;
        const double lastTravel_y = m_flameEvent.travel_y * expansion;
        const double flameSpeed = m_flameEvent.flameSpeed;

        m_flameEvent.travel_x =
            std::fmin(lastTravel_x + dt * flameSpeed, totalTravel_x);
        m_flameEvent.travel_y =
            std::fmin(lastTravel_y + dt * flameSpeed, totalTravel_y);

        if (lastTravel_x < m_flameEvent.travel_x || lastTravel_y < m_flameEvent.travel_y) {
            const double burnedVolume =
                m_flameEvent.travel_x * m_flameEvent.travel_x
                * constants::pi * m_flameEvent.travel_y;
            const double prevBurnedVolume =
                lastTravel_x * lastTravel_x * constants::pi * lastTravel_y;
            const double litVolume = burnedVolume - prevBurnedVolume;
            const double n = (litVolume / volume) * m_system.n();

            const double fuelBurned =
                m_system.react(n * m_flameEvent.efficiency, m_flameEvent.globalMix);
            const double massFuelBurned = fuelBurned * m_fuel->getMolecularMass();
            m_system.changeEnergy(
                massFuelBurned * m_fuel->getEnergyDensity());

            m_flameEvent.lit_n += n;
            m_flameEvent.percentageLit += litVolume / volume;

            m_nBurntFuel += massFuelBurned;

            // Voxelwright: a partial burn's flame goes out here.
            if (m_flameEvent.percentageLit >= m_flameEvent.quenchAt) m_lit = false;
        }
        else {
            m_lit = false;
        }

        m_flameEvent.lastVolume = volume;
    }
}

double CombustionChamber::lastEventAfr() const {
    const double totalFuel = m_flameEvent.globalMix.p_fuel * m_flameEvent.total_n;
    const double totalOxygen = m_flameEvent.globalMix.p_o2 * m_flameEvent.total_n;
    const double totalInert = m_flameEvent.globalMix.p_inert * m_flameEvent.total_n;

    constexpr double octaneMolarMass = units::mass(114.23, units::g);
    constexpr double oxygenMolarMass = units::mass(31.9988, units::g);
    constexpr double nitrogenMolarMass = units::mass(28.014, units::g);

    if (totalFuel == 0) return 0;
    else {
        return
            (oxygenMolarMass * totalOxygen + totalInert * nitrogenMolarMass)
            / (totalFuel * octaneMolarMass);
    }
}

double CombustionChamber::calculateFrictionForce(double v_s) const {
    const double cylinderWallForce = m_piston->calculateCylinderWallForce();

    const double F_coul = m_frictionModel.frictionCoeff * cylinderWallForce;
    const double v_st = m_frictionModel.breakawayFrictionVelocity * constants::root_2;
    const double v_coul = m_frictionModel.breakawayFrictionVelocity / 10;
    const double F_brk = m_frictionModel.breakawayFriction;
    const double v = std::abs(v_s);

    const double F_0 = constants::root_2 * constants::e * (F_brk - F_coul);
    const double F_1 = v / v_st;
    const double F_2 = std::exp(-F_1 * F_1) * F_1;
    const double F_3 = F_coul * std::tanh(v / v_coul);
    const double F_4 = m_frictionModel.viscousFrictionCoefficient * v;

    return F_0 * F_2 + F_3 + F_4;
}

void CombustionChamber::updateCycleStates() {
    double crankAngle = m_engine->getOutputCrankshaft()->getCycleAngle();
    if (std::isnan(crankAngle) || std::isinf(crankAngle)) {
        crankAngle = 0.0;
    }

    const int i = (int)std::round((crankAngle / (4 * constants::pi)) * (StateSamples - 1.0));

    m_pistonSpeed[i] = std::abs(pistonSpeed());
    m_pressure[i] = m_system.pressure();
}

void CombustionChamber::apply(atg_scs::SystemState *system) {
    CylinderBank *bank = m_head->getCylinderBank();
    const double area = (bank->getBore() * bank->getBore() / 4.0) * constants::pi;
    const double v_x = system->v_x[m_piston->m_body.index];
    const double v_y = system->v_y[m_piston->m_body.index];

    const double v_s =
        v_x * bank->getDx() + v_y * bank->getDy();

    const double pressureDifferential = m_system.pressure() - m_crankcasePressure;
    const double force = -area * pressureDifferential;

    if (std::isnan(force) || std::isinf(force)) {
        assert(false);
    }

    constexpr double limit = 1E-3;
    const double abs_v_s = std::fmin(std::abs(v_s), limit);
    const double attenuation = abs_v_s / limit;

    const double F = calculateFrictionForce(v_s) * attenuation;
    const double F_fric = (v_s > 0)
        ? -F
        : F;

    system->applyForce(
        0.0,
        0.0,
        (force + F_fric) * bank->getDx(),
        (force + F_fric) * bank->getDy(),
        m_piston->m_body.index);
}

double CombustionChamber::getFrictionForce() const {
    CylinderBank *bank = m_head->getCylinderBank();
    const double v_x = m_piston->m_body.v_x;
    const double v_y = m_piston->m_body.v_y;

    const double v_s =
        v_x * bank->getDx() + v_y * bank->getDy();

    return calculateFrictionForce(v_s);
}
