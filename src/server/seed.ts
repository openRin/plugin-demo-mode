import type { RinD1Database } from "@openrin/contracts";
import { getDemoCredentials } from "./config.ts";
import { generateOpaqueToken } from "./crypto.ts";
import { type DemoMediaManifestEntry, loadDemoSeedData } from "./data.ts";
import { buildEntryContentQueue, seedEntries } from "./seed-archive.ts";
import { buildSocialContentQueue, seedComments } from "./seed-social.ts";
import {
  buildSettingsAndTagsQueue,
  executeBatchedStatements,
  getCachedPasswordHash,
  wipeTablesAndSeedAdmin,
} from "./seed-cleanup.ts";
import {
  computeSeedFingerprint,
  DEMO_PLUGIN_ID,
  MEDIA_MANIFEST_KEY,
  parseMediaManifestJson,
  readMediaManifest,
  seedMediaAssets,
  writeMediaManifestEntry,
} from "./seed-media.ts";

export { computeSeedFingerprint, readMediaManifest, writeMediaManifestEntry };

async function readInitialStateForReset(db: RinD1Database): Promise<{
  prevEpoch: number;
  mediaManifest: Record<string, DemoMediaManifestEntry>;
}> {
  try {
    const res = await db.batch<{ value_json?: string }>([
      db.prepare("SELECT value_json FROM site_settings WHERE key = ? LIMIT 1").bind("cache.epoch"),
      db
        .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY),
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
  const authorId = await wipeTablesAndSeedAdmin(db, creds.username, passwordHash, nowIso);

  // Batch 3: Insert all valid media_assets in 1 batch
  const { mediaUrlMap, variantQueue } = await seedMediaAssets(
    db,
    mediaManifest,
    seedData.images,
    authorId,
    nowIso,
  );

  // Batch 4: Insert media_variants + site_settings + unique tags
  const allEntries = [...seedData.posts, ...seedData.pages];
  const settingsAndTagsQueue = await buildSettingsAndTagsQueue(db, {
    env,
    nextEpoch,
    signingSecret,
    seedFingerprint,
    prebuiltFooterHtml: seedData.footerHtml,
    allEntries,
    nowIso,
  });
  await executeBatchedStatements(db, [...variantQueue, ...settingsAndTagsQueue]);

  // Batch 5: Insert all entries (posts + pages) in 1 batch
  const entryIdBySlug = await seedEntries(db, allEntries, authorId, mediaUrlMap);

  // Batches 6..N: Queue all translations, entry_tags, entries_fts, entry_stats, moments, friends
  const contentQueue = [
    ...(await buildEntryContentQueue(db, {
      allEntries,
      entryIdBySlug,
      mediaUrlMap,
      nowIso,
    })),
    ...(await buildSocialContentQueue(db, {
      moments: seedData.moments,
      friends: seedData.friends,
      authorId,
      mediaUrlMap,
      nowIso,
    })),
  ];
  await executeBatchedStatements(db, contentQueue);

  // Final batches: comments (top-level then nested replies by BFS depth)
  await seedComments(db, seedData.comments, entryIdBySlug, authorId, creds.username);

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
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY),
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
