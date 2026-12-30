// SPDX-License-Identifier: GPL-3.0-or-later
'use strict'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let wasm, model, session, languages, active, language, hints

function stringAt(pointer) {
  const bytes = new Uint8Array(wasm.memory.buffer)
  return decoder.decode(bytes.subarray(pointer, bytes.indexOf(0, pointer)))
}

// Each callback runs synchronously. A WASM allocation can invalidate old views.
function withBytes(view, run) {
  const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  const p = wasm.tinyasr_alloc(bytes.length)
  try {
    new Uint8Array(wasm.memory.buffer, p, bytes.length).set(bytes)
    return run(p)
  } finally {
    wasm.tinyasr_dealloc(p, bytes.length)
  }
}

function reset() {
  if (session) closePhrase()
  session = null
  active = language = null
}

async function init(data) {
  reset()
  const { instance } = await WebAssembly.instantiate(data.wasm, {
    env: { now: () => performance.now() / 1000 }
  })
  wasm = instance.exports
  model = withBytes(data.model, p => withBytes(data.vad, q =>
    withBytes(new Uint8Array(256), error => {
      const loaded = wasm.tinyasr_load(p, data.model.length, q, data.vad.length, error, 256)
      if (!loaded) throw Error(stringAt(error))
      return loaded
    })))
  return { type: 'ready', heap: wasm.memory.buffer.byteLength }
}

const RATE = 16000
const FRAME = 640
const LIMIT = 20 * RATE
const cstring = s => encoder.encode(s + '\0')

function start({ sessionId, languages: codes, recognition, words, mode }) {
  reset()
  languages = codes
  hints = cstring(words.join('\n'))
  active = sessionId
  if (mode !== 'batch') {
    session = { offset: 0, frames: 0, quiet: 0, streams: [], stable: false, wins: 0, tail: [] }
    if (recognition?.strategy === 'periodic') {
      session.review = { ...recognition, pcm: new Float32Array(24 * RATE), used: 0, next: recognition.intervalMs * 16 }
    }
  }
  return { type: 'started' }
}

function timed(words, offset, limit) {
  return words.map(({ text, start, end }) => ({
    text, start: Math.min(limit, start + offset), end: Math.min(limit, end + offset)
  }))
}

function decode(pcm, code, beam, offset, retryEnd = 0) {
  const file = withBytes(cstring(code), lang => withBytes(new Uint8Array(256), error => {
    const ptr = wasm.tinyasr_file_new(model, lang, hints.length > 1 ? Math.max(2, beam) : beam, error, 256)
    if (!ptr) throw Error(stringAt(error))
    return ptr
  }))
  const words = []
  try {
    if (retryEnd) wasm.murmur_file_retry_end(file, retryEnd)
    if (hints.length > 1) withBytes(hints, p => wasm.murmur_file_hints(file, p))
    const drain = () => {
      for (let r; (r = wasm.tinyasr_file_next(file));) {
        words.push(...timed(JSON.parse(stringAt(r)), offset / RATE, (offset + pcm.length) / RATE))
      }
    }
    for (let i = 0; i < pcm.length; i += RATE) {
      const part = pcm.subarray(i, i + RATE)
      withBytes(part, p => wasm.tinyasr_file_push(file, p, part.length))
      drain()
    }
    wasm.tinyasr_file_finish(file)
    drain()
    return { words, code, score: wasm.murmur_file_score(file), emptyEnd: wasm.murmur_file_empty_end(file) }
  } finally {
    wasm.tinyasr_file_free(file)
  }
}

// A pause ends a competition. Both decoders see the same start of the
// next phrase, including its first word, even if they disagree for seconds.
function quiet(frame) {
  let sum = 0
  for (const x of frame) sum += x * x
  return sum < frame.length * 0.0001
}

function correct({ pcm, start, end, beamSize = 1, pieces, sessionId, revision, preferred }) {
  const words = []
  let code = null, from = 0, silence = 0
  for (let i = 0; i < pcm.length; i += FRAME) {
    const to = Math.min(i + FRAME, pcm.length)
    silence = quiet(pcm.subarray(i, to)) ? silence + 1 : 0
    if (to < pcm.length && (languages.length === 1 || silence < 15)) continue
    const part = pcm.subarray(from, to)
    const order = preferred && languages.includes(preferred) ? [preferred, ...languages.filter(c => c !== preferred)] : languages
    // An empty result in the other language is normal. Only retry a lost
    // speech segment, once, with the full pause and the usual silence padding.
    let best
    const retry = []
    for (const lang of order) {
      const candidate = decode(part, lang, beamSize, start + from)
      if (candidate.emptyEnd) retry.push(candidate)
      if (!best || candidate.score > best.score) best = candidate
    }
    if (!best.words.length) {
      for (const { code, emptyEnd } of retry) {
        const candidate = decode(part, code, beamSize, start + from, emptyEnd)
        if (candidate.score > best.score) best = candidate
      }
    }
    if (best.words.length) {
      words.push(...best.words)
      code = best.code
      if (pieces) self.postMessage({ type: 'piece', sessionId, revision, start, end, words: best.words, language: code })
    }
    from = to
    silence = 0
  }
  return { type: 'corrected', words, language: code }
}

