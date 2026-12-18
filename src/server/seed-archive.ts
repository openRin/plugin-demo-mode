import type { RinD1Database } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import {
  type DemoFeedSeed,
  resolveRelativeArchivePath,
  rewriteMarkdownImageRefs,
} from "./data.ts";
import { type QueuedStatement, slugifyTag } from "./seed-cleanup.ts";

function deterministicPv(slug: string): number {
  let h = 5381;
  for (let i = 0; i < slug.length; i++) {
    h = (Math.imul(h, 33) ^ slug.charCodeAt(i)) >>> 0;
  }
  return 140 + (h % 1650);
}

export async function seedEntries(
  db: RinD1Database,
  allEntries: readonly DemoFeedSeed[],
  authorId: number,
  mediaUrlMap: ReadonlyMap<string, string>,
): Promise<Map<string, number>> {
  const entryIdBySlug = new Map<string, number>();
  if (allEntries.length === 0) return entryIdBySlug;

  const insertedEntries = await db.batch<{ id: number }>(
    allEntries.map((entry) => {
      const resolvedCoverPath = resolveRelativeArchivePath(entry.baseDir, entry.cover);
      const coverImage = resolvedCoverPath
        ? (mediaUrlMap.get(resolvedCoverPath) ?? null)
        : entry.cover;
      return db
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
        );
    }),
  );

  allEntries.forEach((entry, idx) => {
    const id = insertedEntries[idx]?.results?.[0]?.id;
    if (id) entryIdBySlug.set(entry.slug, id);
  });

  return entryIdBySlug;
}

export interface BuildEntryContentOptions {
  allEntries: readonly DemoFeedSeed[];
  entryIdBySlug: ReadonlyMap<string, number>;
  mediaUrlMap: ReadonlyMap<string, string>;
  nowIso: string;
}

export async function buildEntryContentQueue(
  db: RinD1Database,
  options: BuildEntryContentOptions,
): Promise<QueuedStatement[]> {
  const { allEntries, entryIdBySlug, mediaUrlMap, nowIso } = options;
  const contentQueue: QueuedStatement[] = [];

  for (const entry of allEntries) {
    const entryId = entryIdBySlug.get(entry.slug);
    if (!entryId) continue;

    for (let idx = 0; idx < entry.translations.length; idx++) {
      const tr = entry.translations[idx]!;
      const contentMd = rewriteMarkdownImageRefs(tr.content, entry.baseDir, mediaUrlMap);
      const pre = tr.compiled;
      const compiled = pre
        ? {
            renderedHtml: rewriteMarkdownImageRefs(pre.renderedHtml, entry.baseDir, mediaUrlMap),
            toc: pre.toc,
            features: pre.features,
            renderVersion: pre.renderVersion,
            renderMode: pre.renderMode,
            plainText: pre.plainText,
          }
        : await renderMarkdownEdgeFallback(contentMd);
      const tocJson = JSON.stringify(compiled.toc);
      const featuresJson = JSON.stringify(compiled.features);

      contentQueue.push({
        stmt: db
          .prepare(
            "INSERT INTO entry_translations (entry_id, locale, title, summary, content_md, rendered_html, toc_json, features_json, render_version, render_mode, plain_text, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            entryId,
            tr.locale,
            tr.title,
            tr.summary,
            contentMd,
            compiled.renderedHtml,
            tocJson,
            featuresJson,
            compiled.renderVersion,
            compiled.renderMode,
            compiled.plainText,
            tr.sortOrder ?? idx,
            entry.updatedAt,
          ),
        weightChars:
          tr.title.length +
          tr.summary.length +
          contentMd.length +
          compiled.renderedHtml.length +
          compiled.plainText.length +
          tocJson.length +
          128,
      });

      contentQueue.push({
        stmt: db
          .prepare(
            "INSERT INTO entries_fts (entry_id, locale, title, summary, plain_text) VALUES (?, ?, ?, ?, ?)",
          )
          .bind(entryId, tr.locale, tr.title, tr.summary, compiled.plainText),
        weightChars: tr.title.length + tr.summary.length + compiled.plainText.length + 64,
      });
    }

    for (const tagName of entry.tags) {
      const tagSlug = slugifyTag(tagName);
      contentQueue.push({
        stmt: db
          .prepare(
            "INSERT OR IGNORE INTO entry_tags (entry_id, tag_id, created_at) SELECT ?, id, ? FROM tags WHERE slug = ?",
          )
          .bind(entryId, entry.publishedAt, tagSlug),
        weightChars: tagSlug.length + 64,
      });
    }

    contentQueue.push({
      stmt: db
        .prepare(
          "INSERT INTO entry_stats (entry_id, pv, hll_data, updated_at) VALUES (?, ?, '', ?)",
        )
        .bind(entryId, deterministicPv(entry.slug), nowIso),
      weightChars: 64,
    });
  }

  return contentQueue;
}
