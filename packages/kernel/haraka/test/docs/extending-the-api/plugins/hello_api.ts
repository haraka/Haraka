import { adminRoutesExtensionPoint, definePlugin, metricsServiceRef } from 'haraka'

export default definePlugin({
  name: 'hello_api',
  extends: ['haraka'],
  config: {
    file: 'hello_api.ini',
    schema: { main: { greeting: 'string=Hello' } },
  },
  setup(env) {
    let greeting = env.config.main.greeting
    env.onReload((config) => {
      greeting = config.main.greeting
    })
    const calls = env.services
      .get(metricsServiceRef)
      .counter('hello_api_calls_total', 'Calls to /api/v1/x/hello', ['name'])
    const routes = env.extensionPoint(adminRoutesExtensionPoint)

    routes.add({
      method: 'GET',
      path: '/x/hello/:name',
      scope: 'operator',
      handle(_request, params) {
        const name = params.name as string
        calls.inc({ name })
        env.log.info(`hello for ${name}`)
        return Response.json({ message: `${greeting}, ${name}` })
      },
    })

    routes.add({
      method: 'POST',
      path: '/x/echo',
      scope: 'operator',
      async handle(request) {
        const body = await request.json().catch(() => null)
        if (body === null || typeof body !== 'object') {
          return Response.json({ error: 'expected a JSON object' }, { status: 400 })
        }
        return Response.json(body, { status: 201 })
      },
    })
  },
})
