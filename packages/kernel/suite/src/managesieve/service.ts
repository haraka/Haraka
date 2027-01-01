import { saslServiceRef } from '#auth'
import { schema } from '@haraka/config/schema'
import { EXTENSIONS } from '@haraka/sieve'
import { metadataScriptStore, refuseSnoozedFileinto, sieveScriptStoreRef } from '#sieve'
import { storeServiceRef } from '#store'
import type { HarakaService, ListenSpec, ServiceFactory } from 'haraka'
import { managesieveConfigShape } from './config.ts'
import { createManageSieveHandler } from './session.ts'

const LISTENER = 'managesieve'

/** RFC 5804 §1.8 port; loopback until `[listener:managesieve]` says otherwise. */
export const DEFAULT_LISTEN: ListenSpec = { host: '127.0.0.1', port: 4190, protocol: 'managesieve', tls: 'starttls' }

/** Slack over the script limit for the rest of a PUTSCRIPT literal's line. */
const LITERAL_SLACK = 1024

/**
 * The ManageSieve service (RFC 5804): one TCP mount, SASL through `saslServiceRef`, scripts through
 * `sieveScriptStoreRef`, which it provides over the mail store when no other service has. Settings apply at start.
 */
export const managesieveService: ServiceFactory = async (ctx): Promise<HarakaService> => {
  const cfg = (await ctx.config.load('managesieve.ini', schema(managesieveConfigShape))).current().value
  const raw = ((await ctx.config.raw('managesieve.ini', 'ini')) ?? {}) as Record<string, Record<string, unknown>>
  const section = raw[`listener:${LISTENER}`]
  const sasl = ctx.services.get(saslServiceRef)
  const found = ctx.services.find(sieveScriptStoreRef)
  const scripts =
    found ??
    metadataScriptStore(ctx.services.get(storeServiceRef), {
      maxScriptBytes: cfg.scripts.max_size,
      maxScripts: cfg.scripts.max_scripts,
      maxNameBytes: cfg.scripts.max_name,
    })
  const extensions = cfg.main.extensions.filter(Boolean)
  const store = ctx.services.find(storeServiceRef)
  const handler = createManageSieveHandler({
    ...(store && { refuse: refuseSnoozedFileinto(store) }),
    sasl,
    scripts,
    me: ctx.me,
    implementation: cfg.main.implementation,
    starttls: (section ? section.tls : DEFAULT_LISTEN.tls) === 'starttls',
    extensions: extensions.length ? extensions : EXTENSIONS,
    maxRedirects: cfg.main.max_redirects,
    maxAuthFailures: cfg.main.max_auth_failures,
    maxBadCommands: cfg.main.max_bad_commands,
    engine: {
      maxLineBytes: cfg.main.max_line,
      maxLiteralBytes: scripts.limits.maxScriptBytes + LITERAL_SLACK,
      preAuthMs: cfg.main.pre_auth,
      authIdleMs: cfg.main.auth_idle,
      maxPipelined: cfg.main.max_pipelined,
    },
  })
  return {
    name: 'managesieve',
    tcp: [{ listener: LISTENER, ...(section === undefined && { listen: DEFAULT_LISTEN }), handler }],
    ...(!found && { provides: [{ ref: sieveScriptStoreRef, impl: scripts }] }),
    async drain() {
      for (const session of handler.sessions) session.drain()
    },
    health: () => [{ name: 'managesieve', ok: true, detail: `${handler.sessions.size} sessions` }],
  }
}

export const service = managesieveService
