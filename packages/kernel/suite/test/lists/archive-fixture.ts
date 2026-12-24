import type { AddressResolution, Principal } from '#auth'
import type { AccountId, PrincipalId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import {
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type StoreService,
} from '#store'
import { listsArchiveHandler } from '../../src/lists/archive-http.ts'
import { listSettings, listSettingsDefaults, type ListSettings } from '../../src/lists/settings.ts'
import type { PageLanguageOptions } from '../../src/lists/page-language.ts'
import { listsPublicHandler } from '../../src/lists/web.ts'
import { LIST, openStore } from './support.ts'

const TEAM: Principal = { ...LIST, account: 'team' as AccountId }

/**
 * A list with a public web archive (`settings` change it) on an in-memory store; `post` stores a raw message in the
 * archive mailbox, `get` asks the public handler.
 */
export async function archiveFixture(
  settings: Partial<Record<keyof ListSettings, unknown>> = {},
  list = TEAM,
  languages: PageLanguageOptions = {},
) {
  const { db, store } = await openStore()
  await store.putSettings(
    listSettings(
      { owners: ['owner@example.com'], archive: true, archiveAccess: 'public', ...settings },
      listSettingsDefaults(LIST.id),
    ),
  )
  const mail_: StoreService = createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
  })
  const counts = { fetchMeta: 0 }
  const counted: StoreService = {
    ...mail_,
    async open(account, signal, o) {
      const s = await mail_.open(account, signal, o)
      return {
        ...s,
        fetchMeta(...a) {
          counts.fetchMeta++
          return s.fetchMeta(...a)
        },
      }
    },
  }
  await mail_.ensureAccount(TEAM.account as AccountId)
  const directory = {
    async principal(id: PrincipalId) {
      return id === LIST.id ? list : null
    },
    async resolveAddress(address: string): Promise<AddressResolution> {
      if (address === 'team@example.com') return { type: 'list', list, members: ['alice@example.com'], detail: null }
      return { type: 'unknown' }
    },
  }
  const members = new Set(['alice@example.com', 'owner@example.com'])
  const viewers: (readonly string[] | null)[] = []
  let viewer: readonly string[] | null = null
  const archive = listsArchiveHandler({
    engine: { member: async (_list, addresses) => addresses.some((a) => members.has(a)) },
    store,
    directory,
    mail: counted,
    ...languages,
    viewer: async () => {
      viewers.push(viewer)
      return viewer
    },
  })
  const handler = listsPublicHandler({
    engine: {} as never,
    store,
    directory,
    url: 'https://mail.example.com',
    archive,
    ...languages,
  })
  const get = async (path: string, headers: Record<string, string> = {}, method = 'GET') => {
    const res = await handler(
      new Request(`https://mail.example.com${path}`, { headers, method }),
      new AbortController().signal,
    )
    return { res, text: await res.text() }
  }
  const post = async (raw: string, date: number) => {
    const s = await mail_.open(TEAM.account as AccountId)
    const inbox = (await s.mailboxes()).find((m) => m.name === 'INBOX')
    const writer = s.blobWriter()
    await writer.write(Buffer.from(raw.replace(/\r?\n/g, '\r\n')))
    const blob = await writer.commit()
    await s.append(inbox?.id as never, [{ blob, flags: [], internalDate: date }], {
      protocol: 'deliver',
      session: null,
    })
    await s.close()
  }
  return {
    get,
    handler: (request: Request) => handler(request, new AbortController().signal),
    post,
    store,
    setViewer: (v: readonly string[] | null) => {
      viewer = v
    },
    viewers,
    counts,
    async close() {
      await mail_.close()
      await db.close()
    },
  }
}
