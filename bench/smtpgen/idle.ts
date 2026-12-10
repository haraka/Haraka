import net from 'node:net'

export interface IdleResult {
  ready: number
  failed: number
}

/**
 * Opens `n` sessions, each to after EHLO, and holds them until `release` resolves. Connects are paced in batches of
 * 100 to stay under the macOS accept backlog (somaxconn=128).
 */
export async function holdIdle(
  port: number,
  n: number,
  release: (r: IdleResult) => Promise<void>,
  host = '127.0.0.1',
): Promise<IdleResult> {
  const socks: net.Socket[] = []
  const result: IdleResult = { ready: 0, failed: 0 }
  const one = () =>
    new Promise<void>((resolve) => {
      const s = net.connect({ port, host })
      socks.push(s)
      let state = 0
      let buf = ''
      s.on('data', (d) => {
        buf += d.toString('latin1')
        if (state === 0 && /^220 /m.test(buf)) {
          state = 1
          buf = ''
          s.write('EHLO idle.example\r\n')
        } else if (state === 1 && /^250 /m.test(buf)) {
          state = 2
          result.ready++
          resolve()
        }
      })
      const fail = () => {
        if (state < 2) result.failed++
        state = 3
        resolve()
      }
      // a server over its connection cap answers 421 and closes without a socket error
      s.on('error', fail)
      s.on('close', fail)
    })
  const pending: Promise<void>[] = []
  for (let i = 0; i < n; i++) {
    pending.push(one())
    if (i % 100 === 99) await new Promise((r) => setTimeout(r, 20))
  }
  await Promise.all(pending)
  await release(result)
  for (const s of socks) s.destroy()
  return result
}
