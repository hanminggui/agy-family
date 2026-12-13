import { deviceVersionReports } from './version-reports.mjs';
import { USAGE_SOURCES } from '../../core/src/usage-sources.mjs';
// Framework-free Web Standard Fetch API server shared across Cloudflare Workers (D1)
// and Docker / Node.js (built-in node:sqlite).

import {
  HttpError,
  htmlRes,
  isHttpsRequest,
  jsonRes,
  resolveEffectiveMinClientVersion,
  safeDecodeURIComponent,
  SERVER_VERSION,
} from './http-utils.mjs';
import { handleAdminRoute } from './routes/admin.mjs';
import { createAuthHelpers, handleAuthRoute } from './routes/auth.mjs';
import { handleSyncRoute } from './routes/sync.mjs';
import { checkLatestRelease } from './release-check.mjs';
import { ensureSchemaVersioned } from './schema.mjs';
import {
  buildBoardCsv,
  buildBoardPayload,
  buildMemberDetailPayload,
  checkOfflineMembersAndAlert,
  evaluateQuotaProgress,
  getPeriodWindow,
  loadSettings,
  resolveFamilyQuotas,
  syncServerPricingCache,
} from './stats.mjs';
import { FAVICON_SVG, renderDashboardHtml } from './ui.mjs';

export { SERVER_VERSION };

