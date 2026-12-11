const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

export const escapeXml = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c] as string)
