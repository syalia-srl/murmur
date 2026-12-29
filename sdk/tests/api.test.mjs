import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './fixtures.mjs'

const immediate = { mode: 'realtime', finishBudgetMs: 0 }
const word = (text, start = 0) => ({ text, start, end: start + 0.02 })
const block = n => new Float32Array(n)
const pcm = m => m.stream({ sampleRate: 16000 })
const tick = () => new Promise(resolve => setImmediate(resolve))

test('The factory validates recognition, vocabulary, asset paths and languages.', () => {
  const { create } = fixture()
  for (const options of [{ languages: ['it'] }, { languages: [] }, { vocabulary: { words: [''] } },
    { mode: 'other' }, { mode: 'batch', finishBudgetMs: 0 }, { finishBudgetMs: 1 },
    ...[-1, 0.5, 3001, '500', null].map(finishBudgetMs => ({ mode: 'realtime', finishBudgetMs })),
    { mode: 'realtime', recognition: { strategy: 'background' } },
    { assets: { models: '/bad' } }, { recognition: { strategy: 'other' } },
    { recognition: { beamSize: 3 } }, { recognition: { batchMs: 65 } }]) {
    assert.throws(() => create(options), { code: 'INVALID_OPTIONS' })
  }
})

test('The loader pins compressed bytes and scripts, retries failures and verifies cache hits.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const errors = []
  m.on('error', e => errors.push(e.code))
  f.fetch = () => new Response('', { status: 404 })
  await assert.rejects(m.prepare(), { code: 'ASSET_LOAD_FAILED' })
  f.fetch = () => new Response('corrupt')
  await assert.rejects(m.prepare(), { code: 'INTEGRITY_FAILED' })
  f.fetch = null
  await Promise.all([m.prepare(), m.prepare()])
  assert.equal(f.workers.length, 2)
  assert.match(f.workers[0].url, /^blob:/)
  assert.equal(new TextDecoder().decode(f.requests[0].model), 'model')
  assert.equal(f.requests[0].wasm.length, 8)
  assert.deepEqual(errors, ['ASSET_LOAD_FAILED', 'INTEGRITY_FAILED'])
  f.fetch = () => assert.fail('The loader should reuse verified bytes.')
  const cached = f.create(immediate)
  const progress = []
  cached.on('progress', e => progress.push(e))
  await cached.prepare()
  assert.ok(progress.length >= 5 && progress.every(e => e.cached && e.loaded === e.total))
  f.cache.set('https://host/voice/models/en-es-it-pt.tzf.gz', new Response('bad'))
  await assert.rejects(f.create(immediate).prepare(), { code: 'INTEGRITY_FAILED' })
  assert.equal(f.cache.has('https://host/voice/models/en-es-it-pt.tzf.gz'), false)
})

test('Cross-origin workers and worklets use verified Blob URLs without persistent storage.', async () => {
  const f = fixture()
  f.env.caches.open = () => { throw Error() }
  const m = f.create({ ...immediate, assets: { workers: 'https://cdn/other/workers/', wasm: './wasm/' } })
  await m.start()
  await m.stop()
  assert.match(f.workers[0].url, /^blob:/)
  assert.match(f.module, /^blob:/)
  assert.ok(f.urls.includes('https://host/app/wasm/base3.wasm'))
  assert.ok(f.urls.includes('https://cdn/other/workers/capture.js'))
  assert.equal(f.track.stopped, true)
})

test('Two sessions share initialization and ignore stale messages and suffixes.', async () => {
  const f = fixture()
  const m = f.create({ ...immediate, languages: ['es'], vocabulary: {
    words: ['GitHub'], replacements: { Git: 'short', 'git hub': 'GitHub', GitHub: 'other' }
  } })
  const updates = []
  const off = m.on('update', s => updates.push(s))
  let pushes = 0
  f.handle = (msg, reply) => {
    if (msg.type !== 'push') return
    reply({ revision: msg.revision - 1, committed: [word('old')] })
    reply({ sessionId: 'stale', committed: [word('old')] })
    reply({ start: 5, committed: [word('old')] })
    if (!pushes++) reply({ committed: [word('use'), word('GIT', 0.02)], tail: [word('cat', 0.04)] })
    else reply({ committed: [word('Hub.', 0.04)] })
    return true
  }
  const s = pcm(m)
  assert.throws(() => pcm(m), { code: 'BUSY' })
  await s.push(block(640))
  assert.equal(updates.at(-1).draft, 'use short cat')
  await s.push(block(640))
  const result = await s.finish()
  assert.equal(result, updates.at(-1))
  assert.equal(result.text, 'use GitHub.')
  assert.equal(result.words[1].start, 0.02)
  assert.equal(result.words[1].end, 0.06)
  assert.equal(result.liveMs, 9)
  assert.equal(result.processedSeconds, 0.08)
  assert.equal(result.coverage, 0)
  assert.equal(result.language, 'es')
  assert.ok(result.final && result.complete)
  let prefix = ''
  for (const event of updates) {
    assert.equal(event.text, event.confirmed + event.refined + event.draft)
    assert.ok(event.confirmed.startsWith(prefix))
    prefix = event.confirmed
  }
  off()
  const second = await pcm(m).finish()
  assert.equal(second.text, '')
  assert.notEqual(result.sessionId, second.sessionId)
  assert.equal(updates.at(-1), result)
  assert.equal(f.workers.length, 2)
  const start = f.requests.find(r => r.type === 'start')
  assert.deepEqual(start.words, ['GitHub'])
  assert.deepEqual(start.languages, ['es'])
  m.destroy()
  assert.ok(f.workers.every(w => w.closed))
  await assert.rejects(m.prepare(), { code: 'DESTROYED' })
})

