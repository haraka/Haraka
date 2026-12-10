import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { parseXclient } from '../src/index.ts'
import { inTxn, r } from './support.ts'

describe('XCLIENT (Postfix XCLIENT_README)', () => {
  it('parses addresses, ports, names and protocol', () => {
    assert.deepEqual(parseXclient('ADDR=192.0.2.1 PORT=4567 NAME=mx.example HELO=client LOGIN=user proto=esmtp'), {
      attributes: { addr: '192.0.2.1', port: 4567, name: 'mx.example', helo: 'client', login: 'user', proto: 'ESMTP' },
    })
    assert.deepEqual(parseXclient('ADDR=IPV6:2001:DB8::1 DESTADDR=198.51.100.1 DESTPORT=25'), {
      attributes: { addr: '2001:db8::1', destaddr: '198.51.100.1', destport: 25 },
    })
    assert.deepEqual(parseXclient('  NAME=[UNAVAILABLE] HELO=[TEMPUNAVAIL] PROTO=SMTP'), {
      attributes: { proto: 'SMTP' },
    })
  })

  it('strips control characters from LOGIN (v3 3.3.3 fix)', () => {
    assert.deepEqual(parseXclient('LOGIN=x+00y'), { attributes: { login: 'xy' } })
  })

  // v3 #3717: NAME and HELO describe the client, so a trusted proxy forwards attacker-chosen text
  it('drops a NAME or HELO that is not a host name or address', () => {
    for (const value of ['evil+0Dinjected', 'evil)note-injected(x', 'a+0Ab']) {
      assert.deepEqual(parseXclient(`ADDR=192.0.2.1 NAME=${value} HELO=${value}`), {
        attributes: { addr: '192.0.2.1' },
      })
    }
    assert.deepEqual(parseXclient('NAME=client.example.com HELO=[192.0.2.1]'), {
      attributes: { name: 'client.example.com', helo: '[192.0.2.1]' },
    })
  })

  it('refuses malformed attributes', () => {
    for (const bad of [
      'ADDR',
      '=x',
      'ADDR=999.1.1.1',
      'ADDR=IPV6:zz',
      'PORT=70000',
      'PORT=x',
      'PROTO=LMTP',
      'FOO=1',
      'NAME=a+zz',
    ]) {
      assert.ok('error' in parseXclient(bad), bad)
    }
  })

  it('reaches the session as an unknown verb; an accepted XCLIENT ends the transaction', () => {
    const h = inTxn()
    h.responder = (ev) => (ev.type === 'command' ? { type: 'reply', reply: r(220, 'new client') } : null)
    h.push('XCLIENT ADDR=192.0.2.1\r\n')
    const ev = h.events.find((e) => e.type === 'command')
    assert.deepEqual(ev?.type === 'command' && ev.command, { verb: 'UNKNOWN', name: 'XCLIENT', rest: 'ADDR=192.0.2.1' })
  })
})
