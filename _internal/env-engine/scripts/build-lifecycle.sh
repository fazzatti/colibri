#!/bin/sh
# Rebuild the auxiliary guest with existing supported tools and cached sources.
set -eu
engine_root=$(CDPATH= cd -P -- "$(dirname -- "$0")/.." && pwd)
repo=$(CDPATH= cd -P -- "$engine_root/../.." && pwd)
fixture_root="$engine_root/fixtures/lifecycle"
fixture_target=${COLIBRI_FIXTURE_TARGET_DIR:-"$engine_root/target/lifecycle"}
export CARGO_NET_OFFLINE=true SOURCE_DATE_EPOCH=0
export CARGO_TARGET_DIR="$fixture_target"
export RUSTFLAGS="--remap-path-prefix=$repo=/colibri"
stellar contract build --manifest-path "$fixture_root/Cargo.toml" --locked \
  --optimize=false --config-dir "$fixture_target/cli-config" --no-cache
cp "$fixture_target/wasm32v1-none/release/colibri_env_lifecycle_fixture.wasm" "$fixture_root/contract.wasm"
python3 - "$fixture_root" "$repo" <<'PY'
from pathlib import Path
import hashlib, json, subprocess, sys, tomllib
fixture = Path(sys.argv[1])
repo = Path(sys.argv[2])
sha = lambda path: hashlib.sha256(path.read_bytes()).hexdigest()
packages = tomllib.loads((fixture / 'Cargo.lock').read_text())['package']
record = {
    'format': 'colibri-env-guest-fixture-v1',
    'purpose': 'Real persistent/temporary storage, guest TTL extension, authorization and rollback tests',
    'target': 'wasm32v1-none',
    'sdk': '28.0.0',
    'compiler': subprocess.check_output(['rustc', '--version'], text=True).strip(),
    'cargo': subprocess.check_output(['cargo', '--version'], text=True).strip(),
    'stellarCli': subprocess.check_output(['stellar', '--version'], text=True).strip(),
    'wasm': {'sha256': sha(fixture / 'contract.wasm'), 'byteLength': (fixture / 'contract.wasm').stat().st_size},
    'exports': ['auth_put', 'extend', 'extend_fail', 'get', 'instance_ttl', 'put', 'remove'],
    'sourceFiles': {str(path.relative_to(repo)): sha(path) for path in [fixture / 'Cargo.toml', fixture / 'Cargo.lock', fixture / 'src/lib.rs']},
    'upstream': [{'crate': p['name'], 'version': p['version'], 'registryChecksum': p['checksum'], 'modified': False}
                 for p in packages if p['name'] in ['soroban-sdk', 'soroban-sdk-macros', 'soroban-env-guest', 'soroban-env-common', 'stellar-xdr']],
    'buildCommand': 'sh _internal/env-engine/scripts/build-lifecycle.sh',
    'buildSettings': {'offline': True, 'locked': True, 'sourceDateEpoch': 0, 'optimize': False, 'specShaking': 'Stellar CLI'},
    'replacesOriginalFixture': False,
}
(fixture / 'provenance.json').write_text(json.dumps(record, indent=2) + '\n')
print(json.dumps(record['wasm']))
PY
