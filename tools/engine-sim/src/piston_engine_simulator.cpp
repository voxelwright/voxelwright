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

    // Voxelwright: the body's modes sit lower in a long block than in a short one.
    int longestBank = 1;
    double bore = 0;
    for (int i = 0; i < m_engine->getCylinderBankCount(); ++i) {
        longestBank = std::max(longestBank, m_engine->getCylinderBank(i)->getCylinderCount());
        bore = std::max(bore, m_engine->getCylinderBank(i)->getBore());
    }
    synthesizer().initializeBody(1.12 * bore * longestBank, (uint64_t)cylinderCount);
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
        m_engine->getChamber(i)->seed(1, i);
        m_engine->getChamber(i)->m_system.initialize(
            units::pressure(1.0, units::atm),
            m_engine->getChamber(i)->getVolume(),
            units::celcius(25.0)
        );

        Piston *piston = m_engine->getChamber(i)->getPiston();
        CylinderHead *head = m_engine->getChamber(i)->getCylinderHead();
        ExhaustSystem *exhaust = head->getExhaustSystem(piston->getCylinderIndex());
        const double exhaustLength =
            head->getHeaderPrimaryLength(piston->getCylinderIndex())
            + exhaust->getLength();
        const double speedOfSound = 343.0 * units::m / units::sec;
        const double delay = exhaustLength / speedOfSound;
        // Voxelwright: the filter advances once a simulation step, so size it at the engine's step
        // rate (upstream sized it at 10 kHz, so pipes were short at any other rate).
        m_delayFilters[i].initialize(delay, m_engine->getSimulationFrequency());
    }

    m_engine->getIgnitionModule()->reset();

    // Voxelwright: a sound input and a flow-noise level for each exhaust (Synthesizer::writeInput).
    // Then the engine's own two: its body's sound and its intake's hiss (writeBodyToSynthesizer).
    m_exhaustFlowStagingBuffer = new double[2 * (size_t)m_engine->getExhaustSystemCount() + Synthesizer::BodyChannels];

    for (int i = 0; i < cylinderCount; ++i) {
        m_engine->getChamber(i)->setTolerance(m_engine->getCylinderSpread(), i);
    }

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
        m_engine->getChamber(i)->mechanics(timestep);
    }

    for (int i = 0; i < m_engine->getIntakeCount(); ++i) {
        m_engine->getIntake(i)->m_jetNoiseEnergy = 0;
    }

    for (int i = 0; i < m_engine->getExhaustSystemCount(); ++i) {
        m_engine->getExhaustSystem(i)->resetOutletVolume();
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
    for (int i = 0; i < 2 * exhaustSystemCount + Synthesizer::BodyChannels; ++i) {
        m_exhaustFlowStagingBuffer[i] = 0;
    }

    writeBodyToSynthesizer();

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
        m_exhaustFlowStagingBuffer[i] =
            level * attenuation_3 * AIR_DENSITY * spread * exhaust->getOutletVolume() / timestep;
    }

    const int cylinderCount = m_engine->getCylinderCount();
    for (int i = 0; i < cylinderCount; ++i) {
        Piston *piston = m_engine->getPiston(i);
        CylinderBank *bank = piston->getCylinderBank();
        CylinderHead *head = m_engine->getHead(bank->getIndex());
        ExhaustSystem *exhaust = head->getExhaustSystem(piston->getCylinderIndex());
        CombustionChamber *chamber = m_engine->getChamber(i);
        const GasSystem &primary = chamber->m_exhaustRunnerAndPrimary;

        // The valve's flow as a volume of the gas in the pipe it enters, cubic metres a second.
        const double valveFlow =
            chamber->getLastTimestepExhaustFlow() * constants::R * primary.temperature()
            / (primary.pressure() * timestep);
        const double delayed = m_delayFilters[i].fast_f(valveFlow);

        m_exhaustFlowStagingBuffer[exhaust->getIndex()] +=
            level * attenuation_3 * through * head->getSoundAttenuation(piston->getCylinderIndex())
            * AIR_DENSITY * spread * delayed;

        // Powers add; the square root is taken once for the exhaust below.
        m_exhaustFlowStagingBuffer[exhaustSystemCount + exhaust->getIndex()] +=
            chamber->getValveNoiseEnergy() / timestep;
    }

    for (int i = 0; i < exhaustSystemCount; ++i) {
        const double power = m_exhaustFlowStagingBuffer[exhaustSystemCount + i];
        m_exhaustFlowStagingBuffer[exhaustSystemCount + i] =
            level * attenuation_3 * m_engine->getFlowNoise() * through
            * std::sqrt(power * AIR_DENSITY * AIR_SOUND_SPEED * spread / LISTENER);
    }

    synthesizer().writeInput(m_exhaustFlowStagingBuffer);
}

