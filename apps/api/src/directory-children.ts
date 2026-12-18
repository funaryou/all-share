import { resolveRepositoryAccess, type AccessTarget, type PermissionRow } from './authz'

type Directory = { id: number; name: string; updatedAt: string }

// The caller loads view permissions for this repository, nearest parent first.
export async function visibleChildDirectories(
  db: D1Database,
  repositoryId: number,
  parentId: number,
  actorId: number | null,
  ownerId: number,
  parent: AccessTarget,
  childPermissions: ReadonlyMap<number, PermissionRow[]>,
): Promise<Directory[]> {
  if (!resolveRepositoryAccess(actorId, ownerId, parent)) return []

  const { results } = await db.prepare(
    'SELECT id, name, updated_at AS updatedAt FROM directories WHERE repository_id = ? AND parent_id = ?',
  ).bind(repositoryId, parentId).all<Directory>()

  return results.filter(({ id }) => resolveRepositoryAccess(actorId, ownerId, {
    ...parent,
    locations: [childPermissions.get(id) ?? [], ...parent.locations],
  }))
}
