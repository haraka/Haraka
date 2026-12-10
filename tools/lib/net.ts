import net from 'node:net'

/** resolves once a new connection's first bytes start with `prefix` (SMTP `220`, IMAP `* OK`) */
export async function waitForGreeting(
  port: number,
  prefix: string,
  timeoutMs: number,
  host = '127.0.0.1',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect({ port, host })
      s.setTimeout(1000)
      s.once('data', (d) => {
        s.destroy()
        resolve(d.toString('latin1').startsWith(prefix))
      })
      // a port proxy (Docker Desktop) accepts and closes while the container starts: no data, no error
      s.once('close', () => resolve(false))
      s.once('error', () => resolve(false))
      s.once('timeout', () => {
        s.destroy()
        resolve(false)
      })
    })
    if (ok) return
    if (Date.now() > deadline) throw new Error(`no greeting on ${host}:${port} after ${timeoutMs} ms`)
    await new Promise((r) => setTimeout(r, 100))
  }
}
