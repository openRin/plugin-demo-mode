import type { RinD1Database } from "@openrin/contracts";
import { getDemoCredentials } from "./config.ts";
import { generateOpaqueToken } from "./crypto.ts";
import { DEMO_SITE_CONFIG, type DemoMediaManifestEntry, loadDemoSeedData } from "./data.ts";
import { buildEntryContentQueue, prepareEntryInserts } from "./seed-archive.ts";
import {
  buildSettingsAndTagsQueue,
  buildSettingsDiffQueue,
  buildTagsQueue,
  executeBatchedStatements,
  executeBatchedStatementsWithResults,
  getCachedPasswordHash,
  type StoredSettingEntry,
  wipeTablesAndSeedAdmin,
} from "./seed-cleanup.ts";
import { seedInstalledEcosystemPlugins, syncWelcomeEntryEmbeds } from "./seed-ecosystem.ts";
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
export const DEMO_DIRTY_SCOPES_KEY = "dirty_scopes";

export const DEMO_DIRTY_SCOPES = [
  "full",
  "entries",
  "comments",
  "moments",
  "friends",
  "settings",
  "mailbox",
  "shortlinks",
  "friend-circle",
  "media-shelf",
  "guestbook",
  "now",
  "polls",
  "downloads",
  "reactions",
  "showcase",
] as const;

export type DemoDirtyScope = (typeof DEMO_DIRTY_SCOPES)[number];

const VALID_DIRTY_SCOPES: ReadonlySet<string> = new Set(DEMO_DIRTY_SCOPES);
const ECOSYSTEM_SCOPES: ReadonlySet<DemoDirtyScope> = new Set([
  "mailbox",
  "shortlinks",
  "friend-circle",
  "media-shelf",
  "guestbook",
  "now",
  "polls",
  "downloads",
  "reactions",
  "showcase",
]);
const NON_PUBLIC_SCOPES: ReadonlySet<DemoDirtyScope> = new Set(["mailbox"]);

const dirtyScopesByDb = new WeakMap<object, Set<DemoDirtyScope>>();

export function clearDemoDirtyCache(db: RinD1Database, coalesceKey?: object): void {
  dirtyScopesByDb.delete(db as unknown as object);
  if (coalesceKey) dirtyScopesByDb.delete(coalesceKey);
}

export async function markDemoDirty(
  db: RinD1Database,
  scope: DemoDirtyScope = "full",
  coalesceKey?: object,
): Promise<void> {
  const key = coalesceKey ?? (db as unknown as object);
  let recorded = dirtyScopesByDb.get(key);
  if (recorded && (recorded.has("full") || recorded.has(scope))) return;
  const nowIso = new Date().toISOString();
  const jsonPath = `$.${JSON.stringify(scope)}`;
  await db
    .prepare(
      `INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
       VALUES (?, ?, json_object(?, 1), ?)
       ON CONFLICT(plugin_id, key) DO UPDATE SET
         value_json = json_set(
           CASE
             WHEN json_valid(plugin_kv.value_json) AND json_type(plugin_kv.value_json) = 'object'
             THEN plugin_kv.value_json
             ELSE '{}'
           END,
           ?,
           1
         ),
         updated_at = excluded.updated_at`,
    )
    .bind(DEMO_PLUGIN_ID, DEMO_DIRTY_SCOPES_KEY, scope, nowIso, jsonPath)
    .run();
  if (!recorded) {
    recorded = new Set<DemoDirtyScope>();
    dirtyScopesByDb.set(key, recorded);
  }
  recorded.add(scope);
}

function parseDirtyScopes(
  rawScopesJson: string | undefined,
  rawLegacyDirty: string | undefined,
): Set<DemoDirtyScope> {
  const out = new Set<DemoDirtyScope>();
  if (rawScopesJson) {
    try {
      const parsed = JSON.parse(rawScopesJson) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const k of Object.keys(parsed as Record<string, unknown>)) {
          if (VALID_DIRTY_SCOPES.has(k)) {
            out.add(k as DemoDirtyScope);
          }
        }
      }
    } catch {
      // Malformed dirty_scopes falls back to full reset below if needed
    }
  }
  if (rawLegacyDirty === "true" || rawLegacyDirty === '"true"') {
    out.add("full");
  }
  return out;
}

