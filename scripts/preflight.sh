#!/usr/bin/env bash
# The release runner checks the actual decoder and browser dependencies before compiling.
set -euo pipefail
for tool in ffmpeg espeak-ng openssl node
do
    command -v "$tool" || { echo "The release runner needs $tool." >&2; exit 1; }
done
ffmpeg -v error -f lavfi -i 'flite=text=hello:voice=slt' -f null -
espeak-ng --version
espeak-ng -v es-la --stdout 'Buenos días' | ffmpeg -v error -i - -f null -
# Headless Linux runners need an audio sink for Firefox worklets.
if [[ ${CI:-} == true ]] && command -v pulseaudio >/dev/null; then
    pulseaudio --start
fi
node --input-type=module <<'JS'
import {chromium, firefox, webkit} from 'playwright'
for (const name of (process.env.BROWSERS || 'chromium,firefox,webkit').split(',')) {
    const engine = {chromium, firefox, webkit}[name]
    const browser = await engine.launch(name === 'chromium' ? {executablePath:process.env.CHROMIUM_PATH} : {})
    try {
        const page = await browser.newPage()
        await page.setContent('<button>Audio</button>')
        await page.evaluate(() => {
            document.querySelector('button').onclick = () => {
                window.audio = new AudioContext()
                audio.resume()
            }
        })
        await page.click('button')
        await page.waitForFunction(() => audio.currentTime > 0, null, {timeout: 10000})
        await page.evaluate(() => audio.close())
        console.log(name, browser.version())
    } finally { await browser.close() }
}
JS
