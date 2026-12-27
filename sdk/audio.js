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

// Polish keeps its recording in a temporary database and reads one window at a time.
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
