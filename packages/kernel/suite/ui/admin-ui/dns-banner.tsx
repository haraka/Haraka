import type { JSX } from 'preact'
import { type DomainStatus, type DnsWarning, dnsCounts, dnsWarnings } from '../../src/admin-ui/dns-status.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'

const SHOWN = 6

function Item({ w, operator }: { w: DnsWarning; operator: boolean }): JSX.Element {
  return (
    <li class="dns-banner-item" data-severity={w.severity} data-domain={w.domain} data-check={w.check.id}>
      <a class="dns-banner-link" href={w.href}>
        <strong class="mono">{w.domain}</strong>: {w.label}
      </a>
      {operator && w.tenant ? <span class="dns-banner-tenant">tenant {w.tenant}</span> : null}
      <span class="dns-banner-msg">{w.check.message}</span>
    </li>
  )
}

/**
 * On every page while any domain's latest DNS check has problems: red for missing or wrong required records and
 * reverse DNS, amber for advice. Each line links to the domain's DNS page with that check highlighted.
 */
export function DnsBanner({ dns, operator }: { dns: readonly DomainStatus[]; operator: boolean }): JSX.Element | null {
  const warnings = dnsWarnings(dns)
  if (warnings.length === 0) return null
  const { failing, warning } = dnsCounts(dns)
  const red = failing > 0
  const shown = red ? warnings.filter((w) => w.severity === 'error') : warnings
  const domainsWithProblems = [...new Set(shown.map((w) => w.domain))]
  return (
    <aside class={`dns-banner dns-banner-${red ? 'error' : 'warn'}`} aria-label="DNS status">
      <p class="dns-banner-head">
        <strong>
          {red
            ? `DNS problems on ${failing} ${failing === 1 ? 'domain' : 'domains'}: mail may bounce, be rejected or land in spam.`
            : `DNS advice for ${warning} ${warning === 1 ? 'domain' : 'domains'}.`}
        </strong>{' '}
        {domainsWithProblems.length === 1 ? (
          <a
            class="dns-banner-link"
            href={formatRoute({ view: 'domains', id: domainsWithProblems[0], sub: 'publish' })}
          >
            Publish the records
          </a>
        ) : null}
      </p>
      <ul>
        {shown.slice(0, SHOWN).map((w) => (
          <Item key={`${w.domain} ${w.check.id}`} w={w} operator={operator} />
        ))}
      </ul>
      {shown.length > SHOWN ? (
        <p class="dns-banner-more">
          {shown.length - SHOWN} more:{' '}
          <a class="dns-banner-link" href={formatRoute({ view: 'domains' })}>
            see the domain list
          </a>
        </p>
      ) : null}
    </aside>
  )
}
