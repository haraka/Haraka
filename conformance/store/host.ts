import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { type CrashOps, type HostModule, storeOps } from './crash-kit.ts'
import { groupwareHostOps } from './groupware-crash.ts'
import { ALICE, service } from './kit.ts'

/**
 * The crash kit's process under test: `node host.ts <module> <dataRef> [mail|groupware]`, ops over the IPC channel.
 */
export async function serveHost(module: string, dataRef: string, mode = 'mail'): Promise<void> {
  const mod = (await import(pathToFileURL(path.resolve(module)).href)) as HostModule
  const parts = await mod.openParts(dataRef)
  const svc = service(parts)
  await svc.ensureAccount(ALICE)
  const ops = (mode === 'groupware'
    ? await groupwareHostOps(parts.driver, svc)
    : storeOps(await svc.open(ALICE))) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  process.on('message', async (m: { id: number; op: keyof CrashOps; args: unknown[] }) => {
    try {
      process.send?.({
        id: m.id,
        ok: true,
        result: await (ops[m.op] as (...a: unknown[]) => Promise<unknown>)(...m.args),
      })
    } catch (err) {
      process.send?.({ id: m.id, ok: false, error: (err as Error).message })
    }
  })
  process.send?.({ ready: true })
}

if (import.meta.main) await serveHost(process.argv[2] as string, process.argv[3] as string, process.argv[4])
