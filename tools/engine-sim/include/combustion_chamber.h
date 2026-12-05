#ifndef ATG_ENGINE_SIM_COMBUSTION_CHAMBER_H
#define ATG_ENGINE_SIM_COMBUSTION_CHAMBER_H

#include "scs.h"

#include "piston.h"
#include "gas_system.h"
#include "cylinder_head.h"
#include "units.h"
#include "fuel.h"
#include "seeded_random.h"

class Engine;
class CombustionChamber : public atg_scs::ForceGenerator {
    public:
        struct Parameters {
            Piston *Piston;
            CylinderHead *Head;
            Fuel *Fuel;
            Function *MeanPistonSpeedToTurbulence;

            double StartingPressure;
            double StartingTemperature;
            double CrankcasePressure;
        };

        struct FlameEvent {
            double lit_n = 0;
            double total_n = 0;
            double percentageLit = 0;
            double efficiency = 1.0;
            double flameSpeed = 0.0;

            double lastVolume = 0.0;
            double travel_x = 0.0;
            double travel_y = 0.0;
            GasSystem::Mix globalMix;

            // Voxelwright: this burn's own draw (see CombustionChamber::ignite).
            double kernelDelay = 0.0;   // seconds before the flame leaves the plug
            double quenchAt = 2.0;      // share of the charge at which the flame goes out; over 1 is a whole burn
        };

        // Voxelwright: what the last spark met and drew, and how the cycle before it went,
        // for calibrating the cycle-to-cycle model against published numbers (engine-sim-render --trace).
        struct CycleRecord {
            int count = 0;              // sparks so far
            double residual = 0.0;      // share of the charge that is burned gas from before
            double instability = 0.0;   // 0 steady .. 1 at the edge of misfiring
            double speedFactor = 1.0;   // this burn's flame speed against the mean
            double kernelDelay = 0.0;   // seconds
            double efficiency = 0.0;
            bool partial = false;
            bool misfire = false;
            double lastWork = 0.0;      // net indicated work of the cycle that just ended, J
            double lastPeakPressure = 0.0;
        };

        struct FrictionModelParams {
            double frictionCoeff = 0.06;
            double breakawayFriction = units::force(50, units::N);
            double breakawayFrictionVelocity = units::distance(0.1, units::m);
            double viscousFrictionCoefficient = units::force(20, units::N);
        };

    public:
        CombustionChamber();
        virtual ~CombustionChamber();

        void initialize(const Parameters &params);
        void destroy();
        void setEngine(Engine *engine) { m_engine = engine; }
        // Voxelwright: every chamber draws from its own stream of one seed.
        void seed(uint64_t seed, int cylinder) {
            m_random.seed(seed, (uint64_t)cylinder + 1);
            m_impactRandom.seed(seed, (uint64_t)cylinder + 0x51A9);
        }
        // Voxelwright (#715): no engine's cylinders are alike. Each gets its own port flows, drawn once
        // from the cylinder's number (never from the run's seed: it is the same engine at every speed),
        // `spread` wide as a deviation. 0 is upstream's identical cylinders.
        void setTolerance(double spread, int cylinder);
        // Voxelwright (#715): what the piston and the valves of this cylinder did to the engine's body
        // in the step just taken (see mechanics()): the energy of their impacts, J, and the power its
        // rubbing turned to heat, W.
        void mechanics(double dt);
        double getImpactEnergy() const { return m_impactEnergy; }
        double getFrictionPower() const { return m_frictionPower; }
        const CycleRecord &lastCycle() const { return m_cycle; }
        virtual void apply(atg_scs::SystemState *system);

        CylinderHead *getCylinderHead() const { return m_head; }
        Piston *getPiston() const { return m_piston; }

        double getFrictionForce() const;
        double getVolume() const;
        double pistonSpeed() const;
        double calculateMeanPistonSpeed() const;
        double calculateFiringPressure() const;

        bool isLit() const { return m_lit; }
        bool popLitLastFrame();

        void ignite();
        void update(double dt);
        void flow(double dt);

        double lastEventAfr() const;

        double getLastIterationExhaustFlow() const { return m_exhaustFlow; }

        void resetLastTimestepExhaustFlow() { m_lastTimestepTotalExhaustFlow = 0; }
        double getLastTimestepExhaustFlow() const { return m_lastTimestepTotalExhaustFlow; }

        void resetLastTimestepIntakeFlow() { m_lastTimestepTotalIntakeFlow = 0; }

        // Voxelwright: the sound energy the gas made rushing through the exhaust valve since the last
        // reset, J (see flow()).
        void resetValveNoise() { m_valveNoiseEnergy = 0; }
        double getValveNoiseEnergy() const { return m_valveNoiseEnergy; }
        double getLastTimestepIntakeFlow() const { return m_lastTimestepTotalIntakeFlow; }

        Function *m_meanPistonSpeedToTurbulence;
        GasSystem m_system;
        GasSystem m_intakeRunnerAndManifold;
        GasSystem m_exhaustRunnerAndPrimary;
        FlameEvent m_flameEvent;
        bool m_lit;

