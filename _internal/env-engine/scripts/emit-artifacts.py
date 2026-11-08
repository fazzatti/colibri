#!/usr/bin/env python3
"""Emit deterministic, lazy TypeScript engine payloads and their provenance."""
import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tomllib

parser = argparse.ArgumentParser()
parser.add_argument("protocol", choices=["28", "29"])
parser.add_argument("wasm", type=Path)
parser.add_argument("--native", type=Path)
parser.add_argument("--native-instrumented", action="store_true")
parser.add_argument("--destination", type=Path)
args = parser.parse_args()
engine_root = Path(__file__).resolve().parents[1]
repo = engine_root.parents[1]
toolchain = json.loads(subprocess.check_output(["python3", str(engine_root / "scripts/verify-toolchain.py")], text=True))
manifest = engine_root / f"protocol-{args.protocol}" / "Cargo.toml"
lock = manifest.with_name("Cargo.lock")
packages = tomllib.loads(lock.read_text())["package"]
by_name = {package["name"]: package for package in packages}
version = by_name["soroban-env-host"]["version"]
destination = args.destination or repo / ("test-tooling/env/engine/artifacts" if args.protocol == "29" else "test-ledger-engines/engines")
sha = lambda data: hashlib.sha256(data).hexdigest()

# Cargo's path override deliberately removes the registry checksum from the
# lock entry. Retain the original archive checksum and identify every local
# host change instead of presenting this candidate as an unmodified crate.
vendor = engine_root / "vendor"
provenance_path = vendor / "UPSTREAM.json"
provenance = json.loads(provenance_path.read_text())
origins = [row for row in provenance["profiles"] if row["version"] == version]
if len(origins) != 1 or "source" in by_name["soroban-env-host"]:
    raise SystemExit("Missing vendored host provenance or unexpected registry host")
origin = origins[0]
host_root = vendor / f"soroban-env-host-{version}"
patch = tomllib.loads(manifest.read_text())["patch"]["crates-io"]["soroban-env-host"]["path"]
if (manifest.parent / patch).resolve() != host_root.resolve():
    raise SystemExit("Cargo host override does not match the provenance directory")
prefix = f"soroban-env-host-{version}/"
members = {name: digest for name, digest in provenance["archiveFileSha256"].items()
           if name.startswith(prefix)}
actual = [path for path in host_root.rglob("*") if path.is_file() or path.is_symlink()]
if (len(members) != origin["verifiedFiles"] or any(path.is_symlink() for path in actual)
        or {str(path.relative_to(vendor)) for path in actual} != set(members)):
    raise SystemExit("Vendored host files differ from the recorded archive membership")
modified = [{"path": name, "sha256": sha((vendor / name).read_bytes())}
            for name, expected in sorted(members.items())
            if sha((vendor / name).read_bytes()) != expected]

source_files = sorted(path for path in (engine_root / "src").rglob("*.rs") if path.name != "tests.rs") + [manifest, lock, engine_root / "build-toolchain.json", *sorted((engine_root / "scripts").glob("*.py")), engine_root / "scripts/build.sh", provenance_path, vendor / "LICENSE-APACHE", *sorted(actual)]
upstream = [{"crate": "soroban-env-host", "version": version,
             "registryChecksum": origin["archiveSha256"],
             "url": f"https://crates.io/crates/soroban-env-host/{version}",
             "modified": bool(modified), "modifiedFiles": modified,
             "upstreamRevision": origin["vcs"]["git"]["sha1"]}]
upstream += [{"crate": name, "version": by_name[name]["version"],
              "registryChecksum": by_name[name]["checksum"],
              "url": f'https://crates.io/crates/{name}/{by_name[name]["version"]}',
              "modified": False}
             for name in ["soroban-simulation", "soroban-env-common", "stellar-xdr", "soroban-wasmi"]]

