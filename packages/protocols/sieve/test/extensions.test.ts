// biome-ignore-all lint/suspicious/noTemplateCurlyInString: Sieve scripts write variables as ${name}
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, JsonValue } from 'haraka/core'
import { createDeliverService, type RecipientOutcome } from 'haraka-suite/deliver'
import { SENDER_AUTH_NOTE } from 'haraka/queue'
import type { QueueItem } from 'haraka/queue'
import { type MailboxInfo, uidSet } from 'haraka-suite/store'
import { memoryDirectory } from '../../../kernel/suite/test/deliver/support/directory.ts'
import { logger, makeItem, memoryStore } from '../../../kernel/suite/test/deliver/support/harness.ts'
import { memoryQueue } from '../../../kernel/suite/test/deliver/support/memory-queue.ts'
import {
  compile,
  createImapSieveRunner,
  createQueueForward,
  createQueueSender,
  createSieveRunner,
  EXTENSIONS,
  IMAPSIEVE_EXTENSIONS,
  IMAPSIEVE_PRIVATE_ENTRY,
  IMAPSIEVE_SHARED_ENTRY,
  metadataScriptStore,
  type NotifyMethodHandler,
  sendingCommands,
} from '../src/index.ts'
import { ACME, actions, compiled, compileError, sieve } from './support.ts'

const ACCOUNT = 'alice' as AccountId
const enc = new TextEncoder()

function setupDelivery(extra: Partial<Parameters<typeof createSieveRunner>[0]> = {}) {
  const store = memoryStore()
  const queue = memoryQueue()
  const { log, lines } = logger()
  const scripts = metadataScriptStore(store)
  const now = () => Date.parse('2026-12-02T10:00:00Z')
  const directory = memoryDirectory({
    principals: [
      { name: 'alice', emails: ['alice@example.com'] },
      { name: 'bob', emails: ['bob@example.com'] },
    ],
    domains: [{ name: 'example.com' }],
  })
  const runner = createSieveRunner({
    scripts,
    store,
    me: 'mx.example.com',
    now,
    send: createQueueSender({ queue: () => queue }),
    addresses: async (account) => (await directory.lookup(account))?.emails ?? [],
    ...extra,
  })
  const deliverer = createDeliverService({
    directory,
    store,
    log,
    sieve: runner,
    forward: createQueueForward({
      queue: () => queue,
      srs: { secret: 'sekrit', domain: 'example.com', now, local: (d) => d === 'example.com' },
    }),
    now,
  })
  const deliver = async (
    text: string,
    opts: {
      rcpt?: string
      from?: string
      notes?: Record<string, JsonValue>
      remoteIp?: string | null
      mailParams?: Record<string, string | true>
      dsn?: { ret?: 'FULL' | 'HDRS'; envid?: string }
    } = {},
  ) => {
    const rcpt = opts.rcpt ?? 'alice@example.com'
    const base = makeItem([rcpt], {
      from: opts.from ?? 'sender@remote.example',
      ...(opts.notes && { notes: opts.notes }),
    })
    const item: QueueItem = {
      ...base,
      ...(opts.mailParams && { mailParams: opts.mailParams }),
      ...(opts.dsn && { dsn: opts.dsn }),
      ...(opts.remoteIp !== undefined && { origin: { ...base.origin, remoteIp: opts.remoteIp } }),
    }
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(text))
        c.close()
      },
    })
    const out = await deliverer.deliver(item, stream)
    return out.get(rcpt) as RecipientOutcome
  }
  const queued = async () => {
    const out: { item: QueueItem; text: string }[] = []
    for (const item of (await queue.list({}, { limit: 100 })).items)
      out.push({ item, text: await new Response(await queue.body(item.id)).text() })
    return out
  }
  const activate = async (source: string, account = 'alice') => {
    const s = await scripts.put(account as AccountId, 'main', source)
    await scripts.activate(account as AccountId, s.id)
  }
  return { store, scripts, deliver, queued, lines, runner, activate }
}

