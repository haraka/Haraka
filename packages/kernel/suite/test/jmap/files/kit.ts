import assert from 'node:assert/strict'
import type { AccountId, PrincipalId, TenantId } from 'haraka/core'
import { filesBeaconAccount, type PrincipalResolver, resyncBeacon, type SharingPrincipal } from '#store'
import {
  type CoreLimits,
  type JmapPrincipal,
  type JmapServerOptions,
  jmapPrincipalId,
  principalIdOf,
  tokenAuthenticator,
} from '../../../src/jmap/index.ts'
import { ALICE, BOB, type FilesHarnessOptions, type Harness, harness, type Json } from '../support.ts'

export const CAROL: JmapPrincipal = {
  username: 'carol@example.com',
  accountId: 'acc-carol' as AccountId,
  name: 'Carol',
  emails: ['carol@example.com'],
}

export const USING_FILES = [
  'urn:ietf:params:jmap:core',
  'urn:ietf:params:jmap:filenode',
  'urn:ietf:params:jmap:blob',
  'urn:ietf:params:jmap:quota',
  'urn:ietf:params:jmap:principals',
]

export const ALL_RIGHTS = {
  mayRead: true,
  mayAddChildren: true,
  mayRename: true,
  mayDelete: true,
  mayModifyContent: true,
  mayShare: true,
}
export const READ = { mayRead: true }
export const WRITE = { mayRead: true, mayAddChildren: true, mayRename: true, mayDelete: true, mayModifyContent: true }

/** The error type of a method error response, or null when the call succeeded. */
export type Outcome = { ok: Json } | { error: string; body: Json }

/** One signed-in user of a files test: calls as that user and keeps the usual shapes short. */
export class Who {
  readonly h: FilesHarness
  readonly token: string
  readonly principal: JmapPrincipal

  constructor(h: FilesHarness, token: string, principal: JmapPrincipal) {
    this.h = h
    this.token = token
    this.principal = principal
  }

  get acc(): string {
    return this.principal.accountId
  }

  /** The principal id a `shareWith` names this user by. */
  get pid(): string {
    return jmapPrincipalId(principalIdOf(this.principal))
  }

  call(calls: unknown[][], using: string[] = USING_FILES): Promise<Json[]> {
    return this.h.call(calls, { token: this.token, using })
  }

  /** One call: its response arguments; a method error fails the test. */
  async m(name: string, args: Record<string, unknown>, using?: string[]): Promise<Json> {
    const [r] = await this.call([[name, args, 'c0']], using)
    assert.ok(r && r[0] !== 'error', `${name} failed: ${JSON.stringify(r)}`)
    return r[1]
  }

  /** One call that must be a method error: its type. */
  async fails(name: string, args: Record<string, unknown>, using?: string[]): Promise<string> {
    const [r] = await this.call([[name, args, 'c0']], using)
    assert.equal(r?.[0], 'error', `${name} should fail: ${JSON.stringify(r)}`)
    return r?.[1].type
  }

  set(args: Record<string, unknown>, account: string = this.acc): Promise<Json> {
    return this.m('FileNode/set', { accountId: account, ...args })
  }

  async get(ids: string[], properties: string[] | null = null, account: string = this.acc): Promise<Json> {
    return this.m('FileNode/get', { accountId: account, ids, ...(properties ? { properties } : {}) })
  }

  /** The node as /get returns it, or undefined when it is not found. */
  async node(id: string, properties: string[] | null = null, account: string = this.acc): Promise<Json | undefined> {
    return (await this.get([id], properties, account)).list[0]
  }

  async query(args: Record<string, unknown> = {}, account: string = this.acc): Promise<Json> {
    return this.m('FileNode/query', { accountId: account, ...args })
  }

  /** Names of the ids a query returns. */
  async names(args: Record<string, unknown> = {}, account: string = this.acc): Promise<string[]> {
    const q = await this.query(args, account)
    const got = await this.get(q.ids, ['name'], account)
    const byId = new Map<string, string>(got.list.map((n: Json) => [n.id, n.name]))
    return q.ids.map((id: string) => byId.get(id) ?? `?${id}`)
  }

  async state(account: string = this.acc): Promise<string> {
    return (await this.get([], ['name'], account)).state
  }

