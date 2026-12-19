import type { VideoBooking, VideoProvider, VideoRole } from 'haraka'
import { joinPaths } from 'haraka'

/** A video call provider for the tests: rooms named by the booking, joined on meet.example. */
export const fakeVideoProvider: VideoProvider = {
  id: 'fake',
  meeting: async (b: VideoBooking) => joinPaths(b.slug, b.token),
  join: async (b: VideoBooking, role: VideoRole) => `https://meet.example/${role}/${b.id}`,
}
