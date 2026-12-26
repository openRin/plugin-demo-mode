import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import type { DemoMediaManifestEntry, SeedImageSpec } from "./data.ts";
import { buildMultiRowInsertStatements, type QueuedStatement } from "./seed-cleanup.ts";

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

export function isMissingSchemaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /no such (?:table|column)/i.test(msg);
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
  } catch (err) {
    if (isMissingSchemaError(err)) {
      return {};
    }
    console.warn("[demo-mode] Failed to read media manifest:", err);
    return {};
  }
}

export async function writeMediaManifestEntry(
  db: RinD1Database,
  entry: DemoMediaManifestEntry,
): Promise<Record<string, DemoMediaManifestEntry>> {
  const entryJson = JSON.stringify(entry);
  // SQLite JSON path double-quoted labels use JSON string escaping (\" and \\),
  // which handles dots, brackets, quotes, backslashes, and unicode safely.
  const jsonPath = `$.${JSON.stringify(entry.archivePath)}`;
  const nowIso = new Date().toISOString();
  const row = await db
    .prepare(
      `INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
       VALUES (?, ?, json_object(?, json(?)), ?)
       ON CONFLICT(plugin_id, key) DO UPDATE SET
         value_json = json_set(
           CASE
             WHEN json_valid(plugin_kv.value_json)
             THEN CASE WHEN json_type(plugin_kv.value_json) = 'object' THEN plugin_kv.value_json ELSE '{}' END
             ELSE '{}'
           END,
           ?,
           json(?)
         ),
         updated_at = excluded.updated_at
       RETURNING value_json`,
    )
    .bind(
      DEMO_PLUGIN_ID,
      MEDIA_MANIFEST_KEY,
      entry.archivePath,
      entryJson,
      nowIso,
      jsonPath,
      entryJson,
    )
    .first<{ value_json?: string }>();
  return row?.value_json ? parseMediaManifestJson(row.value_json) : { [entry.archivePath]: entry };
}

const BLURHASH_BASE83_RE = /^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]+$/;

export function normalizeDemoBlurHash(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length < 6 || trimmed.length > 128) return undefined;
  return BLURHASH_BASE83_RE.test(trimmed) ? trimmed : undefined;
}

export function isMissingBlurhashColumnError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:no such column:\s*(?:[a-z_]+\.)?blurhash|no column named blurhash)/i.test(msg);
}

export function computeSeedFingerprint(
  contentHash: string,
  mediaManifest: Record<string, DemoMediaManifestEntry>,
): string {
  const mediaPart = Object.values(mediaManifest)
    .sort((a, b) => a.archivePath.localeCompare(b.archivePath))
    .map((m) => `${m.archivePath}:${m.sha256}:${m.url}:${m.variants.length}:${m.blurhash ?? ""}`)
    .join("|");
  let h = 2166136261;
  const input = `${contentHash}#${mediaPart}`;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${contentHash}:${(h >>> 0).toString(16).padStart(8, "0")}`;
}

export function prepareMediaAssetInserts(
  db: RinD1Database,
  mediaManifest: Record<string, DemoMediaManifestEntry>,
  images: Record<string, SeedImageSpec>,
  authorId: number,
  nowIso: string,
  includeBlurhash = true,
): {
  validMedia: DemoMediaManifestEntry[];
  mediaUrlMap: Map<string, string>;
  stmts: RinD1PreparedStatement[];
} {
  const validMedia = Object.values(mediaManifest).filter((entry) => {
    const spec = images[entry.archivePath];
    return Boolean(spec && spec.sha256 === entry.sha256);
  });

  const mediaUrlMap = new Map<string, string>();
  const stmts = validMedia.map((entry) => {
    const spec = images[entry.archivePath]!;
    mediaUrlMap.set(entry.archivePath, entry.url);
    if (includeBlurhash) {
      return db
        .prepare(
          "INSERT INTO media_assets (key, url, mime_type, size_bytes, storage_backend, uploader_id, created_at, width, height, blurhash) VALUES (?, ?, ?, ?, 'r2', ?, ?, ?, ?, ?) RETURNING id",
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
          normalizeDemoBlurHash(entry.blurhash) ?? "",
        );
    }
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
  });

  return { validMedia, mediaUrlMap, stmts };
}

export function buildMediaVariantQueue(
  db: RinD1Database,
  validMedia: readonly DemoMediaManifestEntry[],
  insertedAssets: readonly { results?: Array<{ id: number }> }[],
  nowIso: string,
): QueuedStatement[] {
  const variantRows: unknown[][] = [];

  validMedia.forEach((entry, idx) => {
    const assetId = insertedAssets[idx]?.results?.[0]?.id;
    if (!assetId) return;
    for (const variant of entry.variants) {
      variantRows.push([
        assetId,
        variant.preset,
        variant.width,
        variant.height,
        variant.key,
        variant.url,
        variant.mimeType,
        variant.sizeBytes,
        nowIso,
      ]);
    }
  });

  return buildMultiRowInsertStatements(db, {
    prefix:
      "INSERT INTO media_variants (asset_id, preset, width, height, key, url, mime_type, size_bytes, created_at)",
    rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?)",
    rows: variantRows,
    defaultRowWeight: 240,
  });
}
