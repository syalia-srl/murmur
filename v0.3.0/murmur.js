(() => {
'use strict'
const pins = {
  "workers/worker.js": "438e5b9957ac52cbef1197079a7f44f40b691d776ca31d7e4677516429e07058",
  "workers/capture.js": "c27c0b74f42cc46baa3648050dc81385b179ce3114c94a794543b11639a82398",
  "wasm/fast3.wasm": "fbe87c93586622126e7f169995efd90e0627dd59090cd0ea99d343175c8f2524",
  "wasm/base3.wasm": "0883bdf84330dd2152908b1aaed5c11f5b8e59ba5ac357f6657b2e24839ccf2c",
  "models/en-es-it-pt.tzf.gz": "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
  "models/silero_vad.onnx.gz": "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13"
}
const root = new URL('.', document.currentScript.src)
const fault = (code, message) => Object.assign(new Error(message), { code })
const cancelled = () => fault('CANCELLED', 'The application cancelled this operation.')
const unsupported = () => fault('UNSUPPORTED_RUNTIME', 'The browser lacks a required runtime feature.')

class Channel {
  constructor(worker) {
    this.worker = worker
    this.revision = 0
    this.queue = Promise.resolve()
    worker.onerror = worker.onmessageerror = () => {
      this.close(fault('WORKER_FAILED', 'The recognition worker stopped.'))
    }
    worker.onmessage = ({ data }) => {
      const job = this.pending
      if (!job || !['sessionId', 'revision', 'start', 'end'].every(k => data?.[k] === job.meta[k])) return
      if (data.type === 'piece' && job.onPiece) {
        try { job.onPiece(data) } catch (error) { job.reject(error) }
        return
      }
      this.pending = null
      if (data.type === 'error') job.reject(fault(data.code, data.message))
      else if (data.type !== job.expected) job.reject(fault('WORKER_FAILED', 'The worker returned an unexpected reply.'))
      else job.resolve(data)
    }
  }

  request(type, sessionId, fields = {}, start = 0, end = start, onPiece) {
    const expected = { init: 'ready', start: 'started', push: 'result', finish: 'result',
      correct: 'corrected', reset: 'reset' }[type]
    const meta = { type, sessionId, revision: ++this.revision, start, end }
    const task = this.queue.then(() => new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure)
      this.pending = { meta, expected, resolve, reject, onPiece }
      const transfer = Object.values(fields).filter(ArrayBuffer.isView).map(view => view.buffer)
      this.worker.postMessage({ ...meta, ...fields }, transfer)
    }))
    this.queue = task.catch(() => {})
    return task
  }

  close(error = cancelled()) {
    this.failure = error
    this.pending?.reject(error)
    this.pending = null
    this.worker.terminate()
  }
}

class Loader {
  constructor(paths, progress) {
    this.paths = paths
    this.progress = progress
    this.controller = new AbortController()
    this.channels = new Set()
    this.files = new Map()
  }

  url(path) {
    const [directory, name] = path.split('/')
    return new URL(name, this.paths[directory] || new URL(directory + '/', root))
  }

  read(path) {
    if (!this.files.has(path)) this.files.set(path, this.download(path))
    return this.files.get(path)
  }

  async download(path) {
    const url = this.url(path).href
    const { signal } = this.controller
    let cache, response
    try {
      cache = await globalThis.caches?.open('murmur-v1')
      response = await cache?.match(url)
    } catch { /* The browser can disable persistent storage. */ }
    const cached = !!response
    try {
      signal.throwIfAborted()
      if (!response) response = await fetch(url, { signal })
      if (!response.ok) throw Error(`The server returned HTTP ${response.status}.`)
      const total = Number(response.headers.get('Content-Length')) || null
      const reader = response.body.getReader()
      const chunks = []
      let loaded = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        signal.throwIfAborted()
        chunks.push(value)
        loaded += value.length
        this.progress({ loaded, total, cached })
      }
      const bytes = await new Blob(chunks).arrayBuffer()
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
      if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== pins[path]) {
        if (cached) await cache.delete(url).catch(() => {})
        throw fault('INTEGRITY_FAILED', `The digest for ${path} differs from the release.`)
      }
      if (!cached && cache) await cache.put(url, new Response(bytes, {
        headers: { 'Content-Length': String(bytes.byteLength) }
      })).catch(() => {})
      return bytes
    } catch (e) {
      if (signal.aborted) throw cancelled()
      if (e.code === 'INTEGRITY_FAILED') throw e
      throw fault('ASSET_LOAD_FAILED', `Murmur could not load ${path}. ${e.message}`)
    }
  }

  async script(path, run) {
    const bytes = await this.read(path)
    this.controller.signal.throwIfAborted()
    const url = this.url(path)
    if (this.paths.workers && url.origin === location.origin) return run(url.href)
    const blob = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }))
    try { return await run(blob) } finally { URL.revokeObjectURL(blob) }
  }

  async model(name) {
    const bytes = await this.read('models/' + name)
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }

  async open() {
    if (!globalThis.Worker || !globalThis.WebAssembly || !globalThis.crypto?.subtle ||
        !globalThis.DecompressionStream) throw unsupported()
    let wasm = await this.read('wasm/fast3.wasm')
    if (!WebAssembly.validate(wasm)) wasm = await this.read('wasm/base3.wasm')
    if (!WebAssembly.validate(wasm)) throw unsupported()
    const vad = await this.model('silero_vad.onnx.gz')
    const model = await this.model('en-es-it-pt.tzf.gz')
    const channel = await this.script('workers/worker.js', url => new Channel(new Worker(url)))
    this.channels.add(channel)
    if (this.controller.signal.aborted) channel.close()
    await channel.request('init', '', { wasm: new Uint8Array(wasm.slice(0)), model, vad })
    return channel
  }

  close(reason = cancelled()) {
    this.controller.abort(reason)
    for (const channel of this.channels) channel.close()
    this.files.clear()
  }
}

