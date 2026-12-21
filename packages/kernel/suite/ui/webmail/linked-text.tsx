import type { JSX } from 'preact'
import { linkParts } from '../../src/webmail/cal/link-text.ts'

/** Text whose http(s) addresses are links. Every part is a text node, so nothing in the text becomes markup. */
export function LinkedText({ text }: { text: string }): JSX.Element {
  return (
    <>
      {linkParts(text).map((part) =>
        typeof part === 'string' ? (
          part
        ) : (
          <a href={part.href} target="_blank" rel="noopener noreferrer nofollow">
            {part.text}
          </a>
        ),
      )}
    </>
  )
}
