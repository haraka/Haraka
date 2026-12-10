/**
 * The provider group of a destination, as a metrics label (a domain must never be one). A message-exchange host
 * names the provider even for a tenant of it (Google Workspace, Microsoft 365); the consumer domains are the
 * fallback for a routing failure, where no host was reached.
 */
const BY_MX: readonly (readonly [RegExp, string])[] = [
  [/(^|\.)(google|googlemail)\.com$/, 'google'],
  [/\.mail\.protection\.outlook\.com$|(^|\.)microsoft\.com$/, 'microsoft'],
  [/\.yahoodns\.net$|(^|\.)(yahoo|aol)\.com$/, 'yahoo'],
  [/(^|\.)icloud\.com$|(^|\.)me\.com$/, 'apple'],
  [/\.amazonaws\.com$|(^|\.)amazon\.com$/, 'amazon'],
  [/\.mimecast\.com$/, 'mimecast'],
  [/\.pphosted\.com$/, 'proofpoint'],
  [/\.barracudanetworks\.com$/, 'barracuda'],
  [/\.trendmicro\.com$/, 'trendmicro'],
  [/\.sophos\.com$/, 'sophos'],
  [/(^|\.)zoho\.(com|eu)$/, 'zoho'],
  [/\.messagingengine\.com$/, 'fastmail'],
  [/\.yandex\.(net|ru|com)$/, 'yandex'],
  [/(^|\.)qq\.com$/, 'tencent'],
  [/\.qiye\.163\.com$|\.mxmail\.netease\.com$|(^|\.)(163|126)\.com$/, 'netease'],
  [/\.emig\.(net|com)$|(^|\.)(gmx\.(net|com)|web\.de|mail\.com)$/, 'gmx'],
  [/(^|\.)proton(mail)?\.(ch|me|com)$|(^|\.)pm\.me$/, 'proton'],
]

const BY_DOMAIN: Readonly<Record<string, string>> = {
  'gmail.com': 'google',
  'googlemail.com': 'google',
  'outlook.com': 'microsoft',
  'hotmail.com': 'microsoft',
  'live.com': 'microsoft',
  'yahoo.com': 'yahoo',
  'ymail.com': 'yahoo',
  'aol.com': 'yahoo',
  'icloud.com': 'apple',
  'me.com': 'apple',
  'mac.com': 'apple',
  'zoho.com': 'zoho',
  'proton.me': 'proton',
  'protonmail.com': 'proton',
  'qq.com': 'tencent',
  'foxmail.com': 'tencent',
  '163.com': 'netease',
  '126.com': 'netease',
  'gmx.net': 'gmx',
  'gmx.com': 'gmx',
  'web.de': 'gmx',
  'yandex.com': 'yandex',
  'fastmail.com': 'fastmail',
}

/** `google`, `microsoft`, ... for a known provider, else `other`; a relay is `relay`, our own domains `local`. */
export function providerOf(domain: string, mxHost?: string | null): string {
  if (mxHost) {
    const host = mxHost.toLowerCase()
    for (const [re, provider] of BY_MX) if (re.test(host)) return provider
  }
  return BY_DOMAIN[domain.toLowerCase()] ?? 'other'
}