const RATE = 16000
const noInput = () => fault('NO_INPUT', 'The source has no live audio track.')
const badAudio = () => fault('UNSUPPORTED_AUDIO', 'The browser could not decode this audio.')

// The accumulator carries fractional device frames across input blocks.
class Resampler {
  constructor(rate) {
    this.rate = rate
    this.phase = this.sum = this.count = 0
  }

  convert(input) {
    const output = new Float32Array(Math.floor((input.length * RATE + this.phase) / this.rate))
    let i = 0
    for (const sample of input) {
      this.sum += sample
      this.count++
      this.phase += RATE
      if (this.phase >= this.rate) {
        const value = Math.max(-1, Math.min(1, this.sum / this.count))
        while (this.phase >= this.rate) {
          output[i++] = value
          this.phase -= this.rate
        }
        this.sum = this.count = 0
      }
    }
    return output
  }
}

async function capture(session, stream, loader) {
  if (!globalThis.AudioContext || !globalThis.AudioWorkletNode) throw unsupported()
  const ctx = new AudioContext()
  let source, node, track, release
  const ended = () => {
    if (session.closed || session.interrupted || session.stopping) return
    session.interrupted = true
    if (!session.listening) session.fail(noInput())
    else session.report(noInput())
  }
  session.detach = () => {
    track?.removeEventListener('ended', ended)
    if (!stream) release?.getTracks().forEach(t => t.stop())
    source?.disconnect()
    if (node) {
      node.port.onmessage = null
      node.port.close()
      node.disconnect()
    }
    ctx.close().catch(() => {})
  }
  await ctx.resume()
  session.check()
  if (stream === undefined) {
    if (!navigator.mediaDevices?.getUserMedia) throw unsupported()
    try {
      release = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (e) {
      if (e.name === 'NotFoundError') throw noInput()
      throw fault('PERMISSION_DENIED', 'The browser denied microphone access.')
    }
    if (session.closed) release.getTracks().forEach(t => t.stop())
  } else release = stream
  session.check()
  track = release?.getAudioTracks?.().find(t => t.readyState === 'live')
  if (!track) throw noInput()
  track.addEventListener('ended', ended)
  if (!ctx.audioWorklet) throw unsupported()
  const checkInput = () => {
    session.check()
    if (session.interrupted || track.readyState !== 'live') throw noInput()
  }
  await loader.script('workers/capture.js', url => ctx.audioWorklet.addModule(url))
  checkInput()
  node = new AudioWorkletNode(ctx, 'capture', { channelCount: 1, channelCountMode: 'explicit' })
  source = ctx.createMediaStreamSource(new MediaStream([track]))
  const resampler = new Resampler(ctx.sampleRate)
  let drained
  const flush = new Promise(resolve => { drained = resolve })
  node.port.onmessage = ({ data }) => {
    if (data === null) return drained()
    if (session.closed) return
    try {
      session.enqueue(resampler.convert(data))
    } catch (e) { session.fail(e) }
  }
  node.onprocessorerror = () => session.fail(badAudio())
  session.stopInput = () => {
    if (track.readyState !== 'live') ended()
    session.stopping = true
  }
  session.flush = () => {
    node.port.postMessage('stop')
    return flush
  }
  source.connect(node)
  node.connect(ctx.destination)
  return checkInput
}

async function decode(session, file) {
  if (!globalThis.AudioContext) throw unsupported()
  const ctx = new AudioContext()
  session.detach = () => ctx.close().catch(() => {})
  let bytes, audio
  try { bytes = await file.arrayBuffer() }
  catch { throw badAudio() }
  session.check()
  try { audio = await ctx.decodeAudioData(bytes) }
  catch { throw badAudio() }
  session.check()
  session.detach()
  session.detach = null
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i))
  const resampler = new Resampler(audio.sampleRate)
  for (let i = 0; i < audio.length; i += 8192) {
    const mono = new Float32Array(Math.min(8192, audio.length - i))
    for (const channel of channels) {
      for (let j = 0; j < mono.length; j++) mono[j] += channel[i + j] / channels.length
    }
    await session.enqueue(resampler.convert(mono))
  }
}

