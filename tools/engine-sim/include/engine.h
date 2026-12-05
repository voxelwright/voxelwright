#ifndef ATG_ENGINE_SIM_ENGINE_H
#define ATG_ENGINE_SIM_ENGINE_H

#include "part.h"

#include "piston.h"
#include "connecting_rod.h"
#include "crankshaft.h"
#include "cylinder_bank.h"
#include "cylinder_head.h"
#include "exhaust_system.h"
#include "ignition_module.h"
#include "intake.h"
#include "combustion_chamber.h"
#include "units.h"
#include "throttle.h"

#include <string>

class Simulator;
class Vehicle;
class Transmission;
class Engine : public Part {
    public:
        struct Parameters {
            int cylinderBanks;
            int cylinderCount;
            int crankshaftCount;
            int exhaustSystemCount;
            int intakeCount;

            std::string name;

            double starterTorque = units::torque(90.0, units::ft_lb);
            double starterSpeed = units::rpm(200);
            double redline = units::rpm(6500);
            double dynoMinSpeed = units::rpm(1000);
            double dynoMaxSpeed = units::rpm(6500);
            double dynoHoldStep = units::rpm(100);

            Throttle *throttle;

            double initialSimulationFrequency;
            double initialHighFrequencyGain;
            double initialNoise;
            double initialJitter;

            // Voxelwright (#715): how the exhaust's sound is made. tailpipe 0 is upstream's (header
            // pressure, hf_gain, noise, jitter); above 0 it is the sound a tailpipe radiates, in pascals a
            // metre away (PistonEngineSimulator::writeTailpipeToSynthesizer), scaled by this number, and
            // hf_gain, noise and jitter are not used. silencerLoss: how much the silencers take off the
            // pulses that pass them as waves, dB (15 is a road car; less is a louder, raspier pipe).
            // flowNoise scales the hiss of the gas through the exhaust valves on top of that loss (a
            // silencer's packing takes more off hiss than off the pulses; 0 is none).
            double tailpipe = 0.0;
            double silencerLoss = 15.0;
            double flowNoise = 0.5;

            // Voxelwright (#715): the engine's own noise, beside what leaves the tailpipe, all 0 (none)
            // unless an engine asks. bodyNoise: the sound its block and covers radiate from the piston
            // slaps, the valves seating and the rubbing of its parts, as a multiple of the estimate in
            // PistonEngineSimulator::writeBodyToSynthesizer. intakeNoise: the same for the hiss of the
            // air jetting past the throttle plate. engineDistance (m) and bayLoss (dB): how far the
            // engine is from the listener, who stands a metre behind the tailpipe, and what the bonnet
            // and body take off its sound. cylinderSpread: how much the cylinders' ports differ from one
            // another, as a deviation (0.03 is a production engine); CombustionChamber::setTolerance.
            double bodyNoise = 0.0;
            double intakeNoise = 0.0;
            double engineDistance = 4.0;
            double bayLoss = 10.0;
            double cylinderSpread = 0.0;
        };

    public:
        Engine();
        virtual ~Engine();

        void initialize(const Parameters &params);
        virtual void destroy();

        std::string getName() const { return m_name; }

        virtual Crankshaft *getOutputCrankshaft() const;
        virtual void setSpeedControl(double s);
        virtual double getSpeedControl();
        virtual void setThrottle(double throttle);
        virtual double getThrottle() const;
        virtual double getThrottlePlateAngle() const;
        virtual void calculateDisplacement();
        double getDisplacement() const { return m_displacement; }
        virtual double getIntakeFlowRate() const;
        virtual void update(double dt);

        virtual double getManifoldPressure() const;
        virtual double getIntakeAfr() const;
        virtual double getExhaustO2() const;
        virtual double getRpm() const;
        virtual double getSpeed() const;
        virtual bool isSpinningCw() const;

