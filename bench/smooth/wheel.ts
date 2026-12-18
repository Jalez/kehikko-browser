import type { Page } from 'playwright-core'

/**
 * The wheel turned at a steady rate, as a trackpad or a free-spinning wheel sends it: trusted wheel input
 * through the DevTools protocol, one step every `every` ms on the clock, never waiting for the step before.
 * Playwright's own `mouse.wheel` waits on a round trip for each step, which held the bench to ~19 steps a
 * second whatever the pipeline could do. Returns the rate the steps actually went out at.
 */
export async function turnWheel(page: Page, at: { x: number; y: number }, steps: number, dy: number, every = 1000 / 60): Promise<{ seconds: number; stepsPerSecond: number }> {
  const cdp = await page.context().newCDPSession(page)
  try {
    const sent: Promise<unknown>[] = []
    const start = performance.now()
    for (let i = 0; i < steps; i++) {
      const due = start + i * every
      const wait = due - performance.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      sent.push(cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: dy }).catch(() => {}))
    }
    const seconds = (performance.now() - start) / 1000
    await Promise.all(sent)
    return { seconds, stepsPerSecond: steps / Math.max(seconds, 0.001) }
  } finally {
    await cdp.detach().catch(() => {})
  }
}
