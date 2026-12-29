import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { RENDER_VERSION } from "@openrin/markdown/edge";
import plugin, { createDemoApiRoutes, isD1ReadOnlyOrQuotaError } from "../index.ts";
import {
  type DemoMediaManifestEntry,
  getDemoSeedArchive,
  loadDemoSeedData,
} from "../server/data.ts";
import { classifyMutationScope, demoApiMiddleware } from "../server/guard.ts";
import {
  clearDemoDirtyCache,
  computeSeedFingerprint,
  DEMO_DIRTY_KEY,
  DEMO_DIRTY_SCOPES_KEY,
  markDemoDirty,
  readMediaManifest,
  resetDemoDatabase,
  resetDemoIfDirty,
  seedDemoIfUninitialized,
  writeMediaManifestEntry,
} from "../server/seed.ts";
import {
  buildSettingsDiffQueue,
  executeBatchedStatements,
  type StoredSettingEntry,
} from "../server/seed-cleanup.ts";
import { seedComments } from "../server/seed-social.ts";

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

interface MockD1 extends RinD1Database {
  subrequests: number;
  statements: Array<{ sql: string; bindCount: number }>;
  resetMetrics(): void;
}

function createMockD1(sqlite: Database): MockD1 {
  let inBatch = false;
  const db: MockD1 = {
    subrequests: 0,
    statements: [],
    resetMetrics() {
      db.subrequests = 0;
      db.statements = [];
    },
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
      db.statements.push({ sql, bindCount: bound.length });
      return (sqlite.prepare(sql).get(...(bound as [])) as T | null) ?? null;
    },
    async all<T = Record<string, unknown>>() {
      if (!inBatch) db.subrequests += 1;
      db.statements.push({ sql, bindCount: bound.length });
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
      db.statements.push({ sql, bindCount: bound.length });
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
    const rawRoutes = createDemoApiRoutes({
      getInternalFetch: () => async (req) => {
        const mwRes = await demoApiMiddleware(
          {
            req: {
              method: req.method,
              url: req.url,
              raw: req,
              header: (name: string) => req.headers.get(name) ?? undefined,
            },
            json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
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
    const { Router } = await import("@openrin/contracts");
    const routes = new Router();
    routes.use("*", async (c, next) => {
      const role = c.req.header("x-test-role");
      if (role) {
        (c as unknown as { set: (k: string, v: unknown) => void }).set("user", { id: 1, role });
      }
      await next();
    });
    routes.route("/", rawRoutes);

    const firstRes = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(firstRes.status).toBe(201);
    expect(await firstRes.json()).toEqual({ seeded: true, cacheEpoch: 1 });

    const secondRes = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(secondRes.status).toBe(200);
    expect(secondRes.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");
    expect(await secondRes.json()).toEqual({ seeded: false });

    const postCount = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE type = 'post'")
      .get() as { c: number };
    expect(postCount.c).toBe(19);

    const pageCount = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE type = 'page'")
      .get() as { c: number };
    expect(pageCount.c).toBe(1);

    const translationStats = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_translations WHERE locale IN ('zh-CN', 'en') AND length(trim(title)) > 0 AND length(trim(summary)) > 0 AND length(trim(rendered_html)) > 0",
      )
      .get() as { c: number };
    expect(translationStats.c).toBe(40);

    const staleRenderCount = sqlite
      .query(
        `SELECT COUNT(*) AS c FROM entry_translations WHERE render_mode = 'edge-fallback' OR render_version < ${RENDER_VERSION}`,
      )
      .get() as { c: number };
    expect(staleRenderCount.c).toBe(0);

    const katexCount = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_translations WHERE rendered_html LIKE '%class=\"katex\"%'",
      )
      .get() as { c: number };
    expect(katexCount.c).toBeGreaterThanOrEqual(4);

    const longPosts = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_translations WHERE locale = 'zh-CN' AND length(content_md) >= 8000",
      )
      .get() as { c: number };
    expect(longPosts.c).toBeGreaterThanOrEqual(4);

    const yearSpan = sqlite
      .query(
        "SELECT COUNT(DISTINCT substr(published_at, 1, 4)) AS c FROM entries WHERE type = 'post'",
      )
      .get() as { c: number };
    expect(yearSpan.c).toBeGreaterThanOrEqual(2);

    const commentStats = sqlite
      .query(
        `SELECT
           COUNT(*) AS total,
           COUNT(DISTINCT entry_id) AS entries,
           SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END) AS topLevel,
           SUM(CASE WHEN parent_id IS NOT NULL THEN 1 ELSE 0 END) AS replies
         FROM comments`,
      )
      .get() as { total: number; entries: number; topLevel: number; replies: number };
    expect(commentStats.total).toBe(18);
    expect(commentStats.entries).toBeGreaterThanOrEqual(5);
    expect(commentStats.topLevel).toBe(5);
    expect(commentStats.replies).toBe(13);

    const depthStats = sqlite
      .query(
        `SELECT
           SUM(CASE WHEN p.id IS NOT NULL AND p.parent_id IS NULL THEN 1 ELSE 0 END) AS depth1,
           SUM(CASE WHEN p.id IS NOT NULL AND p.parent_id IS NOT NULL THEN 1 ELSE 0 END) AS nested,
           SUM(CASE WHEN gp.id IS NOT NULL AND gp.parent_id IS NOT NULL THEN 1 ELSE 0 END) AS depth3Plus
         FROM comments c
         LEFT JOIN comments p ON c.parent_id = p.id
         LEFT JOIN comments gp ON p.parent_id = gp.id`,
      )
      .get() as { depth1: number; nested: number; depth3Plus: number };
    expect(depthStats.depth1).toBe(5);
    expect(depthStats.nested).toBe(8);
    expect(depthStats.depth3Plus).toBe(3);

    // Reject unauthenticated and non-admin callers BEFORE reading the body stream
    let unauthRead = false;
    const unauthStream = new ReadableStream<Uint8Array>({
      start(controller) {
        unauthRead = true;
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.close();
      },
      pull() {
        unauthRead = true;
      },
    });
    const unauthMediaReq = new Request("http://localhost/media", {
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=abc" },
      body: unauthStream,
      duplex: "half",
    } as RequestInit);
    const unauthMediaRes = await routes.request(unauthMediaReq, undefined, { DB: db });
    expect(unauthMediaRes.status).toBe(401);
    expect(unauthMediaRes.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");
    expect(unauthMediaReq.bodyUsed).toBe(false);
    void unauthRead;

    const memberMediaReq = new Request("http://localhost/media", {
      method: "POST",
      headers: {
        "x-test-role": "member",
        "Content-Type": "multipart/form-data; boundary=abc",
      },
      body: new Uint8Array([1, 2, 3]),
    });
    const memberMediaRes = await routes.request(memberMediaReq, undefined, { DB: db });
    expect(memberMediaRes.status).toBe(403);
    expect(memberMediaReq.bodyUsed).toBe(false);

    // Reject oversized Content-Length before buffering
    const oversizedMediaRes = await routes.request(
      "/media",
      {
        method: "POST",
        headers: {
          "x-test-role": "admin",
          "Content-Type": "multipart/form-data; boundary=abc",
          "Content-Length": String(26 * 1024 * 1024),
        },
        body: new Uint8Array([1, 2, 3]),
      },
      { DB: db },
    );
    expect(oversizedMediaRes.status).toBe(413);

    // Reject unknown archivePath and bad sha256
    const badPathForm = new FormData();
    badPathForm.append("archivePath", "posts/nonexistent/cover.jpg");
    badPathForm.append(
      "file",
      new File([new Uint8Array([1, 2, 3])], "cover.jpg", { type: "image/jpeg" }),
    );
    const badPathRes = await routes.request(
      "/media",
      { method: "POST", headers: { "x-test-role": "admin" }, body: badPathForm },
      { DB: db },
    );
    expect(badPathRes.status).toBe(400);

    const contentRoot = join(import.meta.dir, "../../content");
    const archive = getDemoSeedArchive();
    const firstImgPath = Object.keys(archive.images)[0]!;
    const badHashForm = new FormData();
    badHashForm.append("archivePath", firstImgPath);
    badHashForm.append(
      "file",
      new File([new Uint8Array([9, 9, 9])], "cover.jpg", { type: "image/jpeg" }),
    );
    const badHashRes = await routes.request(
      "/media",
      { method: "POST", headers: { "x-test-role": "admin" }, body: badHashForm },
      { DB: db },
    );
    expect(badHashRes.status).toBe(400);

    // Upload all 31 archive images through POST /media
    for (const [archivePath, spec] of Object.entries(archive.images)) {
      const bytes = readFileSync(join(contentRoot, archivePath));
      const form = new FormData();
      form.append("archivePath", archivePath);
      form.append(
        "file",
        new File([bytes], archivePath.split("/").pop()!, { type: spec.mimeType }),
      );
      const res = await routes.request(
        "/media",
        { method: "POST", headers: { "x-test-role": "admin" }, body: form },
        { DB: db },
      );
      expect(res.status).toBe(201);
      expect(res.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");
    }

    // Re-seeding detects updated media_manifest fingerprint and rewrites all /blob/ URLs
    const afterMediaSeed = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(afterMediaSeed.status).toBe(201);
    expect(await afterMediaSeed.json()).toEqual({ seeded: true, cacheEpoch: 2 });

    const coverStats = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE type = 'post' AND cover_image LIKE '/blob/%'")
      .get() as { c: number };
    expect(coverStats.c).toBe(19);

    const inlineImgStats = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_translations WHERE rendered_html LIKE '%<img %src=\"/blob/%'",
      )
      .get() as { c: number };
    expect(inlineImgStats.c).toBeGreaterThanOrEqual(16);

    const momentMediaStats = sqlite
      .query("SELECT COUNT(*) AS c FROM moments WHERE media_json LIKE '%/blob/%'")
      .get() as { c: number };
    expect(momentMediaStats.c).toBe(4);

    const assetCount = sqlite.query("SELECT COUNT(*) AS c FROM media_assets").get() as {
      c: number;
    };
    expect(assetCount.c).toBe(32);
    const variantCount = sqlite.query("SELECT COUNT(*) AS c FROM media_variants").get() as {
      c: number;
    };
    expect(variantCount.c).toBe(32);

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
    db.resetMetrics();
    await resetDemoDatabase(db, {});
    // Bounded 250 KB/batch safety cap keeps 19 posts (incl. live widget payloads) at <= 21 RTTs
    expect(db.subrequests).toBeLessThanOrEqual(21);
    expect(db.statements.length).toBeLessThanOrEqual(196);
    expect(Math.max(...db.statements.map((s) => s.bindCount))).toBeLessThanOrEqual(100);
    expect(
      db.statements.some((s) => /SELECT\s+id\s+FROM\s+tags\s+WHERE\s+slug\s*=/i.test(s.sql)),
    ).toBe(false);
    const epochRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'cache.epoch'")
      .get() as { value_json: string };
    expect(JSON.parse(epochRow.value_json)).toBe(3);

    // Seeded table parity for packed multi-row inserts
    const tableCounts = {
      settings: (sqlite.query("SELECT COUNT(*) AS c FROM site_settings").get() as { c: number }).c,
      tags: (sqlite.query("SELECT COUNT(*) AS c FROM tags").get() as { c: number }).c,
      entryTags: (sqlite.query("SELECT COUNT(*) AS c FROM entry_tags").get() as { c: number }).c,
      entryStats: (sqlite.query("SELECT COUNT(*) AS c FROM entry_stats").get() as { c: number }).c,
      friends: (sqlite.query("SELECT COUNT(*) AS c FROM friends").get() as { c: number }).c,
      moments: (sqlite.query("SELECT COUNT(*) AS c FROM moments").get() as { c: number }).c,
      fts: (sqlite.query("SELECT COUNT(*) AS c FROM entries_fts").get() as { c: number }).c,
    };
    expect(tableCounts).toEqual({
      settings: 15,
      tags: 44,
      entryTags: 57,
      entryStats: 20,
      friends: 5,
      moments: 8,
      fts: 40,
    });
    const orphanEntryTags = sqlite
      .query(
        "SELECT COUNT(*) AS c FROM entry_tags et LEFT JOIN tags t ON et.tag_id = t.id WHERE t.id IS NULL",
      )
      .get() as { c: number };
    expect(orphanEntryTags.c).toBe(0);

    // plugin_kv survives reset and restores all 32 media_assets & /blob/ covers
    const restoredAssets = sqlite.query("SELECT COUNT(*) AS c FROM media_assets").get() as {
      c: number;
    };
    expect(restoredAssets.c).toBe(32);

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
    expect(unauthRes.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");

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
    expect(infoRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await infoRes.json()).toEqual({
      enabled: true,
      username: "sandbox",
      password: "demo1234",
      resetInterval: "hourly",
    });

    const manifestRes = await routes.request("/media-manifest", undefined, {});
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get("Cache-Control")).toBe("no-store");

    const mw = demoApiMiddleware;
    for (const url of [
      "https://demo.openrin.org/api/v1/users",
      "https://demo.openrin.org/api/v1/admin/media/upload",
      "https://demo.openrin.org/api/v1/admin/db-migrator/start",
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
          json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
        } as never,
        async () => {},
      );
      expect(blockedRes).toBeInstanceOf(Response);
      expect((blockedRes as Response).status).toBe(403);
    }

    // PATCH /api/v1/admin/settings allows sparse adminMenu diff, blocks sensitive keys & sections
    const runPatch = async (payload: unknown) => {
      let passed = false;
      const req = new Request("https://demo.openrin.org/api/v1/admin/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const headers = new Headers();
      const res = await mw(
        {
          req: {
            method: req.method,
            url: req.url,
            raw: req,
            header: (name: string) => req.headers.get(name) ?? undefined,
          },
          header: (name: string, value: string) => headers.set(name, value),
          json: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers }),
        } as never,
        async () => {
          passed = true;
        },
      );
      return { passed, res };
    };

    const allowedMenu = await runPatch({
      adminMenu: [{ id: "builtin:entries", kind: "item", visible: true }],
    });
    expect(allowedMenu.passed).toBe(true);
    expect(allowedMenu.res).toBeUndefined();

    const blockedCors = await runPatch({ corsOrigins: ["https://evil.example"] });
    expect(blockedCors.passed).toBe(false);
    expect((blockedCors.res as Response).status).toBe(403);

    const blockedSection = await runPatch({ sections: { ai: { apiKey: "sk-test" } } });
    expect(blockedSection.passed).toBe(false);
    expect((blockedSection.res as Response).status).toBe(403);

    const allowedSection = await runPatch({ sections: { comments: { moderationMode: "auto" } } });
    expect(allowedSection.passed).toBe(true);

    // Helper for arbitrary URL / method / headers
    const runGuard = async (
      url: string,
      method = "POST",
      init?: { body?: string; headers?: Record<string, string> },
    ) => {
      let passed = false;
      const req = new Request(url, {
        method,
        headers: init?.headers ?? (init?.body ? { "Content-Type": "application/json" } : undefined),
        body: init?.body,
      });
      const headers = new Headers();
      const res = await mw(
        {
          req: {
            method: req.method,
            url: req.url,
            raw: req,
            header: (name: string) => req.headers.get(name) ?? undefined,
          },
          header: (name: string, value: string) => headers.set(name, value),
          json: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers }),
        } as never,
        async () => {
          passed = true;
        },
      );
      return { passed, res };
    };

    // 1. Blocks sections.oauthOidc (camelCase used by @openrin/plugin-oauth-oidc) & legacy oauth-oidc
    for (const sectionKey of ["oauthOidc", "oauth-oidc"]) {
      const blockedOidc = await runPatch({
        sections: {
          [sectionKey]: {
            providers: [{ id: "rogue", allowSignUp: true, defaultRole: "admin" }],
          },
        },
      });
      expect(blockedOidc.passed).toBe(false);
      expect((blockedOidc.res as Response).status).toBe(403);
    }

    // 2. Normalizes repeated/trailing slashes & percent-encoding on /v1/admin/settings
    for (const settingsUrl of [
      "https://demo.openrin.org/api/v1/admin/settings//",
      "https://demo.openrin.org/api/v1//admin/settings",
      "https://demo.openrin.org/api/v1/admin/settings///",
      "https://demo.openrin.org/api/v1/admin/%73ettings//",
    ]) {
      for (const method of ["PATCH", "PUT", "POST"]) {
        const blocked = await runGuard(settingsUrl, method, {
          body: JSON.stringify({ sections: { oauthOidc: { providers: [] } } }),
        });
        expect(blocked.passed).toBe(false);
        expect((blocked.res as Response).status).toBe(403);
      }

      const allowedDiff = await runGuard(settingsUrl, "PATCH", {
        body: JSON.stringify({
          adminMenu: [{ id: "builtin:entries", kind: "item", visible: true }],
        }),
      });
      expect(allowedDiff.passed).toBe(true);
      expect(allowedDiff.res).toBeUndefined();
    }

    // 3. Blocks mutating /v1/admin/notifications and /v1/admin/oauth-oidc endpoints
    for (const blockedUrl of [
      "https://demo.openrin.org/api/v1/admin/notifications",
      "https://demo.openrin.org/api/v1/admin/notifications/channels",
      "https://demo.openrin.org/api/v1/admin/notifications/channels/1/test",
      "https://demo.openrin.org/api/v1/admin/oauth-oidc/discover",
    ]) {
      const blocked = await runGuard(blockedUrl, "POST");
      expect(blocked.passed).toBe(false);
      expect((blocked.res as Response).status).toBe(403);
    }

    // 4. Blocks encoded path & repeated slash bypass attempts; rejects malformed percent-encoding
    for (const bypassUrl of [
      "https://demo.openrin.org/api/v1/admin/%75sers",
      "https://demo.openrin.org/api/v1/admin/users//",
      "https://demo.openrin.org/api/v1/%75sers",
      "https://demo.openrin.org/api/v1//users///",
      "https://demo.openrin.org/api/v1/admin//plugins",
      "https://demo.openrin.org/api/v1/public/%2e%2e/admin/notifications",
    ]) {
      const blocked = await runGuard(bypassUrl, "POST");
      expect(blocked.passed).toBe(false);
      expect((blocked.res as Response).status).toBe(403);
    }

    const malformedPath = await runGuard("https://demo.openrin.org/api/v1/admin/%ZZ", "POST");
    expect(malformedPath.passed).toBe(false);
    expect((malformedPath.res as Response).status).toBe(400);

    // 5. Rejects oversized settings body (> 1 MiB) before full JSON buffering
    const oversizedHeader = await runGuard(
      "https://demo.openrin.org/api/v1/admin/settings",
      "PATCH",
      {
        body: JSON.stringify({ siteName: "ok" }),
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(2 * 1024 * 1024),
        },
      },
    );
    expect(oversizedHeader.passed).toBe(false);
    expect((oversizedHeader.res as Response).status).toBe(413);

    const hugePayload = JSON.stringify({ siteName: "x".repeat(1024 * 1024 + 64) });
    const oversizedStream = await runGuard(
      "https://demo.openrin.org/api/v1/admin/settings",
      "PATCH",
      {
        body: hugePayload,
      },
    );
    expect(oversizedStream.passed).toBe(false);
    expect((oversizedStream.res as Response).status).toBe(413);

    // 6. Blocks system topology / external-network / AI / R2 write endpoints while keeping GET allowed
    for (const blockedPluginUrl of [
      "https://demo.openrin.org/api/v1/admin/modules",
      "https://demo.openrin.org/api/v1/admin/modules/demo-mode",
      "https://demo.openrin.org/api/v1/admin/assets/upload",
      "https://demo.openrin.org/api/v1/admin/entries/translate-batch",
      "https://demo.openrin.org/api/v1/admin/entries/42/ai-summary",
      "https://demo.openrin.org/api/v1/admin/friend-circle/sync-all",
      "https://demo.openrin.org/api/v1/admin/friend-circle/sources/7/sync",
      "https://demo.openrin.org/api/v1/admin/media-shelf/sync-bangumi",
      "https://demo.openrin.org/api/v1/admin/media-shelf/config",
      "https://demo.openrin.org/api/v1/admin/friends/check-health",
    ]) {
      const blocked = await runGuard(blockedPluginUrl, "POST");
      expect(blocked.passed, blockedPluginUrl).toBe(false);
      expect((blocked.res as Response).status, blockedPluginUrl).toBe(403);
      expect((blocked.res as Response).headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");

      const allowedRead = await runGuard(blockedPluginUrl, "GET");
      expect(allowedRead.passed, `GET ${blockedPluginUrl}`).toBe(true);
    }

    // 6b. Manifest declares middleware capability so cold isolates always mount demoApiMiddleware
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dir, "../../rin.plugin.json"), "utf8"),
    ) as { serverCapabilities?: { services?: string[] } };
    expect(manifest.serverCapabilities?.services).toContain("middleware");

    // 6c. Sandboxed D1 ecosystem plugin CRUD routes are now ALLOWED across mutating HTTP methods
    for (const allowedPluginUrl of [
      "https://demo.openrin.org/api/v1/admin/mailbox/mailboxes",
      "https://demo.openrin.org/api/v1/admin/mailbox/messages/1",
      "https://demo.openrin.org/api/v1/admin/shortlinks",
      "https://demo.openrin.org/api/v1/admin/friend-circle/sources",
      "https://demo.openrin.org/api/v1/admin/friend-circle/channels",
      "https://demo.openrin.org/api/v1/admin/media-shelf/items",
      "https://demo.openrin.org/api/v1/admin/downloads",
      "https://demo.openrin.org/api/v1/admin/downloads/1",
      "https://demo.openrin.org/api/v1/admin/showcase/products",
      "https://demo.openrin.org/api/v1/admin/guestbook/messages/1",
      "https://demo.openrin.org/api/v1/admin/now/uses/1",
      "https://demo.openrin.org/api/v1/admin/polls",
      "https://demo.openrin.org/api/v1/admin/polls/1",
      "https://demo.openrin.org/api/v1/admin/reactions",
      "https://demo.openrin.org/api/v1/admin/entry-notice",
      "https://demo.openrin.org/api/v1/admin/entries/embeds/preview",
    ]) {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const allowed = await runGuard(allowedPluginUrl, method);
        expect(allowed.passed, `${method} ${allowedPluginUrl}`).toBe(true);
      }
    }

    // 6d. Encoded / traversal bypasses on new blocked routes still return 403
    for (const bypassUrl of [
      "https://demo.openrin.org/api/v1/admin/entries/42/%61i-summary",
      "https://demo.openrin.org/api/v1/admin/friend-circle//sync-all",
      "https://demo.openrin.org/api/v1/admin/friends/%2e%2e/friends/check-health",
      "https://demo.openrin.org/api/v1/admin/media-shelf/sync-bangumi//",
    ]) {
      const blocked = await runGuard(bypassUrl, "POST");
      expect(blocked.passed, bypassUrl).toBe(false);
      expect((blocked.res as Response).status, bypassUrl).toBe(403);
    }

    // Legitimate non-blocked sibling prefix (media-library vs media) and demo rollback remain allowed
    const allowedMediaLibrary = await runGuard(
      "https://demo.openrin.org/api/v1/admin/media-library",
      "POST",
    );
    expect(allowedMediaLibrary.passed).toBe(true);
    const allowedRollback = await runGuard(
      "https://demo.openrin.org/api/v1/plugins/demo-mode/rollback",
      "POST",
    );
    expect(allowedRollback.passed).toBe(true);
  });

  test("seedComments inserts multi-level threads in BFS order and skips broken/cyclic parentIds", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);

    await seedComments(
      db,
      [
        // Intentionally out-of-order (depth 2 before depth 1 before depth 0)
        {
          id: 103,
          entrySlug: "post-a",
          parentId: 102,
          guestName: "Guest B",
          content: "depth 2 reply",
          status: "approved",
          createdAt: "2026-06-15T10:02:00.000Z",
        },
        {
          id: 102,
          entrySlug: "post-a",
          parentId: 101,
          authorUsername: "demo",
          guestName: "Demo",
          content: "depth 1 reply",
          status: "approved",
          createdAt: "2026-06-15T10:01:00.000Z",
        },
        {
          id: 101,
          entrySlug: "post-a",
          parentId: null,
          guestName: "Guest A",
          content: "top level",
          status: "approved",
          createdAt: "2026-06-15T10:00:00.000Z",
        },
        // Orphan & cycle should terminate cleanly without throwing or looping
        {
          id: 201,
          entrySlug: "post-a",
          parentId: 999,
          guestName: "Orphan",
          content: "missing parent",
          status: "approved",
          createdAt: "2026-06-15T10:03:00.000Z",
        },
        {
          id: 301,
          entrySlug: "post-a",
          parentId: 302,
          guestName: "Cycle A",
          content: "cycle a",
          status: "approved",
          createdAt: "2026-06-15T10:04:00.000Z",
        },
        {
          id: 302,
          entrySlug: "post-a",
          parentId: 301,
          guestName: "Cycle B",
          content: "cycle b",
          status: "approved",
          createdAt: "2026-06-15T10:05:00.000Z",
        },
      ],
      new Map([["post-a", 1]]),
      1,
      "demo",
    );

    const rows = sqlite
      .query("SELECT id, parent_id, user_id, content FROM comments ORDER BY id ASC")
      .all() as Array<{
      id: number;
      parent_id: number | null;
      user_id: number | null;
      content: string;
    }>;
    expect(rows).toEqual([
      { id: 1, parent_id: null, user_id: null, content: "top level" },
      { id: 2, parent_id: 1, user_id: 1, content: "depth 1 reply" },
      { id: 3, parent_id: 2, user_id: null, content: "depth 2 reply" },
    ]);
  });

  test("writeMediaManifestEntry performs 1-RTT atomic json_set upserts across special keys and corrupt JSON", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);

    const specialKeys = [
      "posts/foo.bar/cover.v1.jpg",
      'posts/"quoted"/img.jpg',
      "posts/[draft]/img[0].jpg",
      "posts/$1/it's.jpg",
      "posts/a\\b/c.jpg",
      "posts/中文/封面.jpg",
    ];

    const makeEntry = (archivePath: string, width: number | null = 1200): DemoMediaManifestEntry =>
      ({
        archivePath,
        sha256: `sha-${archivePath}`,
        assetId: `id-${archivePath}`,
        key: `uploads/${archivePath}`,
        url: `/blob/uploads/${archivePath}`,
        mimeType: "image/jpeg",
        sizeBytes: 1024,
        width,
        height: width === null ? null : 800,
        variants: [],
      }) as DemoMediaManifestEntry;

    // Insert all special keys; each call must be exactly 1 DB subrequest and preserve prior keys
    for (let i = 0; i < specialKeys.length; i++) {
      const key = specialKeys[i]!;
      db.resetMetrics();
      const result = await writeMediaManifestEntry(db, makeEntry(key, i === 0 ? null : 1200));
      expect(db.subrequests).toBe(1);
      expect(Object.keys(result).length).toBe(i + 1);
      expect(result[key]?.archivePath).toBe(key);
      if (i === 0) {
        expect("width" in result[key]!).toBe(true);
        expect(result[key]?.width).toBeNull();
        expect(result[key]?.height).toBeNull();
      }
    }

    // Overwrite an existing special key cleanly in 1 RTT without losing siblings
    db.resetMetrics();
    const updated = await writeMediaManifestEntry(db, makeEntry(specialKeys[1]!, null));
    expect(db.subrequests).toBe(1);
    expect(Object.keys(updated).length).toBe(specialKeys.length);
    expect(updated[specialKeys[1]!]?.width).toBeNull();
    expect(updated[specialKeys[1]!]?.height).toBeNull();

    // Recover cleanly from corrupted or non-object JSON stored in plugin_kv
    for (const badJson of ["not-json", "[]", "null", "123", '"str"']) {
      sqlite
        .query("UPDATE plugin_kv SET value_json = ? WHERE plugin_id = ? AND key = ?")
        .run(badJson, "demo-mode", "media_manifest");
      db.resetMetrics();
      const recovered = await writeMediaManifestEntry(db, makeEntry("posts/ok.jpg", 640));
      expect(db.subrequests).toBe(1);
      expect(recovered).toEqual({ "posts/ok.jpg": makeEntry("posts/ok.jpg", 640) });
    }
  });

  test("resetDemoDatabase seeds and resets installed official ecosystem plugins cleanly", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    sqlite.exec(`
CREATE TABLE entry_reactions (entry_id INTEGER NOT NULL, reaction_key TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (entry_id, reaction_key));
CREATE TABLE entry_reaction_votes (entry_id INTEGER NOT NULL, reaction_key TEXT NOT NULL, voter_hash TEXT NOT NULL, day_bucket TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (entry_id, reaction_key, voter_hash, day_bucket));
CREATE TABLE plugin_mailbox_mailboxes (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, address TEXT NOT NULL UNIQUE, label TEXT DEFAULT '' NOT NULL, icon TEXT DEFAULT '' NOT NULL, color TEXT DEFAULT '' NOT NULL, enabled INTEGER DEFAULT 1 NOT NULL, created_at TEXT DEFAULT '' NOT NULL, updated_at TEXT DEFAULT '' NOT NULL);
CREATE TABLE plugin_mailbox_messages (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, mailbox_id INTEGER NOT NULL, message_id TEXT DEFAULT '' NOT NULL, from_address TEXT NOT NULL, from_name TEXT DEFAULT '' NOT NULL, to_address TEXT NOT NULL, cc_json TEXT DEFAULT '[]' NOT NULL, reply_to TEXT DEFAULT '' NOT NULL, subject TEXT DEFAULT '' NOT NULL, snippet TEXT DEFAULT '' NOT NULL, text_body TEXT DEFAULT '' NOT NULL, html_body TEXT DEFAULT '' NOT NULL, headers_json TEXT DEFAULT '{}' NOT NULL, attachments_json TEXT DEFAULT '[]' NOT NULL, raw_size INTEGER DEFAULT 0 NOT NULL, is_read INTEGER DEFAULT 0 NOT NULL, received_at TEXT DEFAULT '' NOT NULL);
CREATE TABLE plugin_mailbox_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, message_id INTEGER NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, content_id TEXT DEFAULT '' NOT NULL, disposition TEXT DEFAULT 'attachment' NOT NULL, size INTEGER DEFAULT 0 NOT NULL, storage_key TEXT DEFAULT '' NOT NULL, content_base64 TEXT DEFAULT '' NOT NULL, created_at TEXT DEFAULT '' NOT NULL);
CREATE TABLE shortlinks (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, target_url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', status_code INTEGER NOT NULL DEFAULT 302, enabled INTEGER NOT NULL DEFAULT 1, clicks INTEGER NOT NULL DEFAULT 0, expires_at TEXT, last_clicked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE friend_circle_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, site_url TEXT NOT NULL, feed_url TEXT NOT NULL UNIQUE, avatar_url TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, last_status TEXT NOT NULL DEFAULT 'pending', last_error TEXT NOT NULL DEFAULT '', last_fetched_at TEXT, item_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE friend_circle_items (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL, guid TEXT NOT NULL, title TEXT NOT NULL, link TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '', published_at TEXT NOT NULL, fetched_at TEXT NOT NULL, UNIQUE (source_id, guid));
CREATE TABLE media_shelf_items (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, category TEXT NOT NULL, status TEXT NOT NULL, title TEXT NOT NULL, original_title TEXT DEFAULT '' NOT NULL, cover_url TEXT DEFAULT '' NOT NULL, external_url TEXT DEFAULT '' NOT NULL, source TEXT DEFAULT 'manual' NOT NULL, source_id TEXT, progress INTEGER DEFAULT 0 NOT NULL, total_progress INTEGER DEFAULT 0 NOT NULL, rating INTEGER DEFAULT 0 NOT NULL, note TEXT DEFAULT '' NOT NULL, updated_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE guestbook_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author_name TEXT NOT NULL, author_email TEXT NOT NULL DEFAULT '', author_url TEXT NOT NULL DEFAULT '', mood TEXT NOT NULL DEFAULT 'sparkle', content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'approved', is_pinned INTEGER NOT NULL DEFAULT 0, owner_reply TEXT NOT NULL DEFAULT '', replied_at TEXT, ip_hash TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE guestbook_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE now_profile (id INTEGER PRIMARY KEY CHECK (id = 1), emoji TEXT NOT NULL DEFAULT '', status_text TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', note_markdown TEXT NOT NULL DEFAULT '', sections_json TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
CREATE TABLE now_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, emoji TEXT NOT NULL DEFAULT '', status_text TEXT NOT NULL DEFAULT '', location TEXT NOT NULL DEFAULT '', note_markdown TEXT NOT NULL DEFAULT '', sections_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
CREATE TABLE uses_items (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, name TEXT NOT NULL, subtitle TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE polls (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, question TEXT NOT NULL, entry_slug TEXT, allow_multiple INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', expires_at TEXT, total_votes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE poll_options (id INTEGER PRIMARY KEY AUTOINCREMENT, poll_id INTEGER NOT NULL, label TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, vote_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE poll_votes (id INTEGER PRIMARY KEY AUTOINCREMENT, poll_id INTEGER NOT NULL, option_id INTEGER NOT NULL, voter_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE download_resources (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, entry_slug TEXT, title TEXT NOT NULL, version TEXT, file_size TEXT, license TEXT, extract_code TEXT, note TEXT, mirrors_json TEXT NOT NULL DEFAULT '[]', download_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE entry_embeds (entry_id INTEGER NOT NULL, embed_type TEXT NOT NULL, embed_key TEXT NOT NULL, PRIMARY KEY (entry_id, embed_type, embed_key));
    `);
    const db = createMockD1(sqlite);

    await resetDemoDatabase(db, {});
    const count = (table: string) =>
      (sqlite.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

    expect(count("entry_reactions")).toBeGreaterThanOrEqual(5);
    expect(count("plugin_mailbox_mailboxes")).toBe(2);
    expect(count("plugin_mailbox_messages")).toBe(4);
    expect(count("shortlinks")).toBe(5);
    expect(count("friend_circle_sources")).toBe(4);
    expect(count("friend_circle_items")).toBe(6);
    expect(count("media_shelf_items")).toBe(8);
    expect(count("guestbook_messages")).toBe(6);
    expect(count("guestbook_settings")).toBe(1);
    expect(count("now_profile")).toBe(1);
    expect(count("now_snapshots")).toBe(2);
    expect(count("uses_items")).toBe(8);
    expect(count("polls")).toBe(2);
    expect(count("poll_options")).toBe(8);
    expect(count("download_resources")).toBe(3);
    expect(count("entry_embeds")).toBe(2);

    const downloadsSetting = sqlite
      .query("SELECT value_json, is_public FROM site_settings WHERE key = 'downloads.settings'")
      .get() as { value_json: string; is_public: number } | null;
    expect(downloadsSetting).not.toBeNull();
    expect(downloadsSetting!.is_public).toBe(1);
    expect(JSON.parse(downloadsSetting!.value_json)).toEqual({ showPublicPage: true });

    const pollsSetting = sqlite
      .query("SELECT value_json, is_public FROM site_settings WHERE key = 'polls.settings'")
      .get() as { value_json: string; is_public: number } | null;
    expect(pollsSetting).not.toBeNull();
    expect(pollsSetting!.is_public).toBe(1);
    expect(JSON.parse(pollsSetting!.value_json)).toEqual({ showPublicPage: true });

    const pollLegacy = sqlite
      .query("SELECT entry_slug FROM polls WHERE slug = 'next-plugin-2026'")
      .get() as { entry_slug: string | null };
    expect(pollLegacy.entry_slug).toBeNull();
    const downloadLegacy = sqlite
      .query("SELECT entry_slug FROM download_resources WHERE slug = 'rin-starter-kit'")
      .get() as { entry_slug: string | null };
    expect(downloadLegacy.entry_slug).toBeNull();

    const welcomeEmbedRows = sqlite
      .query(
        "SELECT embed_type, embed_key FROM entry_embeds ORDER BY embed_type ASC, embed_key ASC",
      )
      .all() as Array<{ embed_type: string; embed_key: string }>;
    expect(welcomeEmbedRows).toEqual([
      { embed_type: "download", embed_key: "rin-starter-kit" },
      { embed_type: "poll", embed_key: "next-plugin-2026" },
    ]);

    const welcomeTr = sqlite
      .query(
        `SELECT et.content_md, et.rendered_html
         FROM entry_translations et
         JOIN entries e ON e.id = et.entry_id
         WHERE e.slug = 'welcome-to-rin'`,
      )
      .all() as Array<{ content_md: string; rendered_html: string }>;
    expect(welcomeTr.length).toBeGreaterThanOrEqual(1);
    for (const row of welcomeTr) {
      expect(row.content_md).toContain("[[download:rin-starter-kit]]");
      expect(row.content_md).toContain("[[poll:next-plugin-2026]]");
      expect(row.rendered_html).toContain(
        '<div class="rin-embed" data-rin-embed="download" data-rin-embed-key="rin-starter-kit"></div>',
      );
      expect(row.rendered_html).toContain(
        '<div class="rin-embed" data-rin-embed="poll" data-rin-embed-key="next-plugin-2026"></div>',
      );
    }

    const entryNoticeSetting = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'entryNotice.config'")
      .get() as { value_json: string } | null;
    expect(entryNoticeSetting).not.toBeNull();
    expect(JSON.parse(entryNoticeSetting!.value_json).enabledOnPosts).toBe(true);

    const liveSlugs = [
      "markdown-syntax-and-extensions-showcase",
      "piece-table-and-rope-text-buffers",
      "myers-diff-notes",
      "roaring-bitmap-compressed-sets",
      "fractional-indexing-notes",
    ];
    for (const slug of liveSlugs) {
      const rows = sqlite
        .query(
          `SELECT et.locale, et.rendered_html, et.features_json, et.render_version
           FROM entry_translations et
           JOIN entries e ON e.id = et.entry_id
           WHERE e.slug = ?
           ORDER BY et.locale ASC`,
        )
        .all(slug) as Array<{
        locale: string;
        rendered_html: string;
        features_json: string;
        render_version: number;
      }>;
      expect(rows.map((r) => r.locale)).toEqual(["en", "zh-CN"]);
      for (const row of rows) {
        expect(row.render_version).toBe(6);
        expect(row.rendered_html).toContain('data-rin-live="1"');
        expect(row.rendered_html).toContain("data-rin-live-code=");
        expect(JSON.parse(row.features_json).hasLive).toBe(true);
        if (slug === "markdown-syntax-and-extensions-showcase") {
          expect(JSON.parse(row.features_json).hasMath).toBe(true);
          expect(row.rendered_html).toContain('class="katex"');
          expect(row.rendered_html).toContain('class="katex-display"');
          expect(row.rendered_html).toContain("$10/$20");
          expect(row.rendered_html).toContain("$50");
          expect(row.rendered_html).not.toContain("$E = mc^2$");
        }
      }
    }

    const mediaShelfSetting = sqlite
      .query("SELECT value_json, is_public FROM site_settings WHERE key = 'mediaShelf.config'")
      .get() as { value_json: string; is_public: number } | null;
    expect(mediaShelfSetting).not.toBeNull();
    expect(mediaShelfSetting!.is_public).toBe(0);
    expect(JSON.parse(mediaShelfSetting!.value_json)).toEqual({
      bangumiUsername: "",
      syncTypes: ["anime", "book"],
      autoSync: false,
      pageTitle: "",
    });

    const modulesSetting = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'modules.states'")
      .get() as { value_json: string } | null;
    expect(modulesSetting).not.toBeNull();
    const modulesStates = JSON.parse(modulesSetting!.value_json) as Record<string, boolean>;
    expect(modulesStates["oauth-oidc"]).toBe(true);
    expect("oauth-github" in modulesStates).toBe(false);

    // Simulate visitor mutations, then reset again
    sqlite.exec(`
      INSERT INTO shortlinks (code, target_url, title, description, status_code, enabled, clicks, created_at, updated_at)
        VALUES ('visitor', 'https://evil.example', 'Spam', '', 302, 1, 99, '', '');
      INSERT INTO guestbook_messages (author_name, mood, content, status, ip_hash, created_at)
        VALUES ('Visitor', 'coffee', 'hello world', 'approved', 'x', '');
      INSERT INTO entry_reaction_votes (entry_id, reaction_key, voter_hash, day_bucket, created_at)
        VALUES (1, 'like', 'abc', '2026-12-20', '');
      INSERT INTO poll_votes (poll_id, option_id, voter_hash, created_at)
        VALUES (1, 1, 'abc', '');
    `);

    await resetDemoDatabase(db, {});
    expect(count("shortlinks")).toBe(5);
    expect(count("guestbook_messages")).toBe(6);
    expect(count("entry_embeds")).toBe(2);
    expect(count("entry_reaction_votes")).toBe(0);
    expect(count("poll_votes")).toBe(0);
  });

  test("seeds friend-circle v2 channels/moderation and showcase_products cleanly", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    sqlite.exec(`
CREATE TABLE friend_circle_channels (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, route_path TEXT NOT NULL UNIQUE, title TEXT NOT NULL, layout TEXT NOT NULL DEFAULT 'article', columns INTEGER NOT NULL DEFAULT 1, card_template TEXT NOT NULL DEFAULT '', mount_showcase_slot INTEGER NOT NULL DEFAULT 0, show_in_nav INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE friend_circle_sources (id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL, site_url TEXT NOT NULL, feed_url TEXT NOT NULL, avatar_url TEXT NOT NULL DEFAULT '', enabled INTEGER NOT NULL DEFAULT 1, moderation_mode TEXT NOT NULL DEFAULT 'auto', pinned INTEGER NOT NULL DEFAULT 0, last_status TEXT NOT NULL DEFAULT 'pending', last_error TEXT NOT NULL DEFAULT '', last_fetched_at TEXT, item_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (channel_id, feed_url));
CREATE TABLE friend_circle_items (id INTEGER PRIMARY KEY AUTOINCREMENT, source_id INTEGER NOT NULL, guid TEXT NOT NULL, title TEXT NOT NULL, link TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'approved', meta_json TEXT NOT NULL DEFAULT '', published_at TEXT NOT NULL, fetched_at TEXT NOT NULL, UNIQUE (source_id, guid));
CREATE TABLE showcase_products (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, tagline TEXT NOT NULL DEFAULT '', icon_url TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]', platforms_json TEXT NOT NULL DEFAULT '[]', screenshots_json TEXT NOT NULL DEFAULT '[]', features_json TEXT NOT NULL DEFAULT '[]', body_md TEXT NOT NULL DEFAULT '', body_html TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft', include_in_feed INTEGER NOT NULL DEFAULT 1, sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    const db = createMockD1(sqlite);

    await resetDemoDatabase(db, {});
    const count = (table: string) =>
      (sqlite.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

    expect(count("friend_circle_channels")).toBe(2);
    expect(count("friend_circle_sources")).toBe(6);
    expect(count("friend_circle_items")).toBe(9);
    expect(count("showcase_products")).toBe(3);

    const routesRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'friend_circle.routes'")
      .get() as { value_json: string } | null;
    expect(routesRow).not.toBeNull();
    expect(JSON.parse(routesRow!.value_json)).toEqual({
      "/circle": "circle",
      "/radar": "radar",
    });

    const showcaseHomeRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'showcase.home'")
      .get() as { value_json: string } | null;
    expect(showcaseHomeRow).not.toBeNull();
    expect(JSON.parse(showcaseHomeRow!.value_json).mode).toBe("off");
  });

  test("persists blurhash into media_assets when column exists and changes seed fingerprint", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    sqlite.exec("ALTER TABLE media_assets ADD COLUMN blurhash TEXT DEFAULT '' NOT NULL;");
    const db = createMockD1(sqlite);

    const seedData = await loadDemoSeedData();
    const [archivePath, spec] = Object.entries(seedData.images)[0]!;
    const hash = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
    const entryBase = {
      archivePath,
      sha256: spec.sha256,
      assetId: "1",
      key: `uploads/${archivePath}`,
      url: `/blob/uploads/${archivePath}`,
      mimeType: spec.mimeType,
      sizeBytes: spec.sizeBytes,
      width: spec.width,
      height: spec.height,
      variants: [],
    };
    const fpWithout = computeSeedFingerprint(seedData.contentHash, { [archivePath]: entryBase });
    const fpWith = computeSeedFingerprint(seedData.contentHash, {
      [archivePath]: { ...entryBase, blurhash: hash },
    });
    expect(fpWith).not.toBe(fpWithout);

    await writeMediaManifestEntry(db, { ...entryBase, blurhash: hash });
    await resetDemoDatabase(db, {});
    const row = sqlite
      .query("SELECT url, blurhash FROM media_assets WHERE url = ?")
      .get(entryBase.url) as { url: string; blurhash: string } | null;
    expect(row?.blurhash).toBe(hash);
  });

  test("admin UI avoids duplicate badges and left accent borders", () => {
    const settingsSrc = readFileSync(
      join(import.meta.dir, "../admin/DemoSettingsSection.ts"),
      "utf8",
    );
    expect(settingsSrc).not.toContain("RinBadge");
    expect(settingsSrc).not.toContain("copy.badge");
    expect(settingsSrc).toContain("AdminSectionCard");
    expect(settingsSrc).not.toContain("RinCard");

    const adminSrc = readFileSync(join(import.meta.dir, "../admin.ts"), "utf8");
    expect(adminSrc).toContain("isSettingsRoute");
    expect(adminSrc).toContain("pillDismissed");

    const lessSrc = readFileSync(join(import.meta.dir, "../admin/demo-mode.less"), "utf8");
    expect(lessSrc).not.toMatch(/border-left|border-inline-start/i);
    expect(lessSrc).toContain("admin-save-bar");
    expect(lessSrc).toContain("@media (max-width: 767px)");
  });

  test("seedDemoIfUninitialized rethrows transient D1 errors instead of wiping initialized tables", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    sqlite
      .prepare(
        "INSERT INTO users (username, display_name, role, status, created_at, updated_at) VALUES ('kept', 'Kept', 'admin', 'active', '', '')",
      )
      .run();

    const transientErrorDb: RinD1Database = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            throw new Error("D1_ERROR: transient overloaded");
          },
          async all() {
            throw new Error("D1_ERROR: transient overloaded");
          },
          async run() {
            throw new Error("D1_ERROR: transient overloaded");
          },
        } as unknown as RinD1PreparedStatement;
      },
      async batch() {
        throw new Error("D1_ERROR: transient overloaded");
      },
    };

    await expect(seedDemoIfUninitialized(transientErrorDb, {})).rejects.toThrow(
      /transient overloaded/,
    );
    const kept = sqlite.query("SELECT username FROM users WHERE username = 'kept'").get() as {
      username: string;
    } | null;
    expect(kept?.username).toBe("kept");
  });

  test("routes prefer rawDb then db context over env.DB and coalesce concurrent /seed via env.DB", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const rawBacking = createMockD1(sqlite);

    const envDb: RinD1Database = {
      prepare() {
        throw new Error("env.DB should not be used when rawDb/db context is provided");
      },
      async batch() {
        throw new Error("env.DB should not be used when rawDb/db context is provided");
      },
    };

    let rawDbBatchCalls = 0;
    let seedACalls = 0;
    let seedBCalls = 0;
    let ctxDbPrepareCalls = 0;
    const makeSpyDb = (onPrepare: () => void, onBatch: () => void): RinD1Database => ({
      prepare: (sql: string) => {
        onPrepare();
        return rawBacking.prepare(sql);
      },
      async batch(stmts) {
        onBatch();
        return rawBacking.batch(stmts);
      },
    });

    const seedData = await loadDemoSeedData();
    const [archivePath, spec] = Object.entries(seedData.images)[0]!;
    const imageBytes = readFileSync(join(import.meta.dir, "../../content", archivePath));
    const routes = createDemoApiRoutes({
      getInternalFetch: () => async () =>
        new Response(
          JSON.stringify({
            item: {
              id: 77,
              key: `uploads/${archivePath}`,
              url: `/blob/uploads/${archivePath}`,
              mimeType: spec.mimeType,
              sizeBytes: spec.sizeBytes,
              width: spec.width,
              height: spec.height,
              variants: [],
            },
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        ),
    });

    const { Router } = await import("@openrin/contracts");
    const app = new Router();
    app.use("*", async (c, next) => {
      const ctx = c as unknown as { set: (k: string, v: unknown) => void };
      const role = c.req.header("x-test-role");
      if (role) ctx.set("user", { id: 1, role });
      const dbMode = c.req.header("x-test-db-mode");
      if (dbMode === "raw-a") {
        ctx.set(
          "rawDb",
          makeSpyDb(
            () => {
              seedACalls += 1;
            },
            () => {
              rawDbBatchCalls += 1;
            },
          ),
        );
        ctx.set("db", envDb);
      } else if (dbMode === "raw-b") {
        ctx.set(
          "rawDb",
          makeSpyDb(
            () => {
              seedBCalls += 1;
            },
            () => {
              rawDbBatchCalls += 1;
            },
          ),
        );
        ctx.set("db", envDb);
      } else if (dbMode === "ctx") {
        ctx.set(
          "db",
          makeSpyDb(
            () => {
              ctxDbPrepareCalls += 1;
            },
            () => {},
          ),
        );
      }
      await next();
    });
    app.route("/", routes);

    // 1. Concurrent /seed calls with distinct rawDb wrappers sharing env.DB coalesce to one run
    const [seedA, seedB] = await Promise.all([
      app.request(
        "/seed",
        { method: "POST", headers: { "x-test-db-mode": "raw-a" } },
        { DB: envDb },
      ),
      app.request(
        "/seed",
        { method: "POST", headers: { "x-test-db-mode": "raw-b" } },
        { DB: envDb },
      ),
    ]);
    expect(seedA.status).toBe(201);
    expect(seedB.status).toBe(201);
    expect(await seedA.json()).toEqual(await seedB.json());
    expect(seedACalls).toBeGreaterThan(0);
    expect(seedBCalls).toBe(0);
    expect(rawDbBatchCalls).toBeGreaterThan(0);
    const batchCountAfterSeed = rawDbBatchCalls;

    // 2. /rollback uses rawDb when present
    const rollbackRes = await app.request(
      "/rollback",
      { method: "POST", headers: { "x-test-role": "admin", "x-test-db-mode": "raw-a" } },
      { DB: envDb },
    );
    expect(rollbackRes.status).toBe(200);
    expect(rawDbBatchCalls).toBeGreaterThan(batchCountAfterSeed);

    // 3. /media falls back to c.get("db") when rawDb is absent
    const form = new FormData();
    form.set("archivePath", archivePath);
    form.set("file", new File([imageBytes], archivePath, { type: spec.mimeType }));
    const mediaRes = await app.request(
      "/media",
      {
        method: "POST",
        headers: { "x-test-role": "admin", "x-test-db-mode": "ctx" },
        body: form,
      },
      { DB: envDb },
    );
    expect(mediaRes.status).toBe(201);
    expect(ctxDbPrepareCalls).toBeGreaterThan(0);

    // 4. /media-manifest uses c.get("db") and sees the uploaded entry
    const prepareBeforeManifest = ctxDbPrepareCalls;
    const manifestRes = await app.request(
      "/media-manifest",
      { headers: { "x-test-db-mode": "ctx" } },
      { DB: envDb },
    );
    expect(manifestRes.status).toBe(200);
    const manifestJson = (await manifestRes.json()) as {
      uploaded: Record<string, { assetId: string }>;
    };
    expect(manifestJson.uploaded[archivePath]?.assetId).toBe("77");
    expect(ctxDbPrepareCalls).toBeGreaterThan(prepareBeforeManifest);
  });

  test("resetDemoIfDirty skips idle resets with 0 D1 writes and resets once after mutating API calls", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const backing = createMockD1(sqlite);
    const writeSqls: string[] = [];
    const trackingDb: RinD1Database = {
      prepare(sql: string) {
        const inner = backing.prepare(sql);
        const wrap = (stmt: RinD1PreparedStatement): RinD1PreparedStatement =>
          ({
            bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
            first: () => stmt.first(),
            all: () => stmt.all(),
            run: () => {
              if (/^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)) writeSqls.push(sql);
              return stmt.run();
            },
          }) as unknown as RinD1PreparedStatement;
        return wrap(inner);
      },
      batch: (stmts) => {
        writeSqls.push("BATCH");
        return backing.batch(stmts);
      },
    };
    const isReadOnlyBatch = (sqls: string[]) => sqls.every((s) => s === "BATCH");

    // 1. Seed initially
    await resetDemoDatabase(trackingDb, {});
    clearDemoDirtyCache(trackingDb);

    // 2. Idle resetDemoIfDirty performs 0 write statements (only 1 read batch)
    writeSqls.length = 0;
    const idleRes = await resetDemoIfDirty(trackingDb, {});
    expect(idleRes).toEqual({ reset: false, skipped: true });
    expect(isReadOnlyBatch(writeSqls)).toBe(true);
    expect(writeSqls).toHaveLength(1);

    // 3. Build middleware router
    const { Router } = await import("@openrin/contracts");
    const app = new Router();
    app.use("*", demoApiMiddleware);
    app.post("/api/v1/analytics/visit", (c) => c.json({ ok: true }));
    app.post("/api/v1/comments", (c) => c.json({ ok: true }, 201));

    // 4. Analytics visit must NOT mark demo dirty
    writeSqls.length = 0;
    const visitRes = await app.request(
      "/api/v1/analytics/visit",
      { method: "POST" },
      { DB: trackingDb },
    );
    expect(visitRes.status).toBe(200);
    expect(writeSqls).toHaveLength(0);
    expect(
      sqlite
        .query("SELECT value_json FROM plugin_kv WHERE plugin_id = 'demo-mode' AND key = ?")
        .get(DEMO_DIRTY_KEY),
    ).toBeNull();

    // 5. Real mutation marks dirty once; second mutation in same isolate writes 0 times
    writeSqls.length = 0;
    const commentRes1 = await app.request(
      "/api/v1/comments",
      { method: "POST" },
      { DB: trackingDb },
    );
    expect(commentRes1.status).toBe(201);
    expect(writeSqls.length).toBe(1);
    expect(writeSqls[0]).toContain("INSERT INTO plugin_kv");

    writeSqls.length = 0;
    const commentRes2 = await app.request(
      "/api/v1/comments",
      { method: "POST" },
      { DB: trackingDb },
    );
    expect(commentRes2.status).toBe(201);
    expect(writeSqls).toHaveLength(0);

    // 6. resetDemoIfDirty now selectively resets only comments and clears dirty markers
    const dirtyRes = await resetDemoIfDirty(trackingDb, {});
    expect(dirtyRes.reset).toBe(true);
    expect(dirtyRes.mode).toBe("selective");
    expect(dirtyRes.scopes).toEqual(["comments"]);
    expect(
      sqlite
        .query("SELECT value_json FROM plugin_kv WHERE plugin_id = 'demo-mode' AND key IN (?, ?)")
        .all(DEMO_DIRTY_KEY, DEMO_DIRTY_SCOPES_KEY),
    ).toHaveLength(0);

    // 7. Subsequent idle check skips with 0 writes again
    writeSqls.length = 0;
    const afterCleanRes = await resetDemoIfDirty(trackingDb, {});
    expect(afterCleanRes).toEqual({ reset: false, skipped: true });
    expect(writeSqls).toHaveLength(1);
  });

  test("classifyMutationScope skips non-dirty telemetry/auth/read-only endpoints and routes domain writes accurately", async () => {
    for (const nonDirty of [
      "/api/v1/analytics/visit",
      "/api/v1/admin/analytics/recalculate",
      "/api/v1/plugins/analytics-insights/compact",
      "/api/v1/auth/login",
      "/api/v1/auth/logout",
      "/api/v1/auth/refresh",
      "/api/v1/entries/hello-world/unlock",
      "/api/v1/admin/entries/embeds/preview",
      "/api/v1/admin/mirror/sync",
      "/api/v1/admin/tasks/123/cancel",
      "/api/v1/admin/migrations/apply",
      "/api/v1/downloads/1/hit",
      "/api/v1/plugins/demo-mode/rollback",
    ]) {
      expect(classifyMutationScope(nonDirty), nonDirty).toBeNull();
    }

    expect(classifyMutationScope("/api/v1/admin/entries/1")).toBe("entries");
    expect(classifyMutationScope("/api/v1/admin/categories")).toBe("entries");
    expect(classifyMutationScope("/api/v1/comments")).toBe("comments");
    expect(classifyMutationScope("/api/v1/moments")).toBe("moments");
    expect(classifyMutationScope("/api/v1/friends/apply")).toBe("friends");
    expect(classifyMutationScope("/api/v1/admin/settings")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/themes")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/themes/shiue")).toBe("settings");
    expect(classifyMutationScope("/v1/admin/themes")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/theme/active")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/entry-notice")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/mailbox/messages/1")).toBe("mailbox");
    expect(classifyMutationScope("/api/v1/admin/shortlinks")).toBe("shortlinks");
    expect(classifyMutationScope("/api/v1/admin/friend-circle/sources")).toBe("friend-circle");
    expect(classifyMutationScope("/api/v1/admin/media-shelf/items")).toBe("media-shelf");
    expect(classifyMutationScope("/api/v1/guestbook/messages")).toBe("guestbook");
    expect(classifyMutationScope("/api/v1/admin/now/uses/1")).toBe("now");
    expect(classifyMutationScope("/api/v1/polls/1/vote")).toBe("polls");
    expect(classifyMutationScope("/api/v1/admin/downloads/1")).toBe("downloads");
    expect(classifyMutationScope("/api/v1/reactions/toggle")).toBe("reactions");
    expect(classifyMutationScope("/api/v1/admin/showcase/products")).toBe("showcase");
    expect(classifyMutationScope("/api/v1/admin/custom-fields")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/custom-fields/definitions/1")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/comment-meta")).toBe("settings");
    expect(classifyMutationScope("/v1/admin/comment-meta/fields")).toBe("settings");
    expect(classifyMutationScope("/api/v1/admin/future-plugin/config")).toBe("settings");
    expect(classifyMutationScope("/api/v1/some-future-plugin")).toBeNull();
    expect(classifyMutationScope("/api/v1/plugins/unknown-plugin/action")).toBeNull();

    // Middleware performs 0 D1 writes for non-dirty endpoints
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const backing = createMockD1(sqlite);
    const { Router } = await import("@openrin/contracts");
    const app = new Router();
    app.use("*", demoApiMiddleware);
    app.post("/api/v1/auth/login", (c) => c.json({ ok: true }));
    app.post("/api/v1/admin/entries/embeds/preview", (c) => c.json({ html: "" }));
    app.post("/api/v1/admin/mirror/sync", (c) => c.json({ ok: true }));
    app.post("/api/v1/downloads/1/hit", (c) => c.json({ ok: true }));

    backing.resetMetrics();
    for (const p of [
      "/api/v1/auth/login",
      "/api/v1/admin/entries/embeds/preview",
      "/api/v1/admin/mirror/sync",
      "/api/v1/downloads/1/hit",
    ]) {
      const r = await app.request(p, { method: "POST" }, { DB: backing });
      expect(r.status).toBe(200);
    }
    expect(backing.statements).toHaveLength(0);
  });

  test("selective rollback isolates dirty scopes and preserves analytics, entry IDs, counters, sessions, and auth secret", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    sqlite.exec(`
CREATE TABLE analytics_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, metric INTEGER NOT NULL, path TEXT NOT NULL, region TEXT NOT NULL, ip TEXT NOT NULL, referer TEXT NOT NULL DEFAULT '');
CREATE TABLE analytics_dict (id INTEGER PRIMARY KEY AUTOINCREMENT, dim INTEGER NOT NULL, val TEXT NOT NULL, UNIQUE(dim, val));
CREATE TABLE analytics_rollups (tier INTEGER NOT NULL, bucket_ts INTEGER NOT NULL, visits INTEGER NOT NULL DEFAULT 0, comments INTEGER NOT NULL DEFAULT 0, payload BLOB NOT NULL, PRIMARY KEY (tier, bucket_ts)) WITHOUT ROWID;
CREATE TABLE plugin_mailbox_mailboxes (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, address TEXT NOT NULL UNIQUE, label TEXT DEFAULT '' NOT NULL, icon TEXT DEFAULT '' NOT NULL, color TEXT DEFAULT '' NOT NULL, enabled INTEGER DEFAULT 1 NOT NULL, created_at TEXT DEFAULT '' NOT NULL, updated_at TEXT DEFAULT '' NOT NULL);
CREATE TABLE plugin_mailbox_messages (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, mailbox_id INTEGER NOT NULL, message_id TEXT DEFAULT '' NOT NULL, from_address TEXT NOT NULL, from_name TEXT DEFAULT '' NOT NULL, to_address TEXT NOT NULL, cc_json TEXT DEFAULT '[]' NOT NULL, reply_to TEXT DEFAULT '' NOT NULL, subject TEXT DEFAULT '' NOT NULL, snippet TEXT DEFAULT '' NOT NULL, text_body TEXT DEFAULT '' NOT NULL, html_body TEXT DEFAULT '' NOT NULL, headers_json TEXT DEFAULT '{}' NOT NULL, attachments_json TEXT DEFAULT '[]' NOT NULL, raw_size INTEGER DEFAULT 0 NOT NULL, is_read INTEGER DEFAULT 0 NOT NULL, received_at TEXT DEFAULT '' NOT NULL);
CREATE TABLE plugin_mailbox_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, message_id INTEGER NOT NULL, filename TEXT NOT NULL, content_type TEXT NOT NULL, content_id TEXT DEFAULT '' NOT NULL, disposition TEXT DEFAULT 'attachment' NOT NULL, size INTEGER DEFAULT 0 NOT NULL, storage_key TEXT DEFAULT '' NOT NULL, content_base64 TEXT DEFAULT '' NOT NULL, created_at TEXT DEFAULT '' NOT NULL);
CREATE TABLE shortlinks (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, target_url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', status_code INTEGER NOT NULL DEFAULT 302, enabled INTEGER NOT NULL DEFAULT 1, clicks INTEGER NOT NULL DEFAULT 0, expires_at TEXT, last_clicked_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE download_resources (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, entry_slug TEXT, title TEXT NOT NULL, version TEXT, file_size TEXT, license TEXT, extract_code TEXT, note TEXT, mirrors_json TEXT NOT NULL DEFAULT '[]', download_count INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE polls (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, question TEXT NOT NULL, entry_slug TEXT, allow_multiple INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', expires_at TEXT, total_votes INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE poll_options (id INTEGER PRIMARY KEY AUTOINCREMENT, poll_id INTEGER NOT NULL, label TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, vote_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE poll_votes (id INTEGER PRIMARY KEY AUTOINCREMENT, poll_id INTEGER NOT NULL, option_id INTEGER NOT NULL, voter_hash TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE entry_embeds (entry_id INTEGER NOT NULL, embed_type TEXT NOT NULL, embed_key TEXT NOT NULL, PRIMARY KEY (entry_id, embed_type, embed_key));
    `);
    const db = createMockD1(sqlite);

    await resetDemoDatabase(db, {});
    const origWelcome = sqlite
      .query("SELECT id FROM entries WHERE slug = 'welcome-to-rin'")
      .get() as { id: number };
    const origSecret = JSON.parse(
      (
        sqlite
          .query("SELECT value_json FROM site_settings WHERE key = 'auth.signing_secret'")
          .get() as { value_json: string }
      ).value_json,
    ) as string;

    // Seed live analytics, sessions, elevated PV/HLL, shortlink clicks, download counts
    sqlite.exec(`
      INSERT INTO analytics_buckets DEFAULT VALUES;
      INSERT INTO analytics_events (ts, metric, path, region, ip) VALUES (1700000000, 1, '/', 'US', '1.1.1.1');
      INSERT INTO analytics_dict (dim, val) VALUES (1, '/');
      INSERT INTO analytics_rollups (tier, bucket_ts, visits, comments, payload) VALUES (1, 1700000000, 42, 3, X'01');
      INSERT INTO sessions (id) VALUES ('sess-keep-1');
      UPDATE entry_stats SET pv = 98765, hll_data = 'hll-preserved' WHERE entry_id = ${origWelcome.id};
      UPDATE shortlinks SET clicks = 5555, last_clicked_at = '2026-12-22T12:00:00Z' WHERE code = 'docs';
      UPDATE download_resources SET download_count = 7777 WHERE slug = 'rin-starter-kit';
    `);

    // 1. Mailbox-only dirty rollback: 0 writes to entries/settings/cache.epoch
    clearDemoDirtyCache(db);
    await markDemoDirty(db, "mailbox");
    sqlite.exec("UPDATE plugin_mailbox_messages SET is_read = 1");
    db.resetMetrics();
    const mbRes = await resetDemoIfDirty(db, {});
    expect(mbRes).toEqual({ reset: true, mode: "selective", scopes: ["mailbox"] });
    const mbSqls = db.statements.map((s) => s.sql);
    expect(
      mbSqls.some((s) =>
        /INSERT.*entries|DELETE FROM entries|UPDATE site_settings|INSERT INTO site_settings/i.test(
          s,
        ),
      ),
    ).toBe(false);
    expect(
      (
        sqlite
          .query("SELECT COUNT(*) AS c FROM plugin_mailbox_messages WHERE is_read = 0")
          .get() as { c: number }
      ).c,
    ).toBeGreaterThan(0);

    // 2. Comments-only dirty rollback touches only comments (+ cache.epoch + dirty clear), <= 8 subrequests
    // (1 read + 1 user/entries read + 1 DELETE + 4 BFS comment depth batches + 1 tail batch)
    clearDemoDirtyCache(db);
    await markDemoDirty(db, "comments");
    sqlite.exec("DELETE FROM comments");
    db.resetMetrics();
    const cmRes = await resetDemoIfDirty(db, {});
    expect(cmRes.reset).toBe(true);
    expect(cmRes.mode).toBe("selective");
    expect(cmRes.scopes).toEqual(["comments"]);
    expect(db.subrequests).toBeLessThanOrEqual(8);
    expect(
      db.statements.some((s) =>
        /DELETE FROM (entries|entry_translations|entries_fts|moments|media_assets)/i.test(s.sql),
      ),
    ).toBe(false);
    expect((sqlite.query("SELECT COUNT(*) AS c FROM comments").get() as { c: number }).c).toBe(18);

    // 3. Settings-only dirty rollback diffs ONLY changed keys (skips theme.active / i18n.config / modules.states)
    clearDemoDirtyCache(db);
    await markDemoDirty(db, "settings");
    sqlite.exec("UPDATE site_settings SET value_json = '\"Tampered\"' WHERE key = 'site.name'");
    db.resetMetrics();
    const setRes = await resetDemoIfDirty(db, {});
    expect(setRes.reset).toBe(true);
    expect(setRes.mode).toBe("selective");
    expect(setRes.scopes).toEqual(["settings"]);
    const settingsWrite = db.statements.find((s) => /INSERT INTO site_settings/i.test(s.sql));
    expect(settingsWrite).toBeDefined();
    // Only 2 rows written: site.name + cache.epoch (4 binds each = 8 binds)
    expect(settingsWrite!.bindCount).toBe(8);
    expect(
      JSON.parse(
        (
          sqlite.query("SELECT value_json FROM site_settings WHERE key = 'site.name'").get() as {
            value_json: string;
          }
        ).value_json,
      ),
    ).toBe("Rin Demo");

    // 4. Entries-only dirty rollback preserves entry IDs, entry_stats, removes extra post, restores embeds idempotently
    clearDemoDirtyCache(db);
    await markDemoDirty(db, "entries");
    sqlite.exec(
      "INSERT INTO entries (slug, type, status, author_id, created_at, updated_at) VALUES ('visitor-spam', 'post', 'published', 1, '', '')",
    );
    db.resetMetrics();
    const entRes = await resetDemoIfDirty(db, {});
    expect(entRes.reset).toBe(true);
    expect(entRes.mode).toBe("selective");
    expect(entRes.scopes).toEqual(["entries"]);
    expect(
      (
        sqlite.query("SELECT COUNT(*) AS c FROM entries WHERE slug = 'visitor-spam'").get() as {
          c: number;
        }
      ).c,
    ).toBe(0);
    const welcomeAfterEntries = sqlite
      .query("SELECT id FROM entries WHERE slug = 'welcome-to-rin'")
      .get() as { id: number };
    expect(welcomeAfterEntries.id).toBe(origWelcome.id);
    const statsAfterEntries = sqlite
      .query("SELECT pv, hll_data FROM entry_stats WHERE entry_id = ?")
      .get(origWelcome.id) as { pv: number; hll_data: string };
    expect(statsAfterEntries).toEqual({ pv: 98765, hll_data: "hll-preserved" });
    const welcomeMd = (
      sqlite
        .query("SELECT content_md FROM entry_translations WHERE entry_id = ? AND locale = 'zh-CN'")
        .get(origWelcome.id) as { content_md: string }
    ).content_md;
    expect(welcomeMd.split("[[download:rin-starter-kit]]").length - 1).toBe(1);
    expect(welcomeMd.split("[[poll:next-plugin-2026]]").length - 1).toBe(1);

    // 5. Full rollback preserves all analytics tables, sessions, signing secret, entry IDs, PV/HLL, shortlink clicks & download counts
    await resetDemoDatabase(db, {});
    expect(
      (sqlite.query("SELECT COUNT(*) AS c FROM analytics_buckets").get() as { c: number }).c,
    ).toBe(1);
    expect(
      (sqlite.query("SELECT COUNT(*) AS c FROM analytics_events").get() as { c: number }).c,
    ).toBe(1);
    expect(
      (sqlite.query("SELECT COUNT(*) AS c FROM analytics_dict").get() as { c: number }).c,
    ).toBe(1);
    expect(
      (sqlite.query("SELECT COUNT(*) AS c FROM analytics_rollups").get() as { c: number }).c,
    ).toBe(1);
    expect(
      (
        sqlite.query("SELECT COUNT(*) AS c FROM sessions WHERE id = 'sess-keep-1'").get() as {
          c: number;
        }
      ).c,
    ).toBe(1);
    const secretAfterFull = JSON.parse(
      (
        sqlite
          .query("SELECT value_json FROM site_settings WHERE key = 'auth.signing_secret'")
          .get() as { value_json: string }
      ).value_json,
    ) as string;
    expect(secretAfterFull).toBe(origSecret);
    expect(
      (sqlite.query("SELECT id FROM entries WHERE slug = 'welcome-to-rin'").get() as { id: number })
        .id,
    ).toBe(origWelcome.id);
    expect(
      sqlite.query("SELECT pv, hll_data FROM entry_stats WHERE entry_id = ?").get(origWelcome.id),
    ).toEqual({ pv: 98765, hll_data: "hll-preserved" });
    expect(
      sqlite.query("SELECT clicks, last_clicked_at FROM shortlinks WHERE code = 'docs'").get(),
    ).toEqual({ clicks: 5555, last_clicked_at: "2026-12-22T12:00:00Z" });
    expect(
      sqlite
        .query("SELECT download_count FROM download_resources WHERE slug = 'rin-starter-kit'")
        .get(),
    ).toEqual({ download_count: 7777 });
  });

  test("buildSettingsDiffQueue preserves system/external site_settings keys and oauth*/turnstile* prefixes while pruning stray keys", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);

    const preservedEntries: Array<[string, string, number]> = [
      ["media.refs_indexed", "true", 0],
      ["media.refs_backfilling", "false", 0],
      ["entries.config", '{"maxLength":100000}', 0],
      ["r2.cache", '{"enabled":true}', 0],
      ["plugins.configs", '{"demo-mode":{}}', 0],
      ["site.head", '"<meta name=\\"x\\" content=\\"1\\">"', 1],
      ["site.seo", '{"robots":"index,follow"}', 1],
      ["ai.config", '{"provider":"openai"}', 0],
      ["oauth.providers", '[{"id":"github"}]', 0],
      ["oauth_oidc.config", '{"issuer":"https://idp.example"}', 0],
      ["turnstile.config", '{"enabled":true}', 0],
      ["turnstile_secret", '"ts-secret"', 0],
      ["storage.config", '{"backend":"r2"}', 0],
      ["webhook.config", '{"url":"https://hook.example"}', 0],
      ["corsOrigins", '["https://demo.openrin.org"]', 0],
      ["db_migrator.job", '{"status":"idle"}', 0],
      ["cache.epoch", "5", 1],
      ["auth.signing_secret", '"super-secret-value"', 0],
      ["demo.seed_fingerprint", '"fp-123"', 0],
    ];
    const strayKeys = ["visitor.tampered", "random.junk_setting"];

    const insert = sqlite.prepare(
      "INSERT INTO site_settings (key, value_json, is_public, updated_at) VALUES (?, ?, ?, '2026-12-24T00:00:00Z')",
    );
    const existingSettings = new Map<string, StoredSettingEntry>();
    for (const [k, v, pub] of preservedEntries) {
      insert.run(k, v, pub);
      existingSettings.set(k, { valueJson: v, isPublic: pub });
    }
    for (const k of strayKeys) {
      insert.run(k, '"junk"', 0);
      existingSettings.set(k, { valueJson: '"junk"', isPublic: 0 });
    }

    const { settingsQueue } = await buildSettingsDiffQueue(db, {
      env: {},
      nextEpoch: 6,
      nowIso: "2026-12-24T01:00:00Z",
      existingSettings,
      bumpEpoch: true,
      includeSeedFingerprint: false,
      includeSigningSecret: false,
      pruneExtraSettings: true,
    });
    await executeBatchedStatements(db, settingsQueue);

    const remainingKeys = new Set(
      (sqlite.query("SELECT key FROM site_settings").all() as Array<{ key: string }>).map(
        (r) => r.key,
      ),
    );
    for (const [k] of preservedEntries) {
      expect(remainingKeys.has(k), `expected preserved key ${k} to survive`).toBe(true);
    }
    for (const k of strayKeys) {
      expect(remainingKeys.has(k), `expected stray key ${k} to be pruned`).toBe(false);
    }
  });

  test("middleware marks /v1/admin/themes as settings (not full) and skips dirty marking for unknown non-core routes", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);
    const { Router } = await import("@openrin/contracts");
    const app = new Router();
    app.use("*", demoApiMiddleware);
    app.patch("/api/v1/admin/themes", (c) => c.json({ ok: true }));
    app.post("/api/v1/plugins/unknown-future-plugin/ping", (c) => c.json({ ok: true }));

    const themeRes = await app.request("/api/v1/admin/themes", { method: "PATCH" }, { DB: db });
    expect(themeRes.status).toBe(200);
    const afterTheme = sqlite
      .query("SELECT value_json FROM plugin_kv WHERE plugin_id = 'demo-mode' AND key = ?")
      .get(DEMO_DIRTY_SCOPES_KEY) as { value_json: string } | null;
    expect(afterTheme).not.toBeNull();
    expect(JSON.parse(afterTheme!.value_json)).toEqual({ settings: 1 });

    clearDemoDirtyCache(db);
    db.resetMetrics();
    const unknownRes = await app.request(
      "/api/v1/plugins/unknown-future-plugin/ping",
      { method: "POST" },
      { DB: db },
    );
    expect(unknownRes.status).toBe(200);
    expect(db.statements).toHaveLength(0);
  });

  test("middleware marks /v1/admin/custom-fields and /v1/admin/comment-meta as settings dirty scope", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);
    const { Router } = await import("@openrin/contracts");
    const app = new Router();
    app.use("*", demoApiMiddleware);
    app.post("/api/v1/admin/custom-fields/definitions", (c) => c.json({ ok: true }, 201));
    app.put("/api/v1/admin/comment-meta/config", (c) => c.json({ ok: true }));

    for (const [path, method, expectedStatus] of [
      ["/api/v1/admin/custom-fields/definitions", "POST", 201],
      ["/api/v1/admin/comment-meta/config", "PUT", 200],
    ] as const) {
      sqlite.exec("DELETE FROM plugin_kv");
      clearDemoDirtyCache(db);
      const res = await app.request(path, { method }, { DB: db });
      expect(res.status).toBe(expectedStatus);
      const row = sqlite
        .query("SELECT value_json FROM plugin_kv WHERE plugin_id = 'demo-mode' AND key = ?")
        .get(DEMO_DIRTY_SCOPES_KEY) as { value_json: string } | null;
      expect(row).not.toBeNull();
      expect(JSON.parse(row!.value_json)).toEqual({ settings: 1 });
    }
  });

  test("demo-mode:reset cron catches D1 quota and read-only errors across cause chain up to depth 5", async () => {
    const quotaErr = new Error("D1_ERROR: daily row write limit exceeded");
    const nestedAt5 = new Error("l5", {
      cause: new Error("l4", {
        cause: new Error("l3", {
          cause: new Error("l2", {
            cause: new Error("l1", { cause: quotaErr }),
          }),
        }),
      }),
    });
    const nestedAt6 = new Error("l6", { cause: nestedAt5 });

    expect(isD1ReadOnlyOrQuotaError(quotaErr)).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(new Error("SQLITE_READONLY: readonly database"))).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(nestedAt5)).toBe(true);
    expect(isD1ReadOnlyOrQuotaError(nestedAt6)).toBe(false);
    expect(isD1ReadOnlyOrQuotaError(new Error("syntax error"))).toBe(false);

    let cronHandler:
      | ((args: { db: RinD1Database; env: Record<string, unknown> }) => Promise<void>)
      | undefined;
    const fakeRouter = {
      route: () => () => {},
      use: () => () => {},
    };
    const fakeCron = {
      register: (
        name: string,
        fn: (args: { db: RinD1Database; env: Record<string, unknown> }) => Promise<void>,
      ) => {
        if (name === "demo-mode:reset") cronHandler = fn;
        return () => {};
      },
    };
    plugin.apply(
      {
        require: (name: string) => (name === "router" ? fakeRouter : fakeCron),
        inject: () => {},
        onDispose: () => {},
      } as never,
      {} as never,
    );
    expect(cronHandler).toBeDefined();

    const makeFailingDb = (err: Error): RinD1Database => ({
      prepare: () => ({
        bind() {
          return this;
        },
        async first() {
          throw err;
        },
        async all() {
          throw err;
        },
        async run() {
          throw err;
        },
      }),
      async batch() {
        throw err;
      },
    });

    const origWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      await expect(
        cronHandler!({ db: makeFailingDb(nestedAt5), env: {} }),
      ).resolves.toBeUndefined();
      expect(warnings.length).toBe(1);
      await expect(
        cronHandler!({ db: makeFailingDb(new Error("D1_ERROR: unrelated failure")), env: {} }),
      ).rejects.toThrow("unrelated failure");
    } finally {
      console.warn = origWarn;
    }
  });

  test("readInitialStateForReset rethrows non-schema errors and readMediaManifest logs unexpected failures", async () => {
    const quotaError = new Error("D1_ERROR: exceeded free tier quota");
    const quotaDb: RinD1Database = {
      prepare: () => ({
        bind() {
          return this;
        },
        async first() {
          throw quotaError;
        },
        async all() {
          throw quotaError;
        },
        async run() {
          throw quotaError;
        },
      }),
      async batch() {
        throw quotaError;
      },
    };

    await expect(resetDemoDatabase(quotaDb, {})).rejects.toThrow("exceeded free tier quota");

    const origWarn = console.warn;
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    try {
      expect(await readMediaManifest(quotaDb)).toEqual({});
      expect(warnings.length).toBe(1);

      warnings.length = 0;
      const missingTableDb: RinD1Database = {
        prepare: () => ({
          bind() {
            return this;
          },
          async first() {
            throw new Error("no such table: plugin_kv");
          },
          async all() {
            throw new Error("no such table: plugin_kv");
          },
          async run() {
            throw new Error("no such table: plugin_kv");
          },
        }),
        async batch() {
          throw new Error("no such table: plugin_kv");
        },
      };
      expect(await readMediaManifest(missingTableDb)).toEqual({});
      expect(warnings.length).toBe(0);
    } finally {
      console.warn = origWarn;
    }
  });

  test("POST /seed and POST /rollback return 503 degraded headers on D1 quota/read-only errors and propagate other errors", async () => {
    const { Router } = await import("@openrin/contracts");
    const makeApp = () => {
      const app = new Router();
      app.use("*", async (c, next) => {
        const role = c.req.header("x-test-role");
        if (role) {
          (c as unknown as { set: (k: string, v: unknown) => void }).set("user", { id: 1, role });
        }
        await next();
      });
      app.onError((err, c) => c.json({ error: { code: "BOOM", message: err.message } }, 500));
      app.route("/", createDemoApiRoutes());
      return app;
    };

    const makeFailingDb = (err: Error): RinD1Database => ({
      prepare: () => ({
        bind() {
          return this;
        },
        async first() {
          throw err;
        },
        async all() {
          throw err;
        },
        async run() {
          throw err;
        },
      }),
      async batch() {
        throw err;
      },
    });

    const app = makeApp();
    const quotaErr = new Error("D1_ERROR: daily row write limit exceeded");
    const wrappedReadOnlyErr = new Error("batch failed", {
      cause: new Error("SQLITE_READONLY: readonly database"),
    });
    const otherErr = new Error("D1_ERROR: unrelated failure");

    // POST /seed — quota error -> 503 + degraded headers
    const seedQuotaRes = await app.request(
      "/seed",
      { method: "POST" },
      { DB: makeFailingDb(quotaErr) },
    );
    expect(seedQuotaRes.status).toBe(503);
    expect(seedQuotaRes.headers.get("X-Rin-Degraded")).toBe("d1-write-quota");
    expect(seedQuotaRes.headers.get("Cache-Control")).toBe("no-store");
    expect(seedQuotaRes.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");
    expect(await seedQuotaRes.json()).toMatchObject({
      error: { code: "SERVICE_UNAVAILABLE", messageKey: "common.d1QuotaExceeded" },
    });

    // POST /seed — non-quota error propagates to onError -> 500
    const seedOtherRes = await app.request(
      "/seed",
      { method: "POST" },
      { DB: makeFailingDb(otherErr) },
    );
    expect(seedOtherRes.status).toBe(500);
    expect(seedOtherRes.headers.get("X-Rin-Degraded")).toBeNull();
    expect(await seedOtherRes.json()).toMatchObject({
      error: { code: "BOOM", message: "D1_ERROR: unrelated failure" },
    });

    // POST /rollback — read-only wrapped cause error -> 503 + degraded headers
    const rollbackReadOnlyRes = await app.request(
      "/rollback",
      { method: "POST", headers: { "x-test-role": "admin" } },
      { DB: makeFailingDb(wrappedReadOnlyErr) },
    );
    expect(rollbackReadOnlyRes.status).toBe(503);
    expect(rollbackReadOnlyRes.headers.get("X-Rin-Degraded")).toBe("d1-write-quota");
    expect(rollbackReadOnlyRes.headers.get("Cache-Control")).toBe("no-store");
    expect(rollbackReadOnlyRes.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");
    expect(await rollbackReadOnlyRes.json()).toMatchObject({
      error: { code: "SERVICE_UNAVAILABLE", messageKey: "common.d1QuotaExceeded" },
    });

    // POST /rollback?mode=dirty — quota error -> 503 + degraded headers
    const rollbackDirtyQuotaRes = await app.request(
      "/rollback?mode=dirty",
      { method: "POST", headers: { "x-test-role": "admin" } },
      { DB: makeFailingDb(quotaErr) },
    );
    expect(rollbackDirtyQuotaRes.status).toBe(503);
    expect(rollbackDirtyQuotaRes.headers.get("X-Rin-Degraded")).toBe("d1-write-quota");
    expect(rollbackDirtyQuotaRes.headers.get("Cache-Control")).toBe("no-store");
    expect(rollbackDirtyQuotaRes.headers.get("X-Rin-Skip-D1-Bookmark")).toBe("1");

    // POST /rollback — non-quota error propagates to onError -> 500
    const rollbackOtherRes = await app.request(
      "/rollback",
      { method: "POST", headers: { "x-test-role": "admin" } },
      { DB: makeFailingDb(otherErr) },
    );
    expect(rollbackOtherRes.status).toBe(500);
    expect(rollbackOtherRes.headers.get("X-Rin-Degraded")).toBeNull();
    expect(await rollbackOtherRes.json()).toMatchObject({
      error: { code: "BOOM", message: "D1_ERROR: unrelated failure" },
    });
  });
});
