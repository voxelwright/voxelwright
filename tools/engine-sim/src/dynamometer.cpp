#include "../include/dynamometer.h"

#include "../include/units.h"

#include <cmath>

Dynamometer::Dynamometer() : atg_scs::Constraint(1, 1) {
    m_rotationSpeed = 0.0;
    m_ks = 10.0;
    m_kd = 1.0;
    m_maxTorque = units::torque(10000.0, units::ft_lb);

    m_enabled = false;
    m_hold = false;
    m_torqueControl = false;
    m_torque = 0.0;
}

Dynamometer::~Dynamometer() {
    /* void */
}

void Dynamometer::connectCrankshaft(Crankshaft *crankshaft) {
    m_bodies[0] = &crankshaft->m_body;
}

void Dynamometer::calculate(Output *output, atg_scs::SystemState *state) {
    output->J[0][0] = 0;
    output->J[0][1] = 0;
    output->J[0][2] = 1;

    output->J_dot[0][0] = 0;
    output->J_dot[0][1] = 0;
    output->J_dot[0][2] = 0;

    output->ks[0] = m_ks;
    output->kd[0] = m_kd;

    output->C[0] = 0;

    // Voxelwright: <= 0, as Engine::isSpinningCw has it, so a crank at rest is held running forwards.
    if (m_bodies[0]->v_theta <= 0) {
        output->v_bias[0] = m_rotationSpeed;
        output->limits[0][0] = (m_hold && m_enabled) ? -m_maxTorque : 0.0;
        output->limits[0][1] = m_enabled ? m_maxTorque : 0.0;
    }
    else {
        output->v_bias[0] = -m_rotationSpeed;
        output->limits[0][0] = m_enabled ? -m_maxTorque : 0.0;
        output->limits[0][1] = (m_hold && m_enabled) ? m_maxTorque : 0.0;
    }

    if (m_torqueControl && m_enabled) {
        // Both limits at the wanted torque: the solver's clamp leaves it nothing else to apply.
        const double t = (m_bodies[0]->v_theta <= 0) ? m_torque : -m_torque;
        output->limits[0][0] = t;
        output->limits[0][1] = t;
    }
}

double Dynamometer::getTorque() const {
    return (m_bodies[0]->v_theta > 0)
        ? -atg_scs::Constraint::F_t[0][0]
        : atg_scs::Constraint::F_t[0][0];
}
