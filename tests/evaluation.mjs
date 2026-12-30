import { chromium } from 'playwright'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import { transitions } from './transition.mjs'

const [, , directory, corpus, digest, engine, selection, speed] = process.argv
if (!['release', 'candidate', 'whistle'].includes(engine) || !['synthetic', 'human'].includes(corpus) ||
    !['smoke', 'holdout'].includes(selection) || !['paced', 'fast'].includes(speed)) {
  throw Error('Expected directory, corpus, SHA-256, engine, selection and playback speed.')
}
const score = runInNewContext(readFileSync('tests/score.js', 'utf8') + '\nscore')
const hash = data => createHash('sha256').update(data).digest('hex')
const root = resolve(directory)
const assets = engine === 'candidate' ? resolve('dist/murmur') :
  engine === 'release' ? join(root, 'release/murmur') : join(root, 'whistle')
const manifest = readFileSync(join(root, corpus, 'cases.json'))
if (hash(manifest) !== digest) throw Error('The frozen manifest changed.')
const cases = JSON.parse(manifest).filter(c => (c.name === 'smoke') === (selection === 'smoke'))
if (!cases.length) throw Error('No matching cases.')
const origin = 'http://127.0.0.1:39517'
const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH,
  args:['--disable-background-networking', '--disable-breakpad'] })
try {
  const cdp = await browser.newBrowserCDPSession()
  async function rss() {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
    let kib = 0
    for (const { id } of processInfo) {
      try {
        const status = readFileSync('/proc/' + id + '/status', 'utf8')
        kib += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0)
      } catch { /* The process exited or this host lacks procfs. */ }
    }
    return kib || null
  }
  const context = await browser.newContext({ serviceWorkers:'block' })
  const loaded = new Map()
  // Only runtime assets and the current PCM input exist in this isolated origin.
  let audio
  await context.route('**/*', route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname.slice(1)
    if (url.origin !== origin || req.method() !== 'GET') return route.abort()
    if (!path) return route.fulfill({ contentType:'text/html', body:'<!doctype html><textarea></textarea>' })
    if (path === 'take.raw') return route.fulfill({ body:audio, contentType:'application/octet-stream' })
    if (!/^(?:(?:workers|models|wasm|labels)\/)?[\w-]+(?:\.[\w-]+)+$/.test(path)) return route.abort()
    const body = readFileSync(join(assets, path))
    loaded.set(path, hash(body))
    return route.fulfill({ body, contentType:path.endsWith('.js') ? 'text/javascript' :
      path.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream' })
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', () => errors.push('browser'))
  await page.goto(origin)
  const before = await rss()
  const prepareMs = await page.evaluate(async whistle => {
    const start = performance.now()
    if (whistle) {
      const { Dictation } = await import('/dictation.js')
      window.failure = false
      window.rec = new Dictation({ prepare:async () => ({ base:location.origin + '/', keywords:[] }),
        onError:() => { window.failure = true } })
      await rec.recognition()
    } else {
      await new Promise((ok, fail) => {
        const tag = document.createElement('script')
        tag.onload = ok
        tag.onerror = fail
        tag.src = '/murmur.js'
        document.head.append(tag)
      })
      window.rec = Murmur.create({ mode:'realtime', languages:['es','en'] })
      await rec.prepare()
    }
    return performance.now() - start
  }, engine === 'whistle')
  for (const c of cases) {
    audio = readFileSync(join(root, corpus, c.name + '.raw'))
    if (hash(audio) !== c.sha256) throw Error('The frozen audio changed.')
    const result = await page.evaluate(async ({ whistle, paced }) => {
      const pcm = new Float32Array(await (await fetch('/take.raw')).arrayBuffer())
      const el = document.querySelector('textarea')
      el.value = ''
      let firstMs = null, push, finish, off
      const start = performance.now()
      const seen = text => { if (text.trim()) firstMs ??= performance.now() - start }
      if (whistle) {
        const listener = () => seen(el.value)
        el.addEventListener('input', listener)
        off = () => el.removeEventListener('input', listener)
        await rec.start({ el, key:null }, async accept => {
          push = accept
          return async () => {}
        })
        finish = async () => {
          await rec.finish(el)
          if (window.failure) throw Error('Whistle failed.')
          return { text:el.value }
        }
      } else {
        off = rec.on('update', snapshot => seen(snapshot.text))
        const input = rec.stream({ sampleRate:16000 })
        push = block => input.push(block)
        finish = () => input.finish()
      }
      for (let i = 0; i < pcm.length; i += 640) {
        const end = Math.min(i + 640, pcm.length)
        const wait = start + end / 16 - performance.now()
        if (paced && wait > 0) await new Promise(ok => setTimeout(ok, wait))
        await push(pcm.slice(i, end))
      }
      const stop = performance.now()
      const { text, complete, processedSeconds, coverage } = await finish()
      seen(text)
      off()
      const end = performance.now()
      return { text, complete, processedSeconds, coverage, firstMs,
        finishMs:end-stop, elapsedMs:end-start, seconds:pcm.length/16000 }
    }, { whistle:engine === 'whistle', paced:speed === 'paced' })
    if (errors.length) throw Error('Uncaught browser error.')
    const { text, ...timing } = result
    const after = await rss()
    console.log(JSON.stringify({ engine, browser:browser.version(), corpus, digest, speed, name:c.name,
      langs:c.langs, prepareMs, ...timing, rtf:speed === 'fast' ? timing.elapsedMs / (1000*timing.seconds) : null,
      endLagMs:speed === 'paced' ? timing.elapsedMs - 1000*timing.seconds : null,
      rssDeltaKiB:after && before ? after - before : null, score:score(c.spans.join(' '), text, c.terms),
      transitions:transitions(c.spans, text), silenceInsertion:!c.spans.length && !!text.trim(),
      runtime:hash(JSON.stringify([...loaded].sort())) }))
  }
} finally {
  await browser.close()
}
