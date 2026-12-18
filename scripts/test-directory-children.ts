import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { visibleChildDirectories } from '../apps/api/src/directory-children'

const db = new Database(':memory:')
db.run('PRAGMA foreign_keys = ON')
for (const file of ['0001_initial.sql', '0004_repositories.sql']) {
  db.exec(await Bun.file(new URL('../apps/api/migrations/' + file, import.meta.url)).text())
}
db.exec(`
  INSERT INTO users (id, name, email) VALUES (1, 'Owner', 'owner@example.com');
  INSERT INTO repositories (id, owner_id, name) VALUES (1, 1, 'One'), (2, 1, 'Two');
  INSERT INTO directories (id, repository_id, parent_id, name) VALUES
    (1, 1, NULL, 'root'), (2, 1, 1, 'public'), (3, 1, 1, 'private'),
    (4, 1, 2, 'grandchild'), (5, 2, NULL, 'other root');
`)

// Adapt D1's result envelope only. SQLite executes the production query.
const d1 = {
  prepare: (sql: string) => ({
    bind: (...args: number[]) => ({ all: () => ({ results: db.query(sql).all(...args) }) }),
  }),
}
const parent = {
  memberRoles: [],
  defaultRoleId: 10,
  locations: [[{ roleId: 10, isAllowed: true }]],
}
const children = new Map([[3, [{ roleId: 10, isAllowed: false }]]])
const list = (actor: number | null, repo = 1) =>
  visibleChildDirectories(d1, repo, 1, actor, 1, parent, children)

assert.deepEqual((await list(null)).map(d => d.name), ['public'])
assert.deepEqual((await list(1)).map(d => d.id).sort(), [2, 3])
assert.deepEqual(await list(1, 2), [])
parent.locations[0][0].isAllowed = false
children.set(3, [{ roleId: 10, isAllowed: true }])
assert.deepEqual(await list(null), [])
db.close()
console.log('ok directory children: direct, visible, same repository and readable parent')
