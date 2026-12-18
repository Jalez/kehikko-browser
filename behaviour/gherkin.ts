/**
 * The behaviour suite: `behaviour/features/*.feature`, in the person's words, run end to end against the
 * real module (`harness/module.ts`): its own server, its own Chrome, and its page in a browser as a person
 * has it. The feature files are the source; each step's sentence is matched to its code in `steps/`, and a
 * sentence that matches none fails the scenario rather than passing unchecked.
 *
 *     bun run behaviour            # every scenario
 *     bun run behaviour reload     # the features whose file name contains "reload"
 *
 * A plain script, not `bun test`: the unit tests' preload replaces the DOM and `fetch` and drops every
 * `KEHIKOT_*` variable, none of which the real module may have. Each scenario gets a fresh world.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { AstBuilder, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin'

import { STEPS } from './steps/index.ts'
import { startWorld, type World } from './harness/module.ts'

/* The engine says what it cast, took and dropped (`trace` in browser/engine.ts), for a failure to quote. */
process.env.KEHIKOT_BROWSER_TRACE = '1'

export interface StepDef {
  says: RegExp
  run: (world: World, ...said: string[]) => unknown | Promise<unknown>
}

const FEATURES = join(import.meta.dir, 'features')
const SCENARIO_MS = 90_000

function parse(file: string) {
  let ids = 0
  const doc = new Parser(new AstBuilder(() => String(ids++)), new GherkinClassicTokenMatcher()).parse(readFileSync(file, 'utf8'))
  if (!doc.feature) throw new Error(`${file} holds no feature`)
  return doc.feature
}

function match(text: string): { def: StepDef; said: string[] } | null {
  const found = STEPS.map((def) => ({ def, m: def.says.exec(text) })).filter((one) => one.m)
  if (found.length > 1) throw new Error(`"${text}" matches more than one step`)
  return found[0] ? { def: found[0].def, said: found[0].m!.slice(1) } : null
}

const within = <T>(promise: Promise<T>, ms: number, what: string) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000} s`)), ms))])

async function main(filter: string | undefined): Promise<number> {
  const files = readdirSync(FEATURES).filter((name) => name.endsWith('.feature') && (!filter || name.includes(filter))).sort()
  let passed = 0
  let failed = 0
  for (const file of files) {
    const feature = parse(join(FEATURES, file))
    console.log(`\nFeature: ${feature.name}`)
    for (const child of feature.children) {
      const scenario = child.scenario
      if (!scenario) continue
      const started = Date.now()
      let world: World | null = null
      let error: string | null = null
      let at = ''
      try {
        /* Every sentence is matched before anything starts: an unknown one fails at once. */
        const steps = scenario.steps.map((step) => {
          const found = match(step.text)
          if (!found) throw new Error(`No step says "${step.text}". Add it to behaviour/steps/.`)
          return { line: `${step.keyword.trim()} ${step.text}`, ...found }
        })
        await within(
          (async () => {
            /* @retina: the module's page on a screen of two device pixels to a CSS pixel. */
            const tags = [...feature.tags, ...scenario.tags].map((tag) => tag.name)
            world = await startWorld(tags.includes('@retina') ? { scale: 2 } : {})
            for (const step of steps) {
              at = step.line
              await step.def.run(world, ...step.said)
              const behind = world.problems()
              if (behind.length) throw new Error(`went wrong behind it:\n      ${behind.join('\n      ')}`)
            }
          })(),
          SCENARIO_MS,
          `"${scenario.name}"`,
        )
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught)
      } finally {
        if (world) await (world as World).end().catch((caught) => (error ??= String(caught)))
      }
      const took = `${((Date.now() - started) / 1000).toFixed(1)} s`
      if (error) {
        failed += 1
        console.log(`  ✗ ${scenario.name} (${took})${at ? `\n      ${at}` : ''}\n      ${error.split('\n').join('\n      ')}`)
      } else {
        passed += 1
        console.log(`  ✓ ${scenario.name} (${took})`)
      }
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  return failed || !passed ? 1 : 0
}

process.exit(await main(process.argv[2]))
