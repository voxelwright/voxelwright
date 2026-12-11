#ifndef ATG_ENGINE_SIM_ENGINE_SYNTHESIZER_H
#define ATG_ENGINE_SIM_ENGINE_SYNTHESIZER_H

#include "convolution_filter.h"
#include "leveling_filter.h"
#include "derivative_filter.h"
#include "low_pass_filter.h"
#include "jitter_filter.h"
#include "ring_buffer.h"
#include "butterworth_low_pass_filter.h"
#include "seeded_random.h"

#include <cinttypes>
#include <thread>
#include <vector>
#include <mutex>
#include <atomic>
#include <condition_variable>

class Synthesizer {
    public:
        // Direct Form II Transposed biquad for physical exhaust/intake/block acoustic shaping.
        struct Biquad {
            float b0 = 1.0f, b1 = 0.0f, b2 = 0.0f, a1 = 0.0f, a2 = 0.0f;
            float z1 = 0.0f, z2 = 0.0f;
            void setLowPass(float fc, float q, float sr);
            void setHighPass(float fc, float q, float sr);
            void setBandPass(float fc, float q, float sr);
            void setPeaking(float fc, float q, float gainDb, float sr);
            void setLowShelf(float fc, float q, float gainDb, float sr);
            inline float f(float x) {
                const float y = b0 * x + z1;
                z1 = b1 * x - a1 * y + z2;
                z2 = b2 * x - a2 * y;
                return y;
            }
        };

        static constexpr int AUX_CHANNELS = 3; // [0]=intake wave, [1]=block force, [2]=mechanical+throttle bed RMS

        struct AudioParameters {
            float volume = 1.0f;
            float convolution = 1.0f;
            float dF_F_mix = 0.01f;
            float inputSampleNoise = 0.5f;
            float inputSampleNoiseFrequencyCutoff = 10000.0f;
            float airNoise = 1.0f;
            float airNoiseFrequencyCutoff = 2000.0f;
            float levelerTarget = 30000.0f;
            float levelerMaxGain = 1.9f;
            float levelerMinGain = 0.00001f;
            // Low-pass on each exhaust input before synthesis (upstream fd005fe hard-coded 1900 Hz, no reason given).
            float inputLowPass = 1900.0f;
            // Voxelwright: when true (tailpipe > 0), replaces upstream's scooped WAV IR + jitter path
            // with physically parameterized exhaust body, intake induction, block sub-body, and steady bay noise.
            bool physicalExhaust = false;
            float exhaustLengthM = 3.0f;
            float silencerLossDb = 15.0f;
        };

        struct Parameters {
            int inputChannelCount = 1;
            int inputBufferSize = 1024;
            int audioBufferSize = 44100;
            float inputSampleRate = 10000;
            float audioSampleRate = 44100;
            AudioParameters initialAudioParameters;
        };

        struct InputChannel {
            RingBuffer<float> data;
            float *transferBuffer = nullptr;
            double lastInputSample = 0.0f;
        };

        struct ProcessingFilters {
            ConvolutionFilter convolution;
            DerivativeFilter derivative;
            JitterFilter jitterFilter;
            ButterworthLowPassFilter<float> airNoiseLowPass;
            LowPassFilter inputDcFilter;
            ButterworthLowPassFilter<double> antialiasing;

            // Voxelwright: the exhaust's flow noise (the hiss of the gas through the valves), made here
            // at the audio rate from its own seeded generator and shaped to the band that gets through a
            // silencer; the simulator gives its level in the exhaust's second input.
            ButterworthLowPassFilter<double> flowNoiseLevel;
            SeededRandom flowNoiseRandom;
            LowPassFilter flowNoiseLow;
            ButterworthLowPassFilter<float> flowNoiseHigh;
            LowPassFilter flowNoiseAir, flowNoiseAir2;

            // Voxelwright: physical exhaust body shaper (replaces notched legacy WAV IR when physicalExhaust is true).
            Biquad exhaustSubShelf;
            Biquad exhaustBody1;
            Biquad exhaustBody2;
            Biquad exhaustSilencerLp;
            Biquad flowNoiseTilt;
            float turbEnv = 0.0f;
        };

