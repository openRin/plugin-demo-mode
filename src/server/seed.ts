import type { RinD1Database } from "@openrin/contracts";
import { getDemoCredentials } from "./config.ts";
import { generateOpaqueToken } from "./crypto.ts";
import { type DemoMediaManifestEntry, loadDemoSeedData } from "./data.ts";
import { buildEntryContentQueue, prepareEntryInserts } from "./seed-archive.ts";
import {
  buildSettingsAndTagsQueue,
  executeBatchedStatements,
  executeBatchedStatementsWithResults,
  getCachedPasswordHash,
  wipeTablesAndSeedAdmin,
} from "./seed-cleanup.ts";
import { seedInstalledEcosystemPlugins } from "./seed-ecosystem.ts";
import {
  buildMediaVariantQueue,
  computeSeedFingerprint,
  DEMO_PLUGIN_ID,
  isMissingBlurhashColumnError,
  MEDIA_MANIFEST_KEY,
  parseMediaManifestJson,
  prepareMediaAssetInserts,
  readMediaManifest,
  writeMediaManifestEntry,
} from "./seed-media.ts";
import { buildSocialContentQueue, seedComments } from "./seed-social.ts";

export const DEMO_DIRTY_KEY = "dirty";
const dirtyMarkedByDb = new WeakSet<object>();

export function clearDemoDirtyCache(db: RinD1Database, coalesceKey?: object): void {
  dirtyMarkedByDb.delete(db as unknown as object);
  if (coalesceKey) dirtyMarkedByDb.delete(coalesceKey);
}

export async function markDemoDirty(db: RinD1Database, coalesceKey?: object): Promise<void> {
  const key = coalesceKey ?? (db as unknown as object);
  if (dirtyMarkedByDb.has(key)) return;
  await db
    .prepare(
      "INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at) VALUES (?, ?, 'true', ?) " +
        "ON CONFLICT(plugin_id, key) DO UPDATE SET value_json = 'true', updated_at = excluded.updated_at",
    )
    .bind(DEMO_PLUGIN_ID, DEMO_DIRTY_KEY, new Date().toISOString())
    .run();
  dirtyMarkedByDb.add(key);
}

export { computeSeedFingerprint, readMediaManifest, writeMediaManifestEntry };

async function readInitialStateForReset(db: RinD1Database): Promise<{
  prevEpoch: number;
  mediaManifest: Record<string, DemoMediaManifestEntry>;
  existingTables: Set<string>;
}> {
  try {
    const res = await db.batch<{ value_json?: string; name?: string }>([
      db.prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1").bind("cache.epoch"),
      db
        .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY),
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'"),
    ]);
    const epochRaw = res[0]?.results?.[0]?.value_json;
    const parsedEpoch = epochRaw ? Number(JSON.parse(epochRaw)) : 0;
    const prevEpoch = Number.isFinite(parsedEpoch) && parsedEpoch > 0 ? parsedEpoch : 0;
    const mediaManifest = parseMediaManifestJson(res[1]?.results?.[0]?.value_json);
    const existingTables = new Set(
      (res[2]?.results ?? []).map((r) => String(r.name ?? "")).filter(Boolean),
    );
    return { prevEpoch, mediaManifest, existingTables };
  } catch {
    return {
      prevEpoch: 0,
      mediaManifest: await readMediaManifest(db),
      existingTables: new Set<string>(),
    };
  }
}

