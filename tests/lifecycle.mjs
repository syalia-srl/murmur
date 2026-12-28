import assert from 'node:assert/strict'

export async function lifecycle(page, host) {
  await page.goto(host + '/host.html')
  const restart = await page.evaluate(async () => {
    const m = Murmur.create({mode:'realtime',finishBudgetMs:0})
    const stream = () => m.stream({sampleRate:16000})
    const ids = []
    let replacement
    const off = m.on('update', () => {
      off()
      m.cancel()
      replacement = stream()
    })
    m.on('update', s => ids.push(s.sessionId))
    const result = await stream().push(new Float32Array(640)).then(() => 'resolved', e => e.code)
    await replacement.push(new Float32Array(640))
    const final = await replacement.finish()
    m.destroy()
    return {result, complete:final.complete, current:ids.length > 0 && ids.every(id => id === final.sessionId)}
  })
  assert.deepEqual(restart, {result:'CANCELLED', complete:true, current:true})
  const stored = await page.evaluate(async () => {
    const recorder = Murmur.create({mode:'batch'})
    const input = recorder.stream({sampleRate:16000})
    await input.push(new Float32Array(3200).fill(0.125))
    const {name} = (await indexedDB.databases()).find(db => db.name.startsWith('murmur-'))
    const open = indexedDB.open(name)
    return new Promise((resolve, reject) => {
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const chunk = db.transaction('audio').objectStore('audio').get(0)
        chunk.onsuccess = () => {
          db.close()
          resolve({name, raw:chunk.result instanceof Float32Array,
            encrypted:chunk.result.data?.byteLength === 3200*4+16})
        }
      }
    })
  })
  await page.reload()
  const abandoned = await page.evaluate(async name =>
    (await indexedDB.databases()).some(db => db.name === name), stored.name)
  const loss = await page.evaluate(async () => {
    const ctx = new AudioContext()
    const mic = Murmur.create({mode:'realtime',finishBudgetMs:0})
    await mic.prepare()
    const errors = []
    mic.on('error', e => errors.push(e.code))
    async function take(early) {
      const stream = ctx.createMediaStreamDestination().stream
      await mic.start(stream)
      const track = stream.getTracks()[0]
      if (early) track.stop()
      const done = mic.stop()
      if (!early) track.stop()
      return (await done).complete
    }
    const before = await take(true)
    const after = await take(false)
    await ctx.close()
    return {before,after,errors}
  })
  assert.deepEqual({raw:stored.raw, encrypted:stored.encrypted, abandoned, ...loss},
    {raw:false,encrypted:true,abandoned:false,before:false,after:true,errors:['NO_INPUT']})
}

export async function earlyStop(page, host, first) {
  await page.goto(host + '/host.html')
  return page.evaluate(async first => {
    const gate = () => {
      let resolve
      const promise = new Promise(done => { resolve = done })
      return { promise, resolve }
    }
    const wasm = gate(), permission = gate(), loading = gate(), asking = gate()
    const fetch = window.fetch
    window.fetch = async (url, options) => {
      if (String(url).endsWith('.wasm')) {
        loading.resolve()
        await wasm.promise
      }
      return fetch(url, options)
    }
    const ctx = new AudioContext()
    const stream = ctx.createMediaStreamDestination().stream
    const track = stream.getTracks()[0]
    Object.defineProperty(navigator, 'mediaDevices', { value: {
      getUserMedia: () => { asking.resolve(); return permission.promise }
    } })
    const recorder = Murmur.create({ mode:'realtime',finishBudgetMs:0 })
    const states = []
    recorder.on('state', e => states.push(e.state))
    const start = recorder.start().then(() => 'listening', e => e.code)
    await Promise.all([asking.promise, loading.promise])
    const stop = recorder.stop()
    if (first === 'permission') permission.resolve(stream)
    else wasm.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    const early = track.readyState
    permission.resolve(stream)
    wasm.resolve()
    const outcome = await start
    const final = await stop
    await ctx.close()
    return {outcome,states,early,track:track.readyState,complete:final.complete,seconds:final.processedSeconds}
  }, first)
}

