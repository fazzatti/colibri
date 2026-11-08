// Link against the pinned upstream TransactionUtils.o; no sequence formula here.
#include "transactions/TransactionUtils.h"
#include <cstdint>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>

struct Observation
{
    std::string kind;
    std::string value;
};

template <typename F>
Observation
observe(F const& call)
{
    try
    {
        return {"OK", std::to_string(call())};
    }
    catch (std::runtime_error const& error)
    {
        return {"ERROR", error.what()};
    }
}

int
main(int argc, char** argv)
{
    for (int index = 1; index < argc; ++index)
    {
        auto input = std::stoull(argv[index]);
        if (input > std::numeric_limits<uint32_t>::max())
        {
            throw std::invalid_argument("Oracle inputs must be uint32");
        }
        auto sequence = static_cast<uint32_t>(input);
        stellar::LedgerHeader header{};
        header.ledgerSeq = sequence;
        auto scalar = observe([&] {
            return stellar::getStartingSequenceNumber(sequence);
        });
        auto fromHeader = observe([&] {
            return stellar::getStartingSequenceNumber(header);
        });
        std::cout << sequence << '\t' << scalar.kind << '\t' << scalar.value
                  << '\t' << fromHeader.kind << '\t' << fromHeader.value << '\n';
    }
}