const SIMPLE_MAIL =
  'From: sender@remote.example\r\nTo: alice@example.com\r\nSubject: Hello\r\nMessage-ID: <m1@remote.example>\r\n\r\nBody.\r\n'

describe('RFC 5490 §4: mboxmetadata and servermetadata', () => {
  it('lists mboxmetadata and servermetadata in EXTENSIONS and IMAPSIEVE_EXTENSIONS', () => {
    assert.ok(EXTENSIONS.includes('mboxmetadata'))
    assert.ok(EXTENSIONS.includes('servermetadata'))
    assert.ok(IMAPSIEVE_EXTENSIONS.includes('mboxmetadata'))
    assert.ok(IMAPSIEVE_EXTENSIONS.includes('servermetadata'))
  })

  it('requires mboxmetadata/servermetadata and validates test syntax', () => {
    assert.match(compileError('if metadata "INBOX" "/private/comment" "x" { keep; }'), /require "mboxmetadata"/)
    assert.match(compileError('if metadataexists "INBOX" "/private/comment" { keep; }'), /require "mboxmetadata"/)
    assert.match(compileError('if servermetadata "/shared/comment" "x" { keep; }'), /require "servermetadata"/)
    assert.match(compileError('if servermetadataexists "/shared/comment" { keep; }'), /require "servermetadata"/)
    assert.match(compileError('require "mboxmetadata"; if metadata "INBOX" "/private/a" { keep; }'), /3 arguments/)
    assert.match(compileError('require "servermetadata"; if servermetadata "/shared/a" { keep; }'), /2 arguments/)
  })

  it('evaluates metadata, metadataexists, servermetadata, and servermetadataexists in the interpreter', async () => {
    const data = new Map<string, string>([
      ['INBOX:/private/comment', 'priority-vip'],
      ['INBOX:/shared/vendor/foo', '42'],
      [':/shared/admin', 'mailto:ops@example.com'],
      [':/private/vendor/custom/tag', 'alpha'],
    ])
    const metadata = (mailbox: string | null, annotation: string) =>
      data.get(`${mailbox ?? ''}:${annotation.toLowerCase()}`) ?? null

    assert.deepEqual(
      await actions(
        [
          'require ["mboxmetadata", "servermetadata", "fileinto", "regex", "variables", "relational", "comparator-i;ascii-numeric"];',
          'if allof (',
          '  metadataexists "INBOX" ["/private/comment", "/shared/vendor/foo"],',
          '  not metadataexists "INBOX" ["/private/comment", "/private/missing"],',
          '  metadata :is "INBOX" "/private/comment" "priority-vip",',
          '  metadata :contains "INBOX" "/private/comment" "VIP",',
          '  metadata :matches "INBOX" "/private/comment" "priority-*",',
          '  metadata :regex "INBOX" "/private/comment" "^priority-[a-z]+$",',
          '  metadata :value "ge" :comparator "i;ascii-numeric" "INBOX" "/shared/vendor/foo" "40",',
          '  not metadata :is "INBOX" "/private/missing" "anything",',
          '  servermetadataexists "/shared/admin",',
          '  not servermetadataexists ["/shared/admin", "/shared/missing"],',
          '  servermetadata :matches "/shared/admin" "mailto:*@example.com",',
          '  servermetadata :is "/private/vendor/custom/tag" "alpha"',
          ') { fileinto "Matched-${1}"; }',
        ].join('\n'),
        ACME,
        { metadata },
      ),
      ['fileinto:Matched-ops'],
    )
    // Without a metadata seam, all four tests return false
    assert.deepEqual(
      await actions(
        [
          'require ["mboxmetadata", "servermetadata", "fileinto"];',
          'if anyof (metadataexists "INBOX" "/private/a", metadata "INBOX" "/private/a" "x", servermetadataexists "/shared/a", servermetadata "/shared/a" "x") { fileinto "Bad"; }',
        ].join('\n'),
      ),
      ['keep(implicit)'],
    )
  })

  it('wires metadata in createSieveRunner and hides server-internal secret keys', async () => {
    const s = setupDelivery()
    await s.store.ensureAccount(ACCOUNT)
    const acc = await s.store.open(ACCOUNT)
    const inbox = (await acc.mailboxes()).find((b) => b.name === 'INBOX') as MailboxInfo
    await acc.setMetadata(inbox.id, [
      { name: '/private/comment', value: enc.encode('vip') },
      { name: '/private/vendor/haraka/urlauth-key', value: enc.encode('super-secret-key') },
    ])
    await acc.setMetadata(null, [
      { name: '/shared/comment', value: enc.encode('banner') },
      { name: '/private/vendor/haraka/sieve/active', value: enc.encode('main') },
      { name: '/private/vendor/haraka/urlauth-key', value: enc.encode('root-secret') },
    ])
    await acc.close()

    await s.activate(
      [
        'require ["mboxmetadata", "servermetadata", "fileinto", "mailbox"];',
        'if anyof (',
        '  metadataexists "INBOX" "/private/vendor/haraka/urlauth-key",',
        '  metadata :contains "INBOX" "/private/vendor/haraka/urlauth-key" "secret",',
        '  servermetadataexists "/private/vendor/haraka/urlauth-key",',
        '  servermetadataexists "/private/vendor/haraka/sieve/active",',
        '  metadataexists "NoSuchBox" "/private/comment"',
        ') { fileinto :create "Leaked"; stop; }',
        'if allof (metadata :is "INBOX" "/private/comment" "vip", servermetadata :is "/shared/comment" "banner") {',
        '  fileinto :create "Verified";',
        '}',
      ].join('\n'),
    )
    const out = await s.deliver(SIMPLE_MAIL)
    assert.equal(out.outcome, 'stored')
    if (out.outcome === 'stored') assert.equal(out.mailbox.name, 'Verified')
  })

  it('wires metadata in createImapSieveRunner, hiding internal secrets and respecting actor store view', async () => {
    const store = memoryStore()
    await store.ensureAccount(ACCOUNT)
    const scripts = metadataScriptStore(store)
    const { log } = logger()
    const runner = createImapSieveRunner({
      scripts,
      store,
      me: 'mail.example.com',
      log,
      globalScript: async (name) =>
        name === 'meta-check'
          ? [
              'require ["imapsieve", "mboxmetadata", "servermetadata", "imap4flags"];',
              'if metadataexists "INBOX" "/private/vendor/haraka/urlauth-key" { addflag "$Leaked"; }',
              'if servermetadataexists "/shared/admin" { addflag "$ServerAdmin"; }',
              'if metadata :is "INBOX" "/shared/tag" "auto" { addflag "$Tagged"; }',
            ].join('\n')
          : null,
    })

    const ownerStore = await store.open(ACCOUNT)
    const inbox = (await ownerStore.mailboxes()).find((b) => b.name === 'INBOX') as MailboxInfo
    await ownerStore.setMetadata(inbox.id, [
      { name: IMAPSIEVE_SHARED_ENTRY, value: enc.encode('meta-check') },
      { name: '/shared/tag', value: enc.encode('auto') },
      { name: '/private/vendor/haraka/urlauth-key', value: enc.encode('secret') },
    ])
    await ownerStore.setMetadata(null, [{ name: '/shared/admin', value: enc.encode('yes') }])

    const w = ownerStore.blobWriter()
    await w.write(enc.encode(SIMPLE_MAIL))
    const blob = await w.commit()
    const app = await ownerStore.append(inbox.id, [{ blob, flags: [], internalDate: Date.now() }], {
      protocol: 'imap',
      session: null,
    })
    const uid = app.uids[0] as number

    // Owner run sees /shared/tag and /shared/admin, never /private/vendor/haraka/urlauth-key
    await runner.handle({
      account: ACCOUNT,
      user: 'alice',
      email: 'alice@example.com',
      mailbox: inbox,
      uids: [uid],
      cause: 'APPEND',
    })
    let flags: readonly string[] = []
    for await (const page of ownerStore.fetchMeta(inbox.id, uidSet([uid]), ['flags'], {})) flags = page[0]?.flags ?? []
    assert.ok(flags.includes('$Tagged'))
    assert.ok(flags.includes('$ServerAdmin'))
    assert.ok(!flags.includes('$Leaked'))

    // Non-owner run uses scoped actor store (which hides owner's /shared server metadata and unpermitted mailboxes)
    const app2 = await ownerStore.append(inbox.id, [{ blob, flags: [], internalDate: Date.now() }], {
      protocol: 'imap',
      session: null,
    })
    const uid2 = app2.uids[0] as number
    const scopedStore = Object.assign(Object.create(ownerStore), {
      getMetadata: async (mb: unknown, names: readonly string[], opts: { depth: 0 | 1 | 'infinity' }) => {
        if (mb === null) return [] // non-owner MailView hides owner's /shared server metadata
        return ownerStore.getMetadata(mb as MailboxInfo['id'], names, opts)
      },
    })
    await runner.handle({
      account: ACCOUNT,
      user: 'bob',
      email: 'bob@example.com',
      mailbox: inbox,
      uids: [uid2],
      cause: 'APPEND',
      isOwner: false,
      store: scopedStore,
    })
    let flags2: readonly string[] = []
    for await (const page of ownerStore.fetchMeta(inbox.id, uidSet([uid2]), ['flags'], {}))
      flags2 = page[0]?.flags ?? []
    assert.ok(flags2.includes('$Tagged'))
    assert.ok(!flags2.includes('$ServerAdmin'), 'non-owner must use scoped actor store for servermetadata')
    assert.ok(!flags2.includes('$Leaked'))
    await ownerStore.close()
  })
})

