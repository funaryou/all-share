import { argon2idAsync } from '@noble/hashes/argon2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

// OWASP Password Storage Cheat Sheet minimum for Argon2id:
// m=19 MiB (19456 KiB), t=2, p=1, random 16-byte salt, 32-byte output.
// This version only generates and verifies that one v19 format; a future
// migration that changes parameters must explicitly add the new format here.
const PARAMS = 'm=19456,t=2,p=1'
const SALT_LEN = 16
const DK_LEN = 32

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN))
  const hash = await argon2idAsync(password, salt, {
    m: 19456, t: 2, p: 1, dkLen: DK_LEN, version: 0x13,
  })
  return `argon2id$v=19$${PARAMS}$${bytesToHex(salt)}$${bytesToHex(hash)}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const parts = stored.split('$')
    if (parts.length !== 5 || parts[0] !== 'argon2id' || parts[1] !== 'v=19' || parts[2] !== PARAMS) return false
    if (!/^[0-9a-f]{32}$/.test(parts[3]) || !/^[0-9a-f]{64}$/.test(parts[4])) return false
    const salt = hexToBytes(parts[3])
    const expected = hexToBytes(parts[4])
    const actual = await argon2idAsync(password, salt, {
      m: 19456, t: 2, p: 1, dkLen: DK_LEN, version: 0x13,
    })
    return crypto.subtle.timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
