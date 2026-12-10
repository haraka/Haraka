import Notes from '@haraka/notes'

/** Defines prototype getters/setters that read and write `this[holder][field]`: the compat view owns no copy of the state. */
export function stateAccessors(cls: { prototype: object }, holder: string, fields: Record<string, string>) {
  for (const [prop, field] of Object.entries(fields)) {
    Object.defineProperty(cls.prototype, prop, {
      get(this: Record<string, Record<string, unknown>>) {
        return (this[holder] as Record<string, unknown>)[field]
      },
      set(this: Record<string, Record<string, unknown>>, v: unknown) {
        ;(this[holder] as Record<string, unknown>)[field] = v
      },
      configurable: true,
      enumerable: true,
    })
  }
}

export interface Counts {
  accept: number
  tempfail: number
  reject: number
}

const counts = (): Counts => ({ accept: 0, tempfail: 0, reject: 0 })

/** v4-style session state. The legacy Connection is a view over it; native v4 code reads the same objects. */
export interface SessionState {
  uuid: string
  remote: {
    ip: string | null
    port: number | null
    host: string | null
    info: string | null
    closed: boolean
    is_private: boolean
    is_local: boolean
  }
  local: { ip: string | null; port: number | null; host: string; info: string }
  hello: { host: string | null; verb: string | null }
  tls: { enabled: boolean; advertised: boolean; verified: boolean; cipher: object; [k: string]: unknown }
  proxy: { allowed: boolean; ip: string | null; type: string | null; timer: unknown }
  notes: Notes
  results: unknown
  relaying: boolean
  phase: number
  tranCount: number
  rcptCount: Counts
  msgCount: Counts
  capabilities: string[] | null
  esmtp: boolean
  pipelining: boolean
  earlyTalker: boolean
  errors: number
  lastResponse: string | null
  currentLine: string | null
  hook: string | null
  startTime: number
}

export function newSession(uuid: string, phase: number): SessionState {
  const notes = new Notes()
  notes.tls = {}
  return {
    uuid,
    remote: { ip: '127.0.0.1', port: null, host: null, info: null, closed: false, is_private: false, is_local: false },
    local: { ip: null, port: null, host: 'haraka-test.example.com', info: 'Haraka' },
    hello: { host: null, verb: null },
    tls: { enabled: false, advertised: false, verified: false, cipher: {} },
    proxy: { allowed: false, ip: null, type: null, timer: null },
    notes,
    results: null,
    relaying: false,
    phase,
    tranCount: 0,
    rcptCount: counts(),
    msgCount: counts(),
    capabilities: null,
    esmtp: false,
    pipelining: false,
    earlyTalker: false,
    errors: 0,
    lastResponse: null,
    currentLine: null,
    hook: null,
    startTime: Date.now(),
  }
}

export interface TxnState {
  uuid: string
  mailFrom: unknown
  rcptTo: unknown[]
  notes: Notes
  results: unknown
  /** undefined until a plugin sets relaying while the transaction exists (connection.js:285-296). */
  relaying: boolean | undefined
  header: unknown
  messageStream: unknown
  parseBody: boolean | number
  dataBytes: number
  discardData: boolean
  msgStatus: unknown
  rcptCount: Counts
  banner: [string, string] | null
  mimePartCount: number
}

export function newTxn(uuid: string, header: unknown, messageStream: unknown): TxnState {
  const notes = new Notes()
  notes.skip_plugins = []
  return {
    uuid,
    mailFrom: null,
    rcptTo: [],
    notes,
    results: undefined,
    relaying: undefined,
    header,
    messageStream,
    parseBody: false,
    dataBytes: 0,
    discardData: false,
    msgStatus: undefined,
    rcptCount: counts(),
    banner: null,
    mimePartCount: 0,
  }
}
