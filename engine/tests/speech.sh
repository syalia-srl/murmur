#!/usr/bin/env bash
# The offline test generates synthetic mono speech and runs the staged worker.
set -euo pipefail
export MURMUR_ENGINE_STAGE=${1:?The test requires the staged engine directory.}
MURMUR_ENGINE_PCM=$(mktemp -d)
export MURMUR_ENGINE_PCM
trap 'rm -rf "$MURMUR_ENGINE_PCM"' EXIT
ffmpeg -loglevel error -f lavfi \
    -i "flite=text='The house has a red door and two big windows. Good morning everybody.':voice=slt" \
    -ar 16000 -f f32le "$MURMUR_ENGINE_PCM/en.raw"
ffmpeg -loglevel error -f lavfi \
    -i "flite=text='The house has a red door and two big windows':voice=slt" \
    -ar 16000 -f f32le "$MURMUR_ENGINE_PCM/cap.raw"
espeak-ng -s 150 -v es-la --stdout \
    'Buenos días. Esta es una prueba de reconocimiento de voz en español. Muchas gracias.' |
    ffmpeg -loglevel error -i - -ar 16000 -f f32le "$MURMUR_ENGINE_PCM/es.raw"
export MURMUR_SPANISH_PCM="$MURMUR_ENGINE_PCM/spanish.raw"
espeak-ng -s 165 -v es-la --stdout 'La biblioteca abre mañana por la tarde.' |
    ffmpeg -loglevel error -i - -ac 1 -ar 16000 -f f32le "$MURMUR_SPANISH_PCM"
(cd "$MURMUR_ENGINE_PCM" && sha256sum --strict -c - <<'HASHES'
ea54e75d4767c163aeb53ae33da93b02092944bf0c2e05ac4ecbdf7dadb44eda  cap.raw
3cb3a34b36eb11a2c010b39536fdeeb343f2b4a5226d8ceb8139218a0c90c631  en.raw
8c6d5c5753c59f613166e8dd912252ad7c3c69d524bfd55730f15c1da45d35ed  es.raw
HASHES
)
node --test "$(dirname "$0")/worker.test.mjs"
