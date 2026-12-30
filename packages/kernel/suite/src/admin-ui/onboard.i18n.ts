import { defineNamespace, registerCatalog } from 'haraka/i18n'

// Prose the onboarding server writes for the admin UI: the doctor's checks, DNS record purposes, publish plans and
// blocklist answers. The server sends each as `{ code, params }` (the keys below) and keeps the English sentence in
// `message`, `purpose`, `reason` and `meanings` for API clients; the admin UI renders the codes in the person's language.
export const onboard = defineNamespace('admin-onboard', {
  'check.lookup-failed': 'Could not look up {lookup} ({resolver}): {reason}. This is not a verdict on the record.',
  'check.resolver.system': "this server's resolver",
  'check.resolver.authority': '{zone} name servers',
  'check.reason.timeout': 'no answer in time',
  'check.reason.servfail': 'SERVFAIL answer',
  'check.reason.refused': 'query refused',
  'check.reason.aborted': 'check cancelled',
  'check.reason.other': '{detail}',
  'check.https-waiting':
    "{url} is not reachable yet: this server's resolver does not show the DNS record of its host, so it cannot connect. The next check asks again.",
  'check.tlsa-unsupported': 'Cannot check TLSA here: {detail}',
  'check.ptr.missing':
    '{ip} has no reverse DNS (PTR): Gmail, Outlook and most receivers reject or junk mail from an address without one. Ask your hosting provider (whoever gave you {ip}) to set its PTR to {mx}.',
  'check.ptr.other-name':
    '{ip} points back to {names}, not {mx}, the name this server greets with: receivers expect them to match. Ask your hosting provider (whoever gave you {ip}) to set its PTR to {mx}.',
  'check.ptr.other-name-aws':
    '{ip} points back to {names}, not {mx}, the name this server greets with: receivers expect them to match. Ask your hosting provider (whoever gave you {ip}) to set its PTR to {mx}. On AWS, set it on the Elastic IP: {command} (the A record of {mx} must point to {ip} first).',
  'check.ptr.no-forward':
    '{name} does not resolve back to {ip}: receivers check that reverse and forward DNS agree. Set {type} {name} {ip}.',
  'check.https-unreachable': '{url} is not reachable over verified HTTPS',
  'check.policy.status': '{url} answered {status}',
  'check.policy.too-large': '{url} serves a policy larger than 64 KiB',
  'check.policy.different': '{url} serves a different policy',
  'check.well-known.not-redirect': '{url} answered {status}; it must redirect to {expected}',
  'check.well-known.wrong-target': '{url} redirects to {target}; expected {expected}',
  'check.port25.blocked':
    'Outbound port 25 looks blocked: this server could not connect to a public mail server. Mail to other domains stays queued until it opens. Most clouds block it for new accounts (AWS: request removal of the email sending limitation; Google Cloud never opens it): ask your hosting provider.',
  'check.pending': {
    one: 'Published on the {zone} name servers. DNS caches can hold the old answer for up to {count} minute, so some receivers do not see it yet.',
    other:
      'Published on the {zone} name servers. DNS caches can hold the old answer for up to {count} minutes, so some receivers do not see it yet.',
  },
  'check.pending-aged': {
    one: 'Published on the {zone} name servers {age} min ago. No independent resolver shows it yet; DNS caches can hold the old answer for up to {count} more minute.',
    other:
      'Published on the {zone} name servers {age} min ago. No independent resolver shows it yet; DNS caches can hold the old answer for up to {count} more minutes.',
  },
  'check.stale':
    'The {zone} name servers have this record, but no resolver shows it {age} min after publishing, longer than the zone lets caches hold the old answer ({count} min). Check that the domain’s NS records at its registrar name these servers.',
  'check.missing.mx': 'No MX record: mail for {name} cannot reach this server. Set {type} {name} {value}',
  'check.missing.spf': 'No SPF record: mail from this server will fail SPF. Set {type} {name} {value}',
  'check.missing.dkim':
    "No DKIM key record: receivers cannot verify this server's signatures, so DKIM and DMARC fail. Set {type} {name} {value}",
  'check.missing.dmarc':
    "No DMARC record: receivers apply no policy to mail forged in the domain's name and send no reports. Set {type} {name} {value}",
  'check.missing.address':
    'No {type} record for {name}: clients cannot connect, and the certificate for {name} cannot be issued. Set {type} {name} {value}',
  'check.missing.other': 'No {type} record {name}: {purpose}. Set {type} {name} {value}',
  'check.wrong.address':
    '{name} resolves to {found}, not {value}: clients cannot connect, and the certificate for {name} cannot be issued. Set {type} {name} {value}',
  'check.wrong.generic': '{name} has {found}. Set {type} {name} {value}',
  'check.wrong.path': 'The context path differs. Set {type} {name} {value}',
  'check.wrong.spf-duplicate':
    '{count} SPF records at {name}: receivers treat that as a permanent error, so SPF fails for all mail (RFC 7208 §3.2). Merge them into one. Set {type} {name} {value}',
  'check.wrong.duplicate':
    '{count} {kind} records at {name}: receivers treat that as an error; keep one. Set {type} {name} {value}',
  'check.wrong.dkim-key': 'The published DKIM key is a different key. Set {type} {name} {value}',
  'check.wrong.dkim-type': 'The published key type differs. Set {type} {name} {value}',
  'check.wrong.dmarc-policy': 'DMARC record without a valid p=. Set {type} {name} {value}',
  'check.wrong.mta-sts-id': 'The MTA-STS id is stale, so senders keep the old policy. Set {type} {name} {value}',
  'check.wrong.no-rua': 'No rua= report address. Set {type} {name} {value}',
  'check.wrong.spf-all': 'SPF allows every host (+all): anyone can send as {name}. Set {type} {name} {value}',
  'check.wrong.mx-null':
    "{name} publishes a null MX: it accepts no mail. Set {type} {name} {value} (only when moving the domain's mail here).",
  'check.wrong.mx-elsewhere':
    "Mail for {name} goes to {found}, not to this server. Set {type} {name} {value} (only when moving the domain's mail here).",
  'check.wrong.spf-missing': "SPF doesn't include {absent}: mail from this server will fail SPF. Set: {merged}",
  'check.warn.spf-indirect':
    'SPF does not list {absent} itself, only through include/redirect: make sure those cover this server, or set: {merged}',
  'check.warn.tlsa-unsigned': 'Published, but the answer was not DNSSEC-validated; DANE needs DNSSEC',
  'check.warn.dmarc-none': 'p=none only monitors; raise it to quarantine once reports are clean',
  'check.wrong.spf-lookups':
    'SPF needs more than {max} DNS lookups ({count}); receivers stop at {max} and SPF fails with a permanent error (RFC 7208 §4.6.4). Replace include: terms with ip4:/ip6: ranges, or drop senders the domain no longer uses.',
  'check.wrong.apex-cname':
    "{domain} is a CNAME to {target}: a CNAME hides every other record at its name, so MX, SPF and DMARC cannot work. Remove it; for a web site at the domain use your DNS host's ALIAS or CNAME flattening.",
  'check.wrong.dmarc-dkim-reject':
    'DMARC p=reject is published, but DKIM key {selector} does not verify yet: receivers will reject mail that fails SPF alignment, such as forwarded mail. Publish the DKIM key first, or set p=none until it verifies.',
  'check.wrong.dmarc-dkim-quarantine':
    'DMARC p=quarantine is published, but DKIM key {selector} does not verify yet: receivers will junk mail that fails SPF alignment, such as forwarded mail. Publish the DKIM key first, or set p=none until it verifies.',
  'purpose.mx': 'Delivers mail for the domain to this server',
  'purpose.address': 'Address of {host}',
  'purpose.address-ipv6': 'IPv6 address of {host}',
  'purpose.spf': 'SPF: which hosts may send as the domain',
  'purpose.dkim.active': 'DKIM public key of the signing key',
  'purpose.dkim.pending': 'DKIM public key of the next key (rotation)',
  'purpose.dkim.retired':
    'DKIM public key of a retired key: mail signed with it is still being verified; keep it until {until}',
  'purpose.dkim.retired-unneeded': 'DKIM public key of a retired key: no longer needed',
  'purpose.dmarc': 'DMARC: what receivers do with mail that fails SPF and DKIM alignment',
  'purpose.mta-sts': 'MTA-STS: senders must use verified TLS to the MX hosts',
  'purpose.mta-sts-host': 'Serves the MTA-STS policy over HTTPS (the certificate must name this host)',
  'purpose.tls-rpt': 'TLS-RPT: where senders report TLS failures',
  'purpose.srv.submissions': 'Mail clients: submission over TLS',
  'purpose.srv.submission': 'Mail clients: submission with STARTTLS',
  'purpose.srv.imaps': 'Mail clients: IMAP over TLS',
  'purpose.srv.imap': 'Mail clients: IMAP with STARTTLS',
  'purpose.srv.imap-none': 'Mail clients: no cleartext IMAP',
  'purpose.srv.pop3s': 'Mail clients: POP3 over TLS',
  'purpose.srv.pop3': 'Mail clients: POP3 with STARTTLS',
  'purpose.srv.pop3-none': 'Mail clients: no cleartext POP3',
  'purpose.srv.jmap': 'JMAP clients (RFC 8620 §2.2)',
  'purpose.dav.caldav': 'Calendar clients (CalDAV), RFC 6764',
  'purpose.dav.carddav': 'Contacts clients (CardDAV), RFC 6764',
  'purpose.dav.caldav-path': 'Calendar clients (CalDAV): the context path',
  'purpose.dav.carddav-path': 'Contacts clients (CardDAV): the context path',
  'purpose.dav.caldav-none': 'Calendar clients (CalDAV): no cleartext CalDAV',
  'purpose.dav.carddav-none': 'Contacts clients (CardDAV): no cleartext CardDAV',
  'purpose.autoconfig': 'Thunderbird autoconfiguration',
  'purpose.autodiscover': 'Outlook Autodiscover',
  'purpose.tlsa': 'DANE: the MX certificate key (needs DNSSEC; update before the key changes)',
  'plan.manual': "{name} is outside the zone {zone}: publish it where that name's zone is hosted.",
  'plan.replaces-owned': 'Replaces {found}, which this server published.',
  'plan.cname-conflict':
    '{name} has {found}; a CNAME shares its name with no other record, so publishing {type} {value} removes it.',
  'plan.proxied':
    'Cloudflare proxies {name} (orange cloud): mail servers and mail clients reach Cloudflare, not this server. Publishing sets it to DNS only.',
  'plan.unchanged': 'Already published',
  'plan.spf-updates': 'Updates {current}, which this server published, to {value}.',
  'plan.spf-covered': 'The SPF record already lists this server',
  'plan.nothing-new': 'nothing new',
  'plan.conflict.mx-null':
    "{name} publishes a null MX: it accepts no mail. Replacing the MX sends all mail for {name} to this server: do it only when moving the domain's mail here.",
  'plan.conflict.mx':
    "Mail for {name} goes to {exchanges} now. Replacing the MX sends all mail for {name} to this server: do it only when moving the domain's mail here.",
  'plan.conflict.spf': {
    one: 'SPF record {found} already published; a domain may have only one. The merge keeps {kept} and adds {added}.',
    other:
      'SPF records {found} already published; a domain may have only one. The merge keeps {kept} and adds {added}.',
  },
  'plan.conflict.dmarc': "A DMARC record exists ({found}). Replacing it publishes this server's policy.",
  'plan.conflict.other': "{name} has {type} {found}. Replacing it publishes this server's value.",
  'dnsbl.meaning.spamhaus-sbl': 'SBL: a spam source or spam operation',
  'dnsbl.meaning.spamhaus-css': 'SBL CSS: a snowshoe spam source',
  'dnsbl.meaning.spamhaus-xbl': 'XBL: an exploited host (malware, botnet, open proxy)',
  'dnsbl.meaning.spamhaus-drop': 'DROP: a hijacked or criminal network',
  'dnsbl.meaning.spamhaus-pbl': 'PBL: an end-user address range that should not send mail directly',
  'dnsbl.meaning.mailspike-l5': 'L5: the worst reputation',
  'dnsbl.meaning.mailspike-l4': 'L4: a very bad reputation',
  'dnsbl.meaning.mailspike-l3': 'L3: a bad reputation',
  'dnsbl.meaning.virusfree-botnet': 'a botnet member',
  'dnsbl.meaning.spamcop': 'mail from it was reported as spam by SpamCop users',
  'dnsbl.meaning.senderscore': 'Validity RPBL: a poor sender reputation',
  'dnsbl.unchecked.empty': 'an empty answer',
  'dnsbl.unchecked.refused-misspelt': 'the list refused the query: the zone name is misspelt',
  'dnsbl.unchecked.refused-open-resolver':
    'the list refused the query: it came through a public or open resolver (use your own resolver, or a Spamhaus DQS key)',
  'dnsbl.unchecked.refused-too-many':
    'the list refused the query: too many queries (use a Spamhaus DQS key, or a resolver of your own)',
  'dnsbl.unchecked.refused': 'the list refused the query ({answer})',
  'dnsbl.unchecked.unexpected': 'an unexpected answer: {answers}',
  'dnsbl.unchecked.timeout': 'no answer in time',
  'dnsbl.unchecked.servfail': "the list's name servers failed (SERVFAIL)",
  'dnsbl.unchecked.resolver-refused': 'the resolver refused the query',
  'dnsbl.unchecked.failed': 'the lookup failed: {detail}',
} as const)

registerCatalog('admin-onboard', 'fr-CA', () => import('./onboard.fr-CA.ts'))