// Batch keeps its recording in a temporary database and reads one window at a time.
class Recording {
  constructor(cancel) {
    this.cancel = cancel
    globalThis.addEventListener?.('pagehide', cancel)
    this.name = 'murmur-' + crypto.randomUUID()
    this.keys = []
  }

  async write(start, pcm) {
    if (!this.db) {
      this.db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(this.name, 1)
        req.onupgradeneeded = () => req.result.createObjectStore('audio')
        req.onerror = () => reject(req.error)
        req.onsuccess = () => resolve(req.result)
      })
      if (this.closed) {
        this.close()
        throw cancelled()
      }
    }
    // A take never persists its key. A crash can leave only ciphertext on disk.
    if (!this.key) {
      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      if (this.closed) throw cancelled()
      this.key = key
    }
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, this.key, pcm)
    if (this.closed) throw cancelled()
    this.keys.push(start)
    await new Promise((resolve, reject) => {
      const tx = this.db.transaction('audio', 'readwrite')
      tx.oncomplete = resolve
      tx.onabort = () => reject(tx.error)
      tx.objectStore('audio').put({ iv, data }, start)
    })
  }

  async read(start, end) {
    const pcm = new Float32Array(end - start)
    const tx = this.db.transaction('audio')
    const chunks = []
    for (let i = 0; i < this.keys.length && this.keys[i] < end; i++) {
      const offset = this.keys[i]
      if (this.keys[i + 1] <= start) continue
      const request = tx.objectStore('audio').get(offset)
      chunks.push(new Promise((resolve, reject) => {
        request.onerror = () => reject(request.error)
        request.onsuccess = () => resolve(request.result)
      }).then(async ({ iv, data }) => {
        const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, this.key, data)
        pcm.set(new Float32Array(bytes).subarray(Math.max(0, start - offset), end - offset),
          Math.max(0, offset - start))
      }))
    }
    await Promise.all(chunks)
    return pcm
  }

  close() {
    globalThis.removeEventListener?.('pagehide', this.cancel)
    this.closed = true
    this.key = null
    if (!this.db) return
    this.db.close()
    indexedDB.deleteDatabase(this.name)
  }
}

const mid = w => (w.start + w.end) / 2
const norm = text => text.normalize().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// The nearest matching word anchors a cut. A pause falls back to the audio clock.
function joinAt(left, right, cut) {
  let best = Infinity, at = -1, next = -1
  for (let i = left.length - 1; i >= 0 && mid(left[i]) >= cut - 0.8; i--) {
    const key = norm(left[i].text)
    if (!key) continue
    for (let j = 0; j < right.length && mid(right[j]) <= cut + 0.8; j++) {
      const shift = Math.abs(mid(left[i]) - mid(right[j]))
      if (shift > 0.48 || key !== norm(right[j].text)) continue
      const cost = shift + Math.abs(mid(left[i]) - cut)
      if (cost < best) {
        best = cost
        at = i
        next = j
      }
    }
  }
  if (at >= 0) {
    const keep = Number(mid(left[at]) < cut)
    return left.slice(0, at + keep).concat(right.slice(next + keep))
  }
  return left.filter(w => mid(w) < cut).concat(right.filter(w => mid(w) >= cut))
}

const sentenceEnd = /[.,!?;:…]+$/u
const termKey = text => text.normalize().toLowerCase().replace(sentenceEnd, '')

function rulesFor(map) {
  return Object.entries(map).map(([phrase, text]) => ({
    keys: phrase.trim().split(/\s+/).map(termKey), text
  })).sort((a, b) => b.keys.length - a.keys.length)
}

