import { htmlToText } from '@haraka/message-index'
import type { ArchivedBody } from './archive.ts'
import { html, obscure, textHtml } from './archive-render.ts'

const CUT = 'This part is cut short here; the month’s mbox has all of it.'

/** `&#64;` and its spellings: an address written so is still one to a harvester reading the page source. */
const AT_ENTITY = /&(?:#0*64|#x0*40|commat);?/gi

/** A readable form of an HTML part for the text version: whitespace as the browser would collapse it. */
const readable = (part: string) =>
  htmlToText(part)
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

/**
 * A message body as text: text parts as they are, HTML-only parts as text. A post with an HTML part also carries it,
 * addresses shortened, in `data-html`: the archive script (`ui/archive.ts`) sanitises it with the webmail's sanitiser
 * into a sandboxed frame in place of the text; without scripts the text stays.
 */
export function bodyHtml(body: ArchivedBody): string {
  let out = ''
  for (const part of body.parts) {
    out += textHtml(part.type === 'text' ? part.text : readable(part.text))
    if (part.truncated) out += `<p class="muted">${CUT}</p>`
  }
  if (body.html.length) {
    const raw = body.html.map((p) => (p.truncated ? `${p.text}<p>${CUT}</p>` : p.text)).join('')
    out = `<div class="post" data-html="${html(obscure(raw.replace(AT_ENTITY, '@')))}">${out}</div>`
  }
  if (body.attachments.length)
    out += `<ul class="files">${body.attachments
      .map((a) => `<li>${html(obscure(a.name ?? 'unnamed'))} (${html(a.type)}, ${Math.ceil(a.size / 1024)} KB)</li>`)
      .join('')}</ul>`
  return out
}