describe('RFC 6134 §2.2: redirect :list', () => {
  it('requires extlists for redirect :list and skips static addr-spec check on list names', () => {
    assert.match(compileError('redirect :list "tag:example.com,2026:team";'), /:list needs require "extlists"/)
    const c = compile('require "extlists"; redirect :list "tag:example.com,2026:team";')
    assert.equal(c.ok, true)
  })

  it('expands list recipients, rejects control chars, deduplicates, and enforces maxRedirects', async () => {
    const lists: Record<string, readonly string[]> = {
      'tag:example.com,2026:team': [
        'alice@example.com',
        'bob@example.com',
        'ALICE@example.com',
        'evil@example.com\r\nBcc: x@y.z',
        'not-an-address',
      ],
      'tag:example.com,2026:many': [
        'a1@example.com',
        'a2@example.com',
        'a3@example.com',
        'a4@example.com',
        'a5@example.com',
      ],
    }
    const listValues = (name: string) => lists[name] ?? null

    assert.deepEqual(
      await actions('require ["extlists", "copy"]; redirect :copy :list "tag:example.com,2026:team";', ACME, {
        listValues,
      }),
      ['redirect:alice@example.com(copy)', 'redirect:bob@example.com(copy)', 'keep(implicit)'],
    )

    // Unknown or empty list leaves implicit keep intact (no redirect performed)
    assert.deepEqual(
      await actions('require "extlists"; redirect :list "tag:example.com,2026:missing";', ACME, { listValues }),
      ['keep(implicit)'],
    )

    // Enforces maxRedirects across expanded addresses
    const over = await sieve('require "extlists"; redirect :list "tag:example.com,2026:many";', ACME, {
      listValues,
      limits: { maxRedirects: 3 },
    })
    assert.match(over.error?.message ?? '', /too many redirects/)
  })

  it('is still caught by sendingCommands() for MCP M25 mail:send enforcement', () => {
    const c = compiled('require "extlists";\nredirect :list "tag:example.com,2026:team";')
    assert.deepEqual(
      sendingCommands(c).map((u) => `${u.command}@${u.pos.line}`),
      ['redirect@2'],
    )
  })
})