test('Files default to a direct Batch pass with stereo mixing and stable output.', async () => {
  const f = fixture()
  const m = f.create()
  await assert.rejects(m.transcribe(new Blob()), { code: 'UNSUPPORTED_AUDIO' })
  const updates = []
  m.on('update', s => updates.push(s))
  f.handle = (msg, reply) => {
    if (msg.type !== 'correct') return
    reply({ type: 'piece', words: [word('hello')] })
    reply({ words: [word('hello')] })
    return true
  }
  const result = await m.transcribe(new Blob(['encoded']))
  assert.equal(result.mode, 'batch')
  assert.equal(result.progress, 1)
  assert.equal(result.remainingMs, 0)
  assert.equal(result.confirmed, 'hello')
  assert.ok(updates.every(s => !s.draft && !s.refined))
  assert.ok(updates.some(s => s.progress === 0.5))
  assert.ok(!f.requests.some(r => ['push', 'finish'].includes(r.type)))
  assert.ok(f.requests.find(r => r.type === 'correct').pcm.every(x => x === 0.5))
  assert.ok(f.ctxClosed)
})

test('A borrowed track survives cancellation and premature termination.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const errors = []
  m.on('error', e => errors.push(e.code))
  await m.start(f.stream)
  f.track.dispatchEvent(new Event('ended'))
  const end = await m.stop()
  assert.equal(end.complete, false)
  assert.equal(f.track.stopped, undefined)
  await m.start(f.stream)
  m.cancel()
  assert.ok(f.disconnected)
  assert.equal(f.track.stopped, undefined)
  f.env.navigator.mediaDevices.getUserMedia = async () => { throw Error() }
  await assert.rejects(m.start(), { code: 'PERMISSION_DENIED' })
  assert.deepEqual(errors, ['NO_INPUT', 'PERMISSION_DENIED'])
})

test('Cancellation rejects a blocked push and a late worker cannot edit a later take.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const updates = []
  m.on('update', s => updates.push(s))
  let late
  f.handle = (msg, reply) => {
    if (msg.type === 'push') {
      late = reply
      return true
    }
  }
  await m.prepare()
  const input = pcm(m)
  const pending = input.push(block(640))
  await tick()
  m.cancel()
  await assert.rejects(pending, { code: 'CANCELLED' })
  assert.ok(f.workers[0].closed)
  const next = pcm(m)
  late({ committed: [word('late')] })
  assert.equal((await next.finish()).text, '')
  assert.equal(updates.filter(s => s.final).length, 1)
})

test('The correction deadline never discards unprocessed samples.', async () => {
  const f = fixture()
  const m = f.create()
  const updates = []
  m.on('update', s => updates.push(s))
  let late
  f.handle = (msg, reply) => {
    if (msg.type === 'push' && msg.start) {
      late = reply
      return true
    }
  }
  await m.prepare()
  await m.start()
  f.port.onmessage({ data: block(3840) })
  const done = m.stop()
  await tick()
  f.advance(3100)
  late({ committed: [word('late')] })
  const result = await done
  assert.equal(result.complete, true)
  assert.equal(result.processedSeconds, 0.08)
  assert.equal(result.text, 'late')
  assert.ok(!f.requests.some(r => r.type === 'correct'))
  assert.ok(f.track.stopped)
  assert.equal(updates.filter(s => s.final).length, 1)
  assert.equal(f.timers.size, 0)
})

test('The deadline keeps a fully decoded draft if the helper stalls.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  const input = pcm(m)
  let late
  f.handle = (msg, reply) => {
    if (msg.type === 'finish') reply({ committed: [word('draft')] })
    else if (msg.type === 'correct') late = reply
    else return
    return true
  }
  await input.push(block(16000))
  const done = input.finish()
  await tick()
  f.advance(3000)
  const final = await done
  assert.equal(final.text, 'draft')
  assert.equal(final.complete, true)
  assert.equal(final.coverage, 0)
  late({ words: [word('late')] })
  assert.equal(final.text, 'draft')
  assert.ok(f.workers.every(w => w.closed))
})

test('Realtime counts overlapping windows once and preserves the confirmed prefix.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  const updates = []
  m.on('update', s => updates.push(s))
  const input = pcm(m)
  f.handle = (msg, reply) => {
    if (msg.type !== 'correct') return
    reply({ words: [word('a'), word('b', 2.45), word('c', 4.7), word('d', 6.5)]
      .filter(w => w.start * 16000 >= msg.start && w.end * 16000 <= msg.end) })
    return true
  }
  await input.push(block(7 * 16000))
  const result = await input.finish()
  const jobs = f.requests.filter(r => r.type === 'correct')
  assert.ok(jobs.length >= 2 && jobs[1].start < jobs[0].end)
  assert.ok(updates.some(s => s.refined))
  assert.equal(result.coverage, 1)
  assert.equal(result.text, 'a b c d')
  assert.ok(updates.every((s, i) => !i || s.confirmed.startsWith(updates[i - 1].confirmed)))
})

