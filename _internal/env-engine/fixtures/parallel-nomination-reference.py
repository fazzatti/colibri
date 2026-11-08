"""Pinned Core parallel nomination with original mixed-ledger envelopes.

The Stage, conflict preparation, stage-count search, score choice and production
pointer comparator bodies are extracted unchanged. Primitive frame/configuration
adapters supply recorded inputs. This is a nomination component comparison,
not candidate authentication or a new Core ledger application.
"""
from pathlib import Path
import hashlib,json,sys
core,output,fixture=map(Path,sys.argv[1:])
sha=lambda x:hashlib.sha256(x).hexdigest()
sources={}
def source(name):
    p=core/name
    data=p.read_bytes();sources[name]=sha(data);return data.decode()
def between(text,start,end):
    return text[text.index(start):text.index(end,text.index(start))]
builder=source("src/herder/ParallelTxSetBuilder.cpp")
assert sha(builder.encode())=="37c027f184a5a52f29d9d5b3c6ade496e1304471dd91961763e311cd7bc22428"
body=builder[builder.index("namespace stellar"):]
surge=source("src/herder/SurgePricingUtils.cpp")
comparator=between(surge,"TxFeeComparator::TxFeeComparator","SurgePricingPriorityQueue::SurgePricingPriorityQueue")
rate=between(surge,"int\nfeeRate3WayCompare(int64_t","int64_t\ncomputeBetterFee")
frame_rate=between(surge,"int\nfeeRate3WayCompare(TransactionFrameBase","\n} // namespace")
header=source("src/herder/SurgePricingUtils.h")
comparator_class=between(header,"class TxFeeComparator","\n// Configuration for multi-lane")
resource=source("src/util/TxResource.cpp")
resource_ops=between(resource,"bool\nanyGreater","// All greater")+between(resource,"Resource&\nResource::operator-=","Resource\nlimitTo")
numeric=source("src/util/numeric.cpp")
multiply=between(numeric,"uint128_t\nbigMultiplyUnsigned","// Fix R >= 0.")
frame=source("src/transactions/TransactionFrame.cpp")
disk_reads=between(frame,"uint32_t\ngetNumDiskReadEntries","\n} // namespace")
records=json.loads(fixture.read_text())
with(output/"candidates.hex").open("x")as out:
    for row in records["cases"]:
        for envelope in row["candidates"]:out.write(str(row["protocol"])+" "+bytes(envelope).hex()+"\n")
