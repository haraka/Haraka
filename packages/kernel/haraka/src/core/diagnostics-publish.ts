import diagnostics_channel from 'node:diagnostics_channel'
import type { DiagnosticChannelName, DiagnosticChannels } from './diagnostics.ts'

const channels = new Map<string, diagnostics_channel.Channel>()

/** The runtime side of one `DiagnosticChannels` name; every publisher shares the channel object. */
export function diagnosticChannel<N extends DiagnosticChannelName>(name: N) {
  let channel = channels.get(name)
  if (channel === undefined) {
    channel = diagnostics_channel.channel(name)
    channels.set(name, channel)
  }
  return channel as diagnostics_channel.Channel<DiagnosticChannels[N]>
}

/** Publishes a typed diagnostics message; nothing is built when nobody subscribes. */
export function publishDiagnostic<N extends DiagnosticChannelName>(name: N, message: DiagnosticChannels[N]): void {
  const channel = diagnosticChannel(name)
  if (channel.hasSubscribers) channel.publish(message)
}