test('Helper initialization and inference failures keep Realtime running.', async () => {
  for (const type of ['init', 'correct']) {
    const f = fixture()
    f.handle = (msg, reply, worker) => {
      if (worker.index && msg.type === type) {
        reply({ type: 'error', code: 'FAILED', message: 'The worker failed.' })
        return true
      }
    }
    const input = pcm(f.create())
    await input.push(block(16000))
    const result = await input.finish()
    assert.equal(result.mode, 'realtime')
    assert.ok(result.complete && f.workers[1].closed)
  }
})

test('Batch reports storage failure and never silently falls back.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'batch' })
  f.env.indexedDB = { open() { throw Error() } }
  await assert.rejects(pcm(m).push(block(512)), { code: 'STORAGE_FAILED' })
  assert.ok(f.workers[0].closed)
})

test('An unavailable microphone and an unavailable runtime report distinct errors.', async () => {
  const f = fixture()
  const m = f.create()
  await assert.rejects(m.start({ getAudioTracks: () => [] }), { code: 'NO_INPUT' })
  f.env.Worker = null
  await assert.rejects(m.prepare(), { code: 'UNSUPPORTED_RUNTIME' })
})

test('Batch skips the live pass and deletes its local recording.', async () => {
  const f = fixture()
  const chunks = new Map()
  let removed = false
  f.env.indexedDB = {
    open() {
      const req = { result: {
        transaction() {
          const tx = { objectStore: () => ({
            put: (pcm, key) => chunks.set(key, structuredClone(pcm)),
            get(key) {
              const get = { result: chunks.get(key) }
              queueMicrotask(() => get.onsuccess())
              return get
            }
          }) }
          setImmediate(() => tx.oncomplete?.())
          return tx
        },
        close() {}
      } }
      queueMicrotask(() => req.onsuccess())
      return req
    },
    deleteDatabase() { removed = true }
  }
  f.handle = (msg, reply) => {
    if (msg.type === 'correct') {
      reply({ words: [word('review')] })
      return true
    }
  }
  const input = pcm(f.create({ mode: 'batch' }))
  const samples = Float32Array.from({ length: 24000 }, (_, i) => i / 24000)
  await input.push(samples)
  assert.ok(!f.requests.some(r => r.type === 'correct'))
  assert.ok(chunks.get(0).data instanceof ArrayBuffer)
  assert.equal(chunks.get(0).iv.length, 12)
  const result = await input.finish()
  const correction = f.requests.find(r => r.type === 'correct')
  assert.deepEqual(correction.pcm, samples)
  assert.ok(!f.requests.some(r => ['push', 'finish'].includes(r.type)))
  assert.equal(result.progress, 1)
  assert.equal(result.text, 'review')
  assert.ok(removed)
})

test('A stalled helper cannot block live recognition or prevent the deadline.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  f.handle = (msg, reply, worker) => msg.type === 'start' && worker.index === 1
  await m.start()
  f.port.onmessage({ data: block(1920) })
  const pending = m.stop()
  await tick()
  f.advance(3000)
  const result = await pending
  assert.ok(result.complete)
  assert.equal(result.processedSeconds, 0.04)
})

test('The live queue fails explicitly at its cap and releases owned tracks.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const failures = []
  m.on('error', e => failures.push(e.code))
  await m.start()
  f.port.onmessage({ data: block(48000 * 31) })
  assert.deepEqual(failures, ['AUDIO_OVERFLOW'])
  assert.ok(f.track.stopped)
})

test('A failed worklet fetch allows another capture after the path recovers.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  await m.prepare()
  f.fetch = () => new Response('broken')
  await assert.rejects(m.start(), { code: 'INTEGRITY_FAILED' })
  assert.ok(f.track.stopped)
  f.fetch = null
  await m.start()
  await m.stop()
})

test('A canceled preparation rejects even if the storage backend is unresponsive.', async () => {
  const f = fixture()
  f.env.caches.open = () => new Promise(() => {})
  const m = f.create()
  const ready = m.prepare()
  m.cancel()
  await assert.rejects(ready, { code: 'CANCELLED' })
})

test('Stop checks the selected track once before returning control to the host.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const errors = []
  m.on('error', e => errors.push(e.code))
  const stream = { getAudioTracks: () => [{ readyState: 'ended' }, f.track] }
  await m.start(stream)
  assert.equal(f.selected.length, 1)
  assert.equal(f.selected[0], f.track)
  f.track.readyState = 'ended'
  const first = m.stop()
  f.track.dispatchEvent(new Event('ended'))
  assert.equal((await first).complete, false)
  f.track.readyState = 'live'
  await m.start(stream)
  m.on('state', ({ state }) => {
    if (state === 'finishing') f.track.readyState = 'ended'
  })
  const second = m.stop()
  f.track.dispatchEvent(new Event('ended'))
  assert.equal((await second).complete, true)
  assert.deepEqual(errors, ['NO_INPUT'])
})

