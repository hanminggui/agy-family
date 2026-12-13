import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createApp } from '../packages/server-core/src/index.mjs';
import { jsonRes } from '../packages/server-core/src/http-utils.mjs';
import { ensureSchemaVersioned, SCHEMA_VERSION } from '../packages/server-core/src/schema.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import workerEntry from '../packages/worker/src/index.mjs';

// Cloudflare D1 shim backed by node:sqlite that counts queries the way the Workers runtime
// counts D1 round-trips: every all()/first()/run() is 1, and batch() is 1 regardless of size.
function createCountingD1() {
  const sqlite = new DatabaseSync(':memory:');
  const stats = { roundTrips: 0 };

  const makeStmt = (sql) => {
    let bound = [];
    const execNow = () => {
      const ps = sqlite.prepare(sql);
      return bound.length > 0 ? ps.run(...bound) : ps.run();
    };
    const stmt = {
      _execNow: execNow,
      bind(...params) {
        bound = params;
        return stmt;
      },
      async all() {
        stats.roundTrips += 1;
        const ps = sqlite.prepare(sql);
        return { results: bound.length > 0 ? ps.all(...bound) : ps.all(), success: true };
      },
      async first() {
        stats.roundTrips += 1;
        const ps = sqlite.prepare(sql);
        return (bound.length > 0 ? ps.get(...bound) : ps.get()) ?? null;
      },
      async run() {
        stats.roundTrips += 1;
        const info = execNow();
        return { success: true, meta: { changes: info.changes } };
      },
    };
    return stmt;
  };

  return {
    stats,
    close: () => sqlite.close(),
    prepare: makeStmt,
    async batch(stmts) {
      stats.roundTrips += 1;
      const out = [];
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) out.push(s._execNow());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  };
}

test('OPTIONS preflight returns 204 with no body even when the database is unavailable', async () => {
  const brokenDb = {
    async all() {
      throw new Error('database unavailable');
    },
    async get() {
      throw new Error('database unavailable');
    },
    async run() {
      throw new Error('database unavailable');
    },
  };
  const app = createApp({ db: brokenDb, adminKey: 'preflight-admin-key' });
  for (const path of ['/', '/health', '/api/board', '/api/member/status', '/api/admin/x', '/api/auth/x']) {
    const res = await app(new Request(`https://board.test${path}`, { method: 'OPTIONS' }));
    assert.equal(res.status, 204, `OPTIONS ${path} must be 204`);
    assert.equal(await res.text(), '', `OPTIONS ${path} must not carry a body`);
  }

  const publicRes = await app(new Request('https://board.test/api/board', { method: 'OPTIONS' }));
  assert.equal(publicRes.headers.get('access-control-allow-origin'), '*');

  // jsonRes itself must never attach a body to any null-body status.
  for (const status of [204, 205, 304]) {
    const res = jsonRes({ ok: true }, status);
    assert.equal(res.status, status);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(await res.text(), '');
  }
});

test('first Worker request on an empty D1 creates every table, the legacy migration, and the version sentinel', async () => {
  const d1 = createCountingD1();
  try {
    const res = await workerEntry.fetch(new Request('https://board.test/health'), { DB: d1 });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    const tables = (await d1.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()).results.map(
      (row) => row.name,
    );
    for (const name of [
      'settings',
      'members',
      'usage_buckets',
      'device_odometers',
      'member_devices',
      'subscription_quotas',
      'web_sessions',
      'device_version_state',
    ]) {
      assert.ok(tables.includes(name), `missing table ${name}`);
    }

    const version = await d1.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
    assert.equal(version.value, SCHEMA_VERSION);
  } finally {
    d1.close();
  }
});

test('a fresh Worker isolate on a migrated database skips ensureSchema (<= 3 D1 round-trips) and serves HTTP', async () => {
  const d1 = createCountingD1();
  try {
    const env = { DB: d1, AGY_FAMILY_ADMIN_KEY: 'admin-test' };
    assert.equal((await workerEntry.fetch(new Request('https://board.test/health'), env)).status, 200);

    // A new binding wrapper is a new WeakSet key, i.e. a brand-new cold isolate sharing D1.
    env.DB = { prepare: (sql) => d1.prepare(sql), batch: (stmts) => d1.batch(stmts) };
    d1.stats.roundTrips = 0;

    const health = await workerEntry.fetch(new Request('https://board.test/health'), env);
    assert.equal(health.status, 200);
    assert.ok(
      d1.stats.roundTrips <= 3,
      `cold-start prologue should use at most 3 D1 round-trips, used ${d1.stats.roundTrips}`,
    );

    assert.equal((await workerEntry.fetch(new Request('https://board.test/'), env)).status, 200);
    assert.equal((await workerEntry.fetch(new Request('https://board.test/api/board'), env)).status, 200);
  } finally {
    d1.close();
  }
});