function render(source, stable, reviewed, rules, complete) {
  const words = []
  const fields = { confirmed: '', refined: '', draft: '' }
  const keys = rules.length ? source.map(w => termKey(w.text)) : []
  for (let i = 0; i < source.length;) {
    let count = 1, text = source[i].text
    for (const rule of rules) {
      // A longer match can still appear after the last stable word.
      if (!complete && i < stable && i + rule.keys.length > stable &&
          rule.keys.slice(0, stable - i).every((key, j) => key === keys[i + j])) stable = i
      if (rule.keys.every((key, j) => key === keys[i + j])) {
        count = rule.keys.length
        const punctuation = source[i + count - 1].text.match(sentenceEnd)?.[0] || ''
        text = rule.text + (rule.text.endsWith(punctuation) ? '' : punctuation)
        break
      }
    }
    const last = i + count - 1
    const state = last < stable ? 'confirmed' : last < reviewed ? 'refined' : 'draft'
    fields[state] += (i ? ' ' : '') + text
    words.push({ text, start: source[i].start, end: source[last].end, state })
    i += count
  }
  return { ...fields, words, text: fields.confirmed + fields.refined + fields.draft }
}

class Transcript {
  constructor(rules) {
    this.rules = rules
    this.committed = []
    this.suffix = []
    this.head = []
    this.cut = 0
    this.covered = 0
    this.reviewEnd = 0
  }

  live(result) {
    this.committed.push(...result.committed)
    this.suffix = result.open.concat(result.tail)
    for (const { start, end } of result.reviewed || []) this.review(start, end)
  }

  review(start, end) {
    // The decoder moves the left edge forward only when it freezes words.
    this.covered += Math.max(0, end - Math.max(start, this.reviewEnd))
    this.reviewEnd = Math.max(this.reviewEnd, end)
  }

  correct(start, end, words, closingAuto) {
    this.review(start, end)
    const from = start / RATE, to = end / RATE
    // Context outside this window cannot compensate for missing speech inside it.
    const inside = w => mid(w) >= from && mid(w) < to
    const count = words.filter(inside).length
    const live = this.committed.concat(this.suffix).filter(inside)
    if (live.length >= 6 && count * 3 <= live.length &&
        mid(live.at(-1)) - mid(live[0]) >= 1) return false
    if (!count) return true
    const left = this.cut === from ? this.head : this.merged()
    this.head = from ? joinAt(left, words, from) : words
    // A bilingual pass can end at a pause and omit a separate final word.
    // The live worker has already drained, so the remaining words are known.
    if (closingAuto) {
      const last = words.at(-1)
      const extra = this.committed.filter(w => w.start > last.end)
      if (extra.length && extra[0].start >= last.end + 0.6 && norm(extra[0].text) !== norm(last.text)) {
        this.head = this.head.concat(extra)
      }
    }
    this.cut = to
    return true
  }

  merged() {
    const raw = this.committed.concat(this.suffix)
    return this.cut ? joinAt(this.head, raw, this.cut) : raw
  }

  // The next window can still change words near the overlap.
  batch(from, words, safeEnd, complete) {
    const source = from ? joinAt(this.head, words, from) : words
    let stable = source.length
    while (stable && mid(source[stable - 1]) >= safeEnd) stable--
    const result = render(source, stable, stable, this.rules, complete)
    return { ...result, words: result.words.filter(w => w.state === 'confirmed'),
      text: result.confirmed, draft: '', refined: '' }
  }

  snapshot(complete) {
    const source = this.merged()
    let stable = 0, reviewed = 0
    if (complete) stable = source.length
    else if (this.cut) {
      // Both neighboring joins can still move words in the overlap.
      while (stable < this.head.length && mid(this.head[stable]) < this.cut - 1.6) stable++
      while (reviewed < source.length && source[reviewed] === this.head[reviewed]) reviewed++
      stable = Math.min(stable, reviewed)
    }
    return render(source, stable, reviewed, this.rules, complete)
  }
}

function waitFor(signal, promise) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

const MAX_PENDING = 30 * RATE
const SEGMENT = 6 * RATE
const WINDOW = 24 * RATE
const BEFORE = 10240
const AFTER = 8320
const storageError = () => fault('STORAGE_FAILED', 'The browser could not store or read the Batch recording.')

function quietCut(pcm, target) {
  let best = Infinity, cut = target
  for (let i = target - 9600; i <= target; i += 640) {
    let energy = 0
    for (let j = i - 960; j < i + 960; j += 4) energy += pcm[j] * pcm[j]
    const cost = energy * (1 + 0.3 * (target - i) / RATE)
    if (cost < best) {
      best = cost
      cut = i
    }
  }
  return cut
}

class Session {
  constructor(owner, kind) {
    this.owner = owner
    this.kind = kind
    this.id = String(++serial)
    this.mode = owner.settings.mode ?? (kind === 'file' ? 'batch' : 'realtime')
    this.budget = owner.settings.finishBudgetMs
    this.report = error => owner.emit('error', error)
    this.transcript = new Transcript(owner.rules)
    this.language = null
    this.samples = this.processed = this.liveMs = this.cursor = 0
    this.buffer = new Float32Array(640)
    this.used = 0
    this.history = []
    this.abort = new AbortController()
    if (this.mode === 'batch' && kind !== 'file') this.recording = new Recording(() => this.fail(cancelled()))
  }

