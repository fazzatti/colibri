// Primitive oracle for Core a9d72b0's ShortHash.cpp/XDRShortHasher.
// Reuse the original SipHash24 implementation and its linked libsodium
// crypto_shorthash primitive. Fixture keys are public test inputs, not secrets.
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <iostream>
#include <vector>
#include <sodium.h>
#include "util/siphash.h"

int main() {
    static_assert(sizeof(size_t) == 8 && crypto_shorthash_BYTES == 8);
    uint64_t endian = 1;
    assert(*reinterpret_cast<unsigned char*>(&endian) == 1);
    std::vector<size_t> lengths;
    for (size_t i = 0; i <= 65; ++i) lengths.push_back(i);
    for (size_t i : {127,128,129,247,248,249,255,256,257,263,264,265,
                     511,512,513,1023,1024,1025}) lengths.push_back(i);
    bool comma = false;
    std::cout << "{\"source\":\"Core-a9d72b0-SipHash24-and-libsodium\",\"vectors\":[";
    for (unsigned key_index = 0; key_index < 3; ++key_index) {
        unsigned char key[16];
        for (unsigned i = 0; i < 16; ++i)
            key[i] = key_index == 0 ? i : key_index == 1 ? 0 : 255;
        for (size_t length : lengths) {
            std::vector<unsigned char> bytes(length + 1);
            for (size_t i = 0; i < length; ++i) bytes[i] = i % 256;
            uint64_t raw;
            assert(crypto_shorthash(reinterpret_cast<unsigned char*>(&raw),
                                    bytes.data(), length, key) == 0);
            SipHash24 whole(key);
            whole.update(bytes.data(), length);
            assert(raw == whole.digest());
            SipHash24 stream(key);
            size_t offset = 0, index = 0;
            size_t chunks[] = {1,7,8,31,256};
            while (offset < length) {
                size_t chunk = std::min(length-offset, chunks[index++ % 5]);
                stream.update(bytes.data()+offset, chunk);
                offset += chunk;
            }
            assert(raw == stream.digest());
            if (comma) std::cout << ',';
            comma = true;
            std::cout << "{\"key\":[";
            for (unsigned i = 0; i < 16; ++i) {
                if (i) std::cout << ',';
                std::cout << unsigned(key[i]);
            }
            std::cout << "],\"bytes\":[";
            for (size_t i = 0; i < length; ++i) {
                if (i) std::cout << ',';
                std::cout << unsigned(bytes[i]);
            }
            std::cout << "],\"hash\":" << raw << '}';
        }
    }
    std::cout << "]}\n";
}