test('Realtime prioritizes the tail over queued middle segments after Stop.', async () => {
  const f = fixture()
  const mic = f.create({ mode: 'realtime' })
  await mic.prepare()
  let resume, finishTail
  f.handle = (msg, reply) => {
    if (msg.type !== 'correct') return
    if (!resume) resume = () => reply({ words: [word('first')] })
    else finishTail = () => reply({ words: [word('last', 19)] })
    return true
  }
  const input = pcm(mic)
  await input.push(block(20 * 16000))
  const pending = input.finish()
  await tick()
  assert.equal(typeof finishTail, 'function')
  resume()
  await tick()
  finishTail()
  const result = await pending
  const jobs = f.requests.filter(m => m.type === 'correct')
  assert.equal(jobs.length, 2)
  assert.equal(jobs[1].end, 20 * 16000)
  assert.equal(result.text, 'first last')
  assert.ok(result.coverage > 0.5 && result.coverage < 0.61)
  assert.equal(result.mode, 'realtime')
})

test('A late correction cannot enter the final text before a delayed timeout callback.', async () => {
  const f = fixture()
  let late
  f.handle = (msg, reply) => {
    if (msg.type !== 'correct') return
    late = reply
    return true
  }
  const m = f.create({ mode: 'realtime', finishBudgetMs: 500 })
  await m.prepare()
  const input = pcm(m)
  await input.push(block(16000))
  const pending = input.finish()
  await tick()
  f.now = 501
  late({ words: [word('late')] })
  const result = await pending
  assert.ok(result.complete)
  assert.equal(result.text, '')
  assert.equal(result.coverage, 0)
})

for (const first of ['permission', 'wasm']) {
  test('Stop cancels pending capture when the first reply is ' + first, async () => {
    const f = fixture()
    const m = f.create(immediate)
    const states = []
    m.on('state', e => states.push(e.state))
    const permission = Promise.withResolvers()
    const wasm = Promise.withResolvers()
    const pending = [Promise.withResolvers(), Promise.withResolvers()]
    f.env.navigator.mediaDevices.getUserMedia = () => {
      pending[0].resolve()
      return permission.promise
    }
    const fetch = f.env.fetch
    f.env.fetch = async url => {
      if (url.endsWith('.wasm')) {
        pending[1].resolve()
        await wasm.promise
      }
      return fetch(url)
    }
    const start = m.start().catch(error => error.code)
    await Promise.all(pending.map(p => p.promise))
    const stop = m.stop()
    if (first === 'permission') permission.resolve(f.stream)
    else wasm.resolve()
    await tick()
    if (first === 'permission') assert.ok(f.track.stopped)
    permission.resolve(f.stream)
    wasm.resolve()
    assert.equal(await start, 'CANCELLED')
    const result = await stop
    await tick()
    assert.ok(f.track.stopped)
    assert.equal(f.selected, undefined)
    assert.equal(result.complete, false)
    assert.equal(result.processedSeconds, 0)
    assert.deepEqual(states, ['preparing', 'finishing', 'idle'])
    assert.ok(!f.requests.some(r => r.type === 'push'))
  })
}

test('Stop during worklet loading leaves a borrowed track alive and disconnected.', async () => {
  const f = fixture()
  const gate = Promise.withResolvers()
  const loading = Promise.withResolvers()
  const fetch = f.env.fetch
  f.env.fetch = async url => {
    if (url.endsWith('capture.js')) {
      loading.resolve()
      await gate.promise
    }
    return fetch(url)
  }
  const m = f.create(immediate)
  const start = m.start(f.stream).catch(e => e.code)
  await loading.promise
  const stop = m.stop()
  gate.resolve()
  assert.equal(await start, 'CANCELLED')
  assert.equal((await stop).complete, false)
  assert.equal(f.track.stopped, undefined)
  assert.equal(f.selected, undefined)
})

test('Host PCM still rejects values outside the unit interval.', async () => {
  const input = pcm(fixture().create(immediate))
  await assert.rejects(input.push(Float32Array.of(1.259)), { code: 'UNSUPPORTED_AUDIO' })
})

test('Technical symbols distinguish whole words and sentence punctuation survives.', async () => {
  const f = fixture()
  const m = f.create({ ...immediate, vocabulary: { replacements: {
    'C++': 'C plus plus', 'C#': 'C sharp', 'C++ guide': 'manual'
  } } })
  let last
  m.on('update', s => { last = s })
  const groups = [[word('C'),word('C#',0.02)], [word('C++',0.04)], [word('C.',0.06)],
    [word('c++',0.08),word('guide!',0.1)]]
  f.handle = (msg, reply) => {
    if (msg.type !== 'push') return
    reply({ committed: groups.shift() })
    return true
  }
  const input = pcm(m)
  let prefix = ''
  for (let i = 0; i < 4; i++) {
    await input.push(block(640))
    assert.ok(last.confirmed.startsWith(prefix))
    prefix = last.confirmed
    if (i === 1) assert.equal(last.draft, 'C C sharp C plus plus')
  }
  const result = await input.finish()
  assert.equal(result.text,'C C sharp C plus plus C. manual!')
  assert.equal(result.words[2].start,0.04)
  assert.equal(result.words[2].end,0.06)
  assert.equal(result.words[4].start,0.08)
  assert.equal(result.words[4].end,0.1 + 0.02)
})

