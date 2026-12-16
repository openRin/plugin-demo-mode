import { BUILTIN_FEATURE_MANIFESTS, type RinD1Database } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { getDemoCredentials } from "./config.ts";
import { generateOpaqueToken, hashPassword } from "./crypto.ts";
import { DEMO_ENTRIES, DEMO_FRIENDS, DEMO_MOMENTS, DEMO_SITE_CONFIG } from "./data.ts";

const seededDbs = new WeakSet<RinD1Database>();
const seedingInFlight = new WeakMap<RinD1Database, Promise<boolean>>();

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

function daysAgoIso(daysAgo: number): string {
  return new Date(Date.now() - daysAgo * 86_400_000).toISOString();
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

  const footerHtml = renderMarkdownEdgeFallback(DEMO_SITE_CONFIG.siteFooterMd).renderedHtml;
  const settingsRows: Array<[string, unknown, number]> = [
    ["site.initialized", true, 1],
    ["site.name", DEMO_SITE_CONFIG.siteName, 1],
    ["site.description", DEMO_SITE_CONFIG.siteDescription, 1],
    ["site.avatar", DEMO_SITE_CONFIG.siteAvatar, 1],
    ["site.favicon", DEMO_SITE_CONFIG.siteFavicon, 1],
    ["site.footer", { footerMd: DEMO_SITE_CONFIG.siteFooterMd, footerHtml }, 1],
    ["site.page_size", 10, 1],
    ["theme.active", DEMO_SITE_CONFIG.activeThemeId, 1],
    [`theme.settings.${DEMO_SITE_CONFIG.activeThemeId}`, DEMO_SITE_CONFIG.themeSettings, 1],
    ["i18n.config", DEMO_SITE_CONFIG.i18n, 1],
    ["modules.states", defaultModulesState(), 1],
    ["cache.epoch", nextEpoch, 1],
    ["auth.signing_secret", signingSecret, 0],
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

  let welcomeEntryId: number | null = null;
  for (const entry of DEMO_ENTRIES) {
    const publishedAt = daysAgoIso(entry.daysAgo);
    const inserted = await db
      .prepare(
        "INSERT INTO entries (slug, type, status, author_id, cover_image, pinned, listed, published_at, created_at, updated_at) VALUES (?, ?, 'published', ?, NULL, ?, ?, ?, ?, ?) RETURNING id",
      )
      .bind(
        entry.slug,
        entry.type,
        authorId,
        entry.pinned ? 1 : 0,
        entry.listed ? 1 : 0,
        publishedAt,
        publishedAt,
        publishedAt,
      )
      .all<{ id: number }>();

    const entryId = inserted.results?.[0]?.id;
    if (!entryId) continue;
    if (entry.slug === "welcome-to-rin") {
      welcomeEntryId = entryId;
    }

    const compiled = entry.translations.map((tr) => ({
      ...tr,
      compiled: renderMarkdownEdgeFallback(tr.contentMd),
    }));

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
            idx,
            publishedAt,
          ),
      ),
      ...entry.tags.flatMap((tagName) => {
        const tagSlug = slugifyTag(tagName);
        return [
          db
            .prepare(
              "INSERT INTO tags (slug, name, created_at) VALUES (?, ?, ?) ON CONFLICT(slug) DO NOTHING",
            )
            .bind(tagSlug, tagName, publishedAt),
          db
            .prepare(
              "INSERT OR IGNORE INTO entry_tags (entry_id, tag_id, created_at) SELECT ?, id, ? FROM tags WHERE slug = ?",
            )
            .bind(entryId, publishedAt, tagSlug),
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
        .bind(entryId, entry.pv, nowIso),
    ];

    await db.batch(stmts);
  }

  const momentStmts = DEMO_MOMENTS.map((moment) => {
    const ts = daysAgoIso(moment.daysAgo);
    const zhCompiled = renderMarkdownEdgeFallback(moment.contentMd);
    const enCompiled = renderMarkdownEdgeFallback(moment.enContentMd);
    const translations = {
      en: { contentMd: moment.enContentMd, renderedHtml: enCompiled.renderedHtml },
    };
    return db
      .prepare(
        "INSERT INTO moments (author_id, content_md, rendered_html, media_json, translations_json, created_at, updated_at) VALUES (?, ?, ?, '[]', ?, ?, ?)",
      )
      .bind(authorId, moment.contentMd, zhCompiled.renderedHtml, JSON.stringify(translations), ts, ts);
  });

  const friendStmts = DEMO_FRIENDS.map((friend) =>
    db
      .prepare(
        "INSERT INTO friends (name, description, avatar_url, site_url, rss_url, user_id, status, health_status, last_checked_at, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, 'approved', 'healthy', ?, ?, ?, ?)",
      )
      .bind(
        friend.name,
        friend.description,
        friend.avatarUrl,
        friend.siteUrl,
        nowIso,
        friend.sortOrder,
        nowIso,
        nowIso,
      ),
  );

  await db.batch([...momentStmts, ...friendStmts]);

  if (welcomeEntryId) {
    const c1 = await db
      .prepare(
        "INSERT INTO comments (entry_id, user_id, parent_id, guest_name, guest_email, guest_website, content, status, created_at, updated_at) VALUES (?, NULL, NULL, ?, '', ?, ?, 'approved', ?, ?) RETURNING id",
      )
      .bind(
        welcomeEntryId,
        "Visitor",
        "https://openrin.org",
        "界面很清爽，准备在 Cloudflare Workers 上部署一个试试！",
        daysAgoIso(1),
        daysAgoIso(1),
      )
      .all<{ id: number }>();

    const parentId = c1.results?.[0]?.id ?? null;
    if (parentId) {
      await db
        .prepare(
          "INSERT INTO comments (entry_id, user_id, parent_id, guest_name, guest_email, guest_website, content, status, created_at, updated_at) VALUES (?, ?, ?, '', '', '', ?, 'approved', ?, ?)",
        )
        .bind(
          welcomeEntryId,
          authorId,
          parentId,
          "欢迎试用！只需 Worker + D1 免费版即可一键部署。",
          nowIso,
          nowIso,
        )
        .run();
    }
  }

  seededDbs.add(db);
  return { cacheEpoch: nextEpoch };
}

export async function ensureDemoSeeded(
  db: RinD1Database,
  env: Record<string, unknown>,
): Promise<boolean> {
  if (seededDbs.has(db)) {
    return false;
  }
  const existingTask = seedingInFlight.get(db);
  if (existingTask) {
    return existingTask;
  }

  const task = (async () => {
    try {
      const row = await db
        .prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1")
        .bind("site.initialized")
        .first<{ value_json?: string }>();
      if (row?.value_json === "true") {
        seededDbs.add(db);
        return false;
      }
      await resetDemoDatabase(db, env);
      return true;
    } finally {
      seedingInFlight.delete(db);
    }
  })();

  seedingInFlight.set(db, task);
  return task;
}
