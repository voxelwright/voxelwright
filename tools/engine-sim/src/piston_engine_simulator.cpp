#include "../include/piston_engine_simulator.h"

#include "../include/constants.h"
#include "../include/units.h"

#include <cmath>
#include <assert.h>
#include <chrono>
#include <set>

PistonEngineSimulator::PistonEngineSimulator() {
    m_engine = nullptr;
    m_transmission = nullptr;
    m_vehicle = nullptr;
    m_delayFilters = nullptr;

    m_crankConstraints = nullptr;
    m_cylinderWallConstraints = nullptr;
    m_linkConstraints = nullptr;
    m_crankshaftFrictionConstraints = nullptr;
    m_crankshaftLinks = nullptr;

    m_exhaustFlowStagingBuffer = nullptr;

    m_derivativeFilter.m_dt = 1.0;
    m_fluidSimulationSteps = 8;
}

PistonEngineSimulator::~PistonEngineSimulator() {
    assert(m_crankConstraints == nullptr);
    assert(m_cylinderWallConstraints == nullptr);
    assert(m_linkConstraints == nullptr);
    assert(m_crankshaftFrictionConstraints == nullptr);
    assert(m_exhaustFlowStagingBuffer == nullptr);
    assert(m_delayFilters == nullptr);
}

void PistonEngineSimulator::loadSimulation(Engine *engine, Vehicle *vehicle, Transmission *transmission) {
    Simulator::loadSimulation(engine, vehicle, transmission);

    m_engine = engine;
    m_vehicle = vehicle;
    m_transmission = transmission;

    const int crankCount = m_engine->getCrankshaftCount();
    const int cylinderCount = m_engine->getCylinderCount();
    const int linkCount = cylinderCount * 2;

    if (crankCount <= 0) return;

    m_crankConstraints = new atg_scs::FixedPositionConstraint[crankCount];
    m_cylinderWallConstraints = new atg_scs::LineConstraint[cylinderCount];
    m_linkConstraints = new atg_scs::LinkConstraint[linkCount];
    m_crankshaftFrictionConstraints = new atg_scs::RotationFrictionConstraint[crankCount];
    m_crankshaftLinks = new atg_scs::ClutchConstraint[crankCount - 1];
    m_delayFilters = new DelayFilter[cylinderCount];

    const double ks = 5000;
    const double kd = 10;

    for (int i = 0; i < crankCount; ++i) {
        Crankshaft *outputShaft = m_engine->getCrankshaft(0);
        Crankshaft *crankshaft = m_engine->getCrankshaft(i);

        m_crankConstraints[i].setBody(&crankshaft->m_body);
        m_crankConstraints[i].setWorldPosition(
            crankshaft->getPosX(),
            crankshaft->getPosY());
        m_crankConstraints[i].setLocalPosition(0.0, 0.0);
        m_crankConstraints[i].m_kd = kd;
        m_crankConstraints[i].m_ks = ks;

        crankshaft->m_body.p_x = crankshaft->getPosX();
        crankshaft->m_body.p_y = crankshaft->getPosY();
        crankshaft->m_body.theta = 0;
        crankshaft->m_body.m =
            crankshaft->getMass() + crankshaft->getFlywheelMass();
        crankshaft->m_body.I = crankshaft->getMomentOfInertia();

        m_crankshaftFrictionConstraints[i].m_minTorque = -crankshaft->getFrictionTorque();
        m_crankshaftFrictionConstraints[i].m_maxTorque = crankshaft->getFrictionTorque();
        m_crankshaftFrictionConstraints[i].setBody(&m_engine->getCrankshaft(i)->m_body);

        m_system->addRigidBody(&m_engine->getCrankshaft(i)->m_body);
        m_system->addConstraint(&m_crankConstraints[i]);
        m_system->addConstraint(&m_crankshaftFrictionConstraints[i]);

        if (crankshaft != outputShaft) {
            atg_scs::ClutchConstraint *crankLink = &m_crankshaftLinks[i - 1];
            crankLink->setBody1(&outputShaft->m_body);
            crankLink->setBody2(&crankshaft->m_body);

            m_system->addConstraint(crankLink);
        }
    }

    m_transmission->addToSystem(m_system, &m_vehicleMass, m_vehicle, m_engine);
    m_vehicle->addToSystem(m_system, &m_vehicleMass);

    m_vehicleDrag.initialize(&m_vehicleMass, m_vehicle);
    m_system->addConstraint(&m_vehicleDrag);

    m_vehicleMass.reset();
    m_vehicleMass.m = 1.0;
    m_vehicleMass.I = 1.0;
    m_system->addRigidBody(&m_vehicleMass);

    for (int i = 0; i < cylinderCount; ++i) {
        Piston *piston = m_engine->getPiston(i);
        ConnectingRod *connectingRod = piston->getRod();

        CylinderBank *bank = piston->getCylinderBank();
        const double dx = std::cos(bank->getAngle() + constants::pi / 2);
        const double dy = std::sin(bank->getAngle() + constants::pi / 2);

        m_cylinderWallConstraints[i].setBody(&piston->m_body);
        m_cylinderWallConstraints[i].m_dx = dx;
        m_cylinderWallConstraints[i].m_dy = dy;
        m_cylinderWallConstraints[i].m_local_x = 0.0;
        m_cylinderWallConstraints[i].m_local_y = piston->getWristPinLocation();
        m_cylinderWallConstraints[i].m_p0_x = bank->getX();
        m_cylinderWallConstraints[i].m_p0_y = bank->getY();
        m_cylinderWallConstraints[i].m_ks = ks;
        m_cylinderWallConstraints[i].m_kd = kd;

        piston->setCylinderConstraint(&m_cylinderWallConstraints[i]);

        m_linkConstraints[i * 2 + 0].setBody1(&connectingRod->m_body);
        m_linkConstraints[i * 2 + 0].setBody2(&piston->m_body);
        m_linkConstraints[i * 2 + 0]
            .setLocalPosition1(0.0, connectingRod->getLittleEndLocal());
        m_linkConstraints[i * 2 + 0].setLocalPosition2(0.0, piston->getWristPinLocation());
        m_linkConstraints[i * 2 + 0].m_ks = ks;
        m_linkConstraints[i * 2 + 0].m_kd = kd;

        double journal_x = 0.0, journal_y = 0.0;
        if (connectingRod->getMasterRod() == nullptr) {
            Crankshaft *crankshaft = connectingRod->getCrankshaft();
            crankshaft->getRodJournalPositionLocal(
                connectingRod->getJournal(),
                &journal_x,
                &journal_y);
            m_linkConstraints[i * 2 + 1].setBody2(&crankshaft->m_body);
        }
        else {
            connectingRod->getMasterRod()->getRodJournalPositionLocal(
                connectingRod->getJournal(),
                &journal_x,
                &journal_y);
            m_linkConstraints[i * 2 + 1].setBody2(&connectingRod->getMasterRod()->m_body);
        }

        m_linkConstraints[i * 2 + 1].setBody1(&connectingRod->m_body);
        m_linkConstraints[i * 2 + 1]
            .setLocalPosition1(0.0, connectingRod->getBigEndLocal());
        m_linkConstraints[i * 2 + 1]
            .setLocalPosition2(journal_x, journal_y);
        m_linkConstraints[i * 2 + 1].m_ks = ks;
        m_linkConstraints[i * 2 + 0].m_kd = kd;

        piston->m_body.m = piston->getMass();
        piston->m_body.I = 1.0;

        connectingRod->m_body.m = connectingRod->getMass();
        connectingRod->m_body.I = connectingRod->getMomentOfInertia();

        m_system->addRigidBody(&piston->m_body);
        m_system->addRigidBody(&connectingRod->m_body);
        m_system->addConstraint(&m_linkConstraints[i * 2 + 0]);
        m_system->addConstraint(&m_linkConstraints[i * 2 + 1]);
        m_system->addConstraint(&m_cylinderWallConstraints[i]);
        m_system->addForceGenerator(m_engine->getChamber(i));
    }

    m_dyno.connectCrankshaft(m_engine->getOutputCrankshaft());
    m_system->addConstraint(&m_dyno);

    m_starterMotor.connectCrankshaft(m_engine->getOutputCrankshaft());
    m_starterMotor.m_maxTorque = m_engine->getStarterTorque();
    m_starterMotor.m_rotationSpeed = -m_engine->getStarterSpeed();
    m_system->addConstraint(&m_starterMotor);

    placeAndInitialize();
    initializeSynthesizer();
}