for (const action of ['cancel', 'destroy']) {
  for (const operation of ['prepare', 'start']) {
    test(operation + ' registers pending work before a preparing listener calls ' + action, async () => {
      const f = fixture()
      const m = f.create(immediate)
      const states = []
      const off = m.on('state', ({ state }) => {
        states.push(state)
        if (state === 'preparing') m[action]()
      })
      await assert.rejects(m[operation](), { code: 'CANCELLED' })
      await tick()
      assert.deepEqual(states, ['preparing', action === 'cancel' ? 'idle' : 'destroyed'])
      assert.equal(f.workers.length, 0)
      assert.equal(f.urls.length, 0)
      off()
      if (action === 'cancel') {
        await m.prepare()
        assert.equal(f.workers.length, 2)
      } else await assert.rejects(m.prepare(), { code: 'DESTROYED' })
      m.destroy()
      assert.ok(f.workers.every(worker => worker.closed))
    })
  }
}

test('A replacement prepare owns the idle transition after reentrant cancellation.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const states = []
  let retry
  m.on('state', ({ state }) => {
    states.push(state)
    if (states.length === 1) {
      m.cancel()
      retry = m.prepare()
    }
  })
  await assert.rejects(m.prepare(), { code: 'CANCELLED' })
  await retry
  assert.deepEqual(states, ['preparing', 'preparing', 'idle'])
  assert.equal(f.workers.length, 2)
  m.destroy()
})

for (const loss of ['silent', 'event']) {
  for (const owned of [false, true]) {
    test('The ' + (owned ? 'owned' : 'borrowed') + ' track fails once on ' + loss + ' loss during addModule', async () => {
      const f = fixture()
      const m = f.create(immediate)
      const errors = [], states = []
      m.on('error', e => errors.push(e.code))
      m.on('state', e => states.push(e.state))
      const Original = f.env.AudioContext
      f.env.AudioContext = class extends Original {
        audioWorklet = { addModule: async () => {
          if (loss === 'silent') f.track.readyState = 'ended'
          else f.track.dispatchEvent(new Event('ended'))
        } }
      }
      await assert.rejects(m.start(owned ? undefined : f.stream), { code: 'NO_INPUT' })
      assert.ok(f.ctxClosed)
      assert.equal(f.selected, undefined)
      assert.equal(!!f.track.stopped, owned)
      assert.deepEqual(states, ['preparing', 'idle'])
      f.env.AudioContext = Original
      f.track.readyState = 'live'
      await m.start(f.stream)
      assert.ok((await m.stop()).complete)
      assert.deepEqual(errors, ['NO_INPUT'])
      m.destroy()
    })
  }
}

test('A silent stop between connection and listening rejects the start and detaches the node.', async () => {
  const f = fixture()
  const Original = f.env.AudioWorkletNode
  f.env.AudioWorkletNode = class extends Original {
    connect() { queueMicrotask(() => { f.track.readyState = 'ended' }) }
  }
  const m = f.create(immediate)
  const errors = [], states = []
  m.on('error', e => errors.push(e.code))
  m.on('state', e => states.push(e.state))
  await assert.rejects(m.start(f.stream), { code: 'NO_INPUT' })
  assert.deepEqual(states, ['preparing', 'idle'])
  assert.deepEqual(errors, ['NO_INPUT'])
  assert.ok(f.ctxClosed && f.disconnected)
  assert.equal(f.track.stopped, undefined)
  m.destroy()
})

for (const timing of ['cancel', 'destroy', 'pending read']) {
  test('File processing stops before decoding on ' + timing, async () => {
    const f = fixture()
    const counts = { contexts: 0, closed: 0, reads: 0, decodes: 0, finals: 0 }
    const Original = f.env.AudioContext
    f.env.AudioContext = class extends Original {
      constructor() { super(); counts.contexts++ }
      close() { counts.closed++; return super.close() }
      decodeAudioData(bytes) { counts.decodes++; return super.decodeAudioData(bytes) }
    }
    const m = f.create(immediate)
    const delayed = timing === 'pending read'
    const read = Promise.withResolvers()
    const off = m.on('state', ({ state }) => {
      if (state === 'processing' && !delayed) m[timing]()
    })
    m.on('update', s => { if (s.final) counts.finals++ })
    const task = m.transcribe({ arrayBuffer() { counts.reads++; return read.promise } })
    if (delayed) m.cancel()
    await assert.rejects(task, { code: 'CANCELLED' })
    read.resolve(new ArrayBuffer(16))
    await tick()
    const started = Number(delayed)
    assert.deepEqual(counts, { contexts: started, closed: started, reads: started, decodes: 0, finals: 0 })
    off()
    if (timing !== 'destroy') {
      assert.ok((await m.transcribe(new Blob(['encoded']))).complete)
      assert.equal(counts.finals, 1)
      assert.equal(counts.decodes, 1)
      assert.equal(counts.closed, counts.contexts)
    }
    m.destroy()
  })
}

