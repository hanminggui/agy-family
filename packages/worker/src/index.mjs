// Cloudflare Workers + D1 entrypoint for agy-family.
// Zero npm runtime dependencies — runs cleanly on Cloudflare's free tier,
// including scheduled() Cron Triggers for proactive offline member alerts.

import { checkOfflineMembersAndAlert, createApp, syncServerPricingCache } from '../../server-core/src/index.mjs';
import { ensureSchemaVersioned } from '../../server-core/src/schema.mjs';

// Cache schema initialization per D1 binding instance within a Worker isolate so we do NOT
// burn DDL round-trips against D1 on every single HTTP request.
// We intentionally do NOT share an in-flight promise between requests: with the
// handle_cross_request_promise_resolution compatibility flag (on since 2025-05-01) a
// promise created by one request can never settle in another, which is what turned
// concurrent cold starts into intermittent 1101s. Concurrent first requests each run the
// cheap schema_version lookup instead, and the first completed one flips the cache.
const migratedBindings = new WeakSet();

export function createD1Adapter(d1) {
  if (!d1 || typeof d1.prepare !== 'function') {
    throw new Error('Cloudflare D1 binding "DB" is missing. Check wrangler.jsonc.');
  }
  const bindStmt = (sql, params = []) => (params.length > 0 ? d1.prepare(sql).bind(...params) : d1.prepare(sql));

  return {
    async all(sql, params = []) {
      const res = await bindStmt(sql, params).all();
      return Array.isArray(res?.results) ? res.results : [];
    },
    async get(sql, params = []) {
      const row = await bindStmt(sql, params).first();
      return row ?? null;
    },
    async run(sql, params = []) {
      return bindStmt(sql, params).run();
    },
    async batch(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      if (typeof d1.batch === 'function') {
        const prepared = statements.map((s) => bindStmt(s.sql, s.params || []));
        return d1.batch(prepared);
      }
      const results = [];
      for (const s of statements) {
        results.push(await bindStmt(s.sql, s.params || []).run());
      }
      return results;
    },
  };
}

async function ensureMigratedOnce(rawD1, db) {
  if (migratedBindings.has(rawD1)) return;
  await ensureSchemaVersioned(db);
  migratedBindings.add(rawD1);
}

function extractEnvDefaults(env = {}) {
  const envDefaults = {};
  if (env.BOARD_TITLE) envDefaults.boardTitle = env.BOARD_TITLE;
  if (env.BOARD_VIEW_KEY) envDefaults.boardViewKey = env.BOARD_VIEW_KEY;
  if (env.DEFAULT_DAILY_CAP_USD) envDefaults.defaultDailyCapUsd = Number(env.DEFAULT_DAILY_CAP_USD);
  if (env.DEFAULT_WEEKLY_CAP_USD) envDefaults.defaultWeeklyCapUsd = Number(env.DEFAULT_WEEKLY_CAP_USD);
  if (env.DEFAULT_CYCLE_CAP_USD) envDefaults.defaultCycleCapUsd = Number(env.DEFAULT_CYCLE_CAP_USD);
  if (env.TIMEZONE_OFFSET_MIN) envDefaults.timezoneOffsetMin = Number(env.TIMEZONE_OFFSET_MIN);
  if (env.CREDITS_PER_USD) envDefaults.creditsPerUsd = Number(env.CREDITS_PER_USD);
  if (env.DEPLOY_HOOK_URL) envDefaults.deployHookUrl = String(env.DEPLOY_HOOK_URL).trim();
  if (env.DEPLOY_HOOK_TOKEN) envDefaults.deployHookToken = String(env.DEPLOY_HOOK_TOKEN).trim();
  if (['1', 'true', 'yes'].includes(String(env.DISABLE_UPDATE_CHECK || '').trim().toLowerCase())) {
    envDefaults.disableUpdateCheck = true;
  }
  return envDefaults;
}

// A failed prologue used to surface as an opaque Cloudflare 1101 with no body and no log.
// Always answer with a retryable 503 and a structured log line instead.
function dbInitErrorResponse() {
  return new Response(JSON.stringify({ error: '数据库初始化失败，请稍后重试' }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '5',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

export default {
  async fetch(request, env) {
    try {
      const db = createD1Adapter(env.DB);
      // Preflight never touches D1, so it must keep answering 204 even while the database
      // is unavailable or a cold isolate is still migrating.
      if (request.method !== 'OPTIONS') {
        await ensureMigratedOnce(env.DB, db);
      }

      const app = createApp({
        db,
        adminKey: String(env.AGY_FAMILY_ADMIN_KEY || '').trim(),
        publicBaseUrl: String(env.PUBLIC_BASE_URL || '').trim(),
        envDefaults: extractEnvDefaults(env),
        runtime: 'cloudflare-workers',
        autoMigrate: false,
      });
      return await app(request);
    } catch (err) {
      console.error('[agy-family] init failed', err);
      return dbInitErrorResponse();
    }
  },

  async scheduled(_event, env, ctx) {
    try {
      const db = createD1Adapter(env.DB);
      await ensureMigratedOnce(env.DB, db);
      const work = Promise.allSettled([
        checkOfflineMembersAndAlert(db, { envDefaults: extractEnvDefaults(env) }),
        syncServerPricingCache(db, { force: false }),
      ]);
      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(work);
      } else {
        await work;
      }
    } catch (err) {
      console.error('[agy-family] init failed', err);
    }
  },
};
