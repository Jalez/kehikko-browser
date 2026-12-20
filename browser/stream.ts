import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'

import type { RunSockets } from 'kehikot-module-protocol/run'
import { WebSocketServer } from 'ws'

import { frameMessage } from '../src/lib/frame.ts'
import type { Home, Joined } from './cdp-mux.ts'
import { CDP_MOST_READ, serveCdp } from './cdp-proxy.ts'
import type { Engine, Listener } from './engine.ts'
import type { Panes } from './panes.ts'

/**
 * The socket between the browser and this module's own page: frames and page
 * state out, the person's pointer, wheel, keys and bar presses in.
 *
 * It lives on the server that serves the page, so it is the page's own origin:
 * on Vite's HTTP server through `ws` (`serveStream`, `noServer`), and on the
 * built server through Bun's own WebSocket (`streamSockets`, handed to the
 * protocol's `run`). What is said on it is `streamSession`, the same for both.
 * Two fences, both needed:
 *
 * - `fenced`: the handshake's `Origin` and `Host` must both be this module's
 *   own address on loopback. A page on another site, or a name that merely
 *   resolves to 127.0.0.1, is refused before the upgrade. On the built server
 *   it is the protocol's `socketFence`, the same rule in its words.
 * - The first message must carry the write ticket printed into `/app`, so only
 *   a page this server served can drive the browser.
 */

export const PATH = '/stream'

/** The largest message read from the page: an input event is a few bytes, a pasted text a few KiB. */
const MOST_READ = 256 * 1024
/** A viewer with this much still unsent skips frames and console lines rather than queueing seconds of them. */
const BEHIND = 2_000_000

export type Fenced = { ok: true; why: '' } | { ok: false; why: string }

export function fenced(headers: { origin?: string; host?: string }, port: number): Fenced {
  const allowed = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`])
  const origin = headers.origin
  if (!origin) return { ok: false, why: 'That handshake carried no Origin, so it did not come from a page.' }
  if (!allowed.has(origin)) return { ok: false, why: `${origin} is not this module's own page.` }
  const host = headers.host
  if (!host || !allowed.has(`http://${host}`)) return { ok: false, why: `${host ?? '(no host)'} is not this module's address.` }
  return { ok: true, why: '' }
}

/**
 * One viewer's socket as `streamSession` needs it, whichever server holds it.
 * `sendFrame` calls `done` once the frame has left (or was dropped), so that a
 * slow viewer is sent the next frame only after the last one went.
 */
export interface Connection {
  open: () => boolean
  /** Bytes queued on the socket and not yet sent. */
  buffered: () => number
  send: (text: string) => void
  /** A frame, as the binary message `frameMessage` makes. */
  sendFrame: (bytes: Uint8Array, done: () => void) => void
  close: (code: number, reason: string) => void
}

/** What a server tells a session: a message heard, or the socket gone. */
export interface StreamSession {
  heard: (text: string) => void
  ended: () => void
}

export function serveStream(http: Server, port: number, engine: Engine, ticket: string, log: (line: string) => void, panes: Panes | null = null): void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MOST_READ })
  /* The DevTools proxy's sockets, on the same server and port (`cdp-proxy.ts`). */
  serveCdp(http, engine.cdp, port)

  http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (request.url ?? '').split('?')[0]
    if (path !== PATH) return /* Vite's own HMR socket, and anything else, is not ours. */
    const fence = fenced({ origin: request.headers.origin, host: request.headers.host }, port)
    if (!fence.ok) {
      log(`browser: refused a stream: ${fence.why}`)
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      const held = streamSession(
        {
          open: () => ws.readyState === ws.OPEN,
          buffered: () => ws.bufferedAmount,
          send: (text) => ws.send(text),
          sendFrame: (bytes, done) => ws.send(bytes, { binary: true }, () => done()),
          close: (code, reason) => ws.close(code, reason),
        },
        engine,
        ticket,
        panes,
      )
      ws.on('message', (raw) => held.heard(String(raw)))
      ws.on('close', () => held.ended())
      ws.on('error', () => held.ended())
    })
  })
}

