import { INSTANCE_KEY, instanceKey, readInstanceKey } from 'kehikot-module-protocol'

import { ID } from '../../manifest.ts'

/**
 * The address this browser showed at each place, and what to show on arrival.
 *
 * ## A place is the space's instance (protocol 2.133.0)
 *
 * What a module holds for its container belongs to the SPACE, not the kehikko: a place is filed under the
 * protocol's instance key (`instanceKeyOf(context, ID)`: the space's ids and this module,
 * `billing/sign-in:kehikot.browser`, `:kehikot.browser` for the root), the same for every space. A kehikko
 * swap shows the same page; picked children are not another place, the space they were picked in is.
 *
 * Older releases filed a place under their own spelling, below (`olderKey`), with the kehikko in it.
 * Those entries are found lazily (`restoreFrom`): a space with no entry of its own shows the most recent
 * address any of them kept for that space, on any kehikko, and its next visit is written under the
 * space's key. Nothing is deleted; the older entries stay in the file as they were.
 *
 * ## The older spelling
 *
 * A place was project › space › kehikko. The project is not in the key: the record is kept inside the
 * project (`places.json` in this module's folder). A space is what the host says in
 * `context.space` (protocol 2.89.0): its path of ids from the top-level space, and the children
 * picked out together. An older host says only the epic and its picked parts, which is the same
 * place spelled by the compatibility mapping (`epicPartsOf`): the epic is the top-level space, one
 * part is that child, several parts are the epic with those children picked. So both spell the
 * same key for every place an older host can name.
 *
 * ## On the tree of spaces
 *
 * Once the project's `.kehikot` mirrors the tree, each space keeps its own places in its own folder, and a key
 * there is written WITHOUT its space (`keyInSpace`): `:kehikot.browser`, or an older key's kehikko and picked
 * children. The space is the folder, so a space moved with its folder keeps its page; the whole key is made again
 * from the space's path in the tree when it is read (`keyOfSpace`), so every rule below reads the same keys.
 *
 * Each place holds its OWN address and nothing else. A place nothing was shown at has nothing to
 * restore: Browser shows that nothing is shown there, never what another space, a broader one or the
 * project last showed (a fallback once did, and switching to an empty space kept the previous page up).
 */

export interface Place {
  epic: string | null
  /** The ids of the parts a person picked out. Empty is the whole epic. */
  parts: readonly string[]
  /**
   * 2.89.0. The space's path of ids, top-level first, and its picked children, from `context.space`;
   * null or absent from a host that does not say spaces, and on "All spaces". When said, it wins over
   * `epic` and `parts`, which a host fills from it.
   */
  space?: { ids: readonly string[]; picked: readonly string[] } | null
  /** The kehikko's `key` (never its row id). */
  kehikko: string | null
}

export interface Visit {
  url: string
  title: string
  /** ISO time it was recorded, which is also how the oldest is found when the record is full. */
  at: string
}

export type Places = Record<string, Visit>

/** The record holds at most this many keys; the oldest go first. */
export const MAX_PLACES = 400

const PROJECT = 'project'

const sorted = (ids: readonly string[]) => [...new Set(ids)].sort().join(',')

/**
 * How a place was spelled before it was its space's instance: read, never written (protocol 2.133.0
 * files by `instanceKeyOf`). Parts (and picked children) are sorted, so the same pick in another order
 * is the same place. A top-level space, and a depth-2 space with nothing picked, are spelled as an
 * older host's epic and parts, so the record reads the same from either host; anything deeper
 * names its whole path.
 */
export function olderKey(place: Place): string {
  const segments: string[] = []
  const ids = place.space?.ids ?? []
  const picked = place.space?.picked ?? []
  if (ids.length) {
    segments.push(`epic:${ids[0]}`)
    if (ids.length === 1) {
      if (picked.length) segments.push(`parts:${sorted(picked)}`)
    } else if (ids.length === 2 && !picked.length) segments.push(`parts:${ids[1]}`)
    else {
      segments.push(`space:${ids.join('.')}`)
      if (picked.length) segments.push(`picked:${sorted(picked)}`)
    }
  } else if (place.epic) {
    segments.push(`epic:${place.epic}`)
    if (place.parts.length) segments.push(`parts:${sorted(place.parts)}`)
  }
  if (place.kehikko) segments.push(`kehikko:${place.kehikko}`)
  return segments.length ? segments.join('/') : PROJECT
}

/**
 * The visit kept at exactly this place, or null when nothing was shown here. For a space's instance key
 * with no entry of its own, the most recent visit an older release kept for that same space (any kehikko,
 * any children picked in it) — found lazily, never moved: nothing is written by reading.
 */
export function restoreFrom(places: Places, key: string): (Visit & { key: string }) | null {
  const own = visitAt(places, key)
  if (own) return { ...own, key }
  const instance = readInstanceKey(key)
  if (!instance) return null
  const space = instance.space.join('/')
  let found: (Visit & { key: string }) | null = null
  for (const [older, visit] of Object.entries(places)) {
    if (readInstanceKey(older) || typeof visit?.url !== 'string') continue
    if (spaceOfKey(older).ids.join('/') !== space) continue
    if (!found || visit.at > found.at) found = { ...visit, key: older }
  }
  return found
}