  begin() {
    this.queue = this.startWorkers()
    this.queue.catch(e => this.fail(e))
  }

  async startWorkers() {
    await this.owner.load()
    this.check()
    const { live, settings } = this.owner
    this.live = live
    if (this.mode === 'realtime') {
      if (!this.owner.warming) this.owner.warmHelper(this.owner.loader)
      this.background = this.startHelper()
    }
    await live.request('start', this.id, { ...settings, mode: this.mode })
    this.check()
    this.update()
  }

  async startHelper() {
    await this.owner.warming
    if (this.closed) return
    const helper = this.owner.helper
    if (!helper) return this.fallback()
    try {
      await helper.request('start', this.id, this.owner.settings)
      if (!this.closed) this.helper = helper
    } catch {
      if (!this.closed) this.fallback()
    }
  }

  fallback() {
    this.owner.helper?.close()
    this.owner.helper = this.helper = null
    this.noHelper = true
    this.history = []
  }

  check() {
    if (this.closed) throw this.error || cancelled()
  }

  wait(promise) {
    return waitFor(this.abort.signal, promise)
  }

  enqueue(pcm) {
    this.check()
    if (!pcm.length) return this.queue
    const start = this.samples
    this.samples += pcm.length
    if (this.samples - (this.saved ?? this.processed) > MAX_PENDING) {
      throw fault('AUDIO_OVERFLOW', 'The live worker fell more than 30 seconds behind.')
    }
    let energy = 0
    for (const x of pcm) energy += x * x
    this.owner.emit('level', { level: Math.min(1, Math.sqrt(energy / pcm.length)) })
    this.queue = this.queue.then(async () => {
      this.check()
      if (this.recording) {
        try { await this.recording.write(start, pcm) }
        catch { throw storageError() }
      }
      if (!this.recording && !this.noHelper) this.history.push({ start, pcm })
      if (this.mode === 'batch') {
        this.saved = start + pcm.length
        return
      }
      for (let i = 0; i < pcm.length;) {
        const n = Math.min(this.buffer.length - this.used, pcm.length - i)
        this.buffer.set(pcm.subarray(i, i + n), this.used)
        this.used += n
        i += n
        if (this.used === this.buffer.length) await this.send()
      }
    })
    this.queue.catch(e => this.fail(e))
    return this.queue
  }

  async send() {
    this.check()
    const end = this.processed + this.used
    const pcm = this.buffer.slice(0, this.used)
    this.used = 0
    const result = await this.live.request('push', this.id, { pcm }, this.processed, end)
    this.check()
    this.processed = end
    this.accept(result)
    if (!this.noHelper && !this.closed) {
      if (end - this.cursor > MAX_PENDING) this.cursor = end - SEGMENT
      while (this.history.length && this.history[0].start + this.history[0].pcm.length <= this.cursor - BEFORE) {
        this.history.shift()
      }
      this.schedule()
    }
  }

  accept(result) {
    this.transcript.live(result)
    this.liveMs += result.ms
    if (result.language !== this.language) this.stableAt = undefined
    if (result.stable) this.stableAt = this.processed
    this.language = result.language
    this.preferred = result.stable ? result.language : null
    this.update()
  }

  slice(offset, limit) {
    const bytes = new Float32Array(limit - offset)
    for (const block of this.history) {
      if (block.start >= limit) break
      if (block.start + block.pcm.length <= offset) continue
      bytes.set(block.pcm.subarray(Math.max(0, offset - block.start), limit - block.start),
        Math.max(0, block.start - offset))
    }
    return bytes
  }

  schedule() {
    if (this.closed || this.final || !this.helper || this.job) return
    if (this.processed - this.cursor < SEGMENT + AFTER || this.samples - this.processed > 13600) return
    const start = this.cursor
    const offset = Math.max(0, start - BEFORE)
    const bytes = this.slice(offset, start + SEGMENT + AFTER)
    const end = offset + quietCut(bytes, start + SEGMENT - offset)
    this.cursor = end
    this.job = this.correct(this.helper, start, end, offset, bytes.slice(0, end + AFTER - offset)).catch(() => {
      if (!this.closed) {
        this.fallback()
        this.update()
      }
    }).finally(() => {
      this.job = null
      this.schedule()
    })
  }

