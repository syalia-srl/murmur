# Murmur release notes

## Unreleased

Murmur replaces the four recognition strategies with Realtime and Batch. The SDK replaces the recognition object with mode and an optional Realtime finishBudgetMs. Snapshots report mode. Batch reports progress and remainingMs.

## 0.1.0

Murmur recognizes English and Spanish locally in the browser. A host loads
one classic script and supplies a microphone, a borrowed stream, a file or
PCM samples. Instant, Background, Polish and Periodic expose timed words,
completion and correction coverage. Periodic respects its interval and
compute budget when it trims its audio buffer. Stop can still trigger a
final pass.

The playground exports standalone examples. The offline archive includes
the guide, workers, worklet, two WebAssembly variants, models, notices and
checksums. The source archive includes the build scripts.

Synthetic speech checks exercise the decoder. They do not establish an
accuracy advantage for Background or predict performance on a phone.
