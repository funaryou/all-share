import { Hono } from 'hono'
import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { hashPassword, verifyPassword } from './password'
import { resolveRepositoryAccess } from './authz'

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
const SESSION_COOKIE_NAME = 'allshare-session'
const SESSION_ABSOLUTE_MS = 8 * 60 * 60 * 1000
const SESSION_IDLE_MS = 30 * 60 * 1000
const TOKEN_BYTES = 32
// Same-format dummy Argon2id hash (zero salt/hash): unknown or credential-less
// accounts pay the same verification cost as a wrong password, so the login
// endpoint does not reveal whether an email exists or has credentials.
const DUMMY_PASSWORD_HASH = `argon2id$v=19$m=19456,t=2,p=1$${'0'.repeat(32)}$${'0'.repeat(64)}`
// Login throttling in D1 (same store as sessions): fixed 15-minute window,
// counted for unknown emails too so lockout reveals nothing about existence.
// The per-email limit alone would not stop password spraying across many
// accounts, hence the separate per-IP limit (CF-Connecting-IP, set by the
// Cloudflare edge; absent locally, where only the email limit applies).
const LOGIN_WINDOW_MS = 15 * 60 * 1000
const LOGIN_EMAIL_MAX_FAILURES = 5
const LOGIN_IP_MAX_FAILURES = 10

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

// Size-capped body read shared by register/login/logout cookie-changing
// requests. Returns an error Response (413) instead of text when oversized.
async function readBodyWithinLimit(c: Ctx): Promise<{ text: string } | { error: Response }> {
  const declaredLength = Number(c.req.header('Content-Length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    return { error: error(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large') }
  }
  // Streamed read with a hard cap, so a chunked body without Content-Length
  // is rejected while reading instead of being buffered whole first.
  const reader = c.req.raw.body?.getReader()
  if (!reader) {
    const text = await c.req.text()
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return { error: error(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large') }
    }
    return { text }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > MAX_BODY_BYTES) {
      await reader.cancel()
      return { error: error(c, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large') }
    }
    chunks.push(value)
  }
  const buf = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.length }
  return { text: new TextDecoder().decode(buf) }
}

async function readJsonObject(c: Ctx): Promise<{ body: Record<string, unknown> } | { error: Response }> {
  const read = await readBodyWithinLimit(c)
  if ('error' in read) return read
  let body: unknown
  try { body = JSON.parse(read.text) } catch {
    return { error: error(c, 400, 'INVALID_INPUT', 'Request body must be valid JSON') }
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: error(c, 400, 'INVALID_INPUT', 'Request body must be a JSON object') }
  }
  return { body: body as Record<string, unknown> }
}

// --- Sessions (T05; T06 reuses hashSessionToken for /me-style checks) -------