export async function recovery(page, host) {
  await page.goto(host + '/host.html')
  const outcome = await page.evaluate(async () => {
    const recorder = Murmur.create({ mode:'batch' })
    const errors = [], finals = []
    recorder.on('error', e => errors.push(e.code))
    recorder.on('update', s => { if (s.final) finals.push(s.complete) })
    await recorder.prepare()
    const codec = await recorder.transcribe(new Blob(['invalid bytes'])).catch(e => e.code)
    const audio = new Float32Array(3200)
    // A rejected push can settle before IndexedDB dispatches deletion success.
    const deletions = []
    const remove = IDBFactory.prototype.deleteDatabase
    IDBFactory.prototype.deleteDatabase = function (...args) {
      const request = remove.apply(this, args)
      deletions.push(new Promise((resolve, reject) => {
        request.addEventListener('success', () => resolve())
        request.addEventListener('blocked', () => reject(Error('The recording database is still open.')))
        request.addEventListener('error', () => reject(request.error))
      }))
      return request
    }
    const put = IDBObjectStore.prototype.put
    let aborted = false, storage
    try {
      IDBObjectStore.prototype.put = function (...args) {
        const request = put.apply(this, args)
        if (this.name === 'audio') {
          aborted = true
          this.transaction.abort()
        }
        return request
      }
      const input = recorder.stream({sampleRate:16000})
      storage = await input.push(audio).catch(e => e.code)
    } finally { IDBObjectStore.prototype.put = put }
    const remaining = async () => (await indexedDB.databases()).filter(db => db.name.startsWith('murmur-')).length
    await Promise.all(deletions)
    const failed = await remaining()
    const next = recorder.stream({sampleRate:16000})
    await next.push(audio)
    const result = await next.finish()
    recorder.destroy()
    IDBFactory.prototype.deleteDatabase = remove
    await Promise.all(deletions)
    return {codec,storage,aborted,failed,removed:deletions.length,after:await remaining(),errors,finals,seconds:result.processedSeconds}
  })
  assert.deepEqual(outcome, {codec:'UNSUPPORTED_AUDIO',storage:'STORAGE_FAILED',aborted:true,
    failed:0,removed:2,after:0,errors:['UNSUPPORTED_AUDIO','STORAGE_FAILED'],finals:[true],seconds:0.2})
}

export async function replay(page, assets, wav) {
  await page.goto(assets + '/index.html')
  await page.selectOption('#mode','realtime')
  await page.waitForSelector('#file:enabled')
  await page.setInputFiles('#file',wav)
  await page.waitForFunction(() => !document.querySelector('#file').disabled)
  const snapshot = () => page.evaluate(() => JSON.parse(document.querySelector('#event').textContent || 'null'))
  const original = await snapshot()
  assert(original?.final && original.complete)
  await page.click('#replay')
  await page.waitForFunction(() => !document.querySelector('#file').disabled)
  const repeated = await snapshot()
  assert(repeated?.final && repeated.complete, await page.innerText('#status'))
  assert.notEqual(repeated.sessionId,original.sessionId)
  assert(Math.abs(repeated.processedSeconds-0.4) < 0.001)
}

