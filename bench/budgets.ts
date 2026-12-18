#!/usr/bin/env bun
/**
 * Browser's smoothness against its budgets, and against before the change.
 *
 *     bun bench/budgets.ts after.json [--before before.json] [--base <git ref>] [--enforce]
 *
 * Prints, for each budgeted number, before, after and the budget. With `--enforce` (the Linux runner) it fails when
 * a number is over its budget, and, with `--base`, when `bench/budgets.json` loosened a budget the base had: budgets
 * only ever tighten.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Bound = { most?: number; least?: number }
type Budgets = Record<string, Record<string, Bound> | string>

const args = process.argv.slice(2)
const flag = (name: string) => {
  const at = args.indexOf(name)
  return at >= 0 ? args[at + 1] : undefined
}
/** What `bench/smooth.ts` wrote for one device pixel ratio, as far as the budgets read it. */
interface Row {
  error?: string
  /** The still picture against Chrome's lossless one of the same page at the same size, in dB. */
  fidelity?: { still?: number; sharpOn?: number }
  module: {
    firstPaint: number
    uncovered?: { after: number }
    click?: number[]
    key?: number[]
    wheel?: number[]
    scroll?: { fps: number; worstGap: number }
    auto?: { fps: number }
    cpu?: { module: number; viewer: number }
    cpuAt60?: { module: number; viewer: number }
    picture?: { frameToCanvas?: number; laidOutAtView?: boolean; sharpWhileStill?: number }
    /** The same with View › Sharp text on (Retina only). */
    withSharp?: { picture?: { frameToCanvas?: number; sharpWhileStill?: number }; cpuAt60?: { module: number; viewer: number } } | null
  }
}
type Results = Record<string, Row | string | undefined> & { platform?: string }
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Results
const rowOf = (results: Results | null, scale: string): Row | undefined => {
  const row = results?.[scale]
  return typeof row === 'object' ? row : undefined
}

const median = (list: number[] = []) => {
  if (!list.length) return NaN
  const s = [...list].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}

/** The budgeted numbers of one device pixel ratio, from what `bench/smooth.ts` wrote. */
function numbers(row: Row | undefined): Record<string, number | undefined> {
  if (!row || row.error) return {}
  const m = row.module
  return {
    firstPaintMs: m.firstPaint,
    uncoveredMs: m.uncovered?.after,
    clickMedianMs: median(m.click),
    keyMedianMs: median(m.key),
    wheelMedianMs: median(m.wheel),
    wheelScrollFps: m.scroll?.fps,
    wheelScrollWorstGapMs: m.scroll?.worstGap,
    selfScrollFps: m.auto?.fps,
    processorCores: (m.cpu?.module ?? NaN) + (m.cpu?.viewer ?? NaN),
    processorCoresAt60: (m.cpuAt60?.module ?? NaN) + (m.cpuAt60?.viewer ?? NaN),
    frameToCanvas: m.picture?.frameToCanvas ?? NaN,
    laidOutAtView: m.picture?.laidOutAtView ? 1 : 0,
    sharpWhileStill: m.picture?.sharpWhileStill ?? NaN,
    stillFidelityDb: row.fidelity?.still,
    sharpTextFidelityDb: row.fidelity?.sharpOn,
    sharpTextFrameToCanvas: m.withSharp?.picture?.frameToCanvas,
    sharpTextWhileStill: m.withSharp?.picture?.sharpWhileStill,
    sharpTextProcessorCoresAt60: m.withSharp?.cpuAt60 ? m.withSharp.cpuAt60.module + m.withSharp.cpuAt60.viewer : undefined,
  }
}

const budgets = read(join(import.meta.dir, 'budgets.json')) as Budgets
const after = read(args[0]!)
const beforePath = flag('--before')
const before = beforePath ? read(beforePath) : null
const enforce = args.includes('--enforce')
const failures: string[] = []
const lines: string[] = [`## Budgets (${after.platform})`, '', '| | Before | After | Budget |', '|---|---|---|---|']
const shown = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? '—' : Math.abs(n) < 10 ? n.toFixed(2) : String(Math.round(n)))

for (const [scale, bounds] of Object.entries(budgets)) {
  if (typeof bounds === 'string') continue
  const now = scale === 'native' ? after.native as unknown as Record<string, number> ?? {} : numbers(rowOf(after, scale))
  const then = before ? numbers(rowOf(before, scale)) : {}
  const error = rowOf(after, scale)?.error
  if (error) failures.push(`${scale}: Browser could not be measured: ${error.split('\n')[0]}`)
  for (const [name, bound] of Object.entries(bounds)) {
    const value = now[name]
    const budget = bound.most !== undefined ? `≤ ${bound.most}` : `≥ ${bound.least}`
    const over = value === undefined || !Number.isFinite(value) || (bound.most !== undefined && value > bound.most) || (bound.least !== undefined && value < bound.least)
    if (over) failures.push(`${scale} ${name}: ${shown(value)}, budget ${budget}`)
    lines.push(`| ${scale}: ${name} | ${shown(then[name])} | ${shown(value)}${over ? ' ✗' : ''} | ${budget} |`)
  }
}

/* Budgets only tighten. */
const base = flag('--base')
if (base) {
  let old: Budgets | null = null
  try {
    old = JSON.parse(execFileSync('git', ['show', `${base}:bench/budgets.json`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as Budgets
  } catch {
    old = null
  }
  for (const [scale, bounds] of Object.entries(old ?? {})) {
    if (typeof bounds === 'string') continue
    for (const [name, was] of Object.entries(bounds)) {
      const is = (budgets[scale] as Record<string, Bound> | undefined)?.[name]
      if (!is) failures.push(`budget ${scale} ${name} was removed`)
      else if (was.most !== undefined && !(is.most !== undefined && is.most <= was.most)) failures.push(`budget ${scale} ${name} loosened: ≤ ${was.most} → ${is.most !== undefined ? `≤ ${is.most}` : 'none'}`)
      else if (was.least !== undefined && !(is.least !== undefined && is.least >= was.least)) failures.push(`budget ${scale} ${name} loosened: ≥ ${was.least} → ${is.least !== undefined ? `≥ ${is.least}` : 'none'}`)
    }
  }
}

if (failures.length) lines.push('', enforce ? '**Over budget:**' : 'Over budget (not enforced here):', ...failures.map((one) => `- ${one}`))
const text = lines.join('\n')
console.log(text)
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`, { flag: 'a' })
process.exit(enforce && failures.length ? 1 : 0)
