import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const score = runInNewContext(readFileSync('tests/score.js', 'utf8') + '\nscore')
test('The scorer distinguishes repeated target phrases and extra terms.', () => {
  const result = score('Día git hub git hub', 'día Git hub Docker Docker', ['Git Hub','git hub','Docker'])
  assert.equal(result.words, 5)
  assert.equal(result.wer, 2 / 5)
  assert.equal(result.recall, 0.5)
  assert.equal(result.inserted, 2)
  assert.equal(score('', 'one', []), null)
  assert.equal(score('one', 'one two three', []).wer, 2)
})
