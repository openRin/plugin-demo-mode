import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { hashPassword } from "./crypto.ts";
import { DEMO_SITE_CONFIG, type DemoFeedSeed } from "./data.ts";
import { DEFAULT_ENTRY_NOTICE_CONFIG } from "./seed-ecosystem-data.ts";

// Preserve visit/browsing analytics (`analytics_buckets`, `analytics_events`,
// `analytics_dict`, `analytics_rollups`, `entry_stats`), baseline `entries` IDs,
// `users`, `sessions`, and diff-managed `site_settings`.
const RESET_TABLES_IN_ORDER = [
  "entries_fts",
  "comments",
  "entry_tags",
  "entry_translations",
  "tags",
  "moments",
  "friends",
  "media_variants",
  "media_assets",
  "api_tokens",
  "oauth_accounts",
] as const;

export const PRESERVED_SETTING_KEYS: ReadonlySet<string> = new Set([
  "cache.epoch",
  "auth.signing_secret",
  "demo.seed_fingerprint",
  "media.refs_indexed",
  "media.refs_backfilling",
  "entries.config",
  "r2.cache",
  "plugins.configs",
  "site.head",
  "site.seo",
  "ai.config",
  "storage.config",
  "webhook.config",
  "corsOrigins",
  "db_migrator.job",
]);

export const PRESERVED_SETTING_PREFIXES: readonly string[] = ["oauth", "turnstile"];

