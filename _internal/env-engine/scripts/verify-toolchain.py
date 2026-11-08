#!/usr/bin/env python3
"""Check existing compiler executables without acquiring or changing tools."""
import json
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
expected = json.loads((root / "build-toolchain.json").read_text())
compiler = subprocess.check_output([os.environ.get("RUSTC", "rustc"), "-vV"], text=True)
cargo = subprocess.check_output([os.environ.get("COLIBRI_ENGINE_CARGO", "cargo"), "--version"], text=True).strip()
commit = next(line.split(": ", 1)[1] for line in compiler.splitlines() if line.startswith("commit-hash: "))
if commit != expected["rustcCommit"] or cargo != expected["cargo"]:
    raise SystemExit("Engine toolchain mismatch. Select the existing compiler and Cargo pinned in build-toolchain.json using RUSTC and COLIBRI_ENGINE_CARGO; no software was installed.")
print(json.dumps({"compiler": compiler.splitlines()[0], "compilerCommit": commit, "cargo": cargo}))
