// Isolated API check: migrations + Worker run only against fresh temp dirs.
// Local state (apps/api/.wrangler/state), remote, and .env values are untouched.
// Test credentials are never printed: failures show check names/status only,
// and DB rows (including password hashes) are parsed in memory, never logged.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(root, 'apps/api');
const wrangler = path.join(apiDir, 'node_modules/.bin/wrangler');
const START_TIMEOUT_MS = 30000;
const REQ_TIMEOUT_MS = 30000;
const ORIGIN_LOCAL = 'http://127.0.0.1:3000';
const ORIGIN_LOCALHOST = 'http://localhost:3000';
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
let worker = null; // { child, gone }
const tmps = new Set();
let signalExitCode = 0;

function record(name, ok, detail = '') {
  if (ok) console.log(`ok ${name}`);
  else { failures += 1; console.error(`FAIL ${name}${detail ? ` (${detail})` : ''}`); }
}

// --- HTTP helper (raw http so Origin/Content-Type are fully controlled) ----
function request(base, { method = 'GET', path: p, headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const h = { ...headers };
    if (payload && h['Content-Length'] === undefined) h['Content-Length'] = String(payload.length);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: p, method, headers: h },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* non-JSON */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(REQ_TIMEOUT_MS, () => req.destroy(new Error('request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

// options: { key, origin, contentType, rawBody, omitKey, omitOrigin }
async function register(base, bodyObj, opts = {}) {
  const headers = {};
  const origin = 'origin' in opts ? opts.origin : ORIGIN_LOCAL;
  if (origin !== null) headers.Origin = origin;
  headers['Content-Type'] = opts.contentType ?? 'application/json';
  if (!opts.omitKey) headers['Idempotency-Key'] = opts.key ?? randomUUID();
  const body = opts.rawBody ?? JSON.stringify(bodyObj);
  return request(base, { method: 'POST', path: '/api/auth/register', headers, body });
}

function expectRegister(name, res, status, code) {
  let ok = res.status === status;
  if (code !== undefined) ok = ok && res.json?.error?.code === code;
  record(name, ok, `expected ${status}${code ? `/${code}` : ''}, got ${res.status}`);
  return res;
}

// options: { origin, contentType, rawBody, cookie, ip } (contentType: null omits it)
async function login(base, bodyObj, opts = {}) {
  const headers = {};
  const origin = 'origin' in opts ? opts.origin : ORIGIN_LOCAL;
  if (origin !== null) headers.Origin = origin;
  const contentType = 'contentType' in opts ? opts.contentType : 'application/json';
  if (contentType !== null) headers['Content-Type'] = contentType;
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.ip) headers['CF-Connecting-IP'] = opts.ip;
  const body = opts.rawBody ?? JSON.stringify(bodyObj);
  return request(base, { method: 'POST', path: '/api/auth/login', headers, body });
}

async function logout(base, opts = {}) {
  const headers = {};
  const origin = 'origin' in opts ? opts.origin : ORIGIN_LOCAL;
  if (origin !== null) headers.Origin = origin;
  const contentType = 'contentType' in opts ? opts.contentType : 'application/json';
  if (contentType !== null) headers['Content-Type'] = contentType;
  if (opts.cookie) headers.Cookie = opts.cookie;
  const body = opts.rawBody ?? '{}';
  return request(base, { method: 'POST', path: '/api/auth/logout', headers, body });
}

function setCookieList(res) {
  const sc = res.headers['set-cookie'];
  if (!sc) return [];
  return Array.isArray(sc) ? sc : [sc];
}

// Cookie values are credentials: parsed in memory, never printed on failure.
function cookiePairOf(res) {
  return (setCookieList(res)[0] ?? '').split(';')[0];
}
function cookieValueOf(pair) {
  const i = pair.indexOf('=');
  return i < 0 ? '' : pair.slice(i + 1);
}
function cookieAttrsOf(res) {
  return (setCookieList(res)[0] ?? '').split(';').slice(1).map((a) => a.trim());
}
function hasAttr(attrs, name) {
  return attrs.some((a) => a === name || a.startsWith(`${name}=`));
}
const sha256HexOfToken = (tok) => createHash('sha256').update(Buffer.from(tok, 'base64url')).digest('hex');
const sha256HexOfText = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// --- Worker lifecycle --------------------------------------------------------
function killGroup(child, sig) {
  if (!child?.pid) return false;
  try { process.kill(-child.pid, sig); return true; } catch { return false; }
}

async function stopWorker() {
  if (!worker?.child?.pid) { worker = null; return; }
  const w = worker; worker = null;
  killGroup(w.child, 'SIGTERM');
  await Promise.race([w.gone, delay(5000)]);
  if (killGroup(w.child, 'SIGKILL')) await Promise.race([w.gone, delay(3000)]);
}

async function cleanup() {
  await stopWorker();
  for (const tmp of [...tmps]) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    tmps.delete(tmp);
  }
}

process.on('exit', () => {
  if (worker) killGroup(worker.child, 'SIGTERM');
  for (const tmp of tmps) rmSync(tmp, { recursive: true, force: true });
});
function onSignal(sig) {
  signalExitCode = sig === 'SIGINT' ? 130 : 143;
  cleanup().finally(() => process.exit(signalExitCode));
}
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

async function startWorker(persistDir, extraArgs = []) {
  const child = spawn(
    wrangler,
    ['dev', '--local', '--persist-to', persistDir, '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0', ...extraArgs],
    { cwd: apiDir, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  const gone = new Promise((resolve) => {
    child.once('error', (err) => resolve({ error: err }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  worker = { child, gone };
  return new Promise((resolve, reject) => {
    let out = '';
    let settled = false;
    const onData = (chunk) => {
      out = (out + chunk.toString()).slice(-8192);
      const m = out.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
      if (m) done(null, m[1]);
    };
    const done = (err, url) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.stdout.resume(); child.stderr.resume();
      if (err) reject(err); else resolve(url);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    gone.then((info) => done(new Error(`wrangler exited before ready (code=${info.code}, signal=${info.signal})`)));
    const timer = setTimeout(() => done(new Error('wrangler not ready within timeout')), START_TIMEOUT_MS);
  });
}

function runWrangler(args, timeoutMs = 120000) {
  const r = spawnSync(wrangler, args, { cwd: apiDir, encoding: 'utf8', timeout: timeoutMs });
  if (r.error) throw new Error(`wrangler spawn failed: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`wrangler failed (status ${r.status}): ${((r.stdout ?? '') + (r.stderr ?? '')).slice(-2000)}`);
  }
  return r;
}

function d1Rows(persistDir, sql) {
  const r = runWrangler(
    ['d1', 'execute', 'allshare-db', '--local', '--persist-to', persistDir, '--json', '--command', sql],
  );
  let parsed;
  try { parsed = JSON.parse(r.stdout); } catch {
    const i = r.stdout.indexOf('[');
    if (i < 0) throw new Error('d1 --json output was not JSON');
    parsed = JSON.parse(r.stdout.slice(i));
  }
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  return first.results ?? [];
}

// --- Test data (fictional test credentials; never printed) -------------------
const PW = {
  carol: 'carol-test-password-01',
  carolAlt: 'carol-alt-password-02',
  daveSpaced: '  dave spaced password  ',
  daveTrimmed: 'dave spaced password',
  eve: 'eve-test-password-03',
  frank: 'frank-test-password-04',
  hank: 'hank-test-password-05',
  grace: 'grace-test-password-06',
  ivan: 'ivan-test-password-07',
  prod: 'prod-test-password-08',
  login: 'login-test-password-09',
  me: 'me-test-password-10',
  other: 'other-test-password-11',
  idle: 'idle-test-password-12',
  abs: 'abs-test-password-13',
  repoOwner: 'repo-owner-password-14',
  repoOther: 'repo-other-password-15',
  wrong: 'wrong-test-password-99',
};
const ALL_PASSWORDS = Object.values(PW);

async function phaseFresh() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-test-'));
  tmps.add(tmp);
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  console.log('ok migrations applied (fresh)');
  const base = await startWorker(tmp);
  console.log('ok worker ready (fresh)');

  // Root + 404 contract
  let res = await request(base, { path: '/' });
  record('GET /', res.status === 200 && res.json?.message === 'Hello from Hono + Cloudflare Workers!');
  res = await request(base, { path: '/__no_such_route__' });
  record('GET unknown route -> 404', res.status === 404);

  // Removed unauthenticated sample routes (all methods/paths under them)
  for (const [name, method, p] of [
    ['GET /api/users removed', 'GET', '/api/users'],
    ['GET /api/shares removed', 'GET', '/api/shares'],
    ['GET /api/files removed', 'GET', '/api/files'],
    ['GET /api/files/:key removed', 'GET', '/api/files/some-key'],
    ['POST /api/files/:key removed', 'POST', '/api/files/some-key'],
    ['DELETE /api/files/:key removed', 'DELETE', '/api/files/some-key'],
    ['POST /api/users removed', 'POST', '/api/users'],
  ]) {
    const r = await request(base, { method, path: p, body: method === 'GET' ? null : 'x' });
    record(name, r.status === 404, `got ${r.status}`);
  }

  const carolBody = { user: 'Carol Test', email: 'Carol@Example.com', password: PW.carol, checkPassword: PW.carol };
  const carolKey = randomUUID();

  // Origin enforcement (raw http: header control is exact)
  expectRegister('register evil Origin -> 403',
    await register(base, carolBody, { key: carolKey, origin: 'https://evil.example.com' }), 403);
  expectRegister('register suffix-trick Origin -> 403',
    await register(base, carolBody, { key: carolKey, origin: 'http://127.0.0.1:3000.evil.example' }), 403);
  expectRegister('register missing Origin -> 403',
    await register(base, carolBody, { key: carolKey, origin: null }), 403);
  // Origin must match a configured canonical string exactly (no URL extraction)
  expectRegister('register Origin with path -> 403',
    await register(base, carolBody, { key: carolKey, origin: 'http://127.0.0.1:3000/path' }), 403);
  expectRegister('register Origin with credentials -> 403',
    await register(base, carolBody, { key: carolKey, origin: 'http://user:pass@127.0.0.1:3000' }), 403);
  expectRegister('register Origin with trailing slash -> 403',
    await register(base, carolBody, { key: carolKey, origin: 'http://127.0.0.1:3000/' }), 403);

  // Content-Type / size / JSON shape
  expectRegister('register text/plain -> 415',
    await register(base, carolBody, { key: randomUUID(), contentType: 'text/plain' }), 415);
  expectRegister('register oversized body -> 413',
    await register(base, null, { rawBody: JSON.stringify({ ...carolBody, pad: 'x'.repeat(9000) }) }), 413);
  expectRegister('register malformed JSON -> 400',
    await register(base, null, { rawBody: '{not json' }), 400);

  // Idempotency-Key requirements
  expectRegister('register missing Idempotency-Key -> 400',
    await register(base, carolBody, { omitKey: true }), 400);
  expectRegister('register malformed Idempotency-Key -> 400',
    await register(base, carolBody, { key: 'not-a-uuid' }), 400);

  // Field validation
  const invalid = [
    ['short password (14) -> 400', { ...carolBody, password: 'a'.repeat(14), checkPassword: 'a'.repeat(14) }],
    ['long password (129) -> 400', { ...carolBody, password: 'a'.repeat(129), checkPassword: 'a'.repeat(129) }],
    ['password mismatch -> 400', { ...carolBody, checkPassword: PW.carolAlt }],
    ['invalid email -> 400', { ...carolBody, email: 'not-an-email' }],
    ['blank name -> 400', { ...carolBody, user: '   ' }],
    ['long name (65) -> 400', { ...carolBody, user: 'n'.repeat(65) }],
    ['missing checkPassword -> 400', { user: carolBody.user, email: carolBody.email, password: PW.carol }],
  ];
  for (const [name, body] of invalid) {
    expectRegister(name, await register(base, body), 400);
  }

  // Successful registration (mixed-case email is normalized)
  res = await register(base, carolBody, { key: carolKey });
  expectRegister('register Carol -> 201', res, 201);
  const carolId = res.json?.user?.id;
  record('register response shape (integer id/name/icon, no cookie, no password)',
    Number.isInteger(carolId) && carolId > 0 &&
    res.json?.user?.name === 'Carol Test' &&
    typeof res.json?.user?.icon === 'string' &&
    !res.headers['set-cookie'] &&
    !res.text.includes(PW.carol));

  // Idempotent replay: same key + same body -> same success
  res = await register(base, carolBody, { key: carolKey });
  expectRegister('register Carol replay same key -> 201', res, 201);
  record('replay returns same user id', res.json?.user?.id === carolId);
  res = await register(base, carolBody, { key: carolKey.toUpperCase() });
  record('replay with uppercase UUID key -> 201 same id',
    res.status === 201 && res.json?.user?.id === carolId, `got ${res.status}`);

  // Same key, different content -> 409
  expectRegister('same key different password -> 409',
    await register(base, { ...carolBody, password: PW.carolAlt, checkPassword: PW.carolAlt }, { key: carolKey }),
    409, 'IDEMPOTENCY_KEY_REUSED');
  expectRegister('same key different name -> 409',
    await register(base, { ...carolBody, user: 'Carol Other' }, { key: carolKey }),
    409, 'IDEMPOTENCY_KEY_REUSED');

  // Duplicate email, different key, case-variant -> 409
  expectRegister('duplicate email different key uppercase -> 409',
    await register(base, { ...carolBody, email: 'CAROL@EXAMPLE.COM', password: PW.carolAlt, checkPassword: PW.carolAlt }),
    409, 'EMAIL_ALREADY_REGISTERED');

  // Seeded/sample emails cannot be taken over (password_hash stays NULL, DB-verified later)
  expectRegister('seeded alice@example.com -> 409',
    await register(base, { user: 'Alice New', email: 'alice@example.com', password: PW.carolAlt, checkPassword: PW.carolAlt }),
    409, 'EMAIL_ALREADY_REGISTERED');
  expectRegister('seeded ALICE@EXAMPLE.COM uppercase -> 409',
    await register(base, { user: 'Alice New', email: 'ALICE@EXAMPLE.COM', password: PW.carolAlt, checkPassword: PW.carolAlt }),
    409, 'EMAIL_ALREADY_REGISTERED');

  // Password is never trimmed: spaced password registers, trimmed variant conflicts on replay
  const daveKey = randomUUID();
  const daveBody = { user: 'Dave Test', email: 'dave@example.com', password: PW.daveSpaced, checkPassword: PW.daveSpaced };
  expectRegister('register spaced password -> 201', await register(base, daveBody, { key: daveKey }), 201);
  expectRegister('same key trimmed password -> 409',
    await register(base, { ...daveBody, password: PW.daveTrimmed, checkPassword: PW.daveTrimmed }, { key: daveKey }),
    409, 'IDEMPOTENCY_KEY_REUSED');

  // localhost:3000 is the other local default origin
  expectRegister('register Eve via localhost origin -> 201',
    await register(base, { user: 'Eve Test', email: 'eve@example.com', password: PW.eve, checkPassword: PW.eve }, { origin: ORIGIN_LOCALHOST }),
    201);

  // Concurrent same key + same body: both succeed with the same id, one row
  const hankKey = randomUUID();
  const hankBody = { user: 'Hank Test', email: 'hank@example.com', password: PW.hank, checkPassword: PW.hank };
  const [h1, h2] = await Promise.all([
    register(base, hankBody, { key: hankKey }),
    register(base, hankBody, { key: hankKey }),
  ]);
  record('concurrent same-key registrations both 201 same id',
    h1.status === 201 && h2.status === 201 && h1.json?.user?.id === h2.json?.user?.id && Number.isInteger(h1.json?.user?.id),
    `got ${h1.status}/${h2.status}`);

  // Concurrent different keys, same email: exactly one wins
  const frankBody = { user: 'Frank Test', email: 'frank@example.com', password: PW.frank, checkPassword: PW.frank };
  const [f1, f2] = await Promise.all([register(base, frankBody), register(base, frankBody)]);
  const frankStatuses = [f1.status, f2.status].sort((a, b) => a - b);
  record('concurrent duplicate-email registrations -> one 201, one 409',
    frankStatuses[0] === 201 && frankStatuses[1] === 409, `got ${frankStatuses.join('/')}`);

  // Concurrent same key + different content: one wins, the loser must leave
  // no orphan user behind (its email can register afterwards with a new key).
  const ivanKey = randomUUID();
  const ivanA = { user: 'Ivan One', email: 'ivan-one@example.com', password: PW.ivan, checkPassword: PW.ivan };
  const ivanB = { user: 'Ivan Two', email: 'ivan-two@example.com', password: PW.ivan, checkPassword: PW.ivan };
  const [i1, i2] = await Promise.all([
    register(base, ivanA, { key: ivanKey }),
    register(base, ivanB, { key: ivanKey }),
  ]);
  const ivanStatuses = [i1.status, i2.status].sort((a, b) => a - b);
  record('concurrent same-key different-content -> one 201, one 409',
    ivanStatuses[0] === 201 && ivanStatuses[1] === 409, `got ${ivanStatuses.join('/')}`);
  const ivanWinner = i1.status === 201 ? i1 : i2;
  const ivanLoserBody = ivanWinner.json?.user?.name === 'Ivan One' ? ivanB : ivanA;
  expectRegister('loser email of same-key race registers with new key (no orphan) -> 201',
    await register(base, ivanLoserBody), 201);

  await stopWorker();

  // --- DB assertions (rows parsed in memory; hashes/plaintexts never printed) ---
  const users = d1Rows(tmp, 'SELECT id, name, email, password_hash FROM users ORDER BY id');
  const byEmail = new Map(users.map((u) => [u.email, u]));
  const created = ['carol@example.com', 'dave@example.com', 'eve@example.com', 'frank@example.com', 'hank@example.com', 'ivan-one@example.com', 'ivan-two@example.com'];
  record('DB: normalized emails stored once each',
    created.every((e) => byEmail.has(e)) &&
    users.filter((u) => created.includes(u.email)).length === created.length);
  record('DB: seeded Alice/Bob kept without credentials',
    byEmail.get('alice@example.com')?.password_hash == null &&
    byEmail.get('bob@example.com')?.password_hash == null);
  const hashRe = /^argon2id\$v=19\$m=19456,t=2,p=1\$[0-9a-f]{32}\$[0-9a-f]{64}$/;
  const createdRows = created.map((e) => byEmail.get(e)).filter(Boolean);
  record('DB: Argon2id hash format (params/salt16/hash32)',
    createdRows.length === created.length && createdRows.every((u) => hashRe.test(u.password_hash ?? '')));
  const salts = createdRows.map((u) => (u.password_hash ?? '').split('$')[3]);
  const hashes = createdRows.map((u) => (u.password_hash ?? '').split('$')[4]);
  record('DB: salts all distinct', new Set(salts).size === salts.length && salts.every(Boolean));
  record('DB: hashes all distinct', new Set(hashes).size === hashes.length && hashes.every(Boolean));
  const usersJson = JSON.stringify(users);
  record('DB: no plaintext password in users rows', ALL_PASSWORDS.every((p) => !usersJson.includes(p)));

  const reqs = d1Rows(tmp, 'SELECT user_id, name_snapshot, email_normalized FROM registration_requests');
  record('DB: one idempotency record per created user',
    reqs.length === created.length &&
    new Set(reqs.map((r) => r.user_id)).size === reqs.length &&
    reqs.every((r) => r.email_normalized === r.email_normalized.toLowerCase()));
  record('DB: name snapshots match registered names',
    reqs.some((r) => r.name_snapshot === 'Carol Test' && r.email_normalized === 'carol@example.com') &&
    reqs.some((r) => r.name_snapshot === 'Dave Test' && r.email_normalized === 'dave@example.com'));
  const reqsJson = JSON.stringify(reqs);
  record('DB: no plaintext password in idempotency rows', ALL_PASSWORDS.every((p) => !reqsJson.includes(p)));

  const shares = d1Rows(tmp, 'SELECT COUNT(*) AS n FROM shares');
  record('DB: seeded shares preserved', shares[0]?.n === 2);

  const sessCols = d1Rows(tmp, "SELECT name FROM pragma_table_info('sessions')");
  const colNames = sessCols.map((c) => c.name);
  record('DB: sessions table has only the T05/T06 columns',
    ['token_hash', 'user_id', 'created_at', 'expires_at', 'last_used_at', 'revoked_at'].every((c) => colNames.includes(c)) &&
    colNames.length === 6, `columns=${colNames.join(',')}`);
  const sessFks = d1Rows(tmp, "SELECT \"table\" AS tbl FROM pragma_foreign_key_list('sessions')");
  record('DB: sessions.user_id references users', sessFks.some((f) => f.tbl === 'users'));
  const sessCount = d1Rows(tmp, 'SELECT COUNT(*) AS n FROM sessions');
  record('DB: registration created no session rows', sessCount[0]?.n === 0);
  const userCols = d1Rows(tmp, "SELECT name FROM pragma_table_info('users')").map((c) => c.name);
  record('DB: users.password_hash column added', userCols.includes('password_hash'));
  const emailIdx = d1Rows(tmp, "SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_users_email_normalized'");
  record('DB: email lookup index is non-unique (legacy case-variants allowed to exist)',
    emailIdx.length === 1 && !/unique/i.test(emailIdx[0]?.sql ?? ''));
}

async function phaseLoginLogout() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-login-'));
  tmps.add(tmp);
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  console.log('ok migrations applied (login)');
  let base = await startWorker(tmp);
  console.log('ok worker ready (login)');

  const loginUserBody = { user: 'Login Test', email: 'Login@Example.com', password: PW.login, checkPassword: PW.login };
  let res = await register(base, loginUserBody);
  expectRegister('login phase: register Login Test -> 201', res, 201);
  const loginUserId = res.json?.user?.id;
  record('login phase: registered id is a positive integer', Number.isInteger(loginUserId) && loginUserId > 0);

  // Undefined methods stay undefined (no /me in T05 either).
  res = await request(base, { path: '/api/auth/login' });
  record('GET /api/auth/login -> 404', res.status === 404, `got ${res.status}`);
  res = await request(base, { path: '/api/auth/logout' });
  record('GET /api/auth/logout -> 404', res.status === 404, `got ${res.status}`);
  res = await request(base, { path: '/api/auth/me' });
  record('GET /api/auth/me unauthenticated -> 401', res.status === 401, `got ${res.status}`);

  const creds = { email: 'login@example.com', password: PW.login };

  // Same Origin/JSON restrictions as registration (login changes a cookie).
  res = await login(base, creds, { origin: 'https://evil.example.com' });
  record('login evil Origin -> 403, no cookie', res.status === 403 && setCookieList(res).length === 0, `got ${res.status}`);
  res = await login(base, creds, { origin: null });
  record('login missing Origin -> 403', res.status === 403, `got ${res.status}`);
  res = await login(base, creds, { contentType: 'text/plain' });
  record('login text/plain -> 415', res.status === 415, `got ${res.status}`);
  res = await login(base, null, { rawBody: '{not json' });
  record('login malformed JSON -> 400', res.status === 400, `got ${res.status}`);
  res = await login(base, { email: 'login@example.com' });
  record('login missing password -> 400', res.status === 400, `got ${res.status}`);

  // Credential failures are unified: unknown email, wrong password and the
  // credential-less sample account all return the identical 401 body.
  const unknownRes = await login(base, { email: 'nobody@example.com', password: PW.wrong });
  record('login unknown email -> 401 INVALID_CREDENTIALS, no cookie',
    unknownRes.status === 401 && unknownRes.json?.error?.code === 'INVALID_CREDENTIALS' && setCookieList(unknownRes).length === 0,
    `got ${unknownRes.status}`);
  const credFailBody = JSON.stringify(unknownRes.json);
  const wrongRes = await login(base, { email: 'login@example.com', password: PW.wrong });
  record('login wrong password -> identical 401 body',
    wrongRes.status === 401 && JSON.stringify(wrongRes.json) === credFailBody && setCookieList(wrongRes).length === 0,
    `got ${wrongRes.status}`);
  const sampleRes = await login(base, { email: 'alice@example.com', password: PW.wrong });
  record('login sample account (no password_hash) -> identical 401 body',
    sampleRes.status === 401 && JSON.stringify(sampleRes.json) === credFailBody,
    `got ${sampleRes.status}`);
  const sampleUpperRes = await login(base, { email: 'ALICE@EXAMPLE.COM', password: PW.wrong });
  record('login sample account uppercase email -> identical 401 body',
    sampleUpperRes.status === 401 && JSON.stringify(sampleUpperRes.json) === credFailBody,
    `got ${sampleUpperRes.status}`);

  // Successful login (loopback HTTP dev profile): plain cookie name, not Secure.
  res = await login(base, { email: 'LOGIN@EXAMPLE.COM', password: PW.login });
  record('login success -> 200', res.status === 200, `got ${res.status}`);
  record('login success response shape (id/name/icon only)',
    res.json?.user?.id === loginUserId &&
    res.json?.user?.name === 'Login Test' &&
    res.json?.user?.icon === '' &&
    Object.keys(res.json?.user ?? {}).sort().join(',') === 'icon,id,name' &&
    !res.text.includes(PW.login) && !res.text.includes('login@example.com'));
  record('login success Cache-Control no-store', (res.headers['cache-control'] ?? '').includes('no-store'));
  const pairA = cookiePairOf(res);
  const tokenA = cookieValueOf(pairA);
  const attrsA = cookieAttrsOf(res);
  record('login cookie (loopback HTTP): plain name, HttpOnly, SameSite=Lax, Path=/, no Secure/Domain, Max-Age=28800',
    setCookieList(res).length === 1 &&
    pairA.startsWith('allshare-session=') && !pairA.startsWith('__Host-') &&
    hasAttr(attrsA, 'HttpOnly') && hasAttr(attrsA, 'SameSite') && attrsA.includes('SameSite=Lax') &&
    attrsA.includes('Path=/') && !hasAttr(attrsA, 'Secure') && !hasAttr(attrsA, 'Domain') &&
    attrsA.includes('Max-Age=28800'));
  record('login token is base64url of 32 random bytes',
    /^[A-Za-z0-9_-]{43}$/.test(tokenA) && Buffer.from(tokenA, 'base64url').length === 32);

  // Rotation: logging in while holding cookie A issues a fresh token.
  res = await login(base, creds, { cookie: pairA });
  record('login with existing cookie -> 200', res.status === 200, `got ${res.status}`);
  const pairB = cookiePairOf(res);
  const tokenB = cookieValueOf(pairB);
  record('rotation issues a distinct new token', tokenB.length === 43 && tokenB !== tokenA);

  // A failed login must not revoke the existing session or issue a cookie.
  res = await login(base, { email: 'login@example.com', password: PW.wrong }, { cookie: pairB });
  record('failed login with existing cookie -> identical 401, no cookie',
    res.status === 401 && JSON.stringify(res.json) === credFailBody && setCookieList(res).length === 0,
    `got ${res.status}`);

  await stopWorker();
  let rows = d1Rows(tmp, 'SELECT token_hash, user_id, created_at, expires_at, last_used_at, revoked_at FROM sessions ORDER BY created_at');
  const byHash = new Map(rows.map((r) => [r.token_hash, r]));
  const rowA = byHash.get(sha256HexOfToken(tokenA));
  const rowB = byHash.get(sha256HexOfToken(tokenB));
  record('DB after rotation: exactly 2 sessions, stored as SHA-256 digests of the tokens',
    rows.length === 2 && Boolean(rowA) && Boolean(rowB) &&
    rows.every((r) => r.user_id === loginUserId && /^[0-9a-f]{64}$/.test(r.token_hash)));
  record('DB after rotation: previous session revoked, new session active',
    rowA?.revoked_at != null && rowB?.revoked_at == null);
  record('DB after rotation: failed login kept the current session active (checked above)',
    rowB?.revoked_at == null);
  record('DB sessions: absolute expiry is created_at + 8h, last_used_at = created_at',
    rows.every((r) => new Date(r.expires_at).getTime() - new Date(r.created_at).getTime() === 8 * 60 * 60 * 1000 &&
      r.last_used_at === r.created_at));
  const rowsJsonMid = JSON.stringify(rows);
  record('DB sessions: raw tokens and passwords never stored',
    ![tokenA, tokenB].some((t) => t && rowsJsonMid.includes(t)) &&
    ALL_PASSWORDS.every((p) => !rowsJsonMid.includes(p)));

  base = await startWorker(tmp);
  console.log('ok worker restarted (login)');

  // Logout: revokes, clears the cookie with the same attributes, always 204.
  res = await logout(base, { cookie: pairB });
  record('logout -> 204 empty body', res.status === 204 && res.text === '', `got ${res.status}`);
  record('logout Cache-Control no-store', (res.headers['cache-control'] ?? '').includes('no-store'));
  const clearPair = cookiePairOf(res);
  const clearAttrs = cookieAttrsOf(res);
  record('logout clearing cookie: same name/attrs, empty value, Max-Age=0, no Secure/Domain',
    setCookieList(res).length === 1 &&
    clearPair === 'allshare-session=' &&
    hasAttr(clearAttrs, 'HttpOnly') && clearAttrs.includes('SameSite=Lax') &&
    clearAttrs.includes('Path=/') && clearAttrs.includes('Max-Age=0') &&
    !hasAttr(clearAttrs, 'Secure') && !hasAttr(clearAttrs, 'Domain'));
  res = await logout(base, { cookie: pairB });
  record('logout replay (same request) -> 204', res.status === 204 && res.text === '', `got ${res.status}`);
  res = await logout(base, {});
  record('logout without cookie -> 204', res.status === 204, `got ${res.status}`);

  // Rejected logouts (CSRF guards) must not revoke the session.
  res = await login(base, creds);
  record('login again after logout -> 200', res.status === 200, `got ${res.status}`);
  const pairC = cookiePairOf(res);
  const tokenC = cookieValueOf(pairC);
  record('post-logout login issues a distinct token', tokenC.length === 43 && tokenC !== tokenA && tokenC !== tokenB);
  res = await logout(base, { cookie: pairC, origin: 'https://evil.example.com' });
  record('logout evil Origin -> 403, no clearing cookie', res.status === 403 && setCookieList(res).length === 0, `got ${res.status}`);
  res = await logout(base, { cookie: pairC, contentType: 'text/plain' });
  record('logout text/plain -> 415', res.status === 415, `got ${res.status}`);

  await stopWorker();
  rows = d1Rows(tmp, 'SELECT token_hash, user_id, created_at, expires_at, last_used_at, revoked_at FROM sessions ORDER BY created_at');
  const finalByHash = new Map(rows.map((r) => [r.token_hash, r]));
  record('DB after rejected logouts: session C still active',
    rows.length === 3 && finalByHash.get(sha256HexOfToken(tokenC))?.revoked_at == null);
  record('DB after rejected logouts: sessions A and B remain revoked',
    finalByHash.get(sha256HexOfToken(tokenA))?.revoked_at != null &&
    finalByHash.get(sha256HexOfToken(tokenB))?.revoked_at != null);

  base = await startWorker(tmp);
  console.log('ok worker restarted again (login)');
  res = await logout(base, { cookie: pairC });
  record('logout session C -> 204', res.status === 204, `got ${res.status}`);

  // Attempt limiting in D1: concurrent burst first (fresh email/IP), then
  // per-email lockout, then cross-account spraying from one IP. Loops are
  // bounded and tolerant of exactly when the lock engages (earlier core
  // failures for the same email may already count).
  const burstResults = await Promise.all(
    Array.from({ length: 6 }, () => login(base, { email: 'burst@example.com', password: PW.wrong }, { ip: '203.0.113.20' })),
  );
  record('limiter: concurrent burst failures are all 401/429 with no cookie (no increment lost)',
    burstResults.every((r) => (r.status === 401 || r.status === 429) && setCookieList(r).length === 0) &&
    burstResults.some((r) => r.status === 401),
    `statuses=${burstResults.map((r) => r.status).join('/')}`);
  res = await login(base, { email: 'burst@example.com', password: PW.wrong }, { ip: '203.0.113.20' });
  record('limiter: retry after concurrent burst -> 429 (recorded count reached the limit)',
    res.status === 429 && res.json?.error?.code === 'TOO_MANY_ATTEMPTS', `got ${res.status}`);
  let emailSaw401 = 0;
  let emailSaw429 = false;
  for (let i = 0; i < 6 && !emailSaw429; i += 1) {
    const r = await login(base, { email: 'login@example.com', password: PW.wrong }, { ip: '203.0.113.10' });
    if (r.status === 401) emailSaw401 += 1;
    else if (r.status === 429) emailSaw429 = true;
    else record(`limiter email loop attempt ${i} unexpected status`, false, `got ${r.status}`);
  }
  record('limiter: repeated failures for one email eventually -> 429', emailSaw429 && emailSaw401 >= 1,
    `401s=${emailSaw401}`);
  res = await login(base, creds, { ip: '203.0.113.10' });
  record('limiter: correct password while email-locked -> 429 TOO_MANY_ATTEMPTS, no cookie',
    res.status === 429 && res.json?.error?.code === 'TOO_MANY_ATTEMPTS' && setCookieList(res).length === 0,
    `got ${res.status}`);

  let spraySaw401 = 0;
  let spraySaw429 = false;
  for (let i = 0; i < 12 && !spraySaw429; i += 1) {
    const r = await login(base, { email: `spray${i}@example.com`, password: PW.wrong }, { ip: '203.0.113.11' });
    if (r.status === 401) spraySaw401 += 1;
    else if (r.status === 429) spraySaw429 = true;
    else record(`limiter spraying loop attempt ${i} unexpected status`, false, `got ${r.status}`);
  }
  record('limiter: failures across many accounts from one IP eventually -> 429', spraySaw429 && spraySaw401 >= 1,
    `401s=${spraySaw401}`);

  await stopWorker();

  rows = d1Rows(tmp, 'SELECT token_hash, user_id, created_at, expires_at, last_used_at, revoked_at FROM sessions ORDER BY created_at');
  const doneByHash = new Map(rows.map((r) => [r.token_hash, r]));
  record('DB final: 3 sessions (A rotated out, B and C logged out), all revoked',
    rows.length === 3 &&
    [tokenA, tokenB, tokenC].every((t) => doneByHash.get(sha256HexOfToken(t))?.revoked_at != null));
  const rowsJson = JSON.stringify(rows);
  record('DB final: no raw token or password in session rows',
    ![tokenA, tokenB, tokenC].some((t) => t && rowsJson.includes(t)) &&
    ALL_PASSWORDS.every((p) => !rowsJson.includes(p)));

  const attempts = d1Rows(tmp, 'SELECT subject_hash, failures, window_started_at, locked_until, updated_at FROM login_attempts');
  const attemptsJson = JSON.stringify(attempts);
  record('DB login_attempts: subjects stored only as SHA-256 hashes, no plaintext email/IP/password',
    attempts.length >= 2 &&
    attempts.every((r) => /^[0-9a-f]{64}$/.test(r.subject_hash)) &&
    !attemptsJson.includes('login@example.com') && !attemptsJson.includes('burst@example.com') &&
    !attemptsJson.includes('203.0.113.') &&
    ALL_PASSWORDS.every((p) => !attemptsJson.includes(p)));
  record('DB login_attempts: login email subject is locked',
    attempts.some((r) => r.subject_hash === sha256HexOfText('email:login@example.com') && r.locked_until != null));
  record('DB login_attempts: concurrent burst failures all counted (failures >= 5, locked)',
    attempts.some((r) => r.subject_hash === sha256HexOfText('email:burst@example.com') &&
      r.failures >= 5 && r.locked_until != null),
    `rows=${attempts.length}`);
}

// --- Current user / GET /api/auth/me (T06) -----------------------------------
async function phaseCurrentUser() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-me-'));
  tmps.add(tmp);
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  const base = await startWorker(tmp);
  console.log('ok worker ready (current user)');

  const me = (p = '/api/auth/me', cookie) => request(base, {
    path: p,
    headers: cookie ? { Cookie: cookie } : {},
  });
  const noStore = (res) => (res.headers['cache-control'] ?? '').includes('no-store');
  const sessionRows = (digest) => d1Rows(
    tmp,
    `SELECT user_id, expires_at, last_used_at, revoked_at FROM sessions WHERE token_hash = '${digest}'`,
  );
  const setSession = (digest, sql) => runWrangler(
    ['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command',
      `${sql} WHERE token_hash = '${digest}'`],
  );

  // Every auth failure is one identical 401 (no reason leaks), with no-store.
  let res = await me();
  const unauthorizedBody = JSON.stringify(res.json);
  record('me unauthenticated -> 401, no-store, unified body',
    res.status === 401 && noStore(res) &&
    res.json?.error?.code === 'UNAUTHORIZED' && typeof res.json?.error?.message === 'string',
    `got ${res.status}`);
  res = await me('/api/auth/me/');
  record('me trailing-slash alias unauthenticated -> identical 401',
    res.status === 401 && JSON.stringify(res.json) === unauthorizedBody && noStore(res), `got ${res.status}`);
  res = await me('/api/auth/me', 'allshare-session=not-a-token');
  record('me malformed cookie -> identical 401',
    res.status === 401 && JSON.stringify(res.json) === unauthorizedBody && noStore(res), `got ${res.status}`);
  res = await me('/api/auth/me', `allshare-session=${'A'.repeat(43)}`);
  record('me unknown valid-format token -> identical 401',
    res.status === 401 && JSON.stringify(res.json) === unauthorizedBody && noStore(res), `got ${res.status}`);

  res = await register(base, { user: 'Me Test', email: 'me@example.com', password: PW.me, checkPassword: PW.me });
  expectRegister('me phase: register Me Test -> 201', res, 201);
  const meUserId = res.json?.user?.id;
  res = await login(base, { email: 'me@example.com', password: PW.me });
  record('me phase: login -> 200', res.status === 200, `got ${res.status}`);
  const pair = cookiePairOf(res);
  const digest = sha256HexOfToken(cookieValueOf(pair));
  const created = sessionRows(digest)[0];

  res = await me('/api/auth/me', pair);
  const selfBody = JSON.stringify(res.json);
  record('me self -> 200 with draft shape (positive id/userName/iconUrl/userProfile), no-store',
    res.status === 200 && noStore(res) &&
    res.json?.user?.id === meUserId && Number.isSafeInteger(res.json?.user?.id) && res.json?.user?.id > 0 &&
    res.json?.user?.userName === 'Me Test' &&
    res.json?.user?.iconUrl === '' && res.json?.user?.userProfile === '' &&
    Object.keys(res.json?.user ?? {}).sort().join(',') === 'iconUrl,id,userName,userProfile',
    `got ${res.status}`);
  res = await me('/api/auth/me/', pair);
  record('me trailing-slash alias -> same 200 body', res.status === 200 && JSON.stringify(res.json) === selfBody, `got ${res.status}`);
  const touched = sessionRows(digest)[0];
  record('me DB: last_used_at refreshed, expires_at/revoked_at untouched',
    new Date(touched?.last_used_at).getTime() > new Date(created?.last_used_at).getTime() &&
    touched?.expires_at === created?.expires_at && touched?.revoked_at == null);

  // Read-only endpoint: no Origin/CSRF guard, and no other user's data in body.
  res = await request(base, { path: '/api/auth/me', headers: { Cookie: pair, Origin: 'https://evil.example.com' } });
  record('me is read-only (Origin not checked)', res.status === 200 && JSON.stringify(res.json) === selfBody, `got ${res.status}`);
  await register(base, { user: 'Other Test', email: 'other@example.com', password: PW.other, checkPassword: PW.other });
  const otherLogin = await login(base, { email: 'other@example.com', password: PW.other });
  res = await me('/api/auth/me', cookiePairOf(otherLogin));
  record('me body is only the authenticated user (no cross-user leak)',
    res.status === 200 && res.json?.user?.userName === 'Other Test' &&
    res.json?.user?.id !== meUserId && !res.text.includes('Me Test'), `got ${res.status}`);

  // Logout revokes the session; the same cookie is now one plain 401.
  res = await logout(base, { cookie: pair });
  record('me phase: logout -> 204', res.status === 204, `got ${res.status}`);
  res = await me('/api/auth/me', pair);
  record('me after logout -> identical 401, no-store',
    res.status === 401 && JSON.stringify(res.json) === unauthorizedBody && noStore(res), `got ${res.status}`);
  record('me after logout: session stays revoked', sessionRows(digest)[0]?.revoked_at != null);

  // Idle expiry: only last_used_at is backdated; absolute deadline is still future.
  await register(base, { user: 'Idle Test', email: 'idle@example.com', password: PW.idle, checkPassword: PW.idle });
  const idleLogin = await login(base, { email: 'idle@example.com', password: PW.idle });
  const idlePair = cookiePairOf(idleLogin);
  const idleDigest = sha256HexOfToken(cookieValueOf(idlePair));
  const idleBefore = sessionRows(idleDigest)[0];
  const stale = new Date(Date.now() - 31 * 60 * 1000).toISOString();
  setSession(idleDigest, `UPDATE sessions SET last_used_at = '${stale}'`);
  res = await me('/api/auth/me', idlePair);
  record('me idle-expired (>30m) -> identical 401, no-store',
    res.status === 401 && JSON.stringify(res.json) === unauthorizedBody && noStore(res), `got ${res.status}`);
  const idleAfter = sessionRows(idleDigest)[0];
  record('me idle-expired: no revival (last_used_at unchanged, deadline/revocation untouched)',
    idleAfter?.last_used_at === stale && idleAfter?.expires_at === idleBefore?.expires_at &&
    idleAfter?.revoked_at == null);

  // Absolute expiry at the boundary, under a concurrent burst: no revival either.
  await register(base, { user: 'Abs Test', email: 'abs@example.com', password: PW.abs, checkPassword: PW.abs });
  const absLogin = await login(base, { email: 'abs@example.com', password: PW.abs });
  const absPair = cookiePairOf(absLogin);
  const absDigest = sha256HexOfToken(cookieValueOf(absPair));
  const absBefore = sessionRows(absDigest)[0];
  const past = new Date(Date.now() - 1000).toISOString();
  setSession(absDigest, `UPDATE sessions SET expires_at = '${past}'`);
  const burst = await Promise.all([me('/api/auth/me', absPair), me('/api/auth/me', absPair), me('/api/auth/me', absPair)]);
  record('me absolute-expired: parallel requests all -> identical 401, no-store',
    burst.every((r) => r.status === 401 && JSON.stringify(r.json) === unauthorizedBody && noStore(r)),
    `statuses=${burst.map((r) => r.status).join('/')}`);
  const absAfter = sessionRows(absDigest)[0];
  record('me absolute-expired: no revival under concurrency (last_used_at unchanged)',
    absAfter?.last_used_at === absBefore?.last_used_at &&
    absAfter?.expires_at === past && absAfter?.revoked_at == null);
  await stopWorker();
}

async function phaseOldSchema() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-old-'));
  tmps.add(tmp);
  // Simulate a pre-T04 database: old schema + seed, recorded as already applied there.
  runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--file=./migrations/0001_initial.sql']);
  runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--file=./migrations/seed.sql']);
  // Legacy rows the old schema allowed: case-variant duplicate emails coexist.
  runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command',
    "INSERT INTO users (id, name, email) VALUES (10, 'Legacy One', 'Legacy@Example.com'), (11, 'Legacy Two', 'legacy@example.com')"]);
  // Additive migration path: wrangler applies everything not yet recorded (incl. 0002).
  // It must succeed despite the case-variant duplicates and leave them untouched.
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  console.log('ok old-schema DB migrated additively');

  const before = d1Rows(tmp, 'SELECT email, password_hash FROM users ORDER BY id');
  const beforeByEmail = new Map(before.map((u) => [u.email, u.password_hash]));
  record('old DB: seeded + legacy case-variant rows preserved exactly',
    before.length === 4 &&
    beforeByEmail.has('alice@example.com') && beforeByEmail.has('bob@example.com') &&
    beforeByEmail.has('Legacy@Example.com') && beforeByEmail.get('legacy@example.com') === null &&
    before.every((u) => u.password_hash == null));

  const base = await startWorker(tmp);
  console.log('ok worker ready (old schema)');
  expectRegister('old DB: seeded email takeover rejected -> 409',
    await register(base, { user: 'Alice New', email: 'ALICE@example.com', password: PW.grace, checkPassword: PW.grace }),
    409, 'EMAIL_ALREADY_REGISTERED');
  expectRegister('old DB: legacy case-variant email re-registration rejected -> 409',
    await register(base, { user: 'Legacy New', email: 'LEGACY@EXAMPLE.COM', password: PW.grace, checkPassword: PW.grace }),
    409, 'EMAIL_ALREADY_REGISTERED');
  expectRegister('old DB: new registration succeeds -> 201',
    await register(base, { user: 'Grace Test', email: 'grace@example.com', password: PW.grace, checkPassword: PW.grace }),
    201);
  // Legacy case-variant rows have no credentials: normalized login must not
  // match them, and a user registered on the old DB can log in normally.
  let res = await login(base, { email: 'LEGACY@EXAMPLE.COM', password: PW.grace });
  record('old DB: login to credential-less legacy case-variant row -> 401 INVALID_CREDENTIALS, no cookie',
    res.status === 401 && res.json?.error?.code === 'INVALID_CREDENTIALS' && setCookieList(res).length === 0,
    `got ${res.status}`);
  res = await login(base, { email: 'alice@example.com', password: PW.grace });
  record('old DB: login to seeded sample account -> 401 INVALID_CREDENTIALS',
    res.status === 401 && res.json?.error?.code === 'INVALID_CREDENTIALS', `got ${res.status}`);
  res = await login(base, { email: 'GRACE@EXAMPLE.COM', password: PW.grace });
  record('old DB: registered user (uppercase email) login -> 200 with user id/name/icon',
    res.status === 200 && res.json?.user?.name === 'Grace Test' && Number.isInteger(res.json?.user?.id),
    `got ${res.status}`);
  await stopWorker();

  const after = d1Rows(tmp, 'SELECT email, (password_hash IS NOT NULL) AS has_pw FROM users ORDER BY id');
  const has = Object.fromEntries(after.map((u) => [u.email, u.has_pw]));
  record('old DB: Alice/Bob still credential-less, Grace has a hash',
    has['alice@example.com'] === 0 && has['bob@example.com'] === 0 && has['grace@example.com'] === 1);
  record('old DB: legacy case-variant rows unchanged and credential-less',
    has['Legacy@Example.com'] === 0 && has['legacy@example.com'] === 0 &&
    after.filter((u) => u.email.toLowerCase() === 'legacy@example.com').length === 2);
  const shares = d1Rows(tmp, 'SELECT COUNT(*) AS n FROM shares');
  record('old DB: shares preserved', shares[0]?.n === 2);
}

async function phaseProdOrigin() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-prod-'));
  tmps.add(tmp);
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  // Production-style config: ALLOWED_ORIGINS replaces (not extends) local defaults.
  const base = await startWorker(tmp, ['--var', 'ALLOWED_ORIGINS:https://web.example.com']);
  console.log('ok worker ready (ALLOWED_ORIGINS set)');
  const body = { user: 'Prod Test', email: 'prod@example.com', password: PW.prod, checkPassword: PW.prod };
  expectRegister('ALLOWED_ORIGINS set: localhost origin rejected -> 403',
    await register(base, body, { origin: ORIGIN_LOCAL }), 403);
  expectRegister('ALLOWED_ORIGINS set: configured origin accepted -> 201',
    await register(base, body, { origin: 'https://web.example.com' }), 201);
  let res = await login(base, { email: 'prod@example.com', password: PW.prod }, { origin: ORIGIN_LOCAL });
  record('ALLOWED_ORIGINS set: login with localhost origin -> 403', res.status === 403, `got ${res.status}`);
  res = await login(base, { email: 'PROD@EXAMPLE.COM', password: PW.prod }, { origin: 'https://web.example.com' });
  record('ALLOWED_ORIGINS set: login with configured origin -> 200 user',
    res.status === 200 && res.json?.user?.name === 'Prod Test' && typeof res.json?.user?.icon === 'string',
    `got ${res.status}`);
  // Public deployment config: even though this internal request URL is HTTP
  // loopback (proxy-style), the cookie must use the __Host-/Secure profile.
  const prodPair = cookiePairOf(res);
  const prodToken = cookieValueOf(prodPair);
  const prodAttrs = cookieAttrsOf(res);
  record('ALLOWED_ORIGINS set: login cookie is __Host- with Secure/HttpOnly/SameSite=Lax/Path=/, no Domain',
    setCookieList(res).length === 1 &&
    prodPair.startsWith('__Host-allshare-session=') &&
    prodAttrs.includes('Secure') && hasAttr(prodAttrs, 'HttpOnly') &&
    prodAttrs.includes('SameSite=Lax') && prodAttrs.includes('Path=/') &&
    !hasAttr(prodAttrs, 'Domain') && prodAttrs.includes('Max-Age=28800'));
  record('ALLOWED_ORIGINS set: login token is base64url of 32 random bytes',
    /^[A-Za-z0-9_-]{43}$/.test(prodToken) && Buffer.from(prodToken, 'base64url').length === 32);
  res = await logout(base, { cookie: prodPair, origin: 'https://web.example.com' });
  record('ALLOWED_ORIGINS set: logout with __Host- cookie -> 204', res.status === 204 && res.text === '', `got ${res.status}`);
  const prodClearPair = cookiePairOf(res);
  const prodClearAttrs = cookieAttrsOf(res);
  record('ALLOWED_ORIGINS set: logout clearing cookie keeps __Host-/Secure attributes, Max-Age=0, no Domain',
    setCookieList(res).length === 1 &&
    prodClearPair === '__Host-allshare-session=' &&
    prodClearAttrs.includes('Secure') && hasAttr(prodClearAttrs, 'HttpOnly') &&
    prodClearAttrs.includes('SameSite=Lax') && prodClearAttrs.includes('Path=/') &&
    prodClearAttrs.includes('Max-Age=0') && !hasAttr(prodClearAttrs, 'Domain'));
  await stopWorker();
  const prodSessions = d1Rows(tmp, 'SELECT token_hash, revoked_at FROM sessions');
  record('ALLOWED_ORIGINS set: DB session stored as digest and revoked by logout',
    prodSessions.length === 1 &&
    prodSessions[0]?.token_hash === sha256HexOfToken(prodToken) &&
    prodSessions[0]?.revoked_at != null);
}

async function checkRepositorySettings(tmp, id, owner, other) {
  const sql = (command) => runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command', command]);
  const state = () => d1Rows(tmp, `
    SELECT r.name, r.description, rp.is_allowed AS visible FROM repositories r
    JOIN roles role ON role.repository_id = r.id AND role.name = 'default'
    JOIN role_permissions rp ON rp.role_id = role.id
    JOIN permissions p ON p.id = rp.permission_id AND p.key = 'view' WHERE r.id = ${id}
  `)[0];
  sql(`CREATE TRIGGER fail_public BEFORE UPDATE ON role_permissions WHEN NEW.is_allowed = 1
    BEGIN SELECT RAISE(ABORT, 'forced'); END`);
  let base = await startWorker(tmp);
  const patch = (body, cookie = owner, repoId = id, origin = ORIGIN_LOCAL) => request(base, {
    method: 'PATCH', path: `/api/repositories/${repoId}`,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  const change = { name: 'Blocked', isAllowed: true };
  record('settings require authentication', (await patch(change, null)).status === 401);
  record('settings reject foreign origin', (await patch(change, owner, id, 'https://example.com')).status === 403);
  const forbidden = await patch(change, other);
  const missing = await patch(change, owner, Number.MAX_SAFE_INTEGER);
  record('settings hide ownership and absence', forbidden.status === 404 && missing.status === 404 &&
    forbidden.text === missing.text);
  for (const invalid of [{}, { name: ' ' }, { name: null }, { description: 'd'.repeat(501) }, { isAllowed: 1 }]) {
    record('settings reject invalid fields', (await patch(invalid)).status === 400);
  }
  record('settings report permission write failure', (await patch(change)).status === 500);
  await stopWorker();
  const before = state();
  record('settings failed writes leave original data', before.name === 'Private Repo' && before.visible === 0);

  sql('DROP TRIGGER fail_public');
  base = await startWorker(tmp);
  const saved = await patch({ name: ' Renamed ', isAllowed: true });
  record('settings return empty 204', saved.status === 204 && saved.text === '');
  record('settings allow clearing description', (await patch({ description: '' })).status === 204);
  await stopWorker();
  const visible = state();
  record('settings preserve omitted name and visibility', visible.name === 'Renamed' &&
    visible.description === '' && visible.visible === 1);

  base = await startWorker(tmp);
  record('settings accept null visibility', (await patch({ isAllowed: null })).status === 204);
  await stopWorker();
  const hidden = state();
  record('settings null makes private and preserves name', hidden.visible === 0 && hidden.name === 'Renamed');
}

// --- Role list / create / update (T18b) --------------------------------------
async function checkRepositoryRoles(tmp, repoId, otherRepoId, owner, other) {
  const sql = (command) => runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command', command]);
  let base = await startWorker(tmp);
  const call = (method, p, body, { cookie = owner, origin = ORIGIN_LOCAL, contentType = 'application/json' } = {}) => request(base, {
    method,
    path: p,
    headers: {
      ...(origin === null ? {} : { Origin: origin }),
      ...(contentType === null ? {} : { 'Content-Type': contentType }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const rolesPath = (id = repoId) => `/api/repositories/${id}/roles`;
  const list = (cookie, id) => call('GET', rolesPath(id), undefined, { cookie });

  let res = await list(null);
  record('roles list unauthenticated -> 401', res.status === 401 && res.json?.error?.code === 'UNAUTHORIZED', `got ${res.status}`);
  res = await list(other);
  record('roles list hides a private repository from outsiders', res.status === 404 && res.json?.error?.code === 'NOT_FOUND', `got ${res.status}`);
  for (const badId of ['1e0', String(Number.MAX_SAFE_INTEGER + 1), String(Number.MAX_SAFE_INTEGER)]) {
    res = await list(owner, badId);
    record(`roles list invalid or missing repository ${badId} -> 404`, res.status === 404 && res.json?.error?.code === 'NOT_FOUND', `got ${res.status}`);
  }
  res = await list(owner);
  const initialRoles = res.json?.roles;
  record('roles list owner -> 200 with owner/default/GUEST ordered by priority',
    res.status === 200 && res.headers['cache-control'] === 'no-store' &&
    Array.isArray(initialRoles) &&
    initialRoles.map((r) => r.name).join(',') === 'default,owner,GUEST' &&
    initialRoles.every((r) => Number.isSafeInteger(r.id) && Number.isInteger(r.priority)) &&
    Object.keys(initialRoles[0]).sort().join(',') === 'id,name,priority',
    `got ${res.status}`);
  const byName = Object.fromEntries((initialRoles ?? []).map((r) => [r.name, r]));

  res = await call('POST', rolesPath(), { name: 'X', priority: 10 }, { cookie: null });
  record('role create unauthenticated -> 401', res.status === 401, `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'X', priority: 10 }, { origin: 'https://evil.example.com' });
  record('role create foreign origin -> 403', res.status === 403, `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'X', priority: 10 }, { origin: null });
  record('role create missing origin -> 403', res.status === 403, `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'X', priority: 10 }, { contentType: 'text/plain' });
  record('role create text/plain -> 415', res.status === 415, `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'X', priority: 10, pad: 'x'.repeat(9000) });
  record('role create oversized body -> 413', res.status === 413, `got ${res.status}`);
  for (const [label, body] of [
    ['missing fields', {}],
    ['missing priority', { name: 'Editor' }],
    ['blank name', { name: '  ', priority: 10 }],
    ['name not string', { name: 1, priority: 10 }],
    ['name too long', { name: 'n'.repeat(65), priority: 10 }],
    ['name control char', { name: 'bad\u0001name', priority: 10 }],
    ['negative priority', { name: 'Editor', priority: -1 }],
    ['fractional priority', { name: 'Editor', priority: 1.5 }],
    ['priority not number', { name: 'Editor', priority: '10' }],
  ]) {
    res = await call('POST', rolesPath(), body);
    record(`role create rejects ${label} -> 400`, res.status === 400 && res.json?.error?.code === 'INVALID_INPUT', `got ${res.status}`);
  }
  res = await call('POST', rolesPath(), { name: 'Editor', priority: 0 });
  record('role create duplicate priority -> 409 ROLE_PRIORITY_TAKEN',
    res.status === 409 && res.json?.error?.code === 'ROLE_PRIORITY_TAKEN', `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'default', priority: 20 });
  record('role create duplicate name -> 409 ROLE_NAME_TAKEN',
    res.status === 409 && res.json?.error?.code === 'ROLE_NAME_TAKEN', `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'Nope', priority: 20 }, { cookie: other });
  record('role create by non-owner -> 404', res.status === 404 && res.json?.error?.code === 'NOT_FOUND', `got ${res.status}`);
  res = await call('POST', rolesPath(String(Number.MAX_SAFE_INTEGER)), { name: 'Nope', priority: 20 });
  record('role create on missing repository -> 404', res.status === 404, `got ${res.status}`);

  res = await call('POST', rolesPath(), { name: ' Editor ', priority: 10 });
  const editorId = res.json?.role?.id;
  record('role create -> 201 with trimmed name and priority',
    res.status === 201 && res.json?.role?.name === 'Editor' && res.json.role.priority === 10 &&
    Number.isSafeInteger(editorId) && Object.keys(res.json.role).sort().join(',') === 'id,name,priority',
    `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'Editor', priority: 11 });
  record('role create same name, new priority -> 409 ROLE_NAME_TAKEN',
    res.status === 409 && res.json?.error?.code === 'ROLE_NAME_TAKEN', `got ${res.status}`);
  res = await call('POST', rolesPath(), { name: 'Editor2', priority: 10 });
  record('role create new name, same priority -> 409 ROLE_PRIORITY_TAKEN',
    res.status === 409 && res.json?.error?.code === 'ROLE_PRIORITY_TAKEN', `got ${res.status}`);
  res = await call('POST', rolesPath(otherRepoId), { name: 'Editor', priority: 10 }, { cookie: other });
  record('role create same name and priority in another repository -> 201', res.status === 201, `got ${res.status}`);

  res = await call('PATCH', `${rolesPath()}/${editorId}`, { name: 'Writer' }, { cookie: null });
  record('role update unauthenticated -> 401', res.status === 401, `got ${res.status}`);
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { name: 'Writer' }, { origin: 'https://evil.example.com' });
  record('role update foreign origin -> 403', res.status === 403, `got ${res.status}`);
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { name: 'Writer' }, { contentType: 'text/plain' });
  record('role update text/plain -> 415', res.status === 415, `got ${res.status}`);
  for (const [label, roleId] of [['invalid id', 'abc'], ['missing id', String(Number.MAX_SAFE_INTEGER)]]) {
    res = await call('PATCH', `${rolesPath()}/${roleId}`, { name: 'Writer' });
    record(`role update ${label} -> 404`, res.status === 404, `got ${res.status}`);
  }
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { name: 'Writer' }, { cookie: other });
  record('role update by non-owner -> 404', res.status === 404, `got ${res.status}`);
  const otherRoleId = d1Rows(tmp, `SELECT id FROM roles WHERE repository_id = ${otherRepoId} AND name = 'Editor'`)[0]?.id;
  res = await call('PATCH', `${rolesPath()}/${otherRoleId}`, { name: 'Writer' });
  record('role update with a role from another repository -> 404', res.status === 404, `got ${res.status}`);
  for (const [label, body] of [
    ['empty body', {}],
    ['blank name', { name: ' ' }],
    ['name too long', { name: 'n'.repeat(65) }],
    ['negative priority', { priority: -1 }],
    ['fractional priority', { priority: 2.5 }],
    ['priority not number', { priority: '5' }],
  ]) {
    res = await call('PATCH', `${rolesPath()}/${editorId}`, body);
    record(`role update rejects ${label} -> 400`, res.status === 400 && res.json?.error?.code === 'INVALID_INPUT', `got ${res.status}`);
  }
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { priority: byName.default.priority });
  record('role update duplicate priority -> 409 ROLE_PRIORITY_TAKEN',
    res.status === 409 && res.json?.error?.code === 'ROLE_PRIORITY_TAKEN', `got ${res.status}`);
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { name: 'GUEST' });
  record('role update duplicate name -> 409 ROLE_NAME_TAKEN',
    res.status === 409 && res.json?.error?.code === 'ROLE_NAME_TAKEN', `got ${res.status}`);
  for (const [label, role] of [['default', byName.default], ['owner', byName.owner]]) {
    res = await call('PATCH', `${rolesPath()}/${role.id}`, { name: 'renamed' });
    record(`role update ${label} -> 409 PROTECTED_ROLE`,
      res.status === 409 && res.json?.error?.code === 'PROTECTED_ROLE', `got ${res.status}`);
  }
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { name: 'Writer' });
  record('role update name -> 204', res.status === 204 && res.text === '', `got ${res.status}`);
  res = await call('PATCH', `${rolesPath()}/${editorId}`, { priority: 20 });
  record('role update priority -> 204', res.status === 204, `got ${res.status}`);
  res = await list(owner);
  const edited = res.json?.roles?.find((r) => r.id === editorId);
  record('role update keeps omitted fields and persists both values',
    edited?.name === 'Writer' && edited.priority === 20, JSON.stringify(edited));
  record('rejected role updates left the row unchanged',
    edited?.name === 'Writer' && edited.priority === 20 &&
    res.json?.roles?.every((r) => r.name !== 'renamed') &&
    res.json?.roles?.filter((r) => r.name === 'GUEST').length === 1);
  await stopWorker();

  // A member without an explicit view row falls through to the private
  // default (deny); granting the row makes the same member allowed (T10 reuse).
  sql(`INSERT INTO members (repository_id, user_id) SELECT ${repoId}, id FROM users WHERE email = 'repo-other@example.com'`);
  sql(`INSERT INTO member_roles (member_id, role_id) SELECT m.id, ${editorId} FROM members m
    WHERE m.repository_id = ${repoId} AND m.user_id = (SELECT id FROM users WHERE email = 'repo-other@example.com')`);
  base = await startWorker(tmp);
  res = await list(other);
  record('roles list member without view row is denied by the repository default', res.status === 404, `got ${res.status}`);
  await stopWorker();
  sql(`INSERT INTO role_permissions (role_id, permission_id, is_allowed)
    SELECT ${editorId}, id, 1 FROM permissions WHERE key = 'view'`);
  base = await startWorker(tmp);
  res = await list(other);
  record('roles list member with view permission -> 200', res.status === 200 && Array.isArray(res.json?.roles), `got ${res.status}`);
  await stopWorker();
  // Restore the shared fixture: the T09 checks below add this member themselves.
  sql(`DELETE FROM member_roles WHERE member_id IN (SELECT id FROM members
    WHERE repository_id = ${repoId} AND user_id = (SELECT id FROM users WHERE email = 'repo-other@example.com'))`);
  sql(`DELETE FROM members WHERE repository_id = ${repoId}
    AND user_id = (SELECT id FROM users WHERE email = 'repo-other@example.com')`);
}

