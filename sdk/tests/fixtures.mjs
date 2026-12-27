import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { runInNewContext } from 'node:vm'
import { webcrypto } from 'node:crypto'

export function stage(worker = '/* The test runner supplies the worker. */') {
  const out = mkdtempSync(join(tmpdir(), 'murmur-sdk-'))
  for (const dir of ['workers', 'models', 'wasm']) mkdirSync(join(out, dir))
  writeFileSync(join(out, 'workers/worker.js'), worker)
  writeFileSync(join(out, 'models/en-es-it-pt.tzf.gz'), gzipSync('model'))
  writeFileSync(join(out, 'models/silero_vad.onnx.gz'), gzipSync('vad'))
  writeFileSync(join(out, 'wasm/fast3.wasm'), 'unsupported')
  writeFileSync(join(out, 'wasm/base3.wasm'), Buffer.from('0061736d01000000', 'hex'))
  execFileSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url)), out])
  return out
}

const out = stage()
process.on('exit', () => rmSync(out, { recursive: true, force: true }))
const script = readFileSync(join(out, 'murmur.js'), 'utf8')

export function fixture() {
  const state = { now: 0, workers: [], requests: [], urls: [], cache: new Map(), timers: new Set() }
  state.advance = ms => {
    state.now += ms
    for (const job of state.timers) if (job.at <= state.now) job.fn()
  }
  class Worker {
    constructor(url) {
      this.url = url
      this.index = state.workers.push(this) - 1
    }
    terminate() { this.closed = true }
    postMessage(request, transfer) {
      const m = structuredClone(request, { transfer })
      state.requests.push(m)
      const reply = (fields = {}) => this.onmessage({ data: {
        ...m, type: { init: 'ready', start: 'started', reset: 'reset', push: 'result',
          finish: 'result', correct: 'corrected' }[m.type],
        language: 'es', committed: [], open: [], tail: [], words: [], ms: 3, ...fields
      } })
      if (!state.handle?.(m, reply, this)) reply()
    }
  }
  const track = new EventTarget()
  track.readyState = 'live'
  track.stop = () => { track.stopped = true }
  state.track = track
  state.stream = { getTracks: () => [track], getAudioTracks: () => [track] }
  class AudioContext {
    sampleRate = 48000
    audioWorklet = { addModule: async url => { state.module = url } }
    async resume() {}
    async close() { state.ctxClosed = true }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    async decodeAudioData(bytes) {
      if (!bytes.byteLength) throw Error()
      return { sampleRate: 16000, length: 640, numberOfChannels: 2,
        getChannelData: c => new Float32Array(640).fill(c) }
    }
  }
  class AudioWorkletNode {
    constructor() {
      state.port = this.port = {
        close() {},
        postMessage: () => {
          if (!state.hang) this.port.onmessage({ data: null })
        }
      }
    }
    connect() {}
    disconnect() { state.disconnected = true }
  }
  const env = {
    MediaStream: class { constructor(tracks) { state.selected = tracks } },
    Worker, AudioContext, AudioWorkletNode, navigator: { mediaDevices: {
      getUserMedia: async () => state.stream
    } },
    Float32Array, crypto: webcrypto, URL, Blob, Response, DecompressionStream, AbortController,
    document: { currentScript: { src: 'https://host/voice/murmur.js' } },
    location: new URL('https://host/app/'),
    caches: { open: async () => ({
      match: url => state.cache.get(url)?.clone(),
      put: async (url, response) => state.cache.set(url, response),
      delete: async url => state.cache.delete(url)
    }) },
    fetch: async url => {
      state.urls.push(url)
      if (state.fetch) return state.fetch(url)
      return new Response(readFileSync(join(out, ...url.split('/').slice(-2))))
    },
    performance: { now: () => state.now },
    setTimeout: (fn, delay) => {
      const job = { fn, at: state.now + delay }
      state.timers.add(job)
      return job
    },
    clearTimeout: job => state.timers.delete(job)
  }
  runInNewContext(script, env)
  return Object.assign(state, { env, create: env.Murmur.create })
}

export function internal(name) {
  const env = { Float32Array, performance }
  for (const path of ['audio', 'transcript', 'session']) {
    env[path] = readFileSync(new URL('../' + path + '.js', import.meta.url), 'utf8')
  }
  return runInNewContext([env.audio, env.transcript, env.session, name].join('\n'), env)
}
