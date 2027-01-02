import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkMail } from '../checker-mail.ts'
import { History } from '../history.ts'
import { nemesisBands, timelineSvg } from '../timeline.ts'

function run() {
  let t = 0
  const h = new History(() => (t += 100))
  h.complete(h.invoke('w1', 'send', { id: 'a<b' }), 'ok', { id: 'a<b' })
  h.event('nemesis', 'kill9')
  h.complete(h.invoke('w2', 'send', { id: 'c' }), 'info', { id: 'c' })
  h.event('nemesis', 'start')
  h.event('nemesis', 'pause')
  h.complete(h.invoke('w2', 'send', { id: 'd' }), 'fail', { id: 'd' })
  h.event('nemesis', 'resume')
  h.event('nemesis', 'kill9')
  h.complete(h.invoke('reader', 'final-read'), 'ok', { uidValidity: 1, uidNext: 1, highestModseq: 1, messages: [] })
  return h.ops
}

test('kills and pauses become bands that close at the next start or resume, or at the end', () => {
  const bands = nemesisBands(run())
  assert.deepEqual(
    bands.map((b) => b.kind),
    ['kill9', 'pause', 'kill9'],
  )
  assert.ok(bands.every((b) => b.to > b.from))
})

test('the svg marks lost mail in red and escapes ids', () => {
  const ops = run()
  const svg = timelineSvg(ops, checkMail(ops))
  assert.match(svg, /^<svg /)
  assert.match(svg, /#d11a2a/)
  assert.match(svg, /a&#60;b/)
  assert.equal(timelineSvg([], checkMail([])).includes('</svg>'), true)
})
