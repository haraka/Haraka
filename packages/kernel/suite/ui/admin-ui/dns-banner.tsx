import type { JSX } from 'preact'
import { type DomainStatus, type DnsWarning, dnsCounts, dnsWarnings } from '../../src/admin-ui/dns-status.ts'
import { adminDns } from '../../src/admin-ui/dns.i18n.ts'
import { onboard } from '../../src/admin-ui/onboard.i18n.ts'
import { onboardText } from '../../src/admin-ui/onboard.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { Trans, useT } from './i18n.tsx'

const SHOWN = 6

function Item({ w, operator }: { w: DnsWarning; operator: boolean }): JSX.Element {
  const t = useT(adminDns)
  const o = useT(onboard)
  return (
    <li class="dns-banner-item" data-severity={w.severity} data-domain={w.domain} data-check={w.check.id}>
      <a class="dns-banner-link" href={w.href}>
        <Trans
          ns={adminDns}
          k="banner.item"
          values={{ record: w.label }}
          slots={{ domain: <strong class="mono">{w.domain}</strong> }}
        />
      </a>
      {operator && w.tenant ? <span class="dns-banner-tenant">{t('banner.tenant', { name: w.tenant })}</span> : null}
      <span class="dns-banner-msg">{onboardText(w.check.text, w.check.message, o)}</span>
    </li>
  )
}

/**
 * On every page while any domain's latest DNS check has problems: red for missing or wrong required records and
 * reverse DNS, amber for advice. Each line links to the domain's DNS page with that check highlighted.
 */
export function DnsBanner({ dns, operator }: { dns: readonly DomainStatus[]; operator: boolean }): JSX.Element | null {
  const t = useT(adminDns)
  const warnings = dnsWarnings(dns)
  if (warnings.length === 0) return null
  const { failing, warning } = dnsCounts(dns)
  const red = failing > 0
  const shown = red ? warnings.filter((w) => w.severity === 'error') : warnings
  const domainsWithProblems = [...new Set(shown.map((w) => w.domain))]
  return (
    <aside class={`dns-banner dns-banner-${red ? 'error' : 'warn'}`} aria-label={t('banner.label')}>
      <p class="dns-banner-head">
        <strong>{red ? t('banner.problems', { count: failing }) : t('banner.advice', { count: warning })}</strong>{' '}
        {domainsWithProblems.length === 1 ? (
          <a
            class="dns-banner-link"
            href={formatRoute({ view: 'domains', id: domainsWithProblems[0], sub: 'publish' })}
          >
            {t('banner.publish')}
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
          <Trans
            ns={adminDns}
            k="banner.more"
            values={{ count: shown.length - SHOWN }}
            slots={{
              link: (
                <a class="dns-banner-link" href={formatRoute({ view: 'domains' })}>
                  {t('banner.more.link')}
                </a>
              ),
            }}
          />
        </p>
      ) : null}
    </aside>
  )
}
