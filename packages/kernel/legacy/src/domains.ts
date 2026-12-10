/** The server's config/host_list lookup; none until a server is created. */
let isListed: ((domain: string) => boolean) | null = null

export function useHostList(lookup: ((domain: string) => boolean) | null): void {
  isListed = lookup
}

/**
 * v3's domains.mjs (haraka/Haraka#3716), `haraka_require('domains.mjs')`: `local` for a domain in config/host_list or
 * smtp.ini `host_list`, else null. v3's `kind` answers at once, so it reads no directory service.
 */
export const kind = (domain: unknown): 'local' | null =>
  typeof domain === 'string' && domain !== '' && isListed?.(domain) ? 'local' : null
