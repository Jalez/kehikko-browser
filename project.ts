import { DOOR_PROJECT_SAYS, askHost, movedIntoTree, projectOnTree, resolveDoorProject, type HostHasProjectOptions } from 'kehikot-module-protocol/serve'

import { ID } from './manifest.ts'
import { moveIntoTree, type TreeAt } from './tree.ts'

/**
 * The one project check. A project is the host's to vouch for: a folder that exists
 * on disk is not enough, because a folder renamed away leaves its old path free for
 * an unrelated one. Every door and every route that is handed a project path resolves
 * it here and works only on the path that comes back.
 *
 * It is also where a project the host has moved to the tree of spaces is read: the
 * host's tree (`spaces.tree`) is asked for, and the first time, this module's flat
 * folder is moved into the tree (`moveIntoTree`) before anything reads it.
 */
export const ASK: { options: HostHasProjectOptions } = { options: {} }

export const NO_TREE =
  'This project keeps its data in its tree of spaces, and no Kehikot host said what that tree is, so nothing was read or written. Open the project in Kehikot.'

export type Project = { ok: true; path: string; followed: string | null; tree: TreeAt | null } | { ok: false; error: string }

/** The project's tree of spaces, asked of the host, once the project is on the tree; null before that or with no answer. */
export async function treeAt(project: string): Promise<TreeAt | null> {
  if (!projectOnTree(project)) return null
  const asked = await askHost('spaces.tree', {}, { ...ASK.options, module: ID, project })
  return asked.ok ? { tree: asked.data.tree, holds: asked.data.holds } : null
}

export async function resolveProject(input: string | null | undefined | Record<string, unknown>): Promise<Project> {
  const at = await resolveDoorProject(input ?? '', ASK.options)
  if (!at.ok) return { ok: false, error: at.why }
  const tree = await treeAt(at.path)
  if (projectOnTree(at.path) && !movedIntoTree(at.path, ID)) {
    if (!tree) return { ok: false, error: NO_TREE }
    const moved = moveIntoTree(at.path, tree)
    if (!moved.ok) return { ok: false, error: moved.error }
  }
  return { ok: true, path: at.path, followed: at.movedFrom ? DOOR_PROJECT_SAYS.followed(at.movedFrom, at.path) : null, tree }
}
