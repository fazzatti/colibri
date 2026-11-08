#!/bin/sh
# Uses an existing Rust toolchain and cached, Cargo.lock-verified dependencies.
# Fetch missing build sources explicitly with cargo fetch --locked first.
set -eu
engine_root=$(CDPATH= cd -P -- "$(dirname -- "$0")/.." && pwd)
repo=$(CDPATH= cd -P -- "$engine_root/../.." && pwd)
protocol=${1:-29}
case "$protocol" in 28|29) ;; *) printf '%s\n' 'Expected protocol 28 or 29' >&2; exit 2 ;; esac
engine_target=${COLIBRI_ENGINE_TARGET_DIR:-"$engine_root/target/protocol-$protocol"}
engine_cargo_home=${CARGO_HOME:-"$HOME/.cargo"}
engine_cargo=${COLIBRI_ENGINE_CARGO:-cargo}
export RUSTC=${RUSTC:-rustc}
python3 "$engine_root/scripts/verify-toolchain.py"
export RUSTFLAGS="--remap-path-prefix=$repo=/colibri --remap-path-prefix=$engine_cargo_home=/cargo"
export SOURCE_DATE_EPOCH=0
manifest="$engine_root/protocol-$protocol/Cargo.toml"
engine_wasm_flags=$RUSTFLAGS
if [ -n "${COLIBRI_ENGINE_WASM_SYSROOT:-}" ]; then
  engine_wasm_flags="$engine_wasm_flags --sysroot $COLIBRI_ENGINE_WASM_SYSROOT"
fi
RUSTFLAGS="$engine_wasm_flags" "$engine_cargo" build --offline --locked --release --lib --target wasm32-unknown-unknown --manifest-path "$manifest" --target-dir "$engine_target"
"$engine_cargo" build --offline --locked --release --bin colibri-env-native --manifest-path "$manifest" --target-dir "$engine_target"
python3 "$engine_root/scripts/emit-artifacts.py" "$protocol" "$engine_target/wasm32-unknown-unknown/release/colibri_env_engine.wasm" --native "$engine_target/release/colibri-env-native"
