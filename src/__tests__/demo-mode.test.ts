import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { RENDER_VERSION } from "@openrin/markdown/edge";
import { getDemoSeedArchive } from "../server/data.ts";
import { demoApiMiddleware } from "../server/guard.ts";
import plugin, { createDemoApiRoutes } from "../index.ts";
import { resetDemoDatabase, seedDemoIfUninitialized } from "../server/seed.ts";

const SCHEMA_SQL = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  email TEXT,
  avatar_url TEXT,
  password_hash TEXT,
  role TEXT DEFAULT 'member' NOT NULL,
  status TEXT DEFAULT 'active' NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE oauth_accounts (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL);
CREATE TABLE api_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  type TEXT DEFAULT 'post' NOT NULL,
  status TEXT DEFAULT 'draft' NOT NULL,
  author_id INTEGER NOT NULL,
  cover_image TEXT,
  pinned INTEGER DEFAULT 0 NOT NULL,
  listed INTEGER DEFAULT 1 NOT NULL,
  published_at TEXT,
  created_at TEXT DEFAULT '' NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE entry_translations (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  entry_id INTEGER NOT NULL,
  locale TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT DEFAULT '' NOT NULL,
  ai_summary TEXT,
  content_md TEXT DEFAULT '' NOT NULL,
  rendered_html TEXT DEFAULT '' NOT NULL,
  toc_json TEXT DEFAULT '[]' NOT NULL,
  features_json TEXT DEFAULT '{}' NOT NULL,
  render_version INTEGER DEFAULT 1 NOT NULL,
  render_mode TEXT DEFAULT 'edge-fallback' NOT NULL,
  plain_text TEXT DEFAULT '' NOT NULL,
  sort_order INTEGER DEFAULT 0 NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE entry_tags (
  entry_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL,
  PRIMARY KEY (entry_id, tag_id)
);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  entry_id INTEGER NOT NULL,
  user_id INTEGER,
  parent_id INTEGER,
  guest_name TEXT DEFAULT '' NOT NULL,
  guest_email TEXT DEFAULT '' NOT NULL,
  guest_website TEXT DEFAULT '' NOT NULL,
  content TEXT NOT NULL,
  status TEXT DEFAULT 'approved' NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE moments (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  author_id INTEGER NOT NULL,
  content_md TEXT NOT NULL,
  rendered_html TEXT NOT NULL,
  media_json TEXT DEFAULT '[]' NOT NULL,
  translations_json TEXT DEFAULT '{}' NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE friends (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '' NOT NULL,
  avatar_url TEXT NOT NULL,
  site_url TEXT NOT NULL,
  rss_url TEXT,
  user_id INTEGER,
  status TEXT DEFAULT 'pending' NOT NULL,
  health_status TEXT DEFAULT 'unknown' NOT NULL,
  last_checked_at TEXT,
  sort_order INTEGER DEFAULT 0 NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE entry_stats (
  entry_id INTEGER PRIMARY KEY NOT NULL,
  pv INTEGER DEFAULT 0 NOT NULL,
  hll_data TEXT DEFAULT '' NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE media_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  url TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_backend TEXT DEFAULT 'r2' NOT NULL,
  uploader_id INTEGER,
  created_at TEXT DEFAULT '' NOT NULL,
  width INTEGER,
  height INTEGER
);
CREATE TABLE media_variants (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  asset_id INTEGER NOT NULL,
  preset TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  key TEXT NOT NULL,
  url TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT DEFAULT '' NOT NULL
);
CREATE TABLE plugin_kv (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);
CREATE TABLE analytics_buckets (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
CREATE TABLE site_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  is_public INTEGER DEFAULT 0 NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE VIRTUAL TABLE entries_fts USING fts5(entry_id UNINDEXED, locale UNINDEXED, title, summary, plain_text);
`;

function createMockD1(sqlite: Database): RinD1Database & { subrequests: number } {
  let inBatch = false;
  const db: RinD1Database & { subrequests: number } = {
    subrequests: 0,
    prepare: (q) => makeStmt(q),
    async batch(stmts) {
      db.subrequests += 1;
      inBatch = true;
      try {
        const res = [];
        for (const s of stmts) res.push(await s.all());
        return res as never;
      } finally {
        inBatch = false;
      }
    },
  };

  const makeStmt = (sql: string, bound: unknown[] = []): RinD1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      if (!inBatch) db.subrequests += 1;
      return (sqlite.prepare(sql).get(...(bound as [])) as T | null) ?? null;
    },
    async all<T = Record<string, unknown>>() {
      if (!inBatch) db.subrequests += 1;
      const trimmed = sql.trimStart().toUpperCase();
      const isDml = trimmed.startsWith("INSERT") || trimmed.startsWith("DELETE");
      if (isDml && !/\bRETURNING\b/i.test(sql)) {
        sqlite.prepare(sql).run(...(bound as []));
        return { results: [] as T[], success: true };
      }
      return { results: sqlite.prepare(sql).all(...(bound as [])) as T[], success: true };
    },
    async run() {
      if (!inBatch) db.subrequests += 1;
      sqlite.prepare(sql).run(...(bound as []));
      return { results: [], success: true };
    },
  });

  return db;
}

describe("@openrin/plugin-demo-mode", () => {
  test("seeds rin-export-v2 archive, syncs media via /media, and preserves plugin_kv across resets", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);

    let nextAssetId = 1;
    const routes = createDemoApiRoutes({
      getInternalFetch: () => async (req) => {
        const mwRes = await demoApiMiddleware(
          {
            req: {
              method: req.method,
              url: req.url,
              raw: req,
              header: (name: string) => req.headers.get(name) ?? undefined,
            },
            json: (data: unknown, status = 200) =>
              new Response(JSON.stringify(data), { status }),
          } as never,
          async () => {},
        );
        if (mwRes instanceof Response) return mwRes;

        const form = await req.formData();
        const file = form.get("file") as File;
        const id = nextAssetId++;
        const key = `uploads/2026/06/asset-${id}-${file.name}`;
        return new Response(
          JSON.stringify({
            item: {
              id,
              key,
              url: `/blob/${key}`,
              mimeType: file.type,
              sizeBytes: file.size,
              width: Number(form.get("width") ?? 1440),
              height: Number(form.get("height") ?? 960),
              variants: [
                {
                  preset: "md",
                  width: 768,
                  height: 512,
                  key: `_variants/${key}/md.webp`,
                  url: `/blob/_variants/${key}/md.webp`,
                  mimeType: "image/webp",
                  sizeBytes: 12345,
                },
              ],
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const firstRes = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(firstRes.status).toBe(201);
    expect(await firstRes.json()).toEqual({ seeded: true, cacheEpoch: 1 });

    const secondRes = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({ seeded: false });

    const postCount = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE type = 'post'")
      .get() as { c: number };
    expect(postCount.c).toBe(18);

    const pageCount = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE type = 'page'")
      .get() as { c: number };
    expect(pageCount.c).toBe(1);

    const translationStats = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_translations WHERE locale IN ('zh-CN', 'en') AND length(trim(title)) > 0 AND length(trim(summary)) > 0 AND length(trim(rendered_html)) > 0",
      )
      .get() as { c: number };
    expect(translationStats.c).toBe(38);

    const staleRenderCount = sqlite
      .query(
        `SELECT COUNT(*) AS c FROM entry_translations WHERE render_mode = 'edge-fallback' OR render_version < ${RENDER_VERSION}`,
      )
      .get() as { c: number };
    expect(staleRenderCount.c).toBe(0);

    const katexCount = sqlite
      .query("SELECT COUNT(*) AS c FROM entry_translations WHERE rendered_html LIKE '%class=\"katex\"%'")
      .get() as { c: number };
    expect(katexCount.c).toBeGreaterThanOrEqual(4);

    const longPosts = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_translations WHERE locale = 'zh-CN' AND length(content_md) >= 8000",
      )
      .get() as { c: number };
    expect(longPosts.c).toBeGreaterThanOrEqual(4);

    const yearSpan = sqlite
      .query("SELECT COUNT(DISTINCT substr(published_at, 1, 4)) AS c FROM entries WHERE type = 'post'")
      .get() as { c: number };
    expect(yearSpan.c).toBeGreaterThanOrEqual(2);

    const commentStats = sqlite
      .query(
        "SELECT COUNT(*) AS total, COUNT(DISTINCT entry_id) AS entries, SUM(CASE WHEN parent_id IS NOT NULL THEN 1 ELSE 0 END) AS replies FROM comments",
      )
      .get() as { total: number; entries: number; replies: number };
    expect(commentStats.total).toBe(8);
    expect(commentStats.entries).toBeGreaterThanOrEqual(5);
    expect(commentStats.replies).toBeGreaterThanOrEqual(3);

    // Reject unknown archivePath and bad sha256
    const badPathForm = new FormData();
    badPathForm.append("archivePath", "posts/nonexistent/cover.jpg");
    badPathForm.append("file", new File([new Uint8Array([1, 2, 3])], "cover.jpg", { type: "image/jpeg" }));
    const badPathRes = await routes.request(
      "/media",
      { method: "POST", body: badPathForm },
      { DB: db },
    );
    expect(badPathRes.status).toBe(400);

    const contentRoot = join(import.meta.dir, "../../content");
    const archive = getDemoSeedArchive();
    const firstImgPath = Object.keys(archive.images)[0]!;
    const badHashForm = new FormData();
    badHashForm.append("archivePath", firstImgPath);
    badHashForm.append("file", new File([new Uint8Array([9, 9, 9])], "cover.jpg", { type: "image/jpeg" }));
    const badHashRes = await routes.request(
      "/media",
      { method: "POST", body: badHashForm },
      { DB: db },
    );
    expect(badHashRes.status).toBe(400);

    // Upload all 31 archive images through POST /media
    for (const [archivePath, spec] of Object.entries(archive.images)) {
      const bytes = readFileSync(join(contentRoot, archivePath));
      const form = new FormData();
      form.append("archivePath", archivePath);
      form.append("file", new File([bytes], archivePath.split("/").pop()!, { type: spec.mimeType }));
      const res = await routes.request("/media", { method: "POST", body: form }, { DB: db });
      expect(res.status).toBe(201);
    }

    // Re-seeding detects updated media_manifest fingerprint and rewrites all /blob/ URLs
    const afterMediaSeed = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(afterMediaSeed.status).toBe(201);
    expect(await afterMediaSeed.json()).toEqual({ seeded: true, cacheEpoch: 2 });

    const coverStats = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entries WHERE type = 'post' AND cover_image LIKE '/blob/%'",
      )
      .get() as { c: number };
    expect(coverStats.c).toBe(18);

    const inlineImgStats = sqlite
      .query("SELECT COUNT(*) AS c FROM entry_translations WHERE rendered_html LIKE '%<img %src=\"/blob/%'")
      .get() as { c: number };
    expect(inlineImgStats.c).toBeGreaterThanOrEqual(16);

    const momentMediaStats = sqlite
      .query("SELECT COUNT(*) AS c FROM moments WHERE media_json LIKE '%/blob/%'")
      .get() as { c: number };
    expect(momentMediaStats.c).toBe(4);

    const assetCount = sqlite.query("SELECT COUNT(*) AS c FROM media_assets").get() as { c: number };
    expect(assetCount.c).toBe(31);
    const variantCount = sqlite.query("SELECT COUNT(*) AS c FROM media_variants").get() as { c: number };
    expect(variantCount.c).toBe(31);

    const activeThemeRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'theme.active'")
      .get() as { value_json: string };
    expect(JSON.parse(activeThemeRow.value_json)).toBe("shiue");
    const themeSettingsRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'theme.settings.shiue'")
      .get() as { value_json: string };
    expect((JSON.parse(themeSettingsRow.value_json) as { accentColor?: string }).accentColor).toBe(
      "#d61c59",
    );

    expect(plugin.id).toBe("demo-mode");
    db.subrequests = 0;
    await resetDemoDatabase(db, {});
    expect(db.subrequests).toBeLessThanOrEqual(20);
    const epochRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'cache.epoch'")
      .get() as { value_json: string };
    expect(JSON.parse(epochRow.value_json)).toBe(3);

    // plugin_kv survives reset and restores all 31 media_assets & /blob/ covers
    const restoredAssets = sqlite.query("SELECT COUNT(*) AS c FROM media_assets").get() as { c: number };
    expect(restoredAssets.c).toBe(31);

    const directSeed = await seedDemoIfUninitialized(db, {});
    expect(directSeed).toEqual({ seeded: false });
  });

  test("POST /rollback requires admin auth and restores demo data while preserving plugin_kv", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);

    // Build an app with middleware that injects user from x-test-role header
    const routes = createDemoApiRoutes();
    const { Router } = await import("@openrin/contracts");
    const app = new Router();
    app.use("*", async (c, next) => {
      const role = c.req.header("x-test-role");
      if (role) {
        (c as unknown as { set: (k: string, v: unknown) => void }).set("user", { id: 1, role });
      }
      await next();
    });
    app.route("/", routes);

    // 1. Unauthenticated -> 401
    const unauthRes = await app.request("/rollback", { method: "POST" }, { DB: db });
    expect(unauthRes.status).toBe(401);

    // 2. Non-admin -> 403
    const memberRes = await app.request(
      "/rollback",
      { method: "POST", headers: { "x-test-role": "member" } },
      { DB: db },
    );
    expect(memberRes.status).toBe(403);

    // 3. Seed first, mutate entries & site_settings, then rollback as admin -> 200
    const seedRes = await app.request("/seed", { method: "POST" }, { DB: db });
    expect(seedRes.status).toBe(201);

    sqlite.exec("DELETE FROM entries WHERE slug = 'welcome-to-rin'");
    sqlite.exec("UPDATE site_settings SET value_json = '\"Tampered\"' WHERE key = 'site.name'");

    const rollbackRes = await app.request(
      "/rollback",
      { method: "POST", headers: { "x-test-role": "admin" } },
      { DB: db },
    );
    expect(rollbackRes.status).toBe(200);
    expect(await rollbackRes.json()).toEqual({ rolledBack: true, cacheEpoch: 2 });

    const restoredWelcome = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE slug = 'welcome-to-rin'")
      .get() as { c: number };
    expect(restoredWelcome.c).toBe(1);

    const restoredName = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'site.name'")
      .get() as { value_json: string };
    expect(JSON.parse(restoredName.value_json)).toBe("Rin Demo");
  });

  test("exposes /info route and blocks sensitive writes in apiMiddleware", async () => {
    const routes = createDemoApiRoutes();
    const infoRes = await routes.request("/info", undefined, { RIN_DEMO_USERNAME: "sandbox" });
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toEqual({
      enabled: true,
      username: "sandbox",
      password: "demo1234",
      resetInterval: "hourly",
    });

    const mw = demoApiMiddleware;
    for (const url of [
      "https://demo.openrin.org/api/v1/users",
      "https://demo.openrin.org/api/v1/admin/media/upload",
    ]) {
      const blockedReq = new Request(url, { method: "POST" });
      const blockedRes = await mw(
        {
          req: {
            method: "POST",
            url: blockedReq.url,
            raw: blockedReq,
            header: () => "en",
          },
          json: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        } as never,
        async () => {},
      );
      expect(blockedRes).toBeInstanceOf(Response);
      expect((blockedRes as Response).status).toBe(403);
    }
  });
});
