import { Hono } from 'hono'
import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { hashPassword, verifyPassword } from './password'

type Bindings = {
  DB: D1Database
  // R2 binding stays for T25 isolated-local verification; no R2 route is exposed.
  BUCKET: R2Bucket
  // Comma-separated fixed Web origins. Unset = local defaults only (below);
  // production deployments must set this to the production Web origin.
  ALLOWED_ORIGINS?: string
}

const app = new Hono<{ Bindings: Bindings }>()

const MAX_BODY_BYTES = 8192
const NAME_MAX_CHARS = 64
const EMAIL_MAX_CHARS = 254
const PASSWORD_MIN_CHARS = 15
const PASSWORD_MAX_CHARS = 128
const LOCAL_DEFAULT_ORIGINS = ['http://127.0.0.1:3000', 'http://localhost:3000']
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/

type Ctx = Context<{ Bindings: Bindings }>

function error(c: Ctx, status: ContentfulStatusCode, code: string, message: string) {
  return c.json({ error: { code, message } }, status)
}

function allowedOrigins(env: Bindings): string[] {
  const configured = env.ALLOWED_ORIGINS?.trim()
  if (!configured) return LOCAL_DEFAULT_ORIGINS
  // Keep entries as the exact canonical origin strings operators configured;
  // anything else (paths, credentials, trailing slash) simply never matches.
  return configured.split(',').map((entry) => entry.trim()).filter(Boolean)
}

function isAllowedOrigin(c: Ctx): boolean {
  const raw = c.req.header('Origin')?.trim()
  if (!raw) return false
  // Exact match against the configured canonical origin string only;
  // never derived from the request host or X-Forwarded-Host headers.
  return allowedOrigins(c.env).includes(raw)
}

const charLength = (s: string) => [...s].length

function isValidEmail(email: string): boolean {
  if (email.length === 0 || email.length > EMAIL_MAX_CHARS || /\s/.test(email) || CONTROL_CHARS_RE.test(email)) return false
  const parts = email.split('@')
  if (parts.length !== 2) return false
  const [local, domain] = parts
  if (local.length === 0 || local.length > 64 || domain.length === 0) return false
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..') || domain.includes('..')) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  for (const label of labels) {
    if (label.length === 0 || label.length > 63) return false
    if (!/^[a-z0-9-]+$/.test(label) || label.startsWith('-') || label.endsWith('-')) return false
  }
  return labels[labels.length - 1].length >= 2
}

type RegistrationRow = {
  user_id: number
  name_snapshot: string
  email_normalized: string
  password_hash: string | null
}

async function findRegistration(db: D1Database, key: string): Promise<RegistrationRow | null> {
  return db.prepare(
    'SELECT r.user_id, r.name_snapshot, r.email_normalized, u.password_hash ' +
    'FROM registration_requests r JOIN users u ON u.id = r.user_id WHERE r.idempotency_key = ?',
  ).bind(key).first<RegistrationRow>()
}

// Replay/integrity check without any fast password digest: compare the name
// snapshot and normalized email, then verify the password against the stored
// slow Argon2id hash.
async function replayOrConflict(
  c: Ctx,
  row: RegistrationRow,
  name: string,
  email: string,
  password: string,
): Promise<Response> {
  if (row.name_snapshot !== name || row.email_normalized !== email) {
    return c.json({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'Idempotency-Key was already used with different content' } }, 409)
  }
  if (!row.password_hash || !(await verifyPassword(password, row.password_hash))) {
    return c.json({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'Idempotency-Key was already used with different content' } }, 409)
  }
  return c.json({ user: { id: row.user_id, name: row.name_snapshot, icon: '' } }, 201)
}

app.get('/', (c) => {
  return c.json({ message: 'Hello from Hono + Cloudflare Workers!' })
})

