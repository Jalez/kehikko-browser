import { readFileSync, readdirSync } from 'node:fs'

import { moduleDir, nodeOf, spaceOfHeld, type SpaceHold, type SpaceNode } from 'kehikot-module-protocol'
import { copyIntoTree, movedIntoTree, type TreeCopy } from 'kehikot-module-protocol/serve'

import { ID } from './manifest.ts'
import { keyInSpace, type Places } from './src/lib/places.ts'
import type { Result } from './store.ts'

/**
 * The one move of this module's flat folder (`.kehikot/browser/`) into the tree of spaces, the first time a project
 * the host has moved is opened: each place in `places.json` into the `places.json` of the space it stands in now
 * (`spaceNow`), kept there without its space (`keyInSpace`); everything else (saved addresses, settings, the
 * walkthroughs, repros and shots) into Root's folder as it is. Through the protocol's one move (`copyIntoTree`:
 * staged, read back, switched by `moved.json` last); the flat folder is kept as it was.
 */

/** The project's tree of spaces as the host answers `spaces.tree`: its `holds` say which space holds an epic and part now. */
export interface TreeAt {
  tree: readonly SpaceNode[]
  holds: readonly SpaceHold[]
}

const PLACES = 'places.json'

/**
 * Where something filed under `ids` belongs now: that space while the tree has it; else the space that holds its
 * epic and part now (`spaceOfHeld`, how older data names a space); else Root. The same rule at every depth.
 */
export function spaceNow(at: TreeAt, ids: readonly string[]): string[] {
  if (nodeOf(at.tree, [...ids])) return [...ids]
  const held = ids.length ? spaceOfHeld(at.holds, ids[0]!, ids[1] ?? null) : null
  return held && nodeOf(at.tree, held) ? held : []
}

/** The flat `places.json`'s places, or null when it is not there or cannot be read (then it moves to Root as it is). */
function flatPlaces(file: string): Places | null {
  try {
    const value = (JSON.parse(readFileSync(file, 'utf8')) as { value?: unknown }).value
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Places) : null
  } catch {
    return null
  }
}

export function moveIntoTree(root: string, at: TreeAt): Result<null> {
  if (movedIntoTree(root, ID)) return { ok: true, value: null }
  const flat = moduleDir(root, ID)!
  let names: string[] = []
  try {
    names = readdirSync(flat).sort()
  } catch {
    /* No flat folder: the move is only the switch. */
  }
  const pieces: TreeCopy[] = []
  const places = names.includes(PLACES) ? flatPlaces(`${flat}/${PLACES}`) : null
  for (const name of names) {
    if (name.endsWith('.tmp') || (name === PLACES && places)) continue
    pieces.push({ from: name, to: { space: [], path: name } })
  }
  if (places) {
    const bySpace = new Map<string, { ids: string[]; places: Places }>()
    for (const [key, visit] of Object.entries(places)) {
      const { ids, rest } = keyInSpace(key)
      const now = spaceNow(at, ids)
      const one = bySpace.get(now.join('/')) ?? { ids: now, places: {} }
      /* Two older keys that are the same place once their space is the folder: the newer visit is kept. */
      if (!one.places[rest] || (one.places[rest]!.at ?? '') < (visit?.at ?? '')) one.places[rest] = visit
      bySpace.set(now.join('/'), one)
    }
    const stamp = new Date().toISOString()
    for (const one of bySpace.values()) {
      pieces.push({ from: PLACES, text: `${JSON.stringify({ version: 1, value: one.places, at: stamp }, null, 2)}\n`, to: { space: one.ids, path: PLACES } })
    }
  }
  const done = copyIntoTree(root, ID, pieces)
  return done.outcome === 'refused' ? { ok: false, error: done.why } : { ok: true, value: null }
}
