import type { Cancellable, PrincipalId } from '#core'
import type { DirectoryBackend } from './directory.ts'

/**
 * The masked addresses `principal` may send from: every one not deleted. A reply from one keeps the real address
 * out of the message, so a disabled address may still answer mail it took before.
 */
export async function maskedSendAs(
  directory: Pick<DirectoryBackend, 'masked'> | undefined,
  principal: PrincipalId,
  signal?: Cancellable,
): Promise<string[]> {
  const list = (await directory?.masked?.list(principal, signal)) ?? []
  return list.filter((m) => m.state !== 'deleted').map((m) => m.email)
}
