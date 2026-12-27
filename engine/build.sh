#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
set -euo pipefail
out=$(realpath -m "${1:?The build requires an output directory.}")
assets=$(realpath "${MURMUR_ASSETS:?MURMUR_ASSETS must point to the two compressed models.}")
cd "$(dirname "$0")"
(cd "$assets" && sha256sum --strict -c "$OLDPWD/models.sha256")
if [[ $(rustc --version) != 'rustc 1.96.0 (ac68faa20 2026-05-25)' ||
      $(cargo --version) != 'cargo 1.96.0 (30a34c682 2026-05-25)' ]]; then
    echo 'Murmur requires Rust and Cargo 1.96.0.' >&2
    exit 1
fi
mkdir -p "$out"/{workers,wasm,models,licenses/engine}
target=wasm32-unknown-unknown
for name in base3 fast3
do
    features=+simd128
    if [[ $name == fast3 ]]; then features+=,+relaxed-simd; fi
    (
        cd tinyasr
        export RUSTFLAGS="-C target-feature=$features --remap-path-prefix=$PWD=/tinyasr"
        cargo build --locked --offline --release -p tinyasr-web --target "$target" --target-dir "target/$name"
        install -m644 "target/$name/$target/release/tinyasr_web.wasm" "$out/wasm/$name.wasm"
    )
done
(cd "$out/wasm" && sha256sum --strict -c "$OLDPWD/wasm.sha256")
install -m644 worker.js "$out/workers/"
install -m644 "$assets"/{en-es-it-pt.tzf.gz,silero_vad.onnx.gz} "$out/models/"
(cd "$out/models" && sha256sum --strict -c "$OLDPWD/models.sha256")
install -m644 tinyasr/LICENSE licenses/*.txt models.sha256 wasm.sha256 "$out/licenses/engine/"
install -m644 "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" "$out/licenses/engine/Rust.html"
