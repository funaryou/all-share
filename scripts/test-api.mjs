// Isolated API check: migrations + Worker run only against a fresh temp dir.
// Local state (apps/api/.wrangler/state), remote, and .env values are untouched
// (default wrangler log level; --log-level debug is deliberately not used).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(root, 'apps/api');
const wrangler = path.join(apiDir, 'node_modules/.bin/wrangler');
const START_TIMEOUT_MS = 30000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Sample-route checks -------------------------------------------------
// Small self-contained block: delete together when the sample routes go (T04).
const sampleChecks = [
  {
    name: 'GET /',
    path: '/',
    status: 200,
    expect: (b) => b?.message === 'Hello from Hono + Cloudflare Workers!',
  },
  {
    name: 'GET /api/users',
    path: '/api/users',
    status: 200,
    expect: (b) =>
      Array.isArray(b) && b.length === 2 &&
      b.map((u) => u.name).sort().join(',') === 'Alice,Bob',
  },
  {
    name: 'GET /api/shares',
    path: '/api/shares',
    status: 200,
    expect: (b) =>
      Array.isArray(b) && b.length === 2 &&
      b.some((s) => s.title === 'Hello World'),
  },
  {
    name: 'GET /api/files',
    path: '/api/files',
    status: 200,
    expect: (b) => Array.isArray(b) && b.length === 0,
  },
];
// --------------------------------------------------------------------------

const checks = [
  ...sampleChecks,
  { name: 'GET /__no_such_route__', path: '/__no_such_route__', status: 404, expect: () => true },
];

let tmp = null;
let child = null;
let childGone = null;
let cleanupPromise = null;
let signalExitCode = 0;
let exitCode = 0;

// The worker is detached, so it owns its POSIX process group. Signal the group
// (not just the direct child) so grandchildren are covered too.
function killGroup(sig) {
  if (!child?.pid) return false;
  try {
    process.kill(-child.pid, sig);
    return true;
  } catch {
    return false; // group already gone
  }
}

async function stopChild() {
  if (!child?.pid) return;
  killGroup('SIGTERM');
  await Promise.race([childGone, delay(5000)]);
  // The direct child can exit before its group members; kill any survivors.
  if (killGroup('SIGKILL')) await Promise.race([childGone, delay(3000)]);
}

function cleanup() {
  if (!cleanupPromise) {
    cleanupPromise = (async () => {
      await stopChild();
      if (tmp) {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
        tmp = null;
      }
    })();
  }
  return cleanupPromise;
}

// Last resort for an early parent exit that skips the async cleanup path.
process.on('exit', () => {
  killGroup('SIGTERM');
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function onSignal(sig) {
  process.removeListener('SIGINT', onSigint);
  process.removeListener('SIGTERM', onSigterm);
  signalExitCode = sig === 'SIGINT' ? 130 : 143;
  cleanup().finally(() => process.exit(signalExitCode));
}
function onSigint() { onSignal('SIGINT'); }
function onSigterm() { onSignal('SIGTERM'); }
process.on('SIGINT', onSigint);
process.on('SIGTERM', onSigterm);

function startChild() {
  child = spawn(
    wrangler,
    ['dev', '--local', '--persist-to', tmp, '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0'],
    { cwd: apiDir, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  // Capture 'error' explicitly: an unhandled EventEmitter error would skip
  // cleanup and leave the temp directory behind.
  childGone = new Promise((resolve) => {
    child.once('error', (err) => resolve({ error: err }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

function waitForReady() {
  let out = '';
  return new Promise((resolve, reject) => {
    let timer = null;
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
      child.stdout.resume();
      child.stderr.resume();
      if (err) reject(err);
      else resolve(url);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    childGone.then((info) => {
      if (info.error) done(new Error(`wrangler spawn error: ${info.error.message}`));
      else done(new Error(`wrangler exited before ready (code=${info.code}, signal=${info.signal}):\n${out}`));
    });
    timer = setTimeout(() => {
      done(new Error(`wrangler not ready within ${START_TIMEOUT_MS}ms:\n${out}`));
    }, START_TIMEOUT_MS);
  });
}

async function check(base, c) {
  let res;
  try {
    res = await fetch(base + c.path, { signal: AbortSignal.timeout(5000) });
  } catch (e) {
    console.error(`FAIL ${c.name}: request error (${e.message})`);
    return false;
  }
  if (res.status !== c.status) {
    console.error(`FAIL ${c.name}: expected status ${c.status}, got ${res.status}`);
    return false;
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON response */ }
  let matched = false;
  try { matched = c.expect(body, text); } catch { matched = false; }
  if (!matched) {
    console.error(`FAIL ${c.name}: response body did not match the expectation (status ${res.status})`);
    return false;
  }
  console.log(`ok ${c.name} -> ${res.status}`);
  return true;
}

try {
  if (!existsSync(wrangler)) throw new Error(`wrangler not found: ${wrangler} (run bun install)`);
  tmp = await mkdtemp(path.join(os.tmpdir(), 'allshare-test-'));

  const migrate = spawnSync(
    wrangler,
    ['d1', 'migrations', 'apply', 'allshare-db', '--local', '--persist-to', tmp],
    { cwd: apiDir, encoding: 'utf8', timeout: 120000 },
  );
  if (migrate.error) throw migrate.error;
  if (migrate.status !== 0) {
    throw new Error(`migration failed (status ${migrate.status}):\n${(migrate.stdout ?? '') + (migrate.stderr ?? '')}`.slice(-4000));
  }
  console.log(`ok migrations applied to ${tmp}`);

  startChild();
  const base = await waitForReady();
  console.log(`ok worker ready: ${base}`);

  for (const c of checks) {
    if (!(await check(base, c))) exitCode = 1;
  }
} catch (e) {
  if (!signalExitCode) console.error(`FAIL ${e.message}`);
  exitCode = 1;
} finally {
  await cleanup();
}

process.exit(signalExitCode || exitCode);
