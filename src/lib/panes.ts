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

export type Layout = { mode: 'tabs' } | { mode: 'grid'; columns: number; rows: number }

/**
 * How `count` panes fill a container `width` × `height`: tabs under `TABS_UNDER` px wide, else the grid whose panes are
 * closest to the container's own shape (so two side by side when wide, stacked when tall).
 */
export function layoutOf(count: number, width: number, height: number): Layout {
  if (count <= 1) return { mode: 'grid', columns: 1, rows: 1 }
  if (width < TABS_UNDER) return { mode: 'tabs' }
  let best = { columns: count, rows: 1, score: Infinity }
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns)
    const paneShape = width / columns / (height / rows)
    /* A pane as wide as it is tall-ish reads best; empty cells cost a little. */
    const score = Math.abs(Math.log(paneShape / 1.3)) + (columns * rows - count) * 0.15
    if (score < best.score) best = { columns, rows, score }
  }
  return { mode: 'grid', columns: best.columns, rows: best.rows }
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
