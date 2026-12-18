import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { hashPassword } from "./crypto.ts";
import { DEMO_SITE_CONFIG, type DemoFeedSeed } from "./data.ts";

const RESET_TABLES_IN_ORDER = [
  "entries_fts",
  "comments",
  "entry_tags",
  "entry_translations",
  "entry_stats",
  "entries",
  "tags",
  "moments",
  "friends",
  "media_variants",
  "media_assets",
  "analytics_buckets",
  "sessions",
  "api_tokens",
  "oauth_accounts",
  "users",
  "site_settings",
] as const;

const MAX_BATCH_STATEMENTS = 40;
const MAX_BATCH_PAYLOAD_CHARS = 250_000;

const DEFAULT_DEMO_MODULES: Record<string, boolean> = {
  "admin-console": true,
  auth: true,
  "oauth-github": true,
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
  if (cached) return cached;
  const computed = await hashPassword(password);
  passwordHashCache.set(password, computed);
  return computed;
}

async function getFooterHtml(prebuiltFooterHtml?: string): Promise<string> {
  if (prebuiltFooterHtml) return prebuiltFooterHtml;
  if (cachedFooterHtml === null) {
    cachedFooterHtml = (await renderMarkdownEdgeFallback(DEMO_SITE_CONFIG.siteFooterMd)).renderedHtml;
  }
  return cachedFooterHtml;
}

export async function executeBatchedStatements(
  db: RinD1Database,
  items: readonly QueuedStatement[],
): Promise<void> {
  if (items.length === 0) return;
  let chunk: RinD1PreparedStatement[] = [];
  let chunkChars = 0;

  for (const item of items) {
    if (
      chunk.length > 0 &&
      (chunk.length >= MAX_BATCH_STATEMENTS || chunkChars + item.weightChars > MAX_BATCH_PAYLOAD_CHARS)
    ) {
      await db.batch(chunk);
      chunk = [];
      chunkChars = 0;
    }
    chunk.push(item.stmt);
    chunkChars += item.weightChars;
  }
  if (chunk.length > 0) {
    await db.batch(chunk);
  }
}

export async function wipeTablesAndSeedAdmin(
  db: RinD1Database,
  username: string,
  passwordHash: string,
  nowIso: string,
): Promise<number> {
  const resetAndUserBatch = await db.batch<{ id: number }>([
    ...RESET_TABLES_IN_ORDER.map((table) => db.prepare(`DELETE FROM ${table}`)),
    db
      .prepare(
        "INSERT INTO users (username, display_name, email, avatar_url, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?) RETURNING id",
      )
      .bind(
        username,
        "Rin Demo",
        null,
        DEMO_SITE_CONFIG.siteAvatar,
        passwordHash,
        nowIso,
        nowIso,
      ),
  ]);

  const authorId = resetAndUserBatch[RESET_TABLES_IN_ORDER.length]?.results?.[0]?.id;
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
}

export async function buildSettingsAndTagsQueue(
  db: RinD1Database,
  options: BuildSettingsAndTagsOptions,
): Promise<QueuedStatement[]> {
  const { env, nextEpoch, signingSecret, seedFingerprint, prebuiltFooterHtml, allEntries, nowIso } =
    options;

  const rawThemeOverride =
    typeof env.RIN_DEMO_THEME === "string" ? env.RIN_DEMO_THEME.trim() : "";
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
    ["cache.epoch", nextEpoch, 1],
    ["auth.signing_secret", signingSecret, 0],
    ["demo.seed_fingerprint", seedFingerprint, 0],
  ];

  const uniqueTags = new Map<string, { name: string; createdAt: string }>();
  for (const entry of allEntries) {
    for (const tagName of entry.tags) {
      const tagSlug = slugifyTag(tagName);
      if (!uniqueTags.has(tagSlug)) {
        uniqueTags.set(tagSlug, { name: tagName, createdAt: entry.publishedAt });
      }
    }
  }

  return [
    ...settingsRows.map(([key, value, isPublic]) => {
      const json = JSON.stringify(value);
      return {
        stmt: db
          .prepare(
            "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
          )
          .bind(key, json, isPublic, nowIso),
        weightChars: key.length + json.length + 64,
      };
    }),
    ...[...uniqueTags.entries()].map(([tagSlug, info]) => ({
      stmt: db
        .prepare(
          "INSERT INTO tags (slug, name, created_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO NOTHING",
        )
        .bind(tagSlug, info.name, info.createdAt),
      weightChars: tagSlug.length + info.name.length + 64,
    })),
  ];
}
