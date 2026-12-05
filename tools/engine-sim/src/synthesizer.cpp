#include "../include/synthesizer.h"

#include "../include/utilities.h"

#include <cassert>
#include <cmath>

#undef min
#undef max

Synthesizer::Synthesizer() {
    m_inputChannels = nullptr;
    m_inputChannelCount = 0;
    m_inputBufferSize = 0;
    m_inputWriteOffset = 0.0;
    m_inputSamplesRead = 0;

    m_audioBufferSize = 0;

    m_inputSampleRate = 0.0;
    m_audioSampleRate = 0.0;

    m_lastInputSampleOffset = 0.0;

    m_run = true;
    m_thread = nullptr;
    m_filters = nullptr;
}

Synthesizer::~Synthesizer() {
    assert(m_inputChannels == nullptr);
    assert(m_thread == nullptr);
    assert(m_filters == nullptr);
}

void Synthesizer::initialize(const Parameters &p) {
    m_inputChannelCount = p.inputChannelCount;
    m_inputBufferSize = p.inputBufferSize;
    m_inputWriteOffset = p.inputBufferSize;
    m_audioBufferSize = p.audioBufferSize;
    m_inputSampleRate = p.inputSampleRate;
    m_audioSampleRate = p.audioSampleRate;
    m_audioParameters = p.initialAudioParameters;

    m_inputSamplesRead = 0;

    m_inputWriteOffset = 0;
    m_processed = true;

    m_audioBuffer.initialize(p.audioBufferSize);
    // Voxelwright: two buffers an exhaust, its sound input then its flow-noise level.
    // Then two for the engine's own noise (BodyChannels).
    m_inputChannels = new InputChannel[(size_t)channelCount()];
    for (int i = 0; i < channelCount(); ++i) {
        m_inputChannels[i].transferBuffer = new float[p.inputBufferSize];
        m_inputChannels[i].data.initialize(p.inputBufferSize);
    }

    m_filters = new ProcessingFilters[p.inputChannelCount];
    for (int i = 0; i < p.inputChannelCount; ++i) {
        m_filters[i].airNoiseLowPass.setCutoffFrequency(
            m_audioParameters.airNoiseFrequencyCutoff, m_audioSampleRate);

        m_filters[i].derivative.m_dt = 1 / m_audioSampleRate;

        m_filters[i].inputDcFilter.setCutoffFrequency(10.0);
        m_filters[i].inputDcFilter.m_dt = 1 / m_audioSampleRate;

        m_filters[i].jitterFilter.initialize(
            10,
            m_audioParameters.inputSampleNoiseFrequencyCutoff,
            m_audioSampleRate);

        m_filters[i].antialiasing.setCutoffFrequency(m_audioParameters.inputLowPass, m_audioSampleRate);

        m_filters[i].flowNoiseLevel.setCutoffFrequency(FlowNoiseLevelCutoff, m_audioSampleRate);
        m_filters[i].flowNoiseRandom.seed(0x715, (uint64_t)i);
        m_filters[i].flowNoiseLow.setCutoffFrequency(FlowNoiseLowCutoff);
        m_filters[i].flowNoiseLow.m_dt = 1 / m_audioSampleRate;
        m_filters[i].flowNoiseHigh.setCutoffFrequency(FlowNoiseHighCutoff, m_audioSampleRate);
        m_filters[i].flowNoiseAir.setCutoffFrequency(FlowNoiseAirCutoff);
        m_filters[i].flowNoiseAir.m_dt = 1 / m_audioSampleRate;
        m_filters[i].flowNoiseAir2.setCutoffFrequency(FlowNoiseAirCutoff);
        m_filters[i].flowNoiseAir2.m_dt = 1 / m_audioSampleRate;
    }

    // What the band filters leave of white noise, measured once with filters of its own.
    {
        SeededRandom random(1);
        LowPassFilter low, air, air2;
        ButterworthLowPassFilter<float> high;
        low.setCutoffFrequency(FlowNoiseLowCutoff);
        low.m_dt = 1 / m_audioSampleRate;
        high.setCutoffFrequency(FlowNoiseHighCutoff, m_audioSampleRate);
        air.setCutoffFrequency(FlowNoiseAirCutoff);
        air.m_dt = 1 / m_audioSampleRate;
        air2.setCutoffFrequency(FlowNoiseAirCutoff);
        air2.m_dt = 1 / m_audioSampleRate;
        double sum = 0;
        const int n = 1 << 16;
        for (int i = 0; i < n; ++i) {
            const float white = (float)random.bipolar();
            const float top = white - air.fast_f(white);
            const float v = high.fast_f(white - low.fast_f(white)) + FlowNoiseAir * (top - air2.fast_f(top));
            if (i >= 4096) sum += (double)v * v;
        }
        m_flowNoiseNorm = (float)(1.0 / std::sqrt(sum / (n - 4096)));
    }

    m_bodyRandom.seed(0x715, 0xB0D1);
    m_intakeRandom.seed(0x715, 0x1A7A);
    initializeBody(BodyLength, 0);

    m_levelingFilter.p_target = m_audioParameters.levelerTarget;
    m_levelingFilter.p_maxLevel = m_audioParameters.levelerMaxGain;
    m_levelingFilter.p_minLevel = m_audioParameters.levelerMinGain;
    m_antialiasing.setCutoffFrequency(m_audioSampleRate * 0.45f, m_audioSampleRate);

    for (int i = 0; i < m_audioBufferSize; ++i) {
        m_audioBuffer.write(0);
    }
}