test('A file read failure reports UNSUPPORTED_AUDIO and releases the context.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  const errors = []
  m.on('error', e => errors.push(e.code))
  const file = { async arrayBuffer() { throw Error('The read failed.') } }
  await assert.rejects(m.transcribe(file), { code: 'UNSUPPORTED_AUDIO' })
  assert.deepEqual(errors, ['UNSUPPORTED_AUDIO'])
  assert.ok(f.ctxClosed)
  m.destroy()
})

for (const point of ['listening', 'NO_INPUT', 'finishing']) {
  for (const action of ['cancel', 'restart', 'destroy']) {
    test(point + ' handles synchronous ' + action + ' without resuming the old take', async () => {
      const f = fixture()
      const m = f.create(immediate)
      const events = []
      let retry, finals = 0, flushes = 0
      function record(event) {
        events.push(event)
        if (event !== point || retry) return
        if (action === 'destroy') m.destroy()
        else m.cancel()
        if (action === 'restart') {
          f.track.readyState = 'live'
          retry = m.start(f.stream)
        }
      }
      const observed = []
      m.on('state', ({ state }) => record(state))
      m.on('state', ({ state }) => observed.push(state))
      m.on('error', ({ code }) => record(code))
      m.on('update', s => { if (s.final) finals++ })
      if (point === 'listening') {
        await assert.rejects(m.start(), { code: 'CANCELLED' })
        assert.ok(f.track.stopped)
      } else {
        await m.start(f.stream)
        f.port.postMessage = () => { flushes++ }
        if (point === 'NO_INPUT') f.track.readyState = 'ended'
        await assert.rejects(m.stop(), { code: 'CANCELLED' })
        assert.equal(f.track.stopped, undefined)
      }
      if (retry) await retry
      const expected = ['preparing', 'listening']
      if (point !== 'listening') expected.push(point)
      expected.push(action === 'destroy' ? 'destroyed' : 'idle')
      if (action === 'restart') expected.push('preparing', 'listening')
      assert.deepEqual(events, expected)
      // The second listener must never see a superseded state after the newer one.
      const remaining = expected.slice()
      remaining.splice(remaining.indexOf(point), 1)
      assert.deepEqual(observed, remaining)
      assert.equal(flushes, 0)
      assert.equal(finals, 0)
      assert.ok(!f.requests.some(r => r.type === 'finish'))
      if (retry) {
        assert.ok((await m.stop()).complete)
        assert.equal(finals, 1)
      }
      m.destroy()
    })
  }
}

for (const name of ['level', 'update', 'progress']) {
  test('A restart during ' + name + ' stops delivery to later listeners', async () => {
    const m = fixture().create(immediate)
    let replacement, discarded
    const observed = []
    const off = m.on(name, event => {
      off()
      discarded = event
      m.cancel()
      replacement = pcm(m)
    })
    m.on(name, event => observed.push(event))
    const input = pcm(m)
    await assert.rejects(input.push(block(640)), { code: 'CANCELLED' })
    await replacement.push(block(640))
    assert.ok((await replacement.finish()).complete)
    assert.ok(observed.length > 0)
    assert.ok(!observed.includes(discarded))
    m.destroy()
  })
}

for (const [source, code, fail] of [
  ['file', 'UNSUPPORTED_AUDIO', m => m.transcribe(new Blob())],
  ['stream', 'NO_INPUT', m => m.start({ getAudioTracks: () => [] })],
  ['PCM', 'UNSUPPORTED_AUDIO', m => pcm(m).push(Float32Array.of(2))]
]) {
  for (const when of ['idle', 'error', 'after rejection']) {
    test(source + ' delivers its error before a replacement from ' + when, async () => {
      const m = fixture().create(immediate)
      const events = []
      let original, replacement
      function replace() {
        off()
        m.on('error', e => {
          events.push('late ' + e.code)
          m.cancel()
        })
        replacement = pcm(m)
      }
      const off = m.on('error', e => {
        original = e
        events.push(e.code)
        if (when === 'error') replace()
      })
      m.on('state', ({state}) => {
        events.push(state)
        if (state === 'idle' && !replacement && when === 'idle') replace()
      })
      const rejected = await fail(m).catch(e => e)
      if (when === 'after rejection') replace()
      assert.equal(rejected.code, code)
      assert.equal(original, rejected)
      const initial = source === 'stream' ? 'preparing' : 'processing'
      assert.deepEqual(events, [initial,code,...(when === 'error' ? [] : ['idle']),'processing'])
      await replacement.push(block(640))
      assert.ok((await replacement.finish()).complete)
      assert.deepEqual(events.slice(-2), ['finishing','idle'])
      m.destroy()
    })
  }
}

test('Destruction during terminal error delivery suppresses idle and subsequent errors.', async () => {
  const m = fixture().create(immediate)
  const events = []
  m.on('state', e => events.push(e.state))
  m.on('error', e => {
    events.push(e.code)
    m.destroy()
  })
  m.on('error', () => events.push('late'))
  await assert.rejects(m.transcribe(new Blob()), {code:'UNSUPPORTED_AUDIO'})
  assert.deepEqual(events, ['processing','UNSUPPORTED_AUDIO','destroyed'])
})

