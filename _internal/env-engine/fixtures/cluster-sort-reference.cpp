// Pinned node-policy oracle, not a replacement for actual Core nomination tests.
// The non-arithmetic values and comparator select libc++'s same non-branchless
// std::sort path used by Core's vector<unique_ptr<Cluster const>>.
#include <algorithm>
#include <cstdint>
#include <iostream>
#include <memory>
#include <numeric>
#include <vector>

struct Cluster {
    uint64_t instructions;
    size_t id;
};

int main() {
    std::cout << "{\"policy\":\"libc++-sdk27-nonbranchless\",\"vectors\":[";
    bool comma = false;
    uint64_t random = 0x5637352432abcdefULL;
    for (size_t n : {0, 1, 2, 3, 4, 5, 6, 23, 24, 25, 31, 32, 64, 127,
                     128, 129, 191, 256, 257, 511}) {
        for (unsigned pattern = 0; pattern != 12; ++pattern) {
            std::vector<uint64_t> weights;
            for (size_t i = 0; i != n; ++i) {
                random ^= random << 13;
                random ^= random >> 7;
                random ^= random << 17;
                uint64_t weight;
                switch (pattern) {
                case 0: weight = i; break;
                case 1: weight = n - i; break;
                case 2: weight = 17; break;
                case 3: weight = i % 2; break;
                case 4: weight = random % 3; break;
                case 5: weight = random % 19; break;
                case 6: weight = random; break;
                case 7: weight = std::min(i, n - i); break;
                case 8: weight = i % 5 ? i : n - i; break;
                case 9: weight = i == n / 2 ? UINT64_MAX : 0; break;
                case 10: weight = (i * 37) % (n + 1); break;
                default: weight = i < n / 2 ? i * 2 + 1 : (i - n / 2) * 2;
                }
                weights.push_back(weight);
            }
            for (bool heap : {false, true}) {
                if (heap && n < 24) continue;
                std::vector<std::unique_ptr<Cluster const>> clusters;
                for (size_t i = 0; i != n; ++i)
                    clusters.push_back(std::make_unique<Cluster>(Cluster{weights[i], i}));
                auto compare = [](auto const& a, auto const& b) {
                    return a->instructions > b->instructions;
                };
                if (heap)
                    std::partial_sort(clusters.begin(), clusters.end(), clusters.end(), compare);
                else
                    std::sort(clusters.begin(), clusters.end(), compare);
                if (comma) std::cout << ',';
                comma = true;
                std::cout << "{\"heap\":" << (heap ? "true" : "false") << ",\"weights\":[";
                for (size_t i = 0; i != n; ++i) {
                    if (i) std::cout << ',';
                    std::cout << weights[i];
                }
                std::cout << "],\"order\":[";
                for (size_t i = 0; i != n; ++i) {
                    if (i) std::cout << ',';
                    std::cout << clusters[i]->id;
                }
                std::cout << "]}";
            }
        }
    }
    std::cout << "]}\n";
}
