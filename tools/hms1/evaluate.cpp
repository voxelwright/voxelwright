// Native-endian float32 records. Eval consumes (view, light) and returns RGB
// radiance for unit light. Sample consumes (view, u1, u2) and returns a sampled
// light direction and RGB radiance divided by its solid-angle PDF.
#define POWITACQ_IMPLEMENTATION 1
#include "powitacq_rgb.h"
#include <iostream>

int main(int argc, char **argv) {
    const bool sample = argc == 3 && std::string(argv[2]) == "sample";
    if (argc != 2 && !sample) return 2;
    try {
        powitacq_rgb::BRDF brdf(argv[1]);
        float d[6];
        const auto bytes = (sample ? 5 : 6) * sizeof(float);
        while (std::cin.read(reinterpret_cast<char *>(d), bytes)) {
            const powitacq_rgb::Vector3f view(d[0], d[1], d[2]);
            powitacq_rgb::Vector3f rgb;
            if (sample) {
                powitacq_rgb::Vector3f light;
                rgb = brdf.sample({d[3], d[4]}, view, &light);
                std::cout.write(reinterpret_cast<const char *>(light.values), sizeof(light.values));
            } else {
                rgb = brdf.eval(view, {d[3], d[4], d[5]});
            }
            std::cout.write(reinterpret_cast<const char *>(rgb.values), sizeof(rgb.values));
        }
        return std::cin.eof() && !std::cin.gcount() && std::cout ? 0 : 1;
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