export async function sha256Hex(data: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function base64UrlToBytes(value: string): Uint8Array | null {
  // 32 raw bytes encode to exactly 43 unpadded base64url characters.
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null
  try {
    const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/') + '=')
    if (binary.length !== TOKEN_BYTES) return null
    const bytes = new Uint8Array(TOKEN_BYTES)
    for (let i = 0; i < TOKEN_BYTES; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

async function createSessionToken(): Promise<{ token: string; tokenHash: string }> {
  const raw = crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))
  return { token: bytesToBase64Url(raw), tokenHash: await sha256Hex(raw) }
}

// Digest stored in sessions.token_hash. Only the digest is kept; the raw
// token exists solely in the client's cookie.
export async function hashSessionToken(token: string): Promise<string | null> {
  const raw = base64UrlToBytes(token)
  return raw ? sha256Hex(raw) : null
}

// Secure (__Host-) cookies everywhere except the plain-HTTP loopback
// local-development exception. That exception applies only with no public
// deployment config: when ALLOWED_ORIGINS is configured, cookies are always
// Secure/__Host-, even if a proxy forwards the request over HTTP to a
// loopback worker URL. Decided from operator config and the request URL
// only (never X-Forwarded-Host), mirroring the Origin rule.
function useSecureSessionCookie(c: Ctx): boolean {
  if (c.env.ALLOWED_ORIGINS?.trim()) return true
  try {
    const url = new URL(c.req.url)
    const loopbackHttp = url.protocol === 'http:' &&
      ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
    return !loopbackHttp
  } catch {
    return true
  }
}

function sessionCookieOptions(c: Ctx): {
  prefix?: 'host'
  httpOnly: true
  sameSite: 'Lax'
  path: string
  secure?: boolean
} {
  if (useSecureSessionCookie(c)) {
    // prefix 'host' forces Secure + Path=/ + no Domain (__Host- rules).
    return { prefix: 'host', httpOnly: true, sameSite: 'Lax', path: '/' }
  }
  return { httpOnly: true, sameSite: 'Lax', path: '/', secure: false }
}

function readSessionToken(c: Ctx): string | undefined {
  return useSecureSessionCookie(c)
    ? getCookie(c, SESSION_COOKIE_NAME, 'host')
    : getCookie(c, SESSION_COOKIE_NAME)
}

// --- Login attempt limiting (D1 login_attempts; subjects are SHA-256 hashes)

type AttemptSubject = { hash: string; limit: number }
type AttemptRow = {
  subject_hash: string
  failures: number
  window_started_at: string
  locked_until: string | null
}

async function loginAttemptSubjects(c: Ctx, normalizedEmail: string): Promise<AttemptSubject[]> {
  const subjects: AttemptSubject[] = [{
    hash: await sha256Hex(new TextEncoder().encode(`email:${normalizedEmail}`)),
    limit: LOGIN_EMAIL_MAX_FAILURES,
  }]
  const ip = c.req.header('CF-Connecting-IP')?.trim()
  if (ip && ip.length <= 128) {
    subjects.push({
      hash: await sha256Hex(new TextEncoder().encode(`ip:${ip}`)),
      limit: LOGIN_IP_MAX_FAILURES,
    })
  }
  return subjects
}

// Pre-check snapshot only: it may be stale by the time the (slow) password
// verification finishes, so concurrent attempts can slip past it. That is
// why failures are recorded with the atomic upsert below instead of this
// snapshot's count + 1, which would lose increments from parallel requests.
async function fetchAttempts(db: D1Database, subjects: AttemptSubject[]): Promise<Map<string, AttemptRow>> {
  const byHash = new Map<string, AttemptRow>()
  if (subjects.length === 0) return byHash
  const placeholders = subjects.map(() => '?').join(',')
  const { results } = await db.prepare(
    `SELECT subject_hash, failures, window_started_at, locked_until FROM login_attempts WHERE subject_hash IN (${placeholders})`,
  ).bind(...subjects.map((s) => s.hash)).all<AttemptRow>()
  for (const row of results) byHash.set(row.subject_hash, row)
  return byHash
}

function isAttemptLocked(row: AttemptRow | undefined, nowMs: number): boolean {
  if (!row?.locked_until) return false
  const lockedUntil = Date.parse(row.locked_until)
  return Number.isFinite(lockedUntil) && lockedUntil > nowMs
}

// Atomic failure recording: the upsert computes the window reset, the
// increment and locked_until from the row currently in DB, inside a single
// statement per subject, so parallel failures never overwrite each other.
// Note the remaining burst limit: attempts that all pass the pre-check
// before any of them records its failure can push the count past the
// threshold by that concurrency amount; from the next attempt on, the
// recorded lock applies.
async function recordLoginFailures(
  db: D1Database,
  subjects: AttemptSubject[],
  nowIso: string,
): Promise<void> {
  const nowMs = Date.parse(nowIso)
  // A window is expired when window_started_at <= cutoff (now - window).
  const cutoff = new Date(nowMs - LOGIN_WINDOW_MS).toISOString()
  const windowExpired = 'login_attempts.window_started_at <= ?'
  const effectiveFailures =
    `CASE WHEN ${windowExpired} THEN 1 ELSE login_attempts.failures + 1 END`
  const effectiveWindowStart =
    `CASE WHEN ${windowExpired} THEN excluded.window_started_at ELSE login_attempts.window_started_at END`
  const statements = subjects.map((subject) => db.prepare(
    'INSERT INTO login_attempts (subject_hash, failures, window_started_at, locked_until, updated_at) ' +
    'VALUES (?, 1, ?, NULL, ?) ' +
    'ON CONFLICT(subject_hash) DO UPDATE SET ' +
    `failures = ${effectiveFailures}, ` +
    `window_started_at = ${effectiveWindowStart}, ` +
    'locked_until = CASE ' +
    `WHEN (${effectiveFailures}) >= ? THEN strftime('%Y-%m-%dT%H:%M:%fZ', ${effectiveWindowStart}, '+${LOGIN_WINDOW_MS / 1000} seconds') ` +
    `WHEN ${windowExpired} THEN NULL ` +
    'ELSE login_attempts.locked_until END, ' +
    'updated_at = excluded.updated_at',
  ).bind(
    subject.hash, nowIso, nowIso,
    cutoff, // failures CASE
    cutoff, // window CASE
    cutoff, subject.limit, // locked_until: effective failures >= limit
    cutoff, // locked_until: effective window start
    cutoff, // locked_until: expired -> NULL
  ))
  // Bound table growth under spraying: subjects whose fixed window has fully
  // expired are already treated as reset on their next failure, so dropping
  // them here changes no lockout semantics. (Freshly upserted rows have
  // window_started_at = now or still inside the window, so they survive.)
  statements.push(db.prepare(
    'DELETE FROM login_attempts WHERE window_started_at <= ?',
  ).bind(new Date(nowMs - LOGIN_WINDOW_MS).toISOString()))
  await db.batch(statements)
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

  const parsed = await readJsonObject(c)
  if ('error' in parsed) return parsed.error
  const { user, email, password, checkPassword } = parsed.body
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

type LoginUserRow = {
  id: number
  name: string
  password_hash: string
}

app.post('/api/auth/login', async (c) => {
  c.header('Cache-Control', 'no-store')
  if (!isAllowedOrigin(c)) {
    return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  }
  const contentType = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }
  const parsed = await readJsonObject(c)
  if ('error' in parsed) return parsed.error
  const { email, password } = parsed.body
  if (typeof email !== 'string' || typeof password !== 'string') {
    return error(c, 400, 'INVALID_INPUT', 'email and password must be strings')
  }
  // Email is normalized as at registration; the password is used exactly as
  // sent. Any other credential-shaped failure (unknown email, wrong
  // password, credential-less/sample account, malformed email) takes the
  // same unified 401 path below, so nothing about account existence leaks.
  const normalizedEmail = email.trim().toLowerCase()

  try {
    const now = new Date()
    const nowIso = now.toISOString()
    const nowMs = now.getTime()

    const subjects = await loginAttemptSubjects(c, normalizedEmail)
    const attempts = await fetchAttempts(c.env.DB, subjects)
    if (subjects.some((s) => isAttemptLocked(attempts.get(s.hash), nowMs))) {
      return error(c, 429, 'TOO_MANY_ATTEMPTS', 'Too many failed login attempts. Try again later.')
    }

    // Only rows that actually hold credentials can authenticate. On an old
    // database several case-variant rows may share this normalized email,
    // but they are credential-less, so they are excluded here (the dummy
    // verification below handles that case with identical cost).
    const user = await c.env.DB.prepare(
      'SELECT id, name, password_hash FROM users ' +
      'WHERE lower(email) = ? AND password_hash IS NOT NULL AND password_hash <> \'\' ORDER BY id LIMIT 1',
    ).bind(normalizedEmail).first<LoginUserRow>()

    let authenticated = false
    if (user) {
      authenticated = await verifyPassword(password, user.password_hash)
    } else {
      // Unknown email or only credential-less rows: pay the same Argon2id
      // verification cost against the dummy hash and discard the result.
      await verifyPassword(password, DUMMY_PASSWORD_HASH)
    }

    if (!user || !authenticated) {
      await recordLoginFailures(c.env.DB, subjects, nowIso)
      return error(c, 401, 'INVALID_CREDENTIALS', 'Invalid email or password')
    }

    // New opaque token (32 random bytes); only its SHA-256 digest is stored.
    // Absolute expiry is created_at + 8h; the 30-minute idle rule is applied
    // by T06 on last_used_at.
    const { token, tokenHash } = await createSessionToken()
    const expiresAt = new Date(nowMs + SESSION_ABSOLUTE_MS).toISOString()
    const statements: D1PreparedStatement[] = []
    // Rotation: a login carrying an existing session cookie revokes that
    // session in the same batch transaction that inserts the new one.
    const existingToken = readSessionToken(c)
    const existingHash = existingToken ? await hashSessionToken(existingToken) : null
    if (existingHash) {
      statements.push(c.env.DB.prepare(
        'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      ).bind(nowIso, existingHash))
    }
    statements.push(c.env.DB.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)',
    ).bind(tokenHash, user.id, nowIso, expiresAt, nowIso))
    // A successful login clears that email's failure counter (not the IP
    // counter, which also tracks spraying across accounts).
    statements.push(c.env.DB.prepare(
      'DELETE FROM login_attempts WHERE subject_hash = ?',
    ).bind(subjects[0].hash))
    await c.env.DB.batch(statements)

    setCookie(c, SESSION_COOKIE_NAME, token, {
      ...sessionCookieOptions(c),
      maxAge: SESSION_ABSOLUTE_MS / 1000,
    })
    return c.json({ user: { id: user.id, name: user.name, icon: '' } }, 200)
  } catch {
    // Deliberately no logging of request data, headers or exception details.
    return error(c, 500, 'INTERNAL_ERROR', 'Login failed')
  }
})

app.post('/api/auth/logout', async (c) => {
  c.header('Cache-Control', 'no-store')
  if (!isAllowedOrigin(c)) {
    return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  }
  const contentType = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }
  // Body is ignored, but the same size cap as the other cookie-changing
  // requests applies. Origin + JSON Content-Type are the CSRF defenses here.
  const read = await readBodyWithinLimit(c)
  if ('error' in read) return read.error

  try {
    const existing = readSessionToken(c)
    const tokenHash = existing ? await hashSessionToken(existing) : null
    if (tokenHash) {
      await c.env.DB.prepare(
        'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      ).bind(new Date().toISOString(), tokenHash).run()
    }
  } catch {
    return error(c, 500, 'INTERNAL_ERROR', 'Logout failed')
  }
  // Same cookie attributes as login set, so the browser drops exactly that
  // cookie. Replaying this request (already revoked / no cookie) stays 204.
  deleteCookie(c, SESSION_COOKIE_NAME, sessionCookieOptions(c))
  return c.body(null, 204)
})

// T06: current user. Read-only, so no Origin/CSRF guard. Every failure returns
// the same 401 body (missing, malformed, unknown, revoked and both expiries are
// indistinguishable) and no-store, on success and failure alike.
type SessionUserRow = { user_id: number }
type MeUserRow = { id: number; name: string }

// Validates the session cookie and refreshes last_used_at in one statement.
// Shared by GET /api/auth/me and authenticated write routes (T09).
async function authenticatedUserId(c: Ctx): Promise<number | null> {
  const token = readSessionToken(c)
  if (!token) return null
  const tokenHash = await hashSessionToken(token)
  if (!tokenHash) return null

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const idleCutoff = new Date(nowMs - SESSION_IDLE_MS).toISOString()

  // One statement at a single request time: revocation, absolute expiry and
  // idle expiry are checked against the stored row while last_used_at is
  // refreshed, so a session already expired at the boundary or concurrently
  // cannot be revived. max() stops a slower request with an older clock value
  // from moving last_used_at backwards.
  const session = await c.env.DB.prepare(
    'UPDATE sessions SET last_used_at = max(last_used_at, ?) ' +
    'WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND last_used_at > ? ' +
    'RETURNING user_id',
  ).bind(nowIso, tokenHash, nowIso, idleCutoff).first<SessionUserRow>()
  if (!session) return null

  const id = Number(session.user_id)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

async function currentUser(c: Ctx): Promise<Response> {
  c.header('Cache-Control', 'no-store')
  const unauthorized = () => error(c, 401, 'UNAUTHORIZED', 'Authentication required')

  const id = await authenticatedUserId(c)
  if (id === null) return unauthorized()

  const user = await c.env.DB.prepare('SELECT id, name FROM users WHERE id = ?')
    .bind(id).first<MeUserRow>()
  if (!user) return unauthorized()

  // The users table has no icon/profile columns yet; the existing empty-string
  // convention from register/login responses applies until those columns exist.
  return c.json({
    user: { id, userName: user.name, iconUrl: '', userProfile: '' },
  }, 200)
}

// Hono's default strict routing does not equate /api/auth/me and /api/auth/me/.
// The draft writes the trailing-slash form; register both explicitly so the
// shorthand implementation path and the draft path both work without relaxing
// strict routing for the rest of the API.
app.get('/api/auth/me', currentUser)
app.get('/api/auth/me/', currentUser)

app.get('/api/repositories', async (c) => {
  c.header('Cache-Control', 'no-store')
  const actorId = await authenticatedUserId(c)
  if (actorId === null) return error(c, 401, 'UNAUTHORIZED', 'Authentication required')

  const { results } = await c.env.DB.prepare(
    "SELECT id, name, COALESCE(description, '') AS description, updated_at AS updatedAt " +
    'FROM repositories WHERE owner_id = ? ORDER BY updated_at DESC, id DESC',
  ).bind(actorId).all()
  return c.json({ repositories: results })
})

type RepositoryViewRow = {
  id: number
  ownerId: number
  rootDirectoryId: number
  name: string
  description: string
  createdAt: string
  updatedAt: string
  roleId: number
  roleName: string
  priority: number
  view: number | null
}

// Read the default and assigned roles with the data they protect in one
// snapshot, then resolve view access (T10). Shared by detail and role list.
async function repositoryViewAccess(db: D1Database, id: number, actorId: number | null) {
  const { results } = await db.prepare(`
    SELECT r.id, r.owner_id AS ownerId, d.id AS rootDirectoryId, r.name,
           COALESCE(r.description, '') AS description, r.created_at AS createdAt,
           r.updated_at AS updatedAt, role.id AS roleId, role.name AS roleName,
           role.priority, rp.is_allowed AS view
    FROM repositories r
    JOIN directories d ON d.repository_id = r.id AND d.parent_id IS NULL
    JOIN roles role ON role.repository_id = r.id
    LEFT JOIN role_permissions rp ON rp.role_id = role.id
      AND rp.permission_id = (SELECT id FROM permissions WHERE key = 'view')
    WHERE r.id = ? AND (role.name = 'default' OR role.id IN (
      SELECT mr.role_id FROM members m JOIN member_roles mr ON mr.member_id = m.id
      WHERE m.repository_id = r.id AND m.user_id = ?
    ))
  `).bind(id, actorId).all<RepositoryViewRow>()
  const base = results.find(row => row.roleName === 'default')
  if (!base) return null
  const allowed = resolveRepositoryAccess(actorId, base.ownerId, {
    defaultRoleId: base.roleId,
    memberRoles: results.filter(row => row !== base).map(row => ({ id: row.roleId, priority: row.priority })),
    locations: [results.filter(row => row.view !== null).map(row => ({ roleId: row.roleId, isAllowed: row.view === 1 }))],
  })
  return { base, allowed }
}

app.get('/api/repositories/:repositoryId', async (c) => {
  c.header('Cache-Control', 'no-store')
  const notFound = () => error(c, 404, 'NOT_FOUND', 'Repository not found')
  const raw = c.req.param('repositoryId')
  const id = Number(raw)
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) return notFound()

  const actorId = await authenticatedUserId(c)
  const access = await repositoryViewAccess(c.env.DB, id, actorId)
  if (!access?.allowed) return notFound()

  const { base } = access
  const { rootDirectoryId, name, description, createdAt, updatedAt } = base
  return c.json({ repository: { id, rootDirectoryId, name, description, createdAt, updatedAt, isAllowed: base.view === 1 } })
})

// --- Repository creation (T09) ----------------------------------------------

const REPOSITORY_NAME_MAX_CHARS = 100
const REPOSITORY_DESCRIPTION_MAX_CHARS = 500

type RepositoryCreateRequestRow = {
  repository_id: number
  root_directory_id: number
  name: string
  description: string
  is_allowed: number
}

async function findRepositoryCreateRequest(
  db: D1Database,
  userId: number,
  idempotencyKey: string,
): Promise<RepositoryCreateRequestRow | null> {
  return db.prepare(
    'SELECT q.repository_id, q.name, q.description, q.is_allowed, d.id AS root_directory_id ' +
    'FROM repository_create_requests q ' +
    'JOIN directories d ON d.repository_id = q.repository_id AND d.parent_id IS NULL ' +
    'WHERE q.user_id = ? AND q.idempotency_key = ?',
  ).bind(userId, idempotencyKey).first<RepositoryCreateRequestRow>()
}

function repositoryCreateResponse(c: Ctx, row: RepositoryCreateRequestRow): Response {
  return c.json({
    id: row.repository_id,
    rootDirectoryId: row.root_directory_id,
    name: row.name,
    description: row.description,
  }, 201)
}

function replayRepositoryCreate(
  c: Ctx,
  row: RepositoryCreateRequestRow,
  name: string,
  description: string,
  isPublic: boolean,
): Response {
  if (row.name !== name || row.description !== description || Number(row.is_allowed) !== (isPublic ? 1 : 0)) {
    return error(c, 409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with different content')
  }
  return repositoryCreateResponse(c, row)
}

function repositoryFields(c: Ctx, { name, description, isAllowed }: Record<string, unknown>) {
  if (name !== undefined && (typeof name !== 'string' || !name.trim() ||
      charLength(name.trim()) > REPOSITORY_NAME_MAX_CHARS || CONTROL_CHARS_RE.test(name.trim()))) {
    return { error: error(c, 400, 'INVALID_INPUT', `name must be 1-${REPOSITORY_NAME_MAX_CHARS} characters`) }
  }
  if (description !== undefined && (typeof description !== 'string' ||
      charLength(description.trim()) > REPOSITORY_DESCRIPTION_MAX_CHARS)) {
    return { error: error(c, 400, 'INVALID_INPUT', `description must be ${REPOSITORY_DESCRIPTION_MAX_CHARS} characters or fewer`) }
  }
  if (isAllowed !== undefined && isAllowed !== null && typeof isAllowed !== 'boolean') {
    return { error: error(c, 400, 'INVALID_INPUT', 'isAllowed must be a boolean or null') }
  }
  return { name: name?.trim(), description: description?.trim(), isAllowed }
}

app.post('/api/repositories', async (c) => {
  if (!isAllowedOrigin(c)) {
    return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  }
  const contentType = c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }

  try {
    // The actor always comes from the session, never from the body.
    const actorId = await authenticatedUserId(c)
    if (actorId === null) {
      return error(c, 401, 'UNAUTHORIZED', 'Authentication required')
    }

    const keyHeader = c.req.header('Idempotency-Key')?.trim()
    if (!keyHeader || !UUID_RE.test(keyHeader)) {
      return error(c, 400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be a UUID')
    }
    const idempotencyKey = keyHeader.toLowerCase()

    const parsed = await readJsonObject(c)
    if ('error' in parsed) return parsed.error
    const fields = repositoryFields(c, parsed.body)
    if ('error' in fields) return fields.error
    if (fields.name === undefined) return error(c, 400, 'INVALID_INPUT', 'name is required')
    const { name: repoName, description: repoDescription = '' } = fields
    const isPublic = fields.isAllowed === true

    const db = c.env.DB
    const existing = await findRepositoryCreateRequest(db, actorId, idempotencyKey)
    if (existing) return replayRepositoryCreate(c, existing, repoName, repoDescription, isPublic)

    const requestScope = 'FROM repository_create_requests WHERE user_id = ? AND idempotency_key = ?'
    // One D1 batch = one transaction. The request insert directly after the
    // repository insert is the guard: a concurrent same-key request hits the
    // composite primary key and rolls the whole batch back. Every later
    // statement resolves its ids through that request row, so a failure
    // cannot leave a repository without its owner/default/GUEST/root rows.
    const statements: D1PreparedStatement[] = [
      db.prepare('INSERT INTO repositories (owner_id, name, description) VALUES (?, ?, ?)')
        .bind(actorId, repoName, repoDescription),
      db.prepare(
        'INSERT INTO repository_create_requests (user_id, idempotency_key, repository_id, name, description, is_allowed) ' +
        'SELECT ?, ?, last_insert_rowid(), ?, ?, ?',
      ).bind(actorId, idempotencyKey, repoName, repoDescription, isPublic ? 1 : 0),
      db.prepare(`INSERT INTO members (repository_id, user_id) SELECT repository_id, ? ${requestScope}`)
        .bind(actorId, actorId, idempotencyKey),
      db.prepare(`INSERT INTO roles (repository_id, name, priority) SELECT repository_id, 'owner', 1 ${requestScope}`)
        .bind(actorId, idempotencyKey),
      db.prepare(`INSERT INTO roles (repository_id, name, priority) SELECT repository_id, 'default', 0 ${requestScope}`)
        .bind(actorId, idempotencyKey),
      db.prepare(`INSERT INTO roles (repository_id, name, priority) SELECT repository_id, 'GUEST', 100 ${requestScope}`)
        .bind(actorId, idempotencyKey),
      db.prepare(
        'INSERT INTO member_roles (member_id, role_id) ' +
        'SELECT m.id, r.id FROM members m ' +
        'JOIN roles r ON r.repository_id = m.repository_id ' +
        'JOIN repository_create_requests q ON q.repository_id = m.repository_id ' +
        "WHERE q.user_id = ? AND q.idempotency_key = ? AND m.user_id = q.user_id AND r.name = 'owner'",
      ).bind(actorId, idempotencyKey),
      db.prepare(`INSERT INTO directories (repository_id, parent_id, name) SELECT repository_id, NULL, 'root' ${requestScope}`)
        .bind(actorId, idempotencyKey),
      db.prepare(
        'INSERT INTO role_permissions (role_id, permission_id, is_allowed) ' +
        'SELECT r.id, p.id, ? FROM roles r ' +
        'CROSS JOIN permissions p ' +
        'JOIN repository_create_requests q ON q.repository_id = r.repository_id ' +
        "WHERE q.user_id = ? AND q.idempotency_key = ? AND r.name = 'default' AND p.key = 'view'",
      ).bind(isPublic ? 1 : 0, actorId, idempotencyKey),
      // GUEST starts with an explicit deny; share-link work (T32) grants it.
      db.prepare(
        'INSERT INTO role_permissions (role_id, permission_id, is_allowed) ' +
        'SELECT r.id, p.id, 0 FROM roles r ' +
        'CROSS JOIN permissions p ' +
        'JOIN repository_create_requests q ON q.repository_id = r.repository_id ' +
        "WHERE q.user_id = ? AND q.idempotency_key = ? AND r.name = 'GUEST' AND p.key = 'view'",
      ).bind(actorId, idempotencyKey),
    ]

    try {
      await db.batch(statements)
    } catch {
      // A lost same-key race is re-read as replay (same content) or 409.
      const raced = await findRepositoryCreateRequest(db, actorId, idempotencyKey)
      if (raced) return replayRepositoryCreate(c, raced, repoName, repoDescription, isPublic)
      return error(c, 500, 'INTERNAL_ERROR', 'Repository creation failed')
    }

    const created = await findRepositoryCreateRequest(db, actorId, idempotencyKey)
    if (!created) return error(c, 500, 'INTERNAL_ERROR', 'Repository creation failed')
    return repositoryCreateResponse(c, created)
  } catch {
    return error(c, 500, 'INTERNAL_ERROR', 'Repository creation failed')
  }
})

app.patch('/api/repositories/:repositoryId', async (c) => {
  if (!isAllowedOrigin(c)) return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }
  const actorId = await authenticatedUserId(c)
  if (actorId === null) return error(c, 401, 'UNAUTHORIZED', 'Authentication required')
  const raw = c.req.param('repositoryId')
  const id = Number(raw)
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) return c.notFound()

  const parsed = await readJsonObject(c)
  if ('error' in parsed) return parsed.error
  const fields = repositoryFields(c, parsed.body)
  if ('error' in fields) return fields.error
  const { name, description, isAllowed } = fields
  if (name === undefined && description === undefined && isAllowed === undefined) {
    return error(c, 400, 'INVALID_INPUT', 'At least one setting is required')
  }

  const db = c.env.DB
  // Both writes check ownership in the same transaction, including after a transfer.
  const statements = [db.prepare(`
    UPDATE repositories SET name = COALESCE(?, name), description = COALESCE(?, description),
      updated_at = ? WHERE id = ? AND owner_id = ?
  `).bind(name ?? null, description ?? null, new Date().toISOString(), id, actorId)]
  if (isAllowed !== undefined) {
    statements.push(db.prepare(`
      INSERT INTO role_permissions (role_id, permission_id, is_allowed)
      SELECT (SELECT id FROM roles WHERE repository_id = r.id AND name = 'default'),
             (SELECT id FROM permissions WHERE key = 'view'), ?
      FROM repositories r WHERE r.id = ? AND r.owner_id = ?
      ON CONFLICT(role_id, permission_id) DO UPDATE SET is_allowed = excluded.is_allowed
    `).bind(isAllowed === true ? 1 : 0, id, actorId))
  }
  try {
    const [updated] = await db.batch(statements)
    if (!updated.meta.changes) return c.notFound()
    return c.body(null, 204)
  } catch {
    return error(c, 500, 'INTERNAL_ERROR', 'Repository update failed')
  }
})

// --- Roles (T18b) -----------------------------------------------------------

const ROLE_NAME_MAX_CHARS = 64

type RoleRow = { id: number; name: string; priority: number }

function roleFields(c: Ctx, { name, priority }: Record<string, unknown>) {
  if (name !== undefined && (typeof name !== 'string' || !name.trim() ||
      charLength(name.trim()) > ROLE_NAME_MAX_CHARS || CONTROL_CHARS_RE.test(name.trim()))) {
    return { error: error(c, 400, 'INVALID_INPUT', `name must be 1-${ROLE_NAME_MAX_CHARS} characters`) }
  }
  if (priority !== undefined && (typeof priority !== 'number' || !Number.isSafeInteger(priority) || priority < 0)) {
    return { error: error(c, 400, 'INVALID_INPUT', 'priority must be a non-negative integer') }
  }
  return { name: name?.trim(), priority }
}

function roleConflict(c: Ctx, rows: { name: string; priority: number }[], name?: string, priority?: number) {
  if (priority !== undefined && rows.some(row => row.priority === priority)) {
    return error(c, 409, 'ROLE_PRIORITY_TAKEN', 'A role with this priority already exists in the repository')
  }
  if (name !== undefined && rows.some(row => row.name === name)) {
    return error(c, 409, 'ROLE_NAME_TAKEN', 'A role with this name already exists in the repository')
  }
  return error(c, 500, 'INTERNAL_ERROR', 'Role update failed')
}

// Management is owner-only for now; later permission rows can extend it.
async function isRepositoryOwner(db: D1Database, repositoryId: number, actorId: number): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 FROM repositories WHERE id = ? AND owner_id = ?')
    .bind(repositoryId, actorId).first())
}

