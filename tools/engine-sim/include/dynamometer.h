#ifndef ATG_ENGINE_SIM_DYNAMOMETER_H
#define ATG_ENGINE_SIM_DYNAMOMETER_H

#include "scs.h"

#include "crankshaft.h"

class Dynamometer : public atg_scs::Constraint {
    public:
        Dynamometer();
        virtual ~Dynamometer();

        void connectCrankshaft(Crankshaft *crankshaft);
        virtual void calculate(Output *output, atg_scs::SystemState *state);
        double getTorque() const;

        double m_rotationSpeed;
        double m_ks;
        double m_kd;
        double m_maxTorque;

        bool m_hold;
        bool m_enabled;

        // Voxelwright: when set (and enabled) the dyno applies exactly m_torque against the crank's
        // turning (negative motors it), whatever the speed: a brake, not a clamp. The speed is then the
        // engine's own to keep, and whoever drives the dyno trims m_torque (engine-sim-render does).
        bool m_torqueControl;
        double m_torque;
};

#endif /* ATG_ENGINE_SIM_DYNAMOMETER_H */