export function isPreservedSettingKey(key: string): boolean {
  if (PRESERVED_SETTING_KEYS.has(key)) return true;
  return PRESERVED_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export const ECOSYSTEM_SETTING_KEYS: ReadonlySet<string> = new Set([
  "reactions.config",
  "friend_circle.routes",
  "friend_circle.showcase_channels",
  "mediaShelf.config",
  "polls.settings",
  "downloads.settings",
  "showcase.home",
]);

export interface StoredSettingEntry {
  valueJson: string;
  isPublic: number;
}

const MAX_BATCH_STATEMENTS = 40;
const MAX_BATCH_PAYLOAD_CHARS = 250_000;
export const MAX_D1_BINDS_PER_STATEMENT = 100;

const DEFAULT_DEMO_MODULES: Record<string, boolean> = {
  "admin-console": true,
  auth: true,
  "oauth-oidc": true,
  turnstile: true,
  "renderer-jsx": true,
  themes: true,
  modules: true,
  notifications: true,
  mcp: true,
  entries: true,
  media: true,
  tags: true,
  comments: true,
  search: true,
  moments: true,
  friends: true,
  analytics: true,
  "analytics-insights": true,
  "ai-summary": false,
  importer: true,
  "demo-mode": true,
};

const MAX_PASSWORD_HASH_CACHE = 8;
const passwordHashCache = new Map<string, string>();
let cachedFooterHtml: string | null = null;

export interface QueuedStatement {
  stmt: RinD1PreparedStatement;
  weightChars: number;
}

export function slugifyTag(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || "tag";
}

function defaultModulesState(): Record<string, boolean> {
  return { ...DEFAULT_DEMO_MODULES };
}

export async function getCachedPasswordHash(
  password: string,
  prebuiltHash?: string,
): Promise<string> {
  if (password === "demo1234" && prebuiltHash) {
    return prebuiltHash;
  }
  const cached = passwordHashCache.get(password);
  if (cached) {
    passwordHashCache.delete(password);
    passwordHashCache.set(password, cached);
    return cached;
  }
  const computed = await hashPassword(password);
  if (passwordHashCache.size >= MAX_PASSWORD_HASH_CACHE) {
    const oldest = passwordHashCache.keys().next().value;
    if (oldest !== undefined) passwordHashCache.delete(oldest);
  }
  passwordHashCache.set(password, computed);
  return computed;
}

async function getFooterHtml(prebuiltFooterHtml?: string): Promise<string> {
  if (prebuiltFooterHtml) return prebuiltFooterHtml;
  if (cachedFooterHtml === null) {
    cachedFooterHtml = (await renderMarkdownEdgeFallback(DEMO_SITE_CONFIG.siteFooterMd))
      .renderedHtml;
  }
  return cachedFooterHtml;
}

export function buildMultiRowInsertStatements(
  db: RinD1Database,
  options: {
    prefix: string;
    rowPlaceholder: string;
    suffix?: string;
    rows: readonly (readonly unknown[])[];
    rowWeights?: readonly number[];
    defaultRowWeight?: number;
  },
): QueuedStatement[] {
  const { prefix, rowPlaceholder, suffix, rows, rowWeights, defaultRowWeight = 64 } = options;
  if (rows.length === 0) return [];
  const bindsPerRow = rows[0]!.length;
  if (bindsPerRow <= 0) return [];

  const maxRowsPerStmt = Math.max(1, Math.floor(MAX_D1_BINDS_PER_STATEMENT / bindsPerRow));
  const out: QueuedStatement[] = [];

  for (let i = 0; i < rows.length; i += maxRowsPerStmt) {
    const chunk = rows.slice(i, i + maxRowsPerStmt);
    const placeholders = chunk.map(() => rowPlaceholder).join(", ");
    const sql = suffix
      ? `${prefix} VALUES ${placeholders} ${suffix}`
      : `${prefix} VALUES ${placeholders}`;
    const binds: unknown[] = [];
    let weightChars = 0;
    for (let j = 0; j < chunk.length; j++) {
      binds.push(...chunk[j]!);
      weightChars += rowWeights?.[i + j] ?? defaultRowWeight;
    }
    out.push({
      stmt: db.prepare(sql).bind(...binds),
      weightChars,
    });
  }

  return out;
}

export async function executeBatchedStatementsWithResults<T = Record<string, unknown>>(
  db: RinD1Database,
  items: readonly QueuedStatement[],
): Promise<Array<{ results?: T[] }>> {
  if (items.length === 0) return [];
  const allResults: Array<{ results?: T[] }> = [];
  let chunk: RinD1PreparedStatement[] = [];
  let chunkChars = 0;

  for (const item of items) {
    if (
      chunk.length > 0 &&
      (chunk.length >= MAX_BATCH_STATEMENTS ||
        chunkChars + item.weightChars > MAX_BATCH_PAYLOAD_CHARS)
    ) {
      allResults.push(...((await db.batch<T>(chunk)) as Array<{ results?: T[] }>));
      chunk = [];
      chunkChars = 0;
    }
    chunk.push(item.stmt);
    chunkChars += item.weightChars;
  }
  if (chunk.length > 0) {
    allResults.push(...((await db.batch<T>(chunk)) as Array<{ results?: T[] }>));
  }
  return allResults;
}

export async function executeBatchedStatements(
  db: RinD1Database,
  items: readonly QueuedStatement[],
): Promise<void> {
  await executeBatchedStatementsWithResults(db, items);
}

export async function wipeTablesAndSeedAdmin(
  db: RinD1Database,
  username: string,
  passwordHash: string,
  nowIso: string,
  options?: { baselineEntrySlugs?: readonly string[]; existingTables?: ReadonlySet<string> },
): Promise<number> {
  const baselineSlugs = options?.baselineEntrySlugs ?? [];
  const existingTables = options?.existingTables;
  const extraCleanup: RinD1PreparedStatement[] = [];
  if (existingTables?.has("entry_revisions")) {
    extraCleanup.push(db.prepare("DELETE FROM entry_revisions"));
  }
  if (existingTables?.has("categories")) {
    extraCleanup.push(db.prepare("DELETE FROM categories"));
  }
  if (baselineSlugs.length > 0) {
    const placeholders = baselineSlugs.map(() => "?").join(", ");
    extraCleanup.push(
      db.prepare(`DELETE FROM entries WHERE slug NOT IN (${placeholders})`).bind(...baselineSlugs),
    );
  }
  const resetAndUserBatch = await db.batch<{ id: number }>([
    ...RESET_TABLES_IN_ORDER.map((table) => db.prepare(`DELETE FROM ${table}`)),
    ...extraCleanup,
    db.prepare("DELETE FROM users WHERE username != ?").bind(username),
    db
      .prepare(
        `INSERT INTO users (username, display_name, email, avatar_url, password_hash, role, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)
         ON CONFLICT(username) DO UPDATE SET
           display_name = excluded.display_name,
           avatar_url = excluded.avatar_url,
           password_hash = excluded.password_hash,
           role = 'admin',
           status = 'active',
           updated_at = excluded.updated_at
         RETURNING id`,
      )
      .bind(username, "Rin Demo", null, DEMO_SITE_CONFIG.siteAvatar, passwordHash, nowIso, nowIso),
  ]);

  const authorId = resetAndUserBatch[resetAndUserBatch.length - 1]?.results?.[0]?.id;
  if (!authorId) {
    throw new Error("Failed to seed demo admin user");
  }
  return authorId;
}

export interface BuildSettingsAndTagsOptions {
  env: Record<string, unknown>;
  nextEpoch: number;
  signingSecret: string;
  seedFingerprint: string;
  prebuiltFooterHtml?: string;
  allEntries: readonly DemoFeedSeed[];
  nowIso: string;
  existingSettings?: ReadonlyMap<string, StoredSettingEntry>;
  bumpEpoch?: boolean;
  includeSeedFingerprint?: boolean;
  includeSigningSecret?: boolean;
  pruneExtraSettings?: boolean;
}

export async function buildSettingsDiffQueue(
  db: RinD1Database,
  options: {
    env: Record<string, unknown>;
    nextEpoch?: number;
    signingSecret?: string;
    seedFingerprint?: string;
    prebuiltFooterHtml?: string;
    nowIso: string;
    existingSettings?: ReadonlyMap<string, StoredSettingEntry>;
    bumpEpoch?: boolean;
    includeSeedFingerprint?: boolean;
    includeSigningSecret?: boolean;
    pruneExtraSettings?: boolean;
  },
): Promise<{ settingsQueue: QueuedStatement[]; changedKeys: string[] }> {
  const {
    env,
    nextEpoch,
    signingSecret,
    seedFingerprint,
    prebuiltFooterHtml,
    nowIso,
    existingSettings,
    bumpEpoch = nextEpoch !== undefined,
    includeSeedFingerprint = seedFingerprint !== undefined,
    includeSigningSecret = signingSecret !== undefined,
    pruneExtraSettings = true,
  } = options;

  const rawThemeOverride = typeof env.RIN_DEMO_THEME === "string" ? env.RIN_DEMO_THEME.trim() : "";
  const activeThemeId = rawThemeOverride || DEMO_SITE_CONFIG.activeThemeId;
  const activeThemeSettings =
    activeThemeId === DEMO_SITE_CONFIG.activeThemeId ? DEMO_SITE_CONFIG.themeSettings : {};

  const footerHtml = await getFooterHtml(prebuiltFooterHtml);
  const settingsRows: Array<[string, unknown, number]> = [
    ["site.initialized", true, 1],
    ["site.name", DEMO_SITE_CONFIG.siteName, 1],
    ["site.description", DEMO_SITE_CONFIG.siteDescription, 1],
    ["site.avatar", DEMO_SITE_CONFIG.siteAvatar, 1],
    ["site.favicon", DEMO_SITE_CONFIG.siteFavicon, 1],
    ["site.footer", { footerMd: DEMO_SITE_CONFIG.siteFooterMd, footerHtml }, 1],
    ["site.page_size", 10, 1],
    ["theme.active", activeThemeId, 1],
    [`theme.settings.${activeThemeId}`, activeThemeSettings, 1],
    ["i18n.config", DEMO_SITE_CONFIG.i18n, 1],
    ["modules.states", defaultModulesState(), 1],
    ["entryNotice.config", DEFAULT_ENTRY_NOTICE_CONFIG, 1],
  ];
  if (bumpEpoch && nextEpoch !== undefined) {
    settingsRows.push(["cache.epoch", nextEpoch, 1]);
  }
  if (includeSigningSecret && signingSecret !== undefined) {
    settingsRows.push(["auth.signing_secret", signingSecret, 0]);
  }
  if (includeSeedFingerprint && seedFingerprint !== undefined) {
    settingsRows.push(["demo.seed_fingerprint", seedFingerprint, 0]);
  }

  const allowedKeys = new Set<string>([
    ...settingsRows.map(([k]) => k),
    ...PRESERVED_SETTING_KEYS,
    ...ECOSYSTEM_SETTING_KEYS,
  ]);
  const serializedSettings: Array<[string, string, number, string]> = [];
  const settingWeights: number[] = [];
  const changedKeys: string[] = [];

  for (const [key, value, isPublic] of settingsRows) {
    const json = JSON.stringify(value);
    const prev = existingSettings?.get(key);
    if (prev && prev.valueJson === json && prev.isPublic === isPublic) {
      continue;
    }
    serializedSettings.push([key, json, isPublic, nowIso]);
    settingWeights.push(key.length + json.length + 64);
    changedKeys.push(key);
  }

  const settingsQueue: QueuedStatement[] = [];
  if (pruneExtraSettings && existingSettings && existingSettings.size > 0) {
    const extraKeys: string[] = [];
    for (const key of existingSettings.keys()) {
      if (!allowedKeys.has(key) && !isPreservedSettingKey(key)) {
        extraKeys.push(key);
      }
    }
    if (extraKeys.length > 0) {
      for (let i = 0; i < extraKeys.length; i += MAX_D1_BINDS_PER_STATEMENT) {
        const chunk = extraKeys.slice(i, i + MAX_D1_BINDS_PER_STATEMENT);
        const placeholders = chunk.map(() => "?").join(", ");
        settingsQueue.push({
          stmt: db
            .prepare(`DELETE FROM site_settings WHERE key IN (${placeholders})`)
            .bind(...chunk),
          weightChars: 64 + chunk.length * 24,
        });
      }
    }
  }

  settingsQueue.push(
    ...buildMultiRowInsertStatements(db, {
      prefix: "INSERT INTO site_settings (key, value_json, is_public, updated_at)",
      rowPlaceholder: "(?, ?, ?, ?)",
      suffix:
        "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, is_public = excluded.is_public, updated_at = excluded.updated_at",
      rows: serializedSettings,
      rowWeights: settingWeights,
    }),
  );

  return { settingsQueue, changedKeys };
}

export function buildTagsQueue(
  db: RinD1Database,
  allEntries: readonly DemoFeedSeed[],
): QueuedStatement[] {
  const uniqueTags = new Map<string, { name: string; createdAt: string }>();
  for (const entry of allEntries) {
    for (const tagName of entry.tags) {
      const tagSlug = slugifyTag(tagName);
      if (!uniqueTags.has(tagSlug)) {
        uniqueTags.set(tagSlug, { name: tagName, createdAt: entry.publishedAt });
      }
    }
  }

  const tagRows: Array<[string, string, string]> = [];
  const tagWeights: number[] = [];
  for (const [tagSlug, info] of uniqueTags.entries()) {
    tagRows.push([tagSlug, info.name, info.createdAt]);
    tagWeights.push(tagSlug.length + info.name.length + 64);
  }

  return buildMultiRowInsertStatements(db, {
    prefix: "INSERT INTO tags (slug, name, created_at)",
    rowPlaceholder: "(?, ?, ?)",
    suffix: "ON CONFLICT(slug) DO UPDATE SET name = tags.name RETURNING id, slug",
    rows: tagRows,
    rowWeights: tagWeights,
  });
}

export async function buildSettingsAndTagsQueue(
  db: RinD1Database,
  options: BuildSettingsAndTagsOptions,
): Promise<{ settingsQueue: QueuedStatement[]; tagQueue: QueuedStatement[] }> {
  const { settingsQueue } = await buildSettingsDiffQueue(db, options);
  const tagQueue = buildTagsQueue(db, options.allEntries);
  return { settingsQueue, tagQueue };
}
