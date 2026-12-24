import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminCertificates = defineNamespace('admin-certificates', {
  title: 'Certificates',
  loading: 'Loading certificates…',
  installed: 'Installed',
  'installed.empty': 'No certificates issued through the admin API.',
  'installed.empty.detail': 'Listeners use the files in tls.ini.',
  'table.certificates': 'Certificates',
  'col.names': 'Names',
  'col.expires': 'Expires',
  'col.issuer': 'Issuer',
  'col.source': 'Source',
  'col.status': 'Status',
  'col.created': 'Created',
  'col.actions': 'Actions',
  'source.acme': 'acme',
  'source.file': 'file',
  orders: 'ACME orders',
  'orders.empty': 'No orders.',
  'order.pending': 'pending',
  'order.ready': 'ready',
  'order.valid': 'valid',
  'order.invalid': 'invalid',
  'order.refresh': 'Refresh',
  'form.title': 'Order a certificate (ACME HTTP-01)',
  'form.names': 'Host names (space or comma separated)',
  'form.submit': 'Order certificate',
  'form.notHosts': 'Not host names: {names}',
  'form.noneGiven': '(none given)',
  'form.ordered': 'Ordered a certificate for {names}',
} as const)

registerCatalog('admin-certificates', 'fr-CA', () => import('./certificates.fr-CA.ts'))
