import { ticket } from 'kehikot-module-protocol/client'

import { readFrame } from '@/lib/frame'

/**
 * The page's half of the stream socket (`browser/stream.ts`): frames and page
 * state in, pointer, keys and bar presses out. Reconnects on its own, a second
 * apart, so a restarted server is picked up without a reload.
 */

export interface PageState {
  url: string
  title: string
  canBack: boolean
  canForward: boolean
  loading: boolean
}

export interface Status {
  state: 'idle' | 'starting' | 'ready' | 'failed'
  why: string | null
  endpoint: { ws: string } | null
}

export interface Dialog {
  type: string
  message: string
  defaultValue: string
}

/** A screencast frame: the JPEG's bytes as they came over the socket (`frame.ts`), or base64 text. */
export interface Frame {
  data: Blob | string
  width: number
  height: number
}

export interface StreamEvents {
  frame?(frame: Frame): void
  page?(state: PageState): void
  status?(status: Status): void
  dialog?(dialog: Dialog | null): void
  /** What was selected, for the person's clipboard: in the page in front, or in a pane (`pane`, 2.166.0). */
  copied?(text: string, pane?: string): void
  said?(text: string): void
  open?(connected: boolean): void
  /** One thing the page said, for View › Console. */
  console?(entry: ConsoleEntry): void
  consoleCleared?(): void
  /** An agent asked for a view (`show_view`). */
  show?(view: string, id: string | null): void
  /** The engine shows this place's own page: the one kept ready (`kept`), or a new blank one. */
  placed?(placed: Placed): void
  /** News about the page on screen at a place, for the footer: a newer version, a refresh that failed, or none. */
  notice?(key: string, notice: PageNotice): void
  /** Whether the page at a place is refreshed by itself (`asIs`: never). */
  asIs?(key: string, on: boolean): void
  /** 2.166.0: a pane's frame, by the pane's number. */
  paneFrame?(n: number, frame: Frame): void
  /** 2.166.0: what a pane shows now. */
  pane?(state: PaneState): void
  /** 2.166.0: a pane is gone (closed, or its page went). */
  paneClosed?(key: string): void
}

export interface PaneState {
  key: string
  n: number
  url: string
  title: string
  loading: boolean
}

/** Where the viewer sends a page's input and size: the page in front's socket, or one pane on it. */
export interface Sink {
  send(message: Record<string, unknown>): boolean
  resize(size: { width: number; height: number; scale: number }): void
}

export interface Placed {
  key: string
  kept: boolean
  asIs: boolean
}

export type PageNotice = { kind: 'newer' } | { kind: 'failed'; why: string } | null

export interface ConsoleEntry {
  n: number
  at: string
  kind: 'console' | 'exception' | 'network'
  level: 'debug' | 'log' | 'info' | 'warn' | 'error'
  text: string
  source: string | null
  page: string
  status?: number
  method?: string
}

export class Stream {
  private ws: WebSocket | null = null
  private closed = false
  private retry: ReturnType<typeof setTimeout> | null = null
  private size = { width: 1280, height: 800, scale: 1 }
  /* The viewer said its size (`resize`): what `start` is given is only a default, and never goes over it. */
  private sized = false
  private hidden = false
  private sharp = false

  constructor(private readonly events: StreamEvents) {}

  private endpoint?: string
  private native?: (on: boolean) => void

  start(size: { width: number; height: number; scale: number }, endpoint?: string, native?: (on: boolean) => void): void {
    this.endpoint = endpoint
    this.native = native
    if (!this.sized) this.size = size
    this.closed = false
    this.connect()
  }

  stop(): void {
    this.closed = true
    if (this.retry) clearTimeout(this.retry)
    this.ws?.close()
    this.ws = null
    this.events.open?.(false)
  }

