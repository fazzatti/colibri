"""Extract the exact pinned Core Stage body for a bounded component oracle.

No Core source is edited. Transaction/configuration adapters supply primitive
inputs; Stage, Cluster and BitSet algorithms are the pinned source, not models.
This does not establish candidate validity, footprint hashing, nomination policy
or actual ledger application. Run only through the task's guarded driver.
"""
from pathlib import Path
import hashlib
import json
import sys

core, output = map(Path, sys.argv[1:])
sha = lambda value: hashlib.sha256(value).hexdigest()
source = (core / "src/herder/ParallelTxSetBuilder.cpp").read_bytes()
assert sha(source) == "37c027f184a5a52f29d9d5b3c6ade496e1304471dd91961763e311cd7bc22428"
text = source.decode()
stage = text[text.index("// Configuration for parallel partitioning"):text.index("struct ParallelPhaseBuildResult")]
assert sha(stage.encode()) == "a70df7d4abc58a0bcc910432a5a391b604bc98812477bc69207a5365f828b6db"
bitset = (core / "src/util/BitSet.h").read_bytes()
assert sha(bitset) == "9747d5ef2fcdf2ead3003df2e384900c00a7587d21c8338dba0bb8893ae63a55"
includes = output / "includes/util"
includes.mkdir(parents=True, exist_ok=False)
# Logging.h is unused by this header. Remove only that dependency include,
# keeping every BitSet method and the original C implementation unchanged.
assert bitset.count(b'#include "util/Logging.h"') == 1
(includes / "BitSet.h").write_bytes(bitset.replace(b'#include "util/Logging.h"', b'#include <cstdint>'))
for filename in ("cbitset.c", "cbitset.h", "cbitset_portability.h"):
    (includes / filename).write_bytes((core / "lib/util" / filename).read_bytes())
prefix = r'''
// Copyright 2025 Stellar Development Foundation and contributors. Apache-2.0.
#include <algorithm>
#include <cstdint>
#include <functional>
#include <iostream>
#include <limits>
#include <memory>
#include <optional>
#include <unordered_set>
#include <vector>
#include "util/BitSet.h"
#define ZoneScoped
struct SorobanNetworkConfig {
    uint32_t clusters;
    uint64_t instructions;
    uint32_t ledgerMaxDependentTxClusters() const { return clusters; }
    uint64_t ledgerMaxInstructions() const { return instructions; }
};
struct TransactionFrameBase {
    struct Resources { uint32_t instructions; } resources;
    Resources const& sorobanResources() const { return resources; }
};
'''
driver = r'''
static void emitClusters(Stage const& stage) {
    std::vector<std::pair<size_t,size_t>> entries;
    stage.visitAllTransactions([&](size_t bin, size_t tx) { entries.emplace_back(bin,tx); });
    std::cout << '[';
    std::vector<size_t> bins;
    for (auto [bin,tx] : entries)
        if (std::find(bins.begin(),bins.end(),bin) == bins.end()) bins.push_back(bin);
    for (size_t i=0;i<bins.size();++i) {
        if(i) std::cout << ',';
        std::cout << '[';
        bool comma=false;
        for(auto [bin,tx]:entries) if(bin==bins[i]) {
            if(comma) std::cout << ',';
            comma=true; std::cout << tx;
        }
        std::cout << ']';
    }
    std::cout << ']';
}
int main() {
    std::cout << "{\"source\":\"Core-a9d72b0-Stage-exact\",\"vectors\":[";
    bool comma=false;
    uint64_t random=0x7129afcbc5123456ULL;
    for (size_t n:{0,1,7,17,33,65}) for(uint32_t bins:{1,2,3,4})
    for(uint64_t capacity:{0,10,50}) for(unsigned pattern=0;pattern<6;++pattern) {
        std::vector<TransactionFrameBase> frames(n);
        for(size_t i=0;i<n;++i) {
            random^=random<<13;random^=random>>7;random^=random<<17;
            uint32_t instructions;
            if(pattern==0) instructions=0;
            else if(pattern==5) instructions=i<30?0:(i<34?6:5);
            else if(pattern==1) instructions=static_cast<uint32_t>(i%7);
            else instructions=static_cast<uint32_t>(random%(capacity*2+1));
            frames[i].resources.instructions=instructions;
        }
        std::vector<BuilderTx> txs;
        for(size_t i=0;i<n;++i) txs.emplace_back(i,frames[i]);
        for(size_t i=0;i<n;++i) for(size_t j=i+1;j<n;++j) {
            bool conflict=false;
            if(pattern==1) conflict=j==i+1;
            if(pattern==2) conflict=i%3==j%3;
            if(pattern==3) conflict=i==0;
            if(pattern==4) conflict=(i*17+j*3)%13==0;
            if(conflict) {txs[i].mConflictTxs.set(j);txs[j].mConflictTxs.set(i);}
        }
        if(comma) std::cout << ',';
        comma=true;
        std::cout << "{\"bins\":" << bins << ",\"capacity\":" << capacity << ",\"transactions\":[";
        for(size_t i=0;i<n;++i) {
            if(i) std::cout << ',';
            std::cout << "{\"id\":" << i << ",\"instructions\":" << txs[i].mInstructions << ",\"conflicts\":[";
            size_t id=0;bool innerComma=false;
            while(txs[i].mConflictTxs.nextSet(id)) {
                if(innerComma) std::cout << ',';
                innerComma=true;std::cout << id;++id;
            }
            std::cout << "]}";
        }
        std::cout << "],\"steps\":[";
        SorobanNetworkConfig config{bins,capacity};
        Stage stage(ParallelPartitionConfig(1,config),n);
        for(size_t i=0;i<n;++i) {
            if(i) std::cout << ',';
            bool accepted=stage.tryAdd(txs[i]);
            std::cout << "{\"accepted\":" << (accepted?"true":"false") << ",\"clusters\":";
            emitClusters(stage);std::cout << '}';
        }
        std::cout << "]}";
    }
    std::cout << "]}\n";
}
'''
(output / "oracle.cpp").write_text(prefix + stage + driver)
(output / "extraction-provenance.json").write_text(json.dumps({
    "source": str(core / "src/herder/ParallelTxSetBuilder.cpp"),
    "sourceSha256": sha(source), "extractedStageSha256": sha(stage.encode()),
    "stageBodyUnchanged": True, "bitSetMethodsUnchanged": True,
    "bitSetDependencyChange": "Removed unused Logging.h include only.",
    "scope": "Exact Stage component with primitive input adapters. Not actual Core nomination/application.",
}, indent=2) + "\n")