double PistonEngineSimulator::getAverageOutputSignal() const {
    double sum = 0.0;
    for (int i = 0; i < m_engine->getExhaustSystemCount(); ++i) {
        sum += m_engine->getExhaustSystem(i)->getSystem()->pressure();
    }

    return sum / m_engine->getExhaustSystemCount();
}

void PistonEngineSimulator::placeAndInitialize() {
    const int cylinderCount = m_engine->getCylinderCount();
    for (int i = 0; i < cylinderCount; ++i) {
        ConnectingRod *rod = m_engine->getConnectingRod(i);

        if (rod->getRodJournalCount() != 0) {
            placeCylinder(i);
        }
    }

    for (int i = 0; i < cylinderCount; ++i) {
        placeCylinder(i);
    }

    for (int i = 0; i < cylinderCount; ++i) {
        // Voxelwright: each cylinder draws its burns from its own stream; a driver that wants another
        // run of them seeds the chambers again after this (engine-sim-render --seed).
        const double spread = m_engine->getTailpipe() > 0 ? m_engine->getCylinderSpread() : 0.0;
        m_engine->getChamber(i)->seed(1, i, spread);
        m_engine->getChamber(i)->m_system.initialize(
            units::pressure(1.0, units::atm),
            m_engine->getChamber(i)->getVolume(),
            units::celcius(25.0)
        );

        Piston *piston = m_engine->getChamber(i)->getPiston();
        CylinderHead *head = m_engine->getChamber(i)->getCylinderHead();
        ExhaustSystem *exhaust = head->getExhaustSystem(piston->getCylinderIndex());
        // Voxelwright: in physical tailpipe mode, delay each cylinder's valve wave ONLY by its header
        // primary length (preserving unequal header geometry) so Part 1 (collector) and Part 2 (valve
        // bypass) do not comb-cancel across the shared 4 m exhaust pipe length.
        const double exhaustLength = m_engine->getTailpipe() > 0
            ? head->getHeaderPrimaryLength(piston->getCylinderIndex())
            : (head->getHeaderPrimaryLength(piston->getCylinderIndex()) + exhaust->getLength());
        const double speedOfSound = 343.0 * units::m / units::sec;
        const double delay = std::max(0.0, exhaustLength / speedOfSound);
        // Voxelwright: the filter advances once a simulation step, so size it at the engine's step
        // rate (upstream sized it at 10 kHz, so pipes were short at any other rate).
        m_delayFilters[i].initialize(delay, m_engine->getSimulationFrequency());
    }

    m_engine->getIgnitionModule()->reset();

    // Voxelwright: 2*E exhaust channels (wave + valve-jet noise) plus AUX_CHANNELS (intake, block, mechanical).
    m_exhaustFlowStagingBuffer = new double[2 * (size_t)m_engine->getExhaustSystemCount() + Synthesizer::AUX_CHANNELS];
}

