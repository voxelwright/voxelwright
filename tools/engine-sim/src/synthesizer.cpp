#include "../include/synthesizer.h"

#include "../include/utilities.h"
#include "../include/constants.h"

#include <cassert>
#include <cmath>
#include <algorithm>

#undef min
#undef max

void Synthesizer::Biquad::setLowPass(float fc, float q, float sr) {
    const float w0 = 2.0f * (float)constants::pi * std::clamp(fc, 10.0f, sr * 0.45f) / sr;
    const float cs = std::cos(w0), sn = std::sin(w0);
    const float alpha = sn / (2.0f * std::max(q, 0.1f));
    const float a0 = 1.0f + alpha;
    b0 = (1.0f - cs) * 0.5f / a0; b1 = (1.0f - cs) / a0; b2 = b0;
    a1 = (-2.0f * cs) / a0; a2 = (1.0f - alpha) / a0;
}

void Synthesizer::Biquad::setHighPass(float fc, float q, float sr) {
    const float w0 = 2.0f * (float)constants::pi * std::clamp(fc, 10.0f, sr * 0.45f) / sr;
    const float cs = std::cos(w0), sn = std::sin(w0);
    const float alpha = sn / (2.0f * std::max(q, 0.1f));
    const float a0 = 1.0f + alpha;
    b0 = (1.0f + cs) * 0.5f / a0; b1 = -(1.0f + cs) / a0; b2 = b0;
    a1 = (-2.0f * cs) / a0; a2 = (1.0f - alpha) / a0;
}

void Synthesizer::Biquad::setBandPass(float fc, float q, float sr) {
    const float w0 = 2.0f * (float)constants::pi * std::clamp(fc, 10.0f, sr * 0.45f) / sr;
    const float cs = std::cos(w0), sn = std::sin(w0);
    const float alpha = sn / (2.0f * std::max(q, 0.1f));
    const float a0 = 1.0f + alpha;
    b0 = alpha / a0; b1 = 0.0f; b2 = -alpha / a0;
    a1 = (-2.0f * cs) / a0; a2 = (1.0f - alpha) / a0;
}

void Synthesizer::Biquad::setPeaking(float fc, float q, float gainDb, float sr) {
    const float A = std::pow(10.0f, gainDb / 40.0f);
    const float w0 = 2.0f * (float)constants::pi * std::clamp(fc, 10.0f, sr * 0.45f) / sr;
    const float cs = std::cos(w0), sn = std::sin(w0);
    const float alpha = sn / (2.0f * std::max(q, 0.1f));
    const float a0 = 1.0f + alpha / A;
    b0 = (1.0f + alpha * A) / a0; b1 = (-2.0f * cs) / a0; b2 = (1.0f - alpha * A) / a0;
    a1 = (-2.0f * cs) / a0; a2 = (1.0f - alpha / A) / a0;
}