void Synthesizer::initializeBody(double blockLength, uint64_t identity) {
    const double pi = 3.14159265358979323846;
    const double scale = BodyLength / std::fmin(0.9, std::fmax(0.25, blockLength));
    SeededRandom detune;
    detune.seed(0xB10C, identity);
    double f = BodyFirstMode * scale;
    for (BodyMode &m : m_bodyModes) {
        // A band-pass of unit gain at its peak (the usual two-pole, two-zero form).
        const double at = std::fmin(0.45 * m_audioSampleRate, f * (1 + 0.04 * detune.bipolar()));
        const double w = 2 * pi * at / m_audioSampleRate;
        const double alpha = std::sin(w) / (2 * BodyQ);
        m = BodyMode();
        m.b0 = (float)(alpha / (1 + alpha));
        m.a1 = (float)(-2 * std::cos(w) / (1 + alpha));
        m.a2 = (float)((1 - alpha) / (1 + alpha));
        const double corner = BodyCorner * scale;
        m.gain = (float)(at <= corner ? 1.0 : std::pow(corner / at, 0.5 * BodySlope));
        f *= BodyModeStep;
    }

    m_bodyBay.setCutoffFrequency(BodyBay); m_bodyBay.m_dt = 1 / m_audioSampleRate;
    m_bodyBay2.setCutoffFrequency(BodyBay); m_bodyBay2.m_dt = 1 / m_audioSampleRate;

    // What the ring and the hiss's corners leave of white noise, measured once.
    {
        SeededRandom random(2);
        double sum = 0;
        const int n = 1 << 16;
        for (int i = 0; i < n; ++i) {
            const float v = bodyRing((float)random.bipolar());
            if (i >= 4096) sum += (double)v * v;
        }
        m_bodyNorm = (float)(1.0 / std::sqrt(sum / (n - 4096)));
        for (BodyMode &m : m_bodyModes) m.x1 = m.x2 = m.y1 = m.y2 = 0;
        m_bodyBay = LowPassFilter(); m_bodyBay2 = LowPassFilter();
        m_bodyBay.setCutoffFrequency(BodyBay); m_bodyBay.m_dt = 1 / m_audioSampleRate;
        m_bodyBay2.setCutoffFrequency(BodyBay); m_bodyBay2.m_dt = 1 / m_audioSampleRate;

        LowPassFilter low, high, bay, bay2;
        low.setCutoffFrequency(IntakeHissLow); low.m_dt = 1 / m_audioSampleRate;
        high.setCutoffFrequency(IntakeHissHigh); high.m_dt = 1 / m_audioSampleRate;
        bay.setCutoffFrequency(BodyBay); bay.m_dt = 1 / m_audioSampleRate;
        bay2.setCutoffFrequency(BodyBay); bay2.m_dt = 1 / m_audioSampleRate;
        sum = 0;
        for (int i = 0; i < n; ++i) {
            const float white = (float)random.bipolar();
            const float v = bay2.fast_f(bay.fast_f(high.fast_f(white - low.fast_f(white))));
            if (i >= 4096) sum += (double)v * v;
        }
        m_intakeNorm = (float)(1.0 / std::sqrt(sum / (n - 4096)));
    }
    m_intakeLow.setCutoffFrequency(IntakeHissLow); m_intakeLow.m_dt = 1 / m_audioSampleRate;
    m_intakeHigh.setCutoffFrequency(IntakeHissHigh); m_intakeHigh.m_dt = 1 / m_audioSampleRate;
    m_intakeBay.setCutoffFrequency(BodyBay); m_intakeBay.m_dt = 1 / m_audioSampleRate;
    m_intakeBay2.setCutoffFrequency(BodyBay); m_intakeBay2.m_dt = 1 / m_audioSampleRate;
    m_bodyOn = false;
}

