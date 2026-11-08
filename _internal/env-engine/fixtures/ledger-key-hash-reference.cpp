// Calls the original Core LedgerHashUtils/ShortHash implementations directly.
// Input XDR is synthetic hash-domain data, not operation-admission evidence.
#include <algorithm>
#include <cassert>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>
#include "ledger/LedgerHashUtils.h"

int main(int argc, char** argv) {
    assert(argc == 2 && sizeof(size_t) == 8);
    assert(sodium_init() >= 0);
    stellar::shortHash::initialize();
    auto seed = stellar::shortHash::getShortHashInitKey();
    std::ifstream input(argv[1]);
    assert(input.is_open());
    std::cout << "{\"source\":\"Core-a9d72b0-original-LedgerHashUtils\",\"key\":[";
    for (size_t i=0; i<seed.size(); ++i) {
        if(i) std::cout << ',';
        std::cout << unsigned(seed[i]);
    }
    std::cout << "],\"vectors\":[";
    std::string hex;
    bool comma=false;
    size_t index=0;
    try {
        while(input >> hex) {
            assert(hex.size()%2 == 0);
            std::vector<uint8_t> bytes;
            for(size_t i=0;i<hex.size();i+=2)
                bytes.push_back(static_cast<uint8_t>(std::stoul(hex.substr(i,2),nullptr,16)));
            stellar::LedgerKey key;
            xdr::xdr_from_opaque(bytes,key);
            auto canonical=xdr::xdr_to_opaque(key);
            assert(canonical.size()==bytes.size() && std::equal(canonical.begin(),canonical.end(),bytes.begin()));
            auto hash=std::hash<stellar::LedgerKey>{}(key);
            if(comma) std::cout << ',';
            comma=true;
            std::cout << "{\"xdr\":[";
            for(size_t i=0;i<bytes.size();++i) {
                if(i) std::cout << ',';
                std::cout << unsigned(bytes[i]);
            }
            std::cout << "],\"hash\":" << hash << '}';
            ++index;
        }
    } catch(std::exception const& error) {
        std::cerr << "LedgerKey input index " << index << ": " << error.what() << '\n';
        return 1;
    }
    std::cout << "]}\n";
}
