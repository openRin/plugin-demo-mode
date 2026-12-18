import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { getDemoCredentials } from "./config.ts";
import { generateOpaqueToken, hashPassword } from "./crypto.ts";
import {
  DEMO_SITE_CONFIG,
  type DemoCommentSeed,
  type DemoMediaManifestEntry,
  loadDemoSeedData,
  resolveRelativeArchivePath,
  rewriteMarkdownImageRefs,
} from "./data.ts";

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

const PLUGIN_ID = "demo-mode";
const MEDIA_MANIFEST_KEY = "media_manifest";
const MAX_BATCH_STATEMENTS = 40;
const MAX_BATCH_PAYLOAD_CHARS = 250_000;

const passwordHashCache = new Map<string, string>();
let cachedFooterHtml: string | null = null;

interface QueuedStatement {
  stmt: RinD1PreparedStatement;
  weightChars: number;
}

function slugifyTag(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || "tag";
}

function deterministicPv(slug: string): number {
  let h = 5381;
  for (let i = 0; i < slug.length; i++) {
    h = (Math.imul(h, 33) ^ slug.charCodeAt(i)) >>> 0;
  }
  return 140 + (h % 1650);
}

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

function defaultModulesState(): Record<string, boolean> {
  return { ...DEFAULT_DEMO_MODULES };
}

async function getCachedPasswordHash(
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

async function executeBatchedStatements(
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

export async function readMediaManifest(
  db: RinD1Database,
): Promise<Record<string, DemoMediaManifestEntry>> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
      .bind(PLUGIN_ID, MEDIA_MANIFEST_KEY)
      .first<{ value_json?: string }>();
    if (!row?.value_json) return {};
    const parsed = JSON.parse(row.value_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, DemoMediaManifestEntry>)
      : {};
  } catch {
    return {};
  }
}

export async function writeMediaManifestEntry(
  db: RinD1Database,
  entry: DemoMediaManifestEntry,
): Promise<Record<string, DemoMediaManifestEntry>> {
  const current = await readMediaManifest(db);
  const next: Record<string, DemoMediaManifestEntry> = {
    ...current,
    [entry.archivePath]: entry,
  };
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      "INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(plugin_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
    )
    .bind(PLUGIN_ID, MEDIA_MANIFEST_KEY, JSON.stringify(next), nowIso)
    .run();
  return next;
}

