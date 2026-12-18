// Access-control core (T10): role-based permission resolution.
// Pure functions only; callers load the rows from D1 and pass them in.

export type MemberRole = { id: number; priority: number }

// One explicit permission row at one location. `isAllowed` false is an
// explicit deny, not "undefined": the row exists, so it decides.
export type PermissionRow = { roleId: number; isAllowed: boolean }

// Locations in evaluation order: content, directory (nearest first, root
// last), then repository settings. Each entry holds the rows defined there.
export type AccessTarget = {
  memberRoles: MemberRole[]
  defaultRoleId: number
  locations: PermissionRow[][]
}

// Smaller priority is stronger and is evaluated first. The id tiebreak only
// matters if a duplicate priority ever slips past the DB unique constraint,
// so evaluation stays deterministic.
export function orderedRoleIds(roles: MemberRole[]): number[] {
  return [...roles]
    .sort((a, b) => a.priority - b.priority || a.id - b.id)
    .map((role) => role.id)
}

// At one location the first role (in priority order) with an explicit row
// decides, true or false. No row is undefined, so the next role is checked.
function decideLocation(rows: PermissionRow[], roleIds: number[]): boolean | undefined {
  for (const roleId of roleIds) {
    const row = rows.find((candidate) => candidate.roleId === roleId)
    if (row) return row.isAllowed
  }
  return undefined
}

// Member roles are checked across every location first, then the default role
// in the same location order. Undefined everywhere is denied.
export function resolveAccess(target: AccessTarget): boolean {
  const memberRoleIds = orderedRoleIds(target.memberRoles)
  for (const rows of target.locations) {
    const decided = decideLocation(rows, memberRoleIds)
    if (decided !== undefined) return decided
  }
  for (const rows of target.locations) {
    const decided = decideLocation(rows, [target.defaultRoleId])
    if (decided !== undefined) return decided
  }
  return false
}

// Owner protection: the owner is identified by repositories.owner_id, never
// by holding the owner role, and is not locked out by a deny row. T09 also
// creates the owner role without permission rows, so without this the owner of
// a private repository would fall through to the default deny.
export function resolveRepositoryAccess(
  actorId: number | null,
  ownerId: number,
  target: AccessTarget,
): boolean {
  if (actorId !== null && actorId === ownerId) return true
  return resolveAccess(target)
}
