import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, describe, test } from 'node:test'
import type { Server } from 'haraka'
import { loadCatalogs } from 'haraka/i18n'
import { queueStoreRef } from 'haraka/queue'
import { createServer } from 'haraka-suite'
import { passwordNotice } from '../../src/auth/notice.ts'
import { decodeEncodedWords, decodeQuotedPrintable, isSevenBit, parse } from '../mail-builder/support.ts'

const me = 'mail.example.test'
const date = new Date(Date.UTC(2026, 11, 24, 15, 30, 5))
const base = { me, to: 'elodie@example.test', login: 'élodie@example.test', date, messageId: `<password.1@${me}>` }

const bodyOf = (raw: Uint8Array) => {
  const part = parse(raw)
  const body = part.body.toString('latin1')
  return part.header('Content-Transfer-Encoding') === 'quoted-printable'
    ? decodeQuotedPrintable(body.replace(/\r\n$/, '')).toString()
    : body
}

describe('the password notice', () => {
  before(() => loadCatalogs('fr-CA', ['password-notice']))

  test('in French: Subject, sender name, body, date in UTC and Content-Language', () => {
    const raw = passwordNotice({ ...base, appPasswordsRevoked: true, locale: 'fr-CA' })
    const head = parse(raw)
    assert.equal(
      decodeEncodedWords(head.header('Subject') ?? ''),
      '[mail.example.test] Votre mot de passe a été modifié',
    )
    assert.equal(head.header('From'), '"Haraka sur mail.example.test" <MAILER-DAEMON@mail.example.test>')
    assert.equal(head.header('Content-Language'), 'fr-CA')
    assert.ok(isSevenBit(Buffer.from(raw).toString('latin1').split('\r\n\r\n')[0] as string))
    assert.equal(
      bodyOf(raw),
      [
        `Le mot de passe du compte élodie@example.test sur mail.example.test a été modifié le 24 décembre 2026 à 15 h 30 UTC.`,
        '',
        'Les sessions Web et les applications de courriel connectées avec l’ancien mot de passe ont été déconnectées. Les clés d’accès permettent toujours de se connecter.',
        'Les mots de passe d’application ont été révoqués.',
        '',
        'Si vous ne vous attendiez pas à ce changement, avertissez sans tarder l’administration du serveur.',
      ].join('\r\n'),
    )
  })

  test('in French, kept app passwords have their own sentence', () => {
    const raw = passwordNotice({ ...base, appPasswordsRevoked: false, locale: 'fr-CA' })
    assert.match(bodyOf(raw), /\r\nLes mots de passe d’application n’ont pas été révoqués\.\r\n/)
  })

  test('in English: the date is written for UTC, in English', () => {
    const raw = passwordNotice({ ...base, appPasswordsRevoked: false, locale: 'en' })
    assert.equal(parse(raw).header('Content-Language'), 'en')
    assert.match(bodyOf(raw), /^The password of .* was changed on December 24, 2026 at 3:30 PM UTC\./)
  })
})

describe('the language of the notice a reset sends', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-notice-lang-'))
  let server: Server
  let base: string
  const call = async (bearer: string | null, method: string, p: string, body?: unknown) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const t = await res.text()
    return { status: res.status, body: t ? JSON.parse(t) : null }
  }
  const noticeTo = async (bearer: string, name: string) => {
    const created = await call(bearer, 'POST', '/api/v1/directory/principals', {
      name,
      emails: [name],
      password: 'first-password-1',
    })
    assert.equal(created.status, 201)
    const reset = await call(bearer, 'PUT', `/api/v1/directory/principals/${created.body.id}/password`, {
      password: 'second-password-2',
    })
    assert.equal(reset.status, 204)
    const queue = server.services.get(queueStoreRef)
    const { items } = await queue.list({}, { limit: 100 })
    for (const item of items) {
      const raw = await text(await queue.body(item.id))
      if (item.rcpts.some((r) => r.address.address === name)) return raw
    }
    throw new Error(`no notice for ${name}`)
  }

  before(async () => {
    server = await createServer({
      config: {
        services: ['auth'],
        me,
        i18n: { main: { language: 'fr-CA' } },
        http: { main: { host: '127.0.0.1', port: 0 } },
        queue: { main: { dir: path.join(tmp, 'queue'), fsync: false } },
        auth: {
          main: { scrypt_cost: 10, scram_iterations: 4096 },
          directory: { path: path.join(tmp, 'directory.sqlite') },
          bootstrap: { operator: 'root@example.test', password: 'root-password-1' },
        },
      },
      log: { sinks: [{ format: 'json', write: () => {} }] },
    })
    await server.listen()
    base = `http://127.0.0.1:${server.http?.port}`
  })
  after(async () => {
    await server?.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  test('the server default applies, and a domain’s own language beats it', async () => {
    const res = await call(null, 'POST', '/auth/token', { username: 'root@example.test', password: 'root-password-1' })
    const root = res.body.access_token as string
    assert.equal((await call(root, 'PUT', '/api/v1/directory/domains/fr.test', {})).status, 200)
    assert.equal((await call(root, 'PUT', '/api/v1/directory/domains/en.test', { language: 'en' })).status, 200)
    const french = await noticeTo(root, 'alice@fr.test')
    assert.match(french, /^Content-Language: fr-CA\r$/m)
    assert.match(decodeEncodedWords(french), /^Subject: \[mail\.example\.test\] Votre mot de passe a été modifié\r$/m)
    const english = await noticeTo(root, 'bob@en.test')
    assert.match(english, /^Content-Language: en\r$/m)
    assert.match(english, /^Subject: \[mail\.example\.test\] Your password was changed\r$/m)
  })
})
