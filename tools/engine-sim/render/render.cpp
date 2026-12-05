// engine-sim-render: renders an engine-sim engine (.mr) to WAV with no window,
// no audio device and no threads, so the same arguments give the same file.
//
//   engine-sim-render <engine.mr> --out <dir> [--points rpm:throttle,...]
//       [--seconds 4] [--warmup 1.5] [--seed 1] [--gain 1] [--frequency hz] [--raw]
//
// Each point holds the crank at `rpm` on the dynamometer with the throttle at
// `throttle` (0 closed, 1 wide open) and writes <dir>/<rpm>_<throttle*100>.wav,
// mono 32-bit float at 44.1 kHz, scaled so its peak is -12 dBFS: the
// simulator's own units reach millions, and a raw file played as it is clips
// to a full-scale square wave (it nearly deafened the owner on headphones,
// #715). The printed peak and rms are always raw, so levels between points of
// one engine can still be compared; --raw writes the raw samples (only for
// tools that level the file themselves, like engine/sound/engine-loops.mjs). With --sweep rpm0:rpm1:throttle it instead writes one sweep.wav
// with the dyno ramped across the range over --seconds.
//
// The engine file must define `public node main` that calls set_engine (and
// optionally set_vehicle / set_transmission), as engine-sim's own engines do.

#include "../scripting/include/compiler.h"
#include "../include/engine.h"
#include "../include/simulator.h"
#include "../include/units.h"

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>
#include <unistd.h>
#include <spawn.h>
#include <sys/wait.h>

extern char **environ;

namespace fs = std::filesystem;

namespace {

struct Point { double rpm; double throttle; };

bool readWav16Mono(const std::string &path, std::vector<int16_t> *out) {
    std::ifstream f(path, std::ios::binary);
    if (!f) return false;
    char riff[12];
    f.read(riff, 12);
    if (!f || std::memcmp(riff, "RIFF", 4) != 0 || std::memcmp(riff + 8, "WAVE", 4) != 0) return false;
    uint16_t channels = 0, bits = 0;
    while (f) {
        char id[4]; uint32_t size = 0;
        f.read(id, 4); f.read(reinterpret_cast<char *>(&size), 4);
        if (!f) return false;
        if (std::memcmp(id, "fmt ", 4) == 0) {
            std::vector<char> fmt(size);
            f.read(fmt.data(), size);
            std::memcpy(&channels, fmt.data() + 2, 2);
            std::memcpy(&bits, fmt.data() + 14, 2);
        }
        else if (std::memcmp(id, "data", 4) == 0) {
            if (bits != 16 || channels < 1) return false;
            const uint32_t frames = size / (2 * channels);
            std::vector<int16_t> raw((size_t)frames * channels);
            f.read(reinterpret_cast<char *>(raw.data()), (std::streamsize)frames * channels * 2);
            out->resize(frames);
            for (uint32_t i = 0; i < frames; ++i) out->at(i) = raw[(size_t)i * channels];
            return true;
        }
        else {
            f.seekg(size + (size & 1), std::ios::cur);
        }
    }
    return false;
}

bool writeWavFloat(const std::string &path, const std::vector<float> &s, int rate) {
    std::ofstream f(path, std::ios::binary);
    if (!f) return false;
    const uint32_t data = (uint32_t)(s.size() * 4);
    const uint32_t riff = 36 + data;
    const uint16_t fmtTag = 3, ch = 1, bits = 32, align = 4;
    const uint32_t fmtSize = 16, sr = (uint32_t)rate, bps = (uint32_t)rate * 4;
    f.write("RIFF", 4); f.write((const char *)&riff, 4); f.write("WAVE", 4);
    f.write("fmt ", 4); f.write((const char *)&fmtSize, 4);
    f.write((const char *)&fmtTag, 2); f.write((const char *)&ch, 2);
    f.write((const char *)&sr, 4); f.write((const char *)&bps, 4);
    f.write((const char *)&align, 2); f.write((const char *)&bits, 2);
    f.write("data", 4); f.write((const char *)&data, 4);
    f.write((const char *)s.data(), data);
    return (bool)f;
}

[[noreturn]] void usage(const char *why) {
    std::fprintf(stderr, "engine-sim-render: %s\n"
        "usage: engine-sim-render <engine.mr> --out <dir> [--points rpm:throttle,...]\n"
        "       [--sweep rpm0:rpm1:throttle] [--seconds s] [--warmup s] [--seed n]\n"
        "       [--gain g] [--frequency hz] [--raw]\n", why);
    std::exit(2);
}

}  // namespace

