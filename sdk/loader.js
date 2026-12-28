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
