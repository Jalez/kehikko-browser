import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { chromium, type Browser, type BrowserContext, type CDPSession, type Dialog, type Page } from 'playwright-core'

import { allowedUrl, BLANK, normaliseAddress } from '../src/lib/address.ts'
import { keyEventParams, viewportFor, type KeyIn, type Size } from '../src/lib/input.ts'
import { collect, describe, locate, type CollectArgs, type Snapshot } from './snapshot.ts'
import { ConsoleBuffer, levelOf, requestSaid, sourceOf, sourceOfStack, type Entry, type Said } from './console.ts'
import { clearHighlight, showHighlight, type Highlighted } from './highlight.ts'
import { DevtoolsWindow, devtoolsFrontend, profileHeld } from './devtools.ts'
import { findExecutable, launchArgs, PROFILE_IN_USE, spawnChrome } from './chrome.ts'
import { nativePipe } from './native.ts'
import type { CdpMux } from './cdp-mux.ts'
import { CdpProxy } from './cdp-proxy.ts'
import { Keeper, type Notice, type PageOps, type Revalidated } from './keep.ts'
import { MachineReading } from './pressure.ts'
import { MOVING_QUALITY, Sharpener } from './sharp.ts'
import { keepSettingsFor } from '../settings.ts'

/**
 * One real Chromium, driven over CDP, shared by every container of this module
 * and every agent that calls its MCP door.
 *
 * - Started by this module itself (`chrome.ts`): the person's installed Google
 *   Chrome when there is one, else Playwright's own Chromium, else a sentence
 *   saying how to install one; with Playwright's default switches, and driven
 *   by playwright-core attached through the proxy below.
 * - Headless: nothing opens on the desktop. What it shows reaches the module's
 *   page as `Page.startScreencast` frames, and the person's pointer and keys go
 *   back as `Input.dispatch*`, so it is the same inside the desktop app and in a
 *   plain browser, and the host's own overlays stack over it as over any page.
 * - A persistent profile, so a login survives a restart. It is machine-level
 *   (it is the person's browser, not a project's data) and lives in the Kehikot
 *   machine directory, never in the person's own Chrome profile.
 * - Its DevTools protocol is on a pipe (`--remote-debugging-pipe`), never a
 *   port: Chrome listens on nothing. The one way in is this module's own
 *   server, at `ws://127.0.0.1:<module port>/cdp/<token>` (`cdp-proxy.ts`): a
 *   fresh 32-byte token each start, a loopback Host, and no other site's
 *   Origin. That address is the endpoint (`endpoint()`), so Playwright tests
 *   (`chromium.connectOverCDP`) and Playwright MCP (`--cdp-endpoint`) can attach
 *   to the very browser the person is watching, and nothing without the token
 *   can — not another process, not a page that found a port.
 *
 * Nothing here sends the profile, cookies or page content anywhere: frames go to
 * this module's own page over its own fenced socket, and text to whoever called
 * the MCP door on this machine.
 */

type Env = Record<string, string | undefined>

/** `~/Library/Application Support/Kehikot/browser-profile` (macOS), the XDG data dir elsewhere. `KEHIKOT_BROWSER_PROFILE` overrides it. */
export function profileDir(env: Env = process.env, platform: string = process.platform): string {
  if (env.KEHIKOT_BROWSER_PROFILE) return env.KEHIKOT_BROWSER_PROFILE
  const home = env.HOME || homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Kehikot', 'browser-profile')
  return join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'kehikot', 'browser-profile')
}

/**
 * Where Chromium keeps its HTTP cache: the user's cache directory, never the profile — `~/Library/Caches/Kehikot/
 * browser` (macOS), `$XDG_CACHE_HOME/kehikot/browser` or `~/.cache/kehikot/browser` (Linux), `%LOCALAPPDATA%\Kehikot\
 * Cache\browser` (Windows), the place each system names for files a program can make again (Apple's File System
 * Programming Guide, the XDG Base Directory Specification). `KEHIKOT_BROWSER_CACHE` overrides it.
 *
 * The profile keeps what a person would miss — cookies, logins, site storage — where it always was. The cache
 * is what Chromium writes on nearly every page load, and on a work machine an antivirus scans each of those
 * files; small (`DISK_CACHE_BYTES`), without the GPU shader cache, and in the one Kehikot cache folder IT can
 * leave out of a scan, it costs a re-download at worst.
 */
export function diskCacheDir(env: Env = process.env, platform: string = process.platform): string {
  if (env.KEHIKOT_BROWSER_CACHE) return env.KEHIKOT_BROWSER_CACHE
  const home = env.HOME || homedir()
  if (platform === 'darwin') return join(home, 'Library', 'Caches', 'Kehikot', 'browser')
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Kehikot', 'Cache', 'browser')
  return join(env.XDG_CACHE_HOME || join(home, '.cache'), 'kehikot', 'browser')
}

export { DISK_CACHE_BYTES, launchArgs } from './chrome.ts'

/** How long Chrome has to answer on its pipe once started. */
const START_WITHIN_MS = 30_000

/** How long a close waits for Chrome to quit by itself (and write its cookies) before its process is killed. */
const QUIT_WITHIN_MS = 1500

function within<T>(promise: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([promise, new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(why)), ms)))]).finally(() => clearTimeout(timer))
}

export type Status = { state: 'idle' | 'starting' | 'ready'; why: null } | { state: 'failed'; why: string }

export interface PageState {
  url: string
  title: string
  canBack: boolean
  canForward: boolean
  loading: boolean
}

export interface Frame {
  /** base64 JPEG */
  data: string
  width: number
  height: number
}

export interface Listener {
  frame?(frame: Frame): void
  page?(state: PageState): void
  status?(status: Status): void
  dialog?(dialog: { type: string; message: string; defaultValue: string } | null): void
  /** One thing the page said (View › Console), as it is said. */
  said?(entry: Entry): void
  /** The console was cleared. */
  cleared?(): void
  /** An agent asked the person's page to show one of its views (`show_view`). */
  show?(view: string, id: string | null): void
  /** News about the page on screen at a place, for the footer (`keep.ts`): a newer version, a refresh that failed, or nothing. */
  notice?(key: string, notice: Notice): void
}

/** A page captured for a before/after shot: its own viewport and colour scheme, never the one the person sees. */
export interface CaptureAsk {
  url: string
  width: number
  height: number
  theme: 'light' | 'dark'
  fullPage?: boolean
  /** How long to let the page settle after it loaded, in ms. */
  settleMs?: number
}

/** The DevTools endpoint: the one address that reaches this browser, token and all (`cdp-proxy.ts`). */
export interface Endpoint {
  ws: string
}

/** Set on a page's window when it listens for `beforeunload`: it may lose something if loaded again. */
export const UNLOAD_MARK = `__kehikotUnload_${Math.random().toString(36).slice(2, 10)}`

/** Whether something typed into the page would be lost by loading it again. Run in the page. */
export function dirtyInPage(mark: string): boolean {
  const fields = Array.from(document.querySelectorAll('input, textarea, select'))
  const changed = fields.some((el) => {
    if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') return el.checked !== el.defaultChecked
      if (el.type === 'file') return (el.files?.length ?? 0) > 0
      if (['hidden', 'submit', 'button', 'reset', 'image'].includes(el.type)) return false
      return el.value !== el.defaultValue
    }
    if (el instanceof HTMLTextAreaElement) return el.value !== el.defaultValue
    if (el instanceof HTMLSelectElement) return Array.from(el.options).some((o) => o.selected !== o.defaultSelected)
    return false
  })
  const active = document.activeElement as HTMLElement | null
  const editing = Boolean(active?.isContentEditable && (active.textContent ?? '').trim())
  const w = window as unknown as Record<string, unknown>
  return changed || editing || typeof window.onbeforeunload === 'function' || w[mark] === true
}

