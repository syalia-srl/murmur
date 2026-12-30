# Browser speech engine

The build uses Rust and Cargo 1.96.0 on Linux x86-64, the
wasm32-unknown-unknown target and the Rust documentation component for
standard library notices. Rust identifies the compiler as
ac68faa20c58cbccd01ee7208bf3b6e93a7d7f96. Cargo reports 30a34c682.
The build runs offline. The caller supplies the two compressed files listed
in models.sha256 from the exact upstream revision in licenses/NOTICE.txt.

The following commands run from the repository root. The environment
variable MURMUR_ASSETS points to the directory containing the two files.

```bash
engine/build.sh engine/.local/stage
cargo test --manifest-path engine/tinyasr/Cargo.toml --locked --offline --lib --features c-api
node --test engine/tests/worker.test.mjs
engine/tests/speech.sh engine/.local/stage
```

The build verifies compressed input and output and the WASM digests in
wasm.sha256. It remaps absolute source paths and builds a single Cargo
workspace with fat LTO. Both variants run on one thread and import only
env.now. The compatible variant requires SIMD128. The fast variant also
requires relaxed SIMD. The experimental build retains the top-level GPL for the SDK and worker.
The engine directory carries the Apache license of its pinned upstream source.

## Experimental recognition

The worker opens one stream per requested language over shared model weights.
Each stream returns timed words and mean token log probability. The worker
keeps the stronger stream after repeated evidence. It opens both again at
a phrase boundary (600 ms below the energy threshold or a 20-second limit).
This design bounds decoder history. A switch within continuous speech can
remain undetected until the next boundary. A quiet microphone can cause
early cuts. These are experimental trade-offs that require human trials.

Batch and correction windows use the chunked file API and the Silero detector.
The worker compares mean word scores for each phrase. A stable live language
breaks ties, and explicit vocabulary enables context scoring. The SDK still
owns confirmed text, replacement rules, cancellation and the finish budget.
The local comparison procedure lives in tests/evaluation.html. The development
prototype lost greeting words in mixed audio. That regression remains open
until independent human trials establish whether the new engine preserves them.

## Provenance

The [engine notices](licenses/NOTICE.txt) identify the exact upstream revision,
the model files and the changes to TinyASR. The release source archive
contains the original model bytes under `models/`. The command below builds
both distributions from the unpacked source tree.

```bash
# The build verifies the model and engine hashes.
MURMUR_ASSETS="$PWD/models" make package
```

A Git checkout uses the two files from the pinned TinyASR revision. The following
commands download them and verify their hashes.

```bash
# The model inventory names two compressed files.
mkdir -p models && while read -r hash file; do
    curl -fsSL "https://raw.githubusercontent.com/dkaraush/tinyasr/c2e03f26442ab2e4b9e14c3919a85eede2f86d84/models/$file" -o "models/$file" || exit 1
done < engine/models.sha256 && (cd models && sha256sum -c ../engine/models.sha256)
```
