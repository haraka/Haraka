import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACME, actions, editedText, sieve } from './support.ts'

test('smoke', async () => {
  const src = `require ["fileinto", "variables", "editheader", "imap4flags"];
if header :matches "Subject" "I have * for *" { set "what" "\${1}"; fileinto "INBOX.\${what}"; }
addflag "\\\\Seen";
addheader "X-Test" "héllo";
if header :is "X-Caffeine" "" { discard; }
if header :contains "X-Caffeine" "" { keep; }
`
  assert.deepEqual(await actions(src), ['fileinto:INBOX.a present', 'keep[\\Seen]'])
  const r = await sieve(src, ACME)
  assert.match(await editedText(r), /^X-Test: =\?UTF-8\?B\?aMOpbGxv\?=\r\nDate/)
})
