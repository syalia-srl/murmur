const mid = w => (w.start + w.end) / 2
const norm = text => text.normalize().toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

// The nearest matching word anchors a cut. A pause falls back to the audio clock.
function joinAt(left, right, cut) {
  let best = Infinity, at = -1, next = -1
  for (let i = left.length - 1; i >= 0 && mid(left[i]) >= cut - 0.8; i--) {
    const key = norm(left[i].text)
    if (!key) continue
    for (let j = 0; j < right.length && mid(right[j]) <= cut + 0.8; j++) {
      const shift = Math.abs(mid(left[i]) - mid(right[j]))
      if (shift > 0.48 || key !== norm(right[j].text)) continue
      const cost = shift + Math.abs(mid(left[i]) - cut)
      if (cost < best) {
        best = cost
        at = i
        next = j
      }
    }
  }
  if (at >= 0) {
    const keep = Number(mid(left[at]) < cut)
    return left.slice(0, at + keep).concat(right.slice(next + keep))
  }
  return left.filter(w => mid(w) < cut).concat(right.filter(w => mid(w) >= cut))
}

const sentenceEnd = /[.,!?;:…]+$/u
const termKey = text => text.normalize().toLowerCase().replace(sentenceEnd, '')

function rulesFor(map) {
  return Object.entries(map).map(([phrase, text]) => ({
    keys: phrase.trim().split(/\s+/).map(termKey), text
  })).sort((a, b) => b.keys.length - a.keys.length)
}

function render(source, stable, reviewed, rules, complete) {
  const words = []
  const fields = { confirmed: '', refined: '', draft: '' }
  const keys = rules.length ? source.map(w => termKey(w.text)) : []
  for (let i = 0; i < source.length;) {
    let count = 1, text = source[i].text
    for (const rule of rules) {
      // A longer match can still appear after the last stable word.
      if (!complete && i < stable && i + rule.keys.length > stable &&
          rule.keys.slice(0, stable - i).every((key, j) => key === keys[i + j])) stable = i
      if (rule.keys.every((key, j) => key === keys[i + j])) {
        count = rule.keys.length
        const punctuation = source[i + count - 1].text.match(sentenceEnd)?.[0] || ''
        text = rule.text + (rule.text.endsWith(punctuation) ? '' : punctuation)
        break
      }
    }
    const last = i + count - 1
    const state = last < stable ? 'confirmed' : last < reviewed ? 'refined' : 'draft'
    fields[state] += (i ? ' ' : '') + text
    words.push({ text, start: source[i].start, end: source[last].end, state })
    i += count
  }
  return { ...fields, words, text: fields.confirmed + fields.refined + fields.draft }
}

class Transcript {
  constructor(rules) {
    this.rules = rules
    this.committed = []
    this.suffix = []
    this.head = []
    this.cut = 0
    this.covered = 0
    this.reviewEnd = 0
  }

  live(result) {
    this.committed.push(...result.committed)
    this.suffix = result.open.concat(result.tail)
    for (const { start, end } of result.reviewed || []) this.review(start, end)
  }

  review(start, end) {
    // The decoder moves the left edge forward only when it freezes words.
    this.covered += Math.max(0, end - Math.max(start, this.reviewEnd))
    this.reviewEnd = Math.max(this.reviewEnd, end)
  }

  correct(start, end, words, closingAuto) {
    this.review(start, end)
    const from = start / RATE, to = end / RATE
    // Context outside this window cannot compensate for missing speech inside it.
    const inside = w => mid(w) >= from && mid(w) < to
    const count = words.filter(inside).length
    const live = this.committed.concat(this.suffix).filter(inside)
    if (live.length >= 6 && count * 3 <= live.length &&
        mid(live.at(-1)) - mid(live[0]) >= 1) return false
    if (!count) return true
    const left = this.cut === from ? this.head : this.merged()
    this.head = from ? joinAt(left, words, from) : words
    // A bilingual pass can end at a pause and omit a separate final word.
    // The live worker has already drained, so the remaining words are known.
    if (closingAuto) {
      const last = words.at(-1)
      const extra = this.committed.filter(w => w.start > last.end)
      if (extra.length && extra[0].start >= last.end + 0.6 && norm(extra[0].text) !== norm(last.text)) {
        this.head = this.head.concat(extra)
      }
    }
    this.cut = to
    return true
  }

  merged() {
    const raw = this.committed.concat(this.suffix)
    return this.cut ? joinAt(this.head, raw, this.cut) : raw
  }

  // The next window can still change words near the overlap.
  batch(from, words, safeEnd, complete) {
    const source = from ? joinAt(this.head, words, from) : words
    let stable = source.length
    while (stable && mid(source[stable - 1]) >= safeEnd) stable--
    const result = render(source, stable, stable, this.rules, complete)
    return { ...result, words: result.words.filter(w => w.state === 'confirmed'),
      text: result.confirmed, draft: '', refined: '' }
  }

  snapshot(complete) {
    const source = this.merged()
    let stable = 0, reviewed = 0
    if (complete) stable = source.length
    else if (this.cut) {
      // Both neighboring joins can still move words in the overlap.
      while (stable < this.head.length && mid(this.head[stable]) < this.cut - 1.6) stable++
      while (reviewed < source.length && source[reviewed] === this.head[reviewed]) reviewed++
      stable = Math.min(stable, reviewed)
    }
    return render(source, stable, reviewed, this.rules, complete)
  }
}
