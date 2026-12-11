import { type HookKernel, publishDiagnostic } from 'haraka/core'
import type { DirectoryBackend, SaslService } from '@haraka/auth'
import type { BanService } from 'haraka/ban'
import type { SharingService, StoreService } from 'haraka-suite/store'
import type { ConnectionInfo, DriverConnection, ProtocolHandler } from 'haraka/wire'
import { createImapEngine, type BindableImapEngine, type ImapEngineOptions } from './engine.ts'
import { defaultFramerLimits, type FramerLimits } from './framer.ts'
import type { ImapSieveRunner } from './imapsieve.ts'
import type { ParserLimits } from './parser/reader.ts'
import type { ImapEngineEvent, ImapEngineInput, ImapHooks } from './session.ts'
import { soloSharing } from './solo-sharing.ts'
import { defaultSettings, ImapSession, type ImapSettings, ImapShared, type SessionDeps } from './session/session.ts'

export interface ImapHandlerOptions {
  readonly store: StoreService
  /** Without one (no directory), each principal is the account of its id and nothing is shared (`soloSharing`). */
  readonly sharing?: SharingService
  readonly sasl: SaslService
  readonly directory?: DirectoryBackend
  readonly ban?: BanService
  readonly kernel?: HookKernel<ImapHooks>
  /** A function is read per connection, so a config reload applies to new sessions. */
  readonly settings?: Partial<ImapSettings> | (() => Partial<ImapSettings>)
  readonly shared?: ImapShared
  readonly framer?: Partial<FramerLimits>
  readonly parser?: Partial<ParserLimits>
  readonly preAuthMs?: number
  readonly now?: () => number
  /** `@haraka/auth`'s credential changes: a session re-checks its login at once (`SessionDeps.credentialEvents`). */
  readonly credentialEvents?: SessionDeps['credentialEvents']
  readonly recheckMs?: number
  /** RFC 6785 IMAP Sieve runner (direct or lazy lookup so service order does not matter). */
  readonly imapSieve?: ImapSieveRunner | (() => ImapSieveRunner | undefined)
}

export interface ImapHandler extends ProtocolHandler<ImapEngineInput, ImapEngineEvent> {
  readonly sessions: ReadonlySet<ImapSession>
}

/** Binds the IMAP engine and session to the wire driver (08 §3). */
export function createImapHandler(opts: ImapHandlerOptions): ImapHandler {
  const current = (): ImapSettings => ({
    ...defaultSettings,
    ...(typeof opts.settings === 'function' ? opts.settings() : opts.settings),
  })
  const shared = opts.shared ?? new ImapShared()
  const sharing = opts.sharing ?? soloSharing(opts.store)
  const engines = new WeakMap<ConnectionInfo, { engine: BindableImapEngine; settings: ImapSettings }>()
  const sessions = new Map<DriverConnection<ImapEngineInput>, ImapSession>()
  const openedAt = new WeakMap<DriverConnection<ImapEngineInput>, number>()
  const live = new Set<ImapSession>()
  return {
    sessions: live,
    refuse: () => Buffer.from('* BYE [UNAVAILABLE] Too many connections\r\n'),
    createEngine(info) {
      const settings = current()
      const framer: FramerLimits = {
        ...defaultFramerLimits,
        ...settings.framer,
        maxLiteral: settings.appendLimit,
        maxNonSyncLiteral: settings.literalPlus ? settings.appendLimit : settings.framer.maxNonSyncLiteral,
        ...opts.framer,
      }
      const engineOpts: ImapEngineOptions = {
        framer,
        parser: { limits: { ...settings.parser, ...opts.parser } },
        idleMs: settings.idleMs,
        ...(opts.preAuthMs === undefined ? {} : { preAuthMs: opts.preAuthMs }),
      }
      const engine = createImapEngine(engineOpts)
      engines.set(info, { engine, settings })
      return engine
    },
    onOpen(conn) {
      const bound = engines.get(conn.info)
      bound?.engine.bind(conn.id)
      const settings = bound?.settings ?? current()
      const session = new ImapSession(conn, {
        store: opts.store,
        sharing,
        sasl: opts.sasl,
        settings,
        shared,
        ...(opts.directory ? { directory: opts.directory } : {}),
        ...(opts.ban ? { ban: opts.ban } : {}),
        ...(opts.kernel ? { kernel: opts.kernel } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.credentialEvents ? { credentialEvents: opts.credentialEvents } : {}),
        ...(opts.recheckMs ? { recheckMs: opts.recheckMs } : {}),
        ...(opts.imapSieve ? { imapSieve: opts.imapSieve } : {}),
      })
      sessions.set(conn, session)
      live.add(session)
      openedAt.set(conn, performance.now())
      publishDiagnostic('haraka:session:start', { session: conn.id, protocol: 'imap' })
      return session.open()
    },
    onEvent(event, conn) {
      return sessions.get(conn)?.onEvent(event)
    },
    async onClose(conn) {
      const session = sessions.get(conn)
      sessions.delete(conn)
      publishDiagnostic('haraka:session:end', {
        session: conn.id,
        protocol: 'imap',
        durationMs: Math.max(0, performance.now() - (openedAt.get(conn) ?? performance.now())),
      })
      if (!session) return
      live.delete(session)
      await session.close()
    },
  }
}
