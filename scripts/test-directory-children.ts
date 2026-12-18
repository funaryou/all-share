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
    bind: (...args: (number | string)[]) => ({ all: () => ({ results: db.query(sql).all(...args) }) }),
  }),
}
const parent = {
  memberRoles: [],
  defaultRoleId: 10,
  locations: [[{ roleId: 10, isAllowed: true }]],
}
const children = new Map([[3, [{ roleId: 10, isAllowed: false }]]])
const list = (actor: number | null, repo = 1, page?: { limit?: number; cursor?: string }) =>
  visibleChildDirectories(d1, repo, 1, actor, 1, parent, children, page)

assert.deepEqual((await list(null)).directories.map(d => d.name), ['public'])
assert.deepEqual((await list(1)).directories.map(d => d.id).sort(), [2, 3])
assert.deepEqual(await list(1, 2), { directories: [], nextCursor: null })
parent.locations[0][0].isAllowed = false
children.set(3, [{ roleId: 10, isAllowed: true }])
assert.deepEqual(await list(null), { directories: [], nextCursor: null })
parent.locations[0][0].isAllowed = true
children.set(3, [{ roleId: 10, isAllowed: false }])

// U+E000 precedes U+10000 in code point order, unlike UTF-16 code unit order.
db.exec(`
  INSERT INTO directories (id, repository_id, parent_id, name) VALUES
    (6, 1, 1, 'public'), (7, 1, 1, '𐀀'), (8, 1, 1, '');
`)
const pageOne = await list(null, 1, { limit: 2 })
assert.deepEqual(pageOne.directories.map(d => d.id), [2, 6])
assert.deepEqual(pageOne.directories.map(d => d.hasChildren), [true, false])
assert.equal(pageOne.nextCursor, '6')
const pageTwo = await list(null, 1, { limit: 2, cursor: pageOne.nextCursor })
assert.deepEqual(pageTwo.directories.map(d => d.id), [8, 7])
assert.equal(pageTwo.nextCursor, null)
assert.equal((await list(null, 1, { limit: 1, cursor: '2' })).directories[0].id, 6)
for (const cursor of ['', '0', '02', '-1', '2.0', '1e2', '9007199254740992', '3', '4', '5', '999']) {
  await assert.rejects(list(null, 1, { cursor }), /Invalid cursor/)
}
for (const limit of [0, -1, 1.5, 101, NaN]) {
  await assert.rejects(list(null, 1, { limit }), /Invalid limit/)
}
for (let id = 9; id <= 120; id++) {
  db.run("INSERT INTO directories (id, repository_id, parent_id, name) VALUES (?, 1, 1, 'a')", id)
}
assert.equal((await list(null)).directories.length, 30)
assert.equal((await list(null, 1, { limit: 100 })).directories.length, 100)
for (let id = 9; id <= 120; id++) children.set(id, [{ roleId: 10, isAllowed: false }])
assert.deepEqual(await list(null, 1, { limit: 2 }), pageOne)
db.close()
console.log('ok directory children: scoped access, Unicode order and visible pagination')
