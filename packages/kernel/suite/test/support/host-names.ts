import { Agent, setGlobalDispatcher } from 'undici'

/**
 * Makes `fetch` reach this machine for every host name: a booking page is picked by the request's Host header, so a
 * test names the server's mail domain in its URLs (`http://cal.test:<port>`) and still connects to 127.0.0.1.
 */
export function reachHostNamesLocally(): void {
  setGlobalDispatcher(
    new Agent({
      connect: {
        lookup: (_host, options, callback) => {
          if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
          else callback(null, '127.0.0.1', 4)
        },
      },
    }),
  )
}
