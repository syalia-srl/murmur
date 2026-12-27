import { failureIsolation, captureReentry, fileCancellation, startup, lifecycle, earlyStop, recovery, replay } from './lifecycle.mjs'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { chromium, firefox, webkit } from 'playwright'

const work = mkdtempSync(join(tmpdir(), 'murmur-'))
const tmp = join(work,'host')
const engines = { chromium, firefox, webkit }
const run = (tool, args, input) => execFileSync(tool, args, { input, stdio: ['pipe','pipe','pipe'] })
const en = 'The house has a red door and two big windows. Good morning everybody.'
const es = 'Buenos días. Esta es una prueba de reconocimiento de voz en español. Muchas gracias.'
const servers = []
const faults = []
let corrupt = false
const observed = new Set()

async function serve(root) {
  const server = createServer({key: readFileSync(join(work,'key')), cert: readFileSync(join(work,'cert'))},
    (req, res) => {
      const file = req.url.slice(1)
      observed.add(file)
      const path = join(root, file)
      if (req.method !== 'GET' || !/^[\w./-]+$/.test(file) || file.includes('..') ||
          !existsSync(path) || !statSync(path).isFile()) {
        if (file !== 'favicon.ico') faults.push(req.method + ' ' + file)
        res.writeHead(404).end()
        return
      }
      const mime = {js:'text/javascript',html:'text/html',wasm:'application/wasm'}
      res.setHeader('Access-Control-Allow-Origin','*')
      if (file === 'restricted.html') res.setHeader('Content-Security-Policy',
        "worker-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'")
      res.setHeader('Content-Type', mime[file.split('.').at(-1)] || 'application/octet-stream')
      if (corrupt && file.endsWith('.tzf.gz')) return res.end('bad data')
      res.setHeader('Content-Length', statSync(path).size)
      createReadStream(path).pipe(res)
    })
  servers.push(server)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return 'https://127.0.0.1:' + server.address().port
}

