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
        }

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
};

#endif /* ATG_ENGINE_SIM_ENGINE_SYNTHESIZER_H */
