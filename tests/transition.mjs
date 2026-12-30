// Align each reference word to separate deleted onsets from substitutions.
export function transitions(spans, text) {
  const tokens = s => s.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
  const parts = spans.map(tokens), a = parts.flat(), b = tokens(text)
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => i + j))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(
      d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + Number(a[i - 1] !== b[j - 1]))
  }
  const deleted = new Set()
  let i = a.length, j = b.length
  while (i || j) {
    if (i && j && d[i][j] === d[i-1][j-1] + Number(a[i-1] !== b[j-1])) {
      i--
      j--
    } else if (i && d[i][j] === d[i-1][j] + 1) deleted.add(--i)
    else j--
  }
  let offset = parts[0]?.length
  return parts.slice(1).map(words => {
    const onset = words.slice(0, 3)
    const lost = onset.filter((_, n) => deleted.has(offset + n)).length
    offset += words.length
    return { words:onset.length, deleted:lost }
  })
}
