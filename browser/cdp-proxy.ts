import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'

import type { Before } from 'kehikot-module-protocol/serve'
import { WebSocketServer } from 'ws'

import type { CdpMux, Home, Joined, MuxClient } from './cdp-mux.ts'

/**
 * The browser's DevTools protocol, and the only way to it: `ws://127.0.0.1:<module port>/cdp/<token>`.
 *
 * Chrome is started with `--remote-debugging-pipe` and no `--remote-debugging-port` (`engine.ts`), so it
 * listens on no port at all: before this, any process on the machine — another user's, a sandboxed app's,
 * a page that found the port — could open `http://127.0.0.1:<port>/json` and drive the person's browser,
 * logins and all. Now the pipe is this process's alone, and this proxy hands it on (`cdp-mux.ts`) only to
 * a client that holds the token:
 *
 * - **The token.** 32 random bytes, base64url, made afresh each time the browser starts (`open`), handed
 *   out only where the endpoint already was — the page's Run › Playwright endpoint… panel over its fenced
 *   doors, and the `cdp_endpoint` tool to an agent on its door. It is compared in constant time after a
 *   length check (`sameToken`) and never logged: a refusal says why, never the path.
 * - **The fence**, before the token: the `Host` must be this module's own loopback address (so a name
 *   somebody pointed at 127.0.0.1 — DNS rebinding — is not here), and the `Origin` absent (a program), this
 *   module's own page, or Chrome's own DevTools frontend (`devtools://devtools`, which no web page can
 *   claim). A web page on another site is refused even with the token.
 * - **`/json` only behind the token.** `GET /cdp/<token>/json/version` and `/json/list` answer as Chrome's
 *   own would, with every `webSocketDebuggerUrl` pointing back here, so a client that starts from an HTTP
 *   endpoint finds its way. Without the token there is no `/json` anywhere.
 * - `/cdp/<token>/devtools/page/<id>` is a client of one page, as Chrome's `/devtools/page/<id>` is: the
 *   DevTools frontend (`devtools.ts`) speaks to it.
 *
 * The same proxy on both servers: on Vite's HTTP server through `ws` (`serveCdp`, from `serveStream`), on
 * the built server through Bun's WebSocket (`streamSockets`, the protocol's `sockets.own`); the `/json`
 * reads through `before` on both.
 */

export const CDP_PREFIX = '/cdp/'

/** Bytes of randomness in a token: as many as the host's launch secret. */
export const TOKEN_BYTES = 32

/** The largest message read from a client: a DevTools command can carry a file or a script. */
export const CDP_MOST_READ = 64 * 1024 * 1024

/** How long a `/json` read waits for Chrome. */
const JSON_WITHIN_MS = 5000

/** Chrome's own DevTools frontend, the one origin besides the module's that may open a socket here. */
export const DEVTOOLS_ORIGIN = 'devtools://devtools'

const TARGET = /^[A-Za-z0-9_-]{1,128}$/

export function mintToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url')
}

/** Whether `given` is the token, in constant time; a token of another length is refused before comparing. */
export function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export type Fenced = { ok: true; why: '' } | { ok: false; why: string }

/** The handshake's or request's `Host` and `Origin`, held to this module's own loopback address. Pure. */
export function cdpFence(headers: { host?: string | null; origin?: string | null }, port: number): Fenced {
  const own = [`127.0.0.1:${port}`, `localhost:${port}`]
  const host = headers.host ?? ''
  if (!own.includes(host)) return { ok: false, why: `${host || '(no host)'} is not this module's address.` }
  const origin = headers.origin
  if (origin && origin !== DEVTOOLS_ORIGIN && !own.some((one) => origin === `http://${one}`)) {
    return { ok: false, why: `${origin} is not this module's own page, and a page elsewhere may not drive this browser.` }
  }
  return { ok: true, why: '' }
}

/** What a path under `/cdp/<token>` asks for. */
export type CdpAsk = { kind: 'socket'; home: Home } | { kind: 'version' } | { kind: 'list' }

/**
 * What `path` asks of the proxy. `null`: not under `/cdp/`, not the proxy's. `'refused'`: under it, but
 * with no browser, the wrong token, or nothing there — one answer for all three, so a refusal tells a
 * guesser nothing. Pure.
 */
export function cdpAsk(path: string, token: string | null, upgrade: boolean): CdpAsk | 'refused' | null {
  if (!path.startsWith(CDP_PREFIX)) return null
  const rest = path.slice(CDP_PREFIX.length)
  const slash = rest.indexOf('/')
  const given = slash === -1 ? rest : rest.slice(0, slash)
  if (!token || !sameToken(given, token)) return 'refused'
  const sub = (slash === -1 ? '' : rest.slice(slash)).replace(/\/$/, '')
  if (upgrade) {
    if (sub === '' || sub === '/devtools/browser' || /^\/devtools\/browser\/[A-Za-z0-9_-]{1,128}$/.test(sub)) return { kind: 'socket', home: { kind: 'browser' } }
    const page = /^\/devtools\/page\/(.+)$/.exec(sub)?.[1]
    if (page && TARGET.test(page)) return { kind: 'socket', home: { kind: 'page', targetId: page } }
    return 'refused'
  }
  if (sub === '/json/version') return { kind: 'version' }
  if (sub === '/json' || sub === '/json/list') return { kind: 'list' }
  return 'refused'
}

/** A judged request: refused (with the status to answer and why, for the log), or what it asks. */
export type Judged = { ok: false; status: 403 | 404; why: string } | { ok: true; ask: CdpAsk }

export class CdpProxy {
  private mux: CdpMux | null = null
  private token: string | null = null