void Synthesizer::initializeImpulseResponse(
    const int16_t *impulseResponse,
    unsigned int samples,
    float volume,
    int index)
{
    unsigned int clippedLength = 0;
    for (unsigned int i = 0; i < samples; ++i) {
        if (std::abs(impulseResponse[i]) > 100) {
            clippedLength = i + 1;
        }
    }

    const unsigned int sampleCount = std::min(10000U, clippedLength);
    m_filters[index].convolution.initialize(sampleCount);
    for (unsigned int i = 0; i < sampleCount; ++i) {
        m_filters[index].convolution.getImpulseResponse()[i] =
            volume * impulseResponse[i] / INT16_MAX;
    }
}

void Synthesizer::startAudioRenderingThread() {
    m_run = true;
    m_thread = new std::thread(&Synthesizer::audioRenderingThread, this);
}

void Synthesizer::endAudioRenderingThread() {
    if (m_thread != nullptr) {
        m_run = false;
        endInputBlock();

        m_thread->join();
        delete m_thread;

        m_thread = nullptr;
    }
}

void Synthesizer::destroy() {
    m_audioBuffer.destroy();

    for (int i = 0; i < channelCount(); ++i) {
        m_inputChannels[i].data.destroy();
    }
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].convolution.destroy();
    }

    delete[] m_inputChannels;
    delete[] m_filters;

    m_inputChannels = nullptr;
    m_filters = nullptr;

    m_inputChannelCount = 0;
}

int Synthesizer::readAudioOutput(int samples, int16_t *buffer) {
    std::lock_guard<std::mutex> lock(m_lock0);

    const int newDataLength = m_audioBuffer.size();
    if (newDataLength >= samples) {
        m_audioBuffer.readAndRemove(samples, buffer);
    }
    else {
        m_audioBuffer.readAndRemove(newDataLength, buffer);
        memset(
            buffer + newDataLength,
            0,
            sizeof(int16_t) * ((size_t)samples - newDataLength));
    }
    
    const int samplesConsumed = std::min(samples, newDataLength);

    return samplesConsumed;
}

void Synthesizer::waitProcessed() {
    {
        std::unique_lock<std::mutex> lk(m_lock0);
        m_cv0.wait(lk, [this] { return m_processed; });
    }
}

void Synthesizer::writeInput(const double *data) {
    m_inputWriteOffset += (double)m_audioSampleRate / m_inputSampleRate;
    if (m_inputWriteOffset >= (double)m_inputBufferSize) {
        m_inputWriteOffset -= (double)m_inputBufferSize;
    }

    for (int i = 0; i < channelCount(); ++i) {
        const bool level = i >= m_inputChannelCount;
        const bool own = i >= 2 * m_inputChannelCount;
        RingBuffer<float> &buffer = m_inputChannels[i].data;
        const double lastInputSample = m_inputChannels[i].lastInputSample;
        const size_t baseIndex = buffer.writeIndex();
        const double distance =
            inputDistance(m_inputWriteOffset, m_lastInputSampleOffset);
        double s =
            inputDistance(baseIndex, m_lastInputSampleOffset);
        for (; s <= distance; s += 1.0) {
            if (s >= m_inputBufferSize) s -= m_inputBufferSize;

            const double f = s / distance;
            const double sample = lastInputSample * (1 - f) + data[i] * f;

            buffer.write(own
                ? static_cast<float>(sample)
                : level
                ? m_filters[i - m_inputChannelCount].flowNoiseLevel.fast_f(static_cast<float>(sample))
                : m_filters[i].antialiasing.fast_f(static_cast<float>(sample)));
        }

        m_inputChannels[i].lastInputSample = data[i];
    }

    m_lastInputSampleOffset = m_inputWriteOffset;
}

