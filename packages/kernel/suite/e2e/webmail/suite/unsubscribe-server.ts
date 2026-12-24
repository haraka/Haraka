/**
 * A core server with the suppression service, for the one-click unsubscribe page. Imported by a computed path so this
 * Playwright program (DOM types) does not type-check the server packages.
 */
const support = '../../../../haraka/test/suppression/support.ts'

export interface UnsubscribeServer {
  /** The one-click URL of `address`, on the server's own port. */
  url(address: string): string
  stop(): Promise<void>
}

export async function startUnsubscribeServer(): Promise<UnsubscribeServer> {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { boot } = (await import(support)) as {
    boot: (
      dir: string,
      config: Record<string, unknown>,
    ) => Promise<{
      server: { close(): Promise<void> }
      list: { unsubscribeUrl(tenant: null, address: string): string }
      http: string
    }>
  }
  const dir = await mkdtemp(join(tmpdir(), 'haraka-unsubscribe-e2e-'))
  const booted = await boot(dir, { unsubscribe: { url: 'https://mail.sender.example/' } })
  return {
    url: (address) => booted.list.unsubscribeUrl(null, address).replace('https://mail.sender.example', booted.http),
    async stop() {
      await booted.server.close()
      await rm(dir, { recursive: true, force: true })
    },
  }
}
