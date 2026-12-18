import type { RinD1Database } from "@openrin/contracts";
import type { DemoMediaManifestEntry, SeedImageSpec } from "./data.ts";
import type { QueuedStatement } from "./seed-cleanup.ts";

export const DEMO_PLUGIN_ID = "demo-mode";
export const MEDIA_MANIFEST_KEY = "media_manifest";

export function parseMediaManifestJson(
  raw: string | undefined,
): Record<string, DemoMediaManifestEntry> {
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

export async function readMediaManifest(
  db: RinD1Database,
): Promise<Record<string, DemoMediaManifestEntry>> {
  try {
    const row = await db
      .prepare("SELECT value_json FROM plugin_kv WHERE plugin_id = ? AND key = ? LIMIT 1")
      .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY)
      .first<{ value_json?: string }>();
    return parseMediaManifestJson(row?.value_json);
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
    .bind(DEMO_PLUGIN_ID, MEDIA_MANIFEST_KEY, JSON.stringify(next), nowIso)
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

export async function seedMediaAssets(
  db: RinD1Database,
  mediaManifest: Record<string, DemoMediaManifestEntry>,
  images: Record<string, SeedImageSpec>,
  authorId: number,
  nowIso: string,
): Promise<{
  mediaUrlMap: Map<string, string>;
  variantQueue: QueuedStatement[];
}> {
  const validMedia = Object.values(mediaManifest).filter((entry) => {
    const spec = images[entry.archivePath];
    return Boolean(spec && spec.sha256 === entry.sha256);
  });

  const mediaUrlMap = new Map<string, string>();
  const variantQueue: QueuedStatement[] = [];
  if (validMedia.length === 0) {
    return { mediaUrlMap, variantQueue };
  }

  const insertedAssets = await db.batch<{ id: number }>(
    validMedia.map((entry) => {
      const spec = images[entry.archivePath]!;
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

  return { mediaUrlMap, variantQueue };
}