// --- Repository creation (T09) ----------------------------------------------
async function phaseRepositoryCreate() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-repo-'));
  tmps.add(tmp);
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  let base = await startWorker(tmp);
  console.log('ok worker ready (repository create)');

  const repo = (body, opts = {}) => request(base, {
    method: 'POST',
    path: '/api/repositories',
    headers: {
      ...(opts.origin === null ? {} : { Origin: opts.origin ?? ORIGIN_LOCAL }),
      ...(opts.contentType === null ? {} : { 'Content-Type': opts.contentType ?? 'application/json' }),
      ...(opts.omitKey ? {} : { 'Idempotency-Key': opts.key ?? randomUUID() }),
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
    },
    body: opts.rawBody ?? JSON.stringify(body),
  });
  const expectRepo = (name, res, status, code) => {
    let ok = res.status === status;
    if (code !== undefined) ok = ok && res.json?.error?.code === code;
    record(name, ok, `expected ${status}${code ? `/${code}` : ''}, got ${res.status}`);
    return res;
  };

  // Authenticated actor comes from the session cookie.
  let res = await register(base, { user: 'Repo Owner', email: 'repo-owner@example.com', password: PW.repoOwner, checkPassword: PW.repoOwner });
  expectRegister('repo phase: register owner -> 201', res, 201);
  const ownerId = res.json?.user?.id;
  res = await login(base, { email: 'repo-owner@example.com', password: PW.repoOwner });
  record('repo phase: owner login -> 200', res.status === 200, `got ${res.status}`);
  const ownerPair = cookiePairOf(res);

  res = await register(base, { user: 'Repo Other', email: 'repo-other@example.com', password: PW.repoOther, checkPassword: PW.repoOther });
  expectRegister('repo phase: register other -> 201', res, 201);
  const otherId = res.json?.user?.id;
  res = await login(base, { email: 'repo-other@example.com', password: PW.repoOther });
  record('repo phase: other login -> 200', res.status === 200, `got ${res.status}`);
  const otherPair = cookiePairOf(res);

  const list = (cookie) => request(base, {
    path: '/api/repositories',
    headers: cookie ? { Cookie: cookie } : {},
  });
  res = expectRepo('list unauthenticated -> 401', await list(), 401, 'UNAUTHORIZED');
  record('list unauthorized is not cached', res.headers['cache-control'] === 'no-store');
  res = await list(ownerPair);
  record('list empty -> 200 with empty array', res.status === 200 &&
    Array.isArray(res.json?.repositories) && res.json.repositories.length === 0);

  // Auth / CSRF / body guards (same rules as the existing cookie routes).
  const minimal = { name: 'Guard Repo', description: 'guard' };
  expectRepo('create unauthenticated -> 401 UNAUTHORIZED',
    await repo(minimal), 401, 'UNAUTHORIZED');
  expectRepo('create evil Origin -> 403',
    await repo(minimal, { cookie: ownerPair, origin: 'https://evil.example.com' }), 403, 'ORIGIN_NOT_ALLOWED');
  expectRepo('create missing Origin -> 403',
    await repo(minimal, { cookie: ownerPair, origin: null }), 403, 'ORIGIN_NOT_ALLOWED');
  expectRepo('create text/plain -> 415',
    await repo(minimal, { cookie: ownerPair, contentType: 'text/plain' }), 415, 'UNSUPPORTED_MEDIA_TYPE');
  expectRepo('create oversized body -> 413',
    await repo(minimal, { cookie: ownerPair, rawBody: JSON.stringify({ ...minimal, pad: 'x'.repeat(9000) }) }), 413, 'PAYLOAD_TOO_LARGE');
  expectRepo('create missing Idempotency-Key -> 400',
    await repo(minimal, { cookie: ownerPair, omitKey: true }), 400, 'INVALID_IDEMPOTENCY_KEY');
  expectRepo('create malformed Idempotency-Key -> 400',
    await repo(minimal, { cookie: ownerPair, key: 'not-a-uuid' }), 400, 'INVALID_IDEMPOTENCY_KEY');

  for (const [name, body] of [
    ['blank name -> 400', { name: '   ', description: '' }],
    ['name not string -> 400', { name: 1, description: '' }],
    ['name too long (101) -> 400', { name: 'n'.repeat(101), description: '' }],
    ['description not string -> 400', { name: 'Desc Guard', description: 1 }],
    ['description too long (501) -> 400', { name: 'Desc Guard', description: 'd'.repeat(501) }],
    ['isAllowed not boolean/null -> 400', { name: 'Flag Guard', description: '', isAllowed: 'yes' }],
  ]) {
    expectRepo(`create ${name}`, await repo(body, { cookie: ownerPair }), 400, 'INVALID_INPUT');
  }

  // Private by default: isAllowed omitted. Replay is normalized (trimmed).
  const keyA = randomUUID();
  const bodyA = { name: 'Private Repo', description: 'private one' };
  res = await repo(bodyA, { cookie: ownerPair, key: keyA });
  expectRepo('create private (isAllowed omitted) -> 201', res, 201);
  const repoA = res.json;
  record('create response shape (id/rootDirectoryId/name/description only)',
    Number.isSafeInteger(repoA?.id) && repoA.id > 0 &&
    Number.isSafeInteger(repoA?.rootDirectoryId) && repoA.rootDirectoryId > 0 &&
    repoA?.name === 'Private Repo' && repoA?.description === 'private one' &&
    Object.keys(repoA ?? {}).sort().join(',') === 'description,id,name,rootDirectoryId');
  res = await repo(bodyA, { cookie: ownerPair, key: keyA });
  record('replay same key + same content -> 201 identical body',
    res.status === 201 && JSON.stringify(res.json) === JSON.stringify(repoA), `got ${res.status}`);
  res = await repo({ name: '  Private Repo  ', description: ' private one ' }, { cookie: ownerPair, key: keyA });
  record('replay normalized content (trimmed) -> 201 identical body',
    res.status === 201 && JSON.stringify(res.json) === JSON.stringify(repoA), `got ${res.status}`);
  expectRepo('same key + different name -> 409',
    await repo({ ...bodyA, name: 'Private Repo Two' }, { cookie: ownerPair, key: keyA }), 409, 'IDEMPOTENCY_KEY_REUSED');
  expectRepo('same key + different isAllowed -> 409',
    await repo({ ...bodyA, isAllowed: true }, { cookie: ownerPair, key: keyA }), 409, 'IDEMPOTENCY_KEY_REUSED');

  // Public and explicit null (null = private default).
  res = await repo({ name: 'Public Repo', description: 'public one', isAllowed: true }, { cookie: ownerPair });
  expectRepo('create public (isAllowed true) -> 201', res, 201);
  const repoPublic = res.json;
  const detail = (id, cookie) => request(base, {
    path: `/api/repositories/${id}`,
    headers: cookie ? { Cookie: cookie } : {},
  });
  const hidden = await detail(repoA.id);
  expectRepo('anonymous private detail -> 404', hidden, 404, 'NOT_FOUND');
  for (const [label, response] of [
    ['other user', await detail(repoA.id, otherPair)],
    ['missing', await detail(Number.MAX_SAFE_INTEGER)],
    ['invalid ID', await detail('1e0')],
    ['unsafe ID', await detail('9007199254740992')],
  ]) {
    record(`detail ${label} indistinguishable from hidden repo`, response.status === 404 &&
      response.headers['cache-control'] === 'no-store' && response.text === hidden.text);
  }
  for (const [created, cookie, isAllowed] of [[repoA, ownerPair, false], [repoPublic, null, true]]) {
    const response = await detail(created.id, cookie);
    const item = response.json?.repository;
    record(`detail ${cookie ? 'owner private' : 'anonymous public'} returns only basic fields`,
      response.status === 200 && response.headers['cache-control'] === 'no-store' &&
      item?.id === created.id && item.rootDirectoryId === created.rootDirectoryId &&
      item.name === created.name && item.description === created.description &&
      item.isAllowed === isAllowed && Number.isFinite(Date.parse(item.createdAt)) &&
      Number.isFinite(Date.parse(item.updatedAt)) &&
      Object.keys(item).sort().join(',') === 'createdAt,description,id,isAllowed,name,rootDirectoryId,updatedAt');
  }
  res = await repo({ name: 'Null Repo', description: 'null flag', isAllowed: null }, { cookie: ownerPair });
  expectRepo('create isAllowed null -> 201 (private)', res, 201);

  // Different actor, same key: separate request.
  res = await repo({ name: 'Other Actor Repo', description: 'other' }, { cookie: otherPair, key: keyA });
  expectRepo('same key from another actor -> 201', res, 201);
  const repoOther = res.json;
  res = await list(otherPair);
  const owned = res.json?.repositories;
  record('list returns only owned repositories, excluding public and private ones owned by others',
    res.status === 200 && res.headers['cache-control'] === 'no-store' &&
    owned?.length === 1 && owned[0].id === repoOther.id &&
    owned[0].name === repoOther.name && owned[0].description === repoOther.description &&
    Number.isFinite(Date.parse(owned[0].updatedAt)));
  record('same key from another actor creates a different repository',
    repoOther?.id !== repoA?.id && repoOther?.rootDirectoryId !== repoA?.rootDirectoryId);

  // Concurrency: same key + same content -> both see one success.
  const keyRace = randomUUID();
  const raceBody = { name: 'Race Same', description: 'race' };
  const [r1, r2] = await Promise.all([
    repo(raceBody, { cookie: ownerPair, key: keyRace }),
    repo(raceBody, { cookie: ownerPair, key: keyRace }),
  ]);
  record('concurrent same key + same content -> both 201 with identical body',
    r1.status === 201 && r2.status === 201 && JSON.stringify(r1.json) === JSON.stringify(r2.json) && Number.isSafeInteger(r1.json?.id),
    `got ${r1.status}/${r2.status}`);

  // Concurrency: same key + different content -> exactly one winner.
  const keyClash = randomUUID();
  const [c1, c2] = await Promise.all([
    repo({ name: 'Clash One', description: '' }, { cookie: ownerPair, key: keyClash }),
    repo({ name: 'Clash Two', description: '' }, { cookie: ownerPair, key: keyClash }),
  ]);
  const clashStatuses = [c1.status, c2.status].sort((a, b) => a - b);
  record('concurrent same key + different content -> one 201, one 409',
    clashStatuses[0] === 201 && clashStatuses[1] === 409, `got ${clashStatuses.join('/')}`);
  record('concurrent clash loser reports IDEMPOTENCY_KEY_REUSED',
    [c1, c2].some((r) => r.status === 409 && r.json?.error?.code === 'IDEMPOTENCY_KEY_REUSED'));

  await stopWorker();

  // --- DB assertions ---------------------------------------------------------
  const repos = d1Rows(tmp, 'SELECT id, owner_id, name, description FROM repositories ORDER BY id');
  const members = d1Rows(tmp, 'SELECT id, repository_id, user_id FROM members');
  const roles = d1Rows(tmp, 'SELECT id, repository_id, name, priority FROM roles ORDER BY repository_id, priority');
  const memberRoles = d1Rows(tmp, 'SELECT member_id, role_id FROM member_roles');
  const dirs = d1Rows(tmp, 'SELECT id, repository_id, parent_id, name FROM directories');
  const rolePerms = d1Rows(tmp, `
    SELECT rp.role_id, rp.permission_id, rp.is_allowed, r.name AS role_name, p.key AS permission_key
    FROM role_permissions rp JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id`);
  const requests = d1Rows(tmp, 'SELECT user_id, idempotency_key, repository_id, name, description, is_allowed FROM repository_create_requests');
  const expectedRepos = 6;
  record('DB repo: one repository per successful request (losers left none)',
    repos.length === expectedRepos && new Set(repos.map((r) => r.id)).size === expectedRepos,
    `got ${repos.length}`);
  record('DB repo: owner_id is the session actor for every repository',
    repos.every((r) => r.owner_id === ownerId || r.owner_id === otherId) &&
    repos.filter((r) => r.owner_id === ownerId).length === expectedRepos - 1 &&
    repos.filter((r) => r.owner_id === otherId).length === 1);
  const repoCols = d1Rows(tmp, "SELECT name FROM pragma_table_info('repositories')").map((r) => r.name);
  record('DB repo: no separate public flag column (public = default view permission)',
    !['is_allowed', 'is_public', 'public', 'access_level'].some((c) => repoCols.includes(c)));

  record('DB members: exactly one owner membership per repository',
    members.length === expectedRepos &&
    repos.every((r) => members.filter((m) => m.repository_id === r.id).length === 1 &&
      members.find((m) => m.repository_id === r.id)?.user_id === r.owner_id));
  record('DB roles: owner/default/GUEST created once per repository with distinct priorities',
    roles.length === expectedRepos * 3 &&
    repos.every((r) => {
      const own = roles.filter((x) => x.repository_id === r.id);
      return own.length === 3 &&
        ['owner', 'default', 'GUEST'].every((n) => own.filter((x) => x.name === n).length === 1) &&
        new Set(own.map((x) => x.priority)).size === 3;
    }));
  record('DB member_roles: owner member holds only the owner role of its repository',
    memberRoles.length === expectedRepos &&
    repos.every((r) => {
      const member = members.find((m) => m.repository_id === r.id);
      const ownerRole = roles.find((x) => x.repository_id === r.id && x.name === 'owner');
      const held = memberRoles.filter((mr) => mr.member_id === member?.id);
      return held.length === 1 && held[0]?.role_id === ownerRole?.id;
    }));
  record('DB directories: exactly one root per repository (parent_id NULL)',
    dirs.length === expectedRepos &&
    repos.every((r) => {
      const own = dirs.filter((d) => d.repository_id === r.id);
      return own.length === 1 && own[0]?.parent_id === null;
    }));
  const rootDup = d1Rows(tmp, 'SELECT repository_id, COUNT(*) AS n FROM directories WHERE parent_id IS NULL GROUP BY repository_id HAVING n > 1');
  record('DB directories: root uniqueness is enforced per repository', rootDup.length === 0);
  record('DB role_permissions: explicit view row for default and GUEST in every repository',
    rolePerms.length === expectedRepos * 2 &&
    repos.every((r) => {
      const roleIds = roles.filter((x) => x.repository_id === r.id).map((x) => x.id);
      const own = rolePerms.filter((p) => roleIds.includes(p.role_id));
      return own.length === 2 && own.every((p) => p.permission_key === 'view') &&
        own.some((p) => p.role_name === 'default') && own.some((p) => p.role_name === 'GUEST');
    }));
  record('DB role_permissions: only the public repository has default view allowed',
    rolePerms.filter((p) => p.role_name === 'default' && p.is_allowed === 1).length === 1 &&
    rolePerms.filter((p) => p.role_name === 'default' && p.is_allowed === 1)[0]?.role_id ===
      roles.find((x) => x.repository_id === repoPublic?.id && x.name === 'default')?.id &&
    repos.filter((r) => r.id !== repoPublic?.id).every((r) => {
      const def = roles.find((x) => x.repository_id === r.id && x.name === 'default');
      return rolePerms.find((p) => p.role_id === def?.id)?.is_allowed === 0;
    }));
  record('DB role_permissions: GUEST view is explicitly denied initially (handed to T32)',
    rolePerms.filter((p) => p.role_name === 'GUEST').every((p) => p.is_allowed === 0));
  record('DB requests: one per-user idempotency record per created repository',
    requests.length === expectedRepos &&
    new Set(requests.map((r) => r.repository_id)).size === expectedRepos &&
    new Set(requests.map((r) => `${r.user_id}:${r.idempotency_key}`)).size === expectedRepos);
  record('DB requests: same key is stored separately per actor',
    requests.filter((r) => r.idempotency_key === keyA).length === 2 &&
    requests.filter((r) => r.idempotency_key === keyA).every((r) => r.repository_id === repoA.id || r.repository_id === repoOther.id));
  record('DB requests: normalized snapshot matches the created repository',
    requests.every((r) => repos.find((x) => x.id === r.repository_id)?.name === r.name));

  const fkRepo = d1Rows(tmp, "SELECT \"table\" AS tbl, \"from\" AS col FROM pragma_foreign_key_list('repositories')");
  record('DB FK: repositories.owner_id references users',
    fkRepo.some((f) => f.tbl === 'users' && f.col === 'owner_id'));
  const fkDirs = d1Rows(tmp, "SELECT \"table\" AS tbl, \"from\" AS col FROM pragma_foreign_key_list('directories')");
  record('DB FK: directories parent reference is same-repository (composite)',
    fkDirs.some((f) => f.tbl === 'directories') &&
    fkDirs.filter((f) => f.tbl === 'directories').length === 2);
  const rootIdx = d1Rows(tmp, "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='directories' AND sql LIKE '%parent_id IS NULL%'");
  record('DB: partial unique index backs one root per repository', rootIdx.length === 1 && /unique/i.test(rootIdx[0]?.sql ?? ''));
  const roleUniqueCols = d1Rows(tmp, `
    SELECT il.name AS index_name, ii.name AS column_name
    FROM pragma_index_list('roles') il JOIN pragma_index_info(il.name) ii
    WHERE il."unique" = 1`);
  record('DB: unique role priority per repository is enforced',
    [...new Set(roleUniqueCols.map((r) => r.index_name))].some((idx) => {
      const cols = roleUniqueCols.filter((r) => r.index_name === idx).map((r) => r.column_name);
      return cols.length === 2 && cols.includes('repository_id') && cols.includes('priority');
    }));

  await checkRepositorySettings(tmp, repoA.id, ownerPair, otherPair);
  await checkRepositoryRoles(tmp, repoA.id, repoOther.id, ownerPair, otherPair);

  // Mid-batch failure: the whole D1 batch must roll back, not leave rows.
  // Re-read the live counts: the role checks above add rows to this database.
  const count = (sql) => d1Rows(tmp, sql)[0]?.n;
  const countsBefore = {
    repos: count('SELECT COUNT(*) AS n FROM repositories'),
    members: count('SELECT COUNT(*) AS n FROM members'),
    roles: count('SELECT COUNT(*) AS n FROM roles'),
    memberRoles: count('SELECT COUNT(*) AS n FROM member_roles'),
    dirs: count('SELECT COUNT(*) AS n FROM directories'),
    rolePerms: count('SELECT COUNT(*) AS n FROM role_permissions'),
    requests: count('SELECT COUNT(*) AS n FROM repository_create_requests'),
  };
  runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command',
    "CREATE TRIGGER force_directory_failure BEFORE INSERT ON directories BEGIN SELECT RAISE(ABORT, 'forced'); END"]);
  base = await startWorker(tmp);
  const failKey = randomUUID();
  res = await repo({ name: 'Rollback Repo', description: '' }, { cookie: ownerPair, key: failKey });
  expectRepo('create with mid-batch failure -> 500 INTERNAL_ERROR', res, 500, 'INTERNAL_ERROR');
  await stopWorker();
  record('DB: failed create rolled back every row (no partial repository)',
    count('SELECT COUNT(*) AS n FROM repositories') === countsBefore.repos &&
    count('SELECT COUNT(*) AS n FROM members') === countsBefore.members &&
    count('SELECT COUNT(*) AS n FROM roles') === countsBefore.roles &&
    count('SELECT COUNT(*) AS n FROM member_roles') === countsBefore.memberRoles &&
    count('SELECT COUNT(*) AS n FROM directories') === countsBefore.dirs &&
    count('SELECT COUNT(*) AS n FROM role_permissions') === countsBefore.rolePerms &&
    count('SELECT COUNT(*) AS n FROM repository_create_requests') === countsBefore.requests &&
    d1Rows(tmp, `SELECT COUNT(*) AS n FROM repository_create_requests WHERE idempotency_key = '${failKey}'`)[0]?.n === 0);
  runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command', 'DROP TRIGGER force_directory_failure']);

  // Same member, opposite overrides in two repositories.
  for (const [id, allow] of [[repoA.id, 1], [repoPublic.id, 0]]) {
    runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command', `
      INSERT INTO members (repository_id, user_id) VALUES (${id}, ${otherId});
      INSERT INTO roles (repository_id, name, priority) VALUES (${id}, 'test', 10);
      INSERT INTO member_roles (member_id, role_id)
        SELECT m.id, r.id FROM members m JOIN roles r ON r.repository_id = m.repository_id
        WHERE m.repository_id = ${id} AND m.user_id = ${otherId} AND r.name = 'test';
      INSERT INTO role_permissions (role_id, permission_id, is_allowed)
        SELECT r.id, p.id, ${allow} FROM roles r CROSS JOIN permissions p
        WHERE r.repository_id = ${id} AND r.name = 'test' AND p.key = 'view';
    `]);
  }
  base = await startWorker(tmp);
  res = await detail(repoA.id, otherPair);
  record('member role grants private detail without making it public',
    res.status === 200 && res.json?.repository?.isAllowed === false);
  expectRepo('member role denies public detail', await detail(repoPublic.id, otherPair), 404, 'NOT_FOUND');
  await stopWorker();
}

// --- Access-control DB invariants (T10) -------------------------------------
async function phaseAccessControlDb() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-authz-'));
  tmps.add(tmp);
  runWrangler(['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp]);
  const sql = (q) => runWrangler(['d1', 'execute', 'allshare-db', '--local', '--persist-to', tmp, '--command', q]);
  sql("INSERT INTO users (name, email) VALUES ('Authz One', 'authz-one@example.com'), ('Authz Two', 'authz-two@example.com')");
  sql("INSERT INTO repositories (owner_id, name) SELECT id, 'authz-one' FROM users WHERE email = 'authz-one@example.com'");
  sql("INSERT INTO repositories (owner_id, name) SELECT id, 'authz-two' FROM users WHERE email = 'authz-two@example.com'");
  sql("INSERT INTO roles (repository_id, name, priority) SELECT id, 'default', 0 FROM repositories");
  let duplicateRejected = false;
  try {
    sql("INSERT INTO roles (repository_id, name, priority) SELECT id, 'other', 0 FROM repositories WHERE name = 'authz-one'");
  } catch {
    duplicateRejected = true;
  }
  record('DB roles: duplicate priority in one repository is rejected', duplicateRejected);
  let crossRepoAllowed = true;
  try {
    sql("INSERT INTO roles (repository_id, name, priority) SELECT id, 'editor', 50 FROM repositories");
  } catch {
    crossRepoAllowed = false;
  }
  record('DB roles: the same priority is allowed in different repositories', crossRepoAllowed);
}

try {
  if (!existsSync(wrangler)) throw new Error(`wrangler not found: ${wrangler} (run bun install)`);
  await phaseFresh();
  await phaseLoginLogout();
  await phaseCurrentUser();
  await phaseRepositoryCreate();
  await phaseAccessControlDb();
  await phaseOldSchema();
  await phaseProdOrigin();
} catch (e) {
  if (!signalExitCode) { failures += 1; console.error(`FAIL ${e.message}`); }
} finally {
  await cleanup();
}

if (failures > 0) console.error(`FAILURES: ${failures}`);
process.exit(signalExitCode || (failures > 0 ? 1 : 0));
