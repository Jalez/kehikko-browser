import type { CDPSession } from 'playwright-core'

import type { Frame } from './engine.ts'

/** How long the page must stay still before its picture is taken again at the screen's own pixels. */
export const STILL_MS = 300

/**
 * A still page shown at the screen's full sharpness.
 *
 * Chrome casts frames at CSS pixels whatever the device pixel ratio (`bench/smoothness.md`), so on a
 * Retina screen every cast frame is half the pixels the view shows. Casting is right while the page
 * moves, where frames a second matter more than pixels; once it has been still for `STILL_MS`, one
 * screenshot at device pixels replaces the last cast frame, and the page draws it as it is.
 *
 * A cast frame that only repeats the picture from before the screenshot (Chrome casts again once it
 * has painted for the screenshot) is dropped, so the sharp picture is not replaced by a soft copy of
 * itself and no further screenshot follows. Any new picture is passed on and starts the wait again.
 */
export class Sharpener {
  private timer: ReturnType<typeof setTimeout> | null = null
  private last: Frame | null = null
  private sharpOf: string | null = null
  private generation = 0

  constructor(
    private readonly session: CDPSession,
    private readonly scale: () => number,
    private readonly show: (frame: Frame) => void,
    private readonly trace: (what: string) => void = () => {},
  ) {}

  /** A cast frame: pass it on unless it repeats the picture a sharp one already shows. Returns whether it was passed on. */
  cast(frame: Frame): boolean {
    if (this.sharpOf !== null && frame.data === this.sharpOf) return false
    this.sharpOf = null
    this.last = frame
    this.generation += 1
    this.show(frame)
    this.arm()
    return true
  }

  /** The person acted (pointer, wheel, keys): the page may be about to move, so a sharp picture pending
      or being taken is not shown, and the wait starts again from now. When the sharp picture is already
      shown, nothing is taken again unless the page itself changes (a new cast frame). */
  input(): void {
    this.stop()
    if (this.sharpOf === null) this.arm()
  }

  /** Stop waiting: the session is going, or the page is out of sight. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.generation += 1
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.scale() <= 1) return
    this.timer = setTimeout(() => void this.take(), STILL_MS)
  }

  private async take(): Promise<void> {
    this.timer = null
    const from = this.last
    const generation = this.generation
    if (!from) return
    const started = Date.now()
    const shot = (await this.session.send('Page.captureScreenshot', { format: 'jpeg', quality: 85, optimizeForSpeed: true } as never).catch(() => null)) as { data?: string } | null
    /* Moved while it was taken: the newer cast frame stands, and its own wait follows. */
    if (!shot?.data || generation !== this.generation) return
    this.trace(`sharp ${Date.now() - started}`)
    this.sharpOf = from.data
    this.show({ data: shot.data, width: from.width, height: from.height })
  }
}
