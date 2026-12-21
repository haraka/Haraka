import type { ServiceFactory } from 'haraka'
import { requireFilesScope, webAuthServiceRef } from '#auth'

/** An HTTP mount that authenticates like a file mount: the test boots it as a service. */
export const service: ServiceFactory = (ctx) => ({
  name: 'files-probe',
  http: [
    {
      prefix: '/files-probe',
      auth: 'user',
      async handle(request, signal, client) {
        const verified = await requireFilesScope(ctx.services.get(webAuthServiceRef), request, client, signal)
        return verified.ok ? new Response('ok') : verified.response
      },
    },
  ],
})
