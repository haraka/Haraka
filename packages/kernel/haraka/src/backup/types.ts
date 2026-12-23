import type { ConfigLoader } from '@haraka/config/schema'
import {
  createExtensionPoint,
  createServiceRef,
  type Cancellable,
  HarakaError,
  type JsonValue,
  type Logger,
} from '#core'

/** The order of a backup run: the databases, then the blobs they name, then the files. A restore runs in the same order. */
export type BackupPhase = 'database' | 'blob' | 'file'

export const BACKUP_PHASES: readonly BackupPhase[] = ['database', 'blob', 'file']

export interface BackupContext {
  /** The install root: the directory that holds `config/`. */
  readonly root: string
  /** The install's config. A restore starts from an empty install: contributors must not read it there. */
  readonly config: ConfigLoader
  readonly log: Logger
}

export interface BackupFileInfo {
  /** `/`-separated, unique within the contributor; `toName` makes one from a path. */
  readonly name: string
  readonly size: number
  /** Permission bits the file had. */
  readonly mode: number
}

export interface BackupSharedInfo {
  readonly area: string
  readonly name: string
  readonly size: number
}

/** Where a contributor writes during a backup. Everything it writes belongs to the dated set, except `shared`. */
export interface BackupSink {
  /** An empty private directory for staged copies; removed when the run ends. */
  readonly scratch: string
  /** Copies `source` into the set as `name`. */
  file(name: string, source: string, mode?: number): Promise<void>
  /**
   * Copies `source` into `area`, which every set of the destination shares. Skipped when the area already holds
   * `name` with the size of `source`, so a write-once file is uploaded once. `area` is a single path segment.
   */
  shared(area: string, name: string, source: string): Promise<'copied' | 'skipped'>
  /** Details for the manifest (and `restore`): a restore reads them back as `BackupSource.notes`. */
  note(key: string, value: JsonValue): void
  /** `path` is handled by this contributor or needs no backup: the generic file contributors skip it. */
  exclude(path: string): void
  /** Whether a generic file contributor must skip `path` (an excluded path, or inside one). */
  excluded(path: string): boolean
}

/** What a contributor reads during a restore. */
export interface BackupSource {
  readonly notes: Readonly<Record<string, JsonValue>>
  files(): readonly BackupFileInfo[]
  shared(): readonly BackupSharedInfo[]
  /** Writes the file to `target` (parents are created) with the mode it had. */
  readFile(name: string, target: string): Promise<void>
  readShared(area: string, name: string, target: string): Promise<void>
}

/**
 * Backs up one store. `haraka backup` runs the contributors in phase order and in registration order within a
 * phase; the command owns the destination, the dated set, the manifest, retention and the garbage-collection pause
 * from before the first `database` contributor to the end of the last `blob` one. A contributor owns what its store
 * holds and how to copy it consistently.
 */
export interface BackupContributor {
  /** Unique; the manifest names it and `restore` needs it installed. */
  readonly name: string
  /** Of what it writes; a change that an older contributor cannot restore raises it. */
  readonly version: number
  readonly phase: BackupPhase
  /** Runs after the other contributors of its phase: it backs up what they left (see `BackupSink.excluded`). */
  readonly fallback?: boolean
  /** The drivers it backs up, as `<kind>:<name>`: `store.driver:sqlite`, `store.blob:pack`, `directory:sqlite`, ... */
  readonly covers: readonly string[]
  /** Absolute paths a restore writes into: each must be absent or empty, or the restore refuses. */
  targets(ctx: BackupContext): Promise<readonly string[]>
  backup(ctx: BackupContext, sink: BackupSink, signal: Cancellable): Promise<void>
  restore(ctx: BackupContext, source: BackupSource, signal: Cancellable): Promise<void>
  /** After the restore: the problems found in what it wrote (none: it is sound). */
  verify(ctx: BackupContext, source: BackupSource, signal: Cancellable): Promise<readonly string[]>
}

export interface BackupContributors {
  /** Throws on a name that is taken. */
  add(contributor: BackupContributor): void
  list(): readonly BackupContributor[]
}

export function createBackupContributors(): BackupContributors {
  const all: BackupContributor[] = []
  return {
    add(contributor) {
      if (all.some((c) => c.name === contributor.name))
        throw new HarakaError(
          'BACKUP_DUPLICATE',
          `a backup contributor named ${contributor.name} is already registered`,
        )
      all.push(contributor)
    },
    list: () => all,
  }
}

/** Plugins (`extends: ['haraka']`) and extensions add what backs up their stores here. */
export const backupContributorsExtensionPoint = createExtensionPoint<Pick<BackupContributors, 'add'>>('haraka.backup')

/** The registered contributors of a running server, for its scheduled backup. */
export const backupContributorsRef = createServiceRef<BackupContributors>('haraka.backupContributors')

/** The contributors in run order: by phase, then registration, fallbacks last. */
export const inRunOrder = (all: readonly BackupContributor[]): BackupContributor[] =>
  BACKUP_PHASES.flatMap((phase) => {
    const inPhase = all.filter((c) => c.phase === phase)
    return [...inPhase.filter((c) => !c.fallback), ...inPhase.filter((c) => c.fallback)]
  })
