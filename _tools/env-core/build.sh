#!/bin/sh
# Explicit offline build in a caller-provided isolated checkout. No installs,
# source patching, branch switching, clones, fetches or consumer requirements.
set -eu
if [ "$#" -ne 2 ]; then
  echo 'Usage: sh _tools/env-core/build.sh /absolute/isolated/core-source /absolute/output-directory' >&2
  exit 2
fi
case "$1" in /*) ;; *) echo 'Source must be absolute.' >&2; exit 2 ;; esac
case "$2" in /*) ;; *) echo 'Output must be absolute.' >&2; exit 2 ;; esac
tools_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
core_source=$1
core_output=$2
deno run --no-config --no-lock --allow-read --allow-run "$tools_dir/verify-source.ts" "$core_source"
for dependency in lib/libsodium lib/xdrpp; do
  if [ ! -f "$core_source/$dependency/configure" ]; then
    echo "Missing pre-generated $dependency/configure. Bootstrap the already pinned dependency in the isolated build area before running this offline helper." >&2
    exit 1
  fi
done
case "$(uname -s)" in
  Linux)
    if [ ! -f "$core_source/lib/gperftools/configure" ]; then
      echo 'Missing pre-generated lib/gperftools/configure for the Linux build.' >&2
      exit 1
    fi
    ;;
esac
mkdir -p "$core_output"
cd "$core_source"
# Lock source and submodules before autogen; build products may be ignored after.
export CARGO_NET_OFFLINE=true
# Upstream's default autogen runs git submodule sync/update. Its documented
# skip flag preserves the verified, already initialized dependency checkout.
./autogen.sh --skip-submodules > "$core_output/autogen.log" 2>&1
./configure --disable-postgres --disable-tests > "$core_output/configure.log" 2>&1
make -j2 > "$core_output/build.log" 2>&1
cp src/stellar-core "$core_output/stellar-core"
"$core_output/stellar-core" version > "$core_output/version.txt" 2>&1
# Qualification and a trusted executable manifest remain explicit separate steps.
echo "Built $core_output/stellar-core. Review logs and qualify before creating a runtime manifest."
