import type { BrowserContext, CDPSession, Page } from 'playwright-core'

import { normaliseAddress } from '../src/lib/address.ts'
import { keyEventParams, viewportFor, type KeyIn, type Size } from '../src/lib/input.ts'

/**
 * Panes (protocol 2.166.0): one page per sender and slot of `context.addresses`, shown side by side in this
 * module's one container so several views of one app are seen and used together. Each pane is its own page in the
 * same browser, with its own screencast, viewport and input; the page in front (`Engine`) is untouched by them.
 *
 * Panes are opened and closed by the person's page only (`pane-open` with the address the host handed over, and
 * `pane-close`): a pane is never opened by an agent's tool here. An address is opened again only when its `at`
 * moves, so a reload or a second viewer does not reload a pane.
 */

export interface PaneFrame {
  data: string
  width: number
  height: number
}

export interface PaneState {
  key: string
  /** The pane's number on this server: what its frames carry (`frameMessage`). Never 0, which is the page in front. */
  n: number
  url: string
  title: string
  loading: boolean
}

export interface PaneListener {
  frame?(n: number, frame: PaneFrame): void
  state?(state: PaneState): void
  closed?(key: string): void
}

/** What a pane needs of the engine: a page of its own that the engine leaves alone, and to let it go. */
export interface PaneHost {
  quietPage(): Promise<{ page: Page; context: BrowserContext }>
  release(page: Page): Promise<void>
}

/** How many panes at once: the protocol's `ADDRESS_SLOTS_MOST`. */
export const PANES_MOST = 8

const KEY = /^[a-z0-9.-]{1,80}\/[a-z][a-z0-9-]{0,29}$/

class Pane {
  session: CDPSession | null = null
  at: string | null = null
  size: Size & { scale: number } = { width: 640, height: 480, scale: 1 }
  casting = false
  loading = false

  constructor(
    readonly key: string,
    readonly n: number,
    readonly page: Page,
    private readonly context: BrowserContext,
    private readonly tell: Panes,
  ) {}

  async attach(): Promise<void> {
    const session = await this.context.newCDPSession(this.page)
    this.session = session
    session.on('Page.screencastFrame', (event: { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } }) => {
      void session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
      this.tell.frame(this.n, { data: event.data, width: Math.round(event.metadata.deviceWidth ?? this.size.width), height: Math.round(event.metadata.deviceHeight ?? this.size.height) })
    })
    this.page.on('framenavigated', (frame) => {
      if (frame === this.page.mainFrame()) this.tell.changed(this)
    })
    this.page.on('load', () => {
      this.loading = false
      this.tell.changed(this)
    })
    this.page.on('domcontentloaded', () => this.tell.changed(this))
    /* Its page went (the browser closed, or Chrome dropped it): the pane goes with it. */
    this.page.on('close', () => this.tell.gone(this))
    await this.applySize()
  }

  async applySize(): Promise<void> {
    await this.session?.send('Emulation.setDeviceMetricsOverride', { width: this.size.width, height: this.size.height, deviceScaleFactor: this.size.scale, mobile: false }).catch(() => {})
  }

  async cast(on: boolean): Promise<void> {
    const session = this.session
    if (!session) return
    if (on) {
      if (this.casting) await session.send('Page.stopScreencast').catch(() => {})
      this.casting = true
      await session
        .send('Page.startScreencast', { format: 'jpeg', quality: 75, maxWidth: Math.round(this.size.width * this.size.scale), maxHeight: Math.round(this.size.height * this.size.scale), everyNthFrame: 1 })
        .catch(() => {})
    } else if (this.casting) {
      this.casting = false
      await session.send('Page.stopScreencast').catch(() => {})
    }
  }

  async state(): Promise<PaneState> {
    return { key: this.key, n: this.n, url: this.page.url(), title: await this.page.title().catch(() => ''), loading: this.loading }
  }
}

export class Panes {
  #panes = new Map<string, Pane>()
  #opening = new Map<string, Promise<Pane>>()
  #next = 1
  /* A size said before its pane was made (the viewer measured first): applied when it is. */
  #sizes = new Map<string, { box: Size; scale: number }>()
  #listeners = new Set<PaneListener>()
  #looking = 0

