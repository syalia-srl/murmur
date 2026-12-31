# Murmur

Murmur transcribes Spanish and English speech locally in a browser. Audio stays on the device. The host application controls its editor and receives live text through one JavaScript API.

The [playground](https://syalia.com/murmur/playground/) accepts microphone input and files. Its configurator generates HTML for a microphone, an existing stream, a file or raw PCM. The [developer guide](https://syalia.com/murmur/help.html) explains the options.

## Local installation

The development SDK offers Realtime and Batch. The call `Murmur.create()` selects Realtime for live inputs and Batch for files. An explicit mode overrides the input default. The [user guide](docs/chapters/02-usage.md) explains the optional Realtime finish budget.

The 0.3.0 distribution includes an offline ZIP, a source ZIP with the model files and SHA-256 checksums. The [quick start](docs/chapters/01-quick-start.md) uses the offline package. The [build instructions](engine/README.md) and [developer guide](docs/chapters/03-development.md) describe the toolchain and tests.

## License and validation

Murmur uses the [Apache License, Version 2.0](LICENSE) from 0.3.0 onward. The [notices](engine/licenses/NOTICE.txt) document TinyASR, the models, Silero VAD and the fonts.

The browser suite uses synthetic speech. Physical phone trials and accuracy measurements on representative human speech remain pending.
