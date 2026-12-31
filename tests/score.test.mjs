import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { transitions } from './transition.mjs'

test('Switch scoring separates omissions from substitutions and counts each boundary.', () => {
  const spans = ['open the file', 'muy buenos días equipo', 'good night']
  assert.deepEqual(transitions(spans, 'Open the file. Días equipo. Great night.'), [
    { words:3, deleted:2 }, { words:2, deleted:0 }
  ])
  assert.deepEqual(transitions([], ''), [])
  assert.deepEqual(transitions(['hola', 'hello world'], ''), [{ words:2, deleted:2 }])
})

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
