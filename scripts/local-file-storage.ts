// Local-directory storage candidate for T25. The final backend (R2/S3 or local)
// is undecided; this only makes a small-file roundtrip with integrity checks
// testable in an isolated directory. It is not imported by the Worker.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

export type StoredObject = { key: string; size: number; sha256: string }
export type StorageErrorCode = 'INVALID_KEY' | 'NOT_FOUND' | 'CORRUPTED'

export class StorageError extends Error {
  constructor(readonly code: StorageErrorCode) {
    super(code)
    this.name = 'StorageError'
  }
}

const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

const isMissing = (e: unknown) => (e as { code?: string }).code === 'ENOENT'
const exists = (p: string) => stat(p).then(() => true, (e) => {
  if (isMissing(e)) return false
  throw e
})

export function createLocalFileStorage(root: string) {
  const rootPath = path.resolve(root)
  const objectPath = (key: string, suffix = '') => {
    // Keys are opaque relative names; a key must never escape the root.
    if (!key || path.isAbsolute(key) || key.split('/').some((s) => s === '' || s === '.' || s === '..')) {
      throw new StorageError('INVALID_KEY')
    }
    const resolved = path.resolve(rootPath, key + suffix)
    if (!resolved.startsWith(rootPath + path.sep)) throw new StorageError('INVALID_KEY')
    return resolved
  }
  const metaPath = (key: string) => objectPath(key, '.meta.json')

  async function put(key: string, data: Uint8Array): Promise<StoredObject> {
    const target = objectPath(key)
    const meta = metaPath(key)
    await mkdir(path.dirname(target), { recursive: true })
    // Write beside the target and rename so a crash never leaves a readable partial object.
    const temp = `${target}.${randomUUID()}.tmp`
    await writeFile(temp, data)
    await rename(temp, target)
    const stored = { key, size: data.byteLength, sha256: digest(data) }
    await writeFile(meta, JSON.stringify(stored))
    return stored
  }

  async function get(key: string): Promise<Uint8Array> {
    const target = objectPath(key)
    let metaText: string
    try {
      metaText = await readFile(metaPath(key), 'utf8')
    } catch (e) {
      if (!isMissing(e)) throw e
      // No metadata: either absent, or an interrupted write left data behind.
      throw new StorageError(await exists(target) ? 'CORRUPTED' : 'NOT_FOUND')
    }
    let stored: StoredObject
    try {
      stored = JSON.parse(metaText)
    } catch {
      throw new StorageError('CORRUPTED')
    }
    let data: Uint8Array
    try {
      data = await readFile(target)
    } catch (e) {
      if (isMissing(e)) throw new StorageError('CORRUPTED')
      throw e
    }
    if (stored?.key !== key || stored.size !== data.byteLength || stored.sha256 !== digest(data)) {
      throw new StorageError('CORRUPTED')
    }
    return data
  }

  return { put, get }
}
