import type { MessageBody } from '#core'
import type { MimePart, MimeTree } from '@haraka/message-index'
import type { MimeBody } from '../smtp/hooks.ts'

async function decode(tree: MimeTree, part: MimePart): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const c of tree.decoded(part)) chunks.push(c)
  const charset = part.contentType.params.charset ?? 'utf-8'
  const text = Buffer.concat(chunks)
  try {
    return new TextDecoder(charset).decode(text)
  } catch {
    // an unknown charset label: read it as UTF-8
    return new TextDecoder('utf-8').decode(text)
  }
}

/**
 * The decoded text of every text/* part, embedded messages included: what v3 plugins read as `body.bodytext` across
 * `body.children`.
 */
export async function bodyTexts(body: MessageBody): Promise<string[]> {
  const tree = await (body as MimeBody).mime()
  const out: string[] = []
  const walk = async (part: MimePart): Promise<void> => {
    if (part.contentType.type === 'text') out.push(await decode(tree, part))
    for (const child of part.children) await walk(child)
    if (part.message) await walk(part.message)
  }
  await walk(tree.root)
  return out
}
