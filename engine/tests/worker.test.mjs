import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync as read } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { runInNewContext } from 'node:vm'

function client(script, clock = performance) {
  let revision = 0
  const replies = []
  const self = { postMessage: message => replies.push(structuredClone(message)) }
  runInNewContext(read(script, 'utf8'), { self, TextEncoder, TextDecoder, performance: clock })
  return async (type, options = {}) => {
    const data = { type, sessionId: 'live', revision: ++revision, start: 0, end: 0, ...options }
    await self.onmessage({ data })
    assert.equal(replies.length, 1)
    const result = replies.shift()
    for (const key of ['sessionId', 'revision', 'start', 'end']) assert.equal(result[key], data[key])
    return result
  }
}

test('The worker reports a bad module and resets without loading any network resource.', async () => {
  const request = client(new URL('../worker.js', import.meta.url))
  const error = await request('init', { wasm: Uint8Array.of(1), sessionId: '' })
  assert.equal(error.type, 'error')
  assert.equal(error.code, 'ASSET_LOAD_FAILED')
  assert.equal((await request('reset')).type, 'reset')
  assert.equal((await request('push')).type, 'error')
})

test('The build rejects altered model bytes before compiling.', () => {
  const temp = mkdtempSync(join(tmpdir(), 'murmur-'))
  try {
    for (const name of ['en-es-it-pt.tzf.gz', 'silero_vad.onnx.gz']) {
      writeFileSync(join(temp, name), 'corrupt')
    }
    const result = spawnSync('bash', [fileURLToPath(new URL('../build.sh', import.meta.url)), join(temp, 'out')], {
      env: { ...process.env, MURMUR_ASSETS: temp, LC_ALL: 'C' }, encoding: 'utf8'
    })
    assert.equal(result.status, 1)
    assert.match(result.stdout, /en-es-it-pt.tzf.gz: FAILED/)
    assert.match(result.stdout, /silero_vad.onnx.gz: FAILED/)
    assert.equal(existsSync(join(temp, 'out')), false)
  } finally {
    rmSync(temp, { recursive: true })
  }
})

const dir = process.env.MURMUR_ENGINE_STAGE
const pcmDir = process.env.MURMUR_ENGINE_PCM

// Issue #19. tests/evaluation.py generates synthetic/spanish.raw with --synthetic.
// The measured case is now a regression fixture, no longer an unseen evaluation.
// MURMUR_SPANISH_PCM=/path/to/synthetic/spanish.raw node --test engine/tests/worker.test.mjs
const spanish = process.env.MURMUR_SPANISH_PCM
if (spanish) for (const variant of ['base3', 'fast3']) {
  test(variant + ' bilingual correction retains the Spanish sentence after a short final pause.', async t => {
    const bytes = read(spanish)
    assert.equal(createHash('sha256').update(bytes).digest('hex'),
      'f05f2646a43adde7201e4c2ed5eb165ebdf0b2dea5494cfb4a8c0b3dd0631fcb', 'The frozen Spanish input changed.')
    const pcm = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    const stage = dir || 'dist/murmur'
    const request = client(join(stage, 'workers/worker.js'))
    const ready = await request('init', { sessionId: '', wasm: read(join(stage, 'wasm', variant + '.wasm')),
      model: gunzipSync(read(join(stage, 'models/en-es-it-pt.tzf.gz'))),
      vad: gunzipSync(read(join(stage, 'models/silero_vad.onnx.gz'))) })
    assert.equal(ready.type, 'ready', ready.message)
    const started = await request('start', { mode: 'realtime', languages: ['es', 'en'], words: [] })
    assert.equal(started.type, 'started', started.message)
    const live = []
    for (let start = 0; start < pcm.length; start += 640) {
      const part = pcm.subarray(start, start + 640)
      const r = await request('push', { start, end: start + part.length, pcm: part })
      assert.equal(r.type, 'result', r.message)
      live.push(...r.committed)
    }
    const final = await request('finish', { start: pcm.length, end: pcm.length })
    assert.equal(final.type, 'result', final.message)
    live.push(...final.committed)
    const fixed = await request('correct', { pcm, end: pcm.length, beamSize: 1 })
    assert.equal(fixed.type, 'corrected', fixed.message)
    const text = fixed.words.map(w => w.text).join(' ')
    t.diagnostic(JSON.stringify({ samples: pcm.length, liveWords: live.length, corrected: text }))
    assert.ok(text.trim(), 'Bilingual correction lost the entire Spanish sentence.')
    assert.equal(fixed.language, 'es')
    assert.match(text, /biblioteca.*mañana/iu)
  })
}