  /** A viewer came on screen (`true`) or went (`false`): panes cast only while one is. */
  seen(on: boolean): void {
    this.looking(this.#looking + (on ? 1 : -1))
  }

  constructor(private readonly host: PaneHost) {}

  /** Hear every pane's frames and state; `looking` says whether this viewer is on screen. Returns the stop. */
  watch(listener: PaneListener): () => void {
    this.#listeners.add(listener)
    for (const pane of this.#panes.values()) void pane.state().then((state) => listener.state?.(state))
    return () => void this.#listeners.delete(listener)
  }

  /** How many viewers are on screen: panes cast only while one is. */
  looking(count: number): void {
    const was = this.#looking > 0
    this.#looking = Math.max(0, count)
    if (was !== this.#looking > 0) for (const pane of this.#panes.values()) void pane.cast(this.#looking > 0)
  }

  frame(n: number, frame: PaneFrame): void {
    for (const one of this.#listeners) one.frame?.(n, frame)
  }

  changed(pane: Pane): void {
    void pane.state().then((state) => {
      for (const one of this.#listeners) one.state?.(state)
    })
  }

  gone(pane: Pane): void {
    if (this.#panes.get(pane.key) !== pane) return
    this.#panes.delete(pane.key)
    for (const one of this.#listeners) one.closed?.(pane.key)
  }

  list(): string[] {
    return [...this.#panes.keys()]
  }

  /**
   * Show `url` in the pane `key` (`<sender>/<slot>`), making the pane when there is none. Navigates only when `at` is
   * not the one it last opened. Refuses an address this browser does not open, and a ninth pane.
   */
  async open(key: string, url: string, at: string | null, box: Size, scale: number): Promise<void> {
    if (!KEY.test(key)) throw new Error('That is not a pane.')
    const address = normaliseAddress(url)
    if (!address.ok) throw new Error(address.why)
    let pane = this.#panes.get(key)
    if (!pane) {
      if (this.#panes.size >= PANES_MOST) throw new Error(`At most ${PANES_MOST} panes are shown at once. Close one first.`)
      let made = this.#opening.get(key)
      if (!made) {
        made = this.#make(key)
        this.#opening.set(key, made)
      }
      try {
        pane = await made
      } finally {
        this.#opening.delete(key)
      }
    }
    const said = this.#sizes.get(key)
    this.#sizes.delete(key)
    await this.resize(key, said?.box ?? box, said?.scale ?? scale)
    if (at !== null && pane.at === at) return
    pane.at = at
    pane.loading = true
    this.changed(pane)
    await pane.page.goto(address.url, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
    pane.loading = false
    this.changed(pane)
  }

  async #make(key: string): Promise<Pane> {
    const { page, context } = await this.host.quietPage()
    const pane = new Pane(key, this.#next++, page, context, this)
    await pane.attach()
    this.#panes.set(key, pane)
    if (this.#looking > 0) await pane.cast(true)
    return pane
  }

  async resize(key: string, box: Size, scale: number): Promise<void> {
    const pane = this.#panes.get(key)
    if (!pane) {
      if (KEY.test(key) && this.#sizes.size < PANES_MOST * 2) this.#sizes.set(key, { box, scale })
      return
    }
    const size = viewportFor(box)
    const s = Number.isFinite(scale) ? Math.min(3, Math.max(1, scale)) : 1
    if (size.width === pane.size.width && size.height === pane.size.height && s === pane.size.scale) return
    pane.size = { ...size, scale: s }
    await pane.applySize()
    if (pane.casting) await pane.cast(true)
  }

  async close(key: string): Promise<void> {
    const pane = this.#panes.get(key)
    if (!pane) return
    this.#panes.delete(key)
    await pane.cast(false)
    await pane.session?.detach().catch(() => {})
    await this.host.release(pane.page)
    for (const one of this.#listeners) one.closed?.(key)
  }

  async closeAll(): Promise<void> {
    for (const key of this.list()) await this.close(key)
  }

  async mouse(key: string, event: { type: string; x: number; y: number; button: string; buttons: number; clickCount: number; modifiers: number }): Promise<void> {
    const type = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' }[event.type]
    const session = this.#panes.get(key)?.session
    if (!type || !session) return
    await session
      .send('Input.dispatchMouseEvent', {
        type,
        x: event.x,
        y: event.y,
        button: ['left', 'middle', 'right', 'none'].includes(event.button) ? event.button : 'none',
        buttons: event.buttons & 7,
        clickCount: Math.min(3, Math.max(0, event.clickCount | 0)),
        modifiers: event.modifiers & 15,
      } as never)
      .catch(() => {})
  }

  async wheel(key: string, event: { x: number; y: number; dx: number; dy: number; modifiers: number }): Promise<void> {
    const session = this.#panes.get(key)?.session
    if (!session) return
    const clamp = (n: number) => Math.max(-5000, Math.min(5000, Number(n) || 0))
    await session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: event.x, y: event.y, deltaX: clamp(event.dx), deltaY: clamp(event.dy), modifiers: event.modifiers & 15 } as never).catch(() => {})
  }

  async key(key: string, event: KeyIn): Promise<void> {
    const params = keyEventParams(event)
    const session = this.#panes.get(key)?.session
    if (!params || !session) return
    await session.send('Input.dispatchKeyEvent', params as never).catch(() => {})
  }

  async insertText(key: string, text: string): Promise<void> {
    const session = this.#panes.get(key)?.session
    if (!session || typeof text !== 'string' || !text) return
    await session.send('Input.insertText', { text: text.slice(0, 100_000) }).catch(() => {})
  }

  /** What is selected in a pane, for the person's copy: the browser's clipboard is not theirs. '' for none. */
  async selectedText(key: string): Promise<string> {
    const pane = this.#panes.get(key)
    if (!pane) return ''
    return pane.page
      .evaluate(() => {
        const active = document.activeElement as HTMLInputElement | null
        if (active && typeof active.selectionStart === 'number' && typeof active.value === 'string' && active.type !== 'password') {
          return active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0)
        }
        return String(getSelection() ?? '')
      })
      .then((text) => (typeof text === 'string' ? text.slice(0, 1_000_000) : ''))
      .catch(() => '')
  }

  async reload(key: string): Promise<void> {
    const pane = this.#panes.get(key)
    if (!pane) return
    pane.loading = true
    this.changed(pane)
    await pane.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
    pane.loading = false
    this.changed(pane)
  }
}
