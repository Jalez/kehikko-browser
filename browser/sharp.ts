import type { CDPSession } from 'playwright-core'

import type { Frame } from './engine.ts'

/** How long the page must stay still before its picture is taken again at the screen's own pixels. */
export const STILL_MS = 300
/** A cast frame this soon after a sharp picture, with no input between, is the screenshot's own repaint. */
export const ECHO_MS = 150
/** After an echo was dropped, one more sharp picture this much later, in case the page did change in it. */
export const CHECK_MS = 1_000

/**
 * A still page shown at the screen's full sharpness.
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
  /** Cast while the screenshot was taken. */
  private echoes = new Set<string>()
  private generation = 0

  constructor(
    private readonly session: CDPSession,
    private readonly scale: () => number,
    private readonly show: (frame: Frame) => void,
    private readonly trace: (what: string) => void = () => {},
  ) {}

  /** A cast frame: pass it on unless a sharp picture already shows it. Returns whether it was passed on. */
  cast(frame: Frame): boolean {
    /* Cast while a screenshot is being taken: the paint it asked for. */
    if (this.taking) {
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

  /** Stop waiting: the session is going, or the page is out of sight. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.generation += 1
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.scale() <= 1) return
    const check = this.stands.size > 0
    this.timer = setTimeout(() => void this.take(check), ms)
  }

  private async take(check: boolean): Promise<void> {
    this.timer = null
    const from = this.last
    const generation = this.generation
    if (!from) return
    const started = Date.now()
    this.taking = true
    this.echoes.clear()
    const shot = (await this.session.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, optimizeForSpeed: true } as never).catch(() => null)) as { data?: string } | null
    this.taking = false
    const echoes = [...this.echoes]
    this.echoes.clear()
    /* The person acted while it was taken: the page may have moved, so the last thing cast is shown. */
    if (!shot?.data || generation !== this.generation) {
      const newest = echoes.at(-1)
      if (newest) this.cast({ ...from, data: newest })
      return
    }
    this.trace(`sharp ${Date.now() - started}`)
    if (check) this.checked = true
    this.stands.add(from.data)
    for (const one of echoes) this.stands.add(one)
    this.sharpAt = Date.now()
    this.show({ data: shot.data, width: from.width, height: from.height })
    if (echoes.length && !this.checked) this.arm(CHECK_MS)
  }
}
