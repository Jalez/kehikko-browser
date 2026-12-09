import { flatten, rooted, type SpaceNode } from 'kehikot-module-protocol'
import { projectOnTree } from 'kehikot-module-protocol/serve'

import { addSaved, readList, removeSaved, renameSaved, type Edit, type Saved } from './src/lib/saved.ts'
import { isPlaceKey, keyInSpace, keyOfSpace, recordAt, restoreFrom, suggestionsFor, type Places, type Suggestions, type Visit } from './src/lib/places.ts'
import { allowedUrl, BLANK } from './src/lib/address.ts'
import { readData, writeData, type Result } from './store.ts'

/**
 * The saved addresses and the per-place record, read and written through the
 * store. Every edit is pure (`src/lib/`) and this file only reads, applies and
 * writes, synchronously, so two requests in this one process cannot interleave.
 *
 * On the tree of spaces a place is read and written in its space's own file (`keyInSpace`), and every place of the
 * project is the tree walked by the protocol's subtree core (`rooted`, `flatten`), each space's file read with its
 * keys made whole again (`keyOfSpace`): the same at every depth, Root included.
 */

export const NO_TREE =
  'This project keeps its data in its tree of spaces, and no Kehikot host said what that tree is, so nothing was read. Open the project in Kehikot.'

export function savedList(projectPath: string | null | undefined): Result<Saved[]> {
  const read = readData(projectPath, 'saved')
  return read.ok ? { ok: true, value: readList(read.value) } : read
}

export type SavedOp =
  | { op: 'add'; name?: string | null; url: string; title?: string | null }
  | { op: 'remove'; id: string }
  | { op: 'rename'; id: string; name: string }

export function editSaved(projectPath: string | null | undefined, change: SavedOp): Result<{ list: Saved[]; saved?: Saved }> {
  const read = savedList(projectPath)
  if (!read.ok) return read
  let edit: Edit
  if (change.op === 'add') edit = addSaved(read.value, change)
  else if (change.op === 'remove') edit = removeSaved(read.value, change.id)
  else edit = renameSaved(read.value, change.id, change.name)
  if (!edit.ok) return { ok: false, error: edit.why }
  const written = writeData(projectPath, 'saved', edit.list)
  if (!written.ok) return written
  return { ok: true, value: { list: edit.list, ...(edit.saved ? { saved: edit.saved } : {}) } }
}

/** One file's places, as they are kept: the flat file's whole keys, or on the tree a space's keys without the space. */
function readPlaces(projectPath: string | null | undefined, space?: readonly string[]): Result<Places> {
  const read = readData(projectPath, 'places', space)
  if (!read.ok) return read
  const value = read.value
  const places: Places = {}
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (!isPlaceKey(key) || !raw || typeof raw !== 'object') continue
      const visit = raw as Record<string, unknown>
      if (typeof visit.url !== 'string' || !allowedUrl(visit.url)) continue
      places[key] = { url: visit.url, title: typeof visit.title === 'string' ? visit.title : '', at: typeof visit.at === 'string' ? visit.at : '' }
    }
  }
  return { ok: true, value: places }
}

/** A space's places on the tree, each under its whole key again. */
function spacePlaces(projectPath: string, ids: readonly string[]): Result<Places> {
  const read = readPlaces(projectPath, ids)
  if (!read.ok) return read
  return { ok: true, value: Object.fromEntries(Object.entries(read.value).map(([rest, visit]) => [keyOfSpace(ids, rest), visit])) }
}

const onTree = (projectPath: string | null | undefined): projectPath is string => typeof projectPath === 'string' && projectOnTree(projectPath)

/** The address kept at exactly this place, or null: never a broader place's or another space's. */
export function placeFor(projectPath: string | null | undefined, key: unknown): Result<(Visit & { key: string }) | null> {
  if (!isPlaceKey(key)) return { ok: false, error: 'That is not the key of a place.' }
  const wanted = key
  const read = onTree(projectPath) ? spacePlaces(projectPath, keyInSpace(wanted).ids) : readPlaces(projectPath)
  return read.ok ? { ok: true, value: restoreFrom(read.value, wanted) } : read
}

/** Record the address shown at a place, at that place only. `about:blank` is not worth remembering. */
export function recordPlace(projectPath: string | null | undefined, key: unknown, url: unknown, title: unknown): Result<null> {
  if (!isPlaceKey(key)) return { ok: false, error: 'That is not the key of a place.' }
  const wanted = key
  if (typeof url !== 'string' || !allowedUrl(url)) return { ok: false, error: 'Only an http or https address is remembered.' }
  if (url === BLANK) return { ok: true, value: null }
  /* On the tree, in the space's own file under the key without its space; the flat file keeps the whole key. */
  const { ids, rest } = onTree(projectPath) ? keyInSpace(wanted) : { ids: undefined, rest: wanted }
  const read = readPlaces(projectPath, ids)
  if (!read.ok) return read
  const visit: Visit = { url, title: typeof title === 'string' ? title.slice(0, 200) : '', at: new Date().toISOString() }
  if (read.value[rest]?.url === url) return { ok: true, value: null }
  return writeData(projectPath, 'places', recordAt(read.value, rest, visit), ids)
}

/** Every place of the project: on the tree, every space's file, Root's first, in the tree's order. */
function allPlaces(projectPath: string | null | undefined, tree: readonly SpaceNode[] | null): Result<Places> {
  if (!onTree(projectPath)) return readPlaces(projectPath)
  if (!tree) return { ok: false, error: NO_TREE }
  const all: Places = {}
  for (const { node } of flatten(rooted(tree))) {
    const read = spacePlaces(projectPath, node.ids)
    if (!read.ok) return read
    Object.assign(all, read.value)
  }
  return { ok: true, value: all }
}

/** What a place with nothing shown offers: the pages used around it, and the project's recent ones. `tree`: the host's, on the tree. */
export function suggestFor(projectPath: string | null | undefined, key: unknown, tree: readonly SpaceNode[] | null = null): Result<Suggestions> {
  if (!isPlaceKey(key)) return { ok: false, error: 'That is not the key of a place.' }
  const read = allPlaces(projectPath, tree)
  return read.ok ? { ok: true, value: suggestionsFor(read.value, key) } : read
}