destination.mkdir(parents=True, exist_ok=True)
raw = args.wasm.read_bytes()
compressed = gzip.compress(raw, compresslevel=9, mtime=0)
name = "host-" + version.replace(".", "-")
(destination / f"{name}.wasm").write_bytes(raw)
(destination / f"{name}.wasm.gz").write_bytes(compressed)
(destination / f"{name}.ts").write_text(
    "/**\n * Generated version-pinned Soroban engine distribution payload.\n"
    " * Loaded only when this profile is selected; never used for invocation data.\n"
    " * Regenerate with _internal/env-engine/scripts/build.sh.\n * @module\n */\n"
    "/** Deterministic gzip-compressed WASM encoded for portable module distribution. */\n"
    f'export const gzipBase64: string =\n  "{base64.b64encode(compressed).decode()}";\n'
)
receipt = {
    "format": "colibri-env-engine-artifact-v1",
    "engine": f"host-{version}-simulation-{version}-xdr-28.0.0-test-ledger-v5",
    "bridgeVersion": 9,
    "envelopeAuthorization": "rust-signatures-v1",
    "authorizationContexts": "account-prestate-v1",
    "accountInitialization": "core-initialization-v1",
    "networkSettingsPreparation": "complete-stored-v1",
    "networkSettingsDefaultPreparation": "mainnet-65073731-clean-window-v1",
    "transactionResourceDefaults": "mainnet-65073731-clean-window-v1",
    "executionBudgetOverrides": "explicit-v1",
    "networkSettingsInstallation": "empty-world-v1",
    "classicTransactions": "account-creation-v1",
    "classicSetOptions": "native-set-options-v1",
    "classicSnapshots": "native-replay-v1",
    "classicPending": "native-admission-v1",
    "rpcPending": "native-rpc-pending-v1",
    "accountCapture": "native-entry-import-v1",
    "accountSigning": "native-signing-fixture-v1",
    "envelopeAuthPolicy": "explicit-policy-v1",
    "contractAuthPolicy": "explicit-policy-v1",
    "snapshotSchema": 3,
    "protocol": int(args.protocol),
    "host": version,
    "simulation": by_name["soroban-simulation"]["version"],
    "xdr": by_name["stellar-xdr"]["version"],
    "interpreter": by_name["soroban-wasmi"]["version"],
    "costModel": "configurable-v1",
    "simulationAdjustment": f"soroban-simulation-{version}:default_adjustment",
    "sha256": sha(raw),
    "byteLength": len(raw),
    "gzipSha256": sha(compressed),
    "gzipByteLength": len(compressed),
    "target": "wasm32-unknown-unknown",
    **toolchain,
    "profile": {"optLevel": 2, "lto": True, "strip": True, "panic": "abort", "overflowChecks": True},
    "sourceFiles": {str(path.relative_to(repo)): sha(path.read_bytes()) for path in source_files},
    "upstream": upstream,
    "buildCommand": f"sh _internal/env-engine/scripts/build.sh {args.protocol}",
    "networkAtRuntime": False,
    "coreTransactionApplication": False,
    "modeledTransactionApplication": "single-source-soroban-v1",
    "scope": "Pinned Soroban execution, configurable network costs, explicit archive lifecycle and a bounded single-source Soroban transaction model; not general Core ledger application or consensus.",
}
if args.native:
    native = args.native.read_bytes()
    receipt["nativeDifferential"] = {"sha256": sha(native), "byteLength": len(native), "target": subprocess.check_output([os.environ.get("RUSTC", "rustc"), "-vV"], text=True).split("host: ")[1].splitlines()[0], "instrumented": args.native_instrumented, "compilerCommit": toolchain["compilerCommit"]}
(destination / f"{name}.json").write_text(json.dumps(receipt, indent=2) + "\n")
print(json.dumps({"protocol":args.protocol,"path":str(destination),"wasmSha256":receipt["sha256"],"byteLength":len(raw),"gzipByteLength":len(compressed)}))