export function computeSeedFingerprint(
  contentHash: string,
  mediaManifest: Record<string, DemoMediaManifestEntry>,
): string {
  const mediaPart = Object.values(mediaManifest)
    .sort((a, b) => a.archivePath.localeCompare(b.archivePath))
    .map((m) => `${m.archivePath}:${m.sha256}:${m.url}:${m.variants.length}`)
    .join("|");
  let h = 2166136261;
  const input = `${contentHash}#${mediaPart}`;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${contentHash}:${(h >>> 0).toString(16).padStart(8, "0")}`;
}

function parseMediaManifestJson(raw: string | undefined): Record<string, DemoMediaManifestEntry> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, DemoMediaManifestEntry>)
      : {};
  } catch {
    return {};
  }
}

async function readInitialStateForReset(db: RinD1Database): Promise<{
  prevEpoch: number;
  mediaManifest: Record<string, DemoMediaManifestEntry>;
}> {
  try {
    const res = await db.batch<{ value_json?: string }>([
      db.prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1").bind("cache.epoch"),
      db
        .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
        .bind(PLUGIN_ID, MEDIA_MANIFEST_KEY),
    ]);
    const epochRaw = res[0]?.results?.[0]?.value_json;
    const parsedEpoch = epochRaw ? Number(JSON.parse(epochRaw)) : 0;
    const prevEpoch = Number.isFinite(parsedEpoch) && parsedEpoch > 0 ? parsedEpoch : 0;
    const mediaManifest = parseMediaManifestJson(res[1]?.results?.[0]?.value_json);
    return { prevEpoch, mediaManifest };
  } catch {
    return { prevEpoch: 0, mediaManifest: await readMediaManifest(db) };
  }
}

export async function resetDemoDatabase(
  db: RinD1Database,
  env: Record<string, unknown>,
  preloaded?: { prevEpoch: number; mediaManifest: Record<string, DemoMediaManifestEntry> },
): Promise<{ cacheEpoch: number }> {
  const creds = getDemoCredentials(env);
  const { prevEpoch, mediaManifest } = preloaded ?? (await readInitialStateForReset(db));
  const nextEpoch = Math.max(1, prevEpoch + 1);
  const nowIso = new Date().toISOString();
  const seedData = await loadDemoSeedData();
  const passwordHash = await getCachedPasswordHash(creds.password, seedData.defaultPasswordHash);
  const rawJwtSecret = typeof env.JWT_SECRET === "string" ? env.JWT_SECRET : "";
  const signingSecret = rawJwtSecret.length >= 16 ? rawJwtSecret : generateOpaqueToken(32);

  const seedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);

  // Batch 2: Wipe tables + insert admin user
  const resetAndUserBatch = await db.batch<{ id: number }>([
    ...RESET_TABLES_IN_ORDER.map((table) => db.prepare(`DELETE FROM ${table}`)),
    db
      .prepare(
        "INSERT INTO users (username, display_name, email, avatar_url, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?) RETURNING id",
      )
      .bind(
        creds.username,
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

  // Batch 3: Insert all valid media_assets in 1 batch
  const validMedia = Object.values(mediaManifest).filter((entry) => {
    const spec = seedData.images[entry.archivePath];
    return Boolean(spec && spec.sha256 === entry.sha256);
  });

  const mediaUrlMap = new Map<string, string>();
  const variantQueue: QueuedStatement[] = [];
  if (validMedia.length > 0) {
    const insertedAssets = await db.batch<{ id: number }>(
      validMedia.map((entry) => {
        const spec = seedData.images[entry.archivePath]!;
        return db
          .prepare(
            "INSERT INTO media_assets (key, url, mime_type, size_bytes, storage_backend, uploader_id, created_at, width, height) VALUES (?, ?, ?, ?, 'r2', ?, ?, ?, ?) RETURNING id",
          )
          .bind(
            entry.key,
            entry.url,
            entry.mimeType,
            entry.sizeBytes,
            authorId,
            nowIso,
            entry.width ?? spec.width,
            entry.height ?? spec.height,
          );
      }),
    );

    validMedia.forEach((entry, idx) => {
      const assetId = insertedAssets[idx]?.results?.[0]?.id;
      if (!assetId) return;
      mediaUrlMap.set(entry.archivePath, entry.url);
      for (const variant of entry.variants) {
        variantQueue.push({
          stmt: db
            .prepare(
              "INSERT INTO media_variants (asset_id, preset, width, height, key, url, mime_type, size_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(
              assetId,
              variant.preset,
              variant.width,
              variant.height,
              variant.key,
              variant.url,
              variant.mimeType,
              variant.sizeBytes,
              nowIso,
            ),
          weightChars: 240,
        });
      }
    });
  }

  // Batch 4: Insert media_variants + site_settings + unique tags
  const rawThemeOverride =
    typeof env.RIN_DEMO_THEME === "string" ? env.RIN_DEMO_THEME.trim() : "";
  const activeThemeId = rawThemeOverride || DEMO_SITE_CONFIG.activeThemeId;
  const activeThemeSettings =
    activeThemeId === DEMO_SITE_CONFIG.activeThemeId ? DEMO_SITE_CONFIG.themeSettings : {};

  const footerHtml = await getFooterHtml(seedData.footerHtml);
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

  const allEntries = [...seedData.posts, ...seedData.pages];
  const uniqueTags = new Map<string, { name: string; createdAt: string }>();
  for (const entry of allEntries) {
    for (const tagName of entry.tags) {
      const tagSlug = slugifyTag(tagName);
      if (!uniqueTags.has(tagSlug)) {
        uniqueTags.set(tagSlug, { name: tagName, createdAt: entry.publishedAt });
      }
    }
  }

  const setupQueue: QueuedStatement[] = [
    ...variantQueue,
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
  await executeBatchedStatements(db, setupQueue);

  // Batch 5: Insert all entries (posts + pages) in 1 batch
  const entryIdBySlug = new Map<string, number>();
  if (allEntries.length > 0) {
    const insertedEntries = await db.batch<{ id: number }>(
      allEntries.map((entry) => {
        const resolvedCoverPath = resolveRelativeArchivePath(entry.baseDir, entry.cover);
        const coverImage = resolvedCoverPath
          ? (mediaUrlMap.get(resolvedCoverPath) ?? null)
          : entry.cover;
        return db
          .prepare(
            "INSERT INTO entries (slug, type, status, author_id, cover_image, pinned, listed, published_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
          )
          .bind(
            entry.slug,
            entry.type,
            entry.status,
            authorId,
            coverImage,
            entry.pinned ? 1 : 0,
            entry.listed ? 1 : 0,
            entry.publishedAt,
            entry.createdAt,
            entry.updatedAt,
          );
      }),
    );

    allEntries.forEach((entry, idx) => {
      const id = insertedEntries[idx]?.results?.[0]?.id;
      if (id) entryIdBySlug.set(entry.slug, id);
    });
  }

  // Batches 6..N: Queue all translations, entry_tags, entries_fts, entry_stats, moments, friends
  const contentQueue: QueuedStatement[] = [];
  for (const entry of allEntries) {
    const entryId = entryIdBySlug.get(entry.slug);
    if (!entryId) continue;

    for (let idx = 0; idx < entry.translations.length; idx++) {
      const tr = entry.translations[idx]!;
      const contentMd = rewriteMarkdownImageRefs(tr.content, entry.baseDir, mediaUrlMap);
      const pre = tr.compiled;
      const compiled = pre
        ? {
            renderedHtml: rewriteMarkdownImageRefs(pre.renderedHtml, entry.baseDir, mediaUrlMap),
            toc: pre.toc,
            features: pre.features,
            renderVersion: pre.renderVersion,
            renderMode: pre.renderMode,
            plainText: pre.plainText,
          }
        : await renderMarkdownEdgeFallback(contentMd);
      const tocJson = JSON.stringify(compiled.toc);
      const featuresJson = JSON.stringify(compiled.features);

      contentQueue.push({
        stmt: db
          .prepare(
            "INSERT INTO entry_translations (entry_id, locale, title, summary, content_md, rendered_html, toc_json, features_json, render_version, render_mode, plain_text, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            entryId,
            tr.locale,
            tr.title,
            tr.summary,
            contentMd,
            compiled.renderedHtml,
            tocJson,
            featuresJson,
            compiled.renderVersion,
            compiled.renderMode,
            compiled.plainText,
            tr.sortOrder ?? idx,
            entry.updatedAt,
          ),
        weightChars:
          tr.title.length +
          tr.summary.length +
          contentMd.length +
          compiled.renderedHtml.length +
          compiled.plainText.length +
          tocJson.length +
          128,
      });

      contentQueue.push({
        stmt: db
          .prepare(
            "INSERT INTO entries_fts (entry_id, locale, title, summary, plain_text) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(entryId, tr.locale, tr.title, tr.summary, compiled.plainText),
        weightChars: tr.title.length + tr.summary.length + compiled.plainText.length + 64,
      });
    }

    for (const tagName of entry.tags) {
      const tagSlug = slugifyTag(tagName);
      contentQueue.push({
        stmt: db
          .prepare(
            "INSERT OR IGNORE INTO entry_tags (entry_id, tag_id, created_at) SELECT ?, id, ? FROM tags WHERE slug = ?",
          )
          .bind(entryId, entry.publishedAt, tagSlug),
        weightChars: tagSlug.length + 64,
      });
    }

    contentQueue.push({
      stmt: db
        .prepare(
          "INSERT INTO entry_stats (entry_id, pv, hll_data, updated_at) VALUES (?, ?, '', ?)",
        )
        .bind(entryId, deterministicPv(entry.slug), nowIso),
      weightChars: 64,
    });
  }

  for (const moment of seedData.moments) {
    const zhRendered =
      moment.compiled?.renderedHtml ?? (await renderMarkdownEdgeFallback(moment.content)).renderedHtml;
    const translations: Record<string, { contentMd: string; renderedHtml: string }> = {};
    for (const [loc, md] of Object.entries(moment.translations)) {
      translations[loc] = {
        contentMd: md,
        renderedHtml:
          moment.compiledTranslations[loc]?.renderedHtml ??
          (await renderMarkdownEdgeFallback(md)).renderedHtml,
      };
    }
    const resolvedMedia = moment.mediaUrls
      .map((ref) => {
        const archivePath = resolveRelativeArchivePath(moment.baseDir, ref);
        return archivePath ? mediaUrlMap.get(archivePath) : ref;
      })
      .filter((u): u is string => Boolean(u));
    const mediaJson = JSON.stringify(resolvedMedia);
    const translationsJson = JSON.stringify(translations);

    contentQueue.push({
      stmt: db
        .prepare(
          "INSERT INTO moments (author_id, content_md, rendered_html, media_json, translations_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          authorId,
          moment.content,
          zhRendered,
          mediaJson,
          translationsJson,
          moment.createdAt,
          moment.updatedAt,
        ),
      weightChars: moment.content.length + zhRendered.length + mediaJson.length + translationsJson.length + 64,
    });
  }

  for (const friend of seedData.friends) {
    contentQueue.push({
      stmt: db
        .prepare(
          "INSERT INTO friends (name, description, avatar_url, site_url, rss_url, user_id, status, health_status, last_checked_at, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, 'healthy', ?, ?, ?, ?)",
        )
        .bind(
          friend.name,
          friend.desc,
          friend.avatar,
          friend.url,
          friend.status ?? "approved",
          nowIso,
          friend.sortOrder,
          nowIso,
          nowIso,
        ),
      weightChars: friend.name.length + friend.desc.length + friend.url.length + 128,
    });
  }

  await executeBatchedStatements(db, contentQueue);

  // Final 1-2 batches: comments (top-level then replies)
  const resolvedComments = seedData.comments
    .map((comment) => ({
      comment,
      entryId: entryIdBySlug.get(comment.entrySlug),
    }))
    .filter((item): item is { comment: DemoCommentSeed; entryId: number } => Boolean(item.entryId));

  const topLevel = resolvedComments.filter((item) => item.comment.parentId === null);
  const replies = resolvedComments.filter((item) => item.comment.parentId !== null);
  const commentIdMap = new Map<number, number>();

  if (topLevel.length > 0) {
    const insertedTop = await db.batch<{ id: number }>(
      topLevel.map(({ comment, entryId }) => {
        const isAuthor = comment.authorUsername === creds.username;
        return db
          .prepare(
            "INSERT INTO comments (entry_id, user_id, parent_id, guest_name, guest_email, guest_website, content, status, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
          )
          .bind(
            entryId,
            isAuthor ? authorId : null,
            isAuthor ? "" : (comment.guestName ?? ""),
            isAuthor ? "" : (comment.guestEmail ?? ""),
            isAuthor ? "" : (comment.guestWebsite ?? ""),
            comment.content,
            comment.status || "approved",
            comment.createdAt,
            comment.createdAt,
          );
      }),
    );

    topLevel.forEach(({ comment }, idx) => {
      const dbId = insertedTop[idx]?.results?.[0]?.id;
      if (dbId) commentIdMap.set(comment.id, dbId);
    });
  }

  if (replies.length > 0) {
    const replyStmts = replies.flatMap(({ comment, entryId }) => {
      const parentDbId = comment.parentId !== null ? commentIdMap.get(comment.parentId) : undefined;
      if (!parentDbId) return [];
      const isAuthor = comment.authorUsername === creds.username;
      return [
        db
          .prepare(
            "INSERT INTO comments (entry_id, user_id, parent_id, guest_name, guest_email, guest_website, content, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            entryId,
            isAuthor ? authorId : null,
            parentDbId,
            isAuthor ? "" : (comment.guestName ?? ""),
            isAuthor ? "" : (comment.guestEmail ?? ""),
            isAuthor ? "" : (comment.guestWebsite ?? ""),
            comment.content,
            comment.status || "approved",
            comment.createdAt,
            comment.createdAt,
          ),
      ];
    });
    if (replyStmts.length > 0) {
      await db.batch(replyStmts);
    }
  }

  return { cacheEpoch: nextEpoch };
}

export async function seedDemoIfUninitialized(
  db: RinD1Database,
  env: Record<string, unknown>,
): Promise<{ seeded: boolean; cacheEpoch?: number }> {
  const seedData = await loadDemoSeedData();
  let initialized = false;
  let storedFingerprint = "";
  let prevEpoch = 0;
  let mediaManifest: Record<string, DemoMediaManifestEntry> = {};

  try {
    const res = await db.batch<{ key?: string; value_json?: string }>([
      db.prepare(
        "SELECT key, value_json FROM site_settings WHERE key IN ('site.initialized', 'demo.seed_fingerprint', 'cache.epoch')",
      ),
      db
        .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
        .bind(PLUGIN_ID, MEDIA_MANIFEST_KEY),
    ]);
    for (const row of res[0]?.results ?? []) {
      if (row.key === "site.initialized") {
        initialized = row.value_json ? JSON.parse(row.value_json) === true : false;
      } else if (row.key === "demo.seed_fingerprint") {
        storedFingerprint = String(row.value_json ? (JSON.parse(row.value_json) ?? "") : "");
      } else if (row.key === "cache.epoch") {
        const parsed = row.value_json ? Number(JSON.parse(row.value_json)) : 0;
        prevEpoch = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      }
    }
    mediaManifest = parseMediaManifestJson(res[1]?.results?.[0]?.value_json);
  } catch {
    initialized = false;
    mediaManifest = await readMediaManifest(db);
  }

  const expectedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);
  if (initialized && storedFingerprint === expectedFingerprint) {
    return { seeded: false };
  }

  const res = await resetDemoDatabase(db, env, { prevEpoch, mediaManifest });
  return { seeded: true, cacheEpoch: res.cacheEpoch };
}
