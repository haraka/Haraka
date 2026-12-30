import type { ServiceFactory } from 'haraka'

export const service: ServiceFactory = () => ({
  name: 'public_hello',
  http: [
    {
      prefix: '/hello',
      auth: 'none',
      handle: async () => Response.json({ hello: 'world' }),
    },
    {
      prefix: '/api/v2/x',
      auth: 'operator',
      handle: async (request) => Response.json({ path: new URL(request.url).pathname }),
    },
  ],
})