const PAUSED = `__kehikotPaused_${Math.random().toString(36).slice(2, 10)}`

/**
 * Out of sight: what moves on the page stops — media, CSS animations and transitions, Web Animations,
 * and animation frames. A frame callback is held, not run, until the page is back: the debugger must
 * hold the scripts OUTSIDE a frame, because held inside one the frame never ends and the compositor
 * and GPU go on working for a page nobody sees (measured: about 1.7% of a core per animated page).
 */
const FREEZE_IN_PAGE = `(() => { try {
  if (window[${JSON.stringify(PAUSED)}]) return
  const media = Array.from(document.querySelectorAll('video, audio')).filter((m) => !m.paused)
  media.forEach((m) => m.pause())
  const style = document.createElement('style')
  style.textContent = '*, *::before, *::after { animation-play-state: paused !important; transition: none !important }'
  document.documentElement.append(style)
  const animations = (document.getAnimations ? document.getAnimations() : []).filter((a) => a.playState === 'running' && !(a instanceof CSSAnimation))
  animations.forEach((a) => a.pause())
  const raf = window.requestAnimationFrame
  const cancel = window.cancelAnimationFrame
  const held = new Map()
  let next = 1
  window.requestAnimationFrame = (callback) => { const id = 0x40000000 + next++; held.set(id, callback); return id }
  window.cancelAnimationFrame = (id) => { if (!held.delete(id)) cancel.call(window, id) }
  window[${JSON.stringify(PAUSED)}] = { media, style, animations, raf, cancel, held }
} catch {} })()`

/** Two real frames after the hold, so every frame callback already asked for has run (and been held). */
const FRAMES_IN_PAGE = `new Promise((done) => { const was = window[${JSON.stringify(PAUSED)}]; const raf = was ? was.raf : window.requestAnimationFrame; raf.call(window, () => raf.call(window, done)) })`

/** Back on screen: what was paused plays again, and only that; the held frame callbacks run on the next frame. */
const THAW_IN_PAGE = `(() => { try {
  const was = window[${JSON.stringify(PAUSED)}]
  if (!was) return
  delete window[${JSON.stringify(PAUSED)}]
  window.requestAnimationFrame = was.raf
  window.cancelAnimationFrame = was.cancel
  for (const callback of was.held.values()) was.raf.call(window, callback)
  was.style.remove()
  was.animations.forEach((a) => a.play())
  was.media.forEach((m) => m.play().catch(() => {}))
} catch {} })()`

const SLOT = `__kehikotRefs_${Math.random().toString(36).slice(2, 10)}`
const HIGHLIGHT = `__kehikot_highlight_${Math.random().toString(36).slice(2, 10)}`
const MAX_PAGES = 8

/** A function to run in the page, with a no-op `__name` in case a transpiler kept names. */
export function inPage<A>(fn: (args: A) => unknown, args: A): string {
  return `(() => { const __name = (f) => f; return (${fn.toString()})(${JSON.stringify(args)}) })()`
}

/** Whether `request` navigates `page`'s main frame. A worker's request has no frame, and asking throws. */
export function mainNavigation(page: Pick<Page, 'mainFrame'>, request: { isNavigationRequest(): boolean; frame(): unknown }): boolean {
  try {
    return request.isNavigationRequest() && request.frame() === page.mainFrame()
  } catch {
    return false
  }
}

export class Engine {
  private context: BrowserContext | null = null
  private starting: Promise<BrowserContext> | null = null
  private current: Page | null = null
  private session: CDPSession | null = null
  private sessionPage: Page | null = null
  private listeners = new Set<Listener>()
  /** Told every change of status, without being a viewer: watching these starts no browser and casts nothing. */
  private statusListeners = new Set<(status: Status) => void>()
  private size: Size & { scale: number } = { width: 1280, height: 800, scale: 1 }
  private status: Status = { state: 'idle', why: null }
  /** Chrome's process and its pipe's mux. */
  private child: ChildProcess | null = null
  private mux: CdpMux | null = null
  /** The DevTools protocol's one way in, served by both of this module's servers. */
  readonly cdp: CdpProxy
  private dialog: Dialog | null = null
  private dialogTimer: ReturnType<typeof setTimeout> | null = null
  private casting = false
  private castRevision = 0
  private lastState: PageState = { url: BLANK, title: '', canBack: false, canForward: false, loading: false }
  /* The newest frame cast, and whether it came after the page in front last committed a navigation. */
  private newestFrame: Frame | null = null
  /** View › Sharp text (`setSharp`): off unless the page says so. */
  private sharpOn = false
  private sharp: Sharpener | null = null
  private frameSinceCommit = false
  private pushTimer: ReturnType<typeof setTimeout> | null = null
  /** Viewers whose page is hidden (`kehikot.visible`): told the page's news, sent no frames. */
  private hidden = new Set<Listener>()
  /** Pages whose main frame is loading: from the navigation's request to its `domcontentloaded`, or its failure. */
  private loadingPages = new WeakSet<Page>()
  /** What the pages said: View › Console, `console_log` and `network_failures` all read this one buffer. */
  readonly console = new ConsoleBuffer()
  /** Pages opened for a capture: never adopted, never in front, never streamed. */
  private quiet = new Set<Page>()
  private quietNext = false
  private devtools: DevtoolsWindow | null = null
  /** Set by `end`: this process is stopping, and nothing starts the browser again. */
  private ended = false
  /** Each place's page, kept ready (`keep.ts`): made on the first `place`, gone with the browser. */
  private keeper: Keeper<Page> | null = null
  /** The project whose settings say what is kept. */
  private keepProject: string | null = null
  /** A page opened for the keeper: adopted, but not put in front. */
  private behindNext = false
  /** Pages out of sight, with the session that holds them frozen. */
  private frozen = new Map<Page, CDPSession>()
  /** Sessions to let go once the cast session has taken their page over (a thawed page, a fresh copy). */
  private handover = new Map<Page, CDPSession>()
  /** Each page's document validators, for asking the site whether it changed (`revalidate`). */
  private validators = new WeakMap<Page, { etag?: string; lastModified?: string }>()
  private machineReading = new MachineReading(process.platform, () => void this.keeper?.trim().catch(() => {}))
  private trimTimer: ReturnType<typeof setInterval> | null = null

  constructor(
    /* The port this module serves on, where the DevTools proxy is. */
    modulePort: () => number,
    private readonly log: (line: string) => void = () => {},
    private readonly env: Env = process.env,
  ) {
    this.cdp = new CdpProxy(modulePort, log)
    this.tracing = env.KEHIKOT_BROWSER_TRACE === '1'
  }

  /** `KEHIKOT_BROWSER_TRACE=1`: when each step of showing a page happened, wall clock in ms, for `bench/smooth.ts`. */
  private readonly tracing: boolean
  traceDelivery(outcome: 'hidden' | 'busy' | 'closed' | 'behind' | 'send' | 'sent'): void {
    if (this.tracing) this.trace(`delivery ${outcome}`)
  }

