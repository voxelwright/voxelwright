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
        };

        // Voxelwright: the flow noise's shape before the exhaust's response: a hump from a few hundred
        // hertz to two kilohertz, and above it a share of the white noise itself (FlowNoiseAir, over two
        // one-pole corners at FlowNoiseAirCutoff), because the hump alone left the top octave empty
        // (-58 to -70 dB of the whole in the 8 kHz band) where every recording has air (-25 to -39).
        // After the response the bands fall from two kilohertz up roughly as exhaust recordings do
        // (#715); the 8 kHz band is still some 7 dB under them, which is the response's own roll-off.
        // The level may move as fast as a burst a firing.
        static constexpr float FlowNoiseLowCutoff = 300.0f;
        static constexpr float FlowNoiseHighCutoff = 2000.0f;
        static constexpr float FlowNoiseAirCutoff = 6000.0f;
        static constexpr float FlowNoiseAir = 0.3f;
        static constexpr float FlowNoiseLevelCutoff = 1500.0f;

        // Voxelwright (#715): the engine's own noise comes in two more inputs after the exhausts': the
        // mean square pressure, Pa^2 at the listener, of the sound its body radiates and of its
        // intake's hiss (PistonEngineSimulator::writeBodyToSynthesizer). Neither passes the exhaust's
        // low-pass or its impulse response: they do not come down the pipe.
        //
        // The body's sound is noise at that level through the body's own ring: BodyModes resonances
        // from BodyFirstMode up, BodyModeStep apart, each BodyQ sharp. An engine's block, sump and
        // covers have many modes from a few hundred hertz up, and gaskets and oil that damp them. A
        // mode's energy falls by BodySlope powers of its frequency above BodyCorner (a struck
        // structure takes less of a blow's energy into its higher modes), and the bonnet and body pass
        // less of the highs: two gentle corners at BodyBay. First mode and corner are for a block
        // BodyLength long and move up for a shorter one. These numbers are a typical engine's, set so
        // the idle's bands from 500 Hz to 4 kHz fall as a recorded idle's do; they are not measured
        // from any one engine.
        static constexpr int BodyChannels = 2;
        static constexpr int BodyModes = 24;
        static constexpr float BodyFirstMode = 300.0f;
        static constexpr float BodyModeStep = 1.11f;
        static constexpr float BodyQ = 10.0f;
        static constexpr float BodyCorner = 450.0f;
        static constexpr float BodySlope = 1.0f;
        static constexpr float BodyBay = 1100.0f;
        static constexpr float BodyLength = 0.55f;
        // The intake's hiss: a jet's noise is mostly above the range of hearing and a wall passes its
        // low end best, so what is left is broad, between two gentle corners. It then leaves the same
        // bay as the body's sound, past the same two corners at BodyBay.
        static constexpr float IntakeHissLow = 1200.0f;
        static constexpr float IntakeHissHigh = 5000.0f;

    public:
        Synthesizer();
        ~Synthesizer();

        void initialize(const Parameters &p);
        // Voxelwright: the body's ring for an engine whose longest bank is `blockLength` metres. `identity`
        // spreads the modes a little differently for each kind of engine, never by the run's seed.
        void initializeBody(double blockLength, uint64_t identity);
        void initializeImpulseResponse(
            const int16_t *impulseResponse,
            unsigned int samples,
            float volume,
            int index);
        void startAudioRenderingThread();
        void endAudioRenderingThread();
        void destroy();

        int readAudioOutput(int samples, int16_t *buffer);

        // Voxelwright: `data` holds two numbers an input channel: the sound input for each exhaust, then
        // the flow-noise level for each (0 for none).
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
        // Voxelwright: another run of the flow noise (engine-sim-render --seed).
        void seedFlowNoise(uint64_t seed) {
            for (int i = 0; i < m_inputChannelCount; ++i) m_filters[i].flowNoiseRandom.seed(seed, (uint64_t)i + 0x715);
            m_bodyRandom.seed(seed, 0xB0D1);
            m_intakeRandom.seed(seed, 0x1A7A);
        }
        int channelCount() const { return 2 * m_inputChannelCount + BodyChannels; }

    //protected:
        ButterworthLowPassFilter<float> m_antialiasing;
        LevelingFilter m_levelingFilter;
        InputChannel *m_inputChannels;
        AudioParameters m_audioParameters;
        int m_inputChannelCount;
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

        // Voxelwright: the white noise's level after the band filters, so the flow noise's level is its rms.
        float m_flowNoiseNorm = 1.0f;

        // Voxelwright: the engine's own noise (see BodyChannels).
        struct BodyMode { float b0 = 0, a1 = 0, a2 = 0, gain = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0; };
        float bodyRing(float x) {
            float out = 0;
            for (BodyMode &m : m_bodyModes) {
                const float y = m.b0 * (x - m.x2) - m.a1 * m.y1 - m.a2 * m.y2;
                m.x2 = m.x1; m.x1 = x; m.y2 = m.y1; m.y1 = y;
                out += m.gain * y;
            }
            return m_bodyBay2.fast_f(m_bodyBay.fast_f(out));
        }
        BodyMode m_bodyModes[BodyModes];
        SeededRandom m_bodyRandom, m_intakeRandom;
        LowPassFilter m_intakeLow, m_intakeHigh, m_intakeBay, m_intakeBay2, m_bodyBay, m_bodyBay2;
        float m_bodyNorm = 1.0f, m_intakeNorm = 1.0f;
        bool m_bodyOn = false;
};

#endif /* ATG_ENGINE_SIM_ENGINE_SYNTHESIZER_H */