  constructor(
    private readonly port: () => number,
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** A browser started: its pipe is served under a new token, and every old one is void. */
  open(mux: CdpMux): void {
    this.mux = mux
    this.token = mintToken()
  }

  /** The browser is gone: nothing is served, and no token opens anything. */
  shut(mux?: CdpMux): void {
    if (mux && mux !== this.mux) return
    this.mux = null
    this.token = null
  }

  /** How many clients are attached now (this module's own Playwright among them). */
  clients(): number {
    return this.mux?.size ?? 0
  }

  /** The endpoint: the browser's WebSocket, or null while no browser runs. */
  url(): string | null {
    return this.token ? `ws://127.0.0.1:${this.port()}${CDP_PREFIX}${this.token}` : null
  }

  /** One page's socket without its scheme, as the DevTools frontend's `ws=` takes it. */
  pageSocket(targetId: string): string | null {
    if (!this.token || !TARGET.test(targetId)) return null
    return `127.0.0.1:${this.port()}${CDP_PREFIX}${this.token}/devtools/page/${targetId}`
  }

  /** What a request for `path` is: null when it is not the proxy's at all. */
  judge(path: string, headers: { host?: string | null; origin?: string | null }, upgrade: boolean, port: number = this.port()): Judged | null {
    if (!path.startsWith(CDP_PREFIX)) return null
    const fence = cdpFence(headers, port)
    if (!fence.ok) return { ok: false, status: 403, why: fence.why }
    const ask = cdpAsk(path, this.mux ? this.token : null, upgrade)
    if (ask === null) return null
    if (ask === 'refused') return { ok: false, status: upgrade ? 403 : 404, why: 'no browser, a wrong key, or nothing at that address' }
    return { ok: true, ask }
  }

  /** Say a refusal in the log, never the path it was asked on (the path may hold a key). */
  refused(why: string): void {
    this.log(`browser: refused a DevTools connection: ${why}`)
  }

  /** A client's socket joins the browser. A socket after the browser is gone is closed at once. */
  join(socket: MuxClient, home: Home): Joined {
    if (!this.mux) {
      socket.close(1011, 'The browser is not running.')
      return { heard: () => {}, left: () => {} }
    }
    return this.mux.join(socket, home)
  }

  /** `/json/version` or `/json/list`, as Chrome would answer them, pointing back here. */
  async read(ask: { kind: 'version' } | { kind: 'list' }): Promise<{ status: number; body: unknown }> {
    const mux = this.mux
    const url = this.url()
    if (!mux || !url) return { status: 404, body: 'Not found' }
    const within = <T>(promise: Promise<T>) =>
      Promise.race([promise, new Promise<never>((_, fail) => setTimeout(() => fail(new Error('The browser did not answer.')), JSON_WITHIN_MS))])
    if (ask.kind === 'version') {
      const reply = await within(mux.command('Browser.getVersion'))
      const v = (reply.result ?? {}) as Record<string, string>
      return {
        status: 200,
        body: {
          Browser: v.product,
          'Protocol-Version': v.protocolVersion,
          'User-Agent': v.userAgent,
          'V8-Version': v.jsVersion,
          'WebKit-Version': v.revision,
          webSocketDebuggerUrl: url,
        },
      }
    }
    const reply = await within(mux.command('Target.getTargets'))
    const infos = ((reply.result as { targetInfos?: { targetId: string; type: string; title: string; url: string }[] } | undefined)?.targetInfos ?? [])
    return {
      status: 200,
      body: infos
        .filter((one) => one.type === 'page' && TARGET.test(one.targetId))
        .map((one) => ({ description: '', id: one.targetId, title: one.title, type: one.type, url: one.url, webSocketDebuggerUrl: `ws://${this.pageSocket(one.targetId)}` })),
    }
  }

  /** The `/json` reads as a door of the module's own, on both servers (`before`). */
  readonly before: Before = async (request) => {
    const url = new URL(request.url)
    /* The address asked is built from the `Host` header on both servers; a `Request` that keeps no `Host` header still has it there. */
    const judged = this.judge(url.pathname, { host: request.headers.get('host') ?? url.host, origin: request.headers.get('origin') }, false)
    if (!judged) return null
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    if (!judged.ok) {
      this.refused(judged.why)
      return new Response(JSON.stringify('Not found'), { status: judged.status, headers })
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(JSON.stringify('Only GET'), { status: 405, headers })
    if (judged.ask.kind === 'socket') return new Response(JSON.stringify('That is a WebSocket'), { status: 400, headers })
    try {
      const read = await this.read(judged.ask)
      return new Response(JSON.stringify(read.body), { status: read.status, headers })
    } catch (error) {
      return new Response(JSON.stringify(error instanceof Error ? error.message : String(error)), { status: 503, headers })
    }
  }
}

/**
 * The proxy's sockets on a Node HTTP server (Vite's, or a test's): a handshake under `/cdp/` is judged and
 * joined; anything else is left to the server's other listeners.
 */
export function serveCdp(http: Server, proxy: CdpProxy, port: number): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: CDP_MOST_READ, perMessageDeflate: false })
  http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (request.url ?? '').split('?')[0] ?? ''
    const judged = proxy.judge(path, { host: request.headers.host, origin: request.headers.origin }, true, port)
    if (!judged) return
    if (!judged.ok || judged.ask.kind !== 'socket') {
      proxy.refused(judged.ok ? 'not a socket address' : judged.why)
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const home = judged.ask.home
    wss.handleUpgrade(request, socket, head, (ws) => {
      const joined = proxy.join({ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) }, home)
      ws.on('message', (raw) => joined.heard(String(raw)))
      ws.on('close', () => joined.left())
      ws.on('error', () => joined.left())
    })
  })
}