app.get('/api/repositories/:repositoryId/roles', async (c) => {
  c.header('Cache-Control', 'no-store')
  const notFound = () => error(c, 404, 'NOT_FOUND', 'Repository not found')
  const raw = c.req.param('repositoryId')
  const id = Number(raw)
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) return notFound()

  const actorId = await authenticatedUserId(c)
  if (actorId === null) return error(c, 401, 'UNAUTHORIZED', 'Authentication required')
  const access = await repositoryViewAccess(c.env.DB, id, actorId)
  if (!access?.allowed) return notFound()

  const { results } = await c.env.DB.prepare(
    'SELECT id, name, priority FROM roles WHERE repository_id = ? ORDER BY priority, id',
  ).bind(id).all<RoleRow>()
  return c.json({ roles: results })
})

app.post('/api/repositories/:repositoryId/roles', async (c) => {
  if (!isAllowedOrigin(c)) return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }
  const actorId = await authenticatedUserId(c)
  if (actorId === null) return error(c, 401, 'UNAUTHORIZED', 'Authentication required')
  const raw = c.req.param('repositoryId')
  const id = Number(raw)
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) return c.notFound()

  const parsed = await readJsonObject(c)
  if ('error' in parsed) return parsed.error
  const fields = roleFields(c, parsed.body)
  if ('error' in fields) return fields.error
  const { name, priority } = fields
  if (name === undefined || priority === undefined) {
    return error(c, 400, 'INVALID_INPUT', 'name and priority are required')
  }

  const db = c.env.DB
  try {
    // The owner check and the insert are one statement, so a transfer between
    // them cannot let a former owner add a role.
    const created = await db.prepare(
      'INSERT INTO roles (repository_id, name, priority) ' +
      'SELECT id, ?, ? FROM repositories WHERE id = ? AND owner_id = ? ' +
      'RETURNING id, name, priority',
    ).bind(name, priority, id, actorId).first<RoleRow>()
    if (!created) return error(c, 404, 'NOT_FOUND', 'Repository not found')
    return c.json({ role: created }, 201)
  } catch {
    const { results } = await db.prepare(
      'SELECT name, priority FROM roles WHERE repository_id = ? AND (name = ? OR priority = ?)',
    ).bind(id, name, priority).all<{ name: string; priority: number }>()
    return roleConflict(c, results, name, priority)
  }
})

