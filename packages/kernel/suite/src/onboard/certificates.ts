import type { AcmeManager } from './acme/index.ts'

/** What the onboard routes and service use of the ACME manager (`src/acme`); tests can stand in a smaller one. */
export type AcmeManagerLike = Pick<
  AcmeManager,
  'responder' | 'certStore' | 'order' | 'getOrder' | 'orders' | 'failure' | 'certificates' | 'start' | 'stop'
>
