export * from './protocol.ts'
export { type JsonSchema, validate } from './schema.ts'
export * from './tools.ts'
export { createMcpServer, type McpServer, type McpServerOptions, type Received } from './server.ts'
export {
  type BearerVerifier,
  createMcpHttp,
  decodeHeaderValue,
  MCP_PATH,
  type McpHttp,
  type McpHttpOptions,
  RESOURCE_METADATA_PATH,
} from './http.ts'
export { type JmapBackend, USING as JMAP_USING } from './jmap/backend.ts'
export { filesTools } from './jmap/files.ts'
export { mailTools } from './jmap/mail.ts'
export { calendarTools, contactTools, filterTools } from './jmap/pim.ts'
export { type McpConfig, mcpConfigShape } from './config.ts'
export { allowScope, mcpService, mcpService as service, mcpServiceFactory, type McpServiceOptions } from './service.ts'
export { VERSION } from './version.ts'
export { type AdminFetch, operatorTools, summariseMetrics } from './operator.ts'
export { runMcpStdio, type StdioOptions } from './stdio.ts'