void PistonEngineSimulator::placeCylinder(int i) {
    ConnectingRod *rod = m_engine->getConnectingRod(i);
    Piston *piston = m_engine->getPiston(i);
    CylinderBank *bank = piston->getCylinderBank();

    double p_x, p_y;
    if (rod->getMasterRod() != nullptr) {
        rod->getMasterRod()->getRodJournalPositionGlobal(rod->getJournal(), &p_x, &p_y);
    }
    else {
        rod->getCrankshaft()->getRodJournalPositionGlobal(rod->getJournal(), &p_x, &p_y);
    }

    // (bank->m_x + bank->m_dx * s - p_x)^2 + (bank->m_y + bank->m_dy * s - p_y)^2 = (rod->m_length)^2
    const double a = bank->getDx() * bank->getDx() + bank->getDy() * bank->getDy();
    const double b = -2 * bank->getDx() * (p_x - bank->getX()) - 2 * bank->getDy() * (p_y - bank->getY());
    const double c =
        (p_x - bank->getX()) * (p_x - bank->getX())
        + (p_y - bank->getY()) * (p_y - bank->getY())
        - rod->getLength() * rod->getLength();

    const double det = b * b - 4 * a * c;
    if (det < 0) return;

    const double sqrt_det = std::sqrt(det);
    const double s0 = (-b + sqrt_det) / (2 * a);
    const double s1 = (-b - sqrt_det) / (2 * a);

    const double s = std::max(s0, s1);
    if (s < 0) return;

    const double e_x = s * bank->getDx() + bank->getX();
    const double e_y = s * bank->getDy() + bank->getY();

    const double theta = ((e_y - p_y) > 0)
        ? std::acos((e_x - p_x) / rod->getLength())
        : 2 * constants::pi - std::acos((e_x - p_x) / rod->getLength());
    rod->m_body.theta = theta - constants::pi / 2;

    double cl_x, cl_y;
    rod->m_body.localToWorld(0, rod->getBigEndLocal(), &cl_x, &cl_y);
    rod->m_body.p_x += p_x - cl_x;
    rod->m_body.p_y += p_y - cl_y;

    piston->m_body.p_x = e_x;
    piston->m_body.p_y = e_y;
    piston->m_body.theta = bank->getAngle() + constants::pi;
}

