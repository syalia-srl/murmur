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
requires relaxed SIMD. Two independent directories produced identical
staged trees, including the Rust notices. The build copies real files.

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
    curl -fsSL "https://raw.githubusercontent.com/dkaraush/tinyasr/70dc7786290e6481693242ab9f296b6e446576e1/models/$file" -o "models/$file" || exit 1
done < engine/models.sha256 && (cd models && sha256sum -c ../engine/models.sha256)
```
