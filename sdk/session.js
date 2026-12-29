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
