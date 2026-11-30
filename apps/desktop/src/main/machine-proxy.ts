type SessionSource = {
  sessionFor(stale?: string): Promise<{ token: string; daemonUrl: string } | null>
  /** How to reach this machine, when not plain `fetch` (a direct machine: only its pinned certificate). */
  transport?(): typeof fetch
  /** The daemon could not be reached with a current session (the tunnel broke): reconnect. */
  connectionLost?(message: string): void
}

/** Request headers the page may not choose for the daemon; the session is added by the proxy. */
const DROPPED_HEADERS = ['authorization', 'cookie', 'host', 'origin', 'referer']

/**
 * Forwards `cotta://app/machines/<id>/…` from the page to that machine's daemon with this app's session, so the token
 * stays in the main process and every page request is same-origin. Bodies are buffered so a request refused because
 * the session lapsed (daemon restarted, client revoked and re-approved) can be retried once with a new one. A request
 * that cannot reach the daemon at all is not retried: it may have arrived, and the page reconciles writes by their
 * request id once the machine is back (stage 2 write contract).
 */
export function createMachineProxy(machines: (id: string) => SessionSource | undefined, fetchImpl: typeof fetch = fetch) {
  return async function forward(request: Request): Promise<Response | null> {
    const url = new URL(request.url)
    const match = url.pathname.match(/^\/machines\/([^/]+)(\/.*)$/)
    if (!match) return null
    const machine = machines(decodeURIComponent(match[1] ?? ''))
    if (!machine) return Response.json({ error: 'machine_not_found' }, { status: 404 })
    const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer()
    const headers = new Headers(request.headers)
    for (const name of DROPPED_HEADERS) headers.delete(name)
    const send = async (session: { token: string; daemonUrl: string }) => {
      headers.set('Authorization', `Bearer ${session.token}`)
      try {
        return await (machine.transport?.() ?? fetchImpl)(`${session.daemonUrl}${match[2]}${url.search}`, { method: request.method, headers, body, redirect: 'manual', signal: request.signal })
      } catch (error) {
        if (request.signal?.aborted) throw error
        machine.connectionLost?.(`The daemon could not be reached: ${error instanceof Error ? error.message : String(error)}`)
        return Response.json({ error: 'machine_unavailable' }, { status: 503 })
      }
    }
    let session = await machine.sessionFor()
    if (!session) return Response.json({ error: 'machine_unavailable' }, { status: 503 })
    let response = await send(session)
    if (response.status === 401) {
      session = await machine.sessionFor(session.token)
      if (!session) return Response.json({ error: 'machine_unavailable' }, { status: 503 })
      response = await send(session)
    }
    return response
  }
}