        virtual void resetFuelConsumption();
        virtual double getTotalFuelMassConsumed() const;
        double getTotalVolumeFuelConsumed() const;

        inline double getStarterTorque() const { return m_starterTorque; }
        inline double getStarterSpeed() const { return m_starterSpeed; }
        inline double getRedline() const { return m_redline; }
        inline double getDynoMinSpeed() const { return m_dynoMinSpeed; }
        inline double getDynoMaxSpeed() const { return m_dynoMaxSpeed; }
        inline double getDynoHoldStep() const { return m_dynoHoldStep; }

        int getCylinderBankCount() const { return m_cylinderBankCount; }
        int getCylinderCount() const { return m_cylinderCount; }
        int getCrankshaftCount() const { return m_crankshaftCount; }
        int getExhaustSystemCount() const { return m_exhaustSystemCount; }
        int getIntakeCount() const { return m_intakeCount; }
        int getMaxDepth() const;

        Crankshaft *getCrankshaft(int i) const { return &m_crankshafts[i]; }
        CylinderBank *getCylinderBank(int i) const { return &m_cylinderBanks[i]; }
        CylinderHead *getHead(int i) const { return &m_heads[i]; }
        Piston *getPiston(int i) const { return &m_pistons[i]; }
        ConnectingRod *getConnectingRod(int i) const { return &m_connectingRods[i]; }
        IgnitionModule *getIgnitionModule() { return &m_ignitionModule; }
        ExhaustSystem *getExhaustSystem(int i) const { return &m_exhaustSystems[i]; }
        Intake *getIntake(int i) const { return &m_intakes[i]; }
        CombustionChamber *getChamber(int i) const { return &m_combustionChambers[i]; }
        Fuel *getFuel() { return &m_fuel; }

        double getSimulationFrequency() const { return m_initialSimulationFrequency; }
        double getInitialHighFrequencyGain() const { return m_initialHighFrequencyGain; }
        double getInitialNoise() const { return m_initialNoise; }
        double getInitialJitter() const { return m_initialJitter; }
        double getTailpipe() const { return m_tailpipe; }
        double getSilencerLoss() const { return m_silencerLoss; }
        double getFlowNoise() const { return m_flowNoise; }
        double getBodyNoise() const { return m_bodyNoise; }
        double getIntakeNoise() const { return m_intakeNoise; }
        double getEngineDistance() const { return m_engineDistance; }
        double getBayLoss() const { return m_bayLoss; }
        double getCylinderSpread() const { return m_cylinderSpread; }

        virtual Simulator *createSimulator(Vehicle *vehicle, Transmission *transmission);

    protected:
        std::string m_name;

        Crankshaft *m_crankshafts;
        int m_crankshaftCount;

        CylinderBank *m_cylinderBanks;
        CylinderHead *m_heads;
        int m_cylinderBankCount;

        Piston *m_pistons;
        ConnectingRod *m_connectingRods;
        CombustionChamber *m_combustionChambers;
        int m_cylinderCount;

        double m_starterTorque;
        double m_starterSpeed;
        double m_redline;
        double m_dynoMinSpeed;
        double m_dynoMaxSpeed;
        double m_dynoHoldStep;

        double m_initialSimulationFrequency;
        double m_initialHighFrequencyGain;
        double m_initialNoise;
        double m_initialJitter;
        double m_tailpipe;
        double m_silencerLoss;
        double m_flowNoise;
        double m_bodyNoise;
        double m_intakeNoise;
        double m_engineDistance;
        double m_bayLoss;
        double m_cylinderSpread;

        ExhaustSystem *m_exhaustSystems;
        int m_exhaustSystemCount;

        Intake *m_intakes;
        int m_intakeCount;

        IgnitionModule m_ignitionModule;
        Fuel m_fuel;

        Throttle *m_throttle;

        double m_throttleValue;
        double m_displacement;
};

#endif /* ATG_ENGINE_SIM_ENGINE_H */
