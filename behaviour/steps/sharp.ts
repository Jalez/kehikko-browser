import type { StepDef } from '../gherkin.ts'
import { until, type World } from '../harness/module.ts'

/** The picture's own pixels against the pixels the screen shows for it. */
const sizesOf = (w: World) =>
  w.page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement
    return { picture: canvas.width, shown: Math.round(canvas.clientWidth * devicePixelRatio) }
  }) as Promise<{ picture: number; shown: number }>

export const SHARP: StepDef[] = [
  {
    says: /^I turn on Sharp text on Retina screens$/,
    run: async (w) => {
      /* The module's own header (`HeaderFallback`) when no host draws it: the menu, then the toggle. */
      const menu = w.page.locator('button[aria-label^="Menu"]').first()
      const toggle = w.page.locator('[data-item="sharp"]')
      await menu.click()
      await toggle.click()
      /* Read back from the menu: the page holds the setting, and draws the toggle from it. */
      let seen: string | null = null
      await until('Sharp text is on', async () => {
        if (!(await toggle.isVisible())) await menu.click()
        seen = await toggle.getAttribute('aria-checked')
        return seen === 'true'
      }, 5_000).catch((error: Error) => {
        throw new Error(`${error.message}; the toggle says aria-checked=${seen}`)
      })
      await w.page.keyboard.press('Escape')
    },
  },
  {
    says: /^Browser's view shows the page as Chrome casts it, for (\d+) seconds$/,
    run: async (w, seconds) => {
      const until = Date.now() + Number(seconds) * 1000
      while (Date.now() < until) {
        const { picture, shown } = await sizesOf(w)
        if (Math.abs(picture - shown) <= 1) throw new Error(`the picture was taken at the screen's own pixels (${picture} of ${shown}) with Sharp text off`)
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    },
  },
  {
    says: /^Browser's view shows the page at the screen's own pixels$/,
    run: async (w) => {
      /* The canvas holds the picture's own pixels (the viewer draws it as it is), so its size is the picture's. */
      const sizes = () =>
        w.page.evaluate(() => {
          const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement
          return { picture: canvas.width, shown: Math.round(canvas.clientWidth * devicePixelRatio) }
        }) as Promise<{ picture: number; shown: number }>
      await until("the picture has as many pixels as the screen shows", async () => {
        const { picture, shown } = await sizes()
        return Math.abs(picture - shown) <= 1
      }, 5_000).catch(async (error) => {
        /* What the engine did in those seconds: frames cast, sharp pictures taken (and how long each took), echoes dropped. */
        const lately = Date.now() - 6_000
        const trace = w
          .said()
          .split('\n')
          .map((line) => /trace (\d+) (frame|sharp|echo)(?: (\S+))?/.exec(line))
          .filter((m): m is RegExpExecArray => Boolean(m) && Number(m![1]) >= lately)
        const count = (what: string) => trace.filter((m) => m[2] === what).length
        const took = trace.filter((m) => m[2] === 'sharp').map((m) => m[3]).join(', ')
        throw new Error(`${error.message}; the picture is ${JSON.stringify(await sizes())}; in the last 6 s the engine cast ${count('frame')} frames, took ${count('sharp')} sharp pictures (${took || 'none'} ms) and dropped ${count('echo')} echoes; besides frames: ${w.said().split('\n').filter((line) => /trace (\d+) /.test(line) && Number(/trace (\d+)/.exec(line)![1]) >= lately && !/trace \d+ frame/.test(line)).map((line) => line.replace(/^.*trace \d+ /, '')).slice(-15).join(' | ')}`)
      })
    },
  },
]