describe('RFC 6009 §4: redirect-dsn (:notify and :ret)', () => {
  it('lists redirect-dsn in EXTENSIONS and validates :notify and :ret at compile time', () => {
    assert.ok(EXTENSIONS.includes('redirect-dsn'))
    assert.ok(IMAPSIEVE_EXTENSIONS.includes('redirect-dsn'))
    assert.match(compileError('redirect :notify "NEVER" "a@example.com";'), /:notify needs require "redirect-dsn"/)
    assert.match(compileError('redirect :ret "HDRS" "a@example.com";'), /:ret needs require "redirect-dsn"/)
    assert.match(
      compileError('require "redirect-dsn"; redirect :notify "NEVER,FAILURE" "a@example.com";'),
      /bad :notify/,
    )
    assert.match(compileError('require "redirect-dsn"; redirect :notify "BOGUS" "a@example.com";'), /bad :notify/)
    assert.match(
      compileError('require "redirect-dsn"; redirect :notify "FAILURE,FAILURE" "a@example.com";'),
      /bad :notify/,
    )
    assert.match(compileError('require "redirect-dsn"; redirect :ret "BODY" "a@example.com";'), /bad :ret/)
    assert.equal(
      compile('require "redirect-dsn"; redirect :notify "failure,delay" :ret "full" "a@example.com";').ok,
      true,
    )
  })

  it('normalizes :notify and :ret on redirect actions (and runtime variable values)', async () => {
    const r = await sieve(
      'require ["redirect-dsn", "variables"]; set "n" "success,failure"; set "r" "hdrs"; redirect :notify "${n}" :ret "${r}" "out@remote.example";',
    )
    assert.equal(r.error, null)
    assert.deepEqual(r.actions, [
      { action: 'redirect', address: 'out@remote.example', copy: false, notify: 'SUCCESS,FAILURE', ret: 'HDRS' },
    ])

    const bad = await sieve(
      'require ["redirect-dsn", "variables"]; set "r" "NOPE"; redirect :ret "${r}" "out@remote.example";',
    )
    assert.match(bad.error?.message ?? '', /bad :ret/)
  })

  it('sets rcpt.params.NOTIFY and mailParams.RET on forwarded items for verified senders, and enforces backscatter downgrade for unverified senders', async () => {
    const s = setupDelivery()
    await s.activate(
      [
        'require ["redirect-dsn", "copy"];',
        'redirect :copy :notify "SUCCESS,FAILURE" :ret "FULL" "out@elsewhere.example";',
      ].join('\n'),
    )

    // Verified sender (auth/spf): preserves NOTIFY=SUCCESS,FAILURE and RET=FULL
    const verified = await s.deliver(SIMPLE_MAIL, {
      notes: { [SENDER_AUTH_NOTE]: { verified: true, by: 'spf', spf: 'pass' } },
      remoteIp: '198.51.100.1',
    })
    assert.equal(verified.outcome, 'stored')
    let q = await s.queued()
    assert.equal(q.length, 1)
    assert.equal(q[0]?.item.rcpts[0]?.params.NOTIFY, 'SUCCESS,FAILURE')
    assert.equal(q[0]?.item.mailParams.RET, 'FULL')
    assert.equal(q[0]?.item.dsn.ret, 'FULL')

    // Unverified sender: MUST strip SUCCESS from NOTIFY and downgrade RET=FULL -> HDRS (the backscatter rule)
    const s2 = setupDelivery()
    await s2.activate(
      [
        'require ["redirect-dsn", "copy"];',
        'redirect :copy :notify "SUCCESS,FAILURE" :ret "FULL" "out@elsewhere.example";',
      ].join('\n'),
    )
    const unverified = await s2.deliver(SIMPLE_MAIL, {
      notes: { [SENDER_AUTH_NOTE]: { verified: false, by: null, spf: 'none' } },
      remoteIp: '198.51.100.2',
    })
    assert.equal(unverified.outcome, 'stored')
    q = await s2.queued()
    assert.equal(q.length, 1)
    assert.equal(q[0]?.item.rcpts[0]?.params.NOTIFY, 'FAILURE')
    assert.equal(q[0]?.item.mailParams.RET, 'HDRS')
    assert.equal(q[0]?.item.dsn.ret, 'HDRS')

    // Unverified sender with :notify "SUCCESS" alone downgrades to NEVER
    const s3 = setupDelivery()
    await s3.activate('require "redirect-dsn"; redirect :notify "SUCCESS" "out@elsewhere.example";')
    await s3.deliver(SIMPLE_MAIL, {
      notes: { [SENDER_AUTH_NOTE]: { verified: false, by: null, spf: 'none' } },
      remoteIp: '198.51.100.3',
    })
    q = await s3.queued()
    assert.equal(q.length, 1)
    assert.equal(q[0]?.item.rcpts[0]?.params.NOTIFY, 'NEVER')
  })
})