if (dir) for (const variant of ['base3', 'fast3']) {
  test(variant + ' loads the staged models and transcribes both languages.', async t => {
    const wasm = read(dir + '/wasm/' + variant + '.wasm')
    assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(wasm)), [
      { module: 'env', name: 'now', kind: 'function' }
    ])
    const request = client(dir + '/workers/worker.js')
    const ready = await request('init', { sessionId: '', wasm,
      model: gunzipSync(read(dir + '/models/en-es-it-pt.tzf.gz')),
      vad: gunzipSync(read(dir + '/models/silero_vad.onnx.gz')) })
    assert.equal(ready.type, 'ready', ready.message)
    assert.ok(ready.heap > 0)
    for (const lang of ['en', 'es']) {
      const bytes = read(pcmDir + '/' + lang + '.raw')
      const pcm = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
      const recognition = { strategy: 'instant', beamSize: 1 }
      const started = await request('start', { recognition, languages: [lang], words: [] })
      assert.equal(started.type, 'started', started.message)
      const words = []
      for (let start = 0; start < pcm.length; start += 640) {
        const part = pcm.subarray(start, start + 640)
        const r = await request('push', { start, end: start + part.length, pcm: part })
        assert.equal(r.type, 'result', r.message)
        assert.deepEqual(r.reviewed, [])
        words.push(...r.committed)
      }
      const result = await request('finish', { start: pcm.length, end: pcm.length })
      words.push(...result.committed)
      t.diagnostic(lang + ' ' + JSON.stringify(words))
      assert.equal(result.language, lang)
      assert.ok(words.length >= 2)
      const text = words.map(w => w.text).join(' ')
      assert.match(text, lang === 'es' ? /Buenos días.*español/ : /House.*windows/)
      assert.ok(words.every(w => w.start >= 0 && w.end >= w.start && w.end <= pcm.length / 16000))
      assert.deepEqual([...result.open, ...result.tail], [])
      assert.equal((await request('reset')).type, 'reset')
      if (variant !== 'base3') continue
      if (lang === 'en') {
        const run = async hints => {
          await request('start', { recognition, languages: [lang], words: hints })
          const batch = await request('push', { pcm, end: pcm.length })
          const flush = await request('finish', { start: pcm.length, end: pcm.length })
          return [...batch.committed, ...flush.committed].map(w => w.text).join(' ')
        }
        const baseline = words.map(w => w.text).join(' ')
        // The Apache decoder already hears "big" here. A competing hint
        // must change the output and disappear on the next take.
        assert.match(baseline, /two big windows/)
        assert.match(await run(['bid']), /two bid windows/)
        assert.equal(await run([]), baseline)
      }
      const strategy = lang === 'es' ? 'periodic' : 'background'
      const settings = { strategy, beamSize: 2, intervalMs: 2560 }
      await request('start', { recognition: settings, languages: ['es', 'en'], words: ['Docker'] })
      const live = await request('push', { pcm, end: pcm.length })
      assert.equal(live.type, 'result', live.message)
      const final = await request('finish', { start: pcm.length, end: pcm.length })
      if (strategy === 'periodic') {
        assert.ok(live.open.length && live.reviewed.length)
        const span = live.reviewed.at(-1)
        assert.ok(final.reviewed.some(r => r.start < span.end && r.end === pcm.length))
      }
      t.diagnostic(strategy + ' ' + final.language + ' ' + [...live.committed, ...final.committed].map(w => w.text).join(' '))
      assert.equal(final.language, lang)
      const fixed = await request('correct', { pcm, beamSize: lang === 'es' ? 4 : 2,
        start: 160000, end: 160000 + pcm.length })
      assert.equal(fixed.type, 'corrected', fixed.message)
      t.diagnostic('Correction ' + fixed.language + ' ' + fixed.words.map(w => w.text).join(' '))
      assert.equal(fixed.language, lang)
      assert.ok(fixed.words.length > 1)
      assert.ok(fixed.words.every(w => w.start >= 10 && w.end <= 10 + pcm.length / 16000))
      await request('reset')
    }
  })
}

