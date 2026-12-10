import net from 'node:net'

export type SocketTarget = { readonly path: string } | { readonly host: string; readonly port: number }

/**
 * Postfix notation (`inet:host:port`, `inet:[::1]:port`, `unix:/path`) and Sendmail's (`inet:port@host`,
 * `inet6:port@host`, `local:/path`); a bare absolute path is a unix socket.
 */
export function parseSocket(spec: string): SocketTarget {
  const s = spec.trim()
  if (s.startsWith('/')) return { path: s }
  const colon = s.indexOf(':')
  const kind = s.slice(0, colon).toLowerCase()
  const rest = s.slice(colon + 1)
  if (kind === 'unix' || kind === 'local') {
    if (rest === '') throw new Error(`socket ${spec}: no path`)
    return { path: rest }
  }
  if (kind !== 'inet' && kind !== 'inet6') throw new Error(`socket ${spec}: expected inet:host:port or unix:/path`)
  const at = rest.indexOf('@')
  const [host, port] =
    at >= 0
      ? [rest.slice(at + 1), rest.slice(0, at)]
      : [rest.slice(0, rest.lastIndexOf(':')).replace(/^\[(.*)\]$/, '$1'), rest.slice(rest.lastIndexOf(':') + 1)]
  const n = Number(port)
  if (host === '' || !Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`socket ${spec}: bad host or port`)
  return { host, port: n }
}

/** Connects within `timeoutMs`, or rejects; the signal aborts the attempt. */
export function connectSocket(target: SocketTarget, timeoutMs: number, signal?: AbortSignal): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const socket = 'path' in target ? net.connect(target.path) : net.connect(target.port, target.host)
    const fail = (err: Error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      reject(err)
    }
    const onAbort = () => fail(signal?.reason instanceof Error ? signal.reason : new Error('aborted'))
    const timer = setTimeout(() => fail(new Error(`connect timed out after ${timeoutMs} ms`)), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('error', fail)
    socket.once('connect', () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.off('error', fail)
      resolve(socket)
    })
  })
}
