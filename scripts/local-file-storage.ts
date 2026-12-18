// Local-directory storage candidate for T25. The final backend (R2/S3 or local)
// is undecided; this only makes a small-file roundtrip with integrity checks
// testable in an isolated directory. It is not imported by the Worker.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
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

export function createLocalFileStorage(root: string) {
  const rootPath = path.resolve(root)
  // Isolated-directory assumption: nothing else may change entries under root
  // (symlinks included) while this storage runs. Revisit for the real backend.
  const objectPath = (key: string) => {
    // Keys are opaque relative names; a key must never escape the root.
    if (!key || path.isAbsolute(key) || key.split('/').some((s) => s === '' || s === '.' || s === '..')) {
      throw new StorageError('INVALID_KEY')
    }
    const resolved = path.resolve(rootPath, key)
    if (!resolved.startsWith(rootPath + path.sep)) throw new StorageError('INVALID_KEY')
    return resolved
  }

  async function put(key: string, data: Uint8Array): Promise<StoredObject> {
    const target = objectPath(key)
    await mkdir(path.dirname(target), { recursive: true })
    const stored = { key, size: data.byteLength, sha256: digest(data) }
    // Metadata and data share one file, committed by a single rename, so readers
    // see either the old object or the new one and a key can never shadow another.
    // The header is one JSON line; JSON.stringify never emits a raw newline.
    const temp = `${target}.${randomUUID()}.tmp`
    await writeFile(temp, Buffer.concat([Buffer.from(JSON.stringify(stored) + '\n'), data]))
    await rename(temp, target)
    return stored
  }

  async function get(key: string): Promise<Uint8Array> {
    const target = objectPath(key)
    let file: Buffer
    try {
      file = await readFile(target)
    } catch (e) {
      if (isMissing(e)) throw new StorageError('NOT_FOUND')
      throw e
    }
    const headerEnd = file.indexOf(0x0a)
    if (headerEnd < 0) throw new StorageError('CORRUPTED')
    let stored: StoredObject
    try {
      stored = JSON.parse(file.subarray(0, headerEnd).toString('utf8'))
    } catch {
      throw new StorageError('CORRUPTED')
    }
    const data = file.subarray(headerEnd + 1)
    if (stored?.key !== key || stored.size !== data.byteLength || stored.sha256 !== digest(data)) {
      throw new StorageError('CORRUPTED')
    }
    return data
  }

  return { put, get }
}