void Synthesizer::Biquad::setLowShelf(float fc, float q, float gainDb, float sr) {
    const float A = std::pow(10.0f, gainDb / 40.0f);
    const float w0 = 2.0f * (float)constants::pi * std::clamp(fc, 10.0f, sr * 0.45f) / sr;
    const float cs = std::cos(w0), sn = std::sin(w0);
    const float alpha = sn / (2.0f * std::max(q, 0.1f));
    const float twoSqrtA = 2.0f * std::sqrt(A) * alpha;
    const float a0 = (A + 1.0f) + (A - 1.0f) * cs + twoSqrtA;
    b0 = A * ((A + 1.0f) - (A - 1.0f) * cs + twoSqrtA) / a0;
    b1 = 2.0f * A * ((A - 1.0f) - (A + 1.0f) * cs) / a0;
    b2 = A * ((A + 1.0f) - (A - 1.0f) * cs - twoSqrtA) / a0;
    a1 = -2.0f * ((A - 1.0f) + (A + 1.0f) * cs) / a0;
    a2 = ((A + 1.0f) + (A - 1.0f) * cs - twoSqrtA) / a0;
}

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
    // Voxelwright: 2*E exhaust channels (wave + valve-jet noise) plus AUX_CHANNELS (intake, block, mechanical).
    m_totalInputChannels = 2 * p.inputChannelCount + AUX_CHANNELS;
    m_inputChannels = new InputChannel[(size_t)m_totalInputChannels];
    for (int i = 0; i < m_totalInputChannels; ++i) {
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

    // Voxelwright: initialize auxiliary channels (intake, block sub-body, steady mechanical bay bed).
    m_aux.intakeAa.setCutoffFrequency(m_audioParameters.inputLowPass, m_audioSampleRate);
    m_aux.intakeDeriv.m_dt = 1.0 / m_audioSampleRate;
    m_aux.blockAa.setCutoffFrequency(1200.0f, m_audioSampleRate);
    m_aux.blockDc.setCutoffFrequency(18.0f);
    m_aux.blockDc.m_dt = 1.0 / m_audioSampleRate;
    m_aux.mechLevelLp.setCutoffFrequency(15.0f, m_audioSampleRate);
    m_aux.mechRng.seed(0xbeefULL, 0x999);
    updatePhysicalFilters();

    // Measure RMS normalization for the steady engine-bay pink+mechanical noise bed.
    {
        SeededRandom rng(2);
        Biquad hp, pk, lp;
        hp.setHighPass(220.0f, 0.707f, m_audioSampleRate);
        pk.setPeaking(700.0f, 0.8f, 1.5f, m_audioSampleRate);
        lp.setLowPass(2800.0f, 0.707f, m_audioSampleRate);
        float p0 = 0, p1 = 0, p2 = 0;
        double sum = 0;
        const int n = 1 << 16;
        for (int i = 0; i < n; ++i) {
            const float w = (float)rng.bipolar();
            p0 = 0.99765f * p0 + w * 0.0990460f;
            p1 = 0.96300f * p1 + w * 0.2965164f;
            p2 = 0.57000f * p2 + w * 1.0526913f;
            const float pink = (p0 + p1 + p2 + w * 0.1848f) * 0.22f;
            const float v = lp.f(pk.f(hp.f(pink)));
            if (i >= 4096) sum += (double)v * v;
        }
        m_mechNoiseNorm = (float)(1.0 / std::sqrt(sum / (n - 4096)));
    }

    m_levelingFilter.p_target = m_audioParameters.levelerTarget;
    m_levelingFilter.p_maxLevel = m_audioParameters.levelerMaxGain;
    m_levelingFilter.p_minLevel = m_audioParameters.levelerMinGain;
    m_antialiasing.setCutoffFrequency(m_audioSampleRate * 0.45f, m_audioSampleRate);

    for (int i = 0; i < m_audioBufferSize; ++i) {
        m_audioBuffer.write(0);
    }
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

    for (int i = 0; i < m_totalInputChannels; ++i) {
        m_inputChannels[i].data.destroy();
        delete[] m_inputChannels[i].transferBuffer;
        m_inputChannels[i].transferBuffer = nullptr;
    }
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].convolution.destroy();
    }

    delete[] m_inputChannels;
    delete[] m_filters;

    m_inputChannels = nullptr;
    m_filters = nullptr;

    m_inputChannelCount = 0;
    m_totalInputChannels = 0;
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

    const int auxBase = 2 * m_inputChannelCount;
    for (int i = 0; i < m_totalInputChannels; ++i) {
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

            float filtered = 0.0f;
            if (i < m_inputChannelCount) {
                filtered = m_filters[i].antialiasing.fast_f(static_cast<float>(sample));
            } else if (i < auxBase) {
                filtered = m_filters[i - m_inputChannelCount].flowNoiseLevel.fast_f(static_cast<float>(sample));
            } else if (i == auxBase + 0) {
                filtered = m_aux.intakeAa.fast_f(static_cast<float>(sample));
            } else if (i == auxBase + 1) {
                filtered = m_aux.blockAa.fast_f(static_cast<float>(sample));
            } else {
                filtered = m_aux.mechLevelLp.fast_f(static_cast<float>(sample));
            }
            buffer.write(filtered);
        }

        m_inputChannels[i].lastInputSample = data[i];
    }

    m_lastInputSampleOffset = m_inputWriteOffset;
}

