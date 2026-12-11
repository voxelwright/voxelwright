// engine-sim-render: renders an engine-sim engine (.mr) to WAV with no window,
// no audio device and no threads, so the same arguments give the same file.
//
//   engine-sim-render <engine.mr> --out <dir> [--points rpm:throttle,...]
//       [--seconds 4] [--warmup 1.5] [--settle s] [--load soft|free|hold] [--seed 1]
//       [--gain 1] [--frequency hz] [--input-lowpass hz] [--trace] [--probe s] [--raw]
//
// Each point brings the engine to `rpm` with the throttle at `throttle` (0
// closed, 1 wide open) and writes <dir>/<rpm>_<throttle*100>.wav,
// mono 32-bit float at 44.1 kHz, scaled so its peak is -12 dBFS: the
// simulator's own units reach millions, and a raw file played as it is clips
// to a full-scale square wave (it nearly deafened the owner on headphones,
// #715). The printed peak and rms are always raw, so levels between points of
// one engine can still be compared; --raw writes the raw samples (only for
// tools that level the file themselves, like engine/sound/engine-loops.mjs). With --sweep rpm0:rpm1:throttle it instead writes one sweep.wav
// with the dyno ramped across the range over --seconds.
//
// --load says what keeps the engine at its speed while it is recorded (#715):
//   soft  (default) the engine drives a car that keeps its speed, through a
//         driveline that twists (a spring and damper at 6 Hz): the mean speed
//         holds and the crank speeds up at each firing and gives with each
//         burn, as in a car or on a real dynamometer;
//   free  nothing: the engine idles by itself and a slow governor trims the
//         throttle (and, when it would idle too fast with the plate shut, a
//         steady drag) toward `rpm`. This is the idle that wanders;
//   hold  the dyno as upstream uses it, a rigid clamp at exactly `rpm`. Every
//         cycle then starts at the same crank speed, which no engine does.
// Beside each WAV it writes <name>.json: the mean rpm of the recording and the
// audio sample at which each 720-degree cycle begins, so a loop can be cut on
// whole cycles of an engine whose speed is not constant, with the burns,
// partial burns and misfires counted and how much the burns' work varied.
// --trace adds <name>.trace.csv, one row a spark (residual, the burn drawn, the
// work and peak pressure of the cycle before), for calibrating the combustion
// model. --probe s adds <name>.probe.csv, every step of the first s seconds
// (pressures and flows along the exhaust), for looking at what the sound is
// made from. --seed picks another run of the burns' and the hiss's dice.
//
// The engine file must define `public node main` that calls set_engine (and
// optionally set_vehicle / set_transmission), as engine-sim's own engines do.