app.patch('/api/repositories/:repositoryId/roles/:roleId', async (c) => {
  if (!isAllowedOrigin(c)) return error(c, 403, 'ORIGIN_NOT_ALLOWED', 'Origin is not allowed')
  if (c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return error(c, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json')
  }
  const actorId = await authenticatedUserId(c)
  if (actorId === null) return error(c, 401, 'UNAUTHORIZED', 'Authentication required')
  const notFound = () => error(c, 404, 'NOT_FOUND', 'Repository or role not found')
  const rawRepo = c.req.param('repositoryId')
  const id = Number(rawRepo)
  const rawRole = c.req.param('roleId')
  const roleId = Number(rawRole)
  if (!/^[1-9][0-9]*$/.test(rawRepo) || !Number.isSafeInteger(id) ||
      !/^[1-9][0-9]*$/.test(rawRole) || !Number.isSafeInteger(roleId)) return notFound()

  const parsed = await readJsonObject(c)
  if ('error' in parsed) return parsed.error
  const fields = roleFields(c, parsed.body)
  if ('error' in fields) return fields.error
  const { name, priority } = fields
  if (name === undefined && priority === undefined) {
    return error(c, 400, 'INVALID_INPUT', 'At least one of name or priority is required')
  }

  const db = c.env.DB
  // Check ownership before role existence so a non-owner cannot probe role IDs.
  if (!(await isRepositoryOwner(db, id, actorId))) return notFound()
  const target = await db.prepare('SELECT id, name FROM roles WHERE id = ? AND repository_id = ?')
    .bind(roleId, id).first<{ id: number; name: string }>()
  if (!target) return notFound()
  // owner/default are system roles; protection and deletion are T19's scope.
  if (target.name === 'owner' || target.name === 'default') {
    return error(c, 409, 'PROTECTED_ROLE', 'System roles cannot be changed')
  }

  try {
    const updated = await db.prepare(
      'UPDATE roles SET name = COALESCE(?, name), priority = COALESCE(?, priority), updated_at = ? ' +
      'WHERE id = ? AND repository_id = ?',
    ).bind(name ?? null, priority ?? null, new Date().toISOString(), roleId, id).run()
    if (!updated.meta.changes) return notFound()
    return c.body(null, 204)
  } catch {
    const { results } = await db.prepare(
      'SELECT name, priority FROM roles WHERE repository_id = ? AND id <> ? AND (name = ? OR priority = ?)',
    ).bind(id, roleId, name ?? '', priority ?? -1).all<{ name: string; priority: number }>()
    return roleConflict(c, results, name, priority)
  }
})

app.notFound((c) => {
  return c.json({ error: { code: 'NOT_FOUND', message: 'Not found' } }, 404)
})

export default app
