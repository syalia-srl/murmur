import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const out = process.argv[2]
const source = name => new URL(name, import.meta.url)
await mkdir(join(out, 'workers'), { recursive: true })
await copyFile(source('capture.js'), join(out, 'workers/capture.js'))
const pins = {}
for (const path of [
  'workers/worker.js', 'workers/capture.js', 'wasm/fast3.wasm', 'wasm/base3.wasm',
  'models/en-es-it-pt.tzf.gz', 'models/silero_vad.onnx.gz'
]) {
  const bytes = await readFile(join(out, path))
  if (!bytes.length) throw Error(`The asset ${path} is empty.`)
  pins[path] = createHash('sha256').update(bytes).digest('hex')
}
const scripts = await Promise.all(['loader', 'audio', 'transcript', 'session', 'api']
  .map(name => readFile(source(name + '.js'), 'utf8')))
await writeFile(join(out, 'murmur.js'), `(() => {
'use strict'
const pins = ${JSON.stringify(pins, null, 2)}
${scripts.join('\n')}
globalThis.Murmur = Object.freeze({ create })
})()
`)