  async reviewTail() {
    const remaining = this.deadline - performance.now()
    const left = this.processed - this.cursor
    if (remaining <= 0 || !this.helper) return
    if (left <= 0) return this.job
    // A busy helper can finish its earlier window while the drained live worker
    // reviews the tail. A late reply cannot overwrite the newer suffix.
    // Earlier corrections still compare both languages. Only the closing
    // window can use a stable live decision if recent context agrees.
    // A probe suspends the live lock. A recent matching bilingual review
    // can still support it until a language change or one segment elapses.
    const recent = this.stableAt !== undefined && this.processed - this.stableAt <= SEGMENT &&
      this.processed - this.transcript.reviewEnd <= 2 * SEGMENT
    const preferred = this.reviewLanguage && this.reviewLanguage !== this.language ? null :
      this.preferred || (recent && this.reviewLanguage === this.language ? this.language : null)
    let size = SEGMENT
    if (this.cost) {
      // One language runs one encoder instead of two. Allow for shared work.
      const cost = preferred ? this.cost * 0.6 : this.cost
      const affordable = Math.floor((remaining - 30) / cost)
      if (affordable < left + Math.min(this.cursor, BEFORE)) {
        size = Math.min(size, affordable - BEFORE)
        if (size < RATE) return this.job
      }
    }
    const start = Math.max(this.cursor, this.processed - size)
    const offset = Math.max(0, start - BEFORE)
    const worker = this.job ? this.live : this.helper
    this.reviewing = true
    try {
      await this.correct(worker, start, this.processed, offset, this.slice(offset, this.processed), preferred)
    } catch {
      if (!this.closed) this.fallback()
    } finally {
      this.reviewing = false
    }
  }

  async correct(worker, start, end, offset, pcm, preferred) {
    const length = pcm.length
    const auto = this.owner.settings.languages.length === 2
    const retry = auto && !preferred && this.preferred
    const request = (audio, language) => worker.request('correct', this.id,
      { pcm: audio, beamSize: 1, preferred: language }, offset, offset + length)
    // The channel transfers its input buffer. Only a possible retry needs a copy.
    const result = await request(retry ? pcm.slice() : pcm, preferred)
    if (this.closed || performance.now() >= this.deadline || start < this.transcript.reviewEnd) return
    const cost = result.ms / length
    this.cost = this.cost ? 0.7 * this.cost + 0.3 * cost : cost
    const closingAuto = this.flushed && end === this.processed && auto
    const apply = r => {
      const accepted = this.transcript.correct(start, end, r.words, closingAuto)
      if (accepted && r.language) this.reviewLanguage = r.language
      this.update()
      return accepted
    }
    if (apply(result) || !retry || this.closed || this.preferred !== retry) return
    // A live retry must fit before the next window. Stop keeps its original deadline.
    const remaining = this.final ? this.deadline - performance.now() :
      Math.min(SEGMENT * 1000 / RATE - result.ms, (end + SEGMENT + AFTER - this.samples) * 1000 / RATE)
    if (remaining < result.ms * 0.6 + 30) return
    const second = await request(pcm, retry)
    if (this.closed || performance.now() >= this.deadline || this.transcript.reviewEnd !== end) return
    apply(second)
  }

  async batch() {
    this.batchStart = performance.now()
    for (let start = 0; start < this.samples; start += WINDOW) {
      const end = Math.min(start + WINDOW, this.samples)
      const offset = Math.max(0, start - BEFORE)
      const limit = Math.min(this.samples, end + AFTER)
      let pcm
      try { pcm = this.recording ? await this.recording.read(offset, limit) : this.slice(offset, limit) }
      catch { throw storageError() }
      this.check()
      const partial = []
      const publish = (words, position, language, last) => {
        this.check()
        this.processed = Math.max(this.processed, Math.min(end, position))
        this.language = language ?? this.language
        const safe = last ? Infinity : this.processed / RATE - 1.6
        this.batchText = this.transcript.batch(start / RATE, words, safe, last)
        this.update()
      }
      const result = await this.live.request('correct', this.id, { pcm, beamSize: 1, pieces: true },
        offset, limit, piece => {
          partial.push(...piece.words)
          if (partial.at(-1).end * RATE > start) {
            publish(partial, Math.round(partial.at(-1).end * RATE), piece.language, false)
          }
        })
      this.check()
      publish(result.words, end, result.language, end === this.samples)
      this.check()
      this.transcript.head = start ? joinAt(this.transcript.head, result.words, start / RATE) : result.words
      while (this.history.length && this.history[0].start + this.history[0].pcm.length <= end - BEFORE) {
        this.history.shift()
      }
    }
    this.flushed = true
    this.seal()
  }

