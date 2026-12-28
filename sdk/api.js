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
