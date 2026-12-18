import type { RinD1Database } from "@openrin/contracts";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import {
  type DemoCommentSeed,
  type DemoFriendSeed,
  type DemoMomentSeed,
  resolveRelativeArchivePath,
} from "./data.ts";
import type { QueuedStatement } from "./seed-cleanup.ts";

export interface BuildSocialContentOptions {
  moments: readonly DemoMomentSeed[];
  friends: readonly DemoFriendSeed[];
  authorId: number;
  mediaUrlMap: ReadonlyMap<string, string>;
  nowIso: string;
}

export async function buildSocialContentQueue(
  db: RinD1Database,
  options: BuildSocialContentOptions,
): Promise<QueuedStatement[]> {
  const { moments, friends, authorId, mediaUrlMap, nowIso } = options;
  const queue: QueuedStatement[] = [];

  for (const moment of moments) {
    const zhRendered =
      moment.compiled?.renderedHtml ??
      (await renderMarkdownEdgeFallback(moment.content)).renderedHtml;
    const translations: Record<string, { contentMd: string; renderedHtml: string }> = {};
    for (const [loc, md] of Object.entries(moment.translations)) {
      translations[loc] = {
        contentMd: md,
        renderedHtml:
          moment.compiledTranslations[loc]?.renderedHtml ??
          (await renderMarkdownEdgeFallback(md)).renderedHtml,
      };
    }
    const resolvedMedia = moment.mediaUrls
      .map((ref) => {
        const archivePath = resolveRelativeArchivePath(moment.baseDir, ref);
        return archivePath ? mediaUrlMap.get(archivePath) : ref;
      })
      .filter((u): u is string => Boolean(u));
    const mediaJson = JSON.stringify(resolvedMedia);
    const translationsJson = JSON.stringify(translations);

    queue.push({
      stmt: db
        .prepare(
          "INSERT INTO moments (author_id, content_md, rendered_html, media_json, translations_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          authorId,
          moment.content,
          zhRendered,
          mediaJson,
          translationsJson,
          moment.createdAt,
          moment.updatedAt,
        ),
      weightChars:
        moment.content.length + zhRendered.length + mediaJson.length + translationsJson.length + 64,
    });
  }

  for (const friend of friends) {
    queue.push({
      stmt: db
        .prepare(
          "INSERT INTO friends (name, description, avatar_url, site_url, rss_url, user_id, status, health_status, last_checked_at, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, 'healthy', ?, ?, ?, ?)",
        )
        .bind(
          friend.name,
          friend.desc,
          friend.avatar,
          friend.url,
          friend.status ?? "approved",
          nowIso,
          friend.sortOrder,
          nowIso,
          nowIso,
        ),
      weightChars: friend.name.length + friend.desc.length + friend.url.length + 128,
    });
  }

  return queue;
}

export async function seedComments(
  db: RinD1Database,
  comments: readonly DemoCommentSeed[],
  entryIdBySlug: ReadonlyMap<string, number>,
  authorId: number,
  adminUsername: string,
): Promise<void> {
  const resolvedComments = comments
    .map((comment) => ({
      comment,
      entryId: entryIdBySlug.get(comment.entrySlug),
    }))
    .filter((item): item is { comment: DemoCommentSeed; entryId: number } => Boolean(item.entryId));

  const topLevel = resolvedComments.filter((item) => item.comment.parentId === null);
  const replies = resolvedComments.filter((item) => item.comment.parentId !== null);
  const commentIdMap = new Map<number, number>();

  if (topLevel.length > 0) {
    const insertedTop = await db.batch<{ id: number }>(
      topLevel.map(({ comment, entryId }) => {
        const isAuthor = comment.authorUsername === adminUsername;
        return db
          .prepare(
            "INSERT INTO comments (entry_id, user_id, parent_id, guest_name, guest_email, guest_website, content, status, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
          )
          .bind(
            entryId,
            isAuthor ? authorId : null,
            isAuthor ? "" : (comment.guestName ?? ""),
            isAuthor ? "" : (comment.guestEmail ?? ""),
            isAuthor ? "" : (comment.guestWebsite ?? ""),
            comment.content,
            comment.status || "approved",
            comment.createdAt,
            comment.createdAt,
          );
      }),
    );

    topLevel.forEach(({ comment }, idx) => {
      const dbId = insertedTop[idx]?.results?.[0]?.id;
      if (dbId) commentIdMap.set(comment.id, dbId);
    });
  }

  if (replies.length > 0) {
    const replyStmts = replies.flatMap(({ comment, entryId }) => {
      const parentDbId =
        comment.parentId !== null ? commentIdMap.get(comment.parentId) : undefined;
      if (!parentDbId) return [];
      const isAuthor = comment.authorUsername === adminUsername;
      return [
        db
          .prepare(
            "INSERT INTO comments (entry_id, user_id, parent_id, guest_name, guest_email, guest_website, content, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            entryId,
            isAuthor ? authorId : null,
            parentDbId,
            isAuthor ? "" : (comment.guestName ?? ""),
            isAuthor ? "" : (comment.guestEmail ?? ""),
            isAuthor ? "" : (comment.guestWebsite ?? ""),
            comment.content,
            comment.status || "approved",
            comment.createdAt,
            comment.createdAt,
          ),
      ];
    });
    if (replyStmts.length > 0) {
      await db.batch(replyStmts);
    }
  }
}