  finish() {
    this.check()
    if (this.final) return this.final
    this.final = new Promise((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
    if (this.mode === 'realtime') this.deadline = performance.now() + this.budget
    // Both callbacks can cancel this take and synchronously start another one.
    this.stopInput?.()
    if (this.closed) return this.final
    this.owner.state('finishing')
    if (this.closed) return this.final
    // A pending permission or worklet cannot produce a take after Stop.
    if (this.kind === 'capture' && !this.listening) this.seal()
    else this.drain().catch(e => this.fail(e))
    return this.final
  }

  async drain() {
    if (this.flush) {
      await this.flush()
      this.check()
      this.detach()
      this.detach = null
    }
    await this.queue
    this.check()
    if (this.mode === 'batch') return this.batch()
    if (this.used) await this.send()
    const result = await this.live.request('finish', this.id, {}, this.processed)
    this.check()
    this.flushed = true
    this.accept(result)
    this.check()
    const remaining = this.deadline - performance.now()
    if (remaining <= 0 || !this.samples || this.noHelper) return this.seal()
    this.timer = setTimeout(() => this.seal(), remaining)
    await this.background
    this.check()
    await this.reviewTail()
    this.check()
    this.seal()
  }

  update(final = false) {
    const complete = !!this.flushed && !this.interrupted
    const batch = this.mode === 'batch'
    const progress = batch && this.samples ? this.processed / this.samples : 0
    const snapshot = {
      ...(this.batchText ?? this.transcript.snapshot(final && complete)),
      sessionId: this.id, language: this.language, mode: this.mode,
      ...(batch && { progress: complete ? 1 : progress,
        remainingMs: complete ? 0 : progress > 0
          ? Math.round((performance.now() - this.batchStart) * (1 - progress) / progress) : null }),
      final, complete, processedSeconds: this.processed / RATE, liveMs: this.liveMs,
      coverage: this.samples ? this.transcript.covered / this.samples : 0
    }
    this.owner.emit('update', snapshot)
    return snapshot
  }

  seal() {
    if (this.closed) return
    this.close()
    this.resolve(this.update(true))
    this.owner.endSession()
  }

  fail(error) {
    if (this.closed) return
    const e = typeof error.code === 'string' ? error : fault('WORKER_FAILED', error.message)
    this.error = e
    this.close()
    this.reject?.(e)
    this.owner.endSession(e)
  }

  close() {
    clearTimeout(this.timer)
    this.closed = true
    this.abort.abort(this.error || cancelled())
    this.detach?.()
    this.recording?.close()
    this.history = []
    if (this.error || !this.flushed || this.job || this.reviewing || (this.mode === 'realtime' && !this.helper)) this.owner.release()
    else for (const worker of [this.live, this.helper]) {
      worker?.request('reset', this.id).catch(() => worker.close())
    }
  }
}

let serial = 0
const invalid = () => fault('INVALID_OPTIONS', 'The recognition options are invalid.')
const busy = () => fault('BUSY', 'The recognizer already has an active session.')
const destroyed = () => fault('DESTROYED', 'The application destroyed this recognizer.')
function validate(object, names) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(k => !names.includes(k))) throw invalid()
}

function configure(options) {
  validate(options, ['mode', 'finishBudgetMs', 'languages', 'vocabulary', 'assets'])
  const { mode, finishBudgetMs, languages = ['es', 'en'], vocabulary = {}, assets = {} } = options
  if (mode !== undefined && !['realtime', 'batch'].includes(mode)) throw invalid()
  if (finishBudgetMs !== undefined && (mode !== 'realtime' || !Number.isInteger(finishBudgetMs) ||
      finishBudgetMs < 0 || finishBudgetMs > 3000)) throw invalid()
  validate(vocabulary, ['words', 'replacements'])
  validate(assets, ['models', 'wasm', 'workers'])
  if (!Array.isArray(languages) || !languages.length || new Set(languages).size !== languages.length ||
      !languages.every(l => l === 'en' || l === 'es')) throw invalid()
  const { words = [], replacements = {} } = vocabulary
  const term = s => typeof s === 'string' && s.trim() && !s.includes('\0')
  if (!Array.isArray(words) || !words.every(term) || !replacements ||
      typeof replacements !== 'object' || Array.isArray(replacements) ||
      !Object.entries(replacements).every(([k, v]) => term(k) && term(v))) throw invalid()
  const paths = {}
  for (const [k, path] of Object.entries(assets)) {
    if (!term(path)) throw invalid()
    try {
      const url = new URL(path, location.href)
      if (!['http:', 'https:'].includes(url.protocol) || !url.pathname.endsWith('/')) throw invalid()
      paths[k] = url
    } catch { throw invalid() }
  }
  return { paths, rules: rulesFor(replacements), settings: { mode, finishBudgetMs: finishBudgetMs ?? 3000,
    languages: [...languages], words: [...words] } }
}

class Recognizer {
  constructor(options) {
    Object.assign(this, configure(options))
    this.listeners = new Map()
  }

  on(name, callback) {
    this.check()
    if (!this.listeners.has(name)) this.listeners.set(name, new Set())
    const listeners = this.listeners.get(name)
    listeners.add(callback)
    return () => listeners.delete(callback)
  }

