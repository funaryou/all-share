// Isolated API check: migrations + Worker run only against fresh temp dirs.
// Local state (apps/api/.wrangler/state), remote, and .env values are untouched.
// Test credentials are never printed: failures show check names/status only,
// and DB rows (including password hashes) are parsed in memory, never logged.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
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
  await stopWorker();
}

try {
  if (!existsSync(wrangler)) throw new Error(`wrangler not found: ${wrangler} (run bun install)`);
  await phaseFresh();
  await phaseOldSchema();
  await phaseProdOrigin();
} catch (e) {
  if (!signalExitCode) { failures += 1; console.error(`FAIL ${e.message}`); }
} finally {
  await cleanup();
}

if (failures > 0) console.error(`FAILURES: ${failures}`);
process.exit(signalExitCode || (failures > 0 ? 1 : 0));
