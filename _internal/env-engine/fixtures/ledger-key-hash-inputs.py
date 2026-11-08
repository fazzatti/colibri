"""Synthetic wire inputs from pinned Stellar LedgerKey/SCVal XDR schemas.

The oracle must decode and exactly re-encode every input before hashing. These
are hash-domain vectors, including XDR-valid values that are not admissible
operations. Their existence does not expand task1121's operation allowlist.
"""
from pathlib import Path
import json
import struct
import sys

output = Path(sys.argv[1])
u32 = lambda value: struct.pack(">I", value)
u64 = lambda value: struct.pack(">Q", value)
i32 = lambda value: struct.pack(">i", value)
i64 = lambda value: struct.pack(">q", value)
opaque = lambda value: u32(len(value)) + value + bytes((-len(value)) % 4)
vectors = []

def add(kind, body, description):
    vectors.append({"type": kind, "description": description, "xdr": u32(kind) + body})

for seed in (0, 1, 255):
    raw = bytes((seed + i) % 256 for i in range(32))
    account = u32(0) + raw
    add(0, account, "account")
    for asset, body in (
        (0, b""),
        (1, b"AB\x00Z" + account),
        (2, b"ABCDEFGHIJKL" + account),
        (3, raw),
    ):
        add(1, account + u32(asset) + body, f"trustline asset {asset}")
    for number in (-(2**63), -1, 0, 1, 2**63 - 1):
        add(2, account + i64(number), f"offer ID {number}; hashing only")
    for length in (0, 1, 7, 8, 9, 31, 32, 63, 64):
        add(3, account + opaque(bytes((seed + i) % 128 for i in range(length))), f"data name {length}")
    add(4, u32(0) + raw, "claimable balance ID")
    add(5, raw, "liquidity pool ID")
    addresses = [
        u32(0) + account,
        u32(1) + raw,
        u32(2) + u64(2**64 - 1) + raw,
        u32(3) + u32(0) + raw,
        u32(4) + raw,
    ]
    values = [
        u32(0) + u32(0), u32(0) + u32(1), u32(1),
        u32(3) + u32(0), u32(3) + u32(2**32 - 1),
        u32(4) + i32(-(2**31)), u32(4) + i32(2**31 - 1),
        u32(5) + u64(2**64 - 1), u32(6) + i64(-(2**63)),
        u32(7) + u64(2**64 - 1), u32(8) + u64(0),
        u32(9) + u64(2**64 - 1) + u64(17),
        u32(10) + i64(-(2**63)) + u64(2**64 - 1),
        u32(11) + u64(2**64 - 1) * 4,
        u32(12) + i64(-(2**63)) + u64(2**64 - 1) * 3,
        u32(14) + opaque("héllo".encode()),
        u32(15) + opaque(b"counter"),
        u32(16) + u32(0),
        u32(16) + u32(1) + u32(2) + u32(3) + u32(42) + u32(6) + i64(-1),
        u32(17) + u32(0),
        u32(17) + u32(1) + u32(1) + u32(3) + u32(4) + u32(13) + opaque(b"value"),
        u32(20), u32(21) + i64(-(2**63)),
    ]
    values += [u32(13) + opaque(bytes(i % 256 for i in range(n))) for n in (0, 1, 7, 8, 9, 31, 32, 255, 256, 257, 1025)]
    values += [u32(18) + address for address in addresses]
    for address_index, address in enumerate(addresses):
        for value_index, value in enumerate(values):
            for durability in (0, 1):
                add(6, address + value + u32(durability), f"contract data address {address_index}, value {value_index}, durability {durability}")
    add(7, raw, "contract code")
    add(8, u32(0), "configuration ID")
    add(9, raw, "TTL key hash")

(output / "keys.hex").write_text("".join(row["xdr"].hex() + "\n" for row in vectors))
(output / "inputs-manifest.json").write_text(json.dumps({
    "count": len(vectors), "ledgerKeyTypes": sorted({row["type"] for row in vectors}),
    "vectors": [{"type": row["type"], "description": row["description"], "bytes": len(row["xdr"])} for row in vectors],
    "scope": "Hash-domain test inputs, not operation validity or execution proof.",
}, indent=2) + "\n")
