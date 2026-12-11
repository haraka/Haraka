import type { AccountId, PrincipalId } from 'haraka/core'
import type { MailView } from 'haraka-suite/store'
import { sqliteDirHarness, openWorld } from './world.ts'

/** The process the sharing crash loop kills: `node crash-host.ts <dir>`, grants over IPC, each acked after commit. */
export async function serveSharingHost(dir: string): Promise<void> {
  const w = await openWorld(sqliteDirHarness(dir), { usersMayShareWithAnyone: true })
  const owner: MailView = await w.sharing.openMail(await w.actor('alice'), 'alice' as AccountId)
  const ops = {
    async grant(box: string, grantee: PrincipalId | 'anyone', rights: string | null) {
      const id =
        (await owner.find(box))?.id ?? (await owner.createMailbox(box, {}, { protocol: 'admin', session: null })).id
      await owner.setAcl(id, { identifier: grantee, rights })
      return null
    },
  }
  process.on('message', async (m: { id: number; op: 'grant'; args: [string, PrincipalId, string | null] }) => {
    try {
      process.send?.({ id: m.id, ok: true, result: await ops[m.op](...m.args) })
    } catch (err) {
      process.send?.({ id: m.id, ok: false, error: (err as Error).message })
    }
  })
  process.send?.({ ready: true })
}

if (import.meta.main) await serveSharingHost(process.argv[2] as string)