void Synthesizer::endInputBlock() {
    std::unique_lock<std::mutex> lk(m_inputLock); 

    for (int i = 0; i < channelCount(); ++i) {
        m_inputChannels[i].data.removeBeginning(m_inputSamplesRead);
    }

    if (m_inputChannelCount != 0) {
        m_latency = m_inputChannels[0].data.size();
    }
    
    m_inputSamplesRead = 0;
    m_processed = false;

    lk.unlock();
    m_cv0.notify_one();
}

void Synthesizer::audioRenderingThread() {
    while (m_run) {
        renderAudio();
    }
}

#undef max
void Synthesizer::renderAudio() {
    std::unique_lock<std::mutex> lk0(m_lock0);

    m_cv0.wait(lk0, [this] {
        const bool inputAvailable =
            m_inputChannels[0].data.size() > 0
            && m_audioBuffer.size() < 2000;
        return !m_run || (inputAvailable && !m_processed);
    });

    const int n = std::min(
        std::max(0, 2000 - (int)m_audioBuffer.size()),
        (int)m_inputChannels[0].data.size());

    for (int i = 0; i < channelCount(); ++i) {
        m_inputChannels[i].data.read(n, m_inputChannels[i].transferBuffer);
    }
    
    m_inputSamplesRead = n;
    m_processed = true;

    lk0.unlock();

    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].airNoiseLowPass.setCutoffFrequency(
            static_cast<float>(m_audioParameters.airNoiseFrequencyCutoff), m_audioSampleRate);
        m_filters[i].jitterFilter.setJitterScale(m_audioParameters.inputSampleNoise);
    }

    for (int i = 0; i < n; ++i) {
        m_audioBuffer.write(renderAudio(i));
    }

    m_cv0.notify_one();
}

double Synthesizer::getLatency() const {
    return (double)m_latency / m_audioSampleRate;
}

int Synthesizer::inputDelta(int s1, int s0) const {
    return (s1 < s0)
        ? m_inputBufferSize - s0 + s1
        : s1 - s0;
}

double Synthesizer::inputDistance(double s1, double s0) const {
    return (s1 < s0)
        ? (double)m_inputBufferSize - s0 + s1
        : s1 - s0;
}

void Synthesizer::setInputSampleRate(double sampleRate) {
    if (sampleRate != m_inputSampleRate) {
        std::lock_guard<std::mutex> lock(m_lock0);
        m_inputSampleRate = sampleRate;
    }
}

