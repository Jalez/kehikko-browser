/**
 * Many DevTools-protocol clients over the ONE pipe Chrome was started with (`--remote-debugging-pipe`).
 * Pure: it is handed a pipe (`CdpPipe`) and clients (`MuxClient`) and does no I/O of its own, so it is
 * tested against a fake pipe (test/cdp-mux.test.ts).
 *
 * Chrome's pipe is one connection. Every client of the proxy — this module's own Playwright, a test's
 * `connectOverCDP`, Playwright MCP, the DevTools window — has to look, to itself, like a connection of
 * its own. That is done with flat sessions (`flatten`), the way Chrome itself serves several clients:
 *
 * - Each client gets a HOME session when it joins: the browser target (`Target.attachToBrowserTarget`)
 *   for a client of `/cdp/<token>`, or one page (`Target.attachToTarget`) for a client of
 *   `/cdp/<token>/devtools/page/<id>`, as Chrome's own `/devtools/page/<id>` socket is. What the client
 *   sends without a `sessionId` goes on its home session; what comes back on it goes to the client
 *   without one. So each client's `Target.setAutoAttach`, `setDiscoverTargets` and domain enables are
 *   its own, and Chrome sends each its own `attachedToTarget` events — two Playwrights never share one.
 * - Every id is rewritten: a client's `id` becomes one of the mux's, and the answer gets the client's
 *   back. Two clients both sending `id: 1` never take each other's answer.
 * - A session belongs to the client whose `Target.attachToTarget` answer or `Target.attachedToTarget`
 *   event created it (an event on a session belongs to that session's client). Its events go to that
 *   client alone; a message from another client naming it is answered with an error and not sent.
 * - Events on no session (the root connection, the mux's own) go to every client: there are few, and
 *   the mux's own home attachments are kept out of them.
 * - A client that leaves has its sessions detached, children first, so nothing it set up (an
 *   auto-attach that pauses new pages, a debugger) is left holding the browser.
 */

/** Chrome's end of the pipe, whole messages each way (the NUL framing is `framer`'s). */
export interface CdpPipe {
  send(message: string): void
}

/** One client of the proxy: a WebSocket, as the mux needs it. */
export interface MuxClient {
  send(message: string): void
  close(code: number, reason: string): void
}

/** What a client's home session is: the browser, or one page target. */
export type Home = { kind: 'browser' } | { kind: 'page'; targetId: string }

/** A joined client, as its socket drives it. */
export interface Joined {
  /** A message the client sent. */
  heard(message: string): void
  /** The client's socket closed. */
  left(): void
}

type Json = Record<string, unknown>

interface Client {
  socket: MuxClient
  /** Its home session, once Chrome has answered; until then what it sends waits in `waiting`. */
  home: string | null
  waiting: string[]
  /** Every session it owns, the home included, in the order they were made. */
  sessions: Set<string>
  gone: boolean
}

type Pending =
  | { kind: 'client'; client: Client; id: unknown; method: string }
  | { kind: 'own'; done: (message: Json) => void }

/** How the client is told a session is not its own: Chrome's own words for an unknown session. */
const NOT_YOURS = { code: -32001, message: 'Session with given id not found.' }

/** A message Chrome sends, as JSON; null when it is not one. */
function parse(message: string): Json | null {
  try {
    const value = JSON.parse(message) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null
  } catch {
    return null
  }
}

export class CdpMux {
  private next = 1
  private pending = new Map<number, Pending>()
  private owners = new Map<string, Client>()
  private homes = new Map<string, Client>()
  private clients = new Set<Client>()
  private closed = false

  constructor(private readonly pipe: CdpPipe) {}

  /** How many clients are joined. */
  get size(): number {
    return this.clients.size
  }

  /** A command of the mux's own, on the root connection (no session), answered with Chrome's whole reply. */
  command(method: string, params: Json = {}): Promise<Json> {
    if (this.closed) return Promise.reject(new Error('The browser has closed.'))
    return new Promise((done) => {
      const id = this.next++
      this.pending.set(id, { kind: 'own', done })
      this.pipe.send(JSON.stringify({ id, method, params }))
    })
  }

  /** A client joins: its home session is asked for at once, and what it sends meanwhile waits. */
  join(socket: MuxClient, home: Home): Joined {
    const client: Client = { socket, home: null, waiting: [], sessions: new Set(), gone: false }
    if (this.closed) {
      socket.close(1011, 'The browser has closed.')
      return { heard: () => {}, left: () => {} }
    }
    this.clients.add(client)
    const asked = home.kind === 'browser'
      ? this.command('Target.attachToBrowserTarget')
      : this.command('Target.attachToTarget', { targetId: home.targetId, flatten: true })
    void asked.then((reply) => {
      const result = reply.result as Json | undefined
      const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : null
      if (!sessionId) {
        this.drop(client)
        socket.close(1011, home.kind === 'page' ? 'No such page.' : 'The browser would not take another client.')
        return
      }
      if (client.gone) {
        this.pipe.send(JSON.stringify({ id: this.next++, method: 'Target.detachFromTarget', params: { sessionId } }))
        return
      }
      client.home = sessionId
      client.sessions.add(sessionId)
      this.owners.set(sessionId, client)
      this.homes.set(sessionId, client)
      for (const message of client.waiting.splice(0)) this.fromClient(client, message)
    })
    return {
      heard: (message) => {
        if (client.gone) return
        if (client.home === null) client.waiting.push(message)
        else this.fromClient(client, message)
      },
      left: () => this.leave(client),
    }
  }

