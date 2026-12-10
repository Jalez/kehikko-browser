import { isWebAddress, slotKeyOf, type SharedAddress } from 'kehikot-module-protocol'

/**
 * Panes (protocol 2.166.0): what to show side by side, and how. Pure.
 *
 * Each entry of `context.addresses` (the newest address per sender and slot) is one pane, its own page, interactive.
 * They are laid out as a grid sized to the container, and fold to tabs only where the container is too narrow to show
 * two usefully (`TABS_UNDER`). A pane the person closed stays closed until its sender hands over a newer address for
 * that slot.
 */

/** Under this many pixels wide, panes are tabs: one shown at a time. */
export const TABS_UNDER = 380

export interface PaneAsk {
  key: string
  url: string
  title: string | null
  by: string | null
  at: string | null
}

/** The panes to show: one per slotted address that reads, not one the person closed at that `at`, oldest slot first. */
export function panesFrom(addresses: readonly SharedAddress[] | null | undefined, closed: Readonly<Record<string, string | null>>, self: string): PaneAsk[] {
  const out: PaneAsk[] = []
  for (const address of addresses ?? []) {
    const key = slotKeyOf(address)
    if (key === null || address.by === self || !isWebAddress(address.url)) continue
    if (Object.hasOwn(closed, key) && closed[key] === (address.at ?? null)) continue
    if (out.some((one) => one.key === key)) continue
    out.push({ key, url: address.url, title: address.title ?? null, by: address.by ?? (address.agent ? 'an agent' : null), at: address.at ?? null })
  }
  /* Newest first on the wire; a stable reading order is the slots' own, by name. */
  return out.sort((a, b) => a.key.localeCompare(b.key, undefined, { numeric: true }))
}

/**
 * How panes fill the container: tabs, or groups side by side. `direction: 'rows'` stacks rows, each group a row of
 * panes side by side; `'columns'` puts columns side by side, each group a column of stacked panes. Every cell holds a
 * pane: never an empty one.
 */
export type Layout = { mode: 'tabs' } | { mode: 'grid'; direction: 'rows' | 'columns'; groups: number[] }

/** The shape a pane reads best at, width over height. */
const BEST_SHAPE = 1.3

/** `count` split into `parts` groups as evenly as can be, the smaller first (`[1, 2]`: one large, two beside it). */
export function groupsOf(count: number, parts: number): number[] {
  const base = Math.floor(count / parts)
  const more = count % parts
  return Array.from({ length: parts }, (_, at) => base + (at >= parts - more ? 1 : 0))
}

/**
 * How `count` panes fill a container `width` × `height`: tabs under `TABS_UNDER` px wide; else, of every way of
 * putting them in rows or in columns with no empty cell, the one whose panes are closest to `BEST_SHAPE` on average.
 * So three in a wide container are three columns, or one large beside two stacked; never a 2×2 with a hole.
 */
export function layoutOf(count: number, width: number, height: number): Layout {
  if (count <= 1) return { mode: 'grid', direction: 'columns', groups: [1] }
  if (width < TABS_UNDER) return { mode: 'tabs' }
  let best: { direction: 'rows' | 'columns'; groups: number[]; score: number } = { direction: 'columns', groups: [count], score: Infinity }
  for (const direction of ['columns', 'rows'] as const) {
    for (let parts = 1; parts <= count; parts++) {
      const groups = groupsOf(count, parts)
      let total = 0
      for (const inGroup of groups) {
        /* A group is a column (stacked panes) or a row (panes side by side), and the groups share the other way. */
        const shape = direction === 'columns' ? width / parts / (height / inGroup) : width / inGroup / (height / parts)
        total += inGroup * Math.abs(Math.log(shape / BEST_SHAPE))
      }
      const score = total / count
      if (score < best.score - 1e-9) best = { direction, groups, score }
    }
  }
  return { mode: 'grid', direction: best.direction, groups: best.groups }
}

/** A pane's title as a person reads it: the page's, else the sender's title, else its host and path. Text only. */
export function paneTitle(ask: Pick<PaneAsk, 'url' | 'title'>, pageTitle: string | null | undefined): string {
  const said = (pageTitle ?? '').replace(/\s+/g, ' ').trim() || (ask.title ?? '').trim()
  if (said) return said
  try {
    const url = new URL(ask.url)
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`
  } catch {
    return ask.url
  }
}
