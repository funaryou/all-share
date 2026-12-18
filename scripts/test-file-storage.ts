// Self-check for the local storage candidate (T25a). Plain asserts so it runs
// with `bun scripts/test-file-storage.ts` and needs no test framework.
// Every write goes to a fresh OS temp directory, removed at the end.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createLocalFileStorage, StorageError } from './local-file-storage'

// A dedicated parent keeps the escape check independent of the OS temp directory.
const parent = await mkdtemp(path.join(os.tmpdir(), 'allshare-files-'))
const root = path.join(parent, 'root')
await mkdir(root)
const storage = createLocalFileStorage(root)

let failures = 0
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (e) {
    failures += 1
    console.error(`FAIL ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
const rejects = (promise: Promise<unknown>, code: string) =>
  assert.rejects(promise, (e) => e instanceof StorageError && e.code === code)
const bytes = (n: number, seed = 0) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 256)
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

try {
  await check('small text file roundtrip keeps the exact bytes', async () => {
    const data = new TextEncoder().encode('Hello, AllShare files!\n')
    const stored = await storage.put('note.txt', data)
    assert.equal(stored.key, 'note.txt')
    assert.equal(stored.size, data.byteLength)
    assert.equal(stored.sha256, sha256(data))
    assert.deepEqual(await storage.get('note.txt'), data)
  })

  await check('binary file with NUL and every byte value roundtrips', async () => {
    const data = Uint8Array.from({ length: 1024 }, (_, i) => i % 256)
    await storage.put('bin/blob.dat', data)
    assert.deepEqual(await storage.get('bin/blob.dat'), data)
  })

  await check('empty file roundtrips', async () => {
    await storage.put('empty', new Uint8Array())
    assert.equal((await storage.get('empty')).byteLength, 0)
  })

  await check('overwriting a key returns the latest content', async () => {
    await storage.put('over.txt', new TextEncoder().encode('first'))
    await storage.put('over.txt', new TextEncoder().encode('second'))
    assert.equal(new TextDecoder().decode(await storage.get('over.txt')), 'second')
  })

  await check('missing key is NOT_FOUND', async () => {
    await rejects(storage.get('missing.txt'), 'NOT_FOUND')
  })

  await check('a key that looks like metadata does not collide with another object', async () => {
    const original = new TextEncoder().encode('original')
    const colliding = new TextEncoder().encode('collision')
    await storage.put('note.txt', original)
    await storage.put('note.txt.meta.json', colliding)
    assert.deepEqual(await storage.get('note.txt'), original)
    assert.deepEqual(await storage.get('note.txt.meta.json'), colliding)
  })

  await check('concurrent overwrites never mix data from one write with metadata from another', async () => {
    for (let i = 0; i < 50; i += 1) {
      const a = bytes(4096, i)
      const b = bytes(4096, i + 128)
      await Promise.all([storage.put('race.bin', a), storage.put('race.bin', b)])
      const got = await storage.get('race.bin')
      assert.ok(Buffer.compare(Buffer.from(got), Buffer.from(a)) === 0 || Buffer.compare(Buffer.from(got), Buffer.from(b)) === 0)
    }
  })

  await check('flipped byte is detected as CORRUPTED', async () => {
    const data = bytes(64, 1)
    await storage.put('bad/byte.bin', data)
    const target = path.join(root, 'bad/byte.bin')
    const tampered = await readFile(target)
    tampered[tampered.length - 1] ^= 0xff // data is stored last
    await writeFile(target, tampered)
    await rejects(storage.get('bad/byte.bin'), 'CORRUPTED')
  })

  await check('truncated file is detected as CORRUPTED', async () => {
    await storage.put('bad/short.bin', bytes(100, 2))
    const target = path.join(root, 'bad/short.bin')
    await truncate(target, (await stat(target)).size - 50)
    await rejects(storage.get('bad/short.bin'), 'CORRUPTED')
  })

  await check('tampered metadata is detected as CORRUPTED', async () => {
    await storage.put('bad/meta.txt', new TextEncoder().encode('meta'))
    await writeFile(path.join(root, 'bad/meta.txt'), '{"key":"bad/meta.txt","size":4,"sha256":"00"}\nmeta')
    await rejects(storage.get('bad/meta.txt'), 'CORRUPTED')
  })

  await check('a header without data is CORRUPTED', async () => {
    await storage.put('bad/orphan.txt', new TextEncoder().encode('orphan'))
    await writeFile(path.join(root, 'bad/orphan.txt'), '{"key":"bad/orphan.txt","size":6,"sha256":"00"}\n')
    await rejects(storage.get('bad/orphan.txt'), 'CORRUPTED')
  })

  await check('keys escaping the root are rejected', async () => {
    for (const key of ['', '../escape', '/absolute', 'a//b', 'a/./b', 'a/../b']) {
      await rejects(storage.put(key, new Uint8Array(1)), 'INVALID_KEY')
      await rejects(storage.get(key), 'INVALID_KEY')
    }
    await assert.rejects(readFile(path.join(parent, 'escape')))
  })
} finally {
  await rm(parent, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`FAILURES: ${failures}`)
  process.exit(1)
}
console.log('all file storage checks passed')