  async upload(
    content: string | Uint8Array,
    type = 'application/octet-stream',
    account: string = this.acc,
  ): Promise<string> {
    const res = await this.h.fetch(`/jmap/upload/${account}/`, {
      method: 'POST',
      token: this.token,
      headers: { 'content-type': type },
      body: typeof content === 'string' ? content : Buffer.from(content),
    })
    assert.equal(res.status, 201, await res.clone().text())
    return ((await res.json()) as Json).blobId
  }

  /** Creates one node and returns its id; a refusal fails the test. */
  async make(
    node: Record<string, unknown>,
    options: Record<string, unknown> = {},
    account: string = this.acc,
  ): Promise<string> {
    const r = await this.set({ create: { n: node }, ...options }, account)
    assert.ok(r.created?.n, `create refused: ${JSON.stringify(r.notCreated)}`)
    return r.created.n.id
  }

  dir(name: string, parentId: string | null = null, extra: Record<string, unknown> = {}, account?: string) {
    return this.make({ '@type': 'Directory', parentId, name, ...extra }, {}, account)
  }

  async file(
    name: string,
    content: string | Uint8Array = 'x',
    parentId: string | null = null,
    extra: Record<string, unknown> = {},
    account: string = this.acc,
  ) {
    const blobId = await this.upload(content, 'application/octet-stream', account)
    return this.make({ '@type': 'File', parentId, name, blobId, ...extra }, {}, account)
  }

  /** Adds `count` empty Directories under `parent`, in calls of the largest size the server takes. */
  async fill(parent: string, count: number, account: string = this.acc): Promise<void> {
    const step = 500
    for (let done = 0; done < count; done += step) {
      const create = Object.fromEntries(
        Array.from({ length: Math.min(step, count - done) }, (_, i) => [
          `n${i}`,
          { '@type': 'Directory', parentId: parent, name: `n${done + i}` },
        ]),
      )
      const r = await this.set({ create }, account)
      assert.equal(r.notCreated, null, JSON.stringify(r.notCreated).slice(0, 300))
    }
  }

  /** The id of the Trash directory of the account. */
  async trash(account: string = this.acc): Promise<string> {
    const q = await this.query({ filter: { role: 'trash' } }, account)
    assert.equal(q.ids.length, 1)
    return q.ids[0]
  }

  /** Grants `who` the rights on a directory (as this user). */
  share(dir: string, who: Who, rights: Record<string, boolean> = READ, account: string = this.acc): Promise<Json> {
    return this.set({ update: { [dir]: { [`shareWith/${who.pid}`]: rights } } }, account)
  }

  /** Grants the group `staff` the rights on a directory: a group grant does not subscribe its members. */
  shareGroup(dir: string, rights: Record<string, boolean> = READ, account: string = this.acc): Promise<Json> {
    return this.set({ update: { [dir]: { [`shareWith/${this.h.groupId('staff')}`]: rights } } }, account)
  }

  download(blobId: string, name = 'f', account: string = this.acc, init: RequestInit = {}) {
    return this.h.fetch(`/jmap/download/${account}/${blobId}/${encodeURIComponent(name)}`, {
      token: this.token,
      ...init,
    })
  }

  async body(res: Response): Promise<string> {
    return Buffer.from(await res.arrayBuffer()).toString('utf8')
  }
}

export const aliceOf = (h: FilesHarness) => new Who(h, 'alice-token', ALICE)
export const bobOf = (h: FilesHarness) => new Who(h, 'bob-token', BOB)
export const carolOf = (h: FilesHarness) => new Who(h, 'carol-token', CAROL)

export interface WorldOptions {
  readonly now?: () => number
  readonly limits?: Partial<CoreLimits>
  readonly server?: Partial<JmapServerOptions>
  readonly files?: Pick<FilesHarnessOptions, 'maxFileSize' | 'maxPendingUpload' | 'trashKeep'>
  /** The shared storage limit of every account. */
  readonly quota?: number
  readonly maxNodes?: number
  /** Group name to the local parts of its members (`bob`, `carol`). */
  readonly groups?: Readonly<Record<string, readonly string[]>>
  readonly shareWithAnyone?: boolean
  /** A principal of another tenant, named `foreignId` on the harness. */
  readonly foreign?: boolean
}

