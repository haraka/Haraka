// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compile, run, SieveMessage } from '../src/index.ts'

const raw = (text: string) => new SieveMessage(new TextEncoder().encode(text.replace(/\r?\n/g, '\r\n')))
const env = { from: 'sender@example.com', to: 'user@example.com' }

function wideMultipart(parts: number): SieveMessage {
  const chunks = [
    'From: a@example.com',
    'Subject: wide',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="W"',
    '',
  ]
  for (let i = 0; i < parts; i++) {
    chunks.push('--W', 'Content-Type: text/plain', '', `p${i}`)
  }
  chunks.push('--W--', '')
  return raw(chunks.join('\r\n'))
}

describe('Sieve security hardening', () => {
  it('bounds variable interpolation expansion against memory amplification', async () => {
    const c = compile(
      [
        'require ["variables", "editheader"];',
        `set "a" "${'A'.repeat(1024)}";`,
        // 500 interpolations of a 1 KiB variable = 512 KiB in one string (way past maxVariableLength)
        `addheader "X-Amp" "${'${a}'.repeat(500)}";`,
      ].join('\n'),
    )
    assert.equal(c.ok, true)
    if (!c.ok) return
    const res = await run(c.script, {
      message: raw('From: a@example.com\r\nSubject: hi\r\n\r\nbody'),
      envelope: env,
      limits: { maxVariableLength: 4096, maxStringLength: 8192 },
    })
    assert.ok(res.error, 'oversized variable interpolation must fail with runtime error')
    assert.match(res.error.message, /string|limit|large|length/i)
  })

  it('a windowed body :contains test takes more keys than fit on the call stack', async () => {
    const keys = Array.from({ length: 150_000 }, () => '"a"').join(',')
    const c = compile(`require "body";\nif body :raw :contains [${keys}] { discard; }`)
    assert.equal(c.ok, true)
    if (!c.ok) return
    const res = await run(c.script, {
      message: raw(`From: a@example.com\r\n\r\n${'x'.repeat(64)}`),
      envelope: env,
      limits: { maxSteps: Number.MAX_SAFE_INTEGER, maxBodyValue: 16 },
    })
    assert.equal(res.error, null)
  })

  it('counts every foreverypart iteration against maxSteps (stops empty loops)', async () => {
    const c = compile(['require ["foreverypart"];', 'foreverypart { }'].join('\n'))
    assert.equal(c.ok, true)
    if (!c.ok) return
    const res = await run(c.script, {
      message: wideMultipart(40),
      envelope: env,
      limits: { maxSteps: 10 },
    })
    assert.ok(res.error, 'empty foreverypart over many parts must hit maxSteps')
    assert.match(res.error.message, /instruction limit/i)
  })

  it('bounds total edited message expansion from repeated replace actions', async () => {
    const c = compile(
      [
        'require ["foreverypart", "replace", "variables"];',
        `set "big" "${'X'.repeat(2048)}";`,
        'foreverypart { replace "${big}"; }',
      ].join('\n'),
    )
    assert.equal(c.ok, true)
    if (!c.ok) return
    const res = await run(c.script, {
      message: wideMultipart(40),
      envelope: env,
      limits: { maxEditedBytes: 8192 },
    })
    assert.ok(res.error, 'excessive MIME replacement growth must fail with runtime error')
    assert.match(res.error.message, /edited|size|limit/i)
  })

  it('bounds total addheader growth', async () => {
    const lines = ['require ["editheader", "variables"];', `set "v" "${'H'.repeat(500)}";`]
    for (let i = 0; i < 30; i++) lines.push(`addheader "X-H${i}" "\${v}";`)
    const c = compile(lines.join('\n'))
    assert.equal(c.ok, true)
    if (!c.ok) return
    const res = await run(c.script, {
      message: raw('From: a@example.com\r\nSubject: hi\r\n\r\nbody'),
      envelope: env,
      limits: { maxEditedBytes: 8192 },
    })
    assert.ok(res.error, 'excessive addheader growth must fail with runtime error')
    assert.match(res.error.message, /edited|size|limit/i)
  })
})
