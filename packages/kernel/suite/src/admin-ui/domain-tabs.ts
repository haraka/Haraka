import { formatRoute } from './routes.ts'

export type DomainTab = 'overview' | 'dns' | 'dmarc'

/** What a domain route (`#/domains/<d>/<sub>/<item>`) asks the page to show. */
export interface DomainPage {
  readonly tab: DomainTab
  /** The card to scroll to when the tab opens. */
  readonly card: string | null
  /** On the DNS tab: the check to highlight (the warnings link here). */
  readonly focus: string | null
  /** On the DMARC tab: the report to open. */
  readonly report: string | null
}

/** `publish` and `dmarc-setting` are links older than the tabs; they keep working. */
export function domainPage(sub: string | null, item: string | null): DomainPage {
  switch (sub) {
    case 'dns':
      return { tab: 'dns', card: null, focus: item, report: null }
    case 'publish':
      return { tab: 'dns', card: 'card-publish-dns-records', focus: null, report: null }
    case 'dmarc':
      return { tab: 'dmarc', card: null, focus: null, report: item }
    case 'dmarc-setting':
      return { tab: 'dmarc', card: null, focus: null, report: null }
    default:
      return { tab: 'overview', card: null, focus: null, report: null }
  }
}

/** Only a local domain reads DMARC reports. */
export function domainTabs(
  domain: string,
  local: boolean,
): readonly { readonly tab: DomainTab; readonly href: string }[] {
  const at = (sub: string | null) => formatRoute({ view: 'domains', id: domain, sub })
  return [
    { tab: 'overview', href: at(null) },
    { tab: 'dns', href: at('dns') },
    ...(local ? [{ tab: 'dmarc' as const, href: at('dmarc') }] : []),
  ]
}