  emit(name, event) {
    const { session, loader } = this
    for (const fn of this.listeners.get(name) || []) {
      try { fn(event) } catch (e) { globalThis.reportError?.(e) }
      // A listener can replace the state, take or loader before the next listener runs.
      if (name === 'state' ? event !== this.currentState
        : this.destroyed || session !== this.session || loader !== this.loader) break
    }
  }

  state(state) {
    this.currentState = { state }
    this.emit('state', this.currentState)
  }

  check() {
    if (this.destroyed) throw destroyed()
  }

  release(reason) {
    this.loader?.close(reason)
    this.loader = this.loading = this.live = this.helper = this.warming = null
  }

  warmHelper(loader) {
    this.warming = loader.open().then(helper => {
      if (this.loader === loader) this.helper = helper
    }, () => {
      for (const worker of loader.channels) if (worker !== this.live) worker.close()
    }).finally(() => loader.files.clear())
  }

  load() {
    if (this.loading) return this.loading
    const loader = this.loader = new Loader(this.paths, event => {
      if (this.loader === loader) this.emit('progress', event)
    })
    this.loading = (async () => {
      try {
        const live = await loader.open()
        if (this.loader !== loader) throw cancelled()
        this.live = live
        if (this.settings.mode === 'realtime' || this.session?.mode === 'realtime') {
          this.warmHelper(loader)
        } else loader.files.clear()
      } catch (error) {
        if (this.loader !== loader) throw cancelled()
        const cause = typeof error.code === 'string' ? error : fault('ASSET_LOAD_FAILED', error.message)
        this.release(cause)
        throw cause
      }
    })()
    return this.loading
  }

  async prepare() {
    this.check()
    const starting = !this.loading
    const loading = this.load()
    const { signal } = this.loader.controller
    const ready = waitFor(signal, loading.then(() => this.warming))
    if (starting) this.state('preparing')
    try {
      await ready
      signal.throwIfAborted()
    } catch (e) {
      if (e.code !== 'CANCELLED' && !this.session) this.emit('error', e)
      throw e
    } finally {
      // A listener can cancel and start a different preparation synchronously.
      if (!this.session && !this.destroyed && (!this.loading || this.loading === loading)) this.state('idle')
    }
  }

  open(kind) {
    this.check()
    if (this.session) throw busy()
    const session = this.session = new Session(this, kind)
    session.begin()
    this.state(kind === 'capture' ? 'preparing' : 'processing')
    return session
  }

  endSession(error) {
    // The error handler can start another take before this transition reaches idle.
    const state = this.currentState
    this.session = null
    if (error && error.code !== 'CANCELLED') this.emit('error', error)
    if (!this.destroyed && state === this.currentState) this.state('idle')
  }

  async start(stream) {
    const s = this.open('capture')
    try {
      s.check()
      const checkInput = await s.wait(capture(s, stream, this.loader))
      checkInput()
      s.listening = true
      this.state('listening')
      s.check()
    } catch (e) {
      s.fail(e)
      throw s.error || e
    }
  }

  async stop() {
    this.check()
    if (this.session?.kind !== 'capture') throw noInput()
    return this.session.finish()
  }

  async transcribe(file) {
    const s = this.open('file')
    try {
      s.check()
      await s.wait(decode(s, file))
      return await s.finish()
    } catch (e) {
      s.fail(e)
      throw s.error || e
    }
  }

  stream({ sampleRate } = {}) {
    this.check()
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) throw invalid()
    const s = this.open('pcm')
    const resampler = new Resampler(sampleRate)
    let pushing = false
    return {
      push: async block => {
        this.check()
        s.check()
        if (pushing || s.final) throw busy()
        pushing = true
        try {
          if (!(block instanceof Float32Array) || !block.every(x => x >= -1 && x <= 1)) throw badAudio()
          const chunk = Math.min(8192, sampleRate)
          for (let i = 0; i < block.length; i += chunk) {
            await s.wait(s.enqueue(resampler.convert(block.subarray(i, i + chunk))))
          }
        } catch (e) {
          s.fail(e)
          throw s.error || e
        } finally { pushing = false }
      },
      finish: async () => {
        this.check()
        if (pushing) throw busy()
        return s.finish()
      }
    }
  }

  cancel() {
    if (this.session) this.session.fail(cancelled())
    else this.release()
  }

  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.cancel()
    this.release()
    this.state('destroyed')
    this.listeners.clear()
  }
}

function create(options = {}) {
  const instance = new Recognizer(options)
  return Object.fromEntries(['prepare', 'on', 'start', 'stop', 'transcribe', 'stream', 'cancel', 'destroy']
    .map(name => [name, instance[name].bind(instance)]))
}

globalThis.Murmur = Object.freeze({ create })
})()
