import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { type ConfigLoader, createConfigLoader } from '@haraka/config/schema'
import { createBackupContributors, discoverBackupContributors } from 'haraka/backup'
import { createLogger, type Logger } from 'haraka/core'
import { type CliIo, usageFor, wantsHelp } from 'haraka/extension'
import { schema } from '@haraka/config/schema'
import { backupConfigShape } from './config.ts'
import { type Dest, openDest } from './dest.ts'
import { configuredDrivers } from './drivers.ts'
import { listSets, runBackup, runRestore, stageConfig } from './engine.ts'
import { storeSettings } from './settings.ts'

const BACKUP_USAGE = `usage: haraka backup [-c <dir>] [<dest>]
       haraka backup --list [-c <dir>] [<dest>]

Copies the databases, the blobs, the queue, the config and the keys of the install in <dir> (the directory that holds
config/) to <dest>: a directory, or s3://bucket/prefix with the connection of store.ini [s3]. <dest> defaults to
backup.ini [backup] dest, which also schedules the backup in the server. --list prints the dated sets in <dest>.
Run as the user that owns the data.
`

const RESTORE_USAGE = `usage: haraka restore [-c <dir>] <dest> [--set <YYYY-MM-DD>]

Puts the latest set of <dest> (or --set) back into the install in <dir> (the directory that holds config/). Refuses,
and changes nothing, unless the directories it writes are empty. Rebuilds the blob index and checks every restored
database. Run as the user that owns the data.
`

/** A set without a manifest: a run that did not finish, or one a script made. */
const NO_MANIFEST = 'no manifest (unfinished, or not made by haraka backup)'

const rootOf = (dir: string) => (path.basename(dir) === 'config' ? path.dirname(dir) : dir)

/** The contributors a process without a server sees: see `discoverBackupContributors`. */
export async function offlineContributors(root: string, loader: ConfigLoader, log: Logger) {
  const into = createBackupContributors()
  const found = await discoverBackupContributors({
    loader,
    configDir: path.join(root, 'config'),
    root,
    extensions: [(await import('../extension.ts')).suite],
    log,
    into,
  })
  return { contributors: into.list(), stop: found.stop, unavailable: found.unavailable }
}

const loaderOf = (dir: string) =>
  createConfigLoader(
    { kind: 'directory', dir, watch: false },
    createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' }),
  )

function connect(config: string | undefined, io: CliIo) {
  const root = rootOf(path.resolve(config ?? '.'))
  const loader = loaderOf(path.join(root, 'config'))
  const log = createLogger(
    { sinks: [{ format: 'json', write: (r) => void io.err(`${r.msg}\n`) }], level: 'info' },
    { scope: 'admin' },
  )
  return { root, loader, log }
}

const sizeText = (n: number) => `${n.toLocaleString('en-US')} bytes`

function destOf(spec: string, s3: Parameters<typeof openDest>[1]): Dest {
  return openDest(spec, s3)
}

/** `haraka backup [--list] [<dest>]`. */
export async function backupCommand(args: readonly string[], io: CliIo): Promise<number> {
  if (wantsHelp(args)) {
    io.out(usageFor(io, BACKUP_USAGE))
    return 0
  }
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c' }, list: { type: 'boolean' } },
  })
  const { root, loader, log } = connect(values.config, io)
  if (positionals.length > 1) {
    io.err(usageFor(io, BACKUP_USAGE))
    return 2
  }
  let stop: (() => Promise<void>) | undefined
  try {
    const cfg = (await loader.load('backup.ini', schema(backupConfigShape))).current().value.backup
    const spec = positionals[0] ?? cfg.dest
    if (spec === '') {
      io.err(`haraka backup: name a destination, or set backup.ini [backup] dest\n`)
      return 2
    }
    const dest = destOf(spec, (await storeSettings(loader)).s3)
    if (values.list) {
      for (const s of await listSets(dest))
        io.out(`${s.date}  ${s.complete ? 'complete' : NO_MANIFEST}${s.latest ? '  latest' : ''}\n`)
      return 0
    }
    const found = await offlineContributors(root, loader, log)
    stop = found.stop
    const { contributors } = found
    const summary = await runBackup({
      root,
      context: { config: loader, log },
      dest,
      contributors,
      drivers: await configuredDrivers(loader),
      skip: cfg.skip,
      keep: cfg.keep,
      log,
    })
    for (const c of summary.contributors) io.out(`${c.name}: ${c.files} files, ${c.shared} shared\n`)
    io.out(
      `backup ${summary.date} to ${dest.location}: ${sizeText(summary.bytesCopied)} sent, ` +
        `${summary.sharedCopied} shared files sent, ${summary.sharedSkipped} already there\n`,
    )
    if (summary.skipped.length) io.out(`skipped, backed up another way: ${summary.skipped.join(', ')}\n`)
    if (summary.pruned.length) io.out(`removed old sets: ${summary.pruned.join(', ')}\n`)
    return 0
  } catch (err) {
    io.err(`haraka backup: ${(err as Error).message}\n`)
    return 1
  } finally {
    await stop?.()
  }
}

/** `haraka restore <dest> [--set <date>]`. */
export async function restoreCommand(args: readonly string[], io: CliIo): Promise<number> {
  if (wantsHelp(args)) {
    io.out(usageFor(io, RESTORE_USAGE))
    return 0
  }
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    options: { config: { type: 'string', short: 'c' }, set: { type: 'string' } },
  })
  const { root, loader, log } = connect(values.config, io)
  const [spec] = positionals
  if (positionals.length !== 1 || spec === undefined) {
    io.err(usageFor(io, RESTORE_USAGE))
    return 2
  }
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-restore-'))
  let stop: (() => Promise<void>) | undefined
  try {
    const dest = destOf(spec, (await storeSettings(loader)).s3)
    // the plugins of the config being restored, not of the empty install
    const staged = await stageConfig(dest, values.set, staging)
    const found = await offlineContributors(root, staged === null ? loader : loaderOf(staged), log)
    stop = found.stop
    const summary = await runRestore({
      root,
      context: { config: loader, log },
      dest,
      contributors: found.contributors,
      unavailable: found.unavailable,
      ...(values.set ? { set: values.set } : {}),
      log,
    })
    for (const c of summary.contributors) io.out(`${c.name}: ${c.files} files, ${c.shared} shared\n`)
    for (const p of summary.problems) io.err(`${p}\n`)
    io.out(
      `restored ${summary.date} from ${dest.location}: ${summary.problems.length ? `${summary.problems.length} problems` : 'OK'}\n`,
    )
    return summary.problems.length ? 1 : 0
  } catch (err) {
    io.err(`haraka restore: ${(err as Error).message}\n`)
    return 1
  } finally {
    await stop?.()
    await fsp.rm(staging, { recursive: true, force: true })
  }
}
