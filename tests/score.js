'use strict'
function score(reference, actual, terms) {
  const tokens = s => s.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
  const a = tokens(reference), b = tokens(actual)
  if (!a.length) return null
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (const word of a) {
    const next = [row[0] + 1]
    b.forEach((value, i) => next.push(Math.min(next[i] + 1, row[i + 1] + 1,
      row[i] + Number(word !== value))))
    row = next
  }
  let targets = 0, matched = 0, inserted = 0
  for (const term of new Set(terms.map(s => tokens(s).join(' ')).filter(Boolean))) {
    const phrase = term.split(' ')
    function count(words) {
      let n = 0
      for (let i = 0; i <= words.length - phrase.length; i++) {
        if (phrase.every((w, j) => w === words[i + j])) {
          n++
          i += phrase.length - 1
        }
      }
      return n
    }
    const expected = count(a), observed = count(b)
    targets += expected
    matched += Math.min(expected, observed)
    inserted += Math.max(0, observed - expected)
  }
  return { edits: row.at(-1), words: a.length, wer: row.at(-1) / a.length,
    targets, matched, inserted, recall: targets ? matched / targets : null }
}