export async function resetDemoDatabase(
  db: RinD1Database,
  env: Record<string, unknown>,
  preloaded?: {
    prevEpoch: number;
    mediaManifest: Record<string, DemoMediaManifestEntry>;
    existingTables?: ReadonlySet<string>;
  },
  options?: { coalesceKey?: object },
): Promise<{ cacheEpoch: number }> {
  const creds = getDemoCredentials(env);
  const { prevEpoch, mediaManifest, existingTables } =
    preloaded ?? (await readInitialStateForReset(db));
  const nextEpoch = Math.max(1, prevEpoch + 1);
  const nowIso = new Date().toISOString();
  const seedData = await loadDemoSeedData();
  const passwordHash = await getCachedPasswordHash(creds.password, seedData.defaultPasswordHash);
  const rawJwtSecret = typeof env.JWT_SECRET === "string" ? env.JWT_SECRET : "";
  const signingSecret = rawJwtSecret.length >= 16 ? rawJwtSecret : generateOpaqueToken(32);
  const seedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);

  // Batch 2: Wipe tables + insert admin user
  const authorId = await wipeTablesAndSeedAdmin(db, creds.username, passwordHash, nowIso);

  // Batch 3: Insert media_assets + entries (posts + pages) in 1 batch
  const allEntries = [...seedData.posts, ...seedData.pages];
  let mediaPrep = prepareMediaAssetInserts(
    db,
    mediaManifest,
    seedData.images,
    authorId,
    nowIso,
    true,
  );
  const entryStmts = prepareEntryInserts(db, allEntries, authorId, mediaPrep.mediaUrlMap);
  const batch3Stmts = [...mediaPrep.stmts, ...entryStmts];
  let batch3Results: Array<{ results?: Array<{ id: number }> }> = [];
  if (batch3Stmts.length > 0) {
    try {
      batch3Results = await db.batch<{ id: number }>(batch3Stmts);
    } catch (err) {
      if (!isMissingBlurhashColumnError(err)) throw err;
      mediaPrep = prepareMediaAssetInserts(
        db,
        mediaManifest,
        seedData.images,
        authorId,
        nowIso,
        false,
      );
      const fallbackStmts = [...mediaPrep.stmts, ...entryStmts];
      batch3Results = await db.batch<{ id: number }>(fallbackStmts);
    }
  }

  const mediaResults = batch3Results.slice(0, mediaPrep.stmts.length);
  const entryResults = batch3Results.slice(mediaPrep.stmts.length);
  const variantQueue = buildMediaVariantQueue(db, mediaPrep.validMedia, mediaResults, nowIso);
  const entryIdBySlug = new Map<string, number>();
  allEntries.forEach((entry, idx) => {
    const id = entryResults[idx]?.results?.[0]?.id;
    if (id) entryIdBySlug.set(entry.slug, id);
  });

  // Batch 4: Packed multi-row media_variants + site_settings + unique tags (RETURNING id, slug)
  const { settingsQueue, tagQueue } = await buildSettingsAndTagsQueue(db, {
    env,
    nextEpoch,
    signingSecret,
    seedFingerprint,
    prebuiltFooterHtml: seedData.footerHtml,
    allEntries,
    nowIso,
  });
  const batch4Queue = [
    ...variantQueue,
    ...settingsQueue,
    {
      stmt: db
        .prepare("DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?")
        .bind(DEMO_PLUGIN_ID, DEMO_DIRTY_KEY),
      weightChars: 64,
    },
    ...tagQueue,
  ];
  const batch4Results = await executeBatchedStatementsWithResults<{ id: number; slug: string }>(
    db,
    batch4Queue,
  );
  const tagResults = batch4Results.slice(variantQueue.length + settingsQueue.length + 1);
  const tagIdBySlug = new Map<string, number>();
  for (const res of tagResults) {
    for (const row of res.results ?? []) {
      if (row.id && row.slug) tagIdBySlug.set(row.slug, row.id);
    }
  }

  // Batches 5..N: Queue translations, entries_fts, packed entry_tags/entry_stats/friends, moments
  const contentQueue = [
    ...(await buildEntryContentQueue(db, {
      allEntries,
      entryIdBySlug,
      tagIdBySlug,
      mediaUrlMap: mediaPrep.mediaUrlMap,
      nowIso,
    })),
    ...(await buildSocialContentQueue(db, {
      moments: seedData.moments,
      friends: seedData.friends,
      authorId,
      mediaUrlMap: mediaPrep.mediaUrlMap,
      nowIso,
    })),
  ];
  await executeBatchedStatements(db, contentQueue);

  // Final batches: comments (top-level then nested replies by BFS depth)
  await seedComments(db, seedData.comments, entryIdBySlug, authorId, creds.username);

  // Conditionally seed & reset installed official ecosystem plugins
  await seedInstalledEcosystemPlugins(db, {
    entryIdBySlug,
    nowIso,
    existingTables: existingTables ?? new Set<string>(),
  });

  clearDemoDirtyCache(db, options?.coalesceKey);

  return { cacheEpoch: nextEpoch };
}