void PistonEngineSimulator::simulateStep_() {
    const double timestep = getTimestep();
    IgnitionModule *im = m_engine->getIgnitionModule();
    im->update(timestep);

    const int cylinderCount = m_engine->getCylinderCount();
    for (int i = 0; i < cylinderCount; ++i) {
        if (im->getIgnitionEvent(i)) {
            m_engine->getChamber(i)->ignite();
        }

        m_engine->getChamber(i)->update(timestep);
    }

    for (int i = 0; i < cylinderCount; ++i) {
        m_engine->getChamber(i)->resetLastTimestepExhaustFlow();
        m_engine->getChamber(i)->resetLastTimestepIntakeFlow();
        m_engine->getChamber(i)->resetValveNoise();
    }

    for (int i = 0; i < m_engine->getExhaustSystemCount(); ++i) {
        m_engine->getExhaustSystem(i)->resetOutletVolume();
    }
    for (int i = 0; i < m_engine->getIntakeCount(); ++i) {
        m_engine->getIntake(i)->resetAcousticState();
    }

    const int exhaustSystemCount = m_engine->getExhaustSystemCount();
    const int intakeCount = m_engine->getIntakeCount();
    const double fluidTimestep = timestep / m_fluidSimulationSteps;
    for (int i = 0; i < m_fluidSimulationSteps; ++i) {
        for (int j = 0; j < exhaustSystemCount; ++j) {
            m_engine->getExhaustSystem(j)->process(fluidTimestep);
        }

        for (int j = 0; j < intakeCount; ++j) {
            m_engine->getIntake(j)->process(fluidTimestep);
            m_engine->getIntake(j)->m_flowRate += m_engine->getIntake(j)->m_flow;
        }

        for (int j = 0; j < cylinderCount; ++j) {
            m_engine->getChamber(j)->flow(fluidTimestep);
        }
    }

    im->resetIgnitionEvents();
}

double PistonEngineSimulator::getTotalExhaustFlow() const {
    double totalFlow = 0.0;
    for (int i = 0; i < m_engine->getCylinderCount(); ++i) {
        totalFlow += m_engine->getChamber(i)->getLastTimestepExhaustFlow();
    }

    return totalFlow;
}

void PistonEngineSimulator::endFrame() {
    Simulator::endFrame();

    if (m_engine == nullptr) {
        return;
    }

    const double frameTimestep = simulationSteps() * getTimestep();
    const int cylinderCount = m_engine->getCylinderCount();
    for (int i = 0; i < m_engine->getIntakeCount(); ++i) {
        m_engine->getIntake(i)->m_flowRate /= frameTimestep;
    }
}

