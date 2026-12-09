import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

import { kehikotDir, moduleDir, moduleFile, within } from 'kehikot-module-protocol'
import { ensureModuleDir, movedIntoTree, projectOnTree, rootModuleSpace } from 'kehikot-module-protocol/serve'

import { ID } from './manifest.ts'

/**
 * This module's material, kept inside the project it is about: `saved.json`
 * (addresses saved under a name), `settings.json` and `places.json` (the address
 * shown at each place). See `src/lib/saved.ts` and `src/lib/places.ts` for what is
 * in them.
 *
 * Before the host moves the project to the tree of spaces, all of it is in the one
 * flat folder, `<projectPath>/.kehikot/browser/`. Once it is on the tree, each space
 * keeps its own `places.json` in its `modules/browser/` (`space` below), and what is
 * the whole project's (saved, settings, the records of `records.ts`) is Root's:
 * `.kehikot/modules/browser/`, which `homeOf` says, the same call before and after.
 *
 * The folder and the join are the protocol's (`moduleFile`), so every module
 * agrees on where data lives. There is no default project: with no projectPath
 * every read is empty and every write is refused, because a guessed folder is
 * one where work is written and never seen again.
 *
 * Both sides are realpath'd before the containment check, so a `.kehikot` that
 * is a symlink out of the project is refused rather than followed.
 */
export const FILES = ['saved', 'places', 'settings'] as const
export type DataFile = (typeof FILES)[number]

export type Result<T> = { ok: true; value: T } | { ok: false; error: string }

const NO_PROJECT =
  'Nothing has said which project this is, so there is nowhere to keep anything. Open a project in the host, '
  + 'or send projectPath.'

export const NOT_MOVED =
  'This project keeps its data in its tree of spaces, and Browser’s data has not moved into it yet, so nothing was read or written. Open the project in Kehikot.'

/**
 * Root's folder of this module, where what belongs to the whole project is kept: the flat folder before the tree,
 * Root's `modules/browser/` on it. On the tree it is answered only once this module's flat folder has moved in
 * (`moveIntoTree`, which splits the places by space), so nothing here moves it whole.
 */
export function homeOf(root: string): Result<{ dir: string; space: [] | undefined }> {
  if (projectOnTree(root) && !movedIntoTree(root, ID)) return { ok: false, error: NOT_MOVED }
  const home = rootModuleSpace(root, ID)
  if (home === null) return { ok: false, error: NO_PROJECT }
  return 'refused' in home ? { ok: false, error: home.refused } : { ok: true, value: home }
}

/** What one file holds for one project, or null when nothing is stored yet. `space`: that space's own file, on the tree. */
export function readData(projectPath: string | null | undefined, name: DataFile, space?: readonly string[]): Result<unknown> {
  const file = fileFor(projectPath, name, false, space)
  if (!file.ok) return file
  if (!existsSync(file.value)) return { ok: true, value: null }
  try {
    const parsed = JSON.parse(readFileSync(file.value, 'utf8')) as { value?: unknown }
    return { ok: true, value: parsed.value ?? null }
  } catch {
    return { ok: false, error: `${file.value} is not readable JSON. Nothing was changed; fix or remove the file.` }
  }
}

/** Replace what one file holds. Written to a temporary file and renamed, so a crash never leaves half a file. */
export function writeData(projectPath: string | null | undefined, name: DataFile, value: unknown, space?: readonly string[]): Result<null> {
  const file = fileFor(projectPath, name, true, space)
  if (!file.ok) return file
  const temporary = `${file.value}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ version: 1, value, at: new Date().toISOString() }, null, 2)}\n`)
  renameSync(temporary, file.value)
  return { ok: true, value: null }
}

/**
 * The data file's path, checked to resolve inside the project. `make` creates the folder first: Root's, or on the
 * tree a space's own `modules/browser/` in a space the host made (`ensureModuleDir`), never the space's folder.
 */
function fileFor(projectPath: string | null | undefined, name: DataFile, make: boolean, space?: readonly string[]): Result<string> {
  const root = projectRoot(projectPath)
  if (!root.ok) return root
  if (space) {
    if (!projectOnTree(root.value)) return { ok: false, error: 'This project does not keep its data in a tree of spaces.' }
    try {
      if (make) ensureModuleDir(root.value, ID, [...space])
    } catch (error) {
      return { ok: false, error: `${(error as Error).message} Nothing was changed.` }
    }
    const file = moduleFile(root.value, ID, name, [...space])!
    const escaped = escapesAny(root.value, [moduleDir(root.value, ID, [...space])!, file])
    return escaped ? { ok: false, error: escaped } : { ok: true, value: file }
  }
  const home = homeOf(root.value)
  if (!home.ok) return home
  const { dir } = home.value
  const levels = [kehikotDir(root.value)!, dir]
  /* Checked before making anything, so a folder that escapes is never written
     into, and again after, for what mkdir just made. */
  const escaped = escapesAny(root.value, levels)
  if (escaped) return { ok: false, error: escaped }
  if (make) {
    mkdirSync(dir, { recursive: true })
    const after = escapesAny(root.value, levels)
    if (after) return { ok: false, error: after }
  }
  const file = moduleFile(root.value, ID, name, home.value.space)!
  if (existsSync(file)) {
    const escaped = escapes(root.value, file)
    if (escaped) return { ok: false, error: escaped }
  }
  return { ok: true, value: file }
}

export function projectRoot(projectPath: string | null | undefined): Result<string> {
  const raw = typeof projectPath === 'string' ? projectPath.trim() : ''
  if (!raw) return { ok: false, error: NO_PROJECT }
  if (!isAbsolute(raw)) return { ok: false, error: `"${raw}" is not an absolute path.` }
  try {
    const real = realpathSync(raw)
    if (!statSync(real).isDirectory()) return { ok: false, error: `"${raw}" is not a folder.` }
    return { ok: true, value: real }
  } catch {
    return { ok: false, error: `there is no folder at "${raw}" on this machine.` }
  }
}

export function escapesAny(root: string, paths: string[]): string | null {
  for (const path of paths) {
    if (!existsSync(path)) continue
    const escaped = escapes(root, path)
    if (escaped) return escaped
  }
  return null
}

export function escapes(root: string, child: string): string | null {
  let real: string
  try {
    real = realpathSync(child)
  } catch {
    return `${child} could not be resolved, so nothing is read or written through it.`
  }
  return within(root, real) ? null : `${child} resolves to ${real}, outside the project. Refused rather than followed.`
}
