#include "../include/ignition_module.h"

#include "../include/utilities.h"
#include "../include/constants.h"
#include "../include/units.h"

#include <cmath>

IgnitionModule::IgnitionModule() {
    m_plugs = nullptr;
    m_crankshaft = nullptr;
    m_timingCurve = nullptr;
    m_cylinderCount = 0;
    m_lastCrankshaftAngle = 0.0;
    m_enabled = false;
    m_revLimitTimer = 0.0;
    m_revLimit = 0;
    m_limiterDuration = 0;
}

IgnitionModule::~IgnitionModule() {
    assert(m_plugs == nullptr);
}

void IgnitionModule::destroy() {
    delete[] m_plugs;

    m_plugs = nullptr;
    m_cylinderCount = 0;
}

void IgnitionModule::initialize(const Parameters &params) {
    m_cylinderCount = params.cylinderCount;
    m_plugs = new SparkPlug[m_cylinderCount];
    m_crankshaft = params.crankshaft;
    m_timingCurve = params.timingCurve;
    m_revLimit = params.revLimit;
    m_limiterDuration = params.limiterDuration;
}

void IgnitionModule::setFiringOrder(int cylinderIndex, double angle) {
    assert(cylinderIndex < m_cylinderCount);

    m_plugs[cylinderIndex].angle = angle;
    m_plugs[cylinderIndex].enabled = true;
}

void IgnitionModule::reset() {
    m_lastCrankshaftAngle = m_crankshaft->getCycleAngle();
    resetIgnitionEvents();
}

void IgnitionModule::update(double dt) {
    const double cycleAngle = m_crankshaft->getCycleAngle();
    const double fourPi = 4 * constants::pi;
    const double advance = getTimingAdvance();
    const bool forward = m_crankshaft->m_body.v_theta < 0;

    // Voxelwright (#715): a plug fires when the crank passes its angle less the advance. Upstream tested
    // whether that angle lay between the last step's crank angle and this one's, but the advance moves
    // with the engine's speed, so the spark's angle moves between steps too: when it stepped back across
    // the boundary the spark was never seen (about one in 330 at 4,500 rpm on a crank free to speed up
    // and slow down, each a lost burn and a thump), and upstream also lost a spark that fell in the
    // last step before the cycle wrapped. Here each plug keeps how far the crank is past its own spark
    // angle, and fires when that distance wraps, which a small move of the advance cannot hide.
    for (int i = 0; i < m_cylinderCount; ++i) {
        const double past = positiveMod(cycleAngle - (m_plugs[i].angle - advance), fourPi);
        const double last = m_plugs[i].past;
        m_plugs[i].past = past;
        if (last < 0) continue;

        const bool passed = forward
            ? last - past > 0.5 * fourPi
            : past - last > 0.5 * fourPi;
        if (passed && m_enabled && m_revLimitTimer == 0) {
            m_plugs[i].ignitionEvent = m_plugs[i].enabled;
        }
    }

    m_revLimitTimer -= dt;
    if (std::fabs(m_crankshaft->m_body.v_theta) > m_revLimit) {
        m_revLimitTimer = m_limiterDuration;
    }

    if (m_revLimitTimer < 0) {
        m_revLimitTimer = 0;
    }

    m_lastCrankshaftAngle = cycleAngle;
}

bool IgnitionModule::getIgnitionEvent(int index) const {
    return m_plugs[index].ignitionEvent;
}

void IgnitionModule::resetIgnitionEvents() {
    for (int i = 0; i < m_cylinderCount; ++i) {
        m_plugs[i].ignitionEvent = false;
    }
}

double IgnitionModule::getTimingAdvance() {
    return m_timingCurve->sampleTriangle(-m_crankshaft->m_body.v_theta);
}

IgnitionModule::SparkPlug *IgnitionModule::getPlug(int i) {
    return &m_plugs[((i % m_cylinderCount) + m_cylinderCount) % m_cylinderCount];
}
