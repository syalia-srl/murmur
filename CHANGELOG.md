# Murmur release notes

## 0.3.0

Murmur now uses Apache-2.0 for its original code and the TinyASR engine at
revision `c2e03f2`. Earlier releases retain their original licenses. The
bundle preserves third-party notices for Silero VAD, Rust and the fonts.

The browser worker compares Spanish and English streams over shared model
weights. It retries an empty speech segment with trailing silence when
neither language produces words. Realtime and Batch keep the 0.2.0 API.

Continuous speech can still lose words during a language change. A pause
between languages helps the decoder start a new phrase. The retry can
consume most of the Realtime finish budget. Physical phone trials and
representative human speech evaluations remain pending.

## 0.2.0

Murmur replaces four recognition strategies with two modes. Realtime
shows words as the speaker talks. Batch prioritizes transcription quality
and reports progress and an estimate of the remaining time.

Hosts now pass `mode: "realtime"` or `mode: "batch"` in place of the
`recognition` object. Realtime accepts an optional `finishBudgetMs` from
0 to 3000. The default allows 3000 milliseconds for extra corrections.
The budget does not limit the time the decoder needs to finish the audio.
Snapshots report `mode`. Batch also reports `progress` and `remainingMs`.

Automatic language selection adapts to Spanish and English during live
dictation. When the decoder switches languages, it preserves complete
words that precede the audio it can replay.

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
