import type { CDPSession } from 'playwright-core'

import type { Frame } from './engine.ts'

/** How long the page must stay still before its picture is taken again at the screen's own pixels: longer than the
    gap between a person's clicks or keys in a burst, so quick work never waits on a screenshot. */
export const STILL_MS = 500
/** A cast frame this soon after a sharp picture, with no input between, is the screenshot's own repaint. */
export const ECHO_MS = 150
/** Longest a screenshot may hold back what is cast while it is taken; a slower one is dropped. */
export const HOLD_MS = 500
/** After an echo was dropped, one more sharp picture this much later, in case the page did change in it. */
export const CHECK_MS = 1_000
/** A screenshot not back by then is given up, so it never holds the ones after it. */
export const GIVE_UP_MS = 3_000
/** The JPEG quality Chrome casts at (`engine.ts`): lighter than a still picture needs, since a moving page
    is not looked at closely. The still picture that follows is taken at `STILL_QUALITY`. */
export const MOVING_QUALITY = 50
export const STILL_QUALITY = 90

/**
 * A still page shown at its best: at the screen's full sharpness with Sharp text on (Retina), and clean
 * otherwise (`asked`): Chrome casts at `MOVING_QUALITY`, light while the page moves, and a still page is
 * taken again at `STILL_QUALITY`.
 *
 * Chrome casts frames at CSS pixels whatever the device pixel ratio (`bench/smoothness.md`), so on a
 * Retina screen every cast frame is half the pixels the view shows. Casting is right while the page
 * moves, where frames a second matter more than pixels; once it has been still for `STILL_MS`, one
 * screenshot at device pixels replaces the last cast frame, and the page draws it as it is.
 *
 * Taking the screenshot makes Chrome paint, and the paint is cast again, not always byte for byte the
 * same. Passed on, that frame would replace the sharp picture with a soft one and start the wait for the
 * next screenshot: a loop. So a cast frame within `ECHO_MS` of a sharp picture, with no input between,
 * is dropped as its echo, and so is one cast while the screenshot is taken, or one that repeats either. A page that did change in that moment is not
 * left stale: one check picture follows `CHECK_MS` later, and its own echo ends it. A still page costs
 * two screenshots; any other new frame is passed on and starts the wait again.
 */
export class Sharpener {
  private timer: ReturnType<typeof setTimeout> | null = null
  private last: Frame | null = null
  /** The cast pictures a sharp one stands for: the one it was taken over, and its echoes. */
  private stands = new Set<string>()
  private sharpAt = 0
  private checked = false
  private taking = false
  private takingSince = 0
  /** Cast while the screenshot was taken. */
  private echoes = new Set<string>()
  private generation = 0
  private retried = false

  constructor(
    private readonly session: CDPSession,
    private readonly scale: () => number,
    private readonly show: (frame: Frame) => void,
    private readonly trace: (what: string) => void = () => {},
    /** The viewport in CSS pixels and the device pixel ratio Chrome draws it at, whatever `scale` says. */
    private readonly device: () => { scale: number; width: number; height: number } = () => ({ scale: 1, width: 0, height: 0 }),
  ) {}

  /** A cast frame: pass it on unless a sharp picture already shows it. Returns whether it was passed on. */
  cast(frame: Frame): boolean {
    /* Cast while a screenshot is being taken: the paint it asked for, if it comes soon. A screenshot that
       takes longer (a page still loading, a slow machine) never holds the page back: later frames are
       shown as they come, and that screenshot is not. */
    if (this.taking && Date.now() - this.takingSince <= HOLD_MS) {
      this.echoes.add(frame.data)
      return false
    }
    if (this.stands.size) {
      if (this.stands.has(frame.data)) return false
      if (Date.now() - this.sharpAt <= ECHO_MS) {
        this.stands.add(frame.data)
        this.trace('echo')
        if (!this.checked) this.arm(CHECK_MS)
        return false
      }
    }
    this.stands.clear()
    this.checked = false
    this.retried = false
    this.last = frame
    this.generation += 1
    this.show(frame)
    this.arm(STILL_MS)
    return true
  }

  /** The person acted (pointer, wheel, keys): the page may be about to move, so a sharp picture pending
      or being taken is not shown, and the wait starts again from now. When the sharp picture is already
      shown, nothing is taken again unless the page itself changes (a new cast frame). */
  input(): void {
    this.stop()
    this.sharpAt = 0
    if (!this.stands.size) this.arm(STILL_MS)
  }

