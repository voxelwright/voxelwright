#include "../include/exhaust_system.h"

#include "../include/units.h"
#include "../include/constants.h"

ExhaustSystem::ExhaustSystem() {
    m_primaryFlowRate = 0;
    m_outletFlowRate = 0;
    m_collectorCrossSectionArea = 0;
    m_length = 0;
    m_primaryTubeLength = 0;
    m_audioVolume = 0;
    m_velocityDecay = 0;
    m_flow = 0;
    m_outletVolume = 0;
    m_acousticFlow = 0;
    m_index = -1;
    m_impulseResponse = nullptr;
}

ExhaustSystem::~ExhaustSystem() {
    /* void */
}

void ExhaustSystem::initialize(const Parameters &params) {
    const double systemWidth = std::sqrt(params.collectorCrossSectionArea);
    const double volume = params.collectorCrossSectionArea * params.length;
    const double systemLength = params.length;
    m_system.initialize(
            units::pressure(1.0, units::atm),
            volume,
            units::celcius(25.0));
    m_system.setGeometry(
        systemLength,
        systemWidth,
        1.0,
        0.0);

    m_atmosphere.initialize(
        units::pressure(1.0, units::atm),
        units::volume(1000.0, units::m3),
        units::celcius(25.0));
    m_atmosphere.setGeometry(
        units::distance(10.0, units::m),
        units::distance(10.0, units::m),
        1.0,
        0.0);

    m_primaryFlowRate = params.primaryFlowRate;
    m_audioVolume = params.audioVolume;
    m_outletFlowRate = params.outletFlowRate;
    m_collectorCrossSectionArea = params.collectorCrossSectionArea;
    m_velocityDecay = params.velocityDecay;
    m_impulseResponse = params.impulseResponse;
    m_length = params.length;
    m_primaryTubeLength = params.primaryTubeLength;
}

void ExhaustSystem::destroy() {
    /* void */
}

void ExhaustSystem::process(double dt) {
    GasSystem::Mix airMix;
    airMix.p_fuel = 0;
    airMix.p_inert = 1.0;
    airMix.p_o2 = 0.0;

    m_atmosphere.reset(units::pressure(1.0, units::atm), units::celcius(25.0), airMix);
    GasSystem::FlowParameters flowParams;
    flowParams.crossSectionArea_0 = m_collectorCrossSectionArea;
    flowParams.crossSectionArea_1 = units::area(10, units::m2);
    flowParams.direction_x = 1.0;
    flowParams.direction_y = 0.0;
    flowParams.dt = dt;
    flowParams.system_0 = &m_atmosphere;
    flowParams.system_1 = &m_system;
    flowParams.k_flow = m_outletFlowRate;

    m_flow = m_system.flow(flowParams);

    // m_flow is moles into the pipe from outside. Going out, the gas is the pipe's and as hot as it; coming
    // in, it is air.
    const double temperature = m_flow < 0 ? m_system.temperature() : units::celcius(25.0);
    m_outletVolume += -m_flow * constants::R * temperature / units::pressure(1.0, units::atm);

    // Voxelwright: linear acoustic tailpipe outlet flow (inertance M_a = rho*L_eff/A, radiation
    // resistance R_a = rho*c/A). Smooth through P_collector = 1 atm without the sqrt(|dP|) orifice
    // singularity or hot/cold temperature switch discontinuity that made closed-throttle overrun
    // radiate 21x louder than full throttle at 7000 rpm.
    constexpr double AIR_RHO = 1.2, AIR_C = 343.0, L_EFF = 0.28;
    const double area = std::max(m_collectorCrossSectionArea, 1.0e-3);
    const double dp = m_system.pressure() - units::pressure(1.0, units::atm);
    const double q_eq = dp * area / (AIR_RHO * AIR_C);
    const double alpha = 1.0 - std::exp(-dt * (AIR_C / L_EFF));
    m_acousticFlow += alpha * (q_eq - m_acousticFlow);

    m_system.dissipateExcessVelocity();
    m_system.updateVelocity(dt, m_velocityDecay);
}
