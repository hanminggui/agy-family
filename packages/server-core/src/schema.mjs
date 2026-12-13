// Unified SQLite / Cloudflare D1 schema.
// Identical SQL works on both Cloudflare D1 and Node.js built-in node:sqlite.

// Google Family Group official seat limit: 1 family manager + up to 5 family members = 6 total.
export const MAX_FAMILY_MEMBERS = 6;

// Bump this whenever SCHEMA_STATEMENTS or the data migrations below change so every
// cold isolate re-runs ensureSchema() once. Already-migrated databases store it under
// settings.key = 'schema_version' and cold starts then cost a single D1 round-trip.
export const SCHEMA_VERSION = '2026-12-13';

export const SCHEMA_STATEMENTS = Object.freeze([
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    color TEXT NOT NULL DEFAULT '#2383e2',
    token_hash TEXT NOT NULL UNIQUE,
    expected_email_hash TEXT,
    email_hint TEXT,
    email_address TEXT,
    quota_pct REAL,
    daily_cap_usd REAL,
    weekly_cap_usd REAL,
    cycle_cap_usd REAL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    last_client_kind TEXT,
    last_client_version TEXT,
    last_email_hash TEXT,
    last_account_status TEXT,
    lock_mode TEXT NOT NULL DEFAULT 'auto',
    lock_reason TEXT,
    lock_until INTEGER,
    locked_at INTEGER,
    usage_since INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS usage_buckets (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    bucket_hour_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0,
    est_usd REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id, bucket_hour_ms, source, model)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_hour ON usage_buckets (bucket_hour_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_usage_buckets_member_hour ON usage_buckets (member_id, bucket_hour_ms)`,
  `CREATE TABLE IF NOT EXISTS credit_snapshots (
    id TEXT PRIMARY KEY,
    balance REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    recorded_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_credit_snapshots_time ON credit_snapshots (recorded_at DESC)`,
  `CREATE TABLE IF NOT EXISTS alert_log (
    alert_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS device_odometers (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    max_db_files INTEGER NOT NULL DEFAULT 0,
    max_all_time_steps INTEGER NOT NULL DEFAULT 0,
    max_all_time_tokens INTEGER NOT NULL DEFAULT 0,
    last_db_files INTEGER NOT NULL DEFAULT 0,
    last_all_time_steps INTEGER NOT NULL DEFAULT 0,
    last_all_time_tokens INTEGER NOT NULL DEFAULT 0,
    last_nonzero_at INTEGER,
    session_watermarks_json TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_drop_snapshots (
    id TEXT PRIMARY KEY,
    pool TEXT NOT NULL,
    mode TEXT NOT NULL,
    drop_pct REAL NOT NULL,
    remaining_pct REAL NOT NULL,
    reported_usd REAL NOT NULL DEFAULT 0,
    member_states_json TEXT NOT NULL,
    detected_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_quota_drop_snapshots_time ON quota_drop_snapshots (detected_at DESC)`,
  `CREATE TABLE IF NOT EXISTS quota_solo_baselines (
    pool TEXT PRIMARY KEY,
    remaining_pct REAL NOT NULL,
    reset_at INTEGER,
    observed_at INTEGER NOT NULL,
    member_totals_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS quota_solo_samples (
    id TEXT PRIMARY KEY,
    pool TEXT NOT NULL,
    member_id TEXT NOT NULL,
    member_name TEXT NOT NULL,
    drop_pct REAL NOT NULL,
    delta_usd REAL NOT NULL,
    delta_tokens INTEGER NOT NULL DEFAULT 0,
    usd_per_pct REAL NOT NULL,
    tokens_per_pct REAL NOT NULL DEFAULT 0,
    window_start_at INTEGER NOT NULL,
    window_end_at INTEGER NOT NULL,
    detected_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_time ON quota_solo_samples (detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_pool_member ON quota_solo_samples (pool, member_id, detected_at DESC)`,
  `CREATE TABLE IF NOT EXISTS integrity_events (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL,
    member_name TEXT NOT NULL,
    device_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'warn',
    summary TEXT NOT NULL,
    detected_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_integrity_events_time ON integrity_events (detected_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_integrity_events_member ON integrity_events (member_id, detected_at DESC)`,
  `CREATE TABLE IF NOT EXISTS member_devices (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    platform TEXT,
    client_kind TEXT,
    client_version TEXT,
    last_ip TEXT,
    last_country TEXT,
    last_city TEXT,
    last_seen_at INTEGER NOT NULL,
    first_seen_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_member_devices_member ON member_devices (member_id, last_seen_at DESC)`,
  `CREATE TABLE IF NOT EXISTS device_sync_coverage (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    through_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS quota_pool_changes (
    pool TEXT PRIMARY KEY,
    remaining_pct REAL NOT NULL,
    reset_at INTEGER,
    observed_at INTEGER NOT NULL,
    previous_pct REAL,
    previous_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS subscription_quotas (
    scope TEXT PRIMARY KEY,
    member_id TEXT,
    account_label TEXT,
    plan_tier TEXT,
    gemini_5h_pct REAL,
    gemini_5h_reset_at INTEGER,
    gemini_weekly_pct REAL,
    gemini_weekly_reset_at INTEGER,
    third_party_5h_pct REAL,
    third_party_5h_reset_at INTEGER,
    third_party_weekly_pct REAL,
    third_party_weekly_reset_at INTEGER,
    source TEXT,
    observed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_subscription_quotas_updated ON subscription_quotas (updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS auth_failures (
    bucket TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    last_failure_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_auth_failures_time ON auth_failures (last_failure_at)`,
  `CREATE TABLE IF NOT EXISTS web_tickets (
    ticket_hash TEXT PRIMARY KEY,
    member_id TEXT,
    scope TEXT NOT NULL DEFAULT 'member',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_tickets_expires ON web_tickets (expires_at)`,
  `CREATE TABLE IF NOT EXISTS web_sessions (
    session_hash TEXT PRIMARY KEY,
    member_id TEXT,
    token_hash_snapshot TEXT,
    scope TEXT NOT NULL DEFAULT 'member',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_member ON web_sessions (member_id)`,
  `CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions (expires_at)`,
]);

export const DEFAULT_SETTINGS = Object.freeze({
  boardTitle: 'Antigravity 家庭组',
  defaultDailyCapUsd: 10,
  defaultWeeklyCapUsd: 50,
  defaultCycleCapUsd: 150,
  cycleResetDay: 1,
  warnPct: 80,
  offlineAlertHours: 48,
  syncIntervalSeconds: 180,
  timezoneOffsetMin: 480,
  creditsPerUsd: 100,
  poolTotalCredits: 0,
  monthlyPlanCost: 0,
  monthlyPlanCurrency: 'USD',
  customPricing: null,
  pricingCache: null,
  webhookUrl: '',
  webhookType: 'auto',
  boardAccessMode: 'public',
  boardViewKey: '',
  maskPublicEmail: true,
  maskPublicIp: true,
  minClientVersion: '',
  overQuotaAction: 'notify',
  deployHookUrl: '',
  deployHookToken: '',
});

export async function ensureSchema(db) {
  for (const sql of SCHEMA_STATEMENTS) {
    await db.run(sql);
  }
  // Import old audit records once. Commits the table and its history together.
  const migrated = await db.get("SELECT name FROM sqlite_master WHERE type='table' AND name='device_version_state'");
  if (!migrated) {
    const migrationStmts = [
      { sql: `CREATE TABLE IF NOT EXISTS device_version_state (
          member_id TEXT NOT NULL, device_id TEXT NOT NULL,
          blocked_version TEXT, blocked_at INTEGER, block_revision INTEGER NOT NULL DEFAULT 0,
          success_version TEXT, success_at INTEGER,
          PRIMARY KEY (member_id, device_id)
        )`, params: [] },
      { sql: `INSERT OR IGNORE INTO device_version_state (member_id, device_id, success_version, success_at)
        SELECT member_id, device_id, client_version, last_seen_at FROM member_devices`, params: [] },
      { sql: `WITH blocks AS (
          SELECT member_id, device_id, MAX(detected_at) AS blocked_at FROM integrity_events
          WHERE kind='version.blocked' GROUP BY member_id, device_id
        ), ranked AS (
          SELECT b.*, d.device_id IS NOT NULL AS registered, ROW_NUMBER() OVER (
            PARTITION BY b.member_id, d.device_id IS NOT NULL ORDER BY b.blocked_at DESC, b.device_id
          ) AS position FROM blocks b LEFT JOIN member_devices d USING(member_id, device_id)
        )
        INSERT INTO device_version_state (member_id, device_id, blocked_at, block_revision)
        SELECT member_id, device_id, blocked_at, 1 FROM ranked WHERE registered OR position<=8
        ON CONFLICT(member_id, device_id) DO UPDATE SET blocked_at=excluded.blocked_at,
          block_revision=1,
          success_at=CASE WHEN excluded.blocked_at >= COALESCE(success_at, 0) THEN NULL ELSE success_at END,
          success_version=CASE WHEN excluded.blocked_at >= COALESCE(success_at, 0) THEN NULL ELSE success_version END
        WHERE block_revision=0`, params: [] },
    ];
    if (typeof db.batch === 'function') await db.batch(migrationStmts);
    else for (const s of migrationStmts) await db.run(s.sql, s.params);
  }
  // Legacy column upgrades for old self-hosted SQLite / Docker databases created before
  // these columns were added to CREATE TABLE above. packages/worker/migrations only runs
  // during Cloudflare deploys, so the Node/Docker path needs them here. They are part of
  // the one-time ensureSchema() migration and cost nothing on sentinel-skipped cold starts.
  for (const colSql of [
    "ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'member'",
    'ALTER TABLE members ADD COLUMN quota_pct REAL',
    'ALTER TABLE members ADD COLUMN expected_email_hash TEXT',
    'ALTER TABLE members ADD COLUMN email_hint TEXT',
    'ALTER TABLE members ADD COLUMN email_address TEXT',
    'ALTER TABLE members ADD COLUMN last_email_hash TEXT',
    'ALTER TABLE members ADD COLUMN last_account_status TEXT',
    "ALTER TABLE members ADD COLUMN lock_mode TEXT NOT NULL DEFAULT 'auto'",
    'ALTER TABLE members ADD COLUMN lock_reason TEXT',
    'ALTER TABLE members ADD COLUMN lock_until INTEGER',
    'ALTER TABLE members ADD COLUMN locked_at INTEGER',
    'ALTER TABLE members ADD COLUMN usage_since INTEGER',
    'ALTER TABLE device_odometers ADD COLUMN session_watermarks_json TEXT',
  ]) {
    try {
      await db.run(colSql);
    } catch {
      // Column already exists.
    }
  }
}

// Cheap cold-start sentinel: one settings lookup instead of the full ~45-statement
// ensureSchema() pass. A missing settings table (brand-new database) or any lookup error
// falls through to a full migration, then persists the version for later cold starts.
export async function ensureSchemaVersioned(db) {
  try {
    const row = await db.get("SELECT value FROM settings WHERE key = 'schema_version'");
    if (row && String(row.value) === SCHEMA_VERSION) return false;
  } catch {
    // Settings table does not exist yet on a fresh database.
  }
  await ensureSchema(db);
  await db.run(
    `INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [SCHEMA_VERSION, Date.now()],
  );
  return true;
}