int main(int argc, char **argv) {
    if (argc < 2) usage("no engine file given");
    const fs::path enginePath = fs::absolute(argv[1]);
    std::string outDir, pointsArg = "1000:0,1000:1", sweepArg;
    double seconds = 4.0, warmup = 1.5, gain = 1.0;
    int seed = 1, frequencyOverride = 0;
    bool raw = false;
    for (int i = 2; i < argc; ++i) {
        const std::string a = argv[i];
        auto next = [&]() -> std::string { if (i + 1 >= argc) usage(("missing value for " + a).c_str()); return argv[++i]; };
        if (a == "--out") outDir = next();
        else if (a == "--points") pointsArg = next();
        else if (a == "--sweep") sweepArg = next();
        else if (a == "--seconds") seconds = std::atof(next().c_str());
        else if (a == "--warmup") warmup = std::atof(next().c_str());
        else if (a == "--seed") seed = std::atoi(next().c_str());
        else if (a == "--gain") gain = std::atof(next().c_str());
        else if (a == "--frequency") frequencyOverride = std::atoi(next().c_str());
        else if (a == "--raw") raw = true;
        else usage(("unknown option " + a).c_str());
    }
    if (outDir.empty()) usage("--out is required");
    if (!fs::exists(enginePath)) usage(("no such file " + enginePath.string()).c_str());
    fs::create_directories(outDir);

    std::vector<Point> points;
    {
        std::stringstream ss(pointsArg);
        std::string tok;
        while (std::getline(ss, tok, ',')) {
            double r = 0, t = 0;
            if (std::sscanf(tok.c_str(), "%lf:%lf", &r, &t) != 2 || r <= 0 || t < 0 || t > 1) {
                usage(("bad point " + tok).c_str());
            }
            points.push_back({r, t});
        }
    }
    double sweep0 = 0, sweep1 = 0, sweepT = 0;
    const bool sweeping = !sweepArg.empty();
    if (sweeping && std::sscanf(sweepArg.c_str(), "%lf:%lf:%lf", &sweep0, &sweep1, &sweepT) != 3) usage("bad --sweep");

    // Each point gets a fresh process: the compiled Engine keeps its gas (plenum, runners,
    // exhaust) from one simulator to the next, so a closed-throttle point rendered after a
    // wide-open one would start at 1 atm and still be pumping down (found in #715).
    if (!sweeping && points.size() > 1) {
        bool all = true;
        for (const Point &p : points) {
            char one[64];
            std::snprintf(one, sizeof(one), "%.17g:%.17g", p.rpm, p.throttle);
            std::vector<std::string> a = { argv[0], enginePath.string(), "--out", outDir, "--points", one,
                "--seconds", std::to_string(seconds), "--warmup", std::to_string(warmup),
                "--seed", std::to_string(seed), "--gain", std::to_string(gain) };
            if (frequencyOverride > 0) { a.push_back("--frequency"); a.push_back(std::to_string(frequencyOverride)); }
            if (raw) a.push_back("--raw");
            std::vector<char *> av;
            for (std::string &x : a) av.push_back(x.data());
            av.push_back(nullptr);
            pid_t pid = 0;
            int status = 0;
            if (posix_spawn(&pid, "/proc/self/exe", nullptr, nullptr, av.data(), environ) != 0 || waitpid(pid, &status, 0) < 0
                || !WIFEXITED(status) || WEXITSTATUS(status) != 0) all = false;
        }
        return all ? 0 : 1;
    }

    // A wrapper that imports the engine and runs its main, like assets/main.mr.
    const fs::path wrapper = fs::temp_directory_path() / ("engine-sim-render-" + std::to_string(::getpid()) + ".mr");
    {
        std::ofstream w(wrapper);
        w << "import \"engine_sim.mr\"\nimport \"" << enginePath.filename().string() << "\"\nmain()\n";
    }

    es_script::Compiler compiler;
    compiler.initialize();
    compiler.addSearchPath(ENGINE_SIM_ES_DIR);
    compiler.addSearchPath(enginePath.parent_path().string() + "/");
    // Upstream engines import each other relative to assets/.
    compiler.addSearchPath((fs::path(ENGINE_SIM_ES_DIR) / ".." / "assets").lexically_normal().string() + "/");
    const bool compiled = compiler.compile(wrapper.string().c_str());
    fs::remove(wrapper);
    if (!compiled) {
        std::fprintf(stderr, "engine-sim-render: %s did not compile; see error_log.log\n", enginePath.c_str());
        compiler.destroy();
        return 1;
    }
    const es_script::Compiler::Output output = compiler.execute();
    compiler.destroy();
    Engine *engine = output.engine;
    if (engine == nullptr) {
        std::fprintf(stderr, "engine-sim-render: %s set no engine (does it define `public node main`?)\n", enginePath.c_str());
        return 1;
    }

    Vehicle *vehicle = output.vehicle;
    if (vehicle == nullptr) {
        Vehicle::Parameters p;
        p.mass = units::mass(1597, units::kg);
        p.diffRatio = 3.42;
        p.tireRadius = units::distance(10, units::inch);
        p.dragCoefficient = 0.25;
        p.crossSectionArea = units::distance(6.0, units::foot) * units::distance(6.0, units::foot);
        p.rollingResistance = 2000.0;
        vehicle = new Vehicle;
        vehicle->initialize(p);
    }
    Transmission *transmission = output.transmission;
    if (transmission == nullptr) {
        static const double ratios[] = { 2.97, 2.07, 1.43, 1.00, 0.84, 0.56 };
        Transmission::Parameters p;
        p.GearCount = 6;
        p.GearRatios = ratios;
        p.MaxClutchTorque = units::torque(1000.0, units::ft_lb);
        transmission = new Transmission;
        transmission->initialize(p);
    }

    const int frequency = frequencyOverride > 0 ? frequencyOverride : (int)engine->getSimulationFrequency();
    const int framesPerSecond = 100;
    const int stepsPerFrame = std::max(1, frequency / framesPerSecond);
    const int audioRate = 44100;

    auto renderOne = [&](const std::string &name, double rpm0, double rpm1, double throttle, double hold) -> bool {
        std::srand((unsigned)seed);
        Simulator *sim = engine->createSimulator(vehicle, transmission);
        sim->setSimulationFrequency(frequency);
        engine->calculateDisplacement();

        Synthesizer::AudioParameters ap = sim->synthesizer().getAudioParameters();
        ap.inputSampleNoise = (float)engine->getInitialJitter();
        ap.airNoise = (float)engine->getInitialNoise();
        ap.dF_F_mix = (float)engine->getInitialHighFrequencyGain();
        ap.volume = (float)gain;
        sim->synthesizer().setAudioParameters(ap);

        for (int i = 0; i < engine->getExhaustSystemCount(); ++i) {
            ImpulseResponse *ir = engine->getExhaustSystem(i)->getImpulseResponse();
            std::vector<int16_t> samples;
            if (!readWav16Mono(ir->getFilename(), &samples)) {
                std::fprintf(stderr, "engine-sim-render: cannot read impulse response %s\n", ir->getFilename().c_str());
                return false;
            }
            sim->synthesizer().initializeImpulseResponse(samples.data(), (unsigned)samples.size(), ir->getVolume(), i);
        }

        // The dyno holds whichever way the crank already turns (dynamometer.cpp picks its
        // direction from v_theta), and engines run with v_theta < 0, the starter's way.
        // From rest it would hold the engine at +rpm, spinning it backwards.
        for (int c = 0; c < engine->getCrankshaftCount(); ++c) {
            engine->getCrankshaft(c)->m_body.v_theta = -units::rpm(rpm0);
        }

        sim->m_dyno.m_enabled = true;
        sim->m_dyno.m_hold = true;
        sim->m_starterMotor.m_enabled = false;
        engine->getIgnitionModule()->m_enabled = true;
        engine->setSpeedControl(throttle);

        std::vector<float> audio;
        audio.reserve((size_t)((warmup + hold) * audioRate) + audioRate);
        const int warmFrames = (int)std::lround(warmup * framesPerSecond);
        const int holdFrames = (int)std::lround(hold * framesPerSecond);
        size_t keepFrom = 0;
        for (int f = 0; f < warmFrames + holdFrames; ++f) {
            const double k = f < warmFrames ? 0.0 : (double)(f - warmFrames) / std::max(1, holdFrames - 1);
            sim->m_dyno.m_rotationSpeed = units::rpm(rpm0 + (rpm1 - rpm0) * k);
            sim->startFixedFrame(stepsPerFrame);
            while (sim->simulateStep()) {}
            sim->endFrame();
            sim->synthesizer().renderOffline(&audio);
            if (f + 1 == warmFrames) keepFrom = audio.size();
        }

        std::vector<float> kept(audio.begin() + (long)keepFrom, audio.end());
        double peak = 0, sum = 0;
        for (float v : kept) { peak = std::max(peak, (double)std::fabs(v)); sum += (double)v * v; }
        const double rms = kept.empty() ? 0 : std::sqrt(sum / kept.size());
        const fs::path out = fs::path(outDir) / (name + ".wav");
        if (!raw && peak > 0) for (float &v : kept) v = (float)(v * (0.25 / peak));
        const bool ok = writeWavFloat(out.string(), kept, audioRate);
        std::printf("%s rpm %.0f->%.0f (measured %.0f) throttle %.2f: %.2f s, peak %.1f, rms %.1f\n",
            out.c_str(), rpm0, rpm1, engine->getRpm(), throttle, kept.size() / (double)audioRate, peak, rms);

        sim->releaseSimulation();
        delete sim;
        return ok;
    };

    bool ok = true;
    if (sweeping) {
        ok = renderOne("sweep", sweep0, sweep1, sweepT, seconds);
    }
    else {
        for (const Point &p : points) {
            char name[64];
            std::snprintf(name, sizeof(name), "%05d_%03d", (int)std::lround(p.rpm), (int)std::lround(p.throttle * 100));
            ok = renderOne(name, p.rpm, p.rpm, p.throttle, seconds) && ok;
        }
    }
    return ok ? 0 : 1;
}