        struct AuxFilters {
            // Aux 0: Intake / airbox induction
            ButterworthLowPassFilter<double> intakeAa;
            DerivativeFilter intakeDeriv;
            Biquad intakeHp;
            Biquad intakeRes1;
            Biquad intakeRes2;
            Biquad intakeLp;
            // Aux 1: Engine-block / chassis torque sub-body
            ButterworthLowPassFilter<double> blockAa;
            LowPassFilter blockDc;
            Biquad blockSubRes;
            Biquad blockLp;
            // Aux 2: Steady mechanical + throttle-plate engine-bay bed
            ButterworthLowPassFilter<double> mechLevelLp;
            SeededRandom mechRng;
            Biquad mechHp;
            Biquad mechMidPeak;
            Biquad mechLp;
            // Pink-noise state (Paul Kellet 3-pole) for organic engine-bay broadband texture
            float pk0 = 0.0f, pk1 = 0.0f, pk2 = 0.0f;
            // Subtle Poisson valvetrain/injector micro-transients (uncorrelated with firing phase)
            float clickEnv = 0.0f;
            Biquad clickBp;
        };

        static constexpr float FlowNoiseLowCutoff = 220.0f;
        static constexpr float FlowNoiseHighCutoff = 2800.0f;
        static constexpr float FlowNoiseAirCutoff = 5500.0f;
        static constexpr float FlowNoiseAir = 0.22f;
        static constexpr float FlowNoiseLevelCutoff = 600.0f;

    public:
        Synthesizer();
        ~Synthesizer();

        void initialize(const Parameters &p);
        void initializeImpulseResponse(
            const int16_t *impulseResponse,
            unsigned int samples,
            float volume,
            int index);
        void startAudioRenderingThread();
        void endAudioRenderingThread();
        void destroy();

        int readAudioOutput(int samples, int16_t *buffer);

        // Voxelwright: `data` holds 2*E + AUX_CHANNELS numbers: E exhaust waves, E flow-noise levels,
        // then intake wave, block force, and mechanical+throttle steady bed RMS.
        void writeInput(const double *data);
        void endInputBlock();

        void waitProcessed();

        void audioRenderingThread();
        void renderAudio();

        double getLatency() const;

        int inputDelta(int s1, int s0) const;
        double inputDistance(double s1, double s0) const;

        void setInputSampleRate(double sampleRate);
        double getInputSampleRate() const { return m_inputSampleRate; }

        int16_t renderAudio(int inputOffset);
        float renderSample(int inputOffset);
        int renderOffline(std::vector<float> *out);

        double getLevelerGain();
        AudioParameters getAudioParameters();
        void setAudioParameters(const AudioParameters &params);
        void seedFlowNoise(uint64_t seed) {
            for (int i = 0; i < m_inputChannelCount; ++i) m_filters[i].flowNoiseRandom.seed(seed, (uint64_t)i + 0x715);
            m_aux.mechRng.seed(seed ^ 0xbeefULL, 0x999);
        }

    //protected:
        ButterworthLowPassFilter<float> m_antialiasing;
        LevelingFilter m_levelingFilter;
        InputChannel *m_inputChannels;
        AudioParameters m_audioParameters;
        int m_inputChannelCount;
        int m_totalInputChannels = 0;
        int m_inputBufferSize;
        int m_inputSamplesRead;
        int m_latency;
        double m_inputWriteOffset;
        double m_lastInputSampleOffset;

        RingBuffer<int16_t> m_audioBuffer;
        int m_audioBufferSize;

        float m_inputSampleRate;
        float m_audioSampleRate;

        std::thread *m_thread;
        std::atomic<bool> m_run;
        bool m_processed;

        std::mutex m_inputLock;
        std::mutex m_lock0;
        std::condition_variable m_cv0;

        ProcessingFilters *m_filters;
        AuxFilters m_aux;

        float m_flowNoiseNorm = 1.0f;
        float m_mechNoiseNorm = 1.0f;
        void updatePhysicalFilters();
};

#endif /* ATG_ENGINE_SIM_ENGINE_SYNTHESIZER_H */
