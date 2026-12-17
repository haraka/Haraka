import fs from 'node:fs/promises'
import path from 'node:path'
import type { Cancellable, PrincipalId } from 'haraka/core'
import type { DirectoryBackend } from 'haraka/sasl'

/** Where quickstart notes the admin it generated a password for, and that password's credential, under the root. */
const NOTE = path.join('data', 'generated-password.json')

interface Note {
  readonly principal: string
  readonly credential: string
}

const passwordId = async (
  directory: Pick<DirectoryBackend, 'credentials'>,
  principal: PrincipalId,
  signal?: Cancellable,
) => (await directory.credentials?.(principal, signal))?.find((c) => c.kind === 'password-hash')?.id

/** Notes `principal`'s current password as generated (quickstart without `--password`). */
export async function noteGeneratedPassword(
  root: string,
  directory: Pick<DirectoryBackend, 'credentials'>,
  principal: PrincipalId,
): Promise<void> {
  const credential = await passwordId(directory, principal)
  if (credential === undefined) return
  await fs.writeFile(path.join(root, NOTE), `${JSON.stringify({ principal, credential } satisfies Note)}\n`, {
    mode: 0o600,
  })
}

/** True while `principal` still signs in with the generated password: setting any password makes a new credential. */
export async function hasGeneratedPassword(
  root: string,
  directory: Pick<DirectoryBackend, 'credentials'>,
  principal: PrincipalId,
  signal?: Cancellable,
): Promise<boolean> {
  const text = await fs.readFile(path.join(root, NOTE), 'utf8').catch(() => null)
  const note = text === null ? null : (JSON.parse(text) as Note)
  if (note?.principal !== principal) return false
  return (await passwordId(directory, principal, signal)) === note.credential
}