const visitAt = (places: Places, key: string): Visit | null => {
  const visit = Object.prototype.hasOwnProperty.call(places, key) ? places[key] : undefined
  return visit && typeof visit.url === 'string' ? visit : null
}

/** The record with this visit kept at this place, and nowhere else. Pure: the old record is untouched. */
export function recordAt(places: Places, key: string, visit: Visit, max = MAX_PLACES): Places {
  const next: Places = { ...places, [key]: visit }
  const all = Object.entries(next)
  if (all.length <= max) return next
  all.sort((a, b) => (a[1].at < b[1].at ? 1 : a[1].at > b[1].at ? -1 : 0))
  return Object.fromEntries(all.slice(0, max))
}

/** Whether a key is a space's instance key or one `olderKey` made, so a request cannot write arbitrary names. */
export function isPlaceKey(key: unknown): key is string {
  if (typeof key !== 'string') return false
  if (key === PROJECT || INSTANCE_KEY.test(key)) return true
  if (key.length > 1200) return false
  return key.split('/').every((segment) => /^(epic|parts|space|picked|kehikko):[A-Za-z0-9_.,:-]{1,1000}$/.test(segment))
}

/** The space a key stands in, as a path of ids (and picked children), without its kehikko. Pure. */
export function spaceOfKey(key: string): { ids: string[]; picked: string[] } {
  const instance = readInstanceKey(key)
  if (instance) return { ids: instance.space, picked: [] }
  let ids: string[] = []
  let picked: string[] = []
  for (const segment of key.split('/')) {
    const [kind, value = ''] = segment.split(/:(.*)/s)
    if (kind === 'epic') ids = [value]
    else if (kind === 'parts') {
      const parts = value.split(',')
      if (parts.length === 1) ids = [...ids, parts[0]!]
      else picked = parts
    } else if (kind === 'space') ids = value.split('.')
    else if (kind === 'picked') picked = value.split(',')
  }
  return { ids, picked }
}

export interface Suggestions {
  /** Pages shown in the spaces around this one: the spaces above it, its siblings, the children it picked. Most recent first. */
  nearby: (Visit & { key: string })[]
  /** The project's other recent pages. Most recent first. */
  recent: (Visit & { key: string })[]
}

/**
 * What a place with nothing shown offers to open (the empty space): the pages used near it, then
 * the project's recent ones, each address once, nothing from this very place (it has none). Pure.
 */
export function suggestionsFor(places: Places, key: string, most = 6): Suggestions {
  const here = spaceOfKey(key)
  const near = (other: { ids: string[]; picked: string[] }): boolean => {
    if (!here.ids.length || !other.ids.length || other.ids[0] !== here.ids[0]) return false
    const prefix = (a: string[], b: string[]) => a.length <= b.length && a.every((id, at) => b[at] === id)
    if (prefix(other.ids, here.ids)) return true // a space above this one, or this space on another kehikko
    if (other.ids.length === here.ids.length && prefix(other.ids.slice(0, -1), here.ids)) return true // a sibling
    if (other.ids.length === here.ids.length + 1 && prefix(here.ids, other.ids)) return true // a child of this space
    return false
  }
  const all = Object.entries(places)
    .filter(([one, visit]) => one !== key && typeof visit?.url === 'string' && visit.url !== 'about:blank')
    .map(([one, visit]) => ({ ...visit, key: one }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
  const seen = new Set<string>()
  const take = (list: (Visit & { key: string })[]) => {
    const out: (Visit & { key: string })[] = []
    for (const one of list) {
      if (out.length >= most || seen.has(one.url)) continue
      seen.add(one.url)
      out.push(one)
    }
    return out
  }
  const nearby = take(all.filter((one) => near(spaceOfKey(one.key))))
  const recent = take(all)
  return { nearby, recent }
}

/** A space's instance key of THIS module: an older key such as `epic:x` reads as an instance key of a module `x`, and is not one. */
const ownInstance = (key: string) => {
  const instance = readInstanceKey(key)
  return instance && instance.module === ID ? instance : null
}

/**
 * A key split into the space it stands in and what is left, which is how the space's own file keeps it on the tree
 * of spaces: a space's instance key leaves `:<module>`; an older key leaves its picked children and kehikko (or
 * `project`). The inverse is `keyOfSpace`. The same at every depth, Root (`[]`) included. Pure.
 */
export function keyInSpace(key: string): { ids: string[]; rest: string } {
  const instance = ownInstance(key)
  if (instance) return { ids: instance.space, rest: instanceKey([], instance.module) }
  const { ids, picked } = spaceOfKey(key)
  const kehikko = key.split('/').find((segment) => segment.startsWith('kehikko:'))
  const rest = [picked.length ? `picked:${sorted(picked)}` : null, kehikko ?? null].filter(Boolean).join('/')
  return { ids, rest: rest || PROJECT }
}

/** The whole key of what a space's own file keeps under `rest`, the space being `ids`: `keyInSpace`'s inverse for what `spaceOfKey` reads. Pure. */
export function keyOfSpace(ids: readonly string[], rest: string): string {
  const instance = ownInstance(rest)
  if (instance) return instanceKey([...ids], instance.module)
  const kept = rest === PROJECT ? [] : [rest]
  return ids.length ? [`space:${ids.join('.')}`, ...kept].join('/') : kept.join('/') || PROJECT
}
