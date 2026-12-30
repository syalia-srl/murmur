// SPDX-License-Identifier: GPL-3.0-or-later
'use strict'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let wasm, model, session, languages, active, language, open, tail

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
  if (session) wasm.tinyasr_session_free(session)
  session = 0
  active = language = null
  open = []
  tail = []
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

function start({ sessionId, languages: codes, recognition, words, mode: inputMode }) {
  reset()
  languages = encoder.encode(codes.join(',') + '\0')
  withBytes(encoder.encode(words.join(' ') + '\0'), p => wasm.murmur_hints(model, p))
  active = sessionId
  if (inputMode === 'batch') return { type: 'started' }
  const periodic = recognition?.strategy === 'periodic'
  const mode = periodic ? recognition.intervalMs + 2 : 2
  session = withBytes(languages, p => wasm.tinyasr_session_new(
    model, p, 0, wasm.tinyasr_clock(), periodic ? recognition.beamSize : 1, mode))
  if (!session) throw Error('TinyASR could not start a session.')
  return { type: 'started' }
}

function timed(words, offset, limit) {
  return words.map(({ text, start, end }) => ({
    text, start: Math.min(limit, start + offset), end: Math.min(limit, end + offset)
  }))
}

function correct({ pcm, start, end, beamSize, pieces, sessionId, revision, preferred }) {
  const codes = preferred ? encoder.encode(preferred + '\0') : languages
  return withBytes(pcm, p => withBytes(codes, q => {
    const file = wasm.tinyasr_file_new(model, p, pcm.length, q, beamSize)
    if (!file) throw Error('TinyASR could not open the correction window.')
    try {
      const words = []
      for (let r; (r = wasm.tinyasr_file_next(file));) {
        const part = timed(JSON.parse(stringAt(r)), start / 16000, end / 16000)
        words.push(...part)
        if (pieces && part.length) self.postMessage({
          type: 'piece', sessionId, revision, start, end, words: part, language: stringAt(wasm.tinyasr_file_lang(file))
        })
      }
      return { type: 'corrected', words,
        language: words.length ? stringAt(wasm.tinyasr_file_lang(file)) : null }
    } finally {
      wasm.tinyasr_file_free(file)
    }
  }))
}

function live({ type, pcm, end }) {
  if (!session) throw Error('The live decoder needs a new session.')
  const finish = type === 'finish'
  const ptr = finish ? wasm.tinyasr_session_finish(session)
    : withBytes(pcm, p => wasm.tinyasr_session_push(session, p, pcm.length))
  const committed = [], reviewed = []
  const absolute = words => timed(words, 0, end / 16000)
  for (const event of JSON.parse(stringAt(ptr))) {
    if (event.type === 'reviewed') {
      reviewed.push({ start: event.start, end: Math.min(end, event.end) })
    } else if (event.type === 'commit') {
      committed.push(...absolute(event.words))
      open = []
      tail = []
    } else if (event.type === 'partial') {
      open = absolute(event.open)
      tail = absolute(event.tail)
    }
  }
  if (committed.length || open.length || tail.length) {
    language = stringAt(wasm.tinyasr_session_lang(session))
  }
  const stable = wasm.murmur_language_stable(session)
  if (finish) {
    committed.push(...open, ...tail)
    open = []
    tail = []
    wasm.tinyasr_session_free(session)
    session = 0
  }
  return { type: 'result', committed, open, tail, language, stable, reviewed }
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