prefix=r'''
// Copyright SDF/contributors, Apache-2.0. Primitive input adapters only.
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <limits>
#include <memory>
#include <numeric>
#include <optional>
#include <thread>
#include <unordered_set>
#include <vector>
#include "ledger/LedgerHashUtils.h"
#include "util/BitSet.h"
#include "util/GlobalChecks.h"
#include "util/TxResource.h"
#include "util/numeric128.h"
#undef CLOG_DEBUG
#define CLOG_DEBUG(...) ((void)0)
namespace stellar {
[[noreturn]] void printAssertFailureAndAbort(char const*,char const*,int){std::abort();}
[[noreturn]] void printAssertFailureAndThrow(char const*,char const*,int){throw std::runtime_error("Core fixture assertion");}
bool isSorobanEntry(LedgerKey const& key){return key.type()==CONTRACT_DATA||key.type()==CONTRACT_CODE;}
'''
adapters=r'''
struct TransactionFrameBase {
    TransactionEnvelope envelope;
    size_t id;
    auto const& inner()const{return envelope.v1().tx;}
    SorobanResources const& sorobanResources()const{return inner().ext.sorobanData().resources;}
    int64_t getInclusionFee()const{return int64_t(inner().fee)-inner().ext.sorobanData().resourceFee;}
    uint32_t getNumOperations()const{return inner().operations.size();}
    Resource getResources(bool,uint32_t)const {
        auto const&r=sorobanResources();
        auto disk=getNumDiskReadEntries(r,inner().ext.sorobanData().ext,
            inner().operations.at(0).body.type()==RESTORE_FOOTPRINT);
        return Resource({1,r.instructions,int64_t(xdr::xdr_size(envelope)),r.diskReadBytes,r.writeBytes,
            disk,int64_t(r.footprint.readWrite.size())});
    }
};
using TransactionFrameBasePtr=std::shared_ptr<TransactionFrameBase>;
using TxFrameList=std::vector<TransactionFrameBasePtr>;
using TxStageFrameList=std::vector<std::vector<TxFrameList>>;
struct SorobanNetworkConfig {
    uint32_t clusters;uint64_t instructions;
    uint32_t ledgerMaxDependentTxClusters()const{return clusters;}
    uint64_t ledgerMaxInstructions()const{return instructions;}
};
struct Config {uint32_t SOROBAN_PHASE_MIN_STAGE_COUNT=1,SOROBAN_PHASE_MAX_STAGE_COUNT=4;};
struct SurgePricingLaneConfig {
    std::vector<Resource> limits;
    auto const& getLaneLimits()const{return limits;}
};
static size_t selectedSeed=0;
template<typename T>T rand_uniform(T,T){return static_cast<T>(selectedSeed);}
int feeRate3WayCompare(int64_t,uint32_t,int64_t,uint32_t);
'''
driver=r'''
}
using namespace stellar;
static void emitNumbers(auto const& values){
    std::cout<<'[';bool comma=false;for(auto v:values){if(comma)std::cout<<',';comma=true;std::cout<<+v;}std::cout<<']';
}
int main(int argc,char**argv){
    assert(argc==2&&sizeof(size_t)==8&&sodium_init()>=0);
    shortHash::initialize();auto key=shortHash::getShortHashInitKey();
    std::vector<std::pair<uint32_t,TransactionEnvelope>> input;
    std::ifstream in(argv[1]);assert(in);uint32_t protocol;std::string hex;
    while(in>>protocol>>hex){
        std::vector<uint8_t> bytes;for(size_t i=0;i<hex.size();i+=2)bytes.push_back(std::stoul(hex.substr(i,2),nullptr,16));
        TransactionEnvelope envelope;xdr::xdr_from_opaque(bytes,envelope);
        assert(xdr::xdr_to_opaque(envelope)==bytes);
        assert(envelope.type()==ENVELOPE_TYPE_TX);
        if(envelope.v1().tx.ext.v()==1)input.emplace_back(protocol,envelope);
    }
    std::cout<<"{\"source\":\"Core-a9d72b0-parallel-nomination-exact\",\"hashKey\":";emitNumbers(key);
    std::cout<<",\"cases\":[";bool comma=false;
    for(uint32_t profile:{28,29})for(size_t seed:{size_t(0),SIZE_MAX})
    for(unsigned dimension=0;dimension<7;++dimension)for(unsigned level=0;level<5;++level){
        selectedSeed=seed;TxFrameList frames;
        for(auto const&[p,e]:input)if(p==profile){
            auto tx=std::make_shared<TransactionFrameBase>();tx->envelope=e;tx->id=frames.size();frames.push_back(tx);
        }
        assert(frames.size()==4);std::vector<int64_t> total(7,0);
        for(auto const&tx:frames)for(size_t d=0;d<7;++d)
            total[d]+=tx->getResources(false,profile).getVal(Resource::Type(d));
        auto limits=total;limits[1]=INT64_MAX;
        for(size_t d=0;d<7;++d)if(d!=1)limits[d]=std::max<int64_t>(total[d]*2,100);
        uint64_t cpu=std::max<int64_t>(total[1],1);
        int64_t target=total[dimension]*level/4;
        if(dimension==1)cpu=target;else limits[dimension]=target;
        SorobanNetworkConfig network{2,cpu};Config config;
        auto lane=std::make_shared<SurgePricingLaneConfig>();lane->limits.emplace_back(limits);
        std::vector<bool> pressure;auto stages=buildSurgePricedParallelSorobanPhase(frames,config,network,lane,pressure,profile);
        assert(pressure.size()==1);
        if(comma)std::cout<<',';comma=true;
        std::cout<<"{\"protocol\":"<<profile<<",\"dimension\":"<<dimension<<",\"level\":"<<level
            <<",\"seed\":"<<seed<<",\"clusters\":2,\"instructions\":"<<cpu<<",\"limits\":";
        emitNumbers(limits);std::cout<<",\"trace\":[";
        for(size_t i=0;i<frames.size();++i){if(i)std::cout<<',';std::cout<<(reinterpret_cast<size_t>(frames[i].get())^seed);}
        std::cout<<"],\"envelopes\":[";for(size_t i=0;i<frames.size();++i){if(i)std::cout<<',';emitNumbers(xdr::xdr_to_opaque(frames[i]->envelope));}
        std::cout<<"],\"resources\":[";for(size_t i=0;i<frames.size();++i){if(i)std::cout<<',';std::vector<int64_t> r;for(size_t d=0;d<7;++d)r.push_back(frames[i]->getResources(false,profile).getVal(Resource::Type(d)));emitNumbers(r);}
        std::cout<<"],\"stages\":[";int64_t score=0;
        for(size_t s=0;s<stages.size();++s){if(s)std::cout<<',';std::cout<<'[';
            for(size_t c=0;c<stages[s].size();++c){if(c)std::cout<<',';std::vector<size_t> ids;
                for(auto const&tx:stages[s][c]){ids.push_back(tx->id);score+=tx->getInclusionFee();}emitNumbers(ids);}
            std::cout<<']';}
        std::cout<<"],\"score\":"<<score<<",\"constrained\":"<<(pressure[0]?"true":"false")<<'}';
    }
    std::cout<<"]}\n";
}
'''
content=prefix+disk_reads+adapters+comparator_class+multiply+frame_rate+rate+comparator+resource_ops+"\n}\n"+body+"\nnamespace stellar {\n"+driver
(output/"oracle.cpp").write_text(content)
(output/"extraction-provenance.json").write_text(json.dumps({
    "sources":sources,"originalNominationBodySha256":sha(body.encode()),
    "originalComparatorBodySha256":sha(comparator.encode()),
    "algorithmBodiesUnchanged":True,"buildTestsDefined":False,
    "originalEnvelopesSha256":sha(fixture.read_bytes()),
    "scope":"Exact nomination component and production allocation tie policy with original recorded envelopes. Config/frame adapters are not admission or ledger application.",
    "adapters":"Primitive profile>=23 resource access, exact XDR byte size, ordinary envelope inclusion fee; raw vectors independently checked by Rust. Node seed supplied explicitly and allocation addresses recorded. Logging is disabled, assertions fail closed."
},indent=2)+"\n")