test('concurrent first requests on a cold isolate all succeed without sharing a migration promise', async () => {
  const d1 = createCountingD1();
  try {
    const env = { DB: d1 };
    assert.equal((await workerEntry.fetch(new Request('https://board.test/health'), env)).status, 200);

    // A new binding wrapper plus 20 simultaneous requests models an isolate that receives a
    // burst before any request has finished migrating. Sharing one promise across request
    // contexts triggers Cloudflare's cross-request promise error, so each request must check
    // the cheap sentinel itself.
    env.DB = { prepare: (sql) => d1.prepare(sql), batch: (stmts) => d1.batch(stmts) };
    d1.stats.roundTrips = 0;
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => workerEntry.fetch(new Request('https://board.test/health'), env)),
    );
    assert.deepEqual(
      responses.map((res) => res.status),
      Array(20).fill(200),
    );
    assert.ok(d1.stats.roundTrips <= 20 * 3, `unexpected D1 load: ${d1.stats.roundTrips} round-trips`);
  } finally {
    d1.close();
  }
});

test('legacy self-hosted SQLite databases still receive the column upgrades', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-family-legacy-'));
  const dbPath = join(dir, 'legacy.sqlite');
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE members (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE device_odometers (
      member_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      max_db_files INTEGER NOT NULL DEFAULT 0,
      max_all_time_steps INTEGER NOT NULL DEFAULT 0,
      max_all_time_tokens INTEGER NOT NULL DEFAULT 0,
      last_db_files INTEGER NOT NULL DEFAULT 0,
      last_all_time_steps INTEGER NOT NULL DEFAULT 0,
      last_all_time_tokens INTEGER NOT NULL DEFAULT 0,
      last_nonzero_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (member_id, device_id)
    );
  `);
  raw.close();

  const db = createSqliteAdapter(dbPath);
  try {
    await ensureSchemaVersioned(db);
    const memberCols = (await db.all('PRAGMA table_info(members)')).map((row) => row.name);
    for (const col of [
      'role',
      'quota_pct',
      'expected_email_hash',
      'email_hint',
      'email_address',
      'last_email_hash',
      'last_account_status',
      'lock_mode',
      'lock_reason',
      'lock_until',
      'locked_at',
      'usage_since',
    ]) {
      assert.ok(memberCols.includes(col), `legacy members is missing ${col}`);
    }
    const odometerCols = (await db.all('PRAGMA table_info(device_odometers)')).map((row) => row.name);
    assert.ok(odometerCols.includes('session_watermarks_json'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createApp reuses the schema version sentinel on a migrated database', async () => {
  const base = createSqliteAdapter(':memory:');
  const stats = { roundTrips: 0 };
  const counted = {
    all: (...args) => {
      stats.roundTrips += 1;
      return base.all(...args);
    },
    get: (...args) => {
      stats.roundTrips += 1;
      return base.get(...args);
    },
    run: (...args) => {
      stats.roundTrips += 1;
      return base.run(...args);
    },
    batch: (...args) => {
      stats.roundTrips += 1;
      return base.batch(...args);
    },
  };
  try {
    const first = createApp({ db: counted });
    assert.equal((await first(new Request('https://board.test/health'))).status, 200);
    assert.equal((await counted.get("SELECT value FROM settings WHERE key = 'schema_version'")).value, SCHEMA_VERSION);

    stats.roundTrips = 0;
    const cold = createApp({ db: counted });
    assert.equal((await cold(new Request('https://board.test/health'))).status, 200);
    assert.ok(
      stats.roundTrips <= 3,
      `migrated app startup should use at most 3 round-trips, used ${stats.roundTrips}`,
    );
  } finally {
    base.close();
  }
});