  /** A whole message from Chrome. */
  fromPipe(message: string): void {
    const m = parse(message)
    if (!m) return
    if (typeof m.id === 'number') {
      const pending = this.pending.get(m.id)
      if (!pending) return
      this.pending.delete(m.id)
      if (pending.kind === 'own') return pending.done(m)
      const { client, id, method } = pending
      if (client.gone) return
      const result = m.result as Json | undefined
      /* A session a client attached to is that client's. */
      if ((method === 'Target.attachToTarget' || method === 'Target.attachToBrowserTarget') && typeof result?.sessionId === 'string') this.own(client, result.sessionId)
      client.socket.send(JSON.stringify(this.toClient(client, { ...m, id })))
      return
    }
    const sessionId = typeof m.sessionId === 'string' ? m.sessionId : null
    const params = (m.params ?? {}) as Json
    if (sessionId === null) {
      /* The mux's own attachments, and their ends, are nobody else's news. */
      const about = typeof params.sessionId === 'string' ? params.sessionId : null
      if ((m.method === 'Target.attachedToTarget' || m.method === 'Target.detachedFromTarget') && about) {
        if (this.homes.has(about) || !this.owners.has(about)) {
          if (m.method === 'Target.detachedFromTarget') this.forget(about)
          return
        }
      }
      for (const client of this.clients) if (!client.gone) client.socket.send(message)
      return
    }
    const client = this.owners.get(sessionId)
    if (!client || client.gone) return
    if (m.method === 'Target.attachedToTarget' && typeof params.sessionId === 'string') this.own(client, params.sessionId)
    if (m.method === 'Target.detachedFromTarget' && typeof params.sessionId === 'string') this.forget(params.sessionId)
    client.socket.send(JSON.stringify(this.toClient(client, m)))
  }

  /** The pipe closed: Chrome is gone, and so is every client. */
  pipeClosed(): void {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pending.values()) if (pending.kind === 'own') pending.done({ error: { code: -32000, message: 'The browser has closed.' } })
    this.pending.clear()
    for (const client of [...this.clients]) {
      this.drop(client)
      client.socket.close(1001, 'The browser has closed.')
    }
  }

  private fromClient(client: Client, message: string): void {
    const m = parse(message)
    if (!m || m.id === undefined || typeof m.method !== 'string') return
    let sessionId = typeof m.sessionId === 'string' ? m.sessionId : null
    if (sessionId !== null && this.owners.get(sessionId) !== client) {
      client.socket.send(JSON.stringify({ id: m.id, sessionId, error: NOT_YOURS }))
      return
    }
    sessionId ??= client.home
    const id = this.next++
    this.pending.set(id, { kind: 'client', client, id: m.id, method: m.method })
    this.pipe.send(JSON.stringify({ ...m, id, sessionId }))
  }

  /** A message as the client sees it: on its home session, no session at all. */
  private toClient(client: Client, m: Json): Json {
    if (m.sessionId !== client.home) return m
    const { sessionId: _home, ...rest } = m
    return rest
  }

  private own(client: Client, sessionId: string): void {
    client.sessions.add(sessionId)
    this.owners.set(sessionId, client)
  }

  private forget(sessionId: string): void {
    const client = this.owners.get(sessionId)
    client?.sessions.delete(sessionId)
    this.owners.delete(sessionId)
    this.homes.delete(sessionId)
  }

  private drop(client: Client): void {
    client.gone = true
    this.clients.delete(client)
    for (const sessionId of client.sessions) {
      this.owners.delete(sessionId)
      this.homes.delete(sessionId)
    }
    for (const [id, pending] of this.pending) if (pending.kind === 'client' && pending.client === client) this.pending.delete(id)
  }

  /** A client left: each of its sessions is detached, the newest (the children) first, its home last. */
  private leave(client: Client): void {
    if (client.gone) return
    const sessions = [...client.sessions].reverse()
    this.drop(client)
    if (this.closed) return
    for (const sessionId of sessions) {
      this.pipe.send(JSON.stringify({ id: this.next++, method: 'Target.detachFromTarget', params: { sessionId } }))
    }
  }
}

/**
 * Chrome's pipe framing: each message is JSON followed by a NUL byte. Fed chunks as they arrive, it
 * calls `each` with every whole message; a message split across chunks is held until its NUL.
 */
export function framer(each: (message: string) => void): (chunk: Uint8Array | string) => void {
  const decoder = new TextDecoder()
  let held = ''
  return (chunk) => {
    held += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let at = held.indexOf('\0')
    while (at !== -1) {
      const message = held.slice(0, at)
      held = held.slice(at + 1)
      if (message) each(message)
      at = held.indexOf('\0')
    }
  }
}
