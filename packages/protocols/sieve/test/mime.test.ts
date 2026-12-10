import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { compile, includedScripts, run, sendingCommands, SieveMessage } from '../src/index.ts'
import { parseMimeHeader } from '../src/mime.ts'
import { editedText } from './support.ts'

const raw = (text: string) => new SieveMessage(new TextEncoder().encode(text.replace(/\r?\n/g, '\r\n')))
const env = { from: 'sender@example.com', to: 'user@example.com' }

const MULTIPART = raw(
  [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: Report',
    'Date: Tue, 01 Dec 2026 10:00:00 +0000',
    'Message-ID: <m1@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="OUTER"',
    '',
    '--OUTER',
    'Content-Type: text/plain; charset="utf-8"',
    '',
    'Hello world from text part.',
    '--OUTER',
    'Content-Type: application/pdf; name="secret;file.pdf"',
    "Content-Disposition: attachment; filename*=UTF-8''report%202026.pdf",
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQ=',
    '--OUTER',
    'Content-Type: message/rfc822',
    '',
    'From: Inner <inner@nested.example>',
    'Subject: Forwarded',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Inner message body.',
    '--OUTER--',
    '',
  ].join('\n'),
)

async function exec(script: string, message = MULTIPART) {
  const c = compile(script)
  assert.equal(c.ok, true, c.ok ? '' : c.error.message)
  return run(c.script, { message, envelope: env })
}

describe('RFC 5703 MIME header parser', () => {
  it('parses comments, quoted semicolons, RFC 2231 continuations and extended params', () => {
    const h = parseMimeHeader(
      'application/pdf (a (nested) comment); name="a;\\"b\\".pdf"; filename*0*=utf-8\'\'hello%20; filename*1=world.pdf; extra*=iso-8859-1\'\'caf%E9; plain=val',
    )
    assert.equal(h.value, 'application/pdf')
    assert.equal(h.type, 'application')
    assert.equal(h.subtype, 'pdf')
    assert.equal(h.params.get('name'), 'a;"b".pdf')
    assert.equal(h.params.get('filename'), 'hello world.pdf')
    assert.equal(h.params.get('extra'), 'café')
    assert.equal(h.params.get('plain'), 'val')
  })

  it('handles headers without subtype, malformed segments, and unknown charsets', () => {
    const h = parseMimeHeader("attachment; badseg; x*abc=1; y*0=foo; y*1=bar; z*=no-such-charset''a%ZZb; q*=noquotes")
    assert.equal(h.type, 'attachment')
    assert.equal(h.subtype, null)
    assert.equal(h.params.get('y'), 'foobar')
    assert.equal(h.params.get('z'), 'a%ZZb')
    assert.equal(h.params.get('q'), 'noquotes')
  })
})

describe('RFC 5703 compiler checks', () => {
  const bad = (script: string, pattern: RegExp) => {
    const c = compile(script)
    assert.equal(c.ok, false)
    assert.match(c.error.message, pattern)
  }

  it('enforces require and tag rules', () => {
    bad('foreverypart { keep; }', /needs require "foreverypart"/)
    bad('require "foreverypart"; foreverypart;', /needs a block/)
    bad('require "foreverypart"; break;', /must be inside foreverypart/)
    bad('require "foreverypart"; foreverypart :name "a" { break :name "b"; }', /unknown foreverypart name/)
    bad('require "mime"; if header :anychild "Content-Type" "text/plain" { keep; }', /:anychild needs :mime/)
    bad('require "mime"; if header :type "Content-Type" "text" { keep; }', /:type needs :mime/)
    bad('require "mime"; if exists :anychild "Content-Disposition" { keep; }', /:anychild needs :mime/)
    bad('require "mime"; if address :anychild "From" "a@b" { keep; }', /:anychild needs :mime/)
    bad('require "mime"; if header :mime :type :subtype "Content-Type" "text" { keep; }', /cannot be combined/)
    bad('require ["foreverypart", "extracttext"]; foreverypart { extracttext "x"; }', /needs require "variables"/)
    bad('require ["variables", "extracttext"]; extracttext "x";', /must be inside foreverypart/)
    bad(
      'require ["foreverypart", "variables", "extracttext"]; foreverypart { extracttext "1bad"; }',
      /bad variable name/,
    )
  })

  it('traverses foreverypart in sendingCommands and includedScripts', () => {
    const c = compile(`
      require ["foreverypart", "include", "mime"];
      foreverypart {
        if header :mime :type "Content-Type" "application" {
          include "notify-admin";
          redirect "sec@example.com";
        }
      }
    `)
    assert.equal(c.ok, true)
    assert.deepEqual(
      sendingCommands(c.script).map((u) => u.command),
      ['redirect'],
    )
    assert.deepEqual(
      includedScripts(c.script).map((u) => u.name),
      ['notify-admin'],
    )
  })
})

