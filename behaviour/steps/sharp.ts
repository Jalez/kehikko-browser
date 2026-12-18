import type { StepDef } from '../gherkin.ts'
import { until } from '../harness/module.ts'

export const SHARP: StepDef[] = [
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
        throw new Error(`${error.message}; the picture is ${JSON.stringify(await sizes())}`)
      })
    },
  },
]