  private trace(what: string): void {
    if (this.tracing) this.log(`trace ${Date.now()} ${what}`)
  }

  /* ------------------------------------------------------------------ *
   * Starting, and what it says while it does.
   * ------------------------------------------------------------------ */

  getStatus(): Status {
    return this.status
  }

  private setStatus(status: Status): void {
    this.status = status
    for (const one of this.listeners) one.status?.(status)
    for (const one of this.statusListeners) one(status)
  }

  /**
   * Hear each change of status (starting, ready, failed or closed) without watching the page: unlike
   * `watch`, this starts no browser. Returns the function that stops it.
   */
  onStatus(listener: (status: Status) => void): () => void {
    this.statusListeners.add(listener)
    return () => void this.statusListeners.delete(listener)
  }

  /** The running browser, started on first use. Rejects with a sentence a person can act on. */
  async ready(): Promise<BrowserContext> {
    if (this.ended) throw new Error('Browser is stopping.')
    /* The context exists before the first page is focused. All callers share the full startup. */
    if (!this.starting) {
      this.starting = (this.native ? this.attachNative(this.native) : this.launch()).then(
        (context) => {
          this.context = context
          this.setStatus({ state: 'ready', why: null })
          return context
        },
        (error: unknown) => {
          this.starting = null
          const why = error instanceof Error ? error.message : String(error)
          this.setStatus({ state: 'failed', why })
          throw new Error(why)
        },
      )
      this.setStatus({ state: 'starting', why: null })
    }
    return this.starting
  }

  private native: ReturnType<typeof nativePipe> | null = null
  private nativeKey: string | null = null

  /** Claim only an idle engine. The surface belongs to this viewer until disconnect. */
  usingNative() { return !!this.native }

  claim(endpoint: string): (() => void) | null {
    if (this.starting || this.context || this.native || this.ended) return null
    try {
      const pipe = nativePipe(endpoint)
      this.native = pipe
      this.status = { state: 'idle', why: null }
      return () => {
        if (this.native === pipe) this.releaseNative(pipe)
      }
    } catch { return null }
  }

  private releaseNative(pipe: ReturnType<typeof nativePipe>) {
    if (this.native !== pipe) return
    if (this.context) this.starting = null
    this.status = { state: 'idle', why: null }
    this.native = null
    this.nativeKey = null
    this.cdp.shut(pipe.mux)
    pipe.close()
    this.current = null
    this.context = null
    this.session = null
    this.casting = false
    this.sessionPage = null
    this.lastState = { url: BLANK, title: '', loading: false, canBack: false, canForward: false }
  }

  private async attachNative(pipe: ReturnType<typeof nativePipe>) {
    try {
      await pipe.opened
      if (this.native !== pipe) throw Error()
      this.cdp.open(pipe.mux)
      const browser = await chromium.connectOverCDP(this.cdp.url()!, { timeout: 8000, noDefaults: true })
      const context = browser.contexts()[0]
      const page = context?.pages()[0]
      if (!context || !page || this.native !== pipe) throw Error()
      browser.on('disconnected', () => {
        if (this.native !== pipe) return
        this.releaseNative(pipe)
        this.starting = null
        this.setStatus({ state: 'failed', why: 'Native page disconnected.' })
      })
      this.context = context
      this.adopt(page, false)
      await this.focus(page)
      if (this.native !== pipe) throw Error()
      return context
    } catch {
      this.releaseNative(pipe)
      throw Error('Could not attach the native page.')
    }
  }

  async compose(text: string) {
    await this.session?.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
  }