  private connect(): void {
    const url = new URL('./stream', location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    url.search = ''
    url.hash = ''
    const ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    this.ws = ws
    let negotiating = !!this.endpoint
    ws.onopen = () => {
      if (this.ws !== ws) return
      ws.send(JSON.stringify({ t: 'hello', ticket: ticket(), devtools: this.endpoint, ...this.size }))
      if (this.hidden) ws.send(JSON.stringify({ t: 'shown', on: false }))
      if (this.sharp) ws.send(JSON.stringify({ t: 'sharp', on: true }))
      if (!negotiating) this.events.open?.(true)
    }
    ws.onmessage = (event) => {
      if (this.ws !== ws) return
      /* A frame is the one binary message; everything else is JSON text. */
      if (event.data instanceof ArrayBuffer) {
        const frame = readFrame(event.data)
        if (!frame) return
        const made = { data: new Blob([frame.image], { type: 'image/jpeg' }), width: frame.width, height: frame.height }
        if (frame.pane === 0) this.events.frame?.(made)
        else this.events.paneFrame?.(frame.pane, made)
        return
      }
      let m: Record<string, unknown>
      try {
        m = JSON.parse(String(event.data)) as Record<string, unknown>
      } catch {
        return
      }
      switch (m.t) {
        case 'native':
          this.native?.(m.on === true)
          this.endpoint = undefined
          if (negotiating) this.events.open?.(true)
          negotiating = false
          break
        case 'frame':
          this.events.frame?.(m as never)
          break
        case 'page':
          this.events.page?.(m as never)
          break
        case 'status':
          this.events.status?.(m as never)
          break
        case 'dialog':
          this.events.dialog?.((m.dialog as Dialog | null) ?? null)
          break
        case 'copied':
          this.events.copied?.(String(m.text ?? ''), typeof m.pane === 'string' ? m.pane : undefined)
          break
        case 'said':
          this.events.said?.(String(m.text ?? ''))
          break
        case 'console':
          if (m.entry && typeof m.entry === 'object') this.events.console?.(m.entry as ConsoleEntry)
          break
        case 'console-clear':
          this.events.consoleCleared?.()
          break
        case 'show':
          this.events.show?.(String(m.view ?? ''), typeof m.id === 'string' ? m.id : null)
          break
        case 'placed':
          if (typeof m.key === 'string') this.events.placed?.({ key: m.key, kept: m.kept === true, asIs: m.asIs === true })
          break
        case 'notice':
          if (typeof m.key === 'string') this.events.notice?.(m.key, noticeOf(m.notice))
          break
        case 'as-is':
          if (typeof m.key === 'string') this.events.asIs?.(m.key, m.on === true)
          break
        case 'pane':
          if (typeof m.key === 'string' && typeof m.n === 'number')
            this.events.pane?.({ key: m.key, n: m.n, url: String(m.url ?? ''), title: String(m.title ?? ''), loading: m.loading === true })
          break
        case 'pane-closed':
          if (typeof m.key === 'string') this.events.paneClosed?.(m.key)
          break
      }
    }
    ws.onclose = (event) => {
      if (this.ws !== ws) return
      this.ws = null
      this.native?.(false)
      this.endpoint = undefined
      this.events.open?.(false)
      if (event.code === 4003) {
        this.events.said?.(event.reason || 'This page is older than its server. Reload it.')
        return
      }
      if (!this.closed) this.retry = setTimeout(() => this.connect(), 1000)
    }
  }

  /** False when the socket is not open and the message went nowhere: the caller keeps what it meant to ask. */
  send(message: Record<string, unknown>): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(message))
    return true
  }

  /** Whether the host has this page on screen (`kehikot.visible`). Hidden, the server sends no frames; said again after a reconnect. */
  shown(on: boolean): void {
    if (this.hidden === !on) return
    this.hidden = !on
    this.send({ t: 'shown', on })
  }

  /** View › Sharp text, said to the server; said again after a reconnect. */
  setSharp(on: boolean): void {
    if (this.sharp === on) return
    this.sharp = on
    this.send({ t: 'sharp', on })
  }

  resize(size: { width: number; height: number; scale: number }): void {
    this.size = size
    this.sized = true
    this.send({ t: 'size', ...size })
  }

  /** One pane's input and size, on this socket: every message names the pane (`<sender>/<slot>`). */
  paneSink(key: string): Sink {
    return {
      send: (message) => this.send({ ...message, pane: key }),
      resize: (size) => void this.send({ t: 'size', pane: key, ...size }),
    }
  }
}

/** A notice off the wire, or null for anything it does not say. */
export function noticeOf(raw: unknown): PageNotice {
  const n = raw as { kind?: unknown; why?: unknown } | null
  if (n?.kind === 'newer') return { kind: 'newer' }
  if (n?.kind === 'failed') return { kind: 'failed', why: typeof n.why === 'string' ? n.why.slice(0, 200) : 'Couldn’t refresh.' }
  return null
}