/**
 * The stream on the BUILT server (`serve.ts`), as the protocol's `run` takes it:
 * the same session, on Bun's own WebSocket. Bun's `send` says -1 when a message
 * was queued behind backpressure; a frame sent then is "gone" at the next
 * `drain`, which is when `ws.send`'s callback would have fired on Vite.
 */
/**
 * What a socket on the built server is: the page's stream, or a DevTools client of the proxy
 * (`cdp-proxy.ts`), which the protocol's `sockets.own` hands over after the proxy's own fence.
 */
export type SocketData =
  | { kind: 'stream'; held: StreamSession | null; drained: (() => void)[] }
  | { kind: 'cdp'; home: Home; joined: Joined | null }

export function streamSockets(
  engine: Engine,
  ticket: string,
  log: (line: string) => void,
  panes: Panes | null = null,
): { sockets: RunSockets<SocketData>; stopAll: () => void } {
  const live = new Set<StreamSession>()
  return {
    sockets: {
      paths: [PATH],
      data: () => ({ kind: 'stream', held: null, drained: [] }),
      own: (request, port) => {
        const judged = engine.cdp.judge(new URL(request.url).pathname, { host: request.headers.get('host'), origin: request.headers.get('origin') }, true, port)
        if (!judged) return null
        if (!judged.ok) return { refused: judged.why }
        if (judged.ask.kind !== 'socket') return { refused: 'not a socket address' }
        return { data: { kind: 'cdp', home: judged.ask.home, joined: null } }
      },
      open: (ws) => {
        const data = ws.data
        if (data.kind === 'cdp') {
          data.joined = engine.cdp.join(
            {
              /* A DevTools message dropped is a protocol broken: a client that far behind is closed instead. */
              send: (text) => {
                if (ws.send(text) === 0) ws.close(1013, 'Too far behind.')
              },
              close: (code, reason) => ws.close(code, reason),
            },
            data.home,
          )
          return
        }
        const held = streamSession(
          {
            open: () => ws.readyState === 1,
            buffered: () => ws.getBufferedAmount(),
            send: (text) => {
              ws.send(text)
            },
            sendFrame: (bytes, done) => {
              if (ws.send(bytes) === -1) data.drained.push(done)
              else done()
            },
            close: (code, reason) => ws.close(code, reason),
          },
          engine,
          ticket,
          panes,
        )
        data.held = held
        live.add(held)
      },
      message: (ws, message) => {
        const text = typeof message === 'string' ? message : new TextDecoder().decode(message)
        const data = ws.data
        if (data.kind === 'cdp') return data.joined?.heard(text)
        /* The read limit is the proxy's (one server, one limit); the page's stream keeps its own. */
        if (message.length > MOST_READ) return ws.close(1009, 'That message is too large.')
        data.held?.heard(text)
      },
      drain: (ws) => {
        if (ws.data.kind === 'stream') for (const done of ws.data.drained.splice(0)) done()
      },
      close: (ws) => {
        const data = ws.data
        if (data.kind === 'cdp') return data.joined?.left()
        for (const done of data.drained.splice(0)) done()
        const held = data.held
        if (!held) return
        live.delete(held)
        held.ended()
      },
      /* A stream's refusal and the proxy's: neither says a path (the proxy's may hold a key). */
      refused: (why) => log(`browser: refused a socket: ${why}`),
      maxPayloadLength: CDP_MOST_READ,
    },
    /* Every viewer stops watching when the process stops; the engine itself is closed by its owner. */
    stopAll: () => {
      for (const held of live) held.ended()
      live.clear()
    },
  }
}

type In = Record<string, unknown> & { t?: unknown }

const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

/**
 * One viewer: nothing is watched until the first message carries this process's
 * ticket; after that, frames, page state and the console go out and the
 * person's input comes in.
 */