async function check(name, host, assets) {
  const browser = await engines[name].launch(name === 'chromium' ? {
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-fake-ui-for-media-stream','--use-fake-device-for-media-stream',
      '--use-file-for-fake-audio-capture=' + join(tmp,'en.wav')]
  } : {})
  try {
    async function fresh(offline = false) {
      const options = {ignoreHTTPSErrors:true, serviceWorkers:'block',
        reducedMotion:'reduce', viewport:{width:390,height:844}}
      // Ephemeral WebKit loses CacheStorage entries on reload. Playwright
      // creates a new empty profile for this trial and removes it on close.
      const context = offline && name === 'webkit'
        ? await webkit.launchPersistentContext('', options)
        : await browser.newContext(options)
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        if (!offline && url.origin === 'https://syalia.com' && route.request().method() === 'GET' &&
            url.pathname.startsWith('/murmur/v0.1.0/')) {
          const file = url.pathname.slice('/murmur/'.length)
          observed.add(file)
          return route.fulfill({ path:join('dist', file), headers:{'Access-Control-Allow-Origin':'*'} })
        }
        if ((url.origin === host || (!offline && url.origin === assets)) && route.request().method() === 'GET') return route.continue()
        faults.push(url.origin)
        return route.abort()
      })
      const page = await context.newPage()
      page.on('pageerror', error => faults.push(error.message))
      page.setDefaultTimeout(60000)
      return page
    }
    const isolation = await fresh()
    await failureIsolation(isolation, host)
    console.log(name, 'passed terminal error isolation and replacement checks.')
    await isolation.context().close()
    if (name === 'chromium') {
      const reentry = await fresh()
      await captureReentry(reentry, host)
      console.log(name, 'passed listening, input-loss and finishing callback checks.')
      await reentry.context().close()
    }
    const files = await fresh()
    await fileCancellation(files, host)
    console.log(name, 'passed synchronous and pending file cancellation checks.')
    await files.context().close()
    const starting = await fresh()
    await startup(starting, host)
    console.log(name, "passed reentrant preparation and worklet startup checks.")
    await starting.context().close()
    for (const first of ['permission','wasm']) {
      const pending = await fresh()
      const outcome = await earlyStop(pending, host, first)
      await pending.context().close()
      assert.deepEqual(outcome, {outcome:'CANCELLED',states:['preparing','finishing','idle'],
        early:first === 'permission' ? 'ended':'live',track:'ended',complete:false,seconds:0})
    }
    for (const amplitude of ['0.4','0.99']) {
      const playback = await fresh()
      await replay(playback, assets, join(tmp, amplitude+'.wav'))
      await playback.context().close()
    }
    const errors = await fresh()
    await recovery(errors, host)
    await errors.context().close()
    console.log(name, 'passed replay, storage and codec recovery, and both pending Stop orders.')
    const probe = await fresh()
    await lifecycle(probe, host)
    console.log(name, 'passed the recording and track lifecycle checks.')
    await probe.context().close()
    const demo = await fresh()
    await demo.goto(host + '/murmur/help.html')
    assert(await demo.locator('#options').count())
    assert.equal(await demo.evaluate(() => typeof globalThis.Murmur), 'undefined')
    assert.equal(await demo.evaluate(() => performance.getEntriesByType('resource')
      .filter(e => /workers|models|wasm/.test(e.name)).length), 0)
    let releaseModel
    const held = new Promise(resolve => { releaseModel = resolve })
    const model = '**/models/en-es-it-pt.tzf.gz'
    await demo.route(model, async route => {
      await held
      await route.fulfill({body:'corrupt model'})
    }, {times:1})
    const request = demo.waitForRequest(model)
    await demo.goto(assets + '/index.html')
    await request
    for (const id of ['run','file','replay']) assert(await demo.isDisabled('#' + id))
    releaseModel()
    await demo.waitForSelector('#retry:visible')
    assert.match(await demo.innerText('#modelStatus'), /INTEGRITY_FAILED/)
    for (const id of ['run','file','replay']) assert(await demo.isDisabled('#' + id))
    await demo.click('#retry')
    await demo.waitForSelector('#file:enabled')
    assert(await demo.isEnabled('#run'))
    assert(await demo.isDisabled('#replay'))
    assert(await demo.evaluate(() => {
      const byId = id => document.getElementById(id)
      return byId('demoSource').textContent === document.scripts[document.scripts.length - 1].textContent &&
        byId('helpers').textContent === byId('examples').textContent &&
        byId('sdkUrl').href === document.querySelector('script[src]').src
    }))
    await demo.locator('#demoCode > summary').click()
    assert.match(await demo.innerText('#demoSource'), /await mic.prepare\(\)/)
    assert.match(await demo.innerText('#sample'), /meeting/)
    for (const width of [390,850]) {
      await demo.setViewportSize({width,height:844})
      assert(await demo.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      assert.deepEqual(await demo.locator('a:visible').evaluateAll(nodes =>
        nodes.filter(a => a.getBoundingClientRect().height < 44).map(a => a.textContent)), [])
    }
    await demo.evaluate(() => Object.defineProperty(navigator,'clipboard',{value:{
      writeText:async () => { throw new DOMException('Denied','NotAllowedError') }
    }}))
    await demo.focus('#copy')
    await demo.keyboard.press('Enter')
    assert(await demo.evaluate(() => getSelection().toString() === document.querySelector('#snippet').textContent))
    await demo.evaluate(() => { document.querySelector('#host').closest('details').open = true })
    for (const field of ['models','wasm','workers']) {
      await demo.fill('#' + field,'/voice/' + field)
      assert(await demo.isDisabled('#copy'))
      assert.match(await demo.innerText('#invalid'), /slash/)
      await demo.fill('#' + field,'')
    }
    const example = async (type,mode,delivery,destination) => {
      await demo.selectOption('#host',delivery)
      await demo.selectOption('#mode',mode)
      await demo.locator('#sources [data-type=' + type + ']').click()
      const html = await demo.locator('#snippet').textContent()
      assert(html.includes(delivery === 'local' ? './murmur/murmur.js'
        : 'https://syalia.com/murmur/v0.1.0/murmur.js'))
      writeFileSync(join(tmp,destination+'.html'), html)
    }
    await example('file','polish','cdn','cross')
    await example('media','background','cdn','cross-stream')
    await demo.fill('#workers','./murmur/workers/')
    await example('media','instant','local','restricted')
    await demo.fill('#workers','')
    for (const type of ['pcm','file','media','mic']) {
      await example(type,type === 'pcm' ? 'periodic' : 'instant','local',type)
    }
    await demo.selectOption('#mode','polish')
    await demo.waitForSelector('#file:enabled')
    await demo.setInputFiles('#file',join(tmp,'en.wav'))
    await demo.waitForFunction(() => document.querySelector('#editor').value.length > 0)
    await demo.fill('#editor','A manual edit.')
    await demo.waitForFunction(() => /"final": true/.test(document.querySelector('#event').textContent))
    const result = JSON.parse(await demo.locator('#event').textContent())
    assert(result.complete && result.words.length && result.coverage > 0)
    assert.equal(await demo.inputValue('#editor'), 'A manual edit.')
    assert(await demo.evaluate(() => document.activeElement === document.querySelector('#editor')))
    await demo.evaluate(() => Object.defineProperty(navigator,'mediaDevices',{value:{
      getUserMedia:async () => { throw new DOMException('Denied','NotAllowedError') }
    }}))
    await demo.click('#run')
    await demo.waitForFunction(() => document.querySelector('#status').textContent.includes('PERMISSION_DENIED'))
    assert(await demo.isEnabled('#run'))
    await demo.context().close()
    console.log(name, 'passed the guide, layout, export, editing and permission checks.')

    const page = await fresh(true)
    await page.goto(host + '/file.html')
    const transcribe = async () => {
      for (const lang of ['en','es']) {
        await page.setInputFiles('#audio',join(tmp,lang+'.wav'))
        await page.waitForFunction(() => !document.querySelector('#audio').disabled)
        const value = await page.inputValue('#output')
        assert.match(value,lang === 'en' ? /house|windows/i : /días|español/i)
      }
    }
    await transcribe()
    await page.reload()
    const cached = await page.evaluate(async () => {
      const hits = new Set()
      mic.on('progress', e => hits.add(e.cached))
      await mic.prepare()
      return [...hits]
    })
    assert.deepEqual(cached, [true])
    await transcribe()
    await page.goto(host + '/pcm.html')
    const report = await page.evaluate(async () => {
      const ac = new AudioContext()
      const buffer = await ac.decodeAudioData(await (await fetch('en.wav')).arrayBuffer())
      const pcm = buffer.getChannelData(0)
      const results = []
      const sample = await read([pcm],buffer.sampleRate)
      if (!sample.complete || !sample.words.length) throw Error('The PCM example lost speech.')
      mic.destroy()
      for (const strategy of ['instant','background','polish','periodic']) {
        const r = Murmur.create({languages:['en'],recognition:{strategy}})
        await r.prepare()
        let prefix = '', last, count = 0, invalid = false, refined = false
        r.on('update', s => {
          invalid ||= !s.confirmed.startsWith(prefix) || s.text !== s.confirmed+s.refined+s.draft
          refined ||= !!s.refined
          prefix = s.confirmed
          last = s
          if (s.final) count++
        })
        const input = r.stream({sampleRate:buffer.sampleRate})
        await input.push(pcm)
        const s = await input.finish()
        if (invalid || last !== s || count !== 1 || !s.complete || s.strategy !== strategy ||
            !s.words.length || s.words.some(w => !(w.start >= 0 && w.end >= w.start && w.end <= s.processedSeconds)))
          throw Error('The browser failed the ' + strategy + ' contract.')
        if (s.coverage > 1 || (strategy === 'instant' && s.coverage !== 0) ||
            (strategy === 'periodic' && (!refined || !s.coverage)))
          throw Error('The review interval or provisional state is incorrect.')
        results.push([s.strategy,s.words.length,s.coverage])
        r.destroy()
      }
      await ac.close()
      return results
    })
    console.log(name, report)
    async function checkStream(page, variant) {
      await page.goto(host + '/' + variant + '.html')
      assert(await page.evaluate(async () => {
        await mic.prepare()
        const ac = new AudioContext()
        const stream = ac.createMediaStreamDestination().stream
        const stop = await listen(stream)
        await stop()
        const track = stream.getTracks()[0]
        const live = track.readyState === 'live'
        track.stop()
        await ac.close()
        return live
      }))
    }
    await checkStream(page, 'media')
    await checkStream(page, 'restricted')
    if (name === 'chromium') {
      await page.goto(host + '/mic.html')
      await page.click('#start')
      await page.waitForFunction(() => document.querySelector('#output').value.length > 0)
      await page.click('#stop')
      await page.waitForFunction(() => !document.querySelector('#start').disabled)
    }
    await page.context().close()
    const streamHost = await fresh()
    await checkStream(streamHost, 'cross-stream')
    await streamHost.context().close()
    const cross = await fresh()
    await cross.goto(host + '/cross.html')
    await cross.setInputFiles('#audio',join(tmp,'es.wav'))
    await cross.waitForFunction(() => !document.querySelector('#audio').disabled)
    assert.match(await cross.inputValue('#output'), /días|español/i)
    await cross.context().close()
    console.log(name, 'passed the restricted policy and CDN checks.')
    const broken = await fresh()
    corrupt = true
    await broken.goto(host + '/file.html')
    assert.equal(await broken.evaluate(() => mic.prepare().catch(e => e.code)), 'INTEGRITY_FAILED')
    corrupt = false
    assert.deepEqual(faults,[])
  } finally { await browser.close() }
}