float Synthesizer::renderSample(int inputSample) {
    const float airNoise = m_audioParameters.airNoise;
    const float dF_F_mix = m_audioParameters.dF_F_mix;
    const float convAmount = m_audioParameters.convolution;

    float signal = 0;
    for (int i = 0; i < m_inputChannelCount; ++i) {
        const float jitteredSample =
            m_filters[i].jitterFilter.fast_f(m_inputChannels[i].transferBuffer[inputSample]);

        const float f_in = jitteredSample;
        const float f_dc = m_filters[i].inputDcFilter.fast_f(f_in);
        const float f = f_in - f_dc;
        const float f_p = m_filters[i].derivative.f(f_in);

        const float noise = 2.0 * ((double)rand() / RAND_MAX) - 1.0;
        const float r =
            m_filters[i].airNoiseLowPass.fast_f(noise);
        const float r_mixed =
            airNoise * r + (1 - airNoise);

        float v_in =
            f_p * dF_F_mix
            + f * r_mixed * (1 - dF_F_mix);
        // Voxelwright: the exhaust's flow noise at the level the simulator gave, added to the sound before
        // the exhaust's own response shapes both.
        const float flowLevel = m_inputChannels[m_inputChannelCount + i].transferBuffer[inputSample];
        if (flowLevel > 0) {
            const float white = (float)m_filters[i].flowNoiseRandom.bipolar();
            const float top = white - m_filters[i].flowNoiseAir.fast_f(white);
            const float band = m_filters[i].flowNoiseHigh.fast_f(white - m_filters[i].flowNoiseLow.fast_f(white))
                + FlowNoiseAir * (top - m_filters[i].flowNoiseAir2.fast_f(top));
            v_in += flowLevel * m_flowNoiseNorm * band;
        }

        if (std::fpclassify(v_in) == FP_SUBNORMAL) {
            v_in = 0;
        }

        const float v =
            convAmount * m_filters[i].convolution.f(v_in)
            + (1 - convAmount) * v_in;

        signal += v;
    }

    // Voxelwright: the engine's own noise, straight to the listener.
    const float bodyPower = m_inputChannels[2 * m_inputChannelCount].transferBuffer[inputSample];
    const float intakePower = m_inputChannels[2 * m_inputChannelCount + 1].transferBuffer[inputSample];
    if (bodyPower > 0 || intakePower > 0) m_bodyOn = true;
    if (m_bodyOn) {
        // The ring goes on after the blow that started it.
        signal += m_bodyNorm * bodyRing(std::sqrt(std::fmax(0.0f, bodyPower)) * (float)m_bodyRandom.bipolar());
        const float white = (float)m_intakeRandom.bipolar();
        signal += std::sqrt(std::fmax(0.0f, intakePower)) * m_intakeNorm
            * m_intakeBay2.fast_f(m_intakeBay.fast_f(m_intakeHigh.fast_f(white - m_intakeLow.fast_f(white))));
    }

    return m_antialiasing.fast_f(signal);
}

int16_t Synthesizer::renderAudio(int inputSample) {
    const float signal = renderSample(inputSample);

    m_levelingFilter.p_target = m_audioParameters.levelerTarget;
    const float v_leveled = m_levelingFilter.f(signal) * m_audioParameters.volume;
    int r_int = std::lround(v_leveled);
    if (r_int > INT16_MAX) {
        r_int = INT16_MAX;
    }
    else if (r_int < INT16_MIN) {
        r_int = INT16_MIN;
    }

    return static_cast<int16_t>(r_int);
}

double Synthesizer::getLevelerGain() {
    std::lock_guard<std::mutex> lock(m_lock0);
    return m_levelingFilter.getAttenuation();
}

Synthesizer::AudioParameters Synthesizer::getAudioParameters() {
    std::lock_guard<std::mutex> lock(m_lock0);
    return m_audioParameters;
}

void Synthesizer::setAudioParameters(const AudioParameters &params) {
    std::lock_guard<std::mutex> lock(m_lock0);
    m_audioParameters = params;
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].antialiasing.setCutoffFrequency(params.inputLowPass, m_audioSampleRate);
    }
}

int Synthesizer::renderOffline(std::vector<float> *out) {
    // Voxelwright: render everything written since the last call on the calling
    // thread, with no leveller, so a run is repeatable and loudness between runs
    // is kept. Never mix with startAudioRenderingThread().
    std::lock_guard<std::mutex> lk(m_inputLock);
    const int n = std::min(
        (int)m_inputChannels[0].data.size(), m_inputBufferSize);
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_inputChannels[m_inputChannelCount + i].data.read(n, m_inputChannels[m_inputChannelCount + i].transferBuffer);
        m_inputChannels[m_inputChannelCount + i].data.removeBeginning(n);
        m_inputChannels[i].data.read(n, m_inputChannels[i].transferBuffer);
        m_inputChannels[i].data.removeBeginning(n);
        m_filters[i].airNoiseLowPass.setCutoffFrequency(
            static_cast<float>(m_audioParameters.airNoiseFrequencyCutoff), m_audioSampleRate);
        m_filters[i].jitterFilter.setJitterScale(m_audioParameters.inputSampleNoise);
    }
    for (int i = 2 * m_inputChannelCount; i < channelCount(); ++i) {
        m_inputChannels[i].data.read(n, m_inputChannels[i].transferBuffer);
        m_inputChannels[i].data.removeBeginning(n);
    }
    for (int i = 0; i < n; ++i) {
        out->push_back(renderSample(i) * m_audioParameters.volume);
    }
    return n;
}