app.post('/api/auth/register', async (c) => {
  if (!isAllowedOrigin(c)) {
    return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  }
  const contentType = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }
  const keyHeader = c.req.header('Idempotency-Key')?.trim()
  if (!keyHeader || !UUID_RE.test(keyHeader)) {
    return error(c, 400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be a UUID')
  }
  const idempotencyKey = keyHeader.toLowerCase()

  const declaredLength = Number(c.req.header('Content-Length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return error(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large')
  }
  // Streamed read with a hard cap, so a chunked body without Content-Length
  // is rejected while reading instead of being buffered whole first.
  const reader = c.req.raw.body?.getReader()
  let text: string
  if (!reader) {
    text = await c.req.text()
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return error(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large')
    }
  } else {
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > MAX_BODY_BYTES) {
        await reader.cancel()
        return error(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large')
      }
      chunks.push(value)
    }
    const buf = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.length }
    text = new TextDecoder().decode(buf)
  }

  let body: unknown
  try { body = JSON.parse(text) } catch {
    return error(c, 400, 'INVALID_INPUT', 'Request body must be valid JSON')
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return error(c, 400, 'INVALID_INPUT', 'Request body must be a JSON object')
  }
  const { user, email, password, checkPassword } = body as Record<string, unknown>
  if (typeof user !== 'string' || typeof email !== 'string' || typeof password !== 'string' || typeof checkPassword !== 'string') {
    return error(c, 400, 'INVALID_INPUT', 'user, email, password and checkPassword must be strings')
  }
  // Password is used exactly as sent (no trim/conversion); name/email are normalized.
  const name = user.trim()
  const normalizedEmail = email.trim().toLowerCase()
  if (charLength(name) < 1 || charLength(name) > NAME_MAX_CHARS || CONTROL_CHARS_RE.test(name)) {
    return error(c, 400, 'INVALID_INPUT', 'user must be 1-64 characters')
  }
  if (!isValidEmail(normalizedEmail)) {
    return error(c, 400, 'INVALID_INPUT', 'email is invalid')
  }
  if (charLength(password) < PASSWORD_MIN_CHARS || charLength(password) > PASSWORD_MAX_CHARS) {
    return error(c, 400, 'INVALID_INPUT', 'password must be 15-128 characters')
  }
  if (password !== checkPassword) {
    return error(c, 400, 'PASSWORD_MISMATCH', 'password and checkPassword must match')
  }

  const registerPassword: string = password

  // After a lost race, re-read as replay (same key) or email conflict.
  async function resolveConflict(): Promise<Response> {
    const raced = await findRegistration(c.env.DB, idempotencyKey)
    if (raced) return replayOrConflict(c, raced, name, normalizedEmail, registerPassword)
    const duplicate = await c.env.DB.prepare('SELECT id FROM users WHERE lower(email) = ? LIMIT 1')
      .bind(normalizedEmail).first()
    if (duplicate) {
      return error(c, 409, 'EMAIL_ALREADY_REGISTERED', 'Email is already registered')
    }
    return error(c, 500, 'INTERNAL_ERROR', 'Registration failed')
  }

  try {
    const existing = await findRegistration(c.env.DB, idempotencyKey)
    if (existing) return replayOrConflict(c, existing, name, normalizedEmail, password)

    // Skip the slow hash for an already-taken normalized email (any legacy
    // case-variant rows included). The atomic insert below still guards races.
    const taken = await c.env.DB.prepare('SELECT id FROM users WHERE lower(email) = ? LIMIT 1')
      .bind(normalizedEmail).first()
    if (taken) {
      return error(c, 409, 'EMAIL_ALREADY_REGISTERED', 'Email is already registered')
    }

    const passwordHash = await hashPassword(password)
    let results
    try {
      // One atomic batch: the user insert is a no-op when a normalized-email
      // row already exists (NOT EXISTS), and the idempotency record is only
      // added when the user row was actually inserted (changes() = 1).
      // A failure (e.g. idempotency-key PK taken by a concurrent request)
      // rolls the whole batch back, leaving no orphan user.
      results = await c.env.DB.batch([
        c.env.DB.prepare(
          'INSERT INTO users (name, email, password_hash) ' +
          'SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = ?)',
        ).bind(name, normalizedEmail, passwordHash, normalizedEmail),
        c.env.DB.prepare(
          'INSERT INTO registration_requests (idempotency_key, user_id, name_snapshot, email_normalized) ' +
          'SELECT ?, last_insert_rowid(), ?, ? WHERE changes() = 1',
        ).bind(idempotencyKey, name, normalizedEmail),
      ])
    } catch {
      return resolveConflict()
    }
    if (Number(results[0]?.meta?.changes) !== 1) {
      // Inserted nothing: a concurrent request took the email (or the key).
      return resolveConflict()
    }

    let id = Number(results[0]?.meta?.last_row_id)
    if (!Number.isSafeInteger(id) || id <= 0) {
      const created = await findRegistration(c.env.DB, idempotencyKey)
      if (!created) return error(c, 500, 'INTERNAL_ERROR', 'Registration failed')
      id = created.user_id
    }
    return c.json({ user: { id, name, icon: '' } }, 201)
  } catch {
    // Deliberately no logging of request data or exception details (credentials).
    return error(c, 500, 'INTERNAL_ERROR', 'Registration failed')
  }
})

app.notFound((c) => {
  return c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
})

export default app
