import type { Infer, Shape } from '@haraka/config/schema'

/** `mcp.ini`. */
export const mcpConfigShape = {
  main: {
    /** Plain installs leave MCP off; `haraka quickstart` and the suite turn it on. */
    enabled: 'bool=false',
    /**
     * Base URL of the MCP resource (`https://mail.example.com`) when a request's Host is not one of this server's names
     * (config/me, the static site's hosts, a name on its certificates, a local mail domain). A request on one of its
     * names is the resource on its own origin. Empty = each request's origin.
     */
    public_url: 'string=',
    /** Scopes this server offers; tools of other scopes do not exist here. */
    scopes:
      'list=mail:read,mail:write,mail:send,calendar:read,calendar:write,contacts:read,contacts:write,filters:write,files:read,files:write,admin',
    /** Scopes a client is asked for first (the 401 challenge, RFC 9728 scopes_supported); more by step-up. */
    default_scopes: 'list=mail:read,mail:write,calendar:read,contacts:read',
    /** Browser origins allowed to call /mcp besides this server's own (e.g. http://localhost:6274 for the MCP Inspector). */
    origins: 'list=',
    /** HMAC key for multi-round-trip state (send confirmation); empty = a new key at each start. */
    state_secret: 'secret?',
  },
  limits: {
    /** tools/call per token per minute; 0 = unlimited. */
    calls_per_minute: 'int=60',
    /** Items one tool call returns. */
    max_results: 'int=50',
    /** Message bodies are cut at this many characters. */
    max_body_chars: 'int=20000',
    /** Largest request body. */
    max_request: 'bytes=1MB',
  },
  send: {
    /** Ask the user to confirm recipients and subject before mail_send, when the client supports elicitation. */
    confirm: 'bool=true',
  },
} as const satisfies Shape

export type McpConfig = Infer<typeof mcpConfigShape>