void PistonEngineSimulator::destroy() {
    if (m_system != nullptr) m_system->reset();

    if (m_crankConstraints != nullptr) delete[] m_crankConstraints;
    if (m_cylinderWallConstraints != nullptr) delete[] m_cylinderWallConstraints;
    if (m_linkConstraints != nullptr) delete[] m_linkConstraints;
    if (m_crankshaftFrictionConstraints != nullptr) delete[] m_crankshaftFrictionConstraints;
    if (m_exhaustFlowStagingBuffer != nullptr) delete[] m_exhaustFlowStagingBuffer;
    if (m_system != nullptr) delete m_system;
    if (m_delayFilters != nullptr) delete[] m_delayFilters;

    m_crankConstraints = nullptr;
    m_cylinderWallConstraints = nullptr;
    m_linkConstraints = nullptr;
    m_crankshaftFrictionConstraints = nullptr;
    m_exhaustFlowStagingBuffer = nullptr;
    m_system = nullptr;

    m_vehicle = nullptr;
    m_transmission = nullptr;
    m_engine = nullptr;
    m_delayFilters = nullptr;

    Simulator::destroy();
}

void PistonEngineSimulator::writeToSynthesizer() {
    const int exhaustSystemCount = m_engine->getExhaustSystemCount();
    const int totalChannels = 2 * exhaustSystemCount + Synthesizer::AUX_CHANNELS;
    for (int i = 0; i < totalChannels; ++i) {
        m_exhaustFlowStagingBuffer[i] = 0;
    }

    if (m_engine->getTailpipe() > 0) {
        writeTailpipeToSynthesizer();
        return;
    }

    const double attenuation = std::min(std::abs(filteredEngineSpeed()), 40.0) / 40.0;
    const double attenuation_3 = attenuation * attenuation * attenuation;

    const double timestep = getTimestep();
    const int cylinderCount = m_engine->getCylinderCount();
    for (int i = 0; i < cylinderCount; ++i) {
        Piston *piston = m_engine->getPiston(i);
        CylinderBank *bank = piston->getCylinderBank();
        CylinderHead *head = m_engine->getHead(bank->getIndex());
        ExhaustSystem *exhaust = head->getExhaustSystem(piston->getCylinderIndex());
        CombustionChamber *chamber = m_engine->getChamber(i);

        const double exhaustLength =
            head->getHeaderPrimaryLength(piston->getCylinderIndex())
            + exhaust->getLength();

        double exhaustFlow =
            attenuation_3 * 1600 * (
                1.0 * (chamber->m_exhaustRunnerAndPrimary.pressure() - units::pressure(1.0, units::atm))
                + 0.1 * chamber->m_exhaustRunnerAndPrimary.dynamicPressure(1.0, 0.0)
                + 0.1 * chamber->m_exhaustRunnerAndPrimary.dynamicPressure(-1.0, 0.0));

        const double delayedExhaustPulse =
            m_delayFilters[i].fast_f(exhaustFlow);

        ExhaustSystem *exhaustSystem = head->getExhaustSystem(piston->getCylinderIndex());
        m_exhaustFlowStagingBuffer[exhaustSystem->getIndex()] +=
            head->getSoundAttenuation(piston->getCylinderIndex())
            * (exhaustSystem->getAudioVolume() * delayedExhaustPulse / cylinderCount)
            * (1 / (exhaustLength * exhaustLength));
    }

    synthesizer().writeInput(m_exhaustFlowStagingBuffer);
}