void PistonEngineSimulator::writeBodyToSynthesizer() {
    // Voxelwright (#715): the engine's own noise, as the mean square pressure it makes where the
    // listener stands (a metre behind the tailpipe, engine_distance metres from the engine), in
    // pascals squared. Two sources, each a sound power W in watts radiated over the ground,
    // p^2 = W rho0 c0 / (2 pi d^2), less what the bonnet and body take off (bay_loss, dB):
    //
    // 1. The body. A machine turns a small share of the power it loses to rubbing and knocking into
    //    sound; about a millionth of the power lost is the usual order for a well-made one. Rubbing:
    //    the pistons' friction and the crankshaft's (its bearings, and the pumps, chain and valve gear
    //    it drives), BODY_FRICTION_EFFICIENCY of it, a steady whirr. Impacts: piston slap and the
    //    valves seating (CombustionChamber::mechanics), BODY_IMPACT_EFFICIENCY of each blow's energy,
    //    a tick that is never the same twice; a struck structure rings, so far more of a blow's energy
    //    leaves as sound than of smooth rubbing's. Both are estimates of an order of magnitude, not
    //    measurements of this engine. At a millionth and a ten-thousandth the B58's idle came out
    //    within 2 dB of a recorded idle's level from 350 Hz to 5.6 kHz with nothing fitted, but it was
    //    a steady hiss, 17 dB of rubbing over the impacts, where recorded idles tick unevenly (the
    //    peak of their 500 Hz to 3 kHz envelope is 4 to 10 times its mean; ours was 2.4). The balance
    //    below keeps that level and gives the impacts most of it (peak 3.6 to 4.5 times the mean). Three
    //    thousandths is high for a struck structure: the impacts here also stand in for the knocks the
    //    simulator does not have (injectors, lifters, the chain on its sprockets). body_noise scales
    //    both together.
    // 2. The intake. The throttle's jet (Intake::process) makes its noise inside the manifold, and
    //    what is heard is what passes the manifold's wall (INTAKE_WALL_LOSS, dB) and then the bay.
    //
    // The synthesizer makes the noise itself at the audio rate and gives it the body's ring
    // (Synthesizer::initializeBody); here it is given the level. Mean squares, not amplitudes, are
    // handed over, so a blow that lasts one step keeps its energy when the synthesizer spreads it
    // between steps.
    const double body = m_engine->getBodyNoise(), intake = m_engine->getIntakeNoise();
    if (body <= 0 && intake <= 0) return;

    constexpr double AIR_DENSITY = 1.2, AIR_SOUND_SPEED = 343.0;
    constexpr double BODY_FRICTION_EFFICIENCY = 5e-7, BODY_IMPACT_EFFICIENCY = 3e-3;
    constexpr double INTAKE_WALL_LOSS = 25.0;
    const double timestep = getTimestep();
    const double distance = std::max(0.5, m_engine->getEngineDistance());
    const double spread = AIR_DENSITY * AIR_SOUND_SPEED / (2 * constants::pi * distance * distance);
    const double bay = std::pow(10.0, -m_engine->getBayLoss() / 10);
    const double attenuation = std::min(std::abs(filteredEngineSpeed()), 40.0) / 40.0;
    const double running = std::pow(attenuation, 6);
    const int at = 2 * m_engine->getExhaustSystemCount();

    double rubbing = 0, impacts = 0;
    for (int i = 0; i < m_engine->getCrankshaftCount(); ++i) {
        const Crankshaft *crank = m_engine->getCrankshaft(i);
        rubbing += crank->getFrictionTorque() * std::abs(crank->m_body.v_theta);
    }
    for (int i = 0; i < m_engine->getCylinderCount(); ++i) {
        rubbing += m_engine->getChamber(i)->getFrictionPower();
        impacts += m_engine->getChamber(i)->getImpactEnergy();
    }
    m_exhaustFlowStagingBuffer[at] = body * running * bay * spread
        * (BODY_FRICTION_EFFICIENCY * rubbing + BODY_IMPACT_EFFICIENCY * impacts / timestep);

    double jets = 0;
    for (int i = 0; i < m_engine->getIntakeCount(); ++i) jets += m_engine->getIntake(i)->m_jetNoiseEnergy;
    m_exhaustFlowStagingBuffer[at + 1] = intake * running * bay * std::pow(10.0, -INTAKE_WALL_LOSS / 10) * spread
        * jets / timestep;
}
