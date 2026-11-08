"""Extract the pinned Core conflict preparation body without editing Core.

Actual Core LedgerKey hashing and BitSet are used. Primitive transaction frames
supply footprints/instructions; this is not admission or ledger application.
"""
from pathlib import Path
import hashlib,json,sys
core, output = map(Path, sys.argv[1:])
sha=lambda data:hashlib.sha256(data).hexdigest()
source=(core/"src/herder/ParallelTxSetBuilder.cpp").read_bytes()
assert sha(source)=="37c027f184a5a52f29d9d5b3c6ade496e1304471dd91961763e311cd7bc22428"
text=source.decode()
builder=text[text.index("struct BuilderTx"):text.index("// Cluster of")]
prepare=text[text.index("std::vector<BuilderTx>\nprepareBuilderTxs"):text.index("\n} // namespace")]
prefix=r'''
// Copyright SDF/contributors, Apache-2.0. Component adapters only.
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <memory>
#include <string>
#include <vector>
#include "ledger/LedgerHashUtils.h"
#include "util/BitSet.h"
namespace stellar {
struct TransactionFrameBase {
    SorobanResources resources;
    SorobanResources const& sorobanResources() const { return resources; }
};
using TxFrameList=std::vector<std::shared_ptr<TransactionFrameBase>>;
'''
driver=r'''
}
using namespace stellar;
int main(int argc,char**argv) {
    assert(argc==2 && sizeof(size_t)==8 && sodium_init()>=0);
    shortHash::initialize();
    auto seed=shortHash::getShortHashInitKey();
    std::ifstream input(argv[1]);assert(input.is_open());
    std::string hex;
    std::vector<LedgerKey> keys;
    unsigned counts[10]={};
    while(input>>hex) {
        std::vector<uint8_t> bytes;
        assert(hex.size()%2==0);
        for(size_t i=0;i<hex.size();i+=2) bytes.push_back(std::stoul(hex.substr(i,2),nullptr,16));
        LedgerKey key;xdr::xdr_from_opaque(bytes,key);
        auto canonical=xdr::xdr_to_opaque(key);
        assert(canonical.size()==bytes.size() && std::equal(canonical.begin(),canonical.end(),bytes.begin()));
        unsigned kind=key.type();assert(kind<10);
        if(counts[kind]++ < (kind==6?40:12)) keys.push_back(key);
    }
    // Intentionally different keys with an original-Core field-hash collision.
    // Offer execution is not admitted or qualified by these hash-domain inputs.
    size_t collisionA=keys.size(),collisionB=collisionA+1;
    LedgerKey a(OFFER),b(OFFER);
    a.offer().offerID=b.offer().offerID=42;
    a.offer().sellerID.ed25519()[0]=11;b.offer().sellerID.ed25519()[0]=22;
    assert(xdr::xdr_to_opaque(a)!=xdr::xdr_to_opaque(b) && std::hash<LedgerKey>{}(a)==std::hash<LedgerKey>{}(b));
    keys.push_back(a);keys.push_back(b);
    std::cout<<"{\"source\":\"Core-a9d72b0-prepareBuilderTxs-exact\",\"key\":[";
    for(size_t i=0;i<seed.size();++i){if(i)std::cout<<',';std::cout<<unsigned(seed[i]);}
    std::cout<<"],\"keys\":[";
    for(size_t i=0;i<keys.size();++i){
        if(i)std::cout<<',';std::cout<<'[';auto bytes=xdr::xdr_to_opaque(keys[i]);
        for(size_t j=0;j<bytes.size();++j){if(j)std::cout<<',';std::cout<<unsigned(bytes[j]);}
        std::cout<<']';
    }
    std::cout<<"],\"collisionPair\":["<<collisionA<<','<<collisionB<<"],\"scenarios\":[";
    bool comma=false;uint64_t random=0xf451a973adc12345ULL;
    for(size_t n:{0,1,2,3,7,17,33,65}) for(unsigned pattern=0;pattern<8;++pattern){
        TxFrameList frames;
        std::vector<std::vector<size_t>> read(n),write(n);
        auto next=[&](){random^=random<<13;random^=random>>7;random^=random<<17;return random;};
        for(size_t i=0;i<n;++i){
            if(pattern==1)read[i]={0};
            if(pattern==2)write[i]={0};
            if(pattern==3){read[i]={i%keys.size()};write[i]={(i+1)%keys.size()};}
            if(pattern==4){if(i==0)write[i]={0};else read[i]={0};}
            if(pattern==5){
                for(size_t j=0;j<6;++j)(next()%2?read[i]:write[i]).push_back(next()%keys.size());
                // Different access lists model raw preparation, not admission.
            }
            if(pattern==6){
                if(i%3==0)write[i]={collisionA,collisionB};
                else if(i%3==1)read[i]={collisionA,collisionB};
                else {read[i]={collisionA};write[i]={collisionB};}
            }
            if(pattern==7){read[i]={(i*7)%keys.size()};write[i]={(i*13+5)%keys.size()};}
            auto frame=std::make_shared<TransactionFrameBase>();
            frame->resources.instructions=i==0?0:(i==1?UINT32_MAX:static_cast<uint32_t>(next()));
            for(auto k:read[i])frame->resources.footprint.readOnly.push_back(keys[k]);
            for(auto k:write[i])frame->resources.footprint.readWrite.push_back(keys[k]);
            frames.push_back(frame);
        }
        auto prepared=prepareBuilderTxs(frames);
        assert(prepared.size()==n);
        if(comma)std::cout<<',';comma=true;
        std::cout<<"{\"pattern\":"<<pattern<<",\"transactions\":[";
        for(size_t i=0;i<n;++i){
            if(i)std::cout<<',';
            std::cout<<"{\"instructions\":"<<prepared[i].mInstructions<<",\"read\":[";
            for(size_t j=0;j<read[i].size();++j){if(j)std::cout<<',';std::cout<<read[i][j];}
            std::cout<<"],\"write\":[";
            for(size_t j=0;j<write[i].size();++j){if(j)std::cout<<',';std::cout<<write[i][j];}
            std::cout<<"],\"conflicts\":[";
            size_t id=0;bool inner=false;
            while(prepared[i].mConflictTxs.nextSet(id)){
                if(inner)std::cout<<',';inner=true;std::cout<<id;++id;
            }
            std::cout<<"]}";
        }
        std::cout<<"]}";
    }
    std::cout<<"]}\n";
}
'''
(output/"oracle.cpp").write_text(prefix+builder+prepare+driver)
(output/"extraction-provenance.json").write_text(json.dumps({
 "source":str(core/"src/herder/ParallelTxSetBuilder.cpp"),"sourceSha256":sha(source),
 "builderSha256":sha(builder.encode()),"prepareSha256":sha(prepare.encode()),
 "bodiesUnchanged":True,"originalLedgerKeyHashAndBitSet":True,
 "scope":"Raw footprint preparation, including hash collisions, not candidate admission or ledger application"
},indent=2)+"\n")