        FrictionModelParams m_frictionModel;

        double m_peakTemperature;
        double m_nBurntFuel;

    protected:
        double calculateFrictionForce(double v) const;
        double scatter();
        void updateCycleStates();

        double m_intakeFlowRate;
        double m_exhaustFlowRate;

        double m_manifoldToRunnerFlowRate;
        double m_primaryToCollectorFlowRate;
        double m_cylinderCrossSectionSurfaceArea;
        double m_cylinderWidthApproximation;

        double m_lastTimestepTotalExhaustFlow;
        double m_lastTimestepTotalIntakeFlow;
        double m_exhaustFlow;

        double m_crankcasePressure;

        double *m_pressure;
        double *m_pistonSpeed;
        static constexpr int StateSamples = 256;

        // Voxelwright: the cycle-to-cycle model's numbers (see ignite()); each is scaled by the fuel's
        // cyclic_variation. Deviation of the log of flame speed, the kernel's mean wait, and the chance of
        // a partial burn or a misfire, for a clean charge and at the dilution limit. Set against steady
        // recordings of three real idles: a six idling by itself then turns within about 1% of its mean
        // from cycle to cycle and is 0.87 to 0.91 like itself one cycle later (the recordings: 0.5 to 1%,
        // 0.82 to 0.93), with the work of a burn varying about 5% at idle and 2% under load (Heywood
        // 9.4: 5 to 15%, and 1 to 3%). Half as much again (0.06, 0.0002, 0.25) wandered twice as far as
        // the recordings. A healthy engine stumbles at idle about twice a minute and never under load;
        // a tired one is the fuel's cyclic_variation and misfire above 1.
        static constexpr double SPEED_SIGMA_CLEAN = 0.02;
        static constexpr double SPEED_SIGMA_DILUTE = 0.04;
        static constexpr double KERNEL_DELAY_CLEAN = 0.00002;
        static constexpr double KERNEL_DELAY_DILUTE = 0.00015;
        static constexpr double PARTIAL_CLEAN = 0.0;
        static constexpr double PARTIAL_AT_LIMIT = 0.002;
        static constexpr double MISFIRE_AT_LIMIT = 0.0005;
        // The share kept of upstream's own draw of burning efficiency, which alone scattered an idling
        // engine's work by a quarter and so its speed by tens of rpm, far more than an engine's.
        static constexpr double EFFICIENCY_SHARE = 0.1;

        // Voxelwright: the share of a Mach 1 jet's kinetic power that leaves as sound; times Mach^5
        // for any other jet (Lighthill's figure for cold jets is about 1e-4 x Mach^5), up to
        // JET_MACH_LIMIT. The limit is set by ear's stand-in, not derived: at Mach 2 a full-throttle
        // render's bands above 2 kHz sat at the top of the 25 dB spread of four recordings of revving
        // engines, at 1.4 (a pressure ratio of about 3 across the valve) inside it.
        static constexpr double JET_ACOUSTIC_EFFICIENCY = 1e-4;

        // Voxelwright (#715): the piston's slap and the valves' seating (mechanics()).
        // SLAP_CLEARANCE: the gap between piston and bore as a share of the bore (about 0.05 mm on an
        // 82 mm bore, warm). SLAP_FORCE: the side force, N, the piston must feel one way and then the
        // other before it is taken to have crossed (the solver's force chatters about zero).
        // VALVE_RAMP: how fast a cam's closing ramp sets a valve down, metres a radian of camshaft
        // (0.015 mm a degree); the simulator's lobes have no ramp of their own. VALVE_MASS: a valve
        // with its share of spring and retainer, kg; an engine here has two of each a cylinder.
        // IMPACT_SCATTER: the oil film and the piston's rocking make every impact different; the
        // deviation of the logarithm of its energy.
        static constexpr double SLAP_CLEARANCE = 6e-4;
        static constexpr double SLAP_FORCE = 20.0;
        static constexpr double VALVE_RAMP = 8.6e-4;
        static constexpr double VALVE_MASS = 0.08;
        static constexpr double IMPACT_SCATTER = 0.8;
        static constexpr double JET_MACH_LIMIT = 1.4;

        bool m_litLastFrame;

        SeededRandom m_random;
        SeededRandom m_impactRandom;
        double m_impactEnergy = 0;
        double m_frictionPower = 0;
        int m_wallSide = 0;
        double m_wallLeft = 0;
        double m_mechanicsTime = 0;
        double m_lastIntakeLift = 0;
        double m_lastExhaustLift = 0;
        double m_intakeTrim = 1.0;
        double m_exhaustTrim = 1.0;
        CycleRecord m_cycle;
        double m_valveNoiseEnergy;
        double m_cycleWork;
        double m_cyclePeakPressure;
        double m_lastVolume;

        Piston *m_piston;
        CylinderHead *m_head;
        Engine *m_engine;
        Fuel *m_fuel;
};

#endif /* ATG_ENGINE_SIM_COMBUSTION_CHAMBER_H */