if (dir) for (const variant of ['base3', 'fast3']) {
  test(variant + ' respects the live Periodic schedule across the audio cap.', async t => {
    const bytes = read(pcmDir + '/cap.raw')
    const speech = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    const pcm = new Float32Array(21 * 16000)
    for (const offset of [13, 17]) pcm.set(speech, offset * 16000)
    let step = 0, time = 0
    const request = client(dir + '/workers/worker.js', {
      now: () => step ? (time += step) : performance.now()
    })
    const ready = await request('init', { sessionId: '', wasm: read(dir + '/wasm/' + variant + '.wasm'),
      model: gunzipSync(read(dir + '/models/en-es-it-pt.tzf.gz')),
      vad: gunzipSync(read(dir + '/models/silero_vad.onnx.gz')) })
    assert.equal(ready.type, 'ready')
    for (const [intervalMs, computeMs] of [[8000, 0], [2560, 0], [2560, 3000]]) {
      // TinyASR waits three times the measured full pass cost in low CPU mode.
      step = computeMs
      const recognition = { strategy: 'periodic', beamSize: 1, intervalMs }
      const started = await request('start', { recognition, languages: ['en'], words: [] })
      assert.equal(started.type, 'started')
      const ends = [], committed = []
      let live
      for (let start = 0; start < pcm.length; start += 5120) {
        const part = pcm.subarray(start, start + 5120)
        live = await request('push', { start, end: start + part.length, pcm: part })
        assert.equal(live.type, 'result', live.message)
        ends.push(...live.reviewed.map(r => r.end / 16))
        committed.push(...live.committed)
      }
      assert.ok(live.heap >= ready.heap)
      t.diagnostic(JSON.stringify({variant, intervalMs, computeMs, ends, heap:live.heap}))
      assert.ok(ends.length && ends[0] < 17000)
      for (let i = 1; i < ends.length; i++) {
        assert.ok(ends[i] - ends[i - 1] >= Math.max(intervalMs, 3 * computeMs))
      }
      assert.ok([...live.open, ...live.tail].some(w => w.start >= 17))
      const flush = await request('finish', { start: pcm.length, end: pcm.length })
      assert.equal(flush.type, 'result', flush.message)
      assert.ok(flush.reviewed.some(r => r.start <= 17 * 16000 && r.end === pcm.length))
      const words = committed.concat(flush.committed)
      for (const start of [13, 17]) {
        assert.ok(words.some(w => w.start >= start && w.start < start + 4))
      }
      await request('reset')
    }
  })
}

if (dir) for (const variant of ['base3', 'fast3']) {
  test(variant + ' preserves the previous phrase when Auto switches languages.', async () => {
    const request = client(dir + '/workers/worker.js')
    const ready = await request('init', { sessionId: '', wasm: read(dir + '/wasm/' + variant + '.wasm'),
      model: gunzipSync(read(dir + '/models/en-es-it-pt.tzf.gz')),
      vad: gunzipSync(read(dir + '/models/silero_vad.onnx.gz')) })
    assert.equal(ready.type, 'ready')
    const bytes = Buffer.concat([read(pcmDir + '/en.raw'), Buffer.alloc(16000 * 4), read(pcmDir + '/es.raw')])
    const pcm = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4)
    await request('start', { mode: 'realtime', languages: ['es', 'en'], words: [] })
    const words = []
    let stable = false
    for (let start = 0; start < pcm.length; start += 640) {
      const part = pcm.subarray(start, start + 640)
      const r = await request('push', { start, end: start + part.length, pcm: part })
      assert.equal(r.type, 'result')
      words.push(...r.committed)
      if (r.stable && r.language === 'en') stable = true
    }
    const result = await request('finish', { start: pcm.length, end: pcm.length })
    words.push(...result.committed)
    assert.ok(stable)
    assert.equal(result.language, 'es')
    assert.match(words.map(w => w.text).join(' '), /windows\. Good/i)
    assert.equal(words.filter(w => /windows/i.test(w.text)).length, 1)
    assert.ok(words.every((w, i) => w.end >= w.start && (!i || w.start >= words[i - 1].end)))
  })
}