export function createApp({
  db,
  adminKey = '',
  publicBaseUrl = '',
  envDefaults = {},
  runtime = 'node',
  serverVersion = SERVER_VERSION,
  fetchFn = globalThis.fetch,
  nowFn = () => Date.now(),
  autoMigrate = true,
  authRateLimit = { maxFailures: 5, windowMs: 120_000, lockMs: 60_000 },
} = {}) {
  let migrated = false;
  const auth = createAuthHelpers({ db, adminKey, publicBaseUrl, authRateLimit });
  const ctx = { db, adminKey, publicBaseUrl, envDefaults, runtime, serverVersion, fetchFn, auth };

  async function initIfNeeded() {
    if (autoMigrate && !migrated) {
      await ensureSchemaVersioned(db);
      migrated = true;
    }
  }

  return async function fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const reqIsHttps = isHttpsRequest(request, url, publicBaseUrl);
    const withTransportHeaders = (res) => {
      if (reqIsHttps && res && res.headers && !res.headers.has('Strict-Transport-Security')) {
        try {
          res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        } catch {
          // Ignore immutable header sets on synthetic responses.
        }
      }
      return res;
    };

    if (request.method === 'OPTIONS') {
      if (path.startsWith('/api/admin/') || path.startsWith('/api/auth/')) {
        return withTransportHeaders(new Response(null, { status: 204 }));
      }
      return withTransportHeaders(jsonRes({ ok: true }, 204));
    }

    await initIfNeeded();
    const now = nowFn();

    const handleRequest = async () => {
      // Health check
      if (request.method === 'GET' && path === '/health') {
        return jsonRes({ ok: true, version: serverVersion, runtime, time: now });
      }

      // Lightweight isolate-cached latest release check (zero D1 writes)
      if (request.method === 'GET' && path === '/api/release/latest') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const force = url.searchParams.get('force') === '1' && Boolean(access.viewer?.isAdmin);
        const rel = await checkLatestRelease({
          currentVersion: serverVersion,
          fetchFn,
          now,
          force,
          disabled: Boolean(envDefaults.disableUpdateCheck),
        });
        const isAdmin = Boolean(access.viewer?.isAdmin);
        const hookUrl = isAdmin ? String(settings.deployHookUrl || '').trim() : '';
        let deployHookHost = '';
        if (hookUrl) {
          try {
            deployHookHost = new URL(hookUrl).hostname;
          } catch {}
        }
        return jsonRes(
          {
            ...rel,
            runtime,
            ...(isAdmin ? { deployHookConfigured: Boolean(hookUrl), deployHookHost } : {}),
          },
          200,
          {},
          { allowCors: settings.boardAccessMode !== 'cli-only' },
        );
      }

      // Favicon (SVG icon served at both /favicon.svg and /favicon.ico)
      if (request.method === 'GET' && (path === '/favicon.svg' || path === '/favicon.ico')) {
        return new Response(FAVICON_SVG, {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      const authRes = await handleAuthRoute({ request, url, path, now, ctx });
      if (authRes) return authRes;

      // Dashboard Shell HTML
      if (request.method === 'GET' && path === '/') {
        const settings = await loadSettings(db, envDefaults);
        return htmlRes(renderDashboardHtml({ boardTitle: settings.boardTitle }));
      }

      // Board JSON
      if (request.method === 'GET' && path === '/api/board') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'today';
        const source = USAGE_SOURCES.includes(url.searchParams.get('source'))
          ? url.searchParams.get('source')
          : 'all';
        const board = await buildBoardPayload(db, { period, from, to, source, envDefaults, now });
        const payload = { ...board, serverVersion, viewer: access.viewer };
        const effectiveMinClientVersion = resolveEffectiveMinClientVersion(settings.minClientVersion);
        if (effectiveMinClientVersion && access.viewer.authenticated && (access.viewer.isAdmin || access.viewer.memberId)) {
          const reports = await deviceVersionReports(db, effectiveMinClientVersion, access.viewer.isAdmin ? null : access.viewer.memberId);
          payload.members = board.members.map(m => reports.has(m.id) ? {
            ...m, updateDeviceCount: reports.get(m.id).filter(d => ['blocked', 'update'].includes(d.status)).length,
          } : m);
        }
        return jsonRes(payload, 200, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
      }

      // Board CSV Settlement Export
      if (request.method === 'GET' && path === '/api/board/export.csv') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'cycle';
        const source = USAGE_SOURCES.includes(url.searchParams.get('source'))
          ? url.searchParams.get('source')
          : 'all';
        const board = await buildBoardPayload(db, { period, from, to, source, envDefaults, now });
        const csv = buildBoardCsv(board);
        const fileTag = period === 'custom' && board.window ? `${board.window.fromDate}_${board.window.toDate}` : period;
        return new Response(csv, {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="agy-family-${fileTag}.csv"`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      // Per-Member Drill-Down Detail
      const boardMemberMatch = path.match(/^\/api\/board\/member\/([^/]+)$/);
      if (request.method === 'GET' && boardMemberMatch) {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const memberId = safeDecodeURIComponent(boardMemberMatch[1]);
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'today';
        const detail = await buildMemberDetailPayload(db, memberId, { period, from, to, envDefaults, now });
        if (!detail) return jsonRes({ error: 'Member not found.' }, 404, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
        const effectiveMin = resolveEffectiveMinClientVersion(settings.minClientVersion);
        if (access.viewer.authenticated && (access.viewer.isAdmin || access.viewer.memberId === memberId)) {
          detail.versionReports = (await deviceVersionReports(db, effectiveMin, memberId)).get(memberId) || [];
          if (!effectiveMin || !detail.versionReports.some((r) => r.status === 'blocked')) {
            detail.recentIntegrityEvents = detail.recentIntegrityEvents.filter((e) => e.kind !== 'version.blocked');
          }
        } else {
          detail.recentIntegrityEvents = detail.recentIntegrityEvents.filter((e) => e.kind !== 'version.blocked');
        }
        return jsonRes({ ...detail, serverVersion: SERVER_VERSION }, 200, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
      }

      const syncRes = await handleSyncRoute({ request, url, path, now, ctx });
      if (syncRes) return syncRes;

      const adminRes = await handleAdminRoute({ request, url, path, now, ctx });
      if (adminRes) return adminRes;

      return jsonRes({ error: 'Not found.' }, 404);
    };

    try {
      return withTransportHeaders(await handleRequest());
    } catch (err) {
      if (err instanceof HttpError) {
        const allowCors = !path.startsWith('/api/admin/') && !path.startsWith('/api/auth/');
        return withTransportHeaders(jsonRes({ error: err.message }, err.status, {}, { allowCors }));
      }
      return withTransportHeaders(jsonRes({ error: 'Internal server error.' }, 500, {}, { allowCors: false }));
    }
  };
}

export { checkOfflineMembersAndAlert, evaluateQuotaProgress, getPeriodWindow, resolveFamilyQuotas, syncServerPricingCache };