describe('RFC 5703 mime tests and foreverypart execution', () => {
  it('tests header :mime :type, :subtype, :contenttype, :param, :anychild and plain value', async () => {
    const r = await exec(`
      require ["mime", "fileinto", "copy"];
      if header :mime :anychild :type "Content-Type" "application" { fileinto :copy "has-app"; }
      if header :mime :anychild :subtype "Content-Type" "pdf" { fileinto :copy "has-pdf"; }
      if header :mime :anychild :contenttype "Content-Type" "application/pdf" { fileinto :copy "has-ct"; }
      if header :mime :anychild :param "filename" :matches "Content-Disposition" "*.pdf" { fileinto :copy "has-fn"; }
      if header :mime :anychild :param "name" "Content-Type" "secret;file.pdf" { fileinto :copy "has-name"; }
      if header :mime :anychild :contains "Content-Transfer-Encoding" "base64" { fileinto :copy "has-b64"; }
      if header :mime :type "Content-Type" "multipart" { fileinto :copy "outer-multi"; }
      if header :mime :subtype "Content-Disposition" "attachment" { fileinto :copy "no-sub"; }
    `)
    assert.equal(r.error, null)
    const boxes = r.actions.filter((a) => a.action === 'fileinto').map((a) => a.mailbox)
    assert.deepEqual(boxes, ['has-app', 'has-pdf', 'has-ct', 'has-fn', 'has-name', 'has-b64', 'outer-multi'])
  })

  it('tests exists :mime and address :mime with :anychild', async () => {
    const r = await exec(`
      require ["mime", "fileinto", "copy"];
      if exists :mime :anychild ["Content-Disposition", "Content-Transfer-Encoding"] { fileinto :copy "has-disp"; }
      if exists :mime "Content-Disposition" { fileinto :copy "root-disp"; }
      if address :mime :anychild :domain "From" "nested.example" { fileinto :copy "nested-from"; }
      if address :mime :domain "From" "nested.example" { fileinto :copy "root-from"; }
    `)
    assert.equal(r.error, null)
    const boxes = r.actions.filter((a) => a.action === 'fileinto').map((a) => a.mailbox)
    assert.deepEqual(boxes, ['has-disp', 'nested-from'])
  })

  it('iterates with foreverypart, nested loops, named break, and extracttext', async () => {
    const r = await exec(`
      require ["foreverypart", "mime", "variables", "extracttext", "fileinto", "copy"];
      set "found" "";
      foreverypart :name "outer" {
        if header :mime :contenttype "Content-Type" "text/plain" {
          extracttext :first 5 "snippet";
          fileinto :copy "snippet-\${snippet}";
          break :name "outer";
        }
      }
      foreverypart :name "top" {
        if header :mime :contenttype "Content-Type" "message/rfc822" {
          foreverypart :name "inner" {
            extracttext "inner_body";
            if string :contains "\${inner_body}" "Inner message" {
              fileinto :copy "found-inner";
              break :name "top";
            }
          }
        }
      }
      foreverypart {
        if header :mime :type "Content-Type" "application" {
          extracttext "bin";
          if string :is "\${bin}" "" { fileinto :copy "bin-empty"; }
          break;
        }
      }
    `)
    assert.equal(r.error, null)
    const boxes = r.actions.filter((a) => a.action === 'fileinto').map((a) => a.mailbox)
    assert.deepEqual(boxes, ['snippet-Hello', 'found-inner', 'bin-empty'])
  })

  it('replaces a single MIME part inside foreverypart (plain and :mime)', async () => {
    const r = await exec(`
      require ["foreverypart", "mime", "replace"];
      foreverypart {
        if header :mime :contenttype "Content-Type" "application/pdf" {
          replace "Attachment stripped.";
        }
      }
    `)
    assert.equal(r.error, null)
    const out = await editedText(r)
    assert.ok(out.includes('Attachment stripped.'))
    assert.ok(!out.includes('JVBERi0xLjQ='))
    assert.ok(out.includes('Hello world from text part.'))
    assert.ok(out.includes('Inner message body.'))

    const rMime = await exec(`
      require ["foreverypart", "mime", "replace"];
      foreverypart {
        if header :mime :contenttype "Content-Type" "application/pdf" {
          replace :mime text:
Content-Type: text/html; charset=utf-8

<b>Removed</b>
.
;
        }
      }
    `)
    assert.equal(rMime.error, null)
    const outMime = await editedText(rMime)
    assert.ok(outMime.includes('Content-Type: text/html; charset=utf-8\r\n\r\n<b>Removed</b>'))
  })

  it('replaces the entire message outside foreverypart with :subject and :from', async () => {
    const r = await exec(`
      require "replace";
      replace :subject "Sanitised" :from "postmaster@example.com" "Body replaced.";
    `)
    assert.equal(r.error, null)
    const out = await editedText(r)
    assert.ok(out.includes('From: postmaster@example.com\r\n'))
    assert.ok(out.includes('Subject: Sanitised\r\n'))
    assert.ok(out.includes('Content-Type: text/plain; charset=utf-8\r\n\r\nBody replaced.'))
    assert.ok(!out.includes('multipart/mixed'))

    const rMime = await exec(`
      require "replace";
      replace :mime text:
Content-Type: text/html

<p>Hi</p>
.
;
    `)
    assert.equal(rMime.error, null)
    const outMime = await editedText(rMime)
    assert.ok(outMime.includes('Content-Type: text/html\r\n\r\n<p>Hi</p>'))
  })

  it('encloses the message (last enclose wins) and composes with editheader/replace', async () => {
    const r = await exec(`
      require ["enclose", "editheader", "foreverypart", "mime", "replace"];
      addheader "X-Scanned" "yes";
      foreverypart {
        if header :mime :contenttype "Content-Type" "application/pdf" {
          replace "PDF removed.";
        }
      }
      enclose :subject "First" "Ignored";
      enclose :subject "Warning: modified" :headers ["X-Warning: stripped", "Bad Header", "X-Bad: a\nb"] "See attached.";
    `)
    assert.equal(r.error, null)
    const out = await editedText(r)
    assert.ok(out.includes('Subject: Warning: modified\r\n'))
    assert.ok(out.includes('X-Warning: stripped\r\n'))
    assert.ok(!out.includes('X-Bad:'))
    assert.ok(out.includes('Content-Type: multipart/mixed; boundary="=_haraka_enclose_'))
    assert.ok(out.includes('See attached.'))
    assert.ok(out.includes('Content-Type: message/rfc822\r\n\r\n'))
    assert.ok(out.includes('X-Scanned: yes\r\n'))
    assert.ok(out.includes('PDF removed.'))
    assert.ok(!out.includes('JVBERi0xLjQ='))

    // a nested part replacement superseded by its enclosing one
    const rOverlap = await exec(`
      require ["foreverypart", "mime", "replace"];
      foreverypart {
        if header :mime :contenttype "Content-Type" "message/rfc822" {
          replace "Embedded message removed.";
        }
        if header :mime :contenttype "Content-Type" "text/plain" {
          replace "Text replaced.";
        }
      }
    `)
    assert.equal(rOverlap.error, null)
    const outOverlap = await editedText(rOverlap)
    assert.ok(outOverlap.includes('Embedded message removed.'))
    assert.ok(outOverlap.includes('Text replaced.'))
    assert.ok(!outOverlap.includes('Inner message body.'))
  })

  it('enclose generates a distinct outer Message-ID instead of duplicating the inner one (RFC 5703 §6)', async () => {
    const c = compile('require "enclose"; enclose "See attached.";')
    assert.equal(c.ok, true)
    const r = await run(c.script, {
      message: MULTIPART,
      envelope: env,
      environment: { host: 'mail.example.com' },
    })
    assert.equal(r.error, null)
    const out = await editedText(r)
    const outerHeaders = out.slice(0, out.indexOf('\r\n\r\n'))
    const innerStart = out.indexOf('Content-Type: message/rfc822\r\n\r\n')
    assert.ok(innerStart > 0)
    const innerHeaders = out.slice(innerStart, out.indexOf('\r\n\r\n', innerStart + 32))
    const outerId = /^Message-ID:\s*(.+)$/im.exec(outerHeaders)?.[1]?.trim()
    const innerId = /^Message-ID:\s*(.+)$/im.exec(innerHeaders)?.[1]?.trim()
    assert.equal(innerId, '<m1@example.com>')
    assert.ok(outerId && /^<[0-9a-f]+@mail\.example\.com>$/.test(outerId), `unexpected outer Message-ID: ${outerId}`)
    assert.notEqual(outerId, innerId)

    // Explicit :headers Message-ID is kept without adding a second one
    const c2 = compile('require "enclose"; enclose :headers ["Message-ID: <custom@example.com>"] "Wrapped.";')
    assert.equal(c2.ok, true)
    const r2 = await run(c2.script, { message: MULTIPART, envelope: env })
    const out2 = await editedText(r2)
    const outer2 = out2.slice(0, out2.indexOf('\r\n\r\n'))
    assert.deepEqual(outer2.match(/^Message-ID:/gim), ['Message-ID:'])
    assert.ok(outer2.includes('Message-ID: <custom@example.com>'))
  })
})
