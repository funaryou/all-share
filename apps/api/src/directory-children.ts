import { resolveRepositoryAccess, type AccessTarget, type PermissionRow } from './authz'

type Directory = { id: number; name: string; updatedAt: string; hasChildren: boolean }

// The caller loads view permissions for this repository, nearest parent first.
export async function visibleChildDirectories(
  db: D1Database,
  repositoryId: number,
  parentId: number,
  actorId: number | null,
  ownerId: number,
  parent: AccessTarget,
  childPermissions: ReadonlyMap<number, PermissionRow[]>,
  { limit = 30, cursor }: { limit?: number; cursor?: string } = {},
): Promise<{ directories: Directory[]; nextCursor: string | null }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError('Invalid limit')
  const directories: Directory[] = []
  if (!resolveRepositoryAccess(actorId, ownerId, parent)) return { directories, nextCursor: null }

  const visible = (id: number) => resolveRepositoryAccess(actorId, ownerId, {
    ...parent,
    locations: [childPermissions.get(id) ?? [], ...parent.locations],
  })

  let after = { name: '', id: 0 }
  if (cursor !== undefined) {
    const id = Number(cursor)
    if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== cursor) throw new RangeError('Invalid cursor')
    const { results } = await db.prepare(
      'SELECT name FROM directories WHERE repository_id = ? AND parent_id = ? AND id = ?',
    ).bind(repositoryId, parentId, id).all<{ name: string }>()
    if (!results.length || !visible(id)) throw new RangeError('Invalid cursor')
    after = { id, name: results[0].name }
  }

  // UTF-8 SQLite BINARY order matches Unicode code points. Hidden rows consume no page slots.
  const batchSize = 101
  for (;;) {
    const { results } = await db.prepare(
      // shortcut: all descendants inherit repository access, filter this EXISTS when T20 adds overrides.
      'SELECT id, name, updated_at AS updatedAt, EXISTS (' +
      'SELECT 1 FROM directories child WHERE child.repository_id = d.repository_id AND child.parent_id = d.id' +
      ') AS hasChildren FROM directories d ' +
      'WHERE repository_id = ? AND parent_id = ? AND (name, id) > (?, ?) ' +
      'ORDER BY name, id LIMIT ?',
    ).bind(repositoryId, parentId, after.name, after.id, batchSize).all<Omit<Directory, 'hasChildren'> & { hasChildren: number }>()
    for (const row of results) {
      if (!visible(row.id)) continue
      if (directories.length === limit) return { directories, nextCursor: String(directories[limit - 1].id) }
      directories.push({ ...row, hasChildren: row.hasChildren === 1 })
    }
    if (results.length < batchSize) return { directories, nextCursor: null }
    after = results[results.length - 1]
  }
}
