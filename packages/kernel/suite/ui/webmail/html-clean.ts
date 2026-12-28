import DOMPurify from 'dompurify'
import { cleanSignatureHtml, createSanitiser } from '../../src/webmail/sanitise.ts'

/** The reader's sanitiser; its hooks go on the shared DOMPurify once. */
export const sanitise = createSanitiser(DOMPurify)

export const cleanSignature = (html: string): string => cleanSignatureHtml(sanitise, DOMPurify, html)