void PistonEngineSimulator::writeTailpipeToSynthesizer() {
    // Voxelwright (#715): the sound a tailpipe radiates, in pascals LISTENER metres behind it, in place
    // of upstream's 1600 x header pressure with a noise and a jitter knob (which its author calls
    // educated guesses). Three parts, all in the same unit, so their balance is the engine's and not a
    // mix setting:
    //
    // 1. The pipe breathing. A pipe end that pushes out a volume flow Q of gas is a simple source: the
    //    pressure it radiates over the ground is rho0 / (2 pi d) x dQ/dt (the outlet model A. D. Jones
    //    used for a two-stroke's exhaust in 1978, and the one the simulator's author moved to). Q is the
    //    flow the simulator already computes out of the exhaust's collector volume and never used for
    //    sound. The collector is the silencer here: its volume and its outlet smooth the firings into a
    //    wave, which is why this part is free of the header signal's step-to-step chatter.
    // 2. The firings as waves. A lumped volume takes six decibels off every octave for ever; a real
    //    silencer does not. Above the few hundred hertz where its chambers stop behaving as one volume
    //    the pulses pass as waves and lose a bounded amount (an expansion chamber's loss swings between
    //    nothing and some 15 to 25 dB), which is where an exhaust's edge and rasp under load come from.
    //    So each exhaust valve's own flow, the sharp blowdown pulse the simulator computes, also reaches
    //    the pipe's end as a wave: delayed by its pipe's length (upstream's per-cylinder delay line, so
    //    unequal headers still sound unequal) and less the silencers' loss (silencer_loss, dB).
    // 3. The hiss. The jet through each exhaust valve makes broadband noise power (CombustionChamber::
    //    flow); it reaches the tailpipe through the same silencers and radiates into the half space
    //    over the ground: p^2 = W rho0 c0 / (2 pi d^2). The synthesizer makes the noise itself at the
    //    audio rate; here it is given the level.
    //
    // The synthesizer differentiates input 0 of each exhaust (hf mix 1), so parts 1 and 2 are written
    // before their d/dt, in pascal seconds.
    constexpr double LISTENER = 1.0;
    constexpr double AIR_DENSITY = 1.2, AIR_SOUND_SPEED = 343.0;
    const int exhaustSystemCount = m_engine->getExhaustSystemCount();
    const double timestep = getTimestep();
    const double spread = 1 / (2 * constants::pi * LISTENER);
    const double through = std::pow(10.0, -m_engine->getSilencerLoss() / 20);
    const double level = m_engine->getTailpipe();

    const double attenuation = std::min(std::abs(filteredEngineSpeed()), 40.0) / 40.0;
    const double attenuation_3 = attenuation * attenuation * attenuation;

    for (int i = 0; i < exhaustSystemCount; ++i) {
        ExhaustSystem *exhaust = m_engine->getExhaustSystem(i);
        // Smooth linear acoustic tailpipe flow (m3/s) free of the sqrt(|dP|) orifice singularity.
        m_exhaustFlowStagingBuffer[i] =
            level * attenuation_3 * AIR_DENSITY * spread * exhaust->getAcousticFlow();
    }

    const int cylinderCount = m_engine->getCylinderCount();
    double intakeWave = 0.0;
    double blockForce = 0.0;
    double mechFrictionPower = 0.0;
    for (int i = 0; i < cylinderCount; ++i) {
        Piston *piston = m_engine->getPiston(i);
        CylinderBank *bank = piston->getCylinderBank();
        CylinderHead *head = m_engine->getHead(bank->getIndex());
        ExhaustSystem *exhaust = head->getExhaustSystem(piston->getCylinderIndex());
        Intake *intake = head->getIntake(piston->getCylinderIndex());
        CombustionChamber *chamber = m_engine->getChamber(i);
        const GasSystem &primary = chamber->m_exhaustRunnerAndPrimary;
        const double portScale = chamber->getPortScale();

        // The valve's flow as a volume of the gas in the pipe it enters, cubic metres a second.
        // Reverse flow sucked back into a vacuum cylinder on overrun radiates weakly out the tailpipe.
        const double rawValveFlow =
            chamber->getLastTimestepExhaustFlow() * constants::R * primary.temperature()
            / (primary.pressure() * timestep);
        const double valveFlow = (rawValveFlow >= 0.0 ? rawValveFlow : rawValveFlow * 0.15) * portScale;
        const double delayed = m_delayFilters[i].fast_f(valveFlow);

        m_exhaustFlowStagingBuffer[exhaust->getIndex()] +=
            level * attenuation_3 * through * head->getSoundAttenuation(piston->getCylinderIndex())
            * AIR_DENSITY * spread * delayed;

        // Powers add; the square root is taken once for the exhaust below.
        m_exhaustFlowStagingBuffer[exhaustSystemCount + exhaust->getIndex()] +=
            chamber->getValveNoiseEnergy() / timestep;

        // Intake induction pulses gated by throttle opening (loud & throaty at WOT, sealed at overrun).
        const double plateOpen = std::cos(intake->getThrottlePlatePosition() * constants::pi / 2.0);
        const double inFlowVol =
            chamber->getLastTimestepIntakeFlow() * constants::R * units::celcius(25.0)
            / (units::pressure(1.0, units::atm) * timestep);
        intakeWave += inFlowVol * (0.12 + 0.88 * plateOpen) * portScale;

        // Engine-block / chassis combustion force pulse (N) and piston-wall friction power (W).
        blockForce += chamber->getCylinderPressureForce() * portScale;
        mechFrictionPower += chamber->getWallFrictionPower();
    }

    // filteredEngineSpeed() is already in RPM (simulator.cpp).
    const double rpmK = std::abs(filteredEngineSpeed()) / 1000.0;
    // Pipe-turbulence radiation grows steeply with bulk exhaust gas speed (~RPM), keeping low-RPM lugging
    // harmonically defined while building rich turbulent roar at mid-to-high RPM WOT.
    const double flowRpmScale = 0.15 + 1.25 * std::min(1.0, std::max(0.0, (rpmK - 0.90) / 1.90));
    for (int i = 0; i < exhaustSystemCount; ++i) {
        const double power = m_exhaustFlowStagingBuffer[exhaustSystemCount + i];
        m_exhaustFlowStagingBuffer[exhaustSystemCount + i] =
            level * attenuation_3 * m_engine->getFlowNoise() * flowRpmScale * through
            * std::sqrt(power * AIR_DENSITY * AIR_SOUND_SPEED * spread / LISTENER);
    }

    double throttleNoisePower = 0.0;
    for (int i = 0; i < m_engine->getIntakeCount(); ++i) {
        Intake *in = m_engine->getIntake(i);
        throttleNoisePower += in->getThrottleNoiseEnergy() / timestep;
        intakeWave += 0.35 * (in->getStepInflowVolume() / timestep);
    }

    // Aux 0: Intake airbox induction wave (Pa·s before d/dt).
    const int auxBase = 2 * exhaustSystemCount;
    m_exhaustFlowStagingBuffer[auxBase + 0] =
        level * attenuation_3 * m_engine->getIntakeSound() * 0.24 * AIR_DENSITY * spread * intakeWave;

    // Aux 1: Engine-block / chassis low-end positive combustion thrust pulse (Pa at 1 m).
    m_exhaustFlowStagingBuffer[auxBase + 1] =
        level * attenuation_3 * m_engine->getBlockSound() * 9.0e-4 * blockForce;

    // Aux 2: Steady engine-bay mechanical + throttle-plate turbulent noise RMS (Pa at 1 m).
    // Scaled by displacement so small singles (150-206 cc) are not drowned by a 3 L bay floor,
    // and kept ~10 dB below the harmonic firing train so overrun/idle retain clear pitch & cycle coherence.
    const double dispScale = std::max(0.05, m_engine->getDisplacement() / (3.0 * units::L));
    const double bayPower = 2.5e-6 * mechFrictionPower + 0.0045 * dispScale * rpmK * rpmK + 0.015 * throttleNoisePower;
    m_exhaustFlowStagingBuffer[auxBase + 2] =
        level * attenuation_3 * m_engine->getMechanicalSound()
        * std::sqrt(std::max(0.0, bayPower) * AIR_DENSITY * AIR_SOUND_SPEED * spread / LISTENER);

    synthesizer().writeInput(m_exhaustFlowStagingBuffer);
}
