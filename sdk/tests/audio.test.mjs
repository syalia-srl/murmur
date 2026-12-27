import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { internal } from './fixtures.mjs'

const joinAt = internal('joinAt')
const words = (s, t) => s.split(' ').map((text, i) => ({
  text, start: t + 0.36 * i, end: t + 0.36 * i + 0.12
}))
for (const [a, t, b, u, cut, expected] of [
  ['we saw that', 0, 'Saw that bird', 0.46, 0.64, 'we saw that bird'],
  ['please check', 0, 'the project', 1.8, 1.3, 'please check the project'],
  ['it was very very', 0, 'very very good', 0.70, 0.9, 'it was very very good'],
  ['Docker works.', 0, 'works well', 0.4, 0.55, 'Docker works. well'],
  ['mañana sí', 0, 'Sí llegamos', 0.58, 0.55, 'mañana sí llegamos']
]) {
  test('The seam preserves “' + expected + '”.', () => {
    assert.equal(joinAt(words(a, t), words(b, u), cut).map(w => w.text).join(' '), expected)
  })
}

test('The resampler preserves samples and phase across arbitrary block boundaries.', () => {
  const Resampler = internal('Resampler')
  for (const rate of [44100, 48000, 8000, 16000]) {
    const input = Float32Array.from({ length: rate * 2 }, (_, i) => Math.sin(i / 9))
    const expected = new Resampler(rate).convert(input)
    assert.equal(expected.length, 32000)
    const r = new Resampler(rate)
    const actual = []
    for (let i = 0; i < input.length; i += 127) actual.push(...r.convert(input.subarray(i, i + 127)))
    assert.deepEqual(new Float32Array(actual), expected)
  }
})

test('The worklet flushes the partial device block once.', () => {
  let Capture
  const frames = []
  runInNewContext(readFileSync(new URL('../capture.js', import.meta.url), 'utf8'), {
    sampleRate: 44100, registerProcessor: (_, ctor) => { Capture = ctor },
    AudioWorkletProcessor: class { port = { postMessage: data => frames.push(data?.length) } }
  })
  const node = new Capture()
  node.process([[new Float32Array(1800)]])
  node.port.onmessage()
  assert.equal(node.process([]), false)
  assert.deepEqual(frames, [1764, 36, undefined])
})

test('The scheduler favors quiet audio and bounds delayed correction history.', async () => {
  const quietCut = internal('quietCut')
  const pcm = new Float32Array(50000).fill(1)
  pcm.fill(0, 42560, 44600)
  assert.equal(quietCut(pcm, 48000), 43520)
  const Session = internal('Session')
  const s = Object.create(Session.prototype)
  Object.assign(s, { options: { segmentMs: 3000 }, helper: {}, strategy: 'background', cursor: 0,
    live: { request: async () => ({}) }, job: {}, processed: 0, history: [],
    buffer: new Float32Array(640), accept() {} })
  for (let i = 0; i < 1800; i++) {
    s.history.push({ start: i * 640, pcm: s.buffer })
    s.used = 640
    await s.send()
    assert.ok(s.history.length <= 768)
  }
  assert.ok(s.cursor > 0)
})