describe('RFC 5435: pluggable non-mailto enotify methods', () => {
  function webhookHandler(sent: { uri: string; message: string | null; account?: string }[]): NotifyMethodHandler {
    return {
      scheme: 'webhook',
      validate: (uri) => /^webhook:\/\/[a-z0-9.-]+(\/[a-z0-9._/-]*)?$/i.test(uri),
      capability: (_uri, name) => (name.toLowerCase() === 'online' ? 'yes' : null),
      send: async (action, _message, _envelope, ctx) => {
        sent.push({ uri: action.method, message: action.message, account: ctx.account })
      },
    }
  }

  it('supports valid_notify_method, notify_method_capability, and notify with custom handlers and rejects CR/LF or unsafe schemes', async () => {
    const sent: { uri: string; message: string | null; account?: string }[] = []
    const notifyMethods = { webhook: webhookHandler(sent) }

    assert.deepEqual(
      await actions(
        [
          'require ["enotify", "fileinto"];',
          'if allof (',
          '  valid_notify_method ["mailto:a@example.com", "webhook://hooks.example.com/inbox"],',
          '  not valid_notify_method "webhook://hooks.example.com/bad\r\nline",',
          '  not valid_notify_method "javascript:alert(1)",',
          '  notify_method_capability "webhook://hooks.example.com/inbox" "online" "yes"',
          ') {',
          '  notify :message "New mail" "webhook://hooks.example.com/inbox";',
          '  fileinto "Notified";',
          '}',
        ].join('\n'),
        ACME,
        { notifyMethods },
      ),
      ['notify:webhook://hooks.example.com/inbox', 'fileinto:Notified'],
    )

    // Rejects CR/LF injection even if a handler's validate() forgot to check
    const laxHandler: NotifyMethodHandler = {
      scheme: 'xmpp',
      validate: () => true,
      capability: () => 'yes',
      send: async () => undefined,
    }
    const r = await sieve('require "enotify"; notify "xmpp:a@example.com\r\nInjected: 1";', ACME, {
      notifyMethods: { xmpp: laxHandler },
    })
    assert.match(r.error?.message ?? '', /unsupported notification method/)
  })

  it('dispatches custom notify methods in createSieveRunner and createImapSieveRunner', async () => {
    const sent: { uri: string; message: string | null; account?: string }[] = []
    const notifyMethods = { webhook: webhookHandler(sent) }

    // Delivery runner
    const s = setupDelivery({ notifyMethods })
    await s.activate('require "enotify"; notify :message "Arrived" "webhook://hooks.example.com/a"; keep;')
    await s.deliver(SIMPLE_MAIL)
    assert.deepEqual(sent, [{ uri: 'webhook://hooks.example.com/a', message: 'Arrived', account: 'alice' }])

    // IMAP Sieve runner
    sent.length = 0
    const store = memoryStore()
    await store.ensureAccount(ACCOUNT)
    const scripts = metadataScriptStore(store)
    const { log } = logger()
    const imapRunner = createImapSieveRunner({
      scripts,
      store,
      me: 'mail.example.com',
      log,
      notifyMethods,
    })
    await scripts.put(
      ACCOUNT,
      'hook',
      'require ["imapsieve", "enotify"]; notify :message "Flagged" "webhook://hooks.example.com/b";',
    )
    const acc = await store.open(ACCOUNT)
    const inbox = (await acc.mailboxes()).find((b) => b.name === 'INBOX') as MailboxInfo
    await acc.setMetadata(inbox.id, [{ name: IMAPSIEVE_PRIVATE_ENTRY, value: enc.encode('hook') }])
    const w = acc.blobWriter()
    await w.write(enc.encode(SIMPLE_MAIL))
    const blob = await w.commit()
    const app = await acc.append(inbox.id, [{ blob, flags: [], internalDate: Date.now() }], {
      protocol: 'imap',
      session: null,
    })
    await acc.close()

    await imapRunner.handle({
      account: ACCOUNT,
      user: 'alice',
      email: 'alice@example.com',
      mailbox: inbox,
      uids: [app.uids[0] as number],
      cause: 'FLAG',
      changedFlags: ['\\Flagged'],
    })
    assert.deepEqual(sent, [{ uri: 'webhook://hooks.example.com/b', message: 'Flagged', account: 'alice' }])
  })

  it('catches custom schemes in sendingCommands() when configured (while preserving default mailto-only behavior)', () => {
    const script = compiled('require "enotify";\nnotify "webhook://hooks.example.com/x";')
    assert.deepEqual(sendingCommands(script), [])
    assert.deepEqual(
      sendingCommands(script, { notifySchemes: ['mailto', 'webhook'] }).map((u) => `${u.command}@${u.pos.line}`),
      ['notify@2'],
    )
    // Also catches non-constant notify regardless
    const dyn = compiled('require ["enotify", "variables"];\nset "u" "webhook://a";\nnotify "${u}";')
    assert.deepEqual(
      sendingCommands(dyn).map((u) => `${u.command}@${u.pos.line}`),
      ['notify@3'],
    )
  })

  it('handles invalid metadata names, shared mailbox metadata, multiple redirect DSN groups, and custom notify errors', async () => {
    // 1. Invalid annotation syntax (STORE_CANNOT) yields false rather than throwing; shared mailbox metadata via shared seam
    const s = setupDelivery({
      shared: {
        target: async (_principal, name) => {
          if (!name.startsWith('Other Users/')) return 'personal'
          if (name !== 'Other Users/bob/Shared') return null
          await s.store.ensureAccount('bob' as AccountId)
          const view = await s.store.open('bob' as AccountId)
          const box =
            (await view.mailboxes()).find((b) => b.name === 'Shared') ??
            (await view.createMailbox('Shared', {}, { protocol: 'imap', session: null }))
          await view.setMetadata(box.id, [{ name: '/shared/team', value: enc.encode('ops') }])
          return {
            view: view as never,
            mailbox: box.id,
            owner: { id: 'bob' as never, account: 'bob' as AccountId, quota: null } as never,
          }
        },
      },
      listValues: async (name) =>
        name === 'tag:example.com,2026:team' ? ['a@elsewhere.example', 'b@elsewhere.example'] : null,
      notifyMethods: {
        FAILHOOK: {
          scheme: 'failhook',
          validate: () => true,
          capability: () => null,
          send: async () => {
            throw new Error('webhook down')
          },
        },
      },
    })
    await s.activate(
      [
        'require ["mboxmetadata", "servermetadata", "extlists", "redirect-dsn", "enotify", "copy", "fileinto", "mailbox"];',
        'if metadataexists "INBOX" "not-starting-with-slash" { fileinto :create "Bad"; }',
        'if metadataexists "Other Users/bob/Missing" "/shared/team" { fileinto :create "Bad"; }',
        'if metadata :is "Other Users/bob/Shared" "/shared/team" "ops" { fileinto :create "SharedHit"; }',
        'if notify_method_capability "failhook://x" "online" "yes" { fileinto :create "Bad"; }',
        'notify "failhook://x";',
        'redirect :copy :list :notify "FAILURE" :ret "HDRS" "tag:example.com,2026:team";',
        'redirect :copy :notify "NEVER" "c@elsewhere.example";',
      ].join('\n'),
    )
    const out = await s.deliver(SIMPLE_MAIL, {
      notes: { [SENDER_AUTH_NOTE]: { verified: true, by: 'spf', spf: 'pass' } },
      remoteIp: '198.51.100.9',
    })
    assert.equal(out.outcome, 'stored')
    if (out.outcome === 'stored') assert.equal(out.mailbox.name, 'SharedHit')
    const q = await s.queued()
    assert.equal(q.length, 2, 'redirects with distinct DSN tags enqueue separately')
    const byTo = new Map(q.map((x) => [x.item.rcpts.map((r) => r.address.address).join(','), x.item]))
    assert.equal(byTo.get('a@elsewhere.example,b@elsewhere.example')?.rcpts[0]?.params.NOTIFY, 'FAILURE')
    assert.equal(byTo.get('a@elsewhere.example,b@elsewhere.example')?.mailParams.RET, 'HDRS')
    assert.equal(byTo.get('c@elsewhere.example')?.rcpts[0]?.params.NOTIFY, 'NEVER')

    // 2. Runtime bad :notify value and control-char direct redirect address
    const badNotify = await sieve(
      'require ["redirect-dsn", "variables"]; set "n" "BAD"; redirect :notify "${n}" "a@example.com";',
    )
    assert.match(badNotify.error?.message ?? '', /bad :notify/)
    const ctrlAddr = await sieve('require "variables"; set "a" "x@example.com\r\n"; redirect "${a}";')
    assert.match(ctrlAddr.error?.message ?? '', /bad redirect address/)

    // 3. imapsieve custom notify failure logs warning without crashing; listValues works in imapsieve
    const store = memoryStore()
    await store.ensureAccount(ACCOUNT)
    const scripts = metadataScriptStore(store)
    const { log } = logger()
    const sent: string[] = []
    const imapRunner = createImapSieveRunner({
      scripts,
      store,
      me: 'mail.example.com',
      log,
      send: async (m) => void sent.push(...m.to),
      listValues: async () => ['team@elsewhere.example'],
      notifyMethods: {
        failhook: {
          scheme: 'failhook',
          validate: () => true,
          capability: () => 'yes',
          send: async () => {
            throw new Error('boom')
          },
        },
      },
    })
    await scripts.put(
      ACCOUNT,
      'hook2',
      'require ["imapsieve", "enotify", "extlists", "copy"]; notify "failhook://x"; redirect :copy :list "team";',
    )
    const acc = await store.open(ACCOUNT)
    const inbox = (await acc.mailboxes()).find((b) => b.name === 'INBOX') as MailboxInfo
    await acc.setMetadata(inbox.id, [{ name: IMAPSIEVE_PRIVATE_ENTRY, value: enc.encode('hook2') }])
    const w = acc.blobWriter()
    await w.write(enc.encode(SIMPLE_MAIL))
    const blob = await w.commit()
    const app = await acc.append(inbox.id, [{ blob, flags: [], internalDate: Date.now() }], {
      protocol: 'imap',
      session: null,
    })
    await acc.close()
    await imapRunner.handle({
      account: ACCOUNT,
      user: 'alice',
      email: 'alice@example.com',
      mailbox: inbox,
      uids: [app.uids[0] as number],
      cause: 'APPEND',
    })
    assert.deepEqual(sent, ['team@elsewhere.example'])
  })
})