/** The harness of a files world, with the levers the files tests pull. */
export type FilesHarness = Harness & {
  /** Moves the world's clock (the default one only) forward. */
  advance(ms: number): void
  groupId(name: string): string
  removeFromGroup(name: string, member: string): void
  readonly foreignId: string
  sweepFiles(account: AccountId): Promise<unknown>
  trimFiles(account: AccountId): Promise<unknown>
  gc(): Promise<unknown>
  hasBlob(id: string): Promise<boolean>
  /** Counts the blobs in the blob store. */
  blobCount(): number
  loseFilesBeacon(account: AccountId): Promise<void>
}

export interface World {
  readonly h: FilesHarness
  readonly alice: Who
  readonly bob: Who
  readonly carol: Who
}

const GROUP_TENANT = null
const FOREIGN: SharingPrincipal = {
  id: 'foreign:dave' as PrincipalId,
  kind: 'individual',
  name: 'dave@other.example',
  emails: ['dave@other.example'],
  account: 'acc-dave' as AccountId,
  tenant: 'other' as TenantId,
  disabled: false,
}

/** The users directory plus groups and a user of another tenant. */
function withGroups(
  groups: Map<string, Set<PrincipalId>>,
  foreign: boolean,
): (base: PrincipalResolver) => PrincipalResolver {
  const groupPrincipal = (name: string): SharingPrincipal => ({
    id: `group:${name}` as PrincipalId,
    kind: 'group',
    name,
    emails: [],
    account: null,
    tenant: GROUP_TENANT,
    disabled: false,
  })
  return (base) => ({
    ...base,
    async principal(id) {
      if (id.startsWith('group:') && groups.has(id.slice(6))) return groupPrincipal(id.slice(6))
      if (foreign && id === FOREIGN.id) return FOREIGN
      return base.principal(id)
    },
    async lookup(name) {
      if (name.startsWith('$') && groups.has(name.slice(1))) return groupPrincipal(name.slice(1))
      return base.lookup(name)
    },
    async groupsOf(id) {
      return [...groups].filter(([, members]) => members.has(id)).map(([name]) => `group:${name}` as PrincipalId)
    },
  })
}

/** A files harness with Alice, Bob and Carol signed in by token; each test builds its own. */
export async function world(opts: WorldOptions = {}): Promise<World> {
  const clock = { offset: 0 }
  const now = opts.now ?? (() => Date.now() + clock.offset)
  const people = { bob: BOB, carol: CAROL, alice: ALICE } as const
  const groups = new Map<string, Set<PrincipalId>>(
    Object.entries(opts.groups ?? {}).map(([name, members]) => [
      name,
      new Set(members.map((m) => principalIdOf(people[m as keyof typeof people]))),
    ]),
  )
  const h = await harness({
    now,
    server: {
      authenticate: tokenAuthenticator(
        new Map([
          ['alice-token', ALICE],
          ['bob-token', BOB],
          ['carol-token', CAROL],
        ]),
      ),
      ...(opts.limits ? { limits: opts.limits } : {}),
      ...opts.server,
    },
    files: {
      ...opts.files,
      ...(opts.quota !== undefined && { quota: opts.quota }),
      ...(opts.maxNodes !== undefined && { maxNodes: opts.maxNodes }),
      ...(opts.shareWithAnyone && { shareWithAnyone: true }),
      principals: withGroups(groups, opts.foreign === true),
    },
  })
  h.directory.register(CAROL)
  const files = h.files
  const gc = () => h.store.gc()
  const extended: FilesHarness = Object.assign(h, {
    advance: (ms: number) => {
      clock.offset += ms
    },
    groupId: (name: string) => jmapPrincipalId(`group:${name}` as PrincipalId),
    removeFromGroup: (name: string, member: string) => {
      groups.get(name)?.delete(principalIdOf(people[member as keyof typeof people]))
    },
    foreignId: jmapPrincipalId(FOREIGN.id),
    sweepFiles: (account: AccountId) => (files as NonNullable<typeof files>).sweep(account),
    trimFiles: async (account: AccountId) => {
      const store = await (files as NonNullable<typeof files>).open(account)
      return (files as NonNullable<typeof files>).trimTombstones(account, await store.token())
    },
    gc,
    hasBlob: (id: string) => h.blobs.has(id as never),
    blobCount: () => h.blobs.bytes.size,
    // a notifier that may have missed beacons says so with a resync beacon, which the files service reads as token 0
    loseFilesBeacon: (account: AccountId) => h.filesNotifier.publish(resyncBeacon(filesBeaconAccount(account))),
  })
  return { h: extended, alice: aliceOf(extended), bob: bobOf(extended), carol: carolOf(extended) }
}
