function waitFor(signal, promise) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

const MAX_PENDING = 30 * RATE
const BEFORE = 10240
const AFTER = 8320
const storageError = () => fault('STORAGE_FAILED', 'The browser could not store or read the Polish recording.')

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
    this.options = owner.settings.recognition
    this.strategy = this.options.strategy
    this.report = error => owner.emit('error', error)
    this.transcript = new Transcript(owner.rules)
    this.language = null
    this.samples = this.processed = this.liveMs = this.cursor = 0
    this.buffer = new Float32Array(this.options.batchMs * 16)
    this.used = 0
    this.history = []
    this.abort = new AbortController()
    if (this.strategy === 'polish') this.recording = new Recording(() => this.fail(cancelled()))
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
    if (this.strategy === 'background') this.background = this.startHelper()
    await live.request('start', this.id, settings)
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
    this.strategy = 'instant'
    this.history = []
  }

  check() {
    if (!this.closed && performance.now() >= this.deadline) this.seal()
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
    if (this.samples - this.processed > MAX_PENDING) {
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
      if (this.strategy === 'background') this.history.push({ start, pcm })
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
    if (this.strategy === 'background') {
      if (end - this.cursor > MAX_PENDING) this.cursor = end - this.options.segmentMs * 16
      while (this.history.length && this.history[0].start + this.history[0].pcm.length <= this.cursor - BEFORE) {
        this.history.shift()
      }
      this.schedule()
    }
  }

  accept(result) {
    this.transcript.live(result)
    this.liveMs += result.ms
    this.language = result.language
    this.update()
  }

  schedule() {
    if (this.closed || !this.helper || this.job) return
    const left = this.processed - this.cursor
    const size = this.options.segmentMs * 16
    if (left < 11200 || (!this.flushed && (left < size + AFTER || this.samples - this.processed > 13600))) return
    const start = this.cursor
    const offset = Math.max(0, start - BEFORE)
    const limit = Math.min(this.processed, start + size + AFTER)
    const bytes = new Float32Array(limit - offset)
    for (const block of this.history) {
      if (block.start >= limit) break
      if (block.start + block.pcm.length <= offset) continue
      bytes.set(block.pcm.subarray(Math.max(0, offset - block.start), limit - block.start),
        Math.max(0, block.start - offset))
    }
    const end = left >= size + AFTER ? offset + quietCut(bytes, start + size - offset) : limit
    const pcm = bytes.slice(0, end + AFTER - offset)
    this.cursor = end
    this.job = this.correct(this.helper, start, end, offset, pcm).catch(() => {
      if (!this.closed) {
        this.fallback()
        this.update()
      }
    }).finally(() => {
      this.job = null
      this.schedule()
    })
  }

  async correct(channel, start, end, offset, pcm) {
    const result = await channel.request('correct', this.id, { pcm, beamSize: this.options.beamSize },
      offset, offset + pcm.length)
    this.check()
    this.transcript.correct(start, end, result.words)
    this.language = result.language ?? this.language
    this.update()
  }

  async polish() {
    for (let start = 0; start < this.samples;) {
      const end = Math.min(start + 24 * RATE, this.samples)
      const offset = Math.max(0, start - BEFORE)
      let pcm
      try { pcm = await this.recording.read(offset, Math.min(this.samples, end + AFTER)) }
      catch { throw storageError() }
      this.check()
      await this.correct(this.live, start, end, offset, pcm)
      start = end
    }
  }

  finish() {
    this.check()
    if (this.final) return this.final
    this.final = new Promise((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
    if (this.kind !== 'file' && this.strategy === 'background') {
      this.deadline = performance.now() + this.options.maxFinishMs
      this.timer = setTimeout(() => this.seal(), this.options.maxFinishMs)
    }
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
    if (this.used) await this.send()
    const result = await this.live.request('finish', this.id, {}, this.processed)
    this.check()
    this.flushed = true
    this.accept(result)
    if (this.recording) await this.polish()
    if (this.background) await this.background
    this.check()
    this.schedule()
    while (this.job) await this.job
    this.check()
    this.seal()
  }

  update(final = false) {
    const complete = !!this.flushed && !this.interrupted
    const snapshot = {
      ...this.transcript.snapshot(this.strategy, final && complete),
      sessionId: this.id, language: this.language, strategy: this.strategy,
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
    if (this.error || !this.flushed || this.job || (this.strategy === 'background' && !this.helper)) this.owner.release()
    else for (const worker of [this.live, this.helper]) {
      worker?.request('reset', this.id).catch(() => worker.close())
    }
  }
}
