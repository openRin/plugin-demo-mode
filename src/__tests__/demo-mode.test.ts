import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { demoApiMiddleware } from "../guard.ts";
import plugin, { createDemoApiRoutes } from "../index.ts";
import { resetDemoDatabase, seedDemoIfUninitialized } from "../seed.ts";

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
CREATE TABLE media_variants (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
CREATE TABLE media_assets (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
CREATE TABLE analytics_buckets (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
CREATE TABLE site_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value_json TEXT NOT NULL,
  is_public INTEGER DEFAULT 0 NOT NULL,
  updated_at TEXT DEFAULT '' NOT NULL
);
CREATE VIRTUAL TABLE entries_fts USING fts5(entry_id UNINDEXED, locale UNINDEXED, title, summary, plain_text);
`;

function createMockD1(sqlite: Database): RinD1Database {
  const makeStmt = (sql: string, bound: unknown[] = []): RinD1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      return (sqlite.prepare(sql).get(...(bound as [])) as T | null) ?? null;
    },
    async all<T = Record<string, unknown>>() {
      const trimmed = sql.trimStart().toUpperCase();
      const isDml = trimmed.startsWith("INSERT") || trimmed.startsWith("DELETE");
      if (isDml && !/\bRETURNING\b/i.test(sql)) {
        sqlite.prepare(sql).run(...(bound as []));
        return { results: [] as T[], success: true };
      }
      return { results: sqlite.prepare(sql).all(...(bound as [])) as T[], success: true };
    },
    async run() {
      sqlite.prepare(sql).run(...(bound as []));
      return { results: [], success: true };
    },
  });

  return {
    prepare: (q) => makeStmt(q),
    async batch(stmts) {
      const res = [];
      for (const s of stmts) res.push(await s.all());
      return res as never;
    },
  };
}

describe("@openrin/plugin-demo-mode", () => {
  test("seeds idempotently via POST /seed, resets via onScheduled, and bumps cache.epoch", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(SCHEMA_SQL);
    const db = createMockD1(sqlite);

    const routes = createDemoApiRoutes();
    const firstRes = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(firstRes.status).toBe(201);
    expect(await firstRes.json()).toEqual({ seeded: true, cacheEpoch: 1 });

    const secondRes = await routes.request("/seed", { method: "POST" }, { DB: db });
    expect(secondRes.status).toBe(200);
    expect(await secondRes.json()).toEqual({ seeded: false });

    const postCount = sqlite
      .query("SELECT COUNT(*) AS c FROM entries WHERE type = 'post'")
      .get() as { c: number };
    expect(postCount.c).toBe(4);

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
    await resetDemoDatabase(db, {});
    const epochRow = sqlite
      .query("SELECT value_json FROM site_settings WHERE key = 'cache.epoch'")
      .get() as { value_json: string };
    expect(JSON.parse(epochRow.value_json)).toBe(2);

    const directSeed = await seedDemoIfUninitialized(db, {});
    expect(directSeed).toEqual({ seeded: false });
    const reset = await resetDemoDatabase(db, {});
    expect(reset.cacheEpoch).toBe(3);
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
    const blockedReq = new Request("https://demo.openrin.org/api/v1/users", { method: "POST" });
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
  });
});
