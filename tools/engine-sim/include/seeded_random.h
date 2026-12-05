#ifndef ATG_ENGINE_SIM_SEEDED_RANDOM_H
#define ATG_ENGINE_SIM_SEEDED_RANDOM_H

// Voxelwright: a small generator each random part of the simulation owns, so a
// render is the same bytes from the same seed and changing one part (the
// synthesizer's noise, say) does not reshuffle another (which burns misfire).
// rand() is shared by everything that calls it. Plain integer and double
// arithmetic only, so every compiler and C library gives the same numbers.

#include <cstdint>

class SeededRandom {
    public:
        SeededRandom(uint64_t seed = 0x9E3779B97F4A7C15ull) { this->seed(seed); }

        void seed(uint64_t seed, uint64_t stream = 0) {
            m_state = seed * 0x9E3779B97F4A7C15ull + stream * 0xD1B54A32D192ED03ull + 0x8CB92BA72F3D8DD7ull;
            next(); next();
        }

        // splitmix64
        uint64_t next() {
            uint64_t z = (m_state += 0x9E3779B97F4A7C15ull);
            z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ull;
            z = (z ^ (z >> 27)) * 0x94D049BB133111EBull;
            return z ^ (z >> 31);
        }

        // [0, 1)
        double uniform() { return (double)(next() >> 11) * (1.0 / 9007199254740992.0); }

        // [-1, 1)
        double bipolar() { return 2.0 * uniform() - 1.0; }

        // Mean 0, deviation 1, within +-6 (the sum of twelve uniforms): no libm, so it is the same everywhere.
        double normal() {
            double s = 0;
            for (int i = 0; i < 12; ++i) s += uniform();
            return s - 6.0;
        }

    private:
        uint64_t m_state;
};

#endif /* ATG_ENGINE_SIM_SEEDED_RANDOM_H */
