import { BUILTIN_FEATURE_MANIFESTS, type RinD1Database } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { getDemoCredentials } from "./config.ts";
import { generateOpaqueToken, hashPassword } from "./crypto.ts";
import {
  DEMO_SITE_CONFIG,
  type DemoCommentSeed,
  type DemoMediaManifestEntry,
  getDemoSeedData,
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

function defaultModulesState(): Record<string, boolean> {
  const states: Record<string, boolean> = { "demo-mode": true };
  for (const mod of BUILTIN_FEATURE_MANIFESTS) {
    states[mod.id] = mod.defaultEnabled;
  }
  return states;
}

async function readCurrentEpoch(db: RinD1Database): Promise<number> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1")
      .bind("cache.epoch")
      .first<{ value_json?: string }>();
    const parsed = row?.value_json ? Number(JSON.parse(row.value_json)) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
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

export async function resetDemoDatabase(
  db: RinD1Database,
  env: Record<string, unknown>,
): Promise<{ cacheEpoch: number }> {
  const creds = getDemoCredentials(env);
  const prevEpoch = await readCurrentEpoch(db);
  const nextEpoch = Math.max(1, prevEpoch + 1);
  const nowIso = new Date().toISOString();
  const passwordHash = await hashPassword(creds.password);
  const rawJwtSecret = typeof env.JWT_SECRET === "string" ? env.JWT_SECRET : "";
  const signingSecret = rawJwtSecret.length >= 16 ? rawJwtSecret : generateOpaqueToken(32);

  const seedData = getDemoSeedData();
  const mediaManifest = await readMediaManifest(db);
  const seedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);

  await db.batch(RESET_TABLES_IN_ORDER.map((table) => db.prepare(`DELETE FROM ${table}`)));

  const userRes = await db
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
    )
    .all<{ id: number }>();

  const authorId = userRes.results?.[0]?.id;
  if (!authorId) {
    throw new Error("Failed to seed demo admin user");
  }

  const mediaUrlMap = new Map<string, string>();
  for (const entry of Object.values(mediaManifest)) {
    const spec = seedData.images[entry.archivePath];
    if (!spec || spec.sha256 !== entry.sha256) continue;
    const insertedAsset = await db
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
      )
      .all<{ id: number }>();

    const assetId = insertedAsset.results?.[0]?.id;
    if (!assetId) continue;
    mediaUrlMap.set(entry.archivePath, entry.url);

    if (entry.variants.length > 0) {
      await db.batch(
        entry.variants.map((variant) =>
          db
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
        ),
      );
    }
  }

  const rawThemeOverride =
    typeof env.RIN_DEMO_THEME === "string" ? env.RIN_DEMO_THEME.trim() : "";
  const activeThemeId = rawThemeOverride || DEMO_SITE_CONFIG.activeThemeId;
  const activeThemeSettings =
    activeThemeId === DEMO_SITE_CONFIG.activeThemeId ? DEMO_SITE_CONFIG.themeSettings : {};

  const footerHtml = renderMarkdownEdgeFallback(DEMO_SITE_CONFIG.siteFooterMd).renderedHtml;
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

  await db.batch(
    settingsRows.map(([key, value, isPublic]) =>
      db
        .prepare(
          "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, ?)",
        )
        .bind(key, JSON.stringify(value), isPublic, nowIso),
    ),
  );

  const entryIdBySlug = new Map<string, number>();
  const allEntries = [...seedData.posts, ...seedData.pages];
  for (const entry of allEntries) {
    const resolvedCoverPath = resolveRelativeArchivePath(entry.baseDir, entry.cover);
    const coverImage = resolvedCoverPath
      ? (mediaUrlMap.get(resolvedCoverPath) ?? null)
      : entry.cover;

    const inserted = await db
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
      )
      .all<{ id: number }>();

    const entryId = inserted.results?.[0]?.id;
    if (!entryId) continue;
    entryIdBySlug.set(entry.slug, entryId);

    const compiled = entry.translations.map((tr) => {
      const contentMd = rewriteMarkdownImageRefs(tr.content, entry.baseDir, mediaUrlMap);
      return {
        ...tr,
        contentMd,
        compiled: renderMarkdownEdgeFallback(contentMd),
      };
    });

    const stmts = [
      ...compiled.map((item, idx) =>
        db
          .prepare(
            "INSERT INTO entry_translations (entry_id, locale, title, summary, content_md, rendered_html, toc_json, features_json, render_version, render_mode, plain_text, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            entryId,
            item.locale,
            item.title,
            item.summary,
            item.contentMd,
            item.compiled.renderedHtml,
            JSON.stringify(item.compiled.toc),
            JSON.stringify(item.compiled.features),
            item.compiled.renderVersion,
            item.compiled.renderMode,
            item.compiled.plainText,
            item.sortOrder ?? idx,
            entry.updatedAt,
          ),
      ),
      ...entry.tags.flatMap((tagName) => {
        const tagSlug = slugifyTag(tagName);
        return [
          db
            .prepare(
              "INSERT INTO tags (slug, name, created_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO NOTHING",
            )
            .bind(tagSlug, tagName, entry.publishedAt),
          db
            .prepare(
              "INSERT OR IGNORE INTO entry_tags (entry_id, tag_id, created_at) SELECT ?, id, ? FROM tags WHERE slug = ?",
            )
            .bind(entryId, entry.publishedAt, tagSlug),
        ];
      }),
      ...compiled.map((item) =>
        db
          .prepare(
            "INSERT INTO entries_fts (entry_id, locale, title, summary, plain_text) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(entryId, item.locale, item.title, item.summary, item.compiled.plainText),
      ),
      db
        .prepare(
          "INSERT INTO entry_stats (entry_id, pv, hll_data, updated_at) VALUES (?, ?, '', ?)",
        )
        .bind(entryId, deterministicPv(entry.slug), nowIso),
    ];

    await db.batch(stmts);
  }

  const momentStmts = seedData.moments.map((moment) => {
    const zhCompiled = renderMarkdownEdgeFallback(moment.content);
    const translations: Record<string, { contentMd: string; renderedHtml: string }> = {};
    for (const [loc, md] of Object.entries(moment.translations)) {
      translations[loc] = {
        contentMd: md,
        renderedHtml: renderMarkdownEdgeFallback(md).renderedHtml,
      };
    }
    const resolvedMedia = moment.mediaUrls
      .map((ref) => {
        const archivePath = resolveRelativeArchivePath(moment.baseDir, ref);
        return archivePath ? mediaUrlMap.get(archivePath) : ref;
      })
      .filter((u): u is string => Boolean(u));

    return db
      .prepare(
        "INSERT INTO moments (author_id, content_md, rendered_html, media_json, translations_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        authorId,
        moment.content,
        zhCompiled.renderedHtml,
        JSON.stringify(resolvedMedia),
        JSON.stringify(translations),
        moment.createdAt,
        moment.updatedAt,
      );
  });

  const friendStmts = seedData.friends.map((friend) =>
    db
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
  );

  if (momentStmts.length > 0 || friendStmts.length > 0) {
    await db.batch([...momentStmts, ...friendStmts]);
  }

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
  const seedData = getDemoSeedData();
  const mediaManifest = await readMediaManifest(db);
  const expectedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);

  let initialized = false;
  let storedFingerprint = "";
  try {
    const rows = await db
      .prepare("SELECT key, value_json FROM site_settings WHERE key IN ('site.initialized', 'demo.seed_fingerprint')")
      .all<{ key: string; value_json: string }>();
    for (const row of rows.results ?? []) {
      if (row.key === "site.initialized") {
        initialized = JSON.parse(row.value_json) === true;
      } else if (row.key === "demo.seed_fingerprint") {
        storedFingerprint = String(JSON.parse(row.value_json) ?? "");
      }
    }
  } catch {
    initialized = false;
  }

  if (initialized && storedFingerprint === expectedFingerprint) {
    return { seeded: false };
  }

  const res = await resetDemoDatabase(db, env);
  return { seeded: true, cacheEpoch: res.cacheEpoch };
}