export async function resetDemoIfDirty(
  db: RinD1Database,
  env: Record<string, unknown>,
  options?: { coalesceKey?: object },
): Promise<{ reset: boolean; skipped?: boolean; cacheEpoch?: number }> {
  const seedData = await loadDemoSeedData();
  let initialized = false;
  let storedFingerprint = "";
  let prevEpoch = 0;
  let mediaManifest: Record<string, DemoMediaManifestEntry> = {};
  let isDirty = false;
  let existingTables = new Set<string>();

  try {
    const res = await db.batch<{ key?: string; value_json?: string; name?: string }>([
      db.prepare(
        "SELECT key, value_json FROM site_settings WHERE key IN ('site.initialized', 'demo.seed_fingerprint', 'cache.epoch')",
      ),
      db
        .prepare("SELECT key, value_json FROM plugin_kv WHERE plugin_id = ? AND key IN (?, ?)")
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY, DEMO_DIRTY_KEY),
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'"),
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
    for (const row of res[1]?.results ?? []) {
      if (row.key === MEDIA_MANIFEST_KEY) {
        mediaManifest = parseMediaManifestJson(row.value_json);
      } else if (row.key === DEMO_DIRTY_KEY) {
        isDirty = row.value_json === "true" || row.value_json === '"true"';
      }
    }
    existingTables = new Set(
      (res[2]?.results ?? []).map((r) => String(r.name ?? "")).filter(Boolean),
    );
  } catch (err) {
    if (!isMissingSchemaError(err)) {
      throw err;
    }
    initialized = false;
    mediaManifest = await readMediaManifest(db);
  }

  const expectedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);
  if (initialized && storedFingerprint === expectedFingerprint && !isDirty) {
    clearDemoDirtyCache(db, options?.coalesceKey);
    return { reset: false, skipped: true };
  }

  const res = await resetDemoDatabase(
    db,
    env,
    { prevEpoch, mediaManifest, existingTables },
    options,
  );
  return { reset: true, cacheEpoch: res.cacheEpoch };
}

const seedInFlight = new WeakMap<object, Promise<{ seeded: boolean; cacheEpoch?: number }>>();

function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such (?:table|column)/i.test(msg);
}

async function runSeedDemoIfUninitialized(
  db: RinD1Database,
  env: Record<string, unknown>,
): Promise<{ seeded: boolean; cacheEpoch?: number }> {
  const seedData = await loadDemoSeedData();
  let initialized = false;
  let storedFingerprint = "";
  let prevEpoch = 0;
  let mediaManifest: Record<string, DemoMediaManifestEntry> = {};
  let existingTables = new Set<string>();

  try {
    const res = await db.batch<{ key?: string; value_json?: string; name?: string }>([
      db.prepare(
        "SELECT key, value_json FROM site_settings WHERE key IN ('site.initialized', 'demo.seed_fingerprint', 'cache.epoch')",
      ),
      db
        .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY),
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'"),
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
    existingTables = new Set(
      (res[2]?.results ?? []).map((r) => String(r.name ?? "")).filter(Boolean),
    );
  } catch (err) {
    // Only treat missing schema tables as uninitialized; rethrow real/transient D1 errors
    // so a temporary hiccup can never wipe an initialized demo database.
    if (!isMissingSchemaError(err)) {
      throw err;
    }
    initialized = false;
    mediaManifest = await readMediaManifest(db);
  }

  const expectedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);
  if (initialized && storedFingerprint === expectedFingerprint) {
    return { seeded: false };
  }

  const res = await resetDemoDatabase(db, env, { prevEpoch, mediaManifest, existingTables });
  return { seeded: true, cacheEpoch: res.cacheEpoch };
}

export async function seedDemoIfUninitialized(
  db: RinD1Database,
  env: Record<string, unknown>,
  options?: { coalesceKey?: object },
): Promise<{ seeded: boolean; cacheEpoch?: number }> {
  const key = options?.coalesceKey ?? (db as unknown as object);
  const existing = seedInFlight.get(key);
  if (existing) {
    return existing;
  }
  const promise = runSeedDemoIfUninitialized(db, env).finally(() => {
    if (seedInFlight.get(key) === promise) {
      seedInFlight.delete(key);
    }
  });
  seedInFlight.set(key, promise);
  return promise;
}
