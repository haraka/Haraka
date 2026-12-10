// biome-ignore-all lint/suspicious/noImplicitAnyLet: ported from haraka-test-fixtures 1.7.2 as written
// biome-ignore-all lint/suspicious/noAssignInExpressions: ported from haraka-test-fixtures 1.7.2 as written
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'

import { stub } from './stub.ts'

export class Socket extends EventEmitter {
  port: unknown
  host: unknown
  setTimeout = stub()
  setKeepAlive = stub()
  destroy = stub()
  writable = true
  readable = true

  constructor(port?: unknown, host?: unknown) {
    super()
    this.port = port
    this.host = host
    let pending = ''
    // decoding each chunk on its own would corrupt a UTF-8 character split across chunks
    const decoder = new StringDecoder('utf8')
    this.on('data', (data) => {
      pending += typeof data === 'string' ? data : decoder.write(data)
      let nl
      while ((nl = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, nl + 1)
        pending = pending.slice(nl + 1)
        this.emit('line', line)
      }
    })
    this.on('end', () => {
      pending += decoder.end()
      if (pending.length) this.emit('line', pending)
      pending = ''
    })
  }

  write(data: unknown, _encoding?: unknown, callback?: () => void) {
    this.emit('data', data)
    callback?.()
    return true
  }

  end(data?: unknown, encoding?: unknown, callback?: () => void) {
    if (data) this.write(data, encoding)
    this.writable = false
    this.emit('end')
    callback?.()
  }
}

export function connect(port: unknown, host: unknown, cb?: () => void) {
  const sock = new Socket(port, host)
  if (cb) sock.on('connect', cb)
  return sock
}
