import { htmlToText } from '@haraka/message-index'
import { type DisplayLocale, formatBytes } from 'haraka/i18n'
import type { ArchivedBody } from './archive.ts'
import { html, obscure, sayIn, textHtml, textIn } from './archive-render.ts'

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
export function bodyHtml(body: ArchivedBody, locale: DisplayLocale): string {
  const say = sayIn(locale)
  const cut = say('message.cut')
  const attachment = (a: ArchivedBody['attachments'][number]) =>
    say('message.attachment', {
      name: obscure(a.name ?? textIn(locale)('message.attachment.unnamed')),
      type: a.type,
      size: formatBytes(locale, a.size),
    })
  let out = ''
  for (const part of body.parts) {
    out += textHtml(part.type === 'text' ? part.text : readable(part.text))
    if (part.truncated) out += `<p class="muted">${cut}</p>`
  }
  if (body.html.length) {
    const raw = body.html.map((p) => (p.truncated ? `${p.text}<p>${cut}</p>` : p.text)).join('')
    const frameTitle = say('message.frame')
    out = `<div class="post" data-frame-title="${frameTitle}" data-html="${html(obscure(raw.replace(AT_ENTITY, '@')))}">${out}</div>`
  }
  if (body.attachments.length)
    out += `<ul class="files">${body.attachments.map((a) => `<li>${attachment(a)}</li>`).join('')}</ul>`
  return out
}