export async function startup(page, host) {
  await page.goto(host + '/host.html')
  const results = await page.evaluate(async () => {
    const results = []
    const NativeWorker = window.Worker
    const active = new Set()
    window.Worker = class extends NativeWorker {
      constructor(...args) {
        super(...args)
        active.add(this)
      }
      terminate() {
        super.terminate()
        active.delete(this)
      }
    }
    const make = () => Murmur.create({ mode:'realtime',finishBudgetMs:0 })
    const code = promise => promise.then(() => 'resolved', error => error.code)
    for (const action of ['cancel','destroy']) {
      const recorder = make()
      const states = []
      const off = recorder.on('state', ({state}) => {
        states.push(state)
        if (state === 'preparing') recorder[action]()
      })
      const outcome = await code(recorder.prepare())
      off()
      const retry = await code(recorder.prepare())
      recorder.destroy()
      results.push({action,outcome,retry,states})
    }

    const ctx = new AudioContext()
    const proto = Object.getPrototypeOf(ctx.audioWorklet)
    const add = proto.addModule
    for (const loss of ['silent','event']) {
      const recorder = make()
      const states = [], errors = []
      const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
      // Firefox ignores synthetic ended events on native audio tracks.
      let ended
      const addListener = track.addEventListener.bind(track)
      track.addEventListener = (name, fn, ...args) => {
        if (name === 'ended') ended = fn
        return addListener(name, fn, ...args)
      }
      const off = recorder.on('state', ({state}) => states.push(state))
      recorder.on('error', error => errors.push(error.code))
      proto.addModule = function (...args) {
        if (loss === 'silent') track.stop()
        else ended.call(track, new Event('ended'))
        return add.apply(this, args)
      }
      let outcome
      try { outcome = await code(recorder.start(new MediaStream([track]))) }
      finally { proto.addModule = add }
      off()
      const retained = track.readyState
      track.stop()
      const fresh = ctx.createMediaStreamDestination().stream
      const retry = await code(recorder.start(fresh))
      if (retry === 'resolved') await recorder.stop()
      fresh.getTracks()[0].stop()
      recorder.destroy()
      results.push({loss,outcome,retry,states,errors,retained})
    }
    window.Worker = NativeWorker
    if (active.size) throw Error('A recognizer left a worker running after destruction.')
    await ctx.close()
    return results
  })
  assert.deepEqual(results, [
    {action:'cancel',outcome:'CANCELLED',retry:'resolved',states:['preparing','idle']},
    {action:'destroy',outcome:'CANCELLED',retry:'DESTROYED',states:['preparing','destroyed']},
    ...['silent','event'].map(loss => ({loss,outcome:'NO_INPUT',retry:'resolved',
      states:['preparing','idle'],errors:['NO_INPUT'],retained:loss === 'silent' ? 'ended':'live'}))
  ])
  // The debugger can report a worker for a short time after terminate() returns.
  await Promise.all(page.workers().map(worker => worker.waitForEvent('close', { timeout: 3000 })))
  assert.equal(page.workers().length, 0)
}

export async function fileCancellation(page, host) {
  await page.goto(host + '/host.html')
  const results = await page.evaluate(async () => {
    const wav = await (await fetch('short.wav')).blob()
    const Original = window.AudioContext
    const results = []
    for (const timing of ['cancel','destroy','pending read']) {
      const contexts = []
      const counts = { reads:0, decodes:0, finals:0 }
      window.AudioContext = class extends Original {
        constructor() { super(); contexts.push(this) }
        close() { return this.closed = super.close() }
        decodeAudioData(...args) { counts.decodes++; return super.decodeAudioData(...args) }
      }
      const recorder = Murmur.create({ mode:'realtime',finishBudgetMs:0 })
      const delayed = timing === 'pending read'
      let resume
      const gate = new Promise(resolve => { resume = resolve })
      const file = new File([wav],'short.wav',{type:'audio/wav'})
      let read
      file.arrayBuffer = () => {
        counts.reads++
        read = gate.then(() => Blob.prototype.arrayBuffer.call(file))
        return read
      }
      const off = recorder.on('state', ({state}) => {
        if (state === 'processing' && !delayed) recorder[timing]()
      })
      recorder.on('update', s => { if (s.final) counts.finals++ })
      const work = recorder.transcribe(file)
      if (delayed) recorder.cancel()
      const code = await work.catch(e => e.code)
      off()
      resume()
      // The SDK registered its continuation on this same read before the test.
      await read
      await Promise.all(contexts.map(ctx => ctx.closed))
      const result = { ...counts, code, contexts:contexts.map(ctx => ctx.state) }
      if (timing !== 'destroy') {
        result.reused = (await recorder.transcribe(wav)).complete
        result.totalFinals = counts.finals
        result.totalDecodes = counts.decodes
      }
      recorder.destroy()
      results.push(result)
    }
    window.AudioContext = Original
    return results
  })
  const stopped = {reads:0,decodes:0,finals:0,code:'CANCELLED',contexts:[]}
  const reused = {reused:true,totalFinals:1,totalDecodes:1}
  assert.deepEqual(results, [
    {...stopped,...reused}, stopped, {...stopped,...reused,reads:1,contexts:['closed']}
  ])
}

