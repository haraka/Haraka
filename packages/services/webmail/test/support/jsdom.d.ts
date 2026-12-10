/** The part of jsdom (MIT) the sanitiser test uses; @types/jsdom is not installed for this one constructor. */
declare module 'jsdom' {
  export class JSDOM {
    constructor(html?: string)
    readonly window: unknown
  }
}
