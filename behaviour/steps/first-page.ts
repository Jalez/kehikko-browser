import type { StepDef } from '../gherkin.ts'
import { until } from '../harness/module.ts'

/** The colour of the view's canvas at a point given in CSS pixels of the view. */
const colourAt = ({ x, y }: { x: number; y: number }) => {
  const canvas = document.querySelector('[data-testid="viewer"] canvas') as HTMLCanvasElement | null
  if (!canvas || (canvas.width === 300 && canvas.height === 150)) return null
  const sx = canvas.width / (canvas.clientWidth || canvas.width)
  const sy = canvas.height / (canvas.clientHeight || canvas.height)
  const d = canvas.getContext('2d')!.getImageData(Math.round(x * sx), Math.round(y * sy), 1, 1).data
  return [d[0]!, d[1]!, d[2]!]
}

export const FIRST_PAGE: StepDef[] = [
  {
    says: /^I open the target page$/,
    run: async (w) => {
      const field = w.page.locator('input[data-slot="input"]').first()
      await field.fill(w.site('/target'))
      const pressed = Date.now()
      await field.press('Enter')
      w.kept.set('pressed', pressed)
    },
  },
  {
    says: /^its picture is on Browser's view within (\d+) seconds of my pressing Enter$/,
    run: async (w, seconds) => {
      const pressed = w.kept.get('pressed') as number
      /* The target, #c00 at 200..300, 150..250 of the page, as drawn on the view. */
      await until('the target is drawn on the view', async () => {
        const rgb = (await w.page.evaluate(colourAt, { x: 250, y: 200 })) as number[] | null
        return Boolean(rgb && rgb[0]! > 150 && rgb[1]! < 60 && rgb[2]! < 60)
      }, 20_000)
      const took = Date.now() - pressed
      if (took > Number(seconds) * 1000) throw new Error(`it took ${(took / 1000).toFixed(1)} s`)
    },
  },
]