void Synthesizer::endInputBlock() {
    std::unique_lock<std::mutex> lk(m_inputLock); 

    for (int i = 0; i < m_totalInputChannels; ++i) {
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

    for (int i = 0; i < m_totalInputChannels; ++i) {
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
    const bool physical = m_audioParameters.physicalExhaust;

    float signal = 0;
    for (int i = 0; i < m_inputChannelCount; ++i) {
        const float rawIn = m_inputChannels[i].transferBuffer[inputSample];
        const float f_in = physical ? rawIn : m_filters[i].jitterFilter.fast_f(rawIn);
        const float f_dc = m_filters[i].inputDcFilter.fast_f(f_in);
        const float f = f_in - f_dc;
        const float f_p = m_filters[i].derivative.f(f_in);

        float v_in = 0.0f;
        if (physical) {
            // Acoustic wave steepening in hot exhaust headers: mild asymmetric saturation transfers
            // excess sub-fundamental energy into warm 2nd/3rd harmonics (fills 80-200 Hz idle & mid roar).
            const float steep = 140.0f * std::tanh((f_p + 0.0009f * f_p * std::fabs(f_p)) / 140.0f);
            v_in = 0.65f * f_p + 0.35f * steep;
        } else {
            const float noise = 2.0f * ((float)rand() / RAND_MAX) - 1.0f;
            const float r = m_filters[i].airNoiseLowPass.fast_f(noise);
            const float r_mixed = airNoise * r + (1.0f - airNoise);
            v_in = f_p * dF_F_mix + f * r_mixed * (1.0f - dF_F_mix);
        }

        // Voxelwright: exhaust valve-jet turbulence noise (in physical mode, add eddy-decay tail so
        // hot-pipe turbulence creates organic roar between harmonics under load without muddying idle).
        const float flowLevel = m_inputChannels[m_inputChannelCount + i].transferBuffer[inputSample];
        if (physical) {
            m_filters[i].turbEnv += (flowLevel - m_filters[i].turbEnv) * 0.0014f;
            const float effFlow = 0.55f * flowLevel + 1.15f * m_filters[i].turbEnv;
            if (effFlow > 1e-6f) {
                const float white = (float)m_filters[i].flowNoiseRandom.bipolar();
                const float top = white - m_filters[i].flowNoiseAir.fast_f(white);
                const float band = m_filters[i].flowNoiseHigh.fast_f(white - m_filters[i].flowNoiseLow.fast_f(white))
                    + FlowNoiseAir * (top - m_filters[i].flowNoiseAir2.fast_f(top));
                const float shaped = m_filters[i].flowNoiseTilt.f(band);
                v_in += effFlow * m_flowNoiseNorm * 1.90f * shaped;
            }
        } else if (flowLevel > 0) {
            const float white = (float)m_filters[i].flowNoiseRandom.bipolar();
            const float top = white - m_filters[i].flowNoiseAir.fast_f(white);
            const float band = m_filters[i].flowNoiseHigh.fast_f(white - m_filters[i].flowNoiseLow.fast_f(white))
                + FlowNoiseAir * (top - m_filters[i].flowNoiseAir2.fast_f(top));
            v_in += flowLevel * m_flowNoiseNorm * band;
        }

        if (std::fpclassify(v_in) == FP_SUBNORMAL) {
            v_in = 0;
        }

        if (physical) {
            // Physically parameterized exhaust cavity + damped pipe formants + silencer roll-off
            // (replaces upstream's -35 dB notched minimal_muffling_03 WAV IR).
            float v = m_filters[i].exhaustSubShelf.f(v_in);
            v = m_filters[i].exhaustBody1.f(v);
            v = m_filters[i].exhaustBody2.f(v);
            v = m_filters[i].exhaustSilencerLp.f(v);
            signal += v;
        } else {
            const float v =
                convAmount * m_filters[i].convolution.f(v_in)
                + (1 - convAmount) * v_in;
            signal += v;
        }
    }

    if (physical) {
        const int auxBase = 2 * m_inputChannelCount;
        // Aux 0: Intake / airbox induction growl (differentiated volume flow -> airbox Helmholtz formants).
        const float inRaw = m_inputChannels[auxBase + 0].transferBuffer[inputSample];
        const float inD = m_aux.intakeDeriv.f(inRaw);
        float inSig = m_aux.intakeLp.f(m_aux.intakeRes2.f(m_aux.intakeRes1.f(m_aux.intakeHp.f(inD))));
        // Gentle airbox acoustic non-linearity at very high induction peaks.
        inSig = 180.0f * std::tanh(inSig / 180.0f);

        // Aux 1: Engine-block / chassis sub-bass combustion pulse (20-150 Hz weight).
        const float blkRaw = m_inputChannels[auxBase + 1].transferBuffer[inputSample];
        const float blkAc = blkRaw - m_aux.blockDc.fast_f(blkRaw);
        const float blkSig = m_aux.blockLp.f(m_aux.blockSubRes.f(blkAc));

        // Aux 2: Steady engine-bay mechanical + throttle-plate turbulent noise bed (non-pulsing).
        const float mechLevel = m_inputChannels[auxBase + 2].transferBuffer[inputSample];
        float mechSig = 0.0f;
        if (mechLevel > 1e-6f) {
            const float w = (float)m_aux.mechRng.bipolar();
            m_aux.pk0 = 0.99765f * m_aux.pk0 + w * 0.0990460f;
            m_aux.pk1 = 0.96300f * m_aux.pk1 + w * 0.2965164f;
            m_aux.pk2 = 0.57000f * m_aux.pk2 + w * 1.0526913f;
            const float pink = (m_aux.pk0 + m_aux.pk1 + m_aux.pk2 + w * 0.1848f) * 0.22f;
            const float bed = m_aux.mechLp.f(m_aux.mechMidPeak.f(m_aux.mechHp.f(pink))) * m_mechNoiseNorm;
            // Subtle uncorrelated valvetrain/injector micro-transients (Poisson, never firing-locked).
            if (m_aux.mechRng.uniform() < 0.0022) m_aux.clickEnv += (float)(0.6 + 0.8 * m_aux.mechRng.uniform());
            m_aux.clickEnv *= 0.965f;
            const float tick = m_aux.clickBp.f(w * m_aux.clickEnv) * 0.55f;
            mechSig = mechLevel * (bed + tick);
        }

        signal += inSig + blkSig + mechSig;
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

void Synthesizer::updatePhysicalFilters() {
    const float sr = m_audioSampleRate;
    const float pipeHz = std::clamp(343.0f / std::max(0.8f, 2.0f * m_audioParameters.exhaustLengthM), 65.0f, 185.0f);
    const float silLp = std::clamp(4700.0f - 95.0f * m_audioParameters.silencerLossDb, 1900.0f, 5600.0f);
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].exhaustSubShelf.setLowShelf(150.0f, 0.707f, 5.5f, sr);
        m_filters[i].exhaustBody1.setPeaking(pipeHz, 1.0f, 4.5f, sr);
        m_filters[i].exhaustBody2.setPeaking(580.0f, 0.9f, 2.2f, sr);
        m_filters[i].exhaustSilencerLp.setLowPass(silLp, 0.707f, sr);
        m_filters[i].flowNoiseTilt.setLowPass(2600.0f, 0.65f, sr);
    }
    m_aux.intakeHp.setHighPass(95.0f, 0.707f, sr);
    m_aux.intakeRes1.setPeaking(260.0f, 1.2f, 4.5f, sr);
    m_aux.intakeRes2.setPeaking(900.0f, 0.95f, 3.0f, sr);
    m_aux.intakeLp.setLowPass(3400.0f, 0.707f, sr);
    m_aux.blockSubRes.setPeaking(95.0f, 0.85f, 5.5f, sr);
    m_aux.blockLp.setLowPass(210.0f, 0.707f, sr);
    m_aux.mechHp.setHighPass(220.0f, 0.707f, sr);
    m_aux.mechMidPeak.setPeaking(700.0f, 0.8f, 1.5f, sr);
    m_aux.mechLp.setLowPass(2800.0f, 0.707f, sr);
    m_aux.clickBp.setBandPass(1600.0f, 2.2f, sr);
}

void Synthesizer::setAudioParameters(const AudioParameters &params) {
    std::lock_guard<std::mutex> lock(m_lock0);
    m_audioParameters = params;
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].antialiasing.setCutoffFrequency(params.inputLowPass, m_audioSampleRate);
    }
    m_aux.intakeAa.setCutoffFrequency(params.inputLowPass, m_audioSampleRate);
    updatePhysicalFilters();
}

int Synthesizer::renderOffline(std::vector<float> *out) {
    // Voxelwright: render everything written since the last call on the calling
    // thread, with no leveller, so a run is repeatable and loudness between runs
    // is kept. Never mix with startAudioRenderingThread().
    std::lock_guard<std::mutex> lk(m_inputLock);
    const int n = std::min(
        (int)m_inputChannels[0].data.size(), m_inputBufferSize);
    for (int i = 0; i < m_totalInputChannels; ++i) {
        m_inputChannels[i].data.read(n, m_inputChannels[i].transferBuffer);
        m_inputChannels[i].data.removeBeginning(n);
    }
    for (int i = 0; i < m_inputChannelCount; ++i) {
        m_filters[i].airNoiseLowPass.setCutoffFrequency(
            static_cast<float>(m_audioParameters.airNoiseFrequencyCutoff), m_audioSampleRate);
        m_filters[i].jitterFilter.setJitterScale(m_audioParameters.inputSampleNoise);
    }
    for (int i = 0; i < n; ++i) {
        out->push_back(renderSample(i) * m_audioParameters.volume);
    }
    return n;
}
