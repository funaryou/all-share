// Self-check for the access-control core (T10). Plain asserts so it runs with
// `bun scripts/test-authz.ts` and needs no test framework or type packages.
import assert from 'node:assert/strict'
import {
  orderedRoleIds,
  resolveAccess,
  resolveRepositoryAccess,
  type AccessTarget,
  type PermissionRow,
} from '../apps/api/src/authz'

const OWNER = { id: 1, priority: 1 }
const EDITOR = { id: 10, priority: 10 }
const VIEWER = { id: 50, priority: 50 }
const DEFAULT_ROLE = 100

const allow = (roleId: number): PermissionRow => ({ roleId, isAllowed: true })
const deny = (roleId: number): PermissionRow => ({ roleId, isAllowed: false })

function target(
  locations: PermissionRow[][],
  memberRoles = [OWNER, EDITOR, VIEWER],
): AccessTarget {
  return { memberRoles, defaultRoleId: DEFAULT_ROLE, locations }
}

let failures = 0
function check(name: string, fn: () => void) {
  try {
    fn()
    console.log(`ok ${name}`)
  } catch (e) {
    failures += 1
    console.error(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// Locations: [content, directory, repository].
check('member role allow at the repository', () => {
  assert.equal(resolveAccess(target([[], [], [allow(EDITOR.id)]])), true)
})

check('undefined member role falls through to default', () => {
  assert.equal(resolveAccess(target([[], [], [allow(DEFAULT_ROLE)]])), true)
})

check('explicit deny wins over a default allow', () => {
  assert.equal(resolveAccess(target([[], [], [deny(EDITOR.id), allow(DEFAULT_ROLE)]])), false)
})

check('smaller priority is evaluated first (deny before allow)', () => {
  assert.equal(resolveAccess(target([[], [], [deny(EDITOR.id), allow(VIEWER.id)]])), false)
  assert.equal(resolveAccess(target([[], [], [allow(EDITOR.id), deny(VIEWER.id)]])), true)
})

check('location order dominates role priority', () => {
  // Content deny for the weaker viewer decides before the repository allow
  // for the stronger editor: the first location with any explicit row wins.
  assert.equal(resolveAccess(target([[deny(VIEWER.id)], [], [allow(EDITOR.id)]])), false)
})

check('content allow overrides a directory deny', () => {
  assert.equal(resolveAccess(target([[allow(EDITOR.id)], [deny(EDITOR.id)], []])), true)
})

check('content deny overrides a repository allow', () => {
  assert.equal(resolveAccess(target([[deny(EDITOR.id)], [], [allow(EDITOR.id)]])), false)
})

check('directory setting is inherited by a child directory', () => {
  // [content, child directory, root directory, repository]
  assert.equal(resolveAccess(target([[], [], [allow(EDITOR.id)], []])), true)
  assert.equal(resolveAccess(target([[], [], [deny(EDITOR.id)], []])), false)
})

check('member roles finish before default is considered', () => {
  // Content default deny, repository editor allow: the editor is allowed
  // (adopted case in api-design-pending-decisions.md).
  assert.equal(
    resolveAccess(target([[deny(DEFAULT_ROLE)], [], [allow(EDITOR.id)]])),
    true,
  )
})

check('default follows the same location order', () => {
  assert.equal(resolveAccess(target([[deny(DEFAULT_ROLE)], [], [allow(DEFAULT_ROLE)]])), false)
})

check('anonymous actor only sees the default role', () => {
  const asAnonymous = target([[allow(EDITOR.id)], [], []], [])
  assert.equal(resolveAccess(asAnonymous), false)
  assert.equal(resolveAccess(target([[], [], [allow(DEFAULT_ROLE)]], [])), true)
})

check('nothing defined anywhere is denied', () => {
  assert.equal(resolveAccess(target([[], [], []])), false)
})

check('owner is never locked out by deny rows', () => {
  const allDenied = target([[deny(OWNER.id)], [deny(OWNER.id)], [deny(OWNER.id)]])
  assert.equal(resolveRepositoryAccess(OWNER.id, OWNER.id, allDenied), true)
  assert.equal(resolveRepositoryAccess(EDITOR.id, OWNER.id, allDenied), false)
  assert.equal(resolveRepositoryAccess(null, OWNER.id, allDenied), false)
})

check('duplicate priorities stay deterministic', () => {
  assert.deepEqual(
    orderedRoleIds([
      { id: 6, priority: 10 },
      { id: 5, priority: 10 },
      { id: 1, priority: 1 },
    ]),
    [1, 5, 6],
  )
})

if (failures > 0) {
  console.error(`FAILURES: ${failures}`)
  process.exit(1)
}
await import('./test-directory-children')
console.log('all authz checks passed')
