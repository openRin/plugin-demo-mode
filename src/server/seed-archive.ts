import type { RinD1Database, RinD1PreparedStatement } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { type DemoFeedSeed, resolveRelativeArchivePath, rewriteMarkdownImageRefs } from "./data.ts";
import { buildMultiRowInsertStatements, type QueuedStatement, slugifyTag } from "./seed-cleanup.ts";

function deterministicPv(slug: string): number {
  let h = 5381;
  for (let i = 0; i < slug.length; i++) {
    h = (Math.imul(h, 33) ^ slug.charCodeAt(i)) >>> 0;
  }
  return 140 + (h % 1650);
}

export function prepareEntryInserts(
  db: RinD1Database,
  allEntries: readonly DemoFeedSeed[],
  authorId: number,
  mediaUrlMap: ReadonlyMap<string, string>,
): RinD1PreparedStatement[] {
  return allEntries.map((entry) => {
    const resolvedCoverPath = resolveRelativeArchivePath(entry.baseDir, entry.cover);
    const coverImage = resolvedCoverPath
      ? (mediaUrlMap.get(resolvedCoverPath) ?? null)
      : entry.cover;
    return db
      .prepare(
        `INSERT INTO entries (slug, type, status, author_id, cover_image, pinned, listed, published_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET
           type = excluded.type,
           status = excluded.status,
           author_id = excluded.author_id,
           cover_image = excluded.cover_image,
           pinned = excluded.pinned,
           listed = excluded.listed,
           published_at = excluded.published_at,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at
         RETURNING id`,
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
  });
}

export interface BuildEntryContentOptions {
  allEntries: readonly DemoFeedSeed[];
  entryIdBySlug: ReadonlyMap<string, number>;
  tagIdBySlug: ReadonlyMap<string, number>;
  mediaUrlMap: ReadonlyMap<string, string>;
  nowIso: string;
}

export async function buildEntryContentQueue(
  db: RinD1Database,
  options: BuildEntryContentOptions,
): Promise<QueuedStatement[]> {
  const { allEntries, entryIdBySlug, tagIdBySlug, mediaUrlMap, nowIso } = options;
  const contentQueue: QueuedStatement[] = [];
  const entryTagRows: Array<[number, number, string]> = [];
  const entryTagWeights: number[] = [];
  const entryStatRows: Array<[number, number, string]> = [];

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
        : await renderMarkdownEdgeFallback(contentMd, { allowStyleBlocks: true });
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
      const tagId = tagIdBySlug.get(tagSlug);
      if (!tagId) continue;
      entryTagRows.push([entryId, tagId, entry.publishedAt]);
      entryTagWeights.push(tagSlug.length + 64);
    }

    entryStatRows.push([entryId, deterministicPv(entry.slug), nowIso]);
  }

  contentQueue.push(
    ...buildMultiRowInsertStatements(db, {
      prefix: "INSERT OR IGNORE INTO entry_tags (entry_id, tag_id, created_at)",
      rowPlaceholder: "(?, ?, ?)",
      rows: entryTagRows,
      rowWeights: entryTagWeights,
    }),
    ...buildMultiRowInsertStatements(db, {
      prefix: "INSERT OR IGNORE INTO entry_stats (entry_id, pv, hll_data, updated_at)",
      rowPlaceholder: "(?, ?, '', ?)",
      rows: entryStatRows,
      defaultRowWeight: 64,
    }),
  );

  return contentQueue;
}