  /** Sharp pictures turned off: none is taken, and a sharp picture showing gives way to the last frame cast. */
  plain(): void {
    this.stop()
    if (!this.stands.size || !this.last) return
    this.stands.clear()
    this.show(this.last)
    /* The clean picture in its place, once the page is still. */
    this.arm(STILL_MS)
  }

  /**
   * What a still picture is asked as, from the compositor's surface: at the screen's own pixels with Sharp text
   * on (Retina), and otherwise at CSS pixels (scaled down from a Retina surface) at `STILL_QUALITY`, in place
   * of the cast's lighter `MOVING_QUALITY`. Not `fromSurface: false`, though it costs Chrome's drawing nothing
   * after: on macOS headless that screenshot never comes back.
   */
  private async asked(): Promise<Record<string, unknown>> {
    if (this.scale() > 1) return { format: 'jpeg', quality: 85, optimizeForSpeed: true }
    const { scale, width, height } = this.device()
    if (scale <= 1) return { format: 'jpeg', quality: STILL_QUALITY, optimizeForSpeed: true }
    /* A clip is in the document's coordinates: it starts where the page is scrolled to, not at its top. */
    const metrics = (await this.session.send('Page.getLayoutMetrics')) as { cssVisualViewport?: { pageX: number; pageY: number } }
    const { pageX: x = 0, pageY: y = 0 } = metrics.cssVisualViewport ?? {}
    return { format: 'jpeg', quality: STILL_QUALITY, optimizeForSpeed: true, clip: { x, y, width, height, scale: 1 / scale } }
  }

  /** Stop waiting: the session is going, or the page is out of sight. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.generation += 1
    /* Stopped: a screenshot still out is not asked for again; the next cast frame starts over. */
    this.retried = true
    /* ...and it holds nothing back: what is cast now is the page moving, and is shown at once. */
    this.takingSince = 0
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const check = this.stands.size > 0
    this.timer = setTimeout(() => void this.take(check), ms)
  }

  private async take(check: boolean): Promise<void> {
    this.timer = null
    /* One at a time: a screenshot that never comes back does not start a pile of them. */
    if (this.taking) {
      /* A slow one is still out (it is given up after GIVE_UP_MS): asked for again after it. */
      this.arm(STILL_MS)
      return
    }
    const from = this.last
    if (!from) return
    const generation = this.generation
    const started = Date.now()
    this.taking = true
    this.takingSince = started
    this.echoes.clear()
    const slow = setTimeout(() => this.release(), HOLD_MS)
    /* A screenshot that never comes back would hold every later one: it is given up after GIVE_UP_MS. */
    let why = 'failed'
    const shot = (await Promise.race([
      this.asked().then((asked) => this.session.send('Page.captureScreenshot', asked as never)).catch((error: unknown) => {
        why = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 80) : 'failed'
        return null
      }),
      new Promise<null>((resolve) => setTimeout(() => {
        why = 'timed out'
        resolve(null)
      }, GIVE_UP_MS)),
    ])) as { data?: string } | null
    clearTimeout(slow)
    this.taking = false
    const echoes = [...this.echoes]
    this.echoes.clear()
    /* The person acted while it was taken: the page may have moved, so the last thing cast is shown. */
    if (!shot?.data || generation !== this.generation) {
      const newest = echoes.at(-1)
      if (newest) this.cast({ ...from, data: newest })
      /* A screenshot that failed, or came back after a slow one was let go (`release`), on a page
         that has not cast since: asked for once more. */
      else if (!this.retried && !this.timer) {
        this.trace(`unsharp ${shot?.data ? 'late' : why}`)
        this.retried = true
        this.arm(STILL_MS)
      }
      return
    }
    this.trace(`${this.scale() > 1 ? 'sharp' : 'clean'} ${Date.now() - started}`)
    if (check) this.checked = true
    this.stands.add(from.data)
    for (const one of echoes) this.stands.add(one)
    this.sharpAt = Date.now()
    this.show({ data: shot.data, width: from.width, height: from.height })
    if (echoes.length && !this.checked) this.arm(CHECK_MS)
  }

  /** The screenshot is slow: what was cast meanwhile is shown now, and the screenshot will not be. */
  private release(): void {
    const newest = [...this.echoes].at(-1)
    this.echoes.clear()
    if (!newest || !this.last) return
    this.generation += 1
    this.last = { ...this.last, data: newest }
    this.show(this.last)
    this.arm(STILL_MS)
  }
}