  private async launch(): Promise<BrowserContext> {
    const dir = profileDir(this.env)
    mkdirSync(dir, { recursive: true })
    const cache = diskCacheDir(this.env)
    /* The person's alone, as their browser's cache should be. */
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    const inUse = new Error(
      `The browser profile at ${dir} is in use by another browser. Another copy of this module is probably running; stop it, or set KEHIKOT_BROWSER_PROFILE to a different folder.`,
    )
    if (profileHeld(dir)) throw inUse
    const executable = findExecutable(this.env)
    if (!executable) {
      throw new Error(
        'No Chromium to run. Install Google Chrome (https://www.google.com/chrome/), or Playwright’s Chromium with '
          + '`bunx playwright-core install chromium` in this module’s folder, then press Try again.',
      )
    }
    const headless = this.env.KEHIKOT_BROWSER_HEADLESS !== '0'
    const spawned = spawnChrome(executable, launchArgs({ profile: dir, cacheDir: cache, size: this.size, headless }))
    const { child, mux } = spawned
    /* Chrome answers on its pipe once it is up; one that exits first says why on stderr. */
    const failed = (why: string) => {
      child.kill('SIGKILL')
      const said = spawned.said()
      if (PROFILE_IN_USE.test(said)) return inUse
      const last = said.trim().split('\n').at(-1) ?? ''
      return new Error(`${executable.name} did not start: ${why}${last ? ` (${last.slice(0, 300)})` : ''}`)
    }
    try {
      await within(
        Promise.race([mux.command('Browser.getVersion'), spawned.exited.then(() => Promise.reject(new Error('it exited at once')))]),
        START_WITHIN_MS,
        `it did not answer within ${START_WITHIN_MS / 1000} s`,
      )
    } catch (error) {
      throw failed(error instanceof Error ? error.message : String(error))
    }
    this.child = child
    this.mux = mux
    this.cdp.open(mux)
    let browser: Browser
    try {
      browser = await chromium.connectOverCDP(this.cdp.url()!, { timeout: START_WITHIN_MS })
    } catch (error) {
      this.cdp.shut(mux)
      this.child = null
      this.mux = null
      throw failed(`Playwright could not attach (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`)
    }
    const context = browser.contexts()[0]
    if (!context) {
      void browser.close().catch(() => {})
      throw failed('it has no default context')
    }
    /* Nothing is downloaded: a page's download is refused, as `acceptDownloads: false` did. */
    await mux.command('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {})
    this.log(`browser: started ${executable.name} with profile ${dir}`)
    this.context = context

    /* Who listens for `beforeunload`, so a refresh never drops what a page would have warned about. */
    await context
      .addInitScript(`(() => { try { const add = EventTarget.prototype.addEventListener; EventTarget.prototype.addEventListener = function (type, ...rest) { if (type === 'beforeunload' && this === window) window[${JSON.stringify(UNLOAD_MARK)}] = true; return add.call(this, type, ...rest) } } catch {} })()`)
      .catch(() => {})
    context.on('page', (page) => {
      if (this.quietNext) {
        this.quiet.add(page)
        return
      }
      this.adopt(page, !this.behindNext)
    })
    /* Chrome gone (it exited, crashed, or was closed) or Playwright cut off: the same end, once. */
    let lost = false
    const gone = () => {
      if (lost || this.child !== child) return
      lost = true
      /* No browser, no endpoint: the page's panel is told so (`live.ts`), not left showing a dead address. */
      this.cdp.shut(mux)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      this.child = null
      this.mux = null
      this.context = null
      this.starting = null
      this.current = null
      this.session = null
      this.casting = false
      this.sessionPage = null
      this.keeper = null
      this.frozen.clear()
      this.handover.clear()
      if (this.trimTimer) clearInterval(this.trimTimer)
      this.trimTimer = null
      this.setStatus({ state: 'failed', why: 'The browser closed. Press Try again to start it again.' })
    }
    void spawned.exited.then(gone)
    browser.on('disconnected', gone)
    const pages = context.pages()
    for (const page of pages) this.adopt(page, false)
    const first = pages[pages.length - 1] ?? (await context.newPage())
    await this.focus(first)
    return context
  }

  /** Stop the browser; the profile stays on disk. */
  async close(): Promise<void> {
    /* A browser still starting is closed once it is up, rather than left running behind the stop. */
    if (!this.context && this.starting) await this.starting.catch(() => null)
    this.context = null
    this.starting = null
    /* Both at once: a stop has to fit inside the host's grace. `Browser.close` asks Chrome to quit,
       which is when it writes its cookies and storage to the profile. The DevTools window is kept
       until it has closed (and removed its profile), so `forgetDevtools` on exit still finds it if a
       stop is cut short. */
    if (this.native) this.releaseNative(this.native)
    const devtools = this.devtools
    await Promise.all([devtools?.close(), this.quit()])
    if (this.devtools === devtools) this.devtools = null
  }

  /**
   * Chrome asked to quit on its pipe (`Browser.close`), given `QUIT_WITHIN_MS` to write its profile and
   * go, then its process — ours, by pid — killed if it has not.
   */
  private async quit(): Promise<void> {
    const child = this.child
    const mux = this.mux
    if (!child) return
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('exit', () => resolve())
    })
    void mux?.command('Browser.close').catch(() => {})
    await within(exited, QUIT_WITHIN_MS, 'late').catch(() => {
      child.kill('SIGKILL')
      return exited
    })
  }

  /** Stop for good, because this process is stopping: close the browser, and start nothing after. */
  async end(): Promise<void> {
    this.ended = true
    await this.close()
  }

  /** Remove the DevTools window's throwaway profile now, without waiting: for an exit, when nothing can be awaited. */
  forgetDevtools(): void {
    this.devtools?.forget()
  }

  /** The DevTools endpoint while the browser runs: its proxy's address, with this start's token. */
  endpoint(): Endpoint | null {
    const ws = this.context ? this.cdp.url() : null
    return ws ? { ws } : null
  }

  /* ------------------------------------------------------------------ *
   * Pages: the one in front, popups, and keeping the page's address true.
   * ------------------------------------------------------------------ */

  private adopt(page: Page, front: boolean): void {
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      if (page === this.current) this.trace(`commit ${frame.url()}`)
      if (page === this.current) this.frameSinceCommit = false
      /* A new document: its first frame is the page itself, never the echo of a still picture just taken. */
      if (page === this.current) this.sharp?.input()
      const url = frame.url()
      /* A page can still send its main frame somewhere this module does not show. */
      if (!allowedUrl(url) && !url.startsWith('blob:') && !url.startsWith('chrome-error:')) {
        this.log(`browser: refused to stay on ${url.slice(0, 80)}`)
        void page.goto(BLANK).catch(() => {})
      }
      if (page === this.current) this.pushState()
    })
    page.on('load', () => page === this.current && this.pushState())
    /* Loading, as a viewer's cover shows it: a main-frame navigation's request starts it (a link, a
       redirect, back, reload, a script), its document's `domcontentloaded` or its failure ends it. A
       same-document change (history.pushState) sends no request and is not a load. */
    page.on('request', (request) => {
      if (mainNavigation(page, request)) this.setLoading(page, true)
      if (page === this.current && mainNavigation(page, request)) this.trace(`request ${request.url()}`)
    })
    page.on('domcontentloaded', () => {
      this.setLoading(page, false)
      if (page === this.current) this.pushState()
    })
    page.on('dialog', (dialog) => this.onDialog(page, dialog))
    /* What the page says, for View › Console and the agent's console_log / network_failures. */
    page.on('console', (message) => {
      this.note({ kind: 'console', level: levelOf(message.type()), text: message.text(), source: sourceOf(message.location()), page: page.url() })
    })
    page.on('pageerror', (error) => {
      this.note({ kind: 'exception', level: 'error', text: error.message || String(error), source: sourceOfStack(error.stack), page: page.url() })
    })
    page.on('requestfailed', (request) => {
      if (mainNavigation(page, request)) this.setLoading(page, false)
      const said = requestSaid({ url: request.url(), method: request.method(), status: 0, failure: request.failure()?.errorText ?? 'failed', page: page.url() })
      if (said) this.note(said)
    })
    page.on('response', (response) => {
      if (page === this.current && mainNavigation(page, response.request())) this.trace(`response ${response.url()}`)
      if (mainNavigation(page, response.request()) && response.status() < 300) {
        const headers = response.headers()
        this.validators.set(page, { ...(headers.etag ? { etag: headers.etag } : {}), ...(headers['last-modified'] ? { lastModified: headers['last-modified'] } : {}) })
      }
      if (response.status() < 400) return
      const said = requestSaid({ url: response.url(), method: response.request().method(), status: response.status(), page: page.url() })
      if (said) this.note(said)
    })
    page.on('close', () => {
      this.frozen.delete(page)
      this.handover.delete(page)
      if (this.keeper?.holds(page)) {
        void this.keeper.closed(page).catch(() => {})
        return
      }
      if (page !== this.current) return
      const rest = this.context?.pages().filter((p) => p !== page) ?? []
      const next = rest[rest.length - 1]
      if (next) void this.focus(next)
      else if (this.context) void this.context.newPage().catch(() => {})
    })
    if (front) {
      /* A popup of the place on screen is that place's page until it closes. */
      if (this.keeper && this.current && this.keeper.page() === this.current) this.keeper.popup(page)
      void this.focus(page)
      /* Popups pile up; the oldest go once there are too many. A page kept ready is not a popup. */
      const loose = (this.context?.pages() ?? []).filter((one) => one !== page && !this.keeper?.holds(one) && !this.quiet.has(one))
      for (const old of loose.slice(0, Math.max(0, loose.length - MAX_PAGES))) void old.close().catch(() => {})
    }
  }

  private async focus(page: Page): Promise<void> {
    this.current = page
    await this.attach(page)
    this.pushState()
  }

  private async attach(page: Page): Promise<void> {
    if (this.sessionPage === page && this.session) return
    const old = this.session
    this.session = null
    this.casting = false
    this.sessionPage = page
    this.frameSinceCommit = false
    if (old) await old.detach().catch(() => {})
    const context = this.context
    if (!context) return
    const session = await context.newCDPSession(page)
    this.session = session
    if (this.native) return
    /* What is shown: each cast frame, and once the page is still, the same picture at the screen's own pixels. */
    this.sharp?.stop()
    const sharp = new Sharpener(session, () => (this.sharpOn ? this.size.scale : 1), (frame) => {
      if (session !== this.session) return
      this.newestFrame = frame
      this.frameSinceCommit = true
      for (const one of this.listeners) one.frame?.(frame)
    }, (what) => this.trace(what), () => this.size)
    this.sharp = sharp
    session.on('Page.screencastFrame', (event: { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } }) => {
      void session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
      if (session !== this.session) return
      this.trace(`frame ${event.data.length}`)
      sharp.cast({
        data: event.data,
        width: Math.round(event.metadata.deviceWidth ?? this.size.width),
        height: Math.round(event.metadata.deviceHeight ?? this.size.height),
      })
    })
    await this.applySize(session)
    /* The cast session holds the page now: what held it frozen, or loaded it out of sight, lets go. */
    const before = this.handover.get(page)
    this.handover.delete(page)
    if (before) await before.detach().catch(() => {})
    if (session === this.session && this.anyoneLooking()) await this.cast(true)
  }

  private async applySize(session: CDPSession | null = this.session): Promise<void> {
    if (this.native) return
    if (!session) return
    await session
      .send('Emulation.setDeviceMetricsOverride', {
        width: this.size.width,
        height: this.size.height,
        deviceScaleFactor: this.size.scale,
        mobile: false,
      })
      .catch(() => {})
  }

  private async cast(on: boolean): Promise<void> {
    if (this.native) return
    const session = this.session
    if (!session) return
    const revision = ++this.castRevision
    if (on) {
      if (this.casting) await this.stopCast(session)
      if (revision !== this.castRevision || session !== this.session) return
      this.trace(`cast start ${this.size.width}x${this.size.height}@${this.size.scale}`)
      this.casting = true
      try {
        await session.send('Page.startScreencast', {
          format: 'jpeg',
          quality: MOVING_QUALITY,
          maxWidth: Math.round(this.size.width * this.size.scale),
          maxHeight: Math.round(this.size.height * this.size.scale),
          everyNthFrame: 1,
        })
        this.trace('cast started')
      } catch (error) {
        if (revision === this.castRevision && session === this.session) this.casting = false
        this.trace(`cast start failed ${String(error).split('\n')[0]}`)
      }
    } else if (this.casting) {
      this.casting = false
      this.sharp?.stop()
      await this.stopCast(session)
    }
  }

  private stopCast(session: CDPSession): Promise<void> {
    this.trace('cast stop')
    return session.send('Page.stopScreencast')
      .then(() => this.trace('cast stopped'), (error) => this.trace(`cast stop failed ${String(error).split('\n')[0]}`))
  }

  /** What the page in front says about itself, sent to every viewer when it changes. Coalesced. */
  private pushState(): void {
    if (this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      void this.readState().then((state) => this.tell(state))
    }, 60)
  }

  private async readState(): Promise<PageState> {
    const page = this.current
    if (!page || page.isClosed()) return { url: BLANK, title: '', canBack: false, canForward: false, loading: false }
    let canBack = false
    let canForward = false
    const session = this.session
    if (session && this.sessionPage === page) {
      const history = (await session.send('Page.getNavigationHistory').catch(() => null)) as { currentIndex: number; entries: unknown[] } | null
      if (history) {
        canBack = history.currentIndex > 0
        canForward = history.currentIndex < history.entries.length - 1
      }
    }
    const title = await page.title().catch(() => '')
    return { url: page.url(), title, canBack, canForward, loading: this.loadingPages.has(page) }
  }

  private setLoading(page: Page, on: boolean): void {
    if (this.loadingPages.has(page) === on) return
    if (on) this.loadingPages.add(page)
    else this.loadingPages.delete(page)
    if (page === this.current) this.pushState()
  }

  state(): PageState {
    return this.lastState
  }

  async page(): Promise<Page> {
    await this.ready()
    const page = this.current
    if (!page || page.isClosed()) throw new Error('The browser has no page open. Press Try again.')
    return page
  }

  /* ------------------------------------------------------------------ *
   * Viewers: the module's page, over its socket.
   * ------------------------------------------------------------------ */

  watch(listener: Listener): () => void {
    // A cold attach starts the cast for everyone already waiting. Only a later viewer needs a fresh frame.
    const revision = this.castRevision
    this.listeners.add(listener)
    listener.status?.(this.status)
    listener.page?.(this.lastState)
    void this.ready()
      .then(() => {
        if (revision === this.castRevision && this.listeners.has(listener) && this.anyoneLooking()) return this.cast(true)
      })
      .then(() => this.pushState())
      .catch(() => {})
    return () => {
      this.listeners.delete(listener)
      this.hidden.delete(listener)
      if (!this.anyoneLooking()) void this.cast(false)
    }
  }

  /**
   * A viewer's page was hidden or shown again (the host keeps a page alive on a kehikko the person
   * left). While nobody is looking, Chrome stops casting: no frames are made, sent or decoded for a
   * canvas nobody sees. Shown again, the cast restarts, and its first frame is the page as it is now.
   */
  async shown(listener: Listener, on: boolean): Promise<void> {
    if (!this.listeners.has(listener)) return
    const before = this.anyoneLooking()
    if (on) this.hidden.delete(listener)
    else this.hidden.add(listener)
    const now = this.anyoneLooking()
    if (now !== before) await this.cast(now)
  }

  private anyoneLooking(): boolean {
    for (const one of this.listeners) if (!this.hidden.has(one)) return true
    return false
  }

  /** The viewport a viewer asks for: its canvas in CSS pixels and its device pixel ratio. */
  /**
   * View › Sharp text, said by the page. On, a still page on a Retina screen is taken again at the screen's
   * own pixels (`sharp.ts`); off, the page is shown as Chrome casts it. Off by default: after one such
   * picture Chrome's drawing costs more while scrolling (`bench/smoothness.md`).
   */
  setSharp(on: boolean): void {
    if (this.sharpOn === on) return
    this.sharpOn = on
    if (on) this.sharp?.input()
    else this.sharp?.plain()
  }

  async resize(box: Size, scale: number): Promise<void> {
    const size = viewportFor(box)
    const s = Number.isFinite(scale) ? Math.min(3, Math.max(1, scale)) : 1
    if (size.width === this.size.width && size.height === this.size.height && s === this.size.scale) return
    this.size = { ...size, scale: s }
    await this.applySize()
    if (this.casting) await this.cast(true)
  }

  viewport(): Size {
    return { width: this.size.width, height: this.size.height }
  }

  async mouse(event: { type: string; x: number; y: number; button: string; buttons: number; clickCount: number; modifiers: number }): Promise<void> {
    this.sharp?.input()
    const type = { down: 'mousePressed', up: 'mouseReleased', move: 'mouseMoved' }[event.type]
    if (!type || !this.session) return
    await this.session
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

  async wheel(event: { x: number; y: number; dx: number; dy: number; modifiers: number }): Promise<void> {
    this.sharp?.input()
    if (!this.session) return
    const clamp = (n: number) => Math.max(-5000, Math.min(5000, Number(n) || 0))
    const started = Date.now()
    await this.session
      .send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: event.x,
        y: event.y,
        deltaX: clamp(event.dx),
        deltaY: clamp(event.dy),
        modifiers: event.modifiers & 15,
      } as never)
      .catch(() => {})
    this.trace(`wheel ${Date.now() - started}`)
  }

  async key(event: KeyIn): Promise<void> {
    this.sharp?.input()
    const params = keyEventParams(event)
    if (!params || !this.session) return
    await this.session.send('Input.dispatchKeyEvent', params as never).catch(() => {})
  }

  /** Text pasted on the module's page, typed into whatever has focus in the browser. */
  async insertText(text: string): Promise<void> {
    this.sharp?.input()
    if (!this.session || typeof text !== 'string' || !text) return
    await this.session.send('Input.insertText', { text: text.slice(0, 100_000) }).catch(() => {})
  }

  /** What is selected in the page, for the person's copy: the browser's clipboard is not theirs. */
  async selectedText(): Promise<string> {
    const page = this.current
    if (!page) return ''
    return page
      .evaluate(() => {
        const active = document.activeElement as HTMLInputElement | null
        if (active && typeof active.selectionStart === 'number' && typeof active.value === 'string' && active.type !== 'password') {
          return active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0)
        }
        return String(getSelection() ?? '')
      })
      .catch(() => '')
  }

  /* ------------------------------------------------------------------ *
   * Dialogs: shown to a viewer, dismissed when nobody answers.
   * ------------------------------------------------------------------ */

  private onDialog(page: Page, dialog: Dialog): void {
    if (page !== this.current || this.listeners.size === 0) {
      void dialog.dismiss().catch(() => {})
      return
    }
    if (this.dialog) void this.dialog.dismiss().catch(() => {})
    this.dialog = dialog
    for (const one of this.listeners) one.dialog?.({ type: dialog.type(), message: dialog.message().slice(0, 2000), defaultValue: dialog.defaultValue() })
    if (this.dialogTimer) clearTimeout(this.dialogTimer)
    this.dialogTimer = setTimeout(() => void this.answerDialog(false), 60_000)
  }

  async answerDialog(accept: boolean, text?: string): Promise<void> {
    const dialog = this.dialog
    this.dialog = null
    if (this.dialogTimer) clearTimeout(this.dialogTimer)
    this.dialogTimer = null
    for (const one of this.listeners) one.dialog?.(null)
    if (!dialog) return
    await (accept ? dialog.accept(typeof text === 'string' ? text : undefined) : dialog.dismiss()).catch(() => {})
  }

  /* ------------------------------------------------------------------ *
   * What the person's bar and an agent's tools do.
   * ------------------------------------------------------------------ */

  /**
   * A viewer stands at a place (`key`, its project and the space's instance key): that place's own page is
   * shown, the one kept ready or a new blank one. `kept` says which. The page that was on screen is
   * frozen and kept, within what the settings and the machine allow.
   */
  async place(key: string, projectPath: string | null): Promise<{ kept: boolean; asIs: boolean }> {
    await this.ready()
    if (this.native) {
      const kept = this.nativeKey === key
      if (!kept && this.nativeKey) await this.navigate(BLANK)
      this.nativeKey = key
      return { kept, asIs: false }
    }
    this.keepProject = projectPath
    const keeper = (this.keeper ??= new Keeper<Page>(this.keepOps()))
    if (!this.trimTimer) {
      this.trimTimer = setInterval(() => void this.keeper?.trim().catch(() => {}), 15_000)
      this.trimTimer.unref?.()
    }
    const { kept } = await keeper.show(key)
    /* A page that belongs to no place (the one from before places were said, a stray tab) would run
       unseen and unfrozen: it goes. */
    for (const stray of this.context?.pages() ?? []) {
      if (stray !== this.current && !keeper.holds(stray) && !this.quiet.has(stray)) void stray.close().catch(() => {})
    }
    return { kept, asIs: keeper.asIs(key) }
  }

  /** Never refresh the page at this place by itself, or again do. */
  setAsIs(key: string, on: boolean): void {
    this.keeper?.setAsIs(key, on)
  }

  /** How many pages are kept ready besides the one on screen. */
  keptCount(): number {
    return Math.max(0, (this.keeper?.kept.size ?? 0) - (this.keeper?.onScreen ? 1 : 0))
  }

  private keepOps(): PageOps<Page> {
    const engine = this
    const within = <T>(ms: number, work: Promise<T>, otherwise: T): Promise<T> =>
      Promise.race([work.catch(() => otherwise), new Promise<T>((r) => setTimeout(() => r(otherwise), ms))])
    const openBehind = async (): Promise<Page> => {
      const context = await engine.ready()
      engine.behindNext = true
      try {
        return await context.newPage()
      } finally {
        engine.behindNext = false
      }
    }
    return {
      async open() {
        /* The page the browser started with, still blank and nobody's, is the first place's. */
        const first = engine.current
        if (first && !first.isClosed() && !engine.keeper?.holds(first) && first.url() === BLANK) return first
        return openBehind()
      },
      close: async (page) => {
        engine.frozen.delete(page)
        await page.close().catch(() => {})
      },
      show: (page) => engine.focus(page),
      freeze: (page) => engine.freeze(page),
      thaw: (page) => engine.thaw(page),
      alive: (page) => !page.isClosed(),
      url: (page) => page.url(),
      heapBytes: async (page) => {
        const session = engine.frozen.get(page) ?? (engine.context ? await engine.context.newCDPSession(page) : null)
        if (!session) return 0
        const used = await within(2000, session.send('Runtime.getHeapUsage').then((r) => (r as { usedSize?: number }).usedSize ?? 0), 0)
        if (!engine.frozen.has(page)) await session.detach().catch(() => {})
        return used
      },
      dirty: (page) => within(2000, page.evaluate(inPage(dirtyInPage, UNLOAD_MARK)) as Promise<boolean>, true),
      revalidate: (page) => engine.revalidate(page),
      loadFresh: async (page) => {
        const url = page.url()
        const scroll = await within(1000, page.evaluate(() => ({ x: scrollX, y: scrollY })), { x: 0, y: 0 })
        const fresh = await openBehind()
        try {
          /* Its own session holds the viewer's size until the cast session takes it over. */
          const own = await engine.context!.newCDPSession(fresh)
          engine.handover.set(fresh, own)
          await own.send('Emulation.setDeviceMetricsOverride', { width: engine.size.width, height: engine.size.height, deviceScaleFactor: engine.size.scale, mobile: false }).catch(() => {})
          await fresh.goto(url, { waitUntil: 'load', timeout: 20_000 })
          await fresh.evaluate(({ x, y }) => scrollTo(x, y), scroll).catch(() => {})
          /* Painted before it is swapped in: two frames. */
          await within(1000, fresh.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))), null)
          return fresh
        } catch (error) {
          await fresh.close().catch(() => {})
          throw new Error(error instanceof Error ? error.message.split('\n')[0]! : String(error))
        }
      },
      machine: () => engine.machineReading.now(),
      settings: () => keepSettingsFor(engine.keepProject),
      now: () => Date.now(),
      notice: (key, notice) => {
        for (const one of engine.listeners) one.notice?.(key, notice)
      },
    }
  }

  /**
   * Out of sight: its scripts stop (the debugger holds them: timers, animation frames and polling stop
   * with them), its animations and media pause, and Chrome is told it is frozen where it honours that.
   * Measured: a page frozen this way runs no script at all. It keeps the viewer's size meanwhile, so it
   * is as it was left when it comes back.
   */
  private async freeze(page: Page): Promise<void> {
    if (page.isClosed() || page === this.current || this.frozen.has(page) || !this.context) return
    const session = await this.context.newCDPSession(page)
    this.frozen.set(page, session)
    const send = (method: string, params?: Record<string, unknown>) => session.send(method as never, params as never).catch(() => {})
    await send('Emulation.setDeviceMetricsOverride', { width: this.size.width, height: this.size.height, deviceScaleFactor: this.size.scale, mobile: false })
    /* Media, CSS animations and transitions, and Web Animations pause in the page: a composited
       animation keeps the GPU drawing frames for a page nobody sees, even with its scripts held. */
    await send('Runtime.evaluate', { expression: FREEZE_IN_PAGE })
    await send('Animation.enable')
    await send('Animation.setPlaybackRate', { playbackRate: 0 })
    /* Two frames, so the paused animations reach the compositor and every frame callback asked for has
       been held, before the scripts are: held first, inside a frame, the compositor goes on working. */
    await Promise.race([
      send('Runtime.evaluate', { expression: FRAMES_IN_PAGE, awaitPromise: true }),
      new Promise((r) => setTimeout(r, 500)),
    ])
    await send('Page.setWebLifecycleState', { state: 'frozen' })
    await send('Debugger.enable')
    await send('Debugger.pause')
  }

  private async thaw(page: Page): Promise<void> {
    const session = this.frozen.get(page)
    if (!session) return
    this.frozen.delete(page)
    const send = (method: string, params?: Record<string, unknown>) => session.send(method as never, params as never).catch(() => {})
    await send('Debugger.resume')
    await send('Debugger.disable')
    await send('Page.setWebLifecycleState', { state: 'active' })
    await send('Animation.setPlaybackRate', { playbackRate: 1 })
    await send('Animation.disable')
    await send('Runtime.evaluate', { expression: THAW_IN_PAGE })
    /* Let go once the cast session holds the page's size: letting go now would reflow it first. */
    this.handover.set(page, session)
  }

  /** Ask the site whether the page changed since it was loaded: its ETag, else its Last-Modified. */
  private async revalidate(page: Page): Promise<Revalidated> {
    const was = this.validators.get(page)
    const url = page.url()
    if (!was || (!was.etag && !was.lastModified) || !this.context || !/^https?:/.test(url)) return 'unknown'
    const headers: Record<string, string> = {}
    if (was.etag) headers['if-none-match'] = was.etag
    if (was.lastModified) headers['if-modified-since'] = was.lastModified
    try {
      const response = await this.context.request.get(url, { headers, maxRedirects: 0, failOnStatusCode: false, timeout: 8000 })
      const status = response.status()
      const now = response.headers()
      await response.dispose().catch(() => {})
      if (status === 304) return 'same'
      if (status >= 200 && status < 300) {
        if (was.etag && now.etag) return now.etag === was.etag ? 'same' : 'changed'
        if (was.lastModified && now['last-modified']) return now['last-modified'] === was.lastModified ? 'same' : 'changed'
        return 'unknown'
      }
      return 'unknown'
    } catch {
      return 'offline'
    }
  }

  /** Open an address, after the one check that decides: http, https or about:blank. */
  async navigate(typed: string): Promise<PageState> {
    const address = normaliseAddress(typed)
    if (!address.ok) throw new Error(address.why)
    this.trace(`go ${address.url}`)
    this.sharp?.input()
    let page: Page
    try {
      page = await this.page()
    } catch (error) {
      this.trace(`page failed ${String(error).split('\n')[0]}`)
      throw error
    }
    try {
      this.trace('goto')
      await page.goto(address.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      this.trace('domcontentloaded')
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0]! : String(error)
      this.trace(`goto failed ${message}`)
      if (!/interrupted by another navigation|net::ERR_ABORTED/.test(message)) throw new Error(`Could not open ${address.url}: ${message}`)
    }
    return this.settled()
  }

  async back(): Promise<PageState> {
    const page = await this.page()
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null)
    return this.settled()
  }

  async forward(): Promise<PageState> {
    const page = await this.page()
    await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null)
    return this.settled()
  }

  async reload(): Promise<PageState> {
    const page = await this.page()
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null)
    return this.settled()
  }

  async stop(): Promise<void> {
    if (this.session) await this.session.send('Page.stopLoading').catch(() => {})
  }

  private async settled(): Promise<PageState> {
    const state = await this.readState()
    this.tell(state)
    return state
  }

  /**
   * The page in front's state, to every viewer. A new page's first frames can come before its state does (the state is
   * read after a short wait), and a viewer ends its "Opening…" cover on a frame AFTER the state that commits it: a page
   * that paints once and stays still would leave the cover up. So the newest frame, when it is the new page's, follows.
   */
  private tell(state: PageState): void {
    this.trace(`state ${state.url}`)
    const moved = state.url !== this.lastState.url
    this.lastState = state
    for (const one of this.listeners) one.page?.(state)
    if (moved && this.frameSinceCommit && this.newestFrame) for (const one of this.listeners) one.frame?.(this.newestFrame)
  }

  async currentState(): Promise<PageState> {
    await this.page()
    return this.settled()
  }

  async snapshot(options: { query?: string | null; withText?: boolean; maxText?: number; maxElements?: number } = {}): Promise<Snapshot> {
    const page = await this.page()
    const args: CollectArgs = {
      slot: SLOT,
      maxText: Math.min(100_000, Math.max(500, options.maxText ?? 20_000)),
      maxElements: Math.min(500, Math.max(1, options.maxElements ?? 250)),
      query: options.query ?? null,
      withText: options.withText ?? true,
    }
    return (await page.evaluate(inPage(collect, args))) as Snapshot
  }

  async readPage(options: { maxText?: number; interactiveOnly?: boolean } = {}): Promise<string> {
    const snap = await this.snapshot({ withText: !options.interactiveOnly, ...(options.maxText ? { maxText: options.maxText } : {}) })
    return describe(snap)
  }

  async find(query: string): Promise<string> {
    const q = query.trim().slice(0, 200)
    if (!q) throw new Error('Say what to find.')
    const snap = await this.snapshot({ query: q, withText: false, maxElements: 25 })
    return describe(snap, { query: q })
  }

  private async pointFor(ref: string): Promise<{ x: number; y: number }> {
    const page = await this.page()
    if (!/^e\d{1,5}$/.test(ref)) throw new Error(`"${ref.slice(0, 20)}" is not a ref. Refs look like e12 and come from read_page or find.`)
    const at = (await page.evaluate(inPage(locate, { slot: SLOT, ref }))) as { x: number; y: number } | { why: string }
    if ('why' in at) throw new Error(at.why)
    return at
  }

  async click(target: { ref?: string; x?: number; y?: number; button?: 'left' | 'right' | 'middle'; double?: boolean }): Promise<PageState> {
    const page = await this.page()
    let at: { x: number; y: number }
    if (target.ref) at = await this.pointFor(target.ref)
    else if (Number.isFinite(target.x) && Number.isFinite(target.y)) at = { x: target.x!, y: target.y! }
    else throw new Error('Say what to click: a ref from read_page or find, or x and y in viewport pixels.')
    const before = page.url()
    await page.mouse.click(at.x, at.y, { button: target.button ?? 'left', clickCount: target.double ? 2 : 1 })
    /* A click that navigates: wait for the new document a little, never long. */
    await page.waitForURL((url) => url.href !== before, { timeout: 1500, waitUntil: 'commit' }).catch(() => {})
    if (page.url() !== before) await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {})
    return this.settled()
  }

  async type(text: string, ref?: string): Promise<void> {
    const page = await this.page()
    if (ref) {
      const at = await this.pointFor(ref)
      await page.mouse.click(at.x, at.y)
    }
    await page.keyboard.type(text.slice(0, 10_000))
  }

  async press(key: string): Promise<PageState> {
    const page = await this.page()
    if (!key || key.length > 64) throw new Error('Say one key or chord, like Enter or Control+a.')
    await page.keyboard.press(key)
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {})
    return this.settled()
  }

  async scroll(how: { direction?: string; amount?: number; ref?: string; x?: number; y?: number }): Promise<string> {
    const page = await this.page()
    const vp = this.viewport()
    let at = { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) }
    if (how.ref) at = await this.pointFor(how.ref)
    else if (Number.isFinite(how.x) && Number.isFinite(how.y)) at = { x: how.x!, y: how.y! }
    const amount = Math.min(10_000, Math.max(1, Number(how.amount) || Math.round(vp.height * 0.8)))
    const direction = how.direction ?? (how.ref ? null : 'down')
    if (direction) {
      const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0
      const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0
      if (!dx && !dy) throw new Error('direction is up, down, left or right.')
      await page.mouse.move(at.x, at.y)
      await page.mouse.wheel(dx, dy)
      await page.waitForTimeout(250)
    }
    const y = await page.evaluate(() => [Math.round(window.scrollY), document.documentElement.scrollHeight, window.innerHeight]).catch(() => null)
    return y ? `Scrolled. Now at ${y[0]} of ${y[1]} (viewport ${y[2]} tall).` : 'Scrolled.'
  }

  async screenshot(): Promise<Buffer> {
    const page = await this.page()
    return page.screenshot({ type: 'png', timeout: 15_000 })
  }

  async waitFor(what: { text?: string; selector?: string; url?: string; gone?: boolean; timeoutMs?: number }): Promise<string> {
    const page = await this.page()
    const timeout = Math.min(30_000, Math.max(100, Number(what.timeoutMs) || 10_000))
    const state = what.gone ? 'hidden' : 'visible'
    try {
      if (what.text) await page.getByText(what.text.slice(0, 500)).first().waitFor({ state, timeout })
      else if (what.selector) await page.locator(what.selector.slice(0, 500)).first().waitFor({ state, timeout })
      else if (what.url) {
        const part = what.url.slice(0, 500)
        await page.waitForURL((url) => url.href.includes(part), { timeout })
      } else await page.waitForTimeout(Math.min(timeout, 10_000))
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n')[0]! : String(error)
      throw new Error(`Not within ${timeout} ms: ${message}`)
    }
    return 'It happened.'
  }

  /* ------------------------------------------------------------------ *
   * The console: what the pages said.
   * ------------------------------------------------------------------ */

  private note(said: Said): void {
    const entry = this.console.add(said)
    for (const one of this.listeners) one.said?.(entry)
  }

  /** Ask every page watching to show a view: the Console, a walkthrough, a before/after set. Answers how many pages were asked. */
  show(view: string, id: string | null): number {
    for (const one of this.listeners) one.show?.(view, id)
    return this.listeners.size
  }

  clearConsole(): void {
    this.console.clear()
    for (const one of this.listeners) one.cleared?.()
  }

  /* ------------------------------------------------------------------ *
   * Showing the person what an agent is about to do.
   * ------------------------------------------------------------------ */

  /** Outline an element (a ref, a selector, or a point) with a label, for `ms`. */
  async highlight(what: { ref?: string; selector?: string; x?: number; y?: number; label: string; ms?: number }): Promise<{ x: number; y: number; width: number; height: number }> {
    const page = await this.page()
    if (what.ref && !/^e\d{1,5}$/.test(what.ref)) throw new Error(`"${what.ref.slice(0, 20)}" is not a ref. Refs look like e12 and come from read_page or find.`)
    const got = (await page.evaluate(
      inPage(showHighlight, {
        slot: SLOT,
        id: HIGHLIGHT,
        ref: what.ref ?? null,
        selector: what.selector?.slice(0, 500) ?? null,
        x: what.x ?? null,
        y: what.y ?? null,
        label: what.label,
        ms: what.ms ?? 2500,
      }),
    )) as Highlighted
    if ('why' in got) throw new Error(got.why)
    return got
  }

  async unhighlight(): Promise<boolean> {
    const page = await this.page()
    return (await page.evaluate(inPage(clearHighlight, { id: HIGHLIGHT }))) as boolean
  }

  /* ------------------------------------------------------------------ *
   * Captures for before/after: a page of their own, out of sight.
   * ------------------------------------------------------------------ */

  async capture(ask: CaptureAsk): Promise<{ png: Buffer; url: string; title: string }> {
    const address = normaliseAddress(ask.url)
    if (!address.ok) throw new Error(address.why)
    const context = await this.ready()
    let page: Page
    this.quietNext = true
    try {
      page = await context.newPage()
    } finally {
      this.quietNext = false
    }
    this.quiet.add(page)
    try {
      await page.setViewportSize({ width: ask.width, height: ask.height })
      await page.emulateMedia({ colorScheme: ask.theme })
      try {
        await page.goto(address.url, { waitUntil: 'load', timeout: 30_000 })
      } catch (error) {
        const message = error instanceof Error ? error.message.split('\n')[0]! : String(error)
        throw new Error(`Could not open ${address.url} for the capture: ${message}`)
      }
      /* Said again, on this page's own CDP session, just before the picture: a Playwright client
         attached to the endpoint (connectOverCDP) applies its own default, `light`, to every new
         page it sees, and that overrode `emulateMedia` — measured with one attached. */
      const own = await context.newCDPSession(page)
      await own.send('Emulation.setEmulatedMedia', { media: '', features: [{ name: 'prefers-color-scheme', value: ask.theme }] }).catch(() => {})
      await own.detach().catch(() => {})
      await page.waitForTimeout(Math.min(10_000, Math.max(0, ask.settleMs ?? 600)))
      const png = await page.screenshot({ type: 'png', fullPage: ask.fullPage === true, timeout: 20_000 })
      return { png, url: page.url(), title: await page.title().catch(() => '') }
    } finally {
      await page.close().catch(() => {})
      this.quiet.delete(page)
    }
  }

  /**
   * A page of the browser that is never adopted, never in front and never streamed by the engine: a pane's
   * (`panes.ts`, protocol 2.166.0), which casts and takes input on its own session. `release` closes it.
   */
  async quietPage(): Promise<{ page: Page; context: BrowserContext }> {
    const context = await this.ready()
    this.quietNext = true
    let page: Page
    try {
      page = await context.newPage()
    } finally {
      this.quietNext = false
    }
    this.quiet.add(page)
    return { page, context }
  }

  async release(page: Page): Promise<void> {
    await page.close().catch(() => {})
    this.quiet.delete(page)
  }

  /* ------------------------------------------------------------------ *
   * Chromium's own DevTools, for the page in front.
   * ------------------------------------------------------------------ */

  /** The DevTools frontend's address for the page in front: Chrome's own, speaking to that page through the proxy. */
  async devtoolsUrl(): Promise<string> {
    await this.page()
    const session = this.session
    if (!session) throw new Error('The browser is running without a DevTools endpoint.')
    const info = (await session.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } }
    const socket = this.cdp.pageSocket(info.targetInfo.targetId)
    if (!socket) throw new Error('The browser is running without a DevTools endpoint.')
    return devtoolsFrontend(socket)
  }

  /** Open DevTools for the page in front in a window of its own (one at a time; a second press points it at the page in front now). */
  async openDevtools(): Promise<string> {
    const url = await this.devtoolsUrl()
    if (!this.devtools) this.devtools = new DevtoolsWindow((line) => this.log(line), this.env)
    await this.devtools.open(url)
    return url
  }

  hasProfile(): boolean {
    return existsSync(profileDir(this.env))
  }
}