try {
  run('python3',['-m','zipfile','-e','dist/murmur-offline-v0.1.0.zip',tmp])
  run('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost',
    '-keyout',join(work,'key'),'-out',join(work,'cert')])
  run('ffmpeg',['-loglevel','error','-f','lavfi','-i',`flite=text='${en}':voice=slt`,'-ar','16000',join(tmp,'en.wav')])
  run('ffmpeg',['-loglevel','error','-i','-','-ar','16000',join(tmp,'es.wav')],
    run('espeak-ng',['-s','150','-v','es-la','--stdout',es]))
  for (const amplitude of ['0.4','0.99']) {
    run('ffmpeg',['-loglevel','error','-f','lavfi','-i',
      `aevalsrc=${amplitude}*sgn(sin(2*PI*500*t)):s=8000:d=0.4`,
      '-c:a','pcm_s16le',join(tmp,amplitude+'.wav')])
  }
  run('ffmpeg',['-loglevel','error','-f','lavfi','-i','sine=frequency=500:sample_rate=16000:duration=0.25',join(tmp,'short.wav')])
  writeFileSync(join(tmp,'host.html'),readFileSync('dist/host.html'))
  const host = await serve(tmp), assets = await serve('dist')
  for (const name of (process.env.BROWSERS || 'chromium,firefox,webkit').split(',')) await check(name,host,assets)
  console.log('The browser suite passed with', observed.size, 'local paths and',faults.length,'unexpected requests.')
} finally {
  for (const server of servers) server.close()
  rmSync(work,{recursive:true,force:true})
}