export async function captureReentry(page, host) {
  await page.goto(host + '/host.html')
  const results = await page.evaluate(async () => {
    const results = []
    const ctx = new AudioContext()
    const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    let owned
    navigator.mediaDevices.getUserMedia = async options => {
      const stream = await getUserMedia(options)
      owned = stream.getAudioTracks()[0]
      return stream
    }
    for (const point of ['NO_INPUT','listening','finishing']) {
      for (const action of ['cancel','restart','destroy']) {
        const recorder = Murmur.create({mode:'realtime',finishBudgetMs:0})
        const events = []
        const stream = ctx.createMediaStreamDestination().stream
        const fresh = ctx.createMediaStreamDestination().stream
        let retry, finals = 0
        function observe(event) {
          events.push(event)
          if (event !== point || retry) return
          if (action === 'destroy') recorder.destroy()
          else recorder.cancel()
          if (action === 'restart') retry = recorder.start(fresh)
        }
        recorder.on('state', e => observe(e.state))
        recorder.on('error', e => observe(e.code))
        recorder.on('update', s => { if (s.final) finals++ })
        let task
        if (point !== 'listening') {
          await recorder.start(stream)
          if (point === 'NO_INPUT') stream.getAudioTracks()[0].stop()
          task = recorder.stop()
        } else task = recorder.start()
        const outcome = await task.then(() => 'resolved', e => e.code)
        if (retry) await retry
        const result = {point,action,outcome,events:[...events],finals}
        if (point === 'listening') result.owned = owned.readyState
        if (retry) result.complete = (await recorder.stop()).complete
        results.push(result)
        recorder.destroy()
        for (const input of [stream,fresh]) input.getTracks()[0].stop()
      }
    }
    await ctx.close()
    return results
  })
  for (const {point,action,outcome,events,finals,owned,complete} of results) {
    const expected = ['preparing','listening']
    if (point !== 'listening') expected.push(point)
    else assert.equal(owned,'ended')
    expected.push(action === 'destroy' ? 'destroyed' : 'idle')
    if (action === 'restart') {
      expected.push('preparing','listening')
      assert.equal(complete,true)
    }
    assert.equal(outcome,'CANCELLED')
    assert.equal(finals,0)
    assert.deepEqual(events,expected)
  }
}

export async function failureIsolation(page, host) {
  await page.goto(host + '/host.html')
  const results = await page.evaluate(async () => {
    const results = []
    for (const when of ['idle','error','destroy','after rejection']) {
      const m = Murmur.create({mode:'realtime',finishBudgetMs:0})
      await m.prepare()
      const events = []
      let original, replacement
      function replace() {
        off()
        m.on('error', e => {
          events.push('late ' + e.code)
          m.cancel()
        })
        replacement = m.stream({sampleRate:16000})
      }
      const off = m.on('error', e => {
        original = e
        events.push(e.code)
        if (when === 'error') replace()
        if (when === 'destroy') m.destroy()
      })
      m.on('state', ({state}) => {
        events.push(state)
        if (when === 'idle' && state === 'idle' && !replacement) replace()
      })
      const rejected = await m.transcribe(new Blob(['bad format'])).catch(e => e)
      if (when === 'after rejection') replace()
      const result = {when, code:rejected.code, same:original === rejected, events:[...events]}
      if (replacement) result.complete = await replacement.finish().then(s => s.complete, e => e.code)
      results.push(result)
      m.destroy()
    }
    return results
  })
  for (const {when,code,same,events,complete} of results) {
    assert.equal(code,'UNSUPPORTED_AUDIO')
    const expected = ['processing',code]
    if (when === 'destroy') expected.push('destroyed')
    else {
      if (when !== 'error') expected.push('idle')
      expected.push('processing')
      assert.equal(complete,true)
    }
    assert.equal(same,true)
    assert.deepEqual(events,expected)
  }
}