export { computeSeedFingerprint, readMediaManifest, writeMediaManifestEntry };

interface InitialResetState {
  prevEpoch: number;
  mediaManifest: Record<string, DemoMediaManifestEntry>;
  existingTables: Set<string>;
  existingSettings: Map<string, StoredSettingEntry>;
}

function resolveSigningSecret(
  env: Record<string, unknown>,
  existingSettings?: ReadonlyMap<string, StoredSettingEntry>,
): string {
  const rawJwtSecret = typeof env.JWT_SECRET === "string" ? env.JWT_SECRET : "";
  if (rawJwtSecret.length >= 16) return rawJwtSecret;
  const existingRaw = existingSettings?.get("auth.signing_secret")?.valueJson;
  if (existingRaw) {
    try {
      const parsed = JSON.parse(existingRaw) as unknown;
      if (typeof parsed === "string" && parsed.length >= 16) {
        return parsed;
      }
    } catch {
      // Regenerate below
    }
  }
  return generateOpaqueToken(32);
}

async function readInitialStateForReset(db: RinD1Database): Promise<InitialResetState> {
  try {
    const res = await db.batch<{
      key?: string;
      value_json?: string;
      is_public?: number;
      name?: string;
    }>([
      db.prepare("SELECT key, value_json, is_public FROM site_settings"),
      db
        .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY),
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'"),
    ]);
    let prevEpoch = 0;
    const existingSettings = new Map<string, StoredSettingEntry>();
    for (const row of res[0]?.results ?? []) {
      if (!row.key) continue;
      existingSettings.set(row.key, {
        valueJson: row.value_json ?? "",
        isPublic: Number(row.is_public ?? 0),
      });
      if (row.key === "cache.epoch") {
        const parsedEpoch = row.value_json ? Number(JSON.parse(row.value_json)) : 0;
        prevEpoch = Number.isFinite(parsedEpoch) && parsedEpoch > 0 ? parsedEpoch : 0;
      }
    }
    const mediaManifest = parseMediaManifestJson(res[1]?.results?.[0]?.value_json);
    const existingTables = new Set(
      (res[2]?.results ?? []).map((r) => String(r.name ?? "")).filter(Boolean),
    );
    return { prevEpoch, mediaManifest, existingTables, existingSettings };
  } catch {
    return {
      prevEpoch: 0,
      mediaManifest: await readMediaManifest(db),
      existingTables: new Set<string>(),
      existingSettings: new Map<string, StoredSettingEntry>(),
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
    existingSettings?: ReadonlyMap<string, StoredSettingEntry>;
  },
  options?: { coalesceKey?: object },
): Promise<{ cacheEpoch: number }> {
  const creds = getDemoCredentials(env);
  const loaded = preloaded ?? (await readInitialStateForReset(db));
  const { prevEpoch, mediaManifest } = loaded;
  const existingTables = loaded.existingTables ?? new Set<string>();
  const existingSettings = loaded.existingSettings ?? new Map<string, StoredSettingEntry>();
  const nextEpoch = Math.max(1, prevEpoch + 1);
  const nowIso = new Date().toISOString();
  const seedData = await loadDemoSeedData();
  const passwordHash = await getCachedPasswordHash(creds.password, seedData.defaultPasswordHash);
  const signingSecret = resolveSigningSecret(env, existingSettings);
  const seedFingerprint = computeSeedFingerprint(seedData.contentHash, mediaManifest);
  const allEntries = [...seedData.posts, ...seedData.pages];

  // Batch 2: Wipe non-analytics content tables, prune extra entries/users, upsert demo admin
  const authorId = await wipeTablesAndSeedAdmin(db, creds.username, passwordHash, nowIso, {
    baselineEntrySlugs: allEntries.map((e) => e.slug),
    existingTables,
  });

  // Batch 3: Insert media_assets + upsert entries (preserving baseline entry IDs & entry_stats)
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

  // Batch 4: Packed multi-row media_variants + diffed site_settings + unique tags (RETURNING id, slug)
  const { settingsQueue, tagQueue } = await buildSettingsAndTagsQueue(db, {
    env,
    nextEpoch,
    signingSecret,
    seedFingerprint,
    prebuiltFooterHtml: seedData.footerHtml,
    allEntries,
    nowIso,
    existingSettings,
  });
  const batch4Queue = [
    ...variantQueue,
    ...settingsQueue,
    {
      stmt: db
        .prepare("DELETE FROM plugin_kv WHERE plugin_id = ? AND key IN (?, ?)")
        .bind(DEMO_PLUGIN_ID, DEMO_DIRTY_KEY, DEMO_DIRTY_SCOPES_KEY),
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

  // Conditionally seed & reset installed official ecosystem plugins (preserving counters & matching settings)
  await seedInstalledEcosystemPlugins(db, {
    entryIdBySlug,
    nowIso,
    existingTables,
    existingSettings,
  });

  clearDemoDirtyCache(db, options?.coalesceKey);

  return { cacheEpoch: nextEpoch };
}

export async function resetDemoScopes(
  db: RinD1Database,
  env: Record<string, unknown>,
  scopes: ReadonlySet<DemoDirtyScope>,
  preloaded?: {
    prevEpoch: number;
    mediaManifest: Record<string, DemoMediaManifestEntry>;
    existingTables?: ReadonlySet<string>;
    existingSettings?: ReadonlyMap<string, StoredSettingEntry>;
  },
  options?: { coalesceKey?: object },
): Promise<{ scopes: DemoDirtyScope[]; cacheEpoch?: number }> {
  const creds = getDemoCredentials(env);
  const loaded = preloaded ?? (await readInitialStateForReset(db));
  const { prevEpoch, mediaManifest } = loaded;
  const existingTables = loaded.existingTables ?? new Set<string>();
  const existingSettings = loaded.existingSettings ?? new Map<string, StoredSettingEntry>();
  const nowIso = new Date().toISOString();
  const seedData = await loadDemoSeedData();
  const allEntries = [...seedData.posts, ...seedData.pages];
  const mediaUrlMap = new Map<string, string>();
  for (const entry of Object.values(mediaManifest)) {
    const spec = seedData.images[entry.archivePath];
    if (spec && spec.sha256 === entry.sha256) {
      mediaUrlMap.set(entry.archivePath, entry.url);
    }
  }

  let authorId: number | null = null;
  let entryIdBySlug = new Map<string, number>();

  const needAuthor = scopes.has("entries") || scopes.has("comments") || scopes.has("moments");
  const needExistingEntries =
    !scopes.has("entries") && (scopes.has("comments") || scopes.has("reactions"));
  if (needAuthor || needExistingEntries) {
    const reads = [];
    const userIdx = needAuthor
      ? reads.push(
          db.prepare("SELECT id FROM users WHERE username = ? LIMIT 1").bind(creds.username),
        ) - 1
      : -1;
    const entriesIdx = needExistingEntries
      ? reads.push(db.prepare("SELECT id, slug FROM entries")) - 1
      : -1;
    const readRes = await db.batch<{ id: number; slug?: string }>(reads);
    if (userIdx >= 0) {
      authorId = readRes[userIdx]?.results?.[0]?.id ?? null;
    }
    if (entriesIdx >= 0) {
      for (const row of readRes[entriesIdx]?.results ?? []) {
        if (row.id && row.slug) entryIdBySlug.set(row.slug, row.id);
      }
    }
    if (needAuthor && !authorId) {
      const passwordHash = await getCachedPasswordHash(
        creds.password,
        seedData.defaultPasswordHash,
      );
      const created = await db
        .prepare(
          `INSERT INTO users (username, display_name, email, avatar_url, password_hash, role, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)
           ON CONFLICT(username) DO UPDATE SET role = 'admin', status = 'active', updated_at = excluded.updated_at
           RETURNING id`,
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
        .first<{ id: number }>();
      authorId = created?.id ?? null;
    }
  }

  if (scopes.has("entries") && authorId) {
    const baselineSlugs = allEntries.map((e) => e.slug);
    const cleanupStmts = [
      db.prepare("DELETE FROM entries_fts"),
      db.prepare("DELETE FROM entry_tags"),
      db.prepare("DELETE FROM entry_translations"),
      db.prepare("DELETE FROM tags"),
      ...(existingTables.has("entry_revisions") ? [db.prepare("DELETE FROM entry_revisions")] : []),
      ...(existingTables.has("categories") ? [db.prepare("DELETE FROM categories")] : []),
      ...(baselineSlugs.length > 0
        ? [
            db
              .prepare(
                `DELETE FROM entries WHERE slug NOT IN (${baselineSlugs.map(() => "?").join(", ")})`,
              )
              .bind(...baselineSlugs),
          ]
        : []),
    ];
    const upsertStmts = prepareEntryInserts(db, allEntries, authorId, mediaUrlMap);
    const entryBatchRes = await db.batch<{ id: number }>([...cleanupStmts, ...upsertStmts]);
    const upsertResults = entryBatchRes.slice(cleanupStmts.length);
    entryIdBySlug = new Map<string, number>();
    allEntries.forEach((entry, idx) => {
      const id = upsertResults[idx]?.results?.[0]?.id;
      if (id) entryIdBySlug.set(entry.slug, id);
    });

    const tagQueue = buildTagsQueue(db, allEntries);
    const tagResults = await executeBatchedStatementsWithResults<{ id: number; slug: string }>(
      db,
      tagQueue,
    );
    const tagIdBySlug = new Map<string, number>();
    for (const res of tagResults) {
      for (const row of res.results ?? []) {
        if (row.id && row.slug) tagIdBySlug.set(row.slug, row.id);
      }
    }

    const entryContentQueue = await buildEntryContentQueue(db, {
      allEntries,
      entryIdBySlug,
      tagIdBySlug,
      mediaUrlMap,
      nowIso,
    });
    await executeBatchedStatements(db, entryContentQueue);
    await syncWelcomeEntryEmbeds(db, { entryIdBySlug, existingTables });
  }

  if (scopes.has("comments") && authorId) {
    await db.prepare("DELETE FROM comments").run();
    await seedComments(db, seedData.comments, entryIdBySlug, authorId, creds.username);
  }

  if (scopes.has("moments") && authorId) {
    const momentQueue = await buildSocialContentQueue(db, {
      moments: seedData.moments,
      friends: [],
      authorId,
      mediaUrlMap,
      nowIso,
    });
    await executeBatchedStatements(db, [
      { stmt: db.prepare("DELETE FROM moments"), weightChars: 32 },
      ...momentQueue,
    ]);
  }

  if (scopes.has("friends")) {
    const friendQueue = await buildSocialContentQueue(db, {
      moments: [],
      friends: seedData.friends,
      authorId: authorId ?? 1,
      mediaUrlMap,
      nowIso,
    });
    await executeBatchedStatements(db, [
      { stmt: db.prepare("DELETE FROM friends"), weightChars: 32 },
      ...friendQueue,
    ]);
  }

  const matchedEcoScopes = new Set<DemoDirtyScope>();
  for (const s of scopes) {
    if (ECOSYSTEM_SCOPES.has(s)) matchedEcoScopes.add(s);
  }
  if (matchedEcoScopes.size > 0) {
    await seedInstalledEcosystemPlugins(db, {
      entryIdBySlug,
      nowIso,
      existingTables,
      existingSettings,
      scopes: matchedEcoScopes,
    });
  }

  const needsEpochBump = [...scopes].some((s) => !NON_PUBLIC_SCOPES.has(s));
  const nextEpoch = needsEpochBump ? Math.max(1, prevEpoch + 1) : undefined;
  const tailQueue = [];
  if (scopes.has("settings")) {
    const { settingsQueue } = await buildSettingsDiffQueue(db, {
      env,
      nextEpoch,
      prebuiltFooterHtml: seedData.footerHtml,
      nowIso,
      existingSettings,
      bumpEpoch: needsEpochBump,
      includeSeedFingerprint: false,
      includeSigningSecret: false,
      pruneExtraSettings: true,
    });
    tailQueue.push(...settingsQueue);
  } else if (needsEpochBump && nextEpoch !== undefined) {
    tailQueue.push({
      stmt: db
        .prepare(
          `INSERT INTO site_settings (key, value_json, is_public, updated_at)
           VALUES ('cache.epoch', ?, 1, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .bind(JSON.stringify(nextEpoch), nowIso),
      weightChars: 64,
    });
  }
  tailQueue.push({
    stmt: db
      .prepare("DELETE FROM plugin_kv WHERE plugin_id = ? AND key IN (?, ?)")
      .bind(DEMO_PLUGIN_ID, DEMO_DIRTY_KEY, DEMO_DIRTY_SCOPES_KEY),
    weightChars: 64,
  });
  await executeBatchedStatements(db, tailQueue);

  clearDemoDirtyCache(db, options?.coalesceKey);
  return {
    scopes: [...scopes],
    ...(nextEpoch !== undefined ? { cacheEpoch: nextEpoch } : {}),
  };
}

export async function resetDemoIfDirty(
  db: RinD1Database,
  env: Record<string, unknown>,
  options?: { coalesceKey?: object },
): Promise<{
  reset: boolean;
  skipped?: boolean;
  mode?: "full" | "selective";
  scopes?: DemoDirtyScope[];
  cacheEpoch?: number;
}> {
  const seedData = await loadDemoSeedData();
  let initialized = false;
  let storedFingerprint = "";
  let prevEpoch = 0;
  let mediaManifest: Record<string, DemoMediaManifestEntry> = {};
  let dirtyScopes = new Set<DemoDirtyScope>();
  let existingTables = new Set<string>();
  const existingSettings = new Map<string, StoredSettingEntry>();

  try {
    const res = await db.batch<{
      key?: string;
      value_json?: string;
      is_public?: number;
      name?: string;
    }>([
      db.prepare("SELECT key, value_json, is_public FROM site_settings"),
      db
        .prepare("SELECT key, value_json FROM plugin_kv WHERE plugin_id = ? AND key IN (?, ?, ?)")
        .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY, DEMO_DIRTY_KEY, DEMO_DIRTY_SCOPES_KEY),
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'"),
    ]);
    for (const row of res[0]?.results ?? []) {
      if (!row.key) continue;
      existingSettings.set(row.key, {
        valueJson: row.value_json ?? "",
        isPublic: Number(row.is_public ?? 0),
      });
      if (row.key === "site.initialized") {
        initialized = row.value_json ? JSON.parse(row.value_json) === true : false;
      } else if (row.key === "demo.seed_fingerprint") {
        storedFingerprint = String(row.value_json ? (JSON.parse(row.value_json) ?? "") : "");
      } else if (row.key === "cache.epoch") {
        const parsed = row.value_json ? Number(JSON.parse(row.value_json)) : 0;
        prevEpoch = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      }
    }
    let rawDirtyScopes: string | undefined;
    let rawLegacyDirty: string | undefined;
    for (const row of res[1]?.results ?? []) {
      if (row.key === MEDIA_MANIFEST_KEY) {
        mediaManifest = parseMediaManifestJson(row.value_json);
      } else if (row.key === DEMO_DIRTY_SCOPES_KEY) {
        rawDirtyScopes = row.value_json;
      } else if (row.key === DEMO_DIRTY_KEY) {
        rawLegacyDirty = row.value_json;
      }
    }
    dirtyScopes = parseDirtyScopes(rawDirtyScopes, rawLegacyDirty);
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
  const needsFullReset =
    !initialized || storedFingerprint !== expectedFingerprint || dirtyScopes.has("full");
  if (!needsFullReset && dirtyScopes.size === 0) {
    clearDemoDirtyCache(db, options?.coalesceKey);
    return { reset: false, skipped: true };
  }

  if (needsFullReset) {
    const res = await resetDemoDatabase(
      db,
      env,
      { prevEpoch, mediaManifest, existingTables, existingSettings },
      options,
    );
    return { reset: true, mode: "full", cacheEpoch: res.cacheEpoch };
  }

  const selective = await resetDemoScopes(
    db,
    env,
    dirtyScopes,
    { prevEpoch, mediaManifest, existingTables, existingSettings },
    options,
  );
  return {
    reset: true,
    mode: "selective",
    scopes: selective.scopes,
    ...(selective.cacheEpoch !== undefined ? { cacheEpoch: selective.cacheEpoch } : {}),
  };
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
