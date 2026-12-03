// Batch adapter for EPFL's RGB evaluator. stdin: interleaved view/light float32
// triples, stdout: linear RGB BRDF * N.L (both streams native endian).
#define POWITACQ_IMPLEMENTATION 1
#include "powitacq_rgb.h"
#include <iostream>

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    try {
        powitacq_rgb::BRDF brdf(argv[1]);
        float d[6];
        while (std::cin.read(reinterpret_cast<char *>(d), sizeof(d))) {
            auto rgb = brdf.eval({d[0], d[1], d[2]}, {d[3], d[4], d[5]});
            std::cout.write(reinterpret_cast<const char *>(rgb.values), sizeof(rgb.values));
        }
        return std::cin.eof() && !std::cin.gcount() && std::cout ? 0 : 1;
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