#include "../scripting/include/compiler.h"
#include "../include/engine.h"
#include "../include/simulator.h"
#include "../include/units.h"
#include "../include/constants.h"
#include "../include/combustion_chamber.h"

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
        "       [--sweep rpm0:rpm1:throttle] [--seconds s] [--warmup s] [--settle s]\n"
        "       [--load soft|free|hold] [--seed n] [--gain g] [--frequency hz] [--trace] [--raw]\n", why);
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
    double inputLowPass = -1.0, settle = -1;
    std::string loadArg = "soft";
    bool trace = false;
    double probe = 0;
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
        else if (a == "--input-lowpass") inputLowPass = std::atof(next().c_str());
        else if (a == "--settle") settle = std::atof(next().c_str());
        else if (a == "--load") loadArg = next();
        else if (a == "--trace") trace = true;
        else if (a == "--probe") probe = std::atof(next().c_str());
        else usage(("unknown option " + a).c_str());
    }
    if (outDir.empty()) usage("--out is required");
    if (loadArg != "soft" && loadArg != "free" && loadArg != "hold") usage("--load is soft, free or hold");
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
            if (inputLowPass > 0) { a.push_back("--input-lowpass"); a.push_back(std::to_string(inputLowPass)); }
            a.push_back("--load"); a.push_back(loadArg);
            if (settle >= 0) { a.push_back("--settle"); a.push_back(std::to_string(settle)); }
            if (trace) a.push_back("--trace");
            if (probe > 0) { a.push_back("--probe"); a.push_back(std::to_string(probe)); }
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
    // Put it in outDir rather than /tmp so a full shared tmpfs cannot make the compiler see an empty file,
    // and use absolute paths so stale files in outDir can never shadow the requested engine or engine_sim.mr.
    const fs::path wrapper = fs::path(outDir) / ("engine-sim-render-" + std::to_string(::getpid()) + ".mr");
    const fs::path esMain = (fs::path(ENGINE_SIM_ES_DIR) / "engine_sim.mr").lexically_normal();
    {
        std::ofstream w(wrapper);
        w << "import \"" << esMain.string() << "\"\nimport \"" << enginePath.string() << "\"\nmain()\n";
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
        ap.inputLowPass = (float)(inputLowPass > 0 ? inputLowPass : (engine->getTailpipe() > 0 ? std::min(6500.0, 0.35 * frequency) : 1900.0));
        if (engine->getTailpipe() > 0) {
            // Physical multi-source acoustic path: linear tailpipe radiation + intake + block + bay bed.
            ap.physicalExhaust = true;
            ap.exhaustLengthM = (float)(engine->getExhaustSystemCount() > 0 ? engine->getExhaustSystem(0)->getLength() / units::m : 3.0);
            ap.silencerLossDb = (float)engine->getSilencerLoss();
            ap.dF_F_mix = 1.0f;
            ap.airNoise = 0.0f;
            ap.inputSampleNoise = 0.0f;
        }
        sim->synthesizer().setAudioParameters(ap);
        sim->synthesizer().seedFlowNoise((uint64_t)seed);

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

        const double spread = engine->getTailpipe() > 0 ? engine->getCylinderSpread() : 0.0;
        for (int c = 0; c < engine->getCylinderCount(); ++c) engine->getChamber(c)->seed((uint64_t)seed, c, spread);

        sim->m_dyno.m_enabled = true;
        sim->m_dyno.m_hold = true;
        sim->m_starterMotor.m_enabled = false;
        engine->getIgnitionModule()->m_enabled = true;
        engine->setSpeedControl(throttle);

        // What keeps the speed once the engine has settled under the rigid hold (see the top of the file).
        const bool sweepingNow = rpm0 != rpm1;
        const std::string load = sweepingNow ? "hold" : loadArg;
        const double settleSeconds = load == "hold" ? 0.0 : settle >= 0 ? settle : load == "free" ? 4.0 : 1.0;
        Crankshaft *crank = engine->getOutputCrankshaft();
        const double inertia = crank->m_body.I;
        const double target = units::rpm(rpm0);
        const double dt = 1.0 / frequency;
        // soft: the engine drives a car that keeps its speed, through a driveline that twists. The brake's
        // torque is what the clamp was holding with, plus a spring on how far the crank has run ahead of
        // the car and a damper on how much faster it turns. With the crank's own inertia they make a
        // resonance at DRIVELINE_HZ (a car's driveline shuffles at a few hertz), far below any firing
        // rate, so each firing speeds the crank up and each burn's surplus or shortfall carries it a
        // little ahead or behind, while the mean speed stays the car's.
        constexpr double DRIVELINE_HZ = 6.0, DRIVELINE_DAMPING = 0.5;
        // Single-cylinder engines have tiny bare flywheel inertia (~0.003-0.007 kg*m^2), so a spring scaled
        // strictly to bare inertia twists >100 deg per power stroke and stalls/reverses the crank; floor the
        // driveline stiffness to a realistic light-vehicle chain/belt load (~0.08 kg*m^2 equivalent).
        const double effInertia = std::max(inertia, 0.08);
        const double spring = effInertia * (2 * constants::pi * DRIVELINE_HZ) * (2 * constants::pi * DRIVELINE_HZ);
        const double damper = 2 * DRIVELINE_DAMPING * std::sqrt(spring * effInertia);
        // free: an idle-speed governor on the throttle, as an engine's own controller is: proportional and
        // integral on the speed error, working on the logarithm of the opening so one setting suits a
        // moped and a truck. While the clamp still holds the engine (the warm-up) it opens the throttle
        // until the clamp carries no torque, so the engine is already keeping itself turning when let go.
        // GOVERNOR_GAIN: a speed 10% low opens the throttle by 10% x gain at once; GOVERNOR_RATE: and by
        // that share again each second. IDLE_DRAG_SECONDS: when the plate is shut and the engine still
        // idles fast (an idle circuit that flows too much), a steady drag grows instead.
        constexpr double GOVERNOR_GAIN = 1.5, GOVERNOR_RATE = 0.5;
        constexpr double BALANCE_TORQUE = 15.0, BALANCE_RATE = 1.5;
        constexpr double OPENING_MIN = 1e-6, IDLE_DRAG_SECONDS = 3.0;
        double twist = 0, baseTorque = 0, opening = std::log(std::max(OPENING_MIN, throttle)), drag = 0, slowSpeed = target;
        bool controlling = false;
        auto setOpening = [&](double log) {
            engine->setSpeedControl(std::max(throttle, std::min(1.0, std::exp(log))));
        };
        auto balance = [&]() {
            // Under the clamp: open while the dyno has to drive the engine, close while it has to brake it.
            const double torque = sim->getFilteredDynoTorque();
            opening += BALANCE_RATE * std::max(-1.0, std::min(1.0, -torque / BALANCE_TORQUE)) * dt;
            opening = std::max(std::log(OPENING_MIN), std::min(0.0, opening));
            setOpening(opening);
        };
        auto control = [&]() {
            const double speed = std::abs(crank->m_body.v_theta);
            if (load == "soft") {
                twist += (speed - target) * dt;
                sim->m_dyno.m_torque = baseTorque + spring * twist + damper * (speed - target);
            }
            else {
                // The governor reads the speed as an engine's does, over a turn or so, not within a firing.
                slowSpeed += (speed - slowSpeed) * std::min(1.0, dt * target / (4 * constants::pi));
                const double error = (target - slowSpeed) / target;
                opening += GOVERNOR_RATE * error * dt;
                opening = std::max(std::log(OPENING_MIN), std::min(0.0, opening));
                setOpening(opening + GOVERNOR_GAIN * error);
                if (opening <= std::log(OPENING_MIN)) drag += inertia * target / IDLE_DRAG_SECONDS * -error * dt;
                else drag *= 1 - dt / IDLE_DRAG_SECONDS;
                drag = std::max(0.0, drag);
                sim->m_dyno.m_torque = drag;
            }
        };

        std::vector<float> audio;
        audio.reserve((size_t)((warmup + settleSeconds + hold) * audioRate) + audioRate);
        const int warmFrames = (int)std::lround(warmup * framesPerSecond);
        const int settleFrames = (int)std::lround(settleSeconds * framesPerSecond);
        const int holdFrames = (int)std::lround(hold * framesPerSecond);
        size_t keepFrom = 0;

        // The recording's cycles and sparks.
        std::vector<double> marks;
        long recordedSteps = 0;
        double lastAngle = crank->getCycleAngle();
        std::vector<int> sparks((size_t)engine->getCylinderCount(), 0);
        std::vector<double> work;
        int misfires = 0, partials = 0, burns = 0;
        std::ofstream probeFile;
        if (probe > 0) {
            probeFile.open((fs::path(outDir) / (name + ".probe.csv")).string());
            probeFile.precision(12);
            probeFile << "seconds,cycle_deg,rpm,collector_pa,outlet_mol_s,plenum_pa";
            for (int c = 0; c < engine->getCylinderCount(); ++c) probeFile << ",primary" << c << "_pa,cylinder" << c << "_pa,valve" << c << "_mol_s";
            probeFile << "\n";
        }
        std::ofstream traceFile;
        if (trace) {
            traceFile.open((fs::path(outDir) / (name + ".trace.csv")).string());
            traceFile << "seconds,cylinder,rpm,residual,instability,speed_factor,kernel_delay_ms,efficiency,partial,misfire,last_work_j,last_peak_bar\n";
        }

        for (int f = 0; f < warmFrames + settleFrames + holdFrames; ++f) {
            const bool recording = f >= warmFrames + settleFrames;
            const double k = !recording ? 0.0 : (double)(f - warmFrames - settleFrames) / std::max(1, holdFrames - 1);
            sim->m_dyno.m_rotationSpeed = units::rpm(rpm0 + (rpm1 - rpm0) * k);
            if (f == warmFrames && load != "hold") {
                // Hand over from the clamp at the torque it was holding with. A free engine whose shut
                // plate still passes more air than its idle needs keeps the brake it was leaning on (an
                // engine in a car idles against its accessories and its gearbox too).
                baseTorque = load == "soft" ? sim->getFilteredDynoTorque() : 0.0;
                if (load == "free") drag = std::max(0.0, sim->getFilteredDynoTorque());
                sim->m_dyno.m_torqueControl = true;
                controlling = true;
            }
            sim->startFixedFrame(stepsPerFrame);
            if (controlling) control();
            while (sim->simulateStep()) {
                if (controlling) control();
                else if (load == "free" && f * 4 > warmFrames) balance();
                const double angle = crank->getCycleAngle();
                if (recording) {
                    ++recordedSteps;
                    if (angle < lastAngle - 2 * constants::pi) {
                        const double before = 4 * constants::pi - lastAngle;
                        marks.push_back((recordedSteps - 1 + before / (before + angle)) * dt * audioRate);
                    }
                }
                lastAngle = angle;
                if (recording && recordedSteps * dt <= probe) {
                    probeFile << recordedSteps * dt << ',' << angle * 180 / constants::pi << ',' << units::toRpm(std::abs(crank->m_body.v_theta))
                        << ',' << engine->getExhaustSystem(0)->getSystem()->pressure() << ',' << engine->getExhaustSystem(0)->getFlow() / dt
                        << ',' << engine->getIntake(0)->m_system.pressure();
                    for (int c = 0; c < engine->getCylinderCount(); ++c) {
                        CombustionChamber *ch = engine->getChamber(c);
                        probeFile << ',' << ch->m_exhaustRunnerAndPrimary.pressure() << ',' << ch->m_system.pressure() << ',' << ch->getLastTimestepExhaustFlow() / dt;
                    }
                    probeFile << '\n';
                }
                for (int c = 0; c < engine->getCylinderCount(); ++c) {
                    const CombustionChamber::CycleRecord &r = engine->getChamber(c)->lastCycle();
                    if (r.count == sparks[(size_t)c]) continue;
                    sparks[(size_t)c] = r.count;
                    if (!recording) continue;
                    ++burns;
                    if (r.misfire) ++misfires;
                    if (r.partial) ++partials;
                    work.push_back(r.lastWork);
                    if (trace) {
                        traceFile << recordedSteps * dt << ',' << c << ',' << units::toRpm(std::abs(crank->m_body.v_theta)) << ','
                            << r.residual << ',' << r.instability << ',' << r.speedFactor << ',' << r.kernelDelay * 1000 << ','
                            << r.efficiency << ',' << (r.partial ? 1 : 0) << ',' << (r.misfire ? 1 : 0) << ','
                            << r.lastWork << ',' << r.lastPeakPressure / units::pressure(1.0, units::bar) << '\n';
                    }
                }
            }
            sim->endFrame();
            sim->synthesizer().renderOffline(&audio);
            if (f + 1 == warmFrames + settleFrames) keepFrom = audio.size();
        }

        std::vector<float> kept(audio.begin() + (long)keepFrom, audio.end());
        double peak = 0, sum = 0;
        for (float v : kept) { peak = std::max(peak, (double)std::fabs(v)); sum += (double)v * v; }
        const double rms = kept.empty() ? 0 : std::sqrt(sum / kept.size());
        const fs::path out = fs::path(outDir) / (name + ".wav");
        if (!raw && peak > 0) for (float &v : kept) v = (float)(v * (0.25 / peak));
        bool ok = writeWavFloat(out.string(), kept, audioRate);

        // The speed it really ran at, from whole cycles, and how far single cycles strayed from it.
        double meanRpm = engine->getRpm(), slowest = meanRpm, fastest = meanRpm;
        if (marks.size() >= 2) {
            meanRpm = 120.0 * audioRate * (double)(marks.size() - 1) / (marks.back() - marks.front());
            slowest = 1e9; fastest = 0;
            for (size_t i = 1; i < marks.size(); ++i) {
                const double r = 120.0 * audioRate / (marks[i] - marks[i - 1]);
                slowest = std::min(slowest, r); fastest = std::max(fastest, r);
            }
        }
        double workMean = 0, workDev = 0;
        for (double w : work) workMean += w;
        if (!work.empty()) workMean /= (double)work.size();
        for (double w : work) workDev += (w - workMean) * (w - workMean);
        if (work.size() > 1) workDev = std::sqrt(workDev / (double)(work.size() - 1));
        {
            std::ofstream side((fs::path(outDir) / (name + ".json")).string());
            side.precision(10);
            side << "{\n  \"rpm\": " << meanRpm << ",\n  \"asked\": " << rpm0 << ",\n  \"throttle\": " << throttle
                << ",\n  \"load\": \"" << load << "\",\n  \"slowest\": " << slowest << ",\n  \"fastest\": " << fastest
                << ",\n  \"burns\": " << burns << ",\n  \"partials\": " << partials << ",\n  \"misfires\": " << misfires
                << ",\n  \"workJ\": " << workMean << ",\n  \"workCov\": " << (workMean != 0 ? workDev / std::abs(workMean) : 0)
                << ",\n  \"marks\": [";
            for (size_t i = 0; i < marks.size(); ++i) side << (i ? ", " : "") << marks[i];
            side << "]\n}\n";
            ok = ok && (bool)side;
        }
        std::printf("%s rpm %.0f->%.0f (measured %.0f, cycles %.0f to %.0f, %s) throttle %.2f: %.2f s, peak %.1f, rms %.1f; %d burns, work %.0f J cov %.1f%%, %d partial, %d misfire\n",
            out.c_str(), rpm0, rpm1, meanRpm, slowest, fastest, load.c_str(), throttle, kept.size() / (double)audioRate, peak, rms,
            burns, workMean, workMean != 0 ? 100 * workDev / std::abs(workMean) : 0.0, partials, misfires);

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