test('Cancellation remains silent when an idle listener starts another take.', async () => {
  const m = fixture().create(immediate)
  const errors = []
  m.on('error', e => errors.push(e.code))
  const input = pcm(m)
  let replacement
  const off = m.on('state', e => {
    if (e.state === 'idle') replacement = pcm(m)
  })
  m.cancel()
  off()
  await assert.rejects(input.finish(), {code:'CANCELLED'})
  assert.ok((await replacement.finish()).complete)
  assert.deepEqual(errors, [])
  m.destroy()
})

test('Batch joins file windows and publishes stable phrases before the final event.', async () => {
  const f = fixture()
  f.env.AudioContext.prototype.decodeAudioData = async () => ({
    sampleRate: 16000, length: 50 * 16000, numberOfChannels: 1,
    getChannelData: () => block(50 * 16000)
  })
  const m = f.create()
  const snapshots = []
  m.on('update', snapshot => snapshots.push(snapshot))
  const words = [word('start'), word('cross', 23.8), word('next', 24.2),
    word('other', 45), word('end', 49)]
  f.handle = (msg, reply) => {
    if (msg.type !== 'correct') return
    const inside = words.filter(w => w.start * 16000 >= msg.start && w.end * 16000 <= msg.end)
    for (const w of inside) {
      f.now += 100
      reply({ type: 'piece', words: [w] })
    }
    reply({ words: inside })
    return true
  }
  const result = await m.transcribe(new Blob(['encoded']))
  assert.equal(result.confirmed, 'start cross next other end')
  assert.equal(result.processedSeconds, 50)
  assert.equal(f.requests.filter(r => r.type === 'correct').length, 3)
  assert.ok(snapshots.some(s => s.confirmed && s.progress < 1 && s.remainingMs > 0))
  assert.ok(snapshots.every((s, i) => s.text === s.confirmed && (!i ||
    s.confirmed.startsWith(snapshots[i - 1].confirmed) && s.progress >= snapshots[i - 1].progress)))
  const input = pcm(m)
  assert.equal((await input.finish()).mode, 'realtime')
})

test('A zero budget drains live audio and skips all post-stop review work.', async () => {
  const f = fixture()
  const m = f.create(immediate)
  await m.prepare()
  const input = pcm(m)
  await input.push(block(32001))
  const result = await input.finish()
  assert.equal(result.processedSeconds, 32001 / 16000)
  assert.ok(result.complete)
  assert.ok(!f.requests.some(r => r.type === 'correct'))
})

test('A stalled earlier review cannot occupy the last phrase or rewrite its result.', async () => {
  const f = fixture()
  const mic = f.create({ mode: 'realtime' })
  await mic.prepare()
  let older
  f.handle = (msg, reply, worker) => {
    if (msg.type !== 'correct') return
    if (worker.index === 1) older = reply
    else reply({ words: [word('last', 9)] })
    return true
  }
  const input = pcm(mic)
  await input.push(block(10 * 16000))
  const final = await input.finish()
  assert.equal(final.text, 'last')
  assert.ok(final.complete && final.coverage > 0 && final.coverage < 0.5)
  older({ words: [word('stale')] })
  await tick()
  assert.equal(final.text, 'last')
  assert.ok(f.workers.every(w => w.closed))
})

test('Auto narrows only the final review when live and context evidence agree.', async () => {
  for (const [stable, context, expected] of [[true, 'es', 'es'], [false, 'es', null], [true, 'en', null]]) {
    const f = fixture()
    const m = f.create({ mode: 'realtime' })
    await m.prepare()
    f.handle = (msg, reply) => {
      if (msg.type === 'correct') reply({ language: context })
      else if (msg.type === 'finish') reply({ language: 'es', stable })
      else return
      return true
    }
    const input = pcm(m)
    await input.push(block(8 * 16000))
    const result = await input.finish()
    const jobs = f.requests.filter(msg => msg.type === 'correct')
    assert.equal(jobs.length, 2)
    assert.equal(jobs[0].preferred, undefined)
    assert.equal(jobs[1].preferred, expected)
    assert.ok(result.complete)
    m.destroy()
  }
})

test('A short confidence dip preserves recent agreement but a language change cancels it.', async () => {
  for (const [seconds, change, expected] of [[8, false, 'es'], [8, true, null], [14, false, null]]) {
    const f = fixture()
    const m = f.create({ mode: 'realtime' })
    await m.prepare()
    f.handle = (msg, reply) => {
      if (msg.type !== 'push') return
      reply({ language: change && msg.end === 7 * 16000 ? 'en' : 'es', stable: msg.end === 6 * 16000 })
      return true
    }
    const input = pcm(m)
    await input.push(block(seconds * 16000))
    await input.finish()
    assert.equal(f.requests.filter(msg => msg.type === 'correct').at(-1).preferred, expected)
    m.destroy()
  }
})