function closePhrase() {
  for (const stream of session.streams) wasm.murmur_live_free(stream.ptr)
  session.streams = []
  session.offset += session.frames
  session.frames = session.quiet = session.wins = 0
  session.tail = []
  session.stable = false
}

function advance(frame, finish) {
  const s = session
  if (!s.streams.length) {
    if (finish) return
    for (const code of languages) {
      const ptr = withBytes(cstring(code), lang => withBytes(hints, p => wasm.murmur_live_new(model, lang, p)))
      if (!ptr) throw Error('TinyASR could not start a phrase.')
      s.streams.push({ ptr, code, words: [], score: -Infinity })
    }
  }
  let changed = false
  const push = p => {
    for (const stream of s.streams) {
      const result = wasm.murmur_live_push(stream.ptr, p, frame?.length || 0, finish)
      if (!result) continue
      stream.words = JSON.parse(stringAt(result))
      stream.score = wasm.murmur_live_score(stream.ptr)
      changed = true
    }
  }
  if (finish) push(0)
  else {
    s.frames += frame.length
    withBytes(frame, push)
  }
  if (!changed) return
  s.streams.sort((a, b) => b.score - a.score)
  const [best, other] = s.streams
  if (!best.words.length) return
  if (other) {
    const confident = language === best.code && best.score >= -0.5 && best.score - other.score >= 0.06
    s.wins = confident ? s.wins + 1 : 0
    if (s.wins >= 3 && s.frames >= 2 * RATE) {
      wasm.murmur_live_free(s.streams.pop().ptr)
      s.stable = true
    }
  }
  language = best.code
  s.tail = timed(best.words, s.offset / RATE, (s.offset + s.frames) / RATE)
}

function live({ type, pcm, end }) {
  const s = session
  if (!s) throw Error('The live decoder needs a new session.')
  const finish = type === 'finish'
  const committed = [], reviewed = []
  let open = []
  const commit = () => {
    advance(null, true)
    committed.push(...s.tail)
    closePhrase()
  }
  for (let i = 0; i < (pcm?.length || 0); i += FRAME) {
    const frame = pcm.subarray(i, i + FRAME)
    advance(frame, false)
    s.quiet = quiet(frame) ? s.quiet + 1 : 0
    if (s.frames >= LIMIT || s.quiet >= 15) commit()
  }
  if (finish) commit()
  // The legacy Periodic worker contract is independent of SDK background correction.
  const r = s.review
  if (r) {
    r.pending ??= []
    r.pending.push(...committed.splice(0).filter(w => !r.until || w.start >= r.until / RATE))
    if (pcm) {
      // Keep twelve seconds of context when sliding the bounded review window.
      if (r.used + pcm.length > r.pcm.length) {
        const keep = 12 * RATE
        const cut = (end - pcm.length - keep) / RATE
        committed.push(...r.pending.filter(w => w.start < cut))
        r.pending = r.pending.filter(w => w.start >= cut)
        r.pcm.copyWithin(0, r.used - keep, r.used)
        r.used = keep
      }
      r.pcm.set(pcm, r.used)
      r.used += pcm.length
    }
    if (r.used && (finish || end >= r.next)) {
      const before = performance.now()
      const start = end - r.used
      const result = correct({ pcm: r.pcm.subarray(0, r.used), start, end, beamSize: r.beamSize })
      r.next = end + Math.max(r.intervalMs, 3 * (performance.now() - before)) * 16
      reviewed.push({ start, end })
      if (result.words.length) {
        language = result.language
        r.pending = result.words
        r.until = end
      }
    }
    if (finish) committed.push(...r.pending)
    else open = r.pending
  }
  const tail = r?.until ? s.tail.filter(w => w.start >= r.until / RATE) : s.tail
  if (finish) session = null
  return { type: 'result', committed, open, tail, language, stable: s.stable, reviewed }
}

async function handle(data) {
  if (data.type === 'init') return init(data)
  if (data.type === 'reset') {
    reset()
    return { type: 'reset' }
  }
  if (data.type === 'start') return start(data)
  if (active !== data.sessionId) throw Error('The session ID does not match.')
  const t = performance.now()
  const result = data.type === 'correct' ? correct(data) : live(data)
  return { ...result, ms: performance.now() - t, heap: wasm.memory.buffer.byteLength }
}

self.onmessage = async ({ data }) => {
  const { sessionId, revision, start, end } = data
  let reply
  try {
    reply = await handle(data)
  } catch (error) {
    reply = { type: 'error', code: 'ASSET_LOAD_FAILED', message: error.message }
  }
  self.postMessage({ sessionId, revision, start, end, ...reply })
}
