import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as haraka from 'haraka'
import type {
  AttemptEnd,
  DelayInfo,
  DeferInfo,
  DeliveryAttempt,
  DeliveryContext,
  DeliveryCtx,
  DeliveryReport,
  DirectoryBackend,
  Destination,
  EnqueueRequest,
  Locale,
  MxHost,
  OutboundHooks,
  Principal,
  PublicFetchOptions,
  QueueItem,
  QueueRecipient,
  QueueRecipientStatus,
  QueueStore,
  RedisClient,
  RedisMulti,
  RedisReply,
  RedisValue,
  Relay,
  SaslMechanism,
  SaslService,
  SendTransContext,
  SendTransCtx,
  TlsAttempt,
  TlsPolicy,
  Translation,
} from 'haraka'

/** What a plugin author imports from `haraka` and used to need a subpath for. */

const values = [
  'queueStoreRef',
  'redisServiceRef',
  'Authenticator',
  'authPolicyRef',
  'createSaslService',
  'plainMechanism',
  'loginMechanism',
  'cramMd5Mechanism',
  'saslServiceRef',
  'defineNamespace',
  'registerCatalog',
  'loadCatalogs',
  'negotiate',
  'languageForPerson',
  'markup',
  'escapeHtml',
  'formatDate',
  'formatTime',
  'formatDateTime',
  'formatNumber',
  'formatPercent',
  'formatBytes',
  'formatList',
  'formatRelative',
  'formatDuration',
  'publicFetch',
  'readLimitedText',
] as const

/** Compiles only while each type is exported from the root; the hook table ties the outbound ones together. */
export type RootTypes = [
  AttemptEnd,
  DelayInfo,
  DeferInfo,
  DeliveryAttempt,
  DeliveryContext,
  DeliveryCtx<unknown>,
  DeliveryReport,
  DirectoryBackend,
  Destination,
  EnqueueRequest,
  Locale,
  MxHost,
  OutboundHooks['get_mx'],
  Principal,
  PublicFetchOptions,
  QueueItem,
  QueueRecipient,
  QueueRecipientStatus,
  QueueStore,
  RedisClient,
  RedisMulti,
  RedisReply,
  RedisValue,
  Relay,
  SaslMechanism,
  SaslService,
  SendTransContext,
  SendTransCtx<unknown>,
  TlsAttempt,
  TlsPolicy,
  Translation<{ readonly a: string }>,
]

describe('root exports', () => {
  for (const name of values) {
    it(`exports ${name}`, () => {
      assert.notEqual((haraka as Record<string, unknown>)[name], undefined)
    })
  }
})