test('A final correction that stops before an isolated live word preserves that word.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  f.handle = (msg, reply) => {
    if (msg.type === 'finish') reply({ committed: [word('old', 1), word('ending', 2.5)] })
    else if (msg.type === 'correct') reply({ words: [word('new', 1)] })
    else return
    return true
  }
  const input = pcm(m)
  await input.push(block(3 * 16000))
  const result = await input.finish()
  assert.equal(result.text, 'new ending')
  assert.ok(result.complete)
  m.destroy()
})

const passage = Array.from({ length: 12 }, (_, i) => word('term' + i, 0.2 + i * 0.35))

test('Realtime keeps the live passage when a closing review loses most of its words.', async () => {
  for (const languages of [['es'], ['es', 'en']]) {
    const f = fixture()
    const m = f.create({ mode: 'realtime', languages })
    await m.prepare()
    f.handle = (msg, reply) => {
      if (msg.type === 'finish') reply({ committed: passage, stable: true })
      else if (msg.type === 'correct') reply({ words: passage.slice(0, 3) })
      else return
      return true
    }
    const input = pcm(m)
    await input.push(block(5 * 16000))
    const result = await input.finish()
    assert.equal(result.text, passage.map(w => w.text).join(' '))
    assert.equal(result.coverage, 1)
    assert.equal(f.requests.filter(r => r.type === 'correct').length, 1)
    m.destroy()
  }
})

test('Realtime retries a sparse bilingual review once with the stable language and original audio.', async () => {
  for (const recover of [true, false]) {
    const f = fixture()
    const m = f.create({ mode: 'realtime' })
    await m.prepare()
    const replacement = passage.slice(1).map(w => ({ ...w, text: w.text.toUpperCase() }))
    const short = [word('missing', 0.5), word('context', 6.05)]
    const updates = []
    m.on('update', x => updates.push(x.text))
    f.handle = (msg, reply) => {
      if (msg.type === 'push') reply({ tail: passage, stable: true })
      else if (msg.type === 'finish') reply({ committed: passage, stable: true })
      else if (msg.type === 'correct') {
        if (msg.start > 0) reply({ words: [word('ending', 7.5)] })
        else if (!msg.preferred) reply({ words: short, language: 'en' })
        else reply({ words: recover ? replacement : short })
      } else return
      return true
    }
    const input = pcm(m)
    await input.push(block(8 * 16000).fill(0.25))
    const result = await input.finish()
    const jobs = f.requests.filter(r => r.type === 'correct')
    assert.equal(jobs.length, 3)
    assert.equal(jobs[1].preferred, 'es')
    assert.deepEqual(jobs[1].pcm, jobs[0].pcm)
    assert.ok(jobs[1].pcm.every(x => x === 0.25))
    assert.ok(updates.every(text => !text.includes('missing')))
    assert.equal(result.text, (recover ? replacement : passage).map(w => w.text).join(' ') + ' ending')
    assert.equal(result.coverage, 1)
    m.destroy()
  }
})

test('A costly sparse review leaves time for the next window and preserves the live passage.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  f.handle = (msg, reply) => {
    if (msg.type === 'push') reply({ tail: passage, stable: true })
    else if (msg.type === 'finish') reply({ committed: passage, stable: true })
    else if (msg.type === 'correct') {
      if (!msg.start) {
        f.now += 5900
        reply({ words: [word('missing', 2)], ms: 5900 })
      } else reply({ words: [word('ending', 7.5)] })
    } else return
    return true
  }
  const input = pcm(m)
  await input.push(block(8 * 16000))
  const result = await input.finish()
  assert.equal(f.requests.filter(r => r.type === 'correct').length, 2)
  assert.equal(result.text, passage.map(w => w.text).join(' ') + ' ending')
  m.destroy()
})

test('Realtime accepts shorter corrections when they retain substantial speech.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  const shorter = passage.filter((_, i) => i % 2 === 1)
  f.handle = (msg, reply) => {
    if (msg.type === 'finish') reply({ committed: passage })
    else if (msg.type === 'correct') reply({ words: shorter })
    else return
    return true
  }
  const input = pcm(m)
  await input.push(block(5 * 16000))
  const result = await input.finish()
  assert.equal(result.text, shorter.map(w => w.text).join(' '))
  m.destroy()
})

test('A delayed recovery cannot replace a newer closing review.', async () => {
  const f = fixture()
  const m = f.create({ mode: 'realtime' })
  await m.prepare()
  let retry, closing
  f.handle = (msg, reply) => {
    if (msg.type === 'push') reply({ tail: passage, stable: true })
    else if (msg.type === 'finish') reply({ committed: passage, stable: true })
    else if (msg.type === 'correct') {
      if (msg.start > 0) closing = () => reply({ words: [word('ending', 7.5)] })
      else if (msg.preferred) retry = () => reply({ words: passage.map(w => ({ ...w, text: 'late' })) })
      else reply({ words: [word('missing', 0.5)] })
    } else return
    return true
  }
  const input = pcm(m)
  await input.push(block(8 * 16000))
  const pending = input.finish()
  await tick()
  closing()
  retry()
  const result = await pending
  assert.equal(result.text, passage.map(w => w.text).join(' ') + ' ending')
  assert.equal(result.coverage, 1)
  m.destroy()
})