export function streamSession(ws: Connection, engine: Engine, ticket: string, panes: Panes | null = null): StreamSession {
  let stop: (() => void) | null = null
  let stopPanes: (() => void) | null = null
  /* Counted as a viewer of the panes while on screen (`Panes.seen`). */
  let seeing = false
  const see = (on: boolean) => {
    if (!panes || seeing === on) return
    seeing = on
    panes.seen(on)
  }
  /* Each pane's frames go one at a time, like the page's: a slow viewer skips rather than queues. */
  const paneBusy = new Set<number>()
  let release: (() => void) | null = null
  let gone = false
  let busy = false
  /* The viewer's page is hidden by its host: news still goes, frames do not. */
  let hidden = false
  const send = (message: unknown) => {
    if (ws.open()) ws.send(JSON.stringify(message))
  }
  const listener: Listener = {
    frame(frame) {
      /* A slow viewer skips frames rather than queueing seconds of them. */
      const skip = hidden ? 'hidden' : busy ? 'busy' : !ws.open() ? 'closed' : ws.buffered() > BEHIND ? 'behind' : null
      if (skip) return engine.traceDelivery?.(skip)
      engine.traceDelivery?.('send')
      busy = true
      ws.sendFrame(frameMessage(frame), () => {
        engine.traceDelivery?.('sent')
        busy = false
      })
    },
    page: (state) => send({ t: 'page', ...state }),
    status: (status) => {
      if (release && status.state === 'ready') send({ t: 'native', on: true })
      if (release && status.state === 'failed') {
        release()
        release = null
        send({ t: 'native', on: false })
        void engine.ready().catch(() => {})
        return
      }
      send({ t: 'status', ...status, endpoint: engine.endpoint() })
    },
    dialog: (dialog) => send({ t: 'dialog', dialog }),
    /* View › Console, live. Text only: the page shows it as text. A viewer far behind skips lines; it reads /api/console when it opens the view. */
    said: (entry) => {
      if (ws.buffered() < BEHIND) send({ t: 'console', entry })
    },
    cleared: () => send({ t: 'console-clear' }),
    show: (view, id) => send({ t: 'show', view, id }),
    notice: (key, notice) => send({ t: 'notice', key, notice }),
  }

  const heard = (raw: string) => {
    if (gone) return
    let m: In
    try {
      m = JSON.parse(raw) as In
    } catch {
      return
    }
    if (!stop) {
      if (m.t !== 'hello' || m.ticket !== ticket) {
        gone = true
        ws.close(4003, 'This page is older than the server behind it. Reload it.')
        return
      }
      if (engine.usingNative?.()) {
        gone = true
        ws.close(4004, 'Another viewer owns this native page.')
        return
      }
      if (typeof m.devtools === 'string') {
        release = engine.claim(m.devtools)
        if (!release) send({ t: 'native', on: false })
      }
      void engine.resize({ width: num(m.width, 1280), height: num(m.height, 800) }, num(m.scale, 1))
      stop = engine.watch(listener)
      if (panes) {
        stopPanes = panes.watch({
          frame(n, frame) {
            if (hidden || paneBusy.has(n) || !ws.open() || ws.buffered() > BEHIND) return
            paneBusy.add(n)
            ws.sendFrame(frameMessage(frame, n), () => paneBusy.delete(n))
          },
          state: (state) => send({ t: 'pane', ...state }),
          closed: (key) => send({ t: 'pane-closed', key }),
        })
        see(true)
      }
      return
    }
    void handle(m).catch((error: unknown) => send({ t: 'said', text: error instanceof Error ? error.message : String(error) }))
  }

  /* Once: a socket that closes after an error reports both. */
  const ended = () => {
    if (gone) return
    gone = true
    stop?.()
    release?.()
    stopPanes?.()
    see(false)
  }

  async function handle(m: In): Promise<void> {
    /* A pane's own input and bar (protocol 2.166.0): `pane` names it as `<sender>/<slot>`. */
    if (typeof m.pane === 'string' && panes) return pane(panes, m.pane, m)
    switch (m.t) {
      case 'size':
        return engine.resize({ width: num(m.width, 1280), height: num(m.height, 800) }, num(m.scale, 1))
      case 'mouse':
        return engine.mouse({
          type: String(m.type),
          x: num(m.x),
          y: num(m.y),
          button: String(m.button),
          buttons: num(m.buttons),
          clickCount: num(m.clickCount, 1),
          modifiers: num(m.modifiers),
        })
      case 'wheel':
        return engine.wheel({ x: num(m.x), y: num(m.y), dx: num(m.dx), dy: num(m.dy), modifiers: num(m.modifiers) })
      case 'key':
        return engine.key({
          type: m.type === 'up' ? 'up' : 'down',
          key: String(m.key ?? ''),
          code: String(m.code ?? ''),
          keyCode: num(m.keyCode),
          modifiers: num(m.modifiers),
          repeat: m.repeat === true,
        })
      case 'composition':
        return engine.compose(String(m.text ?? '').slice(0, 100000))
      case 'text':
        return engine.insertText(String(m.text ?? ''))
      case 'copy':
        return send({ t: 'copied', text: await engine.selectedText() })
      case 'go':
        await engine.navigate(String(m.url ?? ''))
        return
      case 'back':
        await engine.back()
        return
      case 'forward':
        await engine.forward()
        return
      case 'reload':
        await engine.reload()
        return
      case 'stop':
        return engine.stop()
      case 'shown':
        hidden = m.on === false
        see(!hidden)
        return engine.shown(listener, !hidden)
      case 'dialog':
        return engine.answerDialog(m.accept === true, typeof m.text === 'string' ? m.text : undefined)
      case 'retry':
        await engine.ready()
        return
      case 'place': {
        /* The viewer stands at a place: its own page, kept ready or new (keep.ts). Answered to this viewer. */
        const key = typeof m.key === 'string' ? m.key.slice(0, 2000) : ''
        if (!key) return
        const placed = await engine.place(key, typeof m.projectPath === 'string' ? m.projectPath : null)
        return send({ t: 'placed', key, ...placed })
      }
      case 'sharp':
        return engine.setSharp(m.on === true)
      case 'as-is': {
        const key = typeof m.key === 'string' ? m.key : ''
        if (!key) return
        engine.setAsIs(key, m.on === true)
        return send({ t: 'as-is', key, on: m.on === true })
      }
      default:
        return
    }
  }

  async function pane(on: Panes, key: string, m: In): Promise<void> {
    const box = { width: num(m.width, 640), height: num(m.height, 480) }
    switch (m.t) {
      case 'open':
        return on.open(key, String(m.url ?? ''), typeof m.at === 'string' ? m.at.slice(0, 40) : null, box, num(m.scale, 1))
      case 'size':
        return on.resize(key, box, num(m.scale, 1))
      case 'close':
        return on.close(key)
      case 'reload':
        return on.reload(key)
      case 'mouse':
        return on.mouse(key, { type: String(m.type), x: num(m.x), y: num(m.y), button: String(m.button), buttons: num(m.buttons), clickCount: num(m.clickCount, 1), modifiers: num(m.modifiers) })
      case 'wheel':
        return on.wheel(key, { x: num(m.x), y: num(m.y), dx: num(m.dx), dy: num(m.dy), modifiers: num(m.modifiers) })
      case 'key':
        return on.key(key, { type: m.type === 'up' ? 'up' : 'down', key: String(m.key ?? ''), code: String(m.code ?? ''), keyCode: num(m.keyCode), modifiers: num(m.modifiers), repeat: m.repeat === true })
      case 'text':
        return on.insertText(key, String(m.text ?? ''))
      case 'copy':
        return send({ t: 'copied', pane: key, text: await on.selectedText(key) })
      default:
        return
    }
  }

  return { heard, ended }
}
