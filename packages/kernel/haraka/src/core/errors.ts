export interface HarakaErrorOptions {
  cause?: unknown
  /** True when retrying the same operation later may succeed: maps to 4xx / IMAP NO [UNAVAILABLE]. */
  temporary?: boolean
}

/**
 * The one error base for every package. `code` is a stable, upper-snake identifier that callers switch on;
 * packages narrow it with their own subclass (`StoreError`, `ConfigError`, ...). Messages are for humans only.
 */
export class HarakaError<Code extends string = string> extends Error {
  readonly code: Code
  readonly temporary: boolean

  constructor(code: Code, message: string, options: HarakaErrorOptions = {}) {
    super(message, { cause: options.cause })
    this.name = new.target.name
    this.code = code
    this.temporary = options.temporary ?? false
  }

  /**
   * An Error with the same fields from a package that does not import core (`@haraka/config/schema`'s `ConfigError`)
   * is a HarakaError too, so every `instanceof HarakaError` check treats it as one. Subclasses keep the prototype check.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    // biome-ignore lint/complexity/noThisInStatic: the class right of instanceof; a subclass keeps the prototype check
    if (this !== HarakaError) return Function.prototype[Symbol.hasInstance].call(this, value)
    return (
      value instanceof Error &&
      typeof (value as { code?: unknown }).code === 'string' &&
      typeof (value as { temporary?: unknown }).temporary === 'boolean'
    )
  }
}

export type AbortCode = 'ABORT_TIMEOUT' | 'ABORT_DISCONNECT' | 'ABORT_DRAIN' | 'ABORT_SHUTDOWN' | 'ABORT_CANCEL'

/**
 * The `reason` of every AbortSignal that core aborts. Code that catches an abort checks `signal.reason.code`, never the
 * error message. Signals from outside core (a user's `AbortSignal.timeout()`) may carry other reasons.
 */
export class AbortError extends HarakaError<AbortCode> {
  constructor(code: AbortCode, message: string) {
    super(code, message, { temporary: true })
  }
}

export type PluginFailure = 'throw' | 'reject' | 'timeout' | 'invalid-return'

/** A plugin crash as the kernel records it; the error policy (on_error) turns it into a decision. */
export class PluginError extends HarakaError<'PLUGIN_FAILED'> {
  readonly plugin: string
  readonly hook: string
  readonly failure: PluginFailure

  constructor(plugin: string, hook: string, failure: PluginFailure, cause?: unknown) {
    super('PLUGIN_FAILED', `plugin ${plugin} ${failure} in hook ${hook}`, { cause, temporary: true })
    this.plugin = plugin
    this.hook = hook
    this.failure = failure
  }
}

/**
 * The module `load` (a dynamic `import()` of the optional package `name`) resolves to, or CONFIG_INVALID naming what
 * `need`s it when the package is not installed. The `import()` stays at the call site: Node resolves from there.
 */
export async function importOptional<T>(load: Promise<T>, name: string, need: string): Promise<T> {
  try {
    return await load
  } catch (err) {
    const missing = (err as { code?: unknown }).code === 'ERR_MODULE_NOT_FOUND'
    if (!missing || !(err as Error).message.includes(`'${name}'`)) throw err
    throw new HarakaError('CONFIG_INVALID', `${need} needs ${name}: npm install ${name}`, { cause: err })
  }
}
