/**
 * The shapes of the suite's config files that its public subpaths do not export (`config check`, the config
 * reference).
 */
export { i18nConfigShape } from './i18n-server.ts'
export { deliverSchema } from './deliver-service.ts'
export { listsSchema } from './lists-service.ts'
export { dmarcReportsShape } from './dmarc/service.ts'
export { storeShape } from './store-service.ts'
export { packConfigShape } from '#blob-pack'
export { davConfigShape } from '#dav'
export { filesConfigShape } from '#files'
export { imapConfigShape } from '#imap'
export { jmapConfigShape } from '#jmap'
export { managesieveConfigShape } from '#managesieve'
export { mcpConfigShape } from '#mcp'
export { pop3ConfigShape } from '#pop3'
export { adminConfigShape } from '#admin-ui'
export { autoconfigConfigShape } from '#autoconfig'
export { onboardConfigShape } from '#onboard'
export { retentionConfigShape } from '#retention'
export { webmailConfigShape } from '#webmail'
export { backupConfigShape } from './backup/config.ts'
