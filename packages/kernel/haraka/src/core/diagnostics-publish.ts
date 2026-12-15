import diagnostics_channel from 'node:diagnostics_channel'
import type { DiagnosticChannelName, DiagnosticChannels } from './diagnostics.ts'

const channels = new Map<string, diagnostics_channel.Channel>()

/** A channel whose `publish` takes only its message type (node:diagnostics_channel's takes `unknown`). */
export type DiagnosticChannel<M> = Omit<diagnostics_channel.Channel, 'publish'> & { publish(message: M): void }

/** The runtime side of one `DiagnosticChannels` name; every publisher shares the channel object. */
export function diagnosticChannel<N extends DiagnosticChannelName>(name: N): DiagnosticChannel<DiagnosticChannels[N]> {
  let channel = channels.get(name)
  if (channel === undefined) {
    channel = diagnostics_channel.channel(name)
    channels.set(name, channel)
  }
  return channel
}

/** Publishes a typed diagnostics message; nothing is built when nobody subscribes. */
export function publishDiagnostic<N extends DiagnosticChannelName>(name: N, message: DiagnosticChannels[N]): void {
  const channel = diagnosticChannel(name)
  if (channel.hasSubscribers) channel.publish(message)
}
