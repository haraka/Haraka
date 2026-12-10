import type { Cancellable, DnsResolver } from '@haraka/core'
import { is_public_suffix, ready as tldReady } from '@haraka/tld'

/** A DNS host the name servers identify; `publish`: onboard can write its records through the host's API. */
export interface DnsHostProvider {
  readonly id: string
  readonly name: string
  /** The host's help page on adding DNS records. */
  readonly docs: string
  readonly publish: boolean
}

export interface DnsHost {
  /** The zone apex holding the domain's records; null when no zone below the public suffix answers. */
  readonly zone: string | null
  /** The SOA primary name server (MNAME). */
  readonly primary: string | null
  readonly nameservers: readonly string[]
  readonly provider: DnsHostProvider | null
}

const HOSTS: readonly (DnsHostProvider & { readonly ns: RegExp })[] = [
  {
    id: 'route53',
    name: 'Amazon Route 53',
    ns: /(?:^|\.)awsdns-\d+\.(?:com|net|org|co\.uk)$/,
    docs: 'https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html',
    publish: true,
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    ns: /\.ns\.cloudflare\.com$/,
    docs: 'https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/',
    publish: true,
  },
  {
    id: 'digitalocean',
    name: 'DigitalOcean',
    ns: /^ns\d\.digitalocean\.com$/,
    docs: 'https://docs.digitalocean.com/products/networking/dns/how-to/manage-records/',
    publish: false,
  },
  {
    id: 'google',
    name: 'Google Cloud DNS',
    ns: /^ns-cloud-[a-z]\d+\.googledomains\.com$/,
    docs: 'https://cloud.google.com/dns/docs/records',
    publish: false,
  },
  {
    id: 'azure',
    name: 'Azure DNS',
    ns: /\.azure-dns\.(?:com|net|org|info)$/,
    docs: 'https://learn.microsoft.com/azure/dns/dns-operations-recordsets-portal',
    publish: false,
  },
  {
    id: 'godaddy',
    name: 'GoDaddy',
    ns: /\.domaincontrol\.com$/,
    docs: 'https://www.godaddy.com/help/manage-dns-records-680',
    publish: false,
  },
  {
    id: 'namecheap',
    name: 'Namecheap',
    ns: /\.registrar-servers\.com$/,
    docs: 'https://www.namecheap.com/support/knowledgebase/article.aspx/434/2237/how-do-i-set-up-host-records-for-a-domain/',
    publish: false,
  },
  {
    id: 'gandi',
    name: 'Gandi',
    ns: /\.gandi\.net$/,
    docs: 'https://docs.gandi.net/en/domain_names/common_operations/dns_records.html',
    publish: false,
  },
  {
    id: 'ovh',
    name: 'OVHcloud',
    ns: /\.ovh\.(?:net|ca)$/,
    docs: 'https://help.ovhcloud.com/csm/en-dns-edit-dns-zone?id=kb_article_view&sysparm_article=KB0051684',
    publish: false,
  },
  {
    id: 'hetzner',
    name: 'Hetzner',
    ns: /(?:\.ns\.hetzner\.(?:com|de)|\.first-ns\.de|\.second-ns\.(?:com|de))$/,
    docs: 'https://docs.hetzner.com/dns-console/dns/general/dns-overview/',
    publish: false,
  },
  {
    id: 'porkbun',
    name: 'Porkbun',
    ns: /\.porkbun\.com$/,
    docs: 'https://kb.porkbun.com/article/68-how-to-edit-dns-records',
    publish: false,
  },
  {
    id: 'linode',
    name: 'Akamai Cloud (Linode)',
    ns: /^ns\d\.linode\.com$/,
    docs: 'https://techdocs.akamai.com/cloud-computing/docs/manage-dns-records',
    publish: false,
  },
  {
    id: 'vultr',
    name: 'Vultr',
    ns: /^ns\d\.vultr\.com$/,
    docs: 'https://docs.vultr.com/introduction-to-vultr-dns',
    publish: false,
  },
  {
    id: 'dnsimple',
    name: 'DNSimple',
    ns: /\.dnsimple(?:-edge)?\.(?:com|net|org|info)$/,
    docs: 'https://support.dnsimple.com/articles/record-editor/',
    publish: false,
  },
  {
    id: 'fastmail',
    name: 'Fastmail',
    ns: /\.messagingengine\.com$/,
    docs: 'https://www.fastmail.help/hc/en-us/articles/360058753394-Custom-DNS-records',
    publish: false,
  },
  {
    id: 'ionos',
    name: 'IONOS',
    ns: /\.ui-dns\.(?:com|de|org|biz)$/,
    docs: 'https://www.ionos.com/help/domains/configuring-your-ip-address/',
    publish: false,
  },
  { id: 'he', name: 'Hurricane Electric', ns: /^ns\d\.he\.net$/, docs: 'https://dns.he.net/', publish: false },
]

const host = (name: string) => name.toLowerCase().replace(/\.$/, '')

/** The DNS host of the first name server one is known for; put the SOA primary first. */
export function dnsHostOf(nameservers: readonly string[]): DnsHostProvider | null {
  for (const ns of nameservers.map(host)) {
    const found = HOSTS.find((h) => h.ns.test(ns))
    if (found) return { id: found.id, name: found.name, docs: found.docs, publish: found.publish }
  }
  return null
}

/**
 * Finds the zone holding `domain` (the nearest name up the tree with an SOA, stopping before the public suffix,
 * whose registry zone is not the domain's) and names its DNS host from the SOA primary and the NS set.
 */
export async function detectDnsHost(domain: string, dns: DnsResolver, signal?: Cancellable): Promise<DnsHost> {
  await tldReady
  let name = host(domain)
  while (name.includes('.') && !is_public_suffix(name)) {
    const soa = (await dns.resolve(name, 'SOA', signal)).records[0]
    if (soa) {
      const primary = host(soa.nsname)
      const nameservers = (await dns.resolve(name, 'NS', signal)).records.map(host)
      return { zone: name, primary, nameservers, provider: dnsHostOf([primary, ...nameservers]) }
    }
    name = name.slice(name.indexOf('.') + 1)
  }
  return { zone: null, primary: null, nameservers: [], provider: null }
}
