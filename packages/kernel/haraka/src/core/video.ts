/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import { HarakaError } from './errors.ts'
import { createServiceRef } from './services.ts'
import type { Cancellable } from './signal.ts'

/**
 * What a booking engine tells a video provider about one booking. No personal data beyond what the event has: the
 * visitor's name and address stay with the engine.
 */
export interface VideoBooking {
  /** The booking's stable id: its token's random part, the same through a move or a reschedule. */
  readonly id: string
  /** The page's address: the join paths are `/book/<slug>/j/<token>` and `/book/<slug>/h/<token>`. */
  readonly slug: string
  /** The visitor's signed token: the random part and its MAC. */
  readonly token: string
  readonly title: string
  /** Epoch ms. */
  readonly start: number
  readonly end: number
  /** The page's IANA zone. */
  readonly timeZone: string
}

export type VideoRole = 'host' | 'guest'

/** A meeting's two join paths, both on this server: core serves them and asks the provider for its URL. */
export interface VideoMeeting {
  /** Where the host joins: ALWAYS a path on this server (the engine authenticates the owner, then calls `join`). */
  readonly hostPath: string
  /** Where a visitor joins: a path on this server (checked against the booking and its time window). */
  readonly guestPath: string
}

/**
 * A video call provider (Jitsi, Zoom, Meet): an optional npm plugin that provides `videoProviderRef` in its `setup`.
 * One per server: a second registration fails the start, naming both.
 */
export interface VideoProvider {
  /** `'jitsi'`; the JMAP session tells the webmail which one is loaded. */
  readonly id: string
  /** A meeting for a new booking. Throw VideoProviderError('unavailable', …) to fall back to no video. */
  meeting(booking: VideoBooking, signal?: Cancellable): Promise<VideoMeeting>
  /**
   * The provider's join URL for someone core has already authenticated/authorised. Core never passes a session.
   * `role` is 'host' only for the booking's owner (verified by core against a signed-in webmail session).
   */
  join(booking: VideoBooking, role: VideoRole, signal?: Cancellable): Promise<string>
}

/** The two join paths of a booking, both served by the booking pages' mount; what `meeting` returns. */
export const joinPaths = (slug: string, token: string): VideoMeeting => ({
  hostPath: `/book/${slug}/h/${token}`,
  guestPath: `/book/${slug}/j/${token}`,
})

export type VideoProviderErrorCode = 'unavailable'

/** The provider cannot serve this meeting just now; the booking goes on without video. */
export class VideoProviderError extends HarakaError<VideoProviderErrorCode> {}

export const videoProviderRef = createServiceRef<VideoProvider>('video.provider')
