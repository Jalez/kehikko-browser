import { expect } from 'bun:test'

import type { StepDef } from '../gherkin.ts'
import { lately, until, type World } from '../harness/module.ts'

const SHOWN = '/shown'

/** Cmd on a Mac, Ctrl elsewhere: as the module's page reads the computer it runs on. */
const reloadChord = async (w: World) => ((await w.page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent))) ? 'Meta+r' : 'Control+r')

const press = async (w: World, keys: string) => {
  w.kept.set('loads before', w.loads(SHOWN))
  await w.page.keyboard.press(keys)
}

export const RELOAD_KEYS: StepDef[] = [
  {
    says: /^Browser shows a page$/,
    run: async (w) => {
      const field = w.page.locator('input[data-slot="input"]').first()
      await field.fill(w.site(SHOWN))
      await field.press('Enter')
      await until('the site\'s page is loaded in Browser', () => w.loads(SHOWN) === 1, 20_000).catch((error: Error) => {
        throw new Error(`${error.message}; loaded ${w.loads(SHOWN)} times; the engine: ${lately(w)}`)
      })
      /* Shown, as the person sees it: the module has heard the page is there, and Back goes back from it. */
      await until('Browser offers to go back from the page it shows', () => w.page.getByRole('button', { name: 'Back', exact: true }).isEnabled(), 10_000)
      expect(await field.inputValue()).toBe(w.site(SHOWN))
    },
  },
  {
    says: /^Browser shows nothing$/,
    run: async (w) => {
      await w.page.getByText('Nothing is open in this space yet.').waitFor({ timeout: 10_000 })
    },
  },
  {
    says: /^the keyboard is in that page$/,
    run: async (w) => {
      await w.page.getByTestId('viewer').click()
      expect(await w.page.evaluate(() => document.activeElement?.getAttribute('data-testid'))).toBe('viewer')
    },
  },
  {
    says: /^the keyboard is in Browser's address field$/,
    run: async (w) => {
      await w.page.locator('input[data-slot="input"]').first().focus()
    },
  },
  { says: /^I press F5$/, run: (w) => press(w, 'F5') },
  { says: /^I press Cmd\+R, or Ctrl\+R off a Mac$/, run: async (w) => press(w, await reloadChord(w)) },
  {
    says: /^the page shown is loaded again$/,
    run: async (w) => {
      const before = w.kept.get('loads before') as number
      await until('the page shown is loaded again', () => w.loads(SHOWN) === before + 1, 10_000)
      /* Once: a key held down is one reload. */
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(w.loads(SHOWN)).toBe(before + 1)
    },
  },
  {
    says: /^Browser's own page was not reloaded$/,
    run: async (w) => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(await w.page.evaluate(() => (window as unknown as { behaviourMark?: number }).behaviourMark)).toBe(1)
    },
  },
]
